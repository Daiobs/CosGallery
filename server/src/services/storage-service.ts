import fs from 'node:fs';
import path from 'node:path';

import { appConfig } from '../config/env.js';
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
  validateStorageTopology,
  type StorageTopologyIssue
} from './storage-topology-validator.js';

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
}

interface DirectoryStatus {
  available: boolean;
  reason: string | null;
  rootStatus?: GalleryRootProbeStatus;
  topologyIssues?: StorageTopologyIssue[];
}

function formatDirectoryError(label: string, directoryPath: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${label} unavailable at ${directoryPath}: ${message}`;
}

function getErrnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null | undefined)?.code;
}

const READ_AVAILABILITY_CACHE_TTL_MS = 1000;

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
    const libraryAvailability = this.checkLibraryAvailability({ inspectDerivativeChildren: true });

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

  refreshAvailability(options: { inspectDerivativeChildren?: boolean } = {}): StorageState {
    const current = this.prepareStartup();
    this.probeRuntimePersistentDatabase();
    const libraryAvailability = this.checkLibraryAvailability({
      inspectDerivativeChildren: options.inspectDerivativeChildren ?? false
    });

    this.state = {
      ...current,
      libraryAvailable: libraryAvailability.available,
      reason: libraryAvailability.reason,
      persistenceMode: this.databaseBlockedCode ? 'blocked' : current.persistenceMode,
      databaseErrorCode: this.databaseBlockedCode,
      galleryRootStatus: libraryAvailability.rootStatus ?? (libraryAvailability.available ? 'ok' : 'missing_root'),
      topologyIssues: libraryAvailability.topologyIssues
    };
    this.lastAvailabilityCheckAtMs = Date.now();

    return this.state;
  }

  getState(options: { forceRefresh?: boolean } = {}): StorageState {
    if (
      !options.forceRefresh
      && appConfig.nodeEnv !== 'test'
      && this.prepared
      && this.state.libraryAvailable
      && this.databaseBlockedCode === null
      && this.lastAvailabilityCheckAtMs > 0
      && (Date.now() - this.lastAvailabilityCheckAtMs) < READ_AVAILABILITY_CACHE_TTL_MS
    ) {
      return this.state;
    }
    return this.refreshAvailability();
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

  private checkLibraryAvailability(options: { inspectDerivativeChildren?: boolean } = {}): DirectoryStatus {
    const topology = validateStorageTopology(buildAppStorageTopologySnapshot(), {
      inspectDerivativeChildren: options.inspectDerivativeChildren ?? false
    });
    if (!topology.ok) {
      const sanitizedReasons = topology.issues.map((issue) => issue.sanitizedMessage);
      return {
        available: false,
        rootStatus: 'topology_invalid',
        reason: `Storage topology validation failed: ${sanitizedReasons.join(' | ')}`,
        topologyIssues: topology.issues
      };
    }

    const galleryStatus = this.probeGalleryRootReadOnly(appConfig.galleryRoot, 'Gallery directory');
    const thumbnailsStatus = this.probeWritableCacheDirectoryReadOnly(appConfig.thumbnailsDir, 'Thumbnails directory');
    const previewsStatus = this.probeWritableCacheDirectoryReadOnly(appConfig.previewsDir, 'Previews directory');

    const issues = [galleryStatus, thumbnailsStatus, previewsStatus]
      .filter((entry) => !entry.available)
      .map((entry) => entry.reason)
      .filter((entry): entry is string => Boolean(entry));

    return {
      available: issues.length === 0,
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
