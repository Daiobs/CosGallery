import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import {
  LIBRARY_IDENTITY_SETTING_KEY,
  LOCAL_INGEST_SETTINGS_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { databaseManager } from '../db/database.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  computeCanonicalRootKey,
  normalizeVolumeRootPath,
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID
} from '../db/storage-volume-bootstrap.js';
import type { StorageVolumeRecord, VolumeAccessMode } from '../types/models.js';
import { sanitizeHostPathsInMessage } from '../utils/path-sanitization.js';
import { defaultLocalIngestSettings } from './local-ingest-settings-service.js';
import {
  detectCrossVolumeCreatorConflicts,
  detectCrossVolumeCreatorConflictsAsync,
  type CrossVolumeCreatorConflictEntry,
  type CrossVolumeEnumerationFailure
} from './cross-volume-conflict-service.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import {
  areGalleryRootsEquivalent,
  buildLibraryIdentityRecord,
  libraryIdentityService,
  LibraryIdentityWriteError,
  readLibraryIdentityFile,
  writeLibraryIdentityFile,
  type WriteLibraryIdentityFileResult
} from './library-identity-service.js';
import { maintenanceOperationLock } from './maintenance-operation-lock.js';
import { shutdownCoordinator } from './shutdown-coordinator.js';
import { storageService } from './storage-service.js';
import {
  volumeRegistryService,
  type VolumeRegistrySummary,
  type VolumeRuntimeInfo
} from './volume-registry-service.js';
import { buildSimulatedTopologyV2 } from './volume-rebind-core.js';

export const SECONDARY_VOLUME_WEB_INGEST_DISABLED_HINT =
  '当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）';

export type VolumeManagementErrorCode =
  | 'INVALID_INPUT'
  | 'VOLUME_NOT_FOUND'
  | 'VOLUME_SLUG_CONFLICT'
  | 'VOLUME_ROOT_CONFLICT'
  | 'STORAGE_TOPOLOGY_INVALID'
  | 'FOREIGN_LIBRARY_VOLUME_REJECTED'
  | 'CROSS_VOLUME_DUPLICATE_CREATOR'
  | 'STAGING_CROSS_DEVICE'
  | 'PRIMARY_VOLUME_CANNOT_BE_DISABLED'
  | 'PRIMARY_VOLUME_CANNOT_BE_REMOVED'
  | 'INVALID_DEFAULT_INGEST_TARGET'
  | 'VOLUME_NOT_EMPTY'
  | 'VOLUME_DISABLED'
  | 'VOLUME_READ_ONLY'
  | 'IDENTITY_FILE_WRITE_FAILED'
  | 'DATABASE_NOT_PERSISTENT_WRITABLE';

export class VolumeManagementError extends Error {
  readonly status: 400 | 404 | 409 | 503;

  constructor(
    readonly code: VolumeManagementErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
    status?: 400 | 404 | 409 | 503
  ) {
    super(message);
    this.name = 'VolumeManagementError';
    this.status =
      status
      ?? (code === 'INVALID_INPUT'
        ? 400
        : code === 'VOLUME_NOT_FOUND'
          ? 404
          : code === 'DATABASE_NOT_PERSISTENT_WRITABLE'
            ? 503
            : 409);
  }
}

export interface AdminStorageVolumeView {
  id: number;
  volumeUuid: string;
  slug: string;
  displayName: string;
  driverKind: StorageVolumeRecord['driver_kind'];
  rootLabel: string;
  waitingRootConfigured: boolean;
  waitingRootLabel: string | null;
  processingRootConfigured: boolean;
  processingRootLabel: string | null;
  hasSuggestedNextRoot: boolean;
  suggestedNextRootLabel: string | null;
  isPrimary: boolean;
  isEnabled: boolean;
  isWritable: boolean;
  isDefaultIngestTarget: boolean;
  accessMode: VolumeAccessMode;
  sortOrder: number;
  state: VolumeRuntimeInfo['state'];
  online: boolean;
  offlinePreserved: boolean;
  blocked: boolean;
  identityState: VolumeRuntimeInfo['identityState'];
  identityFileStatus: VolumeRuntimeInfo['identityFileStatus'];
  anchorVersion: 1 | 2 | null;
  indexedFolderCount: number;
  indexedImageCount: number;
  pendingDeletionOpsCount: number;
  topologyIssueCount: number;
  topologyIssues: Array<{ code: string; message: string }>;
  sanitizedReason: string | null;
  lastVerifiedAt: string | null;
  lastSeenOnlineAt: string | null;
  lastOfflineDetectedAt: string | null;
  freeBytes: number | null;
  totalBytes: number | null;
  localAdmissionReady: boolean;
  stage3ArchiveReady: boolean;
  stagingConfigured: boolean;
  canDirectWebIngest: boolean;
  webIngestDisabledReason: string | null;
  stage3DisabledReason: string | null;
}

export interface AdminEnvGalleryRootDriftInfo {
  hasDrift: boolean;
  envDiffersFromDb: boolean;
  rebindRequired: boolean;
  primaryVolumeId: number;
  suggestedNextRootLabel: string | null;
  notice: string | null;
}

export interface AdminStorageVolumesOverview {
  volumes: AdminStorageVolumeView[];
  summary: VolumeRegistrySummary;
  backupStorage: {
    available: boolean;
    sanitizedReason: string | null;
  };
  envDrift: AdminEnvGalleryRootDriftInfo;
  crossVolumeConflicts: CrossVolumeCreatorConflictEntry[];
  rebindCandidates: CrossVolumeCreatorConflictEntry[];
  enumerationFailures: CrossVolumeEnumerationFailure[];
}

export type AdminIdentityFileSummary = Omit<WriteLibraryIdentityFileResult, 'filePath'>;

export interface CreateVolumeInput {
  displayName: string;
  slug?: string;
  rootPath: string;
  accessMode?: VolumeAccessMode;
  isWritable?: boolean;
  isDefaultIngestTarget?: boolean;
  waitingRootPath?: string | null;
  processingRootPath?: string | null;
  sortOrder?: number;
  writeIdentityFile?: boolean;
}

export interface UpdateVolumeInput {
  displayName?: string;
  isEnabled?: boolean;
  isWritable?: boolean;
  accessMode?: VolumeAccessMode;
  isDefaultIngestTarget?: boolean;
  waitingRootPath?: string | null;
  processingRootPath?: string | null;
  sortOrder?: number;
}

function assertWritableDb(database: DatabaseSync): void {
  try {
    const rows = database.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>;
    const main = rows.find((row) => row.name === 'main');
    const isFile = typeof main?.file === 'string' && main.file.trim().length > 0;
    if (!isFile || !storageService.isPersistentDatabaseWritable()) {
      throw new VolumeManagementError(
        'DATABASE_NOT_PERSISTENT_WRITABLE',
        '持久 SQLite 数据库当前不可写，无法变更存储卷配置。'
      );
    }
  } catch (error) {
    if (error instanceof VolumeManagementError) throw error;
    throw new VolumeManagementError(
      'DATABASE_NOT_PERSISTENT_WRITABLE',
      '持久 SQLite 数据库当前不可写，无法变更存储卷配置。'
    );
  }
}

function resolveEffectiveRoot(record: StorageVolumeRecord): string {
  if (record.is_primary === 1 && record.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER) {
    return normalizeVolumeRootPath(appConfig.galleryRoot);
  }
  return normalizeVolumeRootPath(record.root_path);
}

function sanitizeSlug(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return normalized || `vol-${randomUUID().slice(0, 8)}`;
}

function assertAbsoluteNonDiskRootPath(rawPath: string, label: string): string {
  const trimmed = rawPath.trim();
  const isWindowsStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed);
  const pathImpl = isWindowsStyle ? path.win32 : path.posix;
  if (!trimmed || !pathImpl.isAbsolute(trimmed)) {
    throw new VolumeManagementError('INVALID_INPUT', `${label}必须为有效的绝对路径。`);
  }
  const normalized = normalizeVolumeRootPath(trimmed);
  if (normalized === pathImpl.parse(normalized).root) {
    throw new VolumeManagementError(
      'STORAGE_TOPOLOGY_INVALID',
      `${label}不允许直接指向磁盘根目录，请指定具体子目录。`
    );
  }
  return normalized;
}

function checkDirectDirectoryIfPresent(targetPath: string, label: string, requireExists: boolean): fs.BigIntStats | null {
  try {
    const stat = fs.lstatSync(targetPath, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new VolumeManagementError(
        'STORAGE_TOPOLOGY_INVALID',
        `${label}不是有效的直接目录（不允许符号链接或 NTFS 联接点）。`
      );
    }
    fs.accessSync(targetPath, fs.constants.R_OK);
    return stat;
  } catch (error) {
    if (error instanceof VolumeManagementError) throw error;
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (!requireExists && code === 'ENOENT') {
      return null;
    }
    throw new VolumeManagementError(
      'INVALID_INPUT',
      `${label}不存在或无法读取${code ? `（${code}）` : ''}。`
    );
  }
}

export function checkSamePhysicalDevice(
  rootStat: fs.BigIntStats | null,
  stagingPath: string,
  label: string
): void {
  if (!rootStat) return;
  let stagingStat = checkDirectDirectoryIfPresent(stagingPath, label, false);
  if (!stagingStat) {
    // Walk up to nearest existing ancestor directory (including drive root Z:\ or POSIX /)
    // to validate physical device without mutating disk.
    const isWindowsStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]|^\\\\/.test(stagingPath);
    const pathImpl = isWindowsStyle ? path.win32 : path.posix;
    let cursor = pathImpl.dirname(stagingPath);
    for (;;) {
      try {
        const st = fs.lstatSync(cursor, { bigint: true });
        if (!st.isDirectory() || st.isSymbolicLink()) {
          throw new VolumeManagementError(
            'STORAGE_TOPOLOGY_INVALID',
            `${label}的上级目录不是有效的直接目录（不允许符号链接或 NTFS 联接点）。`
          );
        }
        stagingStat = st;
        break;
      } catch (error) {
        if (error instanceof VolumeManagementError) throw error;
        const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
        if (code !== 'ENOENT') {
          throw new VolumeManagementError(
            'INVALID_INPUT',
            `${label}的上级目录不可访问${code ? `（${code}）` : ''}。`
          );
        }
      }
      const parent = pathImpl.dirname(cursor);
      if (!parent || parent === cursor) {
        break;
      }
      cursor = parent;
    }
  }
  if (!stagingStat) {
    throw new VolumeManagementError(
      'INVALID_INPUT',
      `${label}所在磁盘或上级目录不存在，无法校验物理盘归属。`
    );
  }
  if (stagingStat.dev !== rootStat.dev) {
    throw new VolumeManagementError(
      'STAGING_CROSS_DEVICE',
      `${label}与目标存储卷不在同一物理磁盘分区上，无法保证零拷贝原子移动。`
    );
  }
}

const VOLUME_CAPACITY_CACHE_TTL_MS = 15_000;

interface CachedVolumeCapacity {
  freeBytes: number | null;
  totalBytes: number | null;
  expiresAt: number;
}

const volumeCapacityCache = new Map<string, CachedVolumeCapacity>();
let volumeCapacityCacheGeneration = 0;

function buildVolumeCapacityCacheKey(volumeId: number, effectiveRoot: string): string {
  return `${volumeId}|${computeCanonicalRootKey(effectiveRoot)}`;
}

function canProbeVolumeCapacity(info: VolumeRuntimeInfo): boolean {
  return info.online && !info.blocked && info.volume.is_enabled === 1 && info.state !== 'disabled';
}

function readCachedVolumeCapacity(volumeId: number, effectiveRoot: string): {
  hit: boolean;
  freeBytes: number | null;
  totalBytes: number | null;
} {
  const key = buildVolumeCapacityCacheKey(volumeId, effectiveRoot);
  const entry = volumeCapacityCache.get(key);
  if (!entry) {
    return { hit: false, freeBytes: null, totalBytes: null };
  }
  if (Date.now() >= entry.expiresAt) {
    volumeCapacityCache.delete(key);
    return { hit: false, freeBytes: null, totalBytes: null };
  }
  return { hit: true, freeBytes: entry.freeBytes, totalBytes: entry.totalBytes };
}

async function probeVolumeCapacityAsync(
  volumeId: number,
  effectiveRoot: string
): Promise<{ freeBytes: number | null; totalBytes: number | null }> {
  const cached = readCachedVolumeCapacity(volumeId, effectiveRoot);
  if (cached.hit) {
    return { freeBytes: cached.freeBytes, totalBytes: cached.totalBytes };
  }
  const generationBefore = volumeCapacityCacheGeneration;
  let freeBytes: number | null = null;
  let totalBytes: number | null = null;
  try {
    const stat = await fs.promises.statfs(effectiveRoot);
    const bsize = Number(stat.bsize);
    const bavail = Number(stat.bavail);
    const blocks = Number(stat.blocks);
    if (Number.isFinite(bsize) && bsize > 0) {
      if (Number.isFinite(bavail) && bavail >= 0) {
        freeBytes = Math.floor(bavail * bsize);
      }
      if (Number.isFinite(blocks) && blocks >= 0) {
        totalBytes = Math.floor(blocks * bsize);
      }
    }
  } catch {
    freeBytes = null;
    totalBytes = null;
  }
  // CONC-06: Never repopulate cache if an invalidation occurred while statfs was in flight.
  if (volumeCapacityCacheGeneration === generationBefore) {
    volumeCapacityCache.set(buildVolumeCapacityCacheKey(volumeId, effectiveRoot), {
      freeBytes,
      totalBytes,
      expiresAt: Date.now() + VOLUME_CAPACITY_CACHE_TTL_MS
    });
  }
  return { freeBytes, totalBytes };
}

function readPrimaryWaitingRoot(database: DatabaseSync, primaryRoot: string): string {
  if (tableExists(database, 'app_settings')) {
    const row = database
      .prepare("SELECT value FROM app_settings WHERE key = 'local-admission.waiting-root.v1'")
      .get() as { value: string } | undefined;
    if (row?.value && row.value.trim()) {
      return normalizeVolumeRootPath(row.value.trim());
    }
  }
  return path.join(path.dirname(primaryRoot), 'cos等待入库');
}

function readPrimaryProcessingRoot(database: DatabaseSync, primaryRoot: string): string {
  if (tableExists(database, 'app_settings')) {
    const row = database
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(LOCAL_INGEST_SETTINGS_SETTING_KEY) as { value: string } | undefined;
    if (row?.value && row.value.trim()) {
      try {
        const parsed = JSON.parse(row.value) as { processingRoot?: unknown };
        if (typeof parsed.processingRoot === 'string' && parsed.processingRoot.trim()) {
          return normalizeVolumeRootPath(parsed.processingRoot.trim());
        }
      } catch {
        // Ignore malformed local ingest settings JSON; fall back to default sibling processing root.
      }
    }
  }
  return normalizeVolumeRootPath(defaultLocalIngestSettings(primaryRoot).processingRoot);
}

export function isStagingPathSameDevice(rootStat: fs.BigIntStats, stagingPath: string): boolean {
  try {
    const wst = fs.lstatSync(stagingPath, { bigint: true });
    if (!wst.isDirectory() || wst.isSymbolicLink()) {
      return false;
    }
    return wst.dev === rootStat.dev;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code !== 'ENOENT') {
      return false;
    }
  }

  // stagingPath does not exist yet: walk up ancestors including drive root (Z:\) or POSIX root (/).
  const isWindowsStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]|^\\\\/.test(stagingPath);
  const pathImpl = isWindowsStyle ? path.win32 : path.posix;
  let cursor = pathImpl.dirname(stagingPath);
  for (;;) {
    try {
      const pst = fs.lstatSync(cursor, { bigint: true });
      if (!pst.isDirectory() || pst.isSymbolicLink()) {
        return false;
      }
      return pst.dev === rootStat.dev;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code !== 'ENOENT') {
        return false;
      }
    }
    const parent = pathImpl.dirname(cursor);
    if (!parent || parent === cursor) {
      return false;
    }
    cursor = parent;
  }
}

type StagingPathInspectionIssue =
  | 'ok'
  | 'missing_directory'
  | 'symlink_or_non_dir'
  | 'inaccessible'
  | 'cross_device';

function hasValidDirectAncestors(targetPath: string, pathImpl: typeof path.win32 | typeof path.posix): boolean {
  let cursor = pathImpl.dirname(targetPath);
  for (;;) {
    try {
      const st = fs.lstatSync(cursor, { bigint: true });
      if (!st.isDirectory() || st.isSymbolicLink()) {
        return false;
      }
    } catch {
      return false;
    }
    const parent = pathImpl.dirname(cursor);
    if (!parent || parent === cursor) {
      return true;
    }
    cursor = parent;
  }
}

function inspectStagingPathForReadiness(
  rootStat: fs.BigIntStats,
  stagingPath: string,
  options: { requireExists: boolean; requireWrite: boolean }
): StagingPathInspectionIssue {
  const isWindowsStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]|^\\\\/.test(stagingPath);
  const pathImpl = isWindowsStyle ? path.win32 : path.posix;

  try {
    const wst = fs.lstatSync(stagingPath, { bigint: true });
    if (!wst.isDirectory() || wst.isSymbolicLink()) {
      return 'symlink_or_non_dir';
    }
    if (!hasValidDirectAncestors(stagingPath, pathImpl)) {
      return 'symlink_or_non_dir';
    }
    try {
      fs.accessSync(
        stagingPath,
        options.requireWrite ? fs.constants.R_OK | fs.constants.W_OK : fs.constants.R_OK
      );
    } catch {
      return 'inaccessible';
    }
    return wst.dev === rootStat.dev ? 'ok' : 'cross_device';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code !== 'ENOENT') {
      return 'inaccessible';
    }
  }

  // stagingPath does not exist on disk: walk up to nearest existing ancestor.
  let cursor = pathImpl.dirname(stagingPath);
  for (;;) {
    try {
      const pst = fs.lstatSync(cursor, { bigint: true });
      if (!pst.isDirectory() || pst.isSymbolicLink()) {
        return 'symlink_or_non_dir';
      }
      if (!hasValidDirectAncestors(cursor, pathImpl)) {
        return 'symlink_or_non_dir';
      }
      if (pst.dev !== rootStat.dev) {
        return 'cross_device';
      }
      if (options.requireExists) {
        return 'missing_directory';
      }
      if (options.requireWrite) {
        try {
          fs.accessSync(cursor, fs.constants.W_OK);
        } catch {
          return 'inaccessible';
        }
      }
      return 'ok';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code !== 'ENOENT') {
        return 'inaccessible';
      }
    }
    const parent = pathImpl.dirname(cursor);
    if (!parent || parent === cursor) {
      return options.requireExists ? 'missing_directory' : 'inaccessible';
    }
    cursor = parent;
  }
}

export interface VolumeStagingCapability {
  localAdmissionReady: boolean;
  stage3ArchiveReady: boolean;
  stagingConfigured: boolean;
  canDirectWebIngest: boolean;
  webIngestDisabledReason: string | null;
  stage3DisabledReason: string | null;
}

export function evaluateStagingCapability(
  database: DatabaseSync,
  info: VolumeRuntimeInfo
): VolumeStagingCapability {
  // 1. Disabled (frozen read-only) takes highest precedence.
  if (info.volume.is_enabled === 0 || info.state === 'disabled') {
    const reason = '存储卷已停用：暂停同步与写入（冻结只读）。';
    return {
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      stagingConfigured: false,
      canDirectWebIngest: false,
      webIngestDisabledReason: reason,
      stage3DisabledReason: reason
    };
  }

  // 2. Offline or blocked (wrong disk / topology overlap / rebind required / I/O error)
  // MUST be evaluated BEFORE !info.writable so offline/blocked read_write volumes are never
  // misreported as read_only_archive!
  if (!info.online || info.blocked) {
    const reason = info.sanitizedReason
      ? sanitizeHostPathsInMessage(info.sanitizedReason)
      : '目标存储卷当前离线或受阻，暂不可入库。';
    return {
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      stagingConfigured: false,
      canDirectWebIngest: false,
      webIngestDisabledReason: reason,
      stage3DisabledReason: reason
    };
  }

  // 3. Explicit read-only archive mode or non-writable volume.
  if (!info.writable || info.volume.is_writable === 0 || info.volume.access_mode !== 'read_write') {
    return {
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      stagingConfigured: false,
      canDirectWebIngest: false,
      webIngestDisabledReason: '存储卷为只读归档模式，不支持入库写入。',
      stage3DisabledReason: '存储卷为只读归档模式，不支持压缩包入库写入。'
    };
  }

  // 4. Online & writable: verify effectiveRoot and both staging paths with strict fail-closed semantics.
  const effectiveRoot = resolveEffectiveRoot(info.volume);
  const effectiveWaitingRoot =
    info.volume.waiting_root_path
    ?? (info.volume.is_primary === 1 ? readPrimaryWaitingRoot(database, effectiveRoot) : null);
  const effectiveProcessingRoot =
    info.volume.processing_root_path
    ?? (info.volume.is_primary === 1 ? readPrimaryProcessingRoot(database, effectiveRoot) : null);

  let rootStat: fs.BigIntStats | null = null;
  try {
    const st = fs.lstatSync(effectiveRoot, { bigint: true });
    if (st.isDirectory() && !st.isSymbolicLink()) {
      rootStat = st;
    }
  } catch {
    rootStat = null;
  }

  if (!rootStat) {
    const reason = '目标存储卷根目录当前不可访问，暂不可入库。';
    return {
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      stagingConfigured: false,
      canDirectWebIngest: false,
      webIngestDisabledReason: reason,
      stage3DisabledReason: reason
    };
  }

  // Local admission NEVER auto-creates waitingRoot (strictDirectory requires existing readable direct dir + same device).
  let localAdmissionReady = false;
  let webIngestDisabledReason: string | null = null;
  if (!effectiveWaitingRoot) {
    webIngestDisabledReason = SECONDARY_VOLUME_WEB_INGEST_DISABLED_HINT;
  } else {
    const waitIssue = inspectStagingPathForReadiness(rootStat, effectiveWaitingRoot, {
      requireExists: true,
      requireWrite: false
    });
    if (waitIssue === 'ok') {
      localAdmissionReady = true;
    } else if (waitIssue === 'missing_directory') {
      webIngestDisabledReason = '分卷等待入库目录不存在，请先创建目录或重新配置等待区后再入库。';
    } else if (waitIssue === 'symlink_or_non_dir') {
      webIngestDisabledReason = '分卷等待入库目录或其上级目录包含符号链接或非目录，暂不可用于网页入库。';
    } else if (waitIssue === 'inaccessible') {
      webIngestDisabledReason = '分卷等待入库目录不可读取，请检查目录权限后重试。';
    } else {
      webIngestDisabledReason =
        info.volume.is_primary === 1
          ? '暂存等待目录与主图库不在同一物理盘，请调整为同盘目录后启用网页直连入库。'
          : '分卷等待入库目录与目标存储卷不在同一物理盘，请调整为同盘目录后启用网页直连入库。';
    }
  }

  // Stage 3 auto-creates processingRoot via mkdir({ recursive: true }), so require writable existing dir or ancestor + same device.
  let stage3ArchiveReady = false;
  let stage3DisabledReason: string | null = null;
  if (!effectiveProcessingRoot) {
    stage3DisabledReason = '尚未配置同盘处理中目录，暂不支持 Costuan 压缩包入库。';
  } else {
    const procIssue = inspectStagingPathForReadiness(rootStat, effectiveProcessingRoot, {
      requireExists: false,
      requireWrite: true
    });
    if (procIssue === 'ok') {
      stage3ArchiveReady = true;
    } else if (procIssue === 'symlink_or_non_dir') {
      stage3DisabledReason = '分卷处理中目录或其上级目录包含符号链接或非目录，暂不可用于压缩包入库。';
    } else if (procIssue === 'inaccessible') {
      stage3DisabledReason = '分卷处理中目录或其上级目录不可写入，请检查目录权限后重试。';
    } else {
      stage3DisabledReason = '分卷处理中目录与目标存储卷不在同一物理盘，无法用于压缩包入库。';
    }
  }

  return {
    localAdmissionReady,
    stage3ArchiveReady,
    stagingConfigured: localAdmissionReady && stage3ArchiveReady,
    canDirectWebIngest: localAdmissionReady,
    webIngestDisabledReason,
    stage3DisabledReason
  };
}

async function hasValidDirectAncestorsAsync(
  targetPath: string,
  pathImpl: typeof path.win32 | typeof path.posix
): Promise<boolean> {
  let cursor = pathImpl.dirname(targetPath);
  for (;;) {
    try {
      const st = await fs.promises.lstat(cursor, { bigint: true });
      if (!st.isDirectory() || st.isSymbolicLink()) {
        return false;
      }
    } catch {
      return false;
    }
    const parent = pathImpl.dirname(cursor);
    if (!parent || parent === cursor) {
      return true;
    }
    cursor = parent;
  }
}

async function inspectStagingPathForReadinessAsync(
  rootStat: fs.BigIntStats,
  stagingPath: string,
  options: { requireExists: boolean; requireWrite: boolean }
): Promise<StagingPathInspectionIssue> {
  const isWindowsStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]|^\\\\/.test(stagingPath);
  const pathImpl = isWindowsStyle ? path.win32 : path.posix;

  try {
    const wst = await fs.promises.lstat(stagingPath, { bigint: true });
    if (!wst.isDirectory() || wst.isSymbolicLink()) {
      return 'symlink_or_non_dir';
    }
    if (!(await hasValidDirectAncestorsAsync(stagingPath, pathImpl))) {
      return 'symlink_or_non_dir';
    }
    try {
      await fs.promises.access(
        stagingPath,
        options.requireWrite ? fs.constants.R_OK | fs.constants.W_OK : fs.constants.R_OK
      );
    } catch {
      return 'inaccessible';
    }
    return wst.dev === rootStat.dev ? 'ok' : 'cross_device';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code !== 'ENOENT') {
      return 'inaccessible';
    }
  }

  let cursor = pathImpl.dirname(stagingPath);
  for (;;) {
    try {
      const pst = await fs.promises.lstat(cursor, { bigint: true });
      if (!pst.isDirectory() || pst.isSymbolicLink()) {
        return 'symlink_or_non_dir';
      }
      if (!(await hasValidDirectAncestorsAsync(cursor, pathImpl))) {
        return 'symlink_or_non_dir';
      }
      if (pst.dev !== rootStat.dev) {
        return 'cross_device';
      }
      if (options.requireExists) {
        return 'missing_directory';
      }
      if (options.requireWrite) {
        try {
          await fs.promises.access(cursor, fs.constants.W_OK);
        } catch {
          return 'inaccessible';
        }
      }
      return 'ok';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code !== 'ENOENT') {
        return 'inaccessible';
      }
    }
    const parent = pathImpl.dirname(cursor);
    if (!parent || parent === cursor) {
      return options.requireExists ? 'missing_directory' : 'inaccessible';
    }
    cursor = parent;
  }
}

export async function evaluateStagingCapabilityAsync(
  database: DatabaseSync,
  info: VolumeRuntimeInfo
): Promise<VolumeStagingCapability> {
  if (info.volume.is_enabled === 0 || info.state === 'disabled') {
    const reason = '存储卷已停用：暂停同步与写入（冻结只读）。';
    return {
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      stagingConfigured: false,
      canDirectWebIngest: false,
      webIngestDisabledReason: reason,
      stage3DisabledReason: reason
    };
  }

  if (!info.online || info.blocked) {
    const reason = info.sanitizedReason
      ? sanitizeHostPathsInMessage(info.sanitizedReason)
      : '目标存储卷当前离线或受阻，暂不可入库。';
    return {
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      stagingConfigured: false,
      canDirectWebIngest: false,
      webIngestDisabledReason: reason,
      stage3DisabledReason: reason
    };
  }

  if (!info.writable || info.volume.is_writable === 0 || info.volume.access_mode !== 'read_write') {
    return {
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      stagingConfigured: false,
      canDirectWebIngest: false,
      webIngestDisabledReason: '存储卷为只读归档模式，不支持入库写入。',
      stage3DisabledReason: '存储卷为只读归档模式，不支持压缩包入库写入。'
    };
  }

  const effectiveRoot = resolveEffectiveRoot(info.volume);
  const effectiveWaitingRoot =
    info.volume.waiting_root_path
    ?? (info.volume.is_primary === 1 ? readPrimaryWaitingRoot(database, effectiveRoot) : null);
  const effectiveProcessingRoot =
    info.volume.processing_root_path
    ?? (info.volume.is_primary === 1 ? readPrimaryProcessingRoot(database, effectiveRoot) : null);

  let rootStat: fs.BigIntStats | null = null;
  try {
    const st = await fs.promises.lstat(effectiveRoot, { bigint: true });
    if (st.isDirectory() && !st.isSymbolicLink()) {
      rootStat = st;
    }
  } catch {
    rootStat = null;
  }

  if (!rootStat) {
    const reason = '目标存储卷根目录当前不可访问，暂不可入库。';
    return {
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      stagingConfigured: false,
      canDirectWebIngest: false,
      webIngestDisabledReason: reason,
      stage3DisabledReason: reason
    };
  }

  const [waitIssue, procIssue] = await Promise.all([
    effectiveWaitingRoot
      ? inspectStagingPathForReadinessAsync(rootStat, effectiveWaitingRoot, {
          requireExists: true,
          requireWrite: false
        })
      : Promise.resolve(null),
    effectiveProcessingRoot
      ? inspectStagingPathForReadinessAsync(rootStat, effectiveProcessingRoot, {
          requireExists: false,
          requireWrite: true
        })
      : Promise.resolve(null)
  ]);

  let localAdmissionReady = false;
  let webIngestDisabledReason: string | null = null;
  if (!effectiveWaitingRoot) {
    webIngestDisabledReason = SECONDARY_VOLUME_WEB_INGEST_DISABLED_HINT;
  } else if (waitIssue === 'ok') {
    localAdmissionReady = true;
  } else if (waitIssue === 'missing_directory') {
    webIngestDisabledReason = '分卷等待入库目录不存在，请先创建目录或重新配置等待区后再入库。';
  } else if (waitIssue === 'symlink_or_non_dir') {
    webIngestDisabledReason = '分卷等待入库目录或其上级目录包含符号链接或非目录，暂不可用于网页入库。';
  } else if (waitIssue === 'inaccessible') {
    webIngestDisabledReason = '分卷等待入库目录不可读取，请检查目录权限后重试。';
  } else {
    webIngestDisabledReason =
      info.volume.is_primary === 1
        ? '暂存等待目录与主图库不在同一物理盘，请调整为同盘目录后启用网页直连入库。'
        : '分卷等待入库目录与目标存储卷不在同一物理盘，请调整为同盘目录后启用网页直连入库。';
  }

  let stage3ArchiveReady = false;
  let stage3DisabledReason: string | null = null;
  if (!effectiveProcessingRoot) {
    stage3DisabledReason = '尚未配置同盘处理中目录，暂不支持 Costuan 压缩包入库。';
  } else if (procIssue === 'ok') {
    stage3ArchiveReady = true;
  } else if (procIssue === 'symlink_or_non_dir') {
    stage3DisabledReason = '分卷处理中目录或其上级目录包含符号链接或非目录，暂不可用于压缩包入库。';
  } else if (procIssue === 'inaccessible') {
    stage3DisabledReason = '分卷处理中目录或其上级目录不可写入，请检查目录权限后重试。';
  } else {
    stage3DisabledReason = '分卷处理中目录与目标存储卷不在同一物理盘，无法用于压缩包入库。';
  }

  return {
    localAdmissionReady,
    stage3ArchiveReady,
    stagingConfigured: localAdmissionReady && stage3ArchiveReady,
    canDirectWebIngest: localAdmissionReady,
    webIngestDisabledReason,
    stage3DisabledReason
  };
}

function readPersistedLibraryId(database: DatabaseSync): string | null {
  if (!tableExists(database, 'app_settings')) return null;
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

function ensurePrimaryLibraryIdentityExists(database: DatabaseSync): void {
  if (readPersistedLibraryId(database)) return;
  const primary = volumeRegistryService.getPrimaryRecord(database);
  const canonicalRoot = primary ? resolveEffectiveRoot(primary) : normalizeVolumeRootPath(appConfig.galleryRoot);
  const record = buildLibraryIdentityRecord({ database, canonicalRoot });
  database
    .prepare(
      `INSERT INTO app_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    )
    .run(LIBRARY_IDENTITY_SETTING_KEY, JSON.stringify(record));
}

function readExcludedFolderRules(database: DatabaseSync): string[] {
  const rules: string[] = [...appConfig.galleryExcludedFolders];
  if (tableExists(database, 'app_settings')) {
    const row = database
      .prepare("SELECT value FROM app_settings WHERE key = 'gallery.excluded_folders'")
      .get() as { value: string } | undefined;
    if (row?.value) {
      try {
        const parsed = JSON.parse(row.value) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === 'string' && item.trim()) rules.push(item.trim());
          }
        }
      } catch {
        // Ignore malformed setting
      }
    }
  }
  return [...new Set(rules)];
}

function formatSanitizedRootLabel(rawPath: string | null | undefined): string {
  if (!rawPath || !rawPath.trim()) return '<unconfigured>';
  const normalized = normalizeVolumeRootPath(rawPath);
  const driveMatch = /^([A-Za-z]:)[\\/]/.exec(normalized);
  const base = path.win32.basename(normalized) || path.posix.basename(normalized) || '<root>';
  return driveMatch ? `${driveMatch[1]}\\…\\${base}` : `…/${base}`;
}

export function buildAdminEnvDriftInfo(database: DatabaseSync, volumes: readonly VolumeRuntimeInfo[]): AdminEnvGalleryRootDriftInfo {
  const primary = volumes.find((v) => v.volume.is_primary === 1);
  if (!primary) {
    return {
      hasDrift: false,
      envDiffersFromDb: false,
      rebindRequired: false,
      primaryVolumeId: PRIMARY_VOLUME_ID,
      suggestedNextRootLabel: null,
      notice: null
    };
  }
  const dbRoot = resolveEffectiveRoot(primary.volume);
  const envRoot = normalizeVolumeRootPath(appConfig.galleryRoot);
  const envDiffersFromDb = !areGalleryRootsEquivalent(envRoot, dbRoot);
  const rebindRequired = primary.state === 'drive_letter_rebind_required';

  if (rebindRequired) {
    return {
      hasDrift: true,
      envDiffersFromDb: true,
      rebindRequired: true,
      primaryVolumeId: primary.volume.id,
      suggestedNextRootLabel: formatSanitizedRootLabel(primary.suggestedNextRootPath ?? envRoot),
      notice: '检测到启动环境 GALLERY_ROOT 与已绑定主卷路径不同，请通过盘符重绑预检并确认是否迁至新路径。'
    };
  }
  if (envDiffersFromDb) {
    return {
      hasDrift: true,
      envDiffersFromDb: true,
      rebindRequired: false,
      primaryVolumeId: primary.volume.id,
      suggestedNextRootLabel: null,
      notice: '主卷已通过网页重绑至新路径，当前以数据库主卷路径为准；可稍后同步更新启动配置 GALLERY_ROOT。'
    };
  }
  return {
    hasDrift: false,
    envDiffersFromDb: false,
    rebindRequired: false,
    primaryVolumeId: primary.volume.id,
    suggestedNextRootLabel: null,
    notice: null
  };
}

export class VolumeManagementService {
  invalidateCapacityCache(volumeId?: number): void {
    volumeCapacityCacheGeneration += 1;
    if (volumeId === undefined) {
      volumeCapacityCache.clear();
      return;
    }
    const prefix = `${volumeId}|`;
    for (const key of volumeCapacityCache.keys()) {
      if (key.startsWith(prefix)) {
        volumeCapacityCache.delete(key);
      }
    }
  }

  private buildAdminOverviewFromSnapshot(
    database: DatabaseSync,
    snapshot: ReturnType<typeof volumeRegistryService.probeSnapshot>,
    capacitiesByVolumeId?: Map<number, { freeBytes: number | null; totalBytes: number | null }>,
    conflictReportOverride?: ReturnType<typeof detectCrossVolumeCreatorConflicts>,
    stagingByVolumeId?: Map<number, VolumeStagingCapability>
  ): AdminStorageVolumesOverview {
    const conflictReport =
      conflictReportOverride
      ?? detectCrossVolumeCreatorConflicts({
        database,
        volumes: snapshot.volumes,
        excludedFolderRules: readExcludedFolderRules(database)
      });

    const volumes: AdminStorageVolumeView[] = snapshot.volumes.map((info) => {
      const staging = stagingByVolumeId?.get(info.volume.id) ?? evaluateStagingCapability(database, info);
      const effectiveRoot = resolveEffectiveRoot(info.volume);
      let freeBytes: number | null = null;
      let totalBytes: number | null = null;
      if (canProbeVolumeCapacity(info)) {
        const provided = capacitiesByVolumeId?.get(info.volume.id);
        if (provided) {
          freeBytes = provided.freeBytes;
          totalBytes = provided.totalBytes;
        } else {
          const cached = readCachedVolumeCapacity(info.volume.id, effectiveRoot);
          if (cached.hit) {
            freeBytes = cached.freeBytes;
            totalBytes = cached.totalBytes;
          }
        }
      }
      return {
        id: info.volume.id,
        volumeUuid: info.volume.volume_uuid,
        slug: info.volume.slug,
        displayName: info.volume.display_name,
        driverKind: info.volume.driver_kind,
        rootLabel: formatSanitizedRootLabel(effectiveRoot),
        waitingRootConfigured: Boolean(info.volume.waiting_root_path),
        waitingRootLabel: info.volume.waiting_root_path ? formatSanitizedRootLabel(info.volume.waiting_root_path) : null,
        processingRootConfigured: Boolean(info.volume.processing_root_path),
        processingRootLabel: info.volume.processing_root_path ? formatSanitizedRootLabel(info.volume.processing_root_path) : null,
        hasSuggestedNextRoot: Boolean(info.suggestedNextRootPath),
        suggestedNextRootLabel: info.suggestedNextRootPath ? formatSanitizedRootLabel(info.suggestedNextRootPath) : null,
        isPrimary: info.volume.is_primary === 1,
        isEnabled: info.volume.is_enabled === 1,
        isWritable: info.writable,
        isDefaultIngestTarget: info.volume.is_default_ingest_target === 1,
        accessMode: info.volume.access_mode,
        sortOrder: info.volume.sort_order,
        state: info.state,
        online: info.online,
        offlinePreserved: info.offlinePreserved,
        blocked: info.blocked,
        identityState: info.identityState,
        identityFileStatus: info.identityFileStatus,
        anchorVersion: info.anchorVersion,
        indexedFolderCount: info.indexedFolderCount,
        indexedImageCount: info.indexedImageCount,
        pendingDeletionOpsCount: info.pendingDeletionOpsCount,
        topologyIssueCount: info.topologyIssues.length,
        topologyIssues: info.topologyIssues.map((issue) => ({
          code: issue.code,
          message: sanitizeHostPathsInMessage(issue.sanitizedMessage)
        })),
        sanitizedReason: info.sanitizedReason ? sanitizeHostPathsInMessage(info.sanitizedReason) : null,
        lastVerifiedAt: info.volume.last_verified_at,
        lastSeenOnlineAt: info.volume.last_seen_online_at,
        lastOfflineDetectedAt: info.volume.last_offline_detected_at,
        freeBytes,
        totalBytes,
        localAdmissionReady: staging.localAdmissionReady,
        stage3ArchiveReady: staging.stage3ArchiveReady,
        stagingConfigured: staging.stagingConfigured,
        canDirectWebIngest: staging.canDirectWebIngest,
        webIngestDisabledReason: staging.webIngestDisabledReason,
        stage3DisabledReason: staging.stage3DisabledReason
      };
    });

    return {
      volumes,
      summary: snapshot.summary,
      backupStorage: {
        available: snapshot.backupStorage.available,
        sanitizedReason: snapshot.backupStorage.sanitizedReason
          ? sanitizeHostPathsInMessage(snapshot.backupStorage.sanitizedReason)
          : null
      },
      envDrift: buildAdminEnvDriftInfo(database, snapshot.volumes),
      crossVolumeConflicts: conflictReport.duplicateConflicts,
      rebindCandidates: conflictReport.rebindCandidates,
      enumerationFailures: conflictReport.enumerationFailures
    };
  }

  listVolumesForAdmin(database: DatabaseSync = databaseManager.connection): AdminStorageVolumesOverview {
    const snapshot = volumeRegistryService.probeSnapshot(database, {
      fullIdentityPreflight: true,
      requireVerifiedIdentity: false,
      readOnlyProbe: true
    });
    return this.buildAdminOverviewFromSnapshot(database, snapshot);
  }

  async listVolumesForAdminAsync(
    database: DatabaseSync = databaseManager.connection
  ): Promise<AdminStorageVolumesOverview> {
    const snapshot = volumeRegistryService.probeSnapshot(database, {
      fullIdentityPreflight: true,
      requireVerifiedIdentity: false,
      readOnlyProbe: true
    });
    const capacitiesByVolumeId = new Map<number, { freeBytes: number | null; totalBytes: number | null }>();
    const stagingByVolumeId = new Map<number, VolumeStagingCapability>();
    const [conflictReport] = await Promise.all([
      detectCrossVolumeCreatorConflictsAsync({
        database,
        volumes: snapshot.volumes,
        excludedFolderRules: readExcludedFolderRules(database)
      }),
      Promise.all(
        snapshot.volumes.map(async (info) => {
          const [staging, cap] = await Promise.all([
            evaluateStagingCapabilityAsync(database, info),
            canProbeVolumeCapacity(info)
              ? probeVolumeCapacityAsync(info.volume.id, resolveEffectiveRoot(info.volume))
              : Promise.resolve({ freeBytes: null, totalBytes: null })
          ]);
          stagingByVolumeId.set(info.volume.id, staging);
          capacitiesByVolumeId.set(info.volume.id, cap);
        })
      )
    ]);
    return this.buildAdminOverviewFromSnapshot(database, snapshot, capacitiesByVolumeId, conflictReport, stagingByVolumeId);
  }

  async createVolume(
    input: CreateVolumeInput,
    database: DatabaseSync = databaseManager.connection
  ): Promise<{ volume: AdminStorageVolumeView; identityFile?: AdminIdentityFileSummary }> {
    shutdownCoordinator.assertNotDraining('create storage volume');
    assertWritableDb(database);

    const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
    if (!displayName || displayName.length > 80) {
      throw new VolumeManagementError('INVALID_INPUT', '存储卷名称不能为空且长度不得超过 80 字符。');
    }

    const rootPath = assertAbsoluteNonDiskRootPath(input.rootPath ?? '', '图库存储卷路径');
    const canonicalRootKey = computeCanonicalRootKey(rootPath);
    const accessMode: VolumeAccessMode = input.accessMode === 'read_only_archive' ? 'read_only_archive' : 'read_write';
    const isWritable = accessMode === 'read_only_archive' ? false : (input.isWritable ?? true);
    const isDefaultIngestTarget = input.isDefaultIngestTarget === true;

    if (isDefaultIngestTarget && !isWritable) {
      throw new VolumeManagementError(
        'INVALID_DEFAULT_INGEST_TARGET',
        '只读归档存储卷不能设为默认入库目标卷。'
      );
    }

    const waitingRootPath =
      typeof input.waitingRootPath === 'string' && input.waitingRootPath.trim()
        ? assertAbsoluteNonDiskRootPath(input.waitingRootPath, '分卷等待入库目录')
        : null;
    const processingRootPath =
      typeof input.processingRootPath === 'string' && input.processingRootPath.trim()
        ? assertAbsoluteNonDiskRootPath(input.processingRootPath, '分卷处理暂存目录')
        : null;

    // R28-01B: Serialize all DB uniqueness checks, device/topology checks, and insertion inside
    // maintenanceOperationLock so concurrent createVolume/updateVolume/rebind calls cannot bypass
    // topology validation or collide on UNIQUE constraints.
    const { createdId, identityFile } = await maintenanceOperationLock.runExclusive(async () => {
      shutdownCoordinator.assertNotDraining('create storage volume');
      assertWritableDb(database);

      const rootStat = checkDirectDirectoryIfPresent(rootPath, '图库存储卷路径', true);
      if (waitingRootPath) {
        checkSamePhysicalDevice(rootStat, waitingRootPath, '分卷等待入库目录');
      }
      if (processingRootPath) {
        checkSamePhysicalDevice(rootStat, processingRootPath, '分卷处理暂存目录');
      }

      // Check existing identity anchor on disk to prevent attaching foreign libraries or duplicate volume UUIDs.
      const existingLibraryId = readPersistedLibraryId(database);
      const idFile = readLibraryIdentityFile(rootPath);
      if (idFile.present && !idFile.valid) {
        throw new VolumeManagementError(
          'FOREIGN_LIBRARY_VOLUME_REJECTED',
          '目标目录的身份锚点文件格式损坏，拒绝添加为附加存储卷。'
        );
      }
      let resolvedVolumeUuid: string = randomUUID();
      if (idFile.present && idFile.valid) {
        if (existingLibraryId && idFile.payload.libraryId !== existingLibraryId) {
          throw new VolumeManagementError(
            'FOREIGN_LIBRARY_VOLUME_REJECTED',
            '目标目录属于其他 CosGallery 图库实例（libraryId 不匹配），严禁附加。'
          );
        }
        if (idFile.payload.version === 1) {
          throw new VolumeManagementError(
            'FOREIGN_LIBRARY_VOLUME_REJECTED',
            '目标目录持有主卷 v1 身份锚点，不能作为附加存储卷重复注册。'
          );
        }
        const existingUuidRow = database
          .prepare('SELECT id FROM storage_volumes WHERE volume_uuid = ? LIMIT 1')
          .get(idFile.payload.volumeUuid) as { id: number } | undefined;
        if (existingUuidRow) {
          throw new VolumeManagementError(
            'VOLUME_ROOT_CONFLICT',
            `该磁盘锚点已绑定至存储卷 #${existingUuidRow.id}，请使用盘符重绑而非重复添加。`
          );
        }
        resolvedVolumeUuid = idFile.payload.volumeUuid;
      }

      const baseSlug = sanitizeSlug(input.slug?.trim() || displayName);
      let slug = baseSlug;
      let suffix = 2;
      while (
        database.prepare('SELECT 1 FROM storage_volumes WHERE LOWER(slug) = LOWER(?) LIMIT 1').get(slug)
      ) {
        if (input.slug?.trim()) {
          throw new VolumeManagementError('VOLUME_SLUG_CONFLICT', `存储卷标识 “${slug}” 已存在，请更换。`);
        }
        slug = `${baseSlug.slice(0, 42)}-${suffix++}`;
      }

      const existingRootRow = database
        .prepare('SELECT id FROM storage_volumes WHERE canonical_root_key = ? LIMIT 1')
        .get(canonicalRootKey) as { id: number } | undefined;
      if (existingRootRow) {
        throw new VolumeManagementError('VOLUME_ROOT_CONFLICT', '该存储卷路径已注册，不能重复添加。');
      }

      const simulatedTopology = buildSimulatedTopologyV2(database, new Map(), {
        volumeId: -1,
        slug,
        label: displayName,
        rootPath,
        isEnabled: true,
        waitingRootPath,
        processingRootPath
      });
      const newVolIssues = simulatedTopology.issues.filter(
        (issue) => !issue.volumeIds || issue.volumeIds.length === 0 || issue.volumeIds.includes(-1)
      );
      if (newVolIssues.length > 0) {
        throw new VolumeManagementError(
          'STORAGE_TOPOLOGY_INVALID',
          `存储拓扑校验未通过：${newVolIssues.map((i) => sanitizeHostPathsInMessage(i.sanitizedMessage)).join('；')}`
        );
      }

      if (input.writeIdentityFile === true) {
        try {
          fs.accessSync(rootPath, fs.constants.W_OK);
        } catch (error) {
          const rawCode = (error as NodeJS.ErrnoException | null | undefined)?.code;
          const safeCode =
            typeof rawCode === 'string' && /^[A-Z0-9_]+$/i.test(rawCode)
              ? rawCode.toUpperCase()
              : null;
          throw new VolumeManagementError(
            'IDENTITY_FILE_WRITE_FAILED',
            `目标存储卷目录不可写${safeCode ? `（${safeCode}）` : ''}，无法写入 v2 身份锚点文件，已取消注册存储卷。`
          );
        }
      }

      let previousDefaultVolumeId: number | null = null;
      database.exec('BEGIN IMMEDIATE');
      let newVolumeId: number;
      try {
        const now = new Date().toISOString();
        if (isDefaultIngestTarget) {
          const prevDefault = database
            .prepare('SELECT id FROM storage_volumes WHERE is_default_ingest_target = 1 LIMIT 1')
            .get() as { id: number } | undefined;
          previousDefaultVolumeId = prevDefault?.id ?? null;
          database
            .prepare('UPDATE storage_volumes SET is_default_ingest_target = 0, updated_at = ? WHERE is_default_ingest_target = 1')
            .run(now);
        }
        const maxSortRow = database
          .prepare('SELECT COALESCE(MAX(sort_order), 0) AS max_sort FROM storage_volumes')
          .get() as { max_sort: number };
        const sortOrder = input.sortOrder ?? Number(maxSortRow.max_sort) + 1;
        const initialMeta = rootStat
          ? JSON.stringify({
              ...(idFile.present && idFile.valid ? { anchorVersion: idFile.payload.version } : {}),
              volumeHint: { dev: String(rootStat.dev), ino: String(rootStat.ino) }
            })
          : null;

        const insertResult = database
          .prepare(
            `INSERT INTO storage_volumes (
               volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key,
               is_primary, is_enabled, is_writable, is_default_ingest_target, access_mode,
               waiting_root_path, processing_root_path, identity_meta_json,
               last_verified_at, last_seen_online_at, sort_order, created_at, updated_at
             ) VALUES (?, ?, ?, 'local', ?, ?, 0, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            resolvedVolumeUuid,
            slug,
            displayName,
            rootPath,
            canonicalRootKey,
            isWritable ? 1 : 0,
            isDefaultIngestTarget ? 1 : 0,
            accessMode,
            waitingRootPath,
            processingRootPath,
            initialMeta,
            now,
            now,
            sortOrder,
            now,
            now
          );
        newVolumeId = Number(insertResult.lastInsertRowid);
        database.exec('COMMIT');
      } catch (error) {
        try {
          database.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw error;
      }

      // C6-06: Write identity anchor while still holding maintenanceOperationLock; if writing fails
      // (EACCES/EIO/unplug), atomically compensate by deleting the uncommitted new volume row and
      // restoring previous default target so retries never fail with VOLUME_ROOT_CONFLICT.
      let sanitizedIdentity: AdminIdentityFileSummary | undefined;
      if (input.writeIdentityFile === true) {
        try {
          ensurePrimaryLibraryIdentityExists(database);
          const writtenIdentity = writeLibraryIdentityFile({
            database,
            volumeId: newVolumeId,
            confirmWrite: true,
            version: 2
          });
          const { filePath: _omittedHostFilePath, ...rest } = writtenIdentity;
          sanitizedIdentity = rest;
        } catch (writeError) {
          try {
            database.exec('BEGIN IMMEDIATE');
            database.prepare('DELETE FROM storage_volumes WHERE id = ?').run(newVolumeId);
            if (previousDefaultVolumeId !== null) {
              database
                .prepare('UPDATE storage_volumes SET is_default_ingest_target = 1, updated_at = ? WHERE id = ?')
                .run(new Date().toISOString(), previousDefaultVolumeId);
            }
            database.exec('COMMIT');
          } catch {
            try {
              database.exec('ROLLBACK');
            } catch {
              // Ignore secondary rollback error
            }
          }
          this.invalidateCapacityCache(newVolumeId);
          libraryIdentityService.resetSessionBaseline(database);
          volumeRegistryService.invalidateCache(database);
          storageService.refreshAvailability();
          if (writeError instanceof VolumeManagementError || writeError instanceof LibraryIdentityWriteError) {
            throw writeError;
          }
          const rawCode = (writeError as NodeJS.ErrnoException | null | undefined)?.code;
          const safeCode =
            typeof rawCode === 'string' && /^[A-Z0-9_]+$/i.test(rawCode)
              ? rawCode.toUpperCase()
              : null;
          throw new VolumeManagementError(
            'IDENTITY_FILE_WRITE_FAILED',
            `写入存储卷身份锚点文件失败${safeCode ? `（${safeCode}）` : ''}，已自动回滚该存储卷注册，修复权限后可重试。`
          );
        }
      }

      this.invalidateCapacityCache(newVolumeId);
      libraryIdentityService.resetSessionBaseline(database);
      volumeRegistryService.invalidateCache(database);
      storageService.refreshAvailability();
      invalidateGalleryStatisticsCache();
      return { createdId: newVolumeId, identityFile: sanitizedIdentity };
    });

    try {
      const { watcherService } = await import('./watcher-service.js');
      if (watcherService.getWatchedVolumeIds().length > 0) {
        await watcherService.start();
      }
    } catch {
      // Ignore watcher noise
    }

    const overview = await this.listVolumesForAdminAsync(database);
    const createdView = overview.volumes.find((v) => v.id === createdId);
    if (!createdView) {
      throw new VolumeManagementError('VOLUME_NOT_FOUND', `新创建的存储卷 #${createdId} 未能加载。`);
    }
    return { volume: createdView, ...(identityFile ? { identityFile } : {}) };
  }

  async updateVolume(
    volumeId: number,
    patch: UpdateVolumeInput,
    database: DatabaseSync = databaseManager.connection
  ): Promise<AdminStorageVolumeView> {
    shutdownCoordinator.assertNotDraining('update storage volume');
    assertWritableDb(database);

    // Pure stateless input syntax validation before entering lock.
    const trimmedPatchDisplayName = patch.displayName !== undefined ? patch.displayName.trim() : undefined;
    if (trimmedPatchDisplayName !== undefined && (!trimmedPatchDisplayName || trimmedPatchDisplayName.length > 80)) {
      throw new VolumeManagementError('INVALID_INPUT', '存储卷名称不能为空且长度不得超过 80 字符。');
    }
    const normalizedPatchWaitingRoot =
      patch.waitingRootPath === undefined
        ? undefined
        : patch.waitingRootPath === null || patch.waitingRootPath.trim() === ''
          ? null
          : assertAbsoluteNonDiskRootPath(patch.waitingRootPath, '分卷等待入库目录');
    const normalizedPatchProcessingRoot =
      patch.processingRootPath === undefined
        ? undefined
        : patch.processingRootPath === null || patch.processingRootPath.trim() === ''
          ? null
          : assertAbsoluteNonDiskRootPath(patch.processingRootPath, '分卷处理暂存目录');

    // R28-01A: Perform live DB read, patch overlay, device validation, topology simulation,
    // transactional commit, and cache invalidation atomically inside maintenanceOperationLock
    // so concurrent PATCH / remove / rebind calls never clobber committed state.
    await maintenanceOperationLock.runExclusive(async () => {
      shutdownCoordinator.assertNotDraining('update storage volume');
      assertWritableDb(database);

      const existing = volumeRegistryService.getRecordById(database, volumeId);
      if (!existing) {
        throw new VolumeManagementError('VOLUME_NOT_FOUND', `存储卷 #${volumeId} 不存在。`);
      }

      const nextDisplayName = trimmedPatchDisplayName !== undefined ? trimmedPatchDisplayName : existing.display_name;
      const nextIsEnabled = patch.isEnabled !== undefined ? (patch.isEnabled ? 1 : 0) : existing.is_enabled;
      if (existing.is_primary === 1 && nextIsEnabled === 0) {
        throw new VolumeManagementError(
          'PRIMARY_VOLUME_CANNOT_BE_DISABLED',
          '主图库存储卷不可停用；仅附加存储卷可设为「暂停同步与写入（冻结只读）」。'
        );
      }

      const nextAccessMode: VolumeAccessMode =
        patch.accessMode !== undefined ? patch.accessMode : existing.access_mode;
      const nextIsWritable =
        nextAccessMode === 'read_only_archive'
          ? 0
          : patch.isWritable !== undefined
            ? (patch.isWritable ? 1 : 0)
            : patch.accessMode === 'read_write'
              ? 1
              : existing.is_writable;

      let nextIsDefaultIngest =
        patch.isDefaultIngestTarget !== undefined
          ? (patch.isDefaultIngestTarget ? 1 : 0)
          : existing.is_default_ingest_target;

      if (nextIsDefaultIngest === 1 && (nextIsEnabled === 0 || nextIsWritable === 0 || nextAccessMode !== 'read_write')) {
        if (patch.isDefaultIngestTarget === true) {
          throw new VolumeManagementError(
            'INVALID_DEFAULT_INGEST_TARGET',
            '已停用或只读归档的存储卷不能设为默认入库目标卷。'
          );
        }
        // Disabling or marking read-only automatically yields default ingest target cleanly.
        nextIsDefaultIngest = 0;
      }

      const nextWaitingRoot =
        normalizedPatchWaitingRoot !== undefined ? normalizedPatchWaitingRoot : existing.waiting_root_path;
      const nextProcessingRoot =
        normalizedPatchProcessingRoot !== undefined ? normalizedPatchProcessingRoot : existing.processing_root_path;

      // C6-11: Only probe effectiveRoot on disk when staging paths are being newly set/changed so
      // an emergency disable (isEnabled=false), read-only switch, rename, or staging clear NEVER
      // fails when the faulty disk raises EACCES/EIO.
      const waitingRootChanged = nextWaitingRoot !== null && nextWaitingRoot !== existing.waiting_root_path;
      const processingRootChanged = nextProcessingRoot !== null && nextProcessingRoot !== existing.processing_root_path;
      if (waitingRootChanged || processingRootChanged) {
        const effectiveRoot = resolveEffectiveRoot(existing);
        const rootStat = checkDirectDirectoryIfPresent(effectiveRoot, '图库存储卷路径', false);
        if (waitingRootChanged) {
          checkSamePhysicalDevice(rootStat, nextWaitingRoot!, '分卷等待入库目录');
        }
        if (processingRootChanged) {
          checkSamePhysicalDevice(rootStat, nextProcessingRoot!, '分卷处理暂存目录');
        }
      }

      const reEnabling = existing.is_enabled === 0 && nextIsEnabled === 1;
      if (waitingRootChanged || processingRootChanged || reEnabling) {
        const overrides = new Map([
          [
            volumeId,
            {
              label: nextDisplayName,
              isEnabled: nextIsEnabled === 1,
              waitingRootPath: nextWaitingRoot,
              processingRootPath: nextProcessingRoot
            }
          ]
        ]);
        const topo = buildSimulatedTopologyV2(database, overrides);
        const relevantIssues = topo.issues.filter(
          (issue) => !issue.volumeIds || issue.volumeIds.length === 0 || issue.volumeIds.includes(volumeId)
        );
        if (relevantIssues.length > 0) {
          throw new VolumeManagementError(
            'STORAGE_TOPOLOGY_INVALID',
            `存储拓扑校验未通过：${relevantIssues.map((i) => sanitizeHostPathsInMessage(i.sanitizedMessage)).join('；')}`
          );
        }
      }

      const nextSortOrder = patch.sortOrder !== undefined ? patch.sortOrder : existing.sort_order;
      let defaultChangedOtherVolume = false;

      database.exec('BEGIN IMMEDIATE');
      try {
        const now = new Date().toISOString();
        if (nextIsDefaultIngest === 1) {
          const cleared = database
            .prepare(
              'UPDATE storage_volumes SET is_default_ingest_target = 0, updated_at = ? WHERE is_default_ingest_target = 1 AND id <> ?'
            )
            .run(now, volumeId);
          if (cleared.changes > 0) {
            defaultChangedOtherVolume = true;
          }
        }
        const updateRes = database
          .prepare(
            `UPDATE storage_volumes
             SET display_name = ?,
                 is_enabled = ?,
                 is_writable = ?,
                 access_mode = ?,
                 is_default_ingest_target = ?,
                 waiting_root_path = ?,
                 processing_root_path = ?,
                 sort_order = ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(
            nextDisplayName,
            nextIsEnabled,
            nextIsWritable,
            nextAccessMode,
            nextIsDefaultIngest,
            nextWaitingRoot,
            nextProcessingRoot,
            nextSortOrder,
            now,
            volumeId
          );
        if (updateRes.changes === 0) {
          throw new VolumeManagementError('VOLUME_NOT_FOUND', `存储卷 #${volumeId} 不存在。`);
        }

        // If this volume yielded default ingest target, fall back to primary when primary is writable & enabled.
        if (existing.is_default_ingest_target === 1 && nextIsDefaultIngest === 0) {
          const anyDefault = database
            .prepare('SELECT id FROM storage_volumes WHERE is_default_ingest_target = 1 LIMIT 1')
            .get();
          if (!anyDefault) {
            const promoted = database
              .prepare(
                `UPDATE storage_volumes
                 SET is_default_ingest_target = 1, updated_at = ?
                 WHERE is_primary = 1 AND is_enabled = 1 AND is_writable = 1 AND access_mode = 'read_write'`
              )
              .run(now);
            if (promoted.changes > 0) {
              defaultChangedOtherVolume = true;
            }
          }
        }
        database.exec('COMMIT');
      } catch (error) {
        try {
          database.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw error;
      }

      // C6-03 & CONC-06: Invalidate registry + capacity caches INSIDE maintenanceOperationLock
      // right after COMMIT; invalidate full DB cache whenever a sibling volume's default flag changed.
      this.invalidateCapacityCache(volumeId);
      volumeRegistryService.invalidateCache(database, defaultChangedOtherVolume ? undefined : volumeId);
      storageService.refreshAvailability();
      invalidateGalleryStatisticsCache();
    });

    // Reconcile watcher OUTSIDE maintenanceOperationLock against live DB state to avoid
    // both AB-BA deadlocks and stale post-lock toggles.
    try {
      const liveAfter = volumeRegistryService.getRecordById(database, volumeId);
      const { watcherService } = await import('./watcher-service.js');
      if (liveAfter?.is_enabled === 0) {
        await watcherService.stopVolume(volumeId);
      } else if (liveAfter?.is_enabled === 1 && watcherService.getWatchedVolumeIds().length > 0) {
        await watcherService.start();
      }
    } catch {
      // Ignore watcher noise
    }

    const overview = await this.listVolumesForAdminAsync(database);
    const updated = overview.volumes.find((v) => v.id === volumeId);
    if (!updated) {
      throw new VolumeManagementError('VOLUME_NOT_FOUND', `存储卷 #${volumeId} 不存在。`);
    }
    return updated;
  }

  async removeVolume(
    volumeId: number,
    database: DatabaseSync = databaseManager.connection
  ): Promise<{ ok: true; removedVolumeId: number }> {
    shutdownCoordinator.assertNotDraining('remove storage volume');
    assertWritableDb(database);

    // R28-01C: Re-read existing row, check blockers, delete, promote fallback default, AND
    // invalidate caches atomically inside maintenanceOperationLock.
    await maintenanceOperationLock.runExclusive(async () => {
      shutdownCoordinator.assertNotDraining('remove storage volume');
      assertWritableDb(database);

      database.exec('BEGIN IMMEDIATE');
      try {
        const existing = volumeRegistryService.getRecordById(database, volumeId);
        if (!existing) {
          throw new VolumeManagementError('VOLUME_NOT_FOUND', `存储卷 #${volumeId} 不存在。`);
        }
        if (existing.is_primary === 1) {
          throw new VolumeManagementError('PRIMARY_VOLUME_CANNOT_BE_REMOVED', '主图库存储卷不可移除。');
        }

        const blockers: Record<string, number> = {};
        const checkCount = (key: string, sql: string, ...params: Array<string | number>) => {
          const count = Number((database.prepare(sql).get(...params) as { cnt: number } | undefined)?.cnt ?? 0);
          if (count > 0) blockers[key] = count;
        };

        if (tableExists(database, 'folders')) {
          checkCount('folders', 'SELECT COUNT(*) AS cnt FROM folders WHERE volume_id = ?', volumeId);
        }
        if (tableExists(database, 'archive_catalog_local_creator_folders')) {
          checkCount(
            'catalogCreatorFolders',
            'SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = ?',
            volumeId
          );
        }
        if (tableExists(database, 'removal_operations') && tableHasColumn(database, 'removal_operations', 'volume_id')) {
          checkCount(
            'removalOperations',
            'SELECT COUNT(*) AS cnt FROM removal_operations WHERE volume_id = ?',
            volumeId
          );
        }
        if (tableExists(database, 'work_removal_paths') && tableHasColumn(database, 'work_removal_paths', 'volume_id')) {
          checkCount(
            'workRemovalPaths',
            'SELECT COUNT(*) AS cnt FROM work_removal_paths WHERE volume_id = ?',
            volumeId
          );
        }
        if (tableExists(database, 'local_ingest_jobs') && tableHasColumn(database, 'local_ingest_jobs', 'target_volume_id')) {
          checkCount(
            'localIngestJobs',
            'SELECT COUNT(*) AS cnt FROM local_ingest_jobs WHERE target_volume_id = ?',
            volumeId
          );
        }
        if (
          tableExists(database, 'archive_local_admission_plans')
          && tableHasColumn(database, 'archive_local_admission_plans', 'target_volume_id')
        ) {
          checkCount(
            'admissionPlans',
            'SELECT COUNT(*) AS cnt FROM archive_local_admission_plans WHERE target_volume_id = ?',
            volumeId
          );
        }
        if (
          tableExists(database, 'local_admission_web_batches')
          && tableHasColumn(database, 'local_admission_web_batches', 'target_volume_id')
        ) {
          checkCount(
            'admissionBatches',
            'SELECT COUNT(*) AS cnt FROM local_admission_web_batches WHERE target_volume_id = ?',
            volumeId
          );
        }
        if (tableExists(database, 'creator_volume_rebind_events')) {
          checkCount(
            'rebindEvents',
            'SELECT COUNT(*) AS cnt FROM creator_volume_rebind_events WHERE from_volume_id = ? OR to_volume_id = ?',
            volumeId,
            volumeId
          );
        }

        if (Object.keys(blockers).length > 0) {
          const detailSummary = Object.entries(blockers)
            .map(([k, v]) => `${k}=${v}`)
            .join(', ');
          throw new VolumeManagementError(
            'VOLUME_NOT_EMPTY',
            `存储卷“${existing.display_name}”仍存在已索引记录或历史关联（${detailSummary}），禁止直接移除；若仅需冻结请改用「暂停同步与写入（冻结只读）」。`,
            { blockers }
          );
        }

        if (tableExists(database, 'folder_scan_state') && tableHasColumn(database, 'folder_scan_state', 'volume_id')) {
          database.prepare('DELETE FROM folder_scan_state WHERE volume_id = ?').run(volumeId);
        }
        if (tableExists(database, 'scan_runs') && tableHasColumn(database, 'scan_runs', 'volume_id')) {
          database.prepare('UPDATE scan_runs SET volume_id = NULL WHERE volume_id = ?').run(volumeId);
        }
        const delRes = database.prepare('DELETE FROM storage_volumes WHERE id = ?').run(volumeId);
        if (delRes.changes === 0) {
          throw new VolumeManagementError('VOLUME_NOT_FOUND', `存储卷 #${volumeId} 不存在。`);
        }
        if (existing.is_default_ingest_target === 1) {
          const anyDefault = database
            .prepare('SELECT id FROM storage_volumes WHERE is_default_ingest_target = 1 LIMIT 1')
            .get();
          if (!anyDefault) {
            database
              .prepare(
                `UPDATE storage_volumes
                 SET is_default_ingest_target = 1, updated_at = ?
                 WHERE is_primary = 1 AND is_enabled = 1 AND is_writable = 1 AND access_mode = 'read_write'`
              )
              .run(new Date().toISOString());
          }
        }
        database.exec('COMMIT');
      } catch (error) {
        try {
          database.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw error;
      }

      // C6-03 / R28-01C: Invalidate all caches INSIDE maintenanceOperationLock right after COMMIT.
      this.invalidateCapacityCache(volumeId);
      libraryIdentityService.resetSessionBaseline(database);
      volumeRegistryService.invalidateCache(database);
      storageService.refreshAvailability();
      invalidateGalleryStatisticsCache();
    });

    // Stop watcher outside maintenanceOperationLock to avoid AB-BA deadlocks with watcher-triggered scans.
    try {
      const { watcherService } = await import('./watcher-service.js');
      await watcherService.stopVolume(volumeId);
    } catch {
      // Ignore watcher noise
    }

    return { ok: true, removedVolumeId: volumeId };
  }

  async upgradeVolumeIdentityAnchor(
    volumeId: number,
    database: DatabaseSync = databaseManager.connection
  ): Promise<WriteLibraryIdentityFileResult> {
    shutdownCoordinator.assertNotDraining('upgrade volume identity anchor');
    assertWritableDb(database);

    // R28-01D & R28-06: Serialize disk anchor write + DB metadata update under maintenanceOperationLock
    // and enforce zero-write on disabled and read_only_archive volumes.
    return maintenanceOperationLock.runExclusive(async () => {
      shutdownCoordinator.assertNotDraining('upgrade volume identity anchor');
      assertWritableDb(database);
      const existing = volumeRegistryService.getRecordById(database, volumeId);
      if (!existing) {
        throw new VolumeManagementError('VOLUME_NOT_FOUND', `存储卷 #${volumeId} 不存在。`);
      }
      if (existing.is_enabled === 0) {
        throw new VolumeManagementError(
          'VOLUME_DISABLED',
          '存储卷已停用（冻结只读），禁止写入身份锚点文件。'
        );
      }
      if (existing.access_mode === 'read_only_archive' || existing.is_writable === 0) {
        throw new VolumeManagementError(
          'VOLUME_READ_ONLY',
          '只读归档存储卷禁止写入身份锚点文件。'
        );
      }
      ensurePrimaryLibraryIdentityExists(database);
      const result = writeLibraryIdentityFile({
        database,
        volumeId,
        confirmWrite: true,
        version: 2
      });
      this.invalidateCapacityCache(volumeId);
      libraryIdentityService.resetSessionBaseline(database);
      volumeRegistryService.invalidateCache(database, volumeId);
      storageService.refreshAvailability();
      return result;
    });
  }
}

export const volumeManagementService = new VolumeManagementService();
