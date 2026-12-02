import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import {
  classifyFatalSqlitePersistenceError,
  DatabaseOpenGuardError,
  isIsolatedTestDatabaseAllowed,
  openGuardedDatabase
} from './database-open-guard.js';
import { runStartupMigrations } from './migration.js';
import { assertNoLegacySchema } from './schema-compat.js';
import { schemaSql } from './schema.js';
import { storageService } from '../services/storage-service.js';

function initializeTransientDatabase(database: DatabaseSync): DatabaseSync {
  database.exec(schemaSql);
  return database;
}

export function withImmediateTransaction<T>(database: DatabaseSync, fn: () => T): T {
  const globalObj = globalThis as unknown as Record<symbol, DatabaseSync | null>;
  const isManagedConnection = globalObj[GLOBAL_DB_KEY] === database;
  try {
    database.exec('BEGIN IMMEDIATE');
  } catch (error) {
    if (isManagedConnection) {
      storageService.reportDatabaseRuntimeError?.(error);
    }
    throw error;
  }
  try {
    const result = fn();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    if (isManagedConnection) {
      storageService.reportDatabaseRuntimeError?.(error);
    }
    try {
      database.exec('ROLLBACK');
    } catch {
      // Ignore secondary rollback failure when SQLite has already rolled back.
    }
    throw error;
  }
}

const GLOBAL_DB_KEY = Symbol.for('foldergram.database.connection');
const GLOBAL_DB_GENERATION_KEY = Symbol.for('foldergram.database.generation');

class DatabaseManager {
  get generation(): number {
    const globalObj = globalThis as unknown as Record<symbol, number | undefined>;
    return globalObj[GLOBAL_DB_GENERATION_KEY] ?? 0;
  }

  private bumpGeneration(): void {
    const globalObj = globalThis as unknown as Record<symbol, number | undefined>;
    globalObj[GLOBAL_DB_GENERATION_KEY] = (globalObj[GLOBAL_DB_GENERATION_KEY] ?? 0) + 1;
  }

  get connection(): DatabaseSync {
    const globalObj = globalThis as unknown as Record<symbol, DatabaseSync | null>;
    if (globalObj[GLOBAL_DB_KEY]) {
      return globalObj[GLOBAL_DB_KEY]!;
    }

    const databasePath = storageService.getDatabasePath();

    let db: DatabaseSync;
    if (databasePath === ':memory:') {
      if (!isIsolatedTestDatabaseAllowed(':memory:', { nodeEnv: appConfig.nodeEnv })) {
        storageService.markDatabaseBlocked?.(
          'DATABASE_UNAVAILABLE',
          'In-memory SQLite database is forbidden outside isolated test mode.'
        );
        throw new DatabaseOpenGuardError(
          'DATABASE_UNAVAILABLE',
          'In-memory SQLite database is forbidden outside isolated test mode.'
        );
      }
      db = initializeTransientDatabase(new DatabaseSync(databasePath));
    } else {
      try {
        runStartupMigrations({ databasePath });
        db = openGuardedDatabase(databasePath, {
          mode: 'write',
          nodeEnv: appConfig.nodeEnv
        });
        try {
          assertNoLegacySchema(db);
          db.exec('PRAGMA busy_timeout=5000');
          const resolvedPath = path.resolve(databasePath);
          const stat = fs.lstatSync(resolvedPath, { bigint: true });
          storageService.setOpenedDatabaseIdentity?.({
            path: resolvedPath,
            dev: stat.dev,
            ino: stat.ino
          });
        } catch (error) {
          db.close();
          throw error;
        }
        storageService.markDatabaseReady?.();
      } catch (error) {
        const mappedCode = classifyFatalSqlitePersistenceError(error) ?? 'DATABASE_UNAVAILABLE';
        const message = error instanceof Error ? error.message : String(error);
        storageService.markDatabaseBlocked?.(mappedCode, message);
        throw error;
      }
    }

    if (databasePath === ':memory:') {
      db.exec('PRAGMA busy_timeout=5000');
      storageService.setOpenedDatabaseIdentity?.(null);
    }
    globalObj[GLOBAL_DB_KEY] = db;
    this.bumpGeneration();
    return db;
  }

  close(): void {
    const globalObj = globalThis as unknown as Record<symbol, DatabaseSync | null>;
    const db = globalObj[GLOBAL_DB_KEY];
    storageService.setOpenedDatabaseIdentity?.(null);
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore errors if already closed
      } finally {
        globalObj[GLOBAL_DB_KEY] = null;
        this.bumpGeneration();
      }
    }
  }
}

export const databaseManager = new DatabaseManager();
