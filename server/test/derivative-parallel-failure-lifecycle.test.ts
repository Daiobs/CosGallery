import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function createSyntheticJpeg(targetPath: string, width = 640, height = 480, color = { r: 80, g: 140, b: 200 }): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: color
    }
  })
    .jpeg({ quality: 85 })
    .toFile(targetPath);
}

async function hasAnyTempFiles(dir: string): Promise<boolean> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (await hasAnyTempFiles(full)) return true;
    } else if (entry.name.includes('.tmp')) {
      return true;
    }
  }
  return false;
}

describe.sequential('parallel image derivative failure lifecycle (CG-P20-01)', () => {
  const tempRoots: string[] = [];

  async function setupIsolatedEnv(scanMediaErrorMode: 'skip' | 'fail') {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), `cosgallery-cg-p20-01-${scanMediaErrorMode}-`));
    tempRoots.push(root);

    const dataDir = path.join(root, 'data');
    const galleryDir = path.join(root, 'gallery');
    const dbDir = path.join(root, 'db');
    const thumbsDir = path.join(root, 'thumbnails');
    const previewsDir = path.join(root, 'previews');
    const backupDir = path.join(root, 'backup');
    await Promise.all(
      [dataDir, galleryDir, dbDir, thumbsDir, previewsDir, backupDir].map((dir) => fs.mkdir(dir, { recursive: true }))
    );

    vi.unstubAllEnvs();
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COSGALLERY_TEST_ISOLATED_ROOT', root);
    vi.stubEnv('DATA_ROOT', dataDir);
    vi.stubEnv('GALLERY_ROOT', galleryDir);
    vi.stubEnv('DB_DIR', dbDir);
    vi.stubEnv('THUMBNAILS_DIR', thumbsDir);
    vi.stubEnv('PREVIEWS_DIR', previewsDir);
    vi.stubEnv('BACKUP_ROOT', backupDir);
    vi.stubEnv('DERIVATIVE_MODE', 'eager');
    vi.stubEnv('SCAN_MEDIA_ERROR_MODE', scanMediaErrorMode);
    vi.stubEnv('SCAN_DERIVATIVE_CONCURRENCY', '1');
    vi.stubEnv('LOCAL_INGEST_STARTUP_SCAN', 'false');

    const { databaseManager } = await import('../src/db/database.js');
    const { scannerService } = await import('../src/services/scanner-service.js');
    const { maintenanceOperationLock } = await import('../src/services/maintenance-operation-lock.js');
    const { imageRepository, postRepository } = await import('../src/db/repositories.js');
    const { generateDerivatives } = await import('../src/services/derivative-service.js');
    const { hasCurrentDerivative, imageDerivativeVersion } = await import('../src/utils/derivative-version.js');
    const { permanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
    const { SHUTDOWN_HOOK_PRIORITY, shutdownCoordinator } = await import('../src/services/shutdown-coordinator.js');
    shutdownCoordinator.resetForTest();

    return {
      root,
      galleryDir,
      thumbsDir,
      previewsDir,
      databaseManager,
      scannerService,
      maintenanceOperationLock,
      imageRepository,
      postRepository,
      generateDerivatives,
      hasCurrentDerivative,
      imageDerivativeVersion,
      permanentDeletionService,
      SHUTDOWN_HOOK_PRIORITY,
      shutdownCoordinator
    };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      const { shutdownCoordinator } = await import('../src/services/shutdown-coordinator.js');
      shutdownCoordinator.resetForTest();
    } catch {
      // ignore
    }
    try {
      const { databaseManager } = await import('../src/db/database.js');
      databaseManager.close();
    } catch {
      // ignore
    }
    vi.unstubAllEnvs();
    vi.resetModules();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  for (const errorMode of ['skip', 'fail'] as const) {
    it(`waits for the sibling derivative to settle before ending scan, releasing maintenance lock, or starting next scan (${errorMode} mode)`, async () => {
      const env = await setupIsolatedEnv(errorMode);
      const photoPath = path.join(env.galleryDir, 'album', 'photo.jpg');
      await createSyntheticJpeg(photoPath);

      const normThumbs = path.resolve(env.thumbsDir).toLowerCase();
      const normPreviews = path.resolve(env.previewsDir).toLowerCase();

      const previewAtBarrier = createDeferred();
      const releasePreview = createDeferred();
      const thumbFailed = createDeferred();
      let barrierArmed = true;
      let previewStampedAtMs: number | null = null;
      let scanEndedAtMs: number | null = null;
      let previewStampWritesAfterScanEnd = 0;

      const origStat = fs.stat.bind(fs);
      const origRename = fs.rename.bind(fs);
      vi.spyOn(fs, 'stat').mockImplementation(async (targetPath, options) => {
        const resolved = path.resolve(String(targetPath)).toLowerCase();
        if (barrierArmed && resolved.endsWith('.tmp.webp')) {
          if (resolved.startsWith(normThumbs)) {
            await previewAtBarrier.promise;
            thumbFailed.resolve();
            throw new Error('INJECTED_THUMB_FAILURE');
          }
          if (resolved.startsWith(normPreviews)) {
            previewAtBarrier.resolve();
            await releasePreview.promise;
          }
        }
        return origStat(targetPath, options as Parameters<typeof origStat>[1]);
      });
      vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
        const res = await origRename(oldPath, newPath);
        const resolvedNew = path.resolve(String(newPath)).toLowerCase();
        if (resolvedNew.startsWith(normPreviews) && resolvedNew.endsWith('.version.json')) {
          previewStampedAtMs = performance.now();
          if (scanEndedAtMs !== null) {
            previewStampWritesAfterScanEnd += 1;
          }
        }
        return res;
      });

      const scanPromise = env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false }).then((res) => {
        scanEndedAtMs = performance.now();
        return res;
      });

      let lockPromise: Promise<void> | null = null;
      let followUpScan: ReturnType<typeof env.scannerService.scanAll> | null = null;

      try {
        await previewAtBarrier.promise;
        await thumbFailed.promise;

        // Scan must NOT resolve early while the sibling preview write is still in flight.
        const prematureScan = await Promise.race([
          scanPromise.then(() => 'ended_early'),
          new Promise<string>((resolve) => setTimeout(() => resolve('still_running'), 150))
        ]);
        expect(prematureScan).toBe('still_running');

        // maintenanceOperationLock must still be held exclusively while preview write is in flight.
        let lockAcquired = false;
        lockPromise = env.maintenanceOperationLock.runExclusive(async () => {
          lockAcquired = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(lockAcquired).toBe(false);

        // A queued follow-up scan must wait until the first scan and its in-flight sibling settle.
        let followUpDone = false;
        followUpScan = env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false }).then((res) => {
          followUpDone = true;
          return res;
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(followUpDone).toBe(false);

        // Disarm barrier for follow-up scan, keep fs.rename spy active, and release scan 1's preview.
        barrierArmed = false;
        releasePreview.resolve();

        const scan1 = await scanPromise;
        await lockPromise;
        expect(lockAcquired).toBe(true);
        expect(scan1?.status).toBe(errorMode === 'fail' ? 'failed' : 'completed_with_errors');
        expect(previewStampedAtMs).not.toBeNull();
        expect(scanEndedAtMs).not.toBeNull();
        expect(previewStampedAtMs!).toBeLessThanOrEqual(scanEndedAtMs!);
        expect(previewStampWritesAfterScanEnd).toBe(0);

        // Settled preview is valid and stamped on disk; no leftover temp files.
        const img = env.imageRepository.listActive()[0]!;
        const previewAbs = path.join(env.previewsDir, img.preview_path);
        expect(await env.hasCurrentDerivative(previewAbs, env.imageDerivativeVersion(img, 'preview'))).toBe(true);
        expect(await hasAnyTempFiles(env.thumbsDir)).toBe(false);
        expect(await hasAnyTempFiles(env.previewsDir)).toBe(false);

        const scan2 = await followUpScan;
        expect(scan2?.status).toBe('completed');
        // Follow-up scan reused the stamped preview and only needed to regenerate the failed thumbnail.
        expect(previewStampWritesAfterScanEnd).toBe(0);
      } finally {
        barrierArmed = false;
        releasePreview.resolve();
        await Promise.allSettled([scanPromise, lockPromise, followUpScan].filter(Boolean));
      }
    });
  }

  it('keeps parallel execution active on the happy path and settles cleanly when preview fails first', async () => {
    const env = await setupIsolatedEnv('skip');
    const photoPath = path.join(env.galleryDir, 'album', 'parallel.jpg');
    await createSyntheticJpeg(photoPath);

    const normThumbs = path.resolve(env.thumbsDir).toLowerCase();
    const normPreviews = path.resolve(env.previewsDir).toLowerCase();

    // 1. Happy path: both thumbnail and preview enter encoding concurrently before either finishes.
    const thumbEntered = createDeferred();
    const previewEntered = createDeferred();
    const origStat = fs.stat.bind(fs);
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (targetPath, options) => {
      const resolved = path.resolve(String(targetPath)).toLowerCase();
      if (resolved.endsWith('.tmp.webp')) {
        if (resolved.startsWith(normThumbs)) {
          thumbEntered.resolve();
          await previewEntered.promise;
        } else if (resolved.startsWith(normPreviews)) {
          previewEntered.resolve();
          await thumbEntered.promise;
        }
      }
      return origStat(targetPath, options as Parameters<typeof origStat>[1]);
    });

    const happy = await env.generateDerivatives(photoPath, 'album/parallel.jpg', true);
    expect(happy.generatedThumbnail).toBe(true);
    expect(happy.generatedPreview).toBe(true);
    statSpy.mockRestore();

    // 2. Reverse failure: preview fails early while thumbnail is at barrier; thumbnail must settle before rejection.
    const thumbAtBarrier = createDeferred();
    const releaseThumb = createDeferred();
    let thumbSettledBeforeReject = false;

    vi.spyOn(fs, 'stat').mockImplementation(async (targetPath, options) => {
      const resolved = path.resolve(String(targetPath)).toLowerCase();
      if (resolved.endsWith('.tmp.webp')) {
        if (resolved.startsWith(normPreviews)) {
          await thumbAtBarrier.promise;
          throw new Error('INJECTED_PREVIEW_FAILURE');
        }
        if (resolved.startsWith(normThumbs)) {
          thumbAtBarrier.resolve();
          await releaseThumb.promise;
          thumbSettledBeforeReject = true;
        }
      }
      return origStat(targetPath, options as Parameters<typeof origStat>[1]);
    });

    let rejected = false;
    const genPromise = env.generateDerivatives(photoPath, 'album/parallel.jpg', true).catch((err) => {
      rejected = true;
      return err as Error;
    });
    await thumbAtBarrier.promise;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(rejected).toBe(false);

    releaseThumb.resolve();
    const err = await genPromise;
    expect(rejected).toBe(true);
    expect(thumbSettledBeforeReject).toBe(true);
    expect((err as Error).message).toContain('INJECTED_PREVIEW_FAILURE');
    expect(await hasAnyTempFiles(env.thumbsDir)).toBe(false);
    expect(await hasAnyTempFiles(env.previewsDir)).toBe(false);
  });

  it('converges cancellation and graceful shutdown drain before completing shutdown or starting next job', async () => {
    const env = await setupIsolatedEnv('skip');
    const photoA = path.join(env.galleryDir, 'album', '01-a.jpg');
    const photoB = path.join(env.galleryDir, 'album', '02-b.jpg');
    await createSyntheticJpeg(photoA);
    await createSyntheticJpeg(photoB, 640, 480, { r: 200, g: 120, b: 80 });

    const normThumbs = path.resolve(env.thumbsDir).toLowerCase();
    const normPreviews = path.resolve(env.previewsDir).toLowerCase();

    const previewAtBarrier = createDeferred();
    const releasePreview = createDeferred();
    const thumbFailed = createDeferred();
    let barrierArmed = true;
    let previewStampedBeforeShutdown = false;
    let shutdownCompleted = false;

    const origStat = fs.stat.bind(fs);
    const origRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'stat').mockImplementation(async (targetPath, options) => {
      const resolved = path.resolve(String(targetPath)).toLowerCase();
      if (barrierArmed && resolved.endsWith('.tmp.webp')) {
        if (resolved.startsWith(normThumbs)) {
          await previewAtBarrier.promise;
          thumbFailed.resolve();
          throw new Error('INJECTED_THUMB_FAILURE_ON_A');
        }
        if (resolved.startsWith(normPreviews)) {
          previewAtBarrier.resolve();
          await releasePreview.promise;
        }
      }
      return origStat(targetPath, options as Parameters<typeof origStat>[1]);
    });
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const res = await origRename(oldPath, newPath);
      const resolvedNew = path.resolve(String(newPath)).toLowerCase();
      if (resolvedNew.startsWith(normPreviews) && resolvedNew.endsWith('.version.json')) {
        previewStampedBeforeShutdown = !shutdownCompleted;
      }
      return res;
    });

    env.shutdownCoordinator.registerDrainHook(
      'scanner-cancel',
      () => env.scannerService.stopActiveOperationForShutdown(),
      { priority: env.SHUTDOWN_HOOK_PRIORITY.STOP_TRIGGERS }
    );
    env.shutdownCoordinator.registerDrainHook(
      'maintenance-operation-lock',
      () => env.maintenanceOperationLock.runExclusive(async () => {}),
      { priority: env.SHUTDOWN_HOOK_PRIORITY.MAINTENANCE_LOCK }
    );

    const scanPromise = env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
    await previewAtBarrier.promise;
    await thumbFailed.promise;

    // Trigger graceful shutdown while preview is still paused behind the barrier.
    const shutdownPromise = env.shutdownCoordinator.shutdown('SIGTERM', { drainTimeoutMs: 5_000 }).then((res) => {
      shutdownCompleted = true;
      return res;
    });

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(shutdownCompleted).toBe(false);

    barrierArmed = false;
    releasePreview.resolve();

    const [scanResult, shutdownResult] = await Promise.all([scanPromise, shutdownPromise]);
    expect(scanResult?.status).toBe('cancelled');
    expect(shutdownResult.timedOut).toBe(false);
    expect(shutdownResult.failedHooks).toEqual([]);
    expect(previewStampedBeforeShutdown).toBe(true);

    // photoB must never have started derivative generation after cancellation.
    const imgB = env.imageRepository.listActive().find((img) => img.filename === '02-b.jpg')!;
    const previewB = path.join(env.previewsDir, imgB.preview_path);
    await expect(origStat(previewB)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await hasAnyTempFiles(env.thumbsDir)).toBe(false);
    expect(await hasAnyTempFiles(env.previewsDir)).toBe(false);
  });

  it('serializes permanent deletion behind an in-flight sibling write with zero post-deletion resurrection', async () => {
    const env = await setupIsolatedEnv('skip');
    const photoPath = path.join(env.galleryDir, 'album', 'delete-target.jpg');
    await createSyntheticJpeg(photoPath);

    const normThumbs = path.resolve(env.thumbsDir).toLowerCase();
    const normPreviews = path.resolve(env.previewsDir).toLowerCase();

    const previewAtBarrier = createDeferred();
    const releasePreview = createDeferred();
    const thumbFailed = createDeferred();
    let barrierArmed = true;

    const origStat = fs.stat.bind(fs);
    const origRename = fs.rename.bind(fs);
    let previewStampedAtMs: number | null = null;
    let deletionFinishedAtMs: number | null = null;
    let previewWritesAfterDeletion = 0;

    vi.spyOn(fs, 'stat').mockImplementation(async (targetPath, options) => {
      const resolved = path.resolve(String(targetPath)).toLowerCase();
      if (barrierArmed && resolved.endsWith('.tmp.webp')) {
        if (resolved.startsWith(normThumbs)) {
          await previewAtBarrier.promise;
          thumbFailed.resolve();
          throw new Error('INJECTED_THUMB_FAILURE_DELETE');
        }
        if (resolved.startsWith(normPreviews)) {
          previewAtBarrier.resolve();
          await releasePreview.promise;
        }
      }
      return origStat(targetPath, options as Parameters<typeof origStat>[1]);
    });
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const res = await origRename(oldPath, newPath);
      const resolvedNew = path.resolve(String(newPath)).toLowerCase();
      if (resolvedNew.startsWith(normPreviews) && resolvedNew.endsWith('.version.json')) {
        previewStampedAtMs = performance.now();
        if (deletionFinishedAtMs !== null) {
          previewWritesAfterDeletion += 1;
        }
      }
      return res;
    });

    const scanPromise = env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
    await previewAtBarrier.promise;
    await thumbFailed.promise;

    const img = env.imageRepository.listActive()[0]!;
    const post = env.postRepository.findByImageId(img.id)!;
    let deletionCompleted = false;
    const deletionPromise = env.permanentDeletionService.deletePost(post.id).then((res) => {
      deletionCompleted = true;
      deletionFinishedAtMs = performance.now();
      return res;
    });

    // Permanent deletion must wait on maintenanceOperationLock until the sibling preview finishes.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(deletionCompleted).toBe(false);

    barrierArmed = false;
    releasePreview.resolve();

    const [scanResult] = await Promise.all([scanPromise, deletionPromise]);
    expect(scanResult?.status).toBe('completed_with_errors');
    expect(deletionCompleted).toBe(true);
    expect(previewStampedAtMs).not.toBeNull();
    expect(deletionFinishedAtMs).not.toBeNull();
    expect(previewStampedAtMs!).toBeLessThanOrEqual(deletionFinishedAtMs!);

    // Wait briefly to confirm zero late writes resurrect deleted preview or stamp files.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(previewWritesAfterDeletion).toBe(0);
    const previewAbs = path.join(env.previewsDir, img.preview_path);
    await expect(origStat(photoPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(origStat(previewAbs)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await hasAnyTempFiles(env.thumbsDir)).toBe(false);
    expect(await hasAnyTempFiles(env.previewsDir)).toBe(false);
  });

  it('preserves cache version validation when source mutates while sibling fails, with zero unhandled rejections', async () => {
    const env = await setupIsolatedEnv('skip');
    const photoPath = path.join(env.galleryDir, 'album', 'mutating.jpg');
    await createSyntheticJpeg(photoPath);

    const normThumbs = path.resolve(env.thumbsDir).toLowerCase();
    const normPreviews = path.resolve(env.previewsDir).toLowerCase();

    const previewAtBarrier = createDeferred();
    const releasePreview = createDeferred();
    const thumbFailed = createDeferred();

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const origStat = fs.stat.bind(fs);
    vi.spyOn(fs, 'stat').mockImplementation(async (targetPath, options) => {
      const resolved = path.resolve(String(targetPath)).toLowerCase();
      if (resolved.endsWith('.tmp.webp')) {
        if (resolved.startsWith(normThumbs)) {
          await previewAtBarrier.promise;
          thumbFailed.resolve();
          throw new Error('INJECTED_THUMB_FAILURE');
        }
        if (resolved.startsWith(normPreviews)) {
          previewAtBarrier.resolve();
          await releasePreview.promise;
        }
      }
      return origStat(targetPath, options as Parameters<typeof origStat>[1]);
    });

    try {
      const genPromise = env.generateDerivatives(photoPath, 'album/mutating.jpg', true, {
        thumbnailPath: 'aa/mutating-thumb.webp',
        previewPath: 'aa/mutating-preview.webp'
      });

      await previewAtBarrier.promise;
      await thumbFailed.promise;

      // Mutate source image while preview is in flight so writeVersionedDerivative rejects with SourceIndexOutdatedError.
      await createSyntheticJpeg(photoPath, 800, 600, { r: 220, g: 50, b: 50 });
      releasePreview.resolve();

      await expect(genPromise).rejects.toThrow('INJECTED_THUMB_FAILURE');

      // Give microtasks a turn to ensure no unhandledRejection was emitted by the second rejection.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);

      // Neither stale derivative nor temp files may exist on disk.
      const previewAbs = path.join(env.previewsDir, 'aa/mutating-preview.webp');
      const thumbAbs = path.join(env.thumbsDir, 'aa/mutating-thumb.webp');
      await expect(origStat(previewAbs)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(origStat(`${previewAbs}.version.json`)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(origStat(thumbAbs)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await hasAnyTempFiles(env.thumbsDir)).toBe(false);
      expect(await hasAnyTempFiles(env.previewsDir)).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
