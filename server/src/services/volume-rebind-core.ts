import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import {
  LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
  LIBRARY_IDENTITY_SETTING_KEY,
  LIBRARY_REBUILD_REQUIRED_SETTING_KEY,
  PREVIOUS_GALLERY_ROOT_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { databaseManager } from '../db/database.js';
import { chunkArray, SQLITE_IN_CHUNK_SIZE } from '../db/sql-chunk-utils.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  computeCanonicalRootKey,
  normalizeVolumeRootPath,
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID,
  type StorageVolumeIdentityMeta
} from '../db/storage-volume-bootstrap.js';
import type { StorageVolumeRecord } from '../types/models.js';
import { normalizePath, safeJoin } from '../utils/path-utils.js';
import { sanitizeHostPathsInMessage } from '../utils/path-sanitization.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import {
  areGalleryRootsEquivalent,
  buildLibraryIdentityRecord,
  libraryIdentityService,
  readLibraryIdentityFile,
  type LibraryIdentityAnchor
} from './library-identity-service.js';
import {
  maintenanceOperationLock,
  PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME
} from './maintenance-operation-lock.js';
import { shutdownCoordinator } from './shutdown-coordinator.js';
import { storageService } from './storage-service.js';
import {
  validateStorageTopologyV2,
  type StorageTopologyVolumeInput
} from './storage-topology-validator.js';
import { volumeRegistryService } from './volume-registry-service.js';

export type VolumeRebindBlockerCode =
  | 'VOLUME_NOT_FOUND'
  | 'DATABASE_NOT_PERSISTENT_WRITABLE'
  | 'INVALID_TARGET_ROOT'
  | 'STORAGE_TOPOLOGY_INVALID'
  | 'SAME_VOLUME_ROOT'
  | 'IDENTITY_FILE_MISMATCH'
  | 'DELETE_QUARANTINE_JOURNALS_PRESENT'
  | 'DELETE_QUARANTINE_UNREADABLE'
  | 'PENDING_REMOVAL_OPERATIONS'
  | 'ACTIVE_LOCAL_INGEST_JOBS'
  | 'ACTIVE_ADMISSION_RUNNING'
  | 'ACTIVE_REVIEW_SESSIONS'
  | 'TARGET_MEDIA_MISMATCH'
  | 'BATCH_DUPLICATE_VOLUME'
  | 'BATCH_DUPLICATE_TARGET_ROOT';

export interface VolumeRebindBlocker {
  code: VolumeRebindBlockerCode;
  message: string;
  count?: number;
}

export type VolumeRebindProofLevel = 'A_ANCHOR_EXACT' | 'B_FINGERPRINT_SAMPLE' | 'UNINITIALIZED_EMPTY';

export interface VolumeRebindPreflightResult {
  canCommit: boolean;
  volumeId: number;
  volumeUuid: string;
  volumeSlug: string;
  volumeDisplayName: string;
  isPrimary: boolean;
  oldRootPath: string;
  newRootPath: string;
  proofLevel: VolumeRebindProofLevel;
  planDigest: string;
  blockers: VolumeRebindBlocker[];
  warnings: string[];
  canRetryWithPendingDeletionRecovery?: boolean;
  summary: {
    indexedFolders: number;
    indexedImages: number;
    checkedImageCount: number;
    matchedImageCount: number;
    mtimeDriftCount: number;
    sizeMismatchCount: number;
    missingFileCount: number;
    anchorFolderTotal: number;
    anchorFolderMatched: number;
    affectedLocalCreatorFolders: number;
    affectedLocalWorks: number;
    affectedWorkRemovalPaths: number;
    envGalleryRootDiffers: boolean;
  };
}

export interface VolumeRebindCommitResult {
  ok: true;
  volumeId: number;
  volumeUuid: string;
  oldRootPath: string;
  newRootPath: string;
  planDigest: string;
  proofLevel: VolumeRebindProofLevel;
  updatedCounts: {
    images: 0;
    localCreatorFolders: number;
    localWorks: number;
    workRemovalPaths: number;
    localFulfillments: number;
    mediaFulfillmentAdjustments: number;
  };
  warnings: string[];
}

export interface BatchVolumeRebindMapping {
  volumeId: number;
  newRootPath: string;
  waitingRootPath?: string | null;
  processingRootPath?: string | null;
}

export interface BatchVolumeRebindPreflightResult {
  canCommit: boolean;
  batchPlanDigest: string;
  blockers: VolumeRebindBlocker[];
  warnings: string[];
  items: VolumeRebindPreflightResult[];
}

export interface BatchVolumeRebindCommitResult {
  ok: true;
  batchPlanDigest: string;
  items: VolumeRebindCommitResult[];
  warnings: string[];
}

export type VolumeRebindErrorCode =
  | 'VOLUME_NOT_FOUND'
  | 'PLAN_DIGEST_REQUIRED'
  | 'PLAN_DIGEST_MISMATCH'
  | 'REBIND_BLOCKED'
  | 'DATABASE_NOT_PERSISTENT_WRITABLE'
  | 'BATCH_REBIND_CONFLICT';

export class VolumeRebindError extends Error {
  readonly status: 404 | 409 | 503;

  constructor(
    readonly code: VolumeRebindErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
    status?: 404 | 409 | 503
  ) {
    super(message);
    this.name = 'VolumeRebindError';
    this.status =
      status
      ?? (code === 'VOLUME_NOT_FOUND'
        ? 404
        : code === 'DATABASE_NOT_PERSISTENT_WRITABLE'
          ? 503
          : 409);
  }
}

const DEFAULT_MAX_REBIND_FILE_CHECKS = 200;

export function foldPathKey(value: string): string {
  const normalized = normalizePath(value);
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized;
}

export function normalizePrefixForMatch(rootPath: string): string {
  const normalized = normalizePath(path.normalize(rootPath));
  if (normalized === '/') {
    return '/';
  }
  return normalized.replace(/\/+$/, '');
}

export function extractSuffixAfterRootPrefix(rawPath: string, rootPrefixes: readonly string[]): string | null {
  const normalizedRaw = normalizePath(rawPath);
  const foldedRaw = foldPathKey(normalizedRaw);

  for (const prefix of rootPrefixes) {
    const normalizedPrefix = normalizePrefixForMatch(prefix);
    if (!normalizedPrefix) continue;
    const foldedPrefix = foldPathKey(normalizedPrefix);

    if (normalizedPrefix === '/') {
      if (foldedRaw === '/') return '';
      if (foldedRaw.startsWith('/')) return normalizedRaw.slice(1);
      continue;
    }

    if (foldedRaw === foldedPrefix) {
      return '';
    }
    if (foldedRaw.startsWith(`${foldedPrefix}/`)) {
      return normalizedRaw.slice(normalizedPrefix.length + 1);
    }
  }

  return null;
}

export function rewriteAbsolutePathPrefix(
  rawPath: string,
  oldRootPrefixes: readonly string[],
  newCanonicalRoot: string
): string | null {
  const suffix = extractSuffixAfterRootPrefix(rawPath, oldRootPrefixes);
  if (suffix === null) {
    return null;
  }
  if (suffix === '') {
    return path.normalize(newCanonicalRoot);
  }
  const segments = suffix.split('/').filter(Boolean);
  return segments.length > 0
    ? path.join(newCanonicalRoot, ...segments)
    : path.normalize(newCanonicalRoot);
}

/**
 * Remaps a staging/ingest path (`waiting_root_path`, `processing_root_path`, or primary ingest settings)
 * when a storage volume's Windows drive letter or parent mount-point prefix changes (R-05).
 * - Windows drive swap (e.g. G:\Library -> Z:\Library): remaps G:\Waiting -> Z:\Waiting.
 * - Mount prefix swap (e.g. /mnt/disk-g/library -> /mnt/disk-z/library): when parent directories differ
 *   and rawPath sits inside oldParent (and outside appConfig.dataRoot), remaps /mnt/disk-g/waiting -> /mnt/disk-z/waiting.
 * Returns null if rawPath is null/empty; returns rawPath unchanged if it does not reside on the moved drive/mount.
 */
export function remapStagingPathForVolumeRebind(
  rawPath: string | null | undefined,
  oldVolumeRoot: string,
  newVolumeRoot: string
): string | null {
  if (!rawPath || !rawPath.trim()) {
    return null;
  }
  const trimmed = rawPath.trim();
  // P2-3: Never remap paths located inside appConfig.dataRoot (applies uniformly to both Windows
  // drive-letter swaps and POSIX mount-prefix sibling swaps).
  if (appConfig.dataRoot && extractSuffixAfterRootPrefix(trimmed, [appConfig.dataRoot]) !== null) {
    return trimmed;
  }

  const winDriveRe = /^([A-Za-z]):([\\/])/;
  const oldWin = winDriveRe.exec(oldVolumeRoot.trim());
  const newWin = winDriveRe.exec(newVolumeRoot.trim());
  const rawWin = winDriveRe.exec(trimmed);

  if (oldWin && newWin && rawWin) {
    const oldDrive = oldWin[1]!.toUpperCase();
    const newDrive = newWin[1]!.toUpperCase();
    const rawDrive = rawWin[1]!.toUpperCase();
    if (oldDrive !== newDrive && rawDrive === oldDrive) {
      return `${newDrive}:${trimmed.slice(2)}`;
    }
  }

  // POSIX / mount-prefix sibling remapping (e.g. /mnt/vol-g/library -> /mnt/vol-z/library)
  const isWinStyle = process.platform === 'win32' || Boolean(oldWin || newWin || rawWin);
  const pathImpl = isWinStyle ? path.win32 : path.posix;
  const oldNorm = normalizeVolumeRootPath(oldVolumeRoot);
  const newNorm = normalizeVolumeRootPath(newVolumeRoot);
  const oldParent = pathImpl.dirname(oldNorm);
  const newParent = pathImpl.dirname(newNorm);
  const oldParsedRoot = pathImpl.parse(oldNorm).root;
  const newParsedRoot = pathImpl.parse(newNorm).root;

  if (
    oldParent !== oldParsedRoot
    && newParent !== newParsedRoot
    && computeCanonicalRootKey(oldParent) !== computeCanonicalRootKey(newParent)
  ) {
    const siblingSuffix = extractSuffixAfterRootPrefix(trimmed, [oldParent]);
    if (siblingSuffix !== null && siblingSuffix.length > 0) {
      const segments = siblingSuffix.split('/').filter(Boolean);
      return segments.length > 0 ? pathImpl.join(newParent, ...segments) : newParent;
    }
  }

  return trimmed;
}

/**
 * Shared SQLite JSON snapshot path rewriter converged from library-relocation-service.ts.
 * Uses SQLite json_set() to preserve exact canonical JSON formatting while rewriting $.path.
 * Supports chunked IN (...) filtering (`inColumn` + `inValues`) so volumes/creators with >32,766
 * works never exceed SQLITE_MAX_VARIABLE_NUMBER (Track 1 #2).
 */
export function rewriteSnapshotJsonPathColumn(
  database: DatabaseSync,
  tableName: string,
  idColumn: string,
  jsonColumn: string,
  oldRootPrefixes: readonly string[],
  newCanonicalRoot: string,
  options: {
    whereClause?: string;
    whereParams?: readonly (string | number)[];
    inColumn?: string;
    inValues?: readonly (string | number)[];
  } = {}
): number {
  if (!tableExists(database, tableName)) {
    return 0;
  }
  const update = database.prepare(
    `UPDATE ${tableName} SET ${jsonColumn} = json_set(${jsonColumn}, '$.path', ?) WHERE ${idColumn} = ?`
  );
  let updated = 0;

  const processBatch = (extraWhereSql: string, params: readonly (string | number)[]) => {
    const rows = database
      .prepare(
        `SELECT ${idColumn} AS id, json_extract(${jsonColumn}, '$.path') AS path_value
         FROM ${tableName}
         WHERE json_valid(${jsonColumn}) AND json_type(${jsonColumn}, '$.path') = 'text'${extraWhereSql}`
      )
      .all(...params) as Array<{ id: number; path_value: string }>;

    for (const row of rows) {
      const rewritten = rewriteAbsolutePathPrefix(row.path_value, oldRootPrefixes, newCanonicalRoot);
      if (rewritten !== null && rewritten !== row.path_value) {
        const result = update.run(rewritten, row.id);
        updated += Number(result.changes ?? 0);
      }
    }
  };

  if (options.inColumn && options.inValues !== undefined) {
    if (options.inValues.length === 0) {
      return 0;
    }
    const baseWhere = options.whereClause ? ` AND (${options.whereClause})` : '';
    const baseParams = options.whereParams ?? [];
    for (const chunk of chunkArray(options.inValues, SQLITE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',');
      processBatch(`${baseWhere} AND ${options.inColumn} IN (${placeholders})`, [...baseParams, ...chunk]);
    }
    return updated;
  }

  const extraWhere = options.whereClause ? ` AND (${options.whereClause})` : '';
  processBatch(extraWhere, options.whereParams ?? []);
  return updated;
}

function isDatabasePersistentFile(database: DatabaseSync): boolean {
  try {
    const rows = database.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>;
    const main = rows.find((row) => row.name === 'main');
    return typeof main?.file === 'string' && main.file.trim().length > 0;
  } catch {
    return false;
  }
}

function resolveEffectiveVolumeRoot(volume: StorageVolumeRecord): string {
  if (volume.is_primary === 1 && volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER) {
    return normalizeVolumeRootPath(appConfig.galleryRoot);
  }
  return normalizeVolumeRootPath(volume.root_path);
}

function readPersistedLibraryId(database: DatabaseSync): string | null {
  if (!tableExists(database, 'app_settings')) {
    return null;
  }
  const row = database
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(LIBRARY_IDENTITY_SETTING_KEY) as { value: string } | undefined;
  if (!row?.value) return null;
  try {
    const parsed = JSON.parse(row.value) as { libraryId?: unknown };
    return typeof parsed.libraryId === 'string' && parsed.libraryId.trim().length > 0
      ? parsed.libraryId.trim()
      : null;
  } catch {
    return null;
  }
}

function parseIdentityMeta(raw: string | null | undefined): StorageVolumeIdentityMeta | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as StorageVolumeIdentityMeta)
      : null;
  } catch {
    return null;
  }
}

type DeleteQuarantineInspectionResult =
  | { state: 'clean' }
  | { state: 'entries_present' }
  | { state: 'read_error'; code: string | null };

function normalizeErrnoCode(error: unknown): string | null {
  const raw = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof raw === 'string' && /^[A-Z0-9_]+$/i.test(raw) ? raw.toUpperCase() : null;
}

/**
 * Three-state quarantine inspector (C6-04):
 * Only ENOENT means absent/clean; EACCES/EIO/symlink/non-directory is an explicit read_error
 * so rebind NEVER bypasses unreadable legacy v1 or v2 delete-quarantine journals.
 */
function inspectDeleteQuarantine(rootPath: string): DeleteQuarantineInspectionResult {
  const qRoot = path.join(rootPath, PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME);
  try {
    const qStat = fs.lstatSync(qRoot);
    if (!qStat.isDirectory() || qStat.isSymbolicLink()) {
      return { state: 'read_error', code: 'ENOTDIR' };
    }
  } catch (error) {
    const code = normalizeErrnoCode(error);
    if (code === 'ENOENT') {
      return { state: 'clean' };
    }
    return { state: 'read_error', code };
  }

  for (const sub of ['journals', 'files']) {
    const subPath = path.join(qRoot, sub);
    try {
      const stat = fs.lstatSync(subPath);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        return { state: 'read_error', code: 'ENOTDIR' };
      }
      if (fs.readdirSync(subPath).length > 0) {
        return { state: 'entries_present' };
      }
    } catch (error) {
      const code = normalizeErrnoCode(error);
      if (code === 'ENOENT') {
        continue;
      }
      return { state: 'read_error', code };
    }
  }
  return { state: 'clean' };
}

interface RebindToctouCapture {
  rootDev: string | null;
  rootIno: string | null;
  volumeUpdatedAt: string;
  volumeRootPath: string;
  volumeCanonicalRootKey: string;
  volumeIsEnabled: number;
  usedPendingDeletionRecovery: boolean;
}

function collectActiveDbBlockersForVolume(
  database: DatabaseSync,
  volumeId: number
): VolumeRebindBlocker[] {
  const blockers: VolumeRebindBlocker[] = [];

  if (tableExists(database, 'removal_operations')) {
    const hasVolumeCol = tableHasColumn(database, 'removal_operations', 'volume_id');
    const pendingRemovals = Number(
      (
        (hasVolumeCol
          ? database
              .prepare(
                `SELECT COUNT(*) AS cnt FROM removal_operations
                 WHERE state NOT IN ('completed', 'failed', 'cancelled', 'previewed')
                   AND COALESCE(volume_id, ?) = ?`
              )
              .get(PRIMARY_VOLUME_ID, volumeId)
          : volumeId === PRIMARY_VOLUME_ID
            ? database
                .prepare("SELECT COUNT(*) AS cnt FROM removal_operations WHERE state NOT IN ('completed', 'failed', 'cancelled', 'previewed')")
                .get()
            : { cnt: 0 }) as { cnt: number } | undefined
      )?.cnt ?? 0
    );
    if (pendingRemovals > 0) {
      blockers.push({
        code: 'PENDING_REMOVAL_OPERATIONS',
        message: `该存储卷存在 ${pendingRemovals} 项未完成的永久删除恢复任务，请先完成恢复再重绑路径。`,
        count: pendingRemovals
      });
    }
  }

  if (tableExists(database, 'local_ingest_jobs')) {
    const hasVolCol = tableHasColumn(database, 'local_ingest_jobs', 'target_volume_id');
    const activeJobs = Number(
      (
        (hasVolCol
          ? database
              .prepare(
                `SELECT COUNT(*) AS cnt FROM local_ingest_jobs
                 WHERE status IN ('running', 'reconciling')
                   AND COALESCE(target_volume_id, ?) = ?`
              )
              .get(PRIMARY_VOLUME_ID, volumeId)
          : volumeId === PRIMARY_VOLUME_ID
            ? database
                .prepare("SELECT COUNT(*) AS cnt FROM local_ingest_jobs WHERE status IN ('running', 'reconciling')")
                .get()
            : { cnt: 0 }) as { cnt: number } | undefined
      )?.cnt ?? 0
    );
    if (activeJobs > 0) {
      blockers.push({
        code: 'ACTIVE_LOCAL_INGEST_JOBS',
        message: `该存储卷有 ${activeJobs} 项运行中的入库任务，请等待其结束后再重绑。`,
        count: activeJobs
      });
    }
  }

  if (tableExists(database, 'local_admission_web_batches')) {
    const hasVolCol = tableHasColumn(database, 'local_admission_web_batches', 'target_volume_id');
    const runningBatches = Number(
      (
        (hasVolCol
          ? database
              .prepare(
                `SELECT COUNT(*) AS cnt FROM local_admission_web_batches
                 WHERE state = 'running' AND COALESCE(target_volume_id, ?) = ?`
              )
              .get(PRIMARY_VOLUME_ID, volumeId)
          : volumeId === PRIMARY_VOLUME_ID
            ? database
                .prepare("SELECT COUNT(*) AS cnt FROM local_admission_web_batches WHERE state = 'running'")
                .get()
            : { cnt: 0 }) as { cnt: number } | undefined
      )?.cnt ?? 0
    );
    if (runningBatches > 0) {
      blockers.push({
        code: 'ACTIVE_ADMISSION_RUNNING',
        message: `该存储卷有 ${runningBatches} 个执行中的本地入库批次，请等待执行完成后再重绑。`,
        count: runningBatches
      });
    }
  }

  if (tableExists(database, 'local_review_web_sessions')) {
    const activeReviews = Number(
      (
        database
          .prepare("SELECT COUNT(*) AS cnt FROM local_review_web_sessions WHERE status IN ('running', 'submitted')")
          .get() as { cnt: number } | undefined
      )?.cnt ?? 0
    );
    if (activeReviews > 0) {
      blockers.push({
        code: 'ACTIVE_REVIEW_SESSIONS',
        message: `存在 ${activeReviews} 个执行中的本地审核会话，请等待完成后再重绑。`,
        count: activeReviews
      });
    }
  }

  return blockers;
}

function sampleActiveImagesForVolume(
  database: DatabaseSync,
  volumeId: number,
  indexedImages: number,
  limit: number
): Array<{ relative_path: string; file_size: number; mtime_ms: number; extension: string }> {
  if (indexedImages <= 0 || limit <= 0) {
    return [];
  }
  if (indexedImages <= limit) {
    return database
      .prepare(
        `SELECT i.relative_path, i.file_size, i.mtime_ms, i.extension
         FROM folders f
         JOIN images i ON i.folder_id = f.id
         WHERE f.volume_id = ? AND i.is_deleted = 0 AND i.is_trashed = 0
         ORDER BY i.folder_id ASC, i.id ASC
         LIMIT ?`
      )
      .all(volumeId, limit) as Array<{
      relative_path: string;
      file_size: number;
      mtime_ms: number;
      extension: string;
    }>;
  }

  // Indexed folder-strided sampling (C6-08): uses idx_images_folder_visible_sort directly
  // in O(limit * log N) instead of a full-volume ROW_NUMBER() window sort across 603k+ rows.
  const activeFolderIds = (
    database
      .prepare(
        `SELECT f.id
         FROM folders f
         WHERE f.volume_id = ?
           AND EXISTS (
             SELECT 1 FROM images i
             WHERE i.folder_id = f.id AND i.is_deleted = 0 AND i.is_trashed = 0
           )
         ORDER BY f.id ASC`
      )
      .all(volumeId) as Array<{ id: number }>
  ).map((row) => row.id);

  if (activeFolderIds.length === 0) {
    return [];
  }

  const sampled: Array<{ relative_path: string; file_size: number; mtime_ms: number; extension: string }> = [];
  const fetchFolderImages = database.prepare(
    `SELECT relative_path, file_size, mtime_ms, extension
     FROM images
     WHERE folder_id = ? AND is_deleted = 0 AND is_trashed = 0
     ORDER BY sort_timestamp DESC
     LIMIT ?`
  );

  if (activeFolderIds.length >= limit) {
    for (let k = 0; k < limit; k += 1) {
      const folderIndex = Math.floor((k * activeFolderIds.length) / limit);
      const folderId = activeFolderIds[folderIndex]!;
      const rows = fetchFolderImages.all(folderId, 1) as Array<{
        relative_path: string;
        file_size: number;
        mtime_ms: number;
        extension: string;
      }>;
      if (rows[0]) {
        sampled.push(rows[0]);
      }
    }
  } else {
    const perFolder = Math.max(1, Math.ceil(limit / activeFolderIds.length));
    for (const folderId of activeFolderIds) {
      const remaining = limit - sampled.length;
      if (remaining <= 0) break;
      const rows = fetchFolderImages.all(folderId, Math.min(perFolder, remaining)) as Array<{
        relative_path: string;
        file_size: number;
        mtime_ms: number;
        extension: string;
      }>;
      for (const row of rows) {
        sampled.push(row);
        if (sampled.length >= limit) break;
      }
    }
  }
  return sampled;
}

/**
 * O(1) inside-BEGIN-IMMEDIATE TOCTOU verification (C6-08):
 * Performs zero full-table images scans and zero 200-file media sampling while holding the SQLite
 * write lock, verifying only live volume row state, active DB operation blockers, O(1) root stat
 * dev/ino identity, O(1) anchor file identity, and three-state quarantine readiness.
 */
function verifySingleRebindToctouInsideTransaction(
  database: DatabaseSync,
  preview: VolumeRebindPreflightResult,
  captured: RebindToctouCapture,
  options?: { allowPendingDeletionRecovery?: boolean }
): StorageVolumeRecord {
  const volume = volumeRegistryService.getRecordById(database, preview.volumeId);
  if (!volume) {
    throw new VolumeRebindError('VOLUME_NOT_FOUND', `存储卷 #${preview.volumeId} 不存在。`);
  }
  if (
    volume.volume_uuid !== preview.volumeUuid
    || volume.root_path !== captured.volumeRootPath
    || volume.canonical_root_key !== captured.volumeCanonicalRootKey
    || volume.is_enabled !== captured.volumeIsEnabled
    || volume.updated_at !== captured.volumeUpdatedAt
  ) {
    throw new VolumeRebindError(
      'PLAN_DIGEST_MISMATCH',
      '存储卷配置在提交前已发生变化，请重新执行预检后再确认重绑。'
    );
  }

  const allowPendingRecovery =
    captured.usedPendingDeletionRecovery
    && options?.allowPendingDeletionRecovery === true
    && preview.proofLevel === 'A_ANCHOR_EXACT';
  const liveBlockers = collectActiveDbBlockersForVolume(database, volume.id).filter(
    (b) => !(allowPendingRecovery && b.code === 'PENDING_REMOVAL_OPERATIONS')
  );
  if (liveBlockers.length > 0) {
    throw new VolumeRebindError(
      'REBIND_BLOCKED',
      `存储卷重绑被安全预检拦截：${liveBlockers.map((b) => b.message).join('；')}`,
      { blockers: liveBlockers }
    );
  }

  let liveStat: fs.BigIntStats;
  try {
    liveStat = fs.lstatSync(preview.newRootPath, { bigint: true });
    if (!liveStat.isDirectory() || liveStat.isSymbolicLink()) {
      throw new Error('NOT_DIRECT_DIRECTORY');
    }
    fs.accessSync(preview.newRootPath, fs.constants.R_OK);
  } catch {
    throw new VolumeRebindError(
      'PLAN_DIGEST_MISMATCH',
      '目标存储卷目录在提交前不可访问或类型变化，请重新执行预检。'
    );
  }

  if (String(liveStat.dev) !== captured.rootDev || String(liveStat.ino) !== captured.rootIno) {
    throw new VolumeRebindError(
      'PLAN_DIGEST_MISMATCH',
      '目标存储卷设备/目录身份在提交前发生变化，请重新执行预检后再确认重绑。'
    );
  }

  if (preview.proofLevel === 'A_ANCHOR_EXACT') {
    const expectedLibraryId = readPersistedLibraryId(database);
    const idFile = readLibraryIdentityFile(preview.newRootPath);
    const anchorValid =
      idFile.present
      && idFile.valid
      && (!expectedLibraryId || idFile.payload.libraryId === expectedLibraryId)
      && (
        (idFile.payload.version === 2 && idFile.payload.volumeUuid === volume.volume_uuid)
        || (idFile.payload.version === 1 && volume.is_primary === 1)
      );
    if (!anchorValid) {
      throw new VolumeRebindError(
        'PLAN_DIGEST_MISMATCH',
        '目标存储卷身份锚点在提交前发生漂移，请重新执行预检。'
      );
    }
  }

  if (allowPendingRecovery) {
    let oldStillOffline = false;
    try {
      fs.lstatSync(preview.oldRootPath);
    } catch (error) {
      const code = normalizeErrnoCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        oldStillOffline = true;
      }
    }
    if (!oldStillOffline) {
      throw new VolumeRebindError(
        'PLAN_DIGEST_MISMATCH',
        '原存储卷路径已重新上线，请直接在原路径完成挂起删除恢复后再重绑。'
      );
    }
  }

  for (const [label, targetRoot] of [
    ['目标', preview.newRootPath],
    ['原', preview.oldRootPath]
  ] as const) {
    const qState = inspectDeleteQuarantine(targetRoot);
    if (qState.state === 'entries_present' && !(allowPendingRecovery && label === '目标')) {
      throw new VolumeRebindError(
        'REBIND_BLOCKED',
        `${label}存储卷隔离区存在未清理的删除恢复日志，请先完成恢复再重绑。`,
        { blockers: [{ code: 'DELETE_QUARANTINE_JOURNALS_PRESENT', message: `${label}存储卷隔离区存在未清理的删除恢复日志。` }] }
      );
    }
    if (qState.state === 'read_error') {
      throw new VolumeRebindError(
        'REBIND_BLOCKED',
        `${label}存储卷删除隔离区无法读取${qState.code ? `（${qState.code}）` : ''}，无法确认不存在未恢复日志，拒绝重绑。`,
        { blockers: [{ code: 'DELETE_QUARANTINE_UNREADABLE', message: `${label}存储卷删除隔离区无法读取。` }] }
      );
    }
  }

  return volume;
}

function readGlobalIngestAndWaitingRoots(database: DatabaseSync): {
  globalInboxRoot?: string | null;
  globalProcessingRoot?: string | null;
  globalWaitingRoot?: string | null;
  downloadTaskRoots: string[];
} {
  let globalInboxRoot: string | null = null;
  let globalProcessingRoot: string | null = null;
  let globalWaitingRoot: string | null = null;
  const downloadTaskRoots: string[] = [];

  if (tableExists(database, 'app_settings')) {
    const ingestRow = database
      .prepare("SELECT value FROM app_settings WHERE key = 'local_ingest.settings'")
      .get() as { value: string } | undefined;
    if (ingestRow?.value) {
      try {
        const parsed = JSON.parse(ingestRow.value) as {
          inboxRoot?: unknown;
          processingRoot?: unknown;
        };
        if (typeof parsed.inboxRoot === 'string' && parsed.inboxRoot.trim()) {
          globalInboxRoot = parsed.inboxRoot.trim();
        }
        if (typeof parsed.processingRoot === 'string' && parsed.processingRoot.trim()) {
          globalProcessingRoot = parsed.processingRoot.trim();
        }
      } catch {
        // Ignore malformed optional setting.
      }
    }
    const waitingRow = database
      .prepare("SELECT value FROM app_settings WHERE key = 'local-admission.waiting-root.v1'")
      .get() as { value: string } | undefined;
    if (waitingRow?.value && waitingRow.value.trim()) {
      globalWaitingRoot = waitingRow.value.trim();
    }
  }

  if (tableExists(database, 'archive_catalog_download_tasks')) {
    const seenInboxKeys = new Set<string>();
    if (globalInboxRoot) {
      seenInboxKeys.add(computeCanonicalRootKey(globalInboxRoot));
    }
    const rows = database
      .prepare("SELECT DISTINCT target_root FROM archive_catalog_download_tasks WHERE target_root IS NOT NULL AND TRIM(target_root) <> ''")
      .all() as Array<{ target_root: string }>;
    for (const row of rows) {
      const trimmed = row.target_root.trim();
      if (!trimmed) {
        continue;
      }
      const key = computeCanonicalRootKey(trimmed);
      if (seenInboxKeys.has(key)) {
        continue;
      }
      seenInboxKeys.add(key);
      downloadTaskRoots.push(trimmed);
    }
  }

  return { globalInboxRoot, globalProcessingRoot, globalWaitingRoot, downloadTaskRoots };
}

export function buildSimulatedTopologyV2(
  database: DatabaseSync,
  overrides: ReadonlyMap<number, Partial<StorageTopologyVolumeInput>>,
  extraVolume?: StorageTopologyVolumeInput,
  globalRootOverrides?: {
    globalInboxRoot?: string | null;
    globalProcessingRoot?: string | null;
    globalWaitingRoot?: string | null;
  }
): ReturnType<typeof validateStorageTopologyV2> {
  const records = volumeRegistryService.listRecords(database);
  const volumes: StorageTopologyVolumeInput[] = records.map((record) => {
    const base: StorageTopologyVolumeInput = {
      volumeId: record.id,
      slug: record.slug,
      label: record.display_name,
      rootPath: resolveEffectiveVolumeRoot(record),
      isEnabled: record.is_enabled === 1,
      waitingRootPath: record.waiting_root_path,
      processingRootPath: record.processing_root_path
    };
    const override = overrides.get(record.id);
    return override ? { ...base, ...override } : base;
  });
  if (extraVolume) {
    volumes.push(extraVolume);
  }
  const extraRoots = readGlobalIngestAndWaitingRoots(database);
  return validateStorageTopologyV2({
    volumes,
    dataRoot: appConfig.dataRoot,
    dbDir: appConfig.dbDir,
    dbPath: appConfig.databasePath,
    thumbnailsDir: appConfig.thumbnailsDir,
    previewsDir: appConfig.previewsDir,
    privateDir: path.join(appConfig.dataRoot, 'private'),
    catalogDir: path.join(appConfig.dataRoot, 'catalog'),
    scanErrorReportDir: appConfig.scanErrorReportDir,
    backupRoot: appConfig.backupRoot,
    globalInboxRoot: globalRootOverrides?.globalInboxRoot !== undefined ? globalRootOverrides.globalInboxRoot : extraRoots.globalInboxRoot,
    globalProcessingRoot: globalRootOverrides?.globalProcessingRoot !== undefined ? globalRootOverrides.globalProcessingRoot : extraRoots.globalProcessingRoot,
    globalWaitingRoot: globalRootOverrides?.globalWaitingRoot !== undefined ? globalRootOverrides.globalWaitingRoot : extraRoots.globalWaitingRoot,
    downloadTaskRoots: extraRoots.downloadTaskRoots
  });
}

function captureAnchorFoldersForVolume(
  database: DatabaseSync,
  volumeId: number,
  volumeRoot: string
): LibraryIdentityAnchor[] {
  if (!tableExists(database, 'folders')) {
    return [];
  }
  const hasVolumeCol = tableHasColumn(database, 'folders', 'volume_id');
  const folderRows = (
    hasVolumeCol
      ? database
          .prepare(
            `SELECT id, folder_path FROM folders
             WHERE role = 'normal' AND volume_id = ?
             ORDER BY folder_path ASC
             LIMIT 16`
          )
          .all(volumeId)
      : volumeId === PRIMARY_VOLUME_ID
        ? database
            .prepare("SELECT id, folder_path FROM folders WHERE role = 'normal' ORDER BY folder_path ASC LIMIT 16")
            .all()
        : []
  ) as Array<{ id: number; folder_path: string }>;

  const anchors: LibraryIdentityAnchor[] = [];
  for (const row of folderRows) {
    const topName = normalizePath(row.folder_path).split('/')[0];
    if (!topName) continue;
    try {
      const fullPath = safeJoin(volumeRoot, topName);
      const stat = fs.lstatSync(fullPath, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      anchors.push({
        folderPath: topName,
        dev: String(stat.dev),
        ino: String(stat.ino)
      });
    } catch {
      // Skip unreadable anchor sample
    }
    if (anchors.length >= 8) break;
  }
  return anchors;
}

function buildFreshVolumeIdentityMeta(
  database: DatabaseSync,
  volume: StorageVolumeRecord,
  newRootPath: string
): StorageVolumeIdentityMeta {
  const prev = parseIdentityMeta(volume.identity_meta_json);
  const stat = fs.lstatSync(newRootPath, { bigint: true });
  const idFile = readLibraryIdentityFile(newRootPath);
  const anchorVersion: 1 | 2 | undefined =
    idFile.present && idFile.valid
      ? idFile.payload.version
      : prev?.anchorVersion;

  return {
    ...(anchorVersion ? { anchorVersion } : {}),
    volumeHint: {
      dev: String(stat.dev),
      ino: String(stat.ino)
    },
    anchorFolders: captureAnchorFoldersForVolume(database, volume.id, newRootPath)
  };
}

function resolveNextStagingRootsForRebind(
  volume: StorageVolumeRecord,
  oldRootPath: string,
  newRootPath: string,
  explicit?: { waitingRootPath?: string | null; processingRootPath?: string | null }
): { nextWaitingRootPath: string | null; nextProcessingRootPath: string | null } {
  const nextWaitingRootPath =
    explicit?.waitingRootPath !== undefined
      ? (explicit.waitingRootPath && explicit.waitingRootPath.trim() ? normalizeVolumeRootPath(explicit.waitingRootPath) : null)
      : remapStagingPathForVolumeRebind(volume.waiting_root_path, oldRootPath, newRootPath);
  const nextProcessingRootPath =
    explicit?.processingRootPath !== undefined
      ? (explicit.processingRootPath && explicit.processingRootPath.trim() ? normalizeVolumeRootPath(explicit.processingRootPath) : null)
      : remapStagingPathForVolumeRebind(volume.processing_root_path, oldRootPath, newRootPath);
  return { nextWaitingRootPath, nextProcessingRootPath };
}

function preflightSingleVolumeWithMeta(
  database: DatabaseSync,
  input: {
    volumeId: number;
    newRootPath: string;
    waitingRootPath?: string | null;
    processingRootPath?: string | null;
    maxFileChecks?: number;
    allowPendingDeletionRecovery?: boolean;
    topologyOverrides?: ReadonlyMap<number, Partial<StorageTopologyVolumeInput>>;
    globalRootOverrides?: {
      globalInboxRoot?: string | null;
      globalProcessingRoot?: string | null;
      globalWaitingRoot?: string | null;
    };
  }
): { result: VolumeRebindPreflightResult; captured: RebindToctouCapture } {
  const volume = volumeRegistryService.getRecordById(database, input.volumeId);
  if (!volume) {
    throw new VolumeRebindError('VOLUME_NOT_FOUND', `存储卷 #${input.volumeId} 不存在。`);
  }

  const blockers: VolumeRebindBlocker[] = [];
  const warnings: string[] = [];
  const oldRootPath = resolveEffectiveVolumeRoot(volume);
  const rawNewRoot = typeof input.newRootPath === 'string' ? input.newRootPath.trim() : '';

  const isWindowsStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]|^\\\\/.test(rawNewRoot);
  const pathImpl = isWindowsStyle ? path.win32 : path.posix;
  const isAbsoluteTarget = rawNewRoot.length > 0 && pathImpl.isAbsolute(rawNewRoot);
  const newRootPath = isAbsoluteTarget ? normalizeVolumeRootPath(rawNewRoot) : rawNewRoot;

  if (!isDatabasePersistentFile(database) || !storageService.isPersistentDatabaseWritable()) {
    blockers.push({
      code: 'DATABASE_NOT_PERSISTENT_WRITABLE',
      message: '持久 SQLite 数据库当前不可写，无法执行存储卷重绑。'
    });
  }

  if (!isAbsoluteTarget) {
    blockers.push({
      code: 'INVALID_TARGET_ROOT',
      message: '目标存储卷路径必须为绝对路径。'
    });
  }

  if (isAbsoluteTarget && areGalleryRootsEquivalent(oldRootPath, newRootPath)) {
    // Allow same root ONLY if primary has .env GALLERY_ROOT drift reconciliation? No: same root is a no-op rebind.
    blockers.push({
      code: 'SAME_VOLUME_ROOT',
      message: '目标路径与当前存储卷配置路径相同，无需重绑。'
    });
  }

  let newRootStat: fs.BigIntStats | null = null;
  if (isAbsoluteTarget) {
    const parsedRoot = pathImpl.parse(newRootPath).root;
    if (newRootPath === parsedRoot) {
      blockers.push({
        code: 'INVALID_TARGET_ROOT',
        message: '不允许将磁盘根目录直接配置为图库存储卷，请指定子目录。'
      });
    } else {
      try {
        const stat = fs.lstatSync(newRootPath, { bigint: true });
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          blockers.push({
            code: 'INVALID_TARGET_ROOT',
            message: '目标路径不是有效的直接目录（不允许符号链接或 NTFS 联接点）。'
          });
        } else {
          fs.accessSync(newRootPath, fs.constants.R_OK);
          newRootStat = stat;
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
        blockers.push({
          code: 'INVALID_TARGET_ROOT',
          message: `目标存储卷目录不可访问${code ? `（${code}）` : ''}。`
        });
      }
    }
  }

  const { nextWaitingRootPath, nextProcessingRootPath } = isAbsoluteTarget
    ? resolveNextStagingRootsForRebind(
        volume,
        oldRootPath,
        newRootPath,
        { waitingRootPath: input.waitingRootPath, processingRootPath: input.processingRootPath }
      )
    : { nextWaitingRootPath: null, nextProcessingRootPath: null };

  // Topology V2 check with simulated override(s) (including R-05 remapped staging roots)
  if (isAbsoluteTarget && !blockers.some((b) => b.code === 'INVALID_TARGET_ROOT')) {
    const overrides = new Map<number, Partial<StorageTopologyVolumeInput>>(input.topologyOverrides ?? []);
    if (!overrides.has(volume.id)) {
      overrides.set(volume.id, {
        rootPath: newRootPath,
        waitingRootPath: nextWaitingRootPath,
        processingRootPath: nextProcessingRootPath
      });
    }
    let effectiveGlobalOverrides = input.globalRootOverrides;
    if (!effectiveGlobalOverrides && volume.is_primary === 1) {
      const extraRoots = readGlobalIngestAndWaitingRoots(database);
      effectiveGlobalOverrides = {
        globalInboxRoot: remapStagingPathForVolumeRebind(extraRoots.globalInboxRoot, oldRootPath, newRootPath),
        globalProcessingRoot: remapStagingPathForVolumeRebind(extraRoots.globalProcessingRoot, oldRootPath, newRootPath),
        globalWaitingRoot: remapStagingPathForVolumeRebind(extraRoots.globalWaitingRoot, oldRootPath, newRootPath)
      };
    }
    const topo = buildSimulatedTopologyV2(database, overrides, undefined, effectiveGlobalOverrides);
    const relevantIssues = topo.issues.filter(
      (issue) => !issue.volumeIds || issue.volumeIds.length === 0 || issue.volumeIds.includes(volume.id)
    );
    if (relevantIssues.length > 0) {
      blockers.push({
        code: 'STORAGE_TOPOLOGY_INVALID',
        message: `存储拓扑校验未通过：${relevantIssues.map((i) => i.sanitizedMessage).join('；')}`
      });
    }
  }

  // Volume-scoped counts & operation blockers
  const indexedFolders = tableExists(database, 'folders')
    ? Number(
        (
          database
            .prepare("SELECT COUNT(*) AS cnt FROM folders WHERE role = 'normal' AND volume_id = ?")
            .get(volume.id) as { cnt: number } | undefined
        )?.cnt ?? 0
      )
    : 0;
  const indexedImages = tableExists(database, 'images')
    ? Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM images i
               JOIN folders f ON f.id = i.folder_id
               WHERE f.volume_id = ? AND i.is_deleted = 0 AND i.is_trashed = 0`
            )
            .get(volume.id) as { cnt: number } | undefined
        )?.cnt ?? 0
      )
    : 0;
  const affectedLocalCreatorFolders = tableExists(database, 'archive_catalog_local_creator_folders')
    ? Number(
        (
          database
            .prepare('SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = ?')
            .get(volume.id) as { cnt: number } | undefined
        )?.cnt ?? 0
      )
    : 0;
  const affectedLocalWorks = tableExists(database, 'archive_catalog_local_works')
    ? Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM archive_catalog_local_works lw
               JOIN archive_catalog_local_creator_folders cf ON cf.id = lw.local_creator_folder_id
               WHERE cf.volume_id = ?`
            )
            .get(volume.id) as { cnt: number } | undefined
        )?.cnt ?? 0
      )
    : 0;
  const affectedWorkRemovalPaths =
    tableExists(database, 'work_removal_paths') && tableHasColumn(database, 'work_removal_paths', 'volume_id')
      ? Number(
          (
            database
              .prepare('SELECT COUNT(*) AS cnt FROM work_removal_paths WHERE volume_id = ?')
              .get(volume.id) as { cnt: number } | undefined
          )?.cnt ?? 0
        )
      : 0;

  for (const dbBlocker of collectActiveDbBlockersForVolume(database, volume.id)) {
    blockers.push(dbBlocker);
  }

  let oldRootOffline = false;
  try {
    fs.lstatSync(oldRootPath);
  } catch (error) {
    const code = normalizeErrnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      oldRootOffline = true;
    }
  }

  let newQState: 'clean' | 'entries_present' | 'read_error' = 'clean';
  let oldQState: 'clean' | 'entries_present' | 'read_error' = 'clean';
  if (newRootStat) {
    const newQ = inspectDeleteQuarantine(newRootPath);
    const oldQ = inspectDeleteQuarantine(oldRootPath);
    newQState = newQ.state;
    oldQState = oldQ.state;
    if (newQ.state === 'entries_present' || oldQ.state === 'entries_present') {
      blockers.push({
        code: 'DELETE_QUARANTINE_JOURNALS_PRESENT',
        message: '目标或原存储卷隔离区存在未清理的删除恢复日志，请先完成恢复再重绑。'
      });
    }
    if (newQ.state === 'read_error' || oldQ.state === 'read_error') {
      const errCode = newQ.state === 'read_error' ? newQ.code : (oldQ.state === 'read_error' ? oldQ.code : null);
      blockers.push({
        code: 'DELETE_QUARANTINE_UNREADABLE',
        message: `目标或原存储卷删除隔离区无法读取${errCode ? `（${errCode}）` : ''}，无法确认不存在未恢复删除日志，拒绝重绑。`
      });
    }
  }

  // Identity anchor & media proof verification
  let proofLevel: VolumeRebindProofLevel = 'B_FINGERPRINT_SAMPLE';
  let anchorFolderTotal = 0;
  let anchorFolderMatched = 0;
  let checkedImageCount = 0;
  let matchedImageCount = 0;
  let mtimeDriftCount = 0;
  let sizeMismatchCount = 0;
  let missingFileCount = 0;

  if (newRootStat) {
    const expectedLibraryId = readPersistedLibraryId(database);
    const idFile = readLibraryIdentityFile(newRootPath);

    if (idFile.present && !idFile.valid) {
      blockers.push({
        code: 'IDENTITY_FILE_MISMATCH',
        message: '目标目录的身份锚点文件已损坏，拒绝重绑。'
      });
    } else if (idFile.present && idFile.valid) {
      if (expectedLibraryId && idFile.payload.libraryId !== expectedLibraryId) {
        blockers.push({
          code: 'IDENTITY_FILE_MISMATCH',
          message: '目标目录属于其他图库实例（libraryId 不匹配），严禁错挂重绑。'
        });
      } else if (idFile.payload.version === 2) {
        if (idFile.payload.volumeUuid !== volume.volume_uuid) {
          blockers.push({
            code: 'IDENTITY_FILE_MISMATCH',
            message: '目标目录的 v2 卷锚点 volumeUuid 与当前存储卷不匹配，请确认盘符归属或使用批量互换重绑。'
          });
        } else {
          proofLevel = 'A_ANCHOR_EXACT';
        }
      } else if (idFile.payload.version === 1) {
        if (volume.is_primary === 1) {
          proofLevel = 'A_ANCHOR_EXACT';
        } else {
          blockers.push({
            code: 'IDENTITY_FILE_MISMATCH',
            message: '目标目录持有主卷 v1 身份锚点，不能绑定到附加存储卷。'
          });
        }
      }
    }

    // Check top-level creator folders & sampled media files belonging to this volume
    const topFolders = tableExists(database, 'folders')
      ? (
          database
            .prepare(
              `SELECT DISTINCT folder_path FROM folders
               WHERE role = 'normal' AND volume_id = ?
               ORDER BY folder_path ASC`
            )
            .all(volume.id) as Array<{ folder_path: string }>
        )
          .map((row) => normalizePath(row.folder_path).split('/')[0] ?? '')
          .filter(Boolean)
      : [];
    const uniqueTopFolders = [...new Set(topFolders)];
    anchorFolderTotal = uniqueTopFolders.length;

    if (anchorFolderTotal > 0) {
      let diskDirSet = new Set<string>();
      try {
        diskDirSet = new Set(
          fs
            .readdirSync(newRootPath, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
            .map((entry) => (process.platform === 'win32' ? entry.name.toLocaleLowerCase() : entry.name))
        );
      } catch {
        // Already checked readable above
      }
      for (const topDir of uniqueTopFolders) {
        const key = process.platform === 'win32' ? topDir.toLocaleLowerCase() : topDir;
        if (diskDirSet.has(key)) {
          anchorFolderMatched += 1;
        }
      }

      if (proofLevel !== 'A_ANCHOR_EXACT') {
        const requiredRatio = anchorFolderTotal <= 3 ? 1 : 0.8;
        if (anchorFolderMatched / anchorFolderTotal < requiredRatio) {
          blockers.push({
            code: 'TARGET_MEDIA_MISMATCH',
            message: `目标目录仅命中 ${anchorFolderMatched}/${anchorFolderTotal} 个已索引顶层博主目录，未达到无锚点重绑证明门槛。`,
            count: anchorFolderTotal - anchorFolderMatched
          });
        }
      }
    } else if (indexedImages === 0 && proofLevel !== 'A_ANCHOR_EXACT') {
      proofLevel = 'UNINITIALIZED_EMPTY';
    }

    if (indexedImages > 0) {
      const limit = Math.max(1, Math.min(input.maxFileChecks ?? DEFAULT_MAX_REBIND_FILE_CHECKS, 10_000));
      const sampledRows = sampleActiveImagesForVolume(database, volume.id, indexedImages, limit);

      for (const sample of sampledRows) {
        checkedImageCount += 1;
        try {
          const full = safeJoin(newRootPath, sample.relative_path);
          const st = fs.lstatSync(full);
          if (!st.isFile() || st.isSymbolicLink()) {
            missingFileCount += 1;
            continue;
          }
          if (st.size !== sample.file_size) {
            sizeMismatchCount += 1;
            continue;
          }
          matchedImageCount += 1;
          if (Math.round(st.mtimeMs) !== Math.round(sample.mtime_ms)) {
            mtimeDriftCount += 1;
          }
        } catch {
          missingFileCount += 1;
        }
      }

      if (checkedImageCount > 0 && (missingFileCount > 0 || sizeMismatchCount > 0)) {
        const hitRate = matchedImageCount / checkedImageCount;
        if (proofLevel !== 'A_ANCHOR_EXACT' || hitRate < 0.8) {
          blockers.push({
            code: 'TARGET_MEDIA_MISMATCH',
            message: `目标目录媒体抽样核验失败（缺失 ${missingFileCount}、大小不一致 ${sizeMismatchCount}，抽样 ${checkedImageCount} 项）。`,
            count: missingFileCount + sizeMismatchCount
          });
        } else {
          warnings.push(
            `抽样发现 ${missingFileCount} 项缺失、${sizeMismatchCount} 项大小变化（v2 身份锚点已精确匹配，重绑后请按需执行扫描同步）。`
          );
        }
      }
      if (mtimeDriftCount > 0) {
        warnings.push(
          `检测到 ${mtimeDriftCount} 项抽样文件存在跨文件系统时间戳漂移；按防篡改原则不会伪造派生 stamp，访问时将诚实按需刷新缓存。`
        );
      }
    }
  }

  // Break the offline USB drive-letter change Catch-22 safely:
  // When the old volume root is genuinely offline, the new root matches the exact cryptographic
  // v1/v2 identity anchor (A_ANCHOR_EXACT), quarantine on newRoot is readable (not read_error),
  // and the ONLY blockers are PENDING_REMOVAL_OPERATIONS / DELETE_QUARANTINE_JOURNALS_PRESENT,
  // an explicit allowPendingDeletionRecovery=true opt-in permits rebinding so commitVolumeRebind
  // can immediately run recoverPendingDeletionsForVolumeWhileLocked() against the rebound root.
  const pendingDeletionBlockerCodes = new Set<VolumeRebindBlockerCode>([
    'PENDING_REMOVAL_OPERATIONS',
    'DELETE_QUARANTINE_JOURNALS_PRESENT'
  ]);
  const hasPendingDeletionBlocker = blockers.some((b) => pendingDeletionBlockerCodes.has(b.code));
  const quarantineExplainsMissingSamples =
    newQState === 'entries_present' && sizeMismatchCount === 0 && missingFileCount > 0;
  const hasOnlyPendingDeletionBlockers =
    hasPendingDeletionBlocker
    && blockers.every(
      (b) =>
        pendingDeletionBlockerCodes.has(b.code)
        || (quarantineExplainsMissingSamples && b.code === 'TARGET_MEDIA_MISMATCH')
    );
  const eligibleForPendingDeletionRecoveryRebind =
    Boolean(newRootStat)
    && oldRootOffline
    && oldQState === 'clean'
    && newQState !== 'read_error'
    && proofLevel === 'A_ANCHOR_EXACT'
    && hasOnlyPendingDeletionBlockers;

  const allowPendingDeletionRecovery = input.allowPendingDeletionRecovery === true;
  const usedPendingDeletionRecovery =
    allowPendingDeletionRecovery && eligibleForPendingDeletionRecoveryRebind;
  if (usedPendingDeletionRecovery) {
    const deferredMessages = blockers.map((b) => b.message).join('；');
    blockers.length = 0;
    warnings.push(
      `已启用离线换盘符删除恢复重绑（身份锚点精确匹配）：重绑提交后将立即对新路径执行挂起的 2PC 删除恢复（原拦截项：${deferredMessages}）。`
    );
  }
  const canRetryWithPendingDeletionRecovery =
    !allowPendingDeletionRecovery && eligibleForPendingDeletionRecoveryRebind;

  const envGalleryRootDiffers =
    volume.is_primary === 1 && !areGalleryRootsEquivalent(appConfig.galleryRoot, newRootPath);
  if (envGalleryRootDiffers) {
    warnings.push('主卷重绑后的路径与当前环境变量 GALLERY_ROOT 不同，重绑后以数据库主卷路径为准，建议稍后同步更新启动配置。');
  }

  const digestPayload = {
    volumeId: volume.id,
    volumeUuid: volume.volume_uuid,
    oldRootPath: computeCanonicalRootKey(oldRootPath),
    newRootPath: isAbsoluteTarget ? computeCanonicalRootKey(newRootPath) : newRootPath,
    nextWaitingRootPath: nextWaitingRootPath ? computeCanonicalRootKey(nextWaitingRootPath) : null,
    nextProcessingRootPath: nextProcessingRootPath ? computeCanonicalRootKey(nextProcessingRootPath) : null,
    newRootDev: newRootStat ? String(newRootStat.dev) : null,
    newRootIno: newRootStat ? String(newRootStat.ino) : null,
    proofLevel,
    allowPendingDeletionRecovery,
    indexedFolders,
    indexedImages,
    checkedImageCount,
    matchedImageCount,
    missingFileCount,
    sizeMismatchCount,
    blockers: blockers.map((b) => ({ code: b.code, count: b.count ?? null }))
  };
  const planDigest = createHash('sha256').update(JSON.stringify(digestPayload)).digest('hex');

  return {
    result: {
      canCommit: blockers.length === 0,
      volumeId: volume.id,
      volumeUuid: volume.volume_uuid,
      volumeSlug: volume.slug,
      volumeDisplayName: volume.display_name,
      isPrimary: volume.is_primary === 1,
      oldRootPath,
      newRootPath,
      proofLevel,
      planDigest,
      blockers,
      warnings,
      ...(canRetryWithPendingDeletionRecovery ? { canRetryWithPendingDeletionRecovery: true } : {}),
      summary: {
        indexedFolders,
        indexedImages,
        checkedImageCount,
        matchedImageCount,
        mtimeDriftCount,
        sizeMismatchCount,
        missingFileCount,
        anchorFolderTotal,
        anchorFolderMatched,
        affectedLocalCreatorFolders,
        affectedLocalWorks,
        affectedWorkRemovalPaths,
        envGalleryRootDiffers
      }
    },
    captured: {
      rootDev: newRootStat ? String(newRootStat.dev) : null,
      rootIno: newRootStat ? String(newRootStat.ino) : null,
      volumeUpdatedAt: volume.updated_at,
      volumeRootPath: volume.root_path,
      volumeCanonicalRootKey: volume.canonical_root_key,
      volumeIsEnabled: volume.is_enabled,
      usedPendingDeletionRecovery
    }
  };
}

function preflightSingleVolumeInternal(
  database: DatabaseSync,
  input: {
    volumeId: number;
    newRootPath: string;
    waitingRootPath?: string | null;
    processingRootPath?: string | null;
    maxFileChecks?: number;
    allowPendingDeletionRecovery?: boolean;
    topologyOverrides?: ReadonlyMap<number, Partial<StorageTopologyVolumeInput>>;
  }
): VolumeRebindPreflightResult {
  return preflightSingleVolumeWithMeta(database, input).result;
}

function applySingleVolumeRebindInsideTransaction(
  database: DatabaseSync,
  volume: StorageVolumeRecord,
  preview: VolumeRebindPreflightResult,
  options: {
    updateLastAppliedEnvRoot?: boolean;
    waitingRootPath?: string | null;
    processingRootPath?: string | null;
  } = {}
): VolumeRebindCommitResult {
  const now = new Date().toISOString();
  const newCanonicalRoot = normalizeVolumeRootPath(preview.newRootPath);
  const newCanonicalKey = computeCanonicalRootKey(newCanonicalRoot);
  const oldRootPrefixes = [...new Set([preview.oldRootPath, volume.root_path].filter((p) => Boolean(p) && p !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER))];
  const { nextWaitingRootPath, nextProcessingRootPath } = resolveNextStagingRootsForRebind(
    volume,
    preview.oldRootPath,
    newCanonicalRoot,
    { waitingRootPath: options.waitingRootPath, processingRootPath: options.processingRootPath }
  );

  const freshMeta = buildFreshVolumeIdentityMeta(database, volume, newCanonicalRoot);
  const shouldUpdateLastAppliedEnvRoot =
    volume.is_primary === 1
    && (options.updateLastAppliedEnvRoot === true
      || computeCanonicalRootKey(appConfig.galleryRoot) === newCanonicalKey);

  // 1. Update storage_volumes (NEVER touch legacy_gallery_root per frozen RFC #4=B; remap staging paths per R-05!).
  database
    .prepare(
      `UPDATE storage_volumes
       SET root_path = ?,
           canonical_root_key = ?,
           waiting_root_path = ?,
           processing_root_path = ?,
           last_applied_env_root = CASE WHEN ? = 1 THEN ? ELSE last_applied_env_root END,
           identity_meta_json = ?,
           last_verified_at = ?,
           last_seen_online_at = ?,
           updated_at = ?
       WHERE id = ?`
    )
    .run(
      newCanonicalRoot,
      newCanonicalKey,
      nextWaitingRootPath,
      nextProcessingRootPath,
      shouldUpdateLastAppliedEnvRoot ? 1 : 0,
      normalizeVolumeRootPath(appConfig.galleryRoot),
      JSON.stringify(freshMeta),
      now,
      now,
      now,
      volume.id
    );

  // 2. Rewrite archive_catalog_local_creator_folders (scoped strictly to volume.id).
  let updatedCreatorFolders = 0;
  const affectedLocalCreatorFolderIds: number[] = [];
  if (tableExists(database, 'archive_catalog_local_creator_folders')) {
    const folderRows = database
      .prepare('SELECT id, relative_path, root_path, absolute_path FROM archive_catalog_local_creator_folders WHERE volume_id = ?')
      .all(volume.id) as Array<{ id: number; relative_path: string; root_path: string; absolute_path: string }>;
    const updateFolder = database.prepare(
      'UPDATE archive_catalog_local_creator_folders SET root_path = ?, absolute_path = ?, updated_at = ? WHERE id = ?'
    );
    for (const row of folderRows) {
      affectedLocalCreatorFolderIds.push(row.id);
      const segments = normalizePath(row.relative_path).split('/').filter(Boolean);
      const nextAbsolute = segments.length > 0 ? path.join(newCanonicalRoot, ...segments) : newCanonicalRoot;
      const result = updateFolder.run(newCanonicalRoot, nextAbsolute, now, row.id);
      updatedCreatorFolders += Number(result.changes ?? 0);
    }
  }

  // 3. Rewrite archive_catalog_local_works (scoped strictly to folders on volume.id).
  let updatedLocalWorks = 0;
  const affectedLocalWorkIds: number[] = [];
  if (tableExists(database, 'archive_catalog_local_works') && affectedLocalCreatorFolderIds.length > 0) {
    const workRows = database
      .prepare(
        `SELECT lw.id, cf.relative_path AS creator_rel, lw.relative_path AS work_rel, lw.absolute_path
         FROM archive_catalog_local_works lw
         JOIN archive_catalog_local_creator_folders cf ON cf.id = lw.local_creator_folder_id
         WHERE cf.volume_id = ?`
      )
      .all(volume.id) as Array<{ id: number; creator_rel: string; work_rel: string; absolute_path: string }>;
    const updateWork = database.prepare(
      'UPDATE archive_catalog_local_works SET absolute_path = ?, updated_at = ? WHERE id = ?'
    );
    for (const row of workRows) {
      affectedLocalWorkIds.push(row.id);
      const combinedRel = `${normalizePath(row.creator_rel)}/${normalizePath(row.work_rel)}`;
      const segments = combinedRel.split('/').filter(Boolean);
      const nextAbsolute = segments.length > 0 ? path.join(newCanonicalRoot, ...segments) : newCanonicalRoot;
      if (nextAbsolute !== row.absolute_path) {
        const result = updateWork.run(nextAbsolute, now, row.id);
        updatedLocalWorks += Number(result.changes ?? 0);
      }
    }
  }

  // 4. Rewrite work_removal_paths.absolute_path (scoped strictly to volume.id).
  let updatedWorkRemovalPaths = 0;
  if (tableExists(database, 'work_removal_paths') && tableHasColumn(database, 'work_removal_paths', 'volume_id')) {
    const removalRows = database
      .prepare('SELECT work_id, local_work_id, relative_path, absolute_path FROM work_removal_paths WHERE volume_id = ?')
      .all(volume.id) as Array<{ work_id: number; local_work_id: number; relative_path: string; absolute_path: string }>;
    const updateRemoval = database.prepare(
      'UPDATE work_removal_paths SET absolute_path = ? WHERE work_id = ? AND local_work_id = ?'
    );
    for (const row of removalRows) {
      const segments = normalizePath(row.relative_path).split('/').filter(Boolean);
      const nextAbsolute =
        segments.length > 0
          ? path.join(newCanonicalRoot, ...segments)
          : (rewriteAbsolutePathPrefix(row.absolute_path, oldRootPrefixes, newCanonicalRoot) ?? row.absolute_path);
      if (nextAbsolute !== row.absolute_path) {
        const result = updateRemoval.run(nextAbsolute, row.work_id, row.local_work_id);
        updatedWorkRemovalPaths += Number(result.changes ?? 0);
      }
    }
  }

  // 5. Rewrite embedded $.path in archive_catalog_local_fulfillments and media_fulfillment_adjustments
  //    strictly for local_works belonging to this volume (chunked <= 500 vars per query per Track 1 #2;
  //    ZERO touching of 603k images table!).
  let updatedFulfillments = 0;
  let updatedAdjustments = 0;
  if (affectedLocalWorkIds.length > 0) {
    updatedFulfillments = rewriteSnapshotJsonPathColumn(
      database,
      'archive_catalog_local_fulfillments',
      'id',
      'local_snapshot_json',
      oldRootPrefixes,
      newCanonicalRoot,
      {
        inColumn: 'local_work_id',
        inValues: affectedLocalWorkIds
      }
    );
    if (tableExists(database, 'archive_catalog_local_fulfillments')) {
      const fulfillmentIds: number[] = [];
      for (const chunk of chunkArray(affectedLocalWorkIds, SQLITE_IN_CHUNK_SIZE)) {
        const placeholders = chunk.map(() => '?').join(',');
        const rows = database
          .prepare(`SELECT id FROM archive_catalog_local_fulfillments WHERE local_work_id IN (${placeholders})`)
          .all(...chunk) as Array<{ id: number }>;
        for (const row of rows) {
          fulfillmentIds.push(row.id);
        }
      }
      if (fulfillmentIds.length > 0) {
        const beforeUpdated = rewriteSnapshotJsonPathColumn(
          database,
          'media_fulfillment_adjustments',
          'id',
          'before_snapshot_json',
          oldRootPrefixes,
          newCanonicalRoot,
          {
            inColumn: 'fulfillment_id',
            inValues: fulfillmentIds
          }
        );
        const afterUpdated = rewriteSnapshotJsonPathColumn(
          database,
          'media_fulfillment_adjustments',
          'id',
          'after_snapshot_json',
          oldRootPrefixes,
          newCanonicalRoot,
          {
            inColumn: 'fulfillment_id',
            inValues: fulfillmentIds
          }
        );
        updatedAdjustments = beforeUpdated + afterUpdated;
      }
    }
  }

  // 6. If primary volume, keep app_settings['library.identity.v1'], scanner root metadata,
  //    and same-drive/same-mount global staging settings synchronized (R-05).
  if (volume.is_primary === 1 && tableExists(database, 'app_settings')) {
    const existingIdentityRow = database
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(LIBRARY_IDENTITY_SETTING_KEY) as { value: string } | undefined;
    let existingLibraryId: string | undefined;
    let existingCreatedAt: string | undefined;
    if (existingIdentityRow?.value) {
      try {
        const parsed = JSON.parse(existingIdentityRow.value) as { libraryId?: string; createdAt?: string };
        existingLibraryId = parsed.libraryId;
        existingCreatedAt = parsed.createdAt;
      } catch {
        // Ignore malformed legacy value
      }
    }
    const nextIdentity = buildLibraryIdentityRecord({
      database,
      canonicalRoot: newCanonicalRoot,
      libraryId: existingLibraryId,
      createdAt: existingCreatedAt
    });
    const upsertSetting = database.prepare(
      `INSERT INTO app_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    );
    upsertSetting.run(LIBRARY_IDENTITY_SETTING_KEY, JSON.stringify(nextIdentity));
    upsertSetting.run(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY, normalizePath(newCanonicalRoot));
    database
      .prepare('DELETE FROM app_settings WHERE key IN (?, ?)')
      .run(LIBRARY_REBUILD_REQUIRED_SETTING_KEY, PREVIOUS_GALLERY_ROOT_SETTING_KEY);

    // R-05: Remap primary global waiting root and local_ingest.settings if on the rebound drive/mount.
    const rawWaitingRow = database
      .prepare("SELECT value FROM app_settings WHERE key = 'local-admission.waiting-root.v1'")
      .get() as { value: string } | undefined;
    if (rawWaitingRow?.value && rawWaitingRow.value.trim()) {
      const remappedWaiting = remapStagingPathForVolumeRebind(
        rawWaitingRow.value.trim(),
        preview.oldRootPath,
        newCanonicalRoot
      );
      if (remappedWaiting && remappedWaiting !== rawWaitingRow.value.trim()) {
        upsertSetting.run('local-admission.waiting-root.v1', remappedWaiting);
      }
    }
    const rawIngestRow = database
      .prepare("SELECT value FROM app_settings WHERE key = 'local_ingest.settings'")
      .get() as { value: string } | undefined;
    if (rawIngestRow?.value) {
      try {
        const parsed = JSON.parse(rawIngestRow.value) as Record<string, unknown>;
        let changed = false;
        if (typeof parsed.libraryRoot === 'string' && parsed.libraryRoot.trim() !== newCanonicalRoot) {
          parsed.libraryRoot = newCanonicalRoot;
          changed = true;
        }
        if (typeof parsed.inboxRoot === 'string' && parsed.inboxRoot.trim()) {
          const nextInbox = remapStagingPathForVolumeRebind(parsed.inboxRoot, preview.oldRootPath, newCanonicalRoot);
          if (nextInbox && nextInbox !== parsed.inboxRoot) {
            parsed.inboxRoot = nextInbox;
            changed = true;
          }
        }
        if (typeof parsed.processingRoot === 'string' && parsed.processingRoot.trim()) {
          const nextProc = remapStagingPathForVolumeRebind(parsed.processingRoot, preview.oldRootPath, newCanonicalRoot);
          if (nextProc && nextProc !== parsed.processingRoot) {
            parsed.processingRoot = nextProc;
            changed = true;
          }
        }
        if (changed) {
          upsertSetting.run('local_ingest.settings', JSON.stringify(parsed));
        }
      } catch {
        // Ignore malformed legacy settings JSON.
      }
    }
  }

  return {
    ok: true,
    volumeId: volume.id,
    volumeUuid: volume.volume_uuid,
    oldRootPath: preview.oldRootPath,
    newRootPath: newCanonicalRoot,
    planDigest: preview.planDigest,
    proofLevel: preview.proofLevel,
    updatedCounts: {
      images: 0,
      localCreatorFolders: updatedCreatorFolders,
      localWorks: updatedLocalWorks,
      workRemovalPaths: updatedWorkRemovalPaths,
      localFulfillments: updatedFulfillments,
      mediaFulfillmentAdjustments: updatedAdjustments
    },
    warnings: preview.warnings
  };
}

function runImmediateTransaction<T>(database: DatabaseSync, fn: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors
    }
    throw error;
  }
}

export function preflightVolumeRebind(
  input: {
    volumeId: number;
    newRootPath: string;
    waitingRootPath?: string | null;
    processingRootPath?: string | null;
    maxFileChecks?: number;
    allowPendingDeletionRecovery?: boolean;
  },
  database: DatabaseSync = databaseManager.connection
): VolumeRebindPreflightResult {
  return preflightSingleVolumeInternal(database, input);
}

export async function commitVolumeRebind(
  input: {
    volumeId: number;
    newRootPath: string;
    planDigest: string;
    waitingRootPath?: string | null;
    processingRootPath?: string | null;
    updateLastAppliedEnvRoot?: boolean;
    maxFileChecks?: number;
    allowPendingDeletionRecovery?: boolean;
  },
  database: DatabaseSync = databaseManager.connection
): Promise<VolumeRebindCommitResult> {
  shutdownCoordinator.assertNotDraining('storage volume rebind');
  const expectedDigest = typeof input.planDigest === 'string' ? input.planDigest.trim() : '';
  if (!expectedDigest) {
    throw new VolumeRebindError('PLAN_DIGEST_REQUIRED', '提交存储卷重绑必须提供预检生成的 planDigest。');
  }

  const result = await maintenanceOperationLock.runExclusive(async () => {
    // C6-08: Perform full read-only preflight (including indexed media sampling + disk lstat I/O)
    // OUTSIDE SQLite BEGIN IMMEDIATE so slow/spinning USB I/O never stalls the SQLite write lock.
    const { result: preview, captured } = preflightSingleVolumeWithMeta(database, {
      volumeId: input.volumeId,
      newRootPath: input.newRootPath,
      waitingRootPath: input.waitingRootPath,
      processingRootPath: input.processingRootPath,
      maxFileChecks: input.maxFileChecks,
      allowPendingDeletionRecovery: input.allowPendingDeletionRecovery
    });
    if (!preview.canCommit || preview.blockers.length > 0) {
      throw new VolumeRebindError(
        'REBIND_BLOCKED',
        `存储卷重绑被安全预检拦截：${preview.blockers.map((b) => b.message).join('；')}`,
        { blockers: preview.blockers }
      );
    }
    if (preview.planDigest !== expectedDigest) {
      throw new VolumeRebindError(
        'PLAN_DIGEST_MISMATCH',
        '存储卷状态或目录指纹在预检后发生变化，请重新执行预检后再确认重绑。'
      );
    }

    const applied = runImmediateTransaction(database, () => {
      const volume = verifySingleRebindToctouInsideTransaction(database, preview, captured, {
        allowPendingDeletionRecovery: input.allowPendingDeletionRecovery === true
      });
      return applySingleVolumeRebindInsideTransaction(database, volume, preview, {
        updateLastAppliedEnvRoot: input.updateLastAppliedEnvRoot,
        waitingRootPath: input.waitingRootPath,
        processingRootPath: input.processingRootPath
      });
    });

    libraryIdentityService.resetSessionBaseline(database);
    volumeRegistryService.invalidateCache(database);
    storageService.refreshAvailability();
    invalidateGalleryStatisticsCache();

    // Prioritize any deferred 2PC deletion recovery for the newly rebound volume while holding lock.
    try {
      const { permanentDeletionService } = await import('./permanent-deletion-service.js');
      await permanentDeletionService.recoverPendingDeletionsForVolumeWhileLocked(input.volumeId);
    } catch {
      // Recovery failures are tracked in permanentDeletionService diagnostics without rolling back committed rebind.
    }

    return applied;
  });

  // Reconcile watcher roots if watcher is active.
  try {
    const { watcherService } = await import('./watcher-service.js');
    if (watcherService.getWatchedVolumeIds().length > 0) {
      await watcherService.start();
    }
  } catch {
    // Ignore watcher restart noise in headless/test contexts.
  }

  return result;
}

function preflightBatchVolumeRebindWithMeta(
  mappings: readonly BatchVolumeRebindMapping[],
  database: DatabaseSync = databaseManager.connection
): {
  result: BatchVolumeRebindPreflightResult;
  capturedByVolumeId: Map<number, RebindToctouCapture>;
} {
  const blockers: VolumeRebindBlocker[] = [];
  const warnings: string[] = [];
  const capturedByVolumeId = new Map<number, RebindToctouCapture>();

  if (!Array.isArray(mappings) || mappings.length === 0) {
    blockers.push({
      code: 'INVALID_TARGET_ROOT',
      message: '批量重绑至少需要指定一个存储卷映射。'
    });
  }

  const seenVolumeIds = new Set<number>();
  const seenTargetKeys = new Set<string>();
  const overrides = new Map<number, Partial<StorageTopologyVolumeInput>>();
  const existingRecordsById = new Map(
    volumeRegistryService.listRecords(database).map((rec) => [rec.id, rec])
  );
  let batchGlobalOverrides: {
    globalInboxRoot?: string | null;
    globalProcessingRoot?: string | null;
    globalWaitingRoot?: string | null;
  } | undefined;

  for (const mapping of mappings) {
    if (seenVolumeIds.has(mapping.volumeId)) {
      blockers.push({
        code: 'BATCH_DUPLICATE_VOLUME',
        message: `批量重绑包含重复的存储卷 ID #${mapping.volumeId}。`
      });
    }
    seenVolumeIds.add(mapping.volumeId);

    const trimmed = typeof mapping.newRootPath === 'string' ? mapping.newRootPath.trim() : '';
    const isWindowsStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed);
    const pathImpl = isWindowsStyle ? path.win32 : path.posix;
    if (trimmed && pathImpl.isAbsolute(trimmed)) {
      const key = computeCanonicalRootKey(trimmed);
      if (seenTargetKeys.has(key)) {
        blockers.push({
          code: 'BATCH_DUPLICATE_TARGET_ROOT',
          message: '批量重绑中存在多个存储卷指向同一目标目录。'
        });
      }
      seenTargetKeys.add(key);
      const normalizedTarget = normalizeVolumeRootPath(trimmed);
      const existingRec = existingRecordsById.get(mapping.volumeId);
      const oldRoot = existingRec ? resolveEffectiveVolumeRoot(existingRec) : normalizedTarget;
      const staging = existingRec
        ? resolveNextStagingRootsForRebind(existingRec, oldRoot, normalizedTarget, {
            waitingRootPath: mapping.waitingRootPath,
            processingRootPath: mapping.processingRootPath
          })
        : { nextWaitingRootPath: mapping.waitingRootPath ?? null, nextProcessingRootPath: mapping.processingRootPath ?? null };
      overrides.set(mapping.volumeId, {
        rootPath: normalizedTarget,
        waitingRootPath: staging.nextWaitingRootPath,
        processingRootPath: staging.nextProcessingRootPath
      });
      if (existingRec?.is_primary === 1) {
        const extraRoots = readGlobalIngestAndWaitingRoots(database);
        batchGlobalOverrides = {
          globalInboxRoot: remapStagingPathForVolumeRebind(extraRoots.globalInboxRoot, oldRoot, normalizedTarget),
          globalProcessingRoot: remapStagingPathForVolumeRebind(extraRoots.globalProcessingRoot, oldRoot, normalizedTarget),
          globalWaitingRoot: remapStagingPathForVolumeRebind(extraRoots.globalWaitingRoot, oldRoot, normalizedTarget)
        };
      }
    }
  }

  const items: VolumeRebindPreflightResult[] = [];
  for (const mapping of mappings) {
    try {
      const { result: item, captured } = preflightSingleVolumeWithMeta(database, {
        volumeId: mapping.volumeId,
        newRootPath: mapping.newRootPath,
        waitingRootPath: mapping.waitingRootPath,
        processingRootPath: mapping.processingRootPath,
        topologyOverrides: overrides,
        globalRootOverrides: batchGlobalOverrides
      });
      items.push(item);
      capturedByVolumeId.set(item.volumeId, captured);
      for (const w of item.warnings) {
        warnings.push(`[${item.volumeDisplayName}] ${w}`);
      }
    } catch (error) {
      if (error instanceof VolumeRebindError) {
        blockers.push({
          code: error.code === 'VOLUME_NOT_FOUND' ? 'VOLUME_NOT_FOUND' : 'INVALID_TARGET_ROOT',
          message: sanitizeHostPathsInMessage(error.message)
        });
      } else {
        throw error;
      }
    }
  }

  const allItemsCanCommit = items.length === mappings.length && items.every((item) => item.canCommit);
  const batchPlanDigest = createHash('sha256')
    .update(
      JSON.stringify({
        blockers: blockers.map((b) => b.code),
        items: items.map((item) => ({ volumeId: item.volumeId, planDigest: item.planDigest }))
      })
    )
    .digest('hex');

  return {
    result: {
      canCommit: blockers.length === 0 && allItemsCanCommit,
      batchPlanDigest,
      blockers,
      warnings,
      items
    },
    capturedByVolumeId
  };
}

export function preflightBatchVolumeRebind(
  mappings: readonly BatchVolumeRebindMapping[],
  database: DatabaseSync = databaseManager.connection
): BatchVolumeRebindPreflightResult {
  return preflightBatchVolumeRebindWithMeta(mappings, database).result;
}

export async function commitBatchVolumeRebind(
  input: {
    mappings: readonly BatchVolumeRebindMapping[];
    batchPlanDigest: string;
  },
  database: DatabaseSync = databaseManager.connection
): Promise<BatchVolumeRebindCommitResult> {
  shutdownCoordinator.assertNotDraining('batch storage volume rebind');
  const expectedDigest = typeof input.batchPlanDigest === 'string' ? input.batchPlanDigest.trim() : '';
  if (!expectedDigest) {
    throw new VolumeRebindError('PLAN_DIGEST_REQUIRED', '提交批量盘符重绑必须提供预检生成的 batchPlanDigest。');
  }

  const committed = await maintenanceOperationLock.runExclusive(async () => {
    // C6-08: Perform batch read-only preflight OUTSIDE SQLite BEGIN IMMEDIATE.
    const { result: preview, capturedByVolumeId } = preflightBatchVolumeRebindWithMeta(input.mappings, database);
    if (!preview.canCommit) {
      const allBlockers = [
        ...preview.blockers,
        ...preview.items.flatMap((item) => item.blockers)
      ];
      throw new VolumeRebindError(
        'REBIND_BLOCKED',
        `批量存储卷重绑被安全预检拦截：${allBlockers.map((b) => b.message).join('；')}`,
        { blockers: allBlockers }
      );
    }
    if (preview.batchPlanDigest !== expectedDigest) {
      throw new VolumeRebindError(
        'PLAN_DIGEST_MISMATCH',
        '批量重绑预检后卷状态发生变化，请重新预检后再确认提交。'
      );
    }

    const appliedItems = runImmediateTransaction(database, () => {
      // Phase 1: Verify O(1) TOCTOU for every volume and assign temporary unique canonical_root_key
      // values to avoid intermediate UNIQUE collisions during atomic swaps (G:\ <-> Z:\).
      const volumeRecords = new Map<number, StorageVolumeRecord>();
      for (const item of preview.items) {
        const captured = capturedByVolumeId.get(item.volumeId);
        if (!captured) {
          throw new VolumeRebindError('PLAN_DIGEST_MISMATCH', '批量重绑缺少卷指纹快照，请重新预检。');
        }
        const vol = verifySingleRebindToctouInsideTransaction(database, item, captured);
        volumeRecords.set(item.volumeId, vol);
        database
          .prepare('UPDATE storage_volumes SET canonical_root_key = ? WHERE id = ?')
          .run(`__REBIND_SWAP_TMP_${vol.id}_${vol.volume_uuid}`, vol.id);
      }

      // Phase 2: Apply final root_path, canonical_root_key, staging roots, catalog, work_removal_paths, and JSON snapshots.
      const mappingByVolumeId = new Map(input.mappings.map((m) => [m.volumeId, m]));
      const results: VolumeRebindCommitResult[] = [];
      for (const item of preview.items) {
        const vol = volumeRecords.get(item.volumeId)!;
        const mapping = mappingByVolumeId.get(item.volumeId);
        results.push(
          applySingleVolumeRebindInsideTransaction(database, vol, item, {
            updateLastAppliedEnvRoot: vol.is_primary === 1,
            waitingRootPath: mapping?.waitingRootPath,
            processingRootPath: mapping?.processingRootPath
          })
        );
      }

      return { items: results, warnings: preview.warnings, batchPlanDigest: preview.batchPlanDigest };
    });

    libraryIdentityService.resetSessionBaseline(database);
    volumeRegistryService.invalidateCache(database);
    storageService.refreshAvailability();
    invalidateGalleryStatisticsCache();

    try {
      const { permanentDeletionService } = await import('./permanent-deletion-service.js');
      for (const item of appliedItems.items) {
        await permanentDeletionService.recoverPendingDeletionsForVolumeWhileLocked(item.volumeId);
      }
    } catch {
      // Tracked in recovery diagnostics
    }

    return appliedItems;
  });

  try {
    const { watcherService } = await import('./watcher-service.js');
    if (watcherService.getWatchedVolumeIds().length > 0) {
      await watcherService.start();
    }
  } catch {
    // Ignore watcher restart noise
  }

  return {
    ok: true,
    batchPlanDigest: committed.batchPlanDigest,
    items: committed.items,
    warnings: committed.warnings
  };
}
