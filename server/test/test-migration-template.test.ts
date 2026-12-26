import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  defaultMigrationsDirectory,
  runDbmateUp,
  runStartupMigrations
} from '../src/db/migration.js';
import {
  canUseTestMigrationTemplate,
  computeMigrationsDirectorySignature,
  TEST_MIGRATION_TEMPLATE_ENV,
  TEST_MIGRATION_TEMPLATE_PATH_ENV
} from '../src/db/test-migration-template.js';
import setup from './global-setup.js';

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

  async function isolatedCoordinator() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-template-owner-'));
    tempRoots.push(root);
    for (const key of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(key, root);
    expect(os.tmpdir()).toBe(root);
    vi.stubEnv(TEST_MIGRATION_TEMPLATE_ENV, '1');
    vi.stubEnv(TEST_MIGRATION_TEMPLATE_PATH_ENV, undefined);
    const hash = computeMigrationsDirectorySignature(defaultMigrationsDirectory());
    return { root, hash, local: path.join(root, `cosgallery-vitest-migrated-${process.pid}-${hash}.sqlite`) };
  }

  it.each(['inherited', 'same-pid'])('preserves the %s template and restores the previous environment', async mode => {
    const { root, hash, local } = await isolatedCoordinator();
    const inherited = path.join(root, `parent-${hash}.sqlite`);
    const fixture = mode === 'inherited' ? inherited : local;
    const db = new DatabaseSync(fixture);
    try {
      db.exec('CREATE TABLE fixture(value TEXT)');
    } finally {
      db.close();
    }
    const before = await fs.readFile(fixture);
    vi.stubEnv(TEST_MIGRATION_TEMPLATE_PATH_ENV, inherited);
    const teardown = setup();
    expect(process.env[TEST_MIGRATION_TEMPLATE_PATH_ENV]).toBe(fixture);
    teardown();
    expect.soft(process.env[TEST_MIGRATION_TEMPLATE_PATH_ENV]).toBe(inherited);
    expect(await fs.readFile(fixture)).toEqual(before);
  });

  it('refuses an empty template at publication without replacing it or the previous environment', async () => {
    const { root, local } = await isolatedCoordinator();
    const previous = path.join(root, 'previous.sqlite');
    vi.stubEnv(TEST_MIGRATION_TEMPLATE_PATH_ENV, previous);
    await fs.writeFile(local, '', { flag: 'wx' });
    expect.soft(() => setup()).toThrow(expect.objectContaining({ code: 'EEXIST' }));
    expect(process.env[TEST_MIGRATION_TEMPLATE_PATH_ENV]).toBe(previous);
    expect((await fs.stat(local)).size).toBe(0);
  });

  it('leaves the template in place when another publisher wins the link race', async () => {
    const { local } = await isolatedCoordinator();
    const link = fsSync.linkSync;
    const publish = vi.spyOn(fsSync, 'linkSync').mockImplementation((source, target) => {
      if (target === local) fsSync.copyFileSync(source, local, fsSync.constants.COPYFILE_EXCL);
      link(source, target);
    });
    try {
      const teardown = setup();
      expect(publish).toHaveBeenCalledWith(expect.any(String), local);
      teardown();
      expect(fsSync.existsSync(local)).toBe(true);
    } finally {
      publish.mockRestore();
    }
  });

  it.each(['unchanged', 'replaced'])('cleans up only its own newly published template (%s)', async mode => {
    const { root, local } = await isolatedCoordinator();
    const teardown = setup();
    expect(process.env[TEST_MIGRATION_TEMPLATE_PATH_ENV]).toBe(local);
    expect(fsSync.existsSync(local)).toBe(true);
    if (mode === 'replaced') {
      await fs.rename(local, path.join(root, 'original.sqlite'));
      await fs.writeFile(local, 'replacement', { flag: 'wx' });
    }
    teardown();
    expect(process.env[TEST_MIGRATION_TEMPLATE_PATH_ENV]).toBeUndefined();
    if (mode === 'replaced') expect(await fs.readFile(local, 'utf8')).toBe('replacement');
    else expect(fsSync.existsSync(local)).toBe(false);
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

  it('preserves a database created by another worker after the startup precheck', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-template-copy-'));
    tempRoots.push(root);
    vi.stubEnv(TEST_MIGRATION_TEMPLATE_ENV, '1');
    const databasePath = path.join(root, 'gallery.sqlite');
    const marker = Buffer.from('created by another worker');
    const copy = fsSync.copyFileSync;
    const publish = vi.spyOn(fsSync, 'copyFileSync').mockImplementation((source, target, flags) => {
      if (target === databasePath) fsSync.writeFileSync(databasePath, marker, { flag: 'wx' });
      copy(source, target, flags);
    });
    try {
      expect.soft(() => runStartupMigrations({ databasePath })).toThrow(expect.objectContaining({ code: 'EEXIST' }));
      expect(fsSync.readFileSync(databasePath).equals(marker)).toBe(true);
    } finally {
      publish.mockRestore();
    }
  });

  it.each(['file', 'shell'])('ignores dbmate table overrides from the caller %s in isolated tests', async source => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-dbm-env-'));
    tempRoots.push(root);
    const databasePath = path.join(root, 'fixture.sqlite');
    await fs.writeFile(path.join(root, '.env'), 'DBMATE_MIGRATIONS_TABLE=outside_schema\n');
    vi.stubEnv('DBMATE_MIGRATIONS_TABLE', source === 'shell' ? 'outside_schema' : undefined);
    const fromFixture = (command: string, args: string[], options: SpawnSyncOptions) => {
      expect(args[args.indexOf('--env-file') + 1]).toBe(os.devNull);
      return spawnSync(command, args, { ...options, cwd: root });
    };
    runDbmateUp(databasePath, { spawnSyncImpl: fromFixture as typeof spawnSync });
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name);
      expect.soft(tables).not.toContain('outside_schema');
      expect(tables).toContain('schema_migrations');
    } finally {
      db.close();
    }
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
