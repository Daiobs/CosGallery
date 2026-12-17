import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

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

function expectNoHostPathLeak(payload: unknown, forbiddenRoot: string): void {
  const rawJson = JSON.stringify(payload);
  expect(rawJson).not.toContain(forbiddenRoot);
  const jsonEscaped = JSON.stringify(forbiddenRoot).slice(1, -1);
  expect(rawJson).not.toContain(jsonEscaped);
  const forwardSlashed = forbiddenRoot.replaceAll('\\', '/');
  expect(rawJson).not.toContain(forwardSlashed);
}

describe.sequential('Wave 6 PR #23 Independent Deep Review Remediation (C6-01 .. C6-11)', () => {
  let tempRoot = '';
  let root = '';
  const closers: Array<() => Promise<void> | void> = [];
  const adminHeaders = { 'x-foldergram-intent': '1' };

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-pr23-review-'));
    tinyJpegA = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 150, g: 70, b: 130 } }
    })
      .jpeg({ quality: 82 })
      .toBuffer();
    tinyJpegB = await sharp({
      create: { width: 48, height: 32, channels: 3, background: { r: 40, g: 120, b: 205 } }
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
    const { createApp } = await import('../src/app.js');
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const { LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js');
    const { ArchiveDownloadTaskService } = await import('../src/services/archive-download-task-service.js');
    const { creatorVolumeRebindService } = await import('../src/services/creator-volume-rebind-service.js');
    const {
      preflightVolumeRebind,
      commitVolumeRebind,
      VolumeRebindError
    } = await import('../src/services/volume-rebind-core.js');
    const {
      previewRelocation,
      applyRelocation,
      LibraryRelocationError
    } = await import('../src/services/library-relocation-service.js');
    const { LocalIngestSettingsService } = await import('../src/services/local-ingest-settings-service.js');
    const { StorageTopologyError } = await import('../src/services/storage-topology-validator.js');
    const {
      detectCrossVolumeCreatorConflicts,
      awaitCrossVolumeStatusRefreshForTest,
      invalidateCrossVolumeStatusCache
    } = await import('../src/services/cross-volume-conflict-service.js');
    const { maintenanceOperationLock } = await import('../src/services/maintenance-operation-lock.js');
    const { assertVolumeWritableForCommitSync, VolumeAvailabilityError } = await import('../src/services/volume-resolver.js');

    const db = databaseManager.connection;
    db.prepare('INSERT INTO app_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
      'local-admission.waiting-root.v1',
      dirs.WAITING_PRIMARY
    );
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
      ManagedCreatorService,
      LocalFolderAdmissionService,
      ArchiveDownloadTaskService,
      creatorVolumeRebindService,
      preflightVolumeRebind,
      commitVolumeRebind,
      VolumeRebindError,
      previewRelocation,
      applyRelocation,
      LibraryRelocationError,
      LocalIngestSettingsService,
      StorageTopologyError,
      detectCrossVolumeCreatorConflicts,
      awaitCrossVolumeStatusRefreshForTest,
      invalidateCrossVolumeStatusCache,
      maintenanceOperationLock,
      assertVolumeWritableForCommitSync,
      VolumeAvailabilityError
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

  it('C6-01: blocks creator cross-volume rebind fail-closed when online source volume enumeration throws EACCES/EIO (positive + negative)', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'eager' });
    await writeJpeg(env.dirs.GALLERY_ROOT, 'AlphaCreator/Set01/a1.jpg', tinyJpegA);
    const vol2Id = await addSecondaryVolume(env);

    const scan = await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    expect(scan.lastScan?.status).toBe('completed');

    const creatorFolder = env.db
      .prepare("SELECT id FROM folders WHERE folder_path = 'AlphaCreator' AND role = 'normal'")
      .get() as { id: number };
    const post = env.db.prepare('SELECT id FROM posts LIMIT 1').get() as { id: number };
    env.db.prepare('INSERT INTO likes (post_id) VALUES (?)').run(post.id);

    // Duplicate AlphaCreator onto Vol 2 while Vol 1 STILL has the physical directory!
    await fs.cp(
      path.join(env.dirs.GALLERY_ROOT, 'AlphaCreator'),
      path.join(env.dirs.VOL2_ROOT, 'AlphaCreator'),
      { recursive: true }
    );

    const snapshotDb = () => ({
      folders: env.db.prepare('SELECT id, folder_path, volume_id FROM folders ORDER BY id ASC').all(),
      images: env.db.prepare('SELECT id, folder_id, relative_path, absolute_path FROM images ORDER BY id ASC').all(),
      likes: env.db.prepare('SELECT post_id FROM likes ORDER BY post_id ASC').all(),
      events: env.db.prepare('SELECT * FROM creator_volume_rebind_events ORDER BY id ASC').all()
    });
    const beforeState = snapshotDb();

    // Prime verified online probe, then inject EACCES/EIO ONLY when readdirSync reads Vol 1 root.
    const realReaddirSync = fsSync.readdirSync.bind(fsSync);
    const vol1Normalized = path.resolve(env.dirs.GALLERY_ROOT);
    for (const injectedCode of ['EACCES', 'EIO'] as const) {
      const spy = vi.spyOn(fsSync, 'readdirSync').mockImplementation(((target: fsSync.PathLike, opts?: unknown) => {
        if (path.resolve(String(target)) === vol1Normalized) {
          throw makeErrno(injectedCode, `${injectedCode}: simulated root enumeration failure`);
        }
        return realReaddirSync(target, opts as never);
      }) as typeof fsSync.readdirSync);

      const pre = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/preflight', adminHeaders, {
        creatorFolderId: creatorFolder.id,
        toVolumeId: vol2Id
      });
      expect(pre.status).toBe(200);
      expectNoHostPathLeak(pre.body, root);
      const preBody = pre.body as {
        canCommit: boolean;
        requiresSourceOfflineConfirmation: boolean;
        planDigest: string;
        blockers: Array<{ code: string }>;
      };
      expect(preBody.canCommit).toBe(false);
      expect(preBody.blockers.some((b) => b.code === 'SOURCE_DIRECTORY_UNREADABLE')).toBe(true);

      const commitAttempt = await requestTestApp(
        env.app,
        'POST',
        '/api/admin/storage/rebind-creator/commit',
        adminHeaders,
        {
          creatorFolderId: creatorFolder.id,
          toVolumeId: vol2Id,
          planDigest: preBody.planDigest,
          confirmSourceOffline: true
        }
      );
      expect(commitAttempt.status).toBe(409);
      expect((commitAttempt.body as { code: string }).code).toBe('CREATOR_REBIND_BLOCKED');
      expect(snapshotDb()).toEqual(beforeState);
      spy.mockRestore();
    }

    // Positive control: actually remove source directory on Vol 1 -> rebind now succeeds cleanly!
    await fs.rm(path.join(env.dirs.GALLERY_ROOT, 'AlphaCreator'), { recursive: true, force: true });
    const cleanPre = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/preflight', adminHeaders, {
      creatorFolderId: creatorFolder.id,
      toVolumeId: vol2Id
    });
    expect(cleanPre.status).toBe(200);
    const cleanPreBody = cleanPre.body as { canCommit: boolean; planDigest: string };
    expect(cleanPreBody.canCommit).toBe(true);

    const cleanCommit = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/commit', adminHeaders, {
      creatorFolderId: creatorFolder.id,
      toVolumeId: vol2Id,
      planDigest: cleanPreBody.planDigest
    });
    expect(cleanCommit.status).toBe(200);
    expect((cleanCommit.body as { ok: boolean; toVolumeId: number }).toVolumeId).toBe(vol2Id);
  });

  it('C6-02: runs post-commit targeted scanCosCreators (stories + carousel + mtime drift) and honestly reports post-commit scan failures', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'lazy' });
    await writeJpeg(env.dirs.GALLERY_ROOT, 'StoryCreator/Set01/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'StoryCreator/Set01/02.jpg', tinyJpegB);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'StoryCreator/stories/s1.jpg', tinyJpegA);
    const vol2Id = await addSecondaryVolume(env);

    const initialScan = await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    expect(initialScan.lastScan?.status).toBe('completed');

    const creatorFolder = env.db
      .prepare("SELECT id FROM folders WHERE folder_path = 'StoryCreator' AND role = 'normal'")
      .get() as { id: number };
    const beforeImages = env.db
      .prepare('SELECT id, relative_path, mtime_ms, thumbnail_path FROM images ORDER BY id ASC')
      .all() as Array<{ id: number; relative_path: string; mtime_ms: number; thumbnail_path: string }>;
    expect(beforeImages.length).toBeGreaterThanOrEqual(3);

    // Prime one lazy thumbnail before rebind so a .ver stamp exists on disk
    const firstThumbBefore = await requestTestApp(env.app, 'GET', `/thumbnails/${beforeImages[0]!.thumbnail_path}`);
    expect(firstThumbBefore.status).toBe(200);

    // Move StoryCreator to Vol 2 and deliberately shift mtime by +6s on all moved files (#6=B)
    await fs.cp(
      path.join(env.dirs.GALLERY_ROOT, 'StoryCreator'),
      path.join(env.dirs.VOL2_ROOT, 'StoryCreator'),
      { recursive: true }
    );
    await fs.rm(path.join(env.dirs.GALLERY_ROOT, 'StoryCreator'), { recursive: true, force: true });
    for (const img of beforeImages) {
      const movedFile = path.join(env.dirs.VOL2_ROOT, ...img.relative_path.split('/'));
      const futureSec = (Date.now() + 6_000) / 1000;
      await fs.utimes(movedFile, futureSec, futureSec);
    }

    const pre = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/preflight', adminHeaders, {
      creatorFolderId: creatorFolder.id,
      toVolumeId: vol2Id
    });
    expect(pre.status).toBe(200);
    const preBody = pre.body as {
      canCommit: boolean;
      planDigest: string;
      summary: { mtimeDriftCount: number; mtimePreserved: boolean };
    };
    expect(preBody.canCommit).toBe(true);
    expect(preBody.summary.mtimeDriftCount).toBeGreaterThan(0);
    expect(preBody.summary.mtimePreserved).toBe(false);

    // Commit rebind WITHOUT calling any manual scan!
    const commitRes = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/commit', adminHeaders, {
      creatorFolderId: creatorFolder.id,
      toVolumeId: vol2Id,
      planDigest: preBody.planDigest
    });
    expect(commitRes.status).toBe(200);
    expectNoHostPathLeak(commitRes.body, root);
    const commitBody = commitRes.body as {
      ok: boolean;
      verificationScan: {
        triggered: boolean;
        status: string;
        scanRunId: number | null;
        discoveryTrusted: boolean | null;
        message: string | null;
      };
    };
    expect(commitBody.verificationScan.triggered).toBe(true);
    expect(commitBody.verificationScan.status).toBe('completed');
    expect(commitBody.verificationScan.scanRunId).toBeGreaterThan(0);
    expect(commitBody.verificationScan.discoveryTrusted).toBe(true);

    // Verify scan_runs recorded the targeted post-commit scan and folder_scan_state converged on Vol 2
    const scanRun = env.db
      .prepare('SELECT id, status, volume_id, scanned_files FROM scan_runs WHERE id = ?')
      .get(commitBody.verificationScan.scanRunId) as {
      id: number;
      status: string;
      volume_id: number | null;
      scanned_files: number;
    } | undefined;
    expect(scanRun).toMatchObject({ status: 'completed', volume_id: vol2Id });
    expect(scanRun!.scanned_files).toBeGreaterThanOrEqual(3);

    const vol2ScanStateCount = Number(
      (
        env.db
          .prepare('SELECT COUNT(*) AS cnt FROM folder_scan_state WHERE volume_id = ?')
          .get(vol2Id) as { cnt: number }
      ).cnt
    );
    expect(vol2ScanStateCount).toBeGreaterThan(0);

    // Verify images.id preserved AND mtime_ms updated honestly by verification scan, and lazy thumbnail still serves 200
    const afterImages = env.db
      .prepare('SELECT id, relative_path, mtime_ms, thumbnail_path FROM images ORDER BY id ASC')
      .all() as Array<{ id: number; relative_path: string; mtime_ms: number; thumbnail_path: string }>;
    expect(afterImages.map((i) => i.id)).toEqual(beforeImages.map((i) => i.id));
    expect(afterImages[0]!.mtime_ms).not.toBe(beforeImages[0]!.mtime_ms);
    const thumbAfter = await requestTestApp(env.app, 'GET', `/thumbnails/${afterImages[0]!.thumbnail_path}`);
    expect(thumbAfter.status).toBe(200);

    // Negative / honest post-commit failure reporting: move back to Vol 1, inject failure in scanCosCreators
    await fs.cp(
      path.join(env.dirs.VOL2_ROOT, 'StoryCreator'),
      path.join(env.dirs.GALLERY_ROOT, 'StoryCreator'),
      { recursive: true }
    );
    await fs.rm(path.join(env.dirs.VOL2_ROOT, 'StoryCreator'), { recursive: true, force: true });
    const preBack = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/preflight', adminHeaders, {
      creatorFolderId: creatorFolder.id,
      toVolumeId: 1
    });
    expect((preBack.body as { canCommit: boolean }).canCommit).toBe(true);

    const scanSpy = vi
      .spyOn(env.scannerService, 'scanCosCreators')
      .mockRejectedValueOnce(new Error(`Injected post-commit scan failure at ${env.dirs.GALLERY_ROOT}`));
    const commitBack = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/commit', adminHeaders, {
      creatorFolderId: creatorFolder.id,
      toVolumeId: 1,
      planDigest: (preBack.body as { planDigest: string }).planDigest
    });
    scanSpy.mockRestore();

    expect(commitBack.status).toBe(200);
    expectNoHostPathLeak(commitBack.body, root);
    const backBody = commitBack.body as {
      ok: boolean;
      verificationScan: { triggered: boolean; status: string; discoveryTrusted: boolean | null; message: string | null };
      warnings: string[];
    };
    expect(backBody.ok).toBe(true);
    expect(backBody.verificationScan.triggered).toBe(true);
    expect(backBody.verificationScan.status).toBe('failed');
    expect(backBody.verificationScan.discoveryTrusted).toBe(false);
    expect(backBody.warnings.some((w) => w.includes('后置定向验证扫描'))).toBe(true);
  });

  it('C6-03: enforces shared drain barrier so PATCH isEnabled=false / read_only_archive blocks paused in-flight Admission & Ingest before fs.rename and drains active commits', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'eager' });
    const vol2Id = await addSecondaryVolume(env, {
      waitingRootPath: env.dirs.WAITING_VOL2,
      processingRootPath: env.dirs.PROCESSING_VOL2
    });

    const creatorId = new env.ManagedCreatorService(env.db, env.dirs.GALLERY_ROOT).create({
      name: 'BarrierCreator',
      rating: 'R15',
      preference: 'liked'
    }).id;

    // Seed waiting folder on Vol 2 staging
    await writeJpeg(env.dirs.WAITING_VOL2, 'WorkBarrier/01.jpg', tinyJpegA);
    const admission = new env.LocalFolderAdmissionService(env.db, env.dirs.GALLERY_ROOT);
    const preview = await admission.preview({
      creatorId,
      inputRoot: env.dirs.WAITING_VOL2,
      targetVolumeId: vol2Id,
      directories: ['WorkBarrier']
    });
    const confirmedPlan = {
      ...preview,
      confirmed: true as const,
      items: preview.items.map((item) => ({ ...item, reason: 'C6-03 test' }))
    };

    // Interleaving test A: Pause Admission AFTER initial validate() and BEFORE move_intent fs.rename;
    // fire PATCH isEnabled=false, assert PATCH returns 200 first, then release Admission -> MUST abort BEFORE fs.rename!
    let releasePause!: () => void;
    let reachedPause!: () => void;
    const pauseGate = new Promise<void>((resolve) => {
      releasePause = resolve;
    });
    const pausedReady = new Promise<void>((resolve) => {
      reachedPause = resolve;
    });
    const origRename = fs.rename.bind(fs);
    const origStat = fs.stat.bind(fs);
    let interceptedOnce = false;
    const sourceTarget = path.join(env.dirs.WAITING_VOL2, 'WorkBarrier');
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation((async (p: fsSync.PathLike, opts?: unknown) => {
      if (!interceptedOnce && path.resolve(String(p)) === path.resolve(sourceTarget)) {
        interceptedOnce = true;
        reachedPause();
        await pauseGate;
      }
      return origStat(p, opts as never);
    }) as typeof fs.stat);

    const renameCalls: Array<[string, string]> = [];
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation((async (from: fsSync.PathLike, to: fsSync.PathLike) => {
      renameCalls.push([String(from), String(to)]);
      return origRename(from, to);
    }) as typeof fs.rename);

    const order: string[] = [];
    const admissionPromise = admission
      .apply(confirmedPlan)
      .then(() => {
        order.push('admission-succeeded');
        return { ok: true as const };
      })
      .catch((error: unknown) => {
        order.push('admission-failed');
        return { ok: false as const, error };
      });

    await pausedReady;
    const patchRes = await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      isEnabled: false
    });
    order.push(`patch-${patchRes.status}`);
    expect(patchRes.status).toBe(200);

    releasePause();
    const admissionOutcome = await admissionPromise;
    statSpy.mockRestore();
    renameSpy.mockRestore();

    expect(order).toEqual(['patch-200', 'admission-failed']);
    expect(admissionOutcome.ok).toBe(false);
    expect(renameCalls).toHaveLength(0);
    // Source still intact in staging, target NOT created on Vol 2!
    await expect(fs.access(sourceTarget)).resolves.toBeUndefined();
    await expect(fs.access(path.join(env.dirs.VOL2_ROOT, 'BarrierCreator', 'WorkBarrier'))).rejects.toThrow();

    // Interleaving test A2: Pause Admission before fs.rename and switch Vol 2 to read_only_archive -> MUST also abort before fs.rename!
    await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      isEnabled: true,
      accessMode: 'read_write'
    });
    let releaseRoPause!: () => void;
    let reachedRoPause!: () => void;
    const roPauseGate = new Promise<void>((resolve) => {
      releaseRoPause = resolve;
    });
    const roPausedReady = new Promise<void>((resolve) => {
      reachedRoPause = resolve;
    });
    let interceptedRo = false;
    const origLstat = fs.lstat.bind(fs);
    const roStatSpy = vi.spyOn(fs, 'lstat').mockImplementation((async (p: fsSync.PathLike, opts?: unknown) => {
      if (!interceptedRo && path.resolve(String(p)) === path.resolve(sourceTarget)) {
        interceptedRo = true;
        reachedRoPause();
        await roPauseGate;
      }
      return origLstat(p, opts as never);
    }) as typeof fs.lstat);
    const roRenameCalls: Array<[string, string]> = [];
    const roRenameSpy = vi.spyOn(fs, 'rename').mockImplementation((async (from: fsSync.PathLike, to: fsSync.PathLike) => {
      roRenameCalls.push([String(from), String(to)]);
      return origRename(from, to);
    }) as typeof fs.rename);

    const roAdmissionPromise = admission
      .apply(confirmedPlan)
      .then(() => ({ ok: true as const }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    await roPausedReady;
    const roPatchRes = await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      accessMode: 'read_only_archive'
    });
    expect(roPatchRes.status).toBe(200);
    releaseRoPause();
    const roOutcome = await roAdmissionPromise;
    roStatSpy.mockRestore();
    roRenameSpy.mockRestore();
    expect(roOutcome.ok).toBe(false);
    expect(roRenameCalls).toHaveLength(0);
    await expect(fs.access(sourceTarget)).resolves.toBeUndefined();
    await expect(fs.access(path.join(env.dirs.VOL2_ROOT, 'BarrierCreator', 'WorkBarrier'))).rejects.toThrow();

    // Direct synchronous pre-commit barrier verification for read_only_archive as well
    expect(() =>
      env.assertVolumeWritableForCommitSync(env.db, vol2Id, { expectedLiveRoot: env.dirs.VOL2_ROOT })
    ).toThrowError(env.VolumeAvailabilityError);

    // Interleaving test B (drain ordering): While an active commit holds maintenanceOperationLock,
    // PATCH isEnabled=false MUST wait until the active commit releases the lock!
    let releaseActiveCommit!: () => void;
    let activeCommitEntered!: () => void;
    const activeCommitGate = new Promise<void>((resolve) => {
      releaseActiveCommit = resolve;
    });
    const activeCommitReady = new Promise<void>((resolve) => {
      activeCommitEntered = resolve;
    });
    const drainOrder: string[] = [];
    const activeCommitPromise = env.maintenanceOperationLock.runExclusive(async () => {
      activeCommitEntered();
      await activeCommitGate;
      drainOrder.push('active-commit-finished');
    });
    await activeCommitReady;
    const disableWhileActive = requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      isEnabled: false
    }).then((res) => {
      drainOrder.push(`patch-returned-${res.status}`);
      return res;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(drainOrder).toEqual([]);
    releaseActiveCommit();
    await activeCommitPromise;
    const disableRes = await disableWhileActive;
    expect(disableRes.status).toBe(200);
    expect(drainOrder).toEqual(['active-commit-finished', 'patch-returned-200']);

    // Positive recovery: re-enable Vol 2 as read_write -> EXACT same immutable plan resumes and completes!
    const resumeRes = await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      isEnabled: true,
      accessMode: 'read_write'
    });
    expect(resumeRes.status).toBe(200);
    const resumed = await admission.apply(confirmedPlan);
    expect(resumed.completed).toBe(true);
    await expect(fs.access(path.join(env.dirs.VOL2_ROOT, 'BarrierCreator', 'WorkBarrier', '01.jpg'))).resolves.toBeUndefined();
  }, 30_000);

  it('C6-04: treats delete-quarantine EACCES/EIO as fail-closed read_error (never empty) and protects unindexed legacy v1 journals', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'eager' });
    await writeJpeg(env.dirs.GALLERY_ROOT, 'QuarCreator/Set01/q1.jpg', tinyJpegA);
    const scan = await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    expect(scan.lastScan?.status).toBe('completed');
    await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/upgrade-identity', adminHeaders, {});

    // Relocate Vol 1 directory to vol-1-moved
    const vol1Moved = path.join(root, 'vol-1-moved');
    await fs.rename(env.dirs.GALLERY_ROOT, vol1Moved);
    env.volumeRegistryService.invalidateCache();

    // Seed a legacy v1 journal file with ZERO removal_operations rows in SQLite!
    const journalsDir = path.join(vol1Moved, '.foldergram-delete-quarantine', 'journals');
    await fs.mkdir(journalsDir, { recursive: true });
    const legacyJournalFile = path.join(journalsDir, 'legacy-v1-op.json');
    await fs.writeFile(legacyJournalFile, JSON.stringify({ version: 1, operationId: 'legacy-1', state: 'staging' }), 'utf8');
    expect(
      Number((env.db.prepare('SELECT COUNT(*) AS cnt FROM removal_operations').get() as { cnt: number }).cnt)
    ).toBe(0);

    // Negative 1: readable legacy v1 journal blocks rebind with DELETE_QUARANTINE_JOURNALS_PRESENT
    const blockedPresent = env.preflightVolumeRebind({ volumeId: 1, newRootPath: vol1Moved }, env.db);
    expect(blockedPresent.canCommit).toBe(false);
    expect(blockedPresent.blockers.some((b) => b.code === 'DELETE_QUARANTINE_JOURNALS_PRESENT')).toBe(true);

    // Negative 2: inject EACCES and EIO on readdirSync of journals/ -> MUST fail closed with DELETE_QUARANTINE_UNREADABLE
    const beforeRootRow = env.db.prepare('SELECT root_path FROM storage_volumes WHERE id = 1').get() as { root_path: string };
    const realReaddirSync = fsSync.readdirSync.bind(fsSync);
    for (const errCode of ['EACCES', 'EIO'] as const) {
      const spy = vi.spyOn(fsSync, 'readdirSync').mockImplementation(((target: fsSync.PathLike, opts?: unknown) => {
        if (path.resolve(String(target)) === path.resolve(journalsDir)) {
          throw makeErrno(errCode, `${errCode}: unreadable quarantine journals`);
        }
        return realReaddirSync(target, opts as never);
      }) as typeof fsSync.readdirSync);

      const unreadablePre = env.preflightVolumeRebind({ volumeId: 1, newRootPath: vol1Moved }, env.db);
      expect(unreadablePre.canCommit).toBe(false);
      expect(unreadablePre.blockers.some((b) => b.code === 'DELETE_QUARANTINE_UNREADABLE')).toBe(true);

      await expect(
        env.commitVolumeRebind({ volumeId: 1, newRootPath: vol1Moved, planDigest: unreadablePre.planDigest }, env.db)
      ).rejects.toBeInstanceOf(env.VolumeRebindError);
      expect(env.db.prepare('SELECT root_path FROM storage_volumes WHERE id = 1').get()).toEqual(beforeRootRow);
      spy.mockRestore();
    }

    // Legacy v1 journal file remains untouched and readable on disk
    await expect(fs.access(legacyJournalFile)).resolves.toBeUndefined();

    // Positive control: once legacy journal is recovered/removed, rebind succeeds cleanly!
    await fs.rm(path.join(vol1Moved, '.foldergram-delete-quarantine'), { recursive: true, force: true });
    const cleanPre = env.preflightVolumeRebind({ volumeId: 1, newRootPath: vol1Moved }, env.db);
    expect(cleanPre.canCommit).toBe(true);
    const committed = await env.commitVolumeRebind({ volumeId: 1, newRootPath: vol1Moved, planDigest: cleanPre.planDigest }, env.db);
    expect(committed.ok).toBe(true);
  });

  it('C6-05: Download Task claim() succeeds on online writable volume (positive control) and blocks disabled, read_only_archive, offline_preserved, and identity_mismatch_blocked across both auto-claim and seedTaskId', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'eager' });
    await writeJpeg(env.dirs.VOL2_ROOT, 'DlCreator/Set01/d1.jpg', tinyJpegA);
    const vol2Id = await addSecondaryVolume(env);
    await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });

    const nowIso = new Date().toISOString();
    const creatorId = new env.ManagedCreatorService(env.db, env.dirs.GALLERY_ROOT).create({
      name: 'DlCreator',
      rating: 'R15',
      preference: 'liked'
    }).id;
    env.db
      .prepare(
        `INSERT INTO archive_catalog_local_creator_folders
           (creator_id, root_path, relative_path, absolute_path, folder_name, match_status, match_method, is_active, volume_id, scanned_at, created_at, updated_at)
         VALUES (?, ?, 'DlCreator', ?, 'DlCreator', 'matched', 'manual', 1, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`
      )
      .run(creatorId, env.dirs.VOL2_ROOT, path.join(env.dirs.VOL2_ROOT, 'DlCreator'), vol2Id, nowIso, nowIso, nowIso);
    env.db
      .prepare(
        `UPDATE archive_catalog_local_creator_folders
         SET creator_id = ?, volume_id = ?, is_active = 1
         WHERE relative_path = 'DlCreator'`
      )
      .run(creatorId, vol2Id);

    const colId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_collections (creator_id, source, source_collection_id, title, observed_at, created_at, updated_at)
           VALUES (?, 'synthetic', 'c605-col', 'Col', ?, ?, ?)`
        )
        .run(creatorId, nowIso, nowIso, nowIso).lastInsertRowid
    );
    const workId = Number(
      env.db
        .prepare(`INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at) VALUES (?, 'Remote Work', ?, ?)`)
        .run(creatorId, nowIso, nowIso).lastInsertRowid
    );
    const srcWorkId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_source_works (work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
           VALUES (?, ?, 'synthetic', 'c605-sw', 1, 'Remote Work', 1, ?, ?)`
        )
        .run(workId, colId, nowIso, nowIso).lastInsertRowid
    );
    const taskId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_download_tasks (source_work_id, provider, target_root, target_relative_directory, target_filename, status, created_at, updated_at)
           VALUES (?, 'baidu', ?, 'DlCreator', '001.zip', 'pending', ?, ?)`
        )
        .run(srcWorkId, env.dirs.INBOX_PRIMARY, nowIso, nowIso).lastInsertRowid
    );
    env.db
      .prepare(
        `INSERT INTO archive_catalog_deliveries
           (collection_id, provider, delivery_key, delivery_type, status, source_folder_name, destination_path, first_seen_at, last_seen_at)
         VALUES (?, 'baidu', 'c605-del', 'owned-folder', 'saved', 'DlCreator', '/cos/DlCreator', ?, ?)`
      )
      .run(colId, nowIso, nowIso);

    const downloadService = new env.ArchiveDownloadTaskService(env.db);
    const resetPending = () => {
      env.db
        .prepare("UPDATE archive_catalog_download_tasks SET status = 'pending', claimed_by = NULL, claimed_at = NULL WHERE id = ?")
        .run(taskId);
    };
    const assertBlocked = () => {
      resetPending();
      expect(downloadService.claim({ workerId: 'w-auto', limit: 5 })).toHaveLength(0);
      expect(() => downloadService.claim({ workerId: 'w-seed', seedTaskId: taskId, limit: 5 })).toThrow(/不能领取下载任务/);
    };

    // Positive controls FIRST: online + writable MUST claim via both auto-claim and seedTaskId!
    const autoPos = downloadService.claim({ workerId: 'w-pos-auto', limit: 5 });
    expect(autoPos.map((t) => t.id)).toEqual([taskId]);
    resetPending();
    const seedPos = downloadService.claim({ workerId: 'w-pos-seed', seedTaskId: taskId, limit: 5 });
    expect(seedPos.map((t) => t.id)).toEqual([taskId]);

    // Negative 1: disabled (is_enabled = 0)
    await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, { isEnabled: false });
    assertBlocked();
    await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, { isEnabled: true });

    // Negative 2: read_only_archive
    await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, { accessMode: 'read_only_archive' });
    assertBlocked();
    await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, { accessMode: 'read_write' });

    // Negative 3: offline_preserved (unplug Vol 2)
    const unpluggedVol2 = path.join(root, 'vol-2-unplugged');
    await fs.rename(env.dirs.VOL2_ROOT, unpluggedVol2);
    env.volumeRegistryService.invalidateCache();
    assertBlocked();

    // Negative 4: identity_mismatch_blocked (wrong/foreign disk mounted at Vol 2 path)
    await fs.mkdir(env.dirs.VOL2_ROOT, { recursive: true });
    await fs.writeFile(
      path.join(env.dirs.VOL2_ROOT, '.cosgallery-library-identity.json'),
      JSON.stringify({
        version: 2,
        libraryId: 'foreign-library-id-00000000',
        volumeUuid: 'foreign-volume-uuid-00000000',
        createdAt: nowIso
      }),
      'utf8'
    );
    env.volumeRegistryService.invalidateCache();
    assertBlocked();
  });

  it('C6-06: createVolume compensates and deletes newly inserted row + restores default target when identity-file write fails, allowing clean retry', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'eager' });
    const beforeVolumes = env.db.prepare('SELECT id, is_default_ingest_target FROM storage_volumes ORDER BY id ASC').all();

    // Inject EACCES during identity file creation (writeLibraryIdentityFile opens exclusive temp file via fs.openSync)
    const realOpenSync = fsSync.openSync.bind(fsSync);
    const openSpy = vi.spyOn(fsSync, 'openSync').mockImplementation(((target: fsSync.PathLike, flags: fsSync.OpenMode, mode?: fsSync.Mode | null) => {
      if (String(target).includes('.cosgallery-library-identity.json')) {
        throw makeErrno('EACCES', 'EACCES: simulated read-only mount during identity write');
      }
      return realOpenSync(target, flags, mode as never);
    }) as typeof fsSync.openSync);

    const failedCreate = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes', adminHeaders, {
      displayName: 'Compensated Vol',
      rootPath: env.dirs.VOL2_ROOT,
      accessMode: 'read_write',
      isDefaultIngestTarget: true,
      writeIdentityFile: true
    });
    openSpy.mockRestore();

    expect(failedCreate.status).toBe(409);
    expect((failedCreate.body as { code: string }).code).toBe('IDENTITY_FILE_WRITE_FAILED');
    expectNoHostPathLeak(failedCreate.body, root);
    // Zero orphaned row left in storage_volumes AND primary volume default target restored!
    expect(env.db.prepare('SELECT id, is_default_ingest_target FROM storage_volumes ORDER BY id ASC').all()).toEqual(beforeVolumes);

    // Clean retry with the EXACT same path succeeds with 201 (no VOLUME_ROOT_CONFLICT!)
    const retryCreate = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes', adminHeaders, {
      displayName: 'Compensated Vol',
      rootPath: env.dirs.VOL2_ROOT,
      accessMode: 'read_write',
      isDefaultIngestTarget: true,
      writeIdentityFile: true
    });
    expect(retryCreate.status).toBe(201);
    expectNoHostPathLeak(retryCreate.body, root);
  });

  it('C6-07: GET /api/status performs zero synchronous fs.readdirSync calls, deduplicates slow async disk enumeration, and leaves formal Phase-0 scan uncached', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'eager' });
    await writeJpeg(env.dirs.GALLERY_ROOT, 'StatusCreator/Set01/s1.jpg', tinyJpegA);
    const vol2Id = await addSecondaryVolume(env);
    await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });

    // Create a cross-volume duplicate creator directory on Vol 2 so counts should become 1 after async refresh
    await writeJpeg(env.dirs.VOL2_ROOT, 'StatusCreator/Set01/s1.jpg', tinyJpegA);
    env.invalidateCrossVolumeStatusCache();

    // Spy on sync readdirSync AND inject a 180ms async delay into fs.promises.readdir for Vol 2
    const realReaddirSync = fsSync.readdirSync.bind(fsSync);
    let statusSyncReaddirCalls = 0;
    const syncSpy = vi.spyOn(fsSync, 'readdirSync').mockImplementation(((target: fsSync.PathLike, opts?: unknown) => {
      const resolved = path.resolve(String(target));
      if (resolved === path.resolve(env.dirs.GALLERY_ROOT) || resolved === path.resolve(env.dirs.VOL2_ROOT)) {
        statusSyncReaddirCalls += 1;
      }
      return realReaddirSync(target, opts as never);
    }) as typeof fsSync.readdirSync);

    const origAsyncReaddir = fs.readdir.bind(fs);
    let asyncVol2ReaddirCalls = 0;
    const SLOW_USB_DELAY_MS = 600;
    const asyncSpy = vi.spyOn(fs, 'readdir').mockImplementation((async (target: fsSync.PathLike, opts?: unknown) => {
      if (path.resolve(String(target)) === path.resolve(env.dirs.VOL2_ROOT)) {
        asyncVol2ReaddirCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, SLOW_USB_DELAY_MS));
      }
      return origAsyncReaddir(target, opts as never);
    }) as typeof fs.readdir);

    // Prime volume registry verified leases first so only /api/status behavior is measured
    env.volumeRegistryService.probeSnapshot(env.db, { fullIdentityPreflight: false, requireVerifiedIdentity: true, readOnlyProbe: true });
    statusSyncReaddirCalls = 0;

    // Measure 5 direct galleryService.getStatus() calls + 5 concurrent HTTP GET /api/status calls
    // under a 600ms slow Vol 2 root enumeration (would stall 6,000ms if synchronous & uncached!)
    const { galleryService } = await import('../src/services/gallery-service.js');
    const directStart = performance.now();
    for (let i = 0; i < 5; i += 1) {
      galleryService.getStatus();
    }
    const directBurstMs = performance.now() - directStart;
    expect(statusSyncReaddirCalls).toBe(0);
    expect(directBurstMs).toBeLessThan(SLOW_USB_DELAY_MS);
    expect(asyncVol2ReaddirCalls).toBe(1);

    const server = http.createServer(env.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const started = performance.now();
      const statusCodes = await Promise.all(
        Array.from({ length: 5 }, async () => (await fetch(`http://127.0.0.1:${port}/api/status`)).status)
      );
      const httpBurstMs = performance.now() - started;

      expect(statusCodes.every((code) => code === 200)).toBe(true);
      expect(statusSyncReaddirCalls).toBe(0);
      // 5 concurrent HTTP /api/status requests complete well below a single 600ms slow disk read
      // (and >10x below the 3,000ms–6,000ms synchronous worst-case) with zero sync readdirSync!
      expect(httpBurstMs).toBeLessThan(SLOW_USB_DELAY_MS);
      expect(asyncVol2ReaddirCalls).toBe(1);

      const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
      expect(healthRes.status).toBe(200);

      // Once background async refresh settles, subsequent /api/status reads real cached counts cleanly
      const refreshed = await env.awaitCrossVolumeStatusRefreshForTest();
      expect(refreshed?.crossVolumeConflictsCount).toBe(1);
      const afterRefresh = (await (await fetch(`http://127.0.0.1:${port}/api/status`)).json()) as {
        crossVolumeConflictsCount: number;
      };
      expect(afterRefresh.crossVolumeConflictsCount).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    syncSpy.mockRestore();
    asyncSpy.mockRestore();

    // Formal scan Phase-0 detection remains real-time uncached and fail-closed
    const snapshot = env.volumeRegistryService.probeSnapshot(env.db, { fullIdentityPreflight: false, requireVerifiedIdentity: true, readOnlyProbe: true });
    const phase0 = env.detectCrossVolumeCreatorConflicts({
      database: env.db,
      volumes: snapshot.volumes,
      excludedFolderRules: []
    });
    expect(phase0.duplicateConflicts.length).toBe(1);
    expect(vol2Id).toBeGreaterThan(1);
  });

  it('C6-08: keeps BEGIN IMMEDIATE free of 200-file sampling I/O and ROW_NUMBER scans while catching mid-commit TOCTOU disk swap', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'lazy' });
    await writeJpeg(env.dirs.GALLERY_ROOT, 'PerfCreator/Set01/seed.jpg', tinyJpegA);
    await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/upgrade-identity', adminHeaders, {});

    // Populate 600 synthetic image rows across 30 folders on Vol 1 (backed by real files on disk)
    const nowIso = new Date().toISOString();
    const seedFile = path.join(env.dirs.GALLERY_ROOT, 'PerfCreator', 'Set01', 'seed.jpg');
    const seedStat = await fs.stat(seedFile);
    const insertFolder = env.db.prepare(
      "INSERT INTO folders (folder_path, name, slug, role, volume_id, created_at, updated_at) VALUES (?, ?, ?, 'normal', 1, ?, ?)"
    );
    const insertImage = env.db.prepare(
      `INSERT INTO images
         (folder_id, filename, relative_path, absolute_path, extension, width, height, media_type, mime_type, checksum_or_fingerprint, file_size, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path, is_deleted, is_trashed, created_at, updated_at)
       VALUES (?, ?, ?, ?, '.jpg', 32, 32, 'image', 'image/jpeg', ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
    );
    env.db.exec('BEGIN IMMEDIATE');
    try {
      for (let f = 0; f < 30; f += 1) {
        const folderRel = `PerfCreator/SyntheticSet_${String(f).padStart(2, '0')}`;
        const folderSlug = `perf-creator-synthetic-set-${String(f).padStart(2, '0')}`;
        const folderId = Number(insertFolder.run(folderRel, `SyntheticSet_${f}`, folderSlug, nowIso, nowIso).lastInsertRowid);
        for (let j = 0; j < 20; j += 1) {
          const rel = `${folderRel}/img_${String(j).padStart(2, '0')}.jpg`;
          const mtime = Math.round(seedStat.mtimeMs);
          insertImage.run(
            folderId,
            `img_${j}.jpg`,
            rel,
            path.join(env.dirs.GALLERY_ROOT, ...rel.split('/')),
            `${rel}:${seedStat.size}:${mtime}`,
            seedStat.size,
            mtime,
            nowIso,
            mtime,
            `thumb-${f}-${j}.webp`,
            `prev-${f}-${j}.webp`,
            nowIso,
            nowIso
          );
        }
      }
      env.db.exec('COMMIT');
    } catch (error) {
      env.db.exec('ROLLBACK');
      throw error;
    }

    // Create actual files on disk for the relocated Vol 1 copy
    const vol1Moved = path.join(root, 'vol-1-perf-moved');
    await fs.rename(env.dirs.GALLERY_ROOT, vol1Moved);
    for (let f = 0; f < 30; f += 1) {
      const dir = path.join(vol1Moved, 'PerfCreator', `SyntheticSet_${String(f).padStart(2, '0')}`);
      await fs.mkdir(dir, { recursive: true });
      for (let j = 0; j < 20; j += 1) {
        await fs.writeFile(path.join(dir, `img_${String(j).padStart(2, '0')}.jpg`), tinyJpegA);
      }
    }
    env.volumeRegistryService.invalidateCache();

    const pre = env.preflightVolumeRebind({ volumeId: 1, newRootPath: vol1Moved }, env.db);
    expect(pre.canCommit).toBe(true);
    expect(pre.summary.checkedImageCount).toBe(200);

    // Instrument BEGIN IMMEDIATE..COMMIT window + slow lstatSync on sampled media files
    let inImmediateTx = false;
    let txStartMs = 0;
    let txHoldDurationMs = 0;
    let sampledMediaLstatsInsideTx = 0;
    let sampledMediaLstatsOutsideTx = 0;

    const origExec = env.db.exec.bind(env.db);
    const execSpy = vi.spyOn(env.db, 'exec').mockImplementation((sql: string) => {
      const upper = sql.trim().toUpperCase();
      if (upper === 'BEGIN IMMEDIATE') {
        inImmediateTx = true;
        txStartMs = performance.now();
      } else if (upper === 'COMMIT' || upper === 'ROLLBACK') {
        if (inImmediateTx) {
          txHoldDurationMs = performance.now() - txStartMs;
          inImmediateTx = false;
        }
      }
      return origExec(sql);
    });

    const origLstatSync = fsSync.lstatSync.bind(fsSync);
    const lstatSpy = vi.spyOn(fsSync, 'lstatSync').mockImplementation(((target: fsSync.PathLike, opts?: unknown) => {
      const targetStr = String(target);
      if (targetStr.endsWith('.jpg')) {
        if (inImmediateTx) {
          sampledMediaLstatsInsideTx += 1;
        } else {
          sampledMediaLstatsOutsideTx += 1;
          // Simulate slow USB disk I/O (1ms per sampled file => ~200ms outside TX)
          const busyUntil = performance.now() + 1;
          while (performance.now() < busyUntil) {
            // busy-wait to make timing strictly deterministic
          }
        }
      }
      return origLstatSync(target, opts as never);
    }) as typeof fsSync.lstatSync);

    const committed = await env.commitVolumeRebind(
      { volumeId: 1, newRootPath: vol1Moved, planDigest: pre.planDigest },
      env.db
    );
    execSpy.mockRestore();
    lstatSpy.mockRestore();

    expect(committed.ok).toBe(true);
    expect(committed.updatedCounts.images).toBe(0);
    // 200 sampled file lstats ran OUTSIDE BEGIN IMMEDIATE; ZERO ran inside BEGIN IMMEDIATE!
    expect(sampledMediaLstatsOutsideTx).toBe(200);
    expect(sampledMediaLstatsInsideTx).toBe(0);
    // Allow Windows CI VM COMMIT/fsync jitter while keeping a strict upper bound well below any I/O loop.
    const maxTxHoldMs = process.platform === 'win32' ? 350 : 200;
    expect(txHoldDurationMs).toBeLessThan(maxTxHoldMs);

    // Negative TOCTOU proof: swap anchor/disk right when BEGIN IMMEDIATE starts -> MUST fail closed with PLAN_DIGEST_MISMATCH!
    const vol1SecondMove = path.join(root, 'vol-1-toctou-target');
    await fs.rename(vol1Moved, vol1SecondMove);
    env.volumeRegistryService.invalidateCache();
    const pre2 = env.preflightVolumeRebind({ volumeId: 1, newRootPath: vol1SecondMove }, env.db);
    expect(pre2.canCommit).toBe(true);

    const origExec2 = env.db.exec.bind(env.db);
    let swapped = false;
    const swapSpy = vi.spyOn(env.db, 'exec').mockImplementation((sql: string) => {
      if (!swapped && sql.trim().toUpperCase() === 'BEGIN IMMEDIATE') {
        swapped = true;
        // Tamper anchor file right at the transaction boundary to simulate mid-commit TOCTOU disk swap
        fsSync.writeFileSync(
          path.join(vol1SecondMove, '.cosgallery-library-identity.json'),
          JSON.stringify({
            version: 2,
            libraryId: 'tampered-library-id',
            volumeUuid: 'tampered-volume-uuid',
            createdAt: nowIso
          }),
          'utf8'
        );
      }
      return origExec2(sql);
    });
    await expect(
      env.commitVolumeRebind({ volumeId: 1, newRootPath: vol1SecondMove, planDigest: pre2.planDigest }, env.db)
    ).rejects.toMatchObject({ code: 'PLAN_DIGEST_MISMATCH' });
    swapSpy.mockRestore();
    // Root path remained at vol1Moved (rolled back cleanly!)
    const vol1After = env.db.prepare('SELECT root_path FROM storage_volumes WHERE id = 1').get() as { root_path: string };
    expect(path.resolve(vol1After.root_path)).toBe(path.resolve(vol1Moved));
  });

  it('C6-09: legacy previewRelocation / applyRelocation rejects multi-volume libraries fail-closed with zero DB modifications', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'eager' });
    await writeJpeg(env.dirs.GALLERY_ROOT, 'LegacyGuardA/Set01/a.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'LegacyGuardB/Set01/b.jpg', tinyJpegB);
    await addSecondaryVolume(env);
    await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });

    const vol1Shifted = path.join(root, 'vol-1-legacy-attempt');
    await fs.cp(env.dirs.GALLERY_ROOT, vol1Shifted, { recursive: true });

    const beforeImages = env.db.prepare('SELECT id, absolute_path FROM images ORDER BY id ASC').all();
    const beforeVolumes = env.db.prepare('SELECT id, root_path FROM storage_volumes ORDER BY id ASC').all();

    const preview = env.previewRelocation(vol1Shifted, { database: env.db });
    expect(preview.canApply).toBe(false);
    expect(preview.blockers.some((b) => b.code === 'MULTI_VOLUME_RELOCATION_UNSUPPORTED')).toBe(true);

    expect(() =>
      env.applyRelocation(vol1Shifted, { database: env.db, planDigest: preview.planDigest })
    ).toThrowError(env.LibraryRelocationError);

    expect(env.db.prepare('SELECT id, absolute_path FROM images ORDER BY id ASC').all()).toEqual(beforeImages);
    expect(env.db.prepare('SELECT id, root_path FROM storage_volumes ORDER BY id ASC').all()).toEqual(beforeVolumes);
  });

  it('C6-10: LocalIngestSettingsService fails closed with STORAGE_TOPOLOGY_UNVERIFIABLE when storage_volumes query errors instead of falling back to single-volume mode', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'eager' });
    await addSecondaryVolume(env);

    const svc = new env.LocalIngestSettingsService(env.dirs.GALLERY_ROOT);
    const current = svc.get();

    // Positive control: attempting to place inboxRoot inside Vol 2 is blocked by V2 multi-volume topology
    expect(() =>
      svc.save({
        ...current,
        inboxRoot: path.join(env.dirs.VOL2_ROOT, 'nested-inbox')
      })
    ).toThrowError(env.StorageTopologyError);

    // Fault injection: simulate SQLite read error on storage_volumes query -> MUST fail closed (NOT silently return null!)
    const beforeSettings = env.db.prepare('SELECT key, value FROM app_settings ORDER BY key ASC').all();
    const origPrepare = env.db.prepare.bind(env.db);
    const prepareSpy = vi.spyOn(env.db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('FROM storage_volumes')) {
        throw new Error('SQLITE_IOERR: simulated storage_volumes read failure');
      }
      return origPrepare(sql);
    }) as typeof env.db.prepare);

    let thrown: unknown = null;
    try {
      svc.save({
        ...current,
        inboxRoot: path.join(env.dirs.VOL2_ROOT, 'nested-inbox')
      });
    } catch (error) {
      thrown = error;
    } finally {
      prepareSpy.mockRestore();
    }

    expect(thrown).toBeInstanceOf(env.StorageTopologyError);
    expect((thrown as InstanceType<typeof env.StorageTopologyError>).issues.some((i) => i.code === 'STORAGE_TOPOLOGY_UNVERIFIABLE')).toBe(true);
    expect(env.db.prepare('SELECT key, value FROM app_settings ORDER BY key ASC').all()).toEqual(beforeSettings);

    // Fake-repository isolation preserved: unit tests with in-memory fake repo never touch real SQLite
    const memStore = new Map<string, string>();
    const fakeRepo = {
      get: (key: string) => memStore.get(key) ?? null,
      setMany: (entries: Array<[string, string]>) => {
        for (const [k, v] of entries) memStore.set(k, v);
      }
    };
    const fakeSvc = new env.LocalIngestSettingsService(env.dirs.GALLERY_ROOT, fakeRepo);
    expect(fakeSvc.get().libraryRoot).toBe(env.dirs.GALLERY_ROOT);
  });

  it('C6-11: allows emergency disable (isEnabled=false) of an unreadable EACCES/EIO volume while still validating staging path changes', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'eager' });
    const vol2Id = await addSecondaryVolume(env);

    const origLstatSync = fsSync.lstatSync.bind(fsSync);
    const vol2Resolved = path.resolve(env.dirs.VOL2_ROOT);
    const spy = vi.spyOn(fsSync, 'lstatSync').mockImplementation(((target: fsSync.PathLike, opts?: unknown) => {
      if (path.resolve(String(target)) === vol2Resolved) {
        throw makeErrno('EACCES', 'EACCES: simulated unreadable faulty disk');
      }
      return origLstatSync(target, opts as never);
    }) as typeof fsSync.lstatSync);

    try {
      // Emergency disable MUST succeed with HTTP 200 even while disk raises EACCES!
      const disableRes = await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
        isEnabled: false
      });
      expect(disableRes.status).toBe(200);
      expect((disableRes.body as { volume: { isEnabled: boolean; state: string } }).volume).toMatchObject({
        isEnabled: false,
        state: 'disabled'
      });

      // Adding a staging directory STILL probes the faulty volume root and rejects cleanly!
      const stagingRes = await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
        waitingRootPath: env.dirs.WAITING_VOL2
      });
      expect(stagingRes.status).toBe(400);
    } finally {
      spy.mockRestore();
    }
  });

  it('W6-GATE-01: deduplicates global inboxRoot against archive_catalog_download_tasks.target_root without weakening cross-role overlap guards', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'eager' });
    await writeJpeg(env.dirs.GALLERY_ROOT, 'GateInboxCreator/Set01/a1.jpg', tinyJpegA);
    const scan = await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    expect(scan.lastScan?.status).toBe('completed');
    await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/upgrade-identity', adminHeaders, {});

    const nowIso = new Date().toISOString();
    const historicalDownloadRoot = path.join(root, 'historical-downloads');
    const nestedInboxSub = path.join(env.dirs.INBOX_PRIMARY, 'legacy-sub');
    await fs.mkdir(historicalDownloadRoot, { recursive: true });
    await fs.mkdir(nestedInboxSub, { recursive: true });

    // Persist local_ingest.settings.inboxRoot = INBOX_PRIMARY (matching real production DB state)
    env.db
      .prepare(
        `INSERT INTO app_settings(key, value) VALUES ('local_ingest.settings', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(JSON.stringify({ inboxRoot: env.dirs.INBOX_PRIMARY, processingRoot: env.dirs.PROCESSING_PRIMARY }));

    // Seed archive_catalog_download_tasks targeting:
    // 1) exact same INBOX_PRIMARY, 2) trailing-slash / case variant, 3) nested subdir, 4) distinct historical root
    const creatorId = new env.ManagedCreatorService(env.db, env.dirs.GALLERY_ROOT).create({
      name: 'GateInboxCreator',
      rating: 'R15',
      preference: 'liked'
    }).id;
    const colId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_collections (creator_id, source, source_collection_id, title, observed_at, created_at, updated_at)
           VALUES (?, 'synthetic', 'w6-gate-01-col', 'Col', ?, ?, ?)`
        )
        .run(creatorId, nowIso, nowIso, nowIso).lastInsertRowid
    );
    const workId = Number(
      env.db
        .prepare(`INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at) VALUES (?, 'Work', ?, ?)`)
        .run(creatorId, nowIso, nowIso).lastInsertRowid
    );
    const insertSourceWork = env.db.prepare(
      `INSERT INTO archive_catalog_source_works (work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
       VALUES (?, ?, 'synthetic', ?, ?, 'Work', 1, ?, ?)`
    );
    const insertTask = env.db.prepare(
      `INSERT INTO archive_catalog_download_tasks (source_work_id, provider, target_root, target_relative_directory, target_filename, status, created_at, updated_at)
       VALUES (?, 'baidu', ?, 'GateInboxCreator', ?, 'ingested', ?, ?)`
    );

    const caseOrSlashVariant =
      process.platform === 'win32'
        ? `${env.dirs.INBOX_PRIMARY.toUpperCase()}${path.sep}`
        : `${env.dirs.INBOX_PRIMARY}${path.sep}`;
    const taskTargetRoots = [
      env.dirs.INBOX_PRIMARY,
      caseOrSlashVariant,
      nestedInboxSub,
      historicalDownloadRoot
    ];
    taskTargetRoots.forEach((targetRoot, idx) => {
      const swId = Number(insertSourceWork.run(workId, colId, `w6-gate-01-sw-${idx}`, idx + 1, nowIso, nowIso).lastInsertRowid);
      insertTask.run(swId, targetRoot, `00${idx}.zip`, nowIso, nowIso);
    });

    // Positive control 1: createVolume succeeds (HTTP 201) despite matching inboxRoot & downloadTaskRoots
    const createRes = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes', adminHeaders, {
      displayName: 'Secondary Clean Vol',
      rootPath: env.dirs.VOL2_ROOT,
      accessMode: 'read_write',
      writeIdentityFile: true
    });
    expect(createRes.status).toBe(201);
    const vol2Id = (createRes.body as { volume: { id: number } }).volume.id;

    // Positive control 2: updateVolume succeeds (HTTP 200)
    const updateRes = await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      displayName: 'Secondary Renamed Vol'
    });
    expect(updateRes.status).toBe(200);

    // Negative safety control 1: adding a volume overlapping EITHER globalInboxRoot OR historicalDownloadRoot MUST STILL fail closed!
    const beforeVolumes = env.db.prepare('SELECT id, root_path FROM storage_volumes ORDER BY id ASC').all();
    for (const forbiddenRoot of [
      env.dirs.INBOX_PRIMARY,
      path.join(env.dirs.INBOX_PRIMARY, 'bad-gallery'),
      historicalDownloadRoot,
      path.join(historicalDownloadRoot, 'bad-gallery')
    ]) {
      await fs.mkdir(forbiddenRoot, { recursive: true });
      const blockedCreate = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes', adminHeaders, {
        displayName: 'Forbidden Overlap Vol',
        rootPath: forbiddenRoot,
        accessMode: 'read_write',
        writeIdentityFile: false
      });
      expect(blockedCreate.status).toBe(409);
      expect((blockedCreate.body as { code: string }).code).toBe('STORAGE_TOPOLOGY_INVALID');
    }
    // Negative safety control 2: setting a volume's waitingRootPath to historicalDownloadRoot MUST STILL fail closed!
    const blockedWaiting = await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      waitingRootPath: historicalDownloadRoot
    });
    expect(blockedWaiting.status).toBe(409);
    expect((blockedWaiting.body as { code: string }).code).toBe('STORAGE_TOPOLOGY_INVALID');
    expect(env.db.prepare('SELECT id, root_path FROM storage_volumes ORDER BY id ASC').all()).toEqual(beforeVolumes);

    // Positive control 3: preflightVolumeRebind + commitVolumeRebind succeed cleanly!
    const vol1Moved = path.join(root, 'vol-1-gate01-moved');
    await fs.rename(env.dirs.GALLERY_ROOT, vol1Moved);
    env.volumeRegistryService.invalidateCache();

    const pre = env.preflightVolumeRebind({ volumeId: 1, newRootPath: vol1Moved }, env.db);
    expect(pre.canCommit).toBe(true);
    expect(pre.blockers).toHaveLength(0);
    const committed = await env.commitVolumeRebind({ volumeId: 1, newRootPath: vol1Moved, planDigest: pre.planDigest }, env.db);
    expect(committed.ok).toBe(true);
    expect(committed.updatedCounts.images).toBe(0);
  });

  it('Wave 6 P3-1: /api/status cross-volume conflict counts respect custom excluded folders from Settings', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'lazy' });
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CustomExcludedDup/Set01/a1.jpg', tinyJpegA);
    await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    await addSecondaryVolume(env);

    // Duplicate top-level folder on Vol 2 triggers a cross-volume conflict initially
    await writeJpeg(env.dirs.VOL2_ROOT, 'CustomExcludedDup/Set01/a1.jpg', tinyJpegA);
    env.invalidateCrossVolumeStatusCache();

    const { galleryService } = await import('../src/services/gallery-service.js');
    galleryService.getStatus();
    const beforeExclude = await env.awaitCrossVolumeStatusRefreshForTest();
    expect(beforeExclude?.crossVolumeConflictsCount).toBe(1);
    expect(galleryService.getStatus().crossVolumeConflictsCount).toBe(1);

    // Saving a custom excluded folder rule in Settings immediately suppresses the conflict in /api/status
    galleryService.setExcludedFolders(['CustomExcludedDup']);
    galleryService.getStatus();
    const afterExclude = await env.awaitCrossVolumeStatusRefreshForTest();
    expect(afterExclude?.crossVolumeConflictsCount).toBe(0);
    expect(galleryService.getStatus().crossVolumeConflictsCount).toBe(0);

    // Clearing the custom rule restores conflict reporting immediately
    galleryService.setExcludedFolders([]);
    galleryService.getStatus();
    const afterClear = await env.awaitCrossVolumeStatusRefreshForTest();
    expect(afterClear?.crossVolumeConflictsCount).toBe(1);
    expect(galleryService.getStatus().crossVolumeConflictsCount).toBe(1);
  });

  it('Wave 6 P3-4: offline source volume refreshVolumeAnchorMeta preserves anchors beyond alphabetical position 16 while dropping moved creator', async () => {
    const env = await initIsolatedEnv({ DERIVATIVE_MODE: 'lazy' });
    await writeJpeg(env.dirs.GALLERY_ROOT, 'MoveOutCreator/Set01/m1.jpg', tinyJpegA);
    await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    const vol2Id = await addSecondaryVolume(env);

    // Populate 20 additional normal top-level folders on Vol 1 (so AnchorAlpha_19 & AnchorAlpha_20 sort beyond LIMIT 16)
    const nowIso = new Date().toISOString();
    const insertFolder = env.db.prepare(
      "INSERT INTO folders (folder_path, name, slug, role, volume_id, created_at, updated_at) VALUES (?, ?, ?, 'normal', 1, ?, ?)"
    );
    for (let i = 1; i <= 20; i += 1) {
      const folderName = `AnchorAlpha_${String(i).padStart(2, '0')}`;
      insertFolder.run(folderName, folderName, folderName.toLowerCase(), nowIso, nowIso);
    }

    // Seed Vol 1 identity_meta_json with MoveOutCreator (about to move out) plus two anchors past position 16
    const vol1Row = env.db
      .prepare('SELECT identity_meta_json FROM storage_volumes WHERE id = 1')
      .get() as { identity_meta_json: string | null };
    const seededMeta = vol1Row.identity_meta_json ? (JSON.parse(vol1Row.identity_meta_json) as Record<string, unknown>) : {};
    seededMeta.anchorFolders = [
      { folderPath: 'MoveOutCreator', dev: '1', ino: '100' },
      { folderPath: 'AnchorAlpha_19', dev: '1', ino: '119' },
      { folderPath: 'AnchorAlpha_20', dev: '1', ino: '120' }
    ];
    env.db
      .prepare('UPDATE storage_volumes SET identity_meta_json = ? WHERE id = 1')
      .run(JSON.stringify(seededMeta));

    const movedRow = env.db
      .prepare("SELECT id FROM folders WHERE folder_path = 'MoveOutCreator' AND role = 'normal'")
      .get() as { id: number };

    // Copy MoveOutCreator to Vol 2, then disconnect Vol 1 physically so fromVolumeInfo.online === false
    await fs.cp(path.join(env.dirs.GALLERY_ROOT, 'MoveOutCreator'), path.join(env.dirs.VOL2_ROOT, 'MoveOutCreator'), {
      recursive: true
    });
    const vol1OfflinePath = path.join(root, 'vol-1-detached-offline');
    await fs.rename(env.dirs.GALLERY_ROOT, vol1OfflinePath);
    env.volumeRegistryService.invalidateCache();

    const pre = env.creatorVolumeRebindService.preflight(
      { creatorFolderId: movedRow.id, toVolumeId: vol2Id },
      env.db
    );
    expect(pre.canCommit).toBe(true);
    expect(pre.fromVolumeOnline).toBe(false);
    expect(pre.requiresSourceOfflineConfirmation).toBe(true);

    const committed = await env.creatorVolumeRebindService.commit(
      {
        creatorFolderId: movedRow.id,
        toVolumeId: vol2Id,
        planDigest: pre.planDigest,
        confirmSourceOffline: true
      },
      env.db
    );
    expect(committed.ok).toBe(true);

    // Offline source Vol 1 must drop MoveOutCreator while preserving AnchorAlpha_19 & AnchorAlpha_20 (> 16)!
    const vol1After = env.db
      .prepare('SELECT identity_meta_json FROM storage_volumes WHERE id = 1')
      .get() as { identity_meta_json: string | null };
    const meta1After = JSON.parse(vol1After.identity_meta_json ?? '{}') as {
      anchorFolders?: Array<{ folderPath: string }>;
    };
    expect(meta1After.anchorFolders?.map((a) => a.folderPath)).toEqual(['AnchorAlpha_19', 'AnchorAlpha_20']);

    // Online target Vol 2 must record MoveOutCreator without duplicate top-level anchors
    const vol2After = env.db
      .prepare('SELECT identity_meta_json FROM storage_volumes WHERE id = ?')
      .get(vol2Id) as { identity_meta_json: string | null };
    const meta2After = JSON.parse(vol2After.identity_meta_json ?? '{}') as {
      anchorFolders?: Array<{ folderPath: string }>;
    };
    expect(meta2After.anchorFolders?.map((a) => a.folderPath)).toEqual(['MoveOutCreator']);
  });
});
