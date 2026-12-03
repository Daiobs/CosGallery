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
      if (database.isTransaction) {
        database.exec('ROLLBACK');
      }
    } catch {
      // Ignore secondary rollback failure when SQLite has already rolled back.
    }
    throw error;
  }
}

const VALID_SAVEPOINT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Runs a synchronous write callback inside a top-level `BEGIN IMMEDIATE` transaction
 * (reserving the SQLite writer lock before any read so `busy_timeout` works cleanly
 * instead of failing on a deferred read-to-write upgrade), or a nested `SAVEPOINT`
 * when the caller already owns an active transaction.
 */
export function runInWriteTransaction<T>(
  database: DatabaseSync,
  savepointName: string,
  fn: () => T
): T {
  if (!VALID_SAVEPOINT_NAME_RE.test(savepointName)) {
    throw new Error(`Invalid SQLite savepoint name: ${savepointName}`);
  }
  if (!database.isTransaction) {
    return withImmediateTransaction(database, fn);
  }
  database.exec(`SAVEPOINT ${savepointName}`);
  try {
    const result = fn();
    database.exec(`RELEASE ${savepointName}`);
    return result;
  } catch (error) {
    try {
      database.exec(`ROLLBACK TO ${savepointName}; RELEASE ${savepointName}`);
    } catch {
      // Ignore secondary rollback failure when SQLite has already rolled back.
    }
    throw error;
  }
}

function assertDatabaseNotBlockedInMemory(): void {
  const blocked = storageService.getDatabaseBlockedError?.();
  if (blocked) {
    throw new DatabaseOpenGuardError(blocked.code, blocked.message);
  }
}

/**
 * Wraps persistent SQLite entry points (exec / prepare / statement execution) with:
 * 1) an O(1) in-memory blocked-state check (zero per-SQL filesystem stat overhead), and
 * 2) immediate fatal-error reporting for non-transactional SQLite failures.
 */
function instrumentPersistentDatabaseErrors(db: DatabaseSync): DatabaseSync {
  const origExec = db.exec.bind(db);
  const origPrepare = db.prepare.bind(db);

  db.exec = function guardedExec(sql: string): void {
    const normalizedSql = sql.trim().toUpperCase();
    const isRollback = normalizedSql === 'ROLLBACK' || normalizedSql.startsWith('ROLLBACK TO ');
    if (!isRollback) {
      assertDatabaseNotBlockedInMemory();
    }
    try {
      return origExec(sql);
    } catch (error) {
      storageService.reportDatabaseRuntimeError?.(error);
      throw error;
    }
  };

  db.prepare = function guardedPrepare(sql: string) {
    assertDatabaseNotBlockedInMemory();
    let stmt: ReturnType<DatabaseSync['prepare']>;
    try {
      stmt = origPrepare(sql);
    } catch (error) {
      storageService.reportDatabaseRuntimeError?.(error);
      throw error;
    }

    const origRun = stmt.run.bind(stmt) as (...args: unknown[]) => ReturnType<typeof stmt.run>;
    const origGet = stmt.get.bind(stmt) as (...args: unknown[]) => ReturnType<typeof stmt.get>;
    const origAll = stmt.all.bind(stmt) as (...args: unknown[]) => ReturnType<typeof stmt.all>;
    const origIterate = stmt.iterate.bind(stmt) as (...args: unknown[]) => ReturnType<typeof stmt.iterate>;

    stmt.run = ((...args: unknown[]) => {
      assertDatabaseNotBlockedInMemory();
      try {
        return origRun(...args);
      } catch (error) {
        storageService.reportDatabaseRuntimeError?.(error);
        throw error;
      }
    }) as typeof stmt.run;

    stmt.get = ((...args: unknown[]) => {
      assertDatabaseNotBlockedInMemory();
      try {
        return origGet(...args);
      } catch (error) {
        storageService.reportDatabaseRuntimeError?.(error);
        throw error;
      }
    }) as typeof stmt.get;

    stmt.all = ((...args: unknown[]) => {
      assertDatabaseNotBlockedInMemory();
      try {
        return origAll(...args);
      } catch (error) {
        storageService.reportDatabaseRuntimeError?.(error);
        throw error;
      }
    }) as typeof stmt.all;

    stmt.iterate = ((...args: unknown[]) => {
      assertDatabaseNotBlockedInMemory();
      let iterator: ReturnType<typeof origIterate>;
      try {
        iterator = origIterate(...args);
      } catch (error) {
        storageService.reportDatabaseRuntimeError?.(error);
        throw error;
      }
      const origNext = iterator.next.bind(iterator);
      iterator.next = function guardedNext(...nextArgs: Parameters<typeof origNext>) {
        assertDatabaseNotBlockedInMemory();
        try {
          return origNext(...nextArgs);
        } catch (error) {
          storageService.reportDatabaseRuntimeError?.(error);
          throw error;
        }
      };
      return iterator;
    }) as typeof stmt.iterate;

    return stmt;
  };

  return db;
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
    assertDatabaseNotBlockedInMemory();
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
        instrumentPersistentDatabaseErrors(db);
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
