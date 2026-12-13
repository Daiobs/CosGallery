import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appConfig } from '../config/env.js';
import { databaseManager } from '../db/database.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID
} from '../db/storage-volume-bootstrap.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import { maintenanceOperationLock } from './maintenance-operation-lock.js';
import { runWithAdmissionBarrier } from './local-admission-lock.js';
import {
  permanentDeletionService,
  hasVerifiedWorkMediaCleanup,
  SimulatedDeletionInterruptionError,
  type PermanentDeletionService,
  type RemovalFileTarget,
} from './permanent-deletion-service.js';
import { ResourceCatalogService } from './resource-catalog-service.js';
import { ServiceShuttingDownError, shutdownCoordinator } from './shutdown-coordinator.js';
import { storageService } from './storage-service.js';
import { volumeRegistryService, type VolumeRuntimeInfo } from './volume-registry-service.js';
import { VolumeAvailabilityError } from './volume-resolver.js';

export type WorkRemovalMode = 'trash' | 'permanent' | 'restore';
export interface WorkRemovalSnapshotDriftFile {
  relativePath: string;
  size?: number;
  previousSize?: number;
  currentSize?: number;
  previousIdentity?: string;
  currentIdentity?: string;
}
export interface WorkRemovalSnapshotDrift {
  hasChanges: boolean;
  baselineAvailable: boolean;
  addedFiles: WorkRemovalSnapshotDriftFile[];
  missingFiles: WorkRemovalSnapshotDriftFile[];
  modifiedFiles: WorkRemovalSnapshotDriftFile[];
}
type Row = Record<string, any>;
type FileEntry = RemovalFileTarget & {
  size: number;
  identity: string;
  present: boolean;
};
type Snapshot = {
  work: Row;
  locals: Row[];
  posts: Row[];
  images: Row[];
  fulfillments: Row[];
  files: FileEntry[];
  mediaTrash: Row[];
  references: Row;
};
type Plan = {
  workId: number;
  mode: WorkRemovalMode;
  fingerprint: string;
  expiresAt: number;
  volumeId?: number;
  volumeUuid?: string | null;
  requiresExpandedScopeConfirmation?: boolean;
  snapshot: Snapshot;
};
export class WorkRemovalError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
const fail = (message: string): never => {
  throw new WorkRemovalError(409, 'WORK_REMOVAL_BLOCKED', message);
};
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const key = (value: string) =>
  process.platform === 'win32'
    ? path.resolve(value).toLowerCase()
    : path.resolve(value);
const within = (root: string, target: string) => {
  const r = path.relative(root, target);
  return (
    r === '' ||
    (!r.startsWith(`..${path.sep}`) && r !== '..' && !path.isAbsolute(r))
  );
};
const normalized = (value: string) => value.replace(/\\/g, '/');
const GEORGIAN_MKHEDRULI = /[\u10D0-\u10FA\u10FD-\u10FF]/;
const resolveCandidateRelativePath = (
  resolvedRoot: string,
  value: string,
  isWin32: boolean,
): string | null => {
  if (!value || value.includes('\0')) return null;
  if (isWin32) {
    const winRoot = path.win32.resolve(resolvedRoot);
    const target = path.win32.resolve(winRoot, value);
    const rel = path.win32.relative(winRoot, target);
    if (
      !rel ||
      rel === '.' ||
      rel === '..' ||
      rel.startsWith('..\\') ||
      path.win32.isAbsolute(rel)
    ) {
      return null;
    }
    return rel.replaceAll('\\', '/');
  }
  const slashRoot = resolvedRoot.split(path.sep).join('/');
  const posixRoot = slashRoot.startsWith('/') ? slashRoot : `/${slashRoot}`;
  const target = path.posix.resolve(posixRoot, value);
  const rel = path.posix.relative(posixRoot, target);
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith('../') ||
    path.posix.isAbsolute(rel)
  ) {
    return null;
  }
  return rel;
};
const isNonAsciiCaseFoldable = (char: string): boolean =>
  (char.codePointAt(0) ?? 0) > 0x7f &&
  (char.toLowerCase() !== char.toUpperCase() || GEORGIAN_MKHEDRULI.test(char));
export const buildWindowsNonAsciiLikePattern = (prefix: string): string | null => {
  let hasNonAsciiCaseFold = false;
  let pattern = '';
  let lastWasWildcardPercent = false;
  for (const char of prefix) {
    if (isNonAsciiCaseFoldable(char)) {
      hasNonAsciiCaseFold = true;
      if ([...char.toLowerCase()].length === 1) {
        pattern += '_';
        lastWasWildcardPercent = false;
      } else if (!lastWasWildcardPercent) {
        pattern += '%';
        lastWasWildcardPercent = true;
      }
    } else if (char === '!' || char === '%' || char === '_') {
      pattern += `!${char}`;
      lastWasWildcardPercent = false;
    } else {
      pattern += char;
      lastWasWildcardPercent = false;
    }
  }
  if (!hasNonAsciiCaseFold) return null;
  return lastWasWildcardPercent ? pattern : `${pattern}%`;
};

export class WorkRemovalService {
  constructor(
    private readonly database: () => DatabaseSync = () =>
      databaseManager.connection,
    private readonly files: PermanentDeletionService = permanentDeletionService,
  ) {}
  private locked<T>(action: () => Promise<T>): Promise<T> {
    return maintenanceOperationLock.runExclusive(() => {
      shutdownCoordinator.assertNotDraining('work removal');
      return runWithAdmissionBarrier(this.database(), () => {
        shutdownCoordinator.assertNotDraining('work removal');
        return action();
      });
    });
  }
  private resolveVolumeRootFromInfo(info: VolumeRuntimeInfo | null | undefined): string {
    if (!info) return appConfig.galleryRoot;
    return info.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
      ? appConfig.galleryRoot
      : info.volume.root_path;
  }

  private resolveWorkVolumeId(workId: number, creatorId?: number): number {
    const db = this.database();
    const volumeIds = new Set<number>();
    if (tableHasColumn(db, 'archive_catalog_local_creator_folders', 'volume_id')) {
      const localRows = db
        .prepare(
          `SELECT DISTINCT f.volume_id
           FROM archive_catalog_local_works l
           JOIN archive_catalog_local_creator_folders f ON f.id = l.local_creator_folder_id
           WHERE l.work_id = ? AND f.volume_id IS NOT NULL`
        )
        .all(workId) as Array<{ volume_id: number }>;
      for (const row of localRows) volumeIds.add(row.volume_id);
    }
    if (tableHasColumn(db, 'folders', 'volume_id')) {
      const postRows = db
        .prepare(
          `SELECT DISTINCT fl.volume_id
           FROM posts p
           JOIN folders fl ON fl.id = p.folder_id
           JOIN archive_catalog_local_works l ON l.post_id = p.id
           WHERE l.work_id = ? AND fl.volume_id IS NOT NULL`
        )
        .all(workId) as Array<{ volume_id: number }>;
      for (const row of postRows) volumeIds.add(row.volume_id);
    }
    if (volumeIds.size > 1) {
      fail('本地副本跨多个存储卷，已阻断自动移除。');
    }
    if (volumeIds.size === 1) {
      return [...volumeIds][0]!;
    }
    if (creatorId !== undefined && tableHasColumn(db, 'archive_catalog_local_creator_folders', 'volume_id')) {
      const creatorFolder = db
        .prepare(
          `SELECT volume_id
           FROM archive_catalog_local_creator_folders
           WHERE creator_id = ? AND is_active = 1 AND volume_id IS NOT NULL
           ORDER BY id ASC
           LIMIT 1`
        )
        .get(creatorId) as { volume_id: number } | undefined;
      if (creatorFolder) return creatorFolder.volume_id;
    }
    return PRIMARY_VOLUME_ID;
  }

  private resolveOperationVolumeId(operationId: string): number {
    const db = this.database();
    if (tableHasColumn(db, 'removal_operations', 'volume_id')) {
      const row = db
        .prepare('SELECT volume_id, target_id FROM removal_operations WHERE operation_id = ?')
        .get(operationId) as { volume_id: number | null; target_id: number | null } | undefined;
      if (row?.volume_id !== undefined && row.volume_id !== null) {
        return row.volume_id;
      }
      if (typeof row?.target_id === 'number') {
        return this.resolveWorkVolumeId(row.target_id);
      }
    }
    return PRIMARY_VOLUME_ID;
  }

  private checkOnline(targetVolumeId?: number): {
    volumeId: number;
    volumeUuid: string | null;
    volumeRoot: string;
    info: VolumeRuntimeInfo | null;
  } {
    const state = storageService.getState();
    if (!state.libraryAvailable || state.usingInMemoryDatabase)
      throw new WorkRemovalError(
        503,
        'STORAGE_UNAVAILABLE',
        '图库或持久数据库当前不可用，无法修改作品。',
      );
    const db = this.database();
    const effectiveVolumeId = targetVolumeId ?? PRIMARY_VOLUME_ID;
    if (!tableExists(db, 'storage_volumes') || !db.prepare('SELECT 1 FROM storage_volumes LIMIT 1').get()) {
      return {
        volumeId: effectiveVolumeId,
        volumeUuid: null,
        volumeRoot: appConfig.galleryRoot,
        info: null
      };
    }
    const targetInfo = volumeRegistryService.probeVolumeById(db, effectiveVolumeId, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: true,
      readOnlyProbe: true,
      includeBackupProbe: false,
      includeIndexedCounts: false
    });
    if (!targetInfo) {
      if (targetVolumeId !== undefined) {
        throw new WorkRemovalError(
          404,
          'VOLUME_NOT_FOUND',
          `目标存储卷 #${targetVolumeId} 不存在。`,
        );
      }
      return {
        volumeId: effectiveVolumeId,
        volumeUuid: null,
        volumeRoot: appConfig.galleryRoot,
        info: null
      };
    }
    if (!targetInfo.online) {
      const isOffline =
        targetInfo.state === 'offline_preserved'
        || targetInfo.state === 'drive_letter_rebind_required'
        || targetInfo.state === 'disabled';
      const status = isOffline ? 503 : 409;
      const code =
        targetInfo.state === 'disabled'
          ? 'VOLUME_DISABLED'
          : targetInfo.state === 'identity_mismatch_blocked'
            ? 'VOLUME_IDENTITY_BLOCKED'
            : targetInfo.state === 'empty_review_blocked'
              ? 'VOLUME_EMPTY_REVIEW_REQUIRED'
              : targetInfo.state === 'overlap_blocked'
                ? 'STORAGE_TOPOLOGY_INVALID'
                : 'VOLUME_OFFLINE';
      throw new WorkRemovalError(
        status,
        code,
        targetInfo.sanitizedReason ?? '目标存储卷当前离线或校验未通过，已阻断作品修改。',
      );
    }
    if (!targetInfo.writable) {
      throw new WorkRemovalError(
        409,
        'VOLUME_READONLY',
        `目标存储卷“${targetInfo.volume.display_name}”处于只读模式，无法修改或删除作品。`,
      );
    }
    return {
      volumeId: targetInfo.volume.id,
      volumeUuid: targetInfo.volume.volume_uuid,
      volumeRoot: this.resolveVolumeRootFromInfo(targetInfo),
      info: targetInfo
    };
  }
  private summarizeVolumeById(
    volumeId: number | null | undefined,
    cache?: Map<number, { id: number; displayName: string; state: string; online: boolean; writable: boolean } | undefined>
  ) {
    const db = this.database();
    if (!tableExists(db, 'storage_volumes')) return undefined;
    const effectiveId = volumeId ?? PRIMARY_VOLUME_ID;
    if (cache?.has(effectiveId)) return cache.get(effectiveId);
    const info = volumeRegistryService.probeVolumeById(db, effectiveId, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: false,
      readOnlyProbe: true,
      includeBackupProbe: false,
      includeIndexedCounts: false
    });
    const summary = info
      ? {
          id: info.volume.id,
          displayName: info.volume.display_name,
          state: info.state,
          online: info.online,
          writable: info.writable
        }
      : undefined;
    cache?.set(effectiveId, summary);
    return summary;
  }

  listTrash() {
    const db = this.database();
    const hasOpVolume = tableHasColumn(db, 'removal_operations', 'volume_id');
    const pending = this.rows(
      `SELECT o.operation_id, o.target_id, ${hasOpVolume ? 'o.volume_id' : `${PRIMARY_VOLUME_ID} AS volume_id`}, w.display_title title, c.canonical_name creatorName
       FROM removal_operations o
       JOIN archive_catalog_works w ON w.id=o.target_id
       LEFT JOIN archive_catalog_creators c ON c.id=w.creator_id
       WHERE o.kind='work' AND o.state IN ('executing','committed','cleanup_pending','recovery_pending') ORDER BY o.created_at,o.operation_id`,
    );
    const items = db
      .prepare(
        `SELECT w.id workId,w.display_title title,w.creator_id creatorId,c.canonical_name creatorName,r.created_at trashedAt,
      (SELECT COUNT(*) FROM archive_catalog_local_works l WHERE l.work_id=w.id) localCopyCount,
      COALESCE(
        (SELECT lf.volume_id FROM archive_catalog_local_works l JOIN archive_catalog_local_creator_folders lf ON lf.id=l.local_creator_folder_id WHERE l.work_id=w.id ORDER BY l.is_active DESC, l.id ASC LIMIT 1),
        ${PRIMARY_VOLUME_ID}
      ) AS volumeId
      FROM work_removals r
      JOIN archive_catalog_works w ON w.id=r.work_id
      LEFT JOIN archive_catalog_creators c ON c.id=w.creator_id
      WHERE r.state='trashed' ORDER BY r.created_at DESC,w.id`,
      )
      .all() as Array<Record<string, unknown>>;
    const volumeSummaryCache = new Map<
      number,
      { id: number; displayName: string; state: string; online: boolean; writable: boolean } | undefined
    >();
    return {
      pendingOperations: pending.map((row) => {
        const volume = this.summarizeVolumeById(Number(row.volume_id ?? PRIMARY_VOLUME_ID), volumeSummaryCache);
        return {
          ...this.status(row.operation_id),
          title: row.title,
          ...(typeof row.creatorName === 'string' && row.creatorName.length > 0 ? { creatorName: row.creatorName } : {}),
          ...(volume ? { volume } : {})
        };
      }),
      items: items.map((row) => {
        const { volumeId, ...rest } = row;
        const volume = this.summarizeVolumeById(Number(volumeId ?? PRIMARY_VOLUME_ID), volumeSummaryCache);
        return {
          ...rest,
          ...(volume ? { volume } : {})
        };
      }),
    };
  }
  private rows(sql: string, ...args: (string | number)[]): Row[] {
    return this.database()
      .prepare(sql)
      .all(...args) as Row[];
  }
  private references(
    workId: number,
    creatorId: number,
    volumeRoot = appConfig.galleryRoot,
    volumeId?: number
  ): Row {
    const locals = this.rows(
      'SELECT id,work_id,absolute_path FROM archive_catalog_local_works ORDER BY id',
    );
    const ownLocals = locals.filter((l) => l.work_id === workId);
    const ownPaths = ownLocals.map((l) => key(l.absolute_path));
    const ownedIds = `SELECT pi.image_id FROM post_items pi JOIN archive_catalog_local_works l ON l.post_id=pi.post_id WHERE l.work_id=?
      UNION SELECT m.image_id FROM media_trash_entries m JOIN archive_catalog_local_works l ON l.post_id=m.post_id WHERE l.work_id=?`;
    const db = this.database();
    const candidateRowsById = new Map<number, Row>();
    const filterByVolume =
      volumeId !== undefined && tableHasColumn(db, 'folders', 'volume_id');
    const isWin32 = process.platform === 'win32';
    const resolvedRoot = path.resolve(volumeRoot);
    for (const local of ownLocals) {
      const absolute = path.resolve(local.absolute_path);
      const relativeDir = resolveCandidateRelativePath(
        resolvedRoot,
        normalized(path.relative(resolvedRoot, absolute)),
        isWin32,
      );
      if (!relativeDir) continue;
      const prefix = `${relativeDir}/`;
      const comparePrefix = isWin32 ? prefix.toLowerCase() : prefix;
      const col = 'relative_path';
      const conditions: string[] = [];
      const params: (string | number)[] = [];
      if (isWin32) {
        // Compute prefix length in SQLite code points via length(?) instead of JS UTF-16 length.
        conditions.push(`lower(substr(${col},1,length(?)))=lower(?)`);
        params.push(prefix, prefix);
        const nonAsciiLike = buildWindowsNonAsciiLikePattern(prefix);
        if (nonAsciiLike) {
          conditions.push(`lower(${col}) LIKE lower(?) ESCAPE '!'`);
          params.push(nonAsciiLike);
        }
        conditions.push(
          `instr(${col},char(92))>0`,
          `instr(${col},'./')>0`,
          `instr(${col},'//')>0`,
          `${col} GLOB '/*'`,
          `${col} GLOB '?:*'`,
          `instr(${col},'K')>0`,
          `instr(${col},'İ')>0`,
        );
      } else {
        conditions.push(`substr(${col},1,length(?))=?`);
        params.push(prefix, prefix);
        conditions.push(
          `instr(${col},'./')>0`,
          `instr(${col},'//')>0`,
          `${col} GLOB '/*'`,
        );
      }
      // Step 1: Query only indexed columns (id, relative_path) from images so SQLite uses
      // covering index sqlite_autoindex_images_1 instead of scanning heap rows + probing folders.
      const sql = `SELECT id, relative_path
         FROM images
         WHERE ${conditions.join(' OR ')}`;
      const candidates = db
        .prepare(sql)
        .iterate(...params) as unknown as Iterable<Row>;
      for (const row of candidates) {
        const candidate = resolveCandidateRelativePath(
          resolvedRoot,
          String(row.relative_path ?? ''),
          isWin32,
        );
        if (!candidate) continue;
        const comparable = isWin32 ? candidate.toLowerCase() : candidate;
        if (comparable.startsWith(comparePrefix)) {
          candidateRowsById.set(Number(row.id), row);
        }
      }
    }
    // Step 2: When filtering by volume, probe folders ONLY for the small matched candidate ID set.
    let pathImages: Row[];
    if (filterByVolume && candidateRowsById.size > 0) {
      const matchedIds = new Set<number>();
      const allIds = [...candidateRowsById.keys()];
      const chunkSize = 500;
      for (let offset = 0; offset < allIds.length; offset += chunkSize) {
        const chunk = allIds.slice(offset, offset + chunkSize);
        const placeholders = chunk.map(() => '?').join(',');
        const volumeRows = db
          .prepare(
            `SELECT i.id
             FROM images i
             LEFT JOIN folders f ON f.id = i.folder_id
             WHERE i.id IN (${placeholders}) AND COALESCE(f.volume_id, ?) = ?`
          )
          .all(...chunk, PRIMARY_VOLUME_ID, volumeId) as Array<{ id: number }>;
        for (const row of volumeRows) {
          matchedIds.add(Number(row.id));
        }
      }
      pathImages = [...candidateRowsById.entries()]
        .filter(([id]) => matchedIds.has(id))
        .map(([, row]) => row);
    } else {
      pathImages = [...candidateRowsById.values()];
    }
    return {
      sources: this.rows(
        'SELECT id,work_id,is_active FROM archive_catalog_source_works WHERE work_id=? ORDER BY id',
        workId,
      ),
      downloads: this.rows(
        'SELECT t.* FROM archive_catalog_download_tasks t JOIN archive_catalog_source_works s ON s.id=t.source_work_id WHERE s.work_id=? ORDER BY t.id',
        workId,
      ),
      ingest: this.rows(
        'SELECT j.* FROM local_ingest_jobs j LEFT JOIN archive_catalog_source_works s ON s.id=j.source_work_id WHERE s.work_id=? OR j.creator_id=? ORDER BY j.id',
        workId,
        creatorId,
      ),
      admissions: this.rows(
        'SELECT * FROM archive_local_admission_items WHERE work_id=? ORDER BY plan_id,item_key',
        workId,
      ),
      locals: locals.filter((l) =>
        ownPaths.some(
          (p) =>
            within(p, key(l.absolute_path)) || within(key(l.absolute_path), p),
        ),
      ),
      postItems: this.rows(
        `SELECT * FROM post_items WHERE image_id IN (${ownedIds}) ORDER BY post_id,position`,
        workId,
        workId,
      ),
      derivativeRefs: this.rows(
        `WITH owned AS (SELECT thumbnail_path,preview_path FROM images WHERE id IN (${ownedIds}))
        SELECT id,thumbnail_path,preview_path FROM images WHERE thumbnail_path IN (SELECT thumbnail_path FROM owned) OR preview_path IN (SELECT preview_path FROM owned) ORDER BY id`,
        workId,
        workId,
      ),
      pathImages: pathImages.sort((a, b) => a.id - b.id),
    };
  }
  private async fileEntry(
    target: RemovalFileTarget,
    volumeRoot = appConfig.galleryRoot
  ): Promise<FileEntry> {
    const root =
      target.root === 'gallery'
        ? volumeRoot
        : target.root === 'thumbnails'
          ? appConfig.thumbnailsDir
          : appConfig.previewsDir;
    const absolute = path.resolve(root, target.relativePath);
    if (
      !within(root, absolute) ||
      key(root) === key(absolute) ||
      path.isAbsolute(target.relativePath)
    )
      fail('文件路径超出允许的存储目录。');
    let cursor = path.resolve(root);
    for (const part of path.relative(root, absolute).split(path.sep)) {
      cursor = path.join(cursor, part);
      const stat = await fs.lstat(cursor, { bigint: true }).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!stat) return { ...target, size: 0, identity: '', present: false };
      if (stat.isSymbolicLink()) fail('删除路径包含符号链接，需先人工核对。');
      if (cursor === absolute) {
        if (!stat.isFile()) fail('文件清单包含非普通文件。');
        return {
          ...target,
          size: Number(stat.size),
          identity: [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':'),
          present: true,
        };
      }
      if (!stat.isDirectory()) fail('文件父路径不是目录。');
    }
    return fail('无法核对文件路径。');
  }
  private async collectDirectory(
    absolute: string,
    volumeRoot = appConfig.galleryRoot
  ): Promise<RemovalFileTarget[]> {
    const root = path.resolve(volumeRoot);
    if (!within(root, absolute) || key(root) === key(absolute))
      fail('本地副本不在当前图库根目录内，不能自动删除。');
    const segments = path.relative(root, absolute).split(path.sep);
    if (segments.length < 2) fail('副本路径不能是图库根或博主目录。');
    let cursor = root;
    for (const part of segments) {
      cursor = path.join(cursor, part);
      const stat = await fs.lstat(cursor).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!stat) return [];
      if (!stat.isDirectory() || stat.isSymbolicLink())
        fail('本地副本路径不是可核对的普通目录。');
    }
    const result: RemovalFileTarget[] = [];
    const walk = async (directory: string) => {
      const entries = (
        await fs.readdir(directory, { withFileTypes: true })
      ).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const candidate = path.join(directory, entry.name);
        if (entry.isSymbolicLink())
          fail('图集中存在符号链接，永久删除已阻断。');
        if (entry.isDirectory()) await walk(candidate);
        else if (entry.isFile())
          result.push({
            root: 'gallery',
            relativePath: normalized(path.relative(root, candidate)),
          });
        else fail('图集中存在非普通文件，删除已阻断。');
        if (result.length > 100000) fail('单次文件数量超过安全上限。');
      }
    };
    await walk(absolute);
    return result;
  }
  private loadInitialTrashSnapshotFiles(removal: Row | undefined): FileEntry[] | null {
    if (!removal || removal.state !== 'trashed') return null;
    const extractFiles = (raw: unknown): FileEntry[] | null => {
      if (typeof raw !== 'string' || !raw.trim()) return null;
      try {
        const parsed = JSON.parse(raw) as {
          files?: unknown;
          snapshot?: { files?: unknown };
        };
        const candidate = Array.isArray(parsed?.files)
          ? parsed.files
          : Array.isArray(parsed?.snapshot?.files)
            ? parsed.snapshot.files
            : null;
        if (!candidate) return null;
        const valid = candidate.filter(
          (entry): entry is FileEntry =>
            Boolean(entry) &&
            typeof entry === 'object' &&
            typeof (entry as FileEntry).root === 'string' &&
            typeof (entry as FileEntry).relativePath === 'string' &&
            typeof (entry as FileEntry).present === 'boolean' &&
            typeof (entry as FileEntry).identity === 'string',
        );
        if (candidate.length > 0 && valid.length === 0) return null;
        return valid;
      } catch {
        return null;
      }
    };
    // Primary baseline: work_removals.snapshot_json captured when the Work entered trash.
    const fromRemoval = extractFiles(removal.snapshot_json);
    if (fromRemoval) return fromRemoval;
    // Fallback baseline: the trash operation's payload_json in removal_operations.
    if (typeof removal.operation_id === 'string' && removal.operation_id.length > 0) {
      const trashOperation = this.database()
        .prepare(
          "SELECT payload_json FROM removal_operations WHERE operation_id=? AND kind='work' AND mode='trash'",
        )
        .get(removal.operation_id) as { payload_json?: string } | undefined;
      const fromOperation = extractFiles(trashOperation?.payload_json);
      if (fromOperation) return fromOperation;
    }
    return null;
  }

  private computePermanentPreviewSnapshotDrift(
    removal: Row | undefined,
    currentFiles: ReadonlyArray<FileEntry>,
  ): { snapshotDrift: WorkRemovalSnapshotDrift; warnings: string[] } {
    const baselineFiles = this.loadInitialTrashSnapshotFiles(removal);
    if (!baselineFiles) {
      return {
        snapshotDrift: {
          hasChanges: false,
          baselineAvailable: false,
          addedFiles: [],
          missingFiles: [],
          modifiedFiles: [],
        },
        warnings: [],
      };
    }

    const toPathKey = (relativePath: string) =>
      process.platform === 'win32'
        ? normalized(relativePath).toLowerCase()
        : normalized(relativePath);

    // Compare ONLY gallery originals and attachments; regeneratable thumbnails/previews are excluded.
    const baselineGallery = new Map<string, FileEntry>();
    for (const file of baselineFiles) {
      if (file.root !== 'gallery') continue;
      baselineGallery.set(toPathKey(file.relativePath), file);
    }

    const currentGallery = new Map<string, FileEntry>();
    for (const file of currentFiles) {
      if (file.root !== 'gallery') continue;
      currentGallery.set(toPathKey(file.relativePath), file);
    }

    const addedFiles: WorkRemovalSnapshotDriftFile[] = [];
    const missingFiles: WorkRemovalSnapshotDriftFile[] = [];
    const modifiedFiles: WorkRemovalSnapshotDriftFile[] = [];

    for (const [pathKey, current] of currentGallery.entries()) {
      const baseline = baselineGallery.get(pathKey);
      if (current.present && (!baseline || !baseline.present)) {
        addedFiles.push({
          relativePath: normalized(current.relativePath),
          size: current.size,
          currentSize: current.size,
          currentIdentity: current.identity,
        });
      } else if (current.present && baseline?.present && current.identity !== baseline.identity) {
        modifiedFiles.push({
          relativePath: normalized(current.relativePath),
          previousSize: baseline.size,
          currentSize: current.size,
          previousIdentity: baseline.identity,
          currentIdentity: current.identity,
        });
      }
    }

    for (const [pathKey, baseline] of baselineGallery.entries()) {
      if (!baseline.present) continue;
      const current = currentGallery.get(pathKey);
      if (!current || !current.present) {
        missingFiles.push({
          relativePath: normalized(baseline.relativePath),
          size: baseline.size,
          previousSize: baseline.size,
          previousIdentity: baseline.identity,
        });
      }
    }

    addedFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    missingFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    modifiedFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

    const hasChanges =
      addedFiles.length > 0 || missingFiles.length > 0 || modifiedFiles.length > 0;
    const warnings: string[] = [];
    if (hasChanges) {
      const summaryParts: string[] = [];
      if (addedFiles.length > 0) summaryParts.push(`新增 ${addedFiles.length} 个文件`);
      if (missingFiles.length > 0) summaryParts.push(`缺失 ${missingFiles.length} 个文件`);
      if (modifiedFiles.length > 0) summaryParts.push(`变更 ${modifiedFiles.length} 个文件`);
      const changedPaths = [
        ...addedFiles.map((item) => item.relativePath),
        ...missingFiles.map((item) => item.relativePath),
        ...modifiedFiles.map((item) => item.relativePath),
      ];
      const sampleLimit = 5;
      const sampleText = changedPaths.slice(0, sampleLimit).join('、');
      const moreText =
        changedPaths.length > sampleLimit ? ` 等 ${changedPaths.length} 项` : '';
      warnings.push(
        `移入回收站后副本目录内原件或附件发生变化（${summaryParts.join('，')}）：${sampleText}${moreText}。永久删除将按当前预览清单处置实时文件，请核对后再确认。`,
      );
    }

    return {
      snapshotDrift: {
        hasChanges,
        baselineAvailable: true,
        addedFiles,
        missingFiles,
        modifiedFiles,
      },
      warnings,
    };
  }

  private async inspect(workId: number, mode: WorkRemovalMode) {
    const db = this.database();
    const work = db
      .prepare('SELECT * FROM archive_catalog_works WHERE id=?')
      .get(workId) as Row | undefined;
    if (!work)
      throw new WorkRemovalError(404, 'WORK_NOT_FOUND', '作品不存在。');
    const targetVolumeId = this.resolveWorkVolumeId(workId, Number(work.creator_id));
    const volumeContext = this.checkOnline(targetVolumeId);
    const volumeRoot = volumeContext.volumeRoot;
    const removal = db
      .prepare('SELECT * FROM work_removals WHERE work_id=?')
      .get(workId) as Row | undefined;
    const blockers: string[] = [];
    if (
      this.rows(
        "SELECT operation_id FROM removal_operations WHERE kind='work' AND target_id=? AND state IN ('executing','committed','cleanup_pending','recovery_pending')",
        workId,
      ).length
    )
      blockers.push('作品存在尚未完成的文件清理或恢复操作，请先完成该操作。');
    if (mode === 'trash' && removal)
      blockers.push('作品已在回收站或已永久删除。');
    if (mode !== 'trash' && removal?.state !== 'trashed')
      blockers.push('只能从回收站恢复或永久删除作品。');
    if (
      this.rows(
        `SELECT t.id FROM archive_catalog_download_tasks t JOIN archive_catalog_source_works s ON s.id=t.source_work_id
      WHERE s.work_id=? AND t.status IN ('claimed','downloading','staged')`,
        workId,
      ).length
    )
      blockers.push('相关下载任务仍在执行。');
    if (
      this.rows(
        `SELECT j.id FROM local_ingest_jobs j LEFT JOIN archive_catalog_source_works s ON s.id=j.source_work_id
      WHERE (s.work_id=? OR (j.creator_id=? AND j.source_work_id IS NULL)) AND j.status IN ('running','reconciling','awaiting_review')`,
        workId,
        work.creator_id,
      ).length
    )
      blockers.push('相关入库任务或待处理恢复仍在执行。');
    if (
      this.rows(
        `SELECT i.item_key FROM archive_local_admission_items i WHERE i.work_id=? AND i.state NOT IN ('completed','indexed','failed')`,
        workId,
      ).length
    )
      blockers.push('作品仍关联尚未完成的入库计划。');
    const locals = this.rows(
      `SELECT l.*,f.root_path,f.creator_id owner_creator_id FROM archive_catalog_local_works l
      JOIN archive_catalog_local_creator_folders f ON f.id=l.local_creator_folder_id WHERE l.work_id=? ORDER BY l.id`,
      workId,
    );
    const posts = this.rows(
      'SELECT p.* FROM posts p JOIN archive_catalog_local_works l ON l.post_id=p.id WHERE l.work_id=? ORDER BY p.id',
      workId,
    );
    const images = this.rows(
      `SELECT DISTINCT i.* FROM images i WHERE i.id IN (
      SELECT pi.image_id FROM post_items pi JOIN archive_catalog_local_works l ON l.post_id=pi.post_id WHERE l.work_id=?
      UNION SELECT m.image_id FROM media_trash_entries m JOIN archive_catalog_local_works l ON l.post_id=m.post_id WHERE l.work_id=?) ORDER BY i.id`,
      workId,
      workId,
    );
    const mediaTrash = this.rows(
      `SELECT m.* FROM media_trash_entries m JOIN archive_catalog_local_works l ON l.post_id=m.post_id WHERE l.work_id=? ORDER BY m.image_id`,
      workId,
    );
    const fulfillments = this.rows(
      'SELECT * FROM archive_catalog_local_fulfillments WHERE work_id=? ORDER BY id',
      workId,
    );
    const candidates: RemovalFileTarget[] = [];
    const copies: Row[] = [];
    const allLocalPaths = this.rows(
      'SELECT id,work_id,absolute_path FROM archive_catalog_local_works',
    );
    for (const local of locals) {
      try {
        if (local.owner_creator_id !== work.creator_id)
          fail('本地副本的博主归属存在冲突。');
        const absolute = path.resolve(local.absolute_path);
        if (key(local.root_path) !== key(volumeRoot))
          fail('本地副本属于另一个图库根目录。');
        if (
          allLocalPaths.some(
            (other) =>
              other.id !== local.id &&
              (within(key(absolute), key(other.absolute_path)) ||
                within(key(other.absolute_path), key(absolute))),
          )
        )
          fail('副本目录与其他已登记副本重叠。');
        const post = posts.find((p) => p.id === local.post_id);
        if (
          local.post_id === null &&
          this.rows(
            `SELECT p.id FROM posts p JOIN folders f ON f.id = p.folder_id
             WHERE p.source_path=? AND COALESCE(f.volume_id, ${PRIMARY_VOLUME_ID})=?`,
            normalized(path.relative(volumeRoot, absolute)),
            targetVolumeId,
          ).length
        )
          fail('旧展示记录尚未关联本地副本，请先修复身份关联后再移除。');
        if (
          post &&
          key(path.join(volumeRoot, post.source_path)) !==
            key(absolute)
        )
          fail('展示记录与副本目录不一致。');
        const files = await this.collectDirectory(absolute, volumeRoot);
        candidates.push(...files);
        copies.push({
          id: local.id,
          directoryName: local.folder_name,
          path: normalized(path.relative(volumeRoot, absolute)),
          postId: local.post_id,
          imageCount: local.image_count,
          videoCount: local.video_count,
          fileCount: files.length,
          bytes: 0,
        });
      } catch (error) {
        blockers.push(`${local.folder_name}: ${(error as Error).message}`);
      }
    }
    const postIds = new Set(posts.map((p) => p.id));
    for (const image of images) {
      if (
        this.rows(
          'SELECT post_id FROM post_items WHERE image_id=?',
          image.id,
        ).some((r) => !postIds.has(r.post_id))
      )
        blockers.push(`媒体 ${image.filename} 仍被其他图集引用。`);
      if (
        !locals.some((l) =>
          within(
            key(l.absolute_path),
            key(path.join(volumeRoot, image.relative_path)),
          ),
        )
      )
        blockers.push(`媒体 ${image.filename} 不属于确认的副本目录。`);
      for (const [root, relativePath] of [
        ['gallery', image.relative_path],
        ['thumbnails', image.thumbnail_path],
        ['previews', image.preview_path],
      ] as const) {
        if (relativePath) candidates.push({ root, relativePath });
      }
      for (const field of ['thumbnail_path', 'preview_path']) {
        if (
          image[field] &&
          this.rows(
            `SELECT id FROM images WHERE ${field}=? AND id<>?`,
            image[field],
            image.id,
          ).some((r) => !images.some((i) => i.id === r.id))
        )
          blockers.push(`媒体 ${image.filename} 的派生文件仍被其他媒体引用。`);
      }
    }
    const files: FileEntry[] = [];
    const unique = new Map(
      candidates.map((t) => [
        `${t.root}:${process.platform === 'win32' ? t.relativePath.toLowerCase() : t.relativePath}`,
        t,
      ]),
    );
    for (const candidate of [...unique.values()].sort((a, b) =>
      `${a.root}:${a.relativePath}`.localeCompare(
        `${b.root}:${b.relativePath}`,
      ),
    )) {
      try {
        files.push(await this.fileEntry(candidate, volumeRoot));
      } catch (error) {
        blockers.push((error as Error).message);
      }
    }
    for (const copy of copies)
      copy.bytes = files
        .filter(
          (f) =>
            f.root === 'gallery' &&
            (f.relativePath === copy.path ||
              f.relativePath.startsWith(`${copy.path}/`)),
        )
        .reduce((n, f) => n + f.size, 0);
    if (mode === 'restore' && removal) {
      const original = JSON.parse(removal.snapshot_json) as Snapshot;
      for (const file of original.files.filter(
        (f) => f.root === 'gallery' && f.present,
      )) {
        const current = files.find(
          (f) => f.root === file.root && f.relativePath === file.relativePath,
        );
        if (!current || current.identity !== file.identity)
          blockers.push(`原文件缺失或已变化：${file.relativePath}`);
      }
    }
    const references = this.references(workId, work.creator_id, volumeRoot, targetVolumeId);
    if (
      references.pathImages.some(
        (i: Row) => !images.some((owned) => owned.id === i.id),
      )
    )
      blockers.push('副本目录内存在未归属于该作品的媒体记录，需先核对归属。');
    const drift =
      mode === 'permanent' && removal?.state === 'trashed'
        ? this.computePermanentPreviewSnapshotDrift(removal, files)
        : undefined;
    const requiresExpandedScopeConfirmation = Boolean(
      mode === 'permanent' &&
        drift &&
        (drift.snapshotDrift.addedFiles.length > 0 ||
          drift.snapshotDrift.modifiedFiles.length > 0),
    );
    const snapshot: Snapshot = {
      work,
      locals,
      posts,
      images,
      fulfillments,
      files,
      mediaTrash,
      references,
    };
    return {
      snapshot,
      volumeId: volumeContext.volumeId,
      volumeUuid: volumeContext.volumeUuid,
      volumeRoot,
      blockers: [...new Set(blockers)],
      warnings: drift?.warnings ?? [],
      snapshotDrift: drift?.snapshotDrift,
      requiresExpandedScopeConfirmation,
      copies,
      fingerprint: hash({
        snapshot,
        removal,
        mode,
        blockers,
        requiresExpandedScopeConfirmation,
      }),
    };
  }
  async preview(
    workId: number,
    mode: WorkRemovalMode,
    revision?: string,
    revisionScope: 'all' | 'creator' = 'creator',
  ) {
    const targetVolumeId = this.resolveWorkVolumeId(workId);
    this.checkOnline(targetVolumeId);
    return this.locked(async () => {
      // Run any deferred 2PC deletion recovery on a hot-replugged / RO->RW volume before inspecting,
      // so interrupted 'executing' operations do not stay trapped behind preview blockers.
      // Never swallow volume-level recovery failures into canExecute: true.
      let deferredRecoveryBlocker: string | null = null;
      if (typeof this.files.ensureDeferredRecoveryForVolumeWhileLocked === 'function') {
        try {
          await this.files.ensureDeferredRecoveryForVolumeWhileLocked(targetVolumeId, {
            allowKnownScopedPendingWorkResiduals: true
          });
        } catch (error) {
          if (
            error instanceof SimulatedDeletionInterruptionError ||
            error instanceof VolumeAvailabilityError ||
            error instanceof ServiceShuttingDownError
          ) {
            throw error;
          }
          const detail = error instanceof Error && error.message.trim() ? error.message.trim() : String(error);
          deferredRecoveryBlocker = `当前存储卷存在未决的永久删除恢复阻塞，需先完成恢复后再执行移除：${detail}`;
        }
      }
      if (revision && mode === 'trash') {
        const creatorId = this.database()
          .prepare('SELECT creator_id FROM archive_catalog_works WHERE id=?')
          .get(workId)?.creator_id;
        if (typeof creatorId === 'number')
          new ResourceCatalogService().detail(
            creatorId,
            workId,
            revision,
            revisionScope,
          );
      }
      const inspected = await this.inspect(workId, mode);
      if (deferredRecoveryBlocker && !inspected.blockers.includes(deferredRecoveryBlocker)) {
        inspected.blockers.push(deferredRecoveryBlocker);
        inspected.fingerprint = hash({
          snapshot: inspected.snapshot,
          removal: this.database()
            .prepare('SELECT * FROM work_removals WHERE work_id=?')
            .get(workId),
          mode,
          blockers: inspected.blockers,
          requiresExpandedScopeConfirmation: inspected.requiresExpandedScopeConfirmation,
        });
      }
      const previewToken = randomUUID();
      const now = new Date().toISOString();
      const plan: Plan = {
        workId,
        mode,
        fingerprint: inspected.fingerprint,
        expiresAt: Date.now() + 15 * 60 * 1000,
        volumeId: inspected.volumeId,
        volumeUuid: inspected.volumeUuid,
        requiresExpandedScopeConfirmation:
          inspected.requiresExpandedScopeConfirmation,
        snapshot: inspected.snapshot,
      };
      const db = this.database();
      if (tableHasColumn(db, 'removal_operations', 'volume_id')) {
        db.prepare(
          `INSERT INTO removal_operations(operation_id,kind,target_id,mode,state,volume_id,volume_uuid,payload_json,created_at,updated_at) VALUES(?,'work',?,?,'previewed',?,?,?,?,?)`,
        ).run(
          previewToken,
          workId,
          mode,
          inspected.volumeId,
          inspected.volumeUuid,
          JSON.stringify(plan),
          now,
          now,
        );
      } else {
        db.prepare(
          `INSERT INTO removal_operations(operation_id,kind,target_id,mode,state,payload_json,created_at,updated_at) VALUES(?,'work',?,?,'previewed',?,?,?)`,
        ).run(previewToken, workId, mode, JSON.stringify(plan), now, now);
      }
      return {
        previewToken,
        mode,
        work: {
          id: workId,
          title: inspected.snapshot.work.display_title,
          creatorId: inspected.snapshot.work.creator_id,
        },
        localCopies: inspected.copies,
        fileCount: inspected.snapshot.files.filter(
          (f) => f.root === 'gallery' && f.present,
        ).length,
        totalBytes: inspected.snapshot.files
          .filter((f) => f.root === 'gallery')
          .reduce((n, f) => n + f.size, 0),
        relatedSources: inspected.snapshot.references.sources.length,
        relatedTasks: {
          downloads: inspected.snapshot.references.downloads.map((r: Row) => ({
            id: r.id,
            status: r.status,
          })),
          admissions: inspected.snapshot.references.admissions.map(
            (r: Row) => ({
              planId: r.plan_id,
              itemKey: r.item_key,
              state: r.state,
            }),
          ),
        },
        blockers: inspected.blockers,
        warnings: inspected.warnings,
        requiresExpandedScopeConfirmation:
          inspected.requiresExpandedScopeConfirmation,
        ...(inspected.snapshotDrift
          ? { snapshotDrift: inspected.snapshotDrift }
          : {}),
        canExecute: inspected.blockers.length === 0,
      };
    });
  }
  status(operationId: string) {
    const row = this.database()
      .prepare(
        "SELECT * FROM removal_operations WHERE operation_id=? AND kind='work'",
      )
      .get(operationId) as Row | undefined;
    if (!row)
      throw new WorkRemovalError(404, 'REMOVAL_NOT_FOUND', '操作不存在。');
    return {
      operationId,
      workId: row.target_id,
      mode: row.mode,
      state: row.state,
      filesRemoved: row.mode === 'permanent' && (row.state === 'completed' ||
        hasVerifiedWorkMediaCleanup(row as Parameters<typeof hasVerifiedWorkMediaCleanup>[0])),
      cleanupPending: ['committed', 'cleanup_pending'].includes(row.state),
      recoveryPending: ['executing', 'recovery_pending'].includes(row.state),
      message: row.error ?? null,
    };
  }
  async retry(operationId: string) {
    const opVolumeId = this.resolveOperationVolumeId(operationId);
    this.checkOnline(opVolumeId);
    return this.locked(async () => {
      // Re-verify volume availability/writability inside lock to avoid TOCTOU.
      this.checkOnline(this.resolveOperationVolumeId(operationId));
      const operation = this.status(operationId);
      if (operation.state === 'completed') return operation;
      if (
        !['executing', 'committed', 'cleanup_pending', 'recovery_pending'].includes(
          operation.state,
        )
      )
        fail('此操作没有待重试的清理或恢复。');
      try {
        await this.files.recoverPendingDeletionsWhileLocked(operationId);
      } catch (error) {
        if (error instanceof SimulatedDeletionInterruptionError) throw error;
        this.database()
          .prepare(
            'UPDATE removal_operations SET error=?,updated_at=? WHERE operation_id=?',
          )
          .run(String(error), new Date().toISOString(), operationId);
      }
      return this.status(operationId);
    });
  }
  async execute(
    workId: number,
    previewToken: string,
    options?: { confirmExpandedScope?: boolean },
  ) {
    const targetVolumeId = this.resolveWorkVolumeId(workId);
    this.checkOnline(targetVolumeId);
    return this.locked(async () => {
      const db = this.database();
      const row = db
        .prepare(
          "SELECT * FROM removal_operations WHERE operation_id=? AND target_id=? AND kind='work'",
        )
        .get(previewToken, workId) as Row | undefined;
      if (!row) fail('确认计划不存在。');
      if (['completed', 'committed', 'cleanup_pending'].includes(row!.state))
        return this.status(previewToken);
      if (row!.state !== 'previewed') fail('计划状态不允许重放，请重新预览。');
      const plan = JSON.parse(row!.payload_json) as Plan;
      if (plan.expiresAt < Date.now()) fail('确认已过期，请重新预览。');
      const current = await this.inspect(workId, plan.mode);
      if (current.blockers.length) fail(current.blockers.join('；'));
      if (current.fingerprint !== plan.fingerprint)
        fail('作品、文件或引用已变化，请重新预览。');
      if (
        plan.mode === 'permanent' &&
        (plan.requiresExpandedScopeConfirmation === true ||
          current.requiresExpandedScopeConfirmation === true) &&
        options?.confirmExpandedScope !== true
      ) {
        throw new WorkRemovalError(
          409,
          'EXPANDED_SCOPE_CONFIRMATION_REQUIRED',
          '移入回收站后副本目录内存在新增或内容变更的原件/附件；必须先显式勾选确认一并永久删除，或移除无关文件后重新预览。',
        );
      }
      const volumeId = current.volumeId;
      const volumeRoot = current.volumeRoot;
      // HIGH-2a: Run any deferred 2PC deletion recovery on a hot-replugged volume before mutating.
      if (typeof this.files.ensureDeferredRecoveryForVolumeWhileLocked === 'function') {
        await this.files.ensureDeferredRecoveryForVolumeWhileLocked(volumeId, {
          allowKnownScopedPendingWorkResiduals: true
        });
      }
      const commit = () => this.commit(plan, previewToken, volumeId, volumeRoot);
      if (plan.mode === 'permanent') {
        db.prepare(
          "UPDATE removal_operations SET state='executing',updated_at=? WHERE operation_id=?",
        ).run(new Date().toISOString(), previewToken);
        try {
          await this.files.executeFileRemovalWhileLocked({
            operationId: previewToken,
            targetId: workId,
            targets: plan.snapshot.files,
            volumeId,
            commit,
            validateQuarantined: async () => {
              for (const local of plan.snapshot.locals)
                if (
                  (
                    await this.collectDirectory(
                      path.resolve(local.absolute_path),
                      volumeRoot,
                    )
                  ).length
                )
                  fail('隔离期间图集出现新文件，已停止删除并恢复原文件。');
            },
          });
        } catch (error) {
          const journalExists = await fs
            .stat(
              path.join(
                volumeRoot,
                '.foldergram-delete-quarantine',
                'journals',
                `${previewToken}.json`,
              ),
            )
            .then(
              () => true,
              () => false,
            );
          db.prepare(
            "UPDATE removal_operations SET state=?,error=?,updated_at=? WHERE operation_id=? AND state='executing'",
          ).run(
            journalExists ? 'recovery_pending' : 'failed',
            String(error),
            new Date().toISOString(),
            previewToken,
          );
          throw error;
        }
      } else commit();
      return this.status(previewToken);
    });
  }
  private commit(
    plan: Plan,
    operationId: string,
    volumeId = PRIMARY_VOLUME_ID,
    volumeRoot = appConfig.galleryRoot
  ) {
    const db = this.database();
    const now = new Date().toISOString();
    const s = plan.snapshot;
    db.exec('BEGIN IMMEDIATE');
    try {
      // Metadata writers may run while filesystem operations await I/O. Compare
      // the exact owned rows again inside the same write transaction.
      const currentWork = db
        .prepare('SELECT * FROM archive_catalog_works WHERE id=?')
        .get(plan.workId);
      const currentLocals = this.rows(
        `SELECT l.*,f.root_path,f.creator_id owner_creator_id FROM archive_catalog_local_works l JOIN archive_catalog_local_creator_folders f ON f.id=l.local_creator_folder_id WHERE l.work_id=? ORDER BY l.id`,
        plan.workId,
      );
      const currentPosts = this.rows(
        'SELECT p.* FROM posts p JOIN archive_catalog_local_works l ON l.post_id=p.id WHERE l.work_id=? ORDER BY p.id',
        plan.workId,
      );
      const currentImages = this.rows(
        `SELECT DISTINCT i.* FROM images i WHERE i.id IN (
        SELECT pi.image_id FROM post_items pi JOIN archive_catalog_local_works l ON l.post_id=pi.post_id WHERE l.work_id=?
        UNION SELECT m.image_id FROM media_trash_entries m JOIN archive_catalog_local_works l ON l.post_id=m.post_id WHERE l.work_id=?) ORDER BY i.id`,
        plan.workId,
        plan.workId,
      );
      if (
        hash([
          currentWork,
          currentLocals,
          currentPosts,
          currentImages,
          this.rows(
            'SELECT * FROM archive_catalog_local_fulfillments WHERE work_id=? ORDER BY id',
            plan.workId,
          ),
        ]) !== hash([s.work, s.locals, s.posts, s.images, s.fulfillments])
      )
        fail('文件处置期间作品或引用发生变化，已阻止提交。');
      if (
        hash(this.references(plan.workId, s.work.creator_id, volumeRoot, volumeId)) !==
        hash(s.references)
      )
        fail('文件处置期间共享引用或任务发生变化，已阻止提交。');
      if (plan.mode === 'trash') {
        db.prepare(
          'INSERT INTO work_removals(work_id,state,operation_id,snapshot_json,created_at) VALUES(?,?,?,?,?)',
        ).run(plan.workId, 'trashed', operationId, JSON.stringify(s), now);
        const hasPathVolumeCol = tableHasColumn(db, 'work_removal_paths', 'volume_id');
        for (const local of s.locals) {
          const relativePath = normalized(
            path.relative(volumeRoot, local.absolute_path),
          );
          if (hasPathVolumeCol) {
            db.prepare(
              'INSERT INTO work_removal_paths(work_id,local_work_id,absolute_path,relative_path,volume_id) VALUES(?,?,?,?,?)',
            ).run(
              plan.workId,
              local.id,
              local.absolute_path,
              relativePath,
              volumeId,
            );
          } else {
            db.prepare(
              'INSERT INTO work_removal_paths(work_id,local_work_id,absolute_path,relative_path) VALUES(?,?,?,?)',
            ).run(
              plan.workId,
              local.id,
              local.absolute_path,
              relativePath,
            );
          }
          db.prepare(
            'UPDATE archive_catalog_local_works SET is_active=0 WHERE id=?',
          ).run(local.id);
        }
        for (const post of s.posts)
          db.prepare(
            'UPDATE posts SET is_trashed=1,trashed_at=?,updated_at=? WHERE id=?',
          ).run(now, now, post.id);
        for (const image of s.images)
          db.prepare(
            'UPDATE images SET is_trashed=1,trashed_at=?,updated_at=? WHERE id=?',
          ).run(now, now, image.id);
        db.prepare(
          "UPDATE archive_catalog_local_fulfillments SET state='stale',revoked_reason='work_removed',revoked_at=? WHERE work_id=? AND state='active'",
        ).run(now, plan.workId);
      } else if (plan.mode === 'restore') {
        const removal = db
          .prepare('SELECT snapshot_json FROM work_removals WHERE work_id=?')
          .get(plan.workId)!;
        const old = JSON.parse(String(removal.snapshot_json)) as Snapshot;
        db.prepare('DELETE FROM work_removal_paths WHERE work_id=?').run(
          plan.workId,
        );
        db.prepare('DELETE FROM work_removals WHERE work_id=?').run(
          plan.workId,
        );
        for (const local of old.locals)
          db.prepare(
            'UPDATE archive_catalog_local_works SET is_active=? WHERE id=?',
          ).run(local.is_active, local.id);
        for (const post of old.posts)
          db.prepare(
            'UPDATE posts SET is_deleted=?,deleted_at=?,is_trashed=?,trashed_at=?,updated_at=? WHERE id=?',
          ).run(
            post.is_deleted,
            post.deleted_at,
            post.is_trashed,
            post.trashed_at,
            now,
            post.id,
          );
        for (const image of old.images)
          db.prepare(
            'UPDATE images SET is_deleted=?,deleted_at=?,is_trashed=?,trashed_at=?,updated_at=? WHERE id=?',
          ).run(
            image.is_deleted,
            image.deleted_at,
            image.is_trashed,
            image.trashed_at,
            now,
            image.id,
          );
        for (const f of old.fulfillments)
          if (f.state === 'active')
            db.prepare(
              "UPDATE archive_catalog_local_fulfillments SET state='active',revoked_at=?,revoked_reason=? WHERE id=? AND state='stale' AND revoked_reason='work_removed'",
            ).run(f.revoked_at, f.revoked_reason, f.id);
      } else {
        for (const local of s.locals)
          db.prepare(
            'UPDATE archive_catalog_local_works SET post_id=NULL,is_active=0 WHERE id=?',
          ).run(local.id);
        for (const image of s.images) {
          db.prepare(
            "UPDATE folders SET avatar_image_id=NULL,avatar_source='auto',updated_at=? WHERE avatar_image_id=?",
          ).run(now, image.id);
          db.prepare('DELETE FROM media_trash_entries WHERE image_id=?').run(
            image.id,
          );
        }
        for (const post of s.posts) {
          db.prepare('DELETE FROM likes WHERE post_id=?').run(post.id);
          db.prepare('DELETE FROM collection_items WHERE post_id=?').run(
            post.id,
          );
          db.prepare('DELETE FROM post_items WHERE post_id=?').run(post.id);
          db.prepare('DELETE FROM posts WHERE id=?').run(post.id);
        }
        for (const image of s.images)
          db.prepare('DELETE FROM images WHERE id=?').run(image.id);
        db.prepare(
          "UPDATE work_removals SET state='deleted',operation_id=? WHERE work_id=?",
        ).run(operationId, plan.workId);
      }
      db.prepare(
        'INSERT INTO archive_catalog_work_decisions(decision_key,kind,work_id,reason,payload_json) VALUES(?,?,?,?,?)',
      ).run(
        operationId,
        `work_${plan.mode}`,
        plan.workId,
        'User confirmed whole Work removal operation',
        JSON.stringify({
          operationId,
          mode: plan.mode,
          localWorkIds: s.locals.map((l) => l.id),
        }),
      );
      db.prepare(
        'UPDATE removal_operations SET state=?,updated_at=? WHERE operation_id=?',
      ).run(
        plan.mode === 'permanent' ? 'committed' : 'completed',
        now,
        operationId,
      );
      db.exec('COMMIT');
      invalidateGalleryStatisticsCache();
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}
