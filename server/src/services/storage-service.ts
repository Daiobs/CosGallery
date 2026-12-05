import fs from 'node:fs';
import path from 'node:path';

import { appConfig } from '../config/env.js';
import { databaseManager } from '../db/database.js';
import {
  assertDatabaseDirectoryReachable,
  classifyFatalSqlitePersistenceError,
  DatabaseOpenGuardError,
  isIsolatedTestDatabaseAllowed,
  resolvePersistenceMode,
  type DatabaseOpenGuardErrorCode,
  type PersistenceMode
} from '../db/database-open-guard.js';
import { log } from './log-service.js';
import {
  buildAppStorageTopologySnapshot,
  buildCoreOnlyStorageTopologySnapshot,
  validateStorageTopology,
  type StorageTopologyIssue
} from './storage-topology-validator.js';
import {
  probeBackupStorageReadOnly,
  volumeRegistryService,
  type VolumeRegistrySnapshot,
  type VolumeRegistrySummary
} from './volume-registry-service.js';

export { resolvePersistenceMode, type PersistenceMode };

export type GalleryRootProbeStatus = 'ok' | 'missing_root' | 'topology_invalid';

export interface StorageState {
  libraryAvailable: boolean;
  reason: string | null;
  usingInMemoryDatabase: boolean;
  databasePath: string;
  persistenceMode?: PersistenceMode;
  databaseErrorCode?: DatabaseOpenGuardErrorCode | null;
  galleryRootStatus?: GalleryRootProbeStatus;
  topologyIssues?: StorageTopologyIssue[];
  mode?: 'multi_volume';
  coreAvailable?: boolean;
  offlineReadOnlyMode?: boolean;
  backupAvailable?: boolean;
  volumeSummary?: VolumeRegistrySummary;
}

interface DirectoryStatus {
  available: boolean;
  reason: string | null;
  rootStatus?: GalleryRootProbeStatus;
  topologyIssues?: StorageTopologyIssue[];
  coreAvailable?: boolean;
  offlineReadOnlyMode?: boolean;
  backupAvailable?: boolean;
  volumeSummary?: VolumeRegistrySummary;
}

function formatDirectoryError(label: string, directoryPath: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${label} unavailable at ${directoryPath}: ${message}`;
}

function getErrnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null | undefined)?.code;
}

const READ_AVAILABILITY_CACHE_TTL_MS = 5000;

class StorageService {
  private prepared = false;
  private lastAvailabilityCheckAtMs = 0;
  private databaseBlockedCode: DatabaseOpenGuardErrorCode | null = null;
  private databaseBlockedMessage: string | null = null;
  private openedDatabaseIdentity: { path: string; dev: bigint; ino: bigint } | null = null;
  private state: StorageState = {
    libraryAvailable: true,
    reason: null,
    usingInMemoryDatabase: false,
    databasePath: appConfig.databasePath,
    persistenceMode: 'persistent',
    databaseErrorCode: null,
    galleryRootStatus: 'ok'
  };

  prepareStartup(): StorageState {
    if (this.prepared) {
      return this.state;
    }

    const isolatedTestAllowed = isIsolatedTestDatabaseAllowed(appConfig.databasePath, {
      nodeEnv: appConfig.nodeEnv
    });
    const libraryAvailability = this.checkLibraryAvailability({
      inspectDerivativeChildren: true,
      preDatabase: true,
      includeBackupProbe: true
    });

    let persistenceMode: PersistenceMode = 'persistent';
    let usingInMemoryDatabase = false;
    let databasePath = appConfig.databasePath;
    let databaseErrorCode: DatabaseOpenGuardErrorCode | null = null;
    let databaseBlockedMessage: string | null = null;

    try {
      assertDatabaseDirectoryReachable(appConfig.dbDir, {
        mode: 'write',
        allowCreateInIsolatedTest: isolatedTestAllowed,
        databasePath: appConfig.databasePath,
        nodeEnv: appConfig.nodeEnv
      });
    } catch (error) {
      const guardError =
        error instanceof DatabaseOpenGuardError
          ? error
          : new DatabaseOpenGuardError(
              'DATABASE_UNACCESSIBLE',
              error instanceof Error ? error.message : String(error)
            );

      if (isolatedTestAllowed) {
        // Explicit in-memory fallback is permitted ONLY in isolated test mode outside repositoryRoot.
        persistenceMode = 'explicit_memory';
        usingInMemoryDatabase = true;
        databasePath = ':memory:';
        log.info('Configured database directory is unavailable in isolated test mode; using in-memory SQLite', {
          code: guardError.code
        });
      } else {
        persistenceMode = 'blocked';
        usingInMemoryDatabase = false;
        databasePath = appConfig.databasePath;
        databaseErrorCode = guardError.code;
        databaseBlockedMessage = guardError.message;
        log.error('Configured database directory is unavailable; failing closed without in-memory fallback', {
          code: guardError.code
        });
      }
    }

    this.databaseBlockedCode = databaseErrorCode;
    this.databaseBlockedMessage = databaseBlockedMessage;
    this.state = {
      libraryAvailable: libraryAvailability.available,
      reason: libraryAvailability.reason,
      usingInMemoryDatabase,
      databasePath,
      persistenceMode,
      databaseErrorCode,
      galleryRootStatus: libraryAvailability.rootStatus ?? (libraryAvailability.available ? 'ok' : 'missing_root'),
      mode: 'multi_volume',
      coreAvailable: libraryAvailability.coreAvailable ?? true,
      offlineReadOnlyMode: libraryAvailability.offlineReadOnlyMode ?? false,
      backupAvailable: libraryAvailability.backupAvailable ?? probeBackupStorageReadOnly(appConfig.backupRoot).available,
      ...(libraryAvailability.volumeSummary ? { volumeSummary: libraryAvailability.volumeSummary } : {}),
      ...(libraryAvailability.topologyIssues ? { topologyIssues: libraryAvailability.topologyIssues } : {})
    };
    this.prepared = true;
    this.lastAvailabilityCheckAtMs = Date.now();

    if (!libraryAvailability.available) {
      log.info('Configured library storage is unavailable', {
        reason: libraryAvailability.reason
      });
    }

    return this.state;
  }

  refreshAvailability(options: { inspectDerivativeChildren?: boolean; includeBackupProbe?: boolean } = {}): StorageState {
    const current = this.prepareStartup();
    this.probeRuntimePersistentDatabase();
    const includeBackupProbe = options.includeBackupProbe ?? false;
    const libraryAvailability = this.checkLibraryAvailability({
      inspectDerivativeChildren: options.inspectDerivativeChildren ?? false,
      includeBackupProbe
    });

    this.state = {
      ...current,
      libraryAvailable: libraryAvailability.available,
      reason: libraryAvailability.reason,
      persistenceMode: this.databaseBlockedCode ? 'blocked' : current.persistenceMode,
      databaseErrorCode: this.databaseBlockedCode,
      galleryRootStatus: libraryAvailability.rootStatus ?? (libraryAvailability.available ? 'ok' : 'missing_root'),
      mode: 'multi_volume',
      coreAvailable: libraryAvailability.coreAvailable ?? true,
      offlineReadOnlyMode: libraryAvailability.offlineReadOnlyMode ?? false,
      backupAvailable: libraryAvailability.backupAvailable ?? current.backupAvailable ?? true,
      volumeSummary: libraryAvailability.volumeSummary,
      topologyIssues: libraryAvailability.topologyIssues
    };
    this.lastAvailabilityCheckAtMs = Date.now();

    return this.state;
  }

  getState(options: { forceRefresh?: boolean; includeBackupProbe?: boolean } = {}): StorageState {
    if (
      !options.forceRefresh
      && !options.includeBackupProbe
      && appConfig.nodeEnv !== 'test'
      && this.prepared
      && this.state.libraryAvailable
      && this.databaseBlockedCode === null
      && this.lastAvailabilityCheckAtMs > 0
      && (Date.now() - this.lastAvailabilityCheckAtMs) < READ_AVAILABILITY_CACHE_TTL_MS
    ) {
      return this.state;
    }
    return this.refreshAvailability({ includeBackupProbe: options.includeBackupProbe ?? false });
  }

  getDatabaseBlockedError(): { code: DatabaseOpenGuardErrorCode; message: string } | null {
    if (this.databaseBlockedCode === null) {
      return null;
    }
    return {
      code: this.databaseBlockedCode,
      message:
        this.databaseBlockedMessage ??
        'Configured SQLite database is unavailable. CosGallery will not fall back to an in-memory database.'
    };
  }

  getDatabasePath(): string {
    const state = this.prepareStartup();
    this.probeRuntimePersistentDatabase();
    const blocked = this.getDatabaseBlockedError();
    if (blocked || resolvePersistenceMode(state) === 'blocked') {
      throw new DatabaseOpenGuardError(
        blocked?.code ?? 'DATABASE_UNAVAILABLE',
        blocked?.message ??
          'Configured SQLite database is unavailable. CosGallery will not fall back to an in-memory database.'
      );
    }
    return state.databasePath;
  }

  setOpenedDatabaseIdentity(identity: { path: string; dev: bigint; ino: bigint } | null): void {
    this.openedDatabaseIdentity = identity;
    this.lastAvailabilityCheckAtMs = 0;
  }

  reportDatabaseRuntimeError(error: unknown): boolean {
    const code = classifyFatalSqlitePersistenceError(error);
    if (!code) {
      return false;
    }
    const message = error instanceof Error ? error.message : String(error);
    this.markDatabaseBlocked(code, message);
    return true;
  }

  private probeRuntimePersistentDatabase(): void {
    if (
      !this.prepared
      || this.databaseBlockedCode !== null
      || this.state.usingInMemoryDatabase
      || resolvePersistenceMode(this.state) !== 'persistent'
    ) {
      return;
    }

    const identity = this.openedDatabaseIdentity;
    if (!identity) {
      return;
    }

    try {
      const stat = fs.lstatSync(identity.path, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isFile()) {
        this.markDatabaseBlocked(
          stat.isSymbolicLink() ? 'DATABASE_UNSAFE_SYMLINK' : 'DATABASE_UNACCESSIBLE',
          'Opened SQLite database path is no longer a regular file.'
        );
        return;
      }
      if (stat.dev !== identity.dev || stat.ino !== identity.ino) {
        this.markDatabaseBlocked(
          'DATABASE_UNACCESSIBLE',
          'Opened SQLite database file identity changed on disk during runtime.'
        );
        return;
      }
      if (stat.size === 0n) {
        this.markDatabaseBlocked(
          'DATABASE_FILE_EMPTY',
          'Opened SQLite database file became empty during runtime.'
        );
        return;
      }
      fs.accessSync(identity.path, fs.constants.R_OK | fs.constants.W_OK);
      fs.accessSync(path.dirname(identity.path), fs.constants.R_OK | fs.constants.W_OK);
    } catch (error) {
      const errno = getErrnoCode(error);
      const code: DatabaseOpenGuardErrorCode = errno === 'ENOENT' ? 'DATABASE_FILE_MISSING' : 'DATABASE_UNACCESSIBLE';
      this.markDatabaseBlocked(
        code,
        `Opened SQLite database became unavailable or unwritable during runtime (${errno ?? 'IO_ERROR'}).`
      );
    }
  }

  markDatabaseBlocked(code: DatabaseOpenGuardErrorCode, message: string): void {
    this.databaseBlockedCode = code;
    this.databaseBlockedMessage = message;
    this.lastAvailabilityCheckAtMs = 0;
    this.state = {
      ...this.state,
      usingInMemoryDatabase: false,
      persistenceMode: 'blocked',
      databaseErrorCode: code
    };
  }

  markDatabaseReady(): void {
    this.lastAvailabilityCheckAtMs = 0;
    if (this.databaseBlockedCode === null) {
      return;
    }
    this.databaseBlockedCode = null;
    this.databaseBlockedMessage = null;
    this.state = {
      ...this.state,
      persistenceMode: this.state.usingInMemoryDatabase ? 'explicit_memory' : 'persistent',
      databaseErrorCode: null
    };
  }

  isPersistentDatabaseWritable(): boolean {
    const current = this.prepareStartup();
    this.probeRuntimePersistentDatabase();
    const persistenceMode = this.databaseBlockedCode ? 'blocked' : current.persistenceMode;
    this.state = {
      ...current,
      persistenceMode,
      databaseErrorCode: this.databaseBlockedCode
    };
    return !current.usingInMemoryDatabase && resolvePersistenceMode(this.state) === 'persistent';
  }

  assertPersistentDatabaseWritable(operation = 'this operation'): void {
    if (!this.isPersistentDatabaseWritable()) {
      throw new DatabaseOpenGuardError(
        this.databaseBlockedCode ?? 'DATABASE_UNAVAILABLE',
        `Persistent database is unavailable; ${operation} is blocked to prevent disk side effects.`
      );
    }
  }

  private checkLibraryAvailability(
    options: { inspectDerivativeChildren?: boolean; preDatabase?: boolean; includeBackupProbe?: boolean } = {}
  ): DirectoryStatus {
    const inspectDerivativeChildren = options.inspectDerivativeChildren ?? false;
    const includeBackupProbe = options.includeBackupProbe ?? false;
    let backupAvailable = this.state.backupAvailable ?? true;
    const resolveBackupAvailableOnce = (): boolean => {
      if (includeBackupProbe) {
        backupAvailable = probeBackupStorageReadOnly(appConfig.backupRoot).available;
      }
      return backupAvailable;
    };

    // Phase 1: Always validate core permanent cache roots (thumbnails / previews).
    const thumbnailsStatus = this.probeWritableCacheDirectoryReadOnly(appConfig.thumbnailsDir, 'Thumbnails directory');
    const previewsStatus = this.probeWritableCacheDirectoryReadOnly(appConfig.previewsDir, 'Previews directory');
    const cacheIssues = [thumbnailsStatus, previewsStatus]
      .filter((entry) => !entry.available)
      .map((entry) => entry.reason)
      .filter((entry): entry is string => Boolean(entry));

    // Phase 2: If DB is already open (post-bootstrap) and not blocked, evaluate full multi-volume registry.
    const openDb = !options.preDatabase && this.databaseBlockedCode === null
      ? databaseManager.getOpenConnectionOrNull()
      : null;

    if (openDb) {
      const coreTopology = validateStorageTopology(buildCoreOnlyStorageTopologySnapshot(), {
        inspectDerivativeChildren
      });
      if (!coreTopology.ok) {
        const sanitizedReasons = coreTopology.issues.map((issue) => issue.sanitizedMessage);
        return {
          available: false,
          coreAvailable: false,
          offlineReadOnlyMode: false,
          backupAvailable: resolveBackupAvailableOnce(),
          rootStatus: 'topology_invalid',
          reason: `Storage topology validation failed: ${sanitizedReasons.join(' | ')}`,
          topologyIssues: coreTopology.issues
        };
      }

      if (cacheIssues.length > 0) {
        return {
          available: false,
          coreAvailable: false,
          offlineReadOnlyMode: false,
          backupAvailable: resolveBackupAvailableOnce(),
          rootStatus: 'ok',
          reason: cacheIssues.join(' | ')
        };
      }

      const volumeSnapshot: VolumeRegistrySnapshot = volumeRegistryService.probeSnapshot(openDb, {
        inspectDerivativeChildren,
        fullIdentityPreflight: false,
        requireVerifiedIdentity: false,
        readOnlyProbe: true,
        includeBackupProbe,
        includeIndexedCounts: false
      });
      if (volumeSnapshot.hydrated) {
        const { summary } = volumeSnapshot;
        if (volumeSnapshot.globalTopologyBlocked) {
          const sanitizedReasons = volumeSnapshot.topologyIssues.map((issue) => issue.sanitizedMessage);
          return {
            available: false,
            coreAvailable: false,
            offlineReadOnlyMode: false,
            backupAvailable: includeBackupProbe ? volumeSnapshot.backupStorage.available : backupAvailable,
            volumeSummary: summary,
            rootStatus: 'topology_invalid',
            reason: `Storage topology validation failed: ${sanitizedReasons.join(' | ')}`,
            topologyIssues: volumeSnapshot.topologyIssues
          };
        }

        const enabledVolumes = volumeSnapshot.volumes.filter((v) => v.volume.is_enabled === 1);
        const hasAllVolumesTopologyBlocked =
          enabledVolumes.length > 0 && enabledVolumes.every((v) => v.state === 'overlap_blocked');
        const hasAnyReadableVolume = enabledVolumes.some(
          (v) =>
            v.online ||
            v.offlinePreserved ||
            (
              !v.uninitializedMissing
              && v.state !== 'overlap_blocked'
              && !(v.state === 'identity_mismatch_blocked' && v.identityState === 'unverified')
            )
        );
        const canReadLibrary = !hasAllVolumesTopologyBlocked && hasAnyReadableVolume;
        const offlineReadOnlyMode = summary.online === 0 && summary.offlinePreserved > 0 && summary.blocked === 0;
        const hasTopologyFailure =
          !canReadLibrary &&
          enabledVolumes.some((v) => v.state === 'overlap_blocked');

        const firstIssueReason = enabledVolumes
          .find((v) => v.sanitizedReason !== null)
          ?.sanitizedReason ?? null;

        return {
          available: canReadLibrary,
          coreAvailable: true,
          offlineReadOnlyMode,
          backupAvailable: includeBackupProbe ? volumeSnapshot.backupStorage.available : backupAvailable,
          volumeSummary: summary,
          rootStatus: hasTopologyFailure ? 'topology_invalid' : (canReadLibrary && !offlineReadOnlyMode ? 'ok' : 'missing_root'),
          reason: canReadLibrary && !offlineReadOnlyMode ? null : firstIssueReason,
          ...(volumeSnapshot.topologyIssues.length > 0 ? { topologyIssues: volumeSnapshot.topologyIssues } : {})
        };
      }
    }

    // Pre-DB fallback (or unhydrated DB): validate configured single-root topology + cache + galleryRoot.
    const resolvedBackupAvailable = resolveBackupAvailableOnce();
    const topology = validateStorageTopology(buildAppStorageTopologySnapshot(), {
      inspectDerivativeChildren
    });
    if (!topology.ok) {
      const sanitizedReasons = topology.issues.map((issue) => issue.sanitizedMessage);
      return {
        available: false,
        coreAvailable: false,
        offlineReadOnlyMode: false,
        backupAvailable: resolvedBackupAvailable,
        rootStatus: 'topology_invalid',
        reason: `Storage topology validation failed: ${sanitizedReasons.join(' | ')}`,
        topologyIssues: topology.issues
      };
    }

    const galleryStatus = this.probeGalleryRootReadOnly(appConfig.galleryRoot, 'Gallery directory');
    const issues = [galleryStatus, thumbnailsStatus, previewsStatus]
      .filter((entry) => !entry.available)
      .map((entry) => entry.reason)
      .filter((entry): entry is string => Boolean(entry));

    return {
      available: issues.length === 0,
      coreAvailable: cacheIssues.length === 0,
      offlineReadOnlyMode: false,
      backupAvailable: resolvedBackupAvailable,
      reason: issues.length > 0 ? issues.join(' | ') : null,
      rootStatus: galleryStatus.rootStatus ?? (galleryStatus.available ? 'ok' : 'missing_root')
    };
  }

  /**
   * Read-only probe for GALLERY_ROOT. Never calls mkdirSync.
   * Rejects missing directories, non-directories, and symlinks/junctions.
   */
  private probeGalleryRootReadOnly(directoryPath: string, label: string): DirectoryStatus {
    try {
      const lstats = fs.lstatSync(directoryPath);
      if (lstats.isSymbolicLink() || !lstats.isDirectory()) {
        return {
          available: false,
          rootStatus: 'topology_invalid',
          reason: `${label} path is not a direct directory: ${directoryPath}`
        };
      }
      if (!fs.statSync(directoryPath).isDirectory()) {
        return {
          available: false,
          rootStatus: 'topology_invalid',
          reason: `${label} path is not a directory: ${directoryPath}`
        };
      }
      fs.accessSync(directoryPath, fs.constants.R_OK);
      return {
        available: true,
        rootStatus: 'ok',
        reason: null
      };
    } catch (error) {
      return {
        available: false,
        rootStatus: 'missing_root',
        reason: formatDirectoryError(label, directoryPath, error)
      };
    }
  }

  /**
   * Read-only probe for derivative cache roots (thumbnails / previews).
   * Never calls mkdirSync during health/status probing. If the leaf directory does
   * not exist yet, validates that its immediate parent is an existing, non-symlink,
   * writable directory without creating anything.
   */
  private probeWritableCacheDirectoryReadOnly(directoryPath: string, label: string): DirectoryStatus {
    const resolvedPath = path.resolve(directoryPath);
    try {
      const stats = fs.lstatSync(resolvedPath);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        return {
          available: false,
          reason: `${label} path is not a direct directory: ${directoryPath}`
        };
      }
      fs.accessSync(resolvedPath, fs.constants.R_OK | fs.constants.W_OK);
      return {
        available: true,
        reason: null
      };
    } catch (error) {
      if (getErrnoCode(error) !== 'ENOENT') {
        return {
          available: false,
          reason: formatDirectoryError(label, directoryPath, error)
        };
      }

      const parentPath = path.dirname(resolvedPath);
      if (!parentPath || parentPath === resolvedPath) {
        return {
          available: false,
          reason: formatDirectoryError(label, directoryPath, error)
        };
      }

      try {
        const parentStats = fs.lstatSync(parentPath);
        if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
          return {
            available: false,
            reason: `${label} parent path is not a direct directory: ${parentPath}`
          };
        }
        fs.accessSync(parentPath, fs.constants.R_OK | fs.constants.W_OK);
        return {
          available: true,
          reason: null
        };
      } catch (parentError) {
        return {
          available: false,
          reason: formatDirectoryError(label, directoryPath, parentError)
        };
      }
    }
  }
}

export const storageService = new StorageService();
