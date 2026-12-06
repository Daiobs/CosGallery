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
  volumeCapacityCache.set(buildVolumeCapacityCacheKey(volumeId, effectiveRoot), {
    freeBytes,
    totalBytes,
    expiresAt: Date.now() + VOLUME_CAPACITY_CACHE_TTL_MS
  });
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

function evaluateStagingCapability(
  database: DatabaseSync,
  info: VolumeRuntimeInfo
): {
  localAdmissionReady: boolean;
  stage3ArchiveReady: boolean;
  stagingConfigured: boolean;
  canDirectWebIngest: boolean;
  webIngestDisabledReason: string | null;
} {
  const effectiveRoot = resolveEffectiveRoot(info.volume);
  const effectiveWaitingRoot =
    info.volume.waiting_root_path
    ?? (info.volume.is_primary === 1 ? readPrimaryWaitingRoot(database, effectiveRoot) : null);
  const effectiveProcessingRoot =
    info.volume.processing_root_path
    ?? (info.volume.is_primary === 1 ? readPrimaryProcessingRoot(database, effectiveRoot) : null);

  let rootStat: fs.BigIntStats | null = null;
  if (info.online || (info.blocked && info.volume.is_enabled === 1 && !info.offlinePreserved)) {
    try {
      const st = fs.lstatSync(effectiveRoot, { bigint: true });
      if (st.isDirectory() && !st.isSymbolicLink()) {
        rootStat = st;
      }
    } catch {
      rootStat = null;
    }
  }

  const waitingSameDevice = Boolean(effectiveWaitingRoot)
    && (!rootStat || isStagingPathSameDevice(rootStat, effectiveWaitingRoot!));
  const processingSameDevice = Boolean(effectiveProcessingRoot)
    && (!rootStat || isStagingPathSameDevice(rootStat, effectiveProcessingRoot!));
  const stagingConfigured = waitingSameDevice && processingSameDevice;

  if (info.volume.is_enabled === 0 || info.state === 'disabled') {
    return {
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      stagingConfigured,
      canDirectWebIngest: false,
      webIngestDisabledReason: '存储卷已停用：暂停同步与写入（冻结只读）。'
    };
  }
  if (!info.writable || info.volume.is_writable === 0 || info.volume.access_mode !== 'read_write') {
    return {
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      stagingConfigured,
      canDirectWebIngest: false,
      webIngestDisabledReason: '存储卷为只读归档模式，不支持入库写入。'
    };
  }
  if (!info.online || info.blocked) {
    return {
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      stagingConfigured,
      canDirectWebIngest: false,
      webIngestDisabledReason: info.sanitizedReason ?? '目标存储卷当前离线或受阻，暂不可入库。'
    };
  }
  if (!effectiveWaitingRoot) {
    return {
      localAdmissionReady: false,
      stage3ArchiveReady: processingSameDevice,
      stagingConfigured: false,
      canDirectWebIngest: false,
      webIngestDisabledReason: SECONDARY_VOLUME_WEB_INGEST_DISABLED_HINT
    };
  }
  if (!waitingSameDevice) {
    return {
      localAdmissionReady: false,
      stage3ArchiveReady: processingSameDevice,
      stagingConfigured: false,
      canDirectWebIngest: false,
      webIngestDisabledReason:
        info.volume.is_primary === 1
          ? '暂存等待目录与主图库不在同一物理盘，请调整为同盘目录后启用网页直连入库。'
          : SECONDARY_VOLUME_WEB_INGEST_DISABLED_HINT
    };
  }

  return {
    localAdmissionReady: true,
    stage3ArchiveReady: processingSameDevice,
    stagingConfigured,
    canDirectWebIngest: true,
    webIngestDisabledReason: null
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
    capacitiesByVolumeId?: Map<number, { freeBytes: number | null; totalBytes: number | null }>
  ): AdminStorageVolumesOverview {
    const conflictReport = detectCrossVolumeCreatorConflicts({
      database,
      volumes: snapshot.volumes,
      excludedFolderRules: readExcludedFolderRules(database)
    });

    const volumes: AdminStorageVolumeView[] = snapshot.volumes.map((info) => {
      const staging = evaluateStagingCapability(database, info);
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
        webIngestDisabledReason: staging.webIngestDisabledReason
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
    await Promise.all(
      snapshot.volumes.map(async (info) => {
        if (!canProbeVolumeCapacity(info)) {
          capacitiesByVolumeId.set(info.volume.id, { freeBytes: null, totalBytes: null });
          return;
        }
        const effectiveRoot = resolveEffectiveRoot(info.volume);
        const cap = await probeVolumeCapacityAsync(info.volume.id, effectiveRoot);
        capacitiesByVolumeId.set(info.volume.id, cap);
      })
    );
    return this.buildAdminOverviewFromSnapshot(database, snapshot, capacitiesByVolumeId);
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

    const { createdId, identityFile } = await maintenanceOperationLock.runExclusive(async () => {
      let previousDefaultVolumeId: number | null = null;
      database.exec('BEGIN IMMEDIATE');
      let newVolumeId: number;
      try {
        if (isDefaultIngestTarget) {
          const prevDefault = database
            .prepare('SELECT id FROM storage_volumes WHERE is_default_ingest_target = 1 LIMIT 1')
            .get() as { id: number } | undefined;
          previousDefaultVolumeId = prevDefault?.id ?? null;
          database
            .prepare('UPDATE storage_volumes SET is_default_ingest_target = 0, updated_at = CURRENT_TIMESTAMP WHERE is_default_ingest_target = 1')
            .run();
        }
        const maxSortRow = database
          .prepare('SELECT COALESCE(MAX(sort_order), 0) AS max_sort FROM storage_volumes')
          .get() as { max_sort: number };
        const sortOrder = input.sortOrder ?? Number(maxSortRow.max_sort) + 1;
        const now = new Date().toISOString();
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
                .prepare('UPDATE storage_volumes SET is_default_ingest_target = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
                .run(previousDefaultVolumeId);
            }
            database.exec('COMMIT');
          } catch {
            try {
              database.exec('ROLLBACK');
            } catch {
              // Ignore secondary rollback error
            }
          }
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

    this.invalidateCapacityCache(createdId);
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

    const existing = volumeRegistryService.getRecordById(database, volumeId);
    if (!existing) {
      throw new VolumeManagementError('VOLUME_NOT_FOUND', `存储卷 #${volumeId} 不存在。`);
    }

    const nextDisplayName =
      patch.displayName !== undefined ? patch.displayName.trim() : existing.display_name;
    if (!nextDisplayName || nextDisplayName.length > 80) {
      throw new VolumeManagementError('INVALID_INPUT', '存储卷名称不能为空且长度不得超过 80 字符。');
    }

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
      patch.waitingRootPath === undefined
        ? existing.waiting_root_path
        : patch.waitingRootPath === null || patch.waitingRootPath.trim() === ''
          ? null
          : assertAbsoluteNonDiskRootPath(patch.waitingRootPath, '分卷等待入库目录');
    const nextProcessingRoot =
      patch.processingRootPath === undefined
        ? existing.processing_root_path
        : patch.processingRootPath === null || patch.processingRootPath.trim() === ''
          ? null
          : assertAbsoluteNonDiskRootPath(patch.processingRootPath, '分卷处理暂存目录');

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

    const nextSortOrder = patch.sortOrder !== undefined ? patch.sortOrder : existing.sort_order;

    await maintenanceOperationLock.runExclusive(async () => {
      database.exec('BEGIN IMMEDIATE');
      try {
        if (nextIsDefaultIngest === 1 && existing.is_default_ingest_target !== 1) {
          database
            .prepare('UPDATE storage_volumes SET is_default_ingest_target = 0, updated_at = CURRENT_TIMESTAMP WHERE is_default_ingest_target = 1')
            .run();
        }
        database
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
                 updated_at = CURRENT_TIMESTAMP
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
            volumeId
          );

        // If this volume yielded default ingest target, fall back to primary when primary is writable & enabled.
        if (existing.is_default_ingest_target === 1 && nextIsDefaultIngest === 0) {
          const anyDefault = database
            .prepare('SELECT id FROM storage_volumes WHERE is_default_ingest_target = 1 LIMIT 1')
            .get();
          if (!anyDefault) {
            database
              .prepare(
                `UPDATE storage_volumes
                 SET is_default_ingest_target = 1, updated_at = CURRENT_TIMESTAMP
                 WHERE is_primary = 1 AND is_enabled = 1 AND is_writable = 1 AND access_mode = 'read_write'`
              )
              .run();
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
      // C6-03: Invalidate registry cache INSIDE maintenanceOperationLock right after COMMIT so
      // any queued writer waking up on this lock immediately observes the updated enabled/accessMode.
      volumeRegistryService.invalidateCache(database, volumeId);
      storageService.refreshAvailability();
      invalidateGalleryStatisticsCache();
    });

    try {
      const { watcherService } = await import('./watcher-service.js');
      if (nextIsEnabled === 0) {
        await watcherService.stopVolume(volumeId);
      } else if (watcherService.getWatchedVolumeIds().length > 0) {
        await watcherService.start();
      }
    } catch {
      // Ignore watcher noise
    }

    this.invalidateCapacityCache(volumeId);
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

    const existing = volumeRegistryService.getRecordById(database, volumeId);
    if (!existing) {
      throw new VolumeManagementError('VOLUME_NOT_FOUND', `存储卷 #${volumeId} 不存在。`);
    }
    if (existing.is_primary === 1) {
      throw new VolumeManagementError('PRIMARY_VOLUME_CANNOT_BE_REMOVED', '主图库存储卷不可移除。');
    }

    await maintenanceOperationLock.runExclusive(async () => {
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

      database.exec('BEGIN IMMEDIATE');
      try {
        if (tableExists(database, 'folder_scan_state') && tableHasColumn(database, 'folder_scan_state', 'volume_id')) {
          database.prepare('DELETE FROM folder_scan_state WHERE volume_id = ?').run(volumeId);
        }
        if (tableExists(database, 'scan_runs') && tableHasColumn(database, 'scan_runs', 'volume_id')) {
          database.prepare('UPDATE scan_runs SET volume_id = NULL WHERE volume_id = ?').run(volumeId);
        }
        database.prepare('DELETE FROM storage_volumes WHERE id = ?').run(volumeId);
        if (existing.is_default_ingest_target === 1) {
          database
            .prepare(
              `UPDATE storage_volumes
               SET is_default_ingest_target = 1, updated_at = CURRENT_TIMESTAMP
               WHERE is_primary = 1 AND is_enabled = 1 AND is_writable = 1 AND access_mode = 'read_write'`
            )
            .run();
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
    });

    try {
      const { watcherService } = await import('./watcher-service.js');
      await watcherService.stopVolume(volumeId);
    } catch {
      // Ignore watcher noise
    }

    this.invalidateCapacityCache(volumeId);
    libraryIdentityService.resetSessionBaseline(database);
    volumeRegistryService.invalidateCache(database);
    storageService.refreshAvailability();
    invalidateGalleryStatisticsCache();

    return { ok: true, removedVolumeId: volumeId };
  }

  upgradeVolumeIdentityAnchor(
    volumeId: number,
    database: DatabaseSync = databaseManager.connection
  ): WriteLibraryIdentityFileResult {
    shutdownCoordinator.assertNotDraining('upgrade volume identity anchor');
    assertWritableDb(database);
    const existing = volumeRegistryService.getRecordById(database, volumeId);
    if (!existing) {
      throw new VolumeManagementError('VOLUME_NOT_FOUND', `存储卷 #${volumeId} 不存在。`);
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
  }
}

export const volumeManagementService = new VolumeManagementService();
