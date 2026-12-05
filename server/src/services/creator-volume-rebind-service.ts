import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import { databaseManager } from '../db/database.js';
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

function refreshVolumeAnchorMeta(
  database: DatabaseSync,
  volume: StorageVolumeRecord,
  volumeRoot: string,
  volumeOnline: boolean
): void {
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

  if (topFolderRows.length === 0) {
    meta.anchorFolders = [];
  } else if (volumeOnline) {
    const anchors: LibraryIdentityAnchor[] = [];
    const seenTopKeys = new Set<string>();
    for (const row of topFolderRows) {
      const top = normalizePath(row.top_folder).split('/')[0];
      if (!top) continue;
      const topKey = normalizeCreatorFolderOccupationKey(top);
      if (seenTopKeys.has(topKey)) continue;
      seenTopKeys.add(topKey);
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
    // Source volume is offline: inspect all remaining top-level normal folders without LIMIT truncation
    // so anchors beyond alphabetical position 16 are never dropped erroneously.
    const remainingTopKeys = new Set(
      topFolderRows
        .map((row) => normalizeCreatorFolderOccupationKey(normalizePath(row.top_folder).split('/')[0] ?? ''))
        .filter(Boolean)
    );
    meta.anchorFolders = (meta.anchorFolders ?? []).filter((anchor) =>
      remainingTopKeys.has(normalizeCreatorFolderOccupationKey(normalizePath(anchor.folderPath).split('/')[0] ?? ''))
    );
  }

  database
    .prepare('UPDATE storage_volumes SET identity_meta_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(JSON.stringify(meta), volume.id);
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
  if (fromVolumeInfo.state === 'identity_mismatch_blocked') {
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
  const folderPlaceholders = affectedFolderIds.map(() => '?').join(',');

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
      const localIds = localCreatorFolders.map((r) => r.id);
      const excludeClause = localIds.length > 0 ? `AND id NOT IN (${localIds.map(() => '?').join(',')})` : '';
      const siblingCount = Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders
               WHERE creator_id = ? AND is_active = 1 AND volume_id = ? ${excludeClause}`
            )
            .get(canonicalCreatorId, fromVolumeInfo.volume.id, ...localIds) as { cnt: number } | undefined
        )?.cnt ?? 0
      );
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
  const localWorkIds: number[] =
    localCreatorFolderIds.length > 0 && tableExists(database, 'archive_catalog_local_works')
      ? (
          database
            .prepare(
              `SELECT id FROM archive_catalog_local_works
               WHERE local_creator_folder_id IN (${localCreatorFolderIds.map(() => '?').join(',')})`
            )
            .all(...localCreatorFolderIds) as Array<{ id: number }>
        ).map((r) => r.id)
      : [];

  // #5=A: Active trash blockers (both work_removals(state='trashed') AND media_trash_entries(active=1))
  let activeMediaTrashCount = 0;
  if (tableExists(database, 'media_trash_entries') && affectedFolderIds.length > 0) {
    activeMediaTrashCount = Number(
      (
        database
          .prepare(
            `SELECT COUNT(*) AS cnt FROM media_trash_entries mte
             JOIN images i ON i.id = mte.image_id
             WHERE mte.active = 1 AND i.folder_id IN (${folderPlaceholders})`
          )
          .get(...affectedFolderIds) as { cnt: number } | undefined
      )?.cnt ?? 0
    );
  }

  let activeWorkTrashCount = 0;
  if (tableExists(database, 'work_removals')) {
    const byLocalWork =
      localWorkIds.length > 0
        ? Number(
            (
              database
                .prepare(
                  `SELECT COUNT(DISTINCT wr.work_id) AS cnt FROM work_removals wr
                   JOIN archive_catalog_local_works lw ON lw.work_id = wr.work_id
                   WHERE wr.state = 'trashed'
                     AND lw.id IN (${localWorkIds.map(() => '?').join(',')})`
                )
                .get(...localWorkIds) as { cnt: number } | undefined
            )?.cnt ?? 0
          )
        : 0;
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
    activeWorkTrashCount = Math.max(byLocalWork, byCreator);
  }

  if (activeMediaTrashCount > 0 || activeWorkTrashCount > 0) {
    blockers.push({
      code: 'CREATOR_HAS_TRASHED_WORKS_OR_MEDIA',
      message: `该博主仍有活跃回收站项目（作品回收站 ${activeWorkTrashCount} 项、单图回收站 ${activeMediaTrashCount} 项）；跨盘搬迁前请先在原盘还原或永久清理。`,
      count: activeWorkTrashCount + activeMediaTrashCount
    });
  }

  // Active in-flight operations blockers
  let activeOpsCount = 0;
  if (tableExists(database, 'removal_operations') && affectedFolderIds.length > 0) {
    activeOpsCount += Number(
      (
        database
          .prepare(
            `SELECT COUNT(*) AS cnt FROM removal_operations ro
             WHERE ro.state NOT IN ('completed', 'failed', 'cancelled', 'previewed')
               AND (
                 (ro.kind = 'post' AND ro.target_id IN (SELECT id FROM posts WHERE folder_id IN (${folderPlaceholders})))
                 OR (ro.kind = 'work' AND ? IS NOT NULL AND ro.target_id IN (SELECT id FROM archive_catalog_works WHERE creator_id = ?))
               )`
          )
          .get(...affectedFolderIds, canonicalCreatorId, canonicalCreatorId) as { cnt: number } | undefined
      )?.cnt ?? 0
    );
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
  }
  if (activeOpsCount > 0) {
    blockers.push({
      code: 'CREATOR_HAS_ACTIVE_OPERATIONS',
      message: `该博主存在 ${activeOpsCount} 项进行中的删除、入库或审核任务，请先收敛后再执行跨盘安全重绑。`,
      count: activeOpsCount
    });
  }

  // Stratified content fingerprint sampling (up to 20 active images across works & stories)
  const affectedImageCount =
    affectedFolderIds.length > 0 && tableExists(database, 'images')
      ? Number(
          (
            database
              .prepare(
                `SELECT COUNT(*) AS cnt FROM images
                 WHERE folder_id IN (${folderPlaceholders}) AND is_deleted = 0 AND is_trashed = 0`
              )
              .get(...affectedFolderIds) as { cnt: number } | undefined
          )?.cnt ?? 0
        )
      : 0;

  let sampledImageCount = 0;
  let matchedImageCount = 0;
  let missingSampleCount = 0;
  let sizeMismatchCount = 0;
  let mtimeDriftCount = 0;
  const sampledDetails: Array<{ relativePath: string; matched: boolean; mtimeDrifted: boolean }> = [];

  if (targetDirVerified && affectedImageCount > 0) {
    const maxSamples = 20;
    const stride = Math.max(1, Math.floor(affectedImageCount / maxSamples));
    const sampledRows = database
      .prepare(
        `WITH ranked AS (
           SELECT i.relative_path, i.file_size, i.mtime_ms,
                  ROW_NUMBER() OVER (ORDER BY i.folder_id ASC, i.id ASC) AS rn
           FROM images i
           WHERE i.folder_id IN (${folderPlaceholders}) AND i.is_deleted = 0 AND i.is_trashed = 0
         )
         SELECT relative_path, file_size, mtime_ms
         FROM ranked
         WHERE ((rn - 1) % ?) = 0
         LIMIT ?`
      )
      .all(...affectedFolderIds, stride, maxSamples) as Array<{
      relative_path: string;
      file_size: number;
      mtime_ms: number;
    }>;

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
        const mtimeDrifted = Math.abs(Math.round(st.mtimeMs) - Math.round(sample.mtime_ms)) > 2000;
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
          const initialCheck = preflightInternal(database, {
            creatorFolderId: input.creatorFolderId,
            toVolumeId: input.toVolumeId
          });
          await watcherService.stopVolume(initialCheck.fromVolumeInfo.volume.id);
          await watcherService.stopVolume(initialCheck.toVolumeInfo.volume.id);
        }
      } catch (error) {
        if (error instanceof CreatorVolumeRebindError) throw error;
      }

      try {
        database.exec('BEGIN IMMEDIATE');
        let resultPayload: CreatorVolumeRebindCommitResult;
        try {
          const { result: preview, fromVolumeInfo, toVolumeInfo, affectedFolderIds, sampledDetails } = preflightInternal(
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

          const now = new Date().toISOString();
          const fromVolumeId = fromVolumeInfo.volume.id;
          const toVolumeId = toVolumeInfo.volume.id;
          const fromRoot = resolveEffectiveVolumeRoot(fromVolumeInfo.volume);
          const toRoot = resolveEffectiveVolumeRoot(toVolumeInfo.volume);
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

          // 4. Update images.absolute_path ONLY for the moved creator's folders, preserving id, mtime_ms,
          //    asset_key, thumbnail_path, preview_path, and NEVER modifying or forging .ver stamps (#6=B)!
          let imagesAbsolutePathUpdated = 0;
          if (affectedFolderIds.length > 0 && tableExists(database, 'images')) {
            const placeholders = affectedFolderIds.map(() => '?').join(',');
            const imageRows = database
              .prepare(`SELECT id, relative_path, absolute_path FROM images WHERE folder_id IN (${placeholders})`)
              .all(...affectedFolderIds) as Array<{ id: number; relative_path: string; absolute_path: string }>;
            const updateImage = database.prepare('UPDATE images SET absolute_path = ?, updated_at = ? WHERE id = ?');
            for (const img of imageRows) {
              const nextAbs = safeJoin(toRoot, img.relative_path);
              if (nextAbs !== img.absolute_path) {
                const r = updateImage.run(nextAbs, now, img.id);
                imagesAbsolutePathUpdated += Number(r.changes ?? 0);
              }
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
              const lfPlaceholders = movedLocalFolderIds.map(() => '?').join(',');
              const workRows = database
                .prepare(
                  `SELECT lw.id, cf.relative_path AS creator_rel, lw.relative_path AS work_rel
                   FROM archive_catalog_local_works lw
                   JOIN archive_catalog_local_creator_folders cf ON cf.id = lw.local_creator_folder_id
                   WHERE lw.local_creator_folder_id IN (${lfPlaceholders})`
                )
                .all(...movedLocalFolderIds) as Array<{ id: number; creator_rel: string; work_rel: string }>;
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
                const r = updateLocalWork.run(nextAbs, now, w.id);
                updatedLocalWorks += Number(r.changes ?? 0);
              }

              if (movedLocalWorkIds.length > 0) {
                const lwPlaceholders = movedLocalWorkIds.map(() => '?').join(',');
                if (tableExists(database, 'work_removal_paths') && tableHasColumn(database, 'work_removal_paths', 'volume_id')) {
                  const wrpRows = database
                    .prepare(
                      `SELECT work_id, local_work_id, relative_path
                       FROM work_removal_paths
                       WHERE local_work_id IN (${lwPlaceholders})`
                    )
                    .all(...movedLocalWorkIds) as Array<{
                    work_id: number;
                    local_work_id: number;
                    relative_path: string;
                  }>;
                  const updateWrp = database.prepare(
                    'UPDATE work_removal_paths SET volume_id = ?, absolute_path = ? WHERE work_id = ? AND local_work_id = ?'
                  );
                  for (const wrp of wrpRows) {
                    const segs = normalizePath(wrp.relative_path).split('/').filter(Boolean);
                    const nextAbs = segs.length > 0 ? path.join(toRoot, ...segs) : toRoot;
                    const r = updateWrp.run(toVolumeId, nextAbs, wrp.work_id, wrp.local_work_id);
                    updatedWorkRemovalPaths += Number(r.changes ?? 0);
                  }
                }

                // Rewrite embedded $.path in archive_catalog_local_fulfillments & media_fulfillment_adjustments
                updatedLocalFulfillments = rewriteSnapshotJsonPathColumn(
                  database,
                  'archive_catalog_local_fulfillments',
                  'id',
                  'local_snapshot_json',
                  oldRootPrefixes,
                  toRoot,
                  {
                    whereClause: `local_work_id IN (${lwPlaceholders})`,
                    whereParams: movedLocalWorkIds
                  }
                );
                if (tableExists(database, 'archive_catalog_local_fulfillments')) {
                  const fulfillmentIds = (
                    database
                      .prepare(
                        `SELECT id FROM archive_catalog_local_fulfillments WHERE local_work_id IN (${lwPlaceholders})`
                      )
                      .all(...movedLocalWorkIds) as Array<{ id: number }>
                  ).map((row) => row.id);
                  if (fulfillmentIds.length > 0) {
                    const fPlaceholders = fulfillmentIds.map(() => '?').join(',');
                    const beforeUpdated = rewriteSnapshotJsonPathColumn(
                      database,
                      'media_fulfillment_adjustments',
                      'id',
                      'before_snapshot_json',
                      oldRootPrefixes,
                      toRoot,
                      {
                        whereClause: `fulfillment_id IN (${fPlaceholders})`,
                        whereParams: fulfillmentIds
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
                        whereClause: `fulfillment_id IN (${fPlaceholders})`,
                        whereParams: fulfillmentIds
                      }
                    );
                    updatedMediaFulfillmentAdjustments = beforeUpdated + afterUpdated;
                  }
                }
              }
            }
          }

          // 6. Refresh both volumes' anchorFolders metadata so source volume never false-trips empty_review_blocked
          //    and target volume includes the newly rebound creator directory.
          refreshVolumeAnchorMeta(database, fromVolumeInfo.volume, fromRoot, fromVolumeInfo.online);
          refreshVolumeAnchorMeta(database, toVolumeInfo.volume, toRoot, true);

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
              repairUnchangedDerivatives: false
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
