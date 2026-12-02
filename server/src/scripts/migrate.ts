import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { log } from '../services/log-service.js';
import { runStartupMigrations } from '../db/migration.js';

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

  const result = runStartupMigrations({
    allowRecentValidationStamp: false,
    writeValidationStamp: true
  });

  if (!result.usedInMemoryDatabase && result.baselineInserted) {
    log.info('Marked existing SQLite database as Dbmate baseline');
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
