import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApplicationRecoveryService,
  type ApplicationRecoveryConfig,
  readRecoveryPoints,
  waitForRecoveryCreates
} from '../src/services/application-recovery-core.js';
import { applyRecoveryRetention } from '../src/services/application-recovery-worker.js';
import { schemaSql } from '../src/db/schema.js';

const tempRoots: string[] = [];

afterEach(async () => {
  await waitForRecoveryCreates();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createTempRoot(prefix = 'application-recovery-concurrency-'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function createRebuildEligibleDatabase(
  dbPath: string,
  options: { paddingRows?: number } = {}
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON; BEGIN;');
    db.exec(schemaSql);
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY);
      INSERT OR IGNORE INTO schema_migrations (version) VALUES ('000040');
      INSERT INTO folders (id, slug, name, folder_path)
        VALUES (1, 'creator-one', 'Creator One', 'Creator One');
      INSERT INTO posts (id, folder_id, source_path, sort_timestamp)
        VALUES (1, 1, 'Creator One/Work One', 1000),
               (2, 1, 'Creator One/Work Two', 2000);
      INSERT INTO images (
        id, folder_id, filename, extension, relative_path, absolute_path,
        file_size, width, height, mime_type, checksum_or_fingerprint,
        mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path
      ) VALUES (
        1, 1, '001.jpg', '.jpg', 'Creator One/Work One/001.jpg', 'synthetic/001.jpg',
        1024, 100, 100, 'image/jpeg', 'fp-1', 1000, '2026-01-01T00:00:00.000Z', 1000, 't1', 'p1'
      ), (
        2, 1, '002.jpg', '.jpg', 'Creator One/Work Two/002.jpg', 'synthetic/002.jpg',
        1024, 100, 100, 'image/jpeg', 'fp-2', 2000, '2026-01-01T00:00:00.000Z', 2000, 't2', 'p2'
      );
      INSERT INTO post_items (post_id, image_id, position) VALUES (1, 1, 1), (2, 2, 1);
      INSERT INTO likes (post_id, created_at) VALUES (1, '2026-01-01T00:00:00.000Z');
      INSERT INTO collections (id, slug, name, is_default)
        VALUES (1, 'initial-favorites', 'Initial Favorites', 1);
      INSERT INTO collection_items (collection_id, post_id) VALUES (1, 1);
    `);

    const paddingRows = options.paddingRows ?? 0;
    if (paddingRows > 0) {
      db.exec('CREATE TABLE recovery_test_padding (id INTEGER PRIMARY KEY, payload BLOB NOT NULL);');
      const insertPadding = db.prepare('INSERT INTO recovery_test_padding (id, payload) VALUES (?, ?)');
      const chunk = Buffer.alloc(4096, 0x5a);
      for (let i = 1; i <= paddingRows; i++) {
        insertPadding.run(i, chunk);
      }
    }
    db.exec('COMMIT;');
  } finally {
    db.close();
  }
}

function createSimpleMarkerDatabase(dbPath: string, marker: string, paddingRows = 0): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('BEGIN;');
    db.exec(`
      CREATE TABLE schema_migrations (version TEXT PRIMARY KEY);
      INSERT INTO schema_migrations (version) VALUES ('000040');
      CREATE TABLE facts (id INTEGER PRIMARY KEY, marker TEXT NOT NULL);
      INSERT INTO facts (id, marker) VALUES (1, '${marker}');
    `);
    if (paddingRows > 0) {
      db.exec('CREATE TABLE recovery_test_padding (id INTEGER PRIMARY KEY, payload BLOB NOT NULL);');
      const stmt = db.prepare('INSERT INTO recovery_test_padding (id, payload) VALUES (?, ?)');
      const chunk = Buffer.alloc(4096, 0x33);
      for (let i = 1; i <= paddingRows; i++) {
        stmt.run(i, chunk);
      }
    }
    db.exec('COMMIT;');
  } finally {
    db.close();
  }
}

function createConfig(
  root: string,
  overrides: Partial<ApplicationRecoveryConfig> = {}
): ApplicationRecoveryConfig {
  const envFile = path.join(root, '.env');
  if (!fs.existsSync(envFile)) {
    fs.writeFileSync(envFile, 'SERVER_PORT=4141\n');
  }
  const privateRoot = path.join(root, 'private');
  fs.mkdirSync(privateRoot, { recursive: true });
  return {
    backupRoot: path.join(root, 'data_backup'),
    sourceDbPath: path.join(root, 'data', 'gallery.sqlite'),
    instanceId: 'synthetic-instance-a',
    codeVersion: 'test-head',
    configFiles: [{ path: envFile, label: '.env' }],
    privateRoot,
    forbiddenRoots: [path.join(root, 'gallery')],
    automatic: { enabled: true, intervalHours: 24, retainDaily: 7, retainWeekly: 4 },
    ...overrides
  };
}

/**
 * Waits until the in-flight worker has completed `backup(source, destination)` and copied
 * `config/.env` into `.partial-*`, proving the SQLite snapshot has already been captured while
 * integrity validation and SHA-256 hashing are still running.
 */
async function waitForPostSnapshotStage(backupRoot: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(backupRoot)) {
      for (const entry of fs.readdirSync(backupRoot)) {
        if (entry.startsWith('.partial-point-')) {
          const copiedEnv = path.join(backupRoot, entry, 'config', '.env');
          if (fs.existsSync(copiedEnv)) {
            return path.join(backupRoot, entry);
          }
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for recovery worker to reach post-snapshot validation stage');
}

describe('application recovery point concurrency & deduplication isolation (§7.3)', () => {
  it('does not coalesce concurrent pre-rebuild into in-flight daily; captures post-daily mutations and survives daily retention', async () => {
    const root = createTempRoot();
    const config = createConfig(root);
    // ~24 MB DB makes post-backup PRAGMA integrity_check + sha256 take a few hundred ms,
    // giving a deterministic window where `daily` has already captured gallery.sqlite but has not finished yet.
    createRebuildEligibleDatabase(config.sourceDbPath, { paddingRows: 6000 });

    const service = new ApplicationRecoveryService(config);
    let dailySettled = false;
    const rawDailyPromise = service.create('daily');
    const dailyPromise = rawDailyPromise.finally(() => {
      dailySettled = true;
    });

    await waitForPostSnapshotStage(config.backupRoot);
    expect(dailySettled).toBe(false);

    // Commit new favorite & collection mutations AFTER daily has already taken its SQLite snapshot.
    const liveDb = new DatabaseSync(config.sourceDbPath);
    try {
      liveDb.exec('PRAGMA busy_timeout = 5000;');
      liveDb.exec(`
        BEGIN;
        INSERT INTO likes (post_id, created_at) VALUES (2, '2026-06-01T12:00:00.000Z');
        INSERT INTO collections (id, slug, name, is_default)
          VALUES (2, 'post-daily-collection', 'Post-Daily Collection', 0);
        INSERT INTO collection_items (collection_id, post_id) VALUES (2, 2);
        COMMIT;
      `);
    } finally {
      liveDb.close();
    }

    // Invoke pre-rebuild concurrently while daily is still in flight.
    expect(dailySettled).toBe(false);
    const preRebuildPromise = service.create('pre-rebuild');
    expect(preRebuildPromise).not.toBe(rawDailyPromise);

    const [dailyPoint, preRebuildPoint] = await Promise.all([dailyPromise, preRebuildPromise]);

    expect(dailyPoint.reason).toBe('daily');
    expect(preRebuildPoint.reason).toBe('pre-rebuild');
    expect(preRebuildPoint.id).not.toBe(dailyPoint.id);
    expect(service.getStatus().active).toBeNull();

    // Daily snapshot must reflect the pre-mutation state (stale for rebuild!).
    const dailySnap = new DatabaseSync(
      path.join(config.backupRoot, dailyPoint.id, 'gallery.sqlite'),
      { readOnly: true }
    );
    try {
      expect(dailySnap.prepare('SELECT post_id FROM likes ORDER BY post_id').all()).toEqual([{ post_id: 1 }]);
      expect(
        dailySnap.prepare("SELECT slug FROM collections WHERE slug = 'post-daily-collection'").get()
      ).toBeUndefined();
    } finally {
      dailySnap.close();
    }

    // Pre-rebuild snapshot MUST contain the post-daily favorite & collection mutations!
    const preRebuildSnap = new DatabaseSync(
      path.join(config.backupRoot, preRebuildPoint.id, 'gallery.sqlite'),
      { readOnly: true }
    );
    try {
      expect(preRebuildSnap.prepare('SELECT post_id FROM likes ORDER BY post_id').all()).toEqual([
        { post_id: 1 },
        { post_id: 2 }
      ]);
      expect(
        preRebuildSnap.prepare("SELECT slug, name FROM collections WHERE slug = 'post-daily-collection'").get()
      ).toEqual({ slug: 'post-daily-collection', name: 'Post-Daily Collection' });
      expect(
        preRebuildSnap.prepare('SELECT post_id FROM collection_items WHERE collection_id = 2').all()
      ).toEqual([{ post_id: 2 }]);
    } finally {
      preRebuildSnap.close();
    }

    // Simulate heavy daily retention rotation (45 synthetic daily points) and verify pre-rebuild survives.
    for (let i = 1; i <= 45; i++) {
      const id = `point-retention-${i}`;
      const dir = path.join(config.backupRoot, id);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'gallery.sqlite'), 'retention-fixture');
      fs.writeFileSync(
        path.join(dir, 'metadata.json'),
        JSON.stringify({
          ...dailyPoint,
          id,
          completedAt: new Date(Date.now() - i * 86_400_000).toISOString()
        })
      );
    }
    applyRecoveryRetention(config.backupRoot, config.instanceId, 7, 4);
    const remaining = readRecoveryPoints(config.backupRoot);
    expect(remaining.some((point) => point.id === preRebuildPoint.id && point.reason === 'pre-rebuild')).toBe(true);
    expect(remaining.filter((point) => point.reason === 'daily').length).toBeLessThanOrEqual(11);
  }, 30_000);

  it('keeps createPreRebuildRecoveryPoint() isolated from concurrent checkAutomaticRecoveryPoint()', async () => {
    const root = createTempRoot('application-recovery-service-race-');
    const envFile = path.join(root, 'isolated.env');
    fs.writeFileSync(envFile, 'BACKUP_AUTO_ENABLED=true\n');
    const galleryDir = path.join(root, 'gallery');
    fs.mkdirSync(galleryDir, { recursive: true });

    vi.stubEnv('DATA_ROOT', path.join(root, 'data'));
    vi.stubEnv('DB_DIR', path.join(root, 'db'));
    vi.stubEnv('GALLERY_ROOT', galleryDir);
    vi.stubEnv('THUMBNAILS_DIR', path.join(root, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(root, 'previews'));
    vi.stubEnv('BACKUP_ROOT', path.join(root, 'backups'));
    vi.stubEnv('APP_ENV_FILE', envFile);
    vi.stubEnv('APP_RUN_CONFIG_FILE', path.join(root, 'unused.run.xml'));
    vi.stubEnv('BACKUP_AUTO_ENABLED', 'true');

    const dbPath = path.join(root, 'db', 'gallery.sqlite');
    createRebuildEligibleDatabase(dbPath, { paddingRows: 6000 });

    const recoveryServiceModule = await import('../src/services/application-recovery-service.js');
    const { storageService } = await import('../src/services/storage-service.js');
    storageService.refreshAvailability();

    let dailyFinished = false;
    const dailyRun = recoveryServiceModule.checkAutomaticRecoveryPoint().finally(() => {
      dailyFinished = true;
    });

    await waitForPostSnapshotStage(path.join(root, 'backups'));
    expect(dailyFinished).toBe(false);

    const liveDb = new DatabaseSync(dbPath);
    try {
      liveDb.exec('PRAGMA busy_timeout = 5000;');
      liveDb.exec(`
        BEGIN;
        INSERT INTO likes (post_id, created_at) VALUES (2, '2026-06-02T00:00:00.000Z');
        INSERT INTO collections (id, slug, name, is_default)
          VALUES (2, 'adapter-pre-rebuild-col', 'Adapter Pre-Rebuild Collection', 0);
        INSERT INTO collection_items (collection_id, post_id) VALUES (2, 2);
        COMMIT;
      `);
    } finally {
      liveDb.close();
    }

    expect(dailyFinished).toBe(false);
    const preRebuildRun = recoveryServiceModule.createPreRebuildRecoveryPoint();
    await Promise.all([dailyRun, preRebuildRun]);
    await recoveryServiceModule.stopAutomaticRecoveryPoints();

    const points = readRecoveryPoints(path.join(root, 'backups'));
    const dailyPoint = points.find((point) => point.reason === 'daily');
    const preRebuildPoint = points.find((point) => point.reason === 'pre-rebuild');
    expect(dailyPoint).toBeDefined();
    expect(preRebuildPoint).toBeDefined();
    expect(preRebuildPoint!.id).not.toBe(dailyPoint!.id);

    const preRebuildSnap = new DatabaseSync(
      path.join(root, 'backups', preRebuildPoint!.id, 'gallery.sqlite'),
      { readOnly: true }
    );
    try {
      expect(
        preRebuildSnap.prepare("SELECT slug FROM collections WHERE slug = 'adapter-pre-rebuild-col'").get()
      ).toEqual({ slug: 'adapter-pre-rebuild-col' });
      expect(preRebuildSnap.prepare('SELECT post_id FROM likes ORDER BY post_id').all()).toEqual([
        { post_id: 1 },
        { post_id: 2 }
      ]);
    } finally {
      preRebuildSnap.close();
    }
  }, 30_000);

  it('does not coalesce concurrent requests with different instanceId sharing the same backupRoot', async () => {
    const root = createTempRoot();
    const sharedBackupRoot = path.join(root, 'shared_backups');
    const dbA = path.join(root, 'instance-a', 'gallery.sqlite');
    const dbB = path.join(root, 'instance-b', 'gallery.sqlite');
    createSimpleMarkerDatabase(dbA, 'marker-instance-a');
    createSimpleMarkerDatabase(dbB, 'marker-instance-b');

    const serviceA = new ApplicationRecoveryService(
      createConfig(root, {
        backupRoot: sharedBackupRoot,
        sourceDbPath: dbA,
        instanceId: 'instance-alpha'
      })
    );
    const serviceB = new ApplicationRecoveryService(
      createConfig(root, {
        backupRoot: sharedBackupRoot,
        sourceDbPath: dbB,
        instanceId: 'instance-beta'
      })
    );

    const promiseA = serviceA.create('daily');
    const promiseB = serviceB.create('daily');
    expect(promiseB).not.toBe(promiseA);

    const [pointA, pointB] = await Promise.all([promiseA, promiseB]);
    expect(pointA.id).not.toBe(pointB.id);
    expect(pointA.instanceId).toBe('instance-alpha');
    expect(pointB.instanceId).toBe('instance-beta');

    const snapA = new DatabaseSync(path.join(sharedBackupRoot, pointA.id, 'gallery.sqlite'), { readOnly: true });
    const snapB = new DatabaseSync(path.join(sharedBackupRoot, pointB.id, 'gallery.sqlite'), { readOnly: true });
    try {
      expect(snapA.prepare('SELECT marker FROM facts WHERE id = 1').get()).toEqual({ marker: 'marker-instance-a' });
      expect(snapB.prepare('SELECT marker FROM facts WHERE id = 1').get()).toEqual({ marker: 'marker-instance-b' });
    } finally {
      snapA.close();
      snapB.close();
    }
  }, 20_000);

  it('does not coalesce concurrent requests with different sourceDbPath or configFiles even for the same instanceId and reason', async () => {
    const root = createTempRoot();
    const sharedBackupRoot = path.join(root, 'shared_backups');
    const dbA = path.join(root, 'source-a', 'gallery.sqlite');
    const dbB = path.join(root, 'source-b', 'gallery.sqlite');
    createSimpleMarkerDatabase(dbA, 'from-db-a');
    createSimpleMarkerDatabase(dbB, 'from-db-b');

    const envA = path.join(root, 'a.env');
    const envB = path.join(root, 'b.env');
    fs.writeFileSync(envA, 'SERVER_PORT=4141\n');
    fs.writeFileSync(envB, 'SERVER_PORT=4142\n');

    const serviceA = new ApplicationRecoveryService(
      createConfig(root, {
        backupRoot: sharedBackupRoot,
        sourceDbPath: dbA,
        instanceId: 'shared-instance-id',
        configFiles: [{ path: envA, label: '.env' }]
      })
    );
    const serviceB = new ApplicationRecoveryService(
      createConfig(root, {
        backupRoot: sharedBackupRoot,
        sourceDbPath: dbB,
        instanceId: 'shared-instance-id',
        configFiles: [{ path: envA, label: '.env' }]
      })
    );

    // Concurrent daily creates for different sourceDbPath with same instanceId
    const dailyA = serviceA.create('daily');
    const dailyB = serviceB.create('daily');
    expect(dailyB).not.toBe(dailyA);

    const [pointA, pointB] = await Promise.all([dailyA, dailyB]);
    expect(pointA.id).not.toBe(pointB.id);

    const snapA = new DatabaseSync(path.join(sharedBackupRoot, pointA.id, 'gallery.sqlite'), { readOnly: true });
    const snapB = new DatabaseSync(path.join(sharedBackupRoot, pointB.id, 'gallery.sqlite'), { readOnly: true });
    try {
      expect(snapA.prepare('SELECT marker FROM facts WHERE id = 1').get()).toEqual({ marker: 'from-db-a' });
      expect(snapB.prepare('SELECT marker FROM facts WHERE id = 1').get()).toEqual({ marker: 'from-db-b' });
    } finally {
      snapA.close();
      snapB.close();
    }

    // Same instanceId and sourceDbPath, but different envFile path -> must not coalesce
    const serviceEnvA = new ApplicationRecoveryService(
      createConfig(root, {
        backupRoot: sharedBackupRoot,
        sourceDbPath: dbA,
        instanceId: 'shared-instance-id',
        configFiles: [{ path: envA, label: '.env' }]
      })
    );
    const serviceEnvB = new ApplicationRecoveryService(
      createConfig(root, {
        backupRoot: sharedBackupRoot,
        sourceDbPath: dbA,
        instanceId: 'shared-instance-id',
        configFiles: [{ path: envB, label: '.env' }]
      })
    );
    const manualA = serviceEnvA.create('manual');
    const manualB = serviceEnvB.create('manual');
    expect(manualB).not.toBe(manualA);
    const [manualPointA, manualPointB] = await Promise.all([manualA, manualB]);
    expect(manualPointA.id).not.toBe(manualPointB.id);
    expect(fs.readFileSync(path.join(sharedBackupRoot, manualPointA.id, 'config', '.env'), 'utf8')).toContain('4141');
    expect(fs.readFileSync(path.join(sharedBackupRoot, manualPointB.id, 'config', '.env'), 'utf8')).toContain('4142');

    // Same instanceId, sourceDbPath, and envFile, but different privateRoot -> must not coalesce
    const privateA = path.join(root, 'private-a');
    const privateB = path.join(root, 'private-b');
    fs.mkdirSync(privateA, { recursive: true });
    fs.mkdirSync(privateB, { recursive: true });
    fs.writeFileSync(path.join(privateA, 'sample.key'), 'private-key-a');
    fs.writeFileSync(path.join(privateB, 'sample.key'), 'private-key-b');

    const servicePrivA = new ApplicationRecoveryService(
      createConfig(root, {
        backupRoot: sharedBackupRoot,
        sourceDbPath: dbA,
        instanceId: 'shared-instance-id',
        configFiles: [{ path: envA, label: '.env' }],
        privateRoot: privateA
      })
    );
    const servicePrivB = new ApplicationRecoveryService(
      createConfig(root, {
        backupRoot: sharedBackupRoot,
        sourceDbPath: dbA,
        instanceId: 'shared-instance-id',
        configFiles: [{ path: envA, label: '.env' }],
        privateRoot: privateB
      })
    );
    const privManualA = servicePrivA.create('manual');
    const privManualB = servicePrivB.create('manual');
    expect(privManualB).not.toBe(privManualA);
    const [privPointA, privPointB] = await Promise.all([privManualA, privManualB]);
    expect(privPointA.id).not.toBe(privPointB.id);
    expect(fs.readFileSync(path.join(sharedBackupRoot, privPointA.id, 'private', 'sample.key'), 'utf8')).toBe('private-key-a');
    expect(fs.readFileSync(path.join(sharedBackupRoot, privPointB.id, 'private', 'sample.key'), 'utf8')).toBe('private-key-b');
  }, 30_000);

  it('serializes mixed purposes, never coalesces pre-rebuild/pre-migration, and still coalesces identical concurrent daily/manual calls', async () => {
    const root = createTempRoot();
    const config = createConfig(root);
    createSimpleMarkerDatabase(config.sourceDbPath, 'mixed-purpose-fixture');
    const service = new ApplicationRecoveryService(config);

    // Same-config duplicate concurrent daily -> coalesces safely
    const daily1 = service.create('daily');
    const daily2 = new ApplicationRecoveryService(config).create('daily');
    expect(daily2).toBe(daily1);

    // Concurrent manual & pre-rebuild & pre-migration -> never coalesce across reasons or across pre-operation snapshots
    const manual1 = service.create('manual');
    const manual2 = new ApplicationRecoveryService(config).create('manual');
    expect(manual1).not.toBe(daily1);
    expect(manual2).toBe(manual1);

    const preRebuild1 = service.create('pre-rebuild');
    const preRebuild2 = service.create('pre-rebuild');
    const preMigration1 = service.create('pre-migration');
    const preMigration2 = service.create('pre-migration');
    expect(preRebuild1).not.toBe(daily1);
    expect(preRebuild1).not.toBe(manual1);
    expect(preRebuild2).not.toBe(preRebuild1);
    expect(preMigration1).not.toBe(preRebuild1);
    expect(preMigration2).not.toBe(preMigration1);

    const [pDaily, pManual, pPre1, pPre2, pMig1, pMig2] = await Promise.all([
      daily1,
      manual1,
      preRebuild1,
      preRebuild2,
      preMigration1,
      preMigration2
    ]);
    expect(new Set([pDaily.id, pManual.id, pPre1.id, pPre2.id, pMig1.id, pMig2.id]).size).toBe(6);
    expect([pDaily.reason, pManual.reason, pPre1.reason, pPre2.reason, pMig1.reason, pMig2.reason]).toEqual([
      'daily',
      'manual',
      'pre-rebuild',
      'pre-rebuild',
      'pre-migration',
      'pre-migration'
    ]);
    expect(service.getStatus().active).toBeNull();
  }, 30_000);

  it('serializes requests targeting the same backupRoot with different casing on Windows without RECOVERY_BUSY', async () => {
    const root = createTempRoot();
    const backupRoot = path.join(root, 'MixedCaseBackupRoot');
    fs.mkdirSync(backupRoot, { recursive: true });
    const dbPath = path.join(root, 'data', 'gallery.sqlite');
    createSimpleMarkerDatabase(dbPath, 'case-check');

    const altBackupRoot = process.platform === 'win32' ? backupRoot.toLowerCase() : backupRoot;
    const serviceUpper = new ApplicationRecoveryService(createConfig(root, { backupRoot, sourceDbPath: dbPath }));
    const serviceLower = new ApplicationRecoveryService(createConfig(root, { backupRoot: altBackupRoot, sourceDbPath: dbPath }));

    const daily = serviceUpper.create('daily');
    const preRebuild = serviceLower.create('pre-rebuild');
    expect(preRebuild).not.toBe(daily);

    const [dailyPoint, preRebuildPoint] = await Promise.all([daily, preRebuild]);
    expect(dailyPoint.reason).toBe('daily');
    expect(preRebuildPoint.reason).toBe('pre-rebuild');
    expect(dailyPoint.id).not.toBe(preRebuildPoint.id);
    expect(serviceUpper.getStatus().active).toBeNull();
    expect(serviceLower.getStatus().active).toBeNull();
  }, 20_000);

  it('preserves active state across queued creates, waits for queued work in waitForRecoveryCreates, and isolates failures', async () => {
    const root = createTempRoot();
    const sharedBackupRoot = path.join(root, 'shared_backups');
    const dbPath = path.join(root, 'data', 'gallery.sqlite');
    createSimpleMarkerDatabase(dbPath, 'failure-isolation-ok');

    // Case 1: Failing first job must NOT poison or block queued pre-rebuild job on same backupRoot.
    const failingService = new ApplicationRecoveryService(
      createConfig(root, {
        backupRoot: sharedBackupRoot,
        sourceDbPath: dbPath,
        configFiles: [{ path: path.join(root, 'does-not-exist.env'), label: '.env', required: true }]
      })
    );
    const healthyService = new ApplicationRecoveryService(
      createConfig(root, {
        backupRoot: sharedBackupRoot,
        sourceDbPath: dbPath
      })
    );

    const failedDaily = failingService.create('daily');
    const queuedPreRebuild = healthyService.create('pre-rebuild');
    expect(queuedPreRebuild).not.toBe(failedDaily);

    const [failedOutcome, healthyOutcome] = await Promise.allSettled([failedDaily, queuedPreRebuild]);
    expect(failedOutcome.status).toBe('rejected');
    expect(failedOutcome.status === 'rejected' && failedOutcome.reason).toMatchObject({
      code: 'RECOVERY_REQUIRED_FILE_MISSING'
    });
    expect(healthyOutcome.status).toBe('fulfilled');
    if (healthyOutcome.status === 'fulfilled') {
      expect(healthyOutcome.value.reason).toBe('pre-rebuild');
    }
    expect(healthyService.getStatus().active).toBeNull();

    // Case 2: waitForRecoveryCreates waits for BOTH in-flight and queued creates, and active never drops early.
    let secondSettled = false;
    let activeRightAfterFirstFinished: unknown = 'unchecked';
    const first = healthyService.create('manual').then((point) => {
      activeRightAfterFirstFinished = healthyService.getStatus().active;
      return point;
    });
    const second = healthyService.create('pre-rebuild').finally(() => {
      secondSettled = true;
    });
    const waitAll = waitForRecoveryCreates();

    await waitAll;
    expect(secondSettled).toBe(true);
    expect(activeRightAfterFirstFinished).not.toBeNull();
    const [firstPoint, secondPoint] = await Promise.all([first, second]);
    expect(firstPoint.id).not.toBe(secondPoint.id);
    expect(healthyService.getStatus().active).toBeNull();
  }, 25_000);

  it('stores only a non-sensitive sourceFingerprint hash, preserves legacy metadata without it, and rejects malformed fingerprints', async () => {
    const root = createTempRoot();
    const config = createConfig(root);
    createSimpleMarkerDatabase(config.sourceDbPath, 'fingerprint-check');
    const service = new ApplicationRecoveryService(config);

    const point = await service.create('manual');
    expect(point.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(point)).not.toContain(root);
    expect(JSON.stringify(point)).not.toContain(config.sourceDbPath);

    // Legacy point without sourceFingerprint must remain readable
    const legacyId = 'point-legacy-no-fingerprint';
    const legacyDir = path.join(config.backupRoot, legacyId);
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.copyFileSync(
      path.join(config.backupRoot, point.id, 'gallery.sqlite'),
      path.join(legacyDir, 'gallery.sqlite')
    );
    const { sourceFingerprint: _omitted, ...legacyPoint } = point;
    fs.writeFileSync(
      path.join(legacyDir, 'metadata.json'),
      JSON.stringify({ ...legacyPoint, id: legacyId })
    );

    // Malformed sourceFingerprint must be rejected
    const badId = 'point-invalid-fingerprint';
    const badDir = path.join(config.backupRoot, badId);
    fs.mkdirSync(badDir, { recursive: true });
    fs.copyFileSync(
      path.join(config.backupRoot, point.id, 'gallery.sqlite'),
      path.join(badDir, 'gallery.sqlite')
    );
    fs.writeFileSync(
      path.join(badDir, 'metadata.json'),
      JSON.stringify({ ...point, id: badId, sourceFingerprint: 'not-a-valid-sha256' })
    );

    const validIds = readRecoveryPoints(config.backupRoot).map((item) => item.id);
    expect(validIds).toContain(point.id);
    expect(validIds).toContain(legacyId);
    expect(validIds).not.toContain(badId);
  }, 15_000);
});
