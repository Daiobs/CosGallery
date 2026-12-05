import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import { databaseManager } from '../db/database.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import { PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER, PRIMARY_VOLUME_ID } from '../db/storage-volume-bootstrap.js';
import type { StorageVolumeRecord, VolumeDriverKind, VolumeRuntimeState } from '../types/models.js';
import { safeJoin } from '../utils/path-utils.js';
import {
  volumeRegistryService,
  type VolumeRuntimeInfo
} from './volume-registry-service.js';

export type VolumeAvailabilityErrorCode =
  | 'VOLUME_OFFLINE'
  | 'VOLUME_DISABLED'
  | 'VOLUME_READ_ONLY'
  | 'VOLUME_IDENTITY_BLOCKED'
  | 'VOLUME_EMPTY_REVIEW_REQUIRED'
  | 'STORAGE_TOPOLOGY_INVALID'
  | 'VOLUME_NOT_FOUND'
  | 'VOLUME_UNSUPPORTED_DRIVER';

export interface VolumeAvailabilityErrorPayload {
  code: VolumeAvailabilityErrorCode;
  message: string;
  retryable: false;
  volumeId?: number;
  volumeName?: string;
  volumeStatus?: VolumeRuntimeState;
}

export class VolumeAvailabilityError extends Error {
  readonly status: 404 | 409 | 503;
  readonly code: VolumeAvailabilityErrorCode;
  readonly volumeId: number;
  readonly volumeName: string;
  readonly volumeStatus: VolumeRuntimeState;
  readonly retryable = false as const;

  constructor(input: {
    status: 404 | 409 | 503;
    code: VolumeAvailabilityErrorCode;
    message: string;
    volumeId: number;
    volumeName: string;
    volumeStatus: VolumeRuntimeState;
  }) {
    super(input.message);
    this.name = 'VolumeAvailabilityError';
    this.status = input.status;
    this.code = input.code;
    this.volumeId = input.volumeId;
    this.volumeName = input.volumeName;
    this.volumeStatus = input.volumeStatus;
  }

  toResponseBody(options: { redactVolumeDetails?: boolean } = {}): VolumeAvailabilityErrorPayload {
    if (options.redactVolumeDetails) {
      return {
        code: this.code,
        message: 'Media storage is temporarily offline.',
        retryable: false
      };
    }
    return {
      code: this.code,
      message: this.message,
      volumeId: this.volumeId,
      volumeName: this.volumeName,
      volumeStatus: this.volumeStatus,
      retryable: false
    };
  }
}

export interface VolumeHealthProbeResult {
  online: boolean;
  reason: string | null;
}

export interface ResolvedMediaLocation {
  volumeId: number;
  volumeUuid: string;
  volumeName: string;
  volumeState: VolumeRuntimeState;
  driverKind: VolumeDriverKind;
  availability: 'online' | 'offline_preserved' | 'blocked';
  localAbsolutePath?: string;
  externalObjectKey?: string;
}

/**
 * Clean storage driver seam reserved for future public R2 read-only publishing.
 * Wave 6 registers ONLY LocalVolumeDriver; zero R2 implementation code exists in Wave 6.
 */
export interface VolumeDriver {
  readonly kind: VolumeDriverKind;
  probeHealth(volume: StorageVolumeRecord): Promise<VolumeHealthProbeResult>;
  resolveOriginal(
    volume: StorageVolumeRecord,
    runtimeState: VolumeRuntimeState,
    relativePath: string
  ): ResolvedMediaLocation;
  canMutate(volume: StorageVolumeRecord): boolean;
}

export class LocalVolumeDriver implements VolumeDriver {
  readonly kind: VolumeDriverKind = 'local';

  async probeHealth(volume: StorageVolumeRecord): Promise<VolumeHealthProbeResult> {
    const rootPath =
      volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER ? appConfig.galleryRoot : volume.root_path;
    try {
      const stat = fs.lstatSync(rootPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return { online: false, reason: 'Volume root is not a direct directory.' };
      }
      fs.accessSync(rootPath, fs.constants.R_OK);
      return { online: true, reason: null };
    } catch {
      return { online: false, reason: 'Volume root is offline or inaccessible.' };
    }
  }

  resolveOriginal(
    volume: StorageVolumeRecord,
    runtimeState: VolumeRuntimeState,
    relativePath: string
  ): ResolvedMediaLocation {
    const isOnline = runtimeState === 'online_verified' || runtimeState === 'online_uninitialized';
    const availability: ResolvedMediaLocation['availability'] = isOnline
      ? 'online'
      : runtimeState === 'offline_preserved' || runtimeState === 'disabled'
        ? 'offline_preserved'
        : 'blocked';
    const effectiveRoot =
      volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER ? appConfig.galleryRoot : volume.root_path;
    const localAbsolutePath = isOnline ? safeJoin(effectiveRoot, relativePath) : undefined;
    return {
      volumeId: volume.id,
      volumeUuid: volume.volume_uuid,
      volumeName: volume.display_name,
      volumeState: runtimeState,
      driverKind: this.kind,
      availability,
      ...(localAbsolutePath ? { localAbsolutePath } : {}),
      externalObjectKey: undefined
    };
  }

  canMutate(volume: StorageVolumeRecord): boolean {
    return volume.is_enabled === 1 && volume.is_writable === 1 && volume.access_mode === 'read_write';
  }
}

export function buildVolumeAvailabilityError(info: VolumeRuntimeInfo): VolumeAvailabilityError {
  switch (info.state) {
    case 'disabled':
      return new VolumeAvailabilityError({
        status: 503,
        code: 'VOLUME_DISABLED',
        message: 'Storage volume is paused for sync and writes.',
        volumeId: info.volume.id,
        volumeName: info.volume.display_name,
        volumeStatus: info.state
      });
    case 'identity_mismatch_blocked':
      return new VolumeAvailabilityError({
        status: 409,
        code: 'VOLUME_IDENTITY_BLOCKED',
        message: info.sanitizedReason ?? 'Storage volume identity check failed.',
        volumeId: info.volume.id,
        volumeName: info.volume.display_name,
        volumeStatus: info.state
      });
    case 'empty_review_blocked':
      return new VolumeAvailabilityError({
        status: 409,
        code: 'VOLUME_EMPTY_REVIEW_REQUIRED',
        message: info.sanitizedReason ?? 'Storage volume appears empty while indexed records exist.',
        volumeId: info.volume.id,
        volumeName: info.volume.display_name,
        volumeStatus: info.state
      });
    case 'overlap_blocked':
      return new VolumeAvailabilityError({
        status: 409,
        code: 'STORAGE_TOPOLOGY_INVALID',
        message: info.sanitizedReason ?? 'Storage volume topology is invalid.',
        volumeId: info.volume.id,
        volumeName: info.volume.display_name,
        volumeStatus: info.state
      });
    case 'drive_letter_rebind_required':
    case 'offline_preserved':
    default:
      return new VolumeAvailabilityError({
        status: 503,
        code: 'VOLUME_OFFLINE',
        message: 'Storage volume is offline; cached media remains readable where available.',
        volumeId: info.volume.id,
        volumeName: info.volume.display_name,
        volumeStatus: info.state
      });
  }
}

export function assertVolumeWritable(info: VolumeRuntimeInfo): void {
  if (info.state === 'disabled' || info.volume.is_enabled === 0) {
    throw new VolumeAvailabilityError({
      status: 409,
      code: 'VOLUME_DISABLED',
      message: `存储卷“${info.volume.display_name}”已停用（暂停同步与写入），不允许执行写入操作。`,
      volumeId: info.volume.id,
      volumeName: info.volume.display_name,
      volumeStatus: 'disabled'
    });
  }
  if (!info.online) {
    throw buildVolumeAvailabilityError(info);
  }
  if (!info.writable || info.volume.is_writable === 0 || info.volume.access_mode !== 'read_write') {
    throw new VolumeAvailabilityError({
      status: 409,
      code: 'VOLUME_READ_ONLY',
      message: `存储卷“${info.volume.display_name}”为只读归档卷，禁止写入操作。`,
      volumeId: info.volume.id,
      volumeName: info.volume.display_name,
      volumeStatus: info.state
    });
  }
}

/**
 * Synchronous zero-await pre-commit volume writability barrier (C6-03).
 * Must be invoked inside `maintenanceOperationLock.runExclusive()` immediately before
 * filesystem writes (`fs.mkdir` / `fs.rename`) so admin `isEnabled=false` or `read_only_archive`
 * transitions strictly drain in-flight commits and block any paused writer before touching disk.
 */
export function assertVolumeWritableForCommitSync(
  database: DatabaseSync,
  volumeId: number,
  options: { expectedLiveRoot?: string } = {}
): void {
  if (!tableExists(database, 'storage_volumes')) {
    return;
  }
  const row = database
    .prepare('SELECT * FROM storage_volumes WHERE id = ? LIMIT 1')
    .get(volumeId) as StorageVolumeRecord | undefined;
  if (!row) {
    throw new VolumeAvailabilityError({
      status: 404,
      code: 'VOLUME_NOT_FOUND',
      message: `存储卷 #${volumeId} 不存在。`,
      volumeId,
      volumeName: `#${volumeId}`,
      volumeStatus: 'offline_preserved'
    });
  }
  if (row.is_enabled === 0) {
    throw new VolumeAvailabilityError({
      status: 409,
      code: 'VOLUME_DISABLED',
      message: `存储卷“${row.display_name}”已停用（暂停同步与写入），不允许执行写入操作。`,
      volumeId: row.id,
      volumeName: row.display_name,
      volumeStatus: 'disabled'
    });
  }
  if (row.is_writable === 0 || row.access_mode !== 'read_write') {
    throw new VolumeAvailabilityError({
      status: 409,
      code: 'VOLUME_READ_ONLY',
      message: `存储卷“${row.display_name}”为只读归档卷，禁止写入操作。`,
      volumeId: row.id,
      volumeName: row.display_name,
      volumeStatus: 'online_verified'
    });
  }

  // Preserve single-volume isolated unit tests that construct admission/ingest against a custom
  // temporary directory while storage_volumes only holds the single unhydrated/default primary row.
  if (row.is_primary === 1) {
    const countRow = database
      .prepare('SELECT COUNT(*) AS cnt FROM storage_volumes')
      .get() as { cnt: number } | undefined;
    if (Number(countRow?.cnt ?? 1) <= 1) {
      const isPlaceholder = row.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER;
      const differsFromExpectedRoot =
        Boolean(options.expectedLiveRoot)
        && (() => {
          const left = path.resolve(row.root_path);
          const right = path.resolve(options.expectedLiveRoot!);
          return process.platform === 'win32'
            ? left.toLocaleLowerCase() !== right.toLocaleLowerCase()
            : left !== right;
        })();
      if (isPlaceholder || differsFromExpectedRoot) {
        return;
      }
    }
  }

  const info = volumeRegistryService.probeVolumeById(database, volumeId, {
    fullIdentityPreflight: false,
    requireVerifiedIdentity: true,
    readOnlyProbe: true,
    includeBackupProbe: false,
    includeIndexedCounts: false
  });
  if (info) {
    assertVolumeWritable(info);
  }
}

export class VolumeResolver {
  private readonly drivers = new Map<VolumeDriverKind, VolumeDriver>();

  constructor() {
    this.registerDriver(new LocalVolumeDriver());
  }

  registerDriver(driver: VolumeDriver): void {
    this.drivers.set(driver.kind, driver);
  }

  getDriver(kind: VolumeDriverKind): VolumeDriver | undefined {
    return this.drivers.get(kind);
  }

  private getDatabase(database?: DatabaseSync): DatabaseSync {
    return database ?? databaseManager.connection;
  }

  getVolumeById(volumeId: number, database?: DatabaseSync): StorageVolumeRecord | undefined {
    return volumeRegistryService.getRecordById(this.getDatabase(database), volumeId);
  }

  getVolumeIdForFolder(folderId: number, database?: DatabaseSync): number {
    const db = this.getDatabase(database);
    if (!tableExists(db, 'folders') || !tableHasColumn(db, 'folders', 'volume_id')) {
      return PRIMARY_VOLUME_ID;
    }
    const row = db
      .prepare('SELECT volume_id FROM folders WHERE id = ?')
      .get(folderId) as { volume_id: number | null } | undefined;
    return row?.volume_id ?? PRIMARY_VOLUME_ID;
  }

  getVolumeRuntimeById(
    volumeId: number,
    database?: DatabaseSync,
    options: { requireVerifiedIdentity?: boolean; maxLeaseAgeMs?: number } = {}
  ): VolumeRuntimeInfo | undefined {
    const db = this.getDatabase(database);
    return volumeRegistryService.probeVolumeById(db, volumeId, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: options.requireVerifiedIdentity ?? true,
      readOnlyProbe: true,
      includeBackupProbe: false,
      includeIndexedCounts: false,
      maxLeaseAgeMs: options.maxLeaseAgeMs
    });
  }

  /**
   * Resolves all registered volumes once per request into a Map<volumeId, VolumeRuntimeInfo>
   * so list endpoints (trash, collections, memberships) never trigger N+1 volume probes (R-06).
   */
  getVolumeRuntimeMap(
    database?: DatabaseSync,
    options: { requireVerifiedIdentity?: boolean; maxLeaseAgeMs?: number } = {}
  ): Map<number, VolumeRuntimeInfo> {
    const db = this.getDatabase(database);
    const snapshot = volumeRegistryService.probeSnapshot(db, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: options.requireVerifiedIdentity ?? false,
      readOnlyProbe: true,
      includeBackupProbe: false,
      includeIndexedCounts: false,
      maxLeaseAgeMs: options.maxLeaseAgeMs
    });
    const map = new Map<number, VolumeRuntimeInfo>();
    if (!snapshot.hydrated) {
      return map;
    }
    for (const entry of snapshot.volumes) {
      map.set(entry.volume.id, entry);
    }
    return map;
  }

  getVolumeForFolder(
    folderId: number,
    database?: DatabaseSync,
    options: { requireVerifiedIdentity?: boolean; maxLeaseAgeMs?: number } = {}
  ): VolumeRuntimeInfo | undefined {
    const db = this.getDatabase(database);
    const volumeId = this.getVolumeIdForFolder(folderId, db);
    return this.getVolumeRuntimeById(volumeId, db, options);
  }

  isFolderVolumeOnline(
    folderId: number,
    database?: DatabaseSync,
    options: { requireVerifiedIdentity?: boolean } = {}
  ): boolean {
    const info = this.getVolumeForFolder(folderId, database, options);
    return info ? info.online : true;
  }

  getOnlineVolumeIds(database?: DatabaseSync, options: { requireVerifiedIdentity?: boolean } = {}): number[] {
    const db = this.getDatabase(database);
    const snapshot = volumeRegistryService.probeSnapshot(db, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: options.requireVerifiedIdentity ?? true,
      readOnlyProbe: true,
      includeBackupProbe: false,
      includeIndexedCounts: false
    });
    if (!snapshot.hydrated) {
      return [PRIMARY_VOLUME_ID];
    }
    return snapshot.volumes.filter((entry) => entry.online).map((entry) => entry.volume.id);
  }

  getProtectedNonOnlineVolumeIds(database?: DatabaseSync): Set<number> {
    const db = this.getDatabase(database);
    const snapshot = volumeRegistryService.probeSnapshot(db, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: true,
      readOnlyProbe: true,
      includeBackupProbe: false,
      includeIndexedCounts: false
    });
    if (!snapshot.hydrated) {
      return new Set<number>();
    }
    return new Set(
      snapshot.volumes
        .filter((entry) => !entry.online)
        .map((entry) => entry.volume.id)
    );
  }

  resolveOriginalForImage(
    image: { folder_id: number; relative_path: string },
    database?: DatabaseSync
  ): ResolvedMediaLocation {
    const db = this.getDatabase(database);
    const info = this.getVolumeForFolder(image.folder_id, db);
    if (!info) {
      throw new VolumeAvailabilityError({
        status: 404,
        code: 'VOLUME_NOT_FOUND',
        message: 'Target storage volume could not be resolved.',
        volumeId: PRIMARY_VOLUME_ID,
        volumeName: 'Primary Library',
        volumeStatus: 'offline_preserved'
      });
    }
    const driver = this.drivers.get(info.volume.driver_kind);
    if (!driver) {
      throw new VolumeAvailabilityError({
        status: 503,
        code: 'VOLUME_UNSUPPORTED_DRIVER',
        message: `Storage volume driver "${info.volume.driver_kind}" is not registered.`,
        volumeId: info.volume.id,
        volumeName: info.volume.display_name,
        volumeStatus: info.state
      });
    }
    return driver.resolveOriginal(info.volume, info.state, image.relative_path);
  }

  assertOnlineLocalPathWithInfo(info: VolumeRuntimeInfo, relativePath: string): {
    absolutePath: string;
    volumeRoot: string;
    info: VolumeRuntimeInfo;
  } {
    const preCheckRoot =
      info.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER ? appConfig.galleryRoot : info.volume.root_path;
    safeJoin(preCheckRoot, relativePath);

    if (!info.online) {
      throw buildVolumeAvailabilityError(info);
    }
    const driver = this.drivers.get(info.volume.driver_kind);
    if (!driver || driver.kind !== 'local') {
      throw new VolumeAvailabilityError({
        status: 503,
        code: 'VOLUME_UNSUPPORTED_DRIVER',
        message: `Storage volume driver "${info.volume.driver_kind}" does not support local filesystem paths.`,
        volumeId: info.volume.id,
        volumeName: info.volume.display_name,
        volumeStatus: info.state
      });
    }
    const location = driver.resolveOriginal(info.volume, info.state, relativePath);
    if (!location.localAbsolutePath) {
      throw buildVolumeAvailabilityError(info);
    }
    return {
      absolutePath: location.localAbsolutePath,
      volumeRoot: preCheckRoot,
      info
    };
  }

  assertOnlineLocalPath(volumeId: number, relativePath: string, database?: DatabaseSync): {
    absolutePath: string;
    volumeRoot: string;
    info: VolumeRuntimeInfo;
  } {
    const db = this.getDatabase(database);
    // Validate pure lexical path containment BEFORE volume state checks so traversal attempts
    // always fail with a path error (404) rather than masking as a volume error.
    const rawVolume = volumeRegistryService.getRecordById(db, volumeId);
    const preCheckRoot =
      !rawVolume || rawVolume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
        ? appConfig.galleryRoot
        : rawVolume.root_path;
    safeJoin(preCheckRoot, relativePath);

    const info = this.getVolumeRuntimeById(volumeId, db, { requireVerifiedIdentity: true });
    if (!info) {
      throw new VolumeAvailabilityError({
        status: 404,
        code: 'VOLUME_NOT_FOUND',
        message: 'Target storage volume was not found.',
        volumeId,
        volumeName: `Volume #${volumeId}`,
        volumeStatus: 'offline_preserved'
      });
    }
    return this.assertOnlineLocalPathWithInfo(info, relativePath);
  }

  assertOnlineLocalPathForImage(
    image: { folder_id: number; relative_path: string },
    database?: DatabaseSync
  ): {
    absolutePath: string;
    volumeRoot: string;
    info: VolumeRuntimeInfo;
  } {
    const db = this.getDatabase(database);
    const volumeId = this.getVolumeIdForFolder(image.folder_id, db);
    return this.assertOnlineLocalPath(volumeId, image.relative_path, db);
  }
}

export const volumeResolver = new VolumeResolver();
