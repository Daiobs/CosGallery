import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  EXCLUDED_FOLDERS_SETTING_KEY,
  LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
  SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY
} from '../src/constants/app-setting-keys.js';

const generateThumbnailDerivativeMock = vi.fn();
const generateDerivativesMock = vi.fn();
const readMediaMetadataMock = vi.fn();

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

describe.sequential('CG-AUD-01 pre-commit deferred absence revalidation and convergence', () => {
  let tempRoot = '';
  let activeDbClose: (() => void) | null = null;

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-aud01-reval-'));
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

  async function setupIsolatedEnv(
    name: string,
    options: { cosGalleryMode?: boolean; derivativeMode?: 'eager' | 'lazy' } = {}
  ) {
    const root = path.join(tempRoot, `${name}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    const dataRoot = path.join(root, 'data');
    const dbDir = path.join(dataRoot, 'db');
    const galleryRoot = path.join(root, 'gallery');
    const stagingDir = path.join(root, 'staging');
    const thumbnailsDir = path.join(dataRoot, 'thumbnails');
    const previewsDir = path.join(dataRoot, 'previews');

    await Promise.all([
      fs.mkdir(dbDir, { recursive: true }),
      fs.mkdir(galleryRoot, { recursive: true }),
      fs.mkdir(stagingDir, { recursive: true }),
      fs.mkdir(thumbnailsDir, { recursive: true }),
      fs.mkdir(previewsDir, { recursive: true })
    ]);

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    vi.stubEnv('COS_GALLERY_MODE', options.cosGalleryMode === false ? '0' : '1');
    vi.stubEnv('DERIVATIVE_MODE', options.derivativeMode ?? 'eager');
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
        width: 1000,
        height: 1500,
        takenAt: null,
        durationMs: mediaType === 'video' ? 4000 : null,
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
      const thumbPath = path.join(thumbnailsDir, targets?.thumbnailPath ?? getThumbnailRelativePath(relativePath));
      const previewPath = path.join(previewsDir, targets?.previewPath ?? getPreviewRelativePath(relativePath));
      await fs.mkdir(path.dirname(thumbPath), { recursive: true });
      await fs.mkdir(path.dirname(previewPath), { recursive: true });
      await fs.writeFile(thumbPath, 'thumb');
      await fs.writeFile(previewPath, 'preview');
      return { generatedThumbnail: true, generatedPreview: true };
    });
    generateThumbnailDerivativeMock.mockImplementation(async (
      _sourcePath: string,
      relativePath: string,
      _force = false,
      targets?: { thumbnailPath?: string }
    ) => {
      const thumbPath = path.join(thumbnailsDir, targets?.thumbnailPath ?? getThumbnailRelativePath(relativePath));
      await fs.mkdir(path.dirname(thumbPath), { recursive: true });
      await fs.writeFile(thumbPath, 'thumb');
      return { generatedThumbnail: true };
    });

    const { initializePersistentDatabase } = await import('../src/db/init-database.js');
    initializePersistentDatabase();

    const { databaseManager } = await import('../src/db/database.js');
    const {
      appSettingsRepository,
      folderScanStateRepository,
      imageRepository,
      postRepository
    } = await import('../src/db/repositories.js');
    const { derivativeMigrationService } = await import('../src/services/derivative-migration-service.js');
    const { scannerService } = await import('../src/services/scanner-service.js');

    activeDbClose = () => databaseManager.close();

    // Seed an empty creator row helper for archive catalog assertions.
    const seedCatalogCreator = (name: string) => {
      const now = new Date().toISOString();
      databaseManager.connection
        .prepare(
          `INSERT INTO archive_catalog_creators (
             canonical_name, normalized_name, preference, effective_rating,
             seed_source, seed_source_creator_id, created_at, updated_at
           ) VALUES (?, ?, 'liked', 'R15', 'test', ?, ?, ?)`
        )
        .run(name, name.toLocaleLowerCase(), `seed-${name}`, now, now);
    };

    const getPostItemPaths = (sourcePath: string): string[] => {
      const rows = databaseManager.connection
        .prepare(
          `SELECT i.relative_path
           FROM posts AS p
           JOIN post_items AS pi ON pi.post_id = p.id
           JOIN images AS i ON i.id = pi.image_id
           WHERE p.source_path = ? AND p.is_deleted = 0
           ORDER BY pi.position ASC`
        )
        .all(sourcePath) as Array<{ relative_path: string }>;
      return rows.map((row) => row.relative_path);
    };

    const getCatalogWorkState = (
      creatorRelPath: string,
      workRelPath: string
    ): { is_active: number; image_count: number } | undefined =>
      databaseManager.connection
        .prepare(
          `SELECT lw.is_active, lw.image_count
           FROM archive_catalog_local_works AS lw
           JOIN archive_catalog_local_creator_folders AS cf ON cf.id = lw.local_creator_folder_id
           WHERE cf.relative_path = ? AND lw.relative_path = ?`
        )
        .get(creatorRelPath, workRelPath) as { is_active: number; image_count: number } | undefined;

    const getFolderScanState = (folderPath: string): { file_count: number; signature: string } | undefined =>
      databaseManager.connection
        .prepare('SELECT file_count, signature FROM folder_scan_state WHERE folder_path = ?')
        .get(folderPath) as { file_count: number; signature: string } | undefined;

    return {
      root,
      galleryRoot,
      stagingDir,
      db: databaseManager.connection,
      appSettingsRepository,
      folderScanStateRepository,
      imageRepository,
      postRepository,
      derivativeMigrationService,
      scannerService,
      seedCatalogCreator,
      getPostItemPaths,
      getCatalogWorkState,
      getFolderScanState
    };
  }

  it('Scenario 1 (COS full whole-work): withholds stale absence, blocks cleanup/root-advance/catalog split-brain, and converges on next scan', async () => {
    const env = await setupIsolatedEnv('s1-cos-whole-work', { cosGalleryMode: true, derivativeMode: 'eager' });
    env.seedCatalogCreator('CreatorA');

    await createMediaFile(env.galleryRoot, 'CreatorA/Work1_A/01_A.jpg', 'img-a');
    await createMediaFile(env.galleryRoot, 'CreatorA/Work2/01_B.jpg', 'img-b');
    const initial = await env.scannerService.scanAllAndRefreshCatalog('initial');
    expect(initial.lastScan?.status).toBe('completed');
    expect(initial.discoveryTrusted).toBe(true);
    expect(initial.catalogError).toBeNull();
    expect(initial.archiveCatalog).not.toBeNull();
    expect(env.getCatalogWorkState('CreatorA', 'Work1_A')).toMatchObject({ is_active: 1, image_count: 1 });

    // Remove LAST_SUCCESSFUL_GALLERY_ROOT to verify a drifted scan does not advance it.
    env.appSettingsRepository.remove(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
    const cleanupSpy = vi.spyOn(env.derivativeMigrationService, 'cleanupStaleDerivatives');

    // Move Work1_A away before discovery and add a new file in Work2 to trigger derivatives.
    const work1Src = path.join(env.galleryRoot, 'CreatorA', 'Work1_A');
    const work1Stage = path.join(env.stagingDir, 'Work1_A');
    await fs.rename(work1Src, work1Stage);
    await createMediaFile(env.galleryRoot, 'CreatorA/Work2/02_new.jpg', 'img-new');

    const enteredDerivatives = createDeferred<void>();
    const releaseDerivatives = createDeferred<void>();
    const baseImpl = generateDerivativesMock.getMockImplementation()!;
    let barrierUsed = false;
    generateDerivativesMock.mockImplementation(async (sourcePath, relativePath, force, targets) => {
      if (!barrierUsed && relativePath === 'CreatorA/Work2/02_new.jpg') {
        barrierUsed = true;
        enteredDerivatives.resolve();
        await releaseDerivatives.promise;
      }
      return baseImpl(sourcePath, relativePath, force, targets);
    });

    const scanPromise = env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    await enteredDerivatives.promise;

    // Restore Work1_A while scan is paused in derivative phase.
    await fs.rename(work1Stage, work1Src);
    releaseDerivatives.resolve();

    const drifted = await scanPromise;
    expect(drifted.lastScan?.status).toBe('completed');
    expect(drifted.lastScan?.removed_files).toBe(0);
    expect(drifted.lastScan?.warning_count).toBeGreaterThanOrEqual(1);
    expect(drifted.lastScan?.discoveryTrusted).toBe(false);
    expect(drifted.discoveryTrusted).toBe(false);
    expect(drifted.archiveCatalog).toBeNull();
    expect(cleanupSpy).not.toHaveBeenCalled();
    expect(env.appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY)).toBeNull();
    expect(env.appSettingsRepository.get(SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY)).toBe('1');

    // Original A and its Post remain active & visible — zero gallery/catalog split-brain.
    expect(env.imageRepository.getByRelativePath('CreatorA/Work1_A/01_A.jpg')?.is_deleted).toBe(0);
    expect(env.postRepository.findBySourcePath('CreatorA/Work1_A')?.is_deleted).toBe(0);
    expect(env.postRepository.listFeed(1, 20).some((p) => p.sourcePath === 'CreatorA/Work1_A')).toBe(true);
    expect(env.getCatalogWorkState('CreatorA', 'Work1_A')).toMatchObject({ is_active: 1, image_count: 1 });

    // Next scan converges cleanly with trusted state, catalog refresh, root advance, and cleanup allowed.
    generateDerivativesMock.mockImplementation(baseImpl);
    const converged = await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    expect(converged.lastScan?.status).toBe('completed');
    expect(converged.lastScan?.discoveryTrusted).toBe(true);
    expect(converged.discoveryTrusted).toBe(true);
    expect(converged.archiveCatalog).not.toBeNull();
    expect(env.appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY)).not.toBeNull();
    expect(env.imageRepository.getByRelativePath('CreatorA/Work1_A/01_A.jpg')?.is_deleted).toBe(0);
    expect(env.getPostItemPaths('CreatorA/Work2')).toEqual(['CreatorA/Work2/01_B.jpg', 'CreatorA/Work2/02_new.jpg']);
    expect(env.getFolderScanState('CreatorA/Work1_A')?.file_count).toBe(1);
    expect(env.getFolderScanState('CreatorA/Work2')?.file_count).toBe(2);
  });

  it('Scenario 2 (Non-COS full scan): preserves restored image, clears stale scan state, blocks cleanup/root-advance, and converges via quick scan', async () => {
    const env = await setupIsolatedEnv('s2-noncos-full', { cosGalleryMode: false, derivativeMode: 'eager' });
    await createMediaFile(env.galleryRoot, 'album1/01_A.jpg', 'a');
    await createMediaFile(env.galleryRoot, 'album1/02_B.jpg', 'b');
    const initial = await env.scannerService.scanAll('initial');
    expect(initial?.status).toBe('completed');
    expect(env.getFolderScanState('album1')?.file_count).toBe(2);

    env.appSettingsRepository.remove(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
    const cleanupSpy = vi.spyOn(env.derivativeMigrationService, 'cleanupStaleDerivatives');

    const fileASrc = path.join(env.galleryRoot, 'album1', '01_A.jpg');
    const fileAStage = path.join(env.stagingDir, '01_A.jpg');
    await fs.rename(fileASrc, fileAStage);
    await createMediaFile(env.galleryRoot, 'album1/03_new.jpg', 'new');

    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const baseImpl = generateDerivativesMock.getMockImplementation()!;
    let barrierUsed = false;
    generateDerivativesMock.mockImplementation(async (sourcePath, relativePath, force, targets) => {
      if (!barrierUsed && relativePath === 'album1/03_new.jpg') {
        barrierUsed = true;
        entered.resolve();
        await release.promise;
      }
      return baseImpl(sourcePath, relativePath, force, targets);
    });

    const scanPromise = env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
    await entered.promise;
    await fs.rename(fileAStage, fileASrc);
    release.resolve();

    const drifted = await scanPromise;
    expect(drifted?.status).toBe('completed');
    expect(drifted?.removed_files).toBe(0);
    expect(drifted?.discoveryTrusted).toBe(false);
    expect(drifted?.warning_count).toBeGreaterThanOrEqual(1);
    expect(cleanupSpy).not.toHaveBeenCalled();
    expect(env.appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY)).toBeNull();
    expect(env.imageRepository.getByRelativePath('album1/01_A.jpg')?.is_deleted).toBe(0);
    expect(env.postRepository.findBySourcePath('album1/01_A.jpg')?.is_deleted).toBe(0);
    expect(env.postRepository.listFeed(1, 20).some((p) => p.sourcePath === 'album1/01_A.jpg')).toBe(true);
    // Must not store stale 2-file signature for album1.
    expect(env.getFolderScanState('album1')).toBeUndefined();

    // Quick follow-up scan converges cleanly to 3 files.
    generateDerivativesMock.mockImplementation(baseImpl);
    const converged = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
    expect(converged?.status).toBe('completed');
    expect(converged?.discoveryTrusted).toBe(true);
    expect(env.getFolderScanState('album1')?.file_count).toBe(3);
    expect(env.imageRepository.getByRelativePath('album1/01_A.jpg')?.is_deleted).toBe(0);
    expect(env.imageRepository.getByRelativePath('album1/03_new.jpg')?.is_deleted).toBe(0);
  });

  it('Scenario 3 (Incremental non-COS scan): withholds stale absence on restored file and converges on follow-up incremental scan', async () => {
    const env = await setupIsolatedEnv('s3-incremental-noncos', { cosGalleryMode: false, derivativeMode: 'eager' });
    await createMediaFile(env.galleryRoot, 'album1/01_A.jpg', 'a');
    await createMediaFile(env.galleryRoot, 'album1/02_B.jpg', 'b');
    const initial = await env.scannerService.scanAll('initial');
    expect(initial?.status).toBe('completed');

    const fileASrc = path.join(env.galleryRoot, 'album1', '01_A.jpg');
    const fileAStage = path.join(env.stagingDir, '01_A.jpg');
    await fs.rename(fileASrc, fileAStage);
    await createMediaFile(env.galleryRoot, 'album1/03_new.jpg', 'new');

    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const baseImpl = generateDerivativesMock.getMockImplementation()!;
    let barrierUsed = false;
    generateDerivativesMock.mockImplementation(async (sourcePath, relativePath, force, targets) => {
      if (!barrierUsed && relativePath === 'album1/03_new.jpg') {
        barrierUsed = true;
        entered.resolve();
        await release.promise;
      }
      return baseImpl(sourcePath, relativePath, force, targets);
    });

    const scanPromise = env.scannerService.scanChangedPaths(['album1/01_A.jpg', 'album1/03_new.jpg'], 'watcher');
    await entered.promise;
    await fs.rename(fileAStage, fileASrc);
    release.resolve();

    const drifted = await scanPromise;
    expect(drifted?.status).toBe('completed');
    expect(drifted?.removed_files).toBe(0);
    expect(drifted?.discoveryTrusted).toBe(false);
    expect(drifted?.warning_count).toBeGreaterThanOrEqual(1);
    expect(env.imageRepository.getByRelativePath('album1/01_A.jpg')?.is_deleted).toBe(0);
    expect(env.postRepository.findBySourcePath('album1/01_A.jpg')?.is_deleted).toBe(0);
    expect(env.getFolderScanState('album1')).toBeUndefined();

    // Follow-up incremental scan (or repair fallback) converges cleanly.
    generateDerivativesMock.mockImplementation(baseImpl);
    const converged = await env.scannerService.scanChangedPaths(['album1/01_A.jpg'], 'watcher');
    expect(converged?.status).toBe('completed');
    expect(converged?.discoveryTrusted).toBe(true);
    expect(env.getFolderScanState('album1')?.file_count).toBe(3);
    expect(env.imageRepository.getByRelativePath('album1/01_A.jpg')?.is_deleted).toBe(0);
    expect(env.imageRepository.getByRelativePath('album1/03_new.jpg')?.is_deleted).toBe(0);
  });

  it('Scenario 4 (COS work-scoped scan): defers post topology until pre-commit revalidation, preserves restored item in post_items, and still deletes genuinely absent items', async () => {
    const env = await setupIsolatedEnv('s4-cos-work-scoped', { cosGalleryMode: true, derivativeMode: 'eager' });
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/01_A.jpg', 'a');
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/02_B.jpg', 'b');
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/03_C.jpg', 'c');
    const initial = await env.scannerService.scanAll('initial');
    expect(initial?.status).toBe('completed');
    expect(env.getPostItemPaths('CreatorA/Work1')).toEqual([
      'CreatorA/Work1/01_A.jpg',
      'CreatorA/Work1/02_B.jpg',
      'CreatorA/Work1/03_C.jpg'
    ]);

    const fileASrc = path.join(env.galleryRoot, 'CreatorA', 'Work1', '01_A.jpg');
    const fileAStage = path.join(env.stagingDir, '01_A.jpg');
    await fs.rename(fileASrc, fileAStage);
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/04_new.jpg', 'new');

    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const baseImpl = generateDerivativesMock.getMockImplementation()!;
    let barrierUsed = false;
    generateDerivativesMock.mockImplementation(async (sourcePath, relativePath, force, targets) => {
      if (!barrierUsed && relativePath === 'CreatorA/Work1/04_new.jpg') {
        barrierUsed = true;
        entered.resolve();
        await release.promise;
      }
      return baseImpl(sourcePath, relativePath, force, targets);
    });

    const scanPromise = env.scannerService.scanCosCreators(['CreatorA'], 'local-ingest', {
      workFolderName: 'Work1'
    });
    await entered.promise;

    // Crucial: work-scoped discovery must NOT have eagerly stripped 01_A from post_items yet!
    expect(env.getPostItemPaths('CreatorA/Work1')).toContain('CreatorA/Work1/01_A.jpg');

    await fs.rename(fileAStage, fileASrc);
    release.resolve();

    const drifted = await scanPromise;
    expect(drifted?.status).toBe('completed');
    expect(drifted?.removed_files).toBe(0);
    expect(drifted?.discoveryTrusted).toBe(false);
    expect(drifted?.warning_count).toBeGreaterThanOrEqual(1);
    expect(env.imageRepository.getByRelativePath('CreatorA/Work1/01_A.jpg')?.is_deleted).toBe(0);
    expect(env.getPostItemPaths('CreatorA/Work1')).toContain('CreatorA/Work1/01_A.jpg');
    expect(env.getFolderScanState('CreatorA/Work1')).toBeUndefined();

    // Next work-scoped scan converges all 4 items cleanly into post_items and scan state.
    generateDerivativesMock.mockImplementation(baseImpl);
    const converged = await env.scannerService.scanCosCreators(['CreatorA'], 'local-ingest', {
      workFolderName: 'Work1'
    });
    expect(converged?.status).toBe('completed');
    expect(converged?.discoveryTrusted).toBe(true);
    expect(env.getPostItemPaths('CreatorA/Work1')).toEqual([
      'CreatorA/Work1/01_A.jpg',
      'CreatorA/Work1/02_B.jpg',
      'CreatorA/Work1/03_C.jpg',
      'CreatorA/Work1/04_new.jpg'
    ]);
    expect(env.getFolderScanState('CreatorA/Work1')?.file_count).toBe(4);

    // Genuinely deleted file in work-scoped scan still commits soft-delete & topology update cleanly.
    await fs.rm(fileASrc);
    const genuineDelete = await env.scannerService.scanCosCreators(['CreatorA'], 'local-ingest', {
      workFolderName: 'Work1'
    });
    expect(genuineDelete?.status).toBe('completed');
    expect(genuineDelete?.discoveryTrusted).toBe(true);
    expect(genuineDelete?.removed_files).toBe(1);
    expect(env.imageRepository.getByRelativePath('CreatorA/Work1/01_A.jpg')?.is_deleted).toBe(1);
    expect(env.getPostItemPaths('CreatorA/Work1')).toEqual([
      'CreatorA/Work1/02_B.jpg',
      'CreatorA/Work1/03_C.jpg',
      'CreatorA/Work1/04_new.jpg'
    ]);
  });

  it('Scenario 5 (COS lazy cross-folder discovery window): blocks stale commit with 0 derivative jobs and prevents catalog split-brain', async () => {
    const env = await setupIsolatedEnv('s5-cos-lazy-discovery', { cosGalleryMode: true, derivativeMode: 'lazy' });
    env.seedCatalogCreator('CreatorA');
    env.seedCatalogCreator('CreatorB');

    await createMediaFile(env.galleryRoot, 'CreatorA/Work1_A/01_A.jpg', 'a');
    await createMediaFile(env.galleryRoot, 'CreatorA/Work2/01_B.jpg', 'b');
    await createMediaFile(env.galleryRoot, 'CreatorB/Work3/01_C.jpg', 'c');

    const initial = await env.scannerService.scanAllAndRefreshCatalog('initial');
    expect(initial.lastScan?.status).toBe('completed');
    expect(initial.discoveryTrusted).toBe(true);
    expect(generateDerivativesMock).not.toHaveBeenCalled();

    const cleanupSpy = vi.spyOn(env.derivativeMigrationService, 'cleanupStaleDerivatives');
    const work1Src = path.join(env.galleryRoot, 'CreatorA', 'Work1_A');
    const work1Stage = path.join(env.stagingDir, 'Work1_A');
    await fs.rename(work1Src, work1Stage);

    // Pause discovery right when entering CreatorB (after CreatorA was already scanned without Work1_A).
    const enteredCreatorB = createDeferred<void>();
    const releaseCreatorB = createDeferred<void>();
    const creatorBPath = path.join(env.galleryRoot, 'CreatorB');
    const origReaddir = fs.readdir.bind(fs);
    let intercepted = false;
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation((async (targetPath: Parameters<typeof fs.readdir>[0], opts?: Parameters<typeof fs.readdir>[1]) => {
      if (!intercepted && typeof targetPath === 'string' && path.resolve(targetPath) === path.resolve(creatorBPath)) {
        intercepted = true;
        enteredCreatorB.resolve();
        await releaseCreatorB.promise;
      }
      return origReaddir(targetPath, opts as never);
    }) as typeof fs.readdir);

    const scanPromise = env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    await enteredCreatorB.promise;
    await fs.rename(work1Stage, work1Src);
    releaseCreatorB.resolve();

    const drifted = await scanPromise;
    readdirSpy.mockRestore();

    expect(generateDerivativesMock).not.toHaveBeenCalled();
    expect(drifted.lastScan?.status).toBe('completed');
    expect(drifted.lastScan?.removed_files).toBe(0);
    expect(drifted.lastScan?.discoveryTrusted).toBe(false);
    expect(drifted.discoveryTrusted).toBe(false);
    expect(drifted.archiveCatalog).toBeNull();
    expect(cleanupSpy).not.toHaveBeenCalled();
    expect(env.imageRepository.getByRelativePath('CreatorA/Work1_A/01_A.jpg')?.is_deleted).toBe(0);
    expect(env.postRepository.findBySourcePath('CreatorA/Work1_A')?.is_deleted).toBe(0);

    // Follow-up lazy scan converges cleanly.
    const converged = await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    expect(converged.lastScan?.status).toBe('completed');
    expect(converged.discoveryTrusted).toBe(true);
    expect(converged.archiveCatalog).not.toBeNull();
    expect(env.imageRepository.getByRelativePath('CreatorA/Work1_A/01_A.jpg')?.is_deleted).toBe(0);
  });

  it('Scenario 6 (COS full partial-work): avoids POST_ITEM_ACTIVE_OWNER_CONFLICT crash and cleanly converges partial writes on next quick scan', async () => {
    const env = await setupIsolatedEnv('s6-cos-partial-work', { cosGalleryMode: true, derivativeMode: 'eager' });
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/01_A.jpg', 'a');
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/02_B.jpg', 'b');
    const initial = await env.scannerService.scanAll('initial');
    expect(initial?.status).toBe('completed');

    const fileASrc = path.join(env.galleryRoot, 'CreatorA', 'Work1', '01_A.jpg');
    const fileAStage = path.join(env.stagingDir, '01_A.jpg');
    await fs.rename(fileASrc, fileAStage);
    await createMediaFile(env.galleryRoot, 'CreatorA/Work1/03_new.jpg', 'new');

    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const baseImpl = generateDerivativesMock.getMockImplementation()!;
    let barrierUsed = false;
    generateDerivativesMock.mockImplementation(async (sourcePath, relativePath, force, targets) => {
      if (!barrierUsed && relativePath === 'CreatorA/Work1/03_new.jpg') {
        barrierUsed = true;
        entered.resolve();
        await release.promise;
      }
      return baseImpl(sourcePath, relativePath, force, targets);
    });

    const scanPromise = env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    await entered.promise;
    await fs.rename(fileAStage, fileASrc);
    release.resolve();

    const drifted = await scanPromise;
    // Previously crashed with POST_ITEM_ACTIVE_OWNER_CONFLICT; now completes cleanly with untrusted warning.
    expect(drifted.lastScan?.status).toBe('completed');
    expect(drifted.lastScan?.error_text ?? '').not.toContain('POST_ITEM_ACTIVE_OWNER_CONFLICT');
    expect(drifted.lastScan?.discoveryTrusted).toBe(false);
    expect(drifted.discoveryTrusted).toBe(false);
    expect(drifted.archiveCatalog).toBeNull();
    expect(env.imageRepository.getByRelativePath('CreatorA/Work1/01_A.jpg')?.is_deleted).toBe(0);
    expect(env.getPostItemPaths('CreatorA/Work1')).toEqual(['CreatorA/Work1/01_A.jpg', 'CreatorA/Work1/02_B.jpg']);
    expect(env.imageRepository.getByRelativePath('CreatorA/Work1/03_new.jpg')?.is_deleted).toBe(0);
    expect(env.getFolderScanState('CreatorA/Work1')).toBeUndefined();

    // Next quick scan cleanly converges all 3 items into post_items and scan state.
    generateDerivativesMock.mockImplementation(baseImpl);
    const converged = await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    expect(converged.lastScan?.status).toBe('completed');
    expect(converged.discoveryTrusted).toBe(true);
    expect(converged.archiveCatalog).not.toBeNull();
    expect(env.getPostItemPaths('CreatorA/Work1')).toEqual([
      'CreatorA/Work1/01_A.jpg',
      'CreatorA/Work1/02_B.jpg',
      'CreatorA/Work1/03_new.jpg'
    ]);
    expect(env.getFolderScanState('CreatorA/Work1')?.file_count).toBe(3);
  });

  it('Nested subdirectories (COS & non-COS): preserves deeply nested restored media and converges on next scan', async () => {
    const env = await setupIsolatedEnv('s7-nested-cos', { cosGalleryMode: true, derivativeMode: 'eager' });
    await createMediaFile(env.galleryRoot, 'CreatorA/WorkNested/sub/deep/01_nested.jpg', 'nested');
    await createMediaFile(env.galleryRoot, 'CreatorA/WorkKeep/01_keep.jpg', 'keep');
    const initial = await env.scannerService.scanAll('initial');
    expect(initial?.status).toBe('completed');

    // Temporarily move only the nested subdir inside WorkNested (leaving WorkNested empty during discovery).
    const subSrc = path.join(env.galleryRoot, 'CreatorA', 'WorkNested', 'sub');
    const subStage = path.join(env.stagingDir, 'sub');
    await fs.rename(subSrc, subStage);
    await createMediaFile(env.galleryRoot, 'CreatorA/WorkKeep/02_new.jpg', 'new');

    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const baseImpl = generateDerivativesMock.getMockImplementation()!;
    let barrierUsed = false;
    generateDerivativesMock.mockImplementation(async (sourcePath, relativePath, force, targets) => {
      if (!barrierUsed && relativePath === 'CreatorA/WorkKeep/02_new.jpg') {
        barrierUsed = true;
        entered.resolve();
        await release.promise;
      }
      return baseImpl(sourcePath, relativePath, force, targets);
    });

    const scanPromise = env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
    await entered.promise;
    await fs.rename(subStage, subSrc);
    release.resolve();

    const drifted = await scanPromise;
    expect(drifted?.status).toBe('completed');
    expect(drifted?.discoveryTrusted).toBe(false);
    expect(drifted?.removed_files).toBe(0);
    expect(env.imageRepository.getByRelativePath('CreatorA/WorkNested/sub/deep/01_nested.jpg')?.is_deleted).toBe(0);
    expect(env.postRepository.findBySourcePath('CreatorA/WorkNested')?.is_deleted).toBe(0);

    generateDerivativesMock.mockImplementation(baseImpl);
    const converged = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
    expect(converged?.status).toBe('completed');
    expect(converged?.discoveryTrusted).toBe(true);
    expect(env.getFolderScanState('CreatorA/WorkNested')?.file_count).toBe(1);
    expect(env.getFolderScanState('CreatorA/WorkKeep')?.file_count).toBe(2);
  });

  it('I/O error fail-closed during pre-commit revalidation (full scan): blocks deletions with R5 DISCOVERY_IO_ERROR and converges once recovered', async () => {
    const fullEnv = await setupIsolatedEnv('s8-io-failclosed-full', { cosGalleryMode: true, derivativeMode: 'eager' });
    await createMediaFile(fullEnv.galleryRoot, 'CreatorA/Work1/01_A.jpg', 'a');
    await createMediaFile(fullEnv.galleryRoot, 'CreatorA/Work1/02_B.jpg', 'b');
    expect((await fullEnv.scannerService.scanAll('initial'))?.status).toBe('completed');

    fullEnv.appSettingsRepository.remove(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
    const cleanupSpy = vi.spyOn(fullEnv.derivativeMigrationService, 'cleanupStaleDerivatives');

    const targetAbs = path.join(fullEnv.galleryRoot, 'CreatorA', 'Work1', '01_A.jpg');
    await fs.rm(targetAbs);
    await createMediaFile(fullEnv.galleryRoot, 'CreatorA/Work1/03_new.jpg', 'new');

    let injectIoError = false;
    const origLstat = fs.lstat.bind(fs);
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation((async (p: Parameters<typeof fs.lstat>[0], opts?: Parameters<typeof fs.lstat>[1]) => {
      if (injectIoError && typeof p === 'string' && path.resolve(p) === path.resolve(targetAbs)) {
        const err = Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' });
        throw err;
      }
      return origLstat(p, opts as never);
    }) as typeof fs.lstat);

    const baseImpl = generateDerivativesMock.getMockImplementation()!;
    generateDerivativesMock.mockImplementation(async (sourcePath, relativePath, force, targets) => {
      injectIoError = true;
      return baseImpl(sourcePath, relativePath, force, targets);
    });

    const fullBlocked = await fullEnv.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    lstatSpy.mockRestore();

    expect(fullBlocked.lastScan?.status).toBe('failed');
    expect(fullBlocked.lastScan?.safetyGuard?.blocked).toBe(true);
    expect(fullBlocked.lastScan?.safetyGuard?.rule).toBe('R5');
    expect(fullBlocked.lastScan?.safetyGuard?.code).toBe('DISCOVERY_IO_ERROR');
    expect(fullBlocked.lastScan?.discoveryTrusted).toBe(false);
    expect(fullBlocked.discoveryTrusted).toBe(false);
    expect(fullBlocked.archiveCatalog).toBeNull();
    expect(cleanupSpy).not.toHaveBeenCalled();
    expect(fullEnv.appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY)).toBeNull();
    expect(fullEnv.imageRepository.getByRelativePath('CreatorA/Work1/01_A.jpg')?.is_deleted).toBe(0);

    // Once I/O recovers, follow-up scan converges cleanly.
    generateDerivativesMock.mockImplementation(baseImpl);
    const fullConverged = await fullEnv.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    expect(fullConverged.lastScan?.status).toBe('completed');
    expect(fullConverged.discoveryTrusted).toBe(true);
    expect(fullEnv.imageRepository.getByRelativePath('CreatorA/Work1/01_A.jpg')?.is_deleted).toBe(1);
  });

  it('I/O error fail-closed during pre-commit revalidation (incremental scan): blocks deletions with R5 DISCOVERY_IO_ERROR', async () => {
    const incEnv = await setupIsolatedEnv('s8-io-failclosed-inc', { cosGalleryMode: false, derivativeMode: 'eager' });
    await createMediaFile(incEnv.galleryRoot, 'album1/01_A.jpg', 'a');
    await createMediaFile(incEnv.galleryRoot, 'album1/02_B.jpg', 'b');
    expect((await incEnv.scannerService.scanAll('initial'))?.status).toBe('completed');

    const incTargetAbs = path.join(incEnv.galleryRoot, 'album1', '01_A.jpg');
    await fs.rm(incTargetAbs);
    await createMediaFile(incEnv.galleryRoot, 'album1/03_new.jpg', 'new');

    let injectIncIo = false;
    const origIncLstat = fs.lstat.bind(fs);
    const incLstatSpy = vi.spyOn(fs, 'lstat').mockImplementation((async (p: Parameters<typeof fs.lstat>[0], opts?: Parameters<typeof fs.lstat>[1]) => {
      if (injectIncIo && typeof p === 'string' && path.resolve(p) === path.resolve(incTargetAbs)) {
        throw Object.assign(new Error('EIO: i/o error, lstat'), { code: 'EIO' });
      }
      return origIncLstat(p, opts as never);
    }) as typeof fs.lstat);

    const incBaseImpl = generateDerivativesMock.getMockImplementation()!;
    generateDerivativesMock.mockImplementation(async (sourcePath, relativePath, force, targets) => {
      injectIncIo = true;
      return incBaseImpl(sourcePath, relativePath, force, targets);
    });

    const incBlocked = await incEnv.scannerService.scanChangedPaths(['album1/01_A.jpg', 'album1/03_new.jpg'], 'watcher');
    incLstatSpy.mockRestore();

    expect(incBlocked?.status).toBe('failed');
    expect(incBlocked?.safetyGuard?.blocked).toBe(true);
    expect(incBlocked?.safetyGuard?.rule).toBe('R5');
    expect(incBlocked?.safetyGuard?.code).toBe('DISCOVERY_IO_ERROR');
    expect(incBlocked?.discoveryTrusted).toBe(false);
    expect(incEnv.imageRepository.getByRelativePath('album1/01_A.jpg')?.is_deleted).toBe(0);
  });

  it('Wave 5C RED LINE 2 cancel regression, empty-folder genuine delete, and excluded-folder soft-delete remain intact', async () => {
    const env = await setupIsolatedEnv('s9-redline2-and-exclusions', { cosGalleryMode: true, derivativeMode: 'eager' });
    await createMediaFile(env.galleryRoot, 'CreatorA/WorkEmptyDir/01_gone.jpg', 'gone');
    await createMediaFile(env.galleryRoot, 'CreatorA/WorkKeep/01_keep.jpg', 'keep');
    await createMediaFile(env.galleryRoot, 'CreatorExcluded/WorkEx/01_ex.jpg', 'ex');
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    // 1. Cancel during derivative phase still discards 100% of DeferredAbsencePlan (RED LINE 2).
    await fs.rm(path.join(env.galleryRoot, 'CreatorA', 'WorkEmptyDir', '01_gone.jpg'));
    await createMediaFile(env.galleryRoot, 'CreatorA/WorkKeep/02_new.jpg', 'new');

    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const baseImpl = generateDerivativesMock.getMockImplementation()!;
    let barrierUsed = false;
    generateDerivativesMock.mockImplementation(async (sourcePath, relativePath, force, targets) => {
      if (!barrierUsed && relativePath === 'CreatorA/WorkKeep/02_new.jpg') {
        barrierUsed = true;
        entered.resolve();
        await release.promise;
      }
      return baseImpl(sourcePath, relativePath, force, targets);
    });

    const cancelledScanPromise = env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
    await entered.promise;
    const opId = env.scannerService.getProgress().operation?.id;
    expect(opId).toBeTruthy();
    env.scannerService.controlOperation(opId!, 'cancel');
    release.resolve();

    const cancelled = await cancelledScanPromise;
    expect(cancelled?.status).toBe('cancelled');
    expect(cancelled?.discoveryTrusted).toBe(false);
    expect(env.imageRepository.getByRelativePath('CreatorA/WorkEmptyDir/01_gone.jpg')?.is_deleted).toBe(0);

    // 2. Genuine deletion (leaving empty WorkEmptyDir directory on disk) AND excluded folder (files still on disk)
    // both commit cleanly without false-positive drift blocking.
    generateDerivativesMock.mockImplementation(baseImpl);
    env.appSettingsRepository.set(EXCLUDED_FOLDERS_SETTING_KEY, 'CreatorExcluded');
    const finalScan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
    expect(finalScan?.status).toBe('completed');
    expect(finalScan?.discoveryTrusted).toBe(true);
    expect(env.imageRepository.getByRelativePath('CreatorA/WorkEmptyDir/01_gone.jpg')?.is_deleted).toBe(1);
    expect(env.postRepository.findBySourcePath('CreatorA/WorkEmptyDir')?.is_deleted).toBe(1);
    expect(env.imageRepository.getByRelativePath('CreatorExcluded/WorkEx/01_ex.jpg')?.is_deleted).toBe(1);
    expect(env.postRepository.findBySourcePath('CreatorExcluded/WorkEx')?.is_deleted).toBe(1);
  });
});
