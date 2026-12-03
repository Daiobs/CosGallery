import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AVIF_METADATA_REPAIR_VERSION_SETTING_KEY,
  LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
  SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY
} from '../src/constants/app-setting-keys.js';

const generateThumbnailDerivativeMock = vi.fn();
const generateDerivativesMock = vi.fn();
const readMediaMetadataMock = vi.fn();

async function createMediaFile(
  galleryRoot: string,
  relativePath: string,
  content = 'synthetic-jpeg',
  mtimeOffsetMs = 0
): Promise<string> {
  const absolutePath = path.join(galleryRoot, relativePath);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, content);
  if (mtimeOffsetMs !== 0) {
    const targetDate = new Date(Date.now() + mtimeOffsetMs);
    await fs.utimes(absolutePath, targetDate, targetDate);
  }
  return absolutePath;
}

describe.sequential('Wave 5C quick change scan, AVIF guard, safe cancel-only & shutdown recovery', () => {
  let tempRoot = '';
  let activeDbClose: (() => void) | null = null;

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-wave5c-scan-'));
  });

  beforeEach(() => {
    activeDbClose?.();
    activeDbClose = null;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
    generateThumbnailDerivativeMock.mockReset();
    generateDerivativesMock.mockReset();
    readMediaMetadataMock.mockReset();
  });

  afterAll(async () => {
    activeDbClose?.();
    activeDbClose = null;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  async function setupIsolatedEnv(name: string, options: { cosGalleryMode?: boolean } = {}) {
    const root = path.join(tempRoot, `${name}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    const dataRoot = path.join(root, 'data');
    const dbDir = path.join(dataRoot, 'db');
    const galleryRoot = path.join(root, 'gallery');
    const thumbnailsDir = path.join(dataRoot, 'thumbnails');
    const previewsDir = path.join(dataRoot, 'previews');

    await Promise.all([
      fs.mkdir(dbDir, { recursive: true }),
      fs.mkdir(galleryRoot, { recursive: true }),
      fs.mkdir(thumbnailsDir, { recursive: true }),
      fs.mkdir(previewsDir, { recursive: true })
    ]);

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    vi.stubEnv('COS_GALLERY_MODE', options.cosGalleryMode === false ? '0' : '1');
    vi.stubEnv('DERIVATIVE_MODE', 'eager');
    vi.stubEnv('SCAN_MEDIA_ERROR_MODE', 'skip');
    vi.stubEnv('DATA_ROOT', dataRoot);
    vi.stubEnv('DB_DIR', dbDir);
    vi.stubEnv('GALLERY_ROOT', galleryRoot);
    vi.stubEnv('THUMBNAILS_DIR', thumbnailsDir);
    vi.stubEnv('PREVIEWS_DIR', previewsDir);

    vi.resetModules();
    vi.doMock('../src/services/derivative-service.js', () => ({
      generateDerivatives: generateDerivativesMock,
      generateThumbnailDerivative: generateThumbnailDerivativeMock,
      readMediaMetadata: readMediaMetadataMock
    }));

    const { getMediaTypeFromExtension, getPreviewRelativePath, getThumbnailRelativePath } = await import('../src/utils/image-utils.js');
    readMediaMetadataMock.mockImplementation(async (sourcePath: string) => {
      const mediaType = getMediaTypeFromExtension(path.extname(sourcePath));
      return {
        width: 1200,
        height: 1600,
        takenAt: null,
        durationMs: mediaType === 'video' ? 5000 : null,
        mediaType,
        playbackStrategy: 'preview',
        isAnimated: false
      };
    });
    generateDerivativesMock.mockImplementation(async (
      _sourcePath: string,
      relativePath: string,
      _force = false,
      targets?: { thumbnailPath?: string; previewPath?: string }
    ) => {
      const mediaType = getMediaTypeFromExtension(path.extname(relativePath));
      const thumbnailPath = targets?.thumbnailPath ?? getThumbnailRelativePath(relativePath);
      const previewPath = targets?.previewPath ?? getPreviewRelativePath(relativePath, mediaType);
      const thumbAbs = path.join(thumbnailsDir, thumbnailPath);
      const prevAbs = path.join(previewsDir, previewPath);
      await fs.mkdir(path.dirname(thumbAbs), { recursive: true });
      await fs.mkdir(path.dirname(prevAbs), { recursive: true });
      await fs.writeFile(thumbAbs, `thumb:${relativePath}`);
      await fs.writeFile(prevAbs, `preview:${relativePath}`);
      return {
        width: 1200,
        height: 1600,
        takenAt: null,
        durationMs: mediaType === 'video' ? 5000 : null,
        mediaType,
        playbackStrategy: 'preview',
        isAnimated: false,
        thumbnailPath,
        previewPath,
        generatedThumbnail: true,
        generatedPreview: true
      };
    });
    generateThumbnailDerivativeMock.mockImplementation(async (
      _sourcePath: string,
      relativePath: string,
      targets?: { thumbnailPath?: string }
    ) => {
      const thumbnailPath = targets?.thumbnailPath ?? getThumbnailRelativePath(relativePath);
      const thumbAbs = path.join(thumbnailsDir, thumbnailPath);
      await fs.mkdir(path.dirname(thumbAbs), { recursive: true });
      await fs.writeFile(thumbAbs, `thumb:${relativePath}`);
      return {
        thumbnailPath,
        generatedThumbnail: true
      };
    });

    const { initializePersistentDatabase } = await import('../src/db/init-database.js');
    initializePersistentDatabase();

    const { databaseManager } = await import('../src/db/database.js');
    activeDbClose = () => databaseManager.close();
    const {
      appSettingsRepository,
      folderScanStateRepository,
      maintenanceRepository,
      scanRunRepository
    } = await import('../src/db/repositories.js');
    const { scannerService } = await import('../src/services/scanner-service.js');
    const { ScanControlError } = await import('../src/services/scan-operation.js');
    const { maintenanceOperationLock } = await import('../src/services/maintenance-operation-lock.js');
    const { missingDigestRegistry } = await import('../src/services/scan-safety-gate.js');
    const { ShutdownCoordinator, SHUTDOWN_HOOK_PRIORITY } = await import('../src/services/shutdown-coordinator.js');
    const { ArchiveCatalogPipelineService } = await import('../src/services/archive-catalog-pipeline-service.js');
    const { storageService } = await import('../src/services/storage-service.js');
    storageService.refreshAvailability();

    return {
      galleryRoot,
      thumbnailsDir,
      previewsDir,
      databaseManager,
      appSettingsRepository,
      folderScanStateRepository,
      maintenanceRepository,
      scanRunRepository,
      scannerService,
      ScanControlError,
      maintenanceOperationLock,
      missingDigestRegistry,
      ShutdownCoordinator,
      SHUTDOWN_HOOK_PRIORITY,
      ArchiveCatalogPipelineService
    };
  }

  it('quick scan skips unchanged folders/derivatives while indexing new files, and repair scan regenerates missing derivatives', async () => {
    const env = await setupIsolatedEnv('quick-vs-repair');
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/01.jpg', 'img-a1');
    await createMediaFile(env.galleryRoot, 'CreatorB/Work2/01.jpg', 'img-b1');

    const initial = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: true });
    expect(initial?.status).toBe('completed');
    expect(initial?.new_files).toBe(2);
    expect(generateDerivativesMock).toHaveBeenCalledTimes(2);

    // Delete CreatorA/Work1/01.jpg's generated thumbnail on disk, and add a new file in CreatorB/Work2.
    const rowA = env.databaseManager.connection
      .prepare('SELECT thumbnail_path FROM images WHERE relative_path = ?')
      .get('CreatorA/Work1/01.jpg') as { thumbnail_path: string };
    const missingThumbAbs = path.join(env.thumbnailsDir, rowA.thumbnail_path);
    await fs.unlink(missingThumbAbs);
    expect(fsSync.existsSync(missingThumbAbs)).toBe(false);

    await createMediaFile(env.galleryRoot, 'CreatorB/Work2/02.jpg', 'img-b2');
    generateDerivativesMock.mockClear();

    // Quick scan (repairUnchangedDerivatives: false): indexes new file in CreatorB/Work2, skips unchanged CreatorA/Work1!
    const quick = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
    expect(quick?.status).toBe('completed');
    expect(quick?.new_files).toBe(1);
    expect(generateDerivativesMock).toHaveBeenCalledTimes(1);
    expect(generateDerivativesMock.mock.calls[0]?.[1]).toBe('CreatorB/Work2/02.jpg');
    expect(fsSync.existsSync(missingThumbAbs)).toBe(false);

    // Repair scan (repairUnchangedDerivatives: true): checks unchanged CreatorA/Work1 and regenerates its missing thumbnail!
    generateDerivativesMock.mockClear();
    const repair = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: true });
    expect(repair?.status).toBe('completed');
    expect(generateDerivativesMock.mock.calls.some(([, rel]) => rel === 'CreatorA/Work1/01.jpg')).toBe(true);
    expect(fsSync.existsSync(missingThumbAbs)).toBe(true);
  });

  it('does not skip unchanged folders containing .avif files when avifMetadataRepairPending is active', async () => {
    const env = await setupIsolatedEnv('avif-guard');
    await createMediaFile(env.galleryRoot, 'CreatorAvif/Work1/anim.avif', 'synthetic-avif');

    const initial = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: true });
    expect(initial?.status).toBe('completed');

    // Simulate an older DB whose AVIF metadata repair version has not been marked complete yet.
    env.databaseManager.connection
      .prepare('DELETE FROM app_settings WHERE key = ?')
      .run(AVIF_METADATA_REPAIR_VERSION_SETTING_KEY);
    readMediaMetadataMock.mockClear();

    const quick = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
    expect(quick?.status).toBe('completed');
    expect(readMediaMetadataMock).toHaveBeenCalled();
    expect(readMediaMetadataMock.mock.calls.some(([p]) => String(p).endsWith('anim.avif'))).toBe(true);
    expect(env.appSettingsRepository.get(AVIF_METADATA_REPAIR_VERSION_SETTING_KEY)).toBe('1');
  });

  it('RED LINE 2 (discovery cancel): discards 100% of DeferredAbsencePlan, preserves folder_scan_state, skips catalog refresh, invalidates confirm digest, and releases lock', async () => {
    const env = await setupIsolatedEnv('cancel-discovery');
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/01.jpg', 'img-a1');
    await createMediaFile(env.galleryRoot, 'CreatorB/Work2/01.jpg', 'img-b1');

    const initial = await env.scannerService.scanAll('manual');
    expect(initial?.status).toBe('completed');

    const scanStatesBefore = env.folderScanStateRepository.getAll();
    expect(scanStatesBefore.length).toBeGreaterThanOrEqual(2);

    // Seed a synthetic confirmation digest to confirm cancel invalidates it.
    const registered = env.missingDigestRegistry.register('synthetic-payload-hash', 60_000);

    // Remove CreatorB on disk (so DeferredAbsencePlan would soft-delete it) and add a new file in CreatorC to trigger metadata read.
    await fs.rm(path.join(env.galleryRoot, 'CreatorB'), { recursive: true, force: true });
    await createMediaFile(env.galleryRoot, 'CreatorC/Work3/01.jpg', 'img-c1');

    const catalogRefreshSpy = vi.spyOn(env.ArchiveCatalogPipelineService.prototype, 'refreshAfterGalleryScan');
    let cancelledOnce = false;
    const baseReadMeta = readMediaMetadataMock.getMockImplementation()!;
    readMediaMetadataMock.mockImplementation(async (sourcePath: string) => {
      if (!cancelledOnce && String(sourcePath).includes('CreatorC')) {
        cancelledOnce = true;
        const progress = env.scannerService.getProgress();
        expect(progress.operation?.id).toBeTruthy();
        expect(progress.operation?.controls).toEqual(['cancel']);
        const snapshot = env.scannerService.controlOperation(progress.operation!.id!, 'cancel');
        expect(snapshot.state).toBe('cancelling');
        // Second cancel call while cancelling is idempotent.
        expect(env.scannerService.controlOperation(progress.operation!.id!, 'cancel').state).toBe('cancelling');
      }
      return baseReadMeta(sourcePath);
    });

    const result = await env.scannerService.scanAllAndRefreshCatalog('manual', {
      repairUnchangedDerivatives: false,
      confirmMissingDigest: registered.digest
    });
    expect(result.lastScan?.status).toBe('cancelled');
    expect(result.archiveCatalog).toBeNull();
    expect(catalogRefreshSpy).not.toHaveBeenCalled();

    // CreatorB/Work2/01.jpg MUST remain active (is_deleted = 0) — 100% discard of DeferredAbsencePlan!
    const rowB = env.databaseManager.connection
      .prepare('SELECT is_deleted FROM images WHERE relative_path = ?')
      .get('CreatorB/Work2/01.jpg') as { is_deleted: number };
    expect(rowB.is_deleted).toBe(0);

    // folder_scan_state for CreatorB/Work2 MUST remain untouched!
    const scanStatesAfter = env.folderScanStateRepository.getAll();
    expect(scanStatesAfter.some((row) => row.folder_path === 'CreatorB/Work2')).toBe(true);

    // confirmMissingDigest MUST be invalidated.
    expect(env.missingDigestRegistry.consume(registered.digest, 'synthetic-payload-hash')).toBe('invalid_or_expired');

    // maintenanceOperationLock MUST be cleanly released after unwind.
    const lockAcquired = await env.maintenanceOperationLock.runExclusive(async () => true);
    expect(lockAcquired).toBe(true);
  });

  it('RED LINE 2 (derivatives cancel): discards DeferredAbsencePlan, invalidates replaced derivatives, persists derivative_repair_pending, and self-heals on next quick scan', async () => {
    const env = await setupIsolatedEnv('cancel-derivatives');
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/01.jpg', 'img-a1-v1');
    await createMediaFile(env.galleryRoot, 'CreatorB/Work2/01.jpg', 'img-b1');
    await createMediaFile(env.galleryRoot, 'CreatorC/Work3/01.jpg', 'img-c1');

    const initial = await env.scannerService.scanAll('manual');
    expect(initial?.status).toBe('completed');

    // Record old thumbnail path for CreatorA/Work1/01.jpg.
    const rowABefore = env.databaseManager.connection
      .prepare('SELECT thumbnail_path FROM images WHERE relative_path = ?')
      .get('CreatorA/Work1/01.jpg') as { thumbnail_path: string };
    const thumbA = path.join(env.thumbnailsDir, rowABefore.thumbnail_path);
    expect(fsSync.existsSync(thumbA)).toBe(true);

    // Replace CreatorA/Work1/01.jpg with different content & newer mtime; add several new files to ensure multiple derivative jobs;
    // AND remove CreatorC/Work3 so DeferredAbsencePlan has a pending soft-delete!
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/01.jpg', 'img-a1-v2-replaced-longer', 5_000);
    await createMediaFile(env.galleryRoot, 'CreatorB/Work2/02.jpg', 'img-b2');
    await createMediaFile(env.galleryRoot, 'CreatorB/Work2/03.jpg', 'img-b3');
    await createMediaFile(env.galleryRoot, 'CreatorB/Work2/04.jpg', 'img-b4');
    await createMediaFile(env.galleryRoot, 'CreatorB/Work2/05.jpg', 'img-b5');
    await fs.rm(path.join(env.galleryRoot, 'CreatorC'), { recursive: true, force: true });

    const baseGen = generateDerivativesMock.getMockImplementation()!;
    let genCalls = 0;
    generateDerivativesMock.mockImplementation(async (sourcePath: string, relativePath: string, force?: boolean, targets?: { thumbnailPath?: string; previewPath?: string }) => {
      genCalls += 1;
      if (genCalls === 1) {
        const progress = env.scannerService.getProgress();
        expect(progress.phase).toBe('derivatives');
        expect(progress.operation?.controls).toEqual(['cancel']);
        env.scannerService.controlOperation(progress.operation!.id!, 'cancel');
      }
      return baseGen(sourcePath, relativePath, force, targets);
    });

    const cancelled = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
    expect(cancelled?.status).toBe('cancelled');
    // Fewer than all 5 jobs ran because cancel aborted unstarted derivative jobs.
    expect(genCalls).toBeLessThan(5);

    // RED LINE 2: Even though discovery finished and entered derivatives, DeferredAbsencePlan MUST be 100% discarded!
    const rowC = env.databaseManager.connection
      .prepare('SELECT is_deleted FROM images WHERE relative_path = ?')
      .get('CreatorC/Work3/01.jpg') as { is_deleted: number };
    expect(rowC.is_deleted).toBe(0);
    expect(
      env.folderScanStateRepository.getAll().some((row) => row.folder_path === 'CreatorC/Work3')
    ).toBe(true);

    // scanner.derivative_repair_pending MUST be persisted as '1'.
    expect(env.appSettingsRepository.get(SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY)).toBe('1');

    // Restore CreatorC so the recovery scan won't hit a safety gate, restore default mock, and run a QUICK scan (repairUnchangedDerivatives: false).
    await createMediaFile(env.galleryRoot, 'CreatorC/Work3/01.jpg', 'img-c1');
    generateDerivativesMock.mockImplementation(baseGen);
    generateDerivativesMock.mockClear();

    const recovered = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
    expect(recovered?.status).toBe('completed');
    // Because scanner.derivative_repair_pending was '1', the quick scan auto-upgraded to repair ALL missing derivatives (including replaced CreatorA/Work1/01.jpg)!
    expect(env.appSettingsRepository.get(SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY)).toBeNull();
    const allActiveRows = env.databaseManager.connection
      .prepare('SELECT relative_path, thumbnail_path, preview_path FROM images WHERE is_deleted = 0')
      .all() as Array<{ relative_path: string; thumbnail_path: string; preview_path: string }>;
    expect(allActiveRows).toHaveLength(7);
    for (const row of allActiveRows) {
      expect(fsSync.existsSync(path.join(env.thumbnailsDir, row.thumbnail_path))).toBe(true);
      expect(fsSync.existsSync(path.join(env.previewsDir, row.preview_path))).toBe(true);
    }

    // Verify maintenanceRepository.resetLibraryIndex() also clears SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY.
    env.appSettingsRepository.set(SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY, '1');
    env.maintenanceRepository.resetLibraryIndex();
    expect(env.appSettingsRepository.get(SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY)).toBeNull();
  });

  it('rejects cancel on non-cancellable ops (rebuild, thumbnails, scoped creator scan) and stale IDs with ScanControlError (409)', async () => {
    const env = await setupIsolatedEnv('non-cancellable');
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/01.jpg', 'img-a1');
    await env.scannerService.scanAll('manual');

    // Stale/unknown operation ID -> ScanControlError (409)
    expect(() => env.scannerService.controlOperation('a5a784a8-63e4-44a7-9647-233ed410c317', 'cancel')).toThrow(env.ScanControlError);

    // rebuildThumbnails exposes controls: [] and rejects cancel with ScanControlError (409)
    const baseThumb = generateThumbnailDerivativeMock.getMockImplementation()!;
    let thumbControlChecked = false;
    generateThumbnailDerivativeMock.mockImplementation(async (sourcePath: string, relativePath: string, targets?: { thumbnailPath?: string }) => {
      const progress = env.scannerService.getProgress();
      expect(progress.operation?.controls).toEqual([]);
      expect(() => env.scannerService.controlOperation(progress.operation!.id!, 'cancel')).toThrow(env.ScanControlError);
      thumbControlChecked = true;
      return baseThumb(sourcePath, relativePath, targets);
    });
    const thumbResult = await env.scannerService.rebuildThumbnails('manual-thumbnail-rebuild');
    expect(thumbResult?.status).toBe('completed');
    expect(thumbControlChecked).toBe(true);

    // scanCosCreators (scoped) exposes controls: [] and rejects cancel with ScanControlError (409)
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/02.jpg', 'img-a2');
    const baseMeta = readMediaMetadataMock.getMockImplementation()!;
    let scopedControlChecked = false;
    readMediaMetadataMock.mockImplementation(async (sourcePath: string) => {
      const progress = env.scannerService.getProgress();
      if (progress.isScanning && progress.operation?.id) {
        expect(progress.operation.controls).toEqual([]);
        expect(() => env.scannerService.controlOperation(progress.operation.id!, 'cancel')).toThrow(env.ScanControlError);
        scopedControlChecked = true;
      }
      return baseMeta(sourcePath);
    });
    const scopedResult = await env.scannerService.scanCosCreators(['CreatorA'], 'local-ingest');
    expect(scopedResult?.status).toBe('completed');
    expect(scopedControlChecked).toBe(true);
  });

  it('keeps safety-gate baseline intact after a cancelled scan so subsequent scan still blocks mass disappearance', async () => {
    const env = await setupIsolatedEnv('safety-gate-after-cancel');
    for (const creator of ['C1', 'C2', 'C3', 'C4', 'C5']) {
      await createMediaFile(env.galleryRoot, `${creator}/Work1/01.jpg`, `img-${creator}`);
    }
    const initial = await env.scannerService.scanAll('manual');
    expect(initial?.status).toBe('completed');

    // Remove 3 of 5 creators AND add 1 new file in C1 to trigger cancellation during discovery.
    await fs.rm(path.join(env.galleryRoot, 'C3'), { recursive: true, force: true });
    await fs.rm(path.join(env.galleryRoot, 'C4'), { recursive: true, force: true });
    await fs.rm(path.join(env.galleryRoot, 'C5'), { recursive: true, force: true });
    await createMediaFile(env.galleryRoot, 'C1/Work1/02.jpg', 'img-c1-2');

    const baseMeta = readMediaMetadataMock.getMockImplementation()!;
    let cancelled = false;
    readMediaMetadataMock.mockImplementation(async (sourcePath: string) => {
      if (!cancelled) {
        cancelled = true;
        const opId = env.scannerService.getProgress().operation?.id;
        if (opId) {
          env.scannerService.controlOperation(opId, 'cancel');
        }
      }
      return baseMeta(sourcePath);
    });
    const cancelledRun = await env.scannerService.scanAll('manual');
    expect(cancelledRun?.status).toBe('cancelled');

    // Restore normal metadata mock and run a regular scan -> MUST still be blocked by safety gate!
    readMediaMetadataMock.mockImplementation(baseMeta);
    const blockedRun = await env.scannerService.scanAll('manual');
    expect(blockedRun?.status).toBe('failed');
    expect(blockedRun?.discoveryTrusted).toBe(false);
    expect(blockedRun?.safetyGuard?.blocked).toBe(true);
    expect(blockedRun?.safetyGuard?.code).toBe('MASS_CREATOR_DISAPPEARANCE');
    expect(blockedRun?.safetyGuard?.metrics.unexplainedMissingCreators).toBe(3);
    expect(env.appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY)).toBeTruthy();
  });

  it('cancels active scan on ShutdownCoordinator drain and recovers orphaned running scan_runs on startup', async () => {
    const env = await setupIsolatedEnv('shutdown-and-recover');
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/01.jpg', 'img-a1');
    await createMediaFile(env.galleryRoot, 'CreatorB/Work2/01.jpg', 'img-b1');

    const coordinator = new env.ShutdownCoordinator();
    coordinator.signal.addEventListener('abort', () => {
      env.scannerService.stopActiveOperationForShutdown();
    }, { once: true });
    coordinator.registerDrainHook('scanner-cancel', () => {
      env.scannerService.stopActiveOperationForShutdown();
    }, { priority: env.SHUTDOWN_HOOK_PRIORITY.STOP_TRIGGERS });

    const baseGen = generateDerivativesMock.getMockImplementation()!;
    let drainPromise: Promise<unknown> | null = null;
    generateDerivativesMock.mockImplementation(async (sourcePath: string, relativePath: string, force?: boolean, targets?: { thumbnailPath?: string; previewPath?: string }) => {
      if (!drainPromise) {
        drainPromise = coordinator.shutdown('SIGTERM');
      }
      return baseGen(sourcePath, relativePath, force, targets);
    });

    const scanResult = await env.scannerService.scanAll('manual');
    await drainPromise;
    expect(scanResult?.status).toBe('cancelled');

    // Lock is released cleanly after shutdown cancel unwinds.
    expect(await env.maintenanceOperationLock.runExclusive(async () => 'free')).toBe('free');

    // Insert an orphaned running row and verify scanRunRepository.recoverInterrupted() marks ONLY running/unfinished rows as failed.
    const orphanId = env.scanRunRepository.start();
    const recoveredCount = env.scanRunRepository.recoverInterrupted();
    expect(recoveredCount).toBe(1);
    const orphanRow = env.databaseManager.connection
      .prepare('SELECT status, finished_at, error_text FROM scan_runs WHERE id = ?')
      .get(orphanId) as { status: string; finished_at: string | null; error_text: string | null };
    expect(orphanRow.status).toBe('failed');
    expect(orphanRow.finished_at).toBeTruthy();
    expect(orphanRow.error_text).toContain('Scan interrupted by server restart');

    // Calling recoverInterrupted() again is a no-op.
    expect(env.scanRunRepository.recoverInterrupted()).toBe(0);
  });
});
