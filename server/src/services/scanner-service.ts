import type { BigIntStats, Stats } from 'node:fs';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import path from 'node:path';

import pLimit from 'p-limit';

import {
  AVIF_METADATA_REPAIR_VERSION_SETTING_KEY,
  CAROUSELS_APPLIED_MODE_SETTING_KEY,
  EXCLUDED_FOLDERS_SETTING_KEY,
  LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
  LIBRARY_IDENTITY_SETTING_KEY,
  LIBRARY_REBUILD_REQUIRED_SETTING_KEY,
  PREVIOUS_GALLERY_ROOT_SETTING_KEY,
  SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY,
  TREAT_STORIES_AS_FOLDERS_SETTING_KEY,
  TREAT_CAROUSELS_AS_FOLDERS_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { appConfig } from '../config/env.js';
import { databaseManager, runInWriteTransaction, withImmediateTransaction } from '../db/database.js';
import { assertPrimaryOnlyOperationSupportedIn6A } from '../db/storage-volume-bootstrap.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import { runWithAdmissionBarrier } from './local-admission-lock.js';
import { RETAINED_ORIGINALS_DIRECTORY } from '../constants/retained-originals.js';
import {
  appSettingsRepository,
  folderRepository,
  folderScanStateRepository,
  imageRepository,
  maintenanceRepository,
  postRepository,
  scanRunRepository,
  type RefreshIndexedImageInput,
  type ReconcileImageMoveInput,
  type UpsertImageInput
} from '../db/repositories.js';
import { generateDerivatives, generateThumbnailDerivative, readMediaMetadata } from './derivative-service.js';
import {
  derivativeMigrationService,
  type DerivativeMigrationOperation,
  type DerivativeMigrationProgress,
  type DerivativeMigrationSummary
} from './derivative-migration-service.js';
import { withDerivativeOutputWrite } from './derivative-output-lock.js';
import { libraryRelocationService } from './library-relocation-service.js';
import {
  maintenanceOperationLock,
  PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME
} from './maintenance-operation-lock.js';
import {
  LocalScanOperation,
  ScanCancelledError,
  ScanControlError,
  type ScanControl,
  type ScanOperationSnapshot
} from './scan-operation.js';
import { log } from './log-service.js';
import { placeResolutionService, type ResolvedPlaceCandidate } from './place-service.js';
import {
  assertStoragePersistentWritable,
  classifyFatalSqlitePersistenceError
} from '../db/database-open-guard.js';
import {
  ArchiveCatalogPipelineService,
  type ArchiveCatalogPipelineOptions,
  type ArchiveCatalogPipelineResult
} from './archive-catalog-pipeline-service.js';
import { CatalogReconcileSafetyError } from './archive-catalog-service.js';
import {
  areGalleryRootsEquivalent,
  libraryIdentityService,
  type LibraryIdentityPreflightResult,
  type LibraryIdentityReasonCode,
  type LibraryIdentityState
} from './library-identity-service.js';
import {
  captureScanCoverageBaseline,
  computeIndexGeneration,
  createDeferredAbsencePlan,
  createEmptyCoverageBaseline,
  evaluateScanSafetyGate,
  missingDigestRegistry,
  resolveDeferredAbsences,
  type DeferredAbsencePlan,
  type ScanSafetyGuardMetrics,
  type ScanSafetyGuardReasonCode,
  type ScanSafetyGuardReport
} from './scan-safety-gate.js';
import { storageService } from './storage-service.js';
import { ServiceShuttingDownError, shutdownCoordinator } from './shutdown-coordinator.js';
import {
  assertValidStorageTopology,
  buildAppStorageTopologySnapshot,
  StorageTopologyError
} from './storage-topology-validator.js';
import {
  CreatorWorkPostTopologyError,
  reconcileCreatorWorkPostTopology,
  type CreatorWorkPostTopologyEntry,
  type CreatorWorkPostTopologySummary
} from './creator-work-post-topology-service.js';
import {
  createFingerprint,
  getMediaTypeFromExtension,
  getMimeTypeFromExtension,
  getStableSortTimestamp,
  isSupportedMediaFile
} from '../utils/image-utils.js';
import { generateAssetKey, getPreviewPathForAssetKey, getThumbnailPathForAssetKey } from '../utils/derivative-paths.js';
import { derivativeStampPath } from '../utils/derivative-spec.js';
import { resolveTakenAt, serializeImageExifData } from '../utils/exif-utils.js';
import { resolveOriginalPath } from '../utils/media-paths.js';
import {
  getFolderDisplayInfo,
  getRelativeGalleryPath,
  matchesRelativeRoot,
  getSourceFolderPathFromRelativePath,
  isHiddenPath,
  normalizePath,
  safeJoin
} from '../utils/path-utils.js';
import {
  getEffectiveExcludedFolderRules,
  matchesExcludedFolder,
  parseExcludedFolderRulesFromSetting
} from '../utils/excluded-folder-rules.js';
import {
  findReservedStoriesOwnerPath,
  isStoriesFolderName,
  parseTreatStoriesAsFoldersSetting
} from '../utils/stories-utils.js';
import {
  findReservedCarouselsOwnerPath,
  isCarouselsFolderName,
  parseTreatCarouselsAsFoldersSetting,
  serializeTreatCarouselsAsFoldersSetting
} from '../utils/carousels-utils.js';
import {
  createFolderScanSignature,
  compareNaturalFilename,
  resolveFullScanOptions,
  shouldQueueDerivativeJobForStatus,
  shouldRefreshUnchangedImage,
  shouldSkipFolderBySignature,
  type FullScanOptions,
  type IndexedFileStatus
} from '../utils/scan-utils.js';
import { resolveUniqueSlug, slugifyFolderPath } from '../utils/slug.js';
import { diagnosedMediaContentError, MediaContentError } from '../utils/media-content-error.js';
import type { FolderRecord, FolderRole, FolderScanStateRecord, ImageRecord, PostRecord, ScanRunRecord } from '../types/models.js';

export interface ScopedAdmissionIssue {
  kind: 'review';
  code: 'MEDIA_CONTENT_REVIEW_REQUIRED';
  message: '图集含有无法解码或超出处理限制的文件，请核对文件处置';
  detail?: string;
}

export type {
  ScanSafetyGuardMetrics,
  ScanSafetyGuardReasonCode,
  ScanSafetyGuardReport
};

export type ScanRunResult = ScanRunRecord & {
  identityState?: LibraryIdentityState;
  discoveryTrusted?: boolean;
  safetyGuard?: ScanSafetyGuardReport;
};

export interface ScanAndRefreshCatalogOptions extends EnqueueScanOptions {
  catalogOptions?: ArchiveCatalogPipelineOptions;
}

export interface ScanAndRefreshCatalogResult {
  lastScan: ScanRunResult | undefined;
  archiveCatalog: ArchiveCatalogPipelineResult | null;
  discoveryTrusted: boolean;
  safetyGuard: ScanSafetyGuardReport | null;
  catalogError: Error | null;
}

export type CosCreatorScanResult = ScanRunResult & { admissionIssue?: ScopedAdmissionIssue };

export class LibraryRebuildBlockedError extends Error {
  readonly status: number;

  constructor(
    readonly code: LibraryIdentityReasonCode,
    readonly identityState: LibraryIdentityState,
    message: string
  ) {
    super(message);
    this.name = 'LibraryRebuildBlockedError';
    this.status = identityState === 'missing_root' ? 503 : 409;
  }
}

interface ScanSummary {
  runId?: number;
  admissionIssue?: ScopedAdmissionIssue;
  identityState?: LibraryIdentityState;
  discoveryTrusted?: boolean;
  safetyGuard?: ScanSafetyGuardReport;
  verifiedAnchorFingerprint?: string | null;
  verifiedTopLevelDirNames?: string[];
  verifiedWorkRelativePaths?: string[];
  status: string;
  scanned_files: number;
  new_files: number;
  updated_files: number;
  removed_files: number;
  error_text: string | null;
  warning_count: number;
  warning_text: string | null;
}

interface DerivativeJob {
  absolutePath: string;
  relativePath: string;
  thumbnailPath: string;
  previewPath?: string;
  force: boolean;
  kind: 'all' | 'thumbnail';
}

interface ProcessedFileSummary {
  status: IndexedFileStatus;
  derivativeJob: DerivativeJob | null;
  refreshedIndexedRow: boolean;
  relativePath: string;
}

type PreparedImageWrite =
  | {
      kind: 'noop';
      file: IndexedFileCandidate;
      summary: ProcessedFileSummary;
    }
  | {
      kind: 'assign_place';
      file: IndexedFileCandidate;
      image: ImageRecord;
      placeCandidate: ResolvedPlaceCandidate;
      summary: ProcessedFileSummary;
    }
  | {
      kind: 'refresh';
      file: IndexedFileCandidate;
      input: RefreshIndexedImageInput;
      placeCandidate: ResolvedPlaceCandidate;
      summary: ProcessedFileSummary;
    }
  | {
      kind: 'reconcile_move';
      file: IndexedFileCandidate;
      input: ReconcileImageMoveInput;
      placeCandidate: ResolvedPlaceCandidate;
      summary: ProcessedFileSummary;
    }
  | {
      kind: 'upsert';
      file: IndexedFileCandidate;
      input: UpsertImageInput;
      placeCandidate: ResolvedPlaceCandidate;
      summary: ProcessedFileSummary;
    };

type PreparedImageMutation = Exclude<PreparedImageWrite, { kind: 'noop' }>;

interface IndexedFileCandidate {
  absolutePath: string;
  relativePath: string;
  stats: Stats;
  sourceIdentity?: BigIntStats;
}

interface SourceFolderCandidate {
  absolutePath: string;
  relativePath: string;
}

interface ResolvedFolderResult {
  folder: FolderRecord;
  wroteFolder: boolean;
}

interface ResolvedFolderOptions {
  role?: FolderRole;
  storyOwnerFolderId?: number | null;
  carouselOwnerFolderId?: number | null;
}

interface IndexedFolderScanOptions {
  folderPath: string;
  scannedFileCount: number;
  activeRelativePaths: string[];
  discoveredFiles: IndexedFileCandidate[];
  existingFolders: FolderRecord[];
  usedSlugs: Set<string>;
  folderScanStates: Map<string, FolderScanStateRecord>;
  derivativeJobs: Map<string, DerivativeJob>;
  errors: ScanErrorCollector;
  options: FullScanOptions;
  context: ImageProcessingContext;
  logLabel: string;
  role?: FolderRole;
  storyOwnerFolderId?: number | null;
  carouselOwnerFolderId?: number | null;
  folderHadErrors?: boolean;
}

interface ReservedCarouselScanResult {
  ownerFolder: FolderRecord | null;
  results: SourceFolderScanResult[];
  postTopologyRepair?: CreatorWorkPostTopologySummary;
  verifiedWorkRelativePaths?: string[];
}

interface PendingCarouselPost {
  folderId: number;
  sourcePath: string;
  images: Array<Pick<ImageRecord, 'id' | 'place_id' | 'taken_at' | 'taken_at_source' | 'sort_timestamp'>>;
}

interface CarouselDiscoveryScope {
  folderId: number;
  rootPath: string;
  activePaths: string[];
  hadErrors: boolean;
}

interface CarouselDiscovery {
  posts: PendingCarouselPost[];
  scopes: CarouselDiscoveryScope[];
}

class SourcePathAccessError extends Error {
  constructor(targetPath: string, cause: unknown) {
    super(`Cannot inspect indexed source ${targetPath}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'SourcePathAccessError';
  }
}

class CarouselReconciliationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CarouselReconciliationError';
  }
}

interface IndexedFileReference {
  absolutePath: string;
  relativePath: string;
}

interface StatIndexedFilesResult {
  activeRelativePaths: string[];
  discoveredFiles: IndexedFileCandidate[];
  folderHadErrors: boolean;
}

interface SourceFolderScanResult {
  folder: FolderRecord | null;
  sourceFolderPath: string;
  discoveredDirectImages: boolean;
  wroteFolder: boolean;
  scannedFiles: number;
  newFiles: number;
  updatedFiles: number;
  removedFiles: number;
  unchangedFiles: number;
  refreshedUnchangedRows: number;
  skippedUnchangedRows: number;
  usedFolderShortcut: boolean;
  folderHadErrors?: boolean;
}

interface ImageProcessingContext {
  galleryRootChanged: boolean;
  hasStoredGalleryRoot: boolean;
  avifMetadataRepairPending: boolean;
  moveReconciliationEnabled: boolean;
  claimedMoveImageIds: Set<number>;
  rebuildDerivativeReuseIndex?: RebuildDerivativeReuseIndex;
  carouselSourceIndex?: Map<string, ReturnType<typeof postRepository.listCarouselSourceImages>>;
  admissionContentReview?: boolean;
  deferredAbsences?: DeferredAbsencePlan;
}

interface RebuildDerivativeReuseIndex {
  byRelativePath: Map<string, ImageRecord>;
  bySignature: Map<string, ImageRecord[]>;
  claimedImageIds: Set<number>;
}

interface FullScanMetrics {
  folderShortcutHits: number;
  folderShortcutImagesSkipped: number;
  folderShortcutMisses: number;
  folderWritesCommitted: number;
  folderWritesSkipped: number;
  unchangedFiles: number;
  unchangedFilesQueuedForDerivativeVerification: number;
  unchangedFilesSkippedDerivativeVerification: number;
  unchangedRowsRefreshed: number;
  unchangedRowsSkippedRefresh: number;
  discoveryDurationMs: number;
  derivativeJobsQueued: number;
  removedFolderStateRows: number;
}

interface DerivativeProcessingSummary {
  durationMs: number;
  generatedPreviews: number;
  generatedThumbnails: number;
  queuedJobs: number;
}

interface FullScanContextOptions {
  rebuildDerivativeReuseIndex?: RebuildDerivativeReuseIndex;
  isLibraryRebuild?: boolean;
  preservedLibraryIdentity?: { libraryId: string; createdAt: string } | null;
  creatorNames?: string[];
  workFolderName?: string;
  confirmMissingDigest?: string;
  confirmTtlMs?: number;
  deferFinishProgress?: boolean;
}

type ScanPhase = 'idle' | 'migration' | 'discovery' | 'derivatives';
export type ScanOperation =
  | DerivativeMigrationOperation
  | 'discovering_media'
  | 'generating_thumbnail'
  | 'generating_preview'
  | 'generating_thumbnail_and_preview';
type StartupAction = 'scan' | 'idle' | 'blocked';

export interface ScanProgressSnapshot {
  isScanning: boolean;
  scanReason: string | null;
  phase: ScanPhase;
  startedAt: string | null;
  runId: number | null;
  migrationTotalRows: number;
  processedMigrationRows: number;
  migratedDerivativeFiles: number;
  missingDerivativeFiles: number;
  repairedDerivativeFiles: number;
  backfilledAssetKeys: number;
  discoveredFolders: number;
  processedFolders: number;
  discoveredImages: number;
  processedImages: number;
  queuedDerivativeJobs: number;
  processedDerivativeJobs: number;
  generatedThumbnails: number;
  generatedPreviews: number;
  currentOperation: ScanOperation | null;
  currentFile: string | null;
  currentPhaseMessage: string | null;
  currentFolder: string | null;
  lastCompletedScan: ScanRunRecord | null;
  operation?: ScanOperationSnapshot;
}

const discoveryLimit = pLimit(appConfig.scanDiscoveryConcurrency);
const derivativeLimit = pLimit(appConfig.scanDerivativeConcurrency);
const SCAN_COMMIT_CHUNK_SIZE = 100;
const HEARTBEAT_INTERVAL_MS = 5000;
const DERIVATIVE_CACHE_KEEP_FILE = '.gitkeep';
const ROOT_DISCOVERY_LABEL = '(root)';
const CURRENT_AVIF_METADATA_REPAIR_VERSION = '1';
const MAX_SCAN_ERROR_TEXT_LENGTH = 8000;
const MAX_SCAN_ERROR_LINE_LENGTH = 2000;
export const LIBRARY_REBUILD_REQUIRED_MESSAGE =
  'Library rebuild required before scanning because the configured gallery root changed.';

function createEmptySummary(): ScanSummary {
  return {
    status: 'completed',
    scanned_files: 0,
    new_files: 0,
    updated_files: 0,
    removed_files: 0,
    error_text: null,
    warning_count: 0,
    warning_text: null
  };
}

function createIdleProgress(lastCompletedScan: ScanRunRecord | null = null): ScanProgressSnapshot {
  return {
    isScanning: false,
    scanReason: null,
    phase: 'idle',
    startedAt: null,
    runId: null,
    migrationTotalRows: 0,
    processedMigrationRows: 0,
    migratedDerivativeFiles: 0,
    missingDerivativeFiles: 0,
    repairedDerivativeFiles: 0,
    backfilledAssetKeys: 0,
    discoveredFolders: 0,
    processedFolders: 0,
    discoveredImages: 0,
    processedImages: 0,
    queuedDerivativeJobs: 0,
    processedDerivativeJobs: 0,
    generatedThumbnails: 0,
    generatedPreviews: 0,
    currentOperation: null,
    currentFile: null,
    currentPhaseMessage: null,
    currentFolder: null,
    lastCompletedScan
  };
}

function getDiscoveryPhaseMessage(scanReason: string | null): string {
  if (scanReason === 'rebuild-thumbnails') {
    return 'Loading indexed media before thumbnail regeneration starts.';
  }

  if (scanReason === 'rebuild') {
    return 'Discovering folders and media for the current gallery root.';
  }

  return 'Discovering folders and media...';
}

function getMigrationPhaseMessage(): string {
  return 'Upgrading legacy thumbnails and previews before indexing starts.';
}

function getDerivativePhaseMessage(scanReason: string | null): string {
  if (scanReason === 'rebuild-thumbnails') {
    return 'Generating feed thumbnails, profile thumbnails, and video posters.';
  }

  if (scanReason === 'rebuild') {
    return 'Generating any missing thumbnails and previews for the rebuilt library.';
  }

  return 'Generating thumbnails and previews for queued changes.';
}

function getDerivativeOperationForJob(job: DerivativeJob): ScanOperation {
  if (job.kind === 'thumbnail') {
    return 'generating_thumbnail';
  }

  return job.previewPath ? 'generating_thumbnail_and_preview' : 'generating_preview';
}

function formatElapsed(startedAt: string | null): string {
  if (!startedAt) {
    return '00:00';
  }

  const elapsedMs = Math.max(0, Date.now() - Date.parse(startedAt));
  const totalSeconds = Math.floor(elapsedMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function elapsedMilliseconds(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}

function formatStep(label: string, value: string | number): string {
  return `${label} ${value}`;
}

function formatDuration(durationMs: number): string {
  return `${durationMs}ms`;
}

function formatToggle(value: boolean): string {
  return value ? 'yes' : 'no';
}

function joinLogParts(parts: Array<string | null | undefined>): string {
  return parts.filter((part): part is string => Boolean(part)).join(' | ');
}

function createReusableDerivativeSignature(fileSize: number, mtimeMs: number, extension: string): string {
  return `${fileSize}:${Math.round(mtimeMs)}:${extension.toLowerCase()}`;
}

function sanitizeReportFilenamePart(value: string): string {
  const sanitized = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  return sanitized.length > 0 ? sanitized.slice(0, 48) : 'scan';
}

function formatScanError(relativePath: string, message: string, options: { sourcePath?: string | null } = {}): string {
  const sourcePath = options.sourcePath ? normalizePath(options.sourcePath) : null;
  return sourcePath ? `${relativePath}: ${message} (source: ${sourcePath})` : `${relativePath}: ${message}`;
}

function truncateScanErrorLine(value: string): string {
  if (value.length <= MAX_SCAN_ERROR_LINE_LENGTH) {
    return value;
  }

  return `${value.slice(0, MAX_SCAN_ERROR_LINE_LENGTH - 15)}...[truncated]`;
}

class ScanErrorCollector {
  private readonly reportPath: string;
  private readonly sampleLines: string[] = [];
  private sampleLength = 0;
  private stream: fsSync.WriteStream | null = null;
  private reportError: string | null = null;
  private operationalFailure = false;
  private readonly contentFailures = new Set<string>();
  count = 0;
  operationalErrorCount = 0;

  constructor(
    private readonly runId: number,
    private readonly reason: string,
    private readonly issueType: 'error' | 'warning' = 'error'
  ) {
    this.reportPath = path.join(
      appConfig.scanErrorReportDir,
      `scan-${runId}-${sanitizeReportFilenamePart(reason)}-${issueType}s.log`
    );
  }

  get hasErrors(): boolean {
    return this.count > 0;
  }

  get hasIssues(): boolean {
    return this.count > 0;
  }

  get sampleText(): string {
    return this.sampleLines.join('\n');
  }

  get hasOnlyContentFailures(): boolean {
    return this.hasErrors && this.contentFailures.size > 0 && !this.operationalFailure;
  }

  markOperationalFailure(): void {
    this.operationalFailure = true;
  }

  isKnownContentFailure(relativePath: string): boolean {
    return this.contentFailures.has(normalizePath(relativePath));
  }

  async add(error: string, cause?: unknown): Promise<string> {
    if (cause instanceof MediaContentError) {
      this.contentFailures.add(normalizePath(cause.relativePath));
    } else {
      this.markOperationalFailure();
      this.operationalErrorCount += 1;
    }
    const normalizedError = truncateScanErrorLine(error.replace(/\s+/g, ' ').trim());
    this.count += 1;
    this.rememberSample(normalizedError);
    await this.write(`${this.count}. ${normalizedError}\n`);
    return normalizedError;
  }

  async finalize(summary: ScanSummary): Promise<{ reportPath: string | null; errorMessage: string | null } | null> {
    if (!this.hasErrors) {
      return null;
    }

    await this.write([
      '',
      'Summary:',
      `Status: ${summary.status}`,
      `${this.issueType === 'warning' ? 'Warning' : 'Error'} count: ${this.count}`,
      `Scanned files: ${summary.scanned_files}`,
      `New files: ${summary.new_files}`,
      `Updated files: ${summary.updated_files}`,
      `Removed files: ${summary.removed_files}`,
      ''
    ].join('\n'));

    if (this.stream) {
      await new Promise<void>((resolve) => {
        this.stream?.end(resolve);
      });
    }

    if (this.reportError) {
      return {
        reportPath: null,
        errorMessage: this.reportError
      };
    }

    return {
      reportPath: this.reportPath,
      errorMessage: null
    };
  }

  private rememberSample(error: string): void {
    if (this.sampleLength >= MAX_SCAN_ERROR_TEXT_LENGTH) {
      return;
    }

    const nextLineLength = error.length + (this.sampleLines.length > 0 ? 1 : 0);
    if (this.sampleLength + nextLineLength > MAX_SCAN_ERROR_TEXT_LENGTH) {
      const remaining = MAX_SCAN_ERROR_TEXT_LENGTH - this.sampleLength - (this.sampleLines.length > 0 ? 1 : 0);
      if (remaining > 0) {
        this.sampleLines.push(error.slice(0, remaining));
        this.sampleLength = MAX_SCAN_ERROR_TEXT_LENGTH;
      }
      return;
    }

    this.sampleLines.push(error);
    this.sampleLength += nextLineLength;
  }

  private ensureStream(): fsSync.WriteStream | null {
    if (this.stream || this.reportError) {
      return this.stream;
    }

    try {
      fsSync.mkdirSync(appConfig.scanErrorReportDir, { recursive: true });
      this.stream = fsSync.createWriteStream(this.reportPath, {
        flags: 'w',
        mode: 0o600
      });
      this.stream.on('error', (error) => {
        this.markOperationalFailure();
        this.reportError = error.message;
      });
      this.stream.write([
        'Foldergram scan error report',
        `Generated at: ${new Date().toISOString()}`,
        `Run ID: ${this.runId}`,
        `Reason: ${this.reason}`,
        `Gallery root: ${normalizePath(appConfig.galleryRoot)}`,
        '',
        'Errors:',
        ''
      ].join('\n'));
    } catch (error) {
      this.markOperationalFailure();
      this.reportError = error instanceof Error ? error.message : String(error);
      this.stream = null;
    }

    return this.stream;
  }

  private async write(value: string): Promise<void> {
    const stream = this.ensureStream();
    if (!stream || this.reportError) {
      return;
    }

    await new Promise<void>((resolve) => {
      stream.write(value, (error?: Error | null) => {
        if (error) {
          this.markOperationalFailure();
          this.reportError = error.message;
        }
        resolve();
      });
    });
  }
}

function sameMediaSourceIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode
    && left.nlink === right.nlink && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

/** Missing index rows may stop this work only when every missing path has a diagnosed content failure. */
class MediaContentReviewStop extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = 'MediaContentReviewStop';
  }
}

export class ScanBusyError extends Error {
  constructor(message = 'A scan is already in progress.') {
    super(message);
    this.name = 'ScanBusyError';
  }
}

export interface EnqueueScanOptions extends Partial<FullScanOptions> {
  rejectIfBusy?: boolean;
  beforeEnqueue?: () => void;
  confirmMissingDigest?: string;
  confirmTtlMs?: number;
  /** Internal single-lock continuation used by scanAllAndRefreshCatalog(). */
  __afterTrustedScanLocked?: (summary: ScanSummary) => Promise<void>;
}

class ScannerService {
  private queue = Promise.resolve<ScanSummary>(createEmptySummary());
  private activeOrQueuedJobs = 0;
  private progress = createIdleProgress(null);
  private progressHydrated = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private activeOperation: LocalScanOperation | null = null;
  private terminalOperation: LocalScanOperation | null = null;

  private scanTask<T>(task: () => Promise<T>): Promise<T> {
    return this.activeOperation?.run(task) ?? task();
  }

  private async runDiscoveryTasks<T>(items: T[], task: (item: T) => Promise<void>): Promise<void> {
    if (items.length === 0) {
      return;
    }

    if (appConfig.scanMediaErrorMode === 'fail') {
      for (const item of items) {
        await this.scanTask(() => task(item));
      }
      return;
    }

    const iterator = items.values();
    const workerCount = Math.min(items.length, appConfig.scanDiscoveryConcurrency);
    const workers = Array.from({ length: workerCount }, async () => {
      let failure: unknown;
      for (let next = iterator.next(); !next.done; next = iterator.next()) {
        try {
          await this.scanTask(() => discoveryLimit(() => task(next.value)));
        } catch (error) {
          if (error instanceof ScanCancelledError) {
            throw error;
          }
          failure ??= error;
        }
      }
      if (failure) {
        throw failure;
      }
    });

    const results = await Promise.allSettled(workers);
    await this.activeOperation?.checkpoint();
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') {
      throw failure.reason;
    }
  }

  controlOperation(id: string, action: ScanControl): ScanOperationSnapshot {
    const operation = this.activeOperation ?? this.terminalOperation;
    if (!operation || operation.id !== id) {
      throw new ScanControlError('That scan operation is no longer current.');
    }
    operation.control(action);
    return operation.snapshot;
  }

  stopActiveOperationForShutdown(): void {
    const operation = this.activeOperation;
    if (operation?.controls.includes('cancel')) {
      operation.control('cancel');
    }
  }

  private markDerivativeRepairPending(): void {
    if (appConfig.derivativeMode !== 'lazy') {
      appSettingsRepository.set(SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY, '1');
    }
  }

  private async removeStaleDerivativeFileBestEffort(targetPath: string): Promise<void> {
    try {
      await fs.rm(targetPath, { force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code === 'EBUSY' || code === 'EPERM') {
        log.diagnostic(
          joinLogParts([
            'Stale derivative invalidation skipped (file busy)',
            formatStep('code', code),
            formatStep('path', normalizePath(targetPath))
          ])
        );
        return;
      }
      throw error;
    }
  }

  private ensureProgressHydrated(): void {
    if (this.progressHydrated) {
      return;
    }
    this.progressHydrated = true;
    if (!this.progress.isScanning && this.progress.lastCompletedScan === null) {
      this.progress.lastCompletedScan = scanRunRepository.latestCompleted() ?? null;
    }
  }

  getProgress(): ScanProgressSnapshot {
    this.ensureProgressHydrated();
    const operation = this.activeOperation ?? this.terminalOperation;
    return {
      ...this.progress,
      ...(operation ? { operation: operation.snapshot } : {}),
      ...(this.activeOperation
        ? {
            isScanning: true,
            scanReason: this.activeOperation.reason,
            phase: this.progress.phase === 'idle' ? 'discovery' as const : this.progress.phase,
            startedAt: this.activeOperation.startedAt
          }
        : {}),
      lastCompletedScan: this.progress.lastCompletedScan ? { ...this.progress.lastCompletedScan } : null
    };
  }

  isLibraryRebuildRequired(): boolean {
    return appSettingsRepository.get(LIBRARY_REBUILD_REQUIRED_SETTING_KEY) === '1';
  }

  shouldTreatCarouselsAsFolders(): boolean {
    return parseTreatCarouselsAsFoldersSetting(
      appSettingsRepository.get(TREAT_CAROUSELS_AS_FOLDERS_SETTING_KEY)
    );
  }

  handleStartup(reason = 'startup'): StartupAction {
    assertStoragePersistentWritable(storageService, 'startup library scan');
    const options = resolveFullScanOptions({
      repairUnchangedDerivatives: false,
      allowDerivativeMigration: false
    });
    const currentGalleryRoot = normalizePath(appConfig.galleryRoot);
    const storedGalleryRoot = appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
    const normalizedStoredGalleryRoot = storedGalleryRoot ? normalizePath(storedGalleryRoot) : null;
    const hasStoredGalleryRoot = normalizedStoredGalleryRoot !== null;
    const galleryRootChanged = normalizedStoredGalleryRoot !== null
      ? !areGalleryRootsEquivalent(normalizedStoredGalleryRoot, currentGalleryRoot)
      : true;
    const hasIndexedFolders = folderRepository.hasAny();

    if (galleryRootChanged && normalizedStoredGalleryRoot && hasIndexedFolders) {
      const relocationValidation = libraryRelocationService.validateCurrentGalleryRoot();

      if (relocationValidation.status === 'validated') {
        this.clearLibraryRebuildRequirement();
        appSettingsRepository.set(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY, currentGalleryRoot);
        libraryIdentityService.ensureOrRefreshAfterScan(databaseManager.connection, appConfig.galleryRoot);
        log.info(
          joinLogParts([
            'Gallery root relocation validated',
            formatStep('previous', normalizedStoredGalleryRoot),
            formatStep('current', currentGalleryRoot),
            formatStep('checked', relocationValidation.checked),
            formatStep('refreshed', relocationValidation.refreshed)
          ])
        );
      } else {
        this.markLibraryRebuildRequired(normalizedStoredGalleryRoot);
        log.info(
          joinLogParts([
            'Startup scan deferred',
            'rebuild required',
            formatStep('previous', normalizedStoredGalleryRoot),
            formatStep('current', currentGalleryRoot),
            relocationValidation.status === 'failed' ? relocationValidation.reason : null
          ])
        );
        return 'blocked';
      }
    }

    if (!galleryRootChanged || !hasStoredGalleryRoot || !hasIndexedFolders) {
      this.clearLibraryRebuildRequirement();
    }

    if (!hasIndexedFolders) {
      log.info(
        joinLogParts([
          'Startup scan queued',
          formatStep('reason', reason),
          formatStep('repair-derivatives', formatToggle(options.repairUnchangedDerivatives))
        ])
      );
      void this.scanAll(reason, options).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.error(`Startup scan failed (${reason})`, message);
      });
      return 'scan';
    }

    const pendingDerivativeMigrationRows = imageRepository.countPendingDerivativeMigrationRows();
    const requiresDerivativeMigration = pendingDerivativeMigrationRows > 0;

    if (requiresDerivativeMigration) {
      log.info(
        joinLogParts([
          'Startup scan skipped',
          formatStep('reason', reason),
          formatStep('pending-legacy-derivatives', pendingDerivativeMigrationRows),
          'waiting for a manual library scan'
        ])
      );
      return 'idle';
    }

    log.info(
      joinLogParts([
        'Startup scan skipped',
        formatStep('reason', reason),
        'using existing index'
      ])
    );
    return 'idle';
  }

  private resolveScanRunResult(summary: ScanSummary): ScanRunResult | undefined {
    const run =
      summary.runId !== undefined
        ? scanRunRepository.getById(summary.runId)
        : scanRunRepository.latest();
    if (!run) {
      return undefined;
    }
    return {
      ...run,
      ...(summary.identityState !== undefined ? { identityState: summary.identityState } : {}),
      ...(summary.discoveryTrusted !== undefined ? { discoveryTrusted: summary.discoveryTrusted } : {}),
      ...(summary.safetyGuard !== undefined ? { safetyGuard: summary.safetyGuard } : {})
    };
  }

  async scanAll(reason = 'manual', options: EnqueueScanOptions = {}): Promise<ScanRunResult | undefined> {
    shutdownCoordinator.assertNotDraining('library scan');
    assertPrimaryOnlyOperationSupportedIn6A(databaseManager.connection, 'Full library scan');
    const resolvedOptions = resolveFullScanOptions({
      allowDerivativeMigration: reason !== 'startup' && !reason.startsWith('watcher'),
      ...options
    });

    const summary = await this.enqueue(reason, async () => {
      const deferFinishProgress = Boolean(options.__afterTrustedScanLocked);
      try {
        const scanSummary = await this.performFullScan(reason, resolvedOptions, {
          confirmMissingDigest: options.confirmMissingDigest,
          confirmTtlMs: options.confirmTtlMs,
          deferFinishProgress
        });
        if (
          options.__afterTrustedScanLocked
          && scanSummary.status === 'completed'
          && scanSummary.discoveryTrusted === true
          && !scanSummary.safetyGuard?.blocked
        ) {
          this.setProgress({
            currentOperation: null,
            currentFile: null,
            currentFolder: null,
            currentPhaseMessage: 'Refreshing archive catalog...'
          });
          await options.__afterTrustedScanLocked(scanSummary);
        }
        return scanSummary;
      } finally {
        if (deferFinishProgress) {
          this.finishProgress();
        }
      }
    }, options);
    return this.resolveScanRunResult(summary);
  }

  /**
   * Executes a full library scan AND (only if trusted & completed) refreshes the
   * archive catalog inside ONE non-reentrant maintenanceOperationLock + admission-barrier
   * session, re-verifying root presence and identity before catalog reconciliation writes.
   */
  async scanAllAndRefreshCatalog(
    reason = 'manual',
    options: ScanAndRefreshCatalogOptions = {}
  ): Promise<ScanAndRefreshCatalogResult> {
    let archiveCatalog: ArchiveCatalogPipelineResult | null = null;
    let catalogError: Error | null = null;
    let catalogSafetyGuard: ScanSafetyGuardReport | null = null;

    const lastScan = await this.scanAll(reason, {
      ...options,
      __afterTrustedScanLocked: async (scanSummary) => {
        try {
          const postPreflight = libraryIdentityService.preflight();
          if (
            postPreflight.blocking
            || (scanSummary.verifiedAnchorFingerprint
              && postPreflight.anchorFingerprint
              && postPreflight.anchorFingerprint !== scanSummary.verifiedAnchorFingerprint)
          ) {
            throw new CatalogReconcileSafetyError(
              `账本刷新前图库根复核失败（${postPreflight.reasonCode ?? postPreflight.state}），已中止 LocalWork 停用与缺失任务规划。`
            );
          }

          archiveCatalog = await new ArchiveCatalogPipelineService().refreshAfterGalleryScan({
            ...options.catalogOptions,
            expectedTopLevelDirNames: scanSummary.verifiedTopLevelDirNames ?? postPreflight.actualTopLevelDirNames,
            ...(scanSummary.verifiedWorkRelativePaths !== undefined
              ? { expectedWorkRelativePaths: scanSummary.verifiedWorkRelativePaths }
              : {}),
            verifyGalleryRootIdentity: true
          });
        } catch (error) {
          catalogError = error instanceof Error ? error : new Error(String(error));
          if (error instanceof CatalogReconcileSafetyError) {
            const currentPreflight = libraryIdentityService.preflight();
            catalogSafetyGuard = {
              blocked: true,
              code: 'CATALOG_ROOT_REVERIFY_FAILED',
              rule: 'CATALOG_REVERIFY',
              message: error.message,
              identityState: currentPreflight.state,
              canConfirm: false,
              missingDigest: null,
              missingDigestExpiresAt: null,
              partialWriteWithoutAbsenceCommit: false,
              metrics: {
                indexedActiveCreators: currentPreflight.indexedTopLevelCount,
                discoveredActiveCreators: currentPreflight.matchedTopLevelCount,
                unexplainedMissingCreators: Math.max(0, currentPreflight.indexedTopLevelCount - currentPreflight.matchedTopLevelCount),
                indexedActiveWorks: 0,
                unexplainedMissingWorks: 0,
                wipedCreators: [],
                ioErrorCount: 0
              }
            };
          }
        }
      }
    });

    const safetyGuard = lastScan?.safetyGuard ?? catalogSafetyGuard;
    const discoveryTrusted = Boolean(lastScan?.discoveryTrusted) && catalogError === null && !safetyGuard?.blocked;
    return {
      lastScan,
      archiveCatalog,
      discoveryTrusted,
      safetyGuard,
      catalogError
    };
  }

  async scanCosCreators(
    creatorNames: string[],
    reason = 'local-ingest',
    options: EnqueueScanOptions & { workFolderName?: string } = {}
  ): Promise<CosCreatorScanResult | undefined> {
    assertPrimaryOnlyOperationSupportedIn6A(databaseManager.connection, 'Creator-scoped scan');
    if (!appConfig.cosGalleryMode) {
      throw new Error('Creator-scoped scans are only available in CosGallery mode');
    }
    const normalizedCreatorNames = [...new Set(creatorNames.map((name) => normalizePath(name).trim()).filter(Boolean))];
    if (
      normalizedCreatorNames.length === 0
      || normalizedCreatorNames.some((name) => name === '.' || name === '..' || name.includes('/'))
    ) {
      throw new Error('Creator-scoped scans require one or more direct gallery-root directory names');
    }
    if (options.workFolderName !== undefined) {
      if (normalizedCreatorNames.length !== 1) {
        throw new Error('Work-scoped scans require exactly one creator');
      }
      await this.validateWorkScanScope(normalizedCreatorNames[0]!, options.workFolderName);
    }
    const resolvedOptions = resolveFullScanOptions({
      repairUnchangedDerivatives: false,
      allowDerivativeMigration: false,
      ...options
    });
    const summary = await this.enqueue(
      reason,
      async () => this.performFullScan(reason, resolvedOptions, {
        creatorNames: normalizedCreatorNames,
        workFolderName: options.workFolderName,
        confirmMissingDigest: options.confirmMissingDigest,
        confirmTtlMs: options.confirmTtlMs
      }),
      options
    );
    // Use this queued job's run, never the latest row from an unrelated queued scan.
    const run = this.resolveScanRunResult(summary);
    return run && summary.admissionIssue ? { ...run, admissionIssue: summary.admissionIssue } : run;
  }

  private async validateWorkScanScope(creatorName: string, workFolderName: string): Promise<void> {
    const isDirectName = (name: string) => Boolean(name)
      && name === name.trim()
      && name !== '.' && name !== '..'
      && !name.endsWith('.')
      && !/[\\/:\0]/u.test(name);
    if (!isDirectName(creatorName) || !isDirectName(workFolderName)) {
      throw new Error('Work-scoped scans require direct creator and work directory names');
    }
    const compared = (value: string) => process.platform === 'win32' ? value.toLocaleLowerCase() : value;
    const storedGalleryRoot = appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
    if (storedGalleryRoot && !areGalleryRootsEquivalent(storedGalleryRoot, appConfig.galleryRoot)) {
      throw new Error('Work-scoped scans require a full scan after the gallery root changes');
    }
    const creatorPath = path.join(appConfig.galleryRoot, creatorName);
    const workPath = path.join(creatorPath, workFolderName);
    const rootRealPath = await fs.realpath(appConfig.galleryRoot);
    const directories: Array<[string, string]> = [
      [creatorPath, rootRealPath],
      [workPath, path.join(rootRealPath, creatorName)]
    ];
    for (const [directory, parent] of directories) {
      const stats = await fs.lstat(directory);
      const realPath = await fs.realpath(directory);
      if (!stats.isDirectory() || stats.isSymbolicLink()
        || compared(path.dirname(realPath)) !== compared(parent)) {
        throw new Error('Work-scoped scans require regular direct-child directories inside the gallery root');
      }
    }
    const relativePath = normalizePath(`${creatorName}/${workFolderName}`);
    if (isHiddenPath(relativePath) || this.isManagedGalleryPath(relativePath)
      || matchesExcludedFolder(relativePath, this.getEffectiveExcludedFolderRules())) {
      throw new Error('Work-scoped scan directory is excluded from the gallery');
    }
  }

  private assertRebuildIdentityAllowed(preflight: LibraryIdentityPreflightResult): void {
    if (
      preflight.state === 'missing_root'
      || preflight.state === 'topology_invalid'
      || preflight.state === 'empty_mismatch'
      || preflight.state === 'identity_mismatch'
      || preflight.state === 'unverified'
    ) {
      throw new LibraryRebuildBlockedError(
        preflight.reasonCode ?? 'LIBRARY_IDENTITY_MISMATCH',
        preflight.state,
        preflight.detail
          ?? preflight.sanitizedReason
          ?? 'Library rebuild blocked because the gallery root failed identity verification.'
      );
    }

    if (
      preflight.state === 'relocation_required'
      && preflight.indexedTopLevelCount > 0
      && preflight.actualTopLevelDirNames.length === 0
    ) {
      throw new LibraryRebuildBlockedError(
        'EMPTY_LIBRARY_ROOT',
        'empty_mismatch',
        `Library rebuild blocked because the relocated library root has 0 directories while ${preflight.indexedTopLevelCount} indexed top-level directory anchor(s) exist.`
      );
    }
  }

  async rebuildLibraryIndex(reason = 'rebuild'): Promise<ScanRunResult | undefined> {
    shutdownCoordinator.assertNotDraining('library index rebuild');
    assertPrimaryOnlyOperationSupportedIn6A(databaseManager.connection, 'Library index rebuild');
    maintenanceRepository.assertLibraryIndexResetAllowed();
    assertValidStorageTopology(buildAppStorageTopologySnapshot());
    const storageState = storageService.refreshAvailability();
    if (!storageState.libraryAvailable) {
      throw new Error(storageState.reason ?? 'Configured library storage is unavailable');
    }
    this.assertRebuildIdentityAllowed(libraryIdentityService.preflight());
    // Backup runs before queue/maintenance/admission locks, so a failed backup
    // cannot clear the index or deadlock recursively with the scan barrier.
    const { createPreRebuildRecoveryPoint } = await import('./application-recovery-service.js');
    await createPreRebuildRecoveryPoint();
    const resolvedOptions = resolveFullScanOptions({
      repairUnchangedDerivatives: false,
      forceNewFileDerivatives: false,
      allowDerivativeMigration: true
    });

    const summary = await this.enqueue(reason, async () => this.performLibraryRebuild(reason, resolvedOptions));
    return this.resolveScanRunResult(summary);
  }

  async rebuildThumbnails(reason = 'rebuild-thumbnails'): Promise<ScanRunResult | undefined> {
    shutdownCoordinator.assertNotDraining('thumbnail rebuild');
    assertPrimaryOnlyOperationSupportedIn6A(databaseManager.connection, 'Thumbnail rebuild');
    assertStoragePersistentWritable(storageService, 'thumbnail rebuild');
    if (this.isLibraryRebuildRequired()) {
      throw new Error(LIBRARY_REBUILD_REQUIRED_MESSAGE);
    }
    assertValidStorageTopology(buildAppStorageTopologySnapshot());
    const summary = await this.enqueue(reason, async () => this.performThumbnailRebuild(reason));
    return this.resolveScanRunResult(summary);
  }

  async scanChangedPaths(relativePaths: string[], reason = 'watcher'): Promise<ScanRunResult | undefined> {
    shutdownCoordinator.assertNotDraining('incremental library scan');
    assertPrimaryOnlyOperationSupportedIn6A(databaseManager.connection, 'Incremental library scan');
    if (relativePaths.length === 0) {
      return scanRunRepository.latest();
    }

    if (appConfig.cosGalleryMode) {
      const options = resolveFullScanOptions({
        repairUnchangedDerivatives: false,
        allowDerivativeMigration: false
      });
      const summary = await this.enqueue(reason, async () => this.performFullScan(reason, options));
      return this.resolveScanRunResult(summary);
    }

    const summary = await this.enqueue(reason, async () => this.performIncrementalScan(relativePaths, reason));
    return this.resolveScanRunResult(summary);
  }

  private async enqueue(reason: string, job: () => Promise<ScanSummary>, options: EnqueueScanOptions = {}): Promise<ScanSummary> {
    if (options.rejectIfBusy && this.activeOrQueuedJobs > 0) {
      throw new ScanBusyError();
    }

    this.activeOrQueuedJobs++;
    try {
      if (options.beforeEnqueue) {
        options.beforeEnqueue();
      }
      const operation = new LocalScanOperation(reason);
      const runWithMaintenanceLock = () => {
        if (shutdownCoordinator.isDraining()) {
          operation.finish('cancelled');
          throw new ServiceShuttingDownError(`Server is shutting down and cannot start ${reason} scan.`);
        }
        return maintenanceOperationLock.runExclusive(async () => {
          if (shutdownCoordinator.isDraining()) {
            operation.finish('cancelled');
            throw new ServiceShuttingDownError(`Server is shutting down and cannot start ${reason} scan.`);
          }
          return runWithAdmissionBarrier(databaseManager.connection, async () => {
            this.activeOperation = operation;
            operation.state = 'running';
            try {
              const { permanentDeletionService } = await import('./permanent-deletion-service.js');
              try {
                await permanentDeletionService.recoverPendingDeletionsWhileLocked();
              } catch (error) {
                log.error('Permanent deletion recovery failed; scan will continue', error);
              }
              const summary = await job();
              operation.finish(
                summary.status === 'cancelled'
                  ? 'cancelled'
                  : summary.status === 'failed' || summary.status === 'skipped_unavailable'
                    ? 'failed'
                    : 'completed'
              );
              return summary;
            } catch (error) {
              operation.finish(
                error instanceof ScanCancelledError || operation.isCancelling ? 'cancelled' : 'failed'
              );
              throw error;
            } finally {
              this.activeOperation = null;
              this.terminalOperation = operation;
              this.finishProgress();
            }
          });
        });
      };
      this.queue = this.queue.then(runWithMaintenanceLock, runWithMaintenanceLock);
      return await this.queue;
    } finally {
      this.activeOrQueuedJobs--;
    }
  }

  private beginProgress(reason: string, runId: number): void {
    this.progress = {
      ...createIdleProgress(this.progress.lastCompletedScan),
      isScanning: true,
      scanReason: reason,
      phase: 'discovery',
      startedAt: new Date().toISOString(),
      runId,
      currentOperation: 'discovering_media',
      currentPhaseMessage: getDiscoveryPhaseMessage(reason)
    };

    this.startHeartbeat();
    this.logProgress('started');
  }

  private updateMigrationProgress(progress: DerivativeMigrationProgress): void {
    this.setProgress({
      migrationTotalRows: progress.totalRows,
      processedMigrationRows: progress.processedRows,
      migratedDerivativeFiles: progress.movedFiles,
      missingDerivativeFiles: progress.missingFiles,
      repairedDerivativeFiles: progress.repairedFiles,
      backfilledAssetKeys: progress.backfilledAssetKeys,
      currentOperation: progress.currentOperation,
      currentFile: progress.currentFile,
      currentFolder: progress.currentFile ? getSourceFolderPathFromRelativePath(progress.currentFile) : null,
      currentPhaseMessage: progress.currentPhaseMessage
    });
  }

  private setProgress(patch: Partial<Omit<ScanProgressSnapshot, 'lastCompletedScan'>>): void {
    this.progress = {
      ...this.progress,
      ...patch
    };
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.logProgress('heartbeat');
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private logProgress(kind: 'started' | 'heartbeat' | 'folder' | 'phase' = 'heartbeat'): void {
    if (!this.progress.isScanning) {
      return;
    }

    if (kind === 'folder') {
      return;
    }

    const elapsed = formatElapsed(this.progress.startedAt);
    if (kind === 'started') {
      log.info(
        joinLogParts([
          'Scan started',
          formatStep('reason', this.progress.scanReason ?? 'unknown'),
          formatStep('phase', this.progress.phase),
          formatStep('elapsed', elapsed)
        ])
      );
      return;
    }

    if (this.progress.phase === 'derivatives') {
      log.info(
        joinLogParts([
          'Derivatives',
          formatStep('jobs', `${this.progress.processedDerivativeJobs}/${this.progress.queuedDerivativeJobs}`),
          formatStep('thumbnails', this.progress.generatedThumbnails),
          formatStep('previews', this.progress.generatedPreviews),
          this.progress.currentOperation ? formatStep('operation', this.progress.currentOperation) : null,
          this.progress.currentFile ? formatStep('file', this.progress.currentFile) : null,
          this.progress.currentFolder ? formatStep('current', this.progress.currentFolder) : null,
          formatStep('elapsed', elapsed)
        ])
      );
      return;
    }

    if (this.progress.phase === 'migration') {
      const totalRows = this.progress.migrationTotalRows || '?';
      log.info(
        joinLogParts([
          'Migration',
          formatStep('assets', `${this.progress.processedMigrationRows}/${totalRows}`),
          formatStep('backfilled', this.progress.backfilledAssetKeys),
          formatStep('moved', this.progress.migratedDerivativeFiles),
          formatStep('repaired', this.progress.repairedDerivativeFiles),
          formatStep('missing', this.progress.missingDerivativeFiles),
          this.progress.currentOperation ? formatStep('operation', this.progress.currentOperation) : null,
          this.progress.currentFile ? formatStep('file', this.progress.currentFile) : null,
          formatStep('elapsed', elapsed)
        ])
      );
      return;
    }

    log.info(
      joinLogParts([
        'Discovery',
        formatStep('folders', `${this.progress.processedFolders}/${this.progress.discoveredFolders}`),
        formatStep('images', `${this.progress.processedImages}/${this.progress.discoveredImages}`),
        this.progress.currentOperation ? formatStep('operation', this.progress.currentOperation) : null,
        this.progress.currentFolder ? formatStep('current', this.progress.currentFolder) : null,
        formatStep('elapsed', elapsed)
      ])
    );
  }

  private finishProgress(): void {
    this.stopHeartbeat();
    this.progressHydrated = true;
    this.progress = createIdleProgress(scanRunRepository.latestCompleted() ?? this.progress.lastCompletedScan);
    invalidateGalleryStatisticsCache();
  }

  private finishRun(runId: number, summary: ScanSummary): void {
    scanRunRepository.finish(runId, {
      ...summary,
      finished_at: new Date().toISOString()
    });
    invalidateGalleryStatisticsCache();
  }

  private async applyScanErrors(summary: ScanSummary, errors: ScanErrorCollector): Promise<void> {
    if (!errors.hasErrors) {
      return;
    }

    if (summary.status !== 'failed' && summary.status !== 'cancelled') {
      summary.status = 'completed_with_errors';
    }

    let reportNotice = '';
    const reportResult = await errors.finalize(summary);

    if (reportResult?.reportPath) {
      reportNotice = `\n\nFull error report: ${normalizePath(reportResult.reportPath)}`;
      log.info(
        joinLogParts([
          'Scan error report written',
          formatStep('errors', errors.count),
          formatStep('path', normalizePath(reportResult.reportPath))
        ])
      );
    } else if (reportResult?.errorMessage) {
      reportNotice = `\n\nUnable to write full error report: ${reportResult.errorMessage}`;
      log.error('Failed to write scan error report', reportResult.errorMessage);
    }

    reportNotice = reportNotice.slice(0, MAX_SCAN_ERROR_TEXT_LENGTH);
    const sampleLimit = MAX_SCAN_ERROR_TEXT_LENGTH - reportNotice.length;
    const failure = summary.status === 'failed' && summary.error_text ? `${summary.error_text}\n` : '';
    summary.error_text = `${`${failure}${errors.sampleText}`.slice(0, sampleLimit)}${reportNotice}`;
  }

  private async applyScanWarnings(summary: ScanSummary, warnings: ScanErrorCollector): Promise<void> {
    if (!warnings.hasIssues) {
      return;
    }

    summary.warning_count = warnings.count;
    let reportNotice = '';
    const reportResult = await warnings.finalize(summary);

    if (reportResult?.reportPath) {
      reportNotice = `\n\nFull warning report: ${normalizePath(reportResult.reportPath)}`;
      log.info(
        joinLogParts([
          'Scan warning report written',
          formatStep('warnings', warnings.count),
          formatStep('path', normalizePath(reportResult.reportPath))
        ])
      );
    } else if (reportResult?.errorMessage) {
      reportNotice = `\n\nUnable to write full warning report: ${reportResult.errorMessage}`;
      log.error('Failed to write scan warning report', reportResult.errorMessage);
    }

    const sampleLimit = Math.max(0, MAX_SCAN_ERROR_TEXT_LENGTH - reportNotice.length);
    summary.warning_text = `${warnings.sampleText.slice(0, sampleLimit)}${reportNotice}`;
  }

  private finishUnavailableRun(runId: number, reason: string, storageState = storageService.refreshAvailability()): ScanSummary {
    const isTopologyInvalid = storageState.galleryRootStatus === 'topology_invalid';
    const code: ScanSafetyGuardReasonCode = isTopologyInvalid ? 'LIBRARY_ROOT_TOPOLOGY_INVALID' : 'LIBRARY_ROOT_MISSING';
    const identityState: LibraryIdentityState = isTopologyInvalid ? 'topology_invalid' : 'missing_root';
    const message = storageState.reason ?? 'Configured library storage is unavailable';
    const safetyGuard: ScanSafetyGuardReport = {
      blocked: true,
      code,
      rule: 'IDENTITY',
      message,
      identityState,
      canConfirm: false,
      missingDigest: null,
      missingDigestExpiresAt: null,
      partialWriteWithoutAbsenceCommit: false,
      metrics: {
        indexedActiveCreators: 0,
        discoveredActiveCreators: 0,
        unexplainedMissingCreators: 0,
        indexedActiveWorks: 0,
        unexplainedMissingWorks: 0,
        wipedCreators: [],
        ioErrorCount: 0
      }
    };
    const summary: ScanSummary = {
      ...createEmptySummary(),
      runId,
      identityState,
      discoveryTrusted: false,
      safetyGuard,
      status: isTopologyInvalid ? 'failed' : 'skipped_unavailable',
      error_text: `[SAFETY_GUARD:${code}] ${message}`
    };

    this.finishRun(runId, summary);
    this.finishProgress();

    log.info(
      joinLogParts([
        `Skipped scan (${reason})`,
        isTopologyInvalid ? 'invalid library root topology' : 'storage unavailable',
        storageState.reason
      ])
    );

    return summary;
  }

  private finishIdentityBlockedRun(
    runId: number,
    reason: string,
    preflight: LibraryIdentityPreflightResult
  ): ScanSummary {
    const code: ScanSafetyGuardReasonCode = preflight.reasonCode ?? 'LIBRARY_IDENTITY_MISMATCH';
    const message = preflight.detail ?? preflight.sanitizedReason ?? 'Library root identity preflight failed.';
    const safetyGuard: ScanSafetyGuardReport = {
      blocked: true,
      code,
      rule: 'IDENTITY',
      message,
      identityState: preflight.state,
      canConfirm: false,
      missingDigest: null,
      missingDigestExpiresAt: null,
      partialWriteWithoutAbsenceCommit: false,
      metrics: {
        indexedActiveCreators: preflight.indexedTopLevelCount,
        discoveredActiveCreators: preflight.matchedTopLevelCount,
        unexplainedMissingCreators: Math.max(0, preflight.indexedTopLevelCount - preflight.matchedTopLevelCount),
        indexedActiveWorks: 0,
        unexplainedMissingWorks: 0,
        wipedCreators: [],
        ioErrorCount: 0
      }
    };
    const status = preflight.state === 'missing_root' ? 'skipped_unavailable' : 'failed';
    const summary: ScanSummary = {
      ...createEmptySummary(),
      runId,
      identityState: preflight.state,
      discoveryTrusted: false,
      safetyGuard,
      status,
      error_text: `[SAFETY_GUARD:${code}] ${message}`
    };

    this.finishRun(runId, summary);
    this.finishProgress();

    log.error(
      joinLogParts([
        `Blocked scan (${reason})`,
        formatStep('identity-state', preflight.state),
        formatStep('code', code),
        message
      ])
    );

    return summary;
  }

  private markLibraryRebuildRequired(previousGalleryRoot: string): void {
    appSettingsRepository.set(LIBRARY_REBUILD_REQUIRED_SETTING_KEY, '1');
    appSettingsRepository.set(PREVIOUS_GALLERY_ROOT_SETTING_KEY, previousGalleryRoot);
  }

  private clearLibraryRebuildRequirement(): void {
    appSettingsRepository.remove(LIBRARY_REBUILD_REQUIRED_SETTING_KEY);
    appSettingsRepository.remove(PREVIOUS_GALLERY_ROOT_SETTING_KEY);
  }

  private isAvifMetadataRepairPending(): boolean {
    return appSettingsRepository.get(AVIF_METADATA_REPAIR_VERSION_SETTING_KEY) !== CURRENT_AVIF_METADATA_REPAIR_VERSION;
  }

  private markAvifMetadataRepairComplete(): void {
    appSettingsRepository.set(AVIF_METADATA_REPAIR_VERSION_SETTING_KEY, CURRENT_AVIF_METADATA_REPAIR_VERSION);
  }

  private async resetDerivativeDirectory(targetDirectory: string): Promise<void> {
    await fs.mkdir(targetDirectory, { recursive: true });
    const entries = await fs.readdir(targetDirectory, { withFileTypes: true });
    await Promise.all(entries
      .filter((entry) => entry.name !== PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME)
      .map((entry) => fs.rm(path.join(targetDirectory, entry.name), { recursive: true, force: true })));
    await fs.writeFile(path.join(targetDirectory, DERIVATIVE_CACHE_KEEP_FILE), '');
  }

  private async clearThumbnailCache(): Promise<void> {
    await this.resetDerivativeDirectory(appConfig.thumbnailsDir);
  }

  private isManagedGalleryPath(relativePath: string): boolean {
    const fold = (value:string) => process.platform==='win32' ? value.toLocaleLowerCase() : value;
    const value = fold(normalizePath(relativePath));
    const removed = databaseManager.connection.prepare('SELECT relative_path FROM work_removal_paths').all() as Array<{relative_path:string}>;
    return removed.some(row => value === fold(row.relative_path) || value.startsWith(`${fold(row.relative_path)}/`))
      || matchesRelativeRoot(relativePath, appConfig.managedGalleryRelativeIgnores);
  }

  private getCustomExcludedFolderRules(): string[] {
    return parseExcludedFolderRulesFromSetting(appSettingsRepository.get(EXCLUDED_FOLDERS_SETTING_KEY));
  }

  private getEffectiveExcludedFolderRules(): string[] {
    return getEffectiveExcludedFolderRules({
      envRules: appConfig.galleryExcludedFolders,
      customRules: this.getCustomExcludedFolderRules()
    });
  }

  private shouldTreatStoriesAsFolders(): boolean {
    return parseTreatStoriesAsFoldersSetting(appSettingsRepository.get(TREAT_STORIES_AS_FOLDERS_SETTING_KEY));
  }

  private async walkMediaSourceFolders(
    currentAbsolutePath: string,
    onSourceFolder: (sourceFolder: SourceFolderCandidate) => Promise<void>,
    currentRelativePath: string | null = null,
    treatStoriesAsFolders = this.shouldTreatStoriesAsFolders(),
    treatCarouselsAsFolders = this.shouldTreatCarouselsAsFolders(),
    excludedFolderRules = this.getEffectiveExcludedFolderRules()
  ): Promise<void> {
    if (currentRelativePath && matchesExcludedFolder(currentRelativePath, excludedFolderRules)) {
      return;
    }

    this.setProgress({
      currentFolder: currentRelativePath ? normalizePath(currentRelativePath) : ROOT_DISCOVERY_LABEL
    });

    const entries = await this.scanTask(() => fs.readdir(currentAbsolutePath, { withFileTypes: true }))
      .catch((error: unknown) => {
        const filesystemError = error as NodeJS.ErrnoException;
        if (filesystemError.code === 'ENOENT') {
          return null;
        }

        throw error;
      });

    if (!entries) {
      return;
    }

    const childDirectories: Array<{ absolutePath: string; relativePath: string }> = [];
    let hasDirectImages = false;
    let hasCarouselDirectories = false;
    let hasStoriesDirectories = false;

    for (const entry of entries) {
      const relativeEntryPath = currentRelativePath ? `${currentRelativePath}/${entry.name}` : entry.name;
      if (isHiddenPath(relativeEntryPath)) {
        continue;
      }

      if (entry.isDirectory()) {
        if (this.isManagedGalleryPath(relativeEntryPath) || matchesExcludedFolder(relativeEntryPath, excludedFolderRules)) {
          continue;
        }

        if (!treatCarouselsAsFolders && isCarouselsFolderName(entry.name)) {
          hasCarouselDirectories = true;
        }
        if (!treatStoriesAsFolders && isStoriesFolderName(entry.name)) {
          hasStoriesDirectories = true;
        }

        childDirectories.push({
          absolutePath: path.join(currentAbsolutePath, entry.name),
          relativePath: relativeEntryPath
        });
        continue;
      }

      if (currentRelativePath && entry.isFile() && isSupportedMediaFile(entry.name)) {
        hasDirectImages = true;
      }
    }

    if (currentRelativePath && (hasDirectImages || (!treatCarouselsAsFolders && hasCarouselDirectories) || (!treatStoriesAsFolders && hasStoriesDirectories))) {
      const normalizedRelativePath = normalizePath(currentRelativePath);
      this.setProgress({
        discoveredFolders: this.progress.discoveredFolders + 1,
        currentFolder: normalizedRelativePath
      });
      await onSourceFolder({
        absolutePath: currentAbsolutePath,
        relativePath: normalizedRelativePath
      });
    }

    for (const childDirectory of childDirectories) {
      const childName = path.basename(childDirectory.relativePath);
      if (!treatStoriesAsFolders && currentRelativePath && hasDirectImages && isStoriesFolderName(childName)) {
        continue;
      }
      if (!treatCarouselsAsFolders && currentRelativePath && isCarouselsFolderName(childName)) {
        continue;
      }

      await this.walkMediaSourceFolders(
        childDirectory.absolutePath,
        onSourceFolder,
        childDirectory.relativePath,
        treatStoriesAsFolders,
        treatCarouselsAsFolders,
        excludedFolderRules
      );
    }
  }

  private clearIndexedFolder(
    sourceFolderPath: string,
    existingFolders: FolderRecord[],
    deferredAbsences?: DeferredAbsencePlan
  ): SourceFolderScanResult {
    const existingFolder = existingFolders.find(
      (folder) => normalizePath(folder.folder_path) === normalizePath(sourceFolderPath)
    );

    if (deferredAbsences) {
      if (existingFolder) {
        deferredAbsences.folderClears.push({
          folderId: existingFolder.id,
          folderPath: normalizePath(sourceFolderPath),
          postType: 'single'
        });
      }
      return {
        folder: existingFolder ?? null,
        sourceFolderPath,
        discoveredDirectImages: false,
        wroteFolder: false,
        scannedFiles: 0,
        newFiles: 0,
        updatedFiles: 0,
        removedFiles: 0,
        unchangedFiles: 0,
        refreshedUnchangedRows: 0,
        skippedUnchangedRows: 0,
        usedFolderShortcut: false
      };
    }

    const removedFiles = runInWriteTransaction(
      databaseManager.connection,
      'clear_indexed_folder',
      () => {
        const count = existingFolder ? imageRepository.markAllDeletedByFolder(existingFolder.id, 'single') : 0;

        if (existingFolder) {
          // Preserve manual avatar selections across scan-driven absences.
          folderRepository.syncAvatarSelection(existingFolder.id);
        }

        folderScanStateRepository.delete(sourceFolderPath);
        return count;
      }
    );

    return {
      folder: existingFolder ?? null,
      sourceFolderPath,
      discoveredDirectImages: false,
      wroteFolder: false,
      scannedFiles: 0,
      newFiles: 0,
      updatedFiles: 0,
      removedFiles,
      unchangedFiles: 0,
      refreshedUnchangedRows: 0,
      skippedUnchangedRows: 0,
      usedFolderShortcut: false
    };
  }

  private async scanSourceFolder(
    sourceFolder: SourceFolderCandidate,
    existingFolders: FolderRecord[],
    usedSlugs: Set<string>,
    folderScanStates: Map<string, FolderScanStateRecord>,
    derivativeJobs: Map<string, DerivativeJob>,
    errors: ScanErrorCollector,
    options: FullScanOptions,
    context: ImageProcessingContext
  ): Promise<SourceFolderScanResult> {
    const sourceFolderPath = normalizePath(sourceFolder.relativePath);
    const folderStartedAt = performance.now();
    const entries = await this.scanTask(() => fs.readdir(sourceFolder.absolutePath, { withFileTypes: true }))
      .catch((error: unknown) => {
        const filesystemError = error as NodeJS.ErrnoException;
        if (filesystemError.code === 'ENOENT') {
          return null;
        }

        throw error;
      });

    if (!entries) {
      return this.clearIndexedFolder(sourceFolderPath, existingFolders, context.deferredAbsences);
    }

    const imageFiles = entries.filter(
      (entry) => entry.isFile() && isSupportedMediaFile(entry.name) && !entry.name.startsWith('.')
    );

    if (imageFiles.length === 0) {
      return this.clearIndexedFolder(sourceFolderPath, existingFolders, context.deferredAbsences);
    }

    this.setProgress({
      currentFolder: sourceFolderPath,
      discoveredImages: this.progress.discoveredImages + imageFiles.length
    });

    const statResult = await this.statIndexedFiles(
      imageFiles.map((entry) => {
        const absolutePath = path.join(sourceFolder.absolutePath, entry.name);
        return {
          absolutePath,
          relativePath: getRelativeGalleryPath(appConfig.galleryRoot, absolutePath)
        };
      }),
      errors
    );

    const result = await this.scanIndexedFolderFiles({
      folderPath: sourceFolderPath,
      scannedFileCount: imageFiles.length,
      activeRelativePaths: statResult.activeRelativePaths,
      discoveredFiles: statResult.discoveredFiles,
      existingFolders,
      usedSlugs,
      folderScanStates,
      derivativeJobs,
      errors,
      options,
      context,
      logLabel: 'App folder indexed',
      folderHadErrors: statResult.folderHadErrors
    });

    log.info(
      joinLogParts([
        'App folder indexed',
        sourceFolderPath,
        formatStep('scanned', imageFiles.length),
        formatStep('new', result.newFiles),
        formatStep('updated', result.updatedFiles),
        formatStep('removed', result.removedFiles),
        formatStep('unchanged', result.unchangedFiles),
        formatStep('duration', formatDuration(elapsedMilliseconds(folderStartedAt)))
      ])
    );

    return result;
  }

  private async statIndexedFiles(files: IndexedFileReference[], errors: ScanErrorCollector, captureIdentity = false): Promise<StatIndexedFilesResult> {
    const activeRelativePaths: string[] = [];
    const discoveredFiles: IndexedFileCandidate[] = [];
    let folderHadErrors = false;
    const isWin32 = process.platform === 'win32';
    const activeMediaTrashPaths = new Set<string>(
      (
        databaseManager.connection
          .prepare('SELECT i.relative_path FROM media_trash_entries m JOIN images i ON i.id = m.image_id WHERE m.active = 1')
          .all() as Array<{ relative_path: string }>
      ).map((row) => {
        const normalized = normalizePath(row.relative_path);
        return isWin32 ? normalized.toLowerCase() : normalized;
      })
    );

    const statFile = async (file: IndexedFileReference) => {
      const normalizedRelativePath = normalizePath(file.relativePath);
      activeRelativePaths.push(normalizedRelativePath);
      // A user-recycled media original remains on disk but must not be indexed
      // back into the Post, including when it was the final visible member.
      if (
        activeMediaTrashPaths.size > 0 &&
        activeMediaTrashPaths.has(isWin32 ? normalizedRelativePath.toLowerCase() : normalizedRelativePath)
      ) {
        return;
      }
      if (this.isManagedGalleryPath(normalizedRelativePath)) return;

      try {
        const identityBefore = captureIdentity ? await fs.lstat(file.absolutePath, { bigint: true }) : undefined;
        const stats = await fs.stat(file.absolutePath);
        const sourceIdentity = captureIdentity ? await fs.lstat(file.absolutePath, { bigint: true }) : undefined;
        if (sourceIdentity && (!sourceIdentity.isFile() || sourceIdentity.isSymbolicLink() || sourceIdentity.nlink !== 1n
          || !identityBefore || !sameMediaSourceIdentity(identityBefore, sourceIdentity))) {
          throw new Error('Media source identity changed during discovery or is not a regular single-link file');
        }
        discoveredFiles.push({
          absolutePath: file.absolutePath,
          relativePath: normalizedRelativePath,
          stats,
          ...(sourceIdentity ? { sourceIdentity } : {})
        });
      } catch (error) {
        if (error instanceof ScanCancelledError) {
          throw error;
        }
        folderHadErrors = true;
        const message = error instanceof Error ? error.message : String(error);
        const detail = formatScanError(file.relativePath, message, {
          sourcePath: file.absolutePath
        });
        await errors.add(detail);
        this.setProgress({
          processedImages: this.progress.processedImages + 1
        });
        log.error(joinLogParts(['Failed to stat media during discovery', formatStep('file', file.relativePath), message]));

        if (appConfig.scanMediaErrorMode === 'fail') {
          throw new Error(detail);
        }
      }
    };

    await this.runDiscoveryTasks(files, statFile);

    return {
      activeRelativePaths,
      discoveredFiles,
      folderHadErrors
    };
  }

  private async collectRecursiveMediaFiles(
    currentAbsolutePath: string,
    currentRelativePath: string,
    excludedFolderRules: string[],
    isWorkRoot = false
  ): Promise<IndexedFileReference[]> {
    if (matchesExcludedFolder(currentRelativePath, excludedFolderRules)) {
      return [];
    }

    const entries = await this.scanTask(() => fs.readdir(currentAbsolutePath, { withFileTypes: true }))
      .catch((error: unknown) => {
        const filesystemError = error as NodeJS.ErrnoException;
        if (filesystemError.code === 'ENOENT') {
          return null;
        }

        throw error;
      });

    if (!entries) {
      return [];
    }

    const files: IndexedFileReference[] = [];

    for (const entry of entries) {
      const relativeEntryPath = normalizePath(`${currentRelativePath}/${entry.name}`);
      if (isHiddenPath(relativeEntryPath)) {
        continue;
      }

      if (entry.isDirectory()) {
        if (isWorkRoot && entry.name === RETAINED_ORIGINALS_DIRECTORY) continue;
        if (this.isManagedGalleryPath(relativeEntryPath) || matchesExcludedFolder(relativeEntryPath, excludedFolderRules)) {
          continue;
        }

        files.push(...await this.collectRecursiveMediaFiles(path.join(currentAbsolutePath, entry.name), relativeEntryPath, excludedFolderRules));
        continue;
      }

      if (entry.isFile() && isSupportedMediaFile(entry.name)) {
        files.push({
          absolutePath: path.join(currentAbsolutePath, entry.name),
          relativePath: relativeEntryPath
        });
      }
    }

    return files;
  }

  private async scanStoryFoldersForOwnerFolder(
    ownerFolder: FolderRecord,
    sourceFolder: SourceFolderCandidate,
    existingFolders: FolderRecord[],
    usedSlugs: Set<string>,
    folderScanStates: Map<string, FolderScanStateRecord>,
    derivativeJobs: Map<string, DerivativeJob>,
    errors: ScanErrorCollector,
    options: FullScanOptions,
    context: ImageProcessingContext,
    excludedFolderRules: string[]
  ): Promise<SourceFolderScanResult[]> {
    const ownerEntries = await this.scanTask(() => fs.readdir(sourceFolder.absolutePath, { withFileTypes: true }))
      .catch((error: unknown) => {
        const filesystemError = error as NodeJS.ErrnoException;
        if (filesystemError.code === 'ENOENT') {
          return null;
        }

        throw error;
      });

    if (!ownerEntries) {
      return [];
    }

    const storiesDirectory = ownerEntries.find((entry) => {
      if (!entry.isDirectory()) {
        return false;
      }

      const relativeEntryPath = normalizePath(`${sourceFolder.relativePath}/${entry.name}`);
      return (
        !isHiddenPath(relativeEntryPath) &&
        !this.isManagedGalleryPath(relativeEntryPath) &&
        !matchesExcludedFolder(relativeEntryPath, excludedFolderRules) &&
        isStoriesFolderName(entry.name)
      );
    });

    if (!storiesDirectory) {
      return [];
    }

    const storiesAbsolutePath = path.join(sourceFolder.absolutePath, storiesDirectory.name);
    const storiesRelativePath = normalizePath(`${sourceFolder.relativePath}/${storiesDirectory.name}`);
    const storiesEntries = await this.scanTask(() => fs.readdir(storiesAbsolutePath, { withFileTypes: true }))
      .catch((error: unknown) => {
        const filesystemError = error as NodeJS.ErrnoException;
        if (filesystemError.code === 'ENOENT') {
          return null;
        }

        throw error;
      });

    if (!storiesEntries) {
      return [];
    }

    const storyResults: SourceFolderScanResult[] = [];
    const directStoryFiles = storiesEntries
      .filter((entry) => entry.isFile() && isSupportedMediaFile(entry.name) && !entry.name.startsWith('.'))
      .map((entry) => ({
        absolutePath: path.join(storiesAbsolutePath, entry.name),
        relativePath: normalizePath(`${storiesRelativePath}/${entry.name}`)
      }));

    if (directStoryFiles.length > 0) {
      const startedAt = performance.now();
      this.setProgress({
        currentFolder: storiesRelativePath,
        discoveredImages: this.progress.discoveredImages + directStoryFiles.length
      });
      const statResult = await this.statIndexedFiles(directStoryFiles, errors);
      const result = await this.scanIndexedFolderFiles({
        folderPath: storiesRelativePath,
        scannedFileCount: directStoryFiles.length,
        activeRelativePaths: statResult.activeRelativePaths,
        discoveredFiles: statResult.discoveredFiles,
        existingFolders,
        usedSlugs,
        folderScanStates,
        derivativeJobs,
        errors,
        options,
        context,
        logLabel: 'Story root indexed',
        role: 'story_root',
        storyOwnerFolderId: ownerFolder.id,
        folderHadErrors: statResult.folderHadErrors
      });

      log.info(
        joinLogParts([
          'Story root indexed',
          storiesRelativePath,
          formatStep('scanned', directStoryFiles.length),
          formatStep('new', result.newFiles),
          formatStep('updated', result.updatedFiles),
          formatStep('removed', result.removedFiles),
          formatStep('unchanged', result.unchangedFiles),
          formatStep('duration', formatDuration(elapsedMilliseconds(startedAt)))
        ])
      );

      storyResults.push(result);
    }

    for (const entry of storiesEntries) {
      if (!entry.isDirectory()) {
        continue;
      }

      const capsuleRelativePath = normalizePath(`${storiesRelativePath}/${entry.name}`);
      if (
        isHiddenPath(capsuleRelativePath) ||
        this.isManagedGalleryPath(capsuleRelativePath) ||
        matchesExcludedFolder(capsuleRelativePath, excludedFolderRules)
      ) {
        continue;
      }

      const startedAt = performance.now();
      const nestedFiles = await this.collectRecursiveMediaFiles(
        path.join(storiesAbsolutePath, entry.name),
        capsuleRelativePath,
        excludedFolderRules
      );
      if (nestedFiles.length === 0) {
        continue;
      }

      this.setProgress({
        currentFolder: capsuleRelativePath,
        discoveredImages: this.progress.discoveredImages + nestedFiles.length
      });
      const statResult = await this.statIndexedFiles(nestedFiles, errors);
      const result = await this.scanIndexedFolderFiles({
        folderPath: capsuleRelativePath,
        scannedFileCount: nestedFiles.length,
        activeRelativePaths: statResult.activeRelativePaths,
        discoveredFiles: statResult.discoveredFiles,
        existingFolders,
        usedSlugs,
        folderScanStates,
        derivativeJobs,
        errors,
        options,
        context,
        logLabel: 'Story capsule indexed',
        role: 'story_capsule',
        storyOwnerFolderId: ownerFolder.id,
        folderHadErrors: statResult.folderHadErrors
      });

      log.info(
        joinLogParts([
          'Story capsule indexed',
          capsuleRelativePath,
          formatStep('scanned', nestedFiles.length),
          formatStep('new', result.newFiles),
          formatStep('updated', result.updatedFiles),
          formatStep('removed', result.removedFiles),
          formatStep('unchanged', result.unchangedFiles),
          formatStep('duration', formatDuration(elapsedMilliseconds(startedAt)))
        ])
      );

      storyResults.push(result);
    }

    return storyResults;
  }

  private async scanCreatorWorks(
    sourceFolder: SourceFolderCandidate,
    existingFolders: FolderRecord[],
    usedSlugs: Set<string>,
    folderScanStates: Map<string, FolderScanStateRecord>,
    derivativeJobs: Map<string, DerivativeJob>,
    errors: ScanErrorCollector,
    options: FullScanOptions,
    context: ImageProcessingContext,
    excludedFolderRules: string[],
    workFolderName?: string
  ): Promise<ReservedCarouselScanResult> {
    if (workFolderName !== undefined) {
      await this.validateWorkScanScope(sourceFolder.relativePath, workFolderName);
    }
    const creatorEntries = workFolderName !== undefined
      ? [{ name: workFolderName, isDirectory: () => true }]
      : await this.scanTask(() => fs.readdir(sourceFolder.absolutePath, { withFileTypes: true }))
      .catch((error: unknown) => {
        const filesystemError = error as NodeJS.ErrnoException;
        if (filesystemError.code === 'ENOENT') {
          return null;
        }
        throw error;
      });

    if (!creatorEntries) {
      return { ownerFolder: null, results: [] };
    }

    const ownerFolder = this.resolveFolder(
      existingFolders,
      usedSlugs,
      sourceFolder.relativePath,
      { role: 'normal' }
    ).folder;
    const workEntries = creatorEntries
      .filter((entry) => {
        if (!entry.isDirectory()) return false;
        const relativePath = normalizePath(`${sourceFolder.relativePath}/${entry.name}`);
        return (
          !isHiddenPath(relativePath) &&
          !this.isManagedGalleryPath(relativePath) &&
          !matchesExcludedFolder(relativePath, excludedFolderRules)
        );
      })
      .sort((a, b) => compareNaturalFilename(a.name, b.name));

    const activeWorkPaths: string[] = [];
    const verifiedWorkRelativePaths: string[] = [];
    const results: SourceFolderScanResult[] = [];
    const expectedPostTopology: CreatorWorkPostTopologyEntry[] = [];
    const deferredImageAbsencesStart = context.deferredAbsences?.folderImageAbsences.length ?? 0;
    let creatorHadErrors = false;

    for (const workEntry of workEntries) {
      await this.activeOperation?.checkpoint();
      const workRelativePath = normalizePath(`${sourceFolder.relativePath}/${workEntry.name}`);
      const workAbsolutePath = path.join(sourceFolder.absolutePath, workEntry.name);
      const recursiveFiles = await this.collectRecursiveMediaFiles(
        workAbsolutePath,
        workRelativePath,
        excludedFolderRules,
        true
      );
      recursiveFiles.sort((a, b) => compareNaturalFilename(a.relativePath, b.relativePath));
      if (recursiveFiles.length === 0) continue;

      activeWorkPaths.push(workRelativePath);
      const isSymlinkWork =
        'isSymbolicLink' in workEntry
        && typeof workEntry.isSymbolicLink === 'function'
        && workEntry.isSymbolicLink();
      if (!isSymlinkWork) {
        verifiedWorkRelativePaths.push(workRelativePath);
      }
      this.setProgress({
        currentFolder: workRelativePath,
        discoveredImages: this.progress.discoveredImages + recursiveFiles.length
      });

      const statResult = await this.statIndexedFiles(recursiveFiles, errors, workFolderName !== undefined);
      if (statResult.folderHadErrors) creatorHadErrors = true;
      const result = await this.scanIndexedFolderFiles({
        folderPath: workRelativePath,
        scannedFileCount: recursiveFiles.length,
        activeRelativePaths: statResult.activeRelativePaths,
        discoveredFiles: statResult.discoveredFiles,
        existingFolders,
        usedSlugs,
        folderScanStates,
        derivativeJobs,
        errors,
        options,
        context,
        logLabel: 'Creator work indexed',
        role: 'carousel_source',
        carouselOwnerFolderId: ownerFolder.id,
        folderHadErrors: statResult.folderHadErrors
      });
      if (result.folderHadErrors) creatorHadErrors = true;

      const discoveredRelativePaths = statResult.discoveredFiles.map((file) => normalizePath(file.relativePath));
      const indexedByRelativePath = imageRepository.getByRelativePaths(discoveredRelativePaths);
      const indexedImages = discoveredRelativePaths
        .map((relativePath) => indexedByRelativePath.get(relativePath))
        .filter((image): image is ImageRecord => Boolean(image))
        .sort((a, b) => compareNaturalFilename(a.relative_path, b.relative_path));

      if (indexedImages.length > 0) {
        if (!result.folder || indexedImages.length !== statResult.discoveredFiles.length) {
          const error = new Error(
            `LEGACY_POST_SPLIT_UNMAPPED_ITEM: ${workRelativePath} indexed ${indexedImages.length} of ${statResult.discoveredFiles.length} discovered media files`
          );
          const missing = statResult.discoveredFiles.filter(file => !indexedByRelativePath.has(normalizePath(file.relativePath)));
          if (workFolderName !== undefined && result.folder && missing.length > 0
            && errors.hasOnlyContentFailures && missing.every(file => errors.isKnownContentFailure(file.relativePath))) {
            throw new MediaContentReviewStop(error);
          }
          throw error;
        }
        const firstItem = indexedImages[0]!;
        const newestItemTimestamp = Math.max(...indexedImages.map((image) => image.sort_timestamp));

        expectedPostTopology.push({
          ownerFolderId: ownerFolder.id,
          workFolderId: result.folder.id,
          sourcePath: workRelativePath,
          placeId: firstItem.place_id,
          postType: indexedImages.length > 1 ? 'carousel' : 'single',
          takenAt: firstItem.taken_at,
          takenAtSource: firstItem.taken_at_source,
          sortTimestamp: newestItemTimestamp,
          items: indexedImages.map((image, index) => ({
            imageId: image.id,
            position: index + 1
          }))
        });
      }

      results.push(result);
      log.info(
        joinLogParts([
          'Creator work indexed',
          workRelativePath,
          formatStep('media', recursiveFiles.length)
        ])
      );
    }

    const topologyInput = {
      ownerFolderId: ownerFolder.id,
      creatorPath: sourceFolder.relativePath,
      entries: expectedPostTopology,
      pathExists: (relativePath: string) => {
        try {
          fsSync.lstatSync(resolveOriginalPath(relativePath));
          return true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            return false;
          }
          throw error;
        }
      }
    };
    await this.activeOperation?.checkpoint();
    const dryRun = reconcileCreatorWorkPostTopology(topologyInput, { dryRun: true });
    log.info('Creator work Post topology dry-run', {
      creator: sourceFolder.relativePath,
      destinationWorks: dryRun.destinationWorks,
      destinationExistingPosts: dryRun.destinationExistingPosts,
      postsToCreate: dryRun.postsToCreate,
      itemsToTransfer: dryRun.itemsToTransfer,
      postsToRetire: dryRun.postsToRetire,
      affectedLegacyPosts: dryRun.affectedLegacyPosts,
      userStateConflicts: dryRun.userStateConflicts,
      unmappedItems: dryRun.unmappedItems,
      activeOwnerConflicts: dryRun.activeOwnerConflicts,
      conflicts: dryRun.conflicts.length
    });
    if (!dryRun.canApply) {
      throw new CreatorWorkPostTopologyError(dryRun.conflicts[0]!, dryRun);
    }

    let postTopologyRepair: CreatorWorkPostTopologySummary | undefined;
    const creatorHasDeferredImageAbsences =
      Boolean(context.deferredAbsences)
      && (context.deferredAbsences?.folderImageAbsences.length ?? 0) > deferredImageAbsencesStart;
    if (!creatorHadErrors) {
      if ((dryRun.postsToRetire > 0 || creatorHasDeferredImageAbsences) && context.deferredAbsences) {
        context.deferredAbsences.deferredTopologyCommits.push({
          creatorPath: sourceFolder.relativePath,
          retiredLegacyPostIds: dryRun.affectedLegacyPosts.map((post) => post.id),
          apply: () => {
            const committed = reconcileCreatorWorkPostTopology(topologyInput, {
              dryRun: false,
              expectedRevision: dryRun.revision
            });
            log.info('Creator work Post topology committed (deferred)', {
              creator: sourceFolder.relativePath,
              createdPosts: committed.createdPosts,
              updatedPosts: committed.updatedPosts,
              transferredItems: committed.transferredItems,
              retiredPosts: committed.retiredPosts,
              conflicts: committed.conflicts.length
            });
          }
        });
      } else {
        await this.activeOperation?.checkpoint();
        postTopologyRepair = reconcileCreatorWorkPostTopology(topologyInput, {
          dryRun: false,
          expectedRevision: dryRun.revision
        });
        log.info('Creator work Post topology committed', {
          creator: sourceFolder.relativePath,
          createdPosts: postTopologyRepair.createdPosts,
          updatedPosts: postTopologyRepair.updatedPosts,
          transferredItems: postTopologyRepair.transferredItems,
          retiredPosts: postTopologyRepair.retiredPosts,
          conflicts: postTopologyRepair.conflicts.length
        });
      }
    }

    if (workFolderName === undefined && !creatorHadErrors) {
      if (context.deferredAbsences) {
        context.deferredAbsences.creatorPostAbsences.push({
          ownerFolderId: ownerFolder.id,
          creatorPath: sourceFolder.relativePath,
          activeWorkPaths
        });
      } else {
        postRepository.softDeleteMissingByFolder(ownerFolder.id, activeWorkPaths);
      }
    }

    if (context.deferredAbsences) {
      if (ownerFolder.avatar_image_id === null) {
        folderRepository.syncAvatarSelection(ownerFolder.id);
      } else {
        context.deferredAbsences.avatarSyncFolderIds.add(ownerFolder.id);
      }
    } else {
      folderRepository.syncAvatarSelection(ownerFolder.id);
    }
    return { ownerFolder, results, postTopologyRepair, verifiedWorkRelativePaths };
  }

  private async scanReservedCarousels(
    sourceFolder: SourceFolderCandidate,
    existingFolders: FolderRecord[],
    usedSlugs: Set<string>,
    folderScanStates: Map<string, FolderScanStateRecord>,
    derivativeJobs: Map<string, DerivativeJob>,
    errors: ScanErrorCollector,
    warnings: ScanErrorCollector,
    options: FullScanOptions,
    context: ImageProcessingContext,
    discovery: CarouselDiscovery,
    excludedFolderRules: string[]
  ): Promise<ReservedCarouselScanResult> {
    const ownerEntries = await this.scanTask(() => fs.readdir(sourceFolder.absolutePath, { withFileTypes: true }))
      .catch((error: unknown) => {
        const filesystemError = error as NodeJS.ErrnoException;
        if (filesystemError.code === 'ENOENT') {
          return null;
        }

        throw error;
      });

    if (!ownerEntries) {
      return { ownerFolder: null, results: [] };
    }

    const carouselsDirectory = ownerEntries.find((entry) => {
      if (!entry.isDirectory()) {
        return false;
      }

      const relativeEntryPath = normalizePath(`${sourceFolder.relativePath}/${entry.name}`);
      return (
        !isHiddenPath(relativeEntryPath) &&
        !this.isManagedGalleryPath(relativeEntryPath) &&
        !matchesExcludedFolder(relativeEntryPath, excludedFolderRules) &&
        isCarouselsFolderName(entry.name)
      );
    });

    if (!carouselsDirectory) {
      const existingOwner = existingFolders.find((folder) => (
        folder.role === 'normal' && normalizePath(folder.folder_path) === normalizePath(sourceFolder.relativePath)
      ));
      if (existingOwner) {
        discovery.scopes.push({
          folderId: existingOwner.id,
          rootPath: normalizePath(`${sourceFolder.relativePath}/carousels`),
          activePaths: [],
          hadErrors: false
        });
      }
      return { ownerFolder: null, results: [] };
    }

    const carouselsAbsolutePath = path.join(sourceFolder.absolutePath, carouselsDirectory.name);
    const carouselsRelativePath = normalizePath(`${sourceFolder.relativePath}/${carouselsDirectory.name}`);
    const carouselsEntries = await this.scanTask(() => fs.readdir(carouselsAbsolutePath, { withFileTypes: true }))
      .catch((error: unknown) => {
        const filesystemError = error as NodeJS.ErrnoException;
        if (filesystemError.code === 'ENOENT' || filesystemError.code === 'ENOTDIR') {
          return null;
        }

        throw error;
      });

    if (!carouselsEntries) {
      const existingOwner = existingFolders.find((folder) => (
        folder.role === 'normal' && normalizePath(folder.folder_path) === normalizePath(sourceFolder.relativePath)
      ));
      if (existingOwner) {
        discovery.scopes.push({
          folderId: existingOwner.id,
          rootPath: carouselsRelativePath,
          activePaths: [],
          hadErrors: false
        });
      }
      return { ownerFolder: null, results: [] };
    }

    const carouselResults: SourceFolderScanResult[] = [];

    const rootMediaFiles = carouselsEntries.filter(
      (entry) => entry.isFile() && isSupportedMediaFile(entry.name) && !entry.name.startsWith('.')
    );
    for (const rootFile of rootMediaFiles) {
      const relPath = normalizePath(`${carouselsRelativePath}/${rootFile.name}`);
      await warnings.add(
        formatScanError(
          relPath,
          'Direct media files placed inside carousels root directory are ignored. Put media inside post subfolders like carousels/post1/.'
        )
      );
    }

    const carouselPostFolders = carouselsEntries.filter((entry) => {
      if (!entry.isDirectory()) return false;
      const relPath = normalizePath(`${carouselsRelativePath}/${entry.name}`);
      return (
        !isHiddenPath(relPath) &&
        !this.isManagedGalleryPath(relPath) &&
        !matchesExcludedFolder(relPath, excludedFolderRules)
      );
    });

    carouselPostFolders.sort((a, b) => compareNaturalFilename(a.name, b.name));

    const activeCarouselPostPaths: string[] = [];
    let carouselHadErrors = false;
    let ownerFolder = existingFolders.find((folder) => (
      folder.role === 'normal' && normalizePath(folder.folder_path) === normalizePath(sourceFolder.relativePath)
    )) ?? null;

    for (const postEntry of carouselPostFolders) {
      await this.activeOperation?.checkpoint();
      const postRelativePath = normalizePath(`${carouselsRelativePath}/${postEntry.name}`);
      const postAbsolutePath = path.join(carouselsAbsolutePath, postEntry.name);

      const postDirEntries = await this.scanTask(() => fs.readdir(postAbsolutePath, { withFileTypes: true }))
        .catch((error: unknown) => {
          const filesystemError = error as NodeJS.ErrnoException;
          if (filesystemError.code === 'ENOENT' || filesystemError.code === 'ENOTDIR') {
            return null;
          }
          // Permission and I/O failures must abort discovery rather than treating
          // an unreadable carousel directory as absent or retiring its post.
          throw error;
        });

      if (!postDirEntries) continue;

      const nestedDirs = postDirEntries.filter((e) => e.isDirectory() && !e.name.startsWith('.'));
      for (const nestedDir of nestedDirs) {
        const nestedRelPath = normalizePath(`${postRelativePath}/${nestedDir.name}`);
        const nestedMedia = await this.collectRecursiveMediaFiles(
          path.join(postAbsolutePath, nestedDir.name),
          nestedRelPath,
          excludedFolderRules
        );
        if (nestedMedia.length > 0) {
          await warnings.add(
            formatScanError(nestedRelPath, 'Nested media subfolders inside carousel post directories are ignored.')
          );
        }
      }

      const directMediaEntries = postDirEntries.filter(
        (e) => e.isFile() && isSupportedMediaFile(e.name) && !e.name.startsWith('.')
      );

      if (directMediaEntries.length === 0) continue;

      directMediaEntries.sort((a, b) => compareNaturalFilename(a.name, b.name));

      if (directMediaEntries.length === 1) {
        await warnings.add(formatScanError(postRelativePath, 'Carousel post has only 1 item.'));
      }

      let validEntries = directMediaEntries;
      if (validEntries.length > 20) {
        await warnings.add(
          formatScanError(
            postRelativePath,
            'Carousel post exceeds maximum limit of 20 items. Additional items were skipped.'
          )
        );
        validEntries = validEntries.slice(0, 20);
      }

      activeCarouselPostPaths.push(postRelativePath);

      if (!ownerFolder) {
        ownerFolder = this.resolveFolder(existingFolders, usedSlugs, sourceFolder.relativePath).folder;
      }

      const directFiles = validEntries.map((e) => {
        const abs = path.join(postAbsolutePath, e.name);
        return {
          absolutePath: abs,
          relativePath: normalizePath(`${postRelativePath}/${e.name}`)
        };
      });

      this.setProgress({
        currentFolder: postRelativePath,
        discoveredImages: this.progress.discoveredImages + directFiles.length
      });

      const statResult = await this.statIndexedFiles(directFiles, errors);
      await this.validateCarouselDestination(postRelativePath, statResult.discoveredFiles, context);
      const result = await this.scanIndexedFolderFiles({
        folderPath: postRelativePath,
        scannedFileCount: directFiles.length,
        activeRelativePaths: statResult.activeRelativePaths,
        discoveredFiles: statResult.discoveredFiles,
        existingFolders,
        usedSlugs,
        folderScanStates,
        derivativeJobs,
        errors,
        options,
        context,
        logLabel: 'Carousel item indexed',
        role: 'carousel_source',
        carouselOwnerFolderId: ownerFolder.id,
        folderHadErrors: statResult.folderHadErrors
      });

      const discoveredCarouselPaths = statResult.discoveredFiles.map((fileCandidate) => normalizePath(fileCandidate.relativePath));
      const carouselByRelativePath = imageRepository.getByRelativePaths(discoveredCarouselPaths);
      const indexedImageRecords: ImageRecord[] = [];
      for (const normalizedRelPath of discoveredCarouselPaths) {
        const imgRecord = carouselByRelativePath.get(normalizedRelPath);
        if (imgRecord) indexedImageRecords.push(imgRecord);
      }
      indexedImageRecords.sort((a, b) => compareNaturalFilename(a.filename, b.filename));

      if (indexedImageRecords.length > 0) {
        discovery.posts.push({
          folderId: ownerFolder.id,
          sourcePath: postRelativePath,
          images: indexedImageRecords.map(({ id, place_id, taken_at, taken_at_source, sort_timestamp }) => ({
            id,
            place_id,
            taken_at,
            taken_at_source,
            sort_timestamp
          }))
        });
      }

      if (statResult.folderHadErrors || result.folderHadErrors) {
        carouselHadErrors = true;
      }

      carouselResults.push(result);
    }

    if (ownerFolder) {
      discovery.scopes.push({
        folderId: ownerFolder.id,
        rootPath: carouselsRelativePath,
        activePaths: activeCarouselPostPaths,
        hadErrors: carouselHadErrors
      });
    }

    return { ownerFolder, results: carouselResults };
  }

  private async validateCarouselDestination(
    sourcePath: string,
    files: IndexedFileCandidate[],
    context: ImageProcessingContext
  ): Promise<void> {
    const index = context.carouselSourceIndex;
    if (!index) return;
    const destinationPost = postRepository.findBySourcePath(sourcePath);
    if (!destinationPost) return;

    const currentPaths = new Set(files.map((file) => file.relativePath));
    const indexedItems = postRepository.listImageRecords(destinationPost.id);
    const membershipChanged =
      indexedItems.length !== files.length ||
      indexedItems.some((image) => !currentPaths.has(image.relative_path));
    const existingByPathMap = imageRepository.getByRelativePaths(files.map((file) => file.relativePath));
    const mediaChanged = files.some((file) => {
      const existingByPath = existingByPathMap.get(file.relativePath);
      return (
        existingByPath?.checksum_or_fingerprint !==
        createFingerprint(file.relativePath, file.stats.size, file.stats.mtimeMs)
      );
    });
    // Without a change, deleting a duplicate elsewhere is indistinguishable from a rename.
    if (!membershipChanged && !mediaChanged) return;

    for (const file of files) {
      const signature = createReusableDerivativeSignature(
        file.stats.size,
        file.stats.mtimeMs,
        path.extname(file.relativePath)
      );
      for (const candidate of index.get(signature) ?? []) {
        if (candidate.postId === destinationPost.id) continue;
        if (await this.scanTask(() => this.pathExists(resolveOriginalPath(candidate.relativePath)))) continue;
        throw new CarouselReconciliationError(
          `Cannot safely reconcile ${sourcePath}: incoming slides match a different indexed post (${candidate.sourcePath}). ` +
          'Move the renamed carousel to a directory name that has not been indexed and scan again.'
        );
      }
    }
  }

  private async reconcileCarouselPosts(
    discovery: CarouselDiscovery,
    deferredAbsences?: DeferredAbsencePlan
  ): Promise<void> {
    if (discovery.posts.length === 0 && discovery.scopes.length === 0) {
      return;
    }

    const ownersByImage = new Map<number, number>();
    const destinationsByPost = new Map<number, Set<string>>();
    const sourceExists = new Map<number, boolean>();

    // Discover every destination before any carousel can replace its memberships.
    // Otherwise the first directory visited could claim a split post's history.
    for (const pending of discovery.posts) {
      for (const image of pending.images) {
        const owner = postRepository.findByImageId(image.id);
        if (!owner) continue;
        ownersByImage.set(image.id, owner.id);
        const destinations = destinationsByPost.get(owner.id) ?? new Set<string>();
        destinations.add(pending.sourcePath);
        destinationsByPost.set(owner.id, destinations);
        if (
          owner.source_path !== pending.sourcePath &&
          findReservedCarouselsOwnerPath(owner.source_path) !== null &&
          !sourceExists.has(owner.id)
        ) {
          // Access failures must abort validation; only confirmed absence permits a rename.
          sourceExists.set(owner.id, await this.scanTask(() => this.pathExists(resolveOriginalPath(owner.source_path))));
        }
      }
    }

    for (const [postId, destinations] of destinationsByPost) {
      if (destinations.size > 1) {
        throw new CarouselReconciliationError(
          `Cannot safely reconcile post ${postId}: its indexed slides have multiple carousel destinations ` +
          `(${[...destinations].sort().join(', ')}). Keep its surviving slides together in one carousel directory and scan again.`
        );
      }
    }

    const plans: Array<{ pending: PendingCarouselPost; existingPost: PostRecord | undefined }> = [];
    for (const pending of discovery.posts) {
      const imageIds = pending.images.map((image) => image.id);
      const destinationPost = postRepository.findBySourcePath(pending.sourcePath);
      let existingPost = postRepository.findByExactImageIds(imageIds) ?? destinationPost;
      if (!existingPost) {
        const previousPost = postRepository.findByUnambiguousImageMembership(imageIds);
        if (previousPost && sourceExists.get(previousPost.id) === false) {
          existingPost = previousPost;
        }
      }
      if (destinationPost && existingPost && destinationPost.id !== existingPost.id) {
        throw new CarouselReconciliationError(
          `Cannot safely reconcile ${pending.sourcePath}: the destination already belongs to a different indexed post. ` +
          'Move the renamed carousel to a directory name that has not been indexed and scan again.'
        );
      }
      if (
        imageIds.some((imageId) => {
          const ownerId = ownersByImage.get(imageId);
          return ownerId !== undefined && ownerId !== existingPost?.id;
        })
      ) {
        throw new CarouselReconciliationError(
          `Cannot safely reconcile ${pending.sourcePath}: its slides already belong to a different indexed post. ` +
          'Keep existing posts separate and use a directory name that has not been indexed for a renamed carousel.'
        );
      }
      plans.push({ pending, existingPost });
    }

    await this.activeOperation?.checkpoint();
    if (plans.length > 0) {
      const totalChunks = Math.ceil(plans.length / SCAN_COMMIT_CHUNK_SIZE);
      for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
        await this.activeOperation?.checkpoint();
        const chunkPlans = plans.slice(
          chunkIndex * SCAN_COMMIT_CHUNK_SIZE,
          (chunkIndex + 1) * SCAN_COMMIT_CHUNK_SIZE
        );
        runInWriteTransaction(databaseManager.connection, 'commit_reserved_carousels', () => {
          for (const { pending, existingPost } of chunkPlans) {
            const firstItem = pending.images[0]!;
            postRepository.upsertPostWithItems(
              {
                existingPostId: existingPost?.id,
                id: !existingPost && pending.images.length === 1 ? firstItem.id : undefined,
                folderId: pending.folderId,
                placeId: firstItem.place_id,
                postType: pending.images.length > 1 ? 'carousel' : 'single',
                sourcePath: pending.sourcePath,
                caption: existingPost?.caption ?? null,
                takenAt: firstItem.taken_at ?? null,
                takenAtSource: firstItem.taken_at_source,
                sortTimestamp:
                  existingPost?.sort_timestamp ??
                  Math.max(...pending.images.map((image) => image.sort_timestamp)),
                isDeleted: 0,
                isTrashed: 0
              },
              pending.images.map((image, index) => ({ imageId: image.id, position: index + 1 }))
            );
          }
        });
      }
    }

    // Feed all carousel absence scopes through DeferredAbsencePlan so Wave 1
    // R1-R6 scan safety gates govern every soft-delete commit.
    for (const scope of discovery.scopes) {
      if (scope.hadErrors) continue;
      if (deferredAbsences) {
        deferredAbsences.reservedCarouselAbsences.push({
          ownerFolderId: scope.folderId,
          carouselsRootPath: scope.rootPath,
          activeCarouselPostPaths: scope.activePaths
        });
      } else {
        runInWriteTransaction(databaseManager.connection, 'soft_delete_missing_carousels', () => {
          postRepository.softDeleteMissingReservedCarousels(
            scope.folderId,
            scope.rootPath,
            scope.activePaths
          );
        });
      }
    }
  }

  private async scanIndexedFolderFiles({
    folderPath,
    scannedFileCount,
    activeRelativePaths,
    discoveredFiles,
    existingFolders,
    usedSlugs,
    folderScanStates,
    derivativeJobs,
    errors,
    options,
    context,
    role = 'normal',
    storyOwnerFolderId = null,
    carouselOwnerFolderId = null,
    folderHadErrors = false
  }: IndexedFolderScanOptions): Promise<SourceFolderScanResult> {
    const normalizedFolderPath = normalizePath(folderPath);

    if (discoveredFiles.length === 0) {
      if (activeRelativePaths.length > 0) {
        const resolvedFolder = this.resolveFolder(existingFolders, usedSlugs, normalizedFolderPath, {
          role,
          storyOwnerFolderId,
          carouselOwnerFolderId
        });

        return {
          folder: resolvedFolder.folder,
          sourceFolderPath: normalizedFolderPath,
          discoveredDirectImages: true,
          wroteFolder: resolvedFolder.wroteFolder,
          scannedFiles: scannedFileCount,
          newFiles: 0,
          updatedFiles: 0,
          removedFiles: 0,
          unchangedFiles: 0,
          refreshedUnchangedRows: 0,
          skippedUnchangedRows: 0,
          usedFolderShortcut: false
        };
      }

      return this.clearIndexedFolder(normalizedFolderPath, existingFolders, context.deferredAbsences);
    }

    const resolvedFolder = this.resolveFolder(existingFolders, usedSlugs, normalizedFolderPath, {
      role,
      storyOwnerFolderId,
      carouselOwnerFolderId
    });
    const folder = resolvedFolder.folder;
    let unchangedFiles = 0;
    let newFiles = 0;
    let updatedFiles = 0;
    let refreshedUnchangedRows = 0;
    let skippedUnchangedRows = 0;
    let usedFolderShortcut = false;

    const folderSignature = createFolderScanSignature(
      discoveredFiles.map((file) => ({
        relativePath: file.relativePath,
        fileSize: file.stats.size,
        mtimeMs: file.stats.mtimeMs
      }))
    );
    const storedFolderState = folderScanStates.get(normalizedFolderPath);
    const needsAvifMetadataRepair = context.avifMetadataRepairPending && discoveredFiles.some(
      (file) => path.extname(file.relativePath).toLowerCase() === '.avif'
    );
    const shortcutSnapshot = discoveredFiles.length > 0 && !folderHadErrors && !needsAvifMetadataRepair
      ? imageRepository.getFolderShortcutSnapshot(folder.id)
      : null;
    const hasMatchingIndexedFiles =
      shortcutSnapshot !== null &&
      !shortcutSnapshot.hasMissingTimestampMetadata &&
      !shortcutSnapshot.hasMissingPlaybackStrategy &&
      shortcutSnapshot.activeRelativePaths.size === discoveredFiles.length &&
      discoveredFiles.every((file) => shortcutSnapshot.activeRelativePaths.has(file.relativePath));

    if (
      !folderHadErrors &&
      !needsAvifMetadataRepair &&
      shouldSkipFolderBySignature({
        currentSignature: folderSignature.signature,
        galleryRootChanged: context.galleryRootChanged,
        hasStoredGalleryRoot: context.hasStoredGalleryRoot,
        hasMatchingIndexedFiles,
        repairUnchangedDerivatives: options.repairUnchangedDerivatives,
        storedSignature: storedFolderState?.signature ?? null
      })
    ) {
      usedFolderShortcut = true;
      this.setProgress({
        processedImages: this.progress.processedImages + discoveredFiles.length
      });

      return {
        folder,
        sourceFolderPath: normalizedFolderPath,
        discoveredDirectImages: true,
        wroteFolder: resolvedFolder.wroteFolder,
        scannedFiles: scannedFileCount,
        newFiles: 0,
        updatedFiles: 0,
        removedFiles: 0,
        unchangedFiles: discoveredFiles.length,
        refreshedUnchangedRows: 0,
        skippedUnchangedRows: discoveredFiles.length,
        usedFolderShortcut
      };
    }

    const recordCommittedSummary = (result: ProcessedFileSummary) => {
      if (result.status === 'new') {
        newFiles += 1;
      }

      if (result.status === 'updated') {
        updatedFiles += 1;
      }

      if (result.status === 'unchanged') {
        unchangedFiles += 1;
        if (result.refreshedIndexedRow) {
          refreshedUnchangedRows += 1;
        } else {
          skippedUnchangedRows += 1;
        }
      }

      if (result.derivativeJob) {
        this.queueDerivativeJob(derivativeJobs, result.derivativeJob);
      }
    };

    const recordFileIndexError = async (file: IndexedFileCandidate, error: unknown): Promise<void> => {
      folderHadErrors = true;
      const message = error instanceof Error ? error.message : String(error);
      const detail = formatScanError(file.relativePath, message, {
        sourcePath: file.absolutePath
      });
      await errors.add(detail, error);
      log.error(joinLogParts(['Failed to index media', formatStep('file', file.relativePath), message]));

      if (appConfig.scanMediaErrorMode === 'fail' || error instanceof SourcePathAccessError) {
        if (context.admissionContentReview && error instanceof MediaContentError) throw error;
        throw new Error(detail, { cause: error });
      }
    };

    let removedFiles = 0;
    const totalChunks = Math.ceil(discoveredFiles.length / SCAN_COMMIT_CHUNK_SIZE);

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      await this.activeOperation?.checkpoint();
      const chunkStart = chunkIndex * SCAN_COMMIT_CHUNK_SIZE;
      const chunkFiles = discoveredFiles.slice(chunkStart, chunkStart + SCAN_COMMIT_CHUNK_SIZE);
      const isLastChunk = chunkIndex === totalChunks - 1;

      // Phase 1 (async, read-only): metadata/EXIF/move-candidate/geodata lookup without holding any SQLite transaction.
      const chunkExistingByPath = imageRepository.getByRelativePaths(chunkFiles.map((file) => file.relativePath));
      const preparedSlots: Array<PreparedImageWrite | null> = new Array(chunkFiles.length).fill(null);
      const prepareFileAt = async (slotIndex: number, file: IndexedFileCandidate) => {
        try {
          preparedSlots[slotIndex] = await this.prepareImageFile(
            folder,
            file,
            options,
            context,
            chunkExistingByPath
          );
        } catch (error) {
          if (error instanceof ScanCancelledError) {
            throw error;
          }
          await recordFileIndexError(file, error);
        } finally {
          this.setProgress({
            processedImages: this.progress.processedImages + 1
          });
        }
      };

      const chunkEntries = chunkFiles.map((file, slotIndex) => ({ slotIndex, file }));
      await this.runDiscoveryTasks(chunkEntries, ({ slotIndex, file }) => prepareFileAt(slotIndex, file));

      await this.activeOperation?.checkpoint();

      const noopOps: Array<Extract<PreparedImageWrite, { kind: 'noop' }>> = [];
      let remainingWriteOps: PreparedImageMutation[] = [];
      for (const prepared of preparedSlots) {
        if (!prepared) continue;
        if (prepared.kind === 'noop') {
          noopOps.push(prepared);
        } else {
          remainingWriteOps.push(prepared);
        }
      }

      // Phase 2 (short synchronous BEGIN IMMEDIATE): commit chunk writes (+ folder tail on final chunk).
      const shouldCommitFolderTail = (): {
        runNonDeferredTail: boolean;
        runDeferredAvatarSync: boolean;
        runErrorAvatarSync: boolean;
      } => {
        if (!isLastChunk) {
          return {
            runNonDeferredTail: false,
            runDeferredAvatarSync: false,
            runErrorAvatarSync: false
          };
        }
        const hasDeferredOrErrorAvatarSync = (): boolean => {
          if (folder.avatar_image_id !== null) {
            return false;
          }
          if (remainingWriteOps.length > 0) {
            return true;
          }
          const nextAvatar = folderRepository.resolveAvatarSelection(folder.id);
          return Boolean(
            nextAvatar !== null
            && (folder.avatar_image_id !== nextAvatar.imageId || folder.avatar_source !== nextAvatar.source)
          );
        };
        if (folderHadErrors) {
          return {
            runNonDeferredTail: false,
            runDeferredAvatarSync: false,
            runErrorAvatarSync: hasDeferredOrErrorAvatarSync()
          };
        }
        if (context.deferredAbsences) {
          return {
            runNonDeferredTail: false,
            runDeferredAvatarSync: hasDeferredOrErrorAvatarSync(),
            runErrorAvatarSync: false
          };
        }
        if (remainingWriteOps.length > 0) {
          return {
            runNonDeferredTail: true,
            runDeferredAvatarSync: false,
            runErrorAvatarSync: false
          };
        }
        // When the chunk has zero file writes, verify whether any folder-tail write is actually needed.
        const activePathSet = new Set(activeRelativePaths);
        const existingRows = databaseManager.connection
          .prepare('SELECT relative_path FROM images WHERE folder_id = ? AND is_deleted = 0')
          .all(folder.id) as Array<{ relative_path: string }>;
        const hasRemovedImages = existingRows.some((row) => !activePathSet.has(row.relative_path));
        const nextAvatar = folderRepository.resolveAvatarSelection(folder.id);
        const needsAvatarSync = Boolean(
          nextAvatar !== null
          && (folder.avatar_image_id !== nextAvatar.imageId || folder.avatar_source !== nextAvatar.source)
        );
        const needsScanStateUpsert =
          !storedFolderState
          || storedFolderState.signature !== folderSignature.signature
          || storedFolderState.file_count !== folderSignature.fileCount
          || storedFolderState.max_mtime_ms !== folderSignature.maxMtimeMs
          || storedFolderState.total_size !== folderSignature.totalSize;
        return {
          runNonDeferredTail: hasRemovedImages || needsAvatarSync || needsScanStateUpsert,
          runDeferredAvatarSync: false,
          runErrorAvatarSync: false
        };
      };

      let committedWriteOps: PreparedImageMutation[] = [];
      let committedNonDeferredScanState = false;
      for (;;) {
        const tail = shouldCommitFolderTail();
        const needsTransaction =
          remainingWriteOps.length > 0
          || tail.runNonDeferredTail
          || tail.runDeferredAvatarSync
          || tail.runErrorAvatarSync;
        if (!needsTransaction) {
          committedWriteOps = [];
          break;
        }

        let failingOpIndex = -1;
        try {
          const chunkOutcome = runInWriteTransaction(databaseManager.connection, 'scan_folder_chunk', () => {
            for (let i = 0; i < remainingWriteOps.length; i += 1) {
              failingOpIndex = i;
              this.applyPreparedImageWrite(remainingWriteOps[i]!);
            }
            failingOpIndex = -1;

            let chunkRemovedFiles = 0;
            let upsertedScanState = false;
            if (tail.runNonDeferredTail) {
              chunkRemovedFiles = imageRepository.markFolderImagesDeleted(folder.id, activeRelativePaths);
              folderRepository.syncAvatarSelection(folder.id);
              folderScanStateRepository.upsert({
                folderPath: normalizedFolderPath,
                signature: folderSignature.signature,
                fileCount: folderSignature.fileCount,
                maxMtimeMs: folderSignature.maxMtimeMs,
                totalSize: folderSignature.totalSize
              });
              upsertedScanState = true;
            } else if (tail.runDeferredAvatarSync || tail.runErrorAvatarSync) {
              folderRepository.syncAvatarSelection(folder.id);
            }
            return { chunkRemovedFiles, upsertedScanState };
          });

          removedFiles += chunkOutcome.chunkRemovedFiles;
          committedNonDeferredScanState = chunkOutcome.upsertedScanState;
          committedWriteOps = remainingWriteOps;
          break;
        } catch (error) {
          if (error instanceof ScanCancelledError) {
            throw error;
          }
          const failedOp = failingOpIndex >= 0 ? remainingWriteOps[failingOpIndex] : undefined;
          if (!failedOp) {
            throw error;
          }
          await recordFileIndexError(failedOp.file, error);
          // recordFileIndexError throws in 'fail' mode; in 'skip' mode drop the failing item
          // (without re-invoking it) and retry committing the remaining prepared items cleanly.
          if (classifyFatalSqlitePersistenceError(error) !== null) {
            committedWriteOps = [];
            break;
          }
          remainingWriteOps = remainingWriteOps.filter((_, index) => index !== failingOpIndex);
        }
      }

      for (const op of noopOps) {
        recordCommittedSummary(op.summary);
      }
      for (const op of committedWriteOps) {
        recordCommittedSummary(op.summary);
      }

      if (isLastChunk) {
        if (committedNonDeferredScanState) {
          folderScanStates.set(normalizedFolderPath, {
            folder_path: normalizedFolderPath,
            signature: folderSignature.signature,
            file_count: folderSignature.fileCount,
            max_mtime_ms: folderSignature.maxMtimeMs,
            total_size: folderSignature.totalSize,
            updated_at: new Date().toISOString()
          });
        } else if (!folderHadErrors && context.deferredAbsences) {
          const missingRelativePaths: string[] = [];
          if (imageRepository.countByFolder(folder.id) > 0) {
            const activePathSet = new Set(activeRelativePaths);
            const existingRows = databaseManager.connection
              .prepare('SELECT relative_path FROM images WHERE folder_id = ? AND is_deleted = 0')
              .all(folder.id) as Array<{ relative_path: string }>;
            for (const row of existingRows) {
              if (!activePathSet.has(row.relative_path)) {
                missingRelativePaths.push(row.relative_path);
              }
            }
          }
          if (missingRelativePaths.length > 0) {
            context.deferredAbsences.folderImageAbsences.push({
              folderId: folder.id,
              folderPath: normalizedFolderPath,
              missingRelativePaths
            });
          }
          if (folder.avatar_image_id !== null) {
            context.deferredAbsences.avatarSyncFolderIds.add(folder.id);
          }
          context.deferredAbsences.pendingScanStateUpserts.push({
            folderPath: normalizedFolderPath,
            signature: folderSignature.signature,
            fileCount: folderSignature.fileCount,
            maxMtimeMs: folderSignature.maxMtimeMs,
            totalSize: folderSignature.totalSize
          });
        }
      }
    }

    return {
      folder,
      sourceFolderPath: normalizedFolderPath,
      discoveredDirectImages: true,
      wroteFolder: resolvedFolder.wroteFolder,
      scannedFiles: scannedFileCount,
      newFiles,
      updatedFiles,
      removedFiles,
      unchangedFiles,
      refreshedUnchangedRows,
      skippedUnchangedRows,
      usedFolderShortcut,
      folderHadErrors
    };
  }

  private async probeDeferredAbsencePath(relativePath: string): Promise<'absent' | 'present' | { kind: 'io_error'; message: string }> {
    try {
      await fs.lstat(resolveOriginalPath(relativePath));
      return 'present';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return 'absent';
      }
      return {
        kind: 'io_error',
        message: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private async hasSupportedMediaInDirectory(
    relativeDirPath: string,
    isExemptPath: (relativePath: string) => boolean,
    recursive: boolean,
    isWorkRoot = false
  ): Promise<{ found: boolean; empty: boolean; ioError?: string }> {
    const queue: Array<{ relativePath: string; absolutePath: string; workRoot: boolean }> = [
      {
        relativePath: normalizePath(relativeDirPath),
        absolutePath: resolveOriginalPath(relativeDirPath),
        workRoot: isWorkRoot
      }
    ];
    let rootEntryCount = -1;

    while (queue.length > 0) {
      const current = queue.shift()!;
      let entries: fsSync.Dirent[];
      try {
        entries = await fs.readdir(current.absolutePath, { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          if (rootEntryCount < 0) rootEntryCount = 0;
          continue;
        }
        return {
          found: false,
          empty: false,
          ioError: error instanceof Error ? error.message : String(error)
        };
      }
      if (rootEntryCount < 0) {
        rootEntryCount = entries.length;
      }

      for (const entry of entries) {
        const childRel = normalizePath(`${current.relativePath}/${entry.name}`);
        if (isHiddenPath(childRel) || isExemptPath(childRel)) {
          continue;
        }
        if (entry.isFile() && isSupportedMediaFile(entry.name)) {
          return { found: true, empty: false };
        }
        if (recursive && entry.isDirectory()) {
          if (current.workRoot && entry.name === RETAINED_ORIGINALS_DIRECTORY) {
            continue;
          }
          queue.push({
            relativePath: childRel,
            absolutePath: path.join(current.absolutePath, entry.name),
            workRoot: false
          });
        }
      }
    }

    return { found: false, empty: rootEntryCount === 0 };
  }

  private async revalidateDeferredAbsencePlanBeforeCommit(
    plan: DeferredAbsencePlan,
    excludedFolderRules: string[]
  ): Promise<{
    drifted: boolean;
    reappearedPaths: string[];
    truncatedReappeared: boolean;
    ioErrors: Array<{ relativePath: string; message: string }>;
  }> {
    const hasCandidateScopes =
      plan.folderClears.length > 0
      || plan.folderImageAbsences.length > 0
      || plan.missingFolderIds.length > 0
      || plan.creatorPostAbsences.length > 0
      || plan.reservedCarouselAbsences.length > 0;
    if (!hasCandidateScopes) {
      return { drifted: false, reappearedPaths: [], truncatedReappeared: false, ioErrors: [] };
    }

    const db = databaseManager.connection;
    const fold = (value: string) => (process.platform === 'win32' ? value.toLocaleLowerCase() : value);
    const hasTable = (tableName: string): boolean => {
      const row = db
        .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(tableName) as { found: number } | undefined;
      return row?.found === 1;
    };
    const removedRows = hasTable('work_removal_paths')
      ? (db.prepare('SELECT relative_path FROM work_removal_paths').all() as Array<{ relative_path: string }>)
      : [];
    const removedPrefixes = removedRows.map((row) => fold(normalizePath(row.relative_path))).filter(Boolean);
    const activeTrashRows = hasTable('media_trash_entries')
      ? (db
          .prepare(
            `SELECT i.relative_path
             FROM media_trash_entries AS m
             JOIN images AS i ON i.id = m.image_id
             WHERE m.active = 1`
          )
          .all() as Array<{ relative_path: string }>)
      : [];
    const activeTrashPaths = new Set(activeTrashRows.map((row) => fold(normalizePath(row.relative_path))).filter(Boolean));

    const isExemptPath = (relativePath: string): boolean => {
      const normalized = normalizePath(relativePath);
      if (!normalized) return true;
      if (isHiddenPath(normalized)) return true;
      if (matchesRelativeRoot(normalized, appConfig.managedGalleryRelativeIgnores)) return true;
      if (matchesExcludedFolder(normalized, excludedFolderRules)) return true;
      const folded = fold(normalized);
      if (activeTrashPaths.has(folded)) return true;
      if (removedPrefixes.some((prefix) => folded === prefix || folded.startsWith(`${prefix}/`))) return true;
      if (appConfig.cosGalleryMode) {
        const segments = normalized.split('/');
        if (segments.length >= 3 && segments[2] === RETAINED_ORIGINALS_DIRECTORY) {
          return true;
        }
      }
      return false;
    };

    const activeImagesByFolderStmt = db.prepare(
      'SELECT relative_path FROM images WHERE folder_id = ? AND is_deleted = 0'
    );
    const activePostsByFolderStmt = db.prepare(
      'SELECT id, source_path, post_type FROM posts WHERE folder_id = ? AND is_deleted = 0'
    );
    const activePostsByFolderTypeStmt = db.prepare(
      'SELECT id, source_path, post_type FROM posts WHERE folder_id = ? AND post_type = ? AND is_deleted = 0'
    );
    const activeCarouselPostsStmt = db.prepare(
      'SELECT id, source_path, post_type FROM posts WHERE folder_id = ? AND is_deleted = 0 AND source_path LIKE ?'
    );
    const activePostImagesStmt = db.prepare(
      `SELECT i.relative_path, i.folder_id
       FROM post_items AS pi
       JOIN images AS i ON i.id = pi.image_id
       WHERE pi.post_id = ? AND i.is_deleted = 0`
    );

    const missingFolderIdSet = new Set(plan.missingFolderIds);
    const candidateFilePaths = new Set<string>();
    const candidateWorkDirs = new Map<string, { recursive: boolean; isWorkRoot: boolean }>();

    const addFileCandidate = (relativePath: string) => {
      const normalized = normalizePath(relativePath);
      if (!normalized || isExemptPath(normalized)) return;
      candidateFilePaths.add(normalized);
    };

    const addPostCandidates = (
      postId: number,
      sourcePath: string,
      ownerFolderId: number,
      dirSpec?: { recursive: boolean; isWorkRoot: boolean }
    ): boolean => {
      const normalizedSource = normalizePath(sourcePath);
      if (!normalizedSource || isExemptPath(normalizedSource)) return false;
      const memberRows = activePostImagesStmt.all(postId) as Array<{ relative_path: string; folder_id: number }>;
      let addedAnyMember = false;
      let hasRehomedMember = false;
      for (const row of memberRows) {
        // Images already adopted into a different active folder during this scan (for example,
        // toggling treatCarouselsAsFolders / treatStoriesAsFolders or move reconciliation)
        // are intentionally live under their new owner and are not absent files.
        if (row.folder_id !== ownerFolderId && !missingFolderIdSet.has(row.folder_id)) {
          hasRehomedMember = true;
          continue;
        }
        const normalizedImg = normalizePath(row.relative_path);
        // Only probe member paths that still belong to the retiring post's source_path;
        // files already move-reconciled into an active destination work belong to the new work.
        if (normalizedImg === normalizedSource || normalizedImg.startsWith(`${normalizedSource}/`)) {
          addFileCandidate(normalizedImg);
          addedAnyMember = true;
        }
      }
      if (dirSpec && (addedAnyMember || !hasRehomedMember)) {
        candidateWorkDirs.set(normalizedSource, dirSpec);
      }
      return addedAnyMember || (memberRows.length === 0 && !hasRehomedMember);
    };

    const activeReservedCarouselsByOwner = new Map<number, Set<string>>();
    for (const carouselAbsence of plan.reservedCarouselAbsences) {
      const set = activeReservedCarouselsByOwner.get(carouselAbsence.ownerFolderId) ?? new Set<string>();
      for (const activePath of carouselAbsence.activeCarouselPostPaths) {
        set.add(normalizePath(activePath));
      }
      activeReservedCarouselsByOwner.set(carouselAbsence.ownerFolderId, set);
    }

    for (const imgAbsence of plan.folderImageAbsences) {
      if (imgAbsence.missingRelativePaths.length === 0) continue;
      const stillActiveInFolder = new Set(
        (activeImagesByFolderStmt.all(imgAbsence.folderId) as Array<{ relative_path: string }>)
          .map((row) => normalizePath(row.relative_path))
      );
      if (stillActiveInFolder.size === 0) continue;
      for (const relPath of imgAbsence.missingRelativePaths) {
        const normalized = normalizePath(relPath);
        if (stillActiveInFolder.has(normalized)) {
          addFileCandidate(normalized);
        }
      }
    }

    for (const clear of plan.folderClears) {
      if (isExemptPath(clear.folderPath)) continue;
      const imgs = activeImagesByFolderStmt.all(clear.folderId) as Array<{ relative_path: string }>;
      for (const img of imgs) addFileCandidate(img.relative_path);
      const posts = (clear.postType
        ? activePostsByFolderTypeStmt.all(clear.folderId, clear.postType)
        : activePostsByFolderStmt.all(clear.folderId)) as Array<{ id: number; source_path: string; post_type: string }>;
      const activeReservedForOwner = clear.postType === 'single'
        ? activeReservedCarouselsByOwner.get(clear.folderId)
        : undefined;
      for (const post of posts) {
        if (plan.softDeleteReservedCarouselsForLegacyMode && post.post_type === 'carousel') continue;
        const normalized = normalizePath(post.source_path);
        if (activeReservedForOwner?.has(normalized)) continue;
        addPostCandidates(post.id, normalized, clear.folderId);
      }
    }

    for (const folderId of plan.missingFolderIds) {
      const folderRow = db
        .prepare('SELECT folder_path, role FROM folders WHERE id = ?')
        .get(folderId) as { folder_path: string; role: string } | undefined;
      const normalizedFolderPath = folderRow ? normalizePath(folderRow.folder_path) : null;
      if (normalizedFolderPath && isExemptPath(normalizedFolderPath)) continue;

      const imgs = activeImagesByFolderStmt.all(folderId) as Array<{ relative_path: string }>;
      for (const img of imgs) addFileCandidate(img.relative_path);

      const posts = activePostsByFolderStmt.all(folderId) as Array<{ id: number; source_path: string; post_type: string }>;
      let hasUnrehomedPostCandidate = false;
      for (const post of posts) {
        if (plan.softDeleteReservedCarouselsForLegacyMode && post.post_type === 'carousel') continue;
        if (
          addPostCandidates(
            post.id,
            post.source_path,
            folderId,
            appConfig.cosGalleryMode ? { recursive: true, isWorkRoot: true } : undefined
          )
        ) {
          hasUnrehomedPostCandidate = true;
        }
      }

      if (normalizedFolderPath && (imgs.length > 0 || hasUnrehomedPostCandidate)) {
        if (appConfig.cosGalleryMode && folderRow?.role === 'carousel_source') {
          candidateWorkDirs.set(normalizedFolderPath, { recursive: true, isWorkRoot: true });
        } else if (folderRow?.role === 'story_capsule') {
          candidateWorkDirs.set(normalizedFolderPath, { recursive: true, isWorkRoot: false });
        } else if (folderRow?.role === 'carousel_source' || (!appConfig.cosGalleryMode && folderRow?.role === 'normal')) {
          candidateWorkDirs.set(normalizedFolderPath, { recursive: false, isWorkRoot: false });
        }
      }
    }

    for (const postAbsence of plan.creatorPostAbsences) {
      const activeSet = new Set(postAbsence.activeWorkPaths.map((p) => normalizePath(p)));
      const posts = activePostsByFolderStmt.all(postAbsence.ownerFolderId) as Array<{ id: number; source_path: string; post_type: string }>;
      for (const post of posts) {
        const normalized = normalizePath(post.source_path);
        if (!activeSet.has(normalized)) {
          addPostCandidates(post.id, normalized, postAbsence.ownerFolderId, { recursive: true, isWorkRoot: true });
        }
      }
    }

    for (const carouselAbsence of plan.reservedCarouselAbsences) {
      const normalizedPrefix = `${normalizePath(carouselAbsence.carouselsRootPath)}/`;
      const activeSet = new Set(carouselAbsence.activeCarouselPostPaths.map((p) => normalizePath(p)));
      const posts = activeCarouselPostsStmt.all(carouselAbsence.ownerFolderId, `${normalizedPrefix}%`) as Array<{
        id: number;
        source_path: string;
        post_type: string;
      }>;
      for (const post of posts) {
        const normalized = normalizePath(post.source_path);
        if (!activeSet.has(normalized)) {
          addPostCandidates(post.id, normalized, carouselAbsence.ownerFolderId, { recursive: false, isWorkRoot: false });
        }
      }
    }

    if (candidateFilePaths.size === 0 && candidateWorkDirs.size === 0) {
      return { drifted: false, reappearedPaths: [], truncatedReappeared: false, ioErrors: [] };
    }

    const REVALIDATION_READDIR_BATCH_THRESHOLD = 16;
    const REVALIDATION_MAX_REAPPEARED_SAMPLE = 20;
    const REVALIDATION_MAX_IO_ERRORS = 5;
    const foldName = (value: string) =>
      process.platform === 'win32' || process.platform === 'darwin' ? value.toLocaleLowerCase() : value;

    const reappearedPaths = new Set<string>();
    const ioErrors: Array<{ relativePath: string; message: string }> = [];
    let truncatedReappeared = false;
    const limit = pLimit(Math.max(1, appConfig.scanDiscoveryConcurrency));
    const shouldStop = () =>
      ioErrors.length >= REVALIDATION_MAX_IO_ERRORS
      || reappearedPaths.size >= REVALIDATION_MAX_REAPPEARED_SAMPLE;

    // 1. Directory-first pruning: probing missing work/folder directories first turns
    //    O(N_files) lstat syscalls into O(N_dirs) whenever whole works or creators are absent.
    const prunedDirPrefixes: string[] = [];
    await Promise.all(
      [...candidateWorkDirs.entries()].map(([dirPath, spec]) =>
        limit(async () => {
          if (shouldStop()) {
            if (reappearedPaths.size >= REVALIDATION_MAX_REAPPEARED_SAMPLE) truncatedReappeared = true;
            return;
          }
          const dirOutcome = await this.probeDeferredAbsencePath(dirPath);
          if (dirOutcome === 'absent') {
            prunedDirPrefixes.push(fold(dirPath));
            return;
          }
          if (dirOutcome !== 'present') {
            ioErrors.push({ relativePath: dirPath, message: dirOutcome.message });
            prunedDirPrefixes.push(fold(dirPath));
            return;
          }
          const mediaCheck = await this.hasSupportedMediaInDirectory(dirPath, isExemptPath, spec.recursive, spec.isWorkRoot);
          if (mediaCheck.ioError) {
            ioErrors.push({ relativePath: dirPath, message: mediaCheck.ioError });
            prunedDirPrefixes.push(fold(dirPath));
          } else if (mediaCheck.found) {
            if (reappearedPaths.size < REVALIDATION_MAX_REAPPEARED_SAMPLE) {
              reappearedPaths.add(dirPath);
            } else {
              truncatedReappeared = true;
            }
            prunedDirPrefixes.push(fold(dirPath));
          } else if (mediaCheck.empty) {
            // Directory exists on disk with zero entries: none of its indexed children can exist.
            prunedDirPrefixes.push(fold(dirPath));
          }
        })
      )
    );

    // 2. Group remaining unpruned file candidates by parent directory so large confirmed
    //    deletions inside a still-existing folder use one fs.readdir() instead of N lstat()s.
    if (!shouldStop() && candidateFilePaths.size > 0) {
      const filesByParentDir = new Map<string, string[]>();
      for (const relativePath of candidateFilePaths) {
        const foldedFile = fold(relativePath);
        if (prunedDirPrefixes.some((prefix) => foldedFile === prefix || foldedFile.startsWith(`${prefix}/`))) {
          continue;
        }
        const slashIdx = relativePath.lastIndexOf('/');
        const parentDir = slashIdx > 0 ? relativePath.slice(0, slashIdx) : '.';
        const list = filesByParentDir.get(parentDir);
        if (list) {
          list.push(relativePath);
        } else {
          filesByParentDir.set(parentDir, [relativePath]);
        }
      }

      const probeFile = async (relativePath: string) => {
        if (shouldStop()) {
          if (reappearedPaths.size >= REVALIDATION_MAX_REAPPEARED_SAMPLE) truncatedReappeared = true;
          return;
        }
        const outcome = await this.probeDeferredAbsencePath(relativePath);
        if (outcome === 'present') {
          if (reappearedPaths.size < REVALIDATION_MAX_REAPPEARED_SAMPLE) {
            reappearedPaths.add(relativePath);
          } else {
            truncatedReappeared = true;
          }
        } else if (outcome !== 'absent') {
          ioErrors.push({ relativePath, message: outcome.message });
        }
      };

      await Promise.all(
        [...filesByParentDir.entries()].map(([parentDir, filesInDir]) =>
          limit(async () => {
            if (shouldStop()) {
              if (reappearedPaths.size >= REVALIDATION_MAX_REAPPEARED_SAMPLE) truncatedReappeared = true;
              return;
            }
            if (filesInDir.length >= REVALIDATION_READDIR_BATCH_THRESHOLD) {
              const absDir = parentDir === '.' ? appConfig.galleryRoot : resolveOriginalPath(parentDir);
              let entryNames: string[];
              try {
                entryNames = await fs.readdir(absDir);
              } catch (error) {
                const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
                if (code === 'ENOENT' || code === 'ENOTDIR') {
                  return;
                }
                ioErrors.push({
                  relativePath: parentDir,
                  message: error instanceof Error ? error.message : String(error)
                });
                return;
              }
              const presentNames = new Set(entryNames.map((name) => foldName(name)));
              for (const filePath of filesInDir) {
                const slashIdx = filePath.lastIndexOf('/');
                const base = slashIdx >= 0 ? filePath.slice(slashIdx + 1) : filePath;
                if (!presentNames.has(foldName(base))) {
                  continue;
                }
                await probeFile(filePath);
                if (shouldStop()) {
                  if (reappearedPaths.size >= REVALIDATION_MAX_REAPPEARED_SAMPLE) truncatedReappeared = true;
                  return;
                }
              }
              return;
            }

            if (filesInDir.length >= 2 && parentDir !== '.') {
              const parentOutcome = await this.probeDeferredAbsencePath(parentDir);
              if (parentOutcome === 'absent') {
                return;
              }
              if (parentOutcome !== 'present') {
                ioErrors.push({ relativePath: parentDir, message: parentOutcome.message });
                return;
              }
            }

            for (const filePath of filesInDir) {
              await probeFile(filePath);
              if (shouldStop()) {
                if (reappearedPaths.size >= REVALIDATION_MAX_REAPPEARED_SAMPLE) truncatedReappeared = true;
                return;
              }
            }
          })
        )
      );
    }

    const sortedReappeared = [...reappearedPaths].sort((a, b) => a.localeCompare(b));
    ioErrors.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return {
      drifted: sortedReappeared.length > 0 || ioErrors.length > 0,
      reappearedPaths: sortedReappeared,
      truncatedReappeared,
      ioErrors
    };
  }

  /**
   * Synchronous root-identity gate run right before commitDeferredAbsences() / commitDeferredScanStatesOnly()
   * with zero async gap between preflight() and the SQLite commit transaction (CG-R17-03 / CG5-06).
   */
  private verifyCommitRootIdentity(
    referencePreflight: LibraryIdentityPreflightResult,
    coverageBaseline: ReturnType<typeof captureScanCoverageBaseline>,
    resolvedAbsences: ReturnType<typeof resolveDeferredAbsences>,
    summary: ScanSummary,
    errors: ScanErrorCollector,
    phaseDetail: string
  ): { blocked: boolean; preflight: LibraryIdentityPreflightResult } {
    const commitPreflight = libraryIdentityService.preflight();
    const drifted = Boolean(
      commitPreflight.blocking
      || (referencePreflight.anchorFingerprint
        && commitPreflight.anchorFingerprint
        && commitPreflight.anchorFingerprint !== referencePreflight.anchorFingerprint)
      || (referencePreflight.rootDeviceId
        && commitPreflight.rootDeviceId
        && commitPreflight.rootDeviceId !== referencePreflight.rootDeviceId)
      || (referencePreflight.rootInode
        && commitPreflight.rootInode
        && commitPreflight.rootInode !== referencePreflight.rootInode)
    );
    if (!drifted) {
      return { blocked: false, preflight: commitPreflight };
    }
    const code: ScanSafetyGuardReasonCode = commitPreflight.reasonCode ?? 'LIBRARY_IDENTITY_MISMATCH';
    const message = commitPreflight.detail
      ?? commitPreflight.sanitizedReason
      ?? `Library root verification failed ${phaseDetail}; deferred removals were withheld.`;
    summary.identityState = commitPreflight.state;
    summary.safetyGuard = {
      blocked: true,
      code,
      rule: 'IDENTITY',
      message,
      identityState: commitPreflight.state,
      canConfirm: false,
      missingDigest: null,
      missingDigestExpiresAt: null,
      partialWriteWithoutAbsenceCommit: summary.new_files > 0 || summary.updated_files > 0,
      metrics: {
        indexedActiveCreators: coverageBaseline.indexedActiveCreators,
        discoveredActiveCreators: Math.max(0, coverageBaseline.indexedActiveCreators - resolvedAbsences.unexplainedMissingCreators.length),
        unexplainedMissingCreators: resolvedAbsences.unexplainedMissingCreators.length,
        indexedActiveWorks: coverageBaseline.indexedActiveWorks,
        unexplainedMissingWorks: resolvedAbsences.unexplainedMissingWorks.length,
        indexedActiveImages: coverageBaseline.indexedActiveImages,
        unexplainedMissingImages: resolvedAbsences.unexplainedMissingImages.length,
        wipedCreators: resolvedAbsences.wipedCreators,
        ioErrorCount: errors.operationalErrorCount
      }
    };
    summary.discoveryTrusted = false;
    summary.status = commitPreflight.state === 'missing_root' ? 'skipped_unavailable' : 'failed';
    summary.error_text = `[SAFETY_GUARD:${code}] ${message}`;
    return { blocked: true, preflight: commitPreflight };
  }

  private invalidateDriftedScanStates(plan: DeferredAbsencePlan): void {
    const affectedFolderPaths = new Set<string>();
    for (const upsert of plan.pendingScanStateUpserts) {
      affectedFolderPaths.add(normalizePath(upsert.folderPath));
    }
    for (const absence of plan.folderImageAbsences) {
      affectedFolderPaths.add(normalizePath(absence.folderPath));
    }
    for (const clear of plan.folderClears) {
      affectedFolderPaths.add(normalizePath(clear.folderPath));
    }
    for (const missingPath of plan.missingFolderPaths) {
      affectedFolderPaths.add(normalizePath(missingPath));
    }
    if (affectedFolderPaths.size === 0) {
      return;
    }
    withImmediateTransaction(databaseManager.connection, () => {
      for (const folderPath of affectedFolderPaths) {
        if (folderPath) {
          folderScanStateRepository.delete(folderPath);
        }
      }
    });
  }

  private commitDeferredAbsences(plan: DeferredAbsencePlan): { removedFiles: number; removedFolderStateRows: number } {
    return withImmediateTransaction(databaseManager.connection, () => {
      // Run any deferred legacy-post topology retirements atomically inside this transaction (using SAVEPOINT).
      for (const topologyCommit of plan.deferredTopologyCommits) {
        topologyCommit.apply();
      }

      let removedFiles = 0;
      let removedFolderStateRows = 0;

      if (plan.softDeleteReservedCarouselsForLegacyMode) {
        postRepository.softDeleteReservedCarouselsForLegacyMode();
      }

      const activeReservedCarouselsByOwner = new Map<number, string[]>();
      for (const carouselAbsence of plan.reservedCarouselAbsences) {
        const list = activeReservedCarouselsByOwner.get(carouselAbsence.ownerFolderId) ?? [];
        list.push(...carouselAbsence.activeCarouselPostPaths);
        activeReservedCarouselsByOwner.set(carouselAbsence.ownerFolderId, list);
      }

      for (const clear of plan.folderClears) {
        const activeReservedForOwner =
          clear.postType === 'single' ? (activeReservedCarouselsByOwner.get(clear.folderId) ?? []) : [];
        removedFiles += imageRepository.markAllDeletedByFolder(clear.folderId, clear.postType, activeReservedForOwner);
        folderRepository.syncAvatarSelection(clear.folderId);
        folderScanStateRepository.delete(clear.folderPath);
      }

      const activeImagesByFolderStmt = databaseManager.connection.prepare(
        'SELECT relative_path FROM images WHERE folder_id = ? AND is_deleted = 0'
      );
      for (const imgAbsence of plan.folderImageAbsences) {
        if (imgAbsence.missingRelativePaths.length === 0) continue;
        const stillActiveInFolder = new Set(
          (activeImagesByFolderStmt.all(imgAbsence.folderId) as Array<{ relative_path: string }>)
            .map((row) => row.relative_path)
        );
        for (const relPath of imgAbsence.missingRelativePaths) {
          if (stillActiveInFolder.has(relPath)) {
            imageRepository.markDeleted(relPath);
            removedFiles += 1;
          }
        }
      }

      for (const postAbsence of plan.creatorPostAbsences) {
        postRepository.softDeleteMissingByFolder(postAbsence.ownerFolderId, postAbsence.activeWorkPaths);
      }

      for (const carouselAbsence of plan.reservedCarouselAbsences) {
        postRepository.softDeleteMissingReservedCarousels(
          carouselAbsence.ownerFolderId,
          carouselAbsence.carouselsRootPath,
          carouselAbsence.activeCarouselPostPaths
        );
      }

      for (const folderId of plan.missingFolderIds) {
        removedFiles += imageRepository.markAllDeletedByFolder(folderId);
        // Preserve manual avatar selections across scan-driven soft-deletes.
        folderRepository.syncAvatarSelection(folderId);
      }

      for (const folderId of plan.avatarSyncFolderIds) {
        folderRepository.syncAvatarSelection(folderId);
      }

      for (const stateUpsert of plan.pendingScanStateUpserts) {
        folderScanStateRepository.upsert(stateUpsert);
      }

      if (plan.deleteMissingScanStateActivePaths !== null) {
        removedFolderStateRows = folderScanStateRepository.deleteMissing(plan.deleteMissingScanStateActivePaths);
      }

      return { removedFiles, removedFolderStateRows };
    });
  }

  private commitDeferredScanStatesOnly(plan: DeferredAbsencePlan): void {
    if (plan.pendingScanStateUpserts.length === 0) {
      return;
    }
    withImmediateTransaction(databaseManager.connection, () => {
      for (const stateUpsert of plan.pendingScanStateUpserts) {
        folderScanStateRepository.upsert(stateUpsert);
      }
    });
  }

  private async performLibraryRebuild(reason: string, options: FullScanOptions): Promise<ScanSummary> {
    assertStoragePersistentWritable(storageService, 'library rebuild');
    assertValidStorageTopology(buildAppStorageTopologySnapshot());
    const storageState = storageService.refreshAvailability();
    if (!storageState.libraryAvailable) {
      throw new Error(storageState.reason ?? 'Configured library storage is unavailable');
    }
    this.assertRebuildIdentityAllowed(libraryIdentityService.preflight());

    log.info(
      joinLogParts([
        'Rebuild library index',
        formatStep('reason', reason),
        formatStep('root', normalizePath(appConfig.galleryRoot))
      ])
    );

    const priorIdentity = libraryIdentityService.readStoredIdentity(databaseManager.connection);
    const rebuildDerivativeReuseIndex = this.createRebuildDerivativeReuseIndex(imageRepository.listActive());
    maintenanceRepository.resetLibraryIndex();
    appSettingsRepository.remove(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
    appSettingsRepository.remove(LIBRARY_IDENTITY_SETTING_KEY);
    libraryIdentityService.resetSessionBaseline(databaseManager.connection, appConfig.galleryRoot);

    const summary = await this.performFullScan(reason, options, {
      rebuildDerivativeReuseIndex,
      isLibraryRebuild: true,
      preservedLibraryIdentity: priorIdentity
        ? { libraryId: priorIdentity.libraryId, createdAt: priorIdentity.createdAt }
        : null
    });
    if (
      summary.status !== 'failed'
      && summary.status !== 'skipped_unavailable'
      && summary.status !== 'cancelled'
      && !summary.safetyGuard?.blocked
      && summary.discoveryTrusted !== false
    ) {
      this.clearLibraryRebuildRequirement();
    }

    return summary;
  }

  private async performThumbnailRebuild(reason: string): Promise<ScanSummary> {
    assertStoragePersistentWritable(storageService, 'thumbnail rebuild');
    if (this.isLibraryRebuildRequired()) {
      throw new Error(LIBRARY_REBUILD_REQUIRED_MESSAGE);
    }
    assertValidStorageTopology(buildAppStorageTopologySnapshot());

    const runId = scanRunRepository.start();
    const summary = createEmptySummary();
    summary.runId = runId;
    const errors = new ScanErrorCollector(runId, reason);
    let derivativeSummary: DerivativeProcessingSummary = {
      durationMs: 0,
      generatedPreviews: 0,
      generatedThumbnails: 0,
      queuedJobs: 0
    };
    const rebuildStartedAt = performance.now();

    const storageState = storageService.refreshAvailability();
    if (!storageState.libraryAvailable) {
      return this.finishUnavailableRun(runId, reason, storageState);
    }

    const identityPreflight = libraryIdentityService.preflight();
    if (identityPreflight.blocking) {
      return this.finishIdentityBlockedRun(runId, reason, identityPreflight);
    }

    this.beginProgress(reason, runId);
    log.info(
      joinLogParts([
        'Rebuild thumbnails',
        formatStep('reason', reason),
        formatStep('root', normalizePath(appConfig.galleryRoot)),
        formatStep('media-errors', appConfig.scanMediaErrorMode)
      ])
    );

    try {
      const indexedImages = imageRepository.listActive();
      const indexedFolders = new Set(
        indexedImages
          .map((image) => getSourceFolderPathFromRelativePath(image.relative_path))
          .filter((folderPath): folderPath is string => Boolean(folderPath))
      );
      const derivativeJobs: DerivativeJob[] = indexedImages.map((image) => ({
        absolutePath: resolveOriginalPath(image.relative_path),
        relativePath: image.relative_path,
        thumbnailPath: image.thumbnail_path,
        previewPath: image.preview_path,
        force: true,
        kind: 'thumbnail'
      }));

      summary.scanned_files = indexedImages.length;
      this.setProgress({
        discoveredFolders: indexedFolders.size,
        processedFolders: indexedFolders.size,
        discoveredImages: indexedImages.length,
        processedImages: indexedImages.length,
        queuedDerivativeJobs: 0,
        processedDerivativeJobs: 0,
        generatedThumbnails: 0,
        generatedPreviews: 0,
        currentOperation: 'discovering_media',
        currentFile: null,
        currentPhaseMessage: getDiscoveryPhaseMessage(reason),
        currentFolder: null
      });

      assertValidStorageTopology(buildAppStorageTopologySnapshot());
      await this.clearThumbnailCache();
      derivativeSummary = await this.processDerivativeJobs(derivativeJobs, errors);
    } catch (error) {
      if (error instanceof StorageTopologyError) {
        summary.status = 'failed';
        summary.error_text = error.message;
        this.finishRun(runId, summary);
        this.finishProgress();
        throw error;
      }
      summary.status = 'failed';
      summary.error_text = error instanceof Error ? error.message : String(error);
      log.error('Thumbnail rebuild failed', summary.error_text);
    }

    await this.applyScanErrors(summary, errors);

    this.finishRun(runId, summary);
    log.table(
      `Finished thumbnail rebuild (${reason})`,
      [
        ['Status', summary.status],
        ['Indexed media', summary.scanned_files],
        ['Thumbnails', derivativeSummary.generatedThumbnails],
        ['Previews', derivativeSummary.generatedPreviews],
        ['Duration', formatDuration(elapsedMilliseconds(rebuildStartedAt))]
      ],
      summary.status === 'completed' ? 'success' : summary.status === 'completed_with_errors' ? 'warning' : 'error'
    );
    this.finishProgress();

    return summary;
  }

  private async performFullScan(
    reason: string,
    options: FullScanOptions,
    contextOptions: FullScanContextOptions = {}
  ): Promise<ScanSummary> {
    assertStoragePersistentWritable(storageService, 'full library scan');
    const runId = scanRunRepository.start();
    const summary = createEmptySummary();
    summary.runId = runId;
    const errors = new ScanErrorCollector(runId, reason);
    const warnings = new ScanErrorCollector(runId, reason, 'warning');
    const derivativeJobs = new Map<string, DerivativeJob>();
    const metrics: FullScanMetrics = {
      folderShortcutHits: 0,
      folderShortcutImagesSkipped: 0,
      folderShortcutMisses: 0,
      folderWritesCommitted: 0,
      folderWritesSkipped: 0,
      unchangedFiles: 0,
      unchangedFilesQueuedForDerivativeVerification: 0,
      unchangedFilesSkippedDerivativeVerification: 0,
      unchangedRowsRefreshed: 0,
      unchangedRowsSkippedRefresh: 0,
      discoveryDurationMs: 0,
      derivativeJobsQueued: 0,
      removedFolderStateRows: 0
    };
    let derivativeSummary: DerivativeProcessingSummary = {
      durationMs: 0,
      generatedPreviews: 0,
      generatedThumbnails: 0,
      queuedJobs: 0
    };
    const scanStartedAt = performance.now();
    const currentGalleryRoot = normalizePath(appConfig.galleryRoot);
    const storedGalleryRoot = appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
    const normalizedStoredGalleryRoot = storedGalleryRoot ? normalizePath(storedGalleryRoot) : null;
    const hasStoredGalleryRoot = normalizedStoredGalleryRoot !== null;
    const galleryRootChanged = normalizedStoredGalleryRoot !== null
      ? !areGalleryRootsEquivalent(normalizedStoredGalleryRoot, currentGalleryRoot)
      : true;
    const avifMetadataRepairPending = this.isAvifMetadataRepairPending();
    const deferredAbsences = createDeferredAbsencePlan();
    const imageProcessingContext: ImageProcessingContext = {
      galleryRootChanged,
      hasStoredGalleryRoot,
      avifMetadataRepairPending,
      moveReconciliationEnabled: false,
      claimedMoveImageIds: new Set<number>(),
      rebuildDerivativeReuseIndex: contextOptions.rebuildDerivativeReuseIndex,
      admissionContentReview: contextOptions.workFolderName !== undefined,
      deferredAbsences
    };
    const treatStoriesAsFolders = this.shouldTreatStoriesAsFolders();
    const treatCarouselsAsFolders = this.shouldTreatCarouselsAsFolders();
    const excludedFolderRules = this.getEffectiveExcludedFolderRules();
    const scopedCreatorNames = contextOptions.creatorNames
      ? new Set(contextOptions.creatorNames.map((name) => normalizePath(name).toLocaleLowerCase()))
      : null;
    const workScoped = contextOptions.workFolderName !== undefined;
    const operation = this.activeOperation;
    const eager = appConfig.derivativeMode !== 'lazy';
    const hadDerivativeRepairPending = eager && appSettingsRepository.get(SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY) === '1';
    if (!workScoped && !scopedCreatorNames && hadDerivativeRepairPending && !options.repairUnchangedDerivatives) {
      options = { ...options, repairUnchangedDerivatives: true };
    }
    const scanScopeKey = workScoped
      ? `work:${normalizePath(contextOptions.creatorNames?.[0] ?? '')}/${normalizePath(contextOptions.workFolderName ?? '')}`
      : scopedCreatorNames
        ? `creator:${[...scopedCreatorNames].sort((a, b) => a.localeCompare(b)).join(',')}`
        : 'full';

    const storageState = storageService.refreshAvailability();
    if (!storageState.libraryAvailable) {
      missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
      return this.finishUnavailableRun(runId, reason, storageState);
    }

    const identityPreflight = libraryIdentityService.preflight();
    if (
      identityPreflight.blocking
      && !(contextOptions.isLibraryRebuild && identityPreflight.state === 'relocation_required')
    ) {
      missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
      if (identityPreflight.state === 'relocation_required' && !this.isLibraryRebuildRequired() && normalizedStoredGalleryRoot) {
        this.markLibraryRebuildRequired(normalizedStoredGalleryRoot);
      }
      return this.finishIdentityBlockedRun(runId, reason, identityPreflight);
    }
    summary.identityState = identityPreflight.state;
    const coverageBaseline = workScoped
      ? createEmptyCoverageBaseline()
      : captureScanCoverageBaseline(databaseManager.connection, {
          excludedRules: excludedFolderRules,
          scopedCreatorNames
        });
    let absenceGatePassed = false;
    let absenceDriftDetected = false;
    let absenceDriftMessage: string | null = null;

    this.beginProgress(reason, runId);
    log.info(
      joinLogParts([
        `Starting full scan (${reason})`,
        formatStep('repair-derivatives', formatToggle(options.repairUnchangedDerivatives)),
        formatStep('storage-migration', formatToggle(options.allowDerivativeMigration)),
        formatStep('root-changed', formatToggle(galleryRootChanged)),
        formatStep('stored-root', formatToggle(hasStoredGalleryRoot)),
        formatStep('avif-repair', formatToggle(avifMetadataRepairPending)),
        formatStep('media-errors', appConfig.scanMediaErrorMode),
        formatStep('stories-as-folders', formatToggle(treatStoriesAsFolders)),
        formatStep('carousels-as-folders', formatToggle(treatCarouselsAsFolders)),
        excludedFolderRules.length > 0 ? formatStep('excluded-folders', excludedFolderRules.join(',')) : null,
        appConfig.managedGalleryRelativeIgnores.length > 0
          ? formatStep('ignored-managed-paths', appConfig.managedGalleryRelativeIgnores.join(','))
          : null,
        formatStep('discovery-concurrency', appConfig.scanDiscoveryConcurrency),
        formatStep('derivative-concurrency', appConfig.scanDerivativeConcurrency)
      ])
    );

    try {
      // Reuse this pre-discovery result only within the current scan. Migration can
      // change it, and the post-scan cleanup guard must still check independently.
      let migrationComplete = derivativeMigrationService.isMigrationComplete();
      const migrationPending = !migrationComplete;
      const requiresDerivativeMigration = !workScoped && options.allowDerivativeMigration && migrationPending;
      if (requiresDerivativeMigration) {
        this.setProgress({
          phase: 'migration',
          currentOperation: imageRepository.countAll() > 0 ? 'checking_derivatives' : null,
          currentFile: null,
          currentPhaseMessage: getMigrationPhaseMessage(),
          currentFolder: null,
          discoveredFolders: 0,
          processedFolders: 0,
          discoveredImages: 0,
          processedImages: 0,
          queuedDerivativeJobs: 0,
          processedDerivativeJobs: 0,
          generatedThumbnails: 0,
          generatedPreviews: 0,
          repairedDerivativeFiles: 0,
          backfilledAssetKeys: 0
        });
        this.updateMigrationProgress({
          totalRows: imageRepository.countAll(),
          processedRows: 0,
          movedFiles: 0,
          missingFiles: 0,
          repairedFiles: 0,
          backfilledAssetKeys: 0,
          currentOperation: imageRepository.countAll() > 0 ? 'checking_derivatives' : null,
          currentFile: null,
          currentPhaseMessage: getMigrationPhaseMessage()
        });
        this.logProgress('phase');
      }

      let migrationSummary: DerivativeMigrationSummary = {
        totalRows: 0,
        processedRows: 0,
        movedFiles: 0,
        missingFiles: 0,
        repairedFiles: 0,
        backfilledAssetKeys: 0,
        currentOperation: null,
        currentFile: null,
        currentPhaseMessage: getMigrationPhaseMessage(),
        migratedRows: 0,
        repairedRows: 0,
        repairErrors: 0,
        complete: migrationComplete
      };
      if (requiresDerivativeMigration) {
        migrationSummary = await derivativeMigrationService.ensureMigrated({
          onProgress: (progress) => {
            this.updateMigrationProgress(progress);
          },
          onError: async (error) => {
            await errors.add(formatScanError(error.currentFile, error.message, {
              sourcePath: error.sourcePath
            }));
          }
        });
        migrationComplete = migrationSummary.complete && derivativeMigrationService.isMigrationComplete();
      }
      if (requiresDerivativeMigration) {
        this.updateMigrationProgress(migrationSummary);
        this.setProgress({
          phase: 'discovery',
          currentOperation: 'discovering_media',
          currentFile: null,
          currentPhaseMessage: getDiscoveryPhaseMessage(reason),
          currentFolder: null
        });
        this.logProgress('phase');
      }
      const isControllableFullScan =
        !contextOptions.isLibraryRebuild
        && reason !== 'rebuild'
        && (!requiresDerivativeMigration || migrationSummary.complete)
        && !workScoped
        && !scopedCreatorNames;
      if (operation && isControllableFullScan) {
        operation.controllable = true;
        if (shutdownCoordinator.isDraining()) {
          operation.control('cancel');
        }
      }
      imageProcessingContext.moveReconciliationEnabled =
        !galleryRootChanged && migrationSummary.complete && migrationComplete;

      const existingFolders = folderRepository.getAll();
      if (!appConfig.cosGalleryMode && !treatCarouselsAsFolders && !galleryRootChanged) {
        const index: NonNullable<ImageProcessingContext['carouselSourceIndex']> = new Map();
        // Keep original identities even if another folder is processed before the destination.
        for (const image of postRepository.listCarouselSourceImages()) {
          const signature = createReusableDerivativeSignature(image.fileSize, image.mtimeMs, image.extension);
          const candidates = index.get(signature) ?? [];
          candidates.push(image);
          index.set(signature, candidates);
        }
        imageProcessingContext.carouselSourceIndex = index;
      }
      if (!workScoped && treatCarouselsAsFolders) {
        deferredAbsences.softDeleteReservedCarouselsForLegacyMode = true;
      }
      if (!workScoped && galleryRootChanged && normalizedStoredGalleryRoot && existingFolders.length > 0) {
        this.markLibraryRebuildRequired(normalizedStoredGalleryRoot);
        log.info(
          joinLogParts([
            'Gallery root changed',
            formatStep('previous', normalizedStoredGalleryRoot),
            formatStep('current', currentGalleryRoot)
          ])
        );
      }
      const folderScanStates = new Map(
        folderScanStateRepository.getAll().map((state) => [normalizePath(state.folder_path), state])
      );
      const usedSlugs = new Set(existingFolders.map((folder) => folder.slug));
      const activeFolderPaths = new Set<string>();
      const discoveredFolderIds = new Set<number>();
      const discoveryStartedAt = performance.now();
      let discoveredSourceFolders = 0;

      const applyScanResult = (result: SourceFolderScanResult) => {
        summary.scanned_files += result.scannedFiles;
        summary.new_files += result.newFiles;
        summary.updated_files += result.updatedFiles;
        summary.removed_files += result.removedFiles;
        metrics.unchangedFiles += result.unchangedFiles;
        metrics.unchangedRowsRefreshed += result.refreshedUnchangedRows;
        metrics.unchangedRowsSkippedRefresh += result.skippedUnchangedRows;

        if (result.discoveredDirectImages && result.folder) {
          activeFolderPaths.add(result.sourceFolderPath);
          discoveredFolderIds.add(result.folder.id);
          if (result.wroteFolder) {
            metrics.folderWritesCommitted += 1;
          } else {
            metrics.folderWritesSkipped += 1;
          }
        }

        if (result.usedFolderShortcut) {
          metrics.folderShortcutHits += 1;
          metrics.folderShortcutImagesSkipped += result.unchangedFiles;
          metrics.unchangedFilesSkippedDerivativeVerification += result.unchangedFiles;

          log.info(
            joinLogParts([
              'Folder shortcut',
              result.sourceFolderPath,
              formatStep('files', result.unchangedFiles)
            ])
          );
        } else {
          metrics.folderShortcutMisses += 1;
          if (options.repairUnchangedDerivatives) {
            metrics.unchangedFilesQueuedForDerivativeVerification += result.unchangedFiles;
          } else {
            metrics.unchangedFilesSkippedDerivativeVerification += result.unchangedFiles;
          }
        }
      };

      const verifiedWorkRelativePaths: string[] = [];
      if (appConfig.cosGalleryMode) {
        const creatorEntries = await this.scanTask(() => fs.readdir(appConfig.galleryRoot, { withFileTypes: true }));
        const creators = creatorEntries
          .filter((entry) => {
            if (!entry.isDirectory()) return false;
            const relativePath = normalizePath(entry.name);
            return (
              (!scopedCreatorNames || scopedCreatorNames.has(relativePath.toLocaleLowerCase())) &&
              !isHiddenPath(relativePath) &&
              !this.isManagedGalleryPath(relativePath) &&
              !matchesExcludedFolder(relativePath, excludedFolderRules)
            );
          })
          .sort((a, b) => compareNaturalFilename(a.name, b.name));

        for (const creator of creators) {
          await operation?.checkpoint();
          const sourceFolder = {
            absolutePath: path.join(appConfig.galleryRoot, creator.name),
            relativePath: normalizePath(creator.name)
          };
          discoveredSourceFolders += 1;
          this.setProgress({
            discoveredFolders: this.progress.discoveredFolders + 1,
            currentFolder: sourceFolder.relativePath
          });

          const creatorScan = await this.scanCreatorWorks(
            sourceFolder,
            existingFolders,
            usedSlugs,
            folderScanStates,
            derivativeJobs,
            errors,
            options,
            imageProcessingContext,
            excludedFolderRules,
            contextOptions.workFolderName
          );

          if (creatorScan.ownerFolder) {
            activeFolderPaths.add(sourceFolder.relativePath);
            discoveredFolderIds.add(creatorScan.ownerFolder.id);
          }
          if (creatorScan.verifiedWorkRelativePaths && !creator.isSymbolicLink()) {
            verifiedWorkRelativePaths.push(...creatorScan.verifiedWorkRelativePaths);
          }
          for (const workResult of creatorScan.results) {
            if (workResult.folder) discoveredFolderIds.add(workResult.folder.id);
            applyScanResult(workResult);
          }

          this.setProgress({ processedFolders: this.progress.processedFolders + 1 });
          this.logProgress('folder');
        }
      } else {
        const carouselDiscovery: CarouselDiscovery = { posts: [], scopes: [] };
        await this.walkMediaSourceFolders(appConfig.galleryRoot, async (sourceFolder) => {
          discoveredSourceFolders += 1;
          const result = await this.scanSourceFolder(
            sourceFolder,
            existingFolders,
            usedSlugs,
            folderScanStates,
            derivativeJobs,
            errors,
            options,
            imageProcessingContext
          );

          applyScanResult(result);

          if (!treatStoriesAsFolders && result.folder && result.discoveredDirectImages) {
            const storyResults = await this.scanStoryFoldersForOwnerFolder(
              result.folder,
              sourceFolder,
              existingFolders,
              usedSlugs,
              folderScanStates,
              derivativeJobs,
              errors,
              options,
              imageProcessingContext,
              excludedFolderRules
            );

            for (const storyResult of storyResults) {
              if (storyResult.folder) discoveredFolderIds.add(storyResult.folder.id);
              applyScanResult(storyResult);
            }
          }

          if (!treatCarouselsAsFolders) {
            const carouselScan = await this.scanReservedCarousels(
              sourceFolder,
              existingFolders,
              usedSlugs,
              folderScanStates,
              derivativeJobs,
              errors,
              warnings,
              options,
              imageProcessingContext,
              carouselDiscovery,
              excludedFolderRules
            );
            const ownerFolder = carouselScan.ownerFolder ?? result.folder;
            const carouselResults = carouselScan.results;

            if (carouselResults.length > 0 && ownerFolder) {
              activeFolderPaths.add(sourceFolder.relativePath);
              discoveredFolderIds.add(ownerFolder.id);
            }

            for (const carouselResult of carouselResults) {
              if (carouselResult.folder) discoveredFolderIds.add(carouselResult.folder.id);
              applyScanResult(carouselResult);
            }
          }

          this.setProgress({ processedFolders: this.progress.processedFolders + 1 });
          this.logProgress('folder');
        }, null, treatStoriesAsFolders, treatCarouselsAsFolders, excludedFolderRules);

        await this.reconcileCarouselPosts(carouselDiscovery, deferredAbsences);
      }

      await operation?.checkpoint();

      if (!scopedCreatorNames) {
        for (const folder of existingFolders) {
          if (!discoveredFolderIds.has(folder.id)) {
            deferredAbsences.missingFolderIds.push(folder.id);
            deferredAbsences.missingFolderPaths.push(normalizePath(folder.folder_path));
          }
        }
        deferredAbsences.deleteMissingScanStateActivePaths = [...activeFolderPaths];
      }

      const postScanPreflight = libraryIdentityService.preflight();
      const resolvedAbsences = resolveDeferredAbsences(
        databaseManager.connection,
        deferredAbsences,
        coverageBaseline,
        excludedFolderRules
      );
      const gateResult = evaluateScanSafetyGate({
        scope: scanScopeKey,
        isWorkScoped: workScoped,
        isCreatorScoped: Boolean(scopedCreatorNames && !workScoped),
        cosGalleryMode: appConfig.cosGalleryMode,
        excludedRules: excludedFolderRules,
        preScanPreflight: identityPreflight,
        postScanPreflight,
        baseline: coverageBaseline,
        getConfirmationIndexGeneration: () => computeIndexGeneration(databaseManager.connection),
        resolvedAbsences,
        ioErrorCount: errors.operationalErrorCount,
        partialWriteOccurred: summary.new_files > 0 || summary.updated_files > 0,
        confirmMissingDigest: contextOptions.confirmMissingDigest,
        confirmTtlMs: contextOptions.confirmTtlMs
      });

      summary.identityState = postScanPreflight.state;
      summary.verifiedAnchorFingerprint = postScanPreflight.anchorFingerprint;
      summary.verifiedTopLevelDirNames = postScanPreflight.actualTopLevelDirNames;
      summary.verifiedWorkRelativePaths = appConfig.cosGalleryMode ? verifiedWorkRelativePaths : undefined;

      metrics.discoveryDurationMs = elapsedMilliseconds(discoveryStartedAt);
      metrics.derivativeJobsQueued = derivativeJobs.size;

      log.table('Discovery complete', [
        ['Folders', discoveredSourceFolders],
        ['Files', summary.scanned_files],
        ['New', summary.new_files],
        ['Updated', summary.updated_files],
        ['Removed', summary.removed_files],
        ['Shortcuts', metrics.folderShortcutHits],
        ['Queued derivatives', metrics.derivativeJobsQueued],
        ['Duration', formatDuration(metrics.discoveryDurationMs)]
      ]);

      if (gateResult.safetyGuard?.blocked) {
        summary.safetyGuard = gateResult.safetyGuard;
        summary.discoveryTrusted = false;
        summary.status = 'failed';
        summary.error_text = `[SAFETY_GUARD:${gateResult.safetyGuard.code}] ${gateResult.safetyGuard.message}`;
        log.error(
          joinLogParts([
            `Scan safety gate blocked absence commit (${reason})`,
            formatStep('rule', gateResult.safetyGuard.rule),
            formatStep('code', gateResult.safetyGuard.code),
            formatStep('can-confirm', formatToggle(gateResult.safetyGuard.canConfirm)),
            formatStep('partial-write', formatToggle(gateResult.safetyGuard.partialWriteWithoutAbsenceCommit)),
            gateResult.safetyGuard.message
          ])
        );
      } else {
        if (eager && derivativeJobs.size > 0) {
          this.markDerivativeRepairPending();
        }
        derivativeSummary = await this.processDerivativeJobs([...derivativeJobs.values()], errors);

        // Seal cancellation before committing any deferred removals or folder scan states.
        await operation?.sealControls();

        let commitPreflight = postScanPreflight;
        let postDerivativeBlocked = false;
        if (derivativeJobs.size > 0) {
          const postDerivativeCheck = this.verifyCommitRootIdentity(
            postScanPreflight,
            coverageBaseline,
            resolvedAbsences,
            summary,
            errors,
            'after derivative generation'
          );
          commitPreflight = postDerivativeCheck.preflight;
          postDerivativeBlocked = postDerivativeCheck.blocked;
          if (postDerivativeBlocked) {
            missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
            this.invalidateDriftedScanStates(deferredAbsences);
          }
        }

        if (!postDerivativeBlocked) {
          if (gateResult.allowAbsenceCommit) {
            const revalidation = await this.revalidateDeferredAbsencePlanBeforeCommit(
              deferredAbsences,
              excludedFolderRules
            );
            if (revalidation.drifted) {
              absenceDriftDetected = true;
              missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
              this.invalidateDriftedScanStates(deferredAbsences);
              if (revalidation.ioErrors.length > 0) {
                for (const ioError of revalidation.ioErrors) {
                  await errors.add(formatScanError(ioError.relativePath, ioError.message));
                }
                const sample = revalidation.ioErrors
                  .slice(0, 5)
                  .map((entry) => `${entry.relativePath}: ${entry.message}`)
                  .join('; ');
                const message = `Pre-commit absence revalidation encountered ${revalidation.ioErrors.length} filesystem I/O error(s) (${sample}); all deferred soft-deletes, Post retirements, and folder-state commits were withheld.`;
                summary.safetyGuard = {
                  blocked: true,
                  code: 'DISCOVERY_IO_ERROR',
                  rule: 'R5',
                  message,
                  identityState: commitPreflight.state,
                  canConfirm: false,
                  missingDigest: null,
                  missingDigestExpiresAt: null,
                  partialWriteWithoutAbsenceCommit: summary.new_files > 0 || summary.updated_files > 0,
                  metrics: {
                    indexedActiveCreators: coverageBaseline.indexedActiveCreators,
                    discoveredActiveCreators: Math.max(0, coverageBaseline.indexedActiveCreators - resolvedAbsences.unexplainedMissingCreators.length),
                    unexplainedMissingCreators: resolvedAbsences.unexplainedMissingCreators.length,
                    indexedActiveWorks: coverageBaseline.indexedActiveWorks,
                    unexplainedMissingWorks: resolvedAbsences.unexplainedMissingWorks.length,
                    indexedActiveImages: coverageBaseline.indexedActiveImages,
                    unexplainedMissingImages: resolvedAbsences.unexplainedMissingImages.length,
                    wipedCreators: resolvedAbsences.wipedCreators,
                    ioErrorCount: Math.max(revalidation.ioErrors.length, errors.operationalErrorCount)
                  }
                };
                summary.discoveryTrusted = false;
                summary.status = 'failed';
                summary.error_text = `[SAFETY_GUARD:DISCOVERY_IO_ERROR] ${message}`;
                log.error(
                  joinLogParts([
                    `Pre-commit absence revalidation failed (${reason})`,
                    formatStep('io-errors', revalidation.ioErrors.length),
                    message
                  ])
                );
              } else {
                const sample = revalidation.reappearedPaths.slice(0, 5).join(', ');
                const countLabel = revalidation.truncatedReappeared
                  ? `${revalidation.reappearedPaths.length}+`
                  : String(revalidation.reappearedPaths.length);
                const extra = revalidation.truncatedReappeared
                  ? ' (+more)'
                  : revalidation.reappearedPaths.length > 5
                    ? ` (+${revalidation.reappearedPaths.length - 5} more)`
                    : '';
                const warningMessage = `Deferred absence commit withheld: ${countLabel} missing path(s) reappeared on disk before commit (${sample}${extra}); re-run scan to converge.`;
                await warnings.add(warningMessage);
                absenceDriftMessage = warningMessage;
                summary.discoveryTrusted = false;
                if (summary.status !== 'failed' && summary.status !== 'cancelled') {
                  summary.status = 'completed_with_errors';
                }
                log.info(
                  joinLogParts([
                    `Withheld stale deferred absence plan (${reason})`,
                    formatStep('reappeared', countLabel),
                    `${sample}${extra}`
                  ])
                );
              }
            } else {
              // Final synchronous root-identity check right before SQLite commit with zero async gap (CG-R17-03 / CG5-06).
              const preCommitIdentity = this.verifyCommitRootIdentity(
                postScanPreflight,
                coverageBaseline,
                resolvedAbsences,
                summary,
                errors,
                'immediately before absence commit'
              );
              commitPreflight = preCommitIdentity.preflight;
              if (preCommitIdentity.blocked) {
                missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
                this.invalidateDriftedScanStates(deferredAbsences);
              } else {
                const committed = this.commitDeferredAbsences(deferredAbsences);
                summary.removed_files += committed.removedFiles;
                metrics.removedFolderStateRows = committed.removedFolderStateRows;
                absenceGatePassed = true;
                if (!workScoped) postRepository.syncRepresentativePlaces();
              }
            }
          } else {
            const preStateIdentity = this.verifyCommitRootIdentity(
              postScanPreflight,
              coverageBaseline,
              resolvedAbsences,
              summary,
              errors,
              'before scan-state commit'
            );
            commitPreflight = preStateIdentity.preflight;
            if (preStateIdentity.blocked) {
              missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
              this.invalidateDriftedScanStates(deferredAbsences);
            } else {
              this.commitDeferredScanStatesOnly(deferredAbsences);
              if (!workScoped) postRepository.syncRepresentativePlaces();
            }
          }
        }
      }

      if (
        !workScoped
        && !scopedCreatorNames
        && absenceGatePassed
        && !absenceDriftDetected
        && gateResult.discoveryTrusted
        && summary.status === 'completed'
        && !errors.hasErrors
        && !summary.safetyGuard?.blocked
        && derivativeMigrationService.isMigrationComplete()
      ) {
        await derivativeMigrationService.cleanupStaleDerivatives();
      }
    } catch (error) {
      if (error instanceof ScanCancelledError || operation?.isCancelling) {
        missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
        summary.status = 'cancelled';
        summary.discoveryTrusted = false;
        log.info(`Full scan cancelled (${reason})`);
      } else {
        if (!(error instanceof MediaContentError) && !(error instanceof MediaContentReviewStop)) errors.markOperationalFailure();
        summary.status = 'failed';
        summary.discoveryTrusted = false;
        const baseErrorMessage = error instanceof Error ? error.message : String(error);
        const pendingAtAbort = resolveDeferredAbsences(
          databaseManager.connection,
          deferredAbsences,
          coverageBaseline,
          excludedFolderRules
        );
        if (
          !(error instanceof MediaContentError)
          && !(error instanceof MediaContentReviewStop)
          && !(error instanceof CreatorWorkPostTopologyError)
          && !(error instanceof CarouselReconciliationError)
          && pendingAtAbort.hasPendingAbsences
        ) {
          const postAbortPreflight = libraryIdentityService.preflight();
          const discoveredActiveCreators = Math.max(
            0,
            coverageBaseline.indexedActiveCreators - pendingAtAbort.unexplainedMissingCreators.length
          );
          summary.safetyGuard = {
            blocked: true,
            code: 'DISCOVERY_IO_ERROR',
            rule: 'R5',
            message: `Scan aborted due to I/O or discovery failure (${baseErrorMessage}); all deferred soft-deletes, Post retirements, and folder-state cleanups were withheld.`,
            identityState: postAbortPreflight.state,
            canConfirm: false,
            missingDigest: null,
            missingDigestExpiresAt: null,
            partialWriteWithoutAbsenceCommit: summary.new_files > 0 || summary.updated_files > 0,
            metrics: {
              indexedActiveCreators: coverageBaseline.indexedActiveCreators,
              discoveredActiveCreators,
              unexplainedMissingCreators: pendingAtAbort.unexplainedMissingCreators.length,
              indexedActiveWorks: coverageBaseline.indexedActiveWorks,
              unexplainedMissingWorks: pendingAtAbort.unexplainedMissingWorks.length,
              wipedCreators: pendingAtAbort.wipedCreators,
              ioErrorCount: Math.max(1, errors.operationalErrorCount)
            }
          };
          summary.error_text = `[SAFETY_GUARD:DISCOVERY_IO_ERROR] ${summary.safetyGuard.message}`;
        } else {
          summary.error_text = baseErrorMessage;
        }
        log.error('Full scan failed', summary.error_text);
      }
    }

    if (operation) {
      operation.controllable = false;
    }
    await this.applyScanErrors(summary, errors);
    await this.applyScanWarnings(summary, warnings);
    if (absenceDriftMessage) {
      if (summary.status !== 'failed' && summary.status !== 'cancelled') {
        summary.status = 'completed_with_errors';
      }
      summary.error_text = summary.error_text
        ? `${summary.error_text}\n${absenceDriftMessage}`.slice(0, MAX_SCAN_ERROR_TEXT_LENGTH)
        : absenceDriftMessage.slice(0, MAX_SCAN_ERROR_TEXT_LENGTH);
    }
    if (workScoped && errors.hasOnlyContentFailures) {
      summary.admissionIssue = {
        kind: 'review',
        code: 'MEDIA_CONTENT_REVIEW_REQUIRED',
        message: '图集含有无法解码或超出处理限制的文件，请核对文件处置',
        ...(summary.error_text ? { detail: summary.error_text } : {})
      };
    }

    if (
      !workScoped
      && !scopedCreatorNames
      && absenceGatePassed
      && !absenceDriftDetected
      && summary.status !== 'failed'
      && summary.status !== 'cancelled'
      && !summary.safetyGuard?.blocked
    ) {
      appSettingsRepository.setMany([
        {
          key: LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
          value: currentGalleryRoot
        },
        {
          key: CAROUSELS_APPLIED_MODE_SETTING_KEY,
          value: serializeTreatCarouselsAsFoldersSetting(treatCarouselsAsFolders)
        }
      ]);
      libraryIdentityService.ensureOrRefreshAfterScan(
        databaseManager.connection,
        appConfig.galleryRoot,
        contextOptions.preservedLibraryIdentity ?? null
      );
    }

    if (!workScoped && absenceGatePassed && !absenceDriftDetected && summary.status === 'completed' && !errors.hasErrors && avifMetadataRepairPending) {
      this.markAvifMetadataRepairComplete();
    }

    if (
      eager
      && absenceGatePassed
      && !absenceDriftDetected
      && summary.status === 'completed'
      && !errors.hasErrors
      && !summary.safetyGuard?.blocked
      && ((!workScoped && !scopedCreatorNames) || !hadDerivativeRepairPending)
    ) {
      appSettingsRepository.remove(SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY);
    }

    this.finishRun(runId, summary);
    summary.discoveryTrusted = absenceGatePassed && !absenceDriftDetected && summary.status === 'completed' && !errors.hasErrors && !summary.safetyGuard?.blocked;
    log.table(`Finished full scan (${reason})`, [
      ['Status', summary.status],
      ['Files', summary.scanned_files],
      ['New', summary.new_files],
      ['Updated', summary.updated_files],
      ['Removed', summary.removed_files],
      ['Thumbnails', derivativeSummary.generatedThumbnails],
      ['Previews', derivativeSummary.generatedPreviews],
      ['Duration', formatDuration(elapsedMilliseconds(scanStartedAt))]
    ], summary.status === 'completed' ? 'success' : summary.status === 'completed_with_errors' || summary.status === 'cancelled' ? 'warning' : 'error');
    if (!contextOptions.deferFinishProgress) {
      this.finishProgress();
    }

    return summary;
  }

  private async performIncrementalScan(relativePaths: string[], reason: string): Promise<ScanSummary> {
    assertStoragePersistentWritable(storageService, 'incremental library scan');
    const runId = scanRunRepository.start();
    const summary = createEmptySummary();
    summary.runId = runId;
    const errors = new ScanErrorCollector(runId, reason);
    const warnings = new ScanErrorCollector(runId, reason, 'warning');
    const derivativeJobs = new Map<string, DerivativeJob>();
    const operation = this.activeOperation;
    const eager = appConfig.derivativeMode !== 'lazy';
    const hadDerivativeRepairPending = eager && appSettingsRepository.get(SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY) === '1';
    let fallbackReason: string | null = null;

    const storageState = storageService.refreshAvailability();
    if (!storageState.libraryAvailable) {
      return this.finishUnavailableRun(runId, reason, storageState);
    }

    const identityPreflight = libraryIdentityService.preflight();
    if (identityPreflight.blocking) {
      return this.finishIdentityBlockedRun(runId, reason, identityPreflight);
    }
    summary.identityState = identityPreflight.state;

    if (hadDerivativeRepairPending) {
      this.finishRun(runId, summary);
      return this.performFullScan(
        `${reason}:repair-fallback`,
        resolveFullScanOptions({
          allowDerivativeMigration: false
        })
      );
    }

    const normalizedPaths = [...new Set(relativePaths.map((value) => normalizePath(value)).filter(Boolean))];
    const impactedSourceFolders = new Set<string>();
    const treatStoriesAsFolders = this.shouldTreatStoriesAsFolders();
    const excludedFolderRules = this.getEffectiveExcludedFolderRules();

    for (const relativePath of normalizedPaths) {
      if (isHiddenPath(relativePath)) {
        continue;
      }

      if (this.isManagedGalleryPath(relativePath)) {
        continue;
      }

      if (!isSupportedMediaFile(path.basename(relativePath))) {
        continue;
      }

      const sourceFolderPath = getSourceFolderPathFromRelativePath(relativePath);
      const exclusionTargetPath = sourceFolderPath ?? relativePath;
      if (matchesExcludedFolder(exclusionTargetPath, excludedFolderRules)) {
        continue;
      }

      if (!treatStoriesAsFolders && findReservedStoriesOwnerPath(relativePath)) {
        fallbackReason = `${reason}:fallback`;
        break;
      }

      const treatCarouselsAsFolders = this.shouldTreatCarouselsAsFolders();
      if (!treatCarouselsAsFolders && findReservedCarouselsOwnerPath(relativePath)) {
        fallbackReason = `${reason}:fallback`;
        break;
      }

      if (!sourceFolderPath) {
        fallbackReason = `${reason}:fallback`;
        break;
      }

      impactedSourceFolders.add(sourceFolderPath);
    }

    if (fallbackReason !== null) {
      this.finishRun(runId, summary);
      return this.performFullScan(
        fallbackReason,
        resolveFullScanOptions({
          allowDerivativeMigration: false
        })
      );
    }

    this.beginProgress(reason, runId);
    this.setProgress({
      discoveredFolders: impactedSourceFolders.size,
      discoveredImages: 0
    });

    if (operation) {
      operation.controllable = true;
      if (shutdownCoordinator.isDraining()) {
        operation.control('cancel');
      }
    }

    log.info(
      joinLogParts([
        `Starting incremental scan (${reason})`,
        formatStep('files', normalizedPaths.length),
        formatStep('source-folders', impactedSourceFolders.size),
        formatStep('media-errors', appConfig.scanMediaErrorMode)
      ])
    );

    let absenceGatePassed = false;
    let absenceDriftDetected = false;
    let absenceDriftMessage: string | null = null;
    try {
      const existingFolders = folderRepository.getAll();
      const usedSlugs = new Set(existingFolders.map((folder) => folder.slug));
      const folderScanStates = new Map(
        folderScanStateRepository.getAll().map((state) => [normalizePath(state.folder_path), state])
      );
      const deferredAbsences = createDeferredAbsencePlan();
      const coverageBaseline = captureScanCoverageBaseline(databaseManager.connection, {
        excludedRules: excludedFolderRules,
        scopedCreatorNames: null
      });
      const imageProcessingContext: ImageProcessingContext = {
        galleryRootChanged: false,
        hasStoredGalleryRoot: appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY) !== null,
        avifMetadataRepairPending: false,
        moveReconciliationEnabled: false,
        claimedMoveImageIds: new Set<number>(),
        deferredAbsences
      };
      const incrementalOptions = resolveFullScanOptions({
        repairUnchangedDerivatives: false,
        allowDerivativeMigration: false
      });

      for (const sourceFolderPath of impactedSourceFolders) {
        await operation?.checkpoint();
        const result = await this.scanSourceFolder(
          {
            absolutePath: path.join(appConfig.galleryRoot, sourceFolderPath),
            relativePath: sourceFolderPath
          },
          existingFolders,
          usedSlugs,
          folderScanStates,
          derivativeJobs,
          errors,
          incrementalOptions,
          imageProcessingContext
        );

        summary.scanned_files += result.scannedFiles;
        summary.new_files += result.newFiles;
        summary.updated_files += result.updatedFiles;
        summary.removed_files += result.removedFiles;

        this.setProgress({
          processedFolders: this.progress.processedFolders + 1
        });
        this.logProgress('folder');
      }

      await operation?.checkpoint();

      const postScanPreflight = libraryIdentityService.preflight();
      const resolvedAbsences = resolveDeferredAbsences(
        databaseManager.connection,
        deferredAbsences,
        coverageBaseline,
        excludedFolderRules
      );
      const gateResult = evaluateScanSafetyGate({
        scope: 'incremental',
        isWorkScoped: false,
        isCreatorScoped: false,
        cosGalleryMode: appConfig.cosGalleryMode,
        excludedRules: excludedFolderRules,
        preScanPreflight: identityPreflight,
        postScanPreflight,
        baseline: coverageBaseline,
        getConfirmationIndexGeneration: () => computeIndexGeneration(databaseManager.connection),
        resolvedAbsences,
        ioErrorCount: errors.operationalErrorCount,
        partialWriteOccurred: summary.new_files > 0 || summary.updated_files > 0
      });
      summary.identityState = postScanPreflight.state;

      if (gateResult.safetyGuard?.blocked) {
        summary.safetyGuard = gateResult.safetyGuard;
        summary.discoveryTrusted = false;
        summary.status = 'failed';
        summary.error_text = `[SAFETY_GUARD:${gateResult.safetyGuard.code}] ${gateResult.safetyGuard.message}`;
      } else {
        if (eager && derivativeJobs.size > 0) {
          this.markDerivativeRepairPending();
        }
        await this.processDerivativeJobs([...derivativeJobs.values()], errors);
        await operation?.sealControls();

        let commitPreflight = postScanPreflight;
        let postDerivativeBlocked = false;
        if (derivativeJobs.size > 0) {
          const postDerivativeCheck = this.verifyCommitRootIdentity(
            postScanPreflight,
            coverageBaseline,
            resolvedAbsences,
            summary,
            errors,
            'after derivative generation'
          );
          commitPreflight = postDerivativeCheck.preflight;
          postDerivativeBlocked = postDerivativeCheck.blocked;
          if (postDerivativeBlocked) {
            this.invalidateDriftedScanStates(deferredAbsences);
          }
        }

        if (!postDerivativeBlocked) {
          if (gateResult.allowAbsenceCommit) {
            const revalidation = await this.revalidateDeferredAbsencePlanBeforeCommit(
              deferredAbsences,
              excludedFolderRules
            );
            if (revalidation.drifted) {
              absenceDriftDetected = true;
              this.invalidateDriftedScanStates(deferredAbsences);
              if (revalidation.ioErrors.length > 0) {
                for (const ioError of revalidation.ioErrors) {
                  await errors.add(formatScanError(ioError.relativePath, ioError.message));
                }
                const sample = revalidation.ioErrors
                  .slice(0, 5)
                  .map((entry) => `${entry.relativePath}: ${entry.message}`)
                  .join('; ');
                const message = `Pre-commit absence revalidation encountered ${revalidation.ioErrors.length} filesystem I/O error(s) (${sample}); all deferred soft-deletes, Post retirements, and folder-state commits were withheld.`;
                summary.safetyGuard = {
                  blocked: true,
                  code: 'DISCOVERY_IO_ERROR',
                  rule: 'R5',
                  message,
                  identityState: commitPreflight.state,
                  canConfirm: false,
                  missingDigest: null,
                  missingDigestExpiresAt: null,
                  partialWriteWithoutAbsenceCommit: summary.new_files > 0 || summary.updated_files > 0,
                  metrics: {
                    indexedActiveCreators: coverageBaseline.indexedActiveCreators,
                    discoveredActiveCreators: Math.max(0, coverageBaseline.indexedActiveCreators - resolvedAbsences.unexplainedMissingCreators.length),
                    unexplainedMissingCreators: resolvedAbsences.unexplainedMissingCreators.length,
                    indexedActiveWorks: coverageBaseline.indexedActiveWorks,
                    unexplainedMissingWorks: resolvedAbsences.unexplainedMissingWorks.length,
                    indexedActiveImages: coverageBaseline.indexedActiveImages,
                    unexplainedMissingImages: resolvedAbsences.unexplainedMissingImages.length,
                    wipedCreators: resolvedAbsences.wipedCreators,
                    ioErrorCount: Math.max(revalidation.ioErrors.length, errors.operationalErrorCount)
                  }
                };
                summary.discoveryTrusted = false;
                summary.status = 'failed';
                summary.error_text = `[SAFETY_GUARD:DISCOVERY_IO_ERROR] ${message}`;
                log.error(
                  joinLogParts([
                    `Pre-commit absence revalidation failed (${reason})`,
                    formatStep('io-errors', revalidation.ioErrors.length),
                    message
                  ])
                );
              } else {
                const sample = revalidation.reappearedPaths.slice(0, 5).join(', ');
                const countLabel = revalidation.truncatedReappeared
                  ? `${revalidation.reappearedPaths.length}+`
                  : String(revalidation.reappearedPaths.length);
                const extra = revalidation.truncatedReappeared
                  ? ' (+more)'
                  : revalidation.reappearedPaths.length > 5
                    ? ` (+${revalidation.reappearedPaths.length - 5} more)`
                    : '';
                const warningMessage = `Deferred absence commit withheld: ${countLabel} missing path(s) reappeared on disk before commit (${sample}${extra}); re-run scan to converge.`;
                await warnings.add(warningMessage);
                absenceDriftMessage = warningMessage;
                summary.discoveryTrusted = false;
                if (summary.status !== 'failed' && summary.status !== 'cancelled') {
                  summary.status = 'completed_with_errors';
                }
                log.info(
                  joinLogParts([
                    `Withheld stale deferred absence plan (${reason})`,
                    formatStep('reappeared', countLabel),
                    `${sample}${extra}`
                  ])
                );
              }
            } else {
              // Final synchronous root-identity check right before SQLite commit with zero async gap (CG-R17-03 / CG5-06).
              const preCommitIdentity = this.verifyCommitRootIdentity(
                postScanPreflight,
                coverageBaseline,
                resolvedAbsences,
                summary,
                errors,
                'immediately before absence commit'
              );
              commitPreflight = preCommitIdentity.preflight;
              if (preCommitIdentity.blocked) {
                this.invalidateDriftedScanStates(deferredAbsences);
              } else {
                const committed = this.commitDeferredAbsences(deferredAbsences);
                summary.removed_files += committed.removedFiles;
                absenceGatePassed = true;
                postRepository.syncRepresentativePlaces();
              }
            }
          } else {
            const preStateIdentity = this.verifyCommitRootIdentity(
              postScanPreflight,
              coverageBaseline,
              resolvedAbsences,
              summary,
              errors,
              'before scan-state commit'
            );
            commitPreflight = preStateIdentity.preflight;
            if (preStateIdentity.blocked) {
              this.invalidateDriftedScanStates(deferredAbsences);
            } else {
              this.commitDeferredScanStatesOnly(deferredAbsences);
              postRepository.syncRepresentativePlaces();
            }
          }
        }
      }
    } catch (error) {
      if (error instanceof ScanCancelledError || operation?.isCancelling) {
        summary.status = 'cancelled';
        summary.discoveryTrusted = false;
        log.info(`Incremental scan cancelled (${reason})`);
      } else {
        summary.status = 'failed';
        summary.discoveryTrusted = false;
        summary.error_text = error instanceof Error ? error.message : String(error);
        log.error('Incremental scan failed', summary.error_text);
      }
    }

    if (operation) {
      operation.controllable = false;
    }
    await this.applyScanErrors(summary, errors);
    await this.applyScanWarnings(summary, warnings);
    if (absenceDriftMessage) {
      if (summary.status !== 'failed' && summary.status !== 'cancelled') {
        summary.status = 'completed_with_errors';
      }
      summary.error_text = summary.error_text
        ? `${summary.error_text}\n${absenceDriftMessage}`.slice(0, MAX_SCAN_ERROR_TEXT_LENGTH)
        : absenceDriftMessage.slice(0, MAX_SCAN_ERROR_TEXT_LENGTH);
    }

    if (
      eager
      && !hadDerivativeRepairPending
      && absenceGatePassed
      && !absenceDriftDetected
      && summary.status === 'completed'
      && !errors.hasErrors
      && !summary.safetyGuard?.blocked
    ) {
      appSettingsRepository.remove(SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY);
    }

    this.finishRun(runId, summary);
    summary.discoveryTrusted = absenceGatePassed && !absenceDriftDetected && summary.status === 'completed' && !errors.hasErrors && !summary.safetyGuard?.blocked;
    log.table(`Finished incremental scan (${reason})`, [
      ['Status', summary.status],
      ['Files', summary.scanned_files],
      ['New', summary.new_files],
      ['Updated', summary.updated_files],
      ['Removed', summary.removed_files]
    ], summary.status === 'completed' ? 'success' : summary.status === 'completed_with_errors' || summary.status === 'cancelled' ? 'warning' : 'error');
    this.finishProgress();

    return summary;
  }

  private queueDerivativeJob(queue: Map<string, DerivativeJob>, job: DerivativeJob): void {
    const wasEmpty = queue.size === 0;
    const existing = queue.get(job.relativePath);

    if (!existing) {
      queue.set(job.relativePath, job);
      if (wasEmpty) {
        this.markDerivativeRepairPending();
      }
      return;
    }

    queue.set(job.relativePath, {
      ...job,
      force: existing.force || job.force,
      kind: existing.kind === 'all' || job.kind === 'all' ? 'all' : 'thumbnail'
    });
  }

  private async processDerivativeJobs(jobs: DerivativeJob[], errors: ScanErrorCollector): Promise<DerivativeProcessingSummary> {
    const startedAt = performance.now();
    let generatedThumbnails = 0;
    let generatedPreviews = 0;

    if (jobs.length === 0) {
      this.setProgress({
        queuedDerivativeJobs: 0,
        processedDerivativeJobs: 0,
        currentOperation: null,
        currentFile: null,
        currentPhaseMessage: getDerivativePhaseMessage(this.progress.scanReason),
        currentFolder: null
      });

      return {
        durationMs: 0,
        generatedPreviews: 0,
        generatedThumbnails: 0,
        queuedJobs: 0
      };
    }

    this.setProgress({
      phase: 'derivatives',
      queuedDerivativeJobs: jobs.length,
      processedDerivativeJobs: 0,
      currentOperation: jobs[0] ? getDerivativeOperationForJob(jobs[0]) : null,
      currentFile: jobs[0]?.relativePath ?? null,
      currentPhaseMessage: getDerivativePhaseMessage(this.progress.scanReason),
      currentFolder: jobs[0] ? getSourceFolderPathFromRelativePath(jobs[0].relativePath) : null
    });
    this.logProgress('phase');
    log.info(
      joinLogParts([
        'Starting derivative phase',
        formatStep('jobs', jobs.length),
        formatStep('concurrency', appConfig.scanDerivativeConcurrency),
        formatStep('media-errors', appConfig.scanMediaErrorMode)
      ])
    );

    const processJob = async (job: DerivativeJob) => {
      try {
        this.setProgress({
          currentOperation: getDerivativeOperationForJob(job),
          currentFile: job.relativePath,
          currentFolder: getSourceFolderPathFromRelativePath(job.relativePath)
        });

        if (job.kind === 'thumbnail') {
          const thumbnail = await generateThumbnailDerivative(job.absolutePath, job.relativePath, job.force, {
            thumbnailPath: job.thumbnailPath
          });

          if (thumbnail.generatedThumbnail) {
            generatedThumbnails += 1;
            this.setProgress({
              generatedThumbnails: this.progress.generatedThumbnails + 1
            });
          }
        } else {
          const derivatives = await generateDerivatives(job.absolutePath, job.relativePath, job.force, {
            thumbnailPath: job.thumbnailPath,
            previewPath: job.previewPath
          });

          if (derivatives.generatedThumbnail) {
            generatedThumbnails += 1;
            this.setProgress({
              generatedThumbnails: this.progress.generatedThumbnails + 1
            });
          }

          if (derivatives.generatedPreview) {
            generatedPreviews += 1;
            this.setProgress({
              generatedPreviews: this.progress.generatedPreviews + 1
            });
          }
        }
      } catch (error) {
        if (error instanceof ScanCancelledError) {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        const detail = formatScanError(job.relativePath, message, {
          sourcePath: job.absolutePath
        });
        await errors.add(detail);
        log.error(joinLogParts(['Derivative generation failed', formatStep('file', job.relativePath), message]));

        if (appConfig.scanMediaErrorMode === 'fail') {
          throw new Error(detail);
        }
      } finally {
        this.setProgress({
          processedDerivativeJobs: this.progress.processedDerivativeJobs + 1
        });
      }
    };

    if (appConfig.scanMediaErrorMode === 'fail') {
      for (const job of jobs) {
        await this.scanTask(() => derivativeLimit(() => processJob(job)));
      }
    } else {
      let failure: unknown;
      const iterator = jobs.values();
      const workerCount = Math.min(jobs.length, appConfig.scanDerivativeConcurrency);
      const workers = Array.from({ length: workerCount }, async () => {
        for (let next = iterator.next(); !next.done; next = iterator.next()) {
          try {
            await this.scanTask(() => derivativeLimit(() => processJob(next.value)));
          } catch (error) {
            if (error instanceof ScanCancelledError) {
              return;
            }
            failure ??= error;
          }
        }
      });
      await Promise.all(workers);
      await this.activeOperation?.checkpoint();
      if (failure) {
        throw failure;
      }
    }

    const summary = {
      durationMs: elapsedMilliseconds(startedAt),
      generatedPreviews,
      generatedThumbnails,
      queuedJobs: jobs.length
    };

    log.table('Finished derivative phase', [
      ['Jobs', summary.queuedJobs],
      ['Thumbnails', summary.generatedThumbnails],
      ['Previews', summary.generatedPreviews],
      ['Duration', formatDuration(summary.durationMs)]
    ]);

    return summary;
  }

  private resolveFolder(
    existingFolders: FolderRecord[],
    usedSlugs: Set<string>,
    sourceFolderPath: string,
    options: ResolvedFolderOptions = {}
  ): ResolvedFolderResult {
    const normalizedFolderPath = normalizePath(sourceFolderPath);
    const existingByFolder = existingFolders.find(
      (folder) => normalizePath(folder.folder_path) === normalizedFolderPath
    );
    const folderName = getFolderDisplayInfo(normalizedFolderPath).name;
    const role = options.role ?? 'normal';
    const storyOwnerFolderId = options.storyOwnerFolderId ?? null;
    const carouselOwnerFolderId = options.carouselOwnerFolderId ?? null;

    if (existingByFolder) {
      usedSlugs.delete(existingByFolder.slug);
    }

    const slug = resolveUniqueSlug(normalizedFolderPath, usedSlugs, slugifyFolderPath);
    const saved = folderRepository.save({
      slug,
      name: folderName,
      folderPath: normalizedFolderPath,
      role,
      storyOwnerFolderId,
      carouselOwnerFolderId
    });
    this.rememberFolder(existingFolders, saved.folder);
    return {
      folder: saved.folder,
      wroteFolder: saved.wrote
    };
  }

  private rememberFolder(existingFolders: FolderRecord[], folder: FolderRecord): void {
    const existingIndex = existingFolders.findIndex((entry) => entry.id === folder.id);

    if (existingIndex >= 0) {
      existingFolders[existingIndex] = folder;
      return;
    }

    existingFolders.push(folder);
  }

  private async pathExists(targetPath: string): Promise<boolean> {
    try {
      await fs.access(targetPath);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return false;
      }
      throw new SourcePathAccessError(targetPath, error);
    }
  }

  private createRebuildDerivativeReuseIndex(images: ImageRecord[]): RebuildDerivativeReuseIndex {
    const byRelativePath = new Map<string, ImageRecord>();
    const bySignature = new Map<string, ImageRecord[]>();

    for (const image of images) {
      byRelativePath.set(normalizePath(image.relative_path), image);

      const signature = createReusableDerivativeSignature(image.file_size, image.mtime_ms, image.extension);
      const signatureMatches = bySignature.get(signature) ?? [];
      signatureMatches.push(image);
      bySignature.set(signature, signatureMatches);
    }

    return {
      byRelativePath,
      bySignature,
      claimedImageIds: new Set<number>()
    };
  }

  private hasReusableDerivativeSignature(image: ImageRecord, file: IndexedFileCandidate, extension: string): boolean {
    return createReusableDerivativeSignature(image.file_size, image.mtime_ms, image.extension) ===
      createReusableDerivativeSignature(file.stats.size, file.stats.mtimeMs, extension);
  }

  private findRebuildDerivativeReuseCandidate(
    file: IndexedFileCandidate,
    extension: string,
    context: ImageProcessingContext
  ): ImageRecord | undefined {
    const index = context.rebuildDerivativeReuseIndex;
    if (!index) {
      return undefined;
    }

    const normalizedRelativePath = normalizePath(file.relativePath);
    const existingByRelativePath = index.byRelativePath.get(normalizedRelativePath);
    if (existingByRelativePath && !index.claimedImageIds.has(existingByRelativePath.id)) {
      index.claimedImageIds.add(existingByRelativePath.id);
      return existingByRelativePath;
    }

    const signature = createReusableDerivativeSignature(file.stats.size, file.stats.mtimeMs, extension);
    const candidates = (index.bySignature.get(signature) ?? [])
      .filter((candidate) => candidate.relative_path !== normalizedRelativePath && !index.claimedImageIds.has(candidate.id));

    if (candidates.length === 0) {
      return undefined;
    }

    const requestedBasename = path.basename(file.relativePath).toLowerCase();
    const basenameMatches = candidates.filter((candidate) => candidate.filename.toLowerCase() === requestedBasename);
    const selectedCandidate =
      candidates.length === 1
        ? candidates[0]
        : basenameMatches.length === 1
          ? basenameMatches[0]
          : undefined;

    if (selectedCandidate) {
      index.claimedImageIds.add(selectedCandidate.id);
    }

    return selectedCandidate;
  }

  private async findMoveCandidate(
    file: IndexedFileCandidate,
    extension: string,
    context: ImageProcessingContext
  ): Promise<ImageRecord | undefined> {
    if (!context.moveReconciliationEnabled) {
      return undefined;
    }

    const candidates = imageRepository
      .listMoveCandidates(file.stats.size, file.stats.mtimeMs, extension)
      .filter((candidate) => candidate.relative_path !== file.relativePath && !context.claimedMoveImageIds.has(candidate.id));

    if (candidates.length === 0) {
      return undefined;
    }

    const missingCandidates: ImageRecord[] = [];
    for (const candidate of candidates) {
      let candidatePath: string;
      try {
        candidatePath = resolveOriginalPath(candidate.relative_path);
      } catch {
        continue;
      }

      if (!(await this.scanTask(() => this.pathExists(candidatePath)))) {
        missingCandidates.push(candidate);
      }
    }

    const unclaimedMissingCandidates = missingCandidates.filter(
      (candidate) => !context.claimedMoveImageIds.has(candidate.id)
    );
    if (unclaimedMissingCandidates.length === 0) {
      return undefined;
    }

    const requestedBasename = path.basename(file.relativePath).toLowerCase();
    const basenameMatches = unclaimedMissingCandidates.filter((candidate) => candidate.filename.toLowerCase() === requestedBasename);
    const selectedCandidate =
      unclaimedMissingCandidates.length === 1
        ? unclaimedMissingCandidates[0]
        : basenameMatches.length === 1
          ? basenameMatches[0]
          : undefined;

    if (selectedCandidate) {
      context.claimedMoveImageIds.add(selectedCandidate.id);
    }

    return selectedCandidate;
  }

  private async readScanMediaMetadata(
    file: IndexedFileCandidate,
    mediaType: Parameters<typeof readMediaMetadata>[1],
    context: ImageProcessingContext
  ): Promise<Awaited<ReturnType<typeof readMediaMetadata>>> {
    if (!context.admissionContentReview) {
      try {
        return await readMediaMetadata(file.absolutePath, mediaType, { fileSize: file.stats.size });
      } catch (error) {
        if (mediaType === 'image') {
          const contentError = diagnosedMediaContentError(error, file.absolutePath, file.relativePath);
          if (contentError) throw contentError;
        }
        throw error;
      }
    }
    if (mediaType !== 'image') {
      return readMediaMetadata(file.absolutePath, mediaType, { fileSize: file.stats.size });
    }
    const before = await fs.lstat(file.absolutePath, { bigint: true });
    const discovered = file.sourceIdentity;
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || !discovered
      || !sameMediaSourceIdentity(before, discovered)) {
      throw new Error('Media source identity changed since discovery or is not a regular single-link file');
    }
    try {
      return await readMediaMetadata(file.absolutePath, mediaType, { fileSize: file.stats.size });
    } catch (error) {
      const contentError = diagnosedMediaContentError(error, file.absolutePath, file.relativePath);
      if (!contentError) throw error;
      const after = await fs.lstat(file.absolutePath, { bigint: true });
      if (!after.isFile() || after.isSymbolicLink() || after.nlink !== 1n || !sameMediaSourceIdentity(before, after)) {
        throw new Error('Media changed during metadata diagnosis; keep files and review the original scope', { cause: error });
      }
      throw contentError;
    }
  }

  private applyPreparedImageWrite(operation: PreparedImageMutation): void {
    switch (operation.kind) {
      case 'assign_place':
        placeResolutionService.applyResolvedPlaceCandidate(operation.image, operation.placeCandidate);
        return;
      case 'refresh': {
        const image = imageRepository.refreshIndexed(operation.input);
        placeResolutionService.applyResolvedPlaceCandidate(image, operation.placeCandidate);
        return;
      }
      case 'reconcile_move': {
        const image = imageRepository.reconcileMove(operation.input);
        placeResolutionService.applyResolvedPlaceCandidate(image, operation.placeCandidate);
        return;
      }
      case 'upsert': {
        const image = imageRepository.upsert(operation.input);
        placeResolutionService.applyResolvedPlaceCandidate(image, operation.placeCandidate);
        return;
      }
    }
  }

  private async prepareImageFile(
    folder: FolderRecord,
    file: IndexedFileCandidate,
    options: FullScanOptions = resolveFullScanOptions(),
    context: ImageProcessingContext = {
      galleryRootChanged: false,
      hasStoredGalleryRoot: false,
      avifMetadataRepairPending: false,
      moveReconciliationEnabled: false,
      claimedMoveImageIds: new Set<number>()
    },
    prefetchedExistingByPath?: Map<string, ImageRecord>
  ): Promise<PreparedImageWrite> {
    const fingerprint = createFingerprint(file.relativePath, file.stats.size, file.stats.mtimeMs);
    const extension = path.extname(file.absolutePath).toLowerCase();
    const mediaType = getMediaTypeFromExtension(extension);
    const existingByPath = prefetchedExistingByPath
      ? prefetchedExistingByPath.get(file.relativePath)
      : imageRepository.getByRelativePath(file.relativePath);
    const moveCandidate = existingByPath ? undefined : await this.findMoveCandidate(file, extension, context);
    const rebuildDerivativeReuseCandidate = existingByPath || moveCandidate
      ? undefined
      : this.findRebuildDerivativeReuseCandidate(file, extension, context);
    const existing = existingByPath ?? moveCandidate ?? rebuildDerivativeReuseCandidate;
    const canReuseDerivativeFiles = Boolean(moveCandidate) ||
      (rebuildDerivativeReuseCandidate
        ? this.hasReusableDerivativeSignature(rebuildDerivativeReuseCandidate, file, extension)
        : false);
    const absolutePathChanged = existingByPath ? normalizePath(existingByPath.absolute_path) !== normalizePath(file.absolutePath) : false;
    const assetKey = existing?.asset_key ?? generateAssetKey();
    const thumbnailPath = existing?.thumbnail_path ?? getThumbnailPathForAssetKey(assetKey);
    const previewPath = existing?.preview_path ?? getPreviewPathForAssetKey(assetKey, mediaType);
    const needsTakenAtBackfill = existing?.taken_at === null || existing?.taken_at_source === null;
    const needsMediaBackfill = existing?.media_type !== mediaType || (mediaType === 'video' && existing?.duration_ms === null);
    const needsOrientationBackfill = mediaType === 'image' && existing?.display_orientation === null;
    const needsPlaybackStrategyBackfill = mediaType === 'video' && existing?.playback_strategy === null;
    const needsAnimatedBackfill = mediaType === 'image' && existing?.is_animated === null;
    const needsExifBackfill = mediaType === 'image' && existing?.exif_json === null;
    const needsAvifMetadataRepair = context.avifMetadataRepairPending
      && mediaType === 'image'
      && extension === '.avif'
      && existingByPath !== undefined;

    if (existingByPath && existingByPath.checksum_or_fingerprint === fingerprint) {
      const refreshedIndexedRow = shouldRefreshUnchangedImage({
        absolutePathChanged,
        galleryRootChanged: context.galleryRootChanged,
        hasStoredGalleryRoot: context.hasStoredGalleryRoot,
        isDeleted: existingByPath.is_deleted === 1
      });

      let metadataTakenAt = existingByPath.taken_at;
      let metadataDurationMs = existingByPath.duration_ms;
      let metadataWidth = existingByPath.width;
      let metadataHeight = existingByPath.height;
      let metadataDisplayOrientation = existingByPath.display_orientation;
      let metadataPlaybackStrategy = existingByPath.playback_strategy ?? 'preview';
      let metadataIsAnimated = existingByPath.is_animated === 1;
      let metadataExifJson = existingByPath.exif_json;

      if (
        needsTakenAtBackfill
        || needsMediaBackfill
        || needsOrientationBackfill
        || needsPlaybackStrategyBackfill
        || needsAnimatedBackfill
        || needsExifBackfill
        || needsAvifMetadataRepair
      ) {
        const metadata = await this.readScanMediaMetadata(file, mediaType, context);
        metadataTakenAt = metadata.takenAt;
        metadataDurationMs = metadata.durationMs;
        metadataWidth = metadata.width;
        metadataHeight = metadata.height;
        metadataDisplayOrientation = mediaType === 'image' ? (metadata.displayOrientation ?? 1) : null;
        metadataPlaybackStrategy = metadata.playbackStrategy;
        metadataIsAnimated = metadata.isAnimated;
        metadataExifJson = mediaType === 'image'
          ? serializeImageExifData(metadata.exif ?? null, {
              storeEmptyObject: true
            })
          : null;
      }

      const shouldResetLegacyAnimatedAvifTakenAt = needsAvifMetadataRepair
        && existingByPath.taken_at_source === 'exif'
        && metadataIsAnimated
        && metadataTakenAt !== existingByPath.taken_at;

      const summary: ProcessedFileSummary = {
        status: 'unchanged',
        derivativeJob: !appConfig.derivativeMode || appConfig.derivativeMode === 'eager'
          ? (shouldQueueDerivativeJobForStatus('unchanged', options) || needsPlaybackStrategyBackfill
            ? {
                absolutePath: file.absolutePath,
                relativePath: file.relativePath,
                thumbnailPath,
                previewPath,
                force: false,
                kind: 'all'
              }
            : null)
          : null,
        refreshedIndexedRow,
        relativePath: file.relativePath
      };

      if (
        refreshedIndexedRow
        || needsTakenAtBackfill
        || needsMediaBackfill
        || needsOrientationBackfill
        || needsPlaybackStrategyBackfill
        || needsAnimatedBackfill
        || needsExifBackfill
        || needsAvifMetadataRepair
      ) {
        const resolvedTakenAt = resolveTakenAt({
          exifTakenAt: metadataTakenAt,
          existingTakenAt: shouldResetLegacyAnimatedAvifTakenAt ? null : existingByPath.taken_at,
          existingTakenAtSource: shouldResetLegacyAnimatedAvifTakenAt ? null : existingByPath.taken_at_source,
          existingSortTimestamp: existingByPath.sort_timestamp,
          existingFirstSeenAt: existingByPath.first_seen_at,
          existingMtimeMs: existingByPath.mtime_ms,
          fileMtimeMs: file.stats.mtimeMs,
          firstSeenAt: existingByPath.first_seen_at,
          stableFallbackTimestamp: existingByPath.sort_timestamp
        });

        const nextExifJson = mediaType === 'image' ? (metadataExifJson ?? '{}') : null;
        const placeCandidate = placeResolutionService.resolvePlaceCandidate(nextExifJson, existingByPath.id);
        return {
          kind: 'refresh',
          file,
          input: {
            folderId: folder.id,
            assetKey,
            filename: path.basename(file.absolutePath),
            extension,
            relativePath: file.relativePath,
            absolutePath: file.absolutePath,
            fileSize: file.stats.size,
            width: metadataWidth,
            height: metadataHeight,
            displayOrientation: metadataDisplayOrientation,
            mediaType,
            mimeType: getMimeTypeFromExtension(extension),
            durationMs: metadataDurationMs,
            isAnimated: metadataIsAnimated,
            fingerprint,
            mtimeMs: file.stats.mtimeMs,
            takenAt: resolvedTakenAt.takenAt,
            takenAtSource: resolvedTakenAt.source,
            exifJson: nextExifJson,
            thumbnailPath,
            previewPath,
            playbackStrategy: metadataPlaybackStrategy
          },
          placeCandidate,
          summary
        };
      }

      if (existingByPath.place_id === null) {
        const placeCandidate = placeResolutionService.resolvePlaceCandidate(existingByPath.exif_json, existingByPath.id);
        const needsPlaceClear =
          placeCandidate.kind === 'clear'
          && imageRepository.hasRepresentativePostPlaceMismatch(existingByPath.id, null);
        if (placeCandidate.kind === 'city' || needsPlaceClear) {
          return {
            kind: 'assign_place',
            file,
            image: existingByPath,
            placeCandidate,
            summary
          };
        }
      }

      return {
        kind: 'noop',
        file,
        summary
      };
    }

    const metadata = await this.readScanMediaMetadata(file, mediaType, context);
    const sortTimestamp = getStableSortTimestamp(
      existing
        ? {
            sortTimestamp: existing.sort_timestamp,
            firstSeenAt: existing.first_seen_at
          }
        : null,
      file.stats.mtimeMs
    );
    const firstSeenAt = existing?.first_seen_at ?? new Date().toISOString();
    const shouldResetLegacyAnimatedAvifTakenAt = context.avifMetadataRepairPending
      && mediaType === 'image'
      && extension === '.avif'
      && existing?.taken_at_source === 'exif'
      && metadata.isAnimated
      && metadata.takenAt !== existing.taken_at;
    const resolvedTakenAt = resolveTakenAt({
      exifTakenAt: metadata.takenAt,
      existingTakenAt: shouldResetLegacyAnimatedAvifTakenAt ? null : existing?.taken_at,
      existingTakenAtSource: shouldResetLegacyAnimatedAvifTakenAt ? null : existing?.taken_at_source,
      existingSortTimestamp: existing?.sort_timestamp,
      existingFirstSeenAt: existing?.first_seen_at,
      existingMtimeMs: existing?.mtime_ms,
      fileMtimeMs: file.stats.mtimeMs,
      firstSeenAt,
      stableFallbackTimestamp: sortTimestamp
    });

    const exifJson = mediaType === 'image'
      ? serializeImageExifData(metadata.exif ?? null, {
          storeEmptyObject: true
        })
      : null;
    const placeCandidate = placeResolutionService.resolvePlaceCandidate(exifJson);

    // Invalidate outputs before committing the replacement fingerprint so a later
    // repair scan after cancellation cannot reuse outputs from the replaced file.
    // Always coordinate through withDerivativeOutputWrite (global lock order:
    // maintenanceOperationLock -> derivative-output-lock) and remove stamp sidecars.
    if (existing && !canReuseDerivativeFiles && appConfig.derivativeMode !== 'lazy') {
      const stalePaths: string[] = [];
      try {
        stalePaths.push(safeJoin(appConfig.thumbnailsDir, thumbnailPath));
      } catch {
        // Ignore invalid legacy derivative paths; generation will report if needed.
      }
      try {
        stalePaths.push(safeJoin(appConfig.previewsDir, previewPath));
      } catch {
        // Ignore invalid legacy derivative paths; generation will report if needed.
      }
      for (const targetPath of stalePaths) {
        await withDerivativeOutputWrite(targetPath, async () => {
          await this.removeStaleDerivativeFileBestEffort(derivativeStampPath(targetPath));
          await this.removeStaleDerivativeFileBestEffort(targetPath);
        });
      }
    }

    const summary: ProcessedFileSummary = {
      status: existing ? 'updated' : 'new',
      derivativeJob: appConfig.derivativeMode === 'lazy'
        ? null
        : {
            absolutePath: file.absolutePath,
            relativePath: file.relativePath,
            thumbnailPath,
            previewPath,
            force: existing ? !canReuseDerivativeFiles : options.forceNewFileDerivatives,
            kind: 'all'
          },
      refreshedIndexedRow: false,
      relativePath: file.relativePath
    };

    if (moveCandidate) {
      return {
        kind: 'reconcile_move',
        file,
        input: {
          id: moveCandidate.id,
          folderId: folder.id,
          filename: path.basename(file.absolutePath),
          extension,
          relativePath: file.relativePath,
          absolutePath: file.absolutePath,
          fileSize: file.stats.size,
          width: metadata.width,
          height: metadata.height,
          displayOrientation: mediaType === 'image' ? (metadata.displayOrientation ?? 1) : null,
          mediaType,
          mimeType: getMimeTypeFromExtension(extension),
          durationMs: metadata.durationMs,
          isAnimated: metadata.isAnimated,
          fingerprint,
          mtimeMs: file.stats.mtimeMs,
          takenAt: resolvedTakenAt.takenAt,
          takenAtSource: resolvedTakenAt.source,
          exifJson,
          playbackStrategy: metadata.playbackStrategy
        },
        placeCandidate,
        summary
      };
    }

    return {
      kind: 'upsert',
      file,
      input: {
        folderId: folder.id,
        assetKey,
        filename: path.basename(file.absolutePath),
        extension,
        relativePath: file.relativePath,
        absolutePath: file.absolutePath,
        fileSize: file.stats.size,
        width: metadata.width,
        height: metadata.height,
        displayOrientation: mediaType === 'image' ? (metadata.displayOrientation ?? 1) : null,
        mediaType,
        mimeType: getMimeTypeFromExtension(extension),
        durationMs: metadata.durationMs,
        isAnimated: metadata.isAnimated,
        fingerprint,
        mtimeMs: file.stats.mtimeMs,
        firstSeenAt,
        sortTimestamp,
        takenAt: resolvedTakenAt.takenAt,
        takenAtSource: resolvedTakenAt.source,
        exifJson,
        thumbnailPath,
        previewPath,
        playbackStrategy: metadata.playbackStrategy
      },
      placeCandidate,
      summary
    };
  }
}

export const scannerService = new ScannerService();
