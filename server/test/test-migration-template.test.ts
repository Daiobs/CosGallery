import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  defaultMigrationsDirectory,
  runStartupMigrations
} from '../src/db/migration.js';
import {
  canUseTestMigrationTemplate,
  TEST_MIGRATION_TEMPLATE_ENV
} from '../src/db/test-migration-template.js';

function snapshotSchema(databasePath: string) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const objects = db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name")
      .all();
    const migrations = db
      .prepare('SELECT version FROM schema_migrations ORDER BY version')
      .all();
    return { objects, migrations };
  } finally {
    db.close();
  }
}

describe('test migration template cache guardrails and parity', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses activation outside isolated Vitest test mode or when opted out/customized', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-template-guard-'));
    tempRoots.push(root);
    const targetDb = path.join(root, 'db', 'gallery.sqlite');
    const migrationsDir = defaultMigrationsDirectory();

    expect(
      canUseTestMigrationTemplate({
        targetDatabasePath: targetDb,
        nodeEnv: 'test',
        migrationsDirectory: migrationsDir,
        defaultMigrationsDirectory: migrationsDir,
        hasCustomSpawnSync: false,
        env: { VITEST: 'true' }
      })
    ).toBe(true);

    // Must NEVER activate outside Vitest
    expect(
      canUseTestMigrationTemplate({
        targetDatabasePath: targetDb,
        nodeEnv: 'test',
        migrationsDirectory: migrationsDir,
        defaultMigrationsDirectory: migrationsDir,
        hasCustomSpawnSync: false,
        env: {}
      })
    ).toBe(false);

    // Must NEVER activate in production mode
    expect(
      canUseTestMigrationTemplate({
        targetDatabasePath: targetDb,
        nodeEnv: 'production',
        migrationsDirectory: migrationsDir,
        defaultMigrationsDirectory: migrationsDir,
        hasCustomSpawnSync: false,
        env: { VITEST: 'true' }
      })
    ).toBe(false);

    // Must NEVER activate when explicitly disabled via env
    expect(
      canUseTestMigrationTemplate({
        targetDatabasePath: targetDb,
        nodeEnv: 'test',
        migrationsDirectory: migrationsDir,
        defaultMigrationsDirectory: migrationsDir,
        hasCustomSpawnSync: false,
        env: { VITEST: 'true', [TEST_MIGRATION_TEMPLATE_ENV]: '0' }
      })
    ).toBe(false);

    // Must NEVER activate when a custom migrations directory or spawnSyncImpl is provided
    expect(
      canUseTestMigrationTemplate({
        targetDatabasePath: targetDb,
        nodeEnv: 'test',
        migrationsDirectory: path.join(root, 'custom-migrations'),
        defaultMigrationsDirectory: migrationsDir,
        hasCustomSpawnSync: false,
        env: { VITEST: 'true' }
      })
    ).toBe(false);

    expect(
      canUseTestMigrationTemplate({
        targetDatabasePath: targetDb,
        nodeEnv: 'test',
        migrationsDirectory: migrationsDir,
        defaultMigrationsDirectory: migrationsDir,
        hasCustomSpawnSync: true,
        env: { VITEST: 'true' }
      })
    ).toBe(false);
  });

  it('produces schema and schema_migrations identical to direct dbmate execution', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-template-parity-'));
    tempRoots.push(root);
    const directDb = path.join(root, 'direct', 'gallery.sqlite');
    const cachedDb = path.join(root, 'cached', 'gallery.sqlite');
    await fs.mkdir(path.dirname(directDb), { recursive: true });
    await fs.mkdir(path.dirname(cachedDb), { recursive: true });

    vi.stubEnv(TEST_MIGRATION_TEMPLATE_ENV, '0');
    runStartupMigrations({ databasePath: directDb });

    vi.unstubAllEnvs();
    runStartupMigrations({ databasePath: cachedDb });

    expect(snapshotSchema(cachedDb)).toEqual(snapshotSchema(directDb));
  });
});
