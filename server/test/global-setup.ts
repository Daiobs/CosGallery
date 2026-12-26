// Vitest's test.env applies to workers. Isolate the coordinator before migration imports env.ts.
import './setup-worker-env.js';
import { DatabaseSync } from 'node:sqlite';

import {
  defaultMigrationsDirectory,
  runDbmateUp,
  validatePostsMigrationCompleteness
} from '../src/db/migration.js';
import {
  ensureTestMigrationTemplate,
  TEST_MIGRATION_TEMPLATE_ENV,
  TEST_MIGRATION_TEMPLATE_PATH_ENV
} from '../src/db/test-migration-template.js';

export default function setup(): () => void {
  if (process.env[TEST_MIGRATION_TEMPLATE_ENV] === '0') {
    return () => {};
  }

  const migrationsDirectory = defaultMigrationsDirectory();
  const previous = process.env[TEST_MIGRATION_TEMPLATE_PATH_ENV];
  const { templatePath, release } = ensureTestMigrationTemplate({
    migrationsDirectory,
    scopePid: process.pid,
    materialize: (tempDbPath, migrationsDir) => {
      runDbmateUp(tempDbPath, { migrationsDirectory: migrationsDir });
      const database = new DatabaseSync(tempDbPath);
      try {
        validatePostsMigrationCompleteness(database);
      } finally {
        database.close();
      }
    }
  });
  process.env[TEST_MIGRATION_TEMPLATE_PATH_ENV] = templatePath;

  return () => {
    if (process.env[TEST_MIGRATION_TEMPLATE_PATH_ENV] === templatePath) {
      if (previous === undefined) delete process.env[TEST_MIGRATION_TEMPLATE_PATH_ENV];
      else process.env[TEST_MIGRATION_TEMPLATE_PATH_ENV] = previous;
    }
    try {
      release?.();
    } catch {
      // Best-effort cleanup of coordinator-owned migration template.
    }
  };
}
