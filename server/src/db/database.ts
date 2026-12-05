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
import { completeStorageVolumeBootstrap } from './storage-volume-bootstrap.js';
import { assertNoLegacySchema } from './schema-compat.js';
import { schemaSql } from './schema.js';
import { applySqliteRuntimePragmas } from './sqlite-pragmas.js';
import { storageService } from '../services/storage-service.js';

function initializeTransientDatabase(database: DatabaseSync): DatabaseSync {
  database.exec(schemaSql);
  completeStorageVolumeBootstrap(database, appConfig.galleryRoot);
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

const MAX_PREPARED_STATEMENT_CACHE_SIZE = 512;
const MAX_CACHEABLE_SQL_LENGTH = 4096;
const SCHEMA_OR_PRAGMA_SQL_RE = /^\s*(?:CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA)\b/i;

function wrapStatementWithGuards(
  stmt: ReturnType<DatabaseSync['prepare']>,
  options: { persistent: boolean; onIteratorEnter?: () => void; onIteratorExit?: () => void }
): ReturnType<DatabaseSync['prepare']> {
  const origRun = stmt.run.bind(stmt) as (...args: unknown[]) => ReturnType<typeof stmt.run>;
  const origGet = stmt.get.bind(stmt) as (...args: unknown[]) => ReturnType<typeof stmt.get>;
  const origAll = stmt.all.bind(stmt) as (...args: unknown[]) => ReturnType<typeof stmt.all>;
  const origIterate = stmt.iterate.bind(stmt) as (...args: unknown[]) => ReturnType<typeof stmt.iterate>;

  if (options.persistent) {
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
  }

  if (options.persistent || options.onIteratorEnter) {
    stmt.iterate = ((...args: unknown[]) => {
      if (options.persistent) {
        assertDatabaseNotBlockedInMemory();
      }
      let iterator: ReturnType<typeof origIterate>;
      try {
        iterator = origIterate(...args);
      } catch (error) {
        if (options.persistent) {
          storageService.reportDatabaseRuntimeError?.(error);
        }
        throw error;
      }
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          options.onIteratorExit?.();
        }
      };
      options.onIteratorEnter?.();
      const origNext = iterator.next.bind(iterator);
      const origReturn = typeof iterator.return === 'function' ? iterator.return.bind(iterator) : null;
      const origThrow = typeof iterator.throw === 'function' ? iterator.throw.bind(iterator) : null;
      iterator.next = function guardedNext(...nextArgs: Parameters<typeof origNext>) {
        if (options.persistent) {
          assertDatabaseNotBlockedInMemory();
        }
        try {
          const result = origNext(...nextArgs);
          if (result.done) {
            release();
          }
          return result;
        } catch (error) {
          release();
          if (options.persistent) {
            storageService.reportDatabaseRuntimeError?.(error);
          }
          throw error;
        }
      };
      if (origReturn) {
        iterator.return = function guardedReturn(...retArgs: Parameters<typeof origReturn>) {
          release();
          return origReturn(...retArgs);
        };
      }
      if (origThrow) {
        iterator.throw = function guardedThrow(...throwArgs: Parameters<typeof origThrow>) {
          release();
          return origThrow(...throwArgs);
        };
      }
      return iterator;
    }) as typeof stmt.iterate;
  }

  return stmt;
}

/**
 * Wraps SQLite entry points (exec / prepare / statement execution) with:
 * 1) an O(1) in-memory blocked-state check (zero per-SQL filesystem stat overhead) for persistent DBs,
 * 2) immediate fatal-error reporting for non-transactional SQLite failures, and
 * 3) a bounded per-connection prepared-statement LRU cache (cleared on DDL/PRAGMA/close,
 *    with automatic uncached fallback if an iterate() cursor is active on the same SQL).
 */
function instrumentDatabaseConnection(db: DatabaseSync, options: { persistent: boolean }): DatabaseSync {
  const origExec = db.exec.bind(db);
  const origPrepare = db.prepare.bind(db);
  const origClose = db.close.bind(db);
  const statementCache = new Map<string, { stmt: ReturnType<DatabaseSync['prepare']>; activeIterators: number }>();

  db.exec = function guardedExec(sql: string): void {
    const normalizedSql = sql.trim().toUpperCase();
    const isRollback = normalizedSql === 'ROLLBACK' || normalizedSql.startsWith('ROLLBACK TO ');
    if (options.persistent && !isRollback) {
      assertDatabaseNotBlockedInMemory();
    }
    if (SCHEMA_OR_PRAGMA_SQL_RE.test(sql)) {
      statementCache.clear();
    }
    try {
      return origExec(sql);
    } catch (error) {
      if (options.persistent) {
        storageService.reportDatabaseRuntimeError?.(error);
      }
      throw error;
    }
  };

  db.prepare = function guardedPrepare(sql: string) {
    if (options.persistent) {
      assertDatabaseNotBlockedInMemory();
    }

    const cacheable = sql.length <= MAX_CACHEABLE_SQL_LENGTH && !SCHEMA_OR_PRAGMA_SQL_RE.test(sql);
    if (cacheable) {
      const cached = statementCache.get(sql);
      if (cached && cached.activeIterators === 0) {
        // Refresh LRU position.
        statementCache.delete(sql);
        statementCache.set(sql, cached);
        return cached.stmt;
      }
    }

    let rawStmt: ReturnType<DatabaseSync['prepare']>;
    try {
      rawStmt = origPrepare(sql);
    } catch (error) {
      if (options.persistent) {
        storageService.reportDatabaseRuntimeError?.(error);
      }
      throw error;
    }

    if (!cacheable || statementCache.has(sql)) {
      return wrapStatementWithGuards(rawStmt, { persistent: options.persistent });
    }

    const entry = { stmt: rawStmt, activeIterators: 0 };
    entry.stmt = wrapStatementWithGuards(rawStmt, {
      persistent: options.persistent,
      onIteratorEnter: () => {
        entry.activeIterators += 1;
      },
      onIteratorExit: () => {
        entry.activeIterators = Math.max(0, entry.activeIterators - 1);
      }
    });

    if (statementCache.size >= MAX_PREPARED_STATEMENT_CACHE_SIZE) {
      const oldestKey = statementCache.keys().next().value;
      if (oldestKey !== undefined) {
        statementCache.delete(oldestKey);
      }
    }
    statementCache.set(sql, entry);
    return entry.stmt;
  };

  db.close = function guardedClose(): void {
    statementCache.clear();
    return origClose();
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

  getOpenConnectionOrNull(): DatabaseSync | null {
    const globalObj = globalThis as unknown as Record<symbol, DatabaseSync | null>;
    return globalObj[GLOBAL_DB_KEY] ?? null;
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
          applySqliteRuntimePragmas(db, {
            databasePath,
            mode: 'runtime',
            nodeEnv: appConfig.nodeEnv
          });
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
        instrumentDatabaseConnection(db, { persistent: true });
        storageService.markDatabaseReady?.();
      } catch (error) {
        const mappedCode = classifyFatalSqlitePersistenceError(error) ?? 'DATABASE_UNAVAILABLE';
        const message = error instanceof Error ? error.message : String(error);
        storageService.markDatabaseBlocked?.(mappedCode, message);
        throw error;
      }
    }

    if (databasePath === ':memory:') {
      applySqliteRuntimePragmas(db, {
        databasePath,
        mode: 'runtime',
        nodeEnv: appConfig.nodeEnv
      });
      instrumentDatabaseConnection(db, { persistent: false });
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
