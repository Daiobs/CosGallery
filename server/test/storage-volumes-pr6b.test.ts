import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import chokidar from 'chokidar';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { shouldRefreshUnchangedImage, shouldSkipFolderBySignature } from '../src/utils/scan-utils.js';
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

describe.sequential('Wave 6 PR #6B: per-volume scan, safety gates, watcher shield, 2PC deletion & multi-volume catalog', () => {
  let tempRoot = '';
  let root = '';
  const closers: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-mv-6b-'));
    tinyJpegA = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 180, g: 90, b: 120 } }
    })
      .jpeg({ quality: 80 })
      .toBuffer();
    tinyJpegB = await sharp({
      create: { width: 48, height: 32, channels: 3, background: { r: 60, g: 140, b: 200 } }
    })
      .jpeg({ quality: 80 })
      .toBuffer();
  });

  beforeEach(async () => {
    root = path.join(tempRoot, `case-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    await fs.mkdir(root, { recursive: true });
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'test');
  });

  afterEach(async () => {
    while (closers.length > 0) {
      try {
        await closers.pop()!();
      } catch {
        // Ignore teardown errors
      }
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {
        // Ignore transient Windows SQLite handle release at process teardown
      });
    }
  });

  async function initTwoVolumeEnv(extraEnv: Record<string, string> = {}) {
    const dirs = {
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: path.join(root, 'vol-1'),
      VOL2_ROOT: path.join(root, 'vol-2'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbnails'),
      PREVIEWS_DIR: path.join(root, 'previews'),
      BACKUP_ROOT: path.join(root, 'backups')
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
      COS_GALLERY_MODE: '1',
      DERIVATIVE_MODE: 'eager',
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
    const { appConfig } = await import('../src/config/env.js');
    const { storageService } = await import('../src/services/storage-service.js');
    const { databaseManager } = await import('../src/db/database.js');
    const repositories = await import('../src/db/repositories.js');
    const { createApp } = await import('../src/app.js');
    const { scannerService } = await import('../src/services/scanner-service.js');
    const { watcherService } = await import('../src/services/watcher-service.js');
    const { permanentDeletionService, PermanentDeletionService, SimulatedDeletionInterruptionError } = await import(
      '../src/services/permanent-deletion-service.js'
    );
    const { WorkRemovalService } = await import('../src/services/work-removal-service.js');
    const { isRemovedPath } = await import('../src/services/work-removal-guards.js');
    const { ArchiveCatalogService } = await import('../src/services/archive-catalog-service.js');
    const { ArchiveCatalogPipelineService } = await import('../src/services/archive-catalog-pipeline-service.js');
    const { LocalSourceReuseService } = await import('../src/services/local-source-reuse-service.js');
    const { derivativeMigrationService } = await import('../src/services/derivative-migration-service.js');
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const { libraryIdentityService, LIBRARY_IDENTITY_FILE_NAME } = await import(
      '../src/services/library-identity-service.js'
    );
    const { runWriteLibraryIdentityCli } = await import('../src/scripts/write-library-identity.js');
    const { inspectCreatorDeletion } = await import('../src/services/managed-creator-deletion.js');
    const { computeCanonicalRootKey, normalizeVolumeRootPath } = await import(
      '../src/db/storage-volume-bootstrap.js'
    );

    storageService.prepareStartup();
    const conn = databaseManager.connection;
    closers.push(async () => {
      try {
        await watcherService.stop();
      } catch {
        // ignore
      }
      databaseManager.close();
    });

    const vol2Uuid = randomUUID();
    conn
      .prepare(
        `INSERT INTO storage_volumes
           (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, access_mode, sort_order)
         VALUES (2, ?, 'vol-2', 'Archive Disk B', 'local', ?, ?, 0, 1, 1, 'read_write', 1)`
      )
      .run(vol2Uuid, normalizeVolumeRootPath(dirs.VOL2_ROOT), computeCanonicalRootKey(dirs.VOL2_ROOT));

    storageService.refreshAvailability();
    const app = createApp();

    return {
      dirs,
      vol2Uuid,
      appConfig,
      storageService,
      databaseManager,
      conn,
      repositories,
      app,
      scannerService,
      watcherService,
      permanentDeletionService,
      PermanentDeletionService,
      SimulatedDeletionInterruptionError,
      WorkRemovalService,
      isRemovedPath,
      ArchiveCatalogService,
      ArchiveCatalogPipelineService,
      LocalSourceReuseService,
      derivativeMigrationService,
      volumeRegistryService,
      libraryIdentityService,
      LIBRARY_IDENTITY_FILE_NAME,
      runWriteLibraryIdentityCli,
      inspectCreatorDeletion,
      computeCanonicalRootKey,
      normalizeVolumeRootPath
    };
  }

  it('MV-05: blocks online cross-volume duplicate creator with HTTP 409 (zero writes) and isolates offline-owner duplicate candidates without creating duplicates or soft-deleting offline volume', async () => {
    const env = await initTwoVolumeEnv();

    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/Work01/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorBeta/Work01/01.jpg', tinyJpegB);

    const initialScan = await env.scannerService.scanAll('initial');
    expect(initialScan?.status).toBe('completed');
    expect(initialScan?.volumeSummaries?.map((v) => ({ id: v.volumeId, status: v.status }))).toEqual([
      { id: 1, status: 'completed' },
      { id: 2, status: 'completed' }
    ]);

    // Verify per-volume folder_scan_state and folders partitioning
    const vol1Folders = env.conn
      .prepare('SELECT folder_path, volume_id FROM folders WHERE volume_id = 1 ORDER BY folder_path')
      .all() as Array<{ folder_path: string; volume_id: number }>;
    const vol2Folders = env.conn
      .prepare('SELECT folder_path, volume_id FROM folders WHERE volume_id = 2 ORDER BY folder_path')
      .all() as Array<{ folder_path: string; volume_id: number }>;
    expect(vol1Folders.some((row) => row.folder_path === 'CreatorAlpha')).toBe(true);
    expect(vol2Folders.some((row) => row.folder_path === 'CreatorBeta')).toBe(true);

    const scanStateVols = env.conn
      .prepare('SELECT DISTINCT volume_id FROM folder_scan_state ORDER BY volume_id')
      .all() as Array<{ volume_id: number }>;
    expect(scanStateVols.map((r) => r.volume_id)).toEqual([1, 2]);

    // Scenario A: place a case-variant duplicate of CreatorAlpha on online Vol 2 -> HTTP 409 CROSS_VOLUME_DUPLICATE_CREATOR!
    await writeJpeg(env.dirs.VOL2_ROOT, 'creatoralpha/Work99/99.jpg', tinyJpegB);
    const conflictRes = await requestTestApp(env.app, 'POST', '/api/admin/rescan', {
      'x-foldergram-intent': '1',
      'content-type': 'application/json'
    }, {});
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body).toMatchObject({
      ok: false,
      code: 'CROSS_VOLUME_DUPLICATE_CREATOR'
    });
    expect(Array.isArray((conflictRes.body as { conflicts?: unknown[] }).conflicts)).toBe(true);
    expect(
      env.conn.prepare("SELECT COUNT(*) AS cnt FROM folders WHERE volume_id = 2 AND LOWER(folder_path) LIKE 'creatoralpha%'").get()
    ).toEqual({ cnt: 0 });
    expect(
      env.conn.prepare("SELECT COUNT(*) AS cnt FROM images WHERE is_deleted = 0 AND relative_path = 'CreatorAlpha/Work01/01.jpg'").get()
    ).toEqual({ cnt: 1 });

    // Remove the duplicate from Vol 2
    await fs.rm(path.join(env.dirs.VOL2_ROOT, 'creatoralpha'), { recursive: true, force: true });

    // Scenario C: unplug Vol 2 (CreatorBeta owner), then place CreatorBeta on online Vol 1!
    const vol2Offline = path.join(root, 'vol-2-offline-mv05');
    await fs.rename(env.dirs.VOL2_ROOT, vol2Offline);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorBeta/Work02/02.jpg', tinyJpegA);

    const offlineOwnerScan = await env.scannerService.scanAll('manual');
    expect(offlineOwnerScan?.status).toBe('completed');
    expect(offlineOwnerScan?.volumeSummaries?.find((v) => v.volumeId === 2)?.status).toBe('skipped_offline_preserved');
    expect(
      offlineOwnerScan?.rebindCandidates?.some(
        (entry) => entry.kind === 'REBIND_CANDIDATE_SOURCE_OFFLINE' && entry.ownerVolumeId === 2
      )
    ).toBe(true);
    // Zero duplicates created on Vol 1 AND Vol 2's CreatorBeta preserved untouched!
    expect(
      env.conn.prepare("SELECT COUNT(*) AS cnt FROM folders WHERE volume_id = 1 AND LOWER(folder_path) LIKE 'creatorbeta%'").get()
    ).toEqual({ cnt: 0 });
    expect(
      env.conn.prepare("SELECT COUNT(*) AS cnt FROM images WHERE is_deleted = 0 AND relative_path = 'CreatorBeta/Work01/01.jpg'").get()
    ).toEqual({ cnt: 1 });
    expect(
      env.conn.prepare('SELECT COUNT(*) AS cnt FROM folder_scan_state WHERE volume_id = 2').get()
    ).toEqual({ cnt: 1 });

    // While enabled Vol 2 is offline (and library has no retained catalog works blocking reset),
    // POST /api/admin/rebuild-index MUST fail closed with HTTP 503 REBUILD_REQUIRES_ALL_ENABLED_VOLUMES_ONLINE!
    const rebuildIndexRes = await requestTestApp(env.app, 'POST', '/api/admin/rebuild-index', {
      'x-foldergram-intent': '1'
    });
    expect(rebuildIndexRes.status).toBe(503);
    expect(rebuildIndexRes.body).toMatchObject({ code: 'REBUILD_REQUIRES_ALL_ENABLED_VOLUMES_ONLINE' });
  });

  it('MV-06: protects manual cross-volume moves (REBIND_CANDIDATE_CONFIRMED_ABSENT), enforces Scenario 5 dynamic R4=1 when any volume is non-online, isolates move candidates per volume, and satisfies scan-utils & managed-creator-deletion invariants', async () => {
    const env = await initTwoVolumeEnv();

    // CreatorSmall intentionally has ONLY 2 works (< default R4 threshold 5) to prove Scenario 5 tightening!
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorSmall/Work01/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorSmall/Work02/02.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorMove/WorkA/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorStay/WorkS1/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorStay/WorkS2/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorStay/WorkS3/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorStay/WorkS4/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorStay/WorkS5/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorStay/WorkS6/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorStay/WorkS7/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorStay/WorkS8/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorV2/WorkB/01.jpg', tinyJpegB);

    const initialScan = await env.scannerService.scanAll('initial');
    expect(initialScan?.status).toBe('completed');

    // Part A: Scenario B — manually move CreatorMove from Vol 1 to Vol 2 while both are online
    await fs.rename(path.join(env.dirs.GALLERY_ROOT, 'CreatorMove'), path.join(env.dirs.VOL2_ROOT, 'CreatorMove'));

    const moveScan = await env.scannerService.scanAll('manual');
    expect(moveScan?.status).toBe('completed');
    expect(
      moveScan?.rebindCandidates?.some(
        (entry) =>
          entry.kind === 'REBIND_CANDIDATE_CONFIRMED_ABSENT'
          && entry.ownerVolumeId === 1
          && entry.targetVolumeIds.includes(2)
      )
    ).toBe(true);
    // Vol 1 CreatorMove MUST NOT be soft-deleted AND Vol 2 MUST NOT create a duplicate folder!
    expect(
      env.conn.prepare("SELECT COUNT(*) AS cnt FROM images WHERE is_deleted = 0 AND relative_path = 'CreatorMove/WorkA/01.jpg'").get()
    ).toEqual({ cnt: 1 });
    expect(
      env.conn.prepare("SELECT COUNT(*) AS cnt FROM folders WHERE volume_id = 2 AND folder_path LIKE 'CreatorMove%'").get()
    ).toEqual({ cnt: 0 });

    // Move CreatorMove back to Vol 1 so Scenario 5 tests CreatorSmall cleanly
    await fs.rename(path.join(env.dirs.VOL2_ROOT, 'CreatorMove'), path.join(env.dirs.GALLERY_ROOT, 'CreatorMove'));

    // Part B: Scenario 5 — move 2-work CreatorSmall (<5 works) to Vol 2, then UNPLUG Vol 2 before scanning!
    await fs.rename(path.join(env.dirs.GALLERY_ROOT, 'CreatorSmall'), path.join(env.dirs.VOL2_ROOT, 'CreatorSmall'));
    const vol2Offline = path.join(root, 'vol-2-offline-scenario5');
    await fs.rename(env.dirs.VOL2_ROOT, vol2Offline);

    const scenario5Scan = await env.scannerService.scanAll('manual');
    expect(scenario5Scan?.safetyGuard?.blocked).toBe(true);
    expect(scenario5Scan?.safetyGuard?.code).toBe('SINGLE_CREATOR_WIPED');
    expect(scenario5Scan?.safetyGuard?.message).toMatch(/offline\/blocked|safe rebind|reconnect/i);
    // CreatorSmall's 2 works MUST remain intact (is_deleted = 0), NOT silently soft-deleted!
    expect(
      env.conn.prepare("SELECT COUNT(*) AS cnt FROM images WHERE is_deleted = 0 AND relative_path LIKE 'CreatorSmall/%'").get()
    ).toEqual({ cnt: 2 });

    // Reconnect Vol 2 and restore CreatorSmall to Vol 1 for Part C checks
    await fs.rename(vol2Offline, env.dirs.VOL2_ROOT);
    await fs.rename(path.join(env.dirs.VOL2_ROOT, 'CreatorSmall'), path.join(env.dirs.GALLERY_ROOT, 'CreatorSmall'));

    // Part C1: listMoveCandidates with volumeId = 2 NEVER returns Vol 1 rows even with identical file_size/mtime/ext!
    const vol1Image = env.conn
      .prepare("SELECT file_size, mtime_ms, extension FROM images WHERE relative_path = 'CreatorMove/WorkA/01.jpg'")
      .get() as { file_size: number; mtime_ms: number; extension: string };
    expect(
      env.repositories.imageRepository.listMoveCandidates(vol1Image.file_size, vol1Image.mtime_ms, vol1Image.extension, 1).length
    ).toBeGreaterThan(0);
    expect(
      env.repositories.imageRepository.listMoveCandidates(vol1Image.file_size, vol1Image.mtime_ms, vol1Image.extension, 2)
    ).toEqual([]);

    // Part C2: scan-utils never forces rewrite/rescan when volume identity is unchanged & baseline verified (even if root/absolute path changed)
    expect(
      shouldSkipFolderBySignature({
        currentSignature: 'sig-1',
        storedSignature: 'sig-1',
        galleryRootChanged: true,
        volumeIdentityChanged: false,
        hasVerifiedVolumeBaseline: true,
        hasMatchingIndexedFiles: true,
        repairUnchangedDerivatives: false
      })
    ).toBe(true);
    expect(
      shouldRefreshUnchangedImage({
        absolutePathChanged: true,
        galleryRootChanged: true,
        volumeIdentityChanged: false,
        hasVerifiedVolumeBaseline: true,
        isDeleted: false
      })
    ).toBe(false);

    // Part C3: managed-creator-deletion schema inspection exempts all 4 new 000034 *_json columns even when populated
    const now = new Date().toISOString();
    const emptyCreatorId = Number(
      env.conn
        .prepare("INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at) VALUES ('EmptyCheckCreator', 'emptycheckcreator', 'manual', 'seed-empty', 0, ?, ?)")
        .run(now, now).lastInsertRowid
    );
    // Inject the creator's name into exempted 000034 infrastructure JSON columns and verify it NEVER causes a false blocker!
    env.conn
      .prepare('UPDATE scan_runs SET volume_summary_json = ? WHERE id = (SELECT MAX(id) FROM scan_runs)')
      .run(JSON.stringify({ volumes: [], rebindCandidates: [{ creatorName: 'EmptyCheckCreator', creatorId: emptyCreatorId }] }));
    const deletionPreview = env.inspectCreatorDeletion(env.conn, emptyCreatorId);
    expect(deletionPreview?.eligible).toBe(true);
    expect(deletionPreview?.blockers).toEqual([]);
  });

  it('MV-07: enforces Wave 5C cancel-only (discards current volume DeferredAbsencePlan), PR #17 synchronous pre-commit volume identity gate, and per-volume WatcherService unplug-storm lstat shield', async () => {
    const env = await initTwoVolumeEnv({
      NODE_ENV: 'development',
      GALLERY_WATCH_ENABLED: 'true'
    });

    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorA/Work01/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorA/Work02/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorB/Work01/01.jpg', tinyJpegB);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorB/Work02/01.jpg', tinyJpegB);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorB/Work03/01.jpg', tinyJpegB);

    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    // Part A: Wave 5C pure cancel semantics — pause action is rejected (only cancel exists)
    const pauseRes = await requestTestApp(env.app, 'POST', `/api/admin/scan-operations/${randomUUID()}/pause`, {
      'x-foldergram-intent': '1'
    });
    expect(pauseRes.status).toBeGreaterThanOrEqual(400);
    expect(pauseRes.status).toBeLessThan(500);

    // Delete 1 work in Vol 2, start scan, and cancel during Vol 2's discovery loop ->
    // 100% of Vol 2's DeferredAbsencePlan is discarded (Work03 stays is_deleted = 0)!
    await fs.rm(path.join(env.dirs.VOL2_ROOT, 'CreatorB/Work03'), { recursive: true, force: true });
    let cancelIssued = false;
    const origGetByVolume = env.repositories.folderScanStateRepository.getAllByVolume.bind(
      env.repositories.folderScanStateRepository
    );
    const scanStateSpy = vi
      .spyOn(env.repositories.folderScanStateRepository, 'getAllByVolume')
      .mockImplementation((volumeId: number) => {
        if (!cancelIssued && volumeId === 2) {
          const opId = env.scannerService.getProgress().operation?.id;
          if (opId) {
            cancelIssued = true;
            env.scannerService.controlOperation(opId, 'cancel');
          }
        }
        return origGetByVolume(volumeId);
      });

    const cancelledScan = await env.scannerService.scanAll('manual');
    scanStateSpy.mockRestore();
    expect(cancelIssued).toBe(true);
    expect(cancelledScan?.status).toBe('cancelled');
    expect(
      env.conn.prepare("SELECT is_deleted FROM images WHERE relative_path = 'CreatorB/Work03/01.jpg'").get()
    ).toEqual({ is_deleted: 0 });

    // Restore CreatorB/Work03 for Part B
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorB/Work03/01.jpg', tinyJpegB);

    // Part B: PR #17 synchronous zero-await verifyCommitVolumeIdentity catches hot-unplug right before absence commit!
    await fs.rm(path.join(env.dirs.VOL2_ROOT, 'CreatorB/Work03'), { recursive: true, force: true });
    const vol2HotUnplugBackup = path.join(root, 'vol-2-hot-unplug-pr17');
    let unpluggedBeforeCommit = false;
    const origRecordSummary = (env.scannerService as unknown as {
      verifyCommitVolumeIdentity?: (...args: unknown[]) => unknown;
    });
    // Trigger hot-unplug synchronously right when verifyCommitVolumeIdentity runs for Vol 2 (proving the sync check itself catches it!)
    const realVerify = origRecordSummary.verifyCommitVolumeIdentity!.bind(env.scannerService);
    const verifySpy = vi
      .spyOn(env.scannerService as unknown as { verifyCommitVolumeIdentity: (...args: unknown[]) => unknown }, 'verifyCommitVolumeIdentity')
      .mockImplementation((...args: unknown[]) => {
        const arg0 = args[0] as { volume?: { id?: number } } | null | undefined;
        if (!unpluggedBeforeCommit && arg0?.volume?.id === 2 && fsSync.existsSync(env.dirs.VOL2_ROOT)) {
          unpluggedBeforeCommit = true;
          fsSync.renameSync(env.dirs.VOL2_ROOT, vol2HotUnplugBackup);
        }
        return realVerify(...args);
      });

    const hotUnplugScan = await env.scannerService.scanAll('manual', { volumeId: 2 });
    verifySpy.mockRestore();
    expect(unpluggedBeforeCommit).toBe(true);
    expect(hotUnplugScan?.discoveryTrusted).toBe(false);
    expect(hotUnplugScan?.safetyGuard?.blocked).toBe(true);
    // Absence commit MUST be aborted cleanly — CreatorB/Work03 stays is_deleted = 0!
    expect(
      env.conn.prepare("SELECT is_deleted FROM images WHERE relative_path = 'CreatorB/Work03/01.jpg'").get()
    ).toEqual({ is_deleted: 0 });

    // Reconnect Vol 2 & restore Work03 for Part C (WatcherService)
    await fs.rename(vol2HotUnplugBackup, env.dirs.VOL2_ROOT);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorB/Work03/01.jpg', tinyJpegB);
    env.storageService.refreshAvailability();

    // Part C: Per-volume independent WatcherService + synchronous lstatSync unplug-storm shield
    const fakeWatchers = new Map<string, EventEmitter & { close: ReturnType<typeof vi.fn> }>();
    const watchSpy = vi.spyOn(chokidar, 'watch').mockImplementation(((watchPath: string) => {
      const emitter = Object.assign(new EventEmitter(), {
        close: vi.fn().mockResolvedValue(undefined)
      });
      fakeWatchers.set(path.resolve(watchPath), emitter);
      return emitter as unknown as ReturnType<typeof chokidar.watch>;
    }) as typeof chokidar.watch);
    const scanChangedSpy = vi.spyOn(env.scannerService, 'scanChangedPaths').mockResolvedValue(null);
    const scanAllSpy = vi.spyOn(env.scannerService, 'scanAll').mockResolvedValue(null);

    await env.watcherService.start();
    expect(env.watcherService.getWatchedVolumeIds()).toEqual([1, 2]);
    const vol2Watcher = fakeWatchers.get(path.resolve(env.dirs.VOL2_ROOT));
    expect(vol2Watcher).toBeDefined();

    // Simulate Vol 2 disk unplug followed by a 20-event unlink/unlinkDir storm!
    const vol2StormBackup = path.join(root, 'vol-2-unplug-storm');
    await fs.rename(env.dirs.VOL2_ROOT, vol2StormBackup);
    for (let i = 0; i < 15; i += 1) {
      vol2Watcher!.emit('all', 'unlink', path.join(env.dirs.VOL2_ROOT, 'CreatorB', 'Work01', `img-${i}.jpg`));
    }
    vol2Watcher!.emit('all', 'unlinkDir', path.join(env.dirs.VOL2_ROOT, 'CreatorB'));

    await new Promise((resolve) => setTimeout(resolve, 150));

    // Vol 2 watcher detached immediately, Vol 1 stays watched, ZERO scanner calls fired, Vol 2 state -> offline_preserved!
    expect(env.watcherService.getWatchedVolumeIds()).toEqual([1]);
    expect(vol2Watcher!.close).toHaveBeenCalled();
    expect(scanChangedSpy).not.toHaveBeenCalled();
    expect(scanAllSpy).not.toHaveBeenCalled();
    const probeAfterStorm = env.volumeRegistryService.probeSnapshot(env.conn, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: false,
      readOnlyProbe: true
    });
    expect(probeAfterStorm.volumes.find((entry) => entry.volume.id === 2)?.state).toBe('offline_preserved');

    watchSpy.mockRestore();
    scanChangedSpy.mockRestore();
    scanAllSpy.mockRestore();
    await env.watcherService.stop();
  });

  it('MV-08: verifies per-volume 2PC deletion (Work + legacy Post), offline restart deferral & reconnect prioritized recovery, work_removal_paths/isRemovedPath, media-trash 503, local-source-reuse offline preservation, rebuild-index 503, rebuild-thumbnails preservation, single-volume rescan, and v2 identity CLI', async () => {
    const env = await initTwoVolumeEnv();

    // Seed Vol 1 + Vol 2 cataloged Works first
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorV1/WorkV1/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorV2/WorkKeep/01.jpg', tinyJpegB);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorV2/WorkDelete/01.jpg', tinyJpegB);

    const initialScan = await env.scannerService.scanAll('initial');
    expect(initialScan?.status).toBe('completed');

    // Catalog setup for CreatorV2 (WorkKeep + WorkDelete) on Vol 2
    const now = new Date().toISOString();
    const creatorV2Id = Number(
      env.conn
        .prepare("INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at) VALUES ('CreatorV2', 'creatorv2', 'manual', 'seed-cv2', 1, ?, ?)")
        .run(now, now).lastInsertRowid
    );
    const pipeline = new env.ArchiveCatalogPipelineService(env.conn);
    const catalogResult = await pipeline.refreshAfterGalleryScan({
      onlineVolumeIds: [1, 2],
      verifyGalleryRootIdentity: true
    });
    expect(catalogResult.local.creatorFolders).toBeGreaterThanOrEqual(2);

    // Attach WorkKeep and WorkDelete to canonical Works & Posts
    const localFolderV2 = env.conn
      .prepare("SELECT id, volume_id FROM archive_catalog_local_creator_folders WHERE volume_id = 2 AND relative_path = 'CreatorV2' AND is_active = 1")
      .get() as { id: number; volume_id: number };
    expect(localFolderV2.volume_id).toBe(2);

    const postKeep = env.conn
      .prepare("SELECT id FROM posts WHERE source_path = 'CreatorV2/WorkKeep' AND is_deleted = 0")
      .get() as { id: number };
    const postDelete = env.conn
      .prepare("SELECT id FROM posts WHERE source_path = 'CreatorV2/WorkDelete' AND is_deleted = 0")
      .get() as { id: number };
    const workKeepId = Number(
      env.conn
        .prepare("INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at) VALUES (?, 'WorkKeep', ?, ?)")
        .run(creatorV2Id, now, now).lastInsertRowid
    );
    const workDeleteId = Number(
      env.conn
        .prepare("INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at) VALUES (?, 'WorkDelete', ?, ?)")
        .run(creatorV2Id, now, now).lastInsertRowid
    );
    env.conn
      .prepare("UPDATE archive_catalog_local_works SET work_id = ?, post_id = ?, match_status = 'matched', identity_policy = 'manual' WHERE local_creator_folder_id = ? AND relative_path = 'WorkKeep'")
      .run(workKeepId, postKeep.id, localFolderV2.id);
    env.conn
      .prepare("UPDATE archive_catalog_local_works SET work_id = ?, post_id = ?, match_status = 'matched', identity_policy = 'manual' WHERE local_creator_folder_id = ? AND relative_path = 'WorkDelete'")
      .run(workDeleteId, postDelete.id, localFolderV2.id);

    // Subtest 8a: Vol 2 Work 2PC permanent deletion (trash -> permanent) uses Vol 2 quarantine & writes exact (volume_id=2, relative_path='CreatorV2/WorkDelete')
    const workRemoval = new env.WorkRemovalService(() => env.conn, env.permanentDeletionService);
    const trashPreview = await workRemoval.preview(workDeleteId, 'trash');
    const trashResult = await workRemoval.execute(workDeleteId, trashPreview.previewToken);
    expect(trashResult.state).toBe('completed');
    const permPreview = await workRemoval.preview(workDeleteId, 'permanent');
    const permResult = await workRemoval.execute(workDeleteId, permPreview.previewToken);
    expect(permResult.state).toBe('completed');

    const opRow = env.conn
      .prepare('SELECT volume_id, volume_uuid, state FROM removal_operations WHERE operation_id = ?')
      .get(permResult.operationId) as { volume_id: number; volume_uuid: string; state: string };
    expect(opRow).toEqual({ volume_id: 2, volume_uuid: env.vol2Uuid, state: 'completed' });

    const removalPathRow = env.conn
      .prepare('SELECT volume_id, relative_path, absolute_path FROM work_removal_paths WHERE work_id = ?')
      .get(workDeleteId) as { volume_id: number; relative_path: string; absolute_path: string };
    expect(removalPathRow.volume_id).toBe(2);
    expect(removalPathRow.relative_path).toBe('CreatorV2/WorkDelete');
    // Vol 1 quarantine MUST NOT have been created by a Vol 2 deletion!
    expect(fsSync.existsSync(path.join(env.dirs.GALLERY_ROOT, '.foldergram-delete-quarantine'))).toBe(false);

    // isRemovedPath MUST still recognize Vol 2's removed work after a simulated drive-letter change!
    const simulatedNewVol2Root = path.join(root, 'vol-2-rebound-drive');
    env.conn.prepare('UPDATE storage_volumes SET root_path = ? WHERE id = 2').run(simulatedNewVol2Root);
    expect(env.isRemovedPath(env.conn, path.join(simulatedNewVol2Root, 'CreatorV2', 'WorkDelete'))).toBe(true);
    env.conn
      .prepare('UPDATE storage_volumes SET root_path = ? WHERE id = 2')
      .run(env.normalizeVolumeRootPath(env.dirs.VOL2_ROOT));

    // Prepare an already-accepted automatic LocalSourceReuse fulfillment for WorkKeep on Vol 2
    const collectionId = Number(
      env.conn
        .prepare(
          `INSERT INTO archive_catalog_collections
             (creator_id, source, source_collection_id, title, is_active, observed_at, created_at, updated_at)
           VALUES (?, 'costuan', 'col-v2-1', 'CreatorV2 Collection', 1, ?, ?, ?)`
        )
        .run(creatorV2Id, now, now, now).lastInsertRowid
    );
    const localKeepRow = env.conn
      .prepare("SELECT id FROM archive_catalog_local_works WHERE local_creator_folder_id = ? AND relative_path = 'WorkKeep'")
      .get(localFolderV2.id) as { id: number };
    env.conn
      .prepare("UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?")
      .run(localKeepRow.id, workKeepId);
    env.conn
      .prepare(`UPDATE archive_catalog_local_works SET provenance_json = '{"acceptExistingVersion":true}' WHERE id = ?`)
      .run(localKeepRow.id);
    env.conn
      .prepare(
        `INSERT INTO archive_catalog_work_decisions
           (decision_key, kind, work_id, local_work_id, reason, payload_json, state, created_at)
         VALUES ('test:same_work:keep', 'same_work', ?, ?, 'test', '{}', 'active', ?)`
      )
      .run(workKeepId, localKeepRow.id, now);
    const reuseSvc = new env.LocalSourceReuseService(env.conn);
    const initialReuse = reuseSvc.evaluate(creatorV2Id, 'col-v2-1', [{ sourceOrder: 'NO.001', label: 'WorkKeep' }]);
    expect(initialReuse[0]?.status).toBe('reuse');
    const sourceWorkId = Number(
      env.conn
        .prepare(
          `INSERT INTO archive_catalog_source_works
             (work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, is_active, first_seen_at, last_seen_at)
           VALUES (?, ?, 'costuan', 'NO.001', 1, 'NO.001', 'WorkKeep', 1, ?, ?)`
        )
        .run(workKeepId, collectionId, now, now).lastInsertRowid
    );
    reuseSvc.accept(sourceWorkId, initialReuse[0]!);
    expect(
      env.conn.prepare("SELECT state FROM archive_catalog_local_fulfillments WHERE source_work_id = ?").get(sourceWorkId)
    ).toEqual({ state: 'active' });

    // Subtest 8b: Seed uncataloged standalone Posts on Vol 1 & Vol 2, then test Vol 2 legacy single-Post interrupted 2PC
    // -> unplug Vol 2 -> startup deferral -> Vol 1 independent delete -> 5-layer GC -> replug -> prioritized recovery
    await writeJpeg(env.dirs.GALLERY_ROOT, 'SoloV1/WorkSoloV1/solo-v1.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'SoloV2/WorkSoloV2/solo-v2.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('manual'))?.status).toBe('completed');

    const soloV2Post = env.conn
      .prepare(
        `SELECT pi.post_id AS id
         FROM post_items pi
         JOIN images i ON i.id = pi.image_id
         WHERE i.relative_path = 'SoloV2/WorkSoloV2/solo-v2.jpg' AND i.is_deleted = 0
         LIMIT 1`
      )
      .get() as { id: number };
    const soloV2Image = env.conn
      .prepare("SELECT id, thumbnail_path, preview_path FROM images WHERE relative_path = 'SoloV2/WorkSoloV2/solo-v2.jpg'")
      .get() as { id: number; thumbnail_path: string; preview_path: string };
    const soloV1Post = env.conn
      .prepare(
        `SELECT pi.post_id AS id
         FROM post_items pi
         JOIN images i ON i.id = pi.image_id
         WHERE i.relative_path = 'SoloV1/WorkSoloV1/solo-v1.jpg' AND i.is_deleted = 0
         LIMIT 1`
      )
      .get() as { id: number };
    const workKeepImage = env.conn
      .prepare("SELECT id, thumbnail_path FROM images WHERE relative_path = 'CreatorV2/WorkKeep/01.jpg'")
      .get() as { id: number; thumbnail_path: string };

    let interruptedPostOpId = '';
    const crashingDeletionService = new env.PermanentDeletionService({
      afterQuarantine: (journal) => {
        interruptedPostOpId = journal.operationId;
        throw new env.SimulatedDeletionInterruptionError('Simulated crash after Vol 2 single-post quarantine');
      }
    });
    await expect(crashingDeletionService.deletePost(soloV2Post.id)).rejects.toThrow(/Simulated crash/);
    expect(interruptedPostOpId).not.toBe('');

    // Verify legacy single-Post persisted in removal_operations with kind='post', volume_id=2, and snapshot.files!
    const postOpRow = env.conn
      .prepare("SELECT kind, volume_id, state, payload_json FROM removal_operations WHERE operation_id = ?")
      .get(interruptedPostOpId) as { kind: string; volume_id: number; state: string; payload_json: string };
    expect(postOpRow.kind).toBe('post');
    expect(postOpRow.volume_id).toBe(2);
    expect(postOpRow.state).toBe('executing');
    expect(JSON.parse(postOpRow.payload_json).snapshot.files.length).toBeGreaterThan(0);
    // Quarantine file sits on Vol 2 (NOT Vol 1)
    expect(fsSync.existsSync(path.join(env.dirs.VOL2_ROOT, '.foldergram-delete-quarantine', 'journals', `${interruptedPostOpId}.json`))).toBe(true);

    // Unplug Vol 2!
    const vol2Offline = path.join(root, 'vol-2-offline-mv08');
    await fs.rename(env.dirs.VOL2_ROOT, vol2Offline);
    env.storageService.refreshAvailability();

    // 1) Startup recovery skips offline Vol 2 untouched & records deferredOfflineVolumes
    await expect(env.permanentDeletionService.recoverPendingDeletions()).resolves.toBeUndefined();
    expect(env.permanentDeletionService.getRecoveryStatus().deferredOfflineVolumes.some((v) => v.volumeId === 2)).toBe(true);
    expect(
      env.conn.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(interruptedPostOpId)
    ).toEqual({ state: 'executing' });

    // 2) Vol 1 independent permanent deletion still succeeds while Vol 2 is offline!
    const deletedV1 = await env.permanentDeletionService.deletePost(soloV1Post.id);
    expect(deletedV1?.id).toBe(soloV1Post.id);
    expect(fsSync.existsSync(path.join(env.dirs.GALLERY_ROOT, 'SoloV1', 'WorkSoloV1', 'solo-v1.jpg'))).toBe(false);

    // 3) 5-layer GC preserves Vol 2 cached derivatives (WorkKeep live thumbnail AND SoloV2 quarantined thumbnail!)
    await env.derivativeMigrationService.cleanupStaleDerivatives();
    expect(fsSync.existsSync(path.join(env.appConfig.thumbnailsDir, workKeepImage.thumbnail_path))).toBe(true);
    const soloQuarantineThumbDir = path.join(env.appConfig.thumbnailsDir, '.foldergram-delete-quarantine', 'files', interruptedPostOpId);
    expect(fsSync.existsSync(soloQuarantineThumbDir)).toBe(true);

    // 4) media-trash on offline Vol 2 returns HTTP 503 VOLUME_OFFLINE!
    const mediaTrashRes = await requestTestApp(
      env.app,
      'POST',
      `/api/posts/${postKeep.id}/media/${workKeepImage.id}/trash`,
      { 'x-foldergram-intent': '1', 'content-type': 'application/json' },
      { confirmLastMedia: true }
    );
    expect(mediaTrashRes.status).toBe(503);
    expect(mediaTrashRes.body).toMatchObject({ code: 'VOLUME_OFFLINE' });

    // 5) LocalSourceReuseService preserves already-accepted automatic fulfillment on offline Vol 2 (NEVER turns 'stale'!)
    const offlineReuse = reuseSvc.evaluate(creatorV2Id, 'col-v2-1', [{ sourceOrder: 'NO.001', label: 'WorkKeep' }]);
    expect(offlineReuse[0]).toMatchObject({ status: 'existing', satisfied: true });
    reuseSvc.accept(sourceWorkId, offlineReuse[0]!);
    expect(
      env.conn.prepare('SELECT state FROM archive_catalog_local_fulfillments WHERE source_work_id = ?').get(sourceWorkId)
    ).toEqual({ state: 'active' });

    // 6) With retained catalog/removal identities present, rebuildLibraryIndex still protects retained identities (400),
    //    while libraries without retained identities fail closed 503 REBUILD_REQUIRES_ALL_ENABLED_VOLUMES_ONLINE (verified in MV-05).
    await expect(env.scannerService.rebuildLibraryIndex('rebuild')).rejects.toMatchObject({
      status: 400,
      code: 'LIBRARY_REBUILD_RETAINED_IDENTITIES'
    });

    // 7) rebuild-thumbnails with Vol 2 offline runs on Vol 1 and preserves Vol 2 cached thumbnail!
    const rebuildThumbRes = await requestTestApp(env.app, 'POST', '/api/admin/rebuild-thumbnails', {
      'x-foldergram-intent': '1'
    });
    expect(rebuildThumbRes.status).toBe(200);
    expect(fsSync.existsSync(path.join(env.appConfig.thumbnailsDir, workKeepImage.thumbnail_path))).toBe(true);

    // 8) Replug Vol 2 -> single-volume rescan (`{ volumeId: 2 }`) runs prioritized Vol 2 2PC recovery BEFORE scanning!
    await fs.rename(vol2Offline, env.dirs.VOL2_ROOT);
    env.storageService.refreshAvailability();
    const rescanVol2Res = await requestTestApp(
      env.app,
      'POST',
      '/api/admin/rescan',
      { 'x-foldergram-intent': '1', 'content-type': 'application/json' },
      { volumeId: 2 }
    );
    expect(rescanVol2Res.status).toBe(200);
    const rescanBody = rescanVol2Res.body as {
      ok: boolean;
      lastScan: { volumeSummaries?: Array<{ volumeId: number; status: string }> };
    };
    expect(rescanBody.ok).toBe(true);
    expect(rescanBody.lastScan.volumeSummaries?.map((v) => v.volumeId)).toEqual([2]);

    // Interrupted Vol 2 single-Post deletion MUST be recovered (original AND thumbnail restored, state='failed', deferredOfflineVolumes cleared)!
    expect(fsSync.existsSync(path.join(env.dirs.VOL2_ROOT, 'SoloV2', 'WorkSoloV2', 'solo-v2.jpg'))).toBe(true);
    expect(fsSync.existsSync(path.join(env.appConfig.thumbnailsDir, soloV2Image.thumbnail_path))).toBe(true);
    expect(
      env.conn.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(interruptedPostOpId)
    ).toEqual({ state: 'failed' });
    expect(env.permanentDeletionService.getRecoveryStatus().deferredOfflineVolumes ?? []).toEqual([]);

    // 9) write-library-identity CLI `--volume vol-2` writes v2 anchor into Vol 2 root!
    const cliOutcome = env.runWriteLibraryIdentityCli(['--confirm-write-identity-file', '--volume', 'vol-2']);
    expect(cliOutcome.exitCode).toBe(0);
    expect(cliOutcome.output).toMatchObject({
      ok: true,
      written: true,
      version: 2,
      volumeUuid: env.vol2Uuid,
      volumeId: 2
    });
    const writtenAnchor = JSON.parse(
      await fs.readFile(path.join(env.dirs.VOL2_ROOT, env.LIBRARY_IDENTITY_FILE_NAME), 'utf8')
    ) as { version: number; volumeUuid: string; libraryId: string };
    expect(writtenAnchor.version).toBe(2);
    expect(writtenAnchor.volumeUuid).toBe(env.vol2Uuid);
  });
});
