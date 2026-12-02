import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type AppConfigModule = typeof import('../src/config/env.js');
type DatabaseModule = typeof import('../src/db/database.js');
type RepositoriesModule = typeof import('../src/db/repositories.js');
type ScannerServiceModule = typeof import('../src/services/scanner-service.js');
type PlaceServiceModule = typeof import('../src/services/place-service.js');

const generateThumbnailDerivativeMock = vi.fn();
const generateDerivativesMock = vi.fn();
const readMediaMetadataMock = vi.fn();

describe.sequential('scanner batched write transactions', () => {
  let tempRoot = '';
  let appConfig: AppConfigModule['appConfig'];
  let databaseManager: DatabaseModule['databaseManager'];
  let folderRepository: RepositoriesModule['folderRepository'];
  let imageRepository: RepositoriesModule['imageRepository'];
  let postRepository: RepositoriesModule['postRepository'];
  let placeRepository: RepositoriesModule['placeRepository'];
  let folderScanStateRepository: RepositoriesModule['folderScanStateRepository'];
  let maintenanceRepository: RepositoriesModule['maintenanceRepository'];
  let scannerService: ScannerServiceModule['scannerService'];
  let placeResolutionService: PlaceServiceModule['placeResolutionService'];

  async function initFixture(scanMediaErrorMode: 'skip' | 'fail' = 'skip'): Promise<void> {
    databaseManager?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    generateThumbnailDerivativeMock.mockReset();
    generateDerivativesMock.mockReset();
    readMediaMetadataMock.mockReset();

    await fs.rm(tempRoot, { recursive: true, force: true });
    await fs.mkdir(tempRoot, { recursive: true });

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '0');
    vi.stubEnv('DERIVATIVE_MODE', 'lazy');
    vi.stubEnv('SCAN_MEDIA_ERROR_MODE', scanMediaErrorMode);
    vi.stubEnv('DATA_ROOT', path.join(tempRoot, 'data'));
    vi.stubEnv('GALLERY_ROOT', path.join(tempRoot, 'gallery'));
    vi.stubEnv('DB_DIR', path.join(tempRoot, 'db'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(tempRoot, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(tempRoot, 'previews'));

    vi.doMock('../src/services/derivative-service.js', () => ({
      generateDerivatives: generateDerivativesMock,
      generateThumbnailDerivative: generateThumbnailDerivativeMock,
      readMediaMetadata: readMediaMetadataMock
    }));

    ({ appConfig } = await import('../src/config/env.js'));
    ({ databaseManager } = await import('../src/db/database.js'));
    ({
      folderRepository,
      imageRepository,
      postRepository,
      placeRepository,
      folderScanStateRepository,
      maintenanceRepository
    } = await import('../src/db/repositories.js'));
    ({ scannerService } = await import('../src/services/scanner-service.js'));
    ({ placeResolutionService } = await import('../src/services/place-service.js'));

    await Promise.all([
      fs.mkdir(appConfig.galleryRoot, { recursive: true }),
      fs.mkdir(appConfig.thumbnailsDir, { recursive: true }),
      fs.mkdir(appConfig.previewsDir, { recursive: true })
    ]);
    maintenanceRepository.resetLibraryIndex();

    readMediaMetadataMock.mockImplementation(async () => ({
      width: 1200,
      height: 1600,
      displayOrientation: 1,
      durationMs: null,
      isAnimated: false,
      playbackStrategy: 'preview',
      takenAt: null,
      exif: null
    }));
  }

  function trackTransactions() {
    const db = databaseManager.connection;
    const origExec = db.exec.bind(db);
    let beginImmediateCount = 0;
    let savepointCount = 0;
    let rollbackCount = 0;
    const execSpy = vi.spyOn(db, 'exec').mockImplementation((sql: string) => {
      const upper = sql.trim().toUpperCase();
      if (upper === 'BEGIN IMMEDIATE') beginImmediateCount += 1;
      if (upper.startsWith('SAVEPOINT ')) savepointCount += 1;
      if (upper === 'ROLLBACK') rollbackCount += 1;
      return origExec(sql);
    });
    return {
      get beginImmediateCount() {
        return beginImmediateCount;
      },
      get savepointCount() {
        return savepointCount;
      },
      get rollbackCount() {
        return rollbackCount;
      },
      reset() {
        beginImmediateCount = 0;
        savepointCount = 0;
        rollbackCount = 0;
      },
      restore() {
        execSpy.mockRestore();
      }
    };
  }

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-scan-batch-tx-'));
  });

  beforeEach(async () => {
    await initFixture('skip');
  });

  afterAll(async () => {
    databaseManager?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('commits a 25-file directory in a single folder-level write transaction without holding transactions across await', async () => {
    const folderDir = path.join(appConfig.galleryRoot, 'synthetic-album');
    await fs.mkdir(folderDir, { recursive: true });
    for (let i = 1; i <= 25; i += 1) {
      await fs.writeFile(path.join(folderDir, `photo-${String(i).padStart(3, '0')}.jpg`), `bytes-${i}`);
    }

    let sawActiveTransactionDuringAwait = false;
    readMediaMetadataMock.mockImplementation(async () => {
      if (databaseManager.connection.isTransaction) {
        sawActiveTransactionDuringAwait = true;
      }
      await Promise.resolve();
      if (databaseManager.connection.isTransaction) {
        sawActiveTransactionDuringAwait = true;
      }
      return {
        width: 1200,
        height: 1600,
        displayOrientation: 1,
        durationMs: null,
        isAnimated: false,
        playbackStrategy: 'preview',
        takenAt: null,
        exif: null
      };
    });

    const tracker = trackTransactions();
    try {
      const scan = await scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(scan?.status).toBe('completed');
      expect(scan?.new_files).toBe(25);
      expect(sawActiveTransactionDuringAwait).toBe(false);
      // Previously 25 files caused 50-75+ top-level BEGIN IMMEDIATE transactions (post + assignPlace per file).
      // Batched folder commit executes 1 BEGIN IMMEDIATE for all 25 files (+ deferred-absence + library-identity commits = 3 total).
      expect(tracker.beginImmediateCount).toBeLessThanOrEqual(3);
      expect(tracker.beginImmediateCount).toBeGreaterThanOrEqual(1);
    } finally {
      tracker.restore();
    }

    const folder = folderRepository.getByFolderPath('synthetic-album');
    expect(folder).toBeDefined();
    expect(imageRepository.countByFolder(folder!.id)).toBe(25);
    expect(folder!.avatar_image_id).not.toBeNull();
    expect(folderScanStateRepository.getAll().map((s) => s.folder_path)).toContain('synthetic-album');
    expect(databaseManager.connection.isTransaction).toBe(false);
  });

  it('commits folders larger than 100 files in bounded 100-file chunks', async () => {
    const folderDir = path.join(appConfig.galleryRoot, 'large-album');
    await fs.mkdir(folderDir, { recursive: true });
    for (let i = 1; i <= 120; i += 1) {
      await fs.writeFile(path.join(folderDir, `img-${String(i).padStart(3, '0')}.jpg`), `data-${i}`);
    }

    const tracker = trackTransactions();
    try {
      const scan = await scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(scan?.status).toBe('completed');
      expect(scan?.new_files).toBe(120);
      // 120 files = 2 chunks (100 + 20) + deferred-absence + library-identity commits = 4 total (down from 240-360+).
      expect(tracker.beginImmediateCount).toBeLessThanOrEqual(4);
      expect(tracker.beginImmediateCount).toBeGreaterThanOrEqual(2);
    } finally {
      tracker.restore();
    }

    const folder = folderRepository.getByFolderPath('large-album');
    expect(imageRepository.countByFolder(folder!.id)).toBe(120);
  });

  it('executes zero write transactions for unchanged no-GPS images even when folder shortcut is bypassed', async () => {
    const folderDir = path.join(appConfig.galleryRoot, 'no-gps-album');
    await fs.mkdir(folderDir, { recursive: true });
    for (let i = 1; i <= 15; i += 1) {
      await fs.writeFile(path.join(folderDir, `still-${String(i).padStart(2, '0')}.jpg`), `unchanged-${i}`);
    }

    const initial = await scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
    expect(initial?.status).toBe('completed');
    expect(initial?.new_files).toBe(15);

    const folder = folderRepository.getByFolderPath('no-gps-album')!;
    const images = databaseManager.connection
      .prepare('SELECT * FROM images WHERE folder_id = ? ORDER BY id')
      .all(folder.id) as unknown as Array<ReturnType<typeof imageRepository.getById> & object>;
    expect(images).toHaveLength(15);
    expect(images.every((img) => img.place_id === null)).toBe(true);

    // 1. Direct placeResolutionService.resolveImage & imageRepository.assignPlace(id, null) are no-ops
    const tracker = trackTransactions();
    try {
      for (const img of images) {
        expect(placeResolutionService.resolveImage(img)).toBeNull();
        imageRepository.assignPlace(img.id, null);
      }
      expect(tracker.beginImmediateCount).toBe(0);
      expect(tracker.savepointCount).toBe(0);

      // 2. Full re-scan with repairUnchangedDerivatives: true bypasses folder signature shortcut,
      //    so every single file runs through prepareImageFile. Zero image/place write transactions should happen!
      const assignPlaceSpy = vi.spyOn(imageRepository, 'assignPlace');
      const upsertSpy = vi.spyOn(imageRepository, 'upsert');
      const refreshSpy = vi.spyOn(imageRepository, 'refreshIndexed');
      const rescan = await scannerService.scanAll('manual', {
        repairUnchangedDerivatives: true
      });
      expect(rescan?.status).toBe('completed');
      expect(rescan?.new_files).toBe(0);
      expect(rescan?.updated_files).toBe(0);
      expect(assignPlaceSpy).not.toHaveBeenCalled();
      expect(upsertSpy).not.toHaveBeenCalled();
      expect(refreshSpy).not.toHaveBeenCalled();
      // Only scan-level deferred-absence + library-identity transactions (<= 2), zero chunk/image transactions
      // (previously 15 separate BEGIN IMMEDIATE transactions from assignPlace(id, null)!).
      expect(tracker.beginImmediateCount).toBeLessThanOrEqual(2);
      expect(tracker.savepointCount).toBe(0);
      assignPlaceSpy.mockRestore();
      upsertSpy.mockRestore();
      refreshSpy.mockRestore();
    } finally {
      tracker.restore();
    }

    // 3. Clearing a non-null place_id MUST still write and clear both image and post
    const place = placeRepository.upsertCity({
      geonamesId: 900001,
      displayName: 'Synthetic City',
      slug: 'synthetic-city',
      latitude: 35.0,
      longitude: 135.0,
      cityName: 'Synthetic City',
      admin1Name: null,
      countryName: 'Syntheticland',
      countryCode: 'SY',
      confidence: 0.9
    });
    const targetImage = images[0]!;
    imageRepository.assignPlace(targetImage.id, place.id);
    expect(imageRepository.getById(targetImage.id)?.place_id).toBe(place.id);
    expect(postRepository.findByImageId(targetImage.id)?.place_id).toBe(place.id);

    imageRepository.assignPlace(targetImage.id, null);
    expect(imageRepository.getById(targetImage.id)?.place_id).toBeNull();
    expect(postRepository.findByImageId(targetImage.id)?.place_id).toBeNull();
  });

  it('rolls back the entire chunk atomically on a DB write failure in fail mode', async () => {
    await initFixture('fail');
    const folderDir = path.join(appConfig.galleryRoot, 'strict-album');
    await fs.mkdir(folderDir, { recursive: true });
    for (let i = 1; i <= 5; i += 1) {
      await fs.writeFile(path.join(folderDir, `0${i}.jpg`), `strict-${i}`);
    }

    const origUpsert = imageRepository.upsert.bind(imageRepository);
    let calls = 0;
    const upsertSpy = vi.spyOn(imageRepository, 'upsert').mockImplementation((input) => {
      calls += 1;
      if (calls === 3) {
        throw new Error('synthetic strict db failure on file 3');
      }
      return origUpsert(input);
    });

    const tracker = trackTransactions();
    try {
      const scan = await scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(scan?.status).toBe('failed');
      expect(scan?.error_text).toContain('synthetic strict db failure on file 3');
      expect(tracker.rollbackCount).toBeGreaterThanOrEqual(1);
    } finally {
      upsertSpy.mockRestore();
      tracker.restore();
    }

    const folder = folderRepository.getByFolderPath('strict-album');
    expect(folder).toBeDefined();
    // Files 1 and 2 from the same chunk were rolled back atomically when file 3 failed!
    expect(imageRepository.countByFolder(folder!.id)).toBe(0);
    expect(databaseManager.connection.isTransaction).toBe(false);
  });

  it('preserves skip-mode error semantics when a single file fails during batch commit without re-invoking the failing file', async () => {
    const folderDir = path.join(appConfig.galleryRoot, 'skip-album');
    await fs.mkdir(folderDir, { recursive: true });
    for (let i = 1; i <= 5; i += 1) {
      await fs.writeFile(path.join(folderDir, `0${i}.jpg`), `skip-${i}`);
    }

    const origUpsert = imageRepository.upsert.bind(imageRepository);
    let failTriggered = 0;
    const upsertSpy = vi.spyOn(imageRepository, 'upsert').mockImplementation((input) => {
      if (input.filename === '03.jpg') {
        failTriggered += 1;
        throw new Error('synthetic skip db failure on 03.jpg');
      }
      return origUpsert(input);
    });

    try {
      const scan = await scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(scan?.status).toBe('completed_with_errors');
      expect(scan?.error_text).toContain('synthetic skip db failure on 03.jpg');
      expect(scan?.new_files).toBe(4);
      // The failing item must not be re-invoked on chunk retry.
      expect(failTriggered).toBe(1);
    } finally {
      upsertSpy.mockRestore();
    }

    const folder = folderRepository.getByFolderPath('skip-album');
    expect(folder).toBeDefined();
    expect(imageRepository.countByFolder(folder!.id)).toBe(4);
    expect(imageRepository.getByRelativePath('skip-album/03.jpg')).toBeUndefined();
    // Folder had errors so folder_scan_state must not be persisted for this folder.
    expect(folderScanStateRepository.getAll().map((s) => s.folder_path)).not.toContain('skip-album');
    expect(databaseManager.connection.isTransaction).toBe(false);
  });
});
