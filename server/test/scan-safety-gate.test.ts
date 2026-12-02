import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestTestApp } from './http-test-utils.js';

const generateThumbnailDerivativeMock = vi.fn();
const generateDerivativesMock = vi.fn();
const readMediaMetadataMock = vi.fn();

async function createMediaFile(galleryRoot: string, relativePath: string, content = 'synthetic-jpeg'): Promise<string> {
  const absolutePath = path.join(galleryRoot, relativePath);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, content);
  return absolutePath;
}

describe.sequential('W1-S1A read-only storage probe, root identity preflight & deferred-absence scan safety gate', () => {
  let tempRoot = '';

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-w1-s1a-'));
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
    generateThumbnailDerivativeMock.mockReset();
    generateDerivativesMock.mockReset();
    readMediaMetadataMock.mockReset();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  async function setupIsolatedEnv(name: string, options: {
    cosGalleryMode?: boolean;
    createGalleryRoot?: boolean;
    createCacheDirs?: boolean;
    scanMediaErrorMode?: 'skip' | 'fail';
  } = {}) {
    const root = path.join(tempRoot, `${name}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    const dataRoot = path.join(root, 'data');
    const dbDir = path.join(dataRoot, 'db');
    const galleryRoot = path.join(root, 'gallery');
    const thumbnailsDir = path.join(dataRoot, 'thumbnails');
    const previewsDir = path.join(dataRoot, 'previews');

    await fs.mkdir(dbDir, { recursive: true });
    if (options.createGalleryRoot !== false) {
      await fs.mkdir(galleryRoot, { recursive: true });
    }
    if (options.createCacheDirs !== false) {
      await fs.mkdir(thumbnailsDir, { recursive: true });
      await fs.mkdir(previewsDir, { recursive: true });
    }

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    vi.stubEnv('COS_GALLERY_MODE', options.cosGalleryMode === false ? '0' : '1');
    vi.stubEnv('SCAN_MEDIA_ERROR_MODE', options.scanMediaErrorMode ?? 'skip');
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
    generateDerivativesMock.mockImplementation(async (_sourcePath: string, relativePath: string) => {
      const mediaType = getMediaTypeFromExtension(path.extname(relativePath));
      return {
        width: 1200,
        height: 1600,
        takenAt: null,
        durationMs: mediaType === 'video' ? 5000 : null,
        mediaType,
        playbackStrategy: 'preview',
        isAnimated: false,
        thumbnailPath: getThumbnailRelativePath(relativePath),
        previewPath: getPreviewRelativePath(relativePath, mediaType),
        generatedThumbnail: true,
        generatedPreview: true
      };
    });
    generateThumbnailDerivativeMock.mockImplementation(async (_sourcePath: string, relativePath: string) => ({
      thumbnailPath: getThumbnailRelativePath(relativePath),
      generatedThumbnail: true
    }));

    const { initializePersistentDatabase } = await import('../src/db/init-database.js');
    initializePersistentDatabase();

    const { appConfig } = await import('../src/config/env.js');
    const { databaseManager } = await import('../src/db/database.js');
    const { storageService } = await import('../src/services/storage-service.js');
    const { libraryIdentityService } = await import('../src/services/library-identity-service.js');
    const { missingDigestRegistry } = await import('../src/services/scan-safety-gate.js');
    const { scannerService } = await import('../src/services/scanner-service.js');
    const { derivativeMigrationService } = await import('../src/services/derivative-migration-service.js');
    const { permanentDeletionService, PermanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
    const { galleryService } = await import('../src/services/gallery-service.js');
    const { ArchiveCatalogService } = await import('../src/services/archive-catalog-service.js');
    const { ArchiveCatalogPipelineService } = await import('../src/services/archive-catalog-pipeline-service.js');
    const { createApp } = await import('../src/app.js');
    const repos = await import('../src/db/repositories.js');
    const settingKeys = await import('../src/constants/app-setting-keys.js');

    missingDigestRegistry.clear();

    return {
      root,
      dataRoot,
      dbDir,
      galleryRoot,
      thumbnailsDir,
      previewsDir,
      appConfig,
      databaseManager,
      storageService,
      libraryIdentityService,
      missingDigestRegistry,
      scannerService,
      derivativeMigrationService,
      permanentDeletionService,
      PermanentDeletionService,
      galleryService,
      ArchiveCatalogService,
      ArchiveCatalogPipelineService,
      createApp,
      repos,
      settingKeys,
      cleanup: () => {
        try {
          databaseManager.close();
        } catch {
          // ignore close errors in test teardown
        }
      }
    };
  }

  describe('1. Zero-mkdirSync read-only storage probe (XCHK-02)', () => {
    it('never creates missing galleryRoot or cache directories during health/status probes', async () => {
      const env = await setupIsolatedEnv('readonly-probe', {
        createGalleryRoot: false,
        createCacheDirs: false
      });
      try {
        const app = env.createApp();
        const host = { host: 'localhost:4141' };

        // galleryRoot does not exist, thumbnails/previews do not exist (though dataRoot exists).
        const state1 = env.storageService.getState();
        const state2 = env.storageService.refreshAvailability();
        const health = await requestTestApp(app, 'GET', '/api/health', host);

        expect(state1.libraryAvailable).toBe(false);
        expect(state2.libraryAvailable).toBe(false);
        expect(fsSync.existsSync(env.galleryRoot)).toBe(false);
        expect(fsSync.existsSync(env.thumbnailsDir)).toBe(false);
        expect(fsSync.existsSync(env.previewsDir)).toBe(false);

        expect(health.status).toBe(200);
        expect(health.body).toMatchObject({
          contractVersion: 1,
          ok: false,
          readiness: 'degraded',
          storage: {
            available: false,
            libraryIdentityState: 'missing_root',
            persistenceMode: 'persistent'
          },
          capabilities: {
            libraryReadable: false,
            libraryMutationsAllowed: false
          }
        });

        // Create galleryRoot only; thumbnailsDir & previewsDir still absent, parent dataRoot exists.
        await fs.mkdir(env.galleryRoot, { recursive: true });
        const health2 = await requestTestApp(app, 'GET', '/api/health', host);
        expect(health2.status).toBe(200);
        expect(health2.body).toMatchObject({
          ok: true,
          readiness: 'ready',
          storage: {
            available: true,
            libraryIdentityState: 'uninitialized'
          }
        });
        // Still zero mkdirSync side effects on thumbnailsDir/previewsDir!
        expect(fsSync.existsSync(env.thumbnailsDir)).toBe(false);
        expect(fsSync.existsSync(env.previewsDir)).toBe(false);
      } finally {
        env.cleanup();
      }
    });

    it('rejects symlink/junction at GALLERY_ROOT as topology_invalid without creating files', async () => {
      const env = await setupIsolatedEnv('symlink-root', {
        createGalleryRoot: false
      });
      try {
        const realTarget = path.join(env.root, 'real-target');
        await fs.mkdir(realTarget, { recursive: true });
        await fs.symlink(realTarget, env.galleryRoot, process.platform === 'win32' ? 'junction' : 'dir');

        const app = env.createApp();
        const health = await requestTestApp(app, 'GET', '/api/health', { host: 'localhost:4141' });
        expect(health.status).toBe(200);
        expect(health.body).toMatchObject({
          ok: false,
          readiness: 'degraded',
          storage: {
            available: false,
            libraryIdentityState: 'topology_invalid'
          }
        });

        const scan = await env.scannerService.scanAll('manual');
        expect(scan?.status).toBe('failed');
        expect(scan?.safetyGuard).toMatchObject({
          blocked: true,
          code: 'LIBRARY_ROOT_TOPOLOGY_INVALID',
          canConfirm: false
        });
      } finally {
        env.cleanup();
      }
    });
  });

  describe('2. Exact runId return across queued scans & read-only root identity preflight', () => {
    it('returns each queued scanAll caller its own exact scan_runs row without mixing up runIds', async () => {
      const env = await setupIsolatedEnv('queued-scans');
      try {
        await createMediaFile(env.galleryRoot, 'CreatorA/Work1/01.jpg', 'img1');
        const initial = await env.scannerService.scanAll('initial');
        expect(initial?.status).toBe('completed');

        // Delay the first queued scan inside metadata read so a second scan queues behind it.
        await createMediaFile(env.galleryRoot, 'CreatorA/Work2/01.jpg', 'img2');
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        let firstStarted!: () => void;
        const firstStartedPromise = new Promise<void>((resolve) => {
          firstStarted = resolve;
        });

        let interceptedOnce = false;
        const origImpl = readMediaMetadataMock.getMockImplementation()!;
        readMediaMetadataMock.mockImplementation(async (sourcePath: string, ...rest: unknown[]) => {
          if (!interceptedOnce && sourcePath.includes('Work2')) {
            interceptedOnce = true;
            firstStarted();
            await firstGate;
          }
          return origImpl(sourcePath, ...rest);
        });

        const p1 = env.scannerService.scanAll('queued-first');
        await firstStartedPromise;
        const p2 = env.scannerService.scanAll('queued-second');
        releaseFirst();

        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toBeDefined();
        expect(r2).toBeDefined();
        expect(r1!.id).not.toBe(r2!.id);
        expect(r1!.id).toBeLessThan(r2!.id);
        expect(r1!.new_files).toBe(1);
        expect(r2!.new_files).toBe(0);
      } finally {
        env.cleanup();
      }
    });

    it('blocks empty mount, wrong disk, wrong disk with coincidental similar folder, and relocation without writing to GALLERY_ROOT', async () => {
      const env = await setupIsolatedEnv('identity-preflight');
      try {
        for (const creator of ['Alpha', 'Beta', 'Gamma', 'Delta']) {
          await createMediaFile(env.galleryRoot, `${creator}/${creator} Set 01/01.jpg`, creator);
          await createMediaFile(env.galleryRoot, `${creator}/${creator} Set 02/01.jpg`, creator);
        }
        const initial = await env.scannerService.scanAll('initial');
        expect(initial?.status).toBe('completed');
        expect(env.repos.postRepository.listCosGalleryWorks(1, 50)).toHaveLength(8);

        // Set manual cover on Alpha to verify zero mutation on all blocked scenarios.
        const alphaImg = env.repos.imageRepository.getByRelativePath('Alpha/Alpha Set 01/01.jpg')!;
        expect(env.galleryService.setFolderAvatar('alpha', alphaImg.id)).toBe(true);

        // Verify healthy verified state & zero hidden files written to GALLERY_ROOT (Q1=A).
        const app = env.createApp();
        const host = { host: 'localhost:4141' };
        const healthy = await requestTestApp(app, 'GET', '/api/health', host);
        expect(healthy.body).toMatchObject({
          ok: true,
          readiness: 'ready',
          storage: { available: true, libraryIdentityState: 'verified' }
        });
        const rootEntries = await fs.readdir(env.galleryRoot);
        expect(rootEntries.some((entry) => entry.startsWith('.'))).toBe(false);

        const realBackup = path.join(env.root, 'gallery-real-backup');
        await fs.rename(env.galleryRoot, realBackup);

        const cleanupSpy = vi.spyOn(env.derivativeMigrationService, 'cleanupStaleDerivatives');

        // Case A: Empty root at same path.
        await fs.mkdir(env.galleryRoot, { recursive: true });
        const emptyHealth = await requestTestApp(app, 'GET', '/api/health', host);
        expect(emptyHealth.body).toMatchObject({
          ok: false,
          readiness: 'degraded',
          storage: { available: false, libraryIdentityState: 'empty_mismatch' }
        });
        const emptyRescan = await requestTestApp(app, 'POST', '/api/admin/rescan', { ...host, 'x-foldergram-intent': '1' }, {});
        expect(emptyRescan.status).toBe(409);
        expect(emptyRescan.body.code).toBe('EMPTY_LIBRARY_ROOT');
        expect(emptyRescan.body.safetyGuard.canConfirm).toBe(false);
        expect(emptyRescan.body.safetyGuard.missingDigest).toBeNull();
        expect(env.repos.postRepository.listCosGalleryWorks(1, 50)).toHaveLength(8);
        expect(env.repos.folderRepository.getBySlug('alpha')).toMatchObject({
          avatar_source: 'manual',
          avatar_image_id: alphaImg.id
        });
        expect(cleanupSpy).not.toHaveBeenCalled();

        // Case B: Wrong disk (unrelated folders).
        await fs.mkdir(path.join(env.galleryRoot, 'DCIM', '2026'), { recursive: true });
        await fs.mkdir(path.join(env.galleryRoot, 'Movies', 'Clip'), { recursive: true });
        const wrongHealth = await requestTestApp(app, 'GET', '/api/health', host);
        expect(wrongHealth.body.storage.libraryIdentityState).toBe('identity_mismatch');
        const wrongScan = await env.scannerService.scanAll('manual', { confirmMissingDigest: 'forged-digest' });
        expect(wrongScan?.status).toBe('failed');
        expect(wrongScan?.safetyGuard).toMatchObject({
          blocked: true,
          code: 'LIBRARY_IDENTITY_MISMATCH',
          canConfirm: false,
          missingDigest: null
        });
        expect(env.repos.postRepository.listCosGalleryWorks(1, 50)).toHaveLength(8);

        // Case C: Wrong disk with 1 coincidental similar folder name ('Alpha') containing unrelated content + foreign folders.
        await fs.mkdir(path.join(env.galleryRoot, 'Alpha', 'Completely Unrelated Folder'), { recursive: true });
        const similarWrongHealth = await requestTestApp(app, 'GET', '/api/health', host);
        expect(similarWrongHealth.body.storage.libraryIdentityState).toBe('identity_mismatch');
        const similarWrongScan = await env.scannerService.scanAll('manual');
        expect(similarWrongScan?.status).toBe('failed');
        expect(similarWrongScan?.safetyGuard).toMatchObject({
          blocked: true,
          code: 'LIBRARY_IDENTITY_MISMATCH',
          canConfirm: false
        });
        expect(env.repos.postRepository.listCosGalleryWorks(1, 50)).toHaveLength(8);

        // Restore real gallery and test Case D: relocation_required.
        await fs.rm(env.galleryRoot, { recursive: true, force: true });
        await fs.rename(realBackup, env.galleryRoot);
        env.repos.appSettingsRepository.set(
          env.settingKeys.LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
          path.join(env.root, 'previous-drive-gallery')
        );
        const relocHealth = await requestTestApp(app, 'GET', '/api/health', host);
        expect(relocHealth.body.storage.libraryIdentityState).toBe('relocation_required');
        const relocScan = await env.scannerService.scanAll('manual');
        expect(relocScan?.status).toBe('failed');
        expect(relocScan?.safetyGuard?.code).toBe('LIBRARY_RELOCATION_REQUIRED');
        expect(env.repos.postRepository.listCosGalleryWorks(1, 50)).toHaveLength(8);
        expect(cleanupSpy).not.toHaveBeenCalled();
      } finally {
        env.cleanup();
      }
    });
  });

  describe('3. 2PC permanent deletion recovery root-identity protection', () => {
    it('preserves pending removal_operations and never marks a missing journal completed on a wrong or missing root', async () => {
      const env = await setupIsolatedEnv('deletion-recovery-guard');
      try {
        await createMediaFile(env.galleryRoot, 'CreatorOne/Work1/01.jpg', 'one');
        await createMediaFile(env.galleryRoot, 'CreatorTwo/Work2/01.jpg', 'two');
        expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

        // Create a committed permanent work removal operation with a valid mediaCleanupReceipt
        // while the real journal still sits on the real disk.
        const operationId = '11111111-2222-4333-8444-555555555555';
        const now = new Date().toISOString();
        const creatorInsert = env.databaseManager.connection
          .prepare(
            "INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id) VALUES ('CreatorOne', 'creatorone', 'test', 'c-one')"
          )
          .run();
        const workInsert = env.databaseManager.connection
          .prepare(
            "INSERT INTO archive_catalog_works (creator_id, display_title) VALUES (?, 'Work1')"
          )
          .run(Number(creatorInsert.lastInsertRowid));
        const workId = Number(workInsert.lastInsertRowid);
        const snapshot = { files: [] };
        const { createHash } = await import('node:crypto');
        const scopeDigest = createHash('sha256')
          .update(JSON.stringify({ operationId, workId, mode: 'permanent', snapshot }))
          .digest('hex');
        const payload = {
          workId,
          mode: 'permanent',
          snapshot,
          mediaCleanupReceipt: {
            version: 1,
            operationId,
            workId,
            scopeDigest,
            entryCount: 0,
            completedAt: now
          }
        };
        env.databaseManager.connection
          .prepare(
            `INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at)
             VALUES (?, 'work', ?, 'permanent', 'committed', ?, ?, ?)`
          )
          .run(operationId, workId, JSON.stringify(payload), now, now);

        const realBackup = path.join(env.root, 'real-gallery-backup');
        await fs.rename(env.galleryRoot, realBackup);

        // 1) Missing root: startup recovery defers without mutating DB; explicit retry rejects.
        await expect(env.permanentDeletionService.recoverPendingDeletions()).resolves.toBeUndefined();
        expect(
          env.databaseManager.connection
            .prepare('SELECT state FROM removal_operations WHERE operation_id = ?')
            .get(operationId)
        ).toEqual({ state: 'committed' });
        await expect(env.permanentDeletionService.recoverPendingDeletionsWhileLocked(operationId)).rejects.toThrow(
          /identity preflight|LIBRARY_ROOT_MISSING/i
        );

        // 2) Wrong/empty disk mounted at same GALLERY_ROOT: still defers and NEVER marks completed!
        await fs.mkdir(env.galleryRoot, { recursive: true });
        await expect(env.permanentDeletionService.recoverPendingDeletions()).resolves.toBeUndefined();
        expect(
          env.databaseManager.connection
            .prepare('SELECT state FROM removal_operations WHERE operation_id = ?')
            .get(operationId)
        ).toEqual({ state: 'committed' });

        // 3) Restore real gallery with quarantine journals dir present: recovery now completes cleanly.
        await fs.rm(env.galleryRoot, { recursive: true, force: true });
        await fs.rename(realBackup, env.galleryRoot);
        await fs.mkdir(path.join(env.galleryRoot, '.foldergram-delete-quarantine', 'journals'), { recursive: true });
        await expect(env.permanentDeletionService.recoverPendingDeletions()).resolves.toBeUndefined();
        expect(
          env.databaseManager.connection
            .prepare('SELECT state FROM removal_operations WHERE operation_id = ?')
            .get(operationId)
        ).toEqual({ state: 'completed' });
      } finally {
        env.cleanup();
      }
    });
  });

  describe('4. Deferred-absence model: early missing + late EIO, folderHadErrors & legacy carousel EACCES', () => {
    it('commits ZERO early absences, Post retires, avatar resets, or scan-state deletions when a later creator hits EIO', async () => {
      const env = await setupIsolatedEnv('early-missing-late-eio');
      try {
        await createMediaFile(env.galleryRoot, 'CreatorA/Work1/01.jpg', 'a1');
        await createMediaFile(env.galleryRoot, 'CreatorA/Work2/01.jpg', 'a2');
        await createMediaFile(env.galleryRoot, 'CreatorB/Work1/01.jpg', 'b1');
        await createMediaFile(env.galleryRoot, 'CreatorC/Work1/01.jpg', 'c1');
        expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

        // Set manual avatar on CreatorA's Work2 image (the work that will be missing!)
        const work2Img = env.repos.imageRepository.getByRelativePath('CreatorA/Work2/01.jpg')!;
        expect(env.galleryService.setFolderAvatar('creatora', work2Img.id)).toBe(true);
        const scanStatesBefore = env.repos.folderScanStateRepository.getAll();
        expect(scanStatesBefore.length).toBeGreaterThanOrEqual(4);

        // Remove CreatorA/Work2 (would be a single small deletion if scan completed cleanly),
        // AND add safe new CreatorA/Work3, THEN inject EIO when reading CreatorC!
        await fs.rm(path.join(env.galleryRoot, 'CreatorA', 'Work2'), { recursive: true, force: true });
        await createMediaFile(env.galleryRoot, 'CreatorA/Work3/01.jpg', 'a3-new');

        const origReaddir = fs.readdir.bind(fs);
        const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(((targetPath: unknown, options?: unknown) => {
          if (typeof targetPath === 'string' && path.basename(targetPath) === 'CreatorC') {
            return Promise.reject(Object.assign(new Error('Simulated USB EIO on CreatorC'), { code: 'EIO' }));
          }
          return origReaddir(targetPath as Parameters<typeof fs.readdir>[0], options as never);
        }) as typeof fs.readdir);
        const cleanupSpy = vi.spyOn(env.derivativeMigrationService, 'cleanupStaleDerivatives');

        try {
          const result = await env.scannerService.scanAll('manual');
          expect(result?.status).toBe('failed');
          expect(result?.discoveryTrusted).toBe(false);
          expect(result?.safetyGuard).toMatchObject({
            blocked: true,
            code: 'DISCOVERY_IO_ERROR',
            rule: 'R5',
            canConfirm: false,
            missingDigest: null,
            partialWriteWithoutAbsenceCommit: true
          });

          // CRITICAL: CreatorA/Work2 MUST NOT have been soft-deleted or retired!
          const work2Post = env.repos.postRepository.findBySourcePath('CreatorA/Work2');
          expect(work2Post?.is_deleted).toBe(0);
          expect(env.repos.imageRepository.getByRelativePath('CreatorA/Work2/01.jpg')?.is_deleted).toBe(0);
          // Safe addition CreatorA/Work3 was indexed, while CreatorC stayed intact!
          expect(env.repos.imageRepository.getByRelativePath('CreatorA/Work3/01.jpg')?.is_deleted).toBe(0);
          expect(env.repos.postRepository.findBySourcePath('CreatorC/Work1')?.is_deleted).toBe(0);
          // Manual avatar and folder_scan_state untouched!
          expect(env.repos.folderRepository.getBySlug('creatora')).toMatchObject({
            avatar_source: 'manual',
            avatar_image_id: work2Img.id
          });
          expect(
            env.repos.folderScanStateRepository.getAll().map((s) => s.folder_path)
          ).toContain('CreatorA/Work2');
          expect(cleanupSpy).not.toHaveBeenCalled();
        } finally {
          readdirSpy.mockRestore();
        }
      } finally {
        env.cleanup();
      }
    });

    it('withholds markFolderImagesDeleted on folderHadErrors and catches EACCES in legacy scanReservedCarousels', async () => {
      const env = await setupIsolatedEnv('legacy-carousel-eacces', {
        cosGalleryMode: false,
        scanMediaErrorMode: 'skip'
      });
      try {
        await createMediaFile(env.galleryRoot, 'Album/direct-1.jpg', 'd1');
        await createMediaFile(env.galleryRoot, 'Album/direct-2.jpg', 'd2');
        await createMediaFile(env.galleryRoot, 'Album/carousels/set1/01.jpg', 'c1');
        await createMediaFile(env.galleryRoot, 'Album/carousels/set1/02.jpg', 'c2');
        expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

        // Remove direct-2.jpg (deferred removal) AND inject EACCES on carousels/set1.
        await fs.rm(path.join(env.galleryRoot, 'Album', 'direct-2.jpg'));
        const origReaddir = fs.readdir.bind(fs);
        const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(((targetPath: unknown, options?: unknown) => {
          if (typeof targetPath === 'string' && targetPath.replaceAll('\\', '/').endsWith('/carousels/set1')) {
            return Promise.reject(Object.assign(new Error('Simulated EACCES on carousel post'), { code: 'EACCES' }));
          }
          return origReaddir(targetPath as Parameters<typeof fs.readdir>[0], options as never);
        }) as typeof fs.readdir);

        try {
          const scan = await env.scannerService.scanAll('manual');
          expect(scan?.status).toBe('failed');
          expect(scan?.safetyGuard).toMatchObject({
            blocked: true,
            code: 'DISCOVERY_IO_ERROR',
            rule: 'R5',
            canConfirm: false
          });
          // Carousel post AND direct-2.jpg MUST both remain active (is_deleted = 0)!
          expect(env.repos.postRepository.findBySourcePath('Album/carousels/set1')?.is_deleted).toBe(0);
          expect(env.repos.imageRepository.getByRelativePath('Album/direct-2.jpg')?.is_deleted).toBe(0);
        } finally {
          readdirSpy.mockRestore();
        }
      } finally {
        env.cleanup();
      }
    });
  });

  describe('5. R2/R3/R4 coverage guards, single-use TTL missingDigest & manual cover recovery', () => {
    it('blocks single big creator wipe (R4 >= 5 works) and enforces single-use directory-bound missingDigest + manual cover survival', async () => {
      const env = await setupIsolatedEnv('r4-and-digest');
      try {
        for (let i = 1; i <= 5; i += 1) {
          await createMediaFile(env.galleryRoot, `BigCreator/Work0${i}/01.jpg`, `big-${i}`);
        }
        // 5 other creators x 4 works = 20 works -> total 25 works.
        // Wiping BigCreator (5/25 = 20% < 25%, 1/6 = 16.7% < 30%) specifically exercises pure R4!
        for (let c = 1; c <= 5; c += 1) {
          for (let w = 1; w <= 4; w += 1) {
            await createMediaFile(env.galleryRoot, `Other${c}/Work0${w}/01.jpg`, `other-${c}-${w}`);
          }
        }
        expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

        // Set manual cover on BigCreator from Work01.
        const manualCover = env.repos.imageRepository.getByRelativePath('BigCreator/Work01/01.jpg')!;
        expect(env.galleryService.setFolderAvatar('bigcreator', manualCover.id)).toBe(true);

        // Wipe ALL 5 works inside BigCreator (keeping BigCreator dir empty -> triggers R4!).
        for (let i = 1; i <= 5; i += 1) {
          await fs.rm(path.join(env.galleryRoot, 'BigCreator', `Work0${i}`), { recursive: true, force: true });
        }

        const blocked = await env.scannerService.scanAll('manual');
        expect(blocked?.status).toBe('failed');
        expect(blocked?.safetyGuard).toMatchObject({
          blocked: true,
          code: 'SINGLE_CREATOR_WIPED',
          rule: 'R4',
          canConfirm: true,
          metrics: expect.objectContaining({ wipedCreators: ['BigCreator'] })
        });
        const digest1 = blocked?.safetyGuard?.missingDigest;
        expect(digest1).toMatch(/^[a-f0-9]{64}$/);
        // Zero soft-deletes committed yet!
        expect(env.repos.postRepository.findBySourcePath('BigCreator/Work01')?.is_deleted).toBe(0);

        // Mutate directory contents BEFORE confirming with digest1 -> MUST fail with CONFIRMATION_MISMATCH!
        await fs.rm(path.join(env.galleryRoot, 'Other5', 'Work01'), { recursive: true, force: true });
        const mismatched = await env.scannerService.scanAll('manual', { confirmMissingDigest: digest1! });
        expect(mismatched?.status).toBe('failed');
        expect(mismatched?.safetyGuard).toMatchObject({
          blocked: true,
          code: 'CONFIRMATION_MISMATCH',
          rule: 'CONFIRMATION',
          canConfirm: true
        });
        const digest2 = mismatched?.safetyGuard?.missingDigest;
        expect(digest2).toMatch(/^[a-f0-9]{64}$/);
        expect(digest2).not.toBe(digest1);
        expect(env.repos.postRepository.findBySourcePath('BigCreator/Work01')?.is_deleted).toBe(0);

        // Replaying consumed digest1 MUST fail with CONFIRMATION_INVALID_OR_EXPIRED!
        const replayed = await env.scannerService.scanAll('manual', { confirmMissingDigest: digest1! });
        expect(replayed?.status).toBe('failed');
        expect(replayed?.safetyGuard?.code).toBe('CONFIRMATION_INVALID_OR_EXPIRED');
        const digest3 = replayed?.safetyGuard?.missingDigest;
        expect(digest3).toMatch(/^[a-f0-9]{64}$/);

        // Confirming with fresh digest3 while unchanged SUCCEEDS!
        const confirmed = await env.scannerService.scanAll('manual', { confirmMissingDigest: digest3! });
        expect(confirmed?.status).toBe('completed');
        expect(confirmed?.discoveryTrusted).toBe(true);
        expect(env.repos.postRepository.findBySourcePath('BigCreator/Work01')?.is_deleted).toBe(1);

        // Manual cover is STILL preserved in DB (not overwritten to 'auto') while read API falls back!
        const bigFolderAfterDelete = env.repos.folderRepository.getBySlug('bigcreator');
        expect(bigFolderAfterDelete).toMatchObject({
          avatar_source: 'manual',
          avatar_image_id: manualCover.id
        });
        expect(env.galleryService.getFolderBySlug('bigcreator')?.avatarImageId).toBeNull();

        // Restore BigCreator/Work01 -> rescan automatically brings back the original manual cover!
        await createMediaFile(env.galleryRoot, 'BigCreator/Work01/01.jpg', 'big-1');
        const restored = await env.scannerService.scanAll('manual');
        expect(restored?.status).toBe('completed');
        expect(env.repos.folderRepository.getBySlug('bigcreator')).toMatchObject({
          avatar_source: 'manual',
          avatar_image_id: manualCover.id
        });
        expect(env.galleryService.getFolderBySlug('bigcreator')?.avatarImageId).toBe(manualCover.id);

        // Replaying digest3 after successful use fails (strict single-use).
        for (let c = 1; c <= 4; c += 1) {
          await fs.rm(path.join(env.galleryRoot, `Other${c}`), { recursive: true, force: true });
        }
        const replayUsed = await env.scannerService.scanAll('manual', { confirmMissingDigest: digest3! });
        expect(replayUsed?.status).toBe('failed');
        expect(replayUsed?.safetyGuard?.code).toBe('CONFIRMATION_INVALID_OR_EXPIRED');
      } finally {
        env.cleanup();
      }
    });

    it('rejects expired missingDigest after TTL elapses', async () => {
      const env = await setupIsolatedEnv('digest-ttl');
      try {
        for (const creator of ['C1', 'C2', 'C3', 'C4', 'C5']) {
          await createMediaFile(env.galleryRoot, `${creator}/Work01/01.jpg`, creator);
        }
        expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

        // Delete 2 of 5 creators (40% >= 30% -> R3) with 5ms TTL.
        await fs.rm(path.join(env.galleryRoot, 'C4'), { recursive: true, force: true });
        await fs.rm(path.join(env.galleryRoot, 'C5'), { recursive: true, force: true });

        const blocked = await env.scannerService.scanAll('manual', { confirmTtlMs: 5 });
        expect(blocked?.safetyGuard?.code).toBe('MASS_CREATOR_DISAPPEARANCE');
        const expiredDigest = blocked?.safetyGuard?.missingDigest!;
        expect(expiredDigest).toMatch(/^[a-f0-9]{64}$/);

        await new Promise((resolve) => setTimeout(resolve, 25));

        const afterExpiry = await env.scannerService.scanAll('manual', { confirmMissingDigest: expiredDigest });
        expect(afterExpiry?.status).toBe('failed');
        expect(afterExpiry?.safetyGuard?.code).toBe('CONFIRMATION_INVALID_OR_EXPIRED');
        expect(env.repos.postRepository.findBySourcePath('C4/Work01')?.is_deleted).toBe(0);
      } finally {
        env.cleanup();
      }
    });
  });

  describe('6. Unified single-lock scanAllAndRefreshCatalog, mid-refresh unplug, planMissing & CLI rescan', () => {
    it('aborts LocalWork deactivation and planMissing when disk disconnects between gallery scan and catalog secondary scan', async () => {
      const env = await setupIsolatedEnv('mid-refresh-unplug');
      try {
        await createMediaFile(env.galleryRoot, 'CreatorOne/CreatorOne NO.001 Alpha/01.jpg', 'one');
        await createMediaFile(env.galleryRoot, 'CreatorTwo/CreatorTwo NO.001 Beta/01.jpg', 'two');

        const app = env.createApp();
        const headers = { host: 'localhost:4141', 'x-foldergram-intent': '1' };

        // Seed canonical creators + remote works so planMissing would create tasks if LocalWork were deactivated.
        const nowIso = new Date().toISOString();
        const c1 = Number(
          env.databaseManager.connection
            .prepare(
              "INSERT INTO archive_catalog_creators (canonical_name, normalized_name, preference, seed_source, seed_source_creator_id) VALUES ('CreatorOne', 'creatorone', 'liked', 'test', 'c-one')"
            )
            .run().lastInsertRowid
        );
        const col1 = Number(
          env.databaseManager.connection
            .prepare(
              `INSERT INTO archive_catalog_collections (creator_id, source, source_collection_id, title, observed_at, is_active)
               VALUES (?, 'costuan', 'col-1', 'CreatorOne Collection', ?, 1)`
            )
            .run(c1, nowIso).lastInsertRowid
        );
        const w1 = Number(
          env.databaseManager.connection
            .prepare(
              `INSERT INTO archive_catalog_works (creator_id, display_title)
               VALUES (?, 'CreatorOne NO.001 Alpha')`
            )
            .run(c1).lastInsertRowid
        );
        env.databaseManager.connection
          .prepare(
            `INSERT INTO archive_catalog_source_works (work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, is_active, first_seen_at, last_seen_at)
             VALUES (?, ?, 'costuan', 'sw-1', 1, 'NO.001', 'NO.001 Alpha', 1, ?, ?)`
          )
          .run(w1, col1, nowIso, nowIso);

        // Initial clean rescan + catalog sync via POST /api/admin/rescan.
        const initialRes = await requestTestApp(app, 'POST', '/api/admin/rescan', headers, {});
        expect(initialRes.status).toBe(200);
        expect(initialRes.body.ok).toBe(true);
        const activeLocalWorksBefore = env.databaseManager.connection
          .prepare('SELECT COUNT(*) AS count FROM archive_catalog_local_works WHERE is_active = 1')
          .get() as { count: number };
        expect(activeLocalWorksBefore.count).toBe(2);

        // Simulate USB disconnect right when ArchiveCatalogService.reconcileLocalRoot executes!
        const realBackup = path.join(env.root, 'unplug-backup');
        const origReconcile = env.ArchiveCatalogService.prototype.reconcileLocalRoot;
        const unplugSpy = vi.spyOn(env.ArchiveCatalogService.prototype, 'reconcileLocalRoot').mockImplementation(
          async function (this: InstanceType<typeof env.ArchiveCatalogService>, rootPath, onProgress, safetyOptions) {
            await fs.rename(env.galleryRoot, realBackup);
            await fs.mkdir(env.galleryRoot, { recursive: true });
            return origReconcile.call(this, rootPath, onProgress, safetyOptions);
          }
        );

        try {
          const unplugRes = await requestTestApp(app, 'POST', '/api/admin/rescan', headers, {});
          expect(unplugRes.status).toBe(409);
          expect(unplugRes.body.code).toBe('CATALOG_ROOT_REVERIFY_FAILED');

          // ZERO LocalWork or LocalCreatorFolder rows deactivated, ZERO bogus download tasks planned!
          const activeLocalWorksAfter = env.databaseManager.connection
            .prepare('SELECT COUNT(*) AS count FROM archive_catalog_local_works WHERE is_active = 1')
            .get() as { count: number };
          expect(activeLocalWorksAfter.count).toBe(2);
          const plannedTasks = env.databaseManager.connection
            .prepare('SELECT COUNT(*) AS count FROM archive_catalog_download_tasks')
            .get() as { count: number };
          expect(plannedTasks.count).toBe(0);

          // Standalone planMissing route is ALSO blocked while galleryRoot is empty-mismatch!
          const planBlocked = await requestTestApp(
            app,
            'POST',
            '/api/admin/archive-catalog/download-tasks/plan',
            headers,
            { targetRoot: path.join(env.root, 'inbox') }
          );
          expect(planBlocked.status).toBe(409);
          expect(planBlocked.body.code).toBe('EMPTY_LIBRARY_ROOT');
        } finally {
          unplugSpy.mockRestore();
          await fs.rm(env.galleryRoot, { recursive: true, force: true });
          await fs.rename(realBackup, env.galleryRoot);
        }
      } finally {
        env.cleanup();
      }
    });

    it('sets non-zero process.exitCode in CLI rescan.ts when scan is blocked by safety guard', async () => {
      const previousExitCode = process.exitCode;
      process.exitCode = undefined;
      try {
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.doMock('../src/scripts/migrate.js', () => ({
          main: vi.fn().mockResolvedValue(undefined)
        }));
        vi.doMock('../src/services/scanner-service.js', () => ({
          scannerService: {
            scanAll: vi.fn().mockResolvedValue({
              id: 7,
              status: 'failed',
              safetyGuard: { blocked: true, code: 'EMPTY_LIBRARY_ROOT' }
            })
          }
        }));

        await import('../src/scripts/rescan.js');
        expect(process.exitCode).toBe(1);
        expect(logSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.doUnmock('../src/scripts/migrate.js');
        vi.doUnmock('../src/services/scanner-service.js');
        process.exitCode = previousExitCode;
      }
    });

    it('excludes known work_removal_paths and excluded_folders from R2/R3 false positives and keeps recovery_pending quarantine safe during scan+GC', async () => {
      const env = await setupIsolatedEnv('explained-and-gc');
      try {
        for (const creator of ['KeepMe', 'ExcludeA', 'ExcludeB', 'RemovedC']) {
          await createMediaFile(env.galleryRoot, `${creator}/Work01/01.jpg`, creator);
        }
        expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

        // Mark ExcludeA & ExcludeB via excluded_folders, RemovedC via work_removal_paths,
        // and remove all 3 from disk (75% of creators, but 100% explained!).
        env.galleryService.setExcludedFolders(['ExcludeA', 'ExcludeB']);
        const nowIso = new Date().toISOString();
        const cId = Number(
          env.databaseManager.connection
            .prepare(
              "INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id) VALUES ('RemovedC', 'removedc', 'test', 'rc')"
            )
            .run().lastInsertRowid
        );
        const wId = Number(
          env.databaseManager.connection
            .prepare("INSERT INTO archive_catalog_works (creator_id, display_title) VALUES (?, 'Work01')")
            .run(cId).lastInsertRowid
        );
        const pendingOpId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
        await new env.ArchiveCatalogService(env.databaseManager.connection).reconcileLocalRoot(env.galleryRoot);
        const localWorkRow = env.databaseManager.connection
          .prepare(
            `SELECT lw.id
             FROM archive_catalog_local_works lw
             JOIN archive_catalog_local_creator_folders lf ON lf.id = lw.local_creator_folder_id
             WHERE lf.folder_name = 'RemovedC'`
          )
          .get() as { id: number };
        const localWorkId = localWorkRow.id;
        env.databaseManager.connection
          .prepare(
            `INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at)
             VALUES (?, 'work', ?, 'permanent', 'recovery_pending', '{}', ?, ?)`
          )
          .run(pendingOpId, wId, nowIso, nowIso);
        env.databaseManager.connection
          .prepare(
            "INSERT INTO work_removals (work_id, state, operation_id, snapshot_json, created_at) VALUES (?, 'deleted', ?, '{}', ?)"
          )
          .run(wId, pendingOpId, nowIso);
        env.databaseManager.connection
          .prepare(
            "INSERT INTO work_removal_paths (work_id, local_work_id, absolute_path, relative_path) VALUES (?, ?, ?, 'RemovedC')"
          )
          .run(wId, localWorkId, path.join(env.galleryRoot, 'RemovedC'));

        // Also place a quarantined file & empty shard directory in thumbnailsDir so scan + GC interaction is verified.
        const quarantineFile = path.join(
          env.thumbnailsDir,
          '.foldergram-delete-quarantine',
          'files',
          pendingOpId,
          '0000-thumbnails'
        );
        await fs.mkdir(path.dirname(quarantineFile), { recursive: true });
        await fs.writeFile(quarantineFile, 'quarantined-thumb');
        const emptyShardDir = path.join(env.thumbnailsDir, 'ab');
        await fs.mkdir(emptyShardDir, { recursive: true });

        await fs.rm(path.join(env.galleryRoot, 'ExcludeA'), { recursive: true, force: true });
        await fs.rm(path.join(env.galleryRoot, 'ExcludeB'), { recursive: true, force: true });
        await fs.rm(path.join(env.galleryRoot, 'RemovedC'), { recursive: true, force: true });

        const scan = await env.scannerService.scanAll('manual');
        expect(scan?.status).toBe('completed');
        expect(scan?.discoveryTrusted).toBe(true);
        expect(scan?.safetyGuard).toBeUndefined();
        // Quarantined file and shard directory MUST survive scan + W1-S3 GC during recovery_pending!
        expect(fsSync.existsSync(quarantineFile)).toBe(true);
        expect(fsSync.existsSync(emptyShardDir)).toBe(true);
      } finally {
        env.cleanup();
      }
    });
  });

  describe('7. Review-hardening regressions (1-work recovery preflight, 585k covering index, rebuild/health/thumbnail guards)', () => {
    it('blocks 2PC recovery_pending completion on a 1-work library when disk is empty or swapped to a foreign CosGallery disk', async () => {
      const env = await setupIsolatedEnv('one-work-recovery-preflight');
      try {
        await createMediaFile(env.galleryRoot, 'SoloCreator/Work01/01.jpg', 'solo');
        expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

        // Simulate a 1-work library where the sole work was removed and folders/posts have 0 remaining active rows,
        // leaving a committed removal_operation whose payload_json references SoloCreator/Work01.
        env.databaseManager.connection.exec(
          'UPDATE folders SET avatar_image_id = NULL; DELETE FROM post_items; DELETE FROM posts; DELETE FROM images; DELETE FROM folders;'
        );
        const opId = '11111111-2222-4333-8444-555555555555';
        const nowIso = new Date().toISOString();
        env.databaseManager.connection
          .prepare(
            `INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at)
             VALUES (?, 'work', 1, 'permanent', 'committed', ?, ?, ?)`
          )
          .run(
            opId,
            JSON.stringify({
              snapshot: {
                files: [{ root: 'gallery', relativePath: 'SoloCreator/Work01/01.jpg' }]
              },
              mediaCleanupReceipt: {
                relativePath: 'SoloCreator/Work01',
                cleanedAt: nowIso
              }
            }),
            nowIso,
            nowIso
          );

        // Case A: Empty disk -> MUST NOT treat as 'uninitialized'; MUST block as 'empty_mismatch'!
        await fs.rm(path.join(env.galleryRoot, 'SoloCreator'), { recursive: true, force: true });
        const emptyPreflight = env.libraryIdentityService.preflight();
        expect(emptyPreflight.state).toBe('empty_mismatch');
        expect(emptyPreflight.blocking).toBe(true);
        expect(emptyPreflight.pendingRemovalOperations).toBe(1);
        expect(emptyPreflight.indexedTopLevelCount).toBeGreaterThanOrEqual(1);

        await env.permanentDeletionService.recoverPendingDeletions();
        const stateAfterEmpty = env.databaseManager.connection
          .prepare('SELECT state FROM removal_operations WHERE operation_id = ?')
          .get(opId) as { state: string };
        expect(stateAfterEmpty.state).toBe('committed');

        // Case B: Foreign CosGallery disk that even contains .foldergram-delete-quarantine/journals/ -> MUST block as 'identity_mismatch'!
        await createMediaFile(env.galleryRoot, 'ForeignCreator/OtherWork/01.jpg', 'foreign');
        await fs.mkdir(path.join(env.galleryRoot, '.foldergram-delete-quarantine', 'journals'), { recursive: true });
        const foreignPreflight = env.libraryIdentityService.preflight();
        expect(foreignPreflight.state).toBe('identity_mismatch');
        expect(foreignPreflight.blocking).toBe(true);

        await env.permanentDeletionService.recoverPendingDeletions();
        const stateAfterForeign = env.databaseManager.connection
          .prepare('SELECT state FROM removal_operations WHERE operation_id = ?')
          .get(opId) as { state: string };
        expect(stateAfterForeign.state).toBe('committed');
      } finally {
        env.cleanup();
      }
    });

    it('uses covering index idx_images_move_signature in computeIndexGeneration and skips images table for posted creators in baseline', async () => {
      const env = await setupIsolatedEnv('scale-query-plan');
      try {
        await createMediaFile(env.galleryRoot, 'CreatorScale/Work01/01.jpg', 'scale-1');
        await createMediaFile(env.galleryRoot, 'CreatorScale/Work01/02.jpg', 'scale-2');
        expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

        const planRows = env.databaseManager.connection
          .prepare(
            'EXPLAIN QUERY PLAN SELECT COALESCE(SUM(file_size), 0) FROM images INDEXED BY idx_images_move_signature WHERE is_deleted = 0 AND is_trashed = 0'
          )
          .all() as Array<{ detail: string }>;
        expect(planRows.some((row) => /USING COVERING INDEX idx_images_move_signature/i.test(row.detail))).toBe(true);

        const { captureScanCoverageBaseline, computeIndexGeneration } = await import('../src/services/scan-safety-gate.js');
        const gen = computeIndexGeneration(env.databaseManager.connection);
        expect(gen).toMatch(/^[a-f0-9]{64}$/);

        const baseline = captureScanCoverageBaseline(env.databaseManager.connection, {
          excludedRules: [],
          scopedCreatorNames: null
        });
        expect(baseline.indexedActiveCreators).toBe(1);
        expect(baseline.indexedActiveWorks).toBe(1);
        const creatorRecord = [...baseline.creators.values()][0]!;
        expect(creatorRecord.activeWorkPaths.has('CreatorScale/Work01')).toBe(true);
        // CosGallery creators with active posts skip scanning the images table completely!
        expect(creatorRecord.activeImagePaths.size).toBe(0);
      } finally {
        env.cleanup();
      }
    });

    it('refuses rebuildLibraryIndex on empty mount, reports unverified in /health for cache-only failure, and blocks /admin/rebuild-thumbnails on empty mount', async () => {
      const env = await setupIsolatedEnv('rebuild-and-health-guards');
      try {
        await createMediaFile(env.galleryRoot, 'KeepCreator/Work01/01.jpg', 'keep');
        expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

        const app = env.createApp();
        const headers = { host: 'localhost:4141', 'x-foldergram-intent': '1' };

        // L1: Cache-only failure (replace thumbnailsDir with a regular file) while galleryRoot is healthy ->
        // /api/health MUST report libraryIdentityState: 'unverified', NOT 'missing_root'!
        const thumbBackup = path.join(env.root, 'thumbs-backup');
        await fs.rename(env.thumbnailsDir, thumbBackup);
        await fs.writeFile(env.thumbnailsDir, 'not-a-directory');
        env.storageService.refreshAvailability();
        try {
          const healthCacheFail = await requestTestApp(app, 'GET', '/api/health', headers);
          expect(healthCacheFail.status).toBe(200);
          expect(healthCacheFail.body.storage.available).toBe(false);
          expect(healthCacheFail.body.storage.libraryIdentityState).toBe('unverified');
        } finally {
          await fs.rm(env.thumbnailsDir, { force: true });
          await fs.rename(thumbBackup, env.thumbnailsDir);
          env.storageService.refreshAvailability();
        }

        // M2 + L2: Replace galleryRoot with empty mount ->
        // rebuildLibraryIndex throws BEFORE wiping DB, AND POST /api/admin/rebuild-thumbnails returns 409!
        await fs.rm(path.join(env.galleryRoot, 'KeepCreator'), { recursive: true, force: true });
        await expect(env.scannerService.rebuildLibraryIndex('rebuild')).rejects.toThrow(/0 directories|empty/i);
        expect(env.repos.postRepository.findBySourcePath('KeepCreator/Work01')?.is_deleted).toBe(0);

        const thumbRebuildBlocked = await requestTestApp(app, 'POST', '/api/admin/rebuild-thumbnails', headers, {});
        expect(thumbRebuildBlocked.status).toBe(409);
        expect(thumbRebuildBlocked.body.ok).toBe(false);
        expect(thumbRebuildBlocked.body.code).toBe('EMPTY_LIBRARY_ROOT');
        expect(thumbRebuildBlocked.body.safetyGuard?.blocked).toBe(true);
      } finally {
        env.cleanup();
      }
    });
  });

  describe('8. External review regressions (CG5-01, CG5-02, CG5-04, CG5-06, CG5-07)', () => {
    it('blocks unverified library identity across /api/health, scanAll, catalog reconcile, and permanent deletion (CG5-01)', async () => {
      const env = await setupIsolatedEnv('cg5-01-unverified-fail-closed');
      try {
        await createMediaFile(env.galleryRoot, 'Alice/Work01/01.jpg', 'alice-1');
        expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');
        const post = env.repos.postRepository.findBySourcePath('Alice/Work01');
        expect(post).toBeTruthy();

        // Pure skipDatabaseCheck preflight must fail closed as blocking 'unverified'.
        const skippedPreflight = env.libraryIdentityService.preflight({ skipDatabaseCheck: true });
        expect(skippedPreflight.state).toBe('unverified');
        expect(skippedPreflight.blocking).toBe(true);
        expect(skippedPreflight.reasonCode).toBe('LIBRARY_IDENTITY_UNVERIFIED');

        const unverifiedSpy = vi
          .spyOn(env.libraryIdentityService, 'preflight')
          .mockReturnValue(skippedPreflight);
        try {
          const app = env.createApp();
          const headers = { host: 'localhost:4141', 'x-foldergram-intent': '1' };

          // 1) /api/health degrades cleanly and blocks library reads/mutations.
          const healthRes = await requestTestApp(app, 'GET', '/api/health', headers);
          expect(healthRes.status).toBe(200);
          expect(healthRes.body).toMatchObject({
            ok: false,
            readiness: 'degraded',
            storage: {
              available: false,
              libraryIdentityState: 'unverified'
            },
            capabilities: {
              libraryReadable: false,
              libraryMutationsAllowed: false
            }
          });

          // 2) Full scan blocks without soft-deleting and cannot be force-confirmed.
          const blockedScan = await env.scannerService.scanAll('manual');
          expect(blockedScan?.safetyGuard?.blocked).toBe(true);
          expect(blockedScan?.safetyGuard?.code).toBe('LIBRARY_IDENTITY_UNVERIFIED');
          expect(blockedScan?.safetyGuard?.canConfirm).toBe(false);
          expect(blockedScan?.discoveryTrusted).toBe(false);

          // 3) Archive catalog reconcile refuses to write under unverified identity.
          await expect(
            new env.ArchiveCatalogService(env.databaseManager.connection).reconcileLocalRoot(
              env.galleryRoot,
              undefined,
              { verifyGalleryRootIdentity: true }
            )
          ).rejects.toThrow(/LIBRARY_IDENTITY_UNVERIFIED|unverified/i);

          // 4) Permanent deletion refuses and leaves original file untouched.
          await expect(env.permanentDeletionService.deletePost(post!.id)).rejects.toThrow(
            /LIBRARY_IDENTITY_UNVERIFIED|unverified/i
          );
          expect(fsSync.existsSync(path.join(env.galleryRoot, 'Alice/Work01/01.jpg'))).toBe(true);
        } finally {
          unverifiedSpy.mockRestore();
        }
      } finally {
        env.cleanup();
      }
    });

    it('blocks work-level newly-missing disappearance in catalog second scan while preserving confirmed deletions (CG5-02)', async () => {
      const env = await setupIsolatedEnv('cg5-02-catalog-work-guard');
      try {
        for (let i = 1; i <= 5; i += 1) {
          await createMediaFile(env.galleryRoot, `Alice/Work0${i}/01.jpg`, `work-${i}`);
        }
        const initOutcome = await env.scannerService.scanAllAndRefreshCatalog('initial');
        expect(initOutcome.discoveryTrusted).toBe(true);
        expect(initOutcome.archiveCatalog).not.toBeNull();

        const countActiveLocalWorks = () =>
          Number(
            (
              env.databaseManager.connection
                .prepare('SELECT COUNT(*) AS count FROM archive_catalog_local_works WHERE is_active = 1')
                .get() as { count: number }
            ).count
          );
        expect(countActiveLocalWorks()).toBe(5);

        // Subcase A: Top-level creator dir stays intact, but 1 verified work disappears between full scan and catalog second scan.
        const movedWork5 = path.join(env.root, 'moved-work05');
        const origReconcile = env.ArchiveCatalogService.prototype.reconcileLocalRoot;
        const driftSpy = vi.spyOn(env.ArchiveCatalogService.prototype, 'reconcileLocalRoot').mockImplementation(
          async function (this: InstanceType<typeof env.ArchiveCatalogService>, rootPath, onProgress, safetyOptions) {
            await fs.rename(path.join(env.galleryRoot, 'Alice/Work05'), movedWork5);
            return origReconcile.call(this, rootPath, onProgress, safetyOptions);
          }
        );
        try {
          const drifted = await env.scannerService.scanAllAndRefreshCatalog('manual');
          expect(drifted.discoveryTrusted).toBe(false);
          expect(drifted.archiveCatalog).toBeNull();
          expect(drifted.safetyGuard?.blocked).toBe(true);
          expect(drifted.safetyGuard?.code).toBe('CATALOG_ROOT_REVERIFY_FAILED');
          expect(countActiveLocalWorks()).toBe(5);
        } finally {
          driftSpy.mockRestore();
          await fs.rename(movedWork5, path.join(env.galleryRoot, 'Alice/Work05'));
        }

        // Subcase B: Standalone reconcileLocalRoot blocks mass work disappearance (>= 25% of 5 works) while creator dir remains.
        const movedWork3 = path.join(env.root, 'moved-work03');
        const movedWork4 = path.join(env.root, 'moved-work04');
        await fs.rename(path.join(env.galleryRoot, 'Alice/Work03'), movedWork3);
        await fs.rename(path.join(env.galleryRoot, 'Alice/Work04'), movedWork4);
        await fs.rename(path.join(env.galleryRoot, 'Alice/Work05'), movedWork5);
        try {
          await expect(
            new env.ArchiveCatalogService(env.databaseManager.connection).reconcileLocalRoot(env.galleryRoot)
          ).rejects.toThrow(/作品级异常缺失|LocalWork/);
          expect(countActiveLocalWorks()).toBe(5);

          // Subcase C: Once confirmed via scanAllAndRefreshCatalog + confirmMissingDigest (3/5 = 60% triggers R2),
          // those 3 confirmed missing works deactivate cleanly while the remaining 2 stay active.
          const preview = await env.scannerService.scanAllAndRefreshCatalog('manual');
          expect(preview.safetyGuard?.blocked).toBe(true);
          expect(preview.safetyGuard?.canConfirm).toBe(true);
          expect(preview.safetyGuard?.missingDigest).toBeTruthy();

          const confirmed = await env.scannerService.scanAllAndRefreshCatalog('manual', {
            confirmMissingDigest: preview.safetyGuard!.missingDigest!
          });
          expect(confirmed.discoveryTrusted).toBe(true);
          expect(confirmed.archiveCatalog).not.toBeNull();
          expect(countActiveLocalWorks()).toBe(2);
        } finally {
          if (fsSync.existsSync(movedWork3)) await fs.rename(movedWork3, path.join(env.galleryRoot, 'Alice/Work03'));
          if (fsSync.existsSync(movedWork4)) await fs.rename(movedWork4, path.join(env.galleryRoot, 'Alice/Work04'));
          if (fsSync.existsSync(movedWork5)) await fs.rename(movedWork5, path.join(env.galleryRoot, 'Alice/Work05'));
        }
      } finally {
        env.cleanup();
      }
    });

    it('blocks rebuildLibraryIndex and POST /api/admin/rebuild-index on identity_mismatch, unverified, and empty relocated root (CG5-04)', async () => {
      const env = await setupIsolatedEnv('cg5-04-rebuild-blocks');
      try {
        await createMediaFile(env.galleryRoot, 'Alice/Work01/01.jpg', 'alice');
        await createMediaFile(env.galleryRoot, 'Bob/Work02/01.jpg', 'bob');
        expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

        const app = env.createApp();
        const headers = { host: 'localhost:4141', 'x-foldergram-intent': '1' };

        // 1) Wrong-disk contents (identity_mismatch) must block rebuild with HTTP 409 and preserve existing DB rows.
        const backupAlice = path.join(env.root, 'bak-alice');
        const backupBob = path.join(env.root, 'bak-bob');
        await fs.rename(path.join(env.galleryRoot, 'Alice'), backupAlice);
        await fs.rename(path.join(env.galleryRoot, 'Bob'), backupBob);
        await createMediaFile(env.galleryRoot, 'ForeignDisk/Other01/01.jpg', 'foreign');
        try {
          const mismatchRes = await requestTestApp(app, 'POST', '/api/admin/rebuild-index', headers, {});
          expect(mismatchRes.status).toBe(409);
          expect(mismatchRes.body).toMatchObject({
            ok: false,
            code: 'LIBRARY_IDENTITY_MISMATCH',
            libraryIdentityState: 'identity_mismatch'
          });
          expect(env.repos.postRepository.findBySourcePath('Alice/Work01')?.is_deleted).toBe(0);
          expect(env.repos.postRepository.findBySourcePath('Bob/Work02')?.is_deleted).toBe(0);
        } finally {
          await fs.rm(path.join(env.galleryRoot, 'ForeignDisk'), { recursive: true, force: true });
          await fs.rename(backupAlice, path.join(env.galleryRoot, 'Alice'));
          await fs.rename(backupBob, path.join(env.galleryRoot, 'Bob'));
        }

        // 2) Unverified identity must also block rebuild with HTTP 409.
        const unverifiedSpy = vi
          .spyOn(env.libraryIdentityService, 'preflight')
          .mockReturnValue(env.libraryIdentityService.preflight({ skipDatabaseCheck: true }));
        try {
          const unverifiedRes = await requestTestApp(app, 'POST', '/api/admin/rebuild-index', headers, {});
          expect(unverifiedRes.status).toBe(409);
          expect(unverifiedRes.body).toMatchObject({
            ok: false,
            code: 'LIBRARY_IDENTITY_UNVERIFIED',
            libraryIdentityState: 'unverified'
          });
          expect(env.repos.postRepository.findBySourcePath('Alice/Work01')?.is_deleted).toBe(0);
        } finally {
          unverifiedSpy.mockRestore();
        }

        // 3) Relocation required pointing at an EMPTY root must also refuse rebuild.
        env.repos.appSettingsRepository.set('library.last_successful_gallery_root', path.join(env.root, 'old-root'));
        await fs.rename(path.join(env.galleryRoot, 'Alice'), backupAlice);
        await fs.rename(path.join(env.galleryRoot, 'Bob'), backupBob);
        try {
          const emptyRelocRes = await requestTestApp(app, 'POST', '/api/admin/rebuild-index', headers, {});
          expect(emptyRelocRes.status).toBe(409);
          expect(emptyRelocRes.body).toMatchObject({
            ok: false,
            code: 'EMPTY_LIBRARY_ROOT',
            libraryIdentityState: 'empty_mismatch'
          });
          expect(env.repos.postRepository.findBySourcePath('Alice/Work01')?.is_deleted).toBe(0);
        } finally {
          await fs.rename(backupAlice, path.join(env.galleryRoot, 'Alice'));
          await fs.rename(backupBob, path.join(env.galleryRoot, 'Bob'));
        }
      } finally {
        env.cleanup();
      }
    });

    it('detects same-path physical root replacement (dev/ino drift) within a session even when folder names match (CG5-06)', async () => {
      const env = await setupIsolatedEnv('cg5-06-same-path-physical-swap');
      try {
        await createMediaFile(env.galleryRoot, 'Alice/Work01/01.jpg', 'orig');
        expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

        const verifiedBefore = env.libraryIdentityService.preflight();
        expect(verifiedBefore.state).toBe('verified');
        expect(verifiedBefore.rootInode).toBeTruthy();

        // Replace galleryRoot at the EXACT SAME path with a brand-new directory containing identically named folders.
        const originalBackup = path.join(env.root, 'gallery-original-physical');
        await fs.rename(env.galleryRoot, originalBackup);
        await createMediaFile(env.galleryRoot, 'Alice/Work01/01.jpg', 'decoy-same-name');
        try {
          const swapped = env.libraryIdentityService.preflight();
          expect(swapped.state).toBe('identity_mismatch');
          expect(swapped.blocking).toBe(true);
          expect(swapped.reasonCode).toBe('LIBRARY_IDENTITY_MISMATCH');
          expect(swapped.detail).toMatch(/physical volume or directory identity changed/i);

          const blockedScan = await env.scannerService.scanAll('manual');
          expect(blockedScan?.safetyGuard?.blocked).toBe(true);
          expect(blockedScan?.safetyGuard?.code).toBe('LIBRARY_IDENTITY_MISMATCH');
          expect(blockedScan?.safetyGuard?.canConfirm).toBe(false);
        } finally {
          await fs.rm(env.galleryRoot, { recursive: true, force: true });
          await fs.rename(originalBackup, env.galleryRoot);
        }

        // Restoring the original physical directory recovers cleanly to 'verified'.
        const restored = env.libraryIdentityService.preflight();
        expect(restored.state).toBe('verified');
        expect(restored.blocking).toBe(false);
      } finally {
        env.cleanup();
      }
    });

    it('triggers confirmable R6 MASS_MEDIA_DISAPPEARANCE when creator and work dirs exist but >=30% of >=20 media files vanish (CG5-07)', async () => {
      const env = await setupIsolatedEnv('cg5-07-media-coverage-r6');
      try {
        const works = ['Alice/Work01', 'Alice/Work02', 'Bob/Work01', 'Bob/Work02'];
        for (const work of works) {
          for (let img = 1; img <= 6; img += 1) {
            await createMediaFile(env.galleryRoot, `${work}/0${img}.jpg`, `${work}-${img}`);
          }
        }
        expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');
        const countActiveImages = () =>
          Number(
            (
              env.databaseManager.connection
                .prepare('SELECT COUNT(*) AS count FROM images WHERE is_deleted = 0 AND is_trashed = 0')
                .get() as { count: number }
            ).count
          );
        expect(countActiveImages()).toBe(24);

        // Delete 4 of 6 images in every work (16/24 = 66.7% vanished), leaving 2 images per work so all 4 works stay alive!
        for (const work of works) {
          for (let img = 3; img <= 6; img += 1) {
            await fs.rm(path.join(env.galleryRoot, `${work}/0${img}.jpg`), { force: true });
          }
        }

        const blocked = await env.scannerService.scanAll('manual');
        expect(blocked?.safetyGuard?.blocked).toBe(true);
        expect(blocked?.safetyGuard?.rule).toBe('R6');
        expect(blocked?.safetyGuard?.code).toBe('MASS_MEDIA_DISAPPEARANCE');
        expect(blocked?.safetyGuard?.canConfirm).toBe(true);
        expect(blocked?.safetyGuard?.missingDigest).toBeTruthy();
        expect(blocked?.safetyGuard?.metrics.unexplainedMissingCreators).toBe(0);
        expect(blocked?.safetyGuard?.metrics.unexplainedMissingWorks).toBe(0);
        expect(blocked?.safetyGuard?.metrics.indexedActiveImages).toBe(24);
        expect(blocked?.safetyGuard?.metrics.unexplainedMissingImages).toBe(16);
        expect(countActiveImages()).toBe(24);

        // Two-step confirmation commits the 16 missing media soft-deletes cleanly.
        const confirmed = await env.scannerService.scanAll('manual', {
          confirmMissingDigest: blocked!.safetyGuard!.missingDigest!
        });
        expect(confirmed?.status).toBe('completed');
        expect(confirmed?.discoveryTrusted).toBe(true);
        expect(confirmed?.safetyGuard).toBeUndefined();
        expect(countActiveImages()).toBe(8);
      } finally {
        env.cleanup();
      }
    });
  });
});
