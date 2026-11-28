import fs from 'node:fs';

import { appConfig } from '../config/env.js';
import {
  assertDatabaseDirectoryReachable,
  DatabaseOpenGuardError,
  isIsolatedTestDatabaseAllowed,
  resolvePersistenceMode,
  type DatabaseOpenGuardErrorCode,
  type PersistenceMode
} from '../db/database-open-guard.js';
import { log } from './log-service.js';

export { resolvePersistenceMode, type PersistenceMode };

export interface StorageState {
  libraryAvailable: boolean;
  reason: string | null;
  usingInMemoryDatabase: boolean;
  databasePath: string;
  persistenceMode?: PersistenceMode;
  databaseErrorCode?: DatabaseOpenGuardErrorCode | null;
}

interface DirectoryStatus {
  available: boolean;
  reason: string | null;
}

function formatDirectoryError(label: string, directoryPath: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${label} unavailable at ${directoryPath}: ${message}`;
}

class StorageService {
  private prepared = false;
  private databaseBlockedCode: DatabaseOpenGuardErrorCode | null = null;
  private databaseBlockedMessage: string | null = null;
  private state: StorageState = {
    libraryAvailable: true,
    reason: null,
    usingInMemoryDatabase: false,
    databasePath: appConfig.databasePath,
    persistenceMode: 'persistent',
    databaseErrorCode: null
  };

  prepareStartup(): StorageState {
    if (this.prepared) {
      return this.state;
    }

    const isolatedTestAllowed = isIsolatedTestDatabaseAllowed(appConfig.databasePath, {
      nodeEnv: appConfig.nodeEnv
    });
    const libraryAvailability = this.checkLibraryAvailability();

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
      databaseErrorCode
    };
    this.prepared = true;

    if (!libraryAvailability.available) {
      log.info('Configured library storage is unavailable', {
        reason: libraryAvailability.reason
      });
    }

    return this.state;
  }

  refreshAvailability(): StorageState {
    const current = this.prepareStartup();
    const libraryAvailability = this.checkLibraryAvailability();

    this.state = {
      ...current,
      libraryAvailable: libraryAvailability.available,
      reason: libraryAvailability.reason,
      persistenceMode: this.databaseBlockedCode ? 'blocked' : current.persistenceMode,
      databaseErrorCode: this.databaseBlockedCode
    };

    return this.state;
  }

  getState(): StorageState {
    return this.refreshAvailability();
  }

  getDatabasePath(): string {
    const state = this.prepareStartup();
    if (this.databaseBlockedCode || resolvePersistenceMode(state) === 'blocked') {
      throw new DatabaseOpenGuardError(
        this.databaseBlockedCode ?? 'DATABASE_UNAVAILABLE',
        this.databaseBlockedMessage ??
          'Configured SQLite database is unavailable. CosGallery will not fall back to an in-memory database.'
      );
    }
    return state.databasePath;
  }

  markDatabaseBlocked(code: DatabaseOpenGuardErrorCode, message: string): void {
    this.databaseBlockedCode = code;
    this.databaseBlockedMessage = message;
    this.state = {
      ...this.state,
      usingInMemoryDatabase: false,
      persistenceMode: 'blocked',
      databaseErrorCode: code
    };
  }

  markDatabaseReady(): void {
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
    const state = this.getState();
    return !state.usingInMemoryDatabase && resolvePersistenceMode(state) === 'persistent';
  }

  assertPersistentDatabaseWritable(operation = 'this operation'): void {
    if (!this.isPersistentDatabaseWritable()) {
      throw new DatabaseOpenGuardError(
        'DATABASE_UNAVAILABLE',
        `Persistent database is unavailable; ${operation} is blocked to prevent disk side effects.`
      );
    }
  }

  private checkLibraryAvailability(): DirectoryStatus {
    const issues = [
      this.ensureDirectory(appConfig.galleryRoot, 'Gallery directory'),
      this.ensureDirectory(appConfig.thumbnailsDir, 'Thumbnails directory'),
      this.ensureDirectory(appConfig.previewsDir, 'Previews directory')
    ]
      .filter((entry) => !entry.available)
      .map((entry) => entry.reason)
      .filter((entry): entry is string => Boolean(entry));

    return {
      available: issues.length === 0,
      reason: issues.length > 0 ? issues.join(' | ') : null
    };
  }

  private ensureDirectory(directoryPath: string, label: string): DirectoryStatus {
    try {
      fs.mkdirSync(directoryPath, { recursive: true });

      if (!fs.statSync(directoryPath).isDirectory()) {
        return {
          available: false,
          reason: `${label} path is not a directory: ${directoryPath}`
        };
      }

      return {
        available: true,
        reason: null
      };
    } catch (error) {
      return {
        available: false,
        reason: formatDirectoryError(label, directoryPath, error)
      };
    }
  }
}

export const storageService = new StorageService();
