import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import { databaseManager } from '../db/database.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  assertCreatorVolumeInvariants,
  CreatorVolumeInvariantError,
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID,
  resolveVolumeIdByRootPath
} from '../db/storage-volume-bootstrap.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import {
  volumeRegistryService,
  type VolumeRegistrySnapshot,
  type VolumeRuntimeInfo
} from './volume-registry-service.js';
import { assertVolumeWritable, buildVolumeAvailabilityError } from './volume-resolver.js';
import {
  assertPathInsideLocalIngestRoot,
  canonicalizeLocalIngestPath,
  LocalIngestPathError
} from '../utils/local-ingest-paths.js';

type CreatorDirectoryRow = {
  creator_id: number;
  canonical_name: string;
  preferred_local_creator_folder_id: number | null;
  catalog_folder_id: number | null;
  gallery_folder_id: number | null;
  root_path: string | null;
  relative_path: string | null;
  absolute_path: string | null;
  folder_name: string | null;
  match_status: string | null;
  local_folder_active: number | null;
  volume_id: number | null;
  gallery_folder_path: string | null;
  gallery_folder_name: string | null;
  gallery_folder_role: string | null;
  work_count: number;
};

export type LocalIngestDestinationCandidate = {
  localCreatorFolderId: number;
  galleryFolderId: number;
  name: string;
  folderPath: string;
  absolutePath: string;
  workCount: number;
  valid: boolean;
  unavailableReason: string | null;
  volumeId?: number;
  volumeUuid?: string;
  volumeName?: string;
  volumeRootPath?: string;
};

export type LocalIngestDestinationPreference = {
  creatorId: number;
  creatorName: string;
  preferredLocalCreatorFolderId: number | null;
  mode: 'explicit' | 'single-linked' | 'new-creator' | 'selection-required' | 'preferred-unavailable' | 'linked-folders-unavailable';
  resolvedLocalCreatorFolderId: number | null;
  resolvedGalleryFolderId: number | null;
  resolvedCreatorDirectory: string | null;
  resolvedVolumeId?: number | null;
  resolvedVolumeUuid?: string | null;
  resolvedVolumeName?: string | null;
  resolvedVolumeRootPath?: string | null;
  message: string;
  candidates: LocalIngestDestinationCandidate[];
};

export type LocalIngestTargetPlan = {
  creatorId: number;
  creatorName: string;
  targetPath: string;
  creatorDirectory: string;
  localCreatorFolderId: number | null;
  galleryFolderId: number | null;
  resolution: 'explicit' | 'single-linked' | 'new-creator';
  volumeId: number;
  volumeUuid?: string;
  volumeName?: string;
  volumeRootPath: string;
};

export class LocalIngestDestinationError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message);
    this.name = 'LocalIngestDestinationError';
  }
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.normalize(left);
  const normalizedRight = path.normalize(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLocaleLowerCase() === normalizedRight.toLocaleLowerCase()
    : normalizedLeft === normalizedRight;
}

export function sanitizeLocalIngestDirectoryName(value: string): string {
  const sanitized = value
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!sanitized) {
    throw new LocalIngestDestinationError('INVALID_TARGET_NAME', 'The mapped work has no usable directory name');
  }
  const bounded = sanitized.slice(0, 220).replace(/[. ]+$/g, '');
  const deviceStem = bounded.split('.')[0]!.toLocaleUpperCase();
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/u.test(deviceStem)) {
    throw new LocalIngestDestinationError('INVALID_TARGET_NAME', 'The mapped name is reserved by Windows');
  }
  return bounded;
}

async function lstatDirectory(pathname: string): Promise<{ available: boolean; reason: string | null }> {
  try {
    const stats = await fs.lstat(pathname);
    if (!stats.isDirectory()) return { available: false, reason: '路径不是目录' };
    if (stats.isSymbolicLink()) return { available: false, reason: '目录是符号链接或重解析点' };
    await fs.access(pathname, fsConstants.R_OK | fsConstants.W_OK);
    return { available: true, reason: null };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { available: false, reason: '目录不存在或磁盘离线' };
    return { available: false, reason: error instanceof Error ? error.message : '目录不可用' };
  }
}

/**
 * Resolves creator roots for new jobs and validates the immutable target plan of
 * existing jobs. It never creates, moves, scans, or removes a directory.
 */
export class LocalIngestDestinationService {
  constructor(
    private readonly database: DatabaseSync = databaseManager.connection,
    private readonly libraryRoot = appConfig.galleryRoot
  ) {}

  private resolveVolumeContext(
    volumeId: number,
    existingSnapshot?: VolumeRegistrySnapshot
  ): {
    volumeId: number;
    volumeUuid: string | undefined;
    volumeName: string | undefined;
    rootPath: string;
    info: VolumeRuntimeInfo | null;
    enforceRuntimeState: boolean;
  } {
    if (!tableExists(this.database, 'storage_volumes')) {
      return {
        volumeId: PRIMARY_VOLUME_ID,
        volumeUuid: undefined,
        volumeName: undefined,
        rootPath: this.libraryRoot,
        info: null,
        enforceRuntimeState: false
      };
    }
    let info: VolumeRuntimeInfo | null = null;
    let hasSecondary = false;
    if (existingSnapshot) {
      if (!existingSnapshot.hydrated) {
        return {
          volumeId,
          volumeUuid: undefined,
          volumeName: undefined,
          rootPath: this.libraryRoot,
          info: null,
          enforceRuntimeState: false
        };
      }
      info = existingSnapshot.volumes.find((entry) => entry.volume.id === volumeId) ?? null;
      hasSecondary = existingSnapshot.volumes.some((entry) => entry.volume.id !== PRIMARY_VOLUME_ID);
    } else {
      const volumeRows = this.database
        .prepare('SELECT id FROM storage_volumes')
        .all() as Array<{ id: number }>;
      if (volumeRows.length === 0) {
        return {
          volumeId,
          volumeUuid: undefined,
          volumeName: undefined,
          rootPath: this.libraryRoot,
          info: null,
          enforceRuntimeState: false
        };
      }
      hasSecondary = volumeRows.some((row) => Number(row.id) !== PRIMARY_VOLUME_ID);
      info = volumeRegistryService.probeVolumeById(this.database, volumeId, {
        fullIdentityPreflight: false,
        requireVerifiedIdentity: true,
        readOnlyProbe: true,
        includeBackupProbe: false,
        includeIndexedCounts: false
      }) ?? null;
    }
    if (!info) {
      return {
        volumeId,
        volumeUuid: undefined,
        volumeName: undefined,
        rootPath: this.libraryRoot,
        info: null,
        enforceRuntimeState: true
      };
    }
    const isPlaceholder = info.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER;
    // Preserve legacy isolated unit tests that construct LocalIngestDestinationService(db, customTmpRoot)
    // when storage_volumes only holds a single primary row pointing at a different default root.
    if (
      volumeId === PRIMARY_VOLUME_ID
      && !hasSecondary
      && (isPlaceholder || !samePath(info.volume.root_path, this.libraryRoot))
    ) {
      const restricted =
        info.volume.is_enabled === 0
        || info.volume.is_writable === 0
        || info.volume.access_mode !== 'read_write';
      return {
        volumeId: info.volume.id,
        volumeUuid: info.volume.volume_uuid,
        volumeName: info.volume.display_name,
        rootPath: this.libraryRoot,
        info,
        enforceRuntimeState: restricted
      };
    }
    const effectiveRoot = isPlaceholder ? this.libraryRoot : info.volume.root_path;
    return {
      volumeId: info.volume.id,
      volumeUuid: info.volume.volume_uuid,
      volumeName: info.volume.display_name,
      rootPath: effectiveRoot,
      info,
      enforceRuntimeState: true
    };
  }

  private resolveTargetVolumeForNewCreator(requestedVolumeId?: number): {
    volumeId: number;
    volumeUuid: string | undefined;
    volumeName: string | undefined;
    rootPath: string;
  } {
    if (!tableExists(this.database, 'storage_volumes')) {
      if (requestedVolumeId !== undefined && requestedVolumeId !== PRIMARY_VOLUME_ID) {
        throw new LocalIngestDestinationError('VOLUME_NOT_FOUND', '指定的目标存储卷不存在', 404);
      }
      return {
        volumeId: PRIMARY_VOLUME_ID,
        volumeUuid: undefined,
        volumeName: undefined,
        rootPath: this.libraryRoot
      };
    }
    const volumeRows = this.database
      .prepare('SELECT id, is_default_ingest_target FROM storage_volumes')
      .all() as Array<{ id: number; is_default_ingest_target: number }>;
    if (volumeRows.length === 0) {
      if (requestedVolumeId !== undefined && requestedVolumeId !== PRIMARY_VOLUME_ID) {
        throw new LocalIngestDestinationError('VOLUME_NOT_FOUND', '指定的目标存储卷不存在', 404);
      }
      return {
        volumeId: PRIMARY_VOLUME_ID,
        volumeUuid: undefined,
        volumeName: undefined,
        rootPath: this.libraryRoot
      };
    }
    let chosenId = requestedVolumeId;
    if (chosenId === undefined) {
      const defaultRow = volumeRows.find((entry) => Number(entry.is_default_ingest_target) === 1);
      chosenId = defaultRow ? Number(defaultRow.id) : PRIMARY_VOLUME_ID;
    }
    const ctx = this.resolveVolumeContext(chosenId);
    if (!ctx.info) {
      throw new LocalIngestDestinationError('VOLUME_NOT_FOUND', '指定的目标存储卷不存在', 404);
    }
    if (ctx.enforceRuntimeState) {
      assertVolumeWritable(ctx.info);
    }
    return {
      volumeId: ctx.volumeId,
      volumeUuid: ctx.volumeUuid,
      volumeName: ctx.volumeName,
      rootPath: ctx.rootPath
    };
  }

  private managedFolderFacts(galleryFolderId: number) {
    const hasFolderVolume = tableHasColumn(this.database, 'folders', 'volume_id');
    const folder = this.database.prepare(
      `SELECT id,name,folder_path,role${hasFolderVolume ? ',volume_id' : ''} FROM folders WHERE id=?`
    ).get(galleryFolderId);
    const hasBridgeVolume = tableHasColumn(this.database, 'archive_catalog_local_creator_folders', 'volume_id');
    const bridges = this.database.prepare(`SELECT id,creator_id,root_path,relative_path,absolute_path,is_active,match_status,gallery_folder_id${hasBridgeVolume ? ',volume_id' : ''}
      FROM archive_catalog_local_creator_folders WHERE gallery_folder_id=? ORDER BY id`).all(galleryFolderId);
    return { folder, bridges };
  }

  /** The combined editor can select an unlinked directory before a bridge exists.
   * Validate the same path rules without first writing a tentative relationship. */
  async inspectGalleryFolder(galleryFolderId: number) {
    const facts = this.managedFolderFacts(galleryFolderId);
    const { folder, bridges } = facts;
    const base = { galleryFolderId, facts: JSON.stringify(facts) };
    if (!folder || bridges.length > 1) return { ...base, valid: false, unavailableReason: '目录不存在或有多个目录关联' };
    const bridge = bridges[0];
    const folderVolumeId = Number(
      (bridge as { volume_id?: number } | undefined)?.volume_id
      ?? (folder as { volume_id?: number }).volume_id
      ?? PRIMARY_VOLUME_ID
    );
    const volumeCtx = this.resolveVolumeContext(folderVolumeId);
    const effectiveRoot = volumeCtx.rootPath;
    const absolute = path.resolve(effectiveRoot, String(folder.folder_path));
    const candidate = await this.validateCandidate({
      creator_id: Number(bridge?.creator_id ?? 0), canonical_name: String(folder.name), preferred_local_creator_folder_id: null,
      catalog_folder_id: Number(bridge?.id ?? 0), gallery_folder_id: galleryFolderId,
      root_path: String(bridge?.root_path ?? effectiveRoot), relative_path: String(bridge?.relative_path ?? folder.folder_path),
      absolute_path: String(bridge?.absolute_path ?? absolute), folder_name: String(folder.name),
      // An explicit link is about to confirm an unowned, active bridge.
      match_status: bridge?.creator_id == null ? 'matched' : String(bridge.match_status),
      local_folder_active: Number(bridge?.is_active ?? 1), volume_id: folderVolumeId, gallery_folder_path: String(folder.folder_path),
      gallery_folder_name: String(folder.name), gallery_folder_role: String(folder.role), work_count: 0
    });
    return { ...base, valid: candidate?.valid ?? false, unavailableReason: candidate?.unavailableReason ?? null };
  }

  matchesInspectedGalleryFolder(inspection: { galleryFolderId: number; facts: string }) {
    return JSON.stringify(this.managedFolderFacts(inspection.galleryFolderId)) === inspection.facts;
  }

  private requireCreator(creatorId: number): CreatorDirectoryRow {
    const row = this.database.prepare(
      `SELECT creators.id AS creator_id,
              creators.canonical_name,
              creators.preferred_local_creator_folder_id,
              NULL AS catalog_folder_id,
              NULL AS gallery_folder_id,
              NULL AS root_path,
              NULL AS relative_path,
              NULL AS absolute_path,
              NULL AS folder_name,
              NULL AS match_status,
              NULL AS local_folder_active,
              NULL AS volume_id,
              NULL AS gallery_folder_path,
              NULL AS gallery_folder_name,
              NULL AS gallery_folder_role,
              0 AS work_count
       FROM archive_catalog_creators AS creators
       WHERE creators.id = ?`
    ).get(creatorId) as CreatorDirectoryRow | undefined;
    if (!row) throw new LocalIngestDestinationError('CREATOR_NOT_FOUND', '博主不存在', 404);
    return row;
  }

  private rowsForCreator(creatorId: number): CreatorDirectoryRow[] {
    const creator = this.requireCreator(creatorId);
    const hasVolumeId = tableHasColumn(this.database, 'archive_catalog_local_creator_folders', 'volume_id');
    const volumeSelect = hasVolumeId ? 'local.volume_id' : 'NULL AS volume_id';
    const rows = this.database.prepare(
      `SELECT creators.id AS creator_id,
              creators.canonical_name,
              creators.preferred_local_creator_folder_id,
              local.id AS catalog_folder_id,
              local.gallery_folder_id,
              local.root_path,
              local.relative_path,
              local.absolute_path,
              local.folder_name,
              local.match_status,
              local.is_active AS local_folder_active,
              ${volumeSelect},
              folders.folder_path AS gallery_folder_path,
              folders.name AS gallery_folder_name,
              folders.role AS gallery_folder_role,
              (SELECT COUNT(DISTINCT posts.id)
                 FROM posts
                WHERE posts.folder_id = folders.id
                  AND posts.is_deleted = 0
                  AND posts.is_trashed = 0) AS work_count
       FROM archive_catalog_creators AS creators
       LEFT JOIN archive_catalog_local_creator_folders AS local ON local.creator_id = creators.id
       LEFT JOIN folders ON folders.id = local.gallery_folder_id
       WHERE creators.id = ?
       ORDER BY local.id`
    ).all(creatorId) as CreatorDirectoryRow[];
    return rows.length > 0 ? rows : [creator];
  }

  private async validateCandidate(row: CreatorDirectoryRow): Promise<LocalIngestDestinationCandidate | null> {
    if (
      row.catalog_folder_id === null
      || row.gallery_folder_id === null
      || row.root_path === null
      || row.relative_path === null
      || row.absolute_path === null
      || row.gallery_folder_path === null
    ) return null;

    const volumeId = row.volume_id ?? PRIMARY_VOLUME_ID;
    const volumeCtx = this.resolveVolumeContext(volumeId);
    const effectiveRoot = volumeCtx.rootPath;

    const base: Omit<LocalIngestDestinationCandidate, 'valid' | 'unavailableReason'> = {
      localCreatorFolderId: row.catalog_folder_id,
      galleryFolderId: row.gallery_folder_id,
      name: row.gallery_folder_name ?? row.folder_name ?? row.relative_path,
      folderPath: row.gallery_folder_path,
      absolutePath: row.absolute_path,
      workCount: Number(row.work_count),
      volumeId: volumeCtx.volumeId,
      ...(volumeCtx.volumeUuid ? { volumeUuid: volumeCtx.volumeUuid } : {}),
      ...(volumeCtx.volumeName ? { volumeName: volumeCtx.volumeName } : {}),
      volumeRootPath: effectiveRoot
    };
    const invalid = (reason: string): LocalIngestDestinationCandidate => ({
      ...base,
      valid: false,
      unavailableReason: reason
    });
    if (row.local_folder_active !== 1 || row.match_status !== 'matched') return invalid('目录关系已失效或未确认');
    if (volumeCtx.enforceRuntimeState) {
      if (!volumeCtx.info) return invalid('目标存储卷不存在');
      try {
        assertVolumeWritable(volumeCtx.info);
      } catch (error) {
        return invalid(error instanceof Error ? error.message : '目标存储卷当前不可写入');
      }
    }
    if (row.gallery_folder_role !== 'normal') return invalid('目标不是图库的博主根目录');

    try {
      const checkedBridge = await assertPathInsideLocalIngestRoot(effectiveRoot, row.absolute_path, {
        directChild: true,
        label: 'Creator destination'
      });
      const checkedFolder = await assertPathInsideLocalIngestRoot(
        effectiveRoot,
        path.resolve(effectiveRoot, row.gallery_folder_path),
        { directChild: true, label: 'Gallery creator folder' }
      );
      const checkedRelative = await assertPathInsideLocalIngestRoot(
        effectiveRoot,
        path.resolve(row.root_path, row.relative_path),
        { directChild: true, label: 'Catalog creator folder' }
      );
      const checkedRoot = await canonicalizeLocalIngestPath(row.root_path);
      const libraryRoot = await canonicalizeLocalIngestPath(effectiveRoot);
      if (!samePath(checkedRoot, libraryRoot)) return invalid('目录关系属于另一个图库根目录');
      if (!samePath(checkedBridge.candidate, checkedFolder.candidate)) return invalid('目录桥接与图库 Folder 路径不一致');
      if (!samePath(checkedBridge.candidate, checkedRelative.candidate)) return invalid('目录桥接的相对路径与绝对路径不一致');
      const onDisk = await lstatDirectory(checkedBridge.candidate);
      if (!onDisk.available) return invalid(onDisk.reason ?? '目录不可用');
      return { ...base, absolutePath: checkedBridge.candidate, valid: true, unavailableReason: null };
    } catch (error) {
      return invalid(error instanceof Error ? error.message : '目录路径无效');
    }
  }

  async getPreference(creatorId: number): Promise<LocalIngestDestinationPreference> {
    const rows = this.rowsForCreator(creatorId);
    const creator = rows[0]!;
    const candidates = (await Promise.all(rows.map((row) => this.validateCandidate(row))))
      .filter((candidate): candidate is LocalIngestDestinationCandidate => candidate !== null);
    const valid = candidates.filter((candidate) => candidate.valid);
    const preferredId = creator.preferred_local_creator_folder_id;
    if (preferredId !== null) {
      const preferred = candidates.find((candidate) => candidate.localCreatorFolderId === preferredId);
      if (!preferred?.valid) {
        return {
          creatorId,
          creatorName: creator.canonical_name,
          preferredLocalCreatorFolderId: preferredId,
          mode: 'preferred-unavailable',
          resolvedLocalCreatorFolderId: null,
          resolvedGalleryFolderId: null,
          resolvedCreatorDirectory: null,
          message: preferred
            ? `已选择的入库目录不可用：${preferred.unavailableReason ?? '未知原因'}`
            : '已选择的入库目录关系不存在或已解除，必须重新确认',
          candidates
        };
      }
      return {
        creatorId,
        creatorName: creator.canonical_name,
        preferredLocalCreatorFolderId: preferredId,
        mode: 'explicit',
        resolvedLocalCreatorFolderId: preferred.localCreatorFolderId,
        resolvedGalleryFolderId: preferred.galleryFolderId,
        resolvedCreatorDirectory: preferred.absolutePath,
        resolvedVolumeId: preferred.volumeId ?? PRIMARY_VOLUME_ID,
        resolvedVolumeUuid: preferred.volumeUuid ?? null,
        resolvedVolumeName: preferred.volumeName ?? null,
        resolvedVolumeRootPath: preferred.volumeRootPath ?? this.libraryRoot,
        message: '使用显式选择的首选入库目录',
        candidates
      };
    }
    if (valid.length === 1) {
      return {
        creatorId,
        creatorName: creator.canonical_name,
        preferredLocalCreatorFolderId: null,
        mode: 'single-linked',
        resolvedLocalCreatorFolderId: valid[0]!.localCreatorFolderId,
        resolvedGalleryFolderId: valid[0]!.galleryFolderId,
        resolvedCreatorDirectory: valid[0]!.absolutePath,
        resolvedVolumeId: valid[0]!.volumeId ?? PRIMARY_VOLUME_ID,
        resolvedVolumeUuid: valid[0]!.volumeUuid ?? null,
        resolvedVolumeName: valid[0]!.volumeName ?? null,
        resolvedVolumeRootPath: valid[0]!.volumeRootPath ?? this.libraryRoot,
        message: '未显式选择；自动沿用唯一有效的已关联目录',
        candidates
      };
    }
    if (valid.length > 1) {
      return {
        creatorId,
        creatorName: creator.canonical_name,
        preferredLocalCreatorFolderId: null,
        mode: 'selection-required',
        resolvedLocalCreatorFolderId: null,
        resolvedGalleryFolderId: null,
        resolvedCreatorDirectory: null,
        message: '该博主有多个有效本地目录，请先选择首选入库目录',
        candidates
      };
    }
    if (candidates.length > 0 || rows.some((row) => row.catalog_folder_id !== null)) {
      return {
        creatorId,
        creatorName: creator.canonical_name,
        preferredLocalCreatorFolderId: null,
        mode: 'linked-folders-unavailable',
        resolvedLocalCreatorFolderId: null,
        resolvedGalleryFolderId: null,
        resolvedCreatorDirectory: null,
        message: '该博主存在历史目录关系，但当前没有可用入库目录',
        candidates
      };
    }
    return {
      creatorId,
      creatorName: creator.canonical_name,
      preferredLocalCreatorFolderId: null,
      mode: 'new-creator',
      resolvedLocalCreatorFolderId: null,
      resolvedGalleryFolderId: null,
      resolvedCreatorDirectory: null,
      message: '该博主尚无本地目录；首次任务将在提交时建立目录与桥接',
      candidates
    };
  }

  async setPreferred(creatorId: number, localCreatorFolderId: number | null): Promise<LocalIngestDestinationPreference> {
    const creator = this.requireCreator(creatorId);
    if (localCreatorFolderId !== null) {
      const preference = await this.getPreference(creatorId);
      const candidate = preference.candidates.find((item) => item.localCreatorFolderId === localCreatorFolderId);
      if (!candidate) {
        throw new LocalIngestDestinationError('INGEST_DESTINATION_NOT_OWNED', '所选目录不属于该博主');
      }
      if (!candidate.valid) {
        throw new LocalIngestDestinationError(
          'INGEST_DESTINATION_UNAVAILABLE',
          `所选目录不可用：${candidate.unavailableReason ?? '未知原因'}`
        );
      }
    }
    if (creator.preferred_local_creator_folder_id === localCreatorFolderId) {
      return this.getPreference(creatorId);
    }
    this.database.prepare(
      `UPDATE archive_catalog_creators
       SET preferred_local_creator_folder_id = ?, updated_at = ?
       WHERE id = ?`
    ).run(localCreatorFolderId, new Date().toISOString(), creatorId);
    invalidateGalleryStatisticsCache();
    return this.getPreference(creatorId);
  }

  private async assertNewCreatorDirectoryAvailable(creatorId: number, creatorDirectory: string): Promise<void> {
    const canonicalTarget = await canonicalizeLocalIngestPath(creatorDirectory);
    const linked = this.database.prepare(
      `SELECT creator_id, absolute_path
       FROM archive_catalog_local_creator_folders
       WHERE is_active = 1 AND creator_id IS NOT NULL`
    ).all() as Array<{ creator_id: number; absolute_path: string }>;
    for (const row of linked) {
      if (samePath(await canonicalizeLocalIngestPath(row.absolute_path), canonicalTarget) && row.creator_id !== creatorId) {
        throw new LocalIngestDestinationError('INGEST_DESTINATION_OWNER_CONFLICT', '目标目录已经属于其他博主');
      }
    }
    const planned = this.database.prepare(
      `SELECT creator_id, target_path
       FROM local_ingest_jobs
       WHERE target_path IS NOT NULL AND status <> 'ingested'`
    ).all() as Array<{ creator_id: number; target_path: string }>;
    let sameCreatorPlan = false;
    for (const row of planned) {
      const plannedRoot = path.dirname(await canonicalizeLocalIngestPath(row.target_path));
      if (samePath(plannedRoot, canonicalTarget)) {
        if (row.creator_id !== creatorId) {
          throw new LocalIngestDestinationError('INGEST_DESTINATION_PLAN_CONFLICT', '另一个博主已有相同目标目录计划');
        }
        sameCreatorPlan = true;
      }
    }
    const existing = await lstatDirectory(creatorDirectory);
    if (existing.available && !sameCreatorPlan) {
      throw new LocalIngestDestinationError(
        'UNCONFIRMED_CREATOR_DIRECTORY_EXISTS',
        '同名目录已经存在但尚未确认归属，不能自动接管'
      );
    }
    if (!existing.available && existing.reason && !existing.reason.includes('不存在') && !existing.reason.includes('离线')) {
      throw new LocalIngestDestinationError('INGEST_DESTINATION_UNAVAILABLE', existing.reason);
    }
  }

  private async assertTargetPlanAvailable(
    creatorId: number,
    targetPath: string,
    excludeJobId?: number
  ): Promise<void> {
    const canonicalTarget = await canonicalizeLocalIngestPath(targetPath);
    const planned = this.database.prepare(
      `SELECT id, creator_id, target_path
       FROM local_ingest_jobs
       WHERE target_path IS NOT NULL AND status <> 'ingested'`
    ).all() as Array<{ id: number; creator_id: number; target_path: string }>;
    for (const row of planned) {
      if (row.id === excludeJobId) continue;
      if (!samePath(await canonicalizeLocalIngestPath(row.target_path), canonicalTarget)) continue;
      throw new LocalIngestDestinationError(
        row.creator_id === creatorId ? 'INGEST_TARGET_PLAN_CONFLICT' : 'INGEST_DESTINATION_PLAN_CONFLICT',
        row.creator_id === creatorId
          ? '该博主已有未完成任务使用相同的作品目标目录'
          : '另一个博主已有相同的作品目标目录计划'
      );
    }
  }

  async resolveNewTarget(
    creatorId: number,
    workTitle: string,
    excludeJobId?: number,
    options: { targetVolumeId?: number } = {}
  ): Promise<LocalIngestTargetPlan> {
    const preference = await this.getPreference(creatorId);
    if (preference.mode === 'selection-required') {
      throw new LocalIngestDestinationError('PREFERRED_INGEST_DIRECTORY_REQUIRED', preference.message);
    }
    if (preference.mode === 'preferred-unavailable' || preference.mode === 'linked-folders-unavailable') {
      throw new LocalIngestDestinationError('INGEST_DESTINATION_UNAVAILABLE', preference.message);
    }
    let creatorDirectory = preference.resolvedCreatorDirectory;
    let volumeId = preference.resolvedVolumeId ?? PRIMARY_VOLUME_ID;
    let volumeUuid = preference.resolvedVolumeUuid ?? undefined;
    let volumeName = preference.resolvedVolumeName ?? undefined;
    let volumeRootPath = preference.resolvedVolumeRootPath ?? this.libraryRoot;

    if (preference.mode === 'new-creator') {
      const resolvedVolume = this.resolveTargetVolumeForNewCreator(options.targetVolumeId);
      volumeId = resolvedVolume.volumeId;
      volumeUuid = resolvedVolume.volumeUuid;
      volumeName = resolvedVolume.volumeName;
      volumeRootPath = resolvedVolume.rootPath;

      const creatorDirectoryName = sanitizeLocalIngestDirectoryName(preference.creatorName);
      if (creatorDirectoryName !== preference.creatorName.trim()) {
        throw new LocalIngestDestinationError('INVALID_TARGET_NAME', 'Creator name contains path or reserved filename characters');
      }
      try {
        assertCreatorVolumeInvariants(this.database, {
          creatorId,
          volumeId,
          relativePath: creatorDirectoryName
        });
      } catch (error) {
        if (error instanceof CreatorVolumeInvariantError) {
          throw new LocalIngestDestinationError(error.code, error.message, 409);
        }
        throw error;
      }
      creatorDirectory = path.join(volumeRootPath, creatorDirectoryName);
      await assertPathInsideLocalIngestRoot(volumeRootPath, creatorDirectory, {
        directChild: true,
        label: 'Target creator directory'
      });
      await this.assertNewCreatorDirectoryAvailable(creatorId, creatorDirectory);
    } else if (options.targetVolumeId !== undefined && options.targetVolumeId !== volumeId) {
      throw new LocalIngestDestinationError(
        'CREATOR_VOLUME_LOCKED',
        `该博主已归属存储卷 #${volumeId}，不能向其他存储卷分拆入库；请沿用原归属卷或先执行博主跨卷重绑。`,
        409
      );
    }
    if (!creatorDirectory) {
      throw new LocalIngestDestinationError('INGEST_DESTINATION_UNAVAILABLE', '无法确定入库目录');
    }
    const targetPath = path.join(creatorDirectory, sanitizeLocalIngestDirectoryName(workTitle));
    await assertPathInsideLocalIngestRoot(volumeRootPath, targetPath, { label: 'Target directory' });
    await this.assertTargetPlanAvailable(creatorId, targetPath, excludeJobId);
    return {
      creatorId,
      creatorName: preference.creatorName,
      targetPath,
      creatorDirectory,
      localCreatorFolderId: preference.resolvedLocalCreatorFolderId,
      galleryFolderId: preference.resolvedGalleryFolderId,
      resolution: preference.mode,
      volumeId,
      ...(volumeUuid ? { volumeUuid } : {}),
      ...(volumeName ? { volumeName } : {}),
      volumeRootPath
    };
  }

  async validatePersistedTarget(input: {
    creatorId: number;
    targetPath: string | null;
    workTitle: string;
    requireCreatorDirectory?: boolean;
    targetVolumeId?: number | null;
    targetVolumeUuid?: string | null;
  }): Promise<LocalIngestTargetPlan> {
    if (!input.targetPath) {
      throw new LocalIngestDestinationError('TARGET_PLAN_MISSING', 'The ingest job has no persisted target plan');
    }
    let resolvedVolumeId = input.targetVolumeId ?? null;
    if (resolvedVolumeId === null && tableExists(this.database, 'storage_volumes')) {
      const dbVolumes = this.database
        .prepare('SELECT id, root_path FROM storage_volumes')
        .all() as Array<{ id: number; root_path: string }>;
      if (dbVolumes.length > 0) {
        const canonicalTarget = await canonicalizeLocalIngestPath(input.targetPath);
        const candidates = dbVolumes
          .filter((entry) => entry.root_path && entry.root_path !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER)
          .sort((a, b) => b.root_path.length - a.root_path.length);
        for (const entry of candidates) {
          const volRoot = await canonicalizeLocalIngestPath(entry.root_path);
          const rel = path.relative(volRoot, canonicalTarget);
          if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            resolvedVolumeId = Number(entry.id);
            break;
          }
        }
      }
      if (resolvedVolumeId === null) {
        resolvedVolumeId = resolveVolumeIdByRootPath(this.database, path.dirname(path.dirname(input.targetPath))).volumeId;
      }
    }
    const volumeCtx = this.resolveVolumeContext(resolvedVolumeId ?? PRIMARY_VOLUME_ID);
    if (input.targetVolumeUuid && volumeCtx.volumeUuid && input.targetVolumeUuid !== volumeCtx.volumeUuid) {
      throw new LocalIngestDestinationError('TARGET_PLAN_VOLUME_MISMATCH', '目标存储卷身份与原计划不匹配', 409);
    }
    if (volumeCtx.enforceRuntimeState) {
      if (!volumeCtx.info) {
        throw new LocalIngestDestinationError('VOLUME_NOT_FOUND', '目标存储卷不存在', 404);
      }
      if (!volumeCtx.info.online) {
        throw buildVolumeAvailabilityError(volumeCtx.info);
      }
      assertVolumeWritable(volumeCtx.info);
    }
    const effectiveRoot = volumeCtx.rootPath;

    let checked: Awaited<ReturnType<typeof assertPathInsideLocalIngestRoot>>;
    try {
      checked = await assertPathInsideLocalIngestRoot(effectiveRoot, input.targetPath, {
        code: 'TARGET_PATH_OUTSIDE_LIBRARY',
        label: 'Persisted target directory'
      });
    } catch (error) {
      if (error instanceof LocalIngestPathError) {
        throw new LocalIngestDestinationError(error.code, error.message);
      }
      throw error;
    }
    // assertPathInsideLocalIngestRoot compares case-insensitively on Windows.
    // Recompute the relative path from the preserved canonical values so a Job
    // planned for "Creator Alpha" never becomes "creator alpha" at rescan time.
    const actualRelative = path.relative(checked.root, checked.candidate);
    const segments = actualRelative.split(path.sep).filter(Boolean);
    if (segments.length !== 2) {
      throw new LocalIngestDestinationError('TARGET_PATH_OUTSIDE_LIBRARY', 'Persisted target must be a direct work directory under a creator root');
    }
    // The leaf name is an immutable decision already stored on the Job. Source
    // metadata may be corrected later, but must never silently retarget it.
    if (!segments[1]!.trim()) {
      throw new LocalIngestDestinationError('TARGET_PLAN_SOURCE_MISMATCH', 'Persisted target has no work-directory name');
    }
    const creatorDirectory = path.join(checked.root, segments[0]!);
    const hasBridgeVolume = tableHasColumn(this.database, 'archive_catalog_local_creator_folders', 'volume_id');
    const bridgeRows = this.database.prepare(
      `SELECT local.id AS catalog_folder_id,
              local.gallery_folder_id,
              local.creator_id,
              local.root_path,
              local.relative_path,
              local.absolute_path,
              local.is_active,
              local.match_status,
              ${hasBridgeVolume ? 'local.volume_id' : 'NULL AS volume_id'},
              folders.folder_path,
              folders.role
       FROM archive_catalog_local_creator_folders AS local
       LEFT JOIN folders ON folders.id = local.gallery_folder_id
       WHERE local.creator_id = ?`
    ).all(input.creatorId) as Array<{
      catalog_folder_id: number;
      gallery_folder_id: number | null;
      creator_id: number | null;
      root_path: string;
      relative_path: string;
      absolute_path: string;
      is_active: number;
      match_status: string;
      volume_id: number | null;
      folder_path: string | null;
      role: string | null;
    }>;
    const otherActiveVolumeBridge = bridgeRows.find(
      (row) => row.is_active === 1 && row.volume_id !== null && row.volume_id !== volumeCtx.volumeId
    );
    if (otherActiveVolumeBridge) {
      throw new LocalIngestDestinationError(
        'TARGET_PLAN_VOLUME_MISMATCH',
        `该博主已归属存储卷 #${otherActiveVolumeBridge.volume_id}，原任务目标存储卷 #${volumeCtx.volumeId} 已失效。`,
        409
      );
    }
    let matchingBridge: typeof bridgeRows[number] | undefined;
    for (const row of bridgeRows) {
      if (samePath(await canonicalizeLocalIngestPath(row.absolute_path), creatorDirectory)) {
        matchingBridge = row;
        break;
      }
    }
    if (matchingBridge) {
      if (
        matchingBridge.is_active !== 1
        || matchingBridge.match_status !== 'matched'
        || (matchingBridge.gallery_folder_id !== null
          && (matchingBridge.role !== 'normal' || !matchingBridge.folder_path))
      ) {
        throw new LocalIngestDestinationError('INGEST_DESTINATION_UNAVAILABLE', 'The persisted creator directory relationship is no longer valid');
      }
      const checkedRoot = await canonicalizeLocalIngestPath(matchingBridge.root_path);
      const checkedLibrary = await canonicalizeLocalIngestPath(effectiveRoot);
      const relativeDirectory = await assertPathInsideLocalIngestRoot(
        effectiveRoot,
        path.resolve(matchingBridge.root_path, matchingBridge.relative_path),
        { directChild: true, label: 'Persisted catalog creator directory' }
      );
      const galleryDirectory = matchingBridge.folder_path
        ? await assertPathInsideLocalIngestRoot(
            effectiveRoot,
            path.resolve(effectiveRoot, matchingBridge.folder_path),
            { directChild: true, label: 'Persisted gallery creator directory' }
          )
        : null;
      if (
        !samePath(checkedRoot, checkedLibrary)
        || !samePath(relativeDirectory.candidate, creatorDirectory)
        || (galleryDirectory !== null && !samePath(galleryDirectory.candidate, creatorDirectory))
      ) {
        throw new LocalIngestDestinationError(
          'TARGET_PLAN_OWNER_MISMATCH',
          'The persisted target no longer matches its creator directory bridge'
        );
      }
    } else {
      // Older Jobs and the guarded manual-placement flow can legitimately have
      // a fixed target before the physical Folder bridge is created. Preserve
      // that plan unless another creator already owns the root; reconciliation
      // will establish the exact bridge after the directory is indexed.
      const otherRows = this.database.prepare(
        `SELECT creator_id, absolute_path
         FROM archive_catalog_local_creator_folders
         WHERE is_active = 1 AND creator_id IS NOT NULL AND creator_id <> ?`
      ).all(input.creatorId) as Array<{ creator_id: number; absolute_path: string }>;
      for (const row of otherRows) {
        if (samePath(await canonicalizeLocalIngestPath(row.absolute_path), creatorDirectory)) {
          throw new LocalIngestDestinationError('TARGET_PLAN_OWNER_MISMATCH', 'The persisted target creator root belongs to another creator');
        }
      }
    }
    if (matchingBridge || input.requireCreatorDirectory) {
      const onDisk = await lstatDirectory(creatorDirectory);
      if (!onDisk.available) {
        throw new LocalIngestDestinationError('INGEST_DESTINATION_UNAVAILABLE', onDisk.reason ?? 'The persisted creator directory is unavailable');
      }
    }
    const creator = this.requireCreator(input.creatorId);
    return {
      creatorId: input.creatorId,
      creatorName: creator.canonical_name,
      targetPath: checked.candidate,
      creatorDirectory,
      localCreatorFolderId: matchingBridge?.catalog_folder_id ?? null,
      galleryFolderId: matchingBridge?.gallery_folder_id ?? null,
      resolution: matchingBridge ? 'single-linked' : 'new-creator',
      volumeId: volumeCtx.volumeId,
      ...(volumeCtx.volumeUuid ? { volumeUuid: volumeCtx.volumeUuid } : {}),
      ...(volumeCtx.volumeName ? { volumeName: volumeCtx.volumeName } : {}),
      volumeRootPath: effectiveRoot
    };
  }
}
