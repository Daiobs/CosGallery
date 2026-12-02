import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { initializePersistentDatabase } from '../db/init-database.js';
import { log } from '../services/log-service.js';

export async function main(): Promise<void> {
  const result = initializePersistentDatabase();
  log.info(`Initialized new SQLite database (${result.migrationsApplied} migrations applied)`);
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
    log.error('Database initialization failed. No existing database was overwritten.', message);
    process.exit(1);
  }
}
