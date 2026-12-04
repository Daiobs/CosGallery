import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { buildInfo } from '../build-info.js';
import { appConfig } from '../config/env.js';
import { databaseManager } from '../db/database.js';
import { resolvePersistenceMode, type PersistenceMode } from '../db/database-open-guard.js';
import { readRecoveryPoints } from './application-recovery-core.js';
import { authService, type AuthIntegrityState } from './auth-service.js';
import {
  formatSanitizedLibraryIdentityReason,
  isBlockingLibraryIdentityState,
  libraryIdentityService,
  type LibraryIdentityState
} from './library-identity-service.js';
import { getResourceCatalogUpdaterStatus } from './resource-catalog-updater.js';
import {
  permanentDeletionService,
  type PermanentDeletionRecoveryStatus
} from './permanent-deletion-service.js';
import { scannerService } from './scanner-service.js';
import { shutdownCoordinator } from './shutdown-coordinator.js';
import { storageService, type StorageState } from './storage-service.js';

export const DEFAULT_LOW_SPACE_WARNING_BYTES = 5 * 1024 * 1024 * 1024;

export type ReadinessState = 'ready' | 'degraded' | 'draining';
export type DiagnosticVolumeRole = 'gallery' | 'database' | 'thumbnails' | 'previews' | 'backup';

export interface RuntimeAlignmentInfo {
  nodeVersion: string;
  buildNodeVersion: string | null;
  majorAligned: boolean;
}

export interface SystemHealthEvaluation {
  storageState: StorageState;
  persistenceMode: PersistenceMode;
  usingInMemoryDatabase: boolean;
  authState: AuthIntegrityState;
  databaseWritable: boolean;
  libraryIdentityState: LibraryIdentityState;
  libraryAvailable: boolean;
  draining: boolean;
  libraryReadable: boolean;
  libraryMutationsAllowed: boolean;
  readiness: ReadinessState;
  reason: string | null;
  readyReason: string | null;
  runtime: RuntimeAlignmentInfo;
}

export interface DiagnosticVolumeInfo {
  role: DiagnosticVolumeRole;
  available: boolean;
  freeBytes: number | null;
  totalBytes: number | null;
  lowSpaceWarning: boolean;
}

export interface AdminDiagnosticsSnapshot {
  generatedAt: string;
  readiness: ReadinessState;
  draining: boolean;
  persistence: {
    mode: PersistenceMode;
    writable: boolean;
    usingInMemoryDatabase: boolean;
    errorCode: string | null;
    databaseSizeBytes: number | null;
  };
  library: {
    available: boolean;
    identityState: LibraryIdentityState;
    rebuildRequired: boolean;
    topologyValid: boolean;
    topologyIssueCount: number;
    sanitizedReason: string | null;
  };
  auth: {
    state: AuthIntegrityState;
    enabled: boolean;
    corrupt: boolean;
  };
  runtime: RuntimeAlignmentInfo & {
    appVersion: string;
    commit: string | null;
    dirty: boolean | null;
    builtAt: string | null;
  };
  catalog: {
    updaterRunning: boolean;
    updaterStopping: boolean;
    restartScheduled: boolean;
    publication: number | null;
    totalCreators: number;
    pendingCreators: number;
    failedCreators: number;
    latestGeneratedAt: string | null;
    lastPublishedAt: string | null;
    lastFailureAt: string | null;
  };
  operations: {
    scanRunning: boolean;
    activeLocalIngestJobs: number;
    activeLocalAdmissionBatches: number;
    activeLocalReviewSessions: number;
    pendingRemovalOperations: number;
    activeMediaTrashCount: number;
    activeWorkRemovalTrashCount: number;
  };
  deletionRecovery: PermanentDeletionRecoveryStatus;
  recoveryPoints: {
    autoEnabled: boolean;
    totalCount: number;
    dailyCount: number;
    nonDailyCount: number;
    latestCreatedAt: string | null;
  };
  volumes: DiagnosticVolumeInfo[];
}

export interface AdminDiagnosticsOptions {
  lowSpaceThresholdBytes?: number;
  statfsImpl?: typeof fs.statfs;
}

function parseNodeMajor(version: string | null | undefined): number | null {
  if (typeof version !== 'string') {
    return null;
  }
  const match = /^v?(\d+)\./.exec(version.trim());
  return match ? Number(match[1]) : null;
}

export function getRuntimeAlignmentInfo(
  nodeVersion: string = process.version,
  buildNodeVersion: string | null = buildInfo.node ?? null
): RuntimeAlignmentInfo {
  const runtimeMajor = parseNodeMajor(nodeVersion);
  const buildMajor = parseNodeMajor(buildNodeVersion);
  const majorAligned =
    buildNodeVersion === null || buildMajor === null || runtimeMajor === null
      ? true
      : runtimeMajor === buildMajor;

  return {
    nodeVersion,
    buildNodeVersion,
    majorAligned
  };
}

export function evaluateSystemHealthSnapshot(): SystemHealthEvaluation {
  const storageState = storageService.getState({ forceRefresh: true });
  const persistenceMode = resolvePersistenceMode(storageState);
  const usingInMemoryDatabase = storageState.usingInMemoryDatabase;
  const authState = authService.getAuthState();
  const databaseWritable = persistenceMode === 'persistent' && !usingInMemoryDatabase;
  const baseLibraryAvailable = storageState.libraryAvailable;

  let libraryIdentityState: LibraryIdentityState;
  if (!baseLibraryAvailable) {
    libraryIdentityState =
      storageState.galleryRootStatus === 'ok'
        ? 'unverified'
        : (storageState.galleryRootStatus ?? 'missing_root');
  } else if (persistenceMode === 'blocked') {
    libraryIdentityState = 'unverified';
  } else {
    libraryIdentityState = libraryIdentityService.preflight().state;
  }

  const identityBlocking = isBlockingLibraryIdentityState(libraryIdentityState);
  const libraryAvailable = baseLibraryAvailable && !identityBlocking;
  const draining = shutdownCoordinator.isDraining();
  const libraryReadable = libraryAvailable && persistenceMode !== 'blocked' && authState !== 'corrupt';
  const libraryMutationsAllowed = databaseWritable && libraryAvailable && authState !== 'corrupt' && !draining;
  const readiness: ReadinessState = draining
    ? 'draining'
    : (databaseWritable && libraryAvailable && authState !== 'corrupt' ? 'ready' : 'degraded');

  const reason = persistenceMode === 'blocked'
    ? 'Configured database is unavailable.'
    : !baseLibraryAvailable
      ? (storageState.galleryRootStatus === 'topology_invalid'
          ? formatSanitizedLibraryIdentityReason('topology_invalid')
          : 'Configured library storage is unavailable.')
      : !libraryAvailable
        ? (formatSanitizedLibraryIdentityReason(libraryIdentityState) ?? 'Configured library storage is unavailable.')
        : usingInMemoryDatabase
          ? 'Configured database is running in non-persistent memory mode.'
          : null;

  const readyReason = readiness === 'ready'
    ? null
    : draining
      ? 'Service is draining active work before shutdown.'
      : authState === 'corrupt'
        ? 'Authentication configuration is invalid or corrupted.'
        : (reason ?? 'Service is running in degraded mode.');

  return {
    storageState,
    persistenceMode,
    usingInMemoryDatabase,
    authState,
    databaseWritable,
    libraryIdentityState,
    libraryAvailable,
    draining,
    libraryReadable,
    libraryMutationsAllowed,
    readiness,
    reason,
    readyReason,
    runtime: getRuntimeAlignmentInfo()
  };
}

function tableExists(database: DatabaseSync, tableName: string): boolean {
  const row = database
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { found: number } | undefined;
  return row?.found === 1;
}

function safeCount(database: DatabaseSync | null, tableName: string, sql: string): number {
  if (!database) {
    return 0;
  }
  try {
    if (!tableExists(database, tableName)) {
      return 0;
    }
    const row = database.prepare(sql).get() as { count: number } | undefined;
    return Number(row?.count ?? 0);
  } catch {
    return 0;
  }
}

function readCatalogDatabaseMetrics(database: DatabaseSync | null): {
  publication: number | null;
  totalCreators: number;
  pendingCreators: number;
  failedCreators: number;
  latestGeneratedAt: string | null;
} {
  if (!database) {
    return {
      publication: null,
      totalCreators: 0,
      pendingCreators: 0,
      failedCreators: 0,
      latestGeneratedAt: null
    };
  }

  let publication: number | null = null;
  let totalCreators = 0;
  let pendingCreators = 0;
  let failedCreators = 0;
  let latestGeneratedAt: string | null = null;

  try {
    if (tableExists(database, 'resource_catalog_meta')) {
      const meta = database
        .prepare('SELECT publication FROM resource_catalog_meta WHERE id = 1')
        .get() as { publication: number } | undefined;
      if (meta && typeof meta.publication === 'number') {
        publication = meta.publication;
      }
    }
  } catch {
    // Ignore read error when database is degraded or uninitialized.
  }

  try {
    if (tableExists(database, 'resource_catalog_state')) {
      const stats = database
        .prepare(
          `SELECT
             COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN generation <> built_generation THEN 1 ELSE 0 END), 0) AS pending,
             COALESCE(SUM(CASE WHEN last_error IS NOT NULL THEN 1 ELSE 0 END), 0) AS failed,
             MAX(generated_at) AS latest_generated_at
           FROM resource_catalog_state`
        )
        .get() as
        | {
            total: number;
            pending: number;
            failed: number;
            latest_generated_at: string | null;
          }
        | undefined;
      if (stats) {
        totalCreators = Number(stats.total ?? 0);
        pendingCreators = Number(stats.pending ?? 0);
        failedCreators = Number(stats.failed ?? 0);
        latestGeneratedAt = typeof stats.latest_generated_at === 'string' ? stats.latest_generated_at : null;
      }
    }
  } catch {
    // Ignore read error when database is degraded or uninitialized.
  }

  return {
    publication,
    totalCreators,
    pendingCreators,
    failedCreators,
    latestGeneratedAt
  };
}

function readRecoveryPointsSummary(): AdminDiagnosticsSnapshot['recoveryPoints'] {
  const autoEnabled = appConfig.backupAutomatic.enabled;
  try {
    const points = readRecoveryPoints(appConfig.backupRoot);
    const totalCount = points.length;
    const dailyCount = points.filter((point) => point.reason === 'daily').length;
    const nonDailyCount = totalCount - dailyCount;
    const latestCreatedAt = points[0]?.completedAt ?? null;
    return {
      autoEnabled,
      totalCount,
      dailyCount,
      nonDailyCount,
      latestCreatedAt
    };
  } catch {
    return {
      autoEnabled,
      totalCount: 0,
      dailyCount: 0,
      nonDailyCount: 0,
      latestCreatedAt: null
    };
  }
}

async function probeVolumeSpace(
  role: DiagnosticVolumeRole,
  targetPath: string,
  allowParentFallback: boolean,
  lowSpaceThresholdBytes: number,
  statfsImpl: typeof fs.statfs
): Promise<DiagnosticVolumeInfo> {
  const tryStatfs = async (candidate: string): Promise<DiagnosticVolumeInfo> => {
    const stats = await statfsImpl(candidate);
    const blockSize = Number(stats.bsize);
    const availableBlocks = Number(stats.bavail);
    const totalBlocks = Number(stats.blocks);
    const freeBytes =
      Number.isFinite(blockSize) && Number.isFinite(availableBlocks)
        ? Math.max(0, Math.round(blockSize * availableBlocks))
        : null;
    const totalBytes =
      Number.isFinite(blockSize) && Number.isFinite(totalBlocks)
        ? Math.max(0, Math.round(blockSize * totalBlocks))
        : null;
    return {
      role,
      available: true,
      freeBytes,
      totalBytes,
      lowSpaceWarning: freeBytes !== null && freeBytes < lowSpaceThresholdBytes
    };
  };

  try {
    return await tryStatfs(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (allowParentFallback && code === 'ENOENT') {
      const parentPath = path.dirname(path.resolve(targetPath));
      if (parentPath && parentPath !== path.resolve(targetPath)) {
        try {
          return await tryStatfs(parentPath);
        } catch {
          // Fall through to unavailable result.
        }
      }
    }
    return {
      role,
      available: false,
      freeBytes: null,
      totalBytes: null,
      lowSpaceWarning: false
    };
  }
}

export async function getAdminDiagnostics(
  options: AdminDiagnosticsOptions = {}
): Promise<AdminDiagnosticsSnapshot> {
  const health = evaluateSystemHealthSnapshot();
  const lowSpaceThresholdBytes = options.lowSpaceThresholdBytes ?? DEFAULT_LOW_SPACE_WARNING_BYTES;
  const statfsImpl = options.statfsImpl ?? fs.statfs;

  let databaseSizeBytes: number | null = null;
  if (
    health.persistenceMode === 'persistent' &&
    !health.usingInMemoryDatabase &&
    health.storageState.databasePath &&
    health.storageState.databasePath !== ':memory:'
  ) {
    try {
      const stat = await fs.stat(health.storageState.databasePath);
      if (stat.isFile()) {
        databaseSizeBytes = stat.size;
      }
    } catch {
      databaseSizeBytes = null;
    }
  }

  let database: DatabaseSync | null = null;
  if (health.persistenceMode !== 'blocked') {
    try {
      database = databaseManager.connection;
    } catch {
      database = null;
    }
  }

  let rebuildRequired = false;
  if (database) {
    try {
      rebuildRequired = scannerService.isLibraryRebuildRequired();
    } catch {
      rebuildRequired = false;
    }
  }

  const topologyIssues = health.storageState.topologyIssues ?? [];
  const topologyValid =
    health.storageState.galleryRootStatus !== 'topology_invalid' &&
    health.libraryIdentityState !== 'topology_invalid' &&
    topologyIssues.length === 0;
  const topologyIssueCount = topologyIssues.length > 0 ? topologyIssues.length : (topologyValid ? 0 : 1);

  const updaterStatus = getResourceCatalogUpdaterStatus();
  const catalogMetrics = readCatalogDatabaseMetrics(database);

  let scanRunning = false;
  try {
    scanRunning = scannerService.getProgress().isScanning;
  } catch {
    scanRunning = false;
  }

  const operations = {
    scanRunning,
    activeLocalIngestJobs: safeCount(
      database,
      'local_ingest_jobs',
      "SELECT COUNT(*) AS count FROM local_ingest_jobs WHERE status IN ('queued', 'running', 'reconciling')"
    ),
    activeLocalAdmissionBatches: safeCount(
      database,
      'local_admission_web_batches',
      "SELECT COUNT(*) AS count FROM local_admission_web_batches WHERE state IN ('queued', 'running')"
    ),
    activeLocalReviewSessions: safeCount(
      database,
      'local_review_web_sessions',
      "SELECT COUNT(*) AS count FROM local_review_web_sessions WHERE status IN ('preparing', 'submitted', 'running')"
    ),
    pendingRemovalOperations: safeCount(
      database,
      'removal_operations',
      "SELECT COUNT(*) AS count FROM removal_operations WHERE state IN ('executing', 'committed', 'cleanup_pending', 'recovery_pending')"
    ),
    activeMediaTrashCount: safeCount(
      database,
      'media_trash_entries',
      'SELECT COUNT(*) AS count FROM media_trash_entries WHERE active = 1'
    ),
    activeWorkRemovalTrashCount: safeCount(
      database,
      'work_removals',
      "SELECT COUNT(*) AS count FROM work_removals WHERE state = 'trashed'"
    )
  };

  const recoveryPoints = readRecoveryPointsSummary();

  const volumeSpecs: Array<{ role: DiagnosticVolumeRole; dirPath: string; allowParentFallback: boolean }> = [
    { role: 'gallery', dirPath: appConfig.galleryRoot, allowParentFallback: false },
    { role: 'database', dirPath: appConfig.dbDir, allowParentFallback: false },
    { role: 'thumbnails', dirPath: appConfig.thumbnailsDir, allowParentFallback: true },
    { role: 'previews', dirPath: appConfig.previewsDir, allowParentFallback: true },
    { role: 'backup', dirPath: appConfig.backupRoot, allowParentFallback: true }
  ];

  const volumes = await Promise.all(
    volumeSpecs.map((spec) =>
      probeVolumeSpace(spec.role, spec.dirPath, spec.allowParentFallback, lowSpaceThresholdBytes, statfsImpl)
    )
  );

  return {
    generatedAt: new Date().toISOString(),
    readiness: health.readiness,
    draining: health.draining,
    persistence: {
      mode: health.persistenceMode,
      writable: health.databaseWritable,
      usingInMemoryDatabase: health.usingInMemoryDatabase,
      errorCode: health.storageState.databaseErrorCode ?? null,
      databaseSizeBytes
    },
    library: {
      available: health.libraryAvailable,
      identityState: health.libraryIdentityState,
      rebuildRequired,
      topologyValid,
      topologyIssueCount,
      sanitizedReason: health.reason
    },
    auth: {
      state: health.authState,
      enabled: health.authState === 'enabled',
      corrupt: health.authState === 'corrupt'
    },
    runtime: {
      ...health.runtime,
      appVersion: buildInfo.version,
      commit: buildInfo.commit,
      dirty: buildInfo.dirty,
      builtAt: buildInfo.builtAt
    },
    catalog: {
      updaterRunning: updaterStatus.running,
      updaterStopping: updaterStatus.stopping,
      restartScheduled: updaterStatus.restartScheduled,
      publication: catalogMetrics.publication,
      totalCreators: catalogMetrics.totalCreators,
      pendingCreators: catalogMetrics.pendingCreators,
      failedCreators: catalogMetrics.failedCreators,
      latestGeneratedAt: catalogMetrics.latestGeneratedAt,
      lastPublishedAt: updaterStatus.lastPublishedAt,
      lastFailureAt: updaterStatus.lastFailureAt
    },
    operations,
    deletionRecovery: permanentDeletionService.getRecoveryStatus(),
    recoveryPoints,
    volumes
  };
}
