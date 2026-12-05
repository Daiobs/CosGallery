import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import { registerLibraryIndexResetHook } from '../db/library-reset-hooks.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  computeCanonicalRootKey,
  normalizeVolumeRootPath,
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID,
  type StorageVolumeIdentityMeta
} from '../db/storage-volume-bootstrap.js';
import type { StorageVolumeRecord, VolumeRuntimeState } from '../types/models.js';
import {
  LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
  LIBRARY_IDENTITY_SETTING_KEY,
  LIBRARY_REBUILD_REQUIRED_SETTING_KEY
} from '../constants/app-setting-keys.js';
import {
  formatSanitizedLibraryIdentityReason,
  LIBRARY_IDENTITY_FILE_NAME,
  libraryIdentityService,
  type LibraryIdentityAnchor,
  type LibraryIdentityFileStatus,
  type LibraryIdentityState
} from './library-identity-service.js';
import { verifyBackupTargetMedium } from './backup-target-identity.js';
import { invalidateCrossVolumeStatusCache } from './cross-volume-conflict-service.js';
import {
  validateStorageTopologyV2,
  type StorageTopologyIssue,
  type StorageTopologySnapshotV2
} from './storage-topology-validator.js';

export interface VolumeRuntimeInfo {
  volume: StorageVolumeRecord;
  state: VolumeRuntimeState;
  online: boolean;
  writable: boolean;
  blocked: boolean;
  offlinePreserved: boolean;
  uninitializedMissing: boolean;
  indexedFolderCount: number;
  indexedImageCount: number;
  identityState: LibraryIdentityState;
  identityFileStatus: LibraryIdentityFileStatus;
  anchorVersion: 1 | 2 | null;
  sanitizedReason: string | null;
  topologyIssues: StorageTopologyIssue[];
  pendingDeletionOpsCount: number;
  suggestedNextRootPath: string | null;
}

export interface VolumeRegistrySummary {
  totalEnabled: number;
  online: number;
  offlinePreserved: number;
  blocked: number;
  writableOnline: number;
  disabled: number;
}

export interface BackupStorageProbe {
  available: boolean;
  sanitizedReason: string | null;
}

export interface VolumeRegistrySnapshot {
  hydrated: boolean;
  volumes: VolumeRuntimeInfo[];
  summary: VolumeRegistrySummary;
  globalTopologyBlocked: boolean;
  topologyIssues: StorageTopologyIssue[];
  backupStorage: BackupStorageProbe;
}

export interface ProbeVolumeRegistryOptions {
  inspectDerivativeChildren?: boolean;
  allowV2ReconnectPersist?: boolean;
  readOnlyProbe?: boolean;
  /**
   * When false, reuses an O(1) verified physical lease (dev, ino, mtimeNs, identity file stat,
   * DB identity fingerprint) with ZERO fs.readdirSync calls when the disk is unchanged.
   * When true (health/ready/diagnostics/scanner/GC entry), runs full directory-anchor preflight.
   */
  fullIdentityPreflight?: boolean;
  /**
   * When true (default for all security-critical media, original, lazy-derivative, and GC paths),
   * a missing or invalidated physical lease ALWAYS escalates to full identity preflight instead of
   * inferring online_verified from directory reachability (W6-21-01).
   * Only non-security status/stats/URL-hint paths may explicitly set false; even then, an existing
   * verified lease whose physical (dev, ino, mtimeNs, identity file) changed still escalates, and
   * unverified probes NEVER claim online_verified or overwrite lastVerifiedStates (W6-21-02).
   */
  requireVerifiedIdentity?: boolean;
}

function getErrnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null | undefined)?.code;
}

function parseIdentityMeta(raw: string | null): StorageVolumeIdentityMeta | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as StorageVolumeIdentityMeta;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function probeBackupStorageReadOnly(
  backupRoot = appConfig.backupRoot,
  options: { dbDir?: string; requireDistinctMount?: boolean } = {}
): BackupStorageProbe {
  const resolved = path.resolve(backupRoot);
  const mediumCheck = verifyBackupTargetMedium({
    backupRoot: resolved,
    dbDir: options.dbDir ?? appConfig.dbDir,
    requireDistinctMount: options.requireDistinctMount ?? appConfig.backupRequireMount
  });
  if (!mediumCheck.ok) {
    return {
      available: false,
      sanitizedReason: mediumCheck.sanitizedReason ?? 'Configured backup storage volume is offline or unavailable.'
    };
  }
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return {
        available: false,
        sanitizedReason: 'Configured backup root is not a direct directory.'
      };
    }
    fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
    return { available: true, sanitizedReason: null };
  } catch (error) {
    if (getErrnoCode(error) !== 'ENOENT') {
      return {
        available: false,
        sanitizedReason: 'Configured backup storage is unavailable or inaccessible.'
      };
    }
    const parent = path.dirname(resolved);
    if (!parent || parent === resolved) {
      return {
        available: false,
        sanitizedReason: 'Configured backup storage volume is offline or unavailable.'
      };
    }
    try {
      const parentStat = fs.lstatSync(parent);
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        return {
          available: false,
          sanitizedReason: 'Configured backup storage parent is not a direct directory.'
        };
      }
      fs.accessSync(parent, fs.constants.R_OK | fs.constants.W_OK);
      return { available: true, sanitizedReason: null };
    } catch {
      return {
        available: false,
        sanitizedReason: 'Configured backup storage volume is offline or unavailable.'
      };
    }
  }
}

function readLocalIngestGlobalRoots(database: DatabaseSync): {
  inboxRoot: string | null;
  processingRoot: string | null;
  waitingRoot: string | null;
} {
  if (!tableExists(database, 'app_settings')) {
    return { inboxRoot: null, processingRoot: null, waitingRoot: null };
  }
  let inboxRoot: string | null = null;
  let processingRoot: string | null = null;
  let waitingRoot: string | null = null;
  try {
    const rawIngest = database
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get('local_ingest.settings') as { value: string } | undefined;
    if (rawIngest?.value) {
      const parsed = JSON.parse(rawIngest.value) as Record<string, unknown>;
      if (typeof parsed.inboxRoot === 'string' && parsed.inboxRoot.trim()) {
        inboxRoot = parsed.inboxRoot.trim();
      }
      if (typeof parsed.processingRoot === 'string' && parsed.processingRoot.trim()) {
        processingRoot = parsed.processingRoot.trim();
      }
    }
  } catch {
    // Ignore malformed settings here; dedicated ingest validation reports it.
  }
  try {
    const rawWaiting = database
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get('local-admission.waiting-root.v1') as { value: string } | undefined;
    if (rawWaiting?.value && rawWaiting.value.trim()) {
      waitingRoot = rawWaiting.value.trim();
    }
  } catch {
    // Ignore read errors.
  }
  return { inboxRoot, processingRoot, waitingRoot };
}

interface CachedVolumeIndexedCounts {
  versionKey: string;
  value: {
    folderCounts: Map<number, number>;
    imageCounts: Map<number, number>;
    pendingDeletionCounts: Map<number, number>;
    globalIdentitySettingsKey: string;
  };
}

interface PhysicalRootFingerprint {
  rootDev: bigint;
  rootIno: bigint;
  rootMtimeNs: bigint;
  idFilePresent: boolean;
  idFileDev: bigint | null;
  idFileIno: bigint | null;
  idFileMtimeNs: bigint | null;
  idFileSize: bigint | null;
}

type VerifiedLeasePayload = Pick<
  VolumeRuntimeInfo,
  | 'state'
  | 'online'
  | 'writable'
  | 'blocked'
  | 'offlinePreserved'
  | 'uninitializedMissing'
  | 'identityState'
  | 'identityFileStatus'
  | 'anchorVersion'
  | 'sanitizedReason'
  | 'suggestedNextRootPath'
>;

interface VerifiedVolumeLease {
  canonicalRootKey: string;
  dbFingerprint: string;
  physical: PhysicalRootFingerprint;
  info: VerifiedLeasePayload;
}

function probeIdentityFileStat(effectiveRootPath: string): {
  idFilePresent: boolean;
  idFileDev: bigint | null;
  idFileIno: bigint | null;
  idFileMtimeNs: bigint | null;
  idFileSize: bigint | null;
} {
  try {
    const stat = fs.lstatSync(path.join(effectiveRootPath, LIBRARY_IDENTITY_FILE_NAME), { bigint: true });
    return {
      idFilePresent: true,
      idFileDev: stat.dev,
      idFileIno: stat.ino,
      idFileMtimeNs: stat.mtimeNs,
      idFileSize: stat.size
    };
  } catch {
    return {
      idFilePresent: false,
      idFileDev: null,
      idFileIno: null,
      idFileMtimeNs: null,
      idFileSize: null
    };
  }
}

function physicalFingerprintsMatch(a: PhysicalRootFingerprint, b: PhysicalRootFingerprint): boolean {
  return (
    a.rootDev === b.rootDev &&
    a.rootIno === b.rootIno &&
    a.rootMtimeNs === b.rootMtimeNs &&
    a.idFilePresent === b.idFilePresent &&
    a.idFileDev === b.idFileDev &&
    a.idFileIno === b.idFileIno &&
    a.idFileMtimeNs === b.idFileMtimeNs &&
    a.idFileSize === b.idFileSize
  );
}

const volumeCountsVersionStmtCache = new WeakMap<DatabaseSync, StatementSync>();
const volumeIndexedCountsCache = new WeakMap<DatabaseSync, CachedVolumeIndexedCounts>();

function readVolumeCountsVersionKey(database: DatabaseSync): string | null {
  if ((database as DatabaseSync & { isTransaction?: boolean }).isTransaction !== false) {
    volumeIndexedCountsCache.delete(database);
    return null;
  }
  let stmt = volumeCountsVersionStmtCache.get(database);
  if (!stmt) {
    stmt = database.prepare(
      'SELECT total_changes() AS changes, data_version, schema_version FROM pragma_data_version, pragma_schema_version'
    );
    volumeCountsVersionStmtCache.set(database, stmt);
  }
  const row = stmt.get() as { changes: number; data_version: number; schema_version: number };
  return `${row.changes}:${row.data_version}:${row.schema_version}`;
}

function listVolumeIndexedCounts(database: DatabaseSync): {
  folderCounts: Map<number, number>;
  imageCounts: Map<number, number>;
  pendingDeletionCounts: Map<number, number>;
  globalIdentitySettingsKey: string;
} {
  const versionKey = readVolumeCountsVersionKey(database);
  if (versionKey !== null) {
    const cached = volumeIndexedCountsCache.get(database);
    if (cached && cached.versionKey === versionKey) {
      return cached.value;
    }
  }

  const folderCounts = new Map<number, number>();
  const imageCounts = new Map<number, number>();
  const pendingDeletionCounts = new Map<number, number>();

  if (tableExists(database, 'folders') && tableHasColumn(database, 'folders', 'volume_id')) {
    const folderRows = database
      .prepare(
        `SELECT volume_id, COUNT(*) AS cnt
         FROM folders
         WHERE role = 'normal'
           AND (
             EXISTS (SELECT 1 FROM images i WHERE i.folder_id = folders.id AND i.is_deleted = 0)
             OR EXISTS (SELECT 1 FROM posts p WHERE p.folder_id = folders.id AND p.is_deleted = 0)
           )
         GROUP BY volume_id`
      )
      .all() as Array<{ volume_id: number; cnt: number }>;
    for (const row of folderRows) {
      folderCounts.set(row.volume_id, Number(row.cnt ?? 0));
    }

    const imageRows = database
      .prepare(
        `SELECT f.volume_id, COUNT(*) AS cnt
         FROM images i
         JOIN folders f ON f.id = i.folder_id
         WHERE i.is_deleted = 0 AND i.is_trashed = 0
         GROUP BY f.volume_id`
      )
      .all() as Array<{ volume_id: number; cnt: number }>;
    for (const row of imageRows) {
      imageCounts.set(row.volume_id, Number(row.cnt ?? 0));
    }
  }

  if (tableExists(database, 'removal_operations') && tableHasColumn(database, 'removal_operations', 'volume_id')) {
    const opRows = database
      .prepare(
        `SELECT COALESCE(volume_id, 1) AS volume_id, COUNT(*) AS cnt
         FROM removal_operations
         WHERE state IN ('executing', 'committed', 'cleanup_pending', 'recovery_pending')
         GROUP BY COALESCE(volume_id, 1)`
      )
      .all() as Array<{ volume_id: number; cnt: number }>;
    for (const row of opRows) {
      pendingDeletionCounts.set(row.volume_id, Number(row.cnt ?? 0));
    }
  }

  let globalIdentitySettingsKey = '';
  if (tableExists(database, 'app_settings')) {
    try {
      const settingRows = database
        .prepare('SELECT key, value FROM app_settings WHERE key IN (?, ?, ?) ORDER BY key ASC')
        .all(
          LIBRARY_IDENTITY_SETTING_KEY,
          LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
          LIBRARY_REBUILD_REQUIRED_SETTING_KEY
        ) as Array<{ key: string; value: string }>;
      globalIdentitySettingsKey = settingRows.map((row) => `${row.key}=${row.value}`).join('|');
    } catch {
      globalIdentitySettingsKey = '';
    }
  }

  const value = { folderCounts, imageCounts, pendingDeletionCounts, globalIdentitySettingsKey };
  if (versionKey !== null) {
    volumeIndexedCountsCache.set(database, { versionKey, value });
  }
  return value;
}

class VolumeRegistryService {
  /**
   * Monotonic authoritative states updated ONLY by full identity preflight, explicit offline
   * detection, or admin-disabled state (NEVER clobbered by unverified fast probes — W6-21-02).
   */
  private readonly lastVerifiedStates = new WeakMap<DatabaseSync, Map<number, VolumeRuntimeState>>();
  /**
   * Per-volume O(1) physical verification leases keyed by (dev, ino, mtimeNs, identityFileStat, dbFingerprint).
   * Guarantees hot paths reuse verified identity in O(1) with ZERO readdirSync while immediately
   * detecting any runtime disk swap, directory replacement, or identity-file tamper (W6-21-01).
   */
  private readonly verifiedLeases = new WeakMap<DatabaseSync, Map<number, VerifiedVolumeLease>>();
  /**
   * In-session v2 reconnect self-healed hints so read-only subsequent probes remember the verified
   * (dev, ino) & anchors after an offline_preserved -> online_verified v2 transition while still
   * blocking any subsequent hot-swap to a wrong disk.
   */
  private readonly sessionHealedMeta = new WeakMap<
    DatabaseSync,
    Map<number, { volumeHint: { dev: string; ino: string }; anchorFolders?: LibraryIdentityAnchor[]; persisted: boolean }>
  >();
  private lastSnapshot: VolumeRegistrySnapshot | null = null;

  listRecords(database: DatabaseSync): StorageVolumeRecord[] {
    if (!tableExists(database, 'storage_volumes')) {
      return [];
    }
    return database
      .prepare('SELECT * FROM storage_volumes ORDER BY sort_order ASC, id ASC')
      .all() as unknown as StorageVolumeRecord[];
  }

  getRecordById(database: DatabaseSync, volumeId: number): StorageVolumeRecord | undefined {
    if (!tableExists(database, 'storage_volumes')) {
      return undefined;
    }
    return database
      .prepare('SELECT * FROM storage_volumes WHERE id = ?')
      .get(volumeId) as StorageVolumeRecord | undefined;
  }

  getPrimaryRecord(database: DatabaseSync): StorageVolumeRecord | undefined {
    if (!tableExists(database, 'storage_volumes')) {
      return undefined;
    }
    return (
      database.prepare('SELECT * FROM storage_volumes WHERE is_primary = 1 LIMIT 1').get() ??
      database.prepare('SELECT * FROM storage_volumes WHERE id = ? LIMIT 1').get(PRIMARY_VOLUME_ID)
    ) as StorageVolumeRecord | undefined;
  }

  getLastSnapshot(): VolumeRegistrySnapshot | null {
    return this.lastSnapshot;
  }

  /**
   * Invalidates cached verification leases, monotonic runtime states, and indexed count caches
   * after volume management, drive-letter rebind, or cross-volume creator rebind mutations.
   */
  invalidateCache(database?: DatabaseSync, volumeId?: number): void {
    this.lastSnapshot = null;
    invalidateCrossVolumeStatusCache();
    if (!database) {
      return;
    }
    volumeIndexedCountsCache.delete(database);
    if (volumeId !== undefined) {
      this.lastVerifiedStates.get(database)?.delete(volumeId);
      this.verifiedLeases.get(database)?.delete(volumeId);
      this.sessionHealedMeta.get(database)?.delete(volumeId);
      return;
    }
    this.lastVerifiedStates.delete(database);
    this.verifiedLeases.delete(database);
    this.sessionHealedMeta.delete(database);
  }

  resetForTest(database?: DatabaseSync): void {
    this.invalidateCache(database);
  }

  /**
   * Lock-safe single-volume online verification for GC / deletion critical sections (W6-21-01).
   * Uses the O(1) verified physical lease (rootDev, rootIno, rootMtimeNs, identityFile) and
   * immediately escalates to full identity preflight if the disk changed or was never verified.
   */
  verifyVolumeOnlineUnderLock(database: DatabaseSync, volumeId: number): boolean {
    const snapshot = this.probeSnapshot(database, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: true,
      readOnlyProbe: true
    });
    if (!snapshot.hydrated) {
      return true;
    }
    const entry = snapshot.volumes.find((item) => item.volume.id === volumeId);
    if (!entry) {
      return false;
    }
    return entry.online && !entry.blocked;
  }

  /**
   * Read-only multi-volume runtime probe (Q1=A: performs zero writes to gallery volumes,
   * and zero DB writes unless an explicit offline->online v2 anchor dev/ino self-heal occurs).
   */
  probeSnapshot(
    database: DatabaseSync,
    options: ProbeVolumeRegistryOptions = {}
  ): VolumeRegistrySnapshot {
    const records = this.listRecords(database);
    const backupStorage = probeBackupStorageReadOnly(appConfig.backupRoot);

    if (records.length === 0) {
      const emptySnapshot: VolumeRegistrySnapshot = {
        hydrated: false,
        volumes: [],
        summary: {
          totalEnabled: 0,
          online: 0,
          offlinePreserved: 0,
          blocked: 0,
          writableOnline: 0,
          disabled: 0
        },
        globalTopologyBlocked: false,
        topologyIssues: [],
        backupStorage
      };
      this.lastSnapshot = emptySnapshot;
      return emptySnapshot;
    }

    const globalIngestRoots = readLocalIngestGlobalRoots(database);
    const topologySnapshot: StorageTopologySnapshotV2 = {
      volumes: records
        .filter((record) => record.root_path !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER)
        .map((record) => ({
          volumeId: record.id,
          slug: record.slug,
          label: record.display_name,
          rootPath: record.root_path,
          isEnabled: record.is_enabled === 1,
          waitingRootPath: record.waiting_root_path,
          processingRootPath: record.processing_root_path
        })),
      dataRoot: appConfig.dataRoot,
      dbDir: appConfig.dbDir,
      thumbnailsDir: appConfig.thumbnailsDir,
      previewsDir: appConfig.previewsDir,
      privateDir: path.join(appConfig.dataRoot, 'private'),
      catalogDir: path.join(appConfig.dataRoot, 'catalog'),
      scanErrorReportDir: appConfig.scanErrorReportDir,
      backupRoot: appConfig.backupRoot,
      globalInboxRoot: globalIngestRoots.inboxRoot,
      globalProcessingRoot: globalIngestRoots.processingRoot,
      globalWaitingRoot: globalIngestRoots.waitingRoot
    };

    const topology = validateStorageTopologyV2(topologySnapshot, {
      inspectDerivativeChildren: options.inspectDerivativeChildren ?? false
    });
    const issuesByVolumeId = new Map<number, StorageTopologyIssue[]>();
    for (const issue of topology.issues) {
      if (issue.volumeIds) {
        for (const volId of issue.volumeIds) {
          const list = issuesByVolumeId.get(volId) ?? [];
          list.push(issue);
          issuesByVolumeId.set(volId, list);
        }
      }
    }

    const { folderCounts, imageCounts, pendingDeletionCounts, globalIdentitySettingsKey } = listVolumeIndexedCounts(database);
    let verifiedStateMap = this.lastVerifiedStates.get(database);
    if (!verifiedStateMap) {
      verifiedStateMap = new Map();
      this.lastVerifiedStates.set(database, verifiedStateMap);
    }
    let leaseMap = this.verifiedLeases.get(database);
    if (!leaseMap) {
      leaseMap = new Map();
      this.verifiedLeases.set(database, leaseMap);
    }
    let healedMetaMap = this.sessionHealedMeta.get(database);
    if (!healedMetaMap) {
      healedMetaMap = new Map();
      this.sessionHealedMeta.set(database, healedMetaMap);
    }

    const enabledCount = records.filter((record) => record.is_enabled === 1).length;
    const runtimeVolumes: VolumeRuntimeInfo[] = [];

    for (const record of records) {
      const indexedFolderCount = folderCounts.get(record.id) ?? 0;
      const indexedImageCount = imageCounts.get(record.id) ?? 0;
      const pendingDeletionOpsCount = pendingDeletionCounts.get(record.id) ?? 0;
      const volumeTopologyIssues = issuesByVolumeId.get(record.id) ?? [];
      const parsedMeta = parseIdentityMeta(record.identity_meta_json);
      const prevVerifiedState = verifiedStateMap.get(record.id);
      const dbFingerprint = [
        record.canonical_root_key,
        record.is_enabled,
        record.is_writable,
        record.access_mode,
        record.last_applied_env_root ?? '',
        record.identity_meta_json ?? '',
        indexedFolderCount,
        indexedImageCount,
        pendingDeletionOpsCount,
        globalIdentitySettingsKey
      ].join('#');

      const probeOutcome = this.probeSingleVolume({
        database,
        record,
        enabledCount,
        indexedFolderCount,
        indexedImageCount,
        pendingDeletionOpsCount,
        volumeTopologyIssues,
        parsedMeta,
        healedMeta: healedMetaMap.get(record.id) ?? null,
        existingLease: leaseMap.get(record.id) ?? null,
        dbFingerprint,
        wasPreviouslyOffline: prevVerifiedState === 'offline_preserved',
        allowV2ReconnectPersist: options.allowV2ReconnectPersist ?? !options.readOnlyProbe,
        readOnlyProbe: options.readOnlyProbe ?? true,
        fullIdentityPreflight: options.fullIdentityPreflight ?? true,
        requireVerifiedIdentity: options.requireVerifiedIdentity ?? true
      });
      if (probeOutcome.newLease) {
        leaseMap.set(record.id, probeOutcome.newLease);
      } else if (probeOutcome.clearLease) {
        leaseMap.delete(record.id);
      }
      if (probeOutcome.healedMetaUpdate) {
        healedMetaMap.set(record.id, probeOutcome.healedMetaUpdate);
      }
      if (probeOutcome.commitVerifiedState) {
        verifiedStateMap.set(record.id, probeOutcome.info.state);
      }
      runtimeVolumes.push(probeOutcome.info);
    }

    const summary: VolumeRegistrySummary = {
      totalEnabled: runtimeVolumes.filter((item) => item.volume.is_enabled === 1).length,
      online: runtimeVolumes.filter((item) => item.volume.is_enabled === 1 && item.online).length,
      offlinePreserved: runtimeVolumes.filter((item) => item.volume.is_enabled === 1 && item.offlinePreserved).length,
      blocked: runtimeVolumes.filter((item) => item.volume.is_enabled === 1 && item.blocked).length,
      writableOnline: runtimeVolumes.filter((item) => item.volume.is_enabled === 1 && item.online && item.writable).length,
      disabled: runtimeVolumes.filter((item) => item.volume.is_enabled === 0).length
    };

    const snapshot: VolumeRegistrySnapshot = {
      hydrated: true,
      volumes: runtimeVolumes,
      summary,
      globalTopologyBlocked: topology.globalTopologyBlocked,
      topologyIssues: topology.issues,
      backupStorage
    };
    this.lastSnapshot = snapshot;
    return snapshot;
  }

  private probeSingleVolume(input: {
    database: DatabaseSync;
    record: StorageVolumeRecord;
    enabledCount: number;
    indexedFolderCount: number;
    indexedImageCount: number;
    pendingDeletionOpsCount: number;
    volumeTopologyIssues: StorageTopologyIssue[];
    parsedMeta: StorageVolumeIdentityMeta | null;
    healedMeta: { volumeHint: { dev: string; ino: string }; anchorFolders?: LibraryIdentityAnchor[]; persisted: boolean } | null;
    existingLease: VerifiedVolumeLease | null;
    dbFingerprint: string;
    wasPreviouslyOffline: boolean;
    allowV2ReconnectPersist: boolean;
    readOnlyProbe: boolean;
    fullIdentityPreflight: boolean;
    requireVerifiedIdentity: boolean;
  }): {
    info: VolumeRuntimeInfo;
    newLease?: VerifiedVolumeLease;
    clearLease?: boolean;
    commitVerifiedState: boolean;
    healedMetaUpdate?: { volumeHint: { dev: string; ino: string }; anchorFolders?: LibraryIdentityAnchor[]; persisted: boolean };
  } {
    const {
      database,
      record,
      enabledCount,
      indexedFolderCount,
      indexedImageCount,
      pendingDeletionOpsCount,
      volumeTopologyIssues,
      parsedMeta,
      healedMeta,
      existingLease,
      dbFingerprint,
      wasPreviouslyOffline,
      allowV2ReconnectPersist,
      readOnlyProbe,
      fullIdentityPreflight,
      requireVerifiedIdentity
    } = input;

    const base: Omit<
      VolumeRuntimeInfo,
      'state' | 'online' | 'writable' | 'blocked' | 'offlinePreserved' | 'uninitializedMissing' | 'identityState' | 'identityFileStatus' | 'anchorVersion' | 'sanitizedReason' | 'suggestedNextRootPath'
    > = {
      volume: record,
      indexedFolderCount,
      indexedImageCount,
      topologyIssues: volumeTopologyIssues,
      pendingDeletionOpsCount
    };

    // 1. Admin disabled volume -> frozen read-only (#3=A).
    if (record.is_enabled === 0) {
      return {
        info: {
          ...base,
          state: 'disabled',
          online: false,
          writable: false,
          blocked: false,
          offlinePreserved: false,
          uninitializedMissing: false,
          identityState: 'verified',
          identityFileStatus: 'absent',
          anchorVersion: parsedMeta?.anchorVersion ?? null,
          sanitizedReason: 'Volume synchronization and writes are paused (frozen read-only).',
          suggestedNextRootPath: null
        },
        clearLease: true,
        commitVerifiedState: true
      };
    }

    // 2. Unsupported driver fail-closed (Wave 6 only registers 'local').
    if (record.driver_kind !== 'local') {
      return {
        info: {
          ...base,
          state: 'identity_mismatch_blocked',
          online: false,
          writable: false,
          blocked: true,
          offlinePreserved: false,
          uninitializedMissing: false,
          identityState: 'unverified',
          identityFileStatus: 'absent',
          anchorVersion: null,
          sanitizedReason: `Unsupported storage volume driver: ${record.driver_kind}.`,
          suggestedNextRootPath: null
        },
        clearLease: true,
        commitVerifiedState: true
      };
    }

    // 3. Per-volume topology overlap / disk-root / symlink violation.
    if (volumeTopologyIssues.length > 0) {
      return {
        info: {
          ...base,
          state: 'overlap_blocked',
          online: false,
          writable: false,
          blocked: true,
          offlinePreserved: false,
          uninitializedMissing: false,
          identityState: 'topology_invalid',
          identityFileStatus: 'absent',
          anchorVersion: parsedMeta?.anchorVersion ?? null,
          sanitizedReason: `Storage topology validation failed: ${volumeTopologyIssues.map((i) => i.sanitizedMessage).join(' | ')}`,
          suggestedNextRootPath: null
        },
        clearLease: true,
        commitVerifiedState: true
      };
    }

    // 4. Primary volume .env GALLERY_ROOT vs DB root_path disambiguation (RFC §2.3 #1).
    const isPrimary = record.is_primary === 1;
    let suggestedNextRootPath: string | null = null;
    if (isPrimary && record.last_applied_env_root) {
      const envKey = computeCanonicalRootKey(appConfig.galleryRoot);
      const lastEnvKey = computeCanonicalRootKey(record.last_applied_env_root);
      if (envKey !== lastEnvKey && envKey !== record.canonical_root_key && (indexedFolderCount > 0 || indexedImageCount > 0)) {
        suggestedNextRootPath = normalizeVolumeRootPath(appConfig.galleryRoot);
        return {
          info: {
            ...base,
            state: 'drive_letter_rebind_required',
            online: false,
            writable: false,
            blocked: true,
            offlinePreserved: false,
            uninitializedMissing: false,
            identityState: 'relocation_required',
            identityFileStatus: 'absent',
            anchorVersion: parsedMeta?.anchorVersion ?? null,
            sanitizedReason: formatSanitizedLibraryIdentityReason('relocation_required'),
            suggestedNextRootPath
          },
          clearLease: true,
          commitVerifiedState: true
        };
      }
    }

    // 5. Read-only O(1) filesystem reachability + physical fingerprint probe (ZERO mkdirSync / writes / readdirSync).
    const effectiveRootPath =
      record.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER ? appConfig.galleryRoot : record.root_path;
    let rootStat: fs.BigIntStats;
    try {
      rootStat = fs.lstatSync(effectiveRootPath, { bigint: true });
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return {
          info: {
            ...base,
            state: 'overlap_blocked',
            online: false,
            writable: false,
            blocked: true,
            offlinePreserved: false,
            uninitializedMissing: false,
            identityState: 'topology_invalid',
            identityFileStatus: 'absent',
            anchorVersion: parsedMeta?.anchorVersion ?? null,
            sanitizedReason: formatSanitizedLibraryIdentityReason('topology_invalid'),
            suggestedNextRootPath: null
          },
          clearLease: true,
          commitVerifiedState: true
        };
      }
      if (!fs.statSync(effectiveRootPath).isDirectory()) {
        return {
          info: {
            ...base,
            state: 'overlap_blocked',
            online: false,
            writable: false,
            blocked: true,
            offlinePreserved: false,
            uninitializedMissing: false,
            identityState: 'topology_invalid',
            identityFileStatus: 'absent',
            anchorVersion: parsedMeta?.anchorVersion ?? null,
            sanitizedReason: formatSanitizedLibraryIdentityReason('topology_invalid'),
            suggestedNextRootPath: null
          },
          clearLease: true,
          commitVerifiedState: true
        };
      }
      fs.accessSync(effectiveRootPath, fs.constants.R_OK);
    } catch (error) {
      const code = getErrnoCode(error);
      const hasIndexedOrKnownData =
        indexedFolderCount > 0 ||
        indexedImageCount > 0 ||
        pendingDeletionOpsCount > 0 ||
        record.last_verified_at !== null ||
        record.last_seen_online_at !== null ||
        (!isPrimary && enabledCount >= 2);
      if ((code === 'ENOENT' || code === 'ENOTDIR') && hasIndexedOrKnownData) {
        return {
          info: {
            ...base,
            state: 'offline_preserved',
            online: false,
            writable: false,
            blocked: false,
            offlinePreserved: true,
            uninitializedMissing: false,
            identityState: 'missing_root',
            identityFileStatus: 'absent',
            anchorVersion: parsedMeta?.anchorVersion ?? null,
            sanitizedReason: 'Storage volume is offline; cached metadata and derivatives remain readable.',
            suggestedNextRootPath: null
          },
          clearLease: true,
          commitVerifiedState: true
        };
      }
      return {
        info: {
          ...base,
          state: 'offline_preserved',
          online: false,
          writable: false,
          blocked: false,
          offlinePreserved: false,
          uninitializedMissing: true,
          identityState: 'missing_root',
          identityFileStatus: 'absent',
          anchorVersion: parsedMeta?.anchorVersion ?? null,
          sanitizedReason: formatSanitizedLibraryIdentityReason('missing_root'),
          suggestedNextRootPath: null
        },
        clearLease: true,
        commitVerifiedState: false
      };
    }

    const canWrite = record.is_writable === 1 && record.access_mode === 'read_write';
    const currentPhysical: PhysicalRootFingerprint = {
      rootDev: rootStat.dev,
      rootIno: rootStat.ino,
      rootMtimeNs: rootStat.mtimeNs,
      ...probeIdentityFileStat(effectiveRootPath)
    };

    const leaseMatches =
      existingLease !== null &&
      existingLease.canonicalRootKey === record.canonical_root_key &&
      existingLease.dbFingerprint === dbFingerprint &&
      physicalFingerprintsMatch(existingLease.physical, currentPhysical);

    // Fast path 1 (O(1) verified physical lease hit, ZERO fs.readdirSync):
    // Reuses the exact verified state (whether online_verified OR identity_mismatch_blocked) ONLY while
    // (rootDev, rootIno, rootMtimeNs, identityFileStat, dbFingerprint) remain byte-for-byte identical.
    if (!fullIdentityPreflight && leaseMatches) {
      return {
        info: {
          ...base,
          ...existingLease.info,
          writable: existingLease.info.online ? canWrite : false
        },
        commitVerifiedState: false
      };
    }

    // Fast path 2 (non-security status/stats/URL-hint only, when NO verified lease exists yet):
    // Never runs fs.readdirSync, NEVER claims online_verified, NEVER writes a verified lease, and
    // NEVER overwrites lastVerifiedStates (so offline_preserved preserves wasPreviouslyOffline for W6-21-02).
    // Note: if an existing lease WAS present and its physical fingerprint CHANGED, we intentionally
    // fall through to Step 6 full identity preflight to catch runtime disk swaps immediately!
    if (!fullIdentityPreflight && !requireVerifiedIdentity && existingLease === null) {
      if (wasPreviouslyOffline) {
        return {
          info: {
            ...base,
            state: 'offline_preserved',
            online: false,
            writable: false,
            blocked: false,
            offlinePreserved: true,
            uninitializedMissing: false,
            identityState: 'unverified',
            identityFileStatus: 'absent',
            anchorVersion: parsedMeta?.anchorVersion ?? null,
            sanitizedReason: 'Volume reappeared and awaits full identity verification.',
            suggestedNextRootPath: null
          },
          commitVerifiedState: false
        };
      }
      return {
        info: {
          ...base,
          state: 'online_uninitialized',
          online: true,
          writable: canWrite,
          blocked: false,
          offlinePreserved: false,
          uninitializedMissing: false,
          identityState: 'unverified',
          identityFileStatus: 'absent',
          anchorVersion: parsedMeta?.anchorVersion ?? null,
          sanitizedReason: null,
          suggestedNextRootPath: null
        },
        commitVerifiedState: false
      };
    }

    // 6. Per-volume full identity preflight (v1/v2 anchor + partitioned DB projection + smooth reconnect).
    const effectiveStoredMeta: StorageVolumeIdentityMeta | null = healedMeta
      ? {
          ...(parsedMeta ?? {}),
          anchorVersion: 2,
          volumeHint: healedMeta.volumeHint,
          ...(healedMeta.anchorFolders ? { anchorFolders: healedMeta.anchorFolders } : {})
        }
      : parsedMeta;

    const preflight = libraryIdentityService.preflight({
      database,
      galleryRoot: effectiveRootPath,
      volumeId: record.id,
      volumeUuid: record.volume_uuid,
      isPrimary,
      storedVolumeMeta: effectiveStoredMeta,
      wasPreviouslyOffline,
      readOnlyProbe
    });

    const anchorVersion = preflight.identityFileVersion ?? effectiveStoredMeta?.anchorVersion ?? null;

    let healedMetaUpdate:
      | { volumeHint: { dev: string; ino: string }; anchorFolders?: LibraryIdentityAnchor[]; persisted: boolean }
      | undefined;
    if (preflight.volumeHintRefreshed) {
      let persisted = false;
      if (allowV2ReconnectPersist) {
        this.persistRefreshedVolumeHintBestEffort(
          database,
          record.id,
          effectiveStoredMeta,
          preflight.volumeHintRefreshed,
          preflight.anchorFoldersRefreshed ?? undefined
        );
        persisted = true;
      }
      healedMetaUpdate = {
        volumeHint: preflight.volumeHintRefreshed,
        ...(preflight.anchorFoldersRefreshed ? { anchorFolders: preflight.anchorFoldersRefreshed } : {}),
        persisted
      };
    } else if (preflight.state === 'verified' && healedMeta && !healedMeta.persisted && allowV2ReconnectPersist) {
      this.persistRefreshedVolumeHintBestEffort(
        database,
        record.id,
        parsedMeta,
        healedMeta.volumeHint,
        healedMeta.anchorFolders
      );
      healedMetaUpdate = {
        ...healedMeta,
        persisted: true
      };
    }

    let leasePayload: VerifiedLeasePayload;
    switch (preflight.state) {
      case 'verified':
        leasePayload = {
          state: 'online_verified',
          online: true,
          writable: canWrite,
          blocked: false,
          offlinePreserved: false,
          uninitializedMissing: false,
          identityState: 'verified',
          identityFileStatus: preflight.identityFileStatus,
          anchorVersion,
          sanitizedReason: null,
          suggestedNextRootPath: null
        };
        break;
      case 'uninitialized':
        leasePayload = {
          state: 'online_uninitialized',
          online: true,
          writable: canWrite,
          blocked: false,
          offlinePreserved: false,
          uninitializedMissing: false,
          identityState: 'uninitialized',
          identityFileStatus: preflight.identityFileStatus,
          anchorVersion,
          sanitizedReason: null,
          suggestedNextRootPath: null
        };
        break;
      case 'empty_mismatch':
        leasePayload = {
          state: 'empty_review_blocked',
          online: false,
          writable: false,
          blocked: true,
          offlinePreserved: false,
          uninitializedMissing: false,
          identityState: 'empty_mismatch',
          identityFileStatus: preflight.identityFileStatus,
          anchorVersion,
          sanitizedReason: preflight.sanitizedReason,
          suggestedNextRootPath: null
        };
        break;
      case 'relocation_required':
        leasePayload = {
          state: 'drive_letter_rebind_required',
          online: false,
          writable: false,
          blocked: true,
          offlinePreserved: false,
          uninitializedMissing: false,
          identityState: 'relocation_required',
          identityFileStatus: preflight.identityFileStatus,
          anchorVersion,
          sanitizedReason: preflight.sanitizedReason,
          suggestedNextRootPath: null
        };
        break;
      case 'topology_invalid':
        leasePayload = {
          state: 'overlap_blocked',
          online: false,
          writable: false,
          blocked: true,
          offlinePreserved: false,
          uninitializedMissing: false,
          identityState: 'topology_invalid',
          identityFileStatus: preflight.identityFileStatus,
          anchorVersion,
          sanitizedReason: preflight.sanitizedReason,
          suggestedNextRootPath: null
        };
        break;
      case 'missing_root': {
        const hasIndexedOrKnownData =
          indexedFolderCount > 0 || indexedImageCount > 0 || record.last_verified_at !== null;
        return {
          info: {
            ...base,
            state: 'offline_preserved',
            online: false,
            writable: false,
            blocked: false,
            offlinePreserved: hasIndexedOrKnownData,
            uninitializedMissing: !hasIndexedOrKnownData,
            identityState: 'missing_root',
            identityFileStatus: preflight.identityFileStatus,
            anchorVersion,
            sanitizedReason: hasIndexedOrKnownData
              ? 'Storage volume is offline; cached metadata and derivatives remain readable.'
              : preflight.sanitizedReason,
            suggestedNextRootPath: null
          },
          clearLease: true,
          commitVerifiedState: hasIndexedOrKnownData
        };
      }
      case 'identity_mismatch':
      case 'unverified':
      default:
        leasePayload = {
          state: 'identity_mismatch_blocked',
          online: false,
          writable: false,
          blocked: true,
          offlinePreserved: false,
          uninitializedMissing: false,
          identityState: preflight.state,
          identityFileStatus: preflight.identityFileStatus,
          anchorVersion,
          sanitizedReason: preflight.sanitizedReason,
          suggestedNextRootPath: null
        };
        break;
    }

    return {
      info: {
        ...base,
        ...leasePayload
      },
      newLease: {
        canonicalRootKey: record.canonical_root_key,
        dbFingerprint,
        physical: currentPhysical,
        info: leasePayload
      },
      commitVerifiedState: true,
      healedMetaUpdate
    };
  }

  private persistRefreshedVolumeHintBestEffort(
    database: DatabaseSync,
    volumeId: number,
    existingMeta: StorageVolumeIdentityMeta | null,
    nextHint: { dev: string; ino: string },
    nextAnchorFolders?: LibraryIdentityAnchor[]
  ): void {
    try {
      const updatedMeta: StorageVolumeIdentityMeta = {
        ...(existingMeta ?? {}),
        anchorVersion: 2,
        volumeHint: nextHint,
        ...(nextAnchorFolders && nextAnchorFolders.length > 0 ? { anchorFolders: nextAnchorFolders } : {})
      };
      database
        .prepare('UPDATE storage_volumes SET identity_meta_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(JSON.stringify(updatedMeta), volumeId);
    } catch {
      // Read-only or busy DB must not fail an online health probe.
    }
  }
}

export const volumeRegistryService = new VolumeRegistryService();
registerLibraryIndexResetHook((database) => {
  volumeRegistryService.resetForTest(database);
});
