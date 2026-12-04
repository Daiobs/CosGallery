import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTH_PASSWORD_HASH_SETTING_KEY, AUTH_STATE_SETTING_KEY } from '../src/constants/app-setting-keys.js';
import { requestTestApp } from './http-test-utils.js';

describe.sequential('W2-S2B & NEW-11 startup handoff, readiness probe, and admin diagnostics', () => {
  let tempRoot = '';
  let galleryRoot = '';
  let dbDir = '';
  let thumbnailsDir = '';
  let previewsDir = '';
  let backupRoot = '';

  function stubIsolatedEnv(overrides: Record<string, string> = {}): void {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATA_ROOT', path.join(tempRoot, 'data'));
    vi.stubEnv('GALLERY_ROOT', galleryRoot);
    vi.stubEnv('DB_DIR', dbDir);
    vi.stubEnv('THUMBNAILS_DIR', thumbnailsDir);
    vi.stubEnv('PREVIEWS_DIR', previewsDir);
    vi.stubEnv('BACKUP_ROOT', backupRoot);
    vi.stubEnv('BACKUP_AUTO_ENABLED', 'false');
    for (const [key, value] of Object.entries(overrides)) {
      vi.stubEnv(key, value);
    }
  }

  beforeEach(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-ready-diag-'));
    galleryRoot = path.join(tempRoot, 'gallery');
    dbDir = path.join(tempRoot, 'db');
    thumbnailsDir = path.join(tempRoot, 'thumbnails');
    previewsDir = path.join(tempRoot, 'previews');
    backupRoot = path.join(tempRoot, 'backups');
    await fs.mkdir(galleryRoot, { recursive: true });
    await fs.mkdir(dbDir, { recursive: true });
    await fs.mkdir(thumbnailsDir, { recursive: true });
    await fs.mkdir(previewsDir, { recursive: true });
    await fs.mkdir(backupRoot, { recursive: true });
    stubIsolatedEnv();
  });

  afterEach(async () => {
    try {
      const { databaseManager } = await import('../src/db/database.js');
      databaseManager.close();
    } catch {
      // Ignore cleanup errors when modules were not loaded.
    }
    try {
      const { resetRecentValidationStampHandoff } = await import('../src/db/migration.js');
      resetRecentValidationStampHandoff();
    } catch {
      // Ignore cleanup errors.
    }
    try {
      const { shutdownCoordinator } = await import('../src/services/shutdown-coordinator.js');
      shutdownCoordinator.resetForTest();
    } catch {
      // Ignore cleanup errors.
    }
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  describe('NEW-11 startup duplicate PRAGMA integrity_check elimination', () => {
    it('passes windowsHide: true when invoking dbmate', async () => {
      const { runDbmateUp } = await import('../src/db/migration.js');
      const spawnSpy = vi.fn().mockReturnValue({ status: 0, error: undefined });
      runDbmateUp(path.join(dbDir, 'gallery.sqlite'), {
        spawnSyncImpl: spawnSpy as unknown as typeof import('node:child_process').spawnSync
      });
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      expect(spawnSpy.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ windowsHide: true }));
    });

    it('skips duplicate PRAGMA integrity_check on armed server handoff after migrate.ts, then enforces full check on standalone restart or DB mutation', async () => {
      const migration = await import('../src/db/migration.js');
      const migrateScript = await import('../src/scripts/migrate.js');
      const { databaseManager } = await import('../src/db/database.js');

      const prepareSpy = vi.spyOn(DatabaseSync.prototype, 'prepare');
      const diagnosticSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      // 1. migrate.ts runs full PRAGMA integrity_check and writes the handoff stamp.
      await migrateScript.main([]);
      const dbPath = path.join(dbDir, 'gallery.sqlite');
      const stampPath = migration.getStartupValidationStampPath(dbPath);
      expect(fsSync.existsSync(stampPath)).toBe(true);
      expect(prepareSpy.mock.calls.filter(([sql]) => sql === 'PRAGMA integrity_check')).toHaveLength(1);

      const stamp = JSON.parse(await fs.readFile(stampPath, 'utf8')) as {
        version: number;
        databasePath: string;
        sizeBytes: number;
        mtimeMs: number;
        latestMigrationVersion: string;
        validatedAtMs: number;
        schemaSignature: string;
      };
      expect(stamp.version).toBe(1);
      expect(stamp.latestMigrationVersion).toBe('000034');
      expect(stamp.schemaSignature).toMatch(/^[a-f0-9]{64}$/);

      // 2. Armed server startup (simulating index.ts -> databaseManager.connection) skips duplicate integrity_check
      // while still running structural/relationship/FK checks and logging skipped_recent_stamp + validationRuns=1.
      prepareSpy.mockClear();
      diagnosticSpy.mockClear();
      migration.armRecentValidationStampHandoff();
      const dbConn = databaseManager.connection;
      expect(dbConn).toBeDefined();
      expect(prepareSpy.mock.calls.filter(([sql]) => sql === 'PRAGMA integrity_check')).toHaveLength(0);
      expect(prepareSpy.mock.calls.filter(([sql]) => sql === 'PRAGMA foreign_key_check')).toHaveLength(1);
      expect(fsSync.existsSync(stampPath)).toBe(false);

      const loggedLines = diagnosticSpy.mock.calls.map((args) => args.map(String).join(' '));
      expect(loggedLines.some((line) => line.includes('stage=integrity') && line.includes('status=skipped_recent_stamp'))).toBe(true);
      expect(loggedLines.some((line) => line.includes('Startup database validation summary') && line.includes('validationRuns=1'))).toBe(true);
      databaseManager.close();

      // 3. Standalone restart without migrate.ts (stamp already consumed) MUST run full PRAGMA integrity_check.
      prepareSpy.mockClear();
      migration.armRecentValidationStampHandoff();
      migration.runStartupMigrations({ databasePath: dbPath });
      expect(prepareSpy.mock.calls.filter(([sql]) => sql === 'PRAGMA integrity_check')).toHaveLength(1);

      // 4. migrate.ts itself ALWAYS runs full PRAGMA integrity_check even when a fresh stamp already exists.
      migration.runStartupMigrations({ databasePath: dbPath, writeValidationStamp: true });
      expect(fsSync.existsSync(stampPath)).toBe(true);
      prepareSpy.mockClear();
      await migrateScript.main([]);
      expect(prepareSpy.mock.calls.filter(([sql]) => sql === 'PRAGMA integrity_check')).toHaveLength(1);

      // 5. Mutating the database after stamp creation invalidates size/mtime and forces full PRAGMA integrity_check.
      const writer = new DatabaseSync(dbPath);
      writer.prepare("INSERT OR REPLACE INTO app_settings(key, value) VALUES ('test.stamp_invalidation', '1')").run();
      writer.close();
      prepareSpy.mockClear();
      migration.runStartupMigrations({ databasePath: dbPath, allowRecentValidationStamp: true });
      expect(prepareSpy.mock.calls.filter(([sql]) => sql === 'PRAGMA integrity_check')).toHaveLength(1);
    });

    it('falls back to full PRAGMA integrity_check for stale or corrupt stamps and ignores unwritable stamp path', async () => {
      const migration = await import('../src/db/migration.js');
      const dbPath = path.join(dbDir, 'gallery.sqlite');
      const stampPath = migration.getStartupValidationStampPath(dbPath);

      migration.runStartupMigrations({ databasePath: dbPath, writeValidationStamp: true });
      const prepareSpy = vi.spyOn(DatabaseSync.prototype, 'prepare');

      // Stale stamp (> maxAgeMs) must not skip integrity_check.
      const stale = JSON.parse(await fs.readFile(stampPath, 'utf8')) as Record<string, unknown>;
      stale.validatedAtMs = Date.now() - 120_000;
      await fs.writeFile(stampPath, JSON.stringify(stale), 'utf8');
      prepareSpy.mockClear();
      migration.runStartupMigrations({ databasePath: dbPath, allowRecentValidationStamp: true });
      expect(prepareSpy.mock.calls.filter(([sql]) => sql === 'PRAGMA integrity_check')).toHaveLength(1);

      // Corrupt JSON stamp must not skip integrity_check.
      await fs.writeFile(stampPath, '{not-valid-json', 'utf8');
      prepareSpy.mockClear();
      migration.runStartupMigrations({ databasePath: dbPath, allowRecentValidationStamp: true });
      expect(prepareSpy.mock.calls.filter(([sql]) => sql === 'PRAGMA integrity_check')).toHaveLength(1);

      // Unwritable stamp target (directory blocking the stamp filename) must NOT break migrations.
      await fs.rm(stampPath, { force: true });
      await fs.mkdir(stampPath);
      expect(() =>
        migration.runStartupMigrations({ databasePath: dbPath, writeValidationStamp: true })
      ).not.toThrow();
    });
  });

  describe('W2-S2B /api/health runtime alignment, /api/ready probe, and /api/admin/diagnostics', () => {
    it('evaluates runtime Node major version alignment cleanly', async () => {
      const { getRuntimeAlignmentInfo } = await import('../src/services/admin-diagnostics-service.js');

      expect(getRuntimeAlignmentInfo('v24.21.0', 'v24.19.0')).toEqual({
        nodeVersion: 'v24.21.0',
        buildNodeVersion: 'v24.19.0',
        majorAligned: true
      });
      expect(getRuntimeAlignmentInfo('v24.21.0', 'v22.16.0')).toEqual({
        nodeVersion: 'v24.21.0',
        buildNodeVersion: 'v22.16.0',
        majorAligned: false
      });
      expect(getRuntimeAlignmentInfo('v24.21.0', null)).toEqual({
        nodeVersion: 'v24.21.0',
        buildNodeVersion: null,
        majorAligned: true
      });
    });

    it('returns runtime alignment on /api/health and 200/503 on /api/ready anonymously across ready, auth-enabled, draining, and degraded states with zero disk writes', async () => {
      const { runStartupMigrations } = await import('../src/db/migration.js');
      runStartupMigrations();
      const { createApp } = await import('../src/app.js');
      const { authService } = await import('../src/services/auth-service.js');
      const { shutdownCoordinator } = await import('../src/services/shutdown-coordinator.js');
      const app = createApp();

      // Enable admin password to verify /api/ready stays accessible without auth.
      authService.setAdminPassword('test-admin-password-123');
      const dbPath = path.join(dbDir, 'gallery.sqlite');
      const beforeStat = await fs.stat(dbPath);
      const beforeGalleryEntries = await fs.readdir(galleryRoot);

      const healthRes = await requestTestApp(app, 'GET', '/api/health');
      expect(healthRes.status).toBe(200);
      expect(healthRes.body.ok).toBe(true);
      expect(healthRes.body.readiness).toBe('ready');
      expect(healthRes.body.runtime).toEqual({
        nodeVersion: process.version,
        buildNodeVersion: healthRes.body.build.node ?? null,
        majorAligned: expect.any(Boolean)
      });

      const readyRes = await requestTestApp(app, 'GET', '/api/ready');
      expect(readyRes.status).toBe(200);
      expect(readyRes.body).toEqual(
        expect.objectContaining({
          ok: true,
          readiness: 'ready',
          readinessDetail: 'ready',
          persistenceMode: 'persistent',
          libraryIdentityState: 'uninitialized',
          authState: 'enabled',
          writable: true,
          volumeSummary: expect.objectContaining({
            totalEnabled: 1,
            online: 1,
            offlinePreserved: 0,
            blocked: 0
          })
        })
      );

      // Zero disk writes check.
      const afterStat = await fs.stat(dbPath);
      expect(afterStat.size).toBe(beforeStat.size);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
      expect(await fs.readdir(galleryRoot)).toEqual(beforeGalleryEntries);

      // Draining -> /api/ready returns 503 readiness: 'draining', writable: false.
      let releaseDrain!: () => void;
      shutdownCoordinator.registerDrainHook(
        'test-hold',
        () => new Promise<void>((resolve) => { releaseDrain = resolve; })
      );
      const shutdownPromise = shutdownCoordinator.shutdown('SIGTERM', { drainTimeoutMs: 5000 });
      const drainingReady = await requestTestApp(app, 'GET', '/api/ready');
      expect(drainingReady.status).toBe(503);
      expect(drainingReady.body).toEqual(
        expect.objectContaining({
          ok: false,
          readiness: 'draining',
          writable: false,
          reason: expect.any(String)
        })
      );
      releaseDrain();
      await shutdownPromise;
      shutdownCoordinator.resetForTest();

      // Missing gallery root -> /api/ready returns 503 readiness: 'degraded'.
      await fs.rm(galleryRoot, { recursive: true, force: true });
      const missingRootReady = await requestTestApp(app, 'GET', '/api/ready');
      expect(missingRootReady.status).toBe(503);
      expect(missingRootReady.body).toEqual(
        expect.objectContaining({
          ok: false,
          readiness: 'degraded',
          libraryIdentityState: 'missing_root',
          writable: false,
          reason: expect.any(String)
        })
      );
      await fs.mkdir(galleryRoot, { recursive: true });

      // Corrupt auth config -> /api/ready still returns structured 503 (not generic auth blocker).
      const { databaseManager } = await import('../src/db/database.js');
      databaseManager.connection
        .prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)')
        .run(AUTH_STATE_SETTING_KEY, 'enabled');
      databaseManager.connection
        .prepare('DELETE FROM app_settings WHERE key = ?')
        .run(AUTH_PASSWORD_HASH_SETTING_KEY);
      authService.refresh();
      const corruptReady = await requestTestApp(app, 'GET', '/api/ready');
      expect(corruptReady.status).toBe(503);
      expect(corruptReady.body).toEqual(
        expect.objectContaining({
          ok: false,
          readiness: 'degraded',
          authState: 'corrupt',
          writable: false,
          reason: expect.any(String)
        })
      );
    });

    it('protects /api/admin/diagnostics by canAccessSettings, aggregates operational/recovery/volume metrics without leaking raw host paths', async () => {
      const { runStartupMigrations } = await import('../src/db/migration.js');
      runStartupMigrations();
      const { createApp } = await import('../src/app.js');
      const { authService } = await import('../src/services/auth-service.js');
      const { databaseManager } = await import('../src/db/database.js');
      const { getAdminDiagnostics } = await import('../src/services/admin-diagnostics-service.js');
      const app = createApp();

      // Seed active catalog/operation/trash records for diagnostics aggregation.
      const db = databaseManager.connection;
      db.prepare("INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id) VALUES (1, 'Creator A', 'creator a', 'manual', 'seed-1')").run();
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title) VALUES (10, 1, 'Work 10')").run();
      db.prepare(
        `INSERT INTO local_ingest_jobs (
           creator_id, source_archive_path, source_archive_name, source_archive_size,
           source_archive_mtime, source_archive_sha256, status, phase
         ) VALUES (1, 'synthetic/archive.zip', 'archive.zip', 128, 1000, 'abc123', 'running', 'extracting_outer')`
      ).run();
      db.prepare(
        `INSERT INTO local_admission_web_batches (
           id, creator_id, input_root, state, created_at, updated_at, context_json
         ) VALUES ('batch-1', 1, 'synthetic/in', 'running', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '{}')`
      ).run();
      db.prepare(
        `INSERT INTO local_review_web_sessions (
           id, creator_id, target_key, target_json, request_key, status, created_at, updated_at
         ) VALUES ('review-1', 1, 'k1', '{}', 'req-1', 'running', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`
      ).run();
      db.prepare(
        `INSERT INTO removal_operations (
           operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at
         ) VALUES ('op-1', 'work', 10, 'permanent', 'cleanup_pending', '{}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`
      ).run();
      db.prepare(
        `INSERT INTO work_removals (work_id, state, operation_id, snapshot_json, created_at)
         VALUES (10, 'trashed', 'op-1', '{}', '2026-12-01T00:00:00.000Z')`
      ).run();
      db.prepare("UPDATE resource_catalog_meta SET publication = 7 WHERE id = 1").run();
      db.prepare("UPDATE resource_catalog_state SET generation = 3, built_generation = 2, last_error = 'synthetic retryable' WHERE creator_id = 1").run();
      db.prepare(
        `INSERT INTO folders (id, slug, name, folder_path, role)
         VALUES (1, 'creator-a', 'Creator A', 'Creator A', 'normal')`
      ).run();
      db.prepare(
        `INSERT INTO images (
           id, folder_id, filename, extension, relative_path, absolute_path, file_size,
           width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms,
           first_seen_at, sort_timestamp, thumbnail_path, preview_path
         ) VALUES (100, 1, '1.jpg', '.jpg', 'Creator A/1.jpg', 'synthetic/1.jpg', 100,
           100, 100, 'image', 'image/jpeg', 'fp-100', 1000,
           '2026-12-01T00:00:00.000Z', 1000, 't.webp', 'p.webp')`
      ).run();
      db.prepare(
        `INSERT INTO posts (id, folder_id, source_path, post_type, sort_timestamp)
         VALUES (200, 1, 'Creator A/1.jpg', 'single', 1000)`
      ).run();
      db.prepare(
        `INSERT INTO media_trash_entries (
           image_id, post_id, original_position, original_post_type, trashed_at, active
         ) VALUES (100, 200, 1, 'single', '2026-12-01T00:00:00.000Z', 1)`
      ).run();

      // Create two valid synthetic recovery points (1 daily, 1 manual non-daily).
      const writeSyntheticPoint = async (id: string, reason: 'daily' | 'manual', completedAt: string) => {
        const dir = path.join(backupRoot, id);
        await fs.mkdir(dir, { recursive: true });
        const dbBytes = Buffer.from('synthetic-sqlite-backup');
        await fs.writeFile(path.join(dir, 'gallery.sqlite'), dbBytes);
        const sha = createHash('sha256').update(dbBytes).digest('hex');
        await fs.writeFile(
          path.join(dir, 'metadata.json'),
          JSON.stringify({
            format: 'cosgallery-application-recovery-v1',
            id,
            status: 'success',
            reason,
            startedAt: completedAt,
            completedAt,
            instanceId: 'cosgallery-test',
            codeVersion: 'synthetic',
            schemaVersions: ['000031'],
            files: [{ name: 'gallery.sqlite', bytes: dbBytes.length, sha256: sha }],
            configuration: { complete: true, gaps: [] },
            validation: { integrity: 'ok', foreignKeys: 0, tables: 10 },
            timings: { backupMs: 1, validationMs: 1, totalMs: 2 },
            bytes: dbBytes.length
          }),
          'utf8'
        );
      };
      await writeSyntheticPoint('point-20261201-daily', 'daily', '2026-12-01T01:00:00.000Z');
      await writeSyntheticPoint('point-20261202-manual', 'manual', '2026-12-02T02:00:00.000Z');

      // Enable admin + viewer passwords to verify capability guard.
      authService.setAdminPassword('admin-secret-pass');
      authService.setViewerAccess('password', 'viewer-secret-pass');

      // Anonymous -> 401.
      const anonRes = await requestTestApp(app, 'GET', '/api/admin/diagnostics');
      expect(anonRes.status).toBe(401);

      // Viewer -> 403.
      const viewerLogin = await requestTestApp(app, 'POST', '/api/auth/login', {
        'x-foldergram-intent': '1'
      }, { password: 'viewer-secret-pass' });
      expect(viewerLogin.status).toBe(200);
      const viewerCookie = viewerLogin.headers.get('set-cookie')?.split(';')[0] ?? '';
      const viewerRes = await requestTestApp(app, 'GET', '/api/admin/diagnostics', { cookie: viewerCookie });
      expect(viewerRes.status).toBe(403);

      // Admin -> 200 with full sanitized diagnostics snapshot.
      const adminLogin = await requestTestApp(app, 'POST', '/api/auth/login', {
        'x-foldergram-intent': '1'
      }, { password: 'admin-secret-pass' });
      expect(adminLogin.status).toBe(200);
      const adminCookie = adminLogin.headers.get('set-cookie')?.split(';')[0] ?? '';
      const diagRes = await requestTestApp(app, 'GET', '/api/admin/diagnostics', { cookie: adminCookie });
      expect(diagRes.status).toBe(200);

      const body = diagRes.body;
      expect(body.persistence).toEqual(
        expect.objectContaining({
          mode: 'persistent',
          writable: true,
          usingInMemoryDatabase: false,
          errorCode: null
        })
      );
      expect(body.persistence.databaseSizeBytes).toBeGreaterThan(0);
      expect(body.auth).toEqual({ state: 'enabled', enabled: true, corrupt: false });
      expect(body.runtime).toEqual(
        expect.objectContaining({
          nodeVersion: process.version,
          majorAligned: expect.any(Boolean),
          appVersion: expect.any(String)
        })
      );
      expect(body.catalog).toEqual(
        expect.objectContaining({
          updaterRunning: false,
          publication: 7,
          totalCreators: 1,
          pendingCreators: 1,
          failedCreators: 1
        })
      );
      expect(body.operations).toEqual({
        scanRunning: false,
        activeLocalIngestJobs: 1,
        activeLocalAdmissionBatches: 1,
        activeLocalReviewSessions: 1,
        pendingRemovalOperations: 1,
        activeMediaTrashCount: 1,
        activeWorkRemovalTrashCount: 1
      });
      expect(body.recoveryPoints).toEqual({
        autoEnabled: false,
        totalCount: 2,
        dailyCount: 1,
        nonDailyCount: 1,
        latestCreatedAt: '2026-12-02T02:00:00.000Z'
      });
      expect(body.volumes.map((v: { role: string }) => v.role)).toEqual([
        'gallery',
        'database',
        'thumbnails',
        'previews',
        'backup'
      ]);
      for (const vol of body.volumes) {
        expect(vol.available).toBe(true);
        expect(typeof vol.freeBytes).toBe('number');
        expect(typeof vol.totalBytes).toBe('number');
      }

      // Verify zero raw host paths or credentials appear anywhere in response JSON.
      const serialized = JSON.stringify(body);
      for (const secret of [tempRoot, galleryRoot, dbDir, thumbnailsDir, previewsDir, backupRoot, 'admin-secret-pass', 'viewer-secret-pass']) {
        expect(serialized).not.toContain(secret);
      }
      expect(serialized).not.toMatch(/[A-Za-z]:\\\\/);

      // Low-space warning threshold check via injected statfsImpl.
      const lowSpaceSnap = await getAdminDiagnostics({
        lowSpaceThresholdBytes: 5 * 1024 * 1024 * 1024,
        statfsImpl: (async () => ({
          type: 0,
          bsize: 4096,
          blocks: 1000000,
          bfree: 500000,
          bavail: 250000, // ~1 GiB < 5 GiB
          files: 0,
          ffree: 0
        })) as unknown as typeof fs.statfs
      });
      expect(lowSpaceSnap.volumes.every((v) => v.lowSpaceWarning === true)).toBe(true);
    });

    it('gracefully handles blocked DB in getAdminDiagnostics without crashing', async () => {
      const { storageService } = await import('../src/services/storage-service.js');
      const { getAdminDiagnostics } = await import('../src/services/admin-diagnostics-service.js');
      storageService.prepareStartup();
      storageService.markDatabaseBlocked('DATABASE_FILE_MISSING', 'Database missing');

      const snap = await getAdminDiagnostics();
      expect(snap.readiness).toBe('degraded');
      expect(snap.persistence).toEqual({
        mode: 'blocked',
        writable: false,
        usingInMemoryDatabase: false,
        errorCode: 'DATABASE_FILE_MISSING',
        databaseSizeBytes: null
      });
      expect(snap.operations.activeLocalIngestJobs).toBe(0);
      expect(snap.operations.pendingRemovalOperations).toBe(0);
      expect(snap.catalog.publication).toBeNull();
    });
  });
});
