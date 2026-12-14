import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  DERIVATIVE_STORAGE_LAYOUT_VERSION_SETTING_KEY,
  DERIVATIVE_STORAGE_MIGRATION_COMPLETE_AT_SETTING_KEY,
  DERIVATIVE_STORAGE_MIGRATION_CURSOR_SETTING_KEY,
  STALE_DERIVATIVE_GC_LAST_RUN_AT_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { appConfig } from '../config/env.js';
import { databaseManager } from '../db/database.js';
import { appSettingsRepository, imageRepository } from '../db/repositories.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  listVolumeRootPathsById,
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID
} from '../db/storage-volume-bootstrap.js';
import type { ImageRecord } from '../types/models.js';
import { getMediaTypeFromExtension, getPreviewRelativePath, getThumbnailRelativePath } from '../utils/image-utils.js';
import {
  DERIVATIVE_STORAGE_LAYOUT_VERSION,
  LEGACY_DERIVATIVE_STORAGE_LAYOUT_VERSIONS,
  generateAssetKey,
  getPreviewPathForAssetKey,
  getThumbnailPathForAssetKey
} from '../utils/derivative-paths.js';
import {
  derivativeStampPath,
  isDerivativeStampFile,
  isDerivativeStampTemporaryFile,
  isDerivativeTemporaryFile,
  resolveDerivativeTemporaryOwnerPath,
  stripDerivativeStampSuffix,
  stripDerivativeStampTemporarySuffix
} from '../utils/derivative-spec.js';
import { readDerivativeStampFile, type DerivativeKind } from '../utils/derivative-version.js';
import { isNonemptyDerivative } from '../utils/derivative-cache.js';
import {
  getReelRemuxCandidateLocations,
  getReelRemuxRootDir,
  getVideoStoryboardCandidateLocations,
  getVideoStoryboardsRootDir,
  REEL_REMUX_DIRECTORY_NAME,
  VIDEO_STORYBOARDS_DIRECTORY_NAME,
  type ReelVersionRecord
} from '../utils/reel-source-version.js';
import { ensureWithinRoot, normalizePath, safeJoin } from '../utils/path-utils.js';
import {
  normalizeDerivativeOutputLockKey,
  withDerivativeOutputWrite,
  withDerivativeOutputWritePair
} from './derivative-output-lock.js';
import { generateDerivatives } from './derivative-service.js';
import { log } from './log-service.js';
import { PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME } from './maintenance-operation-lock.js';
import { assertStoragePersistentWritable } from '../db/database-open-guard.js';
import { storageService } from './storage-service.js';
import { volumeRegistryService } from './volume-registry-service.js';
import { volumeResolver } from './volume-resolver.js';

const MIGRATION_BATCH_SIZE = 200;
// Soft-deleted and unreferenced derivatives wait 30 days before GC.
export const STALE_DERIVATIVE_RETENTION_MS = 1000 * 60 * 60 * 24 * 30;
// Superseded .reel-remux versions for an active/retained video wait 7 days before GC.
export const SUPERSEDED_REEL_REMUX_RETENTION_MS = 1000 * 60 * 60 * 24 * 7;
// Generator/stamp temporary files are only GC candidates after 24 hours and re-checked under owner lock.
export const TEMP_DERIVATIVE_RETENTION_MS = 1000 * 60 * 60 * 24;
const DERIVATIVE_KEEP_FILE = '.gitkeep';
const MIGRATION_PHASE_MESSAGE = 'Upgrading legacy thumbnails and previews before indexing starts.';

export type DerivativeMigrationOperation =
  | 'checking_derivatives'
  | 'backfilling_asset_key'
  | 'moving_thumbnail'
  | 'moving_preview'
  | 'repairing_thumbnail'
  | 'repairing_preview'
  | 'regenerating_derivatives';

export interface DerivativeMigrationProgress {
  totalRows: number;
  processedRows: number;
  movedFiles: number;
  missingFiles: number;
  repairedFiles: number;
  backfilledAssetKeys: number;
  currentOperation: DerivativeMigrationOperation | null;
  currentFile: string | null;
  currentPhaseMessage: string | null;
}

interface EnsureMigratedOptions {
  onProgress?: (progress: DerivativeMigrationProgress) => void;
  onError?: (error: DerivativeMigrationRepairError) => void | Promise<void>;
}

export interface DerivativeMigrationSummary extends DerivativeMigrationProgress {
  migratedRows: number;
  repairedRows: number;
  repairErrors: number;
  complete: boolean;
}

interface DerivativeMigrationRepairError {
  currentFile: string;
  operation: DerivativeMigrationOperation;
  message: string;
  sourcePath: string | null;
}

export interface DerivativeCleanupSummary {
  deletedFiles: number;
  deletedOrphans: number;
  deletedReelRemuxFiles: number;
  deletedVideoStoryboardFiles: number;
  deletedTempFiles: number;
  skippedBusyFiles: number;
  warningCount: number;
}

export const VIDEO_STORYBOARD_SOFT_CAP_BYTES = 1024 * 1024 * 1024; // 1 GiB online-volume FIFO soft cap

interface StreamedImageReferenceRow {
  id: number;
  thumbnail_path: string;
  preview_path: string;
  is_deleted: number;
  deleted_at: string | null;
  volume_id: number;
}

interface FreshDerivativeRow {
  id: number;
  is_deleted: number;
  deleted_at: string | null;
  volume_id: number;
}

interface PendingRecoveryState {
  active: boolean;
  protectedThumbnails: Set<string>;
  protectedPreviews: Set<string>;
}

interface DerivativeReferenceIndex {
  retainedThumbnails: Set<string>;
  retainedPreviews: Set<string>;
  thumbnailCaseVariantIds: Map<string, number[]>;
  previewCaseVariantIds: Map<string, number[]>;
}

interface PairRetentionEvaluation {
  retained: boolean;
  retentionMs: number;
}

interface DerivativeCleanupContext {
  cutoffIso: string;
  referenceIndex: DerivativeReferenceIndex;
  pendingRecovery: PendingRecoveryState;
  onlineVolumeIds: number[];
  protectedNonOnlineVolumeIds: Set<number>;
  lastVolumeVerifiedAtMs: Map<number, number>;
  hasFolderVolumeColumn: boolean;
  volumeRootsById: Map<number, string>;
  suppressDirectoryPruning: boolean;
  summary: DerivativeCleanupSummary;
  busyKeys: Set<string>;
}

const GC_IN_LOCK_VOLUME_RECHECK_INTERVAL_MS = 250;
const GC_REFERENCE_INDEX_BATCH_SIZE = 10_000;
const GC_WALK_LSTAT_CONCURRENCY = 16;
const REPAIR_MISSING_DERIVATIVES_BATCH_SIZE = 500;

interface ReelOwnerRow extends ReelVersionRecord {
  folder_id: number;
  volume_id: number;
  media_type: string;
  is_deleted: number;
  deleted_at: string | null;
}

interface ReelOwnerState {
  retainAllForImage: boolean;
  retainCurrentVersion: boolean;
  retainedOutputKeys: Set<string>;
}

interface ListedDerivativeFile {
  absolutePath: string;
  relativePath: string;
  name: string;
  mtimeMs: number;
}

type UnlinkOutcome = 'deleted' | 'missing' | 'busy';

interface MissingDerivativeRepairSummary {
  repairedFiles: number;
  repairedRows: number;
  missingFiles: number;
  repairErrors: number;
}

interface RepairRowError {
  message: string;
  sourcePath: string | null;
  error: unknown;
}

function nowIso(): string {
  return new Date().toISOString();
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatStep(label: string, value: string | number): string {
  return `${label} ${value}`;
}

function joinLogParts(parts: Array<string | null | undefined>): string {
  return parts.filter((part): part is string => Boolean(part)).join(' | ');
}

function normalizeFsKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeReferenceKey(relativePath: string): string {
  const normalized = normalizePath(relativePath).replace(/^\/+/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isProtectedDirectoryName(name: string): boolean {
  return name.toLowerCase() === PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME.toLowerCase();
}

function isReelRemuxDirectoryName(name: string): boolean {
  return name.toLowerCase() === REEL_REMUX_DIRECTORY_NAME.toLowerCase();
}

function isVideoStoryboardsDirectoryName(name: string): boolean {
  return name.toLowerCase() === VIDEO_STORYBOARDS_DIRECTORY_NAME.toLowerCase();
}

function isRelativePathOutsideRoot(relative: string): boolean {
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function containsProtectedDirectorySegment(rootDir: string, targetPath: string): boolean {
  const relative = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  if (!relative || isRelativePathOutsideRoot(relative)) {
    return false;
  }

  return relative.split(/[\\/]+/).some((segment) => isProtectedDirectoryName(segment));
}

function buildExactPathCandidates(relativePath: string): string[] {
  const posixPath = normalizePath(relativePath).replace(/^\/+/, '');
  const winPath = posixPath.replaceAll('/', '\\');
  const candidates = [posixPath];
  if (winPath !== posixPath) {
    candidates.push(winPath);
  }
  if (process.platform === 'win32') {
    const lowerPosix = posixPath.toLowerCase();
    if (!candidates.includes(lowerPosix)) {
      candidates.push(lowerPosix);
    }
    const lowerWin = winPath.toLowerCase();
    if (!candidates.includes(lowerWin)) {
      candidates.push(lowerWin);
    }
  }

  return candidates;
}

function isTransientBusyError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === 'EBUSY' || code === 'EPERM';
}

function resolveTemporaryFileOwnerPath(absolutePath: string, name: string): string | null {
  if (isDerivativeTemporaryFile(name)) {
    return resolveDerivativeTemporaryOwnerPath(absolutePath);
  }

  if (isDerivativeStampTemporaryFile(name)) {
    return stripDerivativeStampTemporarySuffix(absolutePath);
  }

  return null;
}

function logDerivativeRepairFailure(
  currentFile: string,
  sourcePath: string | null,
  message: string,
  error: unknown
): void {
  log.error(
    joinLogParts([
      'Derivative repair skipped',
      formatStep('file', currentFile),
      sourcePath ? formatStep('source', normalizePath(sourcePath)) : null,
      message
    ]),
    appConfig.logVerbose ? error : undefined
  );
}

function logDerivativeBusyWarning(operation: string, targetPath: string, error: unknown): void {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code ?? 'UNKNOWN';
  log.diagnostic(
    joinLogParts([
      'Derivative cleanup warning',
      formatStep('op', operation),
      formatStep('code', code),
      formatStep('path', normalizePath(targetPath)),
      getErrorMessage(error)
    ]),
    appConfig.logVerbose ? error : undefined
  );
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function lstatEntryIfPresent(targetPath: string): Promise<Stats | null> {
  try {
    return await fs.lstat(targetPath);
  } catch (error) {
    const filesystemError = error as NodeJS.ErrnoException;
    if (filesystemError.code === 'ENOENT' || filesystemError.code === 'ENOTDIR') {
      return null;
    }

    throw error;
  }
}

async function lstatRegularFileIfPresent(targetPath: string): Promise<Stats | null> {
  const stats = await lstatEntryIfPresent(targetPath);
  return stats !== null && !stats.isSymbolicLink() && stats.isFile() ? stats : null;
}

function isRegularFileEntry(stats: Stats | null): boolean {
  return stats === null || (!stats.isSymbolicLink() && stats.isFile());
}

async function hasSymlinkSegmentWithinRoot(rootDir: string, targetPath: string): Promise<boolean> {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (relative === '') {
    return false;
  }

  if (isRelativePathOutsideRoot(relative)) {
    return true;
  }

  let current = resolvedRoot;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stats = await lstatEntryIfPresent(current);
    if (stats === null) {
      return false;
    }

    if (stats.isSymbolicLink()) {
      return true;
    }
  }

  return false;
}

async function removeFileIfPresent(
  targetPath: string,
  options: { tolerateBusy?: boolean; onBusy?: (error: unknown) => void } = {}
): Promise<UnlinkOutcome> {
  try {
    await fs.unlink(targetPath);
    return 'deleted';
  } catch (error) {
    const filesystemError = error as NodeJS.ErrnoException;
    if (filesystemError.code === 'ENOENT') {
      return 'missing';
    }

    if (options.tolerateBusy && isTransientBusyError(filesystemError)) {
      options.onBusy?.(error);
      return 'busy';
    }

    throw error;
  }
}

async function renameFileSafely(
  sourcePath: string,
  targetPath: string,
  onBusy: (error: unknown) => void
): Promise<'renamed' | 'missing' | 'busy'> {
  try {
    await fs.rename(sourcePath, targetPath);
    return 'renamed';
  } catch (error) {
    const filesystemError = error as NodeJS.ErrnoException;
    if (filesystemError.code === 'ENOENT') {
      return 'missing';
    }

    if (isTransientBusyError(filesystemError)) {
      onBusy(error);
      return 'busy';
    }

    throw error;
  }
}

async function pruneEmptyDirectories(
  rootDir: string,
  startDir: string,
  suppressDirectoryPruning = false
): Promise<void> {
  if (suppressDirectoryPruning) {
    return;
  }

  const normalizedRoot = path.resolve(rootDir);
  const normalizedRootKey = normalizeFsKey(normalizedRoot);
  let currentDir = path.resolve(startDir);

  if (await hasSymlinkSegmentWithinRoot(normalizedRoot, currentDir)) {
    return;
  }

  while (
    ensureWithinRoot(normalizedRoot, currentDir) &&
    !isRelativePathOutsideRoot(path.relative(normalizedRoot, currentDir)) &&
    normalizeFsKey(currentDir) !== normalizedRootKey
  ) {
    if (
      isProtectedDirectoryName(path.basename(currentDir)) ||
      containsProtectedDirectorySegment(normalizedRoot, currentDir)
    ) {
      return;
    }

    let stats: Stats;
    try {
      stats = await fs.lstat(currentDir);
    } catch (error) {
      const filesystemError = error as NodeJS.ErrnoException;
      if (filesystemError.code === 'ENOENT' || isTransientBusyError(filesystemError)) {
        return;
      }

      throw error;
    }

    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      return;
    }

    try {
      await fs.rmdir(currentDir);
    } catch (error) {
      const filesystemError = error as NodeJS.ErrnoException;
      if (
        filesystemError.code === 'ENOENT' ||
        filesystemError.code === 'ENOTEMPTY' ||
        filesystemError.code === 'EEXIST' ||
        isTransientBusyError(filesystemError)
      ) {
        return;
      }

      throw error;
    }

    currentDir = path.dirname(currentDir);
  }
}

/**
 * Bounded-concurrency streaming derivative directory walker (Track 1 #5).
 * Avoids materializing millions of ListedDerivativeFile objects in RAM and skips
 * fs.lstat altogether on regular non-temp files already retained by the live reference index.
 */
async function walkDerivativeFiles(
  rootDir: string,
  options: {
    excludeReelRemux: boolean;
    retainedPaths?: ReadonlySet<string>;
    concurrency?: number;
  },
  onCandidate: (file: ListedDerivativeFile) => Promise<void>
): Promise<void> {
  const concurrency = Math.max(1, options.concurrency ?? GC_WALK_LSTAT_CONCURRENCY);
  const retainedPaths = options.retainedPaths;
  const dirQueue: string[] = [''];

  while (dirQueue.length > 0) {
    const currentRelativePath = dirQueue.pop()!;
    const currentAbsolutePath = currentRelativePath ? safeJoin(rootDir, currentRelativePath) : rootDir;
    const entries = await fs.readdir(currentAbsolutePath, { withFileTypes: true }).catch((error: unknown) => {
      const filesystemError = error as NodeJS.ErrnoException;
      if (filesystemError.code === 'ENOENT') {
        return [];
      }
      throw error;
    });

    const statTargets: Array<{ name: string; relativePath: string; absolutePath: string }> = [];

    for (const entry of entries) {
      // Hard exclusion BEFORE stat/descent: never enter permanent-deletion quarantine.
      if (isProtectedDirectoryName(entry.name)) {
        continue;
      }

      // Dedicated owner GC handles .reel-remux and .video-storyboards; keep generic orphan sweep out.
      if (
        options.excludeReelRemux &&
        currentRelativePath === '' &&
        (isReelRemuxDirectoryName(entry.name) || isVideoStoryboardsDirectoryName(entry.name))
      ) {
        continue;
      }

      // Never follow symlinks or NTFS junctions inside cache roots.
      if (entry.isSymbolicLink()) {
        continue;
      }

      const relativePath = normalizePath(currentRelativePath ? `${currentRelativePath}/${entry.name}` : entry.name);
      const absolutePath = safeJoin(rootDir, relativePath);

      if (entry.isFile()) {
        if (entry.name === DERIVATIVE_KEEP_FILE) {
          continue;
        }
        // Fast-skip retained regular non-temp files with ZERO fs.lstat syscalls!
        if (retainedPaths && resolveTemporaryFileOwnerPath(absolutePath, entry.name) === null) {
          const baseRelativePath = isDerivativeStampFile(relativePath)
            ? stripDerivativeStampSuffix(relativePath)
            : relativePath;
          if (retainedPaths.has(normalizeReferenceKey(baseRelativePath))) {
            continue;
          }
        }
      }

      statTargets.push({ name: entry.name, relativePath, absolutePath });
    }

    if (statTargets.length === 0) {
      continue;
    }

    // Bounded-concurrency lstat batch per directory
    const candidates: ListedDerivativeFile[] = [];
    for (let i = 0; i < statTargets.length; i += concurrency) {
      const slice = statTargets.slice(i, i + concurrency);
      const batchResults = await Promise.all(
        slice.map(async (target) => {
          let stats: Stats;
          try {
            stats = await fs.lstat(target.absolutePath);
          } catch (error) {
            const filesystemError = error as NodeJS.ErrnoException;
            if (filesystemError.code === 'ENOENT') {
              return null;
            }
            throw error;
          }
          if (stats.isSymbolicLink()) {
            return null;
          }
          if (stats.isDirectory()) {
            return { kind: 'dir' as const, relativePath: target.relativePath };
          }
          if (!stats.isFile() || target.name === DERIVATIVE_KEEP_FILE) {
            return null;
          }
          return {
            kind: 'file' as const,
            file: {
              absolutePath: target.absolutePath,
              relativePath: target.relativePath,
              name: target.name,
              mtimeMs: stats.mtimeMs
            }
          };
        })
      );

      for (const item of batchResults) {
        if (!item) continue;
        if (item.kind === 'dir') {
          dirQueue.push(item.relativePath);
        } else {
          candidates.push(item.file);
        }
      }
    }

    for (const candidate of candidates) {
      await onCandidate(candidate);
    }
  }
}

async function listDerivativeFiles(
  rootDir: string,
  currentRelativePath = '',
  excludeReelRemux = false,
  files: ListedDerivativeFile[] = []
): Promise<ListedDerivativeFile[]> {
  if (currentRelativePath === '') {
    await walkDerivativeFiles(rootDir, { excludeReelRemux }, async (file) => {
      files.push(file);
    });
    return files;
  }
  const currentAbsolutePath = safeJoin(rootDir, currentRelativePath);
  const entries = await fs.readdir(currentAbsolutePath, { withFileTypes: true }).catch((error: unknown) => {
    const filesystemError = error as NodeJS.ErrnoException;
    if (filesystemError.code === 'ENOENT') {
      return [];
    }

    throw error;
  });

  for (const entry of entries) {
    if (isProtectedDirectoryName(entry.name)) {
      continue;
    }
    if (entry.isSymbolicLink()) {
      continue;
    }
    const relativePath = normalizePath(`${currentRelativePath}/${entry.name}`);
    const absolutePath = safeJoin(rootDir, relativePath);

    let stats: Stats;
    try {
      stats = await fs.lstat(absolutePath);
    } catch (error) {
      const filesystemError = error as NodeJS.ErrnoException;
      if (filesystemError.code === 'ENOENT') {
        continue;
      }
      throw error;
    }

    if (stats.isSymbolicLink()) {
      continue;
    }
    if (stats.isDirectory()) {
      await listDerivativeFiles(rootDir, relativePath, excludeReelRemux, files);
      continue;
    }
    if (!stats.isFile() || entry.name === DERIVATIVE_KEEP_FILE) {
      continue;
    }
    files.push({
      absolutePath,
      relativePath,
      name: entry.name,
      mtimeMs: stats.mtimeMs
    });
  }

  return files;
}

class DerivativeMigrationService {
  isMigrationComplete(): boolean {
    if (
      appSettingsRepository.get(DERIVATIVE_STORAGE_LAYOUT_VERSION_SETTING_KEY) !== DERIVATIVE_STORAGE_LAYOUT_VERSION
      || appSettingsRepository.get(DERIVATIVE_STORAGE_MIGRATION_COMPLETE_AT_SETTING_KEY) === null
    ) {
      return false;
    }

    return imageRepository.countPendingDerivativeMigrationRows() === 0;
  }

  async ensureMigrated(options: EnsureMigratedOptions = {}): Promise<DerivativeMigrationSummary> {
    assertStoragePersistentWritable(storageService, 'derivative storage migration');
    if (this.isMigrationComplete()) {
      return {
        totalRows: 0,
        processedRows: 0,
        movedFiles: 0,
        missingFiles: 0,
        repairedFiles: 0,
        backfilledAssetKeys: 0,
        currentOperation: null,
        currentFile: null,
        currentPhaseMessage: MIGRATION_PHASE_MESSAGE,
        migratedRows: 0,
        repairedRows: 0,
        repairErrors: 0,
        complete: true
      };
    }

    let cursor = Number.parseInt(appSettingsRepository.get(DERIVATIVE_STORAGE_MIGRATION_CURSOR_SETTING_KEY) ?? '0', 10);
    if (!Number.isFinite(cursor) || cursor < 0) {
      cursor = 0;
    }

    const totalRows = imageRepository.countAll();
    let repairedRows = 0;
    let repairErrors = 0;
    let migratedRows = 0;
    const progress: DerivativeMigrationProgress = {
      totalRows,
      processedRows: cursor > 0 ? imageRepository.countUpToId(cursor) : 0,
      movedFiles: 0,
      missingFiles: 0,
      repairedFiles: 0,
      backfilledAssetKeys: 0,
      currentOperation: totalRows > 0 ? 'checking_derivatives' : null,
      currentFile: null,
      currentPhaseMessage: MIGRATION_PHASE_MESSAGE
    };
    const emitProgress = (patch: Partial<DerivativeMigrationProgress> = {}) => {
      Object.assign(progress, patch);
      options.onProgress?.({ ...progress });
    };

    emitProgress();

    for (;;) {
      const rows = imageRepository.listByIdRange(cursor, MIGRATION_BATCH_SIZE);
      if (rows.length === 0) {
        break;
      }

      for (const row of rows) {
        const currentFile = normalizePath(row.relative_path);
        emitProgress({
          currentOperation: 'checking_derivatives',
          currentFile
        });

        const rowSummary = await this.migrateRow(row, {
          onBackfilledAssetKey: () => {
            emitProgress({
              backfilledAssetKeys: progress.backfilledAssetKeys + 1,
              currentOperation: 'backfilling_asset_key',
              currentFile
            });
          },
          onThumbnailMoved: () => {
            emitProgress({
              movedFiles: progress.movedFiles + 1,
              currentOperation: 'moving_thumbnail',
              currentFile
            });
          },
          onPreviewMoved: () => {
            emitProgress({
              movedFiles: progress.movedFiles + 1,
              currentOperation: 'moving_preview',
              currentFile
            });
          }
        });

        migratedRows += 1;
        cursor = row.id;
        appSettingsRepository.set(DERIVATIVE_STORAGE_MIGRATION_CURSOR_SETTING_KEY, String(cursor));
        emitProgress({
          processedRows: progress.processedRows + 1,
          missingFiles: progress.missingFiles + rowSummary.missingFiles
        });
      }
    }

    if (progress.processedRows > 0) {
      emitProgress({
        currentOperation: 'checking_derivatives',
        currentFile: null,
        missingFiles: 0
      });

      const repairSummary = await this.repairMissingDerivatives({
        onRepairingThumbnail: (currentFile) => {
          emitProgress({
            repairedFiles: progress.repairedFiles + 1,
            currentOperation: 'repairing_thumbnail',
            currentFile
          });
        },
        onRepairingPreview: (currentFile) => {
          emitProgress({
            repairedFiles: progress.repairedFiles + 1,
            currentOperation: 'repairing_preview',
            currentFile
          });
        },
        onRegeneratingDerivatives: (currentFile, repairedFiles) => {
          if (repairedFiles === 0) {
            return;
          }

          emitProgress({
            repairedFiles: progress.repairedFiles + repairedFiles,
            currentOperation: 'regenerating_derivatives',
            currentFile
          });
        },
        onMissingFilesCounted: (missingFiles) => {
          emitProgress({
            missingFiles: progress.missingFiles + missingFiles
          });
        },
        onRepairError: async (currentFile, message, sourcePath) => {
          await options.onError?.({
            currentFile,
            operation: 'regenerating_derivatives',
            message,
            sourcePath
          });
        }
      });
      repairedRows = repairSummary.repairedRows;
      repairErrors = repairSummary.repairErrors;
    }

    appSettingsRepository.set(DERIVATIVE_STORAGE_LAYOUT_VERSION_SETTING_KEY, DERIVATIVE_STORAGE_LAYOUT_VERSION);
    appSettingsRepository.set(DERIVATIVE_STORAGE_MIGRATION_COMPLETE_AT_SETTING_KEY, nowIso());
    appSettingsRepository.remove(DERIVATIVE_STORAGE_MIGRATION_CURSOR_SETTING_KEY);

    if (
      migratedRows > 0 ||
      progress.backfilledAssetKeys > 0 ||
      progress.movedFiles > 0 ||
      progress.repairedFiles > 0 ||
      progress.missingFiles > 0 ||
      repairErrors > 0
    ) {
      const rows: Array<[label: string, value: unknown]> = [
        ['Rows', migratedRows],
        ['Asset keys backfilled', progress.backfilledAssetKeys],
        ['Derivative files moved', progress.movedFiles],
        ['Derivative files repaired', progress.repairedFiles],
        ['Rows repaired', repairedRows],
        ['Missing derivative files', progress.missingFiles]
      ];

      if (repairErrors > 0) {
        rows.push(['Derivative repair errors', repairErrors]);
      }

      log.table('Derivative storage migration complete', rows, repairErrors > 0 ? 'warning' : 'success');
    }

    const complete = repairErrors === 0 && this.isMigrationComplete();

    return {
      ...progress,
      migratedRows,
      repairedRows,
      repairErrors,
      complete
    };
  }

  async cleanupStaleDerivatives(options?: {
    videoStoryboardSoftCapBytes?: number;
  }): Promise<DerivativeCleanupSummary> {
    assertStoragePersistentWritable(storageService, 'stale derivative cleanup');
    const cutoffIso = new Date(Date.now() - STALE_DERIVATIVE_RETENTION_MS).toISOString();
    const db = databaseManager.connection;
    const hasFolderVolumeColumn = tableHasColumn(db, 'folders', 'volume_id');
    const volumeSnapshot = volumeRegistryService.probeSnapshot(db, {
      fullIdentityPreflight: true,
      requireVerifiedIdentity: true,
      readOnlyProbe: true,
      includeBackupProbe: false
    });
    const onlineVolumeIds = volumeSnapshot.hydrated
      ? volumeSnapshot.volumes.filter((entry) => entry.online).map((entry) => entry.volume.id)
      : [PRIMARY_VOLUME_ID];
    const protectedNonOnlineVolumeIds = volumeSnapshot.hydrated
      ? new Set(volumeSnapshot.volumes.filter((entry) => !entry.online).map((entry) => entry.volume.id))
      : new Set<number>();
    const onlineVolumeRoots = volumeSnapshot.hydrated
      ? volumeSnapshot.volumes
          .filter((entry) => entry.online)
          .map((entry) =>
            entry.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
              ? appConfig.galleryRoot
              : entry.volume.root_path
          )
      : [appConfig.galleryRoot];
    const volumeRootsById = listVolumeRootPathsById(db);
    const pendingRecovery = await this.inspectPendingRecoveryState(onlineVolumeRoots);
    const referenceIndex = await this.buildDerivativeReferenceIndex(
      cutoffIso,
      pendingRecovery,
      protectedNonOnlineVolumeIds,
      hasFolderVolumeColumn
    );
    const context: DerivativeCleanupContext = {
      cutoffIso,
      referenceIndex,
      pendingRecovery,
      onlineVolumeIds,
      protectedNonOnlineVolumeIds,
      lastVolumeVerifiedAtMs: new Map<number, number>(),
      hasFolderVolumeColumn,
      volumeRootsById,
      suppressDirectoryPruning: pendingRecovery.active,
      summary: {
        deletedFiles: 0,
        deletedOrphans: 0,
        deletedReelRemuxFiles: 0,
        deletedVideoStoryboardFiles: 0,
        deletedTempFiles: 0,
        skippedBusyFiles: 0,
        warningCount: 0
      },
      busyKeys: new Set<string>()
    };
    const softDeletedHandledKeys = new Set<string>();

    // Layer 1: Only collect soft-deleted derivative candidates belonging to currently online volumes.
    for (const candidate of imageRepository.listSoftDeletedDerivativeCandidates(cutoffIso, onlineVolumeIds)) {
      await this.collectExpiredSoftDeletedPair(appConfig.thumbnailsDir, 'thumbnail', candidate.thumbnail_path, context, softDeletedHandledKeys);
      await this.collectExpiredSoftDeletedPair(appConfig.previewsDir, 'preview', candidate.preview_path, context, softDeletedHandledKeys);
    }

    await this.sweepDerivativeRoot(appConfig.thumbnailsDir, 'thumbnail', false, context);
    await this.sweepDerivativeRoot(appConfig.previewsDir, 'preview', true, context);
    await this.cleanupStaleReelRemuxes(context);
    await this.cleanupStaleVideoStoryboards(context, options?.videoStoryboardSoftCapBytes);

    const { summary } = context;

    appSettingsRepository.set(STALE_DERIVATIVE_GC_LAST_RUN_AT_SETTING_KEY, nowIso());
    if (
      summary.deletedFiles > 0 ||
      summary.deletedOrphans > 0 ||
      summary.deletedReelRemuxFiles > 0 ||
      summary.deletedVideoStoryboardFiles > 0 ||
      summary.deletedTempFiles > 0 ||
      summary.warningCount > 0
    ) {
      const rows: Array<[label: string, value: unknown]> = [
        ['Deleted referenced files', summary.deletedFiles],
        ['Deleted orphan files', summary.deletedOrphans]
      ];
      if (summary.deletedReelRemuxFiles > 0) {
        rows.push(['Deleted reel remux files', summary.deletedReelRemuxFiles]);
      }
      if (summary.deletedVideoStoryboardFiles > 0) {
        rows.push(['Deleted video storyboard files', summary.deletedVideoStoryboardFiles]);
      }
      if (summary.deletedTempFiles > 0) {
        rows.push(['Deleted temporary files', summary.deletedTempFiles]);
      }
      if (summary.skippedBusyFiles > 0) {
        rows.push(['Skipped busy files', summary.skippedBusyFiles]);
      }
      log.table(
        'Stale derivative cleanup complete',
        rows,
        summary.warningCount > 0 ? 'warning' : 'success'
      );
    }

    return summary;
  }

  private async migrateRow(
    row: ImageRecord,
    callbacks: {
      onBackfilledAssetKey?: () => void;
      onThumbnailMoved?: () => void;
      onPreviewMoved?: () => void;
    } = {}
  ): Promise<{ missingFiles: number }> {
    let assetKey = row.asset_key;

    if (!assetKey) {
      assetKey = generateAssetKey();
      imageRepository.updateAssetKey(row.id, assetKey);
      callbacks.onBackfilledAssetKey?.();
    }

    const mediaType = row.media_type ?? getMediaTypeFromExtension(row.extension || path.extname(row.relative_path));
    const nextThumbnailPath = getThumbnailPathForAssetKey(assetKey);
    const nextPreviewPath = getPreviewPathForAssetKey(assetKey, mediaType);

    let missingFiles = 0;

    const thumbnailMoved = await this.migrateDerivativeFile(appConfig.thumbnailsDir, row.thumbnail_path, nextThumbnailPath);
    if (thumbnailMoved > 0) {
      callbacks.onThumbnailMoved?.();
    }

    const previewMoved = await this.migrateDerivativeFile(appConfig.previewsDir, row.preview_path, nextPreviewPath);
    if (previewMoved > 0) {
      callbacks.onPreviewMoved?.();
    }

    const nextThumbnailExists = await isNonemptyDerivative(safeJoin(appConfig.thumbnailsDir, nextThumbnailPath));
    const nextPreviewExists = await isNonemptyDerivative(safeJoin(appConfig.previewsDir, nextPreviewPath));
    const resolvedThumbnailPath = nextThumbnailExists ? nextThumbnailPath : row.thumbnail_path;
    const resolvedPreviewPath = nextPreviewExists ? nextPreviewPath : row.preview_path;

    if (!nextThumbnailExists) {
      missingFiles += 1;
    }

    if (!nextPreviewExists) {
      missingFiles += 1;
    }

    if (row.thumbnail_path !== resolvedThumbnailPath || row.preview_path !== resolvedPreviewPath) {
      imageRepository.updateDerivativePaths(row.id, resolvedThumbnailPath, resolvedPreviewPath);
    }

    return {
      missingFiles
    };
  }

  private async repairMissingDerivatives(
    callbacks: {
      onRepairingThumbnail?: (currentFile: string) => void;
      onRepairingPreview?: (currentFile: string) => void;
      onRegeneratingDerivatives?: (currentFile: string, repairedFiles: number) => void;
      onMissingFilesCounted?: (missingFiles: number) => void;
      onRepairError?: (currentFile: string, message: string, sourcePath: string | null) => void | Promise<void>;
    } = {}
  ): Promise<MissingDerivativeRepairSummary> {
    let repairedFiles = 0;
    let repairedRows = 0;
    let missingFiles = 0;
    let repairErrors = 0;

    const onlineVolumeIds = volumeResolver.getOnlineVolumeIds(undefined, { requireVerifiedIdentity: false });
    // Track 1 #4: Keyset-paginated batch loading (PK order, zero temp B-tree, bounded V8 heap
    // across 600k-1.2M images instead of materializing all ImageRecord rows with exif_json).
    let afterId = 0;
    for (;;) {
      const batch = imageRepository.listActiveForVolumesBatch(
        onlineVolumeIds,
        afterId,
        REPAIR_MISSING_DERIVATIVES_BATCH_SIZE
      );
      if (batch.length === 0) {
        break;
      }
      for (const row of batch) {
        afterId = row.id;
        const currentFile = normalizePath(row.relative_path);
        let fatalRepairError: string | null = null;

        try {
          const repairSummary = await this.repairRow(row, {
            onRepairingThumbnail: () => {
              callbacks.onRepairingThumbnail?.(currentFile);
            },
            onRepairingPreview: () => {
              callbacks.onRepairingPreview?.(currentFile);
            },
            onRegeneratingDerivatives: (repairedFiles) => {
              callbacks.onRegeneratingDerivatives?.(currentFile, repairedFiles);
            }
          });

          if (repairSummary.regenerationError) {
            repairErrors += 1;
            await callbacks.onRepairError?.(
              currentFile,
              repairSummary.regenerationError.message,
              repairSummary.regenerationError.sourcePath
            );
            logDerivativeRepairFailure(
              currentFile,
              repairSummary.regenerationError.sourcePath,
              repairSummary.regenerationError.message,
              repairSummary.regenerationError.error
            );

            if (appConfig.scanMediaErrorMode === 'fail') {
              fatalRepairError = `${currentFile}: ${repairSummary.regenerationError.message}`;
            }
          }

          repairedFiles += repairSummary.repairedFiles;
          repairedRows += repairSummary.repaired ? 1 : 0;
          missingFiles += repairSummary.missingFiles;
          callbacks.onMissingFilesCounted?.(repairSummary.missingFiles);
        } catch (error) {
          const message = getErrorMessage(error);

          repairErrors += 1;
          await callbacks.onRepairError?.(currentFile, message, null);
          logDerivativeRepairFailure(currentFile, null, message, error);

          if (appConfig.scanMediaErrorMode === 'fail') {
            throw new Error(`${currentFile}: ${message}`);
          }
        }

        if (fatalRepairError) {
          throw new Error(fatalRepairError);
        }
      }
      if (batch.length < REPAIR_MISSING_DERIVATIVES_BATCH_SIZE) {
        break;
      }
    }

    return {
      repairedFiles,
      repairedRows,
      missingFiles,
      repairErrors
    };
  }

  private async repairRow(
    row: ImageRecord,
    callbacks: {
      onRepairingThumbnail?: () => void;
      onRepairingPreview?: () => void;
      onRegeneratingDerivatives?: (repairedFiles: number) => void;
    } = {}
  ): Promise<{ repairedFiles: number; missingFiles: number; repaired: boolean; regenerationError: RepairRowError | null }> {
    let assetKey = row.asset_key;
    let repairedFiles = 0;
    let regenerationError: RepairRowError | null = null;

    if (!assetKey) {
      assetKey = generateAssetKey();
      imageRepository.updateAssetKey(row.id, assetKey);
    }

    const mediaType = row.media_type ?? getMediaTypeFromExtension(row.extension || path.extname(row.relative_path));
    const targetThumbnailPath = getThumbnailPathForAssetKey(assetKey);
    const targetPreviewPath = getPreviewPathForAssetKey(assetKey, mediaType);

    const repairedThumbnail = await this.promoteDerivativeCandidate(
      appConfig.thumbnailsDir,
      targetThumbnailPath,
      this.uniqueDerivativePaths([
        row.thumbnail_path,
        ...LEGACY_DERIVATIVE_STORAGE_LAYOUT_VERSIONS.map((layoutVersion) => getThumbnailPathForAssetKey(assetKey, layoutVersion)),
        getThumbnailRelativePath(row.relative_path)
      ])
    );
    if (repairedThumbnail > 0) {
      repairedFiles += repairedThumbnail;
      callbacks.onRepairingThumbnail?.();
    }

    const repairedPreview = await this.promoteDerivativeCandidate(
      appConfig.previewsDir,
      targetPreviewPath,
      this.uniqueDerivativePaths([
        row.preview_path,
        ...LEGACY_DERIVATIVE_STORAGE_LAYOUT_VERSIONS.map((layoutVersion) => getPreviewPathForAssetKey(assetKey, mediaType, layoutVersion)),
        getPreviewRelativePath(row.relative_path, mediaType)
      ])
    );
    if (repairedPreview > 0) {
      repairedFiles += repairedPreview;
      callbacks.onRepairingPreview?.();
    }

    const thumbnailAbsolutePath = safeJoin(appConfig.thumbnailsDir, targetThumbnailPath);
    const previewAbsolutePath = safeJoin(appConfig.previewsDir, targetPreviewPath);
    let sourcePath: string | null = null;
    try {
      sourcePath = volumeResolver.assertOnlineLocalPathForImage(row).absolutePath;
    } catch {
      sourcePath = null;
    }

    const sourceExists = sourcePath ? await fileExists(sourcePath) : false;
    const thumbnailExistsBeforeGenerate = await isNonemptyDerivative(thumbnailAbsolutePath);
    const previewExistsBeforeGenerate = await isNonemptyDerivative(previewAbsolutePath);

    if ((!thumbnailExistsBeforeGenerate || !previewExistsBeforeGenerate) && sourcePath && sourceExists) {
      try {
        const derivatives = await generateDerivatives(sourcePath, row.relative_path, false, {
          thumbnailPath: targetThumbnailPath,
          previewPath: targetPreviewPath
        });
        const regeneratedFiles = Number(derivatives.generatedThumbnail) + Number(derivatives.generatedPreview);
        if (regeneratedFiles > 0) {
          repairedFiles += regeneratedFiles;
          callbacks.onRegeneratingDerivatives?.(regeneratedFiles);
        }
      } catch (error) {
        regenerationError = {
          message: getErrorMessage(error),
          sourcePath,
          error
        };
      }
    }

    const thumbnailExists = await isNonemptyDerivative(thumbnailAbsolutePath);
    const previewExists = await isNonemptyDerivative(previewAbsolutePath);
    const resolvedThumbnailPath = thumbnailExists ? targetThumbnailPath : row.thumbnail_path;
    const resolvedPreviewPath = previewExists ? targetPreviewPath : row.preview_path;

    if (row.thumbnail_path !== resolvedThumbnailPath || row.preview_path !== resolvedPreviewPath) {
      imageRepository.updateDerivativePaths(row.id, resolvedThumbnailPath, resolvedPreviewPath);
    }

    let missingFiles = 0;
    if (!(await isNonemptyDerivative(safeJoin(appConfig.thumbnailsDir, resolvedThumbnailPath)))) {
      missingFiles += 1;
    }

    if (!(await isNonemptyDerivative(safeJoin(appConfig.previewsDir, resolvedPreviewPath)))) {
      missingFiles += 1;
    }

    return {
      repairedFiles,
      missingFiles,
      regenerationError,
      repaired:
        repairedFiles > 0 ||
        row.thumbnail_path !== resolvedThumbnailPath ||
        row.preview_path !== resolvedPreviewPath
    };
  }

  private async migrateDerivativeFile(rootDir: string, currentPath: string, nextPath: string): Promise<number> {
    if (!currentPath || !nextPath) {
      return 0;
    }

    const currentAbsolutePath = safeJoin(rootDir, currentPath);
    const nextAbsolutePath = safeJoin(rootDir, nextPath);
    if (
      containsProtectedDirectorySegment(rootDir, currentAbsolutePath) ||
      containsProtectedDirectorySegment(rootDir, nextAbsolutePath)
    ) {
      return 0;
    }

    if (normalizeDerivativeOutputLockKey(currentAbsolutePath) === normalizeDerivativeOutputLockKey(nextAbsolutePath)) {
      return 0;
    }

    return withDerivativeOutputWritePair(currentAbsolutePath, nextAbsolutePath, async () => {
      const currentStampPath = derivativeStampPath(currentAbsolutePath);
      const nextStampPath = derivativeStampPath(nextAbsolutePath);

      if (
        await hasSymlinkSegmentWithinRoot(rootDir, currentAbsolutePath) ||
        await hasSymlinkSegmentWithinRoot(rootDir, currentStampPath) ||
        await hasSymlinkSegmentWithinRoot(rootDir, nextAbsolutePath) ||
        await hasSymlinkSegmentWithinRoot(rootDir, nextStampPath)
      ) {
        return 0;
      }

      const [srcAssetEntry, srcStampEntry, dstAssetEntry, dstStampEntry] = await Promise.all([
        lstatEntryIfPresent(currentAbsolutePath),
        lstatEntryIfPresent(currentStampPath),
        lstatEntryIfPresent(nextAbsolutePath),
        lstatEntryIfPresent(nextStampPath)
      ]);
      if (
        !isRegularFileEntry(srcAssetEntry) ||
        !isRegularFileEntry(srcStampEntry) ||
        !isRegularFileEntry(dstAssetEntry) ||
        !isRegularFileEntry(dstStampEntry)
      ) {
        return 0;
      }

      const dstHasNonemptyAsset = dstAssetEntry !== null && dstAssetEntry.size > 0;
      const srcHasNonemptyAsset = srcAssetEntry !== null && srcAssetEntry.size > 0;

      // Target asset already exists and is non-empty: never clobber an existing target stamp.
      if (dstHasNonemptyAsset) {
        let removedOrMovedSource = false;

        if (srcAssetEntry !== null) {
          // Both source and destination exist: source is obsolete; remove source + source stamp only.
          const assetOutcome = await removeFileIfPresent(currentAbsolutePath, {
            tolerateBusy: true,
            onBusy: (error) => logDerivativeBusyWarning('migrate-cleanup-source', currentAbsolutePath, error)
          });
          if (assetOutcome === 'deleted') {
            removedOrMovedSource = true;
          }
          if (srcStampEntry !== null && assetOutcome !== 'busy') {
            const stampOutcome = await removeFileIfPresent(currentStampPath, {
              tolerateBusy: true,
              onBusy: (error) => logDerivativeBusyWarning('migrate-cleanup-source-stamp', currentStampPath, error)
            });
            if (stampOutcome === 'deleted') {
              removedOrMovedSource = true;
            }
          }
        } else if (srcStampEntry !== null) {
          if (dstStampEntry === null) {
            // Interrupted retry right after asset rename: promote source stamp ONLY if it matches destination stat.
            const parsedSrcStamp = await readDerivativeStampFile(currentStampPath);
            const matchesDestination =
              parsedSrcStamp !== null &&
              parsedSrcStamp.size === dstAssetEntry.size &&
              parsedSrcStamp.mtimeMs === dstAssetEntry.mtimeMs;
            if (matchesDestination) {
              const renameOutcome = await renameFileSafely(currentStampPath, nextStampPath, (error) => {
                logDerivativeBusyWarning('migrate-retry-stamp', currentStampPath, error);
              });
              if (renameOutcome === 'renamed') {
                removedOrMovedSource = true;
              }
            } else {
              const stampOutcome = await removeFileIfPresent(currentStampPath, {
                tolerateBusy: true,
                onBusy: (error) => logDerivativeBusyWarning('migrate-cleanup-stale-stamp', currentStampPath, error)
              });
              if (stampOutcome === 'deleted') {
                removedOrMovedSource = true;
              }
            }
          } else {
            // Destination already has its own stamp: drop obsolete source stamp without clobbering destination.
            const stampOutcome = await removeFileIfPresent(currentStampPath, {
              tolerateBusy: true,
              onBusy: (error) => logDerivativeBusyWarning('migrate-cleanup-obsolete-stamp', currentStampPath, error)
            });
            if (stampOutcome === 'deleted') {
              removedOrMovedSource = true;
            }
          }
        }

        if (removedOrMovedSource) {
          await pruneEmptyDirectories(rootDir, path.dirname(currentAbsolutePath));
        }

        return 0;
      }

      // Source asset is missing or 0 bytes: never promote an empty file or stray sidecar.
      if (!srcHasNonemptyAsset) {
        if (srcStampEntry !== null) {
          const outcome = await removeFileIfPresent(currentStampPath, {
            tolerateBusy: true,
            onBusy: (error) => logDerivativeBusyWarning('migrate-cleanup-sidecar-only', currentStampPath, error)
          });
          if (outcome === 'deleted') {
            await pruneEmptyDirectories(rootDir, path.dirname(currentAbsolutePath));
          }
        }

        return 0;
      }

      // Empty (0-byte) destination placeholder: discard it so a valid non-empty source can replace it.
      if (dstAssetEntry !== null && dstAssetEntry.size === 0) {
        const emptyDstOutcome = await removeFileIfPresent(nextAbsolutePath, {
          tolerateBusy: true,
          onBusy: (error) => logDerivativeBusyWarning('migrate-cleanup-empty-destination', nextAbsolutePath, error)
        });
        if (emptyDstOutcome === 'busy') {
          return 0;
        }
        if (dstStampEntry !== null) {
          await removeFileIfPresent(nextStampPath, {
            tolerateBusy: true,
            onBusy: (error) => logDerivativeBusyWarning('migrate-cleanup-empty-destination-stamp', nextStampPath, error)
          });
        }
      }

      // Verify source stamp against source asset BEFORE moving asset.
      const parsedSourceStamp = srcStampEntry !== null ? await readDerivativeStampFile(currentStampPath) : null;
      const sourceStampMatches =
        parsedSourceStamp !== null &&
        parsedSourceStamp.size === srcAssetEntry.size &&
        parsedSourceStamp.mtimeMs === srcAssetEntry.mtimeMs;

      await fs.mkdir(path.dirname(nextAbsolutePath), { recursive: true });
      const moveOutcome = await renameFileSafely(currentAbsolutePath, nextAbsolutePath, (error) => {
        logDerivativeBusyWarning('migrate-rename-asset', currentAbsolutePath, error);
      });
      if (moveOutcome !== 'renamed') {
        return 0;
      }

      // Verify destination asset stat AFTER rename before moving the sidecar.
      const movedDstStat = await lstatRegularFileIfPresent(nextAbsolutePath);
      const destinationStampMatches =
        sourceStampMatches &&
        movedDstStat !== null &&
        parsedSourceStamp.size === movedDstStat.size &&
        parsedSourceStamp.mtimeMs === movedDstStat.mtimeMs;

      if (destinationStampMatches) {
        const stampOutcome = await renameFileSafely(currentStampPath, nextStampPath, (error) => {
          logDerivativeBusyWarning('migrate-rename-stamp', currentStampPath, error);
        });
        if (stampOutcome !== 'renamed' && dstStampEntry !== null) {
          await removeFileIfPresent(nextStampPath, {
            tolerateBusy: true,
            onBusy: (error) => logDerivativeBusyWarning('migrate-discard-stray-target-stamp', nextStampPath, error)
          });
        }
      } else {
        if (srcStampEntry !== null) {
          await removeFileIfPresent(currentStampPath, {
            tolerateBusy: true,
            onBusy: (error) => logDerivativeBusyWarning('migrate-discard-mismatched-stamp', currentStampPath, error)
          });
        }
        if (dstStampEntry !== null) {
          await removeFileIfPresent(nextStampPath, {
            tolerateBusy: true,
            onBusy: (error) => logDerivativeBusyWarning('migrate-discard-stray-target-stamp', nextStampPath, error)
          });
        }
      }

      await pruneEmptyDirectories(rootDir, path.dirname(currentAbsolutePath));
      return 1;
    });
  }

  private async promoteDerivativeCandidate(rootDir: string, targetPath: string, candidates: string[]): Promise<number> {
    if (await isNonemptyDerivative(safeJoin(rootDir, targetPath))) {
      return 0;
    }

    for (const candidatePath of candidates) {
      if (!candidatePath || candidatePath === targetPath) {
        continue;
      }

      const movedFiles = await this.migrateDerivativeFile(rootDir, candidatePath, targetPath);
      if (movedFiles > 0 || await isNonemptyDerivative(safeJoin(rootDir, targetPath))) {
        return movedFiles;
      }
    }

    return 0;
  }

  private uniqueDerivativePaths(paths: string[]): string[] {
    return [...new Set(paths.filter(Boolean).map((value) => normalizePath(value)))];
  }

  private isVolumeCurrentlyProtectedNonOnline(
    volumeId: number,
    context: DerivativeCleanupContext
  ): boolean {
    if (context.protectedNonOnlineVolumeIds.has(volumeId)) {
      return true;
    }
    // Live verified identity re-check inside output write lock (W6-21-01 + Track 1 #5):
    // Targeted probeVolumeById (ZERO sibling-volume or BACKUP_ROOT disk I/O), throttled to
    // 250ms per volume outside NODE_ENV=test so bulk expired-file deletion never probes 10,000x
    // while still catching mid-GC disk disconnect/swap promptly (0ms in test for deterministic spy checks).
    const nowMs = Date.now();
    const minIntervalMs = appConfig.nodeEnv === 'test' ? 0 : GC_IN_LOCK_VOLUME_RECHECK_INTERVAL_MS;
    const lastVerifiedAt = context.lastVolumeVerifiedAtMs.get(volumeId);
    if (minIntervalMs > 0 && lastVerifiedAt !== undefined && (nowMs - lastVerifiedAt) < minIntervalMs) {
      return false;
    }
    const db = databaseManager.connection;
    if (!volumeRegistryService.verifyVolumeOnlineUnderLock(db, volumeId)) {
      context.protectedNonOnlineVolumeIds.add(volumeId);
      return true;
    }
    context.lastVolumeVerifiedAtMs.set(volumeId, nowMs);
    return false;
  }

  private async inspectPendingRecoveryState(onlineVolumeRoots: string[]): Promise<PendingRecoveryState> {
    const protectedThumbnails = new Set<string>();
    const protectedPreviews = new Set<string>();
    let active = false;

    const rememberProtectedEntry = (root: unknown, relativePath: unknown): void => {
      if (typeof relativePath !== 'string' || relativePath.length === 0) {
        return;
      }
      const normalizedKey = normalizeReferenceKey(stripDerivativeStampSuffix(relativePath));
      if (root === 'thumbnails') {
        protectedThumbnails.add(normalizedKey);
      } else if (root === 'previews') {
        protectedPreviews.add(normalizedKey);
      }
    };

    // Layer 5A: protect all active/pending 2PC deletion operations regardless of volume online state.
    const pendingOps = databaseManager.connection.prepare(
      `SELECT operation_id, state, payload_json
       FROM removal_operations
       WHERE state IN ('executing', 'committed', 'cleanup_pending', 'recovery_pending')`
    ).all() as Array<{ operation_id: string; state: string; payload_json?: string }>;

    if (pendingOps.length > 0) {
      active = true;
      for (const op of pendingOps) {
        if (typeof op.payload_json !== 'string' || op.payload_json.length === 0) {
          continue;
        }
        try {
          const payload = JSON.parse(op.payload_json) as {
            snapshot?: { files?: Array<{ root?: unknown; relativePath?: unknown }> };
          };
          if (Array.isArray(payload?.snapshot?.files)) {
            for (const file of payload.snapshot.files) {
              rememberProtectedEntry(file?.root, file?.relativePath);
            }
          }
        } catch {
          // Conservative: active is already true.
        }
      }
    }

    // Layer 5B: protect persistent cache quarantine directories under THUMBNAILS_DIR / PREVIEWS_DIR.
    for (const cacheRoot of [appConfig.thumbnailsDir, appConfig.previewsDir]) {
      const quarantineFilesDir = path.join(cacheRoot, PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME, 'files');
      if (await hasSymlinkSegmentWithinRoot(cacheRoot, quarantineFilesDir)) {
        active = true;
        continue;
      }
      const qStat = await lstatEntryIfPresent(quarantineFilesDir);
      if (qStat === null) {
        continue;
      }
      if (qStat.isSymbolicLink() || !qStat.isDirectory()) {
        active = true;
        continue;
      }
      const qEntries = await fs.readdir(quarantineFilesDir, { withFileTypes: true }).catch(() => []);
      if (qEntries.length > 0) {
        active = true;
      }
    }

    // Layer 5C: scan 2PC journals across ALL currently online volume roots (never blocking on offline volumes).
    const seenRoots = new Set<string>();
    for (const volumeRoot of onlineVolumeRoots) {
      const rootKey = normalizeFsKey(volumeRoot);
      if (seenRoots.has(rootKey)) {
        continue;
      }
      seenRoots.add(rootKey);

      const journalsDir = path.join(
        volumeRoot,
        PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME,
        'journals'
      );

      if (await hasSymlinkSegmentWithinRoot(volumeRoot, journalsDir)) {
        active = true;
        continue;
      }

      const journalsDirStat = await lstatEntryIfPresent(journalsDir);
      if (journalsDirStat === null) {
        continue;
      }
      if (journalsDirStat.isSymbolicLink() || !journalsDirStat.isDirectory()) {
        active = true;
        continue;
      }

      const entries = await fs.readdir(journalsDir, { withFileTypes: true }).catch((error: unknown) => {
        const filesystemError = error as NodeJS.ErrnoException;
        if (filesystemError.code === 'ENOENT') {
          return [];
        }

        throw error;
      });

      for (const entry of entries) {
        if (!entry.name.toLowerCase().endsWith('.json')) {
          continue;
        }

        active = true;
        if (entry.isSymbolicLink()) {
          continue;
        }

        const journalPath = path.join(journalsDir, entry.name);
        const journalStat = await lstatEntryIfPresent(journalPath);
        if (journalStat === null || journalStat.isSymbolicLink() || !journalStat.isFile()) {
          continue;
        }

        try {
          const parsed = JSON.parse(await fs.readFile(journalPath, 'utf8')) as {
            entries?: Array<{ root?: unknown; originalRelativePath?: unknown }>;
          };
          if (Array.isArray(parsed?.entries)) {
            for (const item of parsed.entries) {
              rememberProtectedEntry(item?.root, item?.originalRelativePath);
            }
          }
        } catch {
          // Corrupt or unreadable journal: conservatively treat recovery as active.
          active = true;
        }
      }
    }

    return { active, protectedThumbnails, protectedPreviews };
  }

  private loadActiveTrashedImageIds(): Set<number> {
    const conn = databaseManager.connection;
    const trashedIds = new Set<number>();

    for (const row of conn
      .prepare('SELECT image_id FROM media_trash_entries WHERE active = 1')
      .iterate() as Iterable<{ image_id: number }>) {
      trashedIds.add(row.image_id);
    }

    for (const row of conn
      .prepare(
        `SELECT DISTINCT pi.image_id
         FROM work_removals wr
         CROSS JOIN archive_catalog_local_works l ON l.work_id = wr.work_id AND l.post_id IS NOT NULL
         CROSS JOIN post_items pi ON pi.post_id = l.post_id
         WHERE wr.state = 'trashed'`
      )
      .iterate() as Iterable<{ image_id: number }>) {
      trashedIds.add(row.image_id);
    }

    for (const row of conn
      .prepare(
        `SELECT DISTINCT pi.image_id
         FROM work_removals wr
         CROSS JOIN work_removal_paths wrp ON wrp.work_id = wr.work_id
         CROSS JOIN posts p ON p.source_path = wrp.relative_path
         CROSS JOIN folders f ON f.id = p.folder_id
           AND COALESCE(wrp.volume_id, 1) = COALESCE(f.volume_id, 1)
         CROSS JOIN post_items pi ON pi.post_id = p.id
         WHERE wr.state = 'trashed'`
      )
      .iterate() as Iterable<{ image_id: number }>) {
      trashedIds.add(row.image_id);
    }

    return trashedIds;
  }

  private async buildDerivativeReferenceIndex(
    cutoffIso: string,
    pendingRecovery: PendingRecoveryState,
    protectedNonOnlineVolumeIds: Set<number>,
    hasFolderVolumeColumn: boolean
  ): Promise<DerivativeReferenceIndex> {
    const trashedImageIds = this.loadActiveTrashedImageIds();
    const retainedThumbnails = new Set<string>(pendingRecovery.protectedThumbnails);
    const retainedPreviews = new Set<string>(pendingRecovery.protectedPreviews);
    const thumbnailCaseVariantIds = new Map<string, number[]>();
    const previewCaseVariantIds = new Map<string, number[]>();
    const trackCaseVariants = process.platform === 'win32';

    const recordCaseVariant = (
      map: Map<string, number[]>,
      rawPath: string,
      normalizedKey: string,
      id: number
    ): void => {
      if (!trackCaseVariants) {
        return;
      }
      const posixPath = normalizePath(rawPath).replace(/^\/+/, '');
      if (posixPath !== normalizedKey) {
        const existing = map.get(normalizedKey);
        if (existing) {
          existing.push(id);
        } else {
          map.set(normalizedKey, [id]);
        }
      }
    };

    // Layer 2 + Track 1 #5: force retained = true for every derivative row owned by any non-online
    // volume, processing in 10k keyset chunks with setImmediate yields so 600k-1.2M row index builds
    // never block the Node.js event loop for multi-second stalls.
    const stmt = databaseManager.connection.prepare(
      hasFolderVolumeColumn
        ? `SELECT i.id, i.thumbnail_path, i.preview_path, i.is_deleted, i.deleted_at, f.volume_id
           FROM images i
           JOIN folders f ON f.id = i.folder_id
           WHERE i.id > ?
           ORDER BY i.id ASC
           LIMIT ?`
        : `SELECT id, thumbnail_path, preview_path, is_deleted, deleted_at, ${PRIMARY_VOLUME_ID} AS volume_id
           FROM images
           WHERE id > ?
           ORDER BY id ASC
           LIMIT ?`
    );

    let afterId = 0;
    for (;;) {
      const batch = stmt.all(afterId, GC_REFERENCE_INDEX_BATCH_SIZE) as unknown as StreamedImageReferenceRow[];
      if (batch.length === 0) {
        break;
      }
      for (const row of batch) {
        afterId = row.id;
        const retained =
          protectedNonOnlineVolumeIds.has(row.volume_id) ||
          row.is_deleted === 0 ||
          trashedImageIds.has(row.id) ||
          !row.deleted_at ||
          row.deleted_at > cutoffIso;

        if (row.thumbnail_path) {
          const thumbKey = normalizeReferenceKey(row.thumbnail_path);
          if (retained) {
            retainedThumbnails.add(thumbKey);
          }
          recordCaseVariant(thumbnailCaseVariantIds, row.thumbnail_path, thumbKey, row.id);
        }

        if (row.preview_path) {
          const previewKey = normalizeReferenceKey(row.preview_path);
          if (retained) {
            retainedPreviews.add(previewKey);
          }
          recordCaseVariant(previewCaseVariantIds, row.preview_path, previewKey, row.id);
        }
      }
      if (batch.length < GC_REFERENCE_INDEX_BATCH_SIZE) {
        break;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    return {
      retainedThumbnails,
      retainedPreviews,
      thumbnailCaseVariantIds,
      previewCaseVariantIds
    };
  }

  private isImageRetainedByActiveTrash(imageId: number): boolean {
    const row = databaseManager.connection.prepare(
      `
      SELECT 1 AS retained
      WHERE EXISTS(
        SELECT 1 FROM media_trash_entries m
        WHERE m.image_id = ? AND m.active = 1
      )
      OR EXISTS(
        SELECT 1 FROM post_items pi
        JOIN archive_catalog_local_works lw ON lw.post_id = pi.post_id
        JOIN work_removals wr ON wr.work_id = lw.work_id
        WHERE pi.image_id = ? AND wr.state = 'trashed'
      )
      OR EXISTS(
        SELECT 1 FROM post_items pi
        JOIN posts p ON p.id = pi.post_id
        JOIN folders f ON f.id = p.folder_id
        JOIN work_removal_paths wrp ON wrp.relative_path = p.source_path
          AND COALESCE(wrp.volume_id, 1) = COALESCE(f.volume_id, 1)
        JOIN work_removals wr ON wr.work_id = wrp.work_id
        WHERE pi.image_id = ? AND wr.state = 'trashed'
      )
      `
    ).get(imageId, imageId, imageId) as { retained: number } | undefined;

    return row !== undefined;
  }

  private getFreshDerivativeReferenceState(
    kind: DerivativeKind,
    assetRelativePath: string,
    context: DerivativeCleanupContext
  ): boolean {
    const normalizedKey = normalizeReferenceKey(assetRelativePath);
    const protectedPaths =
      kind === 'thumbnail' ? context.pendingRecovery.protectedThumbnails : context.pendingRecovery.protectedPreviews;
    if (protectedPaths.has(normalizedKey)) {
      return true;
    }

    const column = kind === 'thumbnail' ? 'thumbnail_path' : 'preview_path';
    const caseVariantIds =
      kind === 'thumbnail' ? context.referenceIndex.thumbnailCaseVariantIds : context.referenceIndex.previewCaseVariantIds;
    const candidates = buildExactPathCandidates(assetRelativePath);
    const pathPlaceholders = candidates.map(() => '?').join(', ');
    const extraIds = process.platform === 'win32' ? (caseVariantIds.get(normalizedKey) ?? []) : [];

    let rows: FreshDerivativeRow[];
    if (extraIds.length === 0) {
      rows = databaseManager.connection.prepare(
        context.hasFolderVolumeColumn
          ? `SELECT images.id, images.is_deleted, images.deleted_at, folders.volume_id
             FROM images
             JOIN folders ON folders.id = images.folder_id
             WHERE ${column} IN (${pathPlaceholders})`
          : `SELECT id, is_deleted, deleted_at, ${PRIMARY_VOLUME_ID} AS volume_id
             FROM images
             WHERE ${column} IN (${pathPlaceholders})`
      ).all(...candidates) as unknown as FreshDerivativeRow[];
    } else {
      const idPlaceholders = extraIds.map(() => '?').join(', ');
      const rawRows = databaseManager.connection.prepare(
        context.hasFolderVolumeColumn
          ? `SELECT images.id, images.${column} AS derivative_path, images.is_deleted, images.deleted_at, folders.volume_id
             FROM images
             JOIN folders ON folders.id = images.folder_id
             WHERE ${column} IN (${pathPlaceholders}) OR images.id IN (${idPlaceholders})`
          : `SELECT id, ${column} AS derivative_path, is_deleted, deleted_at, ${PRIMARY_VOLUME_ID} AS volume_id
             FROM images
             WHERE ${column} IN (${pathPlaceholders}) OR id IN (${idPlaceholders})`
      ).all(...candidates, ...extraIds) as unknown as Array<FreshDerivativeRow & { derivative_path: string }>;
      rows = rawRows.filter((row) => normalizeReferenceKey(row.derivative_path) === normalizedKey);
    }

    // Layer 3: live in-lock non-online volume re-check protects against mid-GC disk disconnects.
    for (const row of rows) {
      if (this.isVolumeCurrentlyProtectedNonOnline(row.volume_id, context)) {
        return true;
      }
      if (row.is_deleted === 0 || !row.deleted_at || row.deleted_at > context.cutoffIso) {
        return true;
      }
      if (this.isImageRetainedByActiveTrash(row.id)) {
        return true;
      }
    }

    return false;
  }

  private async collectStalePairUnderLock(options: {
    pruneRootDir: string;
    assetAbsolutePath: string;
    evaluateRetention: () => PairRetentionEvaluation;
    minRetentionMs?: number;
    counterField: 'deletedFiles' | 'deletedOrphans' | 'deletedReelRemuxFiles' | 'deletedVideoStoryboardFiles';
    handledKeys: Set<string>;
    context: DerivativeCleanupContext;
  }): Promise<void> {
    const { pruneRootDir, assetAbsolutePath, evaluateRetention, counterField, handledKeys, context } = options;
    const pairKey = normalizeFsKey(assetAbsolutePath);
    if (handledKeys.has(pairKey) || context.busyKeys.has(pairKey)) {
      return;
    }

    const stampAbsolutePath = derivativeStampPath(assetAbsolutePath);
    if (
      containsProtectedDirectorySegment(pruneRootDir, assetAbsolutePath) ||
      containsProtectedDirectorySegment(pruneRootDir, stampAbsolutePath)
    ) {
      return;
    }

    if (
      await hasSymlinkSegmentWithinRoot(pruneRootDir, assetAbsolutePath) ||
      await hasSymlinkSegmentWithinRoot(pruneRootDir, stampAbsolutePath)
    ) {
      handledKeys.add(pairKey);
      return;
    }

    const [preAssetStat, preStampStat] = await Promise.all([
      lstatRegularFileIfPresent(assetAbsolutePath),
      lstatRegularFileIfPresent(stampAbsolutePath)
    ]);
    if (preAssetStat === null && preStampStat === null) {
      handledKeys.add(pairKey);
      return;
    }

    const minRetentionMs = options.minRetentionMs ?? STALE_DERIVATIVE_RETENTION_MS;
    const preCutoffMs = Date.now() - minRetentionMs;
    if (
      (preAssetStat !== null && preAssetStat.mtimeMs > preCutoffMs) ||
      (preStampStat !== null && preStampStat.mtimeMs > preCutoffMs)
    ) {
      return;
    }

    await withDerivativeOutputWrite(assetAbsolutePath, async () => {
      if (handledKeys.has(pairKey) || context.busyKeys.has(pairKey)) {
        return;
      }

      if (
        await hasSymlinkSegmentWithinRoot(pruneRootDir, assetAbsolutePath) ||
        await hasSymlinkSegmentWithinRoot(pruneRootDir, stampAbsolutePath)
      ) {
        handledKeys.add(pairKey);
        return;
      }

      const [freshAssetStat, freshStampStat] = await Promise.all([
        lstatRegularFileIfPresent(assetAbsolutePath),
        lstatRegularFileIfPresent(stampAbsolutePath)
      ]);
      if (freshAssetStat === null && freshStampStat === null) {
        handledKeys.add(pairKey);
        return;
      }

      const minCutoffMs = Date.now() - minRetentionMs;
      if (
        (freshAssetStat !== null && freshAssetStat.mtimeMs > minCutoffMs) ||
        (freshStampStat !== null && freshStampStat.mtimeMs > minCutoffMs)
      ) {
        handledKeys.add(pairKey);
        return;
      }

      const evaluation = evaluateRetention();
      if (evaluation.retained) {
        handledKeys.add(pairKey);
        return;
      }

      const retentionCutoffMs = Date.now() - evaluation.retentionMs;
      if (
        (freshAssetStat !== null && freshAssetStat.mtimeMs > retentionCutoffMs) ||
        (freshStampStat !== null && freshStampStat.mtimeMs > retentionCutoffMs)
      ) {
        handledKeys.add(pairKey);
        return;
      }

      if (freshAssetStat !== null) {
        const assetOutcome = await this.deleteAbsolutePathSafely(pruneRootDir, assetAbsolutePath, context);
        if (assetOutcome === 'busy') {
          handledKeys.add(pairKey);
          return;
        }
        if (assetOutcome === 'deleted') {
          context.summary[counterField] += 1;
        }
      }

      if (freshStampStat !== null && freshStampStat.mtimeMs <= retentionCutoffMs) {
        const stampOutcome = await this.deleteAbsolutePathSafely(pruneRootDir, stampAbsolutePath, context);
        if (stampOutcome === 'deleted') {
          context.summary[counterField] += 1;
        }
      }

      handledKeys.add(pairKey);
    });
  }

  private async collectExpiredSoftDeletedPair(
    rootDir: string,
    kind: DerivativeKind,
    relativePath: string,
    context: DerivativeCleanupContext,
    handledKeys: Set<string>
  ): Promise<void> {
    const retainedPaths =
      kind === 'thumbnail' ? context.referenceIndex.retainedThumbnails : context.referenceIndex.retainedPreviews;
    if (!relativePath || retainedPaths.has(normalizeReferenceKey(relativePath))) {
      return;
    }

    let assetAbsolutePath: string;
    try {
      assetAbsolutePath = safeJoin(rootDir, relativePath);
    } catch {
      return;
    }

    await this.collectStalePairUnderLock({
      pruneRootDir: rootDir,
      assetAbsolutePath,
      evaluateRetention: () => ({
        retained: this.getFreshDerivativeReferenceState(kind, relativePath, context),
        retentionMs: STALE_DERIVATIVE_RETENTION_MS
      }),
      counterField: 'deletedFiles',
      handledKeys,
      context
    });
  }

  private async sweepDerivativeRoot(
    rootDir: string,
    kind: DerivativeKind,
    excludeReelRemux: boolean,
    context: DerivativeCleanupContext
  ): Promise<void> {
    const retainedPaths =
      kind === 'thumbnail' ? context.referenceIndex.retainedThumbnails : context.referenceIndex.retainedPreviews;
    const handledKeys = new Set<string>();

    await walkDerivativeFiles(
      rootDir,
      { excludeReelRemux, retainedPaths },
      async ({ absolutePath, relativePath, name, mtimeMs }) => {
        if (context.busyKeys.has(normalizeFsKey(absolutePath))) {
          return;
        }

        const tempOwnerPath = resolveTemporaryFileOwnerPath(absolutePath, name);
        if (tempOwnerPath !== null) {
          await this.collectTemporaryFileCandidate(rootDir, absolutePath, tempOwnerPath, mtimeMs, context);
          return;
        }

        const isStamp = isDerivativeStampFile(relativePath);
        const baseRelativePath = isStamp ? stripDerivativeStampSuffix(relativePath) : relativePath;
        const baseAbsolutePath = isStamp ? stripDerivativeStampSuffix(absolutePath) : absolutePath;
        const pairKey = normalizeFsKey(baseAbsolutePath);
        if (handledKeys.has(pairKey) || context.busyKeys.has(pairKey)) {
          return;
        }

        if (retainedPaths.has(normalizeReferenceKey(baseRelativePath)) || mtimeMs > Date.now() - STALE_DERIVATIVE_RETENTION_MS) {
          return;
        }

        await this.collectStalePairUnderLock({
          pruneRootDir: rootDir,
          assetAbsolutePath: baseAbsolutePath,
          evaluateRetention: () => ({
            retained: this.getFreshDerivativeReferenceState(kind, baseRelativePath, context),
            retentionMs: STALE_DERIVATIVE_RETENTION_MS
          }),
          counterField: 'deletedOrphans',
          handledKeys,
          context
        });
      }
    );
  }

  private async collectTemporaryFileCandidate(
    pruneRootDir: string,
    tempAbsolutePath: string,
    ownerAbsolutePath: string,
    observedMtimeMs: number,
    context: DerivativeCleanupContext
  ): Promise<void> {
    if (
      observedMtimeMs > Date.now() - TEMP_DERIVATIVE_RETENTION_MS ||
      await hasSymlinkSegmentWithinRoot(pruneRootDir, tempAbsolutePath)
    ) {
      return;
    }

    await withDerivativeOutputWrite(ownerAbsolutePath, async () => {
      if (await hasSymlinkSegmentWithinRoot(pruneRootDir, tempAbsolutePath)) {
        return;
      }

      const freshStat = await lstatRegularFileIfPresent(tempAbsolutePath);
      if (!freshStat || freshStat.mtimeMs > Date.now() - TEMP_DERIVATIVE_RETENTION_MS) {
        return;
      }

      const outcome = await this.deleteAbsolutePathSafely(pruneRootDir, tempAbsolutePath, context);
      if (outcome === 'deleted') {
        context.summary.deletedTempFiles += 1;
      }
    });
  }

  private inspectVideoOwnerState(
    imageId: number,
    context: DerivativeCleanupContext,
    resolveCandidates: (row: ReelOwnerRow) => Array<{ output: string }>
  ): ReelOwnerState {
    const row = databaseManager.connection.prepare(
      context.hasFolderVolumeColumn
        ? `SELECT i.id, i.folder_id, i.relative_path, i.checksum_or_fingerprint, i.file_size, i.mtime_ms,
                  i.media_type, i.is_deleted, i.deleted_at, f.volume_id
           FROM images i
           JOIN folders f ON f.id = i.folder_id
           WHERE i.id = ?`
        : `SELECT id, folder_id, relative_path, checksum_or_fingerprint, file_size, mtime_ms,
                  media_type, is_deleted, deleted_at, ${PRIMARY_VOLUME_ID} AS volume_id
           FROM images
           WHERE id = ?`
    ).get(imageId) as ReelOwnerRow | undefined;

    if (!row || row.media_type !== 'video') {
      return { retainAllForImage: false, retainCurrentVersion: false, retainedOutputKeys: new Set() };
    }

    // Layer 4: 100% exempt all video derivative files owned by any non-online volume.
    if (this.isVolumeCurrentlyProtectedNonOnline(row.volume_id, context)) {
      return { retainAllForImage: true, retainCurrentVersion: true, retainedOutputKeys: new Set() };
    }

    const retainCurrentVersion =
      row.is_deleted === 0 ||
      !row.deleted_at ||
      row.deleted_at > context.cutoffIso ||
      this.isImageRetainedByActiveTrash(row.id);

    if (!retainCurrentVersion) {
      return { retainAllForImage: false, retainCurrentVersion: false, retainedOutputKeys: new Set() };
    }

    // Multi-tier namespace retention: retain BOTH primary (libraryId) and DB legacy_gallery_root outputs.
    const retainedOutputKeys = new Set<string>();
    for (const candidate of resolveCandidates(row)) {
      retainedOutputKeys.add(normalizeFsKey(candidate.output));
    }
    return { retainAllForImage: false, retainCurrentVersion: true, retainedOutputKeys };
  }

  private inspectReelOwnerState(imageId: number, context: DerivativeCleanupContext): ReelOwnerState {
    return this.inspectVideoOwnerState(imageId, context, getReelRemuxCandidateLocations);
  }

  private inspectVideoStoryboardOwnerState(imageId: number, context: DerivativeCleanupContext): ReelOwnerState {
    return this.inspectVideoOwnerState(imageId, context, getVideoStoryboardCandidateLocations);
  }

  private async cleanupStaleReelRemuxes(context: DerivativeCleanupContext): Promise<void> {
    const reelRemuxRoot = getReelRemuxRootDir();
    if (await hasSymlinkSegmentWithinRoot(appConfig.previewsDir, reelRemuxRoot)) {
      return;
    }

    const rootStat = await lstatEntryIfPresent(reelRemuxRoot);
    if (rootStat === null || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return;
    }

    const entries = await fs.readdir(reelRemuxRoot, { withFileTypes: true }).catch((error: unknown) => {
      const filesystemError = error as NodeJS.ErrnoException;
      if (filesystemError.code === 'ENOENT') {
        return [];
      }

      throw error;
    });

    const handledKeys = new Set<string>();
    const protectedPreviews = context.pendingRecovery.protectedPreviews;
    const isProtectedPreview = (absolutePath: string): boolean => {
      if (protectedPreviews.size === 0) {
        return false;
      }
      const relativeToPreviews = path.relative(path.resolve(appConfig.previewsDir), path.resolve(absolutePath));
      if (!relativeToPreviews || isRelativePathOutsideRoot(relativeToPreviews)) {
        return false;
      }
      return protectedPreviews.has(normalizeReferenceKey(stripDerivativeStampSuffix(relativeToPreviews)));
    };

    const collectReelEntry = async (
      file: { absolutePath: string; name: string; mtimeMs: number },
      owner: { imageId: number; initialOwner: ReelOwnerState } | null
    ): Promise<void> => {
      if (owner?.initialOwner.retainAllForImage) {
        return;
      }

      if (context.busyKeys.has(normalizeFsKey(file.absolutePath))) {
        return;
      }

      const tempOwnerPath = resolveTemporaryFileOwnerPath(file.absolutePath, file.name);
      if (tempOwnerPath !== null) {
        await this.collectTemporaryFileCandidate(reelRemuxRoot, file.absolutePath, tempOwnerPath, file.mtimeMs, context);
        return;
      }

      const baseAbsolutePath = isDerivativeStampFile(file.absolutePath)
        ? stripDerivativeStampSuffix(file.absolutePath)
        : file.absolutePath;
      const pairKey = normalizeFsKey(baseAbsolutePath);
      if (handledKeys.has(pairKey) || context.busyKeys.has(pairKey) || isProtectedPreview(baseAbsolutePath)) {
        return;
      }

      if (owner !== null) {
        const isInitialCurrent =
          owner.initialOwner.retainCurrentVersion &&
          owner.initialOwner.retainedOutputKeys.has(pairKey);
        if (isInitialCurrent) {
          return;
        }
      }

      const initialRetentionMs = owner?.initialOwner.retainCurrentVersion
        ? SUPERSEDED_REEL_REMUX_RETENTION_MS
        : STALE_DERIVATIVE_RETENTION_MS;
      if (file.mtimeMs > Date.now() - initialRetentionMs) {
        return;
      }

      await this.collectStalePairUnderLock({
        pruneRootDir: reelRemuxRoot,
        assetAbsolutePath: baseAbsolutePath,
        minRetentionMs: owner !== null ? SUPERSEDED_REEL_REMUX_RETENTION_MS : STALE_DERIVATIVE_RETENTION_MS,
        evaluateRetention: () => {
          if (isProtectedPreview(baseAbsolutePath)) {
            return { retained: true, retentionMs: STALE_DERIVATIVE_RETENTION_MS };
          }
          if (owner === null) {
            return { retained: false, retentionMs: STALE_DERIVATIVE_RETENTION_MS };
          }
          const freshOwner = this.inspectReelOwnerState(owner.imageId, context);
          if (freshOwner.retainAllForImage) {
            return { retained: true, retentionMs: STALE_DERIVATIVE_RETENTION_MS };
          }
          const isFreshCurrent =
            freshOwner.retainCurrentVersion &&
            freshOwner.retainedOutputKeys.has(pairKey);
          if (isFreshCurrent) {
            return { retained: true, retentionMs: STALE_DERIVATIVE_RETENTION_MS };
          }
          return {
            retained: false,
            retentionMs: freshOwner.retainCurrentVersion
              ? SUPERSEDED_REEL_REMUX_RETENTION_MS
              : STALE_DERIVATIVE_RETENTION_MS
          };
        },
        counterField: 'deletedReelRemuxFiles',
        handledKeys,
        context
      });
    };

    for (const entry of entries) {
      if (isProtectedDirectoryName(entry.name) || entry.isSymbolicLink() || entry.name === DERIVATIVE_KEEP_FILE) {
        continue;
      }

      const entryPath = safeJoin(reelRemuxRoot, entry.name);
      const entryStat = await lstatEntryIfPresent(entryPath);
      if (entryStat === null || entryStat.isSymbolicLink()) {
        continue;
      }

      if (entryStat.isFile()) {
        await collectReelEntry({ absolutePath: entryPath, name: entry.name, mtimeMs: entryStat.mtimeMs }, null);
        continue;
      }

      if (!entryStat.isDirectory()) {
        continue;
      }

      const filesInDir = await listDerivativeFiles(entryPath, '', false);
      const parsedImageId = /^[1-9]\d*$/.test(entry.name) ? Number(entry.name) : Number.NaN;
      const imageId = Number.isSafeInteger(parsedImageId) && parsedImageId > 0 ? parsedImageId : null;
      const owner = imageId !== null ? { imageId, initialOwner: this.inspectReelOwnerState(imageId, context) } : null;

      if (owner?.initialOwner.retainAllForImage) {
        continue;
      }

      for (const file of filesInDir) {
        await collectReelEntry(file, owner);
      }

      if (
        (owner === null || !owner.initialOwner.retainCurrentVersion) &&
        filesInDir.length === 0 &&
        entryStat.mtimeMs <= Date.now() - STALE_DERIVATIVE_RETENTION_MS
      ) {
        await pruneEmptyDirectories(reelRemuxRoot, entryPath, context.suppressDirectoryPruning);
      }
    }
  }

  private async cleanupStaleVideoStoryboards(
    context: DerivativeCleanupContext,
    softCapBytesOverride?: number
  ): Promise<void> {
    const storyboardsRoot = getVideoStoryboardsRootDir();
    if (await hasSymlinkSegmentWithinRoot(appConfig.previewsDir, storyboardsRoot)) {
      return;
    }

    const rootStat = await lstatEntryIfPresent(storyboardsRoot);
    if (rootStat === null || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return;
    }

    const entries = await fs.readdir(storyboardsRoot, { withFileTypes: true }).catch((error: unknown) => {
      const filesystemError = error as NodeJS.ErrnoException;
      if (filesystemError.code === 'ENOENT') {
        return [];
      }
      throw error;
    });

    const handledKeys = new Set<string>();
    const protectedPreviews = context.pendingRecovery.protectedPreviews;
    const isProtectedPreview = (absolutePath: string): boolean => {
      if (protectedPreviews.size === 0) {
        return false;
      }
      const relativeToPreviews = path.relative(path.resolve(appConfig.previewsDir), path.resolve(absolutePath));
      if (!relativeToPreviews || isRelativePathOutsideRoot(relativeToPreviews)) {
        return false;
      }
      return protectedPreviews.has(normalizeReferenceKey(stripDerivativeStampSuffix(relativeToPreviews)));
    };

    interface OnlineRetainedStoryboardPair {
      assetAbsolutePath: string;
      stampAbsolutePath: string;
      pairKey: string;
      imageId: number;
      assetBytes: number;
      stampBytes: number;
      totalBytes: number;
      mtimeMs: number;
    }
    const onlineRetainedByPairKey = new Map<string, OnlineRetainedStoryboardPair>();

    const collectStoryboardEntry = async (
      file: { absolutePath: string; name: string; mtimeMs: number },
      owner: { imageId: number; initialOwner: ReelOwnerState } | null
    ): Promise<void> => {
      if (owner?.initialOwner.retainAllForImage) {
        return;
      }

      if (context.busyKeys.has(normalizeFsKey(file.absolutePath))) {
        return;
      }

      const tempOwnerPath = resolveTemporaryFileOwnerPath(file.absolutePath, file.name);
      if (tempOwnerPath !== null) {
        await this.collectTemporaryFileCandidate(storyboardsRoot, file.absolutePath, tempOwnerPath, file.mtimeMs, context);
        return;
      }

      const baseAbsolutePath = isDerivativeStampFile(file.absolutePath)
        ? stripDerivativeStampSuffix(file.absolutePath)
        : file.absolutePath;
      const pairKey = normalizeFsKey(baseAbsolutePath);
      if (handledKeys.has(pairKey) || context.busyKeys.has(pairKey) || isProtectedPreview(baseAbsolutePath)) {
        return;
      }

      if (owner !== null) {
        const isInitialCurrent =
          owner.initialOwner.retainCurrentVersion &&
          owner.initialOwner.retainedOutputKeys.has(pairKey);
        if (isInitialCurrent) {
          // Track online-volume retained pairs for creation-mtimeMs FIFO soft-cap eviction (never utimes).
          if (!onlineRetainedByPairKey.has(pairKey)) {
            const stampAbsolutePath = derivativeStampPath(baseAbsolutePath);
            const [assetStat, stampStat] = await Promise.all([
              lstatRegularFileIfPresent(baseAbsolutePath),
              lstatRegularFileIfPresent(stampAbsolutePath)
            ]);
            const assetBytes = assetStat?.size ?? 0;
            const stampBytes = stampStat?.size ?? 0;
            const totalBytes = assetBytes + stampBytes;
            const creationMtimeMs = assetStat?.mtimeMs ?? stampStat?.mtimeMs ?? file.mtimeMs;
            if (totalBytes > 0) {
              onlineRetainedByPairKey.set(pairKey, {
                assetAbsolutePath: baseAbsolutePath,
                stampAbsolutePath,
                pairKey,
                imageId: owner.imageId,
                assetBytes,
                stampBytes,
                totalBytes,
                mtimeMs: creationMtimeMs
              });
            }
          }
          return;
        }
      }

      const initialRetentionMs = owner?.initialOwner.retainCurrentVersion
        ? SUPERSEDED_REEL_REMUX_RETENTION_MS
        : STALE_DERIVATIVE_RETENTION_MS;
      if (file.mtimeMs > Date.now() - initialRetentionMs) {
        return;
      }

      await this.collectStalePairUnderLock({
        pruneRootDir: storyboardsRoot,
        assetAbsolutePath: baseAbsolutePath,
        minRetentionMs: owner !== null ? SUPERSEDED_REEL_REMUX_RETENTION_MS : STALE_DERIVATIVE_RETENTION_MS,
        evaluateRetention: () => {
          if (isProtectedPreview(baseAbsolutePath)) {
            return { retained: true, retentionMs: STALE_DERIVATIVE_RETENTION_MS };
          }
          if (owner === null) {
            return { retained: false, retentionMs: STALE_DERIVATIVE_RETENTION_MS };
          }
          const freshOwner = this.inspectVideoStoryboardOwnerState(owner.imageId, context);
          if (freshOwner.retainAllForImage) {
            return { retained: true, retentionMs: STALE_DERIVATIVE_RETENTION_MS };
          }
          const isFreshCurrent =
            freshOwner.retainCurrentVersion &&
            freshOwner.retainedOutputKeys.has(pairKey);
          if (isFreshCurrent) {
            return { retained: true, retentionMs: STALE_DERIVATIVE_RETENTION_MS };
          }
          return {
            retained: false,
            retentionMs: freshOwner.retainCurrentVersion
              ? SUPERSEDED_REEL_REMUX_RETENTION_MS
              : STALE_DERIVATIVE_RETENTION_MS
          };
        },
        counterField: 'deletedVideoStoryboardFiles',
        handledKeys,
        context
      });
    };

    for (const entry of entries) {
      if (isProtectedDirectoryName(entry.name) || entry.isSymbolicLink() || entry.name === DERIVATIVE_KEEP_FILE) {
        continue;
      }

      const entryPath = safeJoin(storyboardsRoot, entry.name);
      const entryStat = await lstatEntryIfPresent(entryPath);
      if (entryStat === null || entryStat.isSymbolicLink()) {
        continue;
      }

      if (entryStat.isFile()) {
        await collectStoryboardEntry({ absolutePath: entryPath, name: entry.name, mtimeMs: entryStat.mtimeMs }, null);
        continue;
      }

      if (!entryStat.isDirectory()) {
        continue;
      }

      const filesInDir = await listDerivativeFiles(entryPath, '', false);
      const parsedImageId = /^[1-9]\d*$/.test(entry.name) ? Number(entry.name) : Number.NaN;
      const imageId = Number.isSafeInteger(parsedImageId) && parsedImageId > 0 ? parsedImageId : null;
      const owner =
        imageId !== null ? { imageId, initialOwner: this.inspectVideoStoryboardOwnerState(imageId, context) } : null;

      // Layer 4: 100% exempt non-online volume storyboards from both age GC and FIFO soft-cap eviction.
      if (owner?.initialOwner.retainAllForImage) {
        continue;
      }

      for (const file of filesInDir) {
        await collectStoryboardEntry(file, owner);
      }

      if (
        (owner === null || !owner.initialOwner.retainCurrentVersion) &&
        filesInDir.length === 0 &&
        entryStat.mtimeMs <= Date.now() - STALE_DERIVATIVE_RETENTION_MS
      ) {
        await pruneEmptyDirectories(storyboardsRoot, entryPath, context.suppressDirectoryPruning);
      }
    }

    // Soft-cap FIFO eviction (default 1 GiB) strictly on online-volume retained storyboards.
    const softCapBytes =
      typeof softCapBytesOverride === 'number' && Number.isFinite(softCapBytesOverride) && softCapBytesOverride >= 0
        ? Math.floor(softCapBytesOverride)
        : VIDEO_STORYBOARD_SOFT_CAP_BYTES;

    let totalOnlineBytes = 0;
    for (const pair of onlineRetainedByPairKey.values()) {
      totalOnlineBytes += pair.totalBytes;
    }

    if (totalOnlineBytes > softCapBytes) {
      const fifoCandidates = [...onlineRetainedByPairKey.values()].sort((left, right) => {
        if (left.mtimeMs !== right.mtimeMs) return left.mtimeMs - right.mtimeMs;
        return left.pairKey.localeCompare(right.pairKey);
      });

      for (const candidate of fifoCandidates) {
        if (totalOnlineBytes <= softCapBytes) {
          break;
        }
        if (context.busyKeys.has(candidate.pairKey) || isProtectedPreview(candidate.assetAbsolutePath)) {
          continue;
        }

        await withDerivativeOutputWrite(candidate.assetAbsolutePath, async () => {
          if (totalOnlineBytes <= softCapBytes) return;
          // Re-verify owner volume is still online before evicting under write lock.
          const freshOwner = this.inspectVideoStoryboardOwnerState(candidate.imageId, context);
          if (freshOwner.retainAllForImage) {
            return;
          }
          if (
            (await hasSymlinkSegmentWithinRoot(storyboardsRoot, candidate.assetAbsolutePath)) ||
            (await hasSymlinkSegmentWithinRoot(storyboardsRoot, candidate.stampAbsolutePath))
          ) {
            return;
          }

          const assetOutcome = await this.deleteAbsolutePathSafely(
            storyboardsRoot,
            candidate.assetAbsolutePath,
            context
          );
          if (assetOutcome === 'busy') {
            // Never delete the .version.json stamp or deduct bytes while the .webp asset is busy.
            return;
          }
          if (assetOutcome === 'deleted') {
            context.summary.deletedVideoStoryboardFiles += 1;
            totalOnlineBytes = Math.max(0, totalOnlineBytes - candidate.assetBytes);
          } else if (assetOutcome === 'missing') {
            totalOnlineBytes = Math.max(0, totalOnlineBytes - candidate.assetBytes);
          }

          const stampOutcome = await this.deleteAbsolutePathSafely(
            storyboardsRoot,
            candidate.stampAbsolutePath,
            context
          );
          if (stampOutcome === 'deleted') {
            context.summary.deletedVideoStoryboardFiles += 1;
            totalOnlineBytes = Math.max(0, totalOnlineBytes - candidate.stampBytes);
          } else if (stampOutcome === 'missing') {
            totalOnlineBytes = Math.max(0, totalOnlineBytes - candidate.stampBytes);
          }
        });
      }
    }
  }

  private async deleteAbsolutePathSafely(
    pruneRootDir: string,
    absolutePath: string,
    context: DerivativeCleanupContext
  ): Promise<UnlinkOutcome> {
    const outcome = await removeFileIfPresent(absolutePath, {
      tolerateBusy: true,
      onBusy: (error) => {
        context.busyKeys.add(normalizeFsKey(absolutePath));
        context.summary.skippedBusyFiles += 1;
        context.summary.warningCount += 1;
        logDerivativeBusyWarning('unlink', absolutePath, error);
      }
    });
    if (outcome !== 'deleted') {
      return outcome;
    }

    await pruneEmptyDirectories(pruneRootDir, path.dirname(absolutePath), context.suppressDirectoryPruning);
    return 'deleted';
  }
}

export const derivativeMigrationService = new DerivativeMigrationService();
