import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { appConfig } from '../config/env.js';
import { log } from '../services/log-service.js';
import { runStartupMigrations } from '../db/migration.js';
import {
  acquireServerInstanceLock,
  type ServerInstanceLockHandle
} from '../services/server-instance-lock.js';

function resolveMigrationLockDatabasePath(): string | null {
  const rawPath = appConfig.databasePath;
  if (typeof rawPath !== 'string') {
    return null;
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed === ':memory:') {
    return null;
  }
  const resolvedPath = path.resolve(trimmed);
  const dbDir = path.dirname(resolvedPath);
  try {
    fs.lstatSync(dbDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null | undefined)?.code === 'ENOENT') {
      // Missing DB_DIR: no live server can hold a lock here; let runStartupMigrations fail closed with DATABASE_DIR_MISSING.
      return null;
    }
  }
  return resolvedPath;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const flags = argv.filter((arg) => arg !== '--');
  if (flags.includes('--init')) {
    const unknownFlags = flags.filter((flag) => flag !== '--init');
    if (unknownFlags.length > 0) {
      throw new Error(`Unknown migrate flag(s): ${unknownFlags.join(', ')}`);
    }
    const { initializePersistentDatabase } = await import('../db/init-database.js');
    const initResult = initializePersistentDatabase();
    log.info(`Initialized new SQLite database (${initResult.migrationsApplied} migrations applied)`);
    return;
  }

  if (flags.length > 0) {
    throw new Error(`Unknown migrate flag(s): ${flags.join(', ')}`);
  }

  let lockHandle: ServerInstanceLockHandle | null = null;
  const lockDatabasePath = resolveMigrationLockDatabasePath();
  const onExitRelease = () => {
    const handle = lockHandle;
    lockHandle = null;
    handle?.release();
  };

  if (lockDatabasePath !== null) {
    lockHandle = await acquireServerInstanceLock({
      databasePath: lockDatabasePath,
      nodeEnv: appConfig.nodeEnv
    });
    process.once('exit', onExitRelease);
  }

  try {
    const result = runStartupMigrations({
      allowRecentValidationStamp: false,
      writeValidationStamp: true
    });

    if (!result.usedInMemoryDatabase && result.baselineInserted) {
      log.info('Marked existing SQLite database as Dbmate baseline');
    }
  } finally {
    process.off('exit', onExitRelease);
    const handle = lockHandle;
    lockHandle = null;
    handle?.release();
  }
}

function isDirectExecution(): boolean {
  const entryPoint = process.argv[1];
  if (typeof entryPoint !== 'string' || entryPoint.length === 0) {
    return false;
  }

  return pathToFileURL(path.resolve(entryPoint)).href === import.meta.url;
}

if (isDirectExecution()) {
  try {
    await main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.error('Database migration failed. Foldergram will not start until the issue is resolved.', message);
    process.exit(1);
  }
}
