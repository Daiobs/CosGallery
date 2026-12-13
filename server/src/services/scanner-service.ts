import { createHash } from 'node:crypto';
import type { BigIntStats, Stats } from 'node:fs';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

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
import {
  hasSecondaryVolumeData,
  normalizeCreatorFolderOccupationKey,
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID,
  type StorageVolumeIdentityMeta
} from '../db/storage-volume-bootstrap.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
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
  volumeRegistryService,
  type VolumeRuntimeInfo
} from './volume-registry-service.js';
import {
  buildVolumeAvailabilityError,
  VolumeAvailabilityError
} from './volume-resolver.js';
import {
  CrossVolumeDuplicateCreatorError,
  detectCrossVolumeCreatorConflicts,
  type CrossVolumeCreatorConflictEntry,
  type CrossVolumePreflightReport
} from './cross-volume-conflict-service.js';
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
import { sanitizeHostPathsInMessage } from '../utils/path-sanitization.js';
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
  ScanSafetyGuardReport,
  CrossVolumeCreatorConflictEntry
};
export { CrossVolumeDuplicateCreatorError };

export interface VolumeScanExecutionSummary {
  volumeId: number;
  volumeUuid: string;
  slug: string;
  displayName: string;
  status:
    | 'completed'
    | 'completed_with_errors'
    | 'skipped_offline_preserved'
    | 'blocked'
    | 'cancelled'
    | 'failed';
  discoveryTrusted: boolean;
  scannedFiles: number;
  newFiles: number;
  updatedFiles: number;
  removedFiles: number;
  identityState?: LibraryIdentityState;
  reasonCode?: string | null;
  message?: string | null;
  safetyGuard?: ScanSafetyGuardReport | null;
}

export type ScanRunResult = ScanRunRecord & {
  identityState?: LibraryIdentityState;
  discoveryTrusted?: boolean;
  safetyGuard?: ScanSafetyGuardReport;
  volumeSummaries?: VolumeScanExecutionSummary[];
  rebindCandidates?: CrossVolumeCreatorConflictEntry[];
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
    readonly code: LibraryIdentityReasonCode | 'REBUILD_REQUIRES_ALL_ENABLED_VOLUMES_ONLINE',
    readonly identityState: LibraryIdentityState,
    message: string
  ) {
    super(message);
    this.name = 'LibraryRebuildBlockedError';
    this.status = identityState === 'missing_root' || code === 'REBUILD_REQUIRES_ALL_ENABLED_VOLUMES_ONLINE' ? 503 : 409;
  }
}

interface ScanSummary {
  runId?: number;
  volumeId?: number | null;
  volumeSummaryJson?: string | null;
  volumeSummaries?: VolumeScanExecutionSummary[];
  rebindCandidates?: CrossVolumeCreatorConflictEntry[];
  unreadableSourceConflicts?: CrossVolumeCreatorConflictEntry[];
  enumerationFailureVolumeIds?: number[];
  completedOnlineVolumeIds?: number[];
  verifiedAnchorFingerprintByVolumeId?: Record<number, string | null>;
  verifiedTopLevelDirNamesByVolumeId?: Record<number, string[]>;
  verifiedWorkRelativePathsByVolumeId?: Record<number, string[]>;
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
      sourceFolderId: number;
      sourceRelativePath: string;
      projectedImage: Pick<
        ImageRecord,
        'id' | 'relative_path' | 'place_id' | 'taken_at' | 'taken_at_source' | 'sort_timestamp'
      >;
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
  volumeId?: number;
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
  deferredCrossWorkMoves?: Array<Extract<PreparedImageMutation, { kind: 'reconcile_move' }>>;
}

interface ReservedCarouselScanResult {
  ownerFolder: FolderRecord | null;
  results: SourceFolderScanResult[];
  postTopologyRepair?: CreatorWorkPostTopologySummary;
  verifiedWorkRelativePaths?: string[];
  preservedFolderIds?: number[];
  fullyStagedMovedSourceFolderIds?: number[];
  deferredMoveDestinationFolderPaths?: string[];
  deferredCrossWorkMoveNewFiles?: number;
  deferredCrossWorkMoveUpdatedFiles?: number;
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
  volumeId: number;
  volumeUuid?: string | null;
  volumeRoot: string;
  hasVerifiedVolumeBaseline: boolean;
  volumeIdentityChanged?: boolean;
  galleryRootChanged: boolean;
  hasStoredGalleryRoot: boolean;
  avifMetadataRepairPending: boolean;
  moveReconciliationEnabled: boolean;
  claimedMoveImageIds: Set<number>;
  rebuildDerivativeReuseIndex?: RebuildDerivativeReuseIndex;
  carouselSourceIndex?: Map<string, ReturnType<typeof postRepository.listCarouselSourceImages>>;
  admissionContentReview?: boolean;
  deferredAbsences?: DeferredAbsencePlan;
  protectionIndex?: VolumeProtectionIndex;
}

type RebuildDerivativeReuseCandidate = Pick<
  ImageRecord,
  | 'id'
  | 'filename'
  | 'relative_path'
  | 'file_size'
  | 'mtime_ms'
  | 'extension'
  | 'media_type'
  | 'asset_key'
  | 'thumbnail_path'
  | 'preview_path'
  | 'first_seen_at'
  | 'sort_timestamp'
  | 'taken_at'
  | 'taken_at_source'
  | 'width'
  | 'height'
  | 'duration_ms'
  | 'display_orientation'
  | 'playback_strategy'
  | 'is_animated'
> & { exif_json?: string | null };

interface RebuildDerivativeReuseIndex {
  byRelativePath: Map<string, RebuildDerivativeReuseCandidate>;
  bySignature: Map<string, RebuildDerivativeReuseCandidate[]>;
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
  volumeId?: number;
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
export const THUMBNAIL_REBUILD_CURSOR_BATCH_SIZE = 500;
const VOLUME_PROTECTION_FRESHNESS_CHECK_INTERVAL = 64;
const HEARTBEAT_INTERVAL_MS = 5000;
const DERIVATIVE_CACHE_KEEP_FILE = '.gitkeep';
const ROOT_DISCOVERY_LABEL = '(root)';
const CURRENT_AVIF_METADATA_REPAIR_VERSION = '1';
const MAX_SCAN_ERROR_TEXT_LENGTH = 8000;
const MAX_SCAN_ERROR_LINE_LENGTH = 2000;
export const LIBRARY_REBUILD_REQUIRED_MESSAGE =
  'Library rebuild required before scanning because the configured gallery root changed.';

interface VolumeProtectionDbVersion {
  dataVersion: number;
  schemaVersion: number;
  totalChanges: number;
}

export interface VolumeProtectionIndexOptions {
  /**
   * Re-check SQLite `(data_version, schema_version, total_changes)` automatically
   * after this many lookups without an explicit `ensureFresh()` call.
   * Defaults to 64.
   */
  freshnessCheckInterval?: number;
}

function resolvePositiveIntegerOption(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}

function sameProtectionDbVersion(
  a: VolumeProtectionDbVersion,
  b: VolumeProtectionDbVersion
): boolean {
  return (
    a.dataVersion === b.dataVersion
    && a.schemaVersion === b.schemaVersion
    && a.totalChanges === b.totalChanges
  );
}

function normalizeProtectionRelativePath(value: string, foldCase: boolean): string | null {
  if (!value) {
    return null;
  }
  const stripped = normalizePath(value).replace(/^\/+|\/+$/g, '');
  if (!stripped) {
    return null;
  }
  const canonical = path.posix.normalize(stripped).replace(/^\/+|\/+$/g, '');
  if (!canonical || canonical === '.' || canonical === '..' || canonical.startsWith('../')) {
    return null;
  }
  return foldCase ? canonical.toLowerCase() : canonical;
}

function matchesNormalizedRemovedWorkPath(
  normalizedCandidate: string,
  removedPaths: ReadonlySet<string>
): boolean {
  if (removedPaths.size === 0) {
    return false;
  }
  if (removedPaths.has(normalizedCandidate)) {
    return true;
  }
  let slashIndex = normalizedCandidate.lastIndexOf('/');
  while (slashIndex > 0) {
    if (removedPaths.has(normalizedCandidate.slice(0, slashIndex))) {
      return true;
    }
    slashIndex = normalizedCandidate.lastIndexOf('/', slashIndex - 1);
  }
  return false;
}

function matchesRemovedWorkPathSet(
  relativePath: string,
  removedPaths: ReadonlySet<string>,
  foldCase: boolean
): boolean {
  if (removedPaths.size === 0) {
    return false;
  }
  const normalized = normalizeProtectionRelativePath(relativePath, foldCase);
  if (!normalized) {
    return false;
  }
  return matchesNormalizedRemovedWorkPath(normalized, removedPaths);
}

function loadRemovedWorkPathSet(
  db: DatabaseSync,
  volumeId: number | undefined,
  foldCase: boolean
): Set<string> {
  const result = new Set<string>();
  if (!tableExists(db, 'work_removal_paths')) {
    return result;
  }
  const rows = (
    volumeId !== undefined && tableHasColumn(db, 'work_removal_paths', 'volume_id')
      ? volumeId === PRIMARY_VOLUME_ID
        ? db
            .prepare('SELECT relative_path FROM work_removal_paths WHERE volume_id = ? OR volume_id IS NULL')
            .all(volumeId)
        : db.prepare('SELECT relative_path FROM work_removal_paths WHERE volume_id = ?').all(volumeId)
      : db.prepare('SELECT relative_path FROM work_removal_paths').all()
  ) as Array<{ relative_path: string }>;

  for (const row of rows) {
    const normalized = normalizeProtectionRelativePath(row.relative_path, foldCase);
    if (normalized) {
      result.add(normalized);
    }
  }
  return result;
}

function loadActiveMediaTrashPathSet(
  db: DatabaseSync,
  volumeId: number | undefined,
  foldCase: boolean
): Set<string> {
  const result = new Set<string>();
  if (!tableExists(db, 'media_trash_entries') || !tableExists(db, 'images')) {
    return result;
  }
  const rows = (
    volumeId !== undefined && tableExists(db, 'folders') && tableHasColumn(db, 'folders', 'volume_id')
      ? volumeId === PRIMARY_VOLUME_ID
        ? db
            .prepare(
              `SELECT i.relative_path
               FROM media_trash_entries AS m
               JOIN images AS i ON i.id = m.image_id
               JOIN folders AS f ON f.id = i.folder_id
               WHERE m.active = 1 AND (f.volume_id = ? OR f.volume_id IS NULL)`
            )
            .all(volumeId)
        : db
            .prepare(
              `SELECT i.relative_path
               FROM media_trash_entries AS m
               JOIN images AS i ON i.id = m.image_id
               JOIN folders AS f ON f.id = i.folder_id
               WHERE m.active = 1 AND f.volume_id = ?`
            )
            .all(volumeId)
      : db
          .prepare(
            `SELECT i.relative_path
             FROM media_trash_entries AS m
             JOIN images AS i ON i.id = m.image_id
             WHERE m.active = 1`
          )
          .all()
  ) as Array<{ relative_path: string }>;

  for (const row of rows) {
    const normalized = normalizeProtectionRelativePath(row.relative_path, foldCase);
    if (normalized) {
      result.add(normalized);
    }
  }
  return result;
}

/**
 * Per-scan, per-volume invalidatable protection index for `work_removal_paths`
 * and active `media_trash_entries`.
 *
 * Scoped strictly to an active scan (never a process-global cache). Tracks
 * SQLite `(data_version, schema_version, total_changes)` plus `process.platform`
 * so any concurrent same-connection or cross-connection mutation immediately
 * invalidates and reloads the snapshot.
 */
export class VolumeProtectionIndex {
  private readonly freshnessCheckInterval: number;
  private versionStmt: StatementSync | null = null;
  private loaded = false;
  private invalidated = false;
  private loadedDataVersion = -1;
  private loadedSchemaVersion = -1;
  private loadedTotalChanges = -1;
  private loadedPlatform: NodeJS.Platform | null = null;
  private lookupsSinceFreshnessCheck = 0;
  private removedWorkPaths = new Set<string>();
  private activeMediaTrashPaths = new Set<string>();
  private snapshotReloadCount = 0;
  private versionCheckCount = 0;

  constructor(
    private readonly db: DatabaseSync,
    private readonly volumeId?: number,
    options: VolumeProtectionIndexOptions = {}
  ) {
    this.freshnessCheckInterval = resolvePositiveIntegerOption(
      options.freshnessCheckInterval,
      VOLUME_PROTECTION_FRESHNESS_CHECK_INTERVAL
    );
  }

  get reloadCount(): number {
    return this.snapshotReloadCount;
  }

  get freshnessCheckCount(): number {
    return this.versionCheckCount;
  }

  get removedWorkPathCount(): number {
    return this.removedWorkPaths.size;
  }

  get activeMediaTrashPathCount(): number {
    return this.activeMediaTrashPaths.size;
  }

  matchesTarget(db: DatabaseSync, volumeId?: number): boolean {
    return this.db === db && this.volumeId === volumeId;
  }

  invalidate(): void {
    this.invalidated = true;
  }

  private readDbVersion(): VolumeProtectionDbVersion | null {
    try {
      if (!this.versionStmt) {
        this.versionStmt = this.db.prepare(
          'SELECT dv.data_version AS data_version, sv.schema_version AS schema_version, total_changes() AS total_changes FROM pragma_data_version AS dv, pragma_schema_version AS sv'
        );
      }
      const row = this.versionStmt.get() as
        | { data_version: number; schema_version: number; total_changes: number }
        | undefined;
      if (!row) {
        return null;
      }
      const dataVersion = Number(row.data_version);
      const schemaVersion = Number(row.schema_version);
      const totalChanges = Number(row.total_changes);
      if (
        !Number.isFinite(dataVersion)
        || !Number.isFinite(schemaVersion)
        || !Number.isFinite(totalChanges)
      ) {
        return null;
      }
      return { dataVersion, schemaVersion, totalChanges };
    } catch {
      return null;
    }
  }

  private isInTransaction(): boolean {
    return Boolean((this.db as DatabaseSync & { isTransaction?: boolean }).isTransaction);
  }

  private markUncached(currentPlatform: NodeJS.Platform): void {
    this.loaded = false;
    this.invalidated = true;
    this.loadedPlatform = currentPlatform;
    this.loadedDataVersion = -1;
    this.loadedSchemaVersion = -1;
    this.loadedTotalChanges = -1;
  }

  ensureFresh(): boolean {
    this.lookupsSinceFreshnessCheck = 0;
    this.versionCheckCount += 1;
    const currentPlatform = process.platform;
    const foldCase = currentPlatform === 'win32';

    // Never cache a snapshot taken inside an active transaction: SQLite does not
    // decrement `total_changes()` on ROLLBACK, so caching in-tx mutations would
    // poison post-rollback lookups.
    if (this.isInTransaction()) {
      this.removedWorkPaths = loadRemovedWorkPathSet(this.db, this.volumeId, foldCase);
      this.activeMediaTrashPaths = loadActiveMediaTrashPathSet(this.db, this.volumeId, foldCase);
      this.snapshotReloadCount += 1;
      this.markUncached(currentPlatform);
      return true;
    }

    const versionBefore = this.readDbVersion();
    const isFresh =
      this.loaded
      && !this.invalidated
      && this.loadedPlatform === currentPlatform
      && versionBefore !== null
      && sameProtectionDbVersion(versionBefore, {
        dataVersion: this.loadedDataVersion,
        schemaVersion: this.loadedSchemaVersion,
        totalChanges: this.loadedTotalChanges
      });

    if (isFresh) {
      return false;
    }

    // Re-read `(data_version, schema_version, total_changes)` after loading both
    // tables (with one retry) so a concurrent commit between the two SELECTs
    // cannot leave a torn snapshot cached as fresh.
    let before = versionBefore;
    let nextRemovedWorkPaths = new Set<string>();
    let nextActiveMediaTrashPaths = new Set<string>();
    let consistentVersion: VolumeProtectionDbVersion | null = null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) {
        before = this.readDbVersion();
      }
      nextRemovedWorkPaths = loadRemovedWorkPathSet(this.db, this.volumeId, foldCase);
      nextActiveMediaTrashPaths = loadActiveMediaTrashPathSet(this.db, this.volumeId, foldCase);
      this.snapshotReloadCount += 1;

      if (this.isInTransaction()) {
        consistentVersion = null;
        break;
      }

      const after = this.readDbVersion();
      if (before !== null && after !== null && sameProtectionDbVersion(before, after)) {
        consistentVersion = before;
        break;
      }
    }

    this.removedWorkPaths = nextRemovedWorkPaths;
    this.activeMediaTrashPaths = nextActiveMediaTrashPaths;
    if (consistentVersion !== null) {
      this.loaded = true;
      this.invalidated = false;
      this.loadedPlatform = currentPlatform;
      this.loadedDataVersion = consistentVersion.dataVersion;
      this.loadedSchemaVersion = consistentVersion.schemaVersion;
      this.loadedTotalChanges = consistentVersion.totalChanges;
    } else {
      this.markUncached(currentPlatform);
    }
    return true;
  }

  private maybeCheckFreshness(): void {
    if (
      !this.loaded
      || this.invalidated
      || this.loadedPlatform !== process.platform
      || this.isInTransaction()
    ) {
      this.ensureFresh();
      return;
    }
    this.lookupsSinceFreshnessCheck += 1;
    if (this.lookupsSinceFreshnessCheck >= this.freshnessCheckInterval) {
      this.ensureFresh();
    }
  }

  isRemovedWorkPath(relativePath: string): boolean {
    this.maybeCheckFreshness();
    return matchesRemovedWorkPathSet(relativePath, this.removedWorkPaths, this.loadedPlatform === 'win32');
  }

  isActiveTrashedMediaPath(relativePath: string): boolean {
    this.maybeCheckFreshness();
    if (this.activeMediaTrashPaths.size === 0) {
      return false;
    }
    const normalized = normalizeProtectionRelativePath(relativePath, this.loadedPlatform === 'win32');
    return normalized !== null && this.activeMediaTrashPaths.has(normalized);
  }

  isManagedGalleryPath(relativePath: string): boolean {
    return (
      this.isRemovedWorkPath(relativePath)
      || matchesRelativeRoot(relativePath, appConfig.managedGalleryRelativeIgnores)
    );
  }

  isExcludedDiscoveredFile(relativePath: string): boolean {
    this.maybeCheckFreshness();
    const foldCase = this.loadedPlatform === 'win32';
    const normalized = normalizeProtectionRelativePath(relativePath, foldCase);
    if (normalized !== null) {
      if (this.activeMediaTrashPaths.size > 0 && this.activeMediaTrashPaths.has(normalized)) {
        return true;
      }
      if (matchesNormalizedRemovedWorkPath(normalized, this.removedWorkPaths)) {
        return true;
      }
    }
    return matchesRelativeRoot(relativePath, appConfig.managedGalleryRelativeIgnores);
  }
}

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
  volumeId?: number;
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
    this.activeOperation?.forceCancelForShutdown();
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
    const hasIndexedFolders = folderRepository.hasAny();

    // R-01: Multi-volume aware startup root check.
    // Once storage_volumes is hydrated, the persisted primary volume root_path is authoritative:
    // 1. After a Web-UI primary rebind (without editing .env), primaryVolume.root_path matches
    //    LAST_SUCCESSFUL_GALLERY_ROOT and .env matches last_applied_env_root -> NOT a relocation!
    // 2. If .env GALLERY_ROOT later drifts from primaryVolume.last_applied_env_root & root_path,
    //    volumeRegistryService ALREADY isolates ONLY Primary Volume into drive_letter_rebind_required
    //    (keeping secondary volumes online and allowing Web-UI rebind) -> NEVER set global
    //    LIBRARY_REBUILD_REQUIRED='1' which would break healthy secondary volumes and deadlock rebind!
    const db = databaseManager.connection;
    const volumeRecords = volumeRegistryService.listRecords(db);
    const primaryVolume =
      volumeRecords.find((v) => v.is_primary === 1) ?? volumeRecords.find((v) => v.id === PRIMARY_VOLUME_ID);
    const hasHydratedPrimary = Boolean(
      primaryVolume && primaryVolume.root_path !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
    );
    const isMultiVolume = volumeRecords.length > 1 || hasSecondaryVolumeData(db);

    let effectiveComparisonRoot = currentGalleryRoot;
    let skipLegacyRelocationCheck = false;
    if (hasHydratedPrimary && primaryVolume) {
      const normalizedPrimaryRoot = normalizePath(primaryVolume.root_path);
      if (
        normalizedStoredGalleryRoot !== null
        && areGalleryRootsEquivalent(normalizedStoredGalleryRoot, normalizedPrimaryRoot)
      ) {
        effectiveComparisonRoot = normalizedPrimaryRoot;
        const envDiffersFromPrimary = !areGalleryRootsEquivalent(currentGalleryRoot, normalizedPrimaryRoot);
        const envDiffersFromLastApplied = primaryVolume.last_applied_env_root
          ? !areGalleryRootsEquivalent(currentGalleryRoot, normalizePath(primaryVolume.last_applied_env_root))
          : false;
        if (envDiffersFromPrimary && envDiffersFromLastApplied && hasIndexedFolders) {
          log.info(
            joinLogParts([
              'Startup scan deferred to per-volume drive_letter_rebind_required flow',
              formatStep('persisted-primary', normalizedPrimaryRoot),
              formatStep('env-gallery-root', currentGalleryRoot)
            ])
          );
          skipLegacyRelocationCheck = true;
        }
      }
    }

    const galleryRootChanged = normalizedStoredGalleryRoot !== null
      ? !areGalleryRootsEquivalent(normalizedStoredGalleryRoot, effectiveComparisonRoot)
      : true;

    if (!skipLegacyRelocationCheck && galleryRootChanged && normalizedStoredGalleryRoot && hasIndexedFolders) {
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
      } else if (isMultiVolume) {
        log.info(
          joinLogParts([
            'Startup multi-volume relocation mismatch deferred to per-volume rebind',
            formatStep('previous', normalizedStoredGalleryRoot),
            formatStep('current', currentGalleryRoot),
            relocationValidation.status === 'failed' ? relocationValidation.reason : null
          ])
        );
        return 'idle';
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

  private resolveVolumeRootPath(info: Pick<VolumeRuntimeInfo, 'volume'>): string {
    return info.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
      ? appConfig.galleryRoot
      : info.volume.root_path;
  }

  private parseVolumeIdentityMeta(raw: string | null): StorageVolumeIdentityMeta | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as StorageVolumeIdentityMeta;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  private resolveVolumeTargetList(): {
    snapshot: ReturnType<typeof volumeRegistryService.probeSnapshot>;
    volumes: VolumeRuntimeInfo[];
    isMultiVolume: boolean;
    hasNonOnlineVolume: boolean;
  } {
    const db = databaseManager.connection;
    const snapshot = volumeRegistryService.probeSnapshot(db, {
      fullIdentityPreflight: true,
      requireVerifiedIdentity: true,
      allowV2ReconnectPersist: true,
      readOnlyProbe: false
    });
    if (snapshot.hydrated && snapshot.volumes.length > 0) {
      const sorted = [...snapshot.volumes].sort(
        (a, b) => a.volume.sort_order - b.volume.sort_order || a.volume.id - b.volume.id
      );
      const isMultiVolume = sorted.length >= 2;
      const hasNonOnlineVolume = isMultiVolume && sorted.some((entry) => !entry.online);
      return { snapshot, volumes: sorted, isMultiVolume, hasNonOnlineVolume };
    }
    const syntheticPrimary: VolumeRuntimeInfo = {
      volume: {
        id: PRIMARY_VOLUME_ID,
        volume_uuid: 'primary-fallback',
        slug: 'primary',
        display_name: 'Primary Library',
        driver_kind: 'local',
        root_path: appConfig.galleryRoot,
        canonical_root_key: normalizePath(appConfig.galleryRoot).toLocaleLowerCase(),
        last_applied_env_root: appConfig.galleryRoot,
        legacy_gallery_root: appConfig.galleryRoot,
        waiting_root_path: null,
        processing_root_path: null,
        is_primary: 1,
        is_enabled: 1,
        is_writable: 1,
        is_default_ingest_target: 1,
        access_mode: 'read_write',
        identity_meta_json: null,
        driver_config_json: null,
        sort_order: 0,
        last_verified_at: null,
        last_seen_online_at: null,
        last_offline_detected_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      state: 'online_uninitialized',
      online: true,
      writable: true,
      blocked: false,
      offlinePreserved: false,
      uninitializedMissing: false,
      indexedFolderCount: 0,
      indexedImageCount: 0,
      identityState: 'uninitialized',
      identityFileStatus: 'absent',
      anchorVersion: null,
      sanitizedReason: null,
      topologyIssues: [],
      pendingDeletionOpsCount: 0,
      suggestedNextRootPath: null
    };
    return {
      snapshot,
      volumes: [syntheticPrimary],
      isMultiVolume: false,
      hasNonOnlineVolume: false
    };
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
      ...(summary.safetyGuard !== undefined ? { safetyGuard: summary.safetyGuard } : {}),
      ...(summary.volumeSummaries !== undefined ? { volumeSummaries: summary.volumeSummaries } : {}),
      ...(summary.rebindCandidates !== undefined ? { rebindCandidates: summary.rebindCandidates } : {})
    };
  }

  async scanAll(reason = 'manual', options: EnqueueScanOptions = {}): Promise<ScanRunResult | undefined> {
    shutdownCoordinator.assertNotDraining('library scan');
    const resolvedOptions = resolveFullScanOptions({
      allowDerivativeMigration: reason !== 'startup' && !reason.startsWith('watcher'),
      ...options
    });

    const summary = await this.enqueue(reason, async () => {
      const deferFinishProgress = Boolean(options.__afterTrustedScanLocked);
      try {
        const scanSummary = await this.performFullScan(reason, resolvedOptions, {
          volumeId: options.volumeId,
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
        let failedVolumePreflight: LibraryIdentityPreflightResult | null = null;
        const completedIds = scanSummary.completedOnlineVolumeIds;
        const db = databaseManager.connection;
        let volumeById: Map<number, VolumeRuntimeInfo> | null = null;
        try {
          if (completedIds && completedIds.length > 0) {
            const { volumes } = this.resolveVolumeTargetList();
            volumeById = new Map(volumes.map((entry) => [entry.volume.id, entry]));
            for (const volId of completedIds) {
              const info = volumeById.get(volId);
              if (!info) continue;
              const volRoot = this.resolveVolumeRootPath(info);
              const postPreflight = libraryIdentityService.preflight({
                database: db,
                galleryRoot: volRoot,
                volumeId: info.volume.id,
                volumeUuid: info.volume.volume_uuid,
                isPrimary: info.volume.is_primary === 1,
                storedVolumeMeta: this.parseVolumeIdentityMeta(info.volume.identity_meta_json)
              });
              const expectedAnchor = scanSummary.verifiedAnchorFingerprintByVolumeId?.[volId];
              if (
                postPreflight.blocking
                || (expectedAnchor
                  && postPreflight.anchorFingerprint
                  && postPreflight.anchorFingerprint !== expectedAnchor)
              ) {
                failedVolumePreflight = postPreflight;
                throw new CatalogReconcileSafetyError(
                  `账本刷新前存储卷 #${volId} 图库根复核失败（${postPreflight.reasonCode ?? postPreflight.state}），已中止 LocalWork 停用与缺失任务规划。`
                );
              }
            }
          } else {
            const postPreflight = libraryIdentityService.preflight();
            if (
              postPreflight.blocking
              || (scanSummary.verifiedAnchorFingerprint
                && postPreflight.anchorFingerprint
                && postPreflight.anchorFingerprint !== scanSummary.verifiedAnchorFingerprint)
            ) {
              failedVolumePreflight = postPreflight;
              throw new CatalogReconcileSafetyError(
                `账本刷新前图库根复核失败（${postPreflight.reasonCode ?? postPreflight.state}），已中止 LocalWork 停用与缺失任务规划。`
              );
            }
          }

          if (
            completedIds
            && completedIds.length > 0
            && scanSummary.enumerationFailureVolumeIds?.some((volId) => completedIds.includes(volId))
          ) {
            throw new CatalogReconcileSafetyError(
              '跨卷前置检查存在目标存储卷读取失败，已中止 LocalWork 停用与缺失任务规划。'
            );
          }

          const protectedRebindSourceOccupationKeysByVolumeId: Record<number, string[]> = {};
          const protectedRebindTargetOccupationKeysByVolumeId: Record<number, string[]> = {};
          const addProtectedOccupationKey = (
            targetMap: Record<number, string[]>,
            volId: number,
            rawKey: string
          ): void => {
            const occKey = normalizeCreatorFolderOccupationKey(rawKey);
            if (!occKey) return;
            const list = targetMap[volId] ?? [];
            if (!list.includes(occKey)) {
              list.push(occKey);
            }
            targetMap[volId] = list;
          };
          for (const [rawVolId, keys] of Object.entries(
            options.catalogOptions?.protectedRebindSourceOccupationKeysByVolumeId ?? {}
          )) {
            const volId = Number(rawVolId);
            if (!Number.isInteger(volId)) continue;
            for (const key of keys) addProtectedOccupationKey(protectedRebindSourceOccupationKeysByVolumeId, volId, key);
          }
          for (const [rawVolId, keys] of Object.entries(
            options.catalogOptions?.protectedRebindTargetOccupationKeysByVolumeId ?? {}
          )) {
            const volId = Number(rawVolId);
            if (!Number.isInteger(volId)) continue;
            for (const key of keys) addProtectedOccupationKey(protectedRebindTargetOccupationKeysByVolumeId, volId, key);
          }
          const protectedCrossVolumeEntries = [
            ...(scanSummary.rebindCandidates ?? []),
            ...(scanSummary.unreadableSourceConflicts ?? [])
          ];
          for (const entry of protectedCrossVolumeEntries) {
            const rawKey = entry.occupationKey || entry.ownerFolderPath || entry.folderName;
            if (!rawKey) continue;
            if (entry.ownerVolumeId !== null) {
              addProtectedOccupationKey(protectedRebindSourceOccupationKeysByVolumeId, entry.ownerVolumeId, rawKey);
            }
            for (const targetVolId of entry.targetVolumeIds) {
              if (targetVolId === entry.ownerVolumeId) continue;
              addProtectedOccupationKey(protectedRebindTargetOccupationKeysByVolumeId, targetVolId, rawKey);
            }
          }

          archiveCatalog = await new ArchiveCatalogPipelineService().refreshAfterGalleryScan({
            ...options.catalogOptions,
            ...(completedIds && completedIds.length > 0 ? { onlineVolumeIds: completedIds } : {}),
            ...(scanSummary.verifiedTopLevelDirNames !== undefined
              ? { expectedTopLevelDirNames: scanSummary.verifiedTopLevelDirNames }
              : {}),
            ...(scanSummary.verifiedWorkRelativePaths !== undefined
              ? { expectedWorkRelativePaths: scanSummary.verifiedWorkRelativePaths }
              : {}),
            ...(scanSummary.verifiedTopLevelDirNamesByVolumeId !== undefined
              ? { expectedTopLevelDirNamesByVolumeId: scanSummary.verifiedTopLevelDirNamesByVolumeId }
              : {}),
            ...(scanSummary.verifiedWorkRelativePathsByVolumeId !== undefined
              ? { expectedWorkRelativePathsByVolumeId: scanSummary.verifiedWorkRelativePathsByVolumeId }
              : {}),
            protectedRebindSourceOccupationKeysByVolumeId,
            protectedRebindTargetOccupationKeysByVolumeId,
            preferIndexedGallery: options.catalogOptions?.preferIndexedGallery ?? true,
            verifyGalleryRootIdentity: true
          });
        } catch (error) {
          catalogError = error instanceof Error ? error : new Error(String(error));
          if (error instanceof CatalogReconcileSafetyError) {
            let currentPreflight = failedVolumePreflight;
            if (!currentPreflight && completedIds && completedIds.length === 1 && volumeById) {
              const singleInfo = volumeById.get(completedIds[0]!);
              if (singleInfo) {
                currentPreflight = libraryIdentityService.preflight({
                  database: db,
                  galleryRoot: this.resolveVolumeRootPath(singleInfo),
                  volumeId: singleInfo.volume.id,
                  volumeUuid: singleInfo.volume.volume_uuid,
                  isPrimary: singleInfo.volume.is_primary === 1,
                  storedVolumeMeta: this.parseVolumeIdentityMeta(singleInfo.volume.identity_meta_json)
                });
              }
            }
            if (!currentPreflight) {
              currentPreflight = libraryIdentityService.preflight();
            }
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
    let resolvedWorkVolumeId = options.volumeId;
    if (options.workFolderName !== undefined) {
      if (normalizedCreatorNames.length !== 1) {
        throw new Error('Work-scoped scans require exactly one creator');
      }
      const { volumes } = this.resolveVolumeTargetList();
      let targetVolumeInfo =
        resolvedWorkVolumeId !== undefined
          ? volumes.find((v) => v.volume.id === resolvedWorkVolumeId)
          : undefined;
      if (!targetVolumeInfo) {
        const db = databaseManager.connection;
        const folderRow = tableExists(db, 'folders') && tableHasColumn(db, 'folders', 'volume_id')
          ? (db
              .prepare("SELECT volume_id FROM folders WHERE role = 'normal' AND LOWER(folder_path) = ? LIMIT 1")
              .get(normalizedCreatorNames[0]!.toLocaleLowerCase()) as { volume_id: number | null } | undefined)
          : undefined;
        if (folderRow?.volume_id) {
          targetVolumeInfo = volumes.find((v) => v.volume.id === folderRow.volume_id);
        }
        if (!targetVolumeInfo) {
          targetVolumeInfo = volumes.find((v) => {
            if (!v.online) return false;
            const candidatePath = path.join(this.resolveVolumeRootPath(v), normalizedCreatorNames[0]!, options.workFolderName!);
            return fsSync.existsSync(candidatePath);
          }) ?? volumes.find((v) => v.volume.is_primary === 1) ?? volumes[0];
        }
      }
      if (targetVolumeInfo && !targetVolumeInfo.online) {
        throw buildVolumeAvailabilityError(targetVolumeInfo);
      }
      const workVolumeRoot = targetVolumeInfo ? this.resolveVolumeRootPath(targetVolumeInfo) : appConfig.galleryRoot;
      resolvedWorkVolumeId = targetVolumeInfo?.volume.id ?? resolvedWorkVolumeId;
      await this.validateWorkScanScope(
        normalizedCreatorNames[0]!,
        options.workFolderName,
        workVolumeRoot,
        resolvedWorkVolumeId ?? PRIMARY_VOLUME_ID
      );
    }
    const resolvedOptions = resolveFullScanOptions({
      repairUnchangedDerivatives: false,
      allowDerivativeMigration: false,
      ...options
    });
    const summary = await this.enqueue(
      reason,
      async () => this.performFullScan(reason, resolvedOptions, {
        volumeId: resolvedWorkVolumeId,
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

  private async validateWorkScanScope(
    creatorName: string,
    workFolderName: string,
    volumeRoot = appConfig.galleryRoot,
    volumeId = PRIMARY_VOLUME_ID,
    protectionIndex?: VolumeProtectionIndex
  ): Promise<void> {
    const isDirectName = (name: string) => Boolean(name)
      && name === name.trim()
      && name !== '.' && name !== '..'
      && !name.endsWith('.')
      && !/[\\/:\0]/u.test(name);
    if (!isDirectName(creatorName) || !isDirectName(workFolderName)) {
      throw new Error('Work-scoped scans require direct creator and work directory names');
    }
    const compared = (value: string) => process.platform === 'win32' ? value.toLocaleLowerCase() : value;
    if (volumeId === PRIMARY_VOLUME_ID) {
      const storedGalleryRoot = appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
      if (storedGalleryRoot && !areGalleryRootsEquivalent(storedGalleryRoot, volumeRoot)) {
        throw new Error('Work-scoped scans require a full scan after the gallery root changes');
      }
    }
    const creatorPath = path.join(volumeRoot, creatorName);
    const workPath = path.join(creatorPath, workFolderName);
    const rootRealPath = await fs.realpath(volumeRoot);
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
    protectionIndex?.ensureFresh();
    if (isHiddenPath(relativePath) || this.isManagedGalleryPath(relativePath, volumeId, protectionIndex)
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

  private assertAllEnabledVolumesOnlineForRebuild(): void {
    const { snapshot, volumes } = this.resolveVolumeTargetList();
    if (snapshot.globalTopologyBlocked) {
      throw new LibraryRebuildBlockedError(
        'LIBRARY_ROOT_TOPOLOGY_INVALID',
        'topology_invalid',
        'Library rebuild blocked because global storage topology is invalid.'
      );
    }
    const enabledVolumes = volumes.filter((v) => v.volume.is_enabled === 1);
    const nonOnline = enabledVolumes.filter((v) => !v.online);
    if (snapshot.hydrated && volumes.length >= 2 && nonOnline.length > 0) {
      const names = nonOnline.map((v) => v.volume.display_name).join(', ');
      throw new LibraryRebuildBlockedError(
        'REBUILD_REQUIRES_ALL_ENABLED_VOLUMES_ONLINE',
        'missing_root',
        `Library index rebuild requires all enabled storage volumes to be online; offline/blocked volume(s): ${names}.`
      );
    }
    for (const info of enabledVolumes) {
      const preflight = libraryIdentityService.preflight({
        database: databaseManager.connection,
        galleryRoot: this.resolveVolumeRootPath(info),
        volumeId: info.volume.id,
        volumeUuid: info.volume.volume_uuid,
        isPrimary: info.volume.is_primary === 1,
        storedVolumeMeta: this.parseVolumeIdentityMeta(info.volume.identity_meta_json)
      });
      this.assertRebuildIdentityAllowed(preflight);
    }
  }

  async rebuildLibraryIndex(reason = 'rebuild'): Promise<ScanRunResult | undefined> {
    shutdownCoordinator.assertNotDraining('library index rebuild');
    maintenanceRepository.assertLibraryIndexResetAllowed();
    assertValidStorageTopology(buildAppStorageTopologySnapshot());
    const storageState = storageService.refreshAvailability();
    if (!storageState.libraryAvailable) {
      throw new Error(storageState.reason ?? 'Configured library storage is unavailable');
    }
    this.assertAllEnabledVolumesOnlineForRebuild();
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

  async rebuildThumbnails(
    reason = 'rebuild-thumbnails',
    options?: { batchSize?: number }
  ): Promise<ScanRunResult | undefined> {
    shutdownCoordinator.assertNotDraining('thumbnail rebuild');
    assertStoragePersistentWritable(storageService, 'thumbnail rebuild');
    if (this.isLibraryRebuildRequired()) {
      throw new Error(LIBRARY_REBUILD_REQUIRED_MESSAGE);
    }
    assertValidStorageTopology(buildAppStorageTopologySnapshot());
    const summary = await this.enqueue(reason, async () => this.performThumbnailRebuild(reason, options));
    return this.resolveScanRunResult(summary);
  }

  async scanChangedPaths(
    relativePaths: string[],
    reason = 'watcher',
    options: { volumeId?: number } = {}
  ): Promise<ScanRunResult | undefined> {
    shutdownCoordinator.assertNotDraining('incremental library scan');
    if (relativePaths.length === 0) {
      return scanRunRepository.latest();
    }

    if (appConfig.cosGalleryMode) {
      const scanOptions = resolveFullScanOptions({
        repairUnchangedDerivatives: false,
        allowDerivativeMigration: false
      });
      const summary = await this.enqueue(reason, async () =>
        this.performFullScan(reason, scanOptions, { volumeId: options.volumeId })
      );
      return this.resolveScanRunResult(summary);
    }

    const summary = await this.enqueue(reason, async () =>
      this.performIncrementalScan(relativePaths, reason, options.volumeId)
    );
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
      volume_id: summary.volumeId,
      volume_summary_json: summary.volumeSummaryJson,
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

  private isManagedGalleryPath(
    relativePath: string,
    volumeId?: number,
    protectionIndex?: VolumeProtectionIndex
  ): boolean {
    const db = databaseManager.connection;
    if (protectionIndex && protectionIndex.matchesTarget(db, volumeId)) {
      return protectionIndex.isManagedGalleryPath(relativePath);
    }
    const foldCase = process.platform === 'win32';
    const removedPaths = loadRemovedWorkPathSet(db, volumeId, foldCase);
    return (
      matchesRemovedWorkPathSet(relativePath, removedPaths, foldCase)
      || matchesRelativeRoot(relativePath, appConfig.managedGalleryRelativeIgnores)
    );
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
    excludedFolderRules = this.getEffectiveExcludedFolderRules(),
    volumeId?: number,
    skipTopLevelOccupationKeys?: Set<string>,
    protectionIndex?: VolumeProtectionIndex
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

    protectionIndex?.ensureFresh();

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
        if (
          !currentRelativePath
          && skipTopLevelOccupationKeys
          && skipTopLevelOccupationKeys.has(normalizeCreatorFolderOccupationKey(entry.name))
        ) {
          continue;
        }
        if (
          this.isManagedGalleryPath(relativeEntryPath, volumeId, protectionIndex)
          || matchesExcludedFolder(relativeEntryPath, excludedFolderRules)
        ) {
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
      protectionIndex?.ensureFresh();
      if (this.isManagedGalleryPath(childDirectory.relativePath, volumeId, protectionIndex)) {
        continue;
      }

      await this.walkMediaSourceFolders(
        childDirectory.absolutePath,
        onSourceFolder,
        childDirectory.relativePath,
        treatStoriesAsFolders,
        treatCarouselsAsFolders,
        excludedFolderRules,
        volumeId,
        skipTopLevelOccupationKeys,
        protectionIndex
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

    const imageFiles = entries
      .filter((entry) => entry.isFile() && isSupportedMediaFile(entry.name) && !entry.name.startsWith('.'))
      .sort((a, b) => compareNaturalFilename(a.name, b.name));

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
          relativePath: getRelativeGalleryPath(context.volumeRoot, absolutePath)
        };
      }),
      errors,
      false,
      context.volumeId,
      context.protectionIndex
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

  private async statIndexedFiles(
    files: IndexedFileReference[],
    errors: ScanErrorCollector,
    captureIdentity = false,
    volumeId?: number,
    protectionIndex?: VolumeProtectionIndex
  ): Promise<StatIndexedFilesResult> {
    if (files.length === 0) {
      return {
        activeRelativePaths: [],
        discoveredFiles: [],
        folderHadErrors: false
      };
    }

    const activeSlots = new Array<string | undefined>(files.length);
    const discoveredSlots = new Array<IndexedFileCandidate | undefined>(files.length);
    let folderHadErrors = false;
    const db = databaseManager.connection;
    const effectiveProtectionIndex =
      protectionIndex && protectionIndex.matchesTarget(db, volumeId)
        ? protectionIndex
        : new VolumeProtectionIndex(db, volumeId);
    effectiveProtectionIndex.ensureFresh();
    const reloadCountBefore = effectiveProtectionIndex.reloadCount;

    const indexedFiles = files.map((file, index) => ({ file, index }));
    const statFile = async ({ file, index }: { file: IndexedFileReference; index: number }) => {
      const normalizedRelativePath = normalizePath(file.relativePath);
      activeSlots[index] = normalizedRelativePath;
      // A user-recycled media original or removed Work path remains on disk
      // but must not be indexed back into the gallery or Post.
      if (effectiveProtectionIndex.isExcludedDiscoveredFile(normalizedRelativePath)) {
        return;
      }

      try {
        const identityBefore = captureIdentity ? await fs.lstat(file.absolutePath, { bigint: true }) : undefined;
        const stats = await fs.stat(file.absolutePath);
        const sourceIdentity = captureIdentity ? await fs.lstat(file.absolutePath, { bigint: true }) : undefined;
        if (sourceIdentity && (!sourceIdentity.isFile() || sourceIdentity.isSymbolicLink() || sourceIdentity.nlink !== 1n
          || !identityBefore || !sameMediaSourceIdentity(identityBefore, sourceIdentity))) {
          throw new Error('Media source identity changed during discovery or is not a regular single-link file');
        }
        discoveredSlots[index] = {
          absolutePath: file.absolutePath,
          relativePath: normalizedRelativePath,
          stats,
          ...(sourceIdentity ? { sourceIdentity } : {})
        };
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

    await this.runDiscoveryTasks(indexedFiles, statFile);

    // Re-check DB version after async fs.stat I/O so any concurrent trash/removal
    // that landed while statting (even if a mid-loop reload already fired) cannot resurrect the file.
    if (effectiveProtectionIndex.ensureFresh() || effectiveProtectionIndex.reloadCount !== reloadCountBefore) {
      for (let i = 0; i < discoveredSlots.length; i += 1) {
        const candidate = discoveredSlots[i];
        if (candidate && effectiveProtectionIndex.isExcludedDiscoveredFile(candidate.relativePath)) {
          discoveredSlots[i] = undefined;
        }
      }
    }

    const activeRelativePaths = activeSlots.filter((value): value is string => value !== undefined);
    const discoveredFiles = discoveredSlots.filter((value): value is IndexedFileCandidate => value !== undefined);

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
    isWorkRoot = false,
    volumeId?: number,
    protectionIndex?: VolumeProtectionIndex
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

    protectionIndex?.ensureFresh();

    const files: IndexedFileReference[] = [];

    for (const entry of entries) {
      const relativeEntryPath = normalizePath(`${currentRelativePath}/${entry.name}`);
      if (isHiddenPath(relativeEntryPath)) {
        continue;
      }

      if (entry.isDirectory()) {
        if (isWorkRoot && entry.name === RETAINED_ORIGINALS_DIRECTORY) continue;
        if (
          this.isManagedGalleryPath(relativeEntryPath, volumeId, protectionIndex)
          || matchesExcludedFolder(relativeEntryPath, excludedFolderRules)
        ) {
          continue;
        }

        files.push(
          ...(await this.collectRecursiveMediaFiles(
            path.join(currentAbsolutePath, entry.name),
            relativeEntryPath,
            excludedFolderRules,
            false,
            volumeId,
            protectionIndex
          ))
        );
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

    context.protectionIndex?.ensureFresh();
    const storiesDirectory = ownerEntries.find((entry) => {
      if (!entry.isDirectory()) {
        return false;
      }

      const relativeEntryPath = normalizePath(`${sourceFolder.relativePath}/${entry.name}`);
      return (
        !isHiddenPath(relativeEntryPath) &&
        !this.isManagedGalleryPath(relativeEntryPath, context.volumeId, context.protectionIndex) &&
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

    context.protectionIndex?.ensureFresh();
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
      const statResult = await this.statIndexedFiles(
        directStoryFiles,
        errors,
        false,
        context.volumeId,
        context.protectionIndex
      );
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

      context.protectionIndex?.ensureFresh();
      const capsuleRelativePath = normalizePath(`${storiesRelativePath}/${entry.name}`);
      if (
        isHiddenPath(capsuleRelativePath) ||
        this.isManagedGalleryPath(capsuleRelativePath, context.volumeId, context.protectionIndex) ||
        matchesExcludedFolder(capsuleRelativePath, excludedFolderRules)
      ) {
        continue;
      }

      const startedAt = performance.now();
      const nestedFiles = await this.collectRecursiveMediaFiles(
        path.join(storiesAbsolutePath, entry.name),
        capsuleRelativePath,
        excludedFolderRules,
        false,
        context.volumeId,
        context.protectionIndex
      );
      if (nestedFiles.length === 0) {
        continue;
      }

      this.setProgress({
        currentFolder: capsuleRelativePath,
        discoveredImages: this.progress.discoveredImages + nestedFiles.length
      });
      const statResult = await this.statIndexedFiles(
        nestedFiles,
        errors,
        false,
        context.volumeId,
        context.protectionIndex
      );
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
      await this.validateWorkScanScope(
        sourceFolder.relativePath,
        workFolderName,
        context.volumeRoot,
        context.volumeId,
        context.protectionIndex
      );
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

    context.protectionIndex?.ensureFresh();

    const ownerFolder = this.resolveFolder(
      existingFolders,
      usedSlugs,
      sourceFolder.relativePath,
      { role: 'normal', volumeId: context.volumeId }
    ).folder;
    const workEntries = creatorEntries
      .filter((entry) => {
        if (!entry.isDirectory()) return false;
        const relativePath = normalizePath(`${sourceFolder.relativePath}/${entry.name}`);
        return (
          !isHiddenPath(relativePath) &&
          !this.isManagedGalleryPath(relativePath, context.volumeId, context.protectionIndex) &&
          !matchesExcludedFolder(relativePath, excludedFolderRules)
        );
      })
      .sort((a, b) => compareNaturalFilename(a.name, b.name));

    const activeWorkPaths: string[] = [];
    const verifiedWorkRelativePaths: string[] = [];
    const results: SourceFolderScanResult[] = [];
    const expectedPostTopology: CreatorWorkPostTopologyEntry[] = [];
    const deferredCrossWorkMoves: Array<Extract<PreparedImageMutation, { kind: 'reconcile_move' }>> = [];
    const deferredImageAbsencesStart = context.deferredAbsences?.folderImageAbsences.length ?? 0;
    const deferredFolderClearsStart = context.deferredAbsences?.folderClears.length ?? 0;
    const deferredScanStateUpsertsStart = context.deferredAbsences?.pendingScanStateUpserts.length ?? 0;
    let creatorHadErrors = false;

    for (const workEntry of workEntries) {
      await this.activeOperation?.checkpoint();
      context.protectionIndex?.ensureFresh();
      const workRelativePath = normalizePath(`${sourceFolder.relativePath}/${workEntry.name}`);
      if (this.isManagedGalleryPath(workRelativePath, context.volumeId, context.protectionIndex)) {
        continue;
      }
      const workAbsolutePath = path.join(sourceFolder.absolutePath, workEntry.name);
      const recursiveFiles = await this.collectRecursiveMediaFiles(
        workAbsolutePath,
        workRelativePath,
        excludedFolderRules,
        true,
        context.volumeId,
        context.protectionIndex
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

      const statResult = await this.statIndexedFiles(
        recursiveFiles,
        errors,
        workFolderName !== undefined,
        context.volumeId,
        context.protectionIndex
      );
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
        folderHadErrors: statResult.folderHadErrors,
        deferredCrossWorkMoves
      });
      if (result.folderHadErrors) creatorHadErrors = true;

      context.protectionIndex?.ensureFresh();
      const workExcludedAfterScan = Boolean(
        context.protectionIndex
        && this.isManagedGalleryPath(workRelativePath, context.volumeId, context.protectionIndex)
      );
      if (workExcludedAfterScan) {
        const activeIdx = activeWorkPaths.lastIndexOf(workRelativePath);
        if (activeIdx >= 0) activeWorkPaths.splice(activeIdx, 1);
        const verifiedIdx = verifiedWorkRelativePaths.lastIndexOf(workRelativePath);
        if (verifiedIdx >= 0) verifiedWorkRelativePaths.splice(verifiedIdx, 1);
      }
      if (deferredCrossWorkMoves.length > 0 && (workExcludedAfterScan || context.protectionIndex)) {
        const workPrefix = `${workRelativePath}/`;
        for (let idx = deferredCrossWorkMoves.length - 1; idx >= 0; idx -= 1) {
          const move = deferredCrossWorkMoves[idx]!;
          const normalizedInputPath = normalizePath(move.input.relativePath);
          const normalizedFilePath = normalizePath(move.file.relativePath);
          const targetsExcludedWork =
            workExcludedAfterScan
            && ((result.folder !== null && move.input.folderId === result.folder.id)
              || normalizedInputPath.startsWith(workPrefix)
              || normalizedFilePath.startsWith(workPrefix));
          const targetsExcludedFile = Boolean(
            context.protectionIndex
            && (context.protectionIndex.isExcludedDiscoveredFile(move.sourceRelativePath)
              || context.protectionIndex.isExcludedDiscoveredFile(move.input.relativePath)
              || context.protectionIndex.isExcludedDiscoveredFile(move.file.relativePath))
          );
          if (targetsExcludedWork || targetsExcludedFile) {
            deferredCrossWorkMoves.splice(idx, 1);
          }
        }
      }
      const effectiveDiscoveredFiles = workExcludedAfterScan
        ? []
        : context.protectionIndex
          ? statResult.discoveredFiles.filter(
              (file) => !context.protectionIndex!.isExcludedDiscoveredFile(file.relativePath)
            )
          : statResult.discoveredFiles;

      const discoveredRelativePaths = effectiveDiscoveredFiles.map((file) => normalizePath(file.relativePath));
      const indexedByRelativePath = imageRepository.getByRelativePaths(discoveredRelativePaths);
      const projectedByRelativePath = new Map<
        string,
        Pick<ImageRecord, 'id' | 'relative_path' | 'place_id' | 'taken_at' | 'taken_at_source' | 'sort_timestamp'>
      >();
      for (const [relativePath, image] of indexedByRelativePath.entries()) {
        projectedByRelativePath.set(relativePath, image);
      }
      if (result.folder) {
        for (const move of deferredCrossWorkMoves) {
          if (move.input.folderId === result.folder.id) {
            projectedByRelativePath.set(normalizePath(move.input.relativePath), move.projectedImage);
          }
        }
      }
      const indexedImages = discoveredRelativePaths
        .map((relativePath) => projectedByRelativePath.get(relativePath))
        .filter(
          (
            image
          ): image is Pick<
            ImageRecord,
            'id' | 'relative_path' | 'place_id' | 'taken_at' | 'taken_at_source' | 'sort_timestamp'
          > => Boolean(image)
        )
        .sort((a, b) => compareNaturalFilename(a.relative_path, b.relative_path));

      if (indexedImages.length > 0) {
        if (!result.folder || indexedImages.length !== effectiveDiscoveredFiles.length) {
          const error = new Error(
            `LEGACY_POST_SPLIT_UNMAPPED_ITEM: ${workRelativePath} indexed ${indexedImages.length} of ${effectiveDiscoveredFiles.length} discovered media files`
          );
          const missing = effectiveDiscoveredFiles.filter(file => !projectedByRelativePath.has(normalizePath(file.relativePath)));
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
          fsSync.lstatSync(safeJoin(context.volumeRoot, relativePath));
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

    let postTopologyRepair: CreatorWorkPostTopologySummary | undefined;
    const creatorHasDeferredImageAbsences =
      Boolean(context.deferredAbsences)
      && (context.deferredAbsences?.folderImageAbsences.length ?? 0) > deferredImageAbsencesStart;
    const preservedFolderIds = new Set<number>();
    const fullyStagedMovedSourceFolderIds = new Set<number>();
    const deferredMoveDestinationFolderPaths = new Set<string>();
    let deferredCrossWorkMoveNewFiles = 0;
    let deferredCrossWorkMoveUpdatedFiles = 0;
    let queuedDeferredTopologyCommit = false;
    const activeWorkPathsForPostAbsence = [...activeWorkPaths];

    const rollbackCreatorDeferredStateOnError = (): void => {
      if (context.deferredAbsences) {
        context.deferredAbsences.folderImageAbsences.length = deferredImageAbsencesStart;
        context.deferredAbsences.folderClears.length = deferredFolderClearsStart;
        context.deferredAbsences.pendingScanStateUpserts.length = deferredScanStateUpsertsStart;
      }
      for (const move of deferredCrossWorkMoves) {
        preservedFolderIds.add(move.sourceFolderId);
      }
      for (const folder of existingFolders) {
        if (folder.id === ownerFolder.id || folder.carousel_owner_folder_id === ownerFolder.id) {
          preservedFolderIds.add(folder.id);
        }
      }
    };

    const pruneExcludedDeferredState = (): void => {
      if (!context.protectionIndex) {
        return;
      }
      context.protectionIndex.ensureFresh();
      const prunedMoveImageIds = new Set<number>();
      for (let idx = deferredCrossWorkMoves.length - 1; idx >= 0; idx -= 1) {
        const move = deferredCrossWorkMoves[idx]!;
        if (
          context.protectionIndex.isExcludedDiscoveredFile(move.sourceRelativePath)
          || context.protectionIndex.isExcludedDiscoveredFile(move.input.relativePath)
          || context.protectionIndex.isExcludedDiscoveredFile(move.file.relativePath)
        ) {
          prunedMoveImageIds.add(move.input.id);
          deferredCrossWorkMoves.splice(idx, 1);
        }
      }
      for (let idx = expectedPostTopology.length - 1; idx >= 0; idx -= 1) {
        const entry = expectedPostTopology[idx]!;
        if (this.isManagedGalleryPath(entry.sourcePath, context.volumeId, context.protectionIndex)) {
          expectedPostTopology.splice(idx, 1);
          const activeIdx = activeWorkPaths.indexOf(entry.sourcePath);
          if (activeIdx >= 0) activeWorkPaths.splice(activeIdx, 1);
          const postAbsenceIdx = activeWorkPathsForPostAbsence.indexOf(entry.sourcePath);
          if (postAbsenceIdx >= 0) activeWorkPathsForPostAbsence.splice(postAbsenceIdx, 1);
          const verifiedIdx = verifiedWorkRelativePaths.indexOf(entry.sourcePath);
          if (verifiedIdx >= 0) verifiedWorkRelativePaths.splice(verifiedIdx, 1);
          continue;
        }
        if (prunedMoveImageIds.size > 0) {
          const remainingItems = entry.items.filter((item) => !prunedMoveImageIds.has(item.imageId));
          if (remainingItems.length === 0) {
            expectedPostTopology.splice(idx, 1);
          } else if (remainingItems.length !== entry.items.length) {
            entry.items = remainingItems.map((item, pos) => ({
              imageId: item.imageId,
              position: pos + 1
            }));
            entry.postType = entry.items.length > 1 ? 'carousel' : 'single';
          }
        }
      }
    };
    pruneExcludedDeferredState();

    if (deferredCrossWorkMoves.length > 0) {
      // Stage cross-work move commits atomically with topology preflight so any topology rejection
      // (e.g. POST_ITEM_ACTIVE_OWNER_CONFLICT, LEGACY_POST_SPLIT_REQUIRES_REVIEW, LEGACY_POST_SPLIT_CROSS_CREATOR)
      // or deferred absence gate block never leaves half-committed image folder/path writes.
      const db = databaseManager.connection;
      const desiredImageIds = expectedPostTopology.flatMap((entry) => entry.items.map((item) => item.imageId));
      const preMoveRevision = this.computeCreatorTopologyPreMoveRevision(db, ownerFolder.id, desiredImageIds);
      const preMoveImagePathById = new Map<number, string>();
      const movedImageIdsList = [...new Set(deferredCrossWorkMoves.map((move) => move.input.id))];
      for (let i = 0; i < movedImageIdsList.length; i += 500) {
        const chunk = movedImageIdsList.slice(i, i + 500);
        const placeholders = chunk.map(() => '?').join(',');
        for (const row of db
          .prepare(`SELECT id, relative_path FROM images WHERE id IN (${placeholders})`)
          .all(...chunk) as Array<{ id: number; relative_path: string }>) {
          preMoveImagePathById.set(row.id, normalizePath(row.relative_path));
        }
      }
      const preMovePostSourcePathById = new Map<number, string>();
      for (const row of db
        .prepare('SELECT id, source_path FROM posts WHERE folder_id = ? AND is_deleted = 0')
        .all(ownerFolder.id) as Array<{ id: number; source_path: string }>) {
        preMovePostSourcePathById.set(row.id, normalizePath(row.source_path));
      }
      const originalEntryPlaceIds = expectedPostTopology.map((entry) => entry.placeId);

      const nestedTx = db.isTransaction;
      const savepointName = nestedTx ? 'sp_creator_cross_work_moves' : null;
      db.exec(savepointName ? `SAVEPOINT ${savepointName}` : 'BEGIN IMMEDIATE');
      let txFinalized = false;
      let committedMovesImmediately = false;
      try {
        // Re-verify protection index inside BEGIN IMMEDIATE so a concurrent Work removal or
        // single-image trash committed right before lock acquisition cannot resurrect via move.
        pruneExcludedDeferredState();
        const movedImageIds = new Set<number>();
        for (const move of deferredCrossWorkMoves) {
          this.applyPreparedImageWrite(move);
          movedImageIds.add(move.input.id);
        }
        for (const entry of expectedPostTopology) {
          const firstItemId = entry.items[0]?.imageId;
          if (firstItemId !== undefined && movedImageIds.has(firstItemId)) {
            const refreshedFirst = imageRepository.getById(firstItemId);
            if (refreshedFirst) {
              entry.placeId = refreshedFirst.place_id;
            }
          }
        }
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

        if (creatorHadErrors) {
          db.exec(savepointName ? `ROLLBACK TO SAVEPOINT ${savepointName}; RELEASE SAVEPOINT ${savepointName}` : 'ROLLBACK');
          txFinalized = true;
          for (let i = 0; i < expectedPostTopology.length; i += 1) {
            expectedPostTopology[i]!.placeId = originalEntryPlaceIds[i]!;
          }
          rollbackCreatorDeferredStateOnError();
        } else if ((dryRun.postsToRetire > 0 || creatorHasDeferredImageAbsences) && context.deferredAbsences) {
          // Roll back the trial moves and re-apply them atomically with topology reconciliation inside
          // commitDeferredAbsences()'s single BEGIN IMMEDIATE transaction so any safety-gate block,
          // cancellation, drift, or concurrent change leaves zero half-committed image paths.
          db.exec(savepointName ? `ROLLBACK TO SAVEPOINT ${savepointName}; RELEASE SAVEPOINT ${savepointName}` : 'ROLLBACK');
          txFinalized = true;
          for (let i = 0; i < expectedPostTopology.length; i += 1) {
            expectedPostTopology[i]!.placeId = originalEntryPlaceIds[i]!;
          }
          queuedDeferredTopologyCommit = true;

          const movedSourcePaths = new Set(preMoveImagePathById.values());
          for (let idx = context.deferredAbsences.folderImageAbsences.length - 1; idx >= deferredImageAbsencesStart; idx -= 1) {
            const absence = context.deferredAbsences.folderImageAbsences[idx]!;
            absence.missingRelativePaths = absence.missingRelativePaths.filter(
              (relativePath) => !movedSourcePaths.has(normalizePath(relativePath))
            );
            if (absence.missingRelativePaths.length === 0) {
              context.deferredAbsences.folderImageAbsences.splice(idx, 1);
            }
          }

          const stagedMovedImageIds = new Set(deferredCrossWorkMoves.map((move) => move.input.id));
          const stagedSourceFolderIds = new Set(deferredCrossWorkMoves.map((move) => move.sourceFolderId));
          const activeIdsInFolderStmt = db.prepare(
            'SELECT id FROM images WHERE folder_id = ? AND is_deleted = 0'
          );
          for (const sourceFolderId of stagedSourceFolderIds) {
            const rows = activeIdsInFolderStmt.all(sourceFolderId) as Array<{ id: number }>;
            if (rows.length > 0 && rows.every((row) => stagedMovedImageIds.has(row.id))) {
              fullyStagedMovedSourceFolderIds.add(sourceFolderId);
            }
          }

          const destFolderPathById = new Map<number, string>();
          for (const workResult of results) {
            if (workResult.folder) {
              destFolderPathById.set(workResult.folder.id, normalizePath(workResult.sourceFolderPath));
            }
          }
          for (const move of deferredCrossWorkMoves) {
            const destPath = destFolderPathById.get(move.input.folderId);
            if (destPath) {
              deferredMoveDestinationFolderPaths.add(destPath);
            }
          }

          const activeWorkPathSet = new Set(activeWorkPathsForPostAbsence.map((p) => normalizePath(p)));
          for (const destPost of dryRun.destinationPostIds) {
            const preMoveSourcePath = preMovePostSourcePathById.get(destPost.postId);
            if (!preMoveSourcePath) continue;
            if (preMoveSourcePath !== normalizePath(destPost.sourcePath) && !activeWorkPathSet.has(preMoveSourcePath)) {
              activeWorkPathsForPostAbsence.push(preMoveSourcePath);
              activeWorkPathSet.add(preMoveSourcePath);
            }
          }

          for (const move of deferredCrossWorkMoves) {
            if (move.summary.status === 'new') deferredCrossWorkMoveNewFiles += 1;
            else if (move.summary.status === 'updated') deferredCrossWorkMoveUpdatedFiles += 1;
            if (move.summary.derivativeJob) {
              this.queueDerivativeJob(derivativeJobs, move.summary.derivativeJob);
            }
          }

          context.deferredAbsences.deferredTopologyCommits.push({
            creatorPath: sourceFolder.relativePath,
            retiredLegacyPostIds: dryRun.affectedLegacyPosts.map((post) => post.id),
            apply: () => {
              if (context.protectionIndex) {
                context.protectionIndex.ensureFresh();
                const excludedMove = deferredCrossWorkMoves.find(
                  (move) =>
                    context.protectionIndex!.isExcludedDiscoveredFile(move.sourceRelativePath)
                    || context.protectionIndex!.isExcludedDiscoveredFile(move.input.relativePath)
                    || context.protectionIndex!.isExcludedDiscoveredFile(move.file.relativePath)
                );
                const excludedEntry = expectedPostTopology.find((entry) =>
                  this.isManagedGalleryPath(entry.sourcePath, context.volumeId, context.protectionIndex)
                );
                if (excludedMove || excludedEntry) {
                  throw new CreatorWorkPostTopologyError(
                    {
                      code: 'LEGACY_POST_SPLIT_CONCURRENT_CHANGE',
                      message: `Protected work or media exclusion changed before deferred cross-work move commit (${excludedMove?.input.relativePath ?? excludedEntry?.sourcePath ?? sourceFolder.relativePath})`
                    },
                    dryRun
                  );
                }
              }
              const currentPreMoveRevision = this.computeCreatorTopologyPreMoveRevision(
                databaseManager.connection,
                ownerFolder.id,
                desiredImageIds
              );
              if (currentPreMoveRevision !== preMoveRevision) {
                throw new CreatorWorkPostTopologyError(
                  {
                    code: 'LEGACY_POST_SPLIT_CONCURRENT_CHANGE',
                    message: `Creator work Post topology changed before deferred cross-work move commit (${preMoveRevision} -> ${currentPreMoveRevision})`
                  },
                  dryRun
                );
              }
              const reappliedMovedIds = new Set<number>();
              for (const move of deferredCrossWorkMoves) {
                this.applyPreparedImageWrite(move);
                reappliedMovedIds.add(move.input.id);
              }
              for (const entry of expectedPostTopology) {
                const firstItemId = entry.items[0]?.imageId;
                if (firstItemId !== undefined && reappliedMovedIds.has(firstItemId)) {
                  const refreshedFirst = imageRepository.getById(firstItemId);
                  if (refreshedFirst) {
                    entry.placeId = refreshedFirst.place_id;
                  }
                }
              }
              const freshDryRun = reconcileCreatorWorkPostTopology(topologyInput, { dryRun: true });
              if (!freshDryRun.canApply) {
                throw new CreatorWorkPostTopologyError(freshDryRun.conflicts[0]!, freshDryRun);
              }
              const committed = reconcileCreatorWorkPostTopology(topologyInput, {
                dryRun: false,
                expectedRevision: freshDryRun.revision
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
          postTopologyRepair = reconcileCreatorWorkPostTopology(topologyInput, {
            dryRun: false,
            expectedRevision: dryRun.revision
          });
          db.exec(savepointName ? `RELEASE SAVEPOINT ${savepointName}` : 'COMMIT');
          txFinalized = true;
          committedMovesImmediately = true;
          log.info('Creator work Post topology committed', {
            creator: sourceFolder.relativePath,
            createdPosts: postTopologyRepair.createdPosts,
            updatedPosts: postTopologyRepair.updatedPosts,
            transferredItems: postTopologyRepair.transferredItems,
            retiredPosts: postTopologyRepair.retiredPosts,
            conflicts: postTopologyRepair.conflicts.length
          });
        }
      } catch (error) {
        if (!txFinalized) {
          try {
            db.exec(savepointName ? `ROLLBACK TO SAVEPOINT ${savepointName}; RELEASE SAVEPOINT ${savepointName}` : 'ROLLBACK');
          } catch {
            // Preserve the original failure.
          }
        }
        throw error;
      }

      if (committedMovesImmediately) {
        for (const move of deferredCrossWorkMoves) {
          const workResult = results.find((entry) => entry.folder?.id === move.input.folderId);
          if (workResult) {
            if (move.summary.status === 'new') workResult.newFiles += 1;
            else if (move.summary.status === 'updated') workResult.updatedFiles += 1;
          }
          if (move.summary.derivativeJob) {
            this.queueDerivativeJob(derivativeJobs, move.summary.derivativeJob);
          }
        }
      }
    } else {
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

      if (creatorHadErrors) {
        rollbackCreatorDeferredStateOnError();
      } else if ((dryRun.postsToRetire > 0 || creatorHasDeferredImageAbsences) && context.deferredAbsences) {
        queuedDeferredTopologyCommit = true;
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
          activeWorkPaths: activeWorkPathsForPostAbsence
        });
      } else {
        postRepository.softDeleteMissingByFolder(ownerFolder.id, activeWorkPathsForPostAbsence);
      }
    }

    if (context.deferredAbsences) {
      if (ownerFolder.avatar_image_id === null && !queuedDeferredTopologyCommit && !creatorHadErrors) {
        folderRepository.syncAvatarSelection(ownerFolder.id);
      } else {
        context.deferredAbsences.avatarSyncFolderIds.add(ownerFolder.id);
      }
    } else {
      folderRepository.syncAvatarSelection(ownerFolder.id);
    }
    return {
      ownerFolder,
      results,
      postTopologyRepair,
      verifiedWorkRelativePaths,
      ...(preservedFolderIds.size > 0 ? { preservedFolderIds: [...preservedFolderIds] } : {}),
      ...(fullyStagedMovedSourceFolderIds.size > 0
        ? { fullyStagedMovedSourceFolderIds: [...fullyStagedMovedSourceFolderIds] }
        : {}),
      ...(deferredMoveDestinationFolderPaths.size > 0
        ? { deferredMoveDestinationFolderPaths: [...deferredMoveDestinationFolderPaths] }
        : {}),
      ...(deferredCrossWorkMoveNewFiles > 0 ? { deferredCrossWorkMoveNewFiles } : {}),
      ...(deferredCrossWorkMoveUpdatedFiles > 0 ? { deferredCrossWorkMoveUpdatedFiles } : {})
    };
  }

  private computeCreatorTopologyPreMoveRevision(
    database: DatabaseSync,
    ownerFolderId: number,
    desiredImageIds: number[]
  ): string {
    const ownerPosts = database
      .prepare('SELECT id FROM posts WHERE folder_id = ? ORDER BY id')
      .all(ownerFolderId) as Array<{ id: number }>;
    const relatedPostIdsSet = new Set<number>(ownerPosts.map((post) => post.id));
    const uniqueImageIds = [...new Set(desiredImageIds)].sort((a, b) => a - b);
    for (let i = 0; i < uniqueImageIds.length; i += 500) {
      const chunk = uniqueImageIds.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(',');
      for (const row of database
        .prepare(`SELECT post_id FROM post_items WHERE image_id IN (${placeholders})`)
        .all(...chunk) as Array<{ post_id: number }>) {
        relatedPostIdsSet.add(row.post_id);
      }
    }
    const relatedPostIds = [...relatedPostIdsSet].sort((a, b) => a - b);
    const relatedPosts: unknown[] = [];
    const postItems: unknown[] = [];
    const likes: unknown[] = [];
    const collections: unknown[] = [];
    for (let i = 0; i < relatedPostIds.length; i += 500) {
      const chunk = relatedPostIds.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(',');
      relatedPosts.push(...database.prepare(`SELECT * FROM posts WHERE id IN (${placeholders}) ORDER BY id`).all(...chunk));
      postItems.push(...database.prepare(`SELECT * FROM post_items WHERE post_id IN (${placeholders}) ORDER BY post_id, position`).all(...chunk));
      likes.push(...database.prepare(`SELECT * FROM likes WHERE post_id IN (${placeholders}) ORDER BY post_id`).all(...chunk));
      collections.push(...database.prepare(`SELECT * FROM collection_items WHERE post_id IN (${placeholders}) ORDER BY collection_id, post_id`).all(...chunk));
    }
    const folders = database
      .prepare('SELECT * FROM folders WHERE id = ? OR carousel_owner_folder_id = ? ORDER BY id')
      .all(ownerFolderId, ownerFolderId) as Array<{ id: number }>;
    const folderIds = folders.map((folder) => folder.id);
    const images: unknown[] = [];
    for (let i = 0; i < folderIds.length; i += 500) {
      const chunk = folderIds.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(',');
      images.push(
        ...database
          .prepare(
            `SELECT id, folder_id, place_id, asset_key, filename, extension, relative_path, absolute_path,
                    file_size, width, height, display_orientation, media_type, mime_type, duration_ms,
                    is_animated, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp,
                    taken_at, taken_at_source, thumbnail_path, preview_path, playback_strategy,
                    caption, is_trashed, trashed_at, is_deleted, deleted_at, created_at, updated_at
             FROM images
             WHERE folder_id IN (${placeholders})
             ORDER BY id`
          )
          .all(...chunk)
      );
    }
    return createHash('sha256')
      .update(JSON.stringify({ folders, images, posts: relatedPosts, postItems, likes, collections }))
      .digest('hex');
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

    context.protectionIndex?.ensureFresh();
    const carouselsDirectory = ownerEntries.find((entry) => {
      if (!entry.isDirectory()) {
        return false;
      }

      const relativeEntryPath = normalizePath(`${sourceFolder.relativePath}/${entry.name}`);
      return (
        !isHiddenPath(relativeEntryPath) &&
        !this.isManagedGalleryPath(relativeEntryPath, context.volumeId, context.protectionIndex) &&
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

    context.protectionIndex?.ensureFresh();
    const carouselPostFolders = carouselsEntries.filter((entry) => {
      if (!entry.isDirectory()) return false;
      const relPath = normalizePath(`${carouselsRelativePath}/${entry.name}`);
      return (
        !isHiddenPath(relPath) &&
        !this.isManagedGalleryPath(relPath, context.volumeId, context.protectionIndex) &&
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
      context.protectionIndex?.ensureFresh();
      const postRelativePath = normalizePath(`${carouselsRelativePath}/${postEntry.name}`);
      if (this.isManagedGalleryPath(postRelativePath, context.volumeId, context.protectionIndex)) {
        continue;
      }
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
          excludedFolderRules,
          false,
          context.volumeId,
          context.protectionIndex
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
        ownerFolder = this.resolveFolder(existingFolders, usedSlugs, sourceFolder.relativePath, {
          volumeId: context.volumeId
        }).folder;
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

      const statResult = await this.statIndexedFiles(
        directFiles,
        errors,
        false,
        context.volumeId,
        context.protectionIndex
      );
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

      context.protectionIndex?.ensureFresh();
      const discoveredCarouselPaths = statResult.discoveredFiles
        .map((fileCandidate) => normalizePath(fileCandidate.relativePath))
        .filter((normalizedRelPath) => !context.protectionIndex?.isExcludedDiscoveredFile(normalizedRelPath));
      const carouselByRelativePath = imageRepository.getByRelativePaths(discoveredCarouselPaths);
      const indexedImageRecords: ImageRecord[] = [];
      for (const normalizedRelPath of discoveredCarouselPaths) {
        const imgRecord = carouselByRelativePath.get(normalizedRelPath);
        if (imgRecord && !imgRecord.is_deleted && !imgRecord.is_trashed) indexedImageRecords.push(imgRecord);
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
        if (await this.scanTask(() => this.pathExists(safeJoin(context.volumeRoot, candidate.relativePath)))) continue;
        throw new CarouselReconciliationError(
          `Cannot safely reconcile ${sourcePath}: incoming slides match a different indexed post (${candidate.sourcePath}). ` +
          'Move the renamed carousel to a directory name that has not been indexed and scan again.'
        );
      }
    }
  }

  private async reconcileCarouselPosts(
    discovery: CarouselDiscovery,
    deferredAbsences?: DeferredAbsencePlan,
    volumeRoot = appConfig.galleryRoot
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
          sourceExists.set(owner.id, await this.scanTask(() => this.pathExists(safeJoin(volumeRoot, owner.source_path))));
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
    folderHadErrors = false,
    deferredCrossWorkMoves
  }: IndexedFolderScanOptions): Promise<SourceFolderScanResult> {
    const normalizedFolderPath = normalizePath(folderPath);

    if (discoveredFiles.length === 0) {
      if (activeRelativePaths.length > 0) {
        const resolvedFolder = this.resolveFolder(existingFolders, usedSlugs, normalizedFolderPath, {
          role,
          storyOwnerFolderId,
          carouselOwnerFolderId,
          volumeId: context.volumeId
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
      carouselOwnerFolderId,
      volumeId: context.volumeId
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
        hasVerifiedVolumeBaseline: context.hasVerifiedVolumeBaseline,
        volumeIdentityChanged: context.volumeIdentityChanged ?? false,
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

      // Defense-in-depth: re-check protection state after Phase 1 async metadata I/O
      // so any file/Work trashed or removed during readMediaMetadata is never committed.
      context.protectionIndex?.ensureFresh();
      const noopOps: Array<Extract<PreparedImageWrite, { kind: 'noop' }>> = [];
      let remainingWriteOps: PreparedImageMutation[] = [];
      for (const prepared of preparedSlots) {
        if (!prepared) continue;
        if (
          context.protectionIndex?.isExcludedDiscoveredFile(prepared.file.relativePath)
          || (
            prepared.kind === 'reconcile_move'
            && context.protectionIndex?.isExcludedDiscoveredFile(prepared.sourceRelativePath)
          )
        ) {
          continue;
        }
        if (prepared.kind === 'noop') {
          noopOps.push(prepared);
        } else if (
          prepared.kind === 'reconcile_move'
          && deferredCrossWorkMoves
          && prepared.sourceFolderId !== folder.id
        ) {
          deferredCrossWorkMoves.push(prepared);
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
            // Re-verify protection state inside the write transaction so a concurrent Work/Media trash
            // between Phase 1 and BEGIN IMMEDIATE can never be overwritten by an upsert or reconcile_move.
            context.protectionIndex?.ensureFresh();
            const appliedOps: PreparedImageMutation[] = [];
            for (let i = 0; i < remainingWriteOps.length; i += 1) {
              failingOpIndex = i;
              const op = remainingWriteOps[i]!;
              if (
                context.protectionIndex?.isExcludedDiscoveredFile(op.file.relativePath)
                || (
                  op.kind === 'reconcile_move'
                  && context.protectionIndex?.isExcludedDiscoveredFile(op.sourceRelativePath)
                )
              ) {
                continue;
              }
              this.applyPreparedImageWrite(op);
              appliedOps.push(op);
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
                totalSize: folderSignature.totalSize,
                volumeId: context.volumeId
              });
              upsertedScanState = true;
            } else if (tail.runDeferredAvatarSync || tail.runErrorAvatarSync) {
              folderRepository.syncAvatarSelection(folder.id);
            }
            return { chunkRemovedFiles, upsertedScanState, appliedOps };
          });

          removedFiles += chunkOutcome.chunkRemovedFiles;
          committedNonDeferredScanState = chunkOutcome.upsertedScanState;
          committedWriteOps = chunkOutcome.appliedOps;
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

  private async probeDeferredAbsencePath(
    relativePath: string,
    volumeRoot = appConfig.galleryRoot
  ): Promise<'absent' | 'present' | { kind: 'io_error'; message: string }> {
    try {
      await fs.lstat(safeJoin(volumeRoot, relativePath));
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
    isWorkRoot = false,
    volumeRoot = appConfig.galleryRoot
  ): Promise<{ found: boolean; empty: boolean; ioError?: string }> {
    const queue: Array<{ relativePath: string; absolutePath: string; workRoot: boolean }> = [
      {
        relativePath: normalizePath(relativeDirPath),
        absolutePath: safeJoin(volumeRoot, relativeDirPath),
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
    excludedFolderRules: string[],
    volumeRoot = appConfig.galleryRoot,
    volumeId?: number,
    protectionIndex?: VolumeProtectionIndex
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
    const effectiveProtectionIndex =
      protectionIndex && protectionIndex.matchesTarget(db, volumeId)
        ? protectionIndex
        : new VolumeProtectionIndex(db, volumeId);
    effectiveProtectionIndex.ensureFresh();

    const isExemptPath = (relativePath: string): boolean => {
      const normalized = normalizePath(relativePath);
      if (!normalized) return true;
      if (isHiddenPath(normalized)) return true;
      if (matchesRelativeRoot(normalized, appConfig.managedGalleryRelativeIgnores)) return true;
      if (matchesExcludedFolder(normalized, excludedFolderRules)) return true;
      if (effectiveProtectionIndex.isActiveTrashedMediaPath(normalized)) return true;
      if (effectiveProtectionIndex.isRemovedWorkPath(normalized)) return true;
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
          const dirOutcome = await this.probeDeferredAbsencePath(dirPath, volumeRoot);
          if (dirOutcome === 'absent') {
            prunedDirPrefixes.push(fold(dirPath));
            return;
          }
          if (dirOutcome !== 'present') {
            ioErrors.push({ relativePath: dirPath, message: dirOutcome.message });
            prunedDirPrefixes.push(fold(dirPath));
            return;
          }
          const mediaCheck = await this.hasSupportedMediaInDirectory(dirPath, isExemptPath, spec.recursive, spec.isWorkRoot, volumeRoot);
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
        const outcome = await this.probeDeferredAbsencePath(relativePath, volumeRoot);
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
              const absDir = parentDir === '.' ? volumeRoot : safeJoin(volumeRoot, parentDir);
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
              const parentOutcome = await this.probeDeferredAbsencePath(parentDir, volumeRoot);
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
   * Synchronous zero-await per-volume identity gate run immediately before
   * commitDeferredAbsences() / commitDeferredScanStatesOnly() (RFC §2.4 / CG-R17-03 / CG5-06).
   * Verifies:
   *  1. Root directory lstatSync (non-symlink, directory, exact dev/ino & realPath match).
   *  2. Optional .cosgallery-library-identity.json (libraryId + volumeUuid) via preflight().
   *  3. At least 1 still-online surviving top-level anchor directory via synchronous lstatSync.
   */
  private verifyCommitVolumeIdentity(
    volume: VolumeRuntimeInfo | null,
    volumeRoot: string,
    referencePreflight: LibraryIdentityPreflightResult,
    coverageBaseline: ReturnType<typeof captureScanCoverageBaseline>,
    resolvedAbsences: ReturnType<typeof resolveDeferredAbsences>,
    summary: ScanSummary,
    errors: ScanErrorCollector,
    phaseDetail: string,
    survivingAnchorNames: string[] = []
  ): { blocked: boolean; preflight: LibraryIdentityPreflightResult } {
    const commitPreflight = libraryIdentityService.preflight({
      database: databaseManager.connection,
      galleryRoot: volumeRoot,
      ...(volume
        ? {
            volumeId: volume.volume.id,
            volumeUuid: volume.volume.volume_uuid,
            isPrimary: volume.volume.is_primary === 1,
            storedVolumeMeta: this.parseVolumeIdentityMeta(volume.volume.identity_meta_json)
          }
        : {})
    });

    let survivingAnchorMissing = false;
    if (!commitPreflight.blocking && survivingAnchorNames.length > 0) {
      let foundAnchor = false;
      for (const anchorName of survivingAnchorNames.slice(0, 5)) {
        try {
          const stat = fsSync.lstatSync(path.join(volumeRoot, anchorName));
          if (stat.isDirectory() && !stat.isSymbolicLink()) {
            foundAnchor = true;
            break;
          }
        } catch {
          // Try next surviving anchor sample.
        }
      }
      survivingAnchorMissing = !foundAnchor;
    }

    const drifted = Boolean(
      commitPreflight.blocking
      || survivingAnchorMissing
      || (referencePreflight.anchorFingerprint
        && commitPreflight.anchorFingerprint
        && commitPreflight.anchorFingerprint !== referencePreflight.anchorFingerprint)
      || (referencePreflight.rootDeviceId
        && commitPreflight.rootDeviceId
        && commitPreflight.rootDeviceId !== referencePreflight.rootDeviceId)
      || (referencePreflight.rootInode
        && commitPreflight.rootInode
        && commitPreflight.rootInode !== referencePreflight.rootInode)
      || (referencePreflight.galleryRootRealPath
        && commitPreflight.galleryRootRealPath
        && (process.platform === 'win32'
          ? referencePreflight.galleryRootRealPath.toLocaleLowerCase() !== commitPreflight.galleryRootRealPath.toLocaleLowerCase()
          : referencePreflight.galleryRootRealPath !== commitPreflight.galleryRootRealPath))
    );
    if (!drifted) {
      return { blocked: false, preflight: commitPreflight };
    }
    const code: ScanSafetyGuardReasonCode = commitPreflight.reasonCode ?? 'LIBRARY_IDENTITY_MISMATCH';
    const message = survivingAnchorMissing
      ? `Surviving volume anchor directory disappeared ${phaseDetail}; deferred removals were withheld.`
      : (commitPreflight.detail
        ?? commitPreflight.sanitizedReason
        ?? `Library root verification failed ${phaseDetail}; deferred removals were withheld.`);
    summary.identityState = commitPreflight.blocking ? commitPreflight.state : 'identity_mismatch';
    summary.safetyGuard = {
      blocked: true,
      code,
      rule: 'IDENTITY',
      message,
      identityState: summary.identityState,
      canConfirm: false,
      missingDigest: null,
      missingDigestExpiresAt: null,
      partialWriteWithoutAbsenceCommit: summary.new_files > 0 || summary.updated_files > 0,
      ...(volume ? { volumeId: volume.volume.id, volumeUuid: volume.volume.volume_uuid } : {}),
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

  private verifyPreCommitCrossVolumeState(input: {
    volume: VolumeRuntimeInfo;
    isMultiVolume: boolean;
    excludedFolderRules: string[];
    effectiveSingleCreatorWipeWorkThreshold: number;
    commitPreflight: LibraryIdentityPreflightResult;
    coverageBaseline: ReturnType<typeof captureScanCoverageBaseline>;
    resolvedAbsences: ReturnType<typeof resolveDeferredAbsences>;
    summary: ScanSummary;
    errors: ScanErrorCollector;
  }): { blocked: boolean; drifted: boolean; warningMessage: string | null } {
    if (!input.isMultiVolume || !input.resolvedAbsences.hasPendingAbsences) {
      return { blocked: false, drifted: false, warningMessage: null };
    }

    const db = databaseManager.connection;
    const volumeId = input.volume.volume.id;
    const volumeUuid = input.volume.volume.volume_uuid;
    const affectedCreatorKeys = new Set<string>();
    for (const p of input.resolvedAbsences.missingFolderPaths) {
      const k = normalizeCreatorFolderOccupationKey(p);
      if (k) affectedCreatorKeys.add(k);
    }
    for (const p of input.resolvedAbsences.missingPostPaths) {
      const k = normalizeCreatorFolderOccupationKey(p);
      if (k) affectedCreatorKeys.add(k);
    }
    for (const p of input.resolvedAbsences.missingImagePaths) {
      const k = normalizeCreatorFolderOccupationKey(p);
      if (k) affectedCreatorKeys.add(k);
    }
    for (const p of input.resolvedAbsences.unexplainedMissingCreators) {
      const k = normalizeCreatorFolderOccupationKey(p);
      if (k) affectedCreatorKeys.add(k);
    }

    const liveSnap = volumeRegistryService.probeSnapshot(db, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: true,
      readOnlyProbe: true
    });
    const enabledOthers = liveSnap.volumes.filter(
      (entry) => entry.volume.id !== volumeId && entry.volume.is_enabled === 1
    );

    let siblingBecameNonOnline = enabledOthers.some((entry) => !entry.online);
    const movedMatches: Array<{ folderName: string; targetVolumeName: string }> = [];

    for (const other of enabledOthers) {
      if (!other.online) {
        continue;
      }
      const otherRoot = this.resolveVolumeRootPath(other);
      let entries: fsSync.Dirent[];
      try {
        entries = fsSync.readdirSync(otherRoot, { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
        if (code === 'ENOENT') {
          siblingBecameNonOnline = true;
          continue;
        }
        const message = `Pre-commit cross-volume occupancy check failed while reading sibling storage volume "${other.volume.display_name}"${code ? ` (${code})` : ''}; all deferred soft-deletes, Post retirements, and folder-state commits were withheld.`;
        input.summary.safetyGuard = {
          blocked: true,
          code: 'DISCOVERY_IO_ERROR',
          rule: 'R5',
          message,
          identityState: input.commitPreflight.state,
          canConfirm: false,
          missingDigest: null,
          missingDigestExpiresAt: null,
          partialWriteWithoutAbsenceCommit: input.summary.new_files > 0 || input.summary.updated_files > 0,
          volumeId,
          volumeUuid,
          metrics: {
            indexedActiveCreators: input.coverageBaseline.indexedActiveCreators,
            discoveredActiveCreators: Math.max(
              0,
              input.coverageBaseline.indexedActiveCreators - input.resolvedAbsences.unexplainedMissingCreators.length
            ),
            unexplainedMissingCreators: input.resolvedAbsences.unexplainedMissingCreators.length,
            indexedActiveWorks: input.coverageBaseline.indexedActiveWorks,
            unexplainedMissingWorks: input.resolvedAbsences.unexplainedMissingWorks.length,
            indexedActiveImages: input.coverageBaseline.indexedActiveImages,
            unexplainedMissingImages: input.resolvedAbsences.unexplainedMissingImages.length,
            wipedCreators: input.resolvedAbsences.wipedCreators,
            ioErrorCount: Math.max(1, input.errors.operationalErrorCount)
          }
        };
        input.summary.discoveryTrusted = false;
        input.summary.status = 'failed';
        input.summary.error_text = `[SAFETY_GUARD:DISCOVERY_IO_ERROR] ${message}`;
        return { blocked: true, drifted: false, warningMessage: null };
      }

      if (affectedCreatorKeys.size === 0) {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const normalized = normalizePath(entry.name);
        if (
          !normalized
          || isHiddenPath(normalized)
          || matchesRelativeRoot(normalized, appConfig.managedGalleryRelativeIgnores)
          || matchesExcludedFolder(normalized, input.excludedFolderRules)
        ) {
          continue;
        }
        const key = normalizeCreatorFolderOccupationKey(normalized);
        if (key && affectedCreatorKeys.has(key)) {
          movedMatches.push({
            folderName: normalized,
            targetVolumeName: other.volume.display_name
          });
        }
      }
    }

    if (movedMatches.length > 0) {
      const sample = movedMatches
        .slice(0, 5)
        .map((m) => `"${m.folderName}" -> "${m.targetVolumeName}"`)
        .join(', ');
      const warningMessage = `[REBIND_CANDIDATE_CONFIRMED_ABSENT] Deferred absence commit withheld: creator directory moved across volumes before commit (${sample}); protected from soft-delete pending safe creator rebind.`;
      return { blocked: false, drifted: true, warningMessage };
    }

    if (
      siblingBecameNonOnline
      && input.effectiveSingleCreatorWipeWorkThreshold > 1
      && input.resolvedAbsences.unexplainedMissingCreators.length > 0
    ) {
      const sampleCreators = input.resolvedAbsences.unexplainedMissingCreators.slice(0, 5).join(', ');
      const message = `A sibling storage volume became offline/blocked before absence commit while whole creator directory disappeared (${sampleCreators}); deferred removals were withheld under dynamic R4=1 protection. Reconnect the offline volume for safe rebind before confirming any deletion.`;
      input.summary.safetyGuard = {
        blocked: true,
        code: 'SINGLE_CREATOR_WIPED',
        rule: 'R4',
        message,
        identityState: input.commitPreflight.state,
        canConfirm: false,
        missingDigest: null,
        missingDigestExpiresAt: null,
        partialWriteWithoutAbsenceCommit: input.summary.new_files > 0 || input.summary.updated_files > 0,
        volumeId,
        volumeUuid,
        metrics: {
          indexedActiveCreators: input.coverageBaseline.indexedActiveCreators,
          discoveredActiveCreators: Math.max(
            0,
            input.coverageBaseline.indexedActiveCreators - input.resolvedAbsences.unexplainedMissingCreators.length
          ),
          unexplainedMissingCreators: input.resolvedAbsences.unexplainedMissingCreators.length,
          indexedActiveWorks: input.coverageBaseline.indexedActiveWorks,
          unexplainedMissingWorks: input.resolvedAbsences.unexplainedMissingWorks.length,
          indexedActiveImages: input.coverageBaseline.indexedActiveImages,
          unexplainedMissingImages: input.resolvedAbsences.unexplainedMissingImages.length,
          wipedCreators: input.resolvedAbsences.unexplainedMissingCreators,
          ioErrorCount: input.errors.operationalErrorCount
        }
      };
      input.summary.discoveryTrusted = false;
      input.summary.status = 'failed';
      input.summary.error_text = `[SAFETY_GUARD:SINGLE_CREATOR_WIPED] ${message}`;
      return { blocked: true, drifted: false, warningMessage: null };
    }

    return { blocked: false, drifted: false, warningMessage: null };
  }

  private verifyCommitRootIdentity(
    referencePreflight: LibraryIdentityPreflightResult,
    coverageBaseline: ReturnType<typeof captureScanCoverageBaseline>,
    resolvedAbsences: ReturnType<typeof resolveDeferredAbsences>,
    summary: ScanSummary,
    errors: ScanErrorCollector,
    phaseDetail: string
  ): { blocked: boolean; preflight: LibraryIdentityPreflightResult } {
    return this.verifyCommitVolumeIdentity(
      null,
      appConfig.galleryRoot,
      referencePreflight,
      coverageBaseline,
      resolvedAbsences,
      summary,
      errors,
      phaseDetail
    );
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

  private commitDeferredAbsences(
    plan: DeferredAbsencePlan,
    volumeId = PRIMARY_VOLUME_ID
  ): { removedFiles: number; removedFolderStateRows: number } {
    return withImmediateTransaction(databaseManager.connection, () => {
      // Run any deferred legacy-post topology retirements atomically inside this transaction (using SAVEPOINT).
      for (const topologyCommit of plan.deferredTopologyCommits) {
        topologyCommit.apply();
      }

      let removedFiles = 0;
      let removedFolderStateRows = 0;

      if (plan.softDeleteReservedCarouselsForLegacyMode) {
        postRepository.softDeleteReservedCarouselsForLegacyMode(volumeId);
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
        folderScanStateRepository.upsert({ ...stateUpsert, volumeId });
      }

      if (plan.deleteMissingScanStateActivePaths !== null) {
        removedFolderStateRows = folderScanStateRepository.deleteMissing(
          plan.deleteMissingScanStateActivePaths,
          volumeId
        );
      }

      return { removedFiles, removedFolderStateRows };
    });
  }

  private commitDeferredScanStatesOnly(
    plan: DeferredAbsencePlan,
    volumeId = PRIMARY_VOLUME_ID,
    excludedFolderPaths?: ReadonlySet<string>
  ): void {
    const upserts = excludedFolderPaths && excludedFolderPaths.size > 0
      ? plan.pendingScanStateUpserts.filter(
          (stateUpsert) => !excludedFolderPaths.has(normalizePath(stateUpsert.folderPath))
        )
      : plan.pendingScanStateUpserts;
    if (upserts.length === 0) {
      return;
    }
    withImmediateTransaction(databaseManager.connection, () => {
      for (const stateUpsert of upserts) {
        folderScanStateRepository.upsert({ ...stateUpsert, volumeId });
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
    this.assertAllEnabledVolumesOnlineForRebuild();

    log.info(
      joinLogParts([
        'Rebuild library index',
        formatStep('reason', reason),
        formatStep('root', normalizePath(appConfig.galleryRoot))
      ])
    );

    const priorIdentity = libraryIdentityService.readStoredIdentity(databaseManager.connection);
    const rebuildDerivativeReuseIndex = this.createRebuildDerivativeReuseIndex(
      imageRepository.iterateActiveForRebuildReuse()
    );
    maintenanceRepository.resetLibraryIndex();
    appSettingsRepository.remove(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
    appSettingsRepository.remove(LIBRARY_IDENTITY_SETTING_KEY);
    libraryIdentityService.resetSessionBaseline(databaseManager.connection);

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

  private async performThumbnailRebuild(
    reason: string,
    options?: { batchSize?: number }
  ): Promise<ScanSummary> {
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

    const { snapshot, volumes, isMultiVolume } = this.resolveVolumeTargetList();
    if (!isMultiVolume) {
      const identityPreflight = libraryIdentityService.preflight();
      if (identityPreflight.blocking) {
        return this.finishIdentityBlockedRun(runId, reason, identityPreflight);
      }
    }

    const enabledVolumes = volumes.filter((entry) => entry.volume.is_enabled === 1);
    const onlineVolumes = enabledVolumes.filter((entry) => entry.online);
    const volumeSummaries: VolumeScanExecutionSummary[] = [];
    for (const entry of enabledVolumes) {
      if (!entry.online) {
        volumeSummaries.push({
          volumeId: entry.volume.id,
          volumeUuid: entry.volume.volume_uuid,
          slug: entry.volume.slug,
          displayName: entry.volume.display_name,
          status: entry.offlinePreserved ? 'skipped_offline_preserved' : 'blocked',
          discoveryTrusted: entry.offlinePreserved,
          scannedFiles: 0,
          newFiles: 0,
          updatedFiles: 0,
          removedFiles: 0,
          identityState: entry.identityState,
          reasonCode: entry.offlinePreserved ? 'VOLUME_OFFLINE' : 'VOLUME_IDENTITY_BLOCKED',
          message: entry.sanitizedReason
        });
      }
    }

    if (onlineVolumes.length === 0) {
      summary.volumeSummaries = volumeSummaries;
      summary.volumeSummaryJson = JSON.stringify({ volumes: volumeSummaries });
      return this.finishUnavailableRun(runId, reason, storageState);
    }

    const allVolumesOnline = !snapshot.hydrated || volumes.every((entry) => entry.online);
    const volumeRootById = new Map<number, string>(
      onlineVolumes.map((entry) => [entry.volume.id, this.resolveVolumeRootPath(entry)])
    );

    this.beginProgress(reason, runId);
    log.info(
      joinLogParts([
        'Rebuild thumbnails',
        formatStep('reason', reason),
        formatStep('online-volumes', onlineVolumes.length),
        formatStep('media-errors', appConfig.scanMediaErrorMode)
      ])
    );

    try {
      const batchSize = resolvePositiveIntegerOption(
        options?.batchSize,
        THUMBNAIL_REBUILD_CURSOR_BATCH_SIZE
      );
      const onlineIds = onlineVolumes.map((entry) => entry.volume.id);
      const singleVolumeId = onlineVolumes[0]?.volume.id ?? PRIMARY_VOLUME_ID;
      const db = databaseManager.connection;
      const filterByOnlineVolumes = isMultiVolume && tableHasColumn(db, 'folders', 'volume_id');
      const onlinePlaceholders = onlineIds.map(() => '?').join(', ');
      const onlineVolumePredicate = onlineIds.includes(PRIMARY_VOLUME_ID)
        ? `(f.volume_id IN (${onlinePlaceholders}) OR f.volume_id IS NULL)`
        : `f.volume_id IN (${onlinePlaceholders})`;

      // Capture a fixed upper-bound snapshot (`max_id`) + aggregate counts in O(1) memory
      // before clearing cache or streaming primary-key cursor batches so concurrent inserts
      // above `max_id` cannot cause an unbounded loop and 600k+ tasks never accumulate in RAM.
      const boundsRow = (
        filterByOnlineVolumes
          ? db
              .prepare(
                `SELECT COALESCE(MAX(i.id), 0) AS max_id,
                        COUNT(*) AS total_images,
                        COUNT(DISTINCT i.folder_id) AS total_folders
                 FROM images AS i
                 CROSS JOIN folders AS f ON f.id = i.folder_id
                 WHERE i.is_deleted = 0 AND ${onlineVolumePredicate}`
              )
              .get(...onlineIds)
          : db
              .prepare(
                `SELECT COALESCE(MAX(id), 0) AS max_id,
                        COUNT(*) AS total_images,
                        COUNT(DISTINCT folder_id) AS total_folders
                 FROM images
                 WHERE is_deleted = 0`
              )
              .get()
      ) as { max_id: number; total_images: number; total_folders: number } | undefined;

      const maxImageId = Number(boundsRow?.max_id ?? 0);
      const snapshotImageCount = Number(boundsRow?.total_images ?? 0);
      const snapshotFolderCount = Number(boundsRow?.total_folders ?? 0);

      this.setProgress({
        discoveredFolders: snapshotFolderCount,
        processedFolders: snapshotFolderCount,
        discoveredImages: snapshotImageCount,
        processedImages: snapshotImageCount,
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
      await this.activeOperation?.checkpoint();
      // Only wipe the shared thumbnail directory when ALL volumes are online;
      // when any volume is offline/disabled/blocked, preserve its cached thumbnails intact.
      if (allVolumesOnline) {
        await this.clearThumbnailCache();
      }

      const scannedCountByVolumeId = new Map<number, number>();
      // Unary `+` on `is_deleted` prevents SQLite from choosing a secondary
      // `(is_deleted, ...)` index + `USE TEMP B-TREE FOR ORDER BY`, guaranteeing
      // a direct `INTEGER PRIMARY KEY` range seek per cursor batch.
      const cursorStmt = filterByOnlineVolumes
        ? db.prepare(
            `SELECT i.id, i.relative_path, i.thumbnail_path, i.preview_path, f.volume_id AS owner_volume_id
             FROM images AS i
             CROSS JOIN folders AS f ON f.id = i.folder_id
             WHERE i.id > ? AND i.id <= ? AND +i.is_deleted = 0 AND ${onlineVolumePredicate}
             ORDER BY i.id ASC
             LIMIT ?`
          )
        : db.prepare(
            `SELECT id, relative_path, thumbnail_path, preview_path, ? AS owner_volume_id
             FROM images
             WHERE id > ? AND id <= ? AND +is_deleted = 0
             ORDER BY id ASC
             LIMIT ?`
          );

      let cursorId = 0;
      let exhausted = maxImageId <= 0;
      let totalScannedFiles = 0;
      const fetchNextBatch = (): DerivativeJob[] => {
        if (exhausted || cursorId >= maxImageId) {
          return [];
        }
        const rows = (
          filterByOnlineVolumes
            ? cursorStmt.all(cursorId, maxImageId, ...onlineIds, batchSize)
            : cursorStmt.all(singleVolumeId, cursorId, maxImageId, batchSize)
        ) as Array<{
          id: number;
          relative_path: string;
          thumbnail_path: string;
          preview_path: string;
          owner_volume_id: number | null;
        }>;
        if (rows.length === 0) {
          exhausted = true;
          return [];
        }
        cursorId = rows[rows.length - 1]!.id;
        if (rows.length < batchSize || cursorId >= maxImageId) {
          exhausted = true;
        }
        const batchJobs = new Array<DerivativeJob>(rows.length);
        for (let i = 0; i < rows.length; i += 1) {
          const image = rows[i]!;
          const ownerVolId = image.owner_volume_id ?? PRIMARY_VOLUME_ID;
          scannedCountByVolumeId.set(ownerVolId, (scannedCountByVolumeId.get(ownerVolId) ?? 0) + 1);
          const ownerRoot = volumeRootById.get(ownerVolId) ?? appConfig.galleryRoot;
          batchJobs[i] = {
            absolutePath: safeJoin(ownerRoot, image.relative_path),
            relativePath: image.relative_path,
            thumbnailPath: image.thumbnail_path,
            previewPath: image.preview_path,
            force: true,
            kind: 'thumbnail'
          };
        }
        totalScannedFiles += batchJobs.length;
        summary.scanned_files = totalScannedFiles;
        return batchJobs;
      };

      derivativeSummary = await this.processDerivativeJobBatches(
        fetchNextBatch,
        snapshotImageCount,
        errors
      );
      summary.scanned_files = totalScannedFiles;
      if (totalScannedFiles !== snapshotImageCount) {
        this.setProgress({
          discoveredImages: totalScannedFiles,
          processedImages: totalScannedFiles
        });
      }

      for (const entry of onlineVolumes) {
        const count = scannedCountByVolumeId.get(entry.volume.id) ?? 0;
        volumeSummaries.push({
          volumeId: entry.volume.id,
          volumeUuid: entry.volume.volume_uuid,
          slug: entry.volume.slug,
          displayName: entry.volume.display_name,
          status: errors.hasErrors ? 'completed_with_errors' : 'completed',
          discoveryTrusted: !errors.hasErrors,
          scannedFiles: count,
          newFiles: 0,
          updatedFiles: 0,
          removedFiles: 0,
          identityState: entry.identityState
        });
      }
      summary.volumeSummaries = volumeSummaries;
      summary.volumeSummaryJson = JSON.stringify({ volumes: volumeSummaries });
    } catch (error) {
      if (error instanceof StorageTopologyError) {
        summary.status = 'failed';
        summary.error_text = error.message;
        this.finishRun(runId, summary);
        this.finishProgress();
        throw error;
      }
      if (error instanceof ScanCancelledError || this.activeOperation?.isCancelling) {
        summary.status = 'cancelled';
        summary.error_text = null;
        log.info('Thumbnail rebuild cancelled');
      } else {
        summary.status = 'failed';
        summary.error_text = error instanceof Error ? error.message : String(error);
        log.error('Thumbnail rebuild failed', summary.error_text);
      }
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

  private async performSingleVolumeScan(input: {
    runId: number;
    reason: string;
    options: FullScanOptions;
    contextOptions: FullScanContextOptions;
    volume: VolumeRuntimeInfo;
    volumeRoot: string;
    isMultiVolume: boolean;
    multiVolumeHasNonOnline: boolean;
    crossVolumePreflight: CrossVolumePreflightReport;
    errors: ScanErrorCollector;
    warnings: ScanErrorCollector;
    excludedFolderRules: string[];
    treatStoriesAsFolders: boolean;
    treatCarouselsAsFolders: boolean;
    avifMetadataRepairPending: boolean;
    migrationComplete: boolean;
    usedSlugs: Set<string>;
    isControllableFullScan: boolean;
  }): Promise<{
    volumeSummary: VolumeScanExecutionSummary;
    absenceGatePassed: boolean;
    absenceDriftDetected: boolean;
    absenceDriftMessage: string | null;
    admissionIssue?: ScopedAdmissionIssue;
    verifiedAnchorFingerprint: string | null;
    verifiedTopLevelDirNames: string[];
    verifiedWorkRelativePaths?: string[];
    derivativeSummary: DerivativeProcessingSummary;
  }> {
    const {
      reason,
      options,
      contextOptions,
      volume,
      volumeRoot,
      isMultiVolume,
      multiVolumeHasNonOnline,
      crossVolumePreflight,
      errors,
      warnings,
      excludedFolderRules,
      treatStoriesAsFolders,
      treatCarouselsAsFolders,
      avifMetadataRepairPending,
      migrationComplete,
      usedSlugs
    } = input;

    const db = databaseManager.connection;
    const volumeId = volume.volume.id;
    const volumeUuid = volume.volume.volume_uuid;
    const isPrimary = volume.volume.is_primary === 1;
    const storedVolumeMeta = this.parseVolumeIdentityMeta(volume.volume.identity_meta_json);
    const operation = this.activeOperation;
    const eager = appConfig.derivativeMode !== 'lazy';
    const workScoped = contextOptions.workFolderName !== undefined;
    const scopedCreatorNames = contextOptions.creatorNames
      ? new Set(contextOptions.creatorNames.map((name) => normalizePath(name).toLocaleLowerCase()))
      : null;
    const scanScopeKey = workScoped
      ? `vol:${volumeId}:work:${normalizePath(contextOptions.creatorNames?.[0] ?? '')}/${normalizePath(contextOptions.workFolderName ?? '')}`
      : scopedCreatorNames
        ? `vol:${volumeId}:creator:${[...scopedCreatorNames].sort((a, b) => a.localeCompare(b)).join(',')}`
        : isMultiVolume
          ? `vol:${volumeId}:full`
          : 'full';

    const localSummary = createEmptySummary();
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

    // Prioritize completing deferred 2PC deletion recovery for this volume before scanning (RFC §7.1 #4 / R2-01).
    // HIGH-2b: Pass deferIfReadOnly so read_only_archive scans never execute disk renames/unlinks.
    const { permanentDeletionService } = await import('./permanent-deletion-service.js');
    const recoveryReport =
      typeof permanentDeletionService.recoverPendingDeletionsForVolumeWhileLocked === 'function'
        ? await permanentDeletionService.recoverPendingDeletionsForVolumeWhileLocked(volumeId, { deferIfReadOnly: true })
        : null;

    if (recoveryReport?.hasUnresolvedRestoreWithMissingOriginals) {
      missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
      const detail = recoveryReport.failureMessages.slice(0, 3).join('; ') || 'unresolved pending deletion recovery';
      const message = `Scan blocked on volume "${volume.volume.display_name}" because pending 2PC deletion recovery failed while original media remains displaced in quarantine (${detail}); resolve deletion recovery before rescanning.`;
      const safetyGuard: ScanSafetyGuardReport = {
        blocked: true,
        code: 'DISCOVERY_IO_ERROR',
        rule: 'R5',
        message,
        identityState: volume.identityState,
        canConfirm: false,
        missingDigest: null,
        missingDigestExpiresAt: null,
        partialWriteWithoutAbsenceCommit: false,
        ...(isMultiVolume ? { volumeId, volumeUuid } : {}),
        metrics: {
          indexedActiveCreators: 0,
          discoveredActiveCreators: 0,
          unexplainedMissingCreators: 0,
          indexedActiveWorks: 0,
          unexplainedMissingWorks: 0,
          wipedCreators: [],
          ioErrorCount: Math.max(1, recoveryReport.failureMessages.length)
        }
      };
      return {
        volumeSummary: {
          volumeId,
          volumeUuid,
          slug: volume.volume.slug,
          displayName: volume.volume.display_name,
          status: 'failed',
          discoveryTrusted: false,
          scannedFiles: 0,
          newFiles: 0,
          updatedFiles: 0,
          removedFiles: 0,
          identityState: volume.identityState,
          reasonCode: 'DISCOVERY_IO_ERROR',
          message: `[SAFETY_GUARD:DISCOVERY_IO_ERROR] ${message}`,
          safetyGuard
        },
        absenceGatePassed: false,
        absenceDriftDetected: false,
        absenceDriftMessage: null,
        verifiedAnchorFingerprint: null,
        verifiedTopLevelDirNames: [],
        derivativeSummary
      };
    }

    const identityPreflight = libraryIdentityService.preflight({
      database: db,
      galleryRoot: volumeRoot,
      volumeId,
      volumeUuid,
      isPrimary,
      storedVolumeMeta
    });

    const normalizedStoredGalleryRoot = isPrimary
      ? (() => {
          const raw = appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
          return raw ? normalizePath(raw) : null;
        })()
      : null;

    if (
      identityPreflight.blocking
      && !(contextOptions.isLibraryRebuild && identityPreflight.state === 'relocation_required')
    ) {
      missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
      if (isPrimary && identityPreflight.state === 'relocation_required' && !this.isLibraryRebuildRequired() && normalizedStoredGalleryRoot) {
        this.markLibraryRebuildRequired(normalizedStoredGalleryRoot);
      }
      const code: ScanSafetyGuardReasonCode = identityPreflight.reasonCode ?? 'LIBRARY_IDENTITY_MISMATCH';
      const message = identityPreflight.detail ?? identityPreflight.sanitizedReason ?? 'Library root identity preflight failed.';
      const safetyGuard: ScanSafetyGuardReport = {
        blocked: true,
        code,
        rule: 'IDENTITY',
        message,
        identityState: identityPreflight.state,
        canConfirm: false,
        missingDigest: null,
        missingDigestExpiresAt: null,
        partialWriteWithoutAbsenceCommit: false,
        ...(isMultiVolume ? { volumeId, volumeUuid } : {}),
        metrics: {
          indexedActiveCreators: identityPreflight.indexedTopLevelCount,
          discoveredActiveCreators: identityPreflight.matchedTopLevelCount,
          unexplainedMissingCreators: Math.max(0, identityPreflight.indexedTopLevelCount - identityPreflight.matchedTopLevelCount),
          indexedActiveWorks: 0,
          unexplainedMissingWorks: 0,
          wipedCreators: [],
          ioErrorCount: 0
        }
      };
      return {
        volumeSummary: {
          volumeId,
          volumeUuid,
          slug: volume.volume.slug,
          displayName: volume.volume.display_name,
          status: identityPreflight.state === 'missing_root' ? 'skipped_offline_preserved' : 'blocked',
          discoveryTrusted: false,
          scannedFiles: 0,
          newFiles: 0,
          updatedFiles: 0,
          removedFiles: 0,
          identityState: identityPreflight.state,
          reasonCode: code,
          message,
          safetyGuard
        },
        absenceGatePassed: false,
        absenceDriftDetected: false,
        absenceDriftMessage: null,
        verifiedAnchorFingerprint: null,
        verifiedTopLevelDirNames: [],
        derivativeSummary
      };
    }

    const existingFolders = isMultiVolume || tableHasColumn(db, 'folders', 'volume_id')
      ? folderRepository.getAllByVolume(volumeId)
      : folderRepository.getAll();
    const folderScanStates = new Map(
      (isMultiVolume || tableHasColumn(db, 'folder_scan_state', 'volume_id')
        ? folderScanStateRepository.getAllByVolume(volumeId)
        : folderScanStateRepository.getAll()
      ).map((state) => [normalizePath(state.folder_path), state])
    );

    const hasStoredGalleryRoot = isPrimary
      ? normalizedStoredGalleryRoot !== null
      : (volume.volume.last_verified_at !== null || folderScanStates.size > 0);
    const hasVerifiedVolumeBaseline = hasStoredGalleryRoot || volume.volume.last_verified_at !== null || folderScanStates.size > 0;

    const deferredAbsences = createDeferredAbsencePlan();
    const protectionIndex = new VolumeProtectionIndex(db, volumeId);
    const imageProcessingContext: ImageProcessingContext = {
      volumeId,
      volumeUuid,
      volumeRoot,
      hasVerifiedVolumeBaseline,
      volumeIdentityChanged: false,
      galleryRootChanged: false,
      hasStoredGalleryRoot,
      avifMetadataRepairPending,
      moveReconciliationEnabled: migrationComplete && !contextOptions.isLibraryRebuild,
      claimedMoveImageIds: new Set<number>(),
      rebuildDerivativeReuseIndex: contextOptions.rebuildDerivativeReuseIndex,
      admissionContentReview: workScoped,
      deferredAbsences,
      protectionIndex
    };

    const coverageBaseline = workScoped
      ? createEmptyCoverageBaseline()
      : captureScanCoverageBaseline(db, {
          excludedRules: excludedFolderRules,
          scopedCreatorNames,
          volumeId: isMultiVolume ? volumeId : undefined
        });

    const singleCreatorWipeWorkThreshold = multiVolumeHasNonOnline ? 1 : 5;
    let absenceGatePassed = false;
    let absenceDriftDetected = false;
    let absenceDriftMessage: string | null = null;
    const errorsStart = errors.operationalErrorCount;

    // Build set of occupation keys that must NOT be created on this target volume
    // (Scenario B / C rebind candidates owned by another volume, or Scenario A duplicates).
    const skipOnThisVolumeDiskKeys = new Set<string>(crossVolumePreflight.duplicateOccupationKeys);
    for (const candidate of crossVolumePreflight.rebindCandidates) {
      if (candidate.targetVolumeIds.includes(volumeId) && candidate.ownerVolumeId !== volumeId) {
        skipOnThisVolumeDiskKeys.add(candidate.occupationKey);
      }
    }

    if (!appConfig.cosGalleryMode && !treatCarouselsAsFolders) {
      const index: NonNullable<ImageProcessingContext['carouselSourceIndex']> = new Map();
      for (const image of postRepository.listCarouselSourceImages(isMultiVolume ? volumeId : undefined)) {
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

    const activeFolderPaths = new Set<string>();
    const discoveredFolderIds = new Set<number>();
    const survivingTopLevelAnchorNames: string[] = [];
    const discoveryStartedAt = performance.now();
    let discoveredSourceFolders = 0;

    const applyScanResult = (result: SourceFolderScanResult) => {
      localSummary.scanned_files += result.scannedFiles;
      localSummary.new_files += result.newFiles;
      localSummary.updated_files += result.updatedFiles;
      localSummary.removed_files += result.removedFiles;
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
    const fullyStagedMovedSourceFolderIds = new Set<number>();
    const deferredMoveDestinationFolderPaths = new Set<string>();
    let pendingDeferredCrossWorkMoveNewFiles = 0;
    let pendingDeferredCrossWorkMoveUpdatedFiles = 0;
    try {
      if (appConfig.cosGalleryMode) {
        const creatorEntries = await this.scanTask(() => fs.readdir(volumeRoot, { withFileTypes: true }));
        protectionIndex.ensureFresh();
        const creators = creatorEntries
          .filter((entry) => {
            if (!entry.isDirectory()) return false;
            const relativePath = normalizePath(entry.name);
            const occKey = normalizeCreatorFolderOccupationKey(relativePath);
            if (skipOnThisVolumeDiskKeys.has(occKey)) {
              return false;
            }
            return (
              (!scopedCreatorNames || scopedCreatorNames.has(relativePath.toLocaleLowerCase())) &&
              !isHiddenPath(relativePath) &&
              !this.isManagedGalleryPath(relativePath, volumeId, protectionIndex) &&
              !matchesExcludedFolder(relativePath, excludedFolderRules)
            );
          })
          .sort((a, b) => compareNaturalFilename(a.name, b.name));

        for (const creator of creators) {
          await operation?.checkpoint();
          protectionIndex.ensureFresh();
          const sourceFolder = {
            absolutePath: path.join(volumeRoot, creator.name),
            relativePath: normalizePath(creator.name)
          };
          if (this.isManagedGalleryPath(sourceFolder.relativePath, volumeId, protectionIndex)) {
            continue;
          }
          if (!creator.isSymbolicLink()) {
            survivingTopLevelAnchorNames.push(creator.name);
          }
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
          if (creatorScan.preservedFolderIds && creatorScan.preservedFolderIds.length > 0) {
            const folderPathById = new Map(existingFolders.map((folder) => [folder.id, folder.folder_path]));
            for (const preservedId of creatorScan.preservedFolderIds) {
              discoveredFolderIds.add(preservedId);
              const preservedPath = folderPathById.get(preservedId);
              if (preservedPath) {
                activeFolderPaths.add(normalizePath(preservedPath));
              }
            }
          }
          if (creatorScan.fullyStagedMovedSourceFolderIds) {
            for (const sourceFolderId of creatorScan.fullyStagedMovedSourceFolderIds) {
              fullyStagedMovedSourceFolderIds.add(sourceFolderId);
            }
          }
          if (creatorScan.deferredMoveDestinationFolderPaths) {
            for (const destPath of creatorScan.deferredMoveDestinationFolderPaths) {
              deferredMoveDestinationFolderPaths.add(normalizePath(destPath));
            }
          }
          pendingDeferredCrossWorkMoveNewFiles += creatorScan.deferredCrossWorkMoveNewFiles ?? 0;
          pendingDeferredCrossWorkMoveUpdatedFiles += creatorScan.deferredCrossWorkMoveUpdatedFiles ?? 0;
          for (const workResult of creatorScan.results) {
            if (workResult.folder) discoveredFolderIds.add(workResult.folder.id);
            applyScanResult(workResult);
          }

          this.setProgress({ processedFolders: this.progress.processedFolders + 1 });
          this.logProgress('folder');
        }
      } else {
        const carouselDiscovery: CarouselDiscovery = { posts: [], scopes: [] };
        await this.walkMediaSourceFolders(volumeRoot, async (sourceFolder) => {
          const topSegment = sourceFolder.relativePath.split('/')[0];
          if (topSegment && !survivingTopLevelAnchorNames.includes(topSegment)) {
            survivingTopLevelAnchorNames.push(topSegment);
          }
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
        }, null, treatStoriesAsFolders, treatCarouselsAsFolders, excludedFolderRules, volumeId, skipOnThisVolumeDiskKeys, protectionIndex);

        await this.reconcileCarouselPosts(carouselDiscovery, deferredAbsences, volumeRoot);
      }

      await operation?.checkpoint();

      if (!scopedCreatorNames) {
        for (const folder of existingFolders) {
          if (discoveredFolderIds.has(folder.id)) continue;
          if (fullyStagedMovedSourceFolderIds.has(folder.id)) {
            // Every active image in this source work folder is staged in deferredTopologyCommits;
            // withhold from missingFolderIds so R6 doesn't falsely count moved media as missing,
            // while leaving its path out of activeFolderPaths so scan state cleans up on commit.
            continue;
          }
          const occKey = normalizeCreatorFolderOccupationKey(folder.folder_path);
          if (crossVolumePreflight.protectedOccupationKeys.has(occKey)) {
            // Rebind-protected creator folder (Scenario B/C): exempt from soft-delete and scan-state pruning.
            activeFolderPaths.add(normalizePath(folder.folder_path));
            continue;
          }
          deferredAbsences.missingFolderIds.push(folder.id);
          deferredAbsences.missingFolderPaths.push(normalizePath(folder.folder_path));
        }
        deferredAbsences.deleteMissingScanStateActivePaths = [...activeFolderPaths];
      }

      const postScanPreflight = libraryIdentityService.preflight({
        database: db,
        galleryRoot: volumeRoot,
        volumeId,
        volumeUuid,
        isPrimary,
        storedVolumeMeta
      });
      // R2-02: Re-check live sibling volume availability before evaluating R4 so a mid-scan
      // disconnect of Volume B immediately tightens R4 threshold from 5 down to 1.
      let liveMultiVolumeHasNonOnline = multiVolumeHasNonOnline;
      if (isMultiVolume && !liveMultiVolumeHasNonOnline) {
        const liveProbe = volumeRegistryService.probeSnapshot(db, {
          fullIdentityPreflight: false,
          requireVerifiedIdentity: true,
          readOnlyProbe: true
        });
        liveMultiVolumeHasNonOnline = liveProbe.volumes.some(
          (entry) => entry.volume.id !== volumeId && entry.volume.is_enabled === 1 && !entry.online
        );
      }
      const effectiveSingleCreatorWipeWorkThreshold = liveMultiVolumeHasNonOnline ? 1 : singleCreatorWipeWorkThreshold;
      const volumeIoErrors = Math.max(0, errors.operationalErrorCount - errorsStart);
      const resolvedAbsences = resolveDeferredAbsences(
        db,
        deferredAbsences,
        coverageBaseline,
        excludedFolderRules,
        {
          volumeId: isMultiVolume ? volumeId : undefined,
          singleCreatorWipeWorkThreshold: effectiveSingleCreatorWipeWorkThreshold
        }
      );
      const hasUnexplainedAbsences =
        resolvedAbsences.unexplainedMissingCreators.length > 0
        || resolvedAbsences.unexplainedMissingWorks.length > 0
        || resolvedAbsences.unexplainedMissingImages.length > 0;
      const unresolvedRecoveryBlocksAbsences = Boolean(
        recoveryReport?.hasUnresolvedFailures && hasUnexplainedAbsences
      );
      const gateResult = unresolvedRecoveryBlocksAbsences
        ? {
            allowAbsenceCommit: false,
            discoveryTrusted: false,
            safetyGuard: {
              blocked: true,
              code: 'DISCOVERY_IO_ERROR' as ScanSafetyGuardReasonCode,
              rule: 'R5' as const,
              message: `Pending 2PC deletion recovery on volume "${volume.volume.display_name}" remains unresolved (${recoveryReport!.failureMessages.slice(0, 3).join('; ') || 'recovery pending'}) while indexed media appears absent; all deferred soft-deletes, Post retirements, and folder-state commits were withheld.`,
              identityState: postScanPreflight.state,
              canConfirm: false,
              missingDigest: null,
              missingDigestExpiresAt: null,
              partialWriteWithoutAbsenceCommit: localSummary.new_files > 0 || localSummary.updated_files > 0,
              ...(isMultiVolume ? { volumeId, volumeUuid } : {}),
              metrics: {
                indexedActiveCreators: coverageBaseline.indexedActiveCreators,
                discoveredActiveCreators: Math.max(
                  0,
                  coverageBaseline.indexedActiveCreators - resolvedAbsences.unexplainedMissingCreators.length
                ),
                unexplainedMissingCreators: resolvedAbsences.unexplainedMissingCreators.length,
                indexedActiveWorks: coverageBaseline.indexedActiveWorks,
                unexplainedMissingWorks: resolvedAbsences.unexplainedMissingWorks.length,
                indexedActiveImages: coverageBaseline.indexedActiveImages,
                unexplainedMissingImages: resolvedAbsences.unexplainedMissingImages.length,
                wipedCreators: resolvedAbsences.wipedCreators,
                ioErrorCount: Math.max(1, volumeIoErrors)
              }
            }
          }
        : evaluateScanSafetyGate({
            scope: scanScopeKey,
            isWorkScoped: workScoped,
            isCreatorScoped: Boolean(scopedCreatorNames && !workScoped),
            cosGalleryMode: appConfig.cosGalleryMode,
            excludedRules: excludedFolderRules,
            preScanPreflight: identityPreflight,
            postScanPreflight,
            baseline: coverageBaseline,
            getConfirmationIndexGeneration: () =>
              computeIndexGeneration(db, isMultiVolume ? volumeId : undefined),
            resolvedAbsences,
            ioErrorCount: volumeIoErrors,
            partialWriteOccurred: localSummary.new_files > 0 || localSummary.updated_files > 0,
            confirmMissingDigest: contextOptions.confirmMissingDigest,
            confirmTtlMs: contextOptions.confirmTtlMs,
            ...(isMultiVolume ? { volumeId, volumeUuid } : {}),
            singleCreatorWipeWorkThreshold: effectiveSingleCreatorWipeWorkThreshold,
            multiVolumeOfflineHint: liveMultiVolumeHasNonOnline
          });

      localSummary.identityState = postScanPreflight.state;
      metrics.discoveryDurationMs = elapsedMilliseconds(discoveryStartedAt);
      metrics.derivativeJobsQueued = derivativeJobs.size;

      log.table(`Discovery complete (${volume.volume.slug})`, [
        ['Folders', discoveredSourceFolders],
        ['Files', localSummary.scanned_files],
        ['New', localSummary.new_files],
        ['Updated', localSummary.updated_files],
        ['Removed', localSummary.removed_files],
        ['Shortcuts', metrics.folderShortcutHits],
        ['Queued derivatives', metrics.derivativeJobsQueued],
        ['Duration', formatDuration(metrics.discoveryDurationMs)]
      ]);

      if (gateResult.safetyGuard?.blocked) {
        localSummary.safetyGuard = gateResult.safetyGuard;
        localSummary.discoveryTrusted = false;
        localSummary.status = 'failed';
        localSummary.error_text = `[SAFETY_GUARD:${gateResult.safetyGuard.code}] ${gateResult.safetyGuard.message}`;
        log.error(
          joinLogParts([
            `Scan safety gate blocked absence commit (${reason})`,
            formatStep('volume', volume.volume.slug),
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

        // Seal cancellation before committing any deferred removals or folder scan states for this volume.
        await operation?.sealControls();

        let commitPreflight = postScanPreflight;
        let postDerivativeBlocked = false;
        if (derivativeJobs.size > 0) {
          const postDerivativeCheck = this.verifyCommitVolumeIdentity(
            volume,
            volumeRoot,
            postScanPreflight,
            coverageBaseline,
            resolvedAbsences,
            localSummary,
            errors,
            'after derivative generation',
            survivingTopLevelAnchorNames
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
              excludedFolderRules,
              volumeRoot,
              volumeId,
              protectionIndex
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
                localSummary.safetyGuard = {
                  blocked: true,
                  code: 'DISCOVERY_IO_ERROR',
                  rule: 'R5',
                  message,
                  identityState: commitPreflight.state,
                  canConfirm: false,
                  missingDigest: null,
                  missingDigestExpiresAt: null,
                  partialWriteWithoutAbsenceCommit: localSummary.new_files > 0 || localSummary.updated_files > 0,
                  ...(isMultiVolume ? { volumeId, volumeUuid } : {}),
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
                localSummary.discoveryTrusted = false;
                localSummary.status = 'failed';
                localSummary.error_text = `[SAFETY_GUARD:DISCOVERY_IO_ERROR] ${message}`;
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
                localSummary.discoveryTrusted = false;
                if (localSummary.status !== 'failed' && localSummary.status !== 'cancelled') {
                  localSummary.status = 'completed_with_errors';
                }
              }
            } else {
              // Final synchronous zero-await per-volume identity gate immediately before SQLite commit (RFC §2.4).
              const preCommitIdentity = this.verifyCommitVolumeIdentity(
                volume,
                volumeRoot,
                postScanPreflight,
                coverageBaseline,
                resolvedAbsences,
                localSummary,
                errors,
                'immediately before absence commit',
                survivingTopLevelAnchorNames
              );
              commitPreflight = preCommitIdentity.preflight;
              if (preCommitIdentity.blocked) {
                missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
                this.invalidateDriftedScanStates(deferredAbsences);
              } else {
                // Final synchronous zero-await cross-volume occupancy & sibling-disconnect check (R2-02).
                const crossVolumeCommitCheck = this.verifyPreCommitCrossVolumeState({
                  volume,
                  isMultiVolume,
                  excludedFolderRules,
                  effectiveSingleCreatorWipeWorkThreshold,
                  commitPreflight,
                  coverageBaseline,
                  resolvedAbsences,
                  summary: localSummary,
                  errors
                });
                if (crossVolumeCommitCheck.blocked) {
                  missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
                  this.invalidateDriftedScanStates(deferredAbsences);
                } else if (crossVolumeCommitCheck.drifted) {
                  absenceDriftDetected = true;
                  missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
                  this.invalidateDriftedScanStates(deferredAbsences);
                  const warningMessage = crossVolumeCommitCheck.warningMessage
                    ?? 'Deferred absence commit withheld because a missing creator moved to another online storage volume before commit.';
                  await warnings.add(warningMessage);
                  absenceDriftMessage = warningMessage;
                  localSummary.discoveryTrusted = false;
                  if (localSummary.status !== 'failed' && localSummary.status !== 'cancelled') {
                    localSummary.status = 'completed_with_errors';
                  }
                } else {
                  const committed = this.commitDeferredAbsences(deferredAbsences, volumeId);
                  localSummary.new_files += pendingDeferredCrossWorkMoveNewFiles;
                  localSummary.updated_files += pendingDeferredCrossWorkMoveUpdatedFiles;
                  localSummary.removed_files += committed.removedFiles;
                  metrics.removedFolderStateRows = committed.removedFolderStateRows;
                  absenceGatePassed = true;
                  if (!workScoped) postRepository.syncRepresentativePlaces();
                }
              }
            }
          } else {
            const preStateIdentity = this.verifyCommitVolumeIdentity(
              volume,
              volumeRoot,
              postScanPreflight,
              coverageBaseline,
              resolvedAbsences,
              localSummary,
              errors,
              'before scan-state commit',
              survivingTopLevelAnchorNames
            );
            commitPreflight = preStateIdentity.preflight;
            if (preStateIdentity.blocked) {
              missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
              this.invalidateDriftedScanStates(deferredAbsences);
            } else {
              this.commitDeferredScanStatesOnly(deferredAbsences, volumeId, deferredMoveDestinationFolderPaths);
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
        && localSummary.status !== 'failed'
        && localSummary.status !== 'cancelled'
        && !localSummary.safetyGuard?.blocked
      ) {
        if (isPrimary) {
          appSettingsRepository.setMany([
            {
              key: LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
              value: normalizePath(volumeRoot)
            },
            {
              key: CAROUSELS_APPLIED_MODE_SETTING_KEY,
              value: serializeTreatCarouselsAsFoldersSetting(treatCarouselsAsFolders)
            }
          ]);
        }
        libraryIdentityService.refreshVolumeIdentityAfterScan(db, {
          volumeId,
          volumeRoot,
          isPrimary,
          preservedIdentity: contextOptions.preservedLibraryIdentity ?? null
        });
      }

      const volDiscoveryTrusted =
        absenceGatePassed
        && !absenceDriftDetected
        && localSummary.status === 'completed'
        && errors.operationalErrorCount === errorsStart
        && !localSummary.safetyGuard?.blocked;

      return {
        volumeSummary: {
          volumeId,
          volumeUuid,
          slug: volume.volume.slug,
          displayName: volume.volume.display_name,
          status:
            localSummary.status === 'failed'
              ? 'failed'
              : localSummary.status === 'cancelled'
                ? 'cancelled'
                : localSummary.status === 'completed_with_errors' || errors.operationalErrorCount > errorsStart
                  ? 'completed_with_errors'
                  : 'completed',
          discoveryTrusted: volDiscoveryTrusted,
          scannedFiles: localSummary.scanned_files,
          newFiles: localSummary.new_files,
          updatedFiles: localSummary.updated_files,
          removedFiles: localSummary.removed_files,
          identityState: localSummary.identityState,
          reasonCode: localSummary.safetyGuard?.code ?? null,
          message: localSummary.error_text ?? absenceDriftMessage ?? null,
          safetyGuard: localSummary.safetyGuard ?? null
        },
        absenceGatePassed,
        absenceDriftDetected,
        absenceDriftMessage,
        verifiedAnchorFingerprint: postScanPreflight.anchorFingerprint,
        verifiedTopLevelDirNames: postScanPreflight.actualTopLevelDirNames,
        verifiedWorkRelativePaths: appConfig.cosGalleryMode ? verifiedWorkRelativePaths : undefined,
        derivativeSummary
      };
    } catch (error) {
      if (error instanceof ScanCancelledError || operation?.isCancelling) {
        missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
        throw error instanceof ScanCancelledError ? error : new ScanCancelledError();
      }
      if (!(error instanceof MediaContentError) && !(error instanceof MediaContentReviewStop)) {
        errors.markOperationalFailure();
      }
      const rawErrorMessage = error instanceof Error ? error.message : String(error);
      const baseErrorMessage = sanitizeHostPathsInMessage(rawErrorMessage, {
        knownRoots: [volumeRoot, appConfig.galleryRoot],
        knownRootPlaceholder: '<storage-root>'
      });
      const pendingAtAbort = resolveDeferredAbsences(
        db,
        deferredAbsences,
        coverageBaseline,
        excludedFolderRules,
        {
          volumeId: isMultiVolume ? volumeId : undefined,
          singleCreatorWipeWorkThreshold
        }
      );
      if (
        !(error instanceof MediaContentError)
        && !(error instanceof MediaContentReviewStop)
        && !(error instanceof CreatorWorkPostTopologyError)
        && !(error instanceof CarouselReconciliationError)
        && pendingAtAbort.hasPendingAbsences
      ) {
        const postAbortPreflight = libraryIdentityService.preflight({
          database: db,
          galleryRoot: volumeRoot,
          volumeId,
          volumeUuid,
          isPrimary,
          storedVolumeMeta
        });
        const discoveredActiveCreators = Math.max(
          0,
          coverageBaseline.indexedActiveCreators - pendingAtAbort.unexplainedMissingCreators.length
        );
        localSummary.safetyGuard = {
          blocked: true,
          code: 'DISCOVERY_IO_ERROR',
          rule: 'R5',
          message: `Scan aborted due to I/O or discovery failure (${baseErrorMessage}); all deferred soft-deletes, Post retirements, and folder-state cleanups were withheld.`,
          identityState: postAbortPreflight.state,
          canConfirm: false,
          missingDigest: null,
          missingDigestExpiresAt: null,
          partialWriteWithoutAbsenceCommit: localSummary.new_files > 0 || localSummary.updated_files > 0,
          ...(isMultiVolume ? { volumeId, volumeUuid } : {}),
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
        localSummary.error_text = `[SAFETY_GUARD:DISCOVERY_IO_ERROR] ${localSummary.safetyGuard.message}`;
      } else {
        localSummary.error_text = baseErrorMessage;
      }
      log.error(`Full scan failed on volume ${volume.volume.slug}`, localSummary.error_text);
      return {
        volumeSummary: {
          volumeId,
          volumeUuid,
          slug: volume.volume.slug,
          displayName: volume.volume.display_name,
          status: 'failed',
          discoveryTrusted: false,
          scannedFiles: localSummary.scanned_files,
          newFiles: localSummary.new_files,
          updatedFiles: localSummary.updated_files,
          removedFiles: localSummary.removed_files,
          identityState: localSummary.identityState,
          reasonCode: localSummary.safetyGuard?.code ?? null,
          message: localSummary.error_text,
          safetyGuard: localSummary.safetyGuard ?? null
        },
        absenceGatePassed: false,
        absenceDriftDetected: false,
        absenceDriftMessage: null,
        verifiedAnchorFingerprint: null,
        verifiedTopLevelDirNames: [],
        derivativeSummary
      };
    }
  }

  private async performFullScan(
    reason: string,
    options: FullScanOptions,
    contextOptions: FullScanContextOptions = {}
  ): Promise<ScanSummary> {
    assertStoragePersistentWritable(storageService, 'full library scan');
    const db = databaseManager.connection;
    const scanStartedAt = performance.now();
    const { snapshot, volumes, isMultiVolume, hasNonOnlineVolume } = this.resolveVolumeTargetList();

    // If an explicit volumeId was requested, enforce strict fail-closed availability BEFORE creating a run.
    if (contextOptions.volumeId !== undefined) {
      const targetInfo = volumes.find((entry) => entry.volume.id === contextOptions.volumeId);
      if (!targetInfo) {
        throw new VolumeAvailabilityError({
          status: 404,
          code: 'VOLUME_NOT_FOUND',
          message: `Storage volume #${contextOptions.volumeId} was not found.`,
          volumeId: contextOptions.volumeId,
          volumeName: `Volume #${contextOptions.volumeId}`,
          volumeStatus: 'offline_preserved'
        });
      }
      if (!targetInfo.online) {
        throw buildVolumeAvailabilityError(targetInfo);
      }
    }

    const runId = scanRunRepository.start({
      volumeId: contextOptions.volumeId ?? (isMultiVolume ? null : PRIMARY_VOLUME_ID)
    });
    const summary = createEmptySummary();
    summary.runId = runId;
    summary.volumeId = contextOptions.volumeId ?? (isMultiVolume ? null : PRIMARY_VOLUME_ID);
    const errors = new ScanErrorCollector(runId, reason);
    const warnings = new ScanErrorCollector(runId, reason, 'warning');
    const avifMetadataRepairPending = this.isAvifMetadataRepairPending();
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

    const storageState = storageService.refreshAvailability();
    if (!storageState.libraryAvailable) {
      missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
      return this.finishUnavailableRun(runId, reason, storageState);
    }

    // Single-volume backward compatibility: preserve exact pre-existing preflight blocking & relocation handling.
    if (!isMultiVolume && contextOptions.volumeId === undefined) {
      const normalizedStoredGalleryRoot = (() => {
        const raw = appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
        return raw ? normalizePath(raw) : null;
      })();
      const singlePreflight = libraryIdentityService.preflight();
      if (
        singlePreflight.blocking
        && !(contextOptions.isLibraryRebuild && singlePreflight.state === 'relocation_required')
      ) {
        missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
        if (singlePreflight.state === 'relocation_required' && !this.isLibraryRebuildRequired() && normalizedStoredGalleryRoot) {
          this.markLibraryRebuildRequired(normalizedStoredGalleryRoot);
        }
        return this.finishIdentityBlockedRun(runId, reason, singlePreflight);
      }
      summary.identityState = singlePreflight.state;
    }

    // Phase 0: Cross-volume duplicate creator & rebind candidate preflight (RFC §5.3).
    const crossVolumePreflight = detectCrossVolumeCreatorConflicts({
      database: db,
      volumes,
      excludedFolderRules
    });

    // Determine target volumes for this scan run.
    let targetVolumes: VolumeRuntimeInfo[];
    if (contextOptions.volumeId !== undefined) {
      targetVolumes = volumes.filter((entry) => entry.volume.id === contextOptions.volumeId);
    } else if (scopedCreatorNames && isMultiVolume) {
      const targetVolIds = new Set<number>();
      for (const creatorLower of scopedCreatorNames) {
        const occKey = normalizeCreatorFolderOccupationKey(creatorLower);
        const folderRow = tableHasColumn(db, 'folders', 'volume_id')
          ? (db
              .prepare("SELECT volume_id FROM folders WHERE role = 'normal' AND LOWER(folder_path) = ? LIMIT 1")
              .get(creatorLower) as { volume_id: number | null } | undefined)
          : undefined;
        if (folderRow?.volume_id) {
          const ownerInfo = volumes.find((v) => v.volume.id === folderRow.volume_id);
          if (ownerInfo && !ownerInfo.online) {
            summary.status = 'skipped_unavailable';
            summary.discoveryTrusted = false;
            summary.error_text = ownerInfo.sanitizedReason ?? 'Target storage volume is offline.';
            this.finishRun(runId, summary);
            this.finishProgress();
            throw buildVolumeAvailabilityError(ownerInfo);
          }
          targetVolIds.add(folderRow.volume_id);
          continue;
        }
        for (const [volId, diskMap] of crossVolumePreflight.diskTopLevelByVolumeId.entries()) {
          if (diskMap.has(occKey)) {
            targetVolIds.add(volId);
          }
        }
      }
      targetVolumes = targetVolIds.size > 0
        ? volumes.filter((entry) => targetVolIds.has(entry.volume.id))
        : volumes.filter((entry) => entry.volume.is_enabled === 1);
    } else {
      targetVolumes = volumes.filter((entry) => entry.volume.is_enabled === 1);
    }

    const targetVolumeIdSet = new Set(targetVolumes.map((entry) => entry.volume.id));
    const relevantDuplicateConflicts = crossVolumePreflight.duplicateConflicts.filter((entry) => {
      const touchesTarget = entry.targetVolumeIds.some((id) => targetVolumeIdSet.has(id));
      if (!touchesTarget) return false;
      if (scopedCreatorNames) {
        return [...scopedCreatorNames].some(
          (name) => normalizeCreatorFolderOccupationKey(name) === entry.occupationKey
        );
      }
      return true;
    });

    if (relevantDuplicateConflicts.length > 0) {
      missingDigestRegistry.invalidate(contextOptions.confirmMissingDigest);
      const duplicateError = new CrossVolumeDuplicateCreatorError(relevantDuplicateConflicts);
      summary.status = 'failed';
      summary.discoveryTrusted = false;
      summary.error_text = `[CROSS_VOLUME_DUPLICATE_CREATOR] ${duplicateError.message}`;
      summary.volumeSummaries = targetVolumes.map((entry) => ({
        volumeId: entry.volume.id,
        volumeUuid: entry.volume.volume_uuid,
        slug: entry.volume.slug,
        displayName: entry.volume.display_name,
        status: 'blocked',
        discoveryTrusted: false,
        scannedFiles: 0,
        newFiles: 0,
        updatedFiles: 0,
        removedFiles: 0,
        identityState: entry.identityState,
        reasonCode: 'CROSS_VOLUME_DUPLICATE_CREATOR',
        message: duplicateError.message
      }));
      summary.rebindCandidates = crossVolumePreflight.rebindCandidates;
      summary.volumeSummaryJson = JSON.stringify({
        volumes: summary.volumeSummaries,
        conflicts: relevantDuplicateConflicts,
        rebindCandidates: crossVolumePreflight.rebindCandidates
      });
      this.finishRun(runId, summary);
      this.finishProgress();
      throw duplicateError;
    }

    for (const candidate of crossVolumePreflight.rebindCandidates) {
      if (
        candidate.targetVolumeIds.some((id) => targetVolumeIdSet.has(id))
        || (candidate.ownerVolumeId !== null && targetVolumeIdSet.has(candidate.ownerVolumeId))
      ) {
        await warnings.add(`[${candidate.kind}] ${candidate.message}`);
      }
    }
    for (const enumFailure of crossVolumePreflight.enumerationFailures) {
      await warnings.add(`[PHASE0_ENUMERATION_IO_ERROR] ${enumFailure.message}`);
    }
    const effectiveHasNonOnlineVolume = hasNonOnlineVolume || crossVolumePreflight.enumerationFailures.length > 0;
    const mergeCrossVolumeConflictEntry = (
      map: Map<string, CrossVolumeCreatorConflictEntry>,
      entry: CrossVolumeCreatorConflictEntry
    ): boolean => {
      const key = `${entry.kind}:${entry.occupationKey}`;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          ...entry,
          targetVolumeIds: [...entry.targetVolumeIds],
          targetVolumeSlugs: [...entry.targetVolumeSlugs],
          targetVolumeDisplayNames: [...entry.targetVolumeDisplayNames]
        });
        return true;
      }
      let addedAnyTarget = false;
      for (let i = 0; i < entry.targetVolumeIds.length; i += 1) {
        const targetVolId = entry.targetVolumeIds[i]!;
        if (!existing.targetVolumeIds.includes(targetVolId)) {
          existing.targetVolumeIds.push(targetVolId);
          existing.targetVolumeSlugs.push(entry.targetVolumeSlugs[i] ?? '');
          existing.targetVolumeDisplayNames.push(entry.targetVolumeDisplayNames[i] ?? '');
          addedAnyTarget = true;
        }
      }
      return addedAnyTarget;
    };
    const accumulatedRebindCandidates = new Map<string, CrossVolumeCreatorConflictEntry>();
    for (const entry of crossVolumePreflight.rebindCandidates) {
      mergeCrossVolumeConflictEntry(accumulatedRebindCandidates, entry);
    }
    const accumulatedUnreadableSourceConflicts = new Map<string, CrossVolumeCreatorConflictEntry>();
    for (const conflict of crossVolumePreflight.conflicts) {
      if (conflict.kind === 'CROSS_VOLUME_SOURCE_UNREADABLE') {
        mergeCrossVolumeConflictEntry(accumulatedUnreadableSourceConflicts, conflict);
      }
    }
    const enumerationFailureVolumeIds = new Set<number>(
      crossVolumePreflight.enumerationFailures.map((entry) => entry.volumeId)
    );

    this.beginProgress(reason, runId);
    const volumeSummaries: VolumeScanExecutionSummary[] = [];
    const completedOnlineVolumeIds: number[] = [];
    const verifiedAnchorFingerprintByVolumeId: Record<number, string | null> = {};
    const verifiedTopLevelDirNamesByVolumeId: Record<number, string[]> = {};
    const verifiedWorkRelativePathsByVolumeId: Record<number, string[]> = {};
    let totalGeneratedThumbnails = 0;
    let totalGeneratedPreviews = 0;
    let anyAbsenceDrift = false;
    const absenceDriftMessages: string[] = [];
    let allAttemptedOnlineSucceeded = true;
    let anyOnlineAttempted = false;

    try {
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

      // Global slug set prevents cross-volume slug collisions on UNIQUE folders.slug.
      const usedSlugs = new Set(folderRepository.getAll().map((folder) => folder.slug));

      for (let volIndex = 0; volIndex < targetVolumes.length; volIndex += 1) {
        let volInfo = targetVolumes[volIndex]!;
        let activeCrossVolumePreflight = crossVolumePreflight;
        let activeMultiVolumeHasNonOnline = effectiveHasNonOnlineVolume;
        await operation?.checkpoint();

        // R2-02: Refresh cross-volume occupancy & live volume state before scanning subsequent volumes
        // so mid-scan moves (A -> B) or mid-scan unplugs never leave Volume B with stale Phase-0 data.
        if (isMultiVolume && volIndex > 0) {
          const refreshedTargetList = this.resolveVolumeTargetList();
          const refreshedVolInfo = refreshedTargetList.volumes.find((entry) => entry.volume.id === volInfo.volume.id);
          if (refreshedVolInfo) {
            volInfo = refreshedVolInfo;
          }
          activeCrossVolumePreflight = detectCrossVolumeCreatorConflicts({
            database: db,
            volumes: refreshedTargetList.volumes,
            excludedFolderRules
          });
          activeMultiVolumeHasNonOnline =
            effectiveHasNonOnlineVolume
            || refreshedTargetList.hasNonOnlineVolume
            || activeCrossVolumePreflight.enumerationFailures.length > 0;
          for (const enumFailure of activeCrossVolumePreflight.enumerationFailures) {
            enumerationFailureVolumeIds.add(enumFailure.volumeId);
          }
          for (const candidate of activeCrossVolumePreflight.rebindCandidates) {
            if (mergeCrossVolumeConflictEntry(accumulatedRebindCandidates, candidate)) {
              await warnings.add(`[${candidate.kind}] ${candidate.message}`);
            }
          }
          for (const conflict of activeCrossVolumePreflight.conflicts) {
            if (
              conflict.kind === 'CROSS_VOLUME_SOURCE_UNREADABLE'
              && mergeCrossVolumeConflictEntry(accumulatedUnreadableSourceConflicts, conflict)
            ) {
              await warnings.add(`[${conflict.kind}] ${conflict.message}`);
            }
          }
          const midScanDupesForVolume = activeCrossVolumePreflight.duplicateConflicts.filter((entry) =>
            entry.targetVolumeIds.includes(volInfo.volume.id)
          );
          if (midScanDupesForVolume.length > 0) {
            const dupeErr = new CrossVolumeDuplicateCreatorError(midScanDupesForVolume);
            volumeSummaries.push({
              volumeId: volInfo.volume.id,
              volumeUuid: volInfo.volume.volume_uuid,
              slug: volInfo.volume.slug,
              displayName: volInfo.volume.display_name,
              status: 'blocked',
              discoveryTrusted: false,
              scannedFiles: 0,
              newFiles: 0,
              updatedFiles: 0,
              removedFiles: 0,
              identityState: volInfo.identityState,
              reasonCode: 'CROSS_VOLUME_DUPLICATE_CREATOR',
              message: dupeErr.message
            });
            summary.status = 'failed';
            summary.error_text = summary.error_text
              ? `${summary.error_text}\n[CROSS_VOLUME_DUPLICATE_CREATOR] ${dupeErr.message}`
              : `[CROSS_VOLUME_DUPLICATE_CREATOR] ${dupeErr.message}`;
            allAttemptedOnlineSucceeded = false;
            continue;
          }
        }

        const phase0EnumFailure = activeCrossVolumePreflight.enumerationFailures.find(
          (entry) => entry.volumeId === volInfo.volume.id
        );
        if (phase0EnumFailure) {
          // R2-05: Fail-closed when Phase-0 enumeration failed with I/O or permission error on this volume.
          const message = `${phase0EnumFailure.message}; scan of this volume was aborted fail-closed (R5).`;
          const enumSafetyGuard: ScanSafetyGuardReport = {
            blocked: true,
            code: 'DISCOVERY_IO_ERROR',
            rule: 'R5',
            message,
            identityState: volInfo.identityState,
            canConfirm: false,
            missingDigest: null,
            missingDigestExpiresAt: null,
            partialWriteWithoutAbsenceCommit: false,
            volumeId: volInfo.volume.id,
            volumeUuid: volInfo.volume.volume_uuid,
            metrics: {
              indexedActiveCreators: 0,
              discoveredActiveCreators: 0,
              unexplainedMissingCreators: 0,
              indexedActiveWorks: 0,
              unexplainedMissingWorks: 0,
              wipedCreators: [],
              ioErrorCount: 1
            }
          };
          volumeSummaries.push({
            volumeId: volInfo.volume.id,
            volumeUuid: volInfo.volume.volume_uuid,
            slug: volInfo.volume.slug,
            displayName: volInfo.volume.display_name,
            status: 'failed',
            discoveryTrusted: false,
            scannedFiles: 0,
            newFiles: 0,
            updatedFiles: 0,
            removedFiles: 0,
            identityState: volInfo.identityState,
            reasonCode: 'DISCOVERY_IO_ERROR',
            message: `[SAFETY_GUARD:DISCOVERY_IO_ERROR] ${message}`,
            safetyGuard: enumSafetyGuard
          });
          summary.safetyGuard ??= enumSafetyGuard;
          summary.status = 'failed';
          summary.error_text = summary.error_text
            ? `${summary.error_text}\n[SAFETY_GUARD:DISCOVERY_IO_ERROR] ${message}`
            : `[SAFETY_GUARD:DISCOVERY_IO_ERROR] ${message}`;
          allAttemptedOnlineSucceeded = false;
          continue;
        }

        if (!volInfo.online) {
          if (volInfo.offlinePreserved) {
            volumeSummaries.push({
              volumeId: volInfo.volume.id,
              volumeUuid: volInfo.volume.volume_uuid,
              slug: volInfo.volume.slug,
              displayName: volInfo.volume.display_name,
              status: 'skipped_offline_preserved',
              discoveryTrusted: true,
              scannedFiles: 0,
              newFiles: 0,
              updatedFiles: 0,
              removedFiles: 0,
              identityState: volInfo.identityState,
              reasonCode: 'VOLUME_OFFLINE',
              message: volInfo.sanitizedReason
            });
            log.info(
              joinLogParts([
                `Skipped offline volume during scan (${reason})`,
                formatStep('volume', volInfo.volume.slug),
                formatStep('state', volInfo.state)
              ])
            );
            continue;
          }

          volumeSummaries.push({
            volumeId: volInfo.volume.id,
            volumeUuid: volInfo.volume.volume_uuid,
            slug: volInfo.volume.slug,
            displayName: volInfo.volume.display_name,
            status: 'blocked',
            discoveryTrusted: false,
            scannedFiles: 0,
            newFiles: 0,
            updatedFiles: 0,
            removedFiles: 0,
            identityState: volInfo.identityState,
            reasonCode: volInfo.identityState === 'topology_invalid' ? 'STORAGE_TOPOLOGY_INVALID' : 'VOLUME_IDENTITY_BLOCKED',
            message: volInfo.sanitizedReason
          });
          await warnings.add(
            `Volume "${volInfo.volume.display_name}" was skipped because it is blocked (${volInfo.state}): ${volInfo.sanitizedReason ?? 'identity/topology check failed'}`
          );
          continue;
        }

        // Re-open shutdown cancellation (and Wave 5C user cancel for controllable scans) between volumes.
        if (operation) {
          operation.unsealForNextStage();
          if (isControllableFullScan) {
            operation.controllable = true;
          }
          if (shutdownCoordinator.isDraining()) {
            operation.forceCancelForShutdown();
          }
          await operation.checkpoint();
        }

        anyOnlineAttempted = true;
        const volRoot = this.resolveVolumeRootPath(volInfo);
        const volOutcome = await this.performSingleVolumeScan({
          runId,
          reason,
          options,
          contextOptions,
          volume: volInfo,
          volumeRoot: volRoot,
          isMultiVolume,
          multiVolumeHasNonOnline: activeMultiVolumeHasNonOnline,
          crossVolumePreflight: activeCrossVolumePreflight,
          errors,
          warnings,
          excludedFolderRules,
          treatStoriesAsFolders,
          treatCarouselsAsFolders,
          avifMetadataRepairPending,
          migrationComplete: migrationSummary.complete && migrationComplete,
          usedSlugs,
          isControllableFullScan
        });

        volumeSummaries.push(volOutcome.volumeSummary);
        summary.scanned_files += volOutcome.volumeSummary.scannedFiles;
        summary.new_files += volOutcome.volumeSummary.newFiles;
        summary.updated_files += volOutcome.volumeSummary.updatedFiles;
        summary.removed_files += volOutcome.volumeSummary.removedFiles;
        totalGeneratedThumbnails += volOutcome.derivativeSummary.generatedThumbnails;
        totalGeneratedPreviews += volOutcome.derivativeSummary.generatedPreviews;
        if (volOutcome.volumeSummary.identityState) {
          summary.identityState = volOutcome.volumeSummary.identityState;
        }
        if (volOutcome.absenceDriftDetected) {
          anyAbsenceDrift = true;
          if (volOutcome.absenceDriftMessage) {
            absenceDriftMessages.push(volOutcome.absenceDriftMessage);
          }
        }
        if (volOutcome.volumeSummary.safetyGuard?.blocked) {
          summary.safetyGuard ??= volOutcome.volumeSummary.safetyGuard;
          summary.status = volOutcome.volumeSummary.status === 'skipped_offline_preserved' ? 'skipped_unavailable' : 'failed';
          summary.error_text = summary.error_text
            ? `${summary.error_text}\n${volOutcome.volumeSummary.message ?? volOutcome.volumeSummary.safetyGuard.message}`
            : (volOutcome.volumeSummary.message ?? `[SAFETY_GUARD:${volOutcome.volumeSummary.safetyGuard.code}] ${volOutcome.volumeSummary.safetyGuard.message}`);
          allAttemptedOnlineSucceeded = false;
        } else if (volOutcome.volumeSummary.status === 'failed') {
          summary.status = 'failed';
          if (volOutcome.volumeSummary.message) {
            summary.error_text = summary.error_text
              ? `${summary.error_text}\n${volOutcome.volumeSummary.message}`
              : volOutcome.volumeSummary.message;
          }
          allAttemptedOnlineSucceeded = false;
        } else if (!volOutcome.volumeSummary.discoveryTrusted || !volOutcome.absenceGatePassed) {
          allAttemptedOnlineSucceeded = false;
        } else {
          completedOnlineVolumeIds.push(volInfo.volume.id);
          verifiedAnchorFingerprintByVolumeId[volInfo.volume.id] = volOutcome.verifiedAnchorFingerprint;
          verifiedTopLevelDirNamesByVolumeId[volInfo.volume.id] = volOutcome.verifiedTopLevelDirNames;
          if (volOutcome.verifiedWorkRelativePaths !== undefined) {
            verifiedWorkRelativePathsByVolumeId[volInfo.volume.id] = volOutcome.verifiedWorkRelativePaths;
          }
          if (volInfo.volume.is_primary === 1 || !isMultiVolume) {
            summary.verifiedAnchorFingerprint = volOutcome.verifiedAnchorFingerprint;
            summary.verifiedTopLevelDirNames = volOutcome.verifiedTopLevelDirNames;
            summary.verifiedWorkRelativePaths = volOutcome.verifiedWorkRelativePaths;
          }
        }
      }

      if (!anyOnlineAttempted) {
        summary.status = 'skipped_unavailable';
        summary.discoveryTrusted = false;
        summary.error_text = 'No online storage volumes are currently available to scan.';
      } else if (
        !workScoped
        && !scopedCreatorNames
        && completedOnlineVolumeIds.length > 0
        && allAttemptedOnlineSucceeded
        && !anyAbsenceDrift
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
        summary.status = 'failed';
        summary.discoveryTrusted = false;
        summary.error_text = error instanceof Error ? error.message : String(error);
        log.error('Full scan failed', summary.error_text);
      }
    }

    if (operation) {
      operation.controllable = false;
    }
    await this.applyScanErrors(summary, errors);
    await this.applyScanWarnings(summary, warnings);
    if (absenceDriftMessages.length > 0) {
      const combinedDrift = absenceDriftMessages.join('\n');
      if (summary.status !== 'failed' && summary.status !== 'cancelled') {
        summary.status = 'completed_with_errors';
      }
      summary.error_text = summary.error_text
        ? `${summary.error_text}\n${combinedDrift}`.slice(0, MAX_SCAN_ERROR_TEXT_LENGTH)
        : combinedDrift.slice(0, MAX_SCAN_ERROR_TEXT_LENGTH);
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
      && completedOnlineVolumeIds.length > 0
      && allAttemptedOnlineSucceeded
      && !anyAbsenceDrift
      && summary.status === 'completed'
      && !errors.hasErrors
      && avifMetadataRepairPending
      && (!isMultiVolume || !hasNonOnlineVolume)
    ) {
      this.markAvifMetadataRepairComplete();
    }

    if (
      eager
      && completedOnlineVolumeIds.length > 0
      && allAttemptedOnlineSucceeded
      && !anyAbsenceDrift
      && summary.status === 'completed'
      && !errors.hasErrors
      && !summary.safetyGuard?.blocked
      && ((!workScoped && !scopedCreatorNames && (!isMultiVolume || !hasNonOnlineVolume)) || !hadDerivativeRepairPending)
    ) {
      appSettingsRepository.remove(SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY);
    }

    const finalRebindCandidates = [...accumulatedRebindCandidates.values()];
    const finalUnreadableSourceConflicts = [...accumulatedUnreadableSourceConflicts.values()];
    summary.volumeSummaries = volumeSummaries;
    summary.rebindCandidates = finalRebindCandidates;
    if (finalUnreadableSourceConflicts.length > 0) {
      summary.unreadableSourceConflicts = finalUnreadableSourceConflicts;
    }
    if (enumerationFailureVolumeIds.size > 0) {
      summary.enumerationFailureVolumeIds = [...enumerationFailureVolumeIds];
    }
    summary.completedOnlineVolumeIds = completedOnlineVolumeIds;
    summary.verifiedAnchorFingerprintByVolumeId = verifiedAnchorFingerprintByVolumeId;
    summary.verifiedTopLevelDirNamesByVolumeId = verifiedTopLevelDirNamesByVolumeId;
    summary.verifiedWorkRelativePathsByVolumeId = verifiedWorkRelativePathsByVolumeId;
    summary.volumeSummaryJson = JSON.stringify({
      volumes: volumeSummaries,
      ...(finalRebindCandidates.length > 0
        ? { rebindCandidates: finalRebindCandidates }
        : {})
    });

    this.finishRun(runId, summary);
    summary.discoveryTrusted =
      completedOnlineVolumeIds.length > 0
      && allAttemptedOnlineSucceeded
      && !anyAbsenceDrift
      && summary.status === 'completed'
      && !errors.hasErrors
      && !summary.safetyGuard?.blocked;

    log.table(`Finished full scan (${reason})`, [
      ['Status', summary.status],
      ['Files', summary.scanned_files],
      ['New', summary.new_files],
      ['Updated', summary.updated_files],
      ['Removed', summary.removed_files],
      ['Thumbnails', totalGeneratedThumbnails],
      ['Previews', totalGeneratedPreviews],
      ['Duration', formatDuration(elapsedMilliseconds(scanStartedAt))]
    ], summary.status === 'completed' ? 'success' : summary.status === 'completed_with_errors' || summary.status === 'cancelled' ? 'warning' : 'error');
    if (!contextOptions.deferFinishProgress) {
      this.finishProgress();
    }

    return summary;
  }

  private async performIncrementalScan(
    relativePaths: string[],
    reason: string,
    targetVolumeId?: number
  ): Promise<ScanSummary> {
    assertStoragePersistentWritable(storageService, 'incremental library scan');
    const db = databaseManager.connection;
    const { volumes, isMultiVolume, hasNonOnlineVolume } = this.resolveVolumeTargetList();
    const resolvedVolumeId = targetVolumeId ?? PRIMARY_VOLUME_ID;
    const targetVolume = volumes.find((entry) => entry.volume.id === resolvedVolumeId) ?? volumes[0]!;
    if (targetVolumeId !== undefined && !targetVolume.online) {
      throw buildVolumeAvailabilityError(targetVolume);
    }
    const volumeRoot = this.resolveVolumeRootPath(targetVolume);
    const storedVolumeMeta = this.parseVolumeIdentityMeta(targetVolume.volume.identity_meta_json);
    const isPrimary = targetVolume.volume.is_primary === 1;

    const runId = scanRunRepository.start({ volumeId: targetVolume.volume.id });
    const summary = createEmptySummary();
    summary.runId = runId;
    summary.volumeId = targetVolume.volume.id;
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

    const identityPreflight = libraryIdentityService.preflight({
      database: db,
      galleryRoot: volumeRoot,
      volumeId: targetVolume.volume.id,
      volumeUuid: targetVolume.volume.volume_uuid,
      isPrimary,
      storedVolumeMeta
    });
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
        }),
        { volumeId: targetVolumeId }
      );
    }

    const normalizedPaths = [...new Set(relativePaths.map((value) => normalizePath(value)).filter(Boolean))];
    const impactedSourceFolders = new Set<string>();
    const treatStoriesAsFolders = this.shouldTreatStoriesAsFolders();
    const excludedFolderRules = this.getEffectiveExcludedFolderRules();

    const crossVolumePreflight = detectCrossVolumeCreatorConflicts({
      database: db,
      volumes,
      excludedFolderRules
    });
    const phase0EnumFailure = crossVolumePreflight.enumerationFailures.find(
      (entry) => entry.volumeId === targetVolume.volume.id
    );
    if (phase0EnumFailure) {
      const message = `${phase0EnumFailure.message}; incremental scan was aborted fail-closed (R5).`;
      summary.safetyGuard = {
        blocked: true,
        code: 'DISCOVERY_IO_ERROR',
        rule: 'R5',
        message,
        identityState: identityPreflight.state,
        canConfirm: false,
        missingDigest: null,
        missingDigestExpiresAt: null,
        partialWriteWithoutAbsenceCommit: false,
        ...(isMultiVolume ? { volumeId: targetVolume.volume.id, volumeUuid: targetVolume.volume.volume_uuid } : {}),
        metrics: {
          indexedActiveCreators: 0,
          discoveredActiveCreators: 0,
          unexplainedMissingCreators: 0,
          indexedActiveWorks: 0,
          unexplainedMissingWorks: 0,
          wipedCreators: [],
          ioErrorCount: 1
        }
      };
      summary.status = 'failed';
      summary.discoveryTrusted = false;
      summary.error_text = `[SAFETY_GUARD:DISCOVERY_IO_ERROR] ${message}`;
      this.finishRun(runId, summary);
      this.finishProgress();
      return summary;
    }
    const relevantDupes = crossVolumePreflight.duplicateConflicts.filter((c) =>
      c.targetVolumeIds.includes(targetVolume.volume.id)
    );
    if (relevantDupes.length > 0) {
      const dupeErr = new CrossVolumeDuplicateCreatorError(relevantDupes);
      summary.status = 'failed';
      summary.discoveryTrusted = false;
      summary.error_text = `[CROSS_VOLUME_DUPLICATE_CREATOR] ${dupeErr.message}`;
      this.finishRun(runId, summary);
      this.finishProgress();
      throw dupeErr;
    }

    // R2-01 + HIGH-2b: Run prioritized per-volume 2PC recovery before incremental scanning too
    // (deferring read-only archive volumes so zero disk writes occur on read_only_archive).
    const { permanentDeletionService } = await import('./permanent-deletion-service.js');
    const recoveryReport =
      typeof permanentDeletionService.recoverPendingDeletionsForVolumeWhileLocked === 'function'
        ? await permanentDeletionService.recoverPendingDeletionsForVolumeWhileLocked(targetVolume.volume.id, { deferIfReadOnly: true })
        : null;
    if (recoveryReport?.hasUnresolvedRestoreWithMissingOriginals) {
      const detail = recoveryReport.failureMessages.slice(0, 3).join('; ') || 'unresolved pending deletion recovery';
      const message = `Incremental scan blocked on volume "${targetVolume.volume.display_name}" because pending 2PC deletion recovery failed while original media remains displaced in quarantine (${detail}).`;
      summary.safetyGuard = {
        blocked: true,
        code: 'DISCOVERY_IO_ERROR',
        rule: 'R5',
        message,
        identityState: identityPreflight.state,
        canConfirm: false,
        missingDigest: null,
        missingDigestExpiresAt: null,
        partialWriteWithoutAbsenceCommit: false,
        ...(isMultiVolume ? { volumeId: targetVolume.volume.id, volumeUuid: targetVolume.volume.volume_uuid } : {}),
        metrics: {
          indexedActiveCreators: 0,
          discoveredActiveCreators: 0,
          unexplainedMissingCreators: 0,
          indexedActiveWorks: 0,
          unexplainedMissingWorks: 0,
          wipedCreators: [],
          ioErrorCount: Math.max(1, recoveryReport.failureMessages.length)
        }
      };
      summary.status = 'failed';
      summary.discoveryTrusted = false;
      summary.error_text = `[SAFETY_GUARD:DISCOVERY_IO_ERROR] ${message}`;
      this.finishRun(runId, summary);
      this.finishProgress();
      return summary;
    }

    const incrementalProtectionIndex = new VolumeProtectionIndex(db, targetVolume.volume.id);
    incrementalProtectionIndex.ensureFresh();

    for (const relativePath of normalizedPaths) {
      if (isHiddenPath(relativePath)) {
        continue;
      }

      if (this.isManagedGalleryPath(relativePath, targetVolume.volume.id, incrementalProtectionIndex)) {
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
      if (crossVolumePreflight.protectedOccupationKeys.has(normalizeCreatorFolderOccupationKey(exclusionTargetPath))) {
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
        }),
        { volumeId: targetVolumeId }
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
        formatStep('volume', targetVolume.volume.slug),
        formatStep('files', normalizedPaths.length),
        formatStep('source-folders', impactedSourceFolders.size),
        formatStep('media-errors', appConfig.scanMediaErrorMode)
      ])
    );

    let absenceGatePassed = false;
    let absenceDriftDetected = false;
    let absenceDriftMessage: string | null = null;
    const singleCreatorWipeWorkThreshold =
      hasNonOnlineVolume || crossVolumePreflight.enumerationFailures.length > 0 ? 1 : 5;
    try {
      const existingFolders = isMultiVolume || tableHasColumn(db, 'folders', 'volume_id')
        ? folderRepository.getAllByVolume(targetVolume.volume.id)
        : folderRepository.getAll();
      const usedSlugs = new Set(folderRepository.getAll().map((folder) => folder.slug));
      const folderScanStates = new Map(
        (isMultiVolume || tableHasColumn(db, 'folder_scan_state', 'volume_id')
          ? folderScanStateRepository.getAllByVolume(targetVolume.volume.id)
          : folderScanStateRepository.getAll()
        ).map((state) => [normalizePath(state.folder_path), state])
      );
      const deferredAbsences = createDeferredAbsencePlan();
      const coverageBaseline = captureScanCoverageBaseline(db, {
        excludedRules: excludedFolderRules,
        scopedCreatorNames: null,
        volumeId: isMultiVolume ? targetVolume.volume.id : undefined
      });
      const hasStoredRoot = isPrimary
        ? appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY) !== null
        : (targetVolume.volume.last_verified_at !== null || folderScanStates.size > 0);
      const imageProcessingContext: ImageProcessingContext = {
        volumeId: targetVolume.volume.id,
        volumeUuid: targetVolume.volume.volume_uuid,
        volumeRoot,
        hasVerifiedVolumeBaseline: hasStoredRoot,
        volumeIdentityChanged: false,
        galleryRootChanged: false,
        hasStoredGalleryRoot: hasStoredRoot,
        avifMetadataRepairPending: false,
        moveReconciliationEnabled: false,
        claimedMoveImageIds: new Set<number>(),
        deferredAbsences,
        protectionIndex: incrementalProtectionIndex
      };
      const incrementalOptions = resolveFullScanOptions({
        repairUnchangedDerivatives: false,
        allowDerivativeMigration: false
      });

      const survivingAnchorNames: string[] = [];
      for (const sourceFolderPath of impactedSourceFolders) {
        await operation?.checkpoint();
        const topSeg = sourceFolderPath.split('/')[0];
        if (topSeg && !survivingAnchorNames.includes(topSeg)) {
          survivingAnchorNames.push(topSeg);
        }
        const result = await this.scanSourceFolder(
          {
            absolutePath: path.join(volumeRoot, sourceFolderPath),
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

      const postScanPreflight = libraryIdentityService.preflight({
        database: db,
        galleryRoot: volumeRoot,
        volumeId: targetVolume.volume.id,
        volumeUuid: targetVolume.volume.volume_uuid,
        isPrimary,
        storedVolumeMeta
      });
      let liveMultiVolumeHasNonOnline = hasNonOnlineVolume || crossVolumePreflight.enumerationFailures.length > 0;
      if (isMultiVolume && !liveMultiVolumeHasNonOnline) {
        const liveProbe = volumeRegistryService.probeSnapshot(db, {
          fullIdentityPreflight: false,
          requireVerifiedIdentity: true,
          readOnlyProbe: true
        });
        liveMultiVolumeHasNonOnline = liveProbe.volumes.some(
          (entry) => entry.volume.id !== targetVolume.volume.id && entry.volume.is_enabled === 1 && !entry.online
        );
      }
      const effectiveSingleCreatorWipeWorkThreshold = liveMultiVolumeHasNonOnline ? 1 : singleCreatorWipeWorkThreshold;
      const resolvedAbsences = resolveDeferredAbsences(
        db,
        deferredAbsences,
        coverageBaseline,
        excludedFolderRules,
        {
          volumeId: isMultiVolume ? targetVolume.volume.id : undefined,
          singleCreatorWipeWorkThreshold: effectiveSingleCreatorWipeWorkThreshold
        }
      );
      const hasUnexplainedAbsences =
        resolvedAbsences.unexplainedMissingCreators.length > 0
        || resolvedAbsences.unexplainedMissingWorks.length > 0
        || resolvedAbsences.unexplainedMissingImages.length > 0;
      const unresolvedRecoveryBlocksAbsences = Boolean(
        recoveryReport?.hasUnresolvedFailures && hasUnexplainedAbsences
      );
      const gateResult = unresolvedRecoveryBlocksAbsences
        ? {
            allowAbsenceCommit: false,
            discoveryTrusted: false,
            safetyGuard: {
              blocked: true,
              code: 'DISCOVERY_IO_ERROR' as ScanSafetyGuardReasonCode,
              rule: 'R5' as const,
              message: `Pending 2PC deletion recovery on volume "${targetVolume.volume.display_name}" remains unresolved while indexed media appears absent; deferred soft-deletes were withheld.`,
              identityState: postScanPreflight.state,
              canConfirm: false,
              missingDigest: null,
              missingDigestExpiresAt: null,
              partialWriteWithoutAbsenceCommit: summary.new_files > 0 || summary.updated_files > 0,
              ...(isMultiVolume ? { volumeId: targetVolume.volume.id, volumeUuid: targetVolume.volume.volume_uuid } : {}),
              metrics: {
                indexedActiveCreators: coverageBaseline.indexedActiveCreators,
                discoveredActiveCreators: Math.max(
                  0,
                  coverageBaseline.indexedActiveCreators - resolvedAbsences.unexplainedMissingCreators.length
                ),
                unexplainedMissingCreators: resolvedAbsences.unexplainedMissingCreators.length,
                indexedActiveWorks: coverageBaseline.indexedActiveWorks,
                unexplainedMissingWorks: resolvedAbsences.unexplainedMissingWorks.length,
                indexedActiveImages: coverageBaseline.indexedActiveImages,
                unexplainedMissingImages: resolvedAbsences.unexplainedMissingImages.length,
                wipedCreators: resolvedAbsences.wipedCreators,
                ioErrorCount: Math.max(1, errors.operationalErrorCount)
              }
            }
          }
        : evaluateScanSafetyGate({
            scope: isMultiVolume ? `vol:${targetVolume.volume.id}:incremental` : 'incremental',
            isWorkScoped: false,
            isCreatorScoped: false,
            cosGalleryMode: appConfig.cosGalleryMode,
            excludedRules: excludedFolderRules,
            preScanPreflight: identityPreflight,
            postScanPreflight,
            baseline: coverageBaseline,
            getConfirmationIndexGeneration: () =>
              computeIndexGeneration(db, isMultiVolume ? targetVolume.volume.id : undefined),
            resolvedAbsences,
            ioErrorCount: errors.operationalErrorCount,
            partialWriteOccurred: summary.new_files > 0 || summary.updated_files > 0,
            ...(isMultiVolume ? { volumeId: targetVolume.volume.id, volumeUuid: targetVolume.volume.volume_uuid } : {}),
            singleCreatorWipeWorkThreshold: effectiveSingleCreatorWipeWorkThreshold,
            multiVolumeOfflineHint: liveMultiVolumeHasNonOnline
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
          const postDerivativeCheck = this.verifyCommitVolumeIdentity(
            targetVolume,
            volumeRoot,
            postScanPreflight,
            coverageBaseline,
            resolvedAbsences,
            summary,
            errors,
            'after derivative generation',
            survivingAnchorNames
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
              excludedFolderRules,
              volumeRoot,
              targetVolume.volume.id,
              incrementalProtectionIndex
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
              // Final synchronous per-volume identity check right before SQLite commit with zero async gap (RFC §2.4).
              const preCommitIdentity = this.verifyCommitVolumeIdentity(
                targetVolume,
                volumeRoot,
                postScanPreflight,
                coverageBaseline,
                resolvedAbsences,
                summary,
                errors,
                'immediately before absence commit',
                survivingAnchorNames
              );
              commitPreflight = preCommitIdentity.preflight;
              if (preCommitIdentity.blocked) {
                this.invalidateDriftedScanStates(deferredAbsences);
              } else {
                const crossVolumeCommitCheck = this.verifyPreCommitCrossVolumeState({
                  volume: targetVolume,
                  isMultiVolume,
                  excludedFolderRules,
                  effectiveSingleCreatorWipeWorkThreshold,
                  commitPreflight,
                  coverageBaseline,
                  resolvedAbsences,
                  summary,
                  errors
                });
                if (crossVolumeCommitCheck.blocked) {
                  this.invalidateDriftedScanStates(deferredAbsences);
                } else if (crossVolumeCommitCheck.drifted) {
                  absenceDriftDetected = true;
                  this.invalidateDriftedScanStates(deferredAbsences);
                  const warningMessage = crossVolumeCommitCheck.warningMessage
                    ?? 'Deferred absence commit withheld because a missing creator moved across storage volumes before commit.';
                  await warnings.add(warningMessage);
                  absenceDriftMessage = warningMessage;
                  summary.discoveryTrusted = false;
                  if (summary.status !== 'failed' && summary.status !== 'cancelled') {
                    summary.status = 'completed_with_errors';
                  }
                } else {
                  const committed = this.commitDeferredAbsences(deferredAbsences, targetVolume.volume.id);
                  summary.removed_files += committed.removedFiles;
                  absenceGatePassed = true;
                  postRepository.syncRepresentativePlaces();
                }
              }
            }
          } else {
            const preStateIdentity = this.verifyCommitVolumeIdentity(
              targetVolume,
              volumeRoot,
              postScanPreflight,
              coverageBaseline,
              resolvedAbsences,
              summary,
              errors,
              'before scan-state commit',
              survivingAnchorNames
            );
            commitPreflight = preStateIdentity.preflight;
            if (preStateIdentity.blocked) {
              this.invalidateDriftedScanStates(deferredAbsences);
            } else {
              this.commitDeferredScanStatesOnly(deferredAbsences, targetVolume.volume.id);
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

  private async processDerivativeJobs(
    jobs: DerivativeJob[],
    errors: ScanErrorCollector
  ): Promise<DerivativeProcessingSummary> {
    let delivered = false;
    return this.processDerivativeJobBatches(
      () => {
        if (delivered || jobs.length === 0) {
          return [];
        }
        delivered = true;
        return jobs;
      },
      jobs.length,
      errors
    );
  }

  private async processDerivativeJobBatches(
    fetchNextBatch: () => DerivativeJob[],
    estimatedTotalJobs: number,
    errors: ScanErrorCollector
  ): Promise<DerivativeProcessingSummary> {
    const startedAt = performance.now();
    let generatedThumbnails = 0;
    let generatedPreviews = 0;
    let totalQueuedJobs = 0;

    await this.activeOperation?.checkpoint();
    let currentBatch = fetchNextBatch();

    if (currentBatch.length === 0) {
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

    const initialQueuedEstimate = Math.max(estimatedTotalJobs, currentBatch.length);
    this.setProgress({
      phase: 'derivatives',
      queuedDerivativeJobs: initialQueuedEstimate,
      processedDerivativeJobs: 0,
      currentOperation: currentBatch[0] ? getDerivativeOperationForJob(currentBatch[0]) : null,
      currentFile: currentBatch[0]?.relativePath ?? null,
      currentPhaseMessage: getDerivativePhaseMessage(this.progress.scanReason),
      currentFolder: currentBatch[0] ? getSourceFolderPathFromRelativePath(currentBatch[0].relativePath) : null
    });
    this.logProgress('phase');
    log.info(
      joinLogParts([
        'Starting derivative phase',
        formatStep('jobs', initialQueuedEstimate),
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

    while (currentBatch.length > 0) {
      const batch = currentBatch;
      totalQueuedJobs += batch.length;
      if (totalQueuedJobs > this.progress.queuedDerivativeJobs) {
        this.setProgress({
          queuedDerivativeJobs: totalQueuedJobs
        });
      }

      if (appConfig.scanMediaErrorMode === 'fail') {
        for (const job of batch) {
          await this.scanTask(() => derivativeLimit(() => processJob(job)));
        }
      } else {
        let failure: unknown;
        const iterator = batch.values();
        const workerCount = Math.min(batch.length, appConfig.scanDerivativeConcurrency);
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

      await this.activeOperation?.checkpoint();
      currentBatch = fetchNextBatch();
    }

    if (this.progress.queuedDerivativeJobs !== totalQueuedJobs) {
      this.setProgress({
        queuedDerivativeJobs: totalQueuedJobs
      });
    }

    const summary = {
      durationMs: elapsedMilliseconds(startedAt),
      generatedPreviews,
      generatedThumbnails,
      queuedJobs: totalQueuedJobs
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
    const volumeId = options.volumeId ?? existingByFolder?.volume_id ?? PRIMARY_VOLUME_ID;

    if (existingByFolder) {
      usedSlugs.delete(existingByFolder.slug);
    } else if (tableHasColumn(databaseManager.connection, 'folders', 'volume_id')) {
      // Layer-3 defense-in-depth (R2-02): never allow a scan for Volume B to overwrite
      // or attach files to an existing folder row owned by another Volume A.
      const existingAnyVolume = databaseManager.connection
        .prepare('SELECT id, volume_id FROM folders WHERE folder_path = ? LIMIT 1')
        .get(normalizedFolderPath) as { id: number; volume_id: number | null } | undefined;
      if (
        existingAnyVolume
        && existingAnyVolume.volume_id !== null
        && existingAnyVolume.volume_id !== volumeId
      ) {
        throw new Error(
          `Cross-volume folder ownership conflict: "${normalizedFolderPath}" belongs to storage volume #${existingAnyVolume.volume_id} and cannot be indexed under volume #${volumeId}.`
        );
      }
    }

    const slug = resolveUniqueSlug(normalizedFolderPath, usedSlugs, slugifyFolderPath);
    const saved = folderRepository.save({
      slug,
      name: folderName,
      folderPath: normalizedFolderPath,
      role,
      storyOwnerFolderId,
      carouselOwnerFolderId,
      volumeId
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

  private createRebuildDerivativeReuseIndex(
    images: Iterable<RebuildDerivativeReuseCandidate>
  ): RebuildDerivativeReuseIndex {
    const byRelativePath = new Map<string, RebuildDerivativeReuseCandidate>();
    const bySignature = new Map<string, RebuildDerivativeReuseCandidate[]>();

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

  private hasReusableDerivativeSignature(
    image: RebuildDerivativeReuseCandidate,
    file: IndexedFileCandidate,
    extension: string
  ): boolean {
    return createReusableDerivativeSignature(image.file_size, image.mtime_ms, image.extension) ===
      createReusableDerivativeSignature(file.stats.size, file.stats.mtimeMs, extension);
  }

  private findRebuildDerivativeReuseCandidate(
    file: IndexedFileCandidate,
    extension: string,
    context: ImageProcessingContext
  ): RebuildDerivativeReuseCandidate | undefined {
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

  private resolveFolderOwnerId(
    folder: Pick<FolderRecord, 'id' | 'role' | 'carousel_owner_folder_id' | 'story_owner_folder_id'>
  ): number | null {
    if (folder.role === 'carousel_source') return folder.carousel_owner_folder_id;
    if (folder.role === 'story_capsule' || folder.role === 'story_root') return folder.story_owner_folder_id;
    return folder.id;
  }

  private filterMoveCandidatesByOwnership(
    targetFolder: FolderRecord,
    file: IndexedFileCandidate,
    candidates: ImageRecord[]
  ): ImageRecord[] {
    if (candidates.length === 0) {
      return candidates;
    }

    const db = databaseManager.connection;
    const folderIds = [...new Set(candidates.map((candidate) => candidate.folder_id))];
    const folderById = new Map<
      number,
      Pick<FolderRecord, 'id' | 'folder_path' | 'role' | 'carousel_owner_folder_id' | 'story_owner_folder_id'>
    >();
    for (let i = 0; i < folderIds.length; i += 500) {
      const chunk = folderIds.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = db
        .prepare(
          `SELECT id, folder_path, role, carousel_owner_folder_id, story_owner_folder_id
           FROM folders
           WHERE id IN (${placeholders})`
        )
        .all(...chunk) as Array<
          Pick<FolderRecord, 'id' | 'folder_path' | 'role' | 'carousel_owner_folder_id' | 'story_owner_folder_id'>
        >;
      for (const row of rows) {
        folderById.set(row.id, row);
      }
    }

    const imageIds = [...new Set(candidates.map((candidate) => candidate.id))];
    const ownerPostByImageId = new Map<
      number,
      { image_id: number; post_id: number; folder_id: number; post_type: string }
    >();
    for (let i = 0; i < imageIds.length; i += 500) {
      const chunk = imageIds.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = db
        .prepare(
          `SELECT pi.image_id, p.id AS post_id, p.folder_id, p.post_type
           FROM post_items AS pi
           INNER JOIN posts AS p ON p.id = pi.post_id
           WHERE pi.image_id IN (${placeholders})`
        )
        .all(...chunk) as Array<{
          image_id: number;
          post_id: number;
          folder_id: number;
          post_type: string;
        }>;
      for (const row of rows) {
        ownerPostByImageId.set(row.image_id, row);
      }
    }

    const targetOwnerFolderId = this.resolveFolderOwnerId(targetFolder);
    const enforceSameOwner = appConfig.cosGalleryMode || targetFolder.role !== 'normal';
    const targetTopLevelKey = appConfig.cosGalleryMode
      ? normalizeCreatorFolderOccupationKey(file.relativePath)
      : null;

    return candidates.filter((candidate) => {
      const candidateFolder = folderById.get(candidate.folder_id);
      const ownerPost = ownerPostByImageId.get(candidate.id);
      const candidateOwnerFolderId = candidateFolder ? this.resolveFolderOwnerId(candidateFolder) : null;

      if (enforceSameOwner) {
        if (targetOwnerFolderId !== null) {
          if (candidateOwnerFolderId !== targetOwnerFolderId) {
            return false;
          }
          if (ownerPost && ownerPost.folder_id !== targetOwnerFolderId) {
            return false;
          }
        }
        if (appConfig.cosGalleryMode) {
          const candidateTopLevelKey = normalizeCreatorFolderOccupationKey(candidate.relative_path);
          if (!targetTopLevelKey || !candidateTopLevelKey || targetTopLevelKey !== candidateTopLevelKey) {
            return false;
          }
        }
        return true;
      }

      if (candidateFolder?.role === 'carousel_source' || ownerPost?.post_type === 'carousel') {
        return false;
      }
      return true;
    });
  }

  private async findMoveCandidate(
    targetFolder: FolderRecord,
    file: IndexedFileCandidate,
    extension: string,
    context: ImageProcessingContext
  ): Promise<ImageRecord | undefined> {
    if (!context.moveReconciliationEnabled) {
      return undefined;
    }

    const rawCandidates = imageRepository
      .listMoveCandidates(file.stats.size, file.stats.mtimeMs, extension, context.volumeId)
      .filter(
        (candidate) =>
          candidate.relative_path !== file.relativePath
          && !context.claimedMoveImageIds.has(candidate.id)
          && !context.protectionIndex?.isExcludedDiscoveredFile(candidate.relative_path)
      );

    if (rawCandidates.length === 0) {
      return undefined;
    }

    const candidates = this.filterMoveCandidatesByOwnership(targetFolder, file, rawCandidates);
    if (candidates.length === 0) {
      return undefined;
    }

    const missingCandidates: ImageRecord[] = [];
    for (const candidate of candidates) {
      let candidatePath: string;
      try {
        candidatePath = safeJoin(context.volumeRoot, candidate.relative_path);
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
      volumeId: PRIMARY_VOLUME_ID,
      volumeRoot: appConfig.galleryRoot,
      hasVerifiedVolumeBaseline: false,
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
    const moveCandidate = existingByPath ? undefined : await this.findMoveCandidate(folder, file, extension, context);
    const rebuildDerivativeReuseCandidate = existingByPath || moveCandidate
      ? undefined
      : this.findRebuildDerivativeReuseCandidate(file, extension, context);
    const existing = existingByPath ?? moveCandidate ?? rebuildDerivativeReuseCandidate;
    const canReuseDerivativeFiles = Boolean(moveCandidate) ||
      (rebuildDerivativeReuseCandidate
        ? this.hasReusableDerivativeSignature(rebuildDerivativeReuseCandidate, file, extension)
        : false);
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
        hasVerifiedVolumeBaseline: context.hasVerifiedVolumeBaseline,
        volumeIdentityChanged: context.volumeIdentityChanged ?? false,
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

      const deferUnchangedDerivatives = appConfig.derivativeMode === 'lazy' || options.deferDerivativeGeneration === true;
      const summary: ProcessedFileSummary = {
        status: 'unchanged',
        derivativeJob: !deferUnchangedDerivatives && (!appConfig.derivativeMode || appConfig.derivativeMode === 'eager')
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

    const deferDerivatives = appConfig.derivativeMode === 'lazy' || options.deferDerivativeGeneration === true;
    // Invalidate outputs before committing the replacement fingerprint so a later
    // repair scan after cancellation cannot reuse outputs from the replaced file.
    // Always coordinate through withDerivativeOutputWrite (global lock order:
    // maintenanceOperationLock -> derivative-output-lock) and remove stamp sidecars.
    if (existing && !canReuseDerivativeFiles && !deferDerivatives) {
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
      derivativeJob: deferDerivatives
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
        sourceFolderId: moveCandidate.folder_id,
        sourceRelativePath: moveCandidate.relative_path,
        projectedImage: {
          id: moveCandidate.id,
          relative_path: file.relativePath,
          place_id: moveCandidate.place_id,
          taken_at: resolvedTakenAt.takenAt,
          taken_at_source: resolvedTakenAt.source,
          sort_timestamp: moveCandidate.sort_timestamp
        },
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
