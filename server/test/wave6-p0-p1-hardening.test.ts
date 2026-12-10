import { spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveBinary } from 'dbmate';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestTestApp } from './http-test-utils.js';

let tinyJpegA!: Buffer;
let tinyJpegB!: Buffer;

async function writeJpeg(
  volumeRoot: string,
  relativePath: string,
  bytes: Buffer = tinyJpegA
): Promise<string> {
  const absolutePath = path.join(volumeRoot, ...relativePath.split('/'));
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, bytes);
  return absolutePath;
}

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe.sequential('Wave 6 P0 + P1 Multi-Volume Reliability & Performance Hardening', () => {
  let tempRoot = '';
  let root = '';
  const closers: Array<() => Promise<void> | void> = [];
  const adminHeaders = { 'x-foldergram-intent': '1' };

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-p0-p1-hardening-'));
    tinyJpegA = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 120, g: 80, b: 190 } }
    })
      .jpeg({ quality: 82 })
      .toBuffer();
    tinyJpegB = await sharp({
      create: { width: 48, height: 32, channels: 3, background: { r: 30, g: 160, b: 120 } }
    })
      .jpeg({ quality: 82 })
      .toBuffer();
  });

  beforeEach(async () => {
    root = path.join(tempRoot, `case-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    await fs.mkdir(root, { recursive: true });
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'test');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (closers.length > 0) {
      try {
        await closers.pop()!();
      } catch {
        // Ignore teardown errors
      }
    }
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {
        // Ignore transient handle release
      });
    }
  });

  async function initIsolatedEnv(extraEnv: Record<string, string> = {}) {
    const dirs = {
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: path.join(root, 'vol-1'),
      VOL2_ROOT: path.join(root, 'vol-2'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbnails'),
      PREVIEWS_DIR: path.join(root, 'previews'),
      BACKUP_ROOT: path.join(root, 'backups'),
      WAITING_PRIMARY: path.join(root, 'waiting-1'),
      INBOX_PRIMARY: path.join(root, 'inbox-1'),
      PROCESSING_PRIMARY: path.join(root, 'processing-1'),
      WAITING_VOL2: path.join(root, 'waiting-2'),
      PROCESSING_VOL2: path.join(root, 'processing-2')
    };
    for (const dir of Object.values(dirs)) {
      await fs.mkdir(dir, { recursive: true });
    }

    const envVars: Record<string, string> = {
      DATA_ROOT: dirs.DATA_ROOT,
      GALLERY_ROOT: dirs.GALLERY_ROOT,
      DB_DIR: dirs.DB_DIR,
      THUMBNAILS_DIR: dirs.THUMBNAILS_DIR,
      PREVIEWS_DIR: dirs.PREVIEWS_DIR,
      BACKUP_ROOT: dirs.BACKUP_ROOT,
      LOCAL_INGEST_INBOX_ROOT: dirs.INBOX_PRIMARY,
      LOCAL_INGEST_PROCESSING_ROOT: dirs.PROCESSING_PRIMARY,
      COS_GALLERY_MODE: '1',
      DERIVATIVE_MODE: 'lazy',
      LOCAL_INGEST_STARTUP_SCAN: 'false',
      BACKUP_AUTO_ENABLED: 'false',
      SCAN_MEDIA_ERROR_MODE: 'skip',
      ...extraEnv
    };
    for (const [key, value] of Object.entries(envVars)) {
      vi.stubEnv(key, value);
    }

    const { initializePersistentDatabase } = await import('../src/db/init-database.js');
    initializePersistentDatabase();
    const { databaseManager } = await import('../src/db/database.js');
    const { storageService } = await import('../src/services/storage-service.js');
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const { scannerService } = await import('../src/services/scanner-service.js');
    const { galleryService } = await import('../src/services/gallery-service.js');
    const { permanentDeletionService, PermanentDeletionService, SimulatedDeletionInterruptionError } = await import(
      '../src/services/permanent-deletion-service.js'
    );
    const { WorkRemovalService } = await import('../src/services/work-removal-service.js');
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const { ArchiveDownloadTaskService } = await import('../src/services/archive-download-task-service.js');
    const { creatorVolumeRebindService } = await import('../src/services/creator-volume-rebind-service.js');
    const {
      preflightVolumeRebind,
      commitVolumeRebind,
      preflightBatchVolumeRebind,
      commitBatchVolumeRebind,
      remapStagingPathForVolumeRebind,
      rewriteSnapshotJsonPathColumn
    } = await import('../src/services/volume-rebind-core.js');
    const { derivativeMigrationService } = await import('../src/services/derivative-migration-service.js');
    const { evaluateSystemHealthSnapshot } = await import('../src/services/admin-diagnostics-service.js');
    const { volumeResolver, VolumeAvailabilityError } = await import('../src/services/volume-resolver.js');
    const { computeIndexGeneration } = await import('../src/services/scan-safety-gate.js');
    const { createApp } = await import('../src/app.js');

    const db = databaseManager.connection;
    db.prepare(
      'INSERT INTO app_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run('local-admission.waiting-root.v1', dirs.WAITING_PRIMARY);
    const app = createApp();
    closers.push(() => {
      databaseManager.close();
    });

    return {
      dirs,
      db,
      app,
      databaseManager,
      storageService,
      volumeRegistryService,
      scannerService,
      galleryService,
      permanentDeletionService,
      PermanentDeletionService,
      SimulatedDeletionInterruptionError,
      WorkRemovalService,
      ManagedCreatorService,
      ArchiveDownloadTaskService,
      creatorVolumeRebindService,
      preflightVolumeRebind,
      commitVolumeRebind,
      preflightBatchVolumeRebind,
      commitBatchVolumeRebind,
      remapStagingPathForVolumeRebind,
      rewriteSnapshotJsonPathColumn,
      derivativeMigrationService,
      evaluateSystemHealthSnapshot,
      volumeResolver,
      VolumeAvailabilityError,
      computeIndexGeneration
    };
  }

  async function addSecondaryVolume(
    env: Awaited<ReturnType<typeof initIsolatedEnv>>,
    extra: Record<string, unknown> = {}
  ): Promise<number> {
    const res = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes', adminHeaders, {
      displayName: 'Secondary Volume B',
      rootPath: env.dirs.VOL2_ROOT,
      accessMode: 'read_write',
      writeIdentityFile: true,
      ...extra
    });
    expect(res.status).toBe(201);
    return (res.body as { volume: { id: number } }).volume.id;
  }

  // ---------------------------------------------------------------------------
  // 1. P0 R-01: Multi-volume startup relocation / .env drift
  // ---------------------------------------------------------------------------
  it('P0 R-01: Web-UI primary rebind survives restart with stale .env GALLERY_ROOT, and .env drift never triggers global rebuild_required or blocks Vol 2', async () => {
    const env = await initIsolatedEnv();
    await writeJpeg(env.dirs.GALLERY_ROOT, 'AlphaV1/Work01/a1.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'BetaV2/Work02/b1.jpg', tinyJpegB);
    const vol2Id = await addSecondaryVolume(env);
    expect(vol2Id).toBe(2);

    const scan = await env.scannerService.scanAll('manual');
    expect(scan?.status).toBe('completed');

    // Scenario A: Move primary Vol 1 physical dir to a new drive/root and rebind via Web-UI API
    const movedVol1Root = path.join(root, 'vol-1-rebound');
    await fs.rename(env.dirs.GALLERY_ROOT, movedVol1Root);
    const preflight = env.preflightVolumeRebind({ volumeId: 1, newRootPath: movedVol1Root }, env.db);
    expect(preflight.canCommit).toBe(true);
    const committed = await env.commitVolumeRebind(
      {
        volumeId: 1,
        newRootPath: movedVol1Root,
        planDigest: preflight.planDigest
      },
      env.db
    );
    expect(committed.ok).toBe(true);

    // Close and simulate process restart where .env STILL has the OLD GALLERY_ROOT (dirs.GALLERY_ROOT)!
    env.databaseManager.close();
    vi.resetModules();

    const { runStartupMigrations: runMig2 } = await import('../src/db/migration.js');
    runMig2();
    const { databaseManager: dbm2 } = await import('../src/db/database.js');
    const { storageService: storage2 } = await import('../src/services/storage-service.js');
    storage2.refreshAvailability();
    const { scannerService: scanner2 } = await import('../src/services/scanner-service.js');
    const { createApp: createApp2 } = await import('../src/app.js');
    closers.push(() => dbm2.close());

    await scanner2.handleStartup();
    const rebuildFlagAfterRebind = dbm2.connection
      .prepare("SELECT value FROM app_settings WHERE key = 'library_rebuild_required'")
      .get() as { value: string } | undefined;
    expect(rebuildFlagAfterRebind?.value ?? null).not.toBe('1');
    expect(scanner2.getProgress().phase).toBe('idle');

    const app2 = createApp2();
    const v1Img = dbm2.connection
      .prepare("SELECT id, thumbnail_path FROM images WHERE relative_path = 'AlphaV1/Work01/a1.jpg'")
      .get() as { id: number; thumbnail_path: string };
    const v2Img = dbm2.connection
      .prepare("SELECT id, thumbnail_path FROM images WHERE relative_path = 'BetaV2/Work02/b1.jpg'")
      .get() as { id: number; thumbnail_path: string };
    expect((await requestTestApp(app2, 'GET', `/thumbnails/${v1Img.thumbnail_path}`)).status).toBe(200);
    expect((await requestTestApp(app2, 'GET', `/thumbnails/${v2Img.thumbnail_path}`)).status).toBe(200);

    // Scenario B: Now simulate .env GALLERY_ROOT drifting to an unexpected new path while DB still points to movedVol1Root
    const driftedEnvRoot = path.join(root, 'vol-1-drifted-env');
    await fs.mkdir(driftedEnvRoot, { recursive: true });
    dbm2.close();
    vi.resetModules();
    vi.stubEnv('GALLERY_ROOT', driftedEnvRoot);

    const { runStartupMigrations: runMig3 } = await import('../src/db/migration.js');
    runMig3();
    const { databaseManager: dbm3 } = await import('../src/db/database.js');
    const { storageService: storage3 } = await import('../src/services/storage-service.js');
    storage3.refreshAvailability();
    const { scannerService: scanner3 } = await import('../src/services/scanner-service.js');
    const { volumeRegistryService: reg3 } = await import('../src/services/volume-registry-service.js');
    const { createApp: createApp3 } = await import('../src/app.js');
    closers.push(() => dbm3.close());

    await scanner3.handleStartup();
    // MUST NOT set global library_rebuild_required = '1'
    const rebuildFlagAfterDrift = dbm3.connection
      .prepare("SELECT value FROM app_settings WHERE key = 'library_rebuild_required'")
      .get() as { value: string } | undefined;
    expect(rebuildFlagAfterDrift?.value ?? null).not.toBe('1');

    // Vol 1 reports drive_letter_rebind_required while Vol 2 remains online_verified and serves media!
    const snap3 = reg3.probeSnapshot(dbm3.connection, { fullIdentityPreflight: true, requireVerifiedIdentity: true });
    const vol1Info = snap3.volumes.find((v) => v.volume.id === 1);
    const vol2Info = snap3.volumes.find((v) => v.volume.id === 2);
    expect(vol1Info?.state).toBe('drive_letter_rebind_required');
    expect(vol2Info?.state).toBe('online_verified');

    const app3 = createApp3();
    expect((await requestTestApp(app3, 'GET', `/thumbnails/${v2Img.thumbnail_path}`)).status).toBe(200);
  });

  // ---------------------------------------------------------------------------
  // 2. P0 R-02 + R-06: Sleeping USB HDD isolation, soft TTL lease, N+1 & BACKUP_ROOT dedup
  // ---------------------------------------------------------------------------
  it('P0 R-02 + R-06: targeted single-volume probe never touches sibling volume or BACKUP_ROOT; soft TTL avoids sync lstat; list APIs avoid N+1; diagnostics probes BACKUP_ROOT once', async () => {
    const env = await initIsolatedEnv();
    await writeJpeg(env.dirs.GALLERY_ROOT, 'AwakeV1/Work01/a1.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'AwakeV1/Work01/a2.jpg', tinyJpegB);
    await writeJpeg(env.dirs.VOL2_ROOT, 'SleepV2/Work02/b1.jpg', tinyJpegB);
    await addSecondaryVolume(env);
    expect((await env.scannerService.scanAll('manual'))?.status).toBe('completed');

    // Prime verified leases once
    env.volumeRegistryService.probeSnapshot(env.db, {
      fullIdentityPreflight: true,
      requireVerifiedIdentity: true,
      readOnlyProbe: true
    });

    // Subtest A: probeVolumeById(1) & verifyVolumeOnlineUnderLock(1) MUST perform ZERO lstatSync on Vol 2 or BACKUP_ROOT
    const realLstatSync = fsSync.lstatSync.bind(fsSync);
    const realAccessSync = fsSync.accessSync.bind(fsSync);
    let vol2Touches = 0;
    let backupTouches = 0;
    let vol1Touches = 0;
    const normVol1 = path.resolve(env.dirs.GALLERY_ROOT).toLowerCase();
    const normVol2 = path.resolve(env.dirs.VOL2_ROOT).toLowerCase();
    const normBackup = path.resolve(env.dirs.BACKUP_ROOT).toLowerCase();

    const recordTouch = (target: fsSync.PathLike) => {
      const resolved = path.resolve(String(target)).toLowerCase();
      if (resolved === normVol2 || resolved.startsWith(`${normVol2}${path.sep}`)) vol2Touches += 1;
      if (resolved === normBackup || resolved.startsWith(`${normBackup}${path.sep}`)) backupTouches += 1;
      if (resolved === normVol1 || resolved.startsWith(`${normVol1}${path.sep}`)) vol1Touches += 1;
    };

    const lstatSpy = vi.spyOn(fsSync, 'lstatSync').mockImplementation(((target: fsSync.PathLike, opts?: unknown) => {
      recordTouch(target);
      return realLstatSync(target, opts as never);
    }) as typeof fsSync.lstatSync);
    const accessSpy = vi.spyOn(fsSync, 'accessSync').mockImplementation(((target: fsSync.PathLike, mode?: number) => {
      recordTouch(target);
      return realAccessSync(target, mode);
    }) as typeof fsSync.accessSync);

    const v1Targeted = env.volumeRegistryService.probeVolumeById(env.db, 1, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: true,
      readOnlyProbe: true,
      includeBackupProbe: false,
      includeIndexedCounts: false
    });
    expect(v1Targeted?.online).toBe(true);
    expect(vol2Touches).toBe(0);
    expect(backupTouches).toBe(0);

    // Subtest B: Soft TTL cache hit (non-security status probe with maxLeaseAgeMs: 5000) returns online_verified with ZERO sync lstat/access on Vol 1!
    vol1Touches = 0;
    const v1SoftCached = env.volumeRegistryService.probeVolumeById(env.db, 1, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: false,
      readOnlyProbe: true,
      includeBackupProbe: false,
      includeIndexedCounts: false,
      maxLeaseAgeMs: 5000
    });
    expect(v1SoftCached?.state).toBe('online_verified');
    expect(vol1Touches).toBe(0);
    expect(vol2Touches).toBe(0);
    expect(backupTouches).toBe(0);

    lstatSpy.mockRestore();
    accessSpy.mockRestore();

    // Subtest C: getTrashImages & getCollections do NOT call probeSnapshot() per row (N+1)
    // Add extra files so N >= 4 trashed posts across volumes; O(1) probes <= 2 regardless of N!
    await writeJpeg(env.dirs.GALLERY_ROOT, 'AwakeV1/Work03/c1.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'SleepV2/Work04/d1.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('manual'))?.status).toBe('completed');
    const posts = env.db.prepare('SELECT id FROM posts ORDER BY id ASC').all() as Array<{ id: number }>;
    expect(posts.length).toBeGreaterThanOrEqual(4);
    // Add 4 collections so N >= 4
    for (let i = 1; i <= 4; i += 1) {
      env.galleryService.createCollection(`Col-${i}`);
    }
    // Trash all posts so getTrashImages has >= 4 items across both volumes
    for (const post of posts) {
      env.galleryService.trashImage(post.id);
    }
    const probeSpy = vi.spyOn(env.volumeRegistryService, 'probeSnapshot');
    const trashPage = env.galleryService.getTrashImages(1, 50);
    expect(trashPage.items.length).toBeGreaterThanOrEqual(4);
    // At most 2 O(1) calls (1 availability check + 1 preloaded volume lookup), NEVER O(N) >= 4!
    expect(probeSpy.mock.calls.length).toBeLessThanOrEqual(2);

    probeSpy.mockClear();
    const collections = env.galleryService.getCollections();
    expect(collections.items.length).toBeGreaterThanOrEqual(4);
    expect(probeSpy.mock.calls.length).toBeLessThanOrEqual(2);
    probeSpy.mockRestore();
    // Restore active state on posts
    for (const post of posts) {
      env.galleryService.restoreImage(post.id);
    }

    // Subtest D: evaluateSystemHealthSnapshot() probes BACKUP_ROOT at most once (eliminating 3-4x storm)
    backupTouches = 0;
    const backupAccessSpy = vi.spyOn(fsSync, 'accessSync').mockImplementation(((target: fsSync.PathLike, mode?: number) => {
      const resolved = path.resolve(String(target)).toLowerCase();
      if (resolved === normBackup) backupTouches += 1;
      return realAccessSync(target, mode);
    }) as typeof fsSync.accessSync);
    const snap = env.evaluateSystemHealthSnapshot();
    backupAccessSpy.mockRestore();
    expect(snap.backupAvailable).toBe(true);
    // probeBackupRoot calls statSync + accessSync at most once for BACKUP_ROOT
    expect(backupTouches).toBeLessThanOrEqual(1);
  });

  // ---------------------------------------------------------------------------
  // 3. P0 HIGH-1: Legacy trashImage / restoreImage HTTP & sync volume barrier
  // ---------------------------------------------------------------------------
  it('P0 HIGH-1: /api/posts/:id/trash & /restore succeed on writable Vol 2 and fail closed on read_only_archive, disabled, offline_preserved, and all-offline', async () => {
    const env = await initIsolatedEnv();
    await writeJpeg(env.dirs.GALLERY_ROOT, 'PrimaryC/WorkP/p1.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'SecondC/WorkS/s1.jpg', tinyJpegB);
    const vol2Id = await addSecondaryVolume(env);
    expect((await env.scannerService.scanAll('manual'))?.status).toBe('completed');

    const v2Post = env.db
      .prepare(
        `SELECT p.id
         FROM posts p
         JOIN folders f ON f.id = p.folder_id
         WHERE f.volume_id = ?
         LIMIT 1`
      )
      .get(vol2Id) as { id: number };
    expect(v2Post?.id).toBeGreaterThan(0);

    // Positive control: online writable Vol 2 succeeds for both trash & restore (200)
    const trashOk = await requestTestApp(env.app, 'POST', `/api/posts/${v2Post.id}/trash`, adminHeaders);
    expect(trashOk.status).toBe(200);
    const restoreOk = await requestTestApp(env.app, 'POST', `/api/posts/${v2Post.id}/restore`, adminHeaders);
    expect(restoreOk.status).toBe(200);

    // Negative 1: read_only_archive -> 409 VOLUME_READ_ONLY (HTTP + sync service)
    await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      accessMode: 'read_only_archive'
    });
    const trashRo = await requestTestApp(env.app, 'POST', `/api/posts/${v2Post.id}/trash`, adminHeaders);
    expect(trashRo.status).toBe(409);
    expect((trashRo.body as { code: string }).code).toBe('VOLUME_READ_ONLY');
    expect(() => env.galleryService.trashImage(v2Post.id)).toThrow(env.VolumeAvailabilityError);
    await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      accessMode: 'read_write'
    });

    // Negative 2: disabled -> 409 VOLUME_DISABLED
    await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      isEnabled: false
    });
    const trashDis = await requestTestApp(env.app, 'POST', `/api/posts/${v2Post.id}/trash`, adminHeaders);
    expect(trashDis.status).toBe(409);
    expect((trashDis.body as { code: string }).code).toBe('VOLUME_DISABLED');
    await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      isEnabled: true
    });

    // Trash while online so we can test restore under offline_preserved too
    expect((await requestTestApp(env.app, 'POST', `/api/posts/${v2Post.id}/trash`, adminHeaders)).status).toBe(200);

    // Negative 3: offline_preserved (unplug Vol 2) -> 503 VOLUME_OFFLINE on restore
    const unpluggedVol2 = path.join(root, 'vol-2-unplugged');
    await fs.rename(env.dirs.VOL2_ROOT, unpluggedVol2);
    env.volumeRegistryService.invalidateCache();
    const restoreOff = await requestTestApp(env.app, 'POST', `/api/posts/${v2Post.id}/restore`, adminHeaders);
    expect(restoreOff.status).toBe(503);
    expect((restoreOff.body as { code: string }).code).toBe('VOLUME_OFFLINE');
    expect(() => env.galleryService.restoreImage(v2Post.id)).toThrow(env.VolumeAvailabilityError);

    // Negative 4: all-volumes-offline -> 503 VOLUME_OFFLINE (not silently 404/500!)
    const unpluggedVol1 = path.join(root, 'vol-1-unplugged');
    await fs.rename(env.dirs.GALLERY_ROOT, unpluggedVol1);
    env.volumeRegistryService.invalidateCache();
    env.storageService.refreshAvailability();
    const restoreAllOff = await requestTestApp(env.app, 'POST', `/api/posts/${v2Post.id}/restore`, adminHeaders);
    expect(restoreAllOff.status).toBe(503);
    expect((restoreAllOff.body as { code: string }).code).toBe('VOLUME_OFFLINE');

    // Replug both to confirm clean recovery
    await fs.rename(unpluggedVol1, env.dirs.GALLERY_ROOT);
    await fs.rename(unpluggedVol2, env.dirs.VOL2_ROOT);
    env.volumeRegistryService.invalidateCache();
    env.storageService.refreshAvailability();
    expect((await requestTestApp(env.app, 'POST', `/api/posts/${v2Post.id}/restore`, adminHeaders)).status).toBe(200);
  });

  // ---------------------------------------------------------------------------
  // 4. P0 R-03: Non-ENOENT root errno classification (EIO/EACCES vs ENODEV)
  // ---------------------------------------------------------------------------
  it('P0 R-03: classifies EIO/EACCES on Vol 2 root as identity_mismatch_blocked (not offline_preserved), fails /api/ready 503, and blocks scan discovery; ENODEV classifies as offline_preserved', async () => {
    const env = await initIsolatedEnv();
    await writeJpeg(env.dirs.GALLERY_ROOT, 'LiveV1/Work1/a1.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'DiskV2/Work2/b1.jpg', tinyJpegB);
    const vol2Id = await addSecondaryVolume(env);
    expect((await env.scannerService.scanAll('manual'))?.status).toBe('completed');

    const normVol2 = path.resolve(env.dirs.VOL2_ROOT).toLowerCase();
    const realLstatSync = fsSync.lstatSync.bind(fsSync);

    // Test EIO and EACCES -> identity_mismatch_blocked (blocked: true, offlinePreserved: false, uninitializedMissing: false)
    for (const errCode of ['EIO', 'EACCES'] as const) {
      env.volumeRegistryService.invalidateCache();
      const lstatSpy = vi.spyOn(fsSync, 'lstatSync').mockImplementation(((target: fsSync.PathLike, opts?: unknown) => {
        if (path.resolve(String(target)).toLowerCase() === normVol2) {
          throw makeErrno(errCode, `${errCode}: simulated drive controller error`);
        }
        return realLstatSync(target, opts as never);
      }) as typeof fsSync.lstatSync);

      const info = env.volumeRegistryService.probeVolumeById(env.db, vol2Id, {
        fullIdentityPreflight: true,
        requireVerifiedIdentity: true,
        readOnlyProbe: true
      });
      expect(info?.state).toBe('identity_mismatch_blocked');
      expect(info?.blocked).toBe(true);
      expect(info?.offlinePreserved).toBe(false);
      expect(info?.uninitializedMissing).toBe(false);
      expect(info?.identityState).toBe('unverified');

      // /api/ready MUST return 503 because Vol 2 is blocked (not benign offline_preserved!)
      const readyRes = await requestTestApp(env.app, 'GET', '/api/ready');
      expect(readyRes.status).toBe(503);
      // Vol 1 is still online, so libraryAvailable remains true
      expect(env.storageService.refreshAvailability().libraryAvailable).toBe(true);

      // Formal scan MUST NOT silently treat Vol 2 as benign offline_preserved (must mark blocked, discoveryTrusted: false)
      const scanRes = await env.scannerService.scanAll('manual');
      const v2Outcome = scanRes?.volumeSummaries?.find((o) => o.volumeId === vol2Id);
      expect(v2Outcome?.status).toBe('blocked');
      expect(v2Outcome?.discoveryTrusted).toBe(false);

      lstatSpy.mockRestore();
    }

    // Positive control: ENODEV classifies as offline_preserved (offlinePreserved: true, blocked: false)
    env.volumeRegistryService.invalidateCache();
    const enodevSpy = vi.spyOn(fsSync, 'lstatSync').mockImplementation(((target: fsSync.PathLike, opts?: unknown) => {
      if (path.resolve(String(target)).toLowerCase() === normVol2) {
        throw makeErrno('ENODEV', 'ENODEV: USB enclosure unplugged');
      }
      return realLstatSync(target, opts as never);
    }) as typeof fsSync.lstatSync);

    const enodevInfo = env.volumeRegistryService.probeVolumeById(env.db, vol2Id, {
      fullIdentityPreflight: true,
      requireVerifiedIdentity: true,
      readOnlyProbe: true
    });
    enodevSpy.mockRestore();
    expect(enodevInfo?.state).toBe('offline_preserved');
    expect(enodevInfo?.offlinePreserved).toBe(true);
    expect(enodevInfo?.blocked).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 5. P1 HIGH-2: read_only_archive zero disk writes + hot-replug auto deferred 2PC recovery
  // ---------------------------------------------------------------------------
  it('P1 HIGH-2: preserves read_only_archive with zero disk writes across recovery/scan/retry, and auto-recovers deferred 2PC journal on first write after hot-replug', async () => {
    const env = await initIsolatedEnv();
    await writeJpeg(env.dirs.GALLERY_ROOT, 'PrimaryC/WorkP/p1.jpg', tinyJpegA);
    const v2FileA = await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorV2/WorkA/a1.jpg', tinyJpegB);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorV2/WorkB/b1.jpg', tinyJpegA);
    const vol2Id = await addSecondaryVolume(env);
    expect((await env.scannerService.scanAll('manual'))?.status).toBe('completed');

    const postA = env.db
      .prepare(
        `SELECT pi.post_id AS id
         FROM post_items pi
         JOIN images i ON i.id = pi.image_id
         WHERE i.relative_path = 'CreatorV2/WorkA/a1.jpg'
         LIMIT 1`
      )
      .get() as { id: number };
    const postB = env.db
      .prepare(
        `SELECT pi.post_id AS id
         FROM post_items pi
         JOIN images i ON i.id = pi.image_id
         WHERE i.relative_path = 'CreatorV2/WorkB/b1.jpg'
         LIMIT 1`
      )
      .get() as { id: number };

    // Create a genuine interrupted 2PC journal on Vol 2 (crashed after quarantine, before DB commit)
    let interruptedOpId = '';
    const crashingDeletion = new env.PermanentDeletionService({
      afterQuarantine: (journal) => {
        interruptedOpId = journal.operationId;
        throw new env.SimulatedDeletionInterruptionError('Simulated crash after Vol 2 quarantine');
      }
    });
    await expect(crashingDeletion.deletePost(postA.id)).rejects.toThrow(/Simulated crash/);
    expect(interruptedOpId).not.toBe('');
    expect(fsSync.existsSync(v2FileA)).toBe(false); // quarantined!

    // Subtest A: Flip Vol 2 to read_only_archive -> ZERO disk writes across recoverPendingDeletions, scanAll, and retry
    await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      accessMode: 'read_only_archive'
    });

    const normVol2 = path.resolve(env.dirs.VOL2_ROOT).toLowerCase();
    const isVol2Path = (p: fsSync.PathLike) => {
      const resolved = path.resolve(String(p)).toLowerCase();
      return resolved === normVol2 || resolved.startsWith(`${normVol2}${path.sep}`);
    };
    let vol2WriteOps = 0;
    const realRenameSync = fsSync.renameSync.bind(fsSync);
    const realUnlinkSync = fsSync.unlinkSync.bind(fsSync);
    const realRenameAsync = fs.rename.bind(fs);
    const realUnlinkAsync = fs.unlink.bind(fs);

    const rSyncSpy = vi.spyOn(fsSync, 'renameSync').mockImplementation(((a: fsSync.PathLike, b: fsSync.PathLike) => {
      if (isVol2Path(a) || isVol2Path(b)) vol2WriteOps += 1;
      return realRenameSync(a, b);
    }) as typeof fsSync.renameSync);
    const uSyncSpy = vi.spyOn(fsSync, 'unlinkSync').mockImplementation(((a: fsSync.PathLike) => {
      if (isVol2Path(a)) vol2WriteOps += 1;
      return realUnlinkSync(a);
    }) as typeof fsSync.unlinkSync);
    const rAsyncSpy = vi.spyOn(fs, 'rename').mockImplementation((async (a: fsSync.PathLike, b: fsSync.PathLike) => {
      if (isVol2Path(a) || isVol2Path(b)) vol2WriteOps += 1;
      return realRenameAsync(a, b);
    }) as typeof fs.rename);
    const uAsyncSpy = vi.spyOn(fs, 'unlink').mockImplementation((async (a: fsSync.PathLike) => {
      if (isVol2Path(a)) vol2WriteOps += 1;
      return realUnlinkAsync(a);
    }) as typeof fs.unlink);

    await env.permanentDeletionService.recoverPendingDeletions();
    const recoveryStatusRo = env.permanentDeletionService.getRecoveryStatus();
    expect(recoveryStatusRo.deferredOfflineVolumes?.some((v) => v.volumeId === vol2Id)).toBe(true);

    await env.scannerService.scanAll('manual');
    await expect(env.permanentDeletionService.recoverPendingDeletionsWhileLocked(interruptedOpId)).rejects.toThrow(
      env.VolumeAvailabilityError
    );

    rSyncSpy.mockRestore();
    uSyncSpy.mockRestore();
    rAsyncSpy.mockRestore();
    uAsyncSpy.mockRestore();

    // ZERO disk mutations touched read_only_archive Vol 2, and journal + quarantined file remain intact!
    expect(vol2WriteOps).toBe(0);
    expect(fsSync.existsSync(v2FileA)).toBe(false);

    // Subtest B: Simulate hot-replug (unplug -> switch back to read_write -> replug) WITHOUT calling scanAll!
    const unpluggedVol2 = path.join(root, 'vol-2-hot-unplug');
    await fs.rename(env.dirs.VOL2_ROOT, unpluggedVol2);
    env.volumeRegistryService.invalidateCache();
    await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      accessMode: 'read_write'
    });
    await env.permanentDeletionService.recoverPendingDeletions();
    expect(
      env.permanentDeletionService.getRecoveryStatus().deferredOfflineVolumes?.some((v) => v.volumeId === vol2Id)
    ).toBe(true);

    // Hot-replug Vol 2 back online
    await fs.rename(unpluggedVol2, env.dirs.VOL2_ROOT);
    env.volumeRegistryService.invalidateCache();

    // Trigger a NON-SCAN write on Vol 2 (trash Post B via HTTP -> galleryService.trashImageLocked)
    const trashB = await requestTestApp(env.app, 'POST', `/api/posts/${postB.id}/trash`, adminHeaders);
    expect(trashB.status).toBe(200);

    // The deferred 2PC journal on Vol 2 MUST have been automatically recovered before Post B was trashed!
    expect(fsSync.existsSync(v2FileA)).toBe(true);
    const opAfterHotReplug = env.db
      .prepare('SELECT state FROM removal_operations WHERE operation_id = ?')
      .get(interruptedOpId) as { state: string };
    expect(opAfterHotReplug.state).toBe('failed');
    expect(
      env.permanentDeletionService.getRecoveryStatus().deferredOfflineVolumes?.some((v) => v.volumeId === vol2Id) ?? false
    ).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 6. P1 HIGH-3: ArchiveDownloadTaskService claim() & update() unmapped creator guard
  // ---------------------------------------------------------------------------
  it('P1 HIGH-3: blocks unmapped new creator in claim() and update() reactivation when default ingest volume is blocked, while allowing online mapped creator and terminal cancellation', async () => {
    const env = await initIsolatedEnv();
    await writeJpeg(env.dirs.GALLERY_ROOT, 'PrimarySeed/Work1/a1.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'MappedCreatorV2/Work2/b1.jpg', tinyJpegB);
    const vol2Id = await addSecondaryVolume(env);
    expect((await env.scannerService.scanAll('manual'))?.status).toBe('completed');

    const nowIso = new Date().toISOString();
    const managed = new env.ManagedCreatorService(env.db);

    const seedDownloadTask = (creatorName: string, slugKey: string, mapToVolumeId: number | null) => {
      const creatorId = managed.create({ name: creatorName, rating: 'R15', preference: 'liked' }).id;
      if (mapToVolumeId !== null) {
        const volRoot = mapToVolumeId === 1 ? env.dirs.GALLERY_ROOT : env.dirs.VOL2_ROOT;
        env.db
          .prepare(
            `INSERT INTO archive_catalog_local_creator_folders
               (creator_id, root_path, relative_path, absolute_path, folder_name, match_status, match_method, is_active, volume_id, scanned_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'matched', 'manual', 1, ?, ?, ?, ?)
             ON CONFLICT DO NOTHING`
          )
          .run(creatorId, volRoot, creatorName, path.join(volRoot, creatorName), creatorName, mapToVolumeId, nowIso, nowIso, nowIso);
        env.db
          .prepare('UPDATE archive_catalog_local_creator_folders SET creator_id = ?, volume_id = ?, is_active = 1 WHERE relative_path = ?')
          .run(creatorId, mapToVolumeId, creatorName);
      }
      const colId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_collections (creator_id, source, source_collection_id, title, observed_at, created_at, updated_at)
             VALUES (?, 'synthetic', ?, 'Col', ?, ?, ?)`
          )
          .run(creatorId, `col-${slugKey}`, nowIso, nowIso, nowIso).lastInsertRowid
      );
      const workId = Number(
        env.db
          .prepare(`INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at) VALUES (?, 'Work', ?, ?)`)
          .run(creatorId, nowIso, nowIso).lastInsertRowid
      );
      const srcWorkId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_source_works (work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
             VALUES (?, ?, 'synthetic', ?, 1, 'Work', 1, ?, ?)`
          )
          .run(workId, colId, `sw-${slugKey}`, nowIso, nowIso).lastInsertRowid
      );
      const taskId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_download_tasks (source_work_id, provider, target_root, target_relative_directory, target_filename, status, created_at, updated_at)
             VALUES (?, 'baidu', ?, ?, '001.zip', 'pending', ?, ?)`
          )
          .run(srcWorkId, env.dirs.INBOX_PRIMARY, creatorName, nowIso, nowIso).lastInsertRowid
      );
      env.db
        .prepare(
          `INSERT INTO archive_catalog_deliveries
             (collection_id, provider, delivery_key, delivery_type, status, source_folder_name, destination_path, first_seen_at, last_seen_at)
           VALUES (?, 'baidu', ?, 'owned-folder', 'saved', ?, ?, ?, ?)`
        )
        .run(colId, `del-${slugKey}`, creatorName, `/cos/${creatorName}`, nowIso, nowIso);
      return taskId;
    };

    const unmappedTaskId = seedDownloadTask('UnmappedNewCreator', 'unmapped', null);
    const mappedV2TaskId = seedDownloadTask('MappedCreatorV2', 'mapped-v2', vol2Id);
    const dlSvc = new env.ArchiveDownloadTaskService(env.db);

    const resetPending = (...ids: number[]) => {
      for (const id of ids) {
        env.db
          .prepare("UPDATE archive_catalog_download_tasks SET status = 'pending', claimed_by = NULL, claimed_at = NULL WHERE id = ?")
          .run(id);
      }
    };

    // Positive control: Default ingest target (Vol 1) is online & writable -> BOTH creator batches claim cleanly
    const posBatch1 = dlSvc.claim({ workerId: 'w-pos-1', limit: 10 });
    const posBatch2 = dlSvc.claim({ workerId: 'w-pos-2', limit: 10 });
    expect([...posBatch1, ...posBatch2].map((t) => t.id).sort((a, b) => a - b)).toEqual(
      [unmappedTaskId, mappedV2TaskId].sort((a, b) => a - b)
    );

    // Set default ingest target (Vol 1) to read_only_archive while Vol 2 stays online & read_write
    await requestTestApp(env.app, 'PATCH', '/api/admin/storage/volumes/1', adminHeaders, {
      accessMode: 'read_only_archive'
    });
    resetPending(unmappedTaskId, mappedV2TaskId);

    // Auto-claim MUST skip unmapped creator but still claim MappedCreatorV2 on online Vol 2!
    const partialAuto = dlSvc.claim({ workerId: 'w-ro-auto', limit: 10 });
    expect(partialAuto.map((t) => t.id)).toEqual([mappedV2TaskId]);

    // Explicit seedTaskId on unmapped creator MUST throw volume guard error
    expect(() => dlSvc.claim({ workerId: 'w-ro-seed', seedTaskId: unmappedTaskId, limit: 5 })).toThrow(/不能领取下载任务/);

    // update() reactivation (failed -> pending / claimed) MUST fail closed for unmapped creator when default vol blocked
    env.db.prepare("UPDATE archive_catalog_download_tasks SET status = 'failed' WHERE id = ?").run(unmappedTaskId);
    expect(() => dlSvc.update(unmappedTaskId, { status: 'pending' })).toThrow(/不能重新激活或领取下载任务/);
    expect(() => dlSvc.update(unmappedTaskId, { status: 'claimed', workerId: 'w-reactivate' })).toThrow(/不能重新激活或领取下载任务/);

    // Terminal state transition (failed -> cancelled) MUST STILL be permitted!
    const cancelled = dlSvc.update(unmappedTaskId, { status: 'cancelled' });
    expect(cancelled.status).toBe('cancelled');

    // Restore default ingest target (Vol 1) to read_write -> reactivation & claim succeed cleanly
    await requestTestApp(env.app, 'PATCH', '/api/admin/storage/volumes/1', adminHeaders, {
      accessMode: 'read_write'
    });
    const reactivated = dlSvc.update(unmappedTaskId, { status: 'pending' });
    expect(reactivated.status).toBe('pending');
    const claimedAfterRestore = dlSvc.claim({ workerId: 'w-restored', seedTaskId: unmappedTaskId, limit: 5 });
    expect(claimedAfterRestore.map((t) => t.id)).toEqual([unmappedTaskId]);
  });

  // ---------------------------------------------------------------------------
  // 7. P1 Track 1 #1 (R-08) + R-04: Creator cross-volume rebind lock hold, exact mtime & eager defer
  // ---------------------------------------------------------------------------
  it('P1 Track 1 #1 (R-08) + R-04: creator rebind detects sub-2s (+50ms) mtime drift, performs zero sync fs calls inside BEGIN IMMEDIATE, and defers eager derivative generation during post-commit scan', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'eager' });
    const srcImg = await writeJpeg(env.dirs.GALLERY_ROOT, 'MoveCreator/Work01/01.jpg', tinyJpegA);
    const vol2Id = await addSecondaryVolume(env);
    expect((await env.scannerService.scanAll('manual'))?.status).toBe('completed');

    const beforeImg = env.db
      .prepare("SELECT id, folder_id, thumbnail_path, preview_path, mtime_ms FROM images WHERE relative_path = 'MoveCreator/Work01/01.jpg'")
      .get() as { id: number; folder_id: number; thumbnail_path: string; preview_path: string; mtime_ms: number };
    const thumbAbs = path.join(env.dirs.THUMBNAILS_DIR, beforeImg.thumbnail_path);
    expect(fsSync.existsSync(thumbAbs)).toBe(true);
    const thumbMtimeBefore = fsSync.statSync(thumbAbs).mtimeMs;

    // Move creator physically from Vol 1 -> Vol 2 AND introduce a tiny +50ms mtime drift (< old 2000ms threshold!)
    const dstDir = path.join(env.dirs.VOL2_ROOT, 'MoveCreator');
    await fs.cp(path.join(env.dirs.GALLERY_ROOT, 'MoveCreator'), dstDir, { recursive: true });
    await fs.rm(path.join(env.dirs.GALLERY_ROOT, 'MoveCreator'), { recursive: true, force: true });
    const dstImg = path.join(dstDir, 'Work01', '01.jpg');
    const shiftedSec = (beforeImg.mtime_ms + 50) / 1000;
    await fs.utimes(dstImg, shiftedSec, shiftedSec);

    const creatorFolder = env.db
      .prepare("SELECT id FROM folders WHERE folder_path = 'MoveCreator' AND role = 'normal'")
      .get() as { id: number };
    const preflight = env.creatorVolumeRebindService.preflight(
      {
        creatorFolderId: creatorFolder.id,
        toVolumeId: vol2Id
      },
      env.db
    );
    expect(preflight.canCommit).toBe(true);
    // R-04: Sub-2s (+50ms) drift MUST be detected accurately!
    expect(preflight.summary.mtimeDriftCount).toBeGreaterThanOrEqual(1);
    expect(preflight.summary.mtimePreserved).toBe(false);

    // Track 1 #1: Spy on the rebind commit's BEGIN IMMEDIATE .. COMMIT window (tx #1) and assert ZERO fs.lstatSync / fs.readdirSync while holding write lock!
    let txCount = 0;
    let inRebindWriteTx = false;
    let fsCallsInsideRebindWriteTx = 0;
    const realExec = env.db.exec.bind(env.db);
    const execSpy = vi.spyOn(env.db, 'exec').mockImplementation((sql: string) => {
      if (/^\s*BEGIN\s+IMMEDIATE/i.test(sql)) {
        txCount += 1;
        if (txCount === 1) inRebindWriteTx = true;
      }
      try {
        return realExec(sql);
      } finally {
        if (/^\s*(COMMIT|ROLLBACK)/i.test(sql)) inRebindWriteTx = false;
      }
    });
    const realLstat = fsSync.lstatSync.bind(fsSync);
    const realReaddir = fsSync.readdirSync.bind(fsSync);
    const lstatTxSpy = vi.spyOn(fsSync, 'lstatSync').mockImplementation(((p: fsSync.PathLike, opts?: unknown) => {
      if (inRebindWriteTx) fsCallsInsideRebindWriteTx += 1;
      return realLstat(p, opts as never);
    }) as typeof fsSync.lstatSync);
    const readdirTxSpy = vi.spyOn(fsSync, 'readdirSync').mockImplementation(((p: fsSync.PathLike, opts?: unknown) => {
      if (inRebindWriteTx) fsCallsInsideRebindWriteTx += 1;
      return realReaddir(p, opts as never);
    }) as typeof fsSync.readdirSync);

    const committed = await env.creatorVolumeRebindService.commit(
      {
        creatorFolderId: creatorFolder.id,
        toVolumeId: vol2Id,
        planDigest: preflight.planDigest
      },
      env.db
    );

    execSpy.mockRestore();
    lstatTxSpy.mockRestore();
    readdirTxSpy.mockRestore();

    expect(committed.ok).toBe(true);
    expect(txCount).toBeGreaterThanOrEqual(1);
    expect(fsCallsInsideRebindWriteTx).toBe(0);

    // absolute_path updated to Vol 2
    const afterImg = env.db
      .prepare('SELECT absolute_path, mtime_ms FROM images WHERE id = ?')
      .get(beforeImg.id) as { absolute_path: string; mtime_ms: number };
    expect(path.resolve(afterImg.absolute_path)).toBe(path.resolve(dstImg));
    // Under DERIVATIVE_MODE=eager, deferDerivativeGeneration=true kept existing valid thumbnail untouched (no destructive wipe!)
    expect(fsSync.existsSync(thumbAbs)).toBe(true);
    expect(fsSync.statSync(thumbAbs).mtimeMs).toBe(thumbMtimeBefore);
    void srcImg;
  });

  // ---------------------------------------------------------------------------
  // 8. P1 R-05 + R-15: Staging path remapping on Windows drive swap & batch volume swap
  // ---------------------------------------------------------------------------
  it('P1 R-05 + R-15: remaps Windows drive letters & mount prefixes for staging paths and updates waiting/processing roots + app_settings + last_applied_env_root in batch swap', async () => {
    const env = await initIsolatedEnv();

    // Subtest A: Pure unit tests for remapStagingPathForVolumeRebind
    expect(
      env.remapStagingPathForVolumeRebind('G:\\Staging\\Waiting', 'G:\\CosGallery', 'Z:\\CosGallery')
    ).toBe('Z:\\Staging\\Waiting');
    expect(
      env.remapStagingPathForVolumeRebind('g:\\Processing', 'G:\\Library', 'Z:\\Library')
    ).toBe('Z:\\Processing');
    // Unrelated drive stays unchanged
    expect(
      env.remapStagingPathForVolumeRebind('D:\\Staging\\Waiting', 'G:\\CosGallery', 'Z:\\CosGallery')
    ).toBe('D:\\Staging\\Waiting');
    expect(env.remapStagingPathForVolumeRebind(null, 'G:\\CosGallery', 'Z:\\CosGallery')).toBeNull();
    // Mount-prefix sibling swap
    const mountA = path.join(root, 'mount-a');
    const mountB = path.join(root, 'mount-b');
    expect(
      env.remapStagingPathForVolumeRebind(path.join(mountA, 'waiting'), path.join(mountA, 'library'), path.join(mountB, 'library'))
    ).toBe(path.join(mountB, 'waiting'));
    // Path inside DATA_ROOT is NEVER remapped
    const insideDataRoot = path.join(env.dirs.DATA_ROOT, 'waiting');
    expect(
      env.remapStagingPathForVolumeRebind(insideDataRoot, path.join(env.dirs.DATA_ROOT, 'sub', 'lib'), path.join(mountB, 'lib'))
    ).toBe(insideDataRoot);

    // Subtest B: Integration test — two distinct mount prefixes swapped atomically via batch rebind!
    const diskA = path.join(root, 'disk-a');
    const diskB = path.join(root, 'disk-b');
    const libA = path.join(diskA, 'library');
    const waitA = path.join(diskA, 'waiting');
    const inboxA = path.join(diskA, 'inbox');
    const procA = path.join(diskA, 'processing');
    const libB = path.join(diskB, 'library');
    const waitB = path.join(diskB, 'waiting');
    const inboxB = path.join(diskB, 'inbox');
    const procB = path.join(diskB, 'processing');
    for (const d of [libA, waitA, inboxA, procA, libB, waitB, inboxB, procB]) {
      await fs.mkdir(d, { recursive: true });
    }

    // Seed Vol 1 at libA (with waiting=waitA, processing=procA) and Vol 2 at libB (with waiting=waitB, processing=procB)
    await writeJpeg(libA, 'CreatorA/WorkA/a1.jpg', tinyJpegA);
    await writeJpeg(libB, 'CreatorB/WorkB/b1.jpg', tinyJpegB);

    // Rebind Vol 1 from default GALLERY_ROOT to libA first (empty primary -> libA)
    const initPreflight = env.preflightVolumeRebind(
      {
        volumeId: 1,
        newRootPath: libA,
        waitingRootPath: waitA,
        processingRootPath: procA
      },
      env.db
    );
    expect(initPreflight.canCommit).toBe(true);
    await env.commitVolumeRebind(
      {
        volumeId: 1,
        newRootPath: libA,
        planDigest: initPreflight.planDigest,
        waitingRootPath: waitA,
        processingRootPath: procA
      },
      env.db
    );
    // Also persist primary app_settings waiting & ingest settings pointing to diskA (distinct directories!)
    env.db
      .prepare('INSERT INTO app_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('local-admission.waiting-root.v1', waitA);
    env.db
      .prepare('INSERT INTO app_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('local_ingest.settings', JSON.stringify({ inboxRoot: inboxA, processingRoot: procA }));

    const vol2Res = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes', adminHeaders, {
      displayName: 'Disk B',
      rootPath: libB,
      waitingRootPath: waitB,
      processingRootPath: procB,
      accessMode: 'read_write',
      writeIdentityFile: true
    });
    expect(vol2Res.status).toBe(201);
    const vol2Id = (vol2Res.body as { volume: { id: number } }).volume.id;
    expect((await env.scannerService.scanAll('manual'))?.status).toBe('completed');

    // Physically swap disk-a <-> disk-b directories!
    const diskTmp = path.join(root, 'disk-swap-tmp');
    await fs.rename(diskA, diskTmp);
    await fs.rename(diskB, diskA);
    await fs.rename(diskTmp, diskB);
    env.volumeRegistryService.invalidateCache();

    // Batch rebind: Vol 1 (old libA -> new libB) & Vol 2 (old libB -> new libA)
    const batchMappings = [
      { volumeId: 1, newRootPath: libB },
      { volumeId: vol2Id, newRootPath: libA }
    ];
    const batchPreflight = env.preflightBatchVolumeRebind(batchMappings, env.db);
    expect(batchPreflight.blockers).toEqual([]);
    expect(batchPreflight.items.flatMap((i) => i.blockers)).toEqual([]);
    expect(batchPreflight.canCommit).toBe(true);

    const batchCommit = await env.commitBatchVolumeRebind(
      {
        mappings: batchMappings,
        batchPlanDigest: batchPreflight.batchPlanDigest
      },
      env.db
    );
    expect(batchCommit.ok).toBe(true);

    // Verify storage_volumes staging paths, primary app_settings, AND last_applied_env_root updated!
    const vol1Row = env.db
      .prepare('SELECT root_path, waiting_root_path, processing_root_path, last_applied_env_root FROM storage_volumes WHERE id = 1')
      .get() as { root_path: string; waiting_root_path: string; processing_root_path: string; last_applied_env_root: string | null };
    const vol2Row = env.db
      .prepare('SELECT root_path, waiting_root_path, processing_root_path FROM storage_volumes WHERE id = ?')
      .get(vol2Id) as { root_path: string; waiting_root_path: string; processing_root_path: string };

    expect(path.resolve(vol1Row.root_path)).toBe(path.resolve(libB));
    expect(path.resolve(vol1Row.waiting_root_path)).toBe(path.resolve(waitB));
    expect(path.resolve(vol1Row.processing_root_path)).toBe(path.resolve(procB));
    expect(vol1Row.last_applied_env_root).not.toBeNull();

    expect(path.resolve(vol2Row.root_path)).toBe(path.resolve(libA));
    expect(path.resolve(vol2Row.waiting_root_path)).toBe(path.resolve(waitA));
    expect(path.resolve(vol2Row.processing_root_path)).toBe(path.resolve(procA));

    const waitingSetting = env.db
      .prepare("SELECT value FROM app_settings WHERE key = 'local-admission.waiting-root.v1'")
      .get() as { value: string };
    expect(path.resolve(waitingSetting.value)).toBe(path.resolve(waitB));

    const ingestSetting = JSON.parse(
      (env.db.prepare("SELECT value FROM app_settings WHERE key = 'local_ingest.settings'").get() as { value: string }).value
    ) as { inboxRoot: string; processingRoot: string };
    expect(path.resolve(ingestSetting.inboxRoot)).toBe(path.resolve(inboxB));
    expect(path.resolve(ingestSetting.processingRoot)).toBe(path.resolve(procB));
  });

  // ---------------------------------------------------------------------------
  // 9. P1 Track 1 #2-#5: 000035 index, chunked IN, mmap_size/DELETE, indexGeneration, GC lstat skip
  // ---------------------------------------------------------------------------
  it('P1 Track 1 #2-#5: verifies migration 000035 index & rollback, chunked >500 IN rewrite, 64-bit mmap_size/DELETE pragmas, per-volume computeIndexGeneration, and GC zero-lstat skip on retained files', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'eager' });
    await writeJpeg(env.dirs.GALLERY_ROOT, 'GcCreator1/Work1/a1.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'GcCreator2/Work2/b1.jpg', tinyJpegB);
    const vol2Id = await addSecondaryVolume(env);
    expect((await env.scannerService.scanAll('manual'))?.status).toBe('completed');

    // A. Migration 000035: index exists, EXPLAIN QUERY PLAN hits idx_archive_fulfillments_local_work, down->up reversible via dbmate
    const planRows = env.db
      .prepare('EXPLAIN QUERY PLAN SELECT id FROM archive_catalog_local_fulfillments WHERE local_work_id = ?')
      .all(1) as Array<{ detail: string }>;
    expect(planRows.some((r) => r.detail.includes('idx_archive_fulfillments_local_work'))).toBe(true);

    const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
    const rollbackDbCopy = path.join(root, 'migration-000035-rollback.sqlite');
    await fs.copyFile(path.join(env.dirs.DB_DIR, 'gallery.sqlite'), rollbackDbCopy);
    const dbmateUrl = `sqlite:${pathToFileURL(rollbackDbCopy).pathname.replace(/^\/([A-Za-z]:)/, '$1')}`;
    const dbmateBin = resolveBinary();
    // Roll back 000040, 000039, 000038, 000037, 000036, then 000035 via dbmate down, then re-apply all via dbmate up
    const down40Res = spawnSync(
      dbmateBin,
      ['--url', dbmateUrl, '--migrations-dir', migrationsDir, '--no-dump-schema', 'down'],
      { encoding: 'utf8' }
    );
    expect(down40Res.status).toBe(0);
    const down39Res = spawnSync(
      dbmateBin,
      ['--url', dbmateUrl, '--migrations-dir', migrationsDir, '--no-dump-schema', 'down'],
      { encoding: 'utf8' }
    );
    expect(down39Res.status).toBe(0);
    const down38Res = spawnSync(
      dbmateBin,
      ['--url', dbmateUrl, '--migrations-dir', migrationsDir, '--no-dump-schema', 'down'],
      { encoding: 'utf8' }
    );
    expect(down38Res.status).toBe(0);
    const down37Res = spawnSync(
      dbmateBin,
      ['--url', dbmateUrl, '--migrations-dir', migrationsDir, '--no-dump-schema', 'down'],
      { encoding: 'utf8' }
    );
    expect(down37Res.status).toBe(0);
    const down36Res = spawnSync(
      dbmateBin,
      ['--url', dbmateUrl, '--migrations-dir', migrationsDir, '--no-dump-schema', 'down'],
      { encoding: 'utf8' }
    );
    expect(down36Res.status).toBe(0);
    const downRes = spawnSync(
      dbmateBin,
      ['--url', dbmateUrl, '--migrations-dir', migrationsDir, '--no-dump-schema', 'down'],
      { encoding: 'utf8' }
    );
    expect(downRes.status).toBe(0);
    const checkDownDb = new DatabaseSync(rollbackDbCopy);
    try {
      expect(
        checkDownDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'archive_catalog_source_reuse_entries'")
          .get()
      ).toBeUndefined();
      expect(
        checkDownDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_archive_fulfillments_local_work'")
          .get()
      ).toBeUndefined();
    } finally {
      checkDownDb.close();
    }
    const upRes = spawnSync(
      dbmateBin,
      ['--url', dbmateUrl, '--migrations-dir', migrationsDir, '--no-dump-schema', 'up'],
      { encoding: 'utf8' }
    );
    expect(upRes.status).toBe(0);
    const checkUpDb = new DatabaseSync(rollbackDbCopy);
    try {
      expect(
        checkUpDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_archive_fulfillments_local_work'")
          .get()
      ).toBeDefined();
      expect(
        checkUpDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'archive_catalog_source_reuse_entries'")
          .get()
      ).toBeDefined();
    } finally {
      checkUpDb.close();
    }

    // B. Chunked IN (...) (>500 IDs) in rewriteSnapshotJsonPathColumn
    env.db.exec('CREATE TABLE test_chunk_snap (id INTEGER PRIMARY KEY, snap TEXT NOT NULL)');
    try {
      const insertSnap = env.db.prepare('INSERT INTO test_chunk_snap (id, snap) VALUES (?, ?)');
      const ids: number[] = [];
      env.db.exec('BEGIN');
      try {
        for (let i = 1; i <= 650; i += 1) {
          ids.push(i);
          insertSnap.run(i, JSON.stringify({ path: path.join(env.dirs.GALLERY_ROOT, `Item${i}`), count: i }));
        }
        env.db.exec('COMMIT');
      } catch (error) {
        env.db.exec('ROLLBACK');
        throw error;
      }
      const newRootMock = path.join(root, 'chunk-target-root');
      env.db.exec('BEGIN');
      let updatedSnapCount = 0;
      try {
        updatedSnapCount = env.rewriteSnapshotJsonPathColumn(
          env.db,
          'test_chunk_snap',
          'id',
          'snap',
          [env.dirs.GALLERY_ROOT],
          newRootMock,
          { inColumn: 'id', inValues: ids }
        );
        env.db.exec('COMMIT');
      } catch (error) {
        env.db.exec('ROLLBACK');
        throw error;
      }
      expect(updatedSnapCount).toBe(650);
      const sampleLast = JSON.parse(
        (env.db.prepare('SELECT snap FROM test_chunk_snap WHERE id = 650').get() as { snap: string }).snap
      ) as { path: string };
      expect(path.resolve(sampleLast.path)).toBe(path.resolve(path.join(newRootMock, 'Item650')));
    } finally {
      env.db.exec('DROP TABLE IF EXISTS test_chunk_snap');
    }

    // C. Track 1 #3: applySqliteRuntimePragmas sets 64-bit mmap_size > 1 GiB (non-test runtime) and keeps DELETE + busy_timeout=5000
    const { applySqliteRuntimePragmas } = await import('../src/db/sqlite-pragmas.js');
    const pragmaDbPath = path.join(root, 'pragma-check.sqlite');
    const pragmaDb = new DatabaseSync(pragmaDbPath);
    try {
      applySqliteRuntimePragmas(pragmaDb, { databasePath: pragmaDbPath, mode: 'runtime', nodeEnv: 'production' });
      const journalMode = (pragmaDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
      const busyTimeout = (pragmaDb.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout;
      const mmapSize = (pragmaDb.prepare('PRAGMA mmap_size').get() as { mmap_size: number }).mmap_size;
      expect(journalMode.toLowerCase()).toBe('delete');
      expect(busyTimeout).toBe(5000);
      if (process.arch === 'x64' || process.arch === 'arm64') {
        // SQLite clamps mmap_size to SQLITE_MAX_MMAP_SIZE (typically 2 GiB on stock builds or 4 GiB if compiled higher)
        expect(mmapSize).toBeGreaterThan(1_073_741_824);
      }
    } finally {
      pragmaDb.close();
    }

    // D. Track 1 #4: Per-volume computeIndexGeneration produces deterministic distinct hashes per volume
    const genAll = env.computeIndexGeneration(env.db);
    const genV1 = env.computeIndexGeneration(env.db, 1);
    const genV2 = env.computeIndexGeneration(env.db, vol2Id);
    expect(genV1).toBe(env.computeIndexGeneration(env.db, 1));
    expect(genV1).not.toBe(genV2);
    expect(genAll).not.toBe(genV1);

    // E. Track 1 #5: 5-layer GC skips fs.promises.lstat on retained regular non-temp files, deletes aged orphan, protects offline Vol 2
    const v1Img = env.db
      .prepare("SELECT thumbnail_path, preview_path FROM images WHERE relative_path = 'GcCreator1/Work1/a1.jpg'")
      .get() as { thumbnail_path: string; preview_path: string };
    const v2Img = env.db
      .prepare("SELECT thumbnail_path, preview_path FROM images WHERE relative_path = 'GcCreator2/Work2/b1.jpg'")
      .get() as { thumbnail_path: string; preview_path: string };
    const v1ThumbAbs = path.join(env.dirs.THUMBNAILS_DIR, v1Img.thumbnail_path);
    const v2ThumbAbs = path.join(env.dirs.THUMBNAILS_DIR, v2Img.thumbnail_path);
    expect(fsSync.existsSync(v1ThumbAbs)).toBe(true);
    expect(fsSync.existsSync(v2ThumbAbs)).toBe(true);

    // Plant an aged orphan thumbnail (older than 30-day STALE_DERIVATIVE_RETENTION_MS) AND unplug Vol 2 to verify offline protection
    const agedOrphan = path.join(env.dirs.THUMBNAILS_DIR, 'aa', 'bb', 'aged-orphan-test.webp');
    await fs.mkdir(path.dirname(agedOrphan), { recursive: true });
    await fs.writeFile(agedOrphan, tinyJpegA);
    const thirtyFiveDaysAgo = (Date.now() - 35 * 24 * 60 * 60 * 1000) / 1000;
    await fs.utimes(agedOrphan, thirtyFiveDaysAgo, thirtyFiveDaysAgo);

    const unpluggedVol2 = path.join(root, 'vol-2-gc-offline');
    await fs.rename(env.dirs.VOL2_ROOT, unpluggedVol2);
    env.volumeRegistryService.invalidateCache();

    // Spy on fs.promises.lstat during GC
    const realAsyncLstat = fs.lstat.bind(fs);
    const normV1Thumb = path.resolve(v1ThumbAbs).toLowerCase();
    const normV2Thumb = path.resolve(v2ThumbAbs).toLowerCase();
    let retainedThumbLstatCalls = 0;
    const gcLstatSpy = vi.spyOn(fs, 'lstat').mockImplementation((async (p: fsSync.PathLike, opts?: unknown) => {
      const resolved = path.resolve(String(p)).toLowerCase();
      if (resolved === normV1Thumb || resolved === normV2Thumb) {
        retainedThumbLstatCalls += 1;
      }
      return realAsyncLstat(p, opts as never);
    }) as typeof fs.lstat);

    const gcSummary = await env.derivativeMigrationService.cleanupStaleDerivatives();
    gcLstatSpy.mockRestore();

    // ZERO fs.promises.lstat calls on retained regular non-temp files!
    expect(retainedThumbLstatCalls).toBe(0);
    // Aged orphan deleted, live & offline Vol 2 derivatives preserved!
    expect(gcSummary.deletedOrphans).toBeGreaterThanOrEqual(1);
    expect(fsSync.existsSync(agedOrphan)).toBe(false);
    expect(fsSync.existsSync(v1ThumbAbs)).toBe(true);
    expect(fsSync.existsSync(v2ThumbAbs)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 10. PR #26 Review P1-1: Download claim()/update() zero lstat inside BEGIN IMMEDIATE & preserve counts cache
  // ---------------------------------------------------------------------------
  it('PR26 Review P1-1: ArchiveDownloadTaskService claim() and update() perform zero sync lstatSync inside BEGIN IMMEDIATE and do not evict volumeIndexedCountsCache', async () => {
    const env = await initIsolatedEnv();
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CacheCreator/Work1/a1.jpg', tinyJpegA);
    expect((await env.scannerService.scanAll('manual'))?.status).toBe('completed');

    const {
      listVolumeIndexedCounts,
      hasVolumeIndexedCountsCacheEntryForTest
    } = await import('../src/services/volume-registry-service.js');

    const nowIso = new Date().toISOString();
    const managed = new env.ManagedCreatorService(env.db);
    const creatorId = managed.create({ name: 'DlPerfCreator', rating: 'R15', preference: 'liked' }).id;
    const colId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_collections (creator_id, source, source_collection_id, title, observed_at, created_at, updated_at)
           VALUES (?, 'synthetic', 'col-p1-1', 'Col', ?, ?, ?)`
        )
        .run(creatorId, nowIso, nowIso, nowIso).lastInsertRowid
    );
    const workId = Number(
      env.db
        .prepare(`INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at) VALUES (?, 'Work', ?, ?)`)
        .run(creatorId, nowIso, nowIso).lastInsertRowid
    );
    const srcWorkId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_source_works (work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
           VALUES (?, ?, 'synthetic', 'sw-p1-1', 1, 'Work', 1, ?, ?)`
        )
        .run(workId, colId, nowIso, nowIso).lastInsertRowid
    );
    const taskId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_download_tasks (source_work_id, provider, target_root, target_relative_directory, target_filename, status, created_at, updated_at)
           VALUES (?, 'baidu', ?, 'DlPerfCreator', '001.zip', 'pending', ?, ?)`
        )
        .run(srcWorkId, env.dirs.INBOX_PRIMARY, nowIso, nowIso).lastInsertRowid
    );
    env.db
      .prepare(
        `INSERT INTO archive_catalog_deliveries
           (collection_id, provider, delivery_key, delivery_type, status, source_folder_name, destination_path, first_seen_at, last_seen_at)
         VALUES (?, 'baidu', 'del-p1-1', 'owned-folder', 'saved', 'DlPerfCreator', '/cos/DlPerfCreator', ?, ?)`
      )
      .run(colId, nowIso, nowIso);

    // Prime volumeIndexedCountsCache and verify entry is present
    const warmed = listVolumeIndexedCounts(env.db);
    expect(warmed.imageCounts.get(1)).toBe(1);
    expect(hasVolumeIndexedCountsCacheEntryForTest(env.db)).toBe(true);

    // Spy on BEGIN IMMEDIATE .. COMMIT/ROLLBACK window & fsSync.lstatSync
    let inWriteTx = false;
    let lstatInsideWriteTx = 0;
    const realExec = env.db.exec.bind(env.db);
    const execSpy = vi.spyOn(env.db, 'exec').mockImplementation((sql: string) => {
      if (/^\s*BEGIN\s+IMMEDIATE/i.test(sql)) inWriteTx = true;
      try {
        return realExec(sql);
      } finally {
        if (/^\s*(COMMIT|ROLLBACK)/i.test(sql)) inWriteTx = false;
      }
    });
    const realLstat = fsSync.lstatSync.bind(fsSync);
    const lstatSpy = vi.spyOn(fsSync, 'lstatSync').mockImplementation(((p: fsSync.PathLike, opts?: unknown) => {
      if (inWriteTx) lstatInsideWriteTx += 1;
      return realLstat(p, opts as never);
    }) as typeof fsSync.lstatSync);

    const dlSvc = new env.ArchiveDownloadTaskService(env.db);
    const claimed = dlSvc.claim({ workerId: 'w-p1-1', limit: 5 });
    expect(claimed.map((t) => t.id)).toEqual([taskId]);
    expect(lstatInsideWriteTx).toBe(0);
    expect(hasVolumeIndexedCountsCacheEntryForTest(env.db)).toBe(true);

    // Also verify update() transition failed -> pending (reactivation) keeps 0 lstatSync inside BEGIN IMMEDIATE & preserves cache
    const failed = dlSvc.update(taskId, { status: 'failed', error: 'transient' });
    expect(failed?.status).toBe('failed');
    const reactivated = dlSvc.update(taskId, { status: 'pending' });
    expect(reactivated?.status).toBe('pending');
    const seedClaimed = dlSvc.claim({ workerId: 'w-p1-1-seed', seedTaskId: taskId, limit: 5 });
    expect(seedClaimed.map((t) => t.id)).toEqual([taskId]);

    execSpy.mockRestore();
    lstatSpy.mockRestore();

    expect(lstatInsideWriteTx).toBe(0);
    expect(hasVolumeIndexedCountsCacheEntryForTest(env.db)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 11. PR #26 Review P1-2: Non-test single-volume uninitializedMissing blocks claim() & update()
  // ---------------------------------------------------------------------------
  it('PR26 Review P1-2: blocks claim() and update() in non-test environment when single uninitialized primary volume path is missing (ENOENT)', async () => {
    const env = await initIsolatedEnv();
    const { appConfig } = await import('../src/config/env.js');

    const nowIso = new Date().toISOString();
    const managed = new env.ManagedCreatorService(env.db);
    const creatorId = managed.create({ name: 'ProdUninitCreator', rating: 'R15', preference: 'liked' }).id;
    const colId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_collections (creator_id, source, source_collection_id, title, observed_at, created_at, updated_at)
           VALUES (?, 'synthetic', 'col-p1-2', 'Col', ?, ?, ?)`
        )
        .run(creatorId, nowIso, nowIso, nowIso).lastInsertRowid
    );
    const workId = Number(
      env.db
        .prepare(`INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at) VALUES (?, 'Work', ?, ?)`)
        .run(creatorId, nowIso, nowIso).lastInsertRowid
    );
    const srcWorkId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_source_works (work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
           VALUES (?, ?, 'synthetic', 'sw-p1-2', 1, 'Work', 1, ?, ?)`
        )
        .run(workId, colId, nowIso, nowIso).lastInsertRowid
    );
    const taskId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_download_tasks (source_work_id, provider, target_root, target_relative_directory, target_filename, status, created_at, updated_at)
           VALUES (?, 'baidu', ?, 'ProdUninitCreator', '001.zip', 'pending', ?, ?)`
        )
        .run(srcWorkId, env.dirs.INBOX_PRIMARY, nowIso, nowIso).lastInsertRowid
    );
    env.db
      .prepare(
        `INSERT INTO archive_catalog_deliveries
           (collection_id, provider, delivery_key, delivery_type, status, source_folder_name, destination_path, first_seen_at, last_seen_at)
         VALUES (?, 'baidu', 'del-p1-2', 'owned-folder', 'saved', 'ProdUninitCreator', '/cos/ProdUninitCreator', ?, ?)`
      )
      .run(colId, nowIso, nowIso);

    // Point primary volume to a genuinely missing path (ENOENT, uninitialized: 0 folders, never verified)
    const missingRoot = path.join(root, 'missing-unmounted-external-drive');
    env.db
      .prepare("UPDATE storage_volumes SET root_path = ?, canonical_root_key = ?, last_verified_at = NULL, last_seen_online_at = NULL WHERE id = 1")
      .run(missingRoot, missingRoot.toLowerCase());
    env.volumeRegistryService.invalidateCache(env.db);

    const prevNodeEnv = appConfig.nodeEnv;
    const dlSvc = new env.ArchiveDownloadTaskService(env.db);
    try {
      // Simulate production runtime (non-test): single uninitialized missing volume MUST block claim() and update()!
      (appConfig as { nodeEnv: string }).nodeEnv = 'production';
      env.volumeRegistryService.invalidateCache(env.db);

      expect(dlSvc.claim({ workerId: 'w-prod-auto', limit: 5 })).toEqual([]);
      expect(() => dlSvc.claim({ workerId: 'w-prod-seed', seedTaskId: taskId, limit: 5 })).toThrow(/不能领取下载任务/);

      env.db.prepare("UPDATE archive_catalog_download_tasks SET status = 'failed' WHERE id = ?").run(taskId);
      expect(() => dlSvc.update(taskId, { status: 'pending' })).toThrow(/不能重新激活或领取下载任务/);

      // Positive control: once the external drive mounts at missingRoot, reactivation & claim succeed cleanly
      await fs.mkdir(missingRoot, { recursive: true });
      env.volumeRegistryService.invalidateCache(env.db);
      expect(dlSvc.update(taskId, { status: 'pending' })?.status).toBe('pending');
      expect(dlSvc.claim({ workerId: 'w-prod-ok', seedTaskId: taskId, limit: 5 }).map((t) => t.id)).toEqual([taskId]);
    } finally {
      (appConfig as { nodeEnv: string }).nodeEnv = prevNodeEnv;
    }
  });

  // ---------------------------------------------------------------------------
  // 12. PR #26 Review P1-3 + P2-3: Fast-flags stale-zero gating, live identity key, and dataRoot/digest hardening
  // ---------------------------------------------------------------------------
  it('PR26 Review P1-3 + P2-3: readSingleVolumeFastFlags drops to 0 without invalidateCache, listVolumeIndexedCounts reads live globalIdentitySettingsKey, and rebind protects DATA_ROOT & staging digest', async () => {
    const env = await initIsolatedEnv();
    await writeJpeg(env.dirs.GALLERY_ROOT, 'FastFlagCreator/Work1/a1.jpg', tinyJpegA);
    expect((await env.scannerService.scanAll('manual'))?.status).toBe('completed');

    const { appConfig } = await import('../src/config/env.js');
    const {
      listVolumeIndexedCounts,
      readSingleVolumeFastFlags
    } = await import('../src/services/volume-registry-service.js');

    // Insert a pending removal_operation on Vol 1
    const opId = '11111111-2222-4333-8444-555555555555';
    const nowIso = new Date().toISOString();
    env.db
      .prepare(
        `INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, payload_json, volume_id, created_at, updated_at)
         VALUES (?, 'work', 999, 'permanent', 'executing', '{}', 1, ?, ?)`
      )
      .run(opId, nowIso, nowIso);

    const prevNodeEnv = appConfig.nodeEnv;
    try {
      // Enable production 15s volumeIndexedCountsCache TTL so cache stays warm across mutations
      (appConfig as { nodeEnv: string }).nodeEnv = 'production';
      const warmed = listVolumeIndexedCounts(env.db);
      expect(warmed.folderCounts.get(1)).toBeGreaterThanOrEqual(1);
      expect(warmed.imageCounts.get(1)).toBeGreaterThanOrEqual(1);
      expect(warmed.pendingDeletionCounts.get(1)).toBe(1);

      // Mutate DB on SAME connection to empty folders/images AND complete pending removal_operation WITHOUT calling invalidateCache()!
      env.db.exec('UPDATE folders SET avatar_image_id = NULL; DELETE FROM post_items; DELETE FROM posts; DELETE FROM images; DELETE FROM folders;');
      env.db.prepare("UPDATE removal_operations SET state = 'completed' WHERE operation_id = ?").run(opId);

      // P1-3a: readSingleVolumeFastFlags MUST immediately return 0 (never leak stale cached non-zero counts!)
      const flagsAfterClear = readSingleVolumeFastFlags(env.db, 1);
      expect(flagsAfterClear.hasIndexedData).toBe(false);
      expect(flagsAfterClear.indexedFolderCount).toBe(0);
      expect(flagsAfterClear.indexedImageCount).toBe(0);
      expect(flagsAfterClear.hasPendingDeletions).toBe(false);
      expect(flagsAfterClear.pendingDeletionOpsCount).toBe(0);

      // P1-3b: Warm cache again, then mutate library.identity.v1 on SAME connection WITHOUT calling invalidateCache()!
      const beforeIdentity = listVolumeIndexedCounts(env.db).globalIdentitySettingsKey;
      const updatedIdentityVal = JSON.stringify({ version: 1, libraryId: 'updated-live-id-p1-3' });
      env.db
        .prepare("INSERT INTO app_settings(key, value) VALUES ('library.identity.v1', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(updatedIdentityVal);
      const afterIdentity = listVolumeIndexedCounts(env.db).globalIdentitySettingsKey;
      expect(afterIdentity).not.toBe(beforeIdentity);
      expect(afterIdentity).toContain('updated-live-id-p1-3');
    } finally {
      (appConfig as { nodeEnv: string }).nodeEnv = prevNodeEnv;
    }

    // P2-3a: Windows drive swap MUST NOT remap a staging path located inside appConfig.dataRoot
    const prevDataRoot = appConfig.dataRoot;
    try {
      (appConfig as { dataRoot: string }).dataRoot = 'G:\\CosGalleryData';
      expect(
        env.remapStagingPathForVolumeRebind('G:\\CosGalleryData\\waiting', 'G:\\Library', 'Z:\\Library')
      ).toBe('G:\\CosGalleryData\\waiting');
      expect(
        env.remapStagingPathForVolumeRebind('G:\\ExternalWaiting', 'G:\\Library', 'Z:\\Library')
      ).toBe('Z:\\ExternalWaiting');
    } finally {
      (appConfig as { dataRoot: string }).dataRoot = prevDataRoot;
    }

    // P2-3b: preflightVolumeRebind includes nextWaitingRootPath / nextProcessingRootPath in planDigest
    const targetRoot = path.join(root, 'vol-1-digest-target');
    const waitOptA = path.join(root, 'wait-opt-a');
    const waitOptB = path.join(root, 'wait-opt-b');
    await fs.mkdir(targetRoot, { recursive: true });
    await fs.mkdir(waitOptA, { recursive: true });
    await fs.mkdir(waitOptB, { recursive: true });
    const pfA = env.preflightVolumeRebind({ volumeId: 1, newRootPath: targetRoot, waitingRootPath: waitOptA }, env.db);
    const pfB = env.preflightVolumeRebind({ volumeId: 1, newRootPath: targetRoot, waitingRootPath: waitOptB }, env.db);
    expect(pfA.canCommit).toBe(true);
    expect(pfB.canCommit).toBe(true);
    expect(pfA.planDigest).not.toBe(pfB.planDigest);
  });
});
