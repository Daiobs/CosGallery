import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type MigrationModule = typeof import('../src/db/migration.js');

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(testDirectory, '..');
const bundledMigrationsDirectory = path.join(serverRoot, 'db', 'migrations');

async function copyBundledMigrations(
  targetDirectory: string,
  options: { exclude?: readonly string[]; lineEnding?: 'lf' | 'crlf' } = {}
): Promise<string> {
  await fs.mkdir(targetDirectory, { recursive: true });
  const excludeSet = new Set(options.exclude ?? []);
  const files = (await fs.readdir(bundledMigrationsDirectory)).sort();
  for (const filename of files) {
    if (excludeSet.has(filename)) continue;
    const sourcePath = path.join(bundledMigrationsDirectory, filename);
    const targetPath = path.join(targetDirectory, filename);
    if (options.lineEnding) {
      const text = await fs.readFile(sourcePath, 'utf8');
      const normalized = text.replace(/\r\n/g, '\n');
      const converted = options.lineEnding === 'crlf' ? normalized.replace(/\n/g, '\r\n') : normalized;
      await fs.writeFile(targetPath, converted, 'utf8');
    } else {
      await fs.copyFile(sourcePath, targetPath);
    }
  }
  return targetDirectory;
}

function listAppliedVersions(database: DatabaseSync): string[] {
  return (
    database.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: string }>
  ).map((row) => row.version);
}

describe.sequential('migration manifest & applied schema compatibility guards (§7.4)', () => {
  let tempRoot = '';

  function stubTestEnv(nodeEnv: 'test' | 'production' = 'test'): void {
    vi.stubEnv('NODE_ENV', nodeEnv);
    vi.stubEnv('COSGALLERY_TEST_MIGRATION_TEMPLATE', '0');
    vi.stubEnv('DATA_ROOT', path.join(tempRoot, 'data'));
    vi.stubEnv('GALLERY_ROOT', path.join(tempRoot, 'gallery'));
    vi.stubEnv('DB_DIR', path.join(tempRoot, 'db'));
    vi.stubEnv('BACKUP_ROOT', path.join(tempRoot, 'backups'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(tempRoot, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(tempRoot, 'previews'));
  }

  async function importMigrationModule(): Promise<MigrationModule> {
    return import('../src/db/migration.js');
  }

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-mig-compat-'));
  });

  beforeEach(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
    await fs.rm(tempRoot, { recursive: true, force: true });
    await fs.mkdir(tempRoot, { recursive: true });
    stubTestEnv('test');
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('fails closed when installed migrations directory is missing latest SQL file 000040 expected by build-info.json without touching DB', async () => {
    const {
      inspectInstalledMigrationsDirectory,
      MigrationCompatibilityError,
      runDbmateUp,
      runStartupMigrations
    } = await importMigrationModule();

    const fullMigrationsDir = await copyBundledMigrations(path.join(tempRoot, 'full-migrations'));
    const expectedManifest = inspectInstalledMigrationsDirectory(fullMigrationsDir);
    expect(expectedManifest.count).toBeGreaterThanOrEqual(40);
    expect(expectedManifest.latestVersion).toBe('000044');

    const buildInfoPath = path.join(tempRoot, 'build-info.json');
    await fs.writeFile(
      buildInfoPath,
      JSON.stringify({
        product: 'CosGallery',
        version: '1.2.2',
        commit: 'a'.repeat(40),
        tree: 'b'.repeat(40),
        dirty: false,
        builtAt: '2026-12-12T00:00:00.000Z',
        node: process.version,
        migrations: expectedManifest
      })
    );

    // Prepare an existing DB at 000039 and a stale installed migrations dir missing 000040
    const staleMigrationsDir = await copyBundledMigrations(path.join(tempRoot, 'stale-migrations'), {
      exclude: ['000040_upstream_staging_and_unpack.sql']
    });
    const databasePath = path.join(tempRoot, 'db', 'gallery.sqlite');
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    runStartupMigrations({ databasePath, migrationsDirectory: staleMigrationsDir });

    const beforeBytes = await fs.readFile(databasePath);

    // Startup with compiled build-info expecting 000040 MUST fail closed before any DB write
    let caught: unknown;
    try {
      runStartupMigrations({
        databasePath,
        migrationsDirectory: staleMigrationsDir,
        buildInfoPath
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MigrationCompatibilityError);
    expect((caught as InstanceType<typeof MigrationCompatibilityError>).code).toBe('MIGRATION_MANIFEST_MISMATCH');
    expect((caught as Error).message).toContain('000040_upstream_staging_and_unpack.sql');
    expect((caught as Error).message).toContain('missing:');

    // DB bytes and applied versions remain untouched, and 0 backup points were written
    expect(await fs.readFile(databasePath)).toEqual(beforeBytes);
    expect(fsSync.existsSync(path.join(tempRoot, 'backups'))).toBe(false);

    // Direct runDbmateUp (used by init-db) also fails closed without creating a new DB file
    const freshDbPath = path.join(tempRoot, 'db', 'never-created.sqlite');
    expect(() =>
      runDbmateUp(freshDbPath, {
        migrationsDirectory: staleMigrationsDir,
        buildInfoPath
      })
    ).toThrow(/000040_upstream_staging_and_unpack\.sql/);
    expect(fsSync.existsSync(freshDbPath)).toBe(false);
  }, 20_000);

  it('fails closed when a SQL migration file digest is modified or an unexpected SQL file exists on disk', async () => {
    const {
      inspectInstalledMigrationsDirectory,
      MigrationCompatibilityError,
      runStartupMigrations
    } = await importMigrationModule();

    const migrationsDir = await copyBundledMigrations(path.join(tempRoot, 'migrations'));
    const expectedManifest = inspectInstalledMigrationsDirectory(migrationsDir);
    const buildInfoPath = path.join(tempRoot, 'build-info.json');
    await fs.writeFile(
      buildInfoPath,
      JSON.stringify({ product: 'CosGallery', version: '1.2.2', migrations: expectedManifest })
    );

    const databasePath = path.join(tempRoot, 'db', 'gallery.sqlite');
    await fs.mkdir(path.dirname(databasePath), { recursive: true });

    // Modify 000040 content on disk
    const sql40Path = path.join(migrationsDir, '000040_upstream_staging_and_unpack.sql');
    const original40 = await fs.readFile(sql40Path, 'utf8');
    await fs.writeFile(sql40Path, `${original40}\n-- tampered comment\n`, 'utf8');

    let tamperedError: unknown;
    try {
      runStartupMigrations({ databasePath, migrationsDirectory: migrationsDir, buildInfoPath });
    } catch (error) {
      tamperedError = error;
    }
    expect(tamperedError).toBeInstanceOf(MigrationCompatibilityError);
    expect((tamperedError as InstanceType<typeof MigrationCompatibilityError>).code).toBe('MIGRATION_MANIFEST_MISMATCH');
    expect((tamperedError as Error).message).toContain('modified: 000040_upstream_staging_and_unpack.sql');
    expect(fsSync.existsSync(databasePath)).toBe(false);

    // Restore 000040 and drop an unexpected SQL file
    await fs.writeFile(sql40Path, original40, 'utf8');
    await fs.writeFile(
      path.join(migrationsDir, '000099_rogue.sql'),
      '-- migrate:up\nSELECT 1;\n-- migrate:down\nSELECT 1;\n',
      'utf8'
    );

    let extraError: unknown;
    try {
      runStartupMigrations({ databasePath, migrationsDirectory: migrationsDir, buildInfoPath });
    } catch (error) {
      extraError = error;
    }
    expect(extraError).toBeInstanceOf(MigrationCompatibilityError);
    expect((extraError as InstanceType<typeof MigrationCompatibilityError>).code).toBe('MIGRATION_MANIFEST_MISMATCH');
    expect((extraError as Error).message).toContain('unexpected: 000099_rogue.sql');
    expect(fsSync.existsSync(databasePath)).toBe(false);
  }, 20_000);

  it('refuses reverse rollback when DB already has 000040 applied while installed code/migrations only go up to 000039, preserving DB and business data', async () => {
    const {
      inspectInstalledMigrationsDirectory,
      MigrationCompatibilityError,
      runStartupMigrations
    } = await importMigrationModule();

    const databasePath = path.join(tempRoot, 'db', 'gallery.sqlite');
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    runStartupMigrations({ databasePath });

    // Seed business data into both core table (folders) and 000040 table (upstream_staging_batches)
    const seededDb = new DatabaseSync(databasePath);
    try {
      seededDb
        .prepare("INSERT INTO folders (id, slug, name, folder_path) VALUES (1, 'creator-a', 'Creator A', 'creator-a')")
        .run();
      seededDb
        .prepare(
          `INSERT INTO upstream_staging_batches (
             id, cloud_root_path, local_unpack_inbox_root, status, created_at, updated_at
           ) VALUES ('batch-000040', '/staging/batch-000040', 'inbox/batch-000040', 'open', '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z')`
        )
        .run();
      expect(listAppliedVersions(seededDb).at(-1)).toBe('000044');
    } finally {
      seededDb.close();
    }

    const beforeBytes = await fs.readFile(databasePath);

    // Rolled-back code has both build-info.json and migrations directory aligned at 000039
    const rolledBackMigrationsDir = await copyBundledMigrations(path.join(tempRoot, 'rollback-000039'), {
      exclude: ['000040_upstream_staging_and_unpack.sql', '000041_work_namespace_tags.sql', '000042_smart_collections.sql', '000043_phase1_local_identity_and_hygiene.sql', '000044_phase2a_retire_legacy_costuan_data.sql']
    });
    const rollbackManifest = inspectInstalledMigrationsDirectory(rolledBackMigrationsDir);
    expect(rollbackManifest.latestVersion).toBe('000039');
    const rollbackBuildInfoPath = path.join(tempRoot, 'rollback-build-info.json');
    await fs.writeFile(
      rollbackBuildInfoPath,
      JSON.stringify({ product: 'CosGallery', version: '1.2.1', migrations: rollbackManifest })
    );

    // 1. With matching rolled-back build-info.json
    let caughtWithBuildInfo: unknown;
    try {
      runStartupMigrations({
        databasePath,
        migrationsDirectory: rolledBackMigrationsDir,
        buildInfoPath: rollbackBuildInfoPath
      });
    } catch (error) {
      caughtWithBuildInfo = error;
    }
    expect(caughtWithBuildInfo).toBeInstanceOf(MigrationCompatibilityError);
    expect((caughtWithBuildInfo as InstanceType<typeof MigrationCompatibilityError>).code).toBe('SCHEMA_AHEAD_OF_CODE');
    expect((caughtWithBuildInfo as Error).message).toContain('000044');
    expect((caughtWithBuildInfo as Error).message).toContain('000039');

    // 2. Even without build-info.json (e.g. tsx/dev rollback), schema-ahead check still fails closed
    let caughtWithoutBuildInfo: unknown;
    try {
      runStartupMigrations({
        databasePath,
        migrationsDirectory: rolledBackMigrationsDir
      });
    } catch (error) {
      caughtWithoutBuildInfo = error;
    }
    expect(caughtWithoutBuildInfo).toBeInstanceOf(MigrationCompatibilityError);
    expect((caughtWithoutBuildInfo as InstanceType<typeof MigrationCompatibilityError>).code).toBe('SCHEMA_AHEAD_OF_CODE');

    // Verify DB was NEVER downgraded or modified, and business rows remain 100% intact
    expect(await fs.readFile(databasePath)).toEqual(beforeBytes);
    expect(fsSync.existsSync(path.join(tempRoot, 'backups'))).toBe(false);
    const verifyDb = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(listAppliedVersions(verifyDb)).toContain('000040');
      expect(verifyDb.prepare('SELECT id, slug FROM folders WHERE id = 1').get()).toEqual({ id: 1, slug: 'creator-a' });
      expect(verifyDb.prepare("SELECT id, status FROM upstream_staging_batches WHERE id = 'batch-000040'").get()).toEqual({
        id: 'batch-000040',
        status: 'open'
      });
    } finally {
      verifyDb.close();
    }
  }, 20_000);

  it('refuses startup when a middle applied migration (000039) is missing from installed migrations dir', async () => {
    const { MigrationCompatibilityError, runStartupMigrations } = await importMigrationModule();
    const databasePath = path.join(tempRoot, 'db', 'gallery.sqlite');
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    runStartupMigrations({ databasePath });

    const missingMiddleDir = await copyBundledMigrations(path.join(tempRoot, 'missing-000039'), {
      exclude: ['000039_upstream_update_radar.sql']
    });

    let caught: unknown;
    try {
      runStartupMigrations({ databasePath, migrationsDirectory: missingMiddleDir });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MigrationCompatibilityError);
    expect((caught as InstanceType<typeof MigrationCompatibilityError>).code).toBe('UNKNOWN_APPLIED_MIGRATIONS');
    expect((caught as Error).message).toContain('000039');
  }, 20_000);

  it('succeeds cleanly on aligned compiled installation (upgrading 000039 -> 000040, CRLF vs LF, and idempotent restart)', async () => {
    const { inspectInstalledMigrationsDirectory, runStartupMigrations } = await importMigrationModule();

    // Build manifest from LF SQL files while installed migrations use CRLF (cross-OS CI -> Windows parity)
    const lfMigrationsDir = await copyBundledMigrations(path.join(tempRoot, 'lf-migrations'), { lineEnding: 'lf' });
    const crlfMigrationsDir = await copyBundledMigrations(path.join(tempRoot, 'crlf-migrations'), { lineEnding: 'crlf' });
    const lfManifest = inspectInstalledMigrationsDirectory(lfMigrationsDir);
    const buildInfoPath = path.join(tempRoot, 'build-info.json');
    await fs.writeFile(
      buildInfoPath,
      JSON.stringify({ product: 'CosGallery', version: '1.2.2', migrations: lfManifest })
    );

    // Start DB at 000039
    const through039Dir = await copyBundledMigrations(path.join(tempRoot, 'through-000039'), {
      exclude: ['000040_upstream_staging_and_unpack.sql', '000041_work_namespace_tags.sql', '000042_smart_collections.sql', '000043_phase1_local_identity_and_hygiene.sql', '000044_phase2a_retire_legacy_costuan_data.sql']
    });
    const databasePath = path.join(tempRoot, 'db', 'gallery.sqlite');
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    runStartupMigrations({ databasePath, migrationsDirectory: through039Dir });

    // Upgrade to 000040 with aligned CRLF migrations + LF build-info.json
    const upgradeResult = runStartupMigrations({
      databasePath,
      migrationsDirectory: crlfMigrationsDir,
      buildInfoPath
    });
    expect(upgradeResult.usedInMemoryDatabase).toBe(false);

    // Idempotent second startup succeeds cleanly
    runStartupMigrations({
      databasePath,
      migrationsDirectory: crlfMigrationsDir,
      buildInfoPath
    });

    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(listAppliedVersions(db).at(-1)).toBe('000044');
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'upstream_staging_batches'").get()
      ).toEqual({ name: 'upstream_staging_batches' });
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'work_tags'").get()
      ).toEqual({ name: 'work_tags' });
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'smart_collections'").get()
      ).toEqual({ name: 'smart_collections' });
    } finally {
      db.close();
    }
  }, 20_000);

  it('preserves backwards compatibility with legacy build-info.json, missing build-info.json, and fails closed on corrupt build-info.json', async () => {
    const {
      inspectInstalledMigrationsDirectory,
      MigrationCompatibilityError,
      runStartupMigrations
    } = await importMigrationModule();

    const migrationsDir = await copyBundledMigrations(path.join(tempRoot, 'migrations'));
    const databasePath = path.join(tempRoot, 'db', 'gallery.sqlite');
    await fs.mkdir(path.dirname(databasePath), { recursive: true });

    // 1. Legacy build-info.json without migrations field succeeds
    const legacyBuildInfoPath = path.join(tempRoot, 'legacy-build-info.json');
    await fs.writeFile(
      legacyBuildInfoPath,
      JSON.stringify({ product: 'CosGallery', version: '1.2.1', commit: 'a'.repeat(40), tree: 'b'.repeat(40), dirty: false })
    );
    expect(() =>
      runStartupMigrations({ databasePath, migrationsDirectory: migrationsDir, buildInfoPath: legacyBuildInfoPath })
    ).not.toThrow();

    // 2. Non-existent build-info.json (dev/tsx) succeeds
    expect(() =>
      runStartupMigrations({
        databasePath,
        migrationsDirectory: migrationsDir,
        buildInfoPath: path.join(tempRoot, 'does-not-exist-build-info.json')
      })
    ).not.toThrow();

    // 3. Corrupt build-info.json (invalid JSON or tampered digest) fails closed
    const corruptJsonPath = path.join(tempRoot, 'corrupt-build-info.json');
    await fs.writeFile(corruptJsonPath, '{not-valid-json', 'utf8');
    expect(() =>
      runStartupMigrations({ databasePath, migrationsDirectory: migrationsDir, buildInfoPath: corruptJsonPath })
    ).toThrow(MigrationCompatibilityError);

    const manifest = inspectInstalledMigrationsDirectory(migrationsDir);
    const badDigestPath = path.join(tempRoot, 'bad-digest-build-info.json');
    await fs.writeFile(
      badDigestPath,
      JSON.stringify({ product: 'CosGallery', version: '1.2.2', migrations: { ...manifest, digest: '0'.repeat(64) } })
    );
    expect(() =>
      runStartupMigrations({ databasePath, migrationsDirectory: migrationsDir, buildInfoPath: badDigestPath })
    ).toThrow(/Corrupt or inconsistent migrations manifest/);
  }, 20_000);

  it('allows forward incremental synthetic migration dir only in isolated test mode and refuses it in production mode', async () => {
    const databasePath = path.join(tempRoot, 'db', 'gallery.sqlite');
    await fs.mkdir(path.dirname(databasePath), { recursive: true });

    const { runStartupMigrations: runTestMigrations } = await importMigrationModule();
    runTestMigrations({ databasePath });

    const incrementalDir = path.join(tempRoot, 'incremental-only');
    await fs.mkdir(incrementalDir, { recursive: true });
    await fs.writeFile(
      path.join(incrementalDir, '900001_synthetic.sql'),
      '-- migrate:up\nCREATE TABLE synthetic_inc(id INTEGER PRIMARY KEY);\n-- migrate:down\nDROP TABLE synthetic_inc;\n',
      'utf8'
    );

    // In production mode, a partial migrations directory missing 000001..000040 must fail closed!
    vi.resetModules();
    stubTestEnv('production');
    const {
      MigrationCompatibilityError: ProdCompatError,
      runStartupMigrations: runProdMigrations
    } = await importMigrationModule();

    let prodError: unknown;
    try {
      runProdMigrations({ databasePath, migrationsDirectory: incrementalDir });
    } catch (error) {
      prodError = error;
    }
    expect(prodError).toBeInstanceOf(ProdCompatError);
    expect((prodError as InstanceType<typeof ProdCompatError>).code).toBe('UNKNOWN_APPLIED_MIGRATIONS');

    // In isolated test mode, the incremental synthetic directory is permitted
    vi.resetModules();
    stubTestEnv('test');
    const { runStartupMigrations: runTestMigrationsAgain } = await importMigrationModule();
    expect(() =>
      runTestMigrationsAgain({ databasePath, migrationsDirectory: incrementalDir })
    ).not.toThrow();
  }, 20_000);

  it('[PR51-P2-2] fails closed when compiled production build is missing build-info.json (ENOENT), while keeping legacy build-info without migrations compatible', async () => {
    const migrationsDir = await copyBundledMigrations(path.join(tempRoot, 'prod-migrations'));
    const databasePath = path.join(tempRoot, 'db', 'gallery.sqlite');
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    // Initialize DB in test mode first
    const { runStartupMigrations: initTest } = await importMigrationModule();
    initTest({ databasePath, migrationsDirectory: migrationsDir });

    vi.resetModules();
    stubTestEnv('production');
    const { MigrationCompatibilityError: ProdError, runStartupMigrations: runProd } = await importMigrationModule();

    // Missing build-info.json in compiled production runtime -> MUST fail closed!
    let caught: unknown;
    try {
      runProd({
        databasePath,
        migrationsDirectory: migrationsDir,
        buildInfoPath: path.join(tempRoot, 'missing-dist-build-info.json'),
        compiledRuntime: true
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProdError);
    expect((caught as InstanceType<typeof ProdError>).code).toBe('MIGRATION_MANIFEST_MISMATCH');
    expect((caught as Error).message).toContain('missing build-info.json');

    // Legacy build-info.json (valid JSON object without migrations field) still allowed in compiled production!
    const legacyBuildInfo = path.join(tempRoot, 'legacy-prod-build-info.json');
    await fs.writeFile(legacyBuildInfo, JSON.stringify({ product: 'CosGallery', version: '1.2.1' }), 'utf8');
    expect(() =>
      runProd({
        databasePath,
        migrationsDirectory: migrationsDir,
        buildInfoPath: legacyBuildInfo,
        compiledRuntime: true
      })
    ).not.toThrow();
  }, 20_000);
});
