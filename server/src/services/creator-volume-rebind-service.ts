import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import { databaseManager } from '../db/database.js';
import { chunkArray, SQLITE_IN_CHUNK_SIZE } from '../db/sql-chunk-utils.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  normalizeCreatorFolderOccupationKey,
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
  libraryIdentityService,
  type LibraryIdentityAnchor
} from './library-identity-service.js';
import { maintenanceOperationLock } from './maintenance-operation-lock.js';
import { shutdownCoordinator } from './shutdown-coordinator.js';
import { storageService } from './storage-service.js';
import {
  volumeRegistryService,
  type VolumeRuntimeInfo
} from './volume-registry-service.js';
import { rewriteSnapshotJsonPathColumn } from './volume-rebind-core.js';

/**
 * Frozen RFC §6.3 #1: Escape all three SQLite LIKE special characters (\, _, %)
 * so creator folder names containing underscores or percent signs never match sibling folders.
 */
export function escapeSqliteLikePattern(value: string): string {
  return value.replace(/[\\_%]/g, '\\$&');
}

export type CreatorVolumeRebindBlockerCode =
  | 'DATABASE_NOT_PERSISTENT_WRITABLE'
  | 'CREATOR_NOT_FOUND'
  | 'VOLUME_NOT_FOUND'
  | 'SAME_VOLUME'
  | 'TARGET_VOLUME_UNAVAILABLE'
  | 'TARGET_DIRECTORY_MISSING'
  | 'CASE_MISMATCH_REQUIRED'
  | 'SOURCE_DIRECTORY_STILL_EXISTS'
  | 'SOURCE_DIRECTORY_UNREADABLE'
  | 'TARGET_MEDIA_MISMATCH'
  | 'CREATOR_HAS_TRASHED_WORKS_OR_MEDIA'
  | 'CREATOR_HAS_ACTIVE_OPERATIONS'
  | 'CREATOR_MULTI_FOLDER_CONFLICT';

export interface CreatorVolumeRebindBlocker {
  code: CreatorVolumeRebindBlockerCode;
  message: string;
  count?: number;
}

export interface CreatorVolumeRebindPreflightResult {
  canCommit: boolean;
  requiresSourceOfflineConfirmation: boolean;
  creatorFolderId: number;
  creatorFolderPath: string;
  topLevelDirName: string;
  canonicalCreatorId: number | null;
  fromVolumeId: number;
  fromVolumeDisplayName: string;
  fromVolumeOnline: boolean;
  toVolumeId: number;
  toVolumeUuid: string;
  toVolumeDisplayName: string;
  planDigest: string;
  blockers: CreatorVolumeRebindBlocker[];
  warnings: string[];
  summary: {
    affectedFolderCount: number;
    affectedImageCount: number;
    sampledImageCount: number;
    matchedImageCount: number;
    missingSampleCount: number;
    sizeMismatchCount: number;
    mtimeDriftCount: number;
    mtimePreserved: boolean;
    affectedLocalCreatorFolderCount: number;
    affectedLocalWorkCount: number;
    activeWorkTrashCount: number;
    activeMediaTrashCount: number;
  };
}

export interface CreatorRebindVerificationScanResult {
  triggered: boolean;
  status: 'completed' | 'completed_with_errors' | 'blocked' | 'failed' | 'skipped';
  scanRunId: number | null;
  discoveryTrusted: boolean | null;
  message: string | null;
}

export interface CreatorVolumeRebindCommitResult {
  ok: true;
  eventId: number;
  creatorFolderId: number;
  creatorFolderPath: string;
  fromVolumeId: number;
  toVolumeId: number;
  planDigest: string;
  mtimePreserved: boolean;
  updatedCounts: {
    folders: number;
    folderScanStateCleared: number;
    imagesAbsolutePathUpdated: number;
    localCreatorFolders: number;
    localWorks: number;
    workRemovalPaths: number;
    localFulfillments: number;
    mediaFulfillmentAdjustments: number;
  };
  verificationScan: CreatorRebindVerificationScanResult;
  warnings: string[];
}

export type CreatorVolumeRebindErrorCode =
  | 'CREATOR_NOT_FOUND'
  | 'VOLUME_NOT_FOUND'
  | 'PLAN_DIGEST_REQUIRED'
  | 'PLAN_DIGEST_MISMATCH'
  | 'SOURCE_OFFLINE_CONFIRMATION_REQUIRED'
  | 'CREATOR_REBIND_BLOCKED'
  | 'DATABASE_NOT_PERSISTENT_WRITABLE';

export class CreatorVolumeRebindError extends Error {
  readonly status: 404 | 409 | 503;

  constructor(
    readonly code: CreatorVolumeRebindErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
    status?: 404 | 409 | 503
  ) {
    super(message);
    this.name = 'CreatorVolumeRebindError';
    this.status =
      status
      ?? (code === 'CREATOR_NOT_FOUND' || code === 'VOLUME_NOT_FOUND'
        ? 404
        : code === 'DATABASE_NOT_PERSISTENT_WRITABLE'
          ? 503
          : 409);
  }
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

function parseIdentityMeta(raw: string | null | undefined): StorageVolumeIdentityMeta {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as StorageVolumeIdentityMeta)
      : {};
  } catch {
    return {};
  }
}

function findDirectTopLevelEntry(
  rootPath: string,
  expectedTopName: string
): { exactMatch: fs.Dirent | null; caseMismatchEntry: fs.Dirent | null } {
  const entries = fs.readdirSync(rootPath, { withFileTypes: true });
  const expectedKey = normalizeCreatorFolderOccupationKey(expectedTopName);
  let exactMatch: fs.Dirent | null = null;
  let caseMismatchEntry: fs.Dirent | null = null;

  for (const entry of entries) {
    if (entry.name === expectedTopName) {
      exactMatch = entry;
      break;
    }
    if (!caseMismatchEntry && normalizeCreatorFolderOccupationKey(entry.name) === expectedKey) {
      caseMismatchEntry = entry;
    }
  }
  return { exactMatch, caseMismatchEntry };
}

function computeRefreshedVolumeAnchorMeta(
  database: DatabaseSync,
  volume: StorageVolumeRecord,
  volumeRoot: string,
  volumeOnline: boolean,
  adjustment: { excludeTopKey?: string; includeTopName?: string } = {}
): StorageVolumeIdentityMeta {
  const meta = parseIdentityMeta(volume.identity_meta_json);
  const topFolderRows = database
    .prepare(
      `SELECT DISTINCT
         CASE
           WHEN instr(replace(folder_path, '\\', '/'), '/') > 0
             THEN substr(replace(folder_path, '\\', '/'), 1, instr(replace(folder_path, '\\', '/'), '/') - 1)
           ELSE replace(folder_path, '\\', '/')
         END AS top_folder
       FROM folders
       WHERE role = 'normal' AND volume_id = ?
       ORDER BY top_folder ASC`
    )
    .all(volume.id) as Array<{ top_folder: string }>;

  const effectiveTopNames: string[] = [];
  const seenKeys = new Set<string>();
  for (const row of topFolderRows) {
    const top = normalizePath(row.top_folder).split('/')[0];
    if (!top) continue;
    const key = normalizeCreatorFolderOccupationKey(top);
    if (adjustment.excludeTopKey && key === adjustment.excludeTopKey) continue;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    effectiveTopNames.push(top);
  }
  if (adjustment.includeTopName) {
    const incKey = normalizeCreatorFolderOccupationKey(adjustment.includeTopName);
    if (!seenKeys.has(incKey)) {
      seenKeys.add(incKey);
      effectiveTopNames.push(adjustment.includeTopName);
      effectiveTopNames.sort((a, b) => a.localeCompare(b));
    }
  }

  if (effectiveTopNames.length === 0) {
    meta.anchorFolders = [];
  } else if (volumeOnline) {
    const anchors: LibraryIdentityAnchor[] = [];
    for (const top of effectiveTopNames) {
      try {
        const st = fs.lstatSync(safeJoin(volumeRoot, top), { bigint: true });
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        anchors.push({
          folderPath: top,
          dev: String(st.dev),
          ino: String(st.ino)
        });
      } catch {
        // Skip unreadable folder
      }
      if (anchors.length >= 8) break;
    }
    meta.anchorFolders = anchors;
  } else {
    meta.anchorFolders = (meta.anchorFolders ?? []).filter((anchor) =>
      seenKeys.has(normalizeCreatorFolderOccupationKey(normalizePath(anchor.folderPath).split('/')[0] ?? ''))
    );
  }

  return meta;
}

/**
 * Index-guided stratified media sampling across affected creator folders (Track 1 #1).
 * Hits idx_images_folder_visible_sort directly with ZERO ROW_NUMBER() window sort or temp B-tree.
 */
function sampleActiveImagesForFolders(
  database: DatabaseSync,
  affectedFolderIds: readonly number[],
  maxSamples = 20
): Array<{ relative_path: string; file_size: number; mtime_ms: number }> {
  if (affectedFolderIds.length === 0 || maxSamples <= 0) {
    return [];
  }
  const stmt = database.prepare(
    `SELECT relative_path, file_size, mtime_ms
     FROM images
     WHERE folder_id = ? AND is_deleted = 0 AND is_trashed = 0
     ORDER BY sort_timestamp DESC, id DESC
     LIMIT ?`
  );
  const results: Array<{ relative_path: string; file_size: number; mtime_ms: number }> = [];
  const folderCount = affectedFolderIds.length;

  if (folderCount <= maxSamples) {
    const basePerFolder = Math.max(1, Math.floor(maxSamples / folderCount));
    let remainder = Math.max(0, maxSamples - basePerFolder * folderCount);
    for (const folderId of affectedFolderIds) {
      if (results.length >= maxSamples) break;
      const take = basePerFolder + (remainder > 0 ? 1 : 0);
      if (remainder > 0) remainder -= 1;
      const rows = stmt.all(folderId, take) as Array<{
        relative_path: string;
        file_size: number;
        mtime_ms: number;
      }>;
      for (const row of rows) {
        results.push(row);
        if (results.length >= maxSamples) break;
      }
    }
    // Backfill remaining sample budget from folders that have additional images
    if (results.length < maxSamples) {
      const seenPaths = new Set(results.map((r) => r.relative_path));
      for (const folderId of affectedFolderIds) {
        if (results.length >= maxSamples) break;
        const rows = stmt.all(folderId, maxSamples) as Array<{
          relative_path: string;
          file_size: number;
          mtime_ms: number;
        }>;
        for (const row of rows) {
          if (seenPaths.has(row.relative_path)) continue;
          seenPaths.add(row.relative_path);
          results.push(row);
          if (results.length >= maxSamples) break;
        }
      }
    }
    return results;
  }

  const stride = Math.max(1, Math.floor(folderCount / maxSamples));
  for (let i = 0; i < folderCount && results.length < maxSamples; i += stride) {
    const folderId = affectedFolderIds[i]!;
    const rows = stmt.all(folderId, 1) as Array<{
      relative_path: string;
      file_size: number;
      mtime_ms: number;
    }>;
    if (rows[0]) {
      results.push(rows[0]);
    }
  }
  return results;
}

function countCreatorActiveTrashAndOps(
  database: DatabaseSync,
  affectedFolderIds: readonly number[],
  localWorkIds: readonly number[],
  canonicalCreatorId: number | null
): {
  activeMediaTrashCount: number;
  activeWorkTrashCount: number;
  activeOpsCount: number;
} {
  let activeMediaTrashCount = 0;
  if (tableExists(database, 'media_trash_entries') && affectedFolderIds.length > 0) {
    for (const chunk of chunkArray(affectedFolderIds, SQLITE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',');
      activeMediaTrashCount += Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM media_trash_entries mte
               JOIN images i ON i.id = mte.image_id
               WHERE mte.active = 1 AND i.folder_id IN (${placeholders})`
            )
            .get(...chunk) as { cnt: number } | undefined
        )?.cnt ?? 0
      );
    }
  }

  let activeWorkTrashCount = 0;
  if (tableExists(database, 'work_removals')) {
    const trashedWorkIds = new Set<number>();
    if (localWorkIds.length > 0) {
      for (const chunk of chunkArray(localWorkIds, SQLITE_IN_CHUNK_SIZE)) {
        const placeholders = chunk.map(() => '?').join(',');
        const rows = database
          .prepare(
            `SELECT DISTINCT wr.work_id FROM work_removals wr
             JOIN archive_catalog_local_works lw ON lw.work_id = wr.work_id
             WHERE wr.state = 'trashed' AND lw.id IN (${placeholders})`
          )
          .all(...chunk) as Array<{ work_id: number }>;
        for (const r of rows) trashedWorkIds.add(r.work_id);
      }
    }
    const byCreator =
      canonicalCreatorId !== null && tableExists(database, 'archive_catalog_works')
        ? Number(
            (
              database
                .prepare(
                  `SELECT COUNT(DISTINCT wr.work_id) AS cnt FROM work_removals wr
                   JOIN archive_catalog_works w ON w.id = wr.work_id
                   WHERE wr.state = 'trashed' AND w.creator_id = ?`
                )
                .get(canonicalCreatorId) as { cnt: number } | undefined
            )?.cnt ?? 0
          )
        : 0;
    activeWorkTrashCount = Math.max(trashedWorkIds.size, byCreator);
  }

  let activeOpsCount = 0;
  if (tableExists(database, 'removal_operations')) {
    if (affectedFolderIds.length > 0) {
      for (const chunk of chunkArray(affectedFolderIds, SQLITE_IN_CHUNK_SIZE)) {
        const placeholders = chunk.map(() => '?').join(',');
        activeOpsCount += Number(
          (
            database
              .prepare(
                `SELECT COUNT(*) AS cnt FROM removal_operations ro
                 WHERE ro.state NOT IN ('completed', 'failed', 'cancelled', 'previewed')
                   AND ro.kind = 'post'
                   AND ro.target_id IN (SELECT id FROM posts WHERE folder_id IN (${placeholders}))`
              )
              .get(...chunk) as { cnt: number } | undefined
          )?.cnt ?? 0
        );
      }
    }
    if (canonicalCreatorId !== null && tableExists(database, 'archive_catalog_works')) {
      activeOpsCount += Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM removal_operations ro
               WHERE ro.state NOT IN ('completed', 'failed', 'cancelled', 'previewed')
                 AND ro.kind = 'work'
                 AND ro.target_id IN (SELECT id FROM archive_catalog_works WHERE creator_id = ?)`
            )
            .get(canonicalCreatorId) as { cnt: number } | undefined
        )?.cnt ?? 0
      );
    }
  }
  if (canonicalCreatorId !== null) {
    if (tableExists(database, 'local_ingest_jobs')) {
      activeOpsCount += Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM local_ingest_jobs
               WHERE creator_id = ? AND status IN ('queued', 'running', 'awaiting_review', 'reconciling')`
            )
            .get(canonicalCreatorId) as { cnt: number } | undefined
        )?.cnt ?? 0
      );
    }
    if (tableExists(database, 'local_admission_web_batches')) {
      activeOpsCount += Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM local_admission_web_batches
               WHERE creator_id = ? AND state IN ('queued', 'running')`
            )
            .get(canonicalCreatorId) as { cnt: number } | undefined
        )?.cnt ?? 0
      );
    }
    if (tableExists(database, 'archive_local_admission_plans')) {
      activeOpsCount += Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM archive_local_admission_plans p
               WHERE json_extract(p.payload_json, '$.creatorId') = ?
                 AND EXISTS (
                   SELECT 1 FROM archive_local_admission_items a
                   WHERE a.plan_id = p.plan_id AND a.state IN ('move_intent', 'files_verified', 'indexed')
                 )`
            )
            .get(canonicalCreatorId) as { cnt: number } | undefined
        )?.cnt ?? 0
      );
    }
    if (tableExists(database, 'local_review_web_sessions')) {
      activeOpsCount += Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM local_review_web_sessions
               WHERE creator_id = ? AND status NOT IN ('completed', 'failed')`
            )
            .get(canonicalCreatorId) as { cnt: number } | undefined
        )?.cnt ?? 0
      );
    }
    if (tableExists(database, 'upstream_unpack_jobs')) {
      activeOpsCount += Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM upstream_unpack_jobs
               WHERE creator_id = ? AND status IN ('queued', 'unpacking')`
            )
            .get(canonicalCreatorId) as { cnt: number } | undefined
        )?.cnt ?? 0
      );
    }
    if (tableExists(database, 'upstream_staging_tasks')) {
      activeOpsCount += Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM upstream_staging_tasks
               WHERE creator_id = ? AND status IN ('claimed', 'unpacking')`
            )
            .get(canonicalCreatorId) as { cnt: number } | undefined
        )?.cnt ?? 0
      );
    }
    if (
      tableExists(database, 'archive_catalog_download_tasks') &&
      tableExists(database, 'archive_catalog_source_works') &&
      tableExists(database, 'archive_catalog_works')
    ) {
      activeOpsCount += Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM archive_catalog_download_tasks t
               JOIN archive_catalog_source_works s ON s.id = t.source_work_id
               JOIN archive_catalog_works w ON w.id = s.work_id
               WHERE w.creator_id = ? AND t.status IN ('claimed', 'downloading')`
            )
            .get(canonicalCreatorId) as { cnt: number } | undefined
        )?.cnt ?? 0
      );
    }
  }

  return { activeMediaTrashCount, activeWorkTrashCount, activeOpsCount };
}

function collectAffectedFolders(
  database: DatabaseSync,
  creatorFolderId: number,
  creatorFolderPath: string,
  fromVolumeId: number
): Array<{ id: number; folder_path: string; role: string }> {
  const escaped = escapeSqliteLikePattern(creatorFolderPath);
  return database
    .prepare(
      `SELECT id, folder_path, role
       FROM folders
       WHERE volume_id = ?
         AND (
           id = ?
           OR story_owner_folder_id = ?
           OR carousel_owner_folder_id = ?
           OR folder_path = ?
           OR folder_path LIKE ? ESCAPE '\\'
         )
       ORDER BY id ASC`
    )
    .all(fromVolumeId, creatorFolderId, creatorFolderId, creatorFolderId, creatorFolderPath, `${escaped}/%`) as Array<{
    id: number;
    folder_path: string;
    role: string;
  }>;
}

function preflightInternal(
  database: DatabaseSync,
  input: { creatorFolderId: number; toVolumeId: number }
): {
  result: CreatorVolumeRebindPreflightResult;
  fromVolumeInfo: VolumeRuntimeInfo;
  toVolumeInfo: VolumeRuntimeInfo;
  affectedFolderIds: number[];
  localWorkIds: number[];
  sampledDetails: Array<{ relativePath: string; matched: boolean; mtimeDrifted: boolean }>;
} {
  const folderRow = database
    .prepare("SELECT id, folder_path, volume_id FROM folders WHERE id = ? AND role = 'normal'")
    .get(input.creatorFolderId) as { id: number; folder_path: string; volume_id: number } | undefined;
  if (!folderRow) {
    throw new CreatorVolumeRebindError(
      'CREATOR_NOT_FOUND',
      `未找到博主主目录 #${input.creatorFolderId}。`
    );
  }

  const snapshot = volumeRegistryService.probeSnapshot(database, {
    fullIdentityPreflight: true,
    requireVerifiedIdentity: false,
    readOnlyProbe: true
  });
  const fromVolumeInfo = snapshot.volumes.find((v) => v.volume.id === folderRow.volume_id);
  const toVolumeInfo = snapshot.volumes.find((v) => v.volume.id === input.toVolumeId);
  if (!fromVolumeInfo) {
    throw new CreatorVolumeRebindError('VOLUME_NOT_FOUND', `原所属存储卷 #${folderRow.volume_id} 不存在。`);
  }
  if (!toVolumeInfo) {
    throw new CreatorVolumeRebindError('VOLUME_NOT_FOUND', `目标存储卷 #${input.toVolumeId} 不存在。`);
  }

  const blockers: CreatorVolumeRebindBlocker[] = [];
  const warnings: string[] = [];
  const creatorFolderPath = normalizePath(folderRow.folder_path);
  const topLevelDirName = creatorFolderPath.split('/')[0] ?? creatorFolderPath;
  const fromRoot = resolveEffectiveVolumeRoot(fromVolumeInfo.volume);
  const toRoot = resolveEffectiveVolumeRoot(toVolumeInfo.volume);

  if (!isDatabasePersistentFile(database) || !storageService.isPersistentDatabaseWritable()) {
    blockers.push({
      code: 'DATABASE_NOT_PERSISTENT_WRITABLE',
      message: '持久 SQLite 数据库当前不可写，无法执行博主跨盘安全重绑。'
    });
  }

  if (fromVolumeInfo.volume.id === toVolumeInfo.volume.id) {
    blockers.push({
      code: 'SAME_VOLUME',
      message: '目标存储卷与该博主当前所属存储卷相同，无需跨盘重绑。'
    });
  }

  const toVolumeEligible =
    toVolumeInfo.volume.is_enabled === 1
    && (toVolumeInfo.state === 'online_verified' || toVolumeInfo.state === 'online_uninitialized')
    && toVolumeInfo.topologyIssues.length === 0;
  if (!toVolumeEligible) {
    blockers.push({
      code: 'TARGET_VOLUME_UNAVAILABLE',
      message: `目标存储卷“${toVolumeInfo.volume.display_name}”当前不可用（状态：${toVolumeInfo.state}），无法执行重绑。`
    });
  }

  // Exact top-level directory name case match check (frozen RFC §6.3 #2)
  let targetDirVerified = false;
  if (toVolumeEligible) {
    try {
      const { exactMatch, caseMismatchEntry } = findDirectTopLevelEntry(toRoot, topLevelDirName);
      if (exactMatch) {
        if (!exactMatch.isDirectory() || exactMatch.isSymbolicLink()) {
          blockers.push({
            code: 'TARGET_DIRECTORY_MISSING',
            message: `目标存储卷中的 “${topLevelDirName}” 不是有效的直接目录（不允许符号链接或 NTFS 联接点）。`
          });
        } else {
          targetDirVerified = true;
        }
      } else if (caseMismatchEntry) {
        blockers.push({
          code: 'CASE_MISMATCH_REQUIRED',
          message: `目标存储卷顶层目录名 “${caseMismatchEntry.name}” 与原索引目录 “${topLevelDirName}” 大小写不完全一致；请先在文件管理器中将其重命名为精确一致的 “${topLevelDirName}” 后再重绑。`
        });
      } else {
        blockers.push({
          code: 'TARGET_DIRECTORY_MISSING',
          message: `目标存储卷“${toVolumeInfo.volume.display_name}”中未找到目录 “${topLevelDirName}”，请先在文件管理器完成跨盘剪切。`
        });
      }
    } catch {
      blockers.push({
        code: 'TARGET_DIRECTORY_MISSING',
        message: `无法读取目标存储卷“${toVolumeInfo.volume.display_name}”根目录。`
      });
    }
  }

  // Check source volume (C6-01 three-state evidence):
  // - If a wrong disk occupies fromRoot (identity_mismatch_blocked), we CANNOT trust its directory listing
  //   as proof of absence -> treat true source disk as offline (require explicit confirmSourceOffline).
  // - Otherwise probe fromRoot physically:
  //   * ENOENT -> truly unplugged/offline -> require explicit confirmSourceOffline.
  //   * EACCES/EIO/other read error on lstatSync or readdirSync -> HARD BLOCKER SOURCE_DIRECTORY_UNREADABLE
  //     (never equate read_error to absent, never allow confirmSourceOffline bypass).
  //   * Readable directory: if creator dir still exists -> HARD BLOCKER SOURCE_DIRECTORY_STILL_EXISTS;
  //     if absent -> positively proven absent (even when moving the last creator left Vol A empty).
  let requiresSourceOfflineConfirmation = false;
  if (
    fromVolumeInfo.state === 'identity_mismatch_blocked'
    && fromVolumeInfo.identityState === 'identity_mismatch'
  ) {
    requiresSourceOfflineConfirmation = true;
    warnings.push(
      `原存储卷“${fromVolumeInfo.volume.display_name}”路径当前挂载了身份不匹配的介质；提交重绑需您明确确认已完成原盘剪切移走。`
    );
  } else {
    let sourceRootPresent = false;
    let sourceProbeErrorCode: string | null = null;
    try {
      const st = fs.lstatSync(fromRoot);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        sourceRootPresent = true;
      } else {
        sourceProbeErrorCode = 'ENOTDIR';
      }
    } catch (error) {
      const rawCode = (error as NodeJS.ErrnoException | null | undefined)?.code;
      const safeCode =
        typeof rawCode === 'string' && /^[A-Z0-9_]+$/i.test(rawCode)
          ? rawCode.toUpperCase()
          : null;
      if (safeCode === 'ENOENT') {
        requiresSourceOfflineConfirmation = true;
        warnings.push(
          `原存储卷“${fromVolumeInfo.volume.display_name}”当前离线；提交重绑需您明确确认已完成剪切移走。若日后插回旧盘仍保留旧目录，扫描将自动拦截防脑裂。`
        );
      } else {
        sourceProbeErrorCode = safeCode ?? 'EIO';
      }
    }

    if (sourceProbeErrorCode !== null) {
      blockers.push({
        code: 'SOURCE_DIRECTORY_UNREADABLE',
        message: `原存储卷“${fromVolumeInfo.volume.display_name}”无法读取其根目录（${sourceProbeErrorCode}），无法可靠证实旧副本已移走；请先修复权限/磁盘状态，或安全断开原盘后按离线重绑流程确认。`
      });
    } else if (sourceRootPresent) {
      try {
        const { exactMatch, caseMismatchEntry } = findDirectTopLevelEntry(fromRoot, topLevelDirName);
        if (exactMatch || caseMismatchEntry) {
          blockers.push({
            code: 'SOURCE_DIRECTORY_STILL_EXISTS',
            message: `原存储卷“${fromVolumeInfo.volume.display_name}”中仍存在目录 “${(exactMatch ?? caseMismatchEntry)!.name}”；为防双副本脑裂，请先确认已剪切移走并删除旧副本后再重绑。`
          });
        }
      } catch (error) {
        const rawCode = (error as NodeJS.ErrnoException | null | undefined)?.code;
        const safeCode =
          typeof rawCode === 'string' && /^[A-Z0-9_]+$/i.test(rawCode)
            ? rawCode.toUpperCase()
            : null;
        blockers.push({
          code: 'SOURCE_DIRECTORY_UNREADABLE',
          message: `原存储卷“${fromVolumeInfo.volume.display_name}”在线但无法读取其根目录${safeCode ? `（${safeCode}）` : ''}，无法可靠证实旧副本已移走；请先修复权限/磁盘状态，或安全断开原盘后按离线重绑流程确认。`
        });
      }
    }
  }

  const affectedFolders = collectAffectedFolders(
    database,
    folderRow.id,
    creatorFolderPath,
    fromVolumeInfo.volume.id
  );
  const affectedFolderIds = affectedFolders.map((f) => f.id);

  // Resolve canonical creator & local catalog folders for this creator directory
  let canonicalCreatorId: number | null = null;
  let localCreatorFolders: Array<{ id: number; creator_id: number | null; relative_path: string; is_active: number }> = [];
  if (tableExists(database, 'archive_catalog_local_creator_folders')) {
    const escaped = escapeSqliteLikePattern(creatorFolderPath);
    localCreatorFolders = database
      .prepare(
        `SELECT id, creator_id, relative_path, is_active
         FROM archive_catalog_local_creator_folders
         WHERE volume_id = ?
           AND (
             gallery_folder_id = ?
             OR relative_path = ?
             OR relative_path LIKE ? ESCAPE '\\'
           )
         ORDER BY id ASC`
      )
      .all(fromVolumeInfo.volume.id, folderRow.id, creatorFolderPath, `${escaped}/%`) as Array<{
      id: number;
      creator_id: number | null;
      relative_path: string;
      is_active: number;
    }>;

    const activeCreatorIds = [
      ...new Set(
        localCreatorFolders
          .filter((row) => row.is_active === 1 && row.creator_id !== null)
          .map((row) => row.creator_id as number)
      )
    ];
    canonicalCreatorId = activeCreatorIds[0] ?? null;

    // One-creator-one-volume guard: if the canonical creator has OTHER active local folders on fromVolume, block splitting!
    if (canonicalCreatorId !== null) {
      const movedIdSet = new Set(localCreatorFolders.map((r) => r.id));
      const allActiveCreatorFolders = database
        .prepare(
          `SELECT id FROM archive_catalog_local_creator_folders
           WHERE creator_id = ? AND is_active = 1 AND volume_id = ?`
        )
        .all(canonicalCreatorId, fromVolumeInfo.volume.id) as Array<{ id: number }>;
      const siblingCount = allActiveCreatorFolders.filter((row) => !movedIdSet.has(row.id)).length;
      if (siblingCount > 0) {
        blockers.push({
          code: 'CREATOR_MULTI_FOLDER_CONFLICT',
          message: `该规范博主在原存储卷仍有 ${siblingCount} 个其他活跃目录关联，严禁将同一位规范博主拆分到多块存储卷。`,
          count: siblingCount
        });
      }
    }
  }

  const localCreatorFolderIds = localCreatorFolders.map((r) => r.id);
  const localWorkIds: number[] = [];
  if (localCreatorFolderIds.length > 0 && tableExists(database, 'archive_catalog_local_works')) {
    for (const chunk of chunkArray(localCreatorFolderIds, SQLITE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',');
      const rows = database
        .prepare(
          `SELECT id FROM archive_catalog_local_works
           WHERE local_creator_folder_id IN (${placeholders})`
        )
        .all(...chunk) as Array<{ id: number }>;
      for (const r of rows) localWorkIds.push(r.id);
    }
  }

  // #5=A: Active trash & in-flight operation blockers (chunked <= 500 vars per query)
  const { activeMediaTrashCount, activeWorkTrashCount, activeOpsCount } = countCreatorActiveTrashAndOps(
    database,
    affectedFolderIds,
    localWorkIds,
    canonicalCreatorId
  );

  if (activeMediaTrashCount > 0 || activeWorkTrashCount > 0) {
    blockers.push({
      code: 'CREATOR_HAS_TRASHED_WORKS_OR_MEDIA',
      message: `该博主仍有活跃回收站项目（作品回收站 ${activeWorkTrashCount} 项、单图回收站 ${activeMediaTrashCount} 项）；跨盘搬迁前请先在原盘还原或永久清理。`,
      count: activeWorkTrashCount + activeMediaTrashCount
    });
  }

  if (activeOpsCount > 0) {
    blockers.push({
      code: 'CREATOR_HAS_ACTIVE_OPERATIONS',
      message: `该博主存在 ${activeOpsCount} 项进行中的删除、入库、审核、解包、转存或下载任务，请先收敛后再执行跨盘安全重绑。`,
      count: activeOpsCount
    });
  }

  // Stratified content fingerprint sampling (up to 20 active images across works & stories;
  // chunked COUNT + index-guided sampling with ZERO ROW_NUMBER() window sort!)
  let affectedImageCount = 0;
  if (affectedFolderIds.length > 0 && tableExists(database, 'images')) {
    for (const chunk of chunkArray(affectedFolderIds, SQLITE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',');
      affectedImageCount += Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM images
               WHERE folder_id IN (${placeholders}) AND is_deleted = 0 AND is_trashed = 0`
            )
            .get(...chunk) as { cnt: number } | undefined
        )?.cnt ?? 0
      );
    }
  }

  let sampledImageCount = 0;
  let matchedImageCount = 0;
  let missingSampleCount = 0;
  let sizeMismatchCount = 0;
  let mtimeDriftCount = 0;
  const sampledDetails: Array<{ relativePath: string; matched: boolean; mtimeDrifted: boolean }> = [];

  if (targetDirVerified && affectedImageCount > 0) {
    const sampledRows = sampleActiveImagesForFolders(database, affectedFolderIds, 20);

    for (const sample of sampledRows) {
      sampledImageCount += 1;
      try {
        const full = safeJoin(toRoot, sample.relative_path);
        const st = fs.lstatSync(full);
        if (!st.isFile() || st.isSymbolicLink()) {
          missingSampleCount += 1;
          sampledDetails.push({ relativePath: sample.relative_path, matched: false, mtimeDrifted: false });
          continue;
        }
        if (st.size !== sample.file_size) {
          sizeMismatchCount += 1;
          sampledDetails.push({ relativePath: sample.relative_path, matched: false, mtimeDrifted: false });
          continue;
        }
        matchedImageCount += 1;
        // R-04: Detect exact fingerprint-level mtime drift (Math.round(mtimeMs) !== Math.round(indexed))
        // so NTFS -> exFAT/FAT32 1-1999ms rounding is honestly surfaced rather than hidden.
        const mtimeDrifted = Math.round(st.mtimeMs) !== Math.round(sample.mtime_ms);
        if (mtimeDrifted) {
          mtimeDriftCount += 1;
        }
        sampledDetails.push({ relativePath: sample.relative_path, matched: true, mtimeDrifted });
      } catch {
        missingSampleCount += 1;
        sampledDetails.push({ relativePath: sample.relative_path, matched: false, mtimeDrifted: false });
      }
    }

    if (sampledImageCount > 0 && matchedImageCount / sampledImageCount < 0.8) {
      blockers.push({
        code: 'TARGET_MEDIA_MISMATCH',
        message: `目标卷目录内容抽样核验命中率过低（命中 ${matchedImageCount}/${sampledImageCount}，缺失 ${missingSampleCount}、大小不一致 ${sizeMismatchCount}），请确认完整拷贝后再重绑。`,
        count: missingSampleCount + sizeMismatchCount
      });
    }
    if (mtimeDriftCount > 0) {
      warnings.push(
        `检测到 ${mtimeDriftCount}/${sampledImageCount} 个抽样文件存在跨文件系统时间戳漂移（#6=B）：重绑提交不会伪造或覆盖 .ver 派生缓存标记，后续浏览将诚实按需懒重建受影响缓存。`
      );
    }
  }

  const digestPayload = {
    creatorFolderId: folderRow.id,
    creatorFolderPath,
    fromVolumeId: fromVolumeInfo.volume.id,
    toVolumeId: toVolumeInfo.volume.id,
    toVolumeUuid: toVolumeInfo.volume.volume_uuid,
    topLevelDirName,
    affectedFolderIds,
    sampledImageCount,
    matchedImageCount,
    mtimeDriftCount,
    requiresSourceOfflineConfirmation,
    blockers: blockers.map((b) => ({ code: b.code, count: b.count ?? null }))
  };
  const planDigest = createHash('sha256').update(JSON.stringify(digestPayload)).digest('hex');

  return {
    result: {
      canCommit: blockers.length === 0,
      requiresSourceOfflineConfirmation,
      creatorFolderId: folderRow.id,
      creatorFolderPath,
      topLevelDirName,
      canonicalCreatorId,
      fromVolumeId: fromVolumeInfo.volume.id,
      fromVolumeDisplayName: fromVolumeInfo.volume.display_name,
      fromVolumeOnline: fromVolumeInfo.online,
      toVolumeId: toVolumeInfo.volume.id,
      toVolumeUuid: toVolumeInfo.volume.volume_uuid,
      toVolumeDisplayName: toVolumeInfo.volume.display_name,
      planDigest,
      blockers,
      warnings,
      summary: {
        affectedFolderCount: affectedFolders.length,
        affectedImageCount,
        sampledImageCount,
        matchedImageCount,
        missingSampleCount,
        sizeMismatchCount,
        mtimeDriftCount,
        mtimePreserved: mtimeDriftCount === 0,
        affectedLocalCreatorFolderCount: localCreatorFolders.length,
        affectedLocalWorkCount: localWorkIds.length,
        activeWorkTrashCount,
        activeMediaTrashCount
      }
    },
    fromVolumeInfo,
    toVolumeInfo,
    affectedFolderIds,
    localWorkIds,
    sampledDetails
  };
}

export class CreatorVolumeRebindService {
  preflight(
    input: { creatorFolderId: number; toVolumeId: number },
    database: DatabaseSync = databaseManager.connection
  ): CreatorVolumeRebindPreflightResult {
    return preflightInternal(database, input).result;
  }

  async commit(
    input: {
      creatorFolderId: number;
      toVolumeId: number;
      planDigest: string;
      confirmSourceOffline?: boolean;
    },
    database: DatabaseSync = databaseManager.connection
  ): Promise<CreatorVolumeRebindCommitResult> {
    shutdownCoordinator.assertNotDraining('creator cross-volume rebind');
    const expectedDigest = typeof input.planDigest === 'string' ? input.planDigest.trim() : '';
    if (!expectedDigest) {
      throw new CreatorVolumeRebindError('PLAN_DIGEST_REQUIRED', '提交博主跨盘重绑必须提供预检生成的 planDigest。');
    }

    let watcherWasRunning = false;
    const committed = await maintenanceOperationLock.runExclusive(async () => {
      try {
        const { watcherService } = await import('./watcher-service.js');
        watcherWasRunning = watcherService.getWatchedVolumeIds().length > 0;
        if (watcherWasRunning) {
          // Track 1 #1: O(1) PK lookup to identify fromVolumeId instead of running preflight twice.
          const folderVolRow = tableExists(database, 'folders')
            ? (database
                .prepare('SELECT volume_id FROM folders WHERE id = ? LIMIT 1')
                .get(input.creatorFolderId) as { volume_id: number | null } | undefined)
            : undefined;
          // Pass waitForIdle: false while holding maintenanceOperationLock to prevent AB-BA deadlock
          // when an in-flight watcher scan batch is waiting on maintenanceOperationLock (CONC-01).
          if (folderVolRow?.volume_id) {
            await watcherService.stopVolume(folderVolRow.volume_id, { waitForIdle: false });
          }
          await watcherService.stopVolume(input.toVolumeId, { waitForIdle: false });
        }
      } catch (error) {
        if (error instanceof CreatorVolumeRebindError) throw error;
      }

      try {
        // Track 1 #1 / R-08: Execute full read-only preflight, disk sampling, and anchor metadata
        // lstatSync OUTSIDE SQLite BEGIN IMMEDIATE so slow USB I/O never holds the SQLite write lock.
        const { result: preview, fromVolumeInfo, toVolumeInfo, affectedFolderIds, localWorkIds, sampledDetails } = preflightInternal(
          database,
          {
            creatorFolderId: input.creatorFolderId,
            toVolumeId: input.toVolumeId
          }
        );

        if (!preview.canCommit || preview.blockers.length > 0) {
          throw new CreatorVolumeRebindError(
            'CREATOR_REBIND_BLOCKED',
            `博主跨盘重绑被安全预检拦截：${preview.blockers.map((b) => b.message).join('；')}`,
            { blockers: preview.blockers }
          );
        }
        if (preview.planDigest !== expectedDigest) {
          throw new CreatorVolumeRebindError(
            'PLAN_DIGEST_MISMATCH',
            '预检后博主目录或存储卷状态已变化，请重新执行预检后再提交。'
          );
        }
        if (preview.requiresSourceOfflineConfirmation && input.confirmSourceOffline !== true) {
          throw new CreatorVolumeRebindError(
            'SOURCE_OFFLINE_CONFIRMATION_REQUIRED',
            '原存储卷当前离线，必须显式确认已完成剪切移走（confirmSourceOffline=true）才能提交重绑。'
          );
        }

        const fromVolumeId = fromVolumeInfo.volume.id;
        const toVolumeId = toVolumeInfo.volume.id;
        const fromRoot = resolveEffectiveVolumeRoot(fromVolumeInfo.volume);
        const toRoot = resolveEffectiveVolumeRoot(toVolumeInfo.volume);
        const topLevelKey = normalizeCreatorFolderOccupationKey(preview.topLevelDirName);
        const precomputedFromMeta = computeRefreshedVolumeAnchorMeta(
          database,
          fromVolumeInfo.volume,
          fromRoot,
          fromVolumeInfo.online,
          { excludeTopKey: topLevelKey }
        );
        const precomputedToMeta = computeRefreshedVolumeAnchorMeta(
          database,
          toVolumeInfo.volume,
          toRoot,
          true,
          { includeTopName: preview.topLevelDirName }
        );

        database.exec('BEGIN IMMEDIATE');
        let resultPayload: CreatorVolumeRebindCommitResult;
        try {
          // O(1) DB-only TOCTOU verification inside BEGIN IMMEDIATE (ZERO disk lstat/readdir inside write lock!).
          const liveFromVol = database
            .prepare('SELECT updated_at, canonical_root_key, is_enabled, identity_meta_json FROM storage_volumes WHERE id = ? LIMIT 1')
            .get(fromVolumeId) as {
              updated_at: string;
              canonical_root_key: string;
              is_enabled: number;
              identity_meta_json: string | null;
            } | undefined;
          const liveToVol = database
            .prepare('SELECT updated_at, canonical_root_key, is_enabled, is_writable, access_mode, identity_meta_json FROM storage_volumes WHERE id = ? LIMIT 1')
            .get(toVolumeId) as {
              updated_at: string;
              canonical_root_key: string;
              is_enabled: number;
              is_writable: number;
              access_mode: string;
              identity_meta_json: string | null;
            } | undefined;
          const liveCreatorFolder = database
            .prepare('SELECT volume_id, folder_path FROM folders WHERE id = ? LIMIT 1')
            .get(preview.creatorFolderId) as { volume_id: number; folder_path: string } | undefined;
          if (
            !liveFromVol
            || !liveToVol
            || !liveCreatorFolder
            || liveFromVol.updated_at !== fromVolumeInfo.volume.updated_at
            || liveFromVol.canonical_root_key !== fromVolumeInfo.volume.canonical_root_key
            || liveFromVol.is_enabled !== fromVolumeInfo.volume.is_enabled
            || (liveFromVol.identity_meta_json ?? null) !== (fromVolumeInfo.volume.identity_meta_json ?? null)
            || liveToVol.updated_at !== toVolumeInfo.volume.updated_at
            || liveToVol.canonical_root_key !== toVolumeInfo.volume.canonical_root_key
            || (liveToVol.identity_meta_json ?? null) !== (toVolumeInfo.volume.identity_meta_json ?? null)
            || liveToVol.is_enabled !== 1
            || liveToVol.is_writable !== 1
            || liveToVol.access_mode !== 'read_write'
            || liveCreatorFolder.volume_id !== fromVolumeId
            || normalizePath(liveCreatorFolder.folder_path) !== preview.creatorFolderPath
          ) {
            throw new CreatorVolumeRebindError(
              'PLAN_DIGEST_MISMATCH',
              '预检后博主目录或存储卷状态已变化，请重新执行预检后再提交。'
            );
          }

          // P2-2: Verify inside BEGIN IMMEDIATE that no concurrent folder on toVolumeId occupies the same top-level creator directory.
          const foldedTopName = preview.topLevelDirName.toLocaleLowerCase();
          const escapedFoldedTopName = escapeSqliteLikePattern(foldedTopName);
          const concurrentTargetOccupation = database
            .prepare(
              `SELECT id
               FROM folders
               WHERE volume_id = ?
                 AND id <> ?
                 AND (
                   LOWER(folder_path) = ?
                   OR LOWER(folder_path) LIKE ? ESCAPE '\\'
                 )
               LIMIT 1`
            )
            .get(toVolumeId, preview.creatorFolderId, foldedTopName, `${escapedFoldedTopName}/%`);
          if (concurrentTargetOccupation) {
            throw new CreatorVolumeRebindError(
              'PLAN_DIGEST_MISMATCH',
              '目标存储卷已存在同名顶层目录占用，请重新执行预检后再提交。'
            );
          }

          const liveAffectedFolders = collectAffectedFolders(
            database,
            preview.creatorFolderId,
            preview.creatorFolderPath,
            fromVolumeId
          );
          const liveAffectedFolderIds = liveAffectedFolders.map((f) => f.id);
          if (
            liveAffectedFolderIds.length !== affectedFolderIds.length
            || liveAffectedFolderIds.some((id, idx) => id !== affectedFolderIds[idx])
          ) {
            throw new CreatorVolumeRebindError(
              'PLAN_DIGEST_MISMATCH',
              '预检后博主子目录结构已变化，请重新执行预检后再提交。'
            );
          }
          const liveGuardCounts = countCreatorActiveTrashAndOps(
            database,
            liveAffectedFolderIds,
            localWorkIds,
            preview.canonicalCreatorId
          );
          if (
            liveGuardCounts.activeMediaTrashCount > 0
            || liveGuardCounts.activeWorkTrashCount > 0
            || liveGuardCounts.activeOpsCount > 0
          ) {
            throw new CreatorVolumeRebindError(
              'PLAN_DIGEST_MISMATCH',
              '预检后检测到新增回收站项或进行中任务，请重新执行预检后再提交。'
            );
          }

          const now = new Date().toISOString();
          const escapedPrefix = escapeSqliteLikePattern(preview.creatorFolderPath);
          const oldRootPrefixes = [
            ...new Set([fromRoot, fromVolumeInfo.volume.root_path].filter((p) => Boolean(p) && p !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER))
          ];

          // 1. Record committing event in creator_volume_rebind_events
          const eventInsert = database
            .prepare(
              `INSERT INTO creator_volume_rebind_events (
                 creator_folder_id, from_volume_id, to_volume_id, creator_folder_path,
                 status, verified_sample_json, created_at
               ) VALUES (?, ?, ?, ?, 'committing', ?, ?)`
            )
            .run(
              preview.creatorFolderId,
              fromVolumeId,
              toVolumeId,
              preview.creatorFolderPath,
              JSON.stringify({
                sampledImageCount: preview.summary.sampledImageCount,
                matchedImageCount: preview.summary.matchedImageCount,
                mtimeDriftCount: preview.summary.mtimeDriftCount,
                mtimePreserved: preview.summary.mtimePreserved,
                sampleCountRecorded: sampledDetails.length
              }),
              now
            );
          const eventId = Number(eventInsert.lastInsertRowid);

          // 2. Migrate primary folder + story_root + carousel_source + nested subfolders using escaped LIKE
          const folderUpdate = database
            .prepare(
              `UPDATE folders
               SET volume_id = ?, updated_at = ?
               WHERE volume_id = ?
                 AND (
                   id = ?
                   OR story_owner_folder_id = ?
                   OR carousel_owner_folder_id = ?
                   OR folder_path = ?
                   OR folder_path LIKE ? ESCAPE '\\'
                 )`
            )
            .run(
              toVolumeId,
              now,
              fromVolumeId,
              preview.creatorFolderId,
              preview.creatorFolderId,
              preview.creatorFolderId,
              preview.creatorFolderPath,
              `${escapedPrefix}/%`
            );
          const updatedFoldersCount = Number(folderUpdate.changes ?? 0);

          // 3. Clear incremental folder_scan_state strictly for this creator on fromVolumeId (escaped LIKE)
          let folderScanStateCleared = 0;
          if (tableExists(database, 'folder_scan_state')) {
            const delState = database
              .prepare(
                `DELETE FROM folder_scan_state
                 WHERE volume_id = ?
                   AND (folder_path = ? OR folder_path LIKE ? ESCAPE '\\')`
              )
              .run(fromVolumeId, preview.creatorFolderPath, `${escapedPrefix}/%`);
            folderScanStateCleared = Number(delState.changes ?? 0);
          }

          // 4. Chunked set-based SQL UPDATE for images.absolute_path ONLY for the moved creator's folders
          //    (Track 1 #1 + #2: avoids row-by-row JS loop & unchunked IN, preserves id, mtime_ms,
          //    asset_key, thumbnail_path, preview_path, and NEVER modifies or forges .ver stamps #6=B!).
          let imagesAbsolutePathUpdated = 0;
          if (liveAffectedFolderIds.length > 0 && tableExists(database, 'images')) {
            const toRootWithSep = toRoot.endsWith(path.sep) ? toRoot : `${toRoot}${path.sep}`;
            for (const chunk of chunkArray(liveAffectedFolderIds, SQLITE_IN_CHUNK_SIZE)) {
              const placeholders = chunk.map(() => '?').join(',');
              const r = database
                .prepare(
                  `UPDATE images
                   SET absolute_path = ? || REPLACE(LTRIM(REPLACE(relative_path, '\\', '/'), '/'), '/', ?),
                       updated_at = ?
                   WHERE folder_id IN (${placeholders})
                     AND absolute_path <> (? || REPLACE(LTRIM(REPLACE(relative_path, '\\', '/'), '/'), '/', ?))`
                )
                .run(toRootWithSep, path.sep, now, ...chunk, toRootWithSep, path.sep);
              imagesAbsolutePathUpdated += Number(r.changes ?? 0);
            }
          }

          // 5. Migrate Catalog local creator folders (preserving original id & preferred_local_creator_folder_id!)
          let updatedLocalCreatorFolders = 0;
          let updatedLocalWorks = 0;
          let updatedWorkRemovalPaths = 0;
          let updatedLocalFulfillments = 0;
          let updatedMediaFulfillmentAdjustments = 0;

          if (tableExists(database, 'archive_catalog_local_creator_folders')) {
            const localFolderRows = database
              .prepare(
                `SELECT id, relative_path FROM archive_catalog_local_creator_folders
                 WHERE volume_id = ?
                   AND (
                     gallery_folder_id = ?
                     OR relative_path = ?
                     OR relative_path LIKE ? ESCAPE '\\'
                   )`
              )
              .all(fromVolumeId, preview.creatorFolderId, preview.creatorFolderPath, `${escapedPrefix}/%`) as Array<{
              id: number;
              relative_path: string;
            }>;

            const updateLocalFolder = database.prepare(
              `UPDATE archive_catalog_local_creator_folders
               SET volume_id = ?, root_path = ?, absolute_path = ?, updated_at = ?
               WHERE id = ?`
            );
            const movedLocalFolderIds: number[] = [];
            for (const row of localFolderRows) {
              movedLocalFolderIds.push(row.id);
              const segs = normalizePath(row.relative_path).split('/').filter(Boolean);
              const nextAbs = segs.length > 0 ? path.join(toRoot, ...segs) : toRoot;
              const r = updateLocalFolder.run(toVolumeId, toRoot, nextAbs, now, row.id);
              updatedLocalCreatorFolders += Number(r.changes ?? 0);
            }

            if (movedLocalFolderIds.length > 0 && tableExists(database, 'archive_catalog_local_works')) {
              const workRows: Array<{ id: number; creator_rel: string; work_rel: string; absolute_path: string }> = [];
              for (const chunk of chunkArray(movedLocalFolderIds, SQLITE_IN_CHUNK_SIZE)) {
                const lfPlaceholders = chunk.map(() => '?').join(',');
                const rows = database
                  .prepare(
                    `SELECT lw.id, cf.relative_path AS creator_rel, lw.relative_path AS work_rel, lw.absolute_path
                     FROM archive_catalog_local_works lw
                     JOIN archive_catalog_local_creator_folders cf ON cf.id = lw.local_creator_folder_id
                     WHERE lw.local_creator_folder_id IN (${lfPlaceholders})`
                  )
                  .all(...chunk) as Array<{ id: number; creator_rel: string; work_rel: string; absolute_path: string }>;
                for (const w of rows) workRows.push(w);
              }
              const updateLocalWork = database.prepare(
                'UPDATE archive_catalog_local_works SET absolute_path = ?, updated_at = ? WHERE id = ?'
              );
              const movedLocalWorkIds: number[] = [];
              for (const w of workRows) {
                movedLocalWorkIds.push(w.id);
                const segs = `${normalizePath(w.creator_rel)}/${normalizePath(w.work_rel)}`
                  .split('/')
                  .filter(Boolean);
                const nextAbs = segs.length > 0 ? path.join(toRoot, ...segs) : toRoot;
                if (nextAbs !== w.absolute_path) {
                  const r = updateLocalWork.run(nextAbs, now, w.id);
                  updatedLocalWorks += Number(r.changes ?? 0);
                }
              }

              if (movedLocalWorkIds.length > 0) {
                if (tableExists(database, 'work_removal_paths') && tableHasColumn(database, 'work_removal_paths', 'volume_id')) {
                  const updateWrp = database.prepare(
                    'UPDATE work_removal_paths SET volume_id = ?, absolute_path = ? WHERE work_id = ? AND local_work_id = ?'
                  );
                  for (const chunk of chunkArray(movedLocalWorkIds, SQLITE_IN_CHUNK_SIZE)) {
                    const lwPlaceholders = chunk.map(() => '?').join(',');
                    const wrpRows = database
                      .prepare(
                        `SELECT work_id, local_work_id, relative_path
                         FROM work_removal_paths
                         WHERE local_work_id IN (${lwPlaceholders})`
                      )
                      .all(...chunk) as Array<{
                      work_id: number;
                      local_work_id: number;
                      relative_path: string;
                    }>;
                    for (const wrp of wrpRows) {
                      const segs = normalizePath(wrp.relative_path).split('/').filter(Boolean);
                      const nextAbs = segs.length > 0 ? path.join(toRoot, ...segs) : toRoot;
                      const r = updateWrp.run(toVolumeId, nextAbs, wrp.work_id, wrp.local_work_id);
                      updatedWorkRemovalPaths += Number(r.changes ?? 0);
                    }
                  }
                }

                // Rewrite embedded $.path in archive_catalog_local_fulfillments & media_fulfillment_adjustments
                // (chunked <= 500 vars per query per Track 1 #2)
                updatedLocalFulfillments = rewriteSnapshotJsonPathColumn(
                  database,
                  'archive_catalog_local_fulfillments',
                  'id',
                  'local_snapshot_json',
                  oldRootPrefixes,
                  toRoot,
                  {
                    inColumn: 'local_work_id',
                    inValues: movedLocalWorkIds
                  }
                );
                if (tableExists(database, 'archive_catalog_local_fulfillments')) {
                  const fulfillmentIds: number[] = [];
                  for (const chunk of chunkArray(movedLocalWorkIds, SQLITE_IN_CHUNK_SIZE)) {
                    const lwPlaceholders = chunk.map(() => '?').join(',');
                    const rows = database
                      .prepare(
                        `SELECT id FROM archive_catalog_local_fulfillments WHERE local_work_id IN (${lwPlaceholders})`
                      )
                      .all(...chunk) as Array<{ id: number }>;
                    for (const row of rows) fulfillmentIds.push(row.id);
                  }
                  if (fulfillmentIds.length > 0) {
                    const beforeUpdated = rewriteSnapshotJsonPathColumn(
                      database,
                      'media_fulfillment_adjustments',
                      'id',
                      'before_snapshot_json',
                      oldRootPrefixes,
                      toRoot,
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
                      toRoot,
                      {
                        inColumn: 'fulfillment_id',
                        inValues: fulfillmentIds
                      }
                    );
                    updatedMediaFulfillmentAdjustments = beforeUpdated + afterUpdated;
                  }
                }
              }
            }
          }

          // 6. Write precomputed anchorFolders metadata for both volumes (ZERO disk lstatSync inside BEGIN IMMEDIATE!).
          database
            .prepare('UPDATE storage_volumes SET identity_meta_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
            .run(JSON.stringify(precomputedFromMeta), fromVolumeId);
          database
            .prepare('UPDATE storage_volumes SET identity_meta_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
            .run(JSON.stringify(precomputedToMeta), toVolumeId);

          // 7. Mark rebind event committed
          database
            .prepare("UPDATE creator_volume_rebind_events SET status = 'committed', committed_at = ? WHERE id = ?")
            .run(now, eventId);

          database.exec('COMMIT');

          resultPayload = {
            ok: true,
            eventId,
            creatorFolderId: preview.creatorFolderId,
            creatorFolderPath: preview.creatorFolderPath,
            fromVolumeId,
            toVolumeId,
            planDigest: preview.planDigest,
            mtimePreserved: preview.summary.mtimePreserved,
            updatedCounts: {
              folders: updatedFoldersCount,
              folderScanStateCleared,
              imagesAbsolutePathUpdated,
              localCreatorFolders: updatedLocalCreatorFolders,
              localWorks: updatedLocalWorks,
              workRemovalPaths: updatedWorkRemovalPaths,
              localFulfillments: updatedLocalFulfillments,
              mediaFulfillmentAdjustments: updatedMediaFulfillmentAdjustments
            },
            verificationScan: {
              triggered: false,
              status: 'skipped',
              scanRunId: null,
              discoveryTrusted: null,
              message: null
            },
            warnings: [...preview.warnings]
          };
        } catch (error) {
          try {
            database.exec('ROLLBACK');
          } catch {
            // Ignore rollback error
          }
          throw error;
        }

        libraryIdentityService.resetSessionBaseline(database);
        volumeRegistryService.invalidateCache(database);
        storageService.refreshAvailability();
        invalidateGalleryStatisticsCache();

        return resultPayload;
      } catch (error) {
        if (watcherWasRunning) {
          try {
            const { watcherService } = await import('./watcher-service.js');
            await watcherService.start();
          } catch {
            // Ignore watcher restart noise on rollback
          }
          watcherWasRunning = false;
        }
        throw error;
      }
    });

    // RFC §6.3 step 7 (C6-02): After releasing maintenanceOperationLock, run a lightweight
    // targeted verification scan on Volume B for the rebound creator (never forging .ver stamps;
    // honestly reporting post-commit verification outcome without falsely claiming success).
    try {
      let isManagedDb = false;
      try {
        isManagedDb = database === databaseManager.connection;
      } catch {
        isManagedDb = false;
      }
      if (appConfig.cosGalleryMode && isManagedDb) {
        try {
          const { scannerService } = await import('./scanner-service.js');
          const scan = await scannerService.scanCosCreators(
            [committed.creatorFolderPath],
            'creator-volume-rebind',
            {
              volumeId: committed.toVolumeId,
              repairUnchangedDerivatives: false,
              // R-04 / #6=B: Never block HTTP commit response with synchronous eager video/image
              // re-transcoding when cross-FS mtime rounding occurred; honestly defer to lazy on-demand.
              deferDerivativeGeneration: true
            }
          );
          if (!scan) {
            const message = '定向验证扫描未返回有效结果，请在目标卷手动触发一次扫描以核验索引状态。';
            committed.verificationScan = {
              triggered: true,
              status: 'failed',
              scanRunId: null,
              discoveryTrusted: false,
              message
            };
            committed.warnings.push(`重绑事务已提交，但后置定向验证扫描未完成：${message}`);
          } else if (scan.safetyGuard?.blocked) {
            const message = sanitizeHostPathsInMessage(
              scan.safetyGuard.message || '定向验证扫描被安全门禁拦截。'
            );
            committed.verificationScan = {
              triggered: true,
              status: 'blocked',
              scanRunId: scan.id ?? null,
              discoveryTrusted: scan.discoveryTrusted ?? false,
              message
            };
            committed.warnings.push(`重绑事务已提交，但后置定向验证扫描被拦截：${message}`);
          } else if (scan.status === 'completed' && scan.discoveryTrusted !== false) {
            committed.verificationScan = {
              triggered: true,
              status: 'completed',
              scanRunId: scan.id ?? null,
              discoveryTrusted: true,
              message: null
            };
          } else if (scan.status === 'completed_with_errors' || scan.discoveryTrusted === false) {
            const message = sanitizeHostPathsInMessage(
              scan.error_text ?? scan.warning_text ?? '定向验证扫描存在错误或未完全可信，请查看扫描日志。'
            );
            committed.verificationScan = {
              triggered: true,
              status: 'completed_with_errors',
              scanRunId: scan.id ?? null,
              discoveryTrusted: scan.discoveryTrusted ?? false,
              message
            };
            committed.warnings.push(`重绑事务已提交，但后置定向验证扫描存在告警：${message}`);
          } else {
            const message = sanitizeHostPathsInMessage(
              scan.error_text ?? scan.warning_text ?? `定向验证扫描结束状态为 ${scan.status}。`
            );
            committed.verificationScan = {
              triggered: true,
              status: 'failed',
              scanRunId: scan.id ?? null,
              discoveryTrusted: scan.discoveryTrusted ?? false,
              message
            };
            committed.warnings.push(`重绑事务已提交，但后置定向验证扫描失败：${message}`);
          }
        } catch (error) {
          const message = sanitizeHostPathsInMessage(
            error instanceof Error ? error.message : '定向验证扫描执行失败。'
          );
          committed.verificationScan = {
            triggered: true,
            status: 'failed',
            scanRunId: null,
            discoveryTrusted: false,
            message
          };
          committed.warnings.push(`重绑事务已提交，但后置定向验证扫描异常：${message}`);
        }
      } else {
        committed.verificationScan = {
          triggered: false,
          status: 'skipped',
          scanRunId: null,
          discoveryTrusted: null,
          message: '当前模式或隔离连接未触发后置定向验证扫描。'
        };
      }
    } finally {
      if (watcherWasRunning) {
        try {
          const { watcherService } = await import('./watcher-service.js');
          await watcherService.start();
        } catch {
          // Ignore watcher restart noise
        }
      }
    }

    return committed;
  }
}

export const creatorVolumeRebindService = new CreatorVolumeRebindService();
