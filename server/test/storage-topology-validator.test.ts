import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { RETAINED_ORIGINALS_DIRECTORY } from '../src/constants/retained-originals.js';
import { PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME } from '../src/services/maintenance-operation-lock.js';
import { LocalIngestPasswordStore } from '../src/services/local-ingest-password-store.js';
import { LocalIngestSettingsService, defaultLocalIngestSettings } from '../src/services/local-ingest-settings-service.js';
import {
  assertValidStorageTopology,
  StorageTopologyError,
  StorageTopologyValidator,
  validateStorageTopology
} from '../src/services/storage-topology-validator.js';
import { requestTestApp } from './http-test-utils.js';

const tempRoots: string[] = [];
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

async function makeTempRoot(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe.sequential('W2-S1B StorageTopologyValidator and enforcement gates', () => {
  describe('1. Allowed layouts and zero-write probing (Q1=A)', () => {
    it('accepts the default layout with dataRoot sibling subdirs and reserved gallery/derivative subdirs', async () => {
      const root = await makeTempRoot('cosgallery-topology-legal-');
      const dataRoot = path.join(root, 'data');
      const galleryRoot = path.join(root, 'gallery');
      const dbDir = path.join(dataRoot, 'db');
      const privateDir = path.join(dataRoot, 'private');
      const thumbnailsDir = path.join(dataRoot, 'thumbnails');
      const previewsDir = path.join(dataRoot, 'previews');
      const scanErrorReportDir = path.join(dataRoot, 'scan-errors');
      const catalogDir = path.join(dataRoot, 'catalog');
      const backupRoot = path.join(root, 'backups');
      const inboxRoot = path.join(root, 'ingest-inbox');
      const processingRoot = path.join(root, 'ingest-processing');
      const waitingRoot = path.join(root, 'ingest-waiting');

      const galleryQuarantine = path.join(galleryRoot, PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME);
      const thumbsQuarantine = path.join(thumbnailsDir, PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME);
      const previewsQuarantine = path.join(previewsDir, PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME);
      const retainedRoot = path.join(galleryRoot, RETAINED_ORIGINALS_DIRECTORY);
      const retainedWork = path.join(galleryRoot, 'CreatorA', 'Work01', RETAINED_ORIGINALS_DIRECTORY);

      await Promise.all(
        [
          dataRoot,
          galleryRoot,
          dbDir,
          privateDir,
          thumbnailsDir,
          previewsDir,
          scanErrorReportDir,
          catalogDir,
          backupRoot,
          inboxRoot,
          processingRoot,
          waitingRoot,
          galleryQuarantine,
          thumbsQuarantine,
          previewsQuarantine,
          retainedRoot,
          retainedWork
        ].map((dir) => fs.mkdir(dir, { recursive: true }))
      );

      const validator = new StorageTopologyValidator();
      const result = validator.validate({
        dataRoot,
        galleryRoot,
        dbDir,
        privateDir,
        thumbnailsDir,
        previewsDir,
        quarantineDir: [galleryQuarantine, thumbsQuarantine, previewsQuarantine],
        backupRoot,
        inboxRoot,
        processingRoot,
        waitingRoot,
        scanErrorReportDir,
        catalogDir,
        retainedOriginalsDir: [retainedRoot, retainedWork]
      });

      expect(result).toEqual({ ok: true, issues: [] });
      expect(() =>
        validator.assertValid({
          dataRoot,
          galleryRoot: path.join(dataRoot, 'gallery'),
          dbDir,
          privateDir,
          thumbnailsDir,
          previewsDir,
          backupRoot: path.join(dataRoot, 'recovery-points'),
          scanErrorReportDir,
          catalogDir
        })
      ).not.toThrow();
    });

    it('accepts sibling layout where data, gallery, db, thumbnails, previews, and backups are independent siblings', async () => {
      const root = await makeTempRoot('cosgallery-topology-siblings-');
      const result = validateStorageTopology({
        dataRoot: path.join(root, 'data'),
        galleryRoot: path.join(root, 'gallery'),
        dbDir: path.join(root, 'db'),
        privateDir: path.join(root, 'data', 'private'),
        thumbnailsDir: path.join(root, 'thumbnails'),
        previewsDir: path.join(root, 'previews'),
        backupRoot: path.join(root, 'backups'),
        scanErrorReportDir: path.join(root, 'data', 'scan-errors'),
        catalogDir: path.join(root, 'data', 'catalog')
      });

      expect(result).toEqual({ ok: true, issues: [] });
    });

    it('performs zero mkdirSync or file writes to GALLERY_ROOT during topology probing', async () => {
      const root = await makeTempRoot('cosgallery-topology-readonly-');
      const missingGallery = path.join(root, 'missing-gallery');
      const existingGallery = path.join(root, 'existing-gallery');
      await fs.mkdir(existingGallery, { recursive: true });

      const mkdirSpy = vi.spyOn(fsSync, 'mkdirSync');
      const writeSpy = vi.spyOn(fsSync, 'writeFileSync');
      const appendSpy = vi.spyOn(fsSync, 'appendFileSync');
      const openSpy = vi.spyOn(fsSync, 'openSync');

      const missingResult = validateStorageTopology({
        dataRoot: path.join(root, 'data'),
        galleryRoot: missingGallery,
        dbDir: path.join(root, 'data', 'db'),
        privateDir: path.join(root, 'data', 'private'),
        thumbnailsDir: path.join(root, 'data', 'thumbnails'),
        previewsDir: path.join(root, 'data', 'previews'),
        backupRoot: path.join(root, 'backups'),
        scanErrorReportDir: path.join(root, 'data', 'scan-errors'),
        catalogDir: path.join(root, 'data', 'catalog')
      });

      const existingResult = validateStorageTopology({
        dataRoot: path.join(root, 'data'),
        galleryRoot: existingGallery,
        dbDir: path.join(root, 'data', 'db'),
        thumbnailsDir: path.join(root, 'data', 'thumbnails'),
        previewsDir: path.join(root, 'data', 'previews')
      });

      expect(missingResult.ok).toBe(true);
      expect(existingResult.ok).toBe(true);
      expect(mkdirSpy).not.toHaveBeenCalled();
      expect(writeSpy).not.toHaveBeenCalled();
      expect(appendSpy).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();
      expect(fsSync.existsSync(missingGallery)).toBe(false);
      expect(fsSync.readdirSync(existingGallery)).toEqual([]);
    });
  });

  describe('2. Forbidden overlaps, containment violations, and sanitized errors', () => {
    it('rejects all forbidden overlap combinations with exact issue codes and sanitized messages', async () => {
      const root = await makeTempRoot('cosgallery-topology-overlaps-');
      const base = {
        dataRoot: path.join(root, 'data'),
        galleryRoot: path.join(root, 'gallery'),
        dbDir: path.join(root, 'data', 'db'),
        privateDir: path.join(root, 'data', 'private'),
        thumbnailsDir: path.join(root, 'data', 'thumbnails'),
        previewsDir: path.join(root, 'data', 'previews'),
        backupRoot: path.join(root, 'backups'),
        inboxRoot: path.join(root, 'inbox'),
        processingRoot: path.join(root, 'processing'),
        waitingRoot: path.join(root, 'waiting'),
        scanErrorReportDir: path.join(root, 'data', 'scan-errors'),
        catalogDir: path.join(root, 'data', 'catalog')
      };

      const cases: Array<{
        name: string;
        snapshot: Parameters<typeof validateStorageTopology>[0];
        expectedCode: string;
        expectedRoles: string[];
      }> = [
        {
          name: 'thumbnailsDir inside galleryRoot',
          snapshot: { ...base, thumbnailsDir: path.join(base.galleryRoot, 'thumbs') },
          expectedCode: 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT',
          expectedRoles: ['galleryRoot', 'thumbnailsDir']
        },
        {
          name: 'galleryRoot inside thumbnailsDir',
          snapshot: { ...base, galleryRoot: path.join(base.thumbnailsDir, 'gallery') },
          expectedCode: 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT',
          expectedRoles: ['thumbnailsDir', 'galleryRoot']
        },
        {
          name: 'thumbnailsDir === previewsDir',
          snapshot: { ...base, previewsDir: base.thumbnailsDir },
          expectedCode: 'STORAGE_TOPOLOGY_EQUAL_ROOTS',
          expectedRoles: ['thumbnailsDir', 'previewsDir']
        },
        {
          name: 'previewsDir inside dbDir',
          snapshot: { ...base, previewsDir: path.join(base.dbDir, 'previews') },
          expectedCode: 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT',
          expectedRoles: ['dbDir', 'previewsDir']
        },
        {
          name: 'backupRoot inside dbDir',
          snapshot: { ...base, backupRoot: path.join(base.dbDir, 'backups') },
          expectedCode: 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT',
          expectedRoles: ['dbDir', 'backupRoot']
        },
        {
          name: 'processingRoot inside galleryRoot',
          snapshot: { ...base, processingRoot: path.join(base.galleryRoot, 'processing') },
          expectedCode: 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT',
          expectedRoles: ['galleryRoot', 'processingRoot']
        },
        {
          name: 'waitingRoot equal to processingRoot',
          snapshot: { ...base, waitingRoot: base.processingRoot },
          expectedCode: 'STORAGE_TOPOLOGY_EQUAL_ROOTS',
          expectedRoles: ['processingRoot', 'waitingRoot']
        },
        {
          name: 'waitingRoot inside processingRoot',
          snapshot: { ...base, waitingRoot: path.join(base.processingRoot, 'waiting') },
          expectedCode: 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT',
          expectedRoles: ['processingRoot', 'waitingRoot']
        },
        {
          name: 'thumbnailsDir equal to dataRoot',
          snapshot: { ...base, thumbnailsDir: base.dataRoot },
          expectedCode: 'STORAGE_TOPOLOGY_EQUAL_ROOTS',
          expectedRoles: ['thumbnailsDir', 'dataRoot']
        },
        {
          name: 'dbDir overlapping privateDir',
          snapshot: { ...base, privateDir: path.join(base.dbDir, 'private') },
          expectedCode: 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT',
          expectedRoles: ['dbDir', 'privateDir']
        },
        {
          name: 'misplaced quarantineDir inside galleryRoot',
          snapshot: { ...base, quarantineDir: path.join(base.galleryRoot, 'wrong-quarantine') },
          expectedCode: 'STORAGE_TOPOLOGY_QUARANTINE_MISPLACED',
          expectedRoles: ['galleryRoot', 'quarantineDir']
        },
        {
          name: 'quarantineDir inside dbDir',
          snapshot: { ...base, quarantineDir: path.join(base.dbDir, PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME) },
          expectedCode: 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT',
          expectedRoles: ['dbDir', 'quarantineDir']
        },
        {
          name: 'retainedOriginalsDir inside thumbnailsDir',
          snapshot: { ...base, retainedOriginalsDir: path.join(base.thumbnailsDir, RETAINED_ORIGINALS_DIRECTORY) },
          expectedCode: 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT',
          expectedRoles: ['thumbnailsDir', 'retainedOriginalsDir']
        },
        {
          name: 'non-absolute path',
          snapshot: { ...base, inboxRoot: 'relative-inbox' },
          expectedCode: 'STORAGE_TOPOLOGY_NON_ABSOLUTE_PATH',
          expectedRoles: ['inboxRoot']
        }
      ];

      for (const testCase of cases) {
        const result = validateStorageTopology(testCase.snapshot);
        expect(result.ok, testCase.name).toBe(false);
        expect(
          result.issues.some(
            (issue) =>
              issue.code === testCase.expectedCode &&
              testCase.expectedRoles.every((role) => issue.roles.includes(role as never))
          ),
          `${testCase.name}: ${JSON.stringify(result.issues)}`
        ).toBe(true);

        // Sanitization guarantee: raw host paths must NEVER appear in issues or StorageTopologyError.
        for (const issue of result.issues) {
          expect(issue.sanitizedMessage).not.toContain(root);
        }
        try {
          assertValidStorageTopology(testCase.snapshot);
          expect.unreachable(`${testCase.name} should have thrown StorageTopologyError`);
        } catch (error) {
          expect(error).toBeInstanceOf(StorageTopologyError);
          const topologyError = error as StorageTopologyError;
          expect(topologyError.code).toBe('STORAGE_TOPOLOGY_INVALID');
          expect(topologyError.status).toBe(409);
          expect(topologyError.issues.length).toBeGreaterThan(0);
          expect(topologyError.message).not.toContain(root);
        }
      }
    });

    if (process.platform === 'win32') {
      it('treats case-variant Windows paths as identical overlaps', async () => {
        const root = await makeTempRoot('cosgallery-topology-win-case-');
        const thumbsUpper = path.join(root, 'THUMBS');
        const previewsLower = path.join(root, 'thumbs');
        const result = validateStorageTopology({
          galleryRoot: path.join(root, 'gallery'),
          thumbnailsDir: thumbsUpper,
          previewsDir: previewsLower
        });
        expect(result.ok).toBe(false);
        expect(result.issues.some((issue) => issue.code === 'STORAGE_TOPOLOGY_EQUAL_ROOTS')).toBe(true);
      });
    }
  });

  describe('3. Real Windows NTFS junction / symlink detection across validator, storageService, and scanner rebuilds', () => {
    async function setupIsolatedRebuildFixture(name: string) {
      const root = await makeTempRoot(`cosgallery-topology-junc-${name}-`);
      const dataRoot = path.join(root, 'data');
      const dbDir = path.join(dataRoot, 'db');
      const galleryRoot = path.join(root, 'gallery');
      const thumbnailsDir = path.join(dataRoot, 'thumbnails');
      const previewsDir = path.join(dataRoot, 'previews');
      const backupRoot = path.join(root, 'backups');

      await Promise.all([
        fs.mkdir(dbDir, { recursive: true }),
        fs.mkdir(path.join(galleryRoot, 'CreatorAlpha', 'Work01'), { recursive: true }),
        fs.mkdir(thumbnailsDir, { recursive: true }),
        fs.mkdir(previewsDir, { recursive: true })
      ]);

      const originalFile = path.join(galleryRoot, 'CreatorAlpha', 'Work01', '01.jpg');
      await fs.writeFile(originalFile, 'synthetic-original-image-bytes');

      vi.stubEnv('NODE_ENV', 'test');
      vi.stubEnv('COS_GALLERY_MODE', '1');
      vi.stubEnv('DATA_ROOT', dataRoot);
      vi.stubEnv('DB_DIR', dbDir);
      vi.stubEnv('GALLERY_ROOT', galleryRoot);
      vi.stubEnv('THUMBNAILS_DIR', thumbnailsDir);
      vi.stubEnv('PREVIEWS_DIR', previewsDir);
      vi.stubEnv('BACKUP_ROOT', backupRoot);
      vi.resetModules();

      const generateThumbnailDerivativeMock = vi.fn(async (_sourcePath: string, relativePath: string) => ({
        thumbnailPath: `00/${path.basename(relativePath)}.webp`,
        generatedThumbnail: true
      }));
      const generateDerivativesMock = vi.fn(async (_sourcePath: string, relativePath: string) => ({
        width: 1000,
        height: 1200,
        takenAt: null,
        durationMs: null,
        mediaType: 'image' as const,
        playbackStrategy: 'preview' as const,
        isAnimated: false,
        thumbnailPath: `00/${path.basename(relativePath)}.thumb.webp`,
        previewPath: `00/${path.basename(relativePath)}.preview.webp`,
        generatedThumbnail: true,
        generatedPreview: true
      }));
      const readMediaMetadataMock = vi.fn(async () => ({
        width: 1000,
        height: 1200,
        takenAt: null,
        durationMs: null,
        mediaType: 'image' as const,
        playbackStrategy: 'preview' as const,
        isAnimated: false
      }));

      vi.doMock('../src/services/derivative-service.js', () => ({
        generateDerivatives: generateDerivativesMock,
        generateThumbnailDerivative: generateThumbnailDerivativeMock,
        readMediaMetadata: readMediaMetadataMock
      }));

      const { initializePersistentDatabase } = await import('../src/db/init-database.js');
      initializePersistentDatabase();

      const { databaseManager } = await import('../src/db/database.js');
      const { storageService } = await import('../src/services/storage-service.js');
      const { scannerService } = await import('../src/services/scanner-service.js');
      const { imageRepository } = await import('../src/db/repositories.js');
      const { createApp } = await import('../src/app.js');
      const { StorageTopologyError: FreshStorageTopologyError, validateStorageTopology: freshValidate } = await import(
        '../src/services/storage-topology-validator.js'
      );

      const initialScan = await scannerService.scanAll('initial');
      expect(initialScan?.status).toBe('completed');
      expect(imageRepository.countFeed()).toBe(1);

      generateThumbnailDerivativeMock.mockClear();
      generateDerivativesMock.mockClear();

      return {
        root,
        dataRoot,
        dbDir,
        galleryRoot,
        thumbnailsDir,
        previewsDir,
        backupRoot,
        originalFile,
        databaseManager,
        storageService,
        scannerService,
        imageRepository,
        createApp,
        StorageTopologyError: FreshStorageTopologyError,
        validateStorageTopology: freshValidate,
        generateThumbnailDerivativeMock,
        generateDerivativesMock,
        cleanup: () => {
          vi.doUnmock('../src/services/derivative-service.js');
          databaseManager.close();
        }
      };
    }

    it('rejects thumbnailsDir NTFS junction pointing to galleryRoot across validator, storageService, /api/health, and rebuilds before destructive work', async () => {
      const ctx = await setupIsolatedRebuildFixture('root-link');
      try {
        // Replace thumbnailsDir with a real NTFS junction (dir symlink on POSIX) pointing to galleryRoot.
        await fs.rm(ctx.thumbnailsDir, { recursive: true, force: true });
        fsSync.symlinkSync(ctx.galleryRoot, ctx.thumbnailsDir, DIR_LINK_TYPE);

        const validation = ctx.validateStorageTopology({
          dataRoot: ctx.dataRoot,
          galleryRoot: ctx.galleryRoot,
          dbDir: ctx.dbDir,
          privateDir: path.join(ctx.dataRoot, 'private'),
          thumbnailsDir: ctx.thumbnailsDir,
          previewsDir: ctx.previewsDir,
          backupRoot: ctx.backupRoot
        });
        expect(validation.ok).toBe(false);
        expect(validation.issues.some((issue) => issue.code === 'STORAGE_TOPOLOGY_ROOT_SYMLINK')).toBe(true);
        expect(validation.issues.some((issue) => issue.code === 'STORAGE_TOPOLOGY_EQUAL_ROOTS')).toBe(true);

        const storageState = ctx.storageService.refreshAvailability();
        expect(storageState.libraryAvailable).toBe(false);
        expect(storageState.galleryRootStatus).toBe('topology_invalid');
        expect(storageState.reason).toBeTruthy();
        expect(storageState.reason!).not.toContain(ctx.root);

        const app = ctx.createApp();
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
        expect(JSON.stringify(health.body)).not.toContain(ctx.root);

        // rebuildThumbnails MUST fail closed with StorageTopologyError BEFORE touching cache or gallery originals!
        await expect(ctx.scannerService.rebuildThumbnails('junction-test')).rejects.toMatchObject({
          name: 'StorageTopologyError',
          code: 'STORAGE_TOPOLOGY_INVALID',
          status: 409
        });
        expect(ctx.generateThumbnailDerivativeMock).not.toHaveBeenCalled();
        expect(await fs.readFile(ctx.originalFile, 'utf8')).toBe('synthetic-original-image-bytes');

        // rebuildLibraryIndex MUST also fail closed BEFORE resetting indexed rows!
        await expect(ctx.scannerService.rebuildLibraryIndex('junction-rebuild')).rejects.toBeInstanceOf(
          ctx.StorageTopologyError
        );
        expect(ctx.imageRepository.countFeed()).toBe(1);
        expect(await fs.readFile(ctx.originalFile, 'utf8')).toBe('synthetic-original-image-bytes');

        // HTTP rebuild-thumbnails endpoint MUST surface 409 STORAGE_TOPOLOGY_INVALID (not 500).
        const rebuildThumbHttp = await requestTestApp(app, 'POST', '/api/admin/rebuild-thumbnails', {
          host: 'localhost:4141',
          'x-foldergram-intent': '1'
        });
        expect(rebuildThumbHttp.status).toBe(409);
        expect(rebuildThumbHttp.body).toMatchObject({
          ok: false,
          code: 'STORAGE_TOPOLOGY_INVALID'
        });
        expect(JSON.stringify(rebuildThumbHttp.body)).not.toContain(ctx.root);
      } finally {
        ctx.cleanup();
      }
    });

    it('rejects a child NTFS junction inside thumbnailsDir pointing to galleryRoot before clearing cache', async () => {
      const ctx = await setupIsolatedRebuildFixture('child-link');
      try {
        const sentinelThumb = path.join(ctx.thumbnailsDir, 'keep-sentinel.txt');
        await fs.writeFile(sentinelThumb, 'must-not-be-cleared');

        const childJunction = path.join(ctx.thumbnailsDir, 'linked-gallery');
        fsSync.symlinkSync(ctx.galleryRoot, childJunction, DIR_LINK_TYPE);

        const validation = ctx.validateStorageTopology({
          dataRoot: ctx.dataRoot,
          galleryRoot: ctx.galleryRoot,
          dbDir: ctx.dbDir,
          thumbnailsDir: ctx.thumbnailsDir,
          previewsDir: ctx.previewsDir,
          backupRoot: ctx.backupRoot
        });
        expect(validation.ok).toBe(false);
        expect(
          validation.issues.some(
            (issue) =>
              issue.code === 'STORAGE_TOPOLOGY_CHILD_SYMLINK_OVERLAP' &&
              issue.roles.includes('thumbnailsDir') &&
              issue.roles.includes('galleryRoot')
          )
        ).toBe(true);

        const storageState = ctx.storageService.refreshAvailability({ inspectDerivativeChildren: true });
        expect(storageState.libraryAvailable).toBe(false);
        expect(storageState.galleryRootStatus).toBe('topology_invalid');

        await expect(ctx.scannerService.rebuildThumbnails('child-junction-test')).rejects.toMatchObject({
          name: 'StorageTopologyError',
          code: 'STORAGE_TOPOLOGY_INVALID',
          status: 409
        });
        expect(ctx.generateThumbnailDerivativeMock).not.toHaveBeenCalled();
        expect(await fs.readFile(sentinelThumb, 'utf8')).toBe('must-not-be-cleared');
        expect(await fs.readFile(ctx.originalFile, 'utf8')).toBe('synthetic-original-image-bytes');
      } finally {
        ctx.cleanup();
      }
    });

    it('detects ancestor NTFS junction pointing onto galleryRoot and symlinked delete-quarantine dirs', async () => {
      const root = await makeTempRoot('cosgallery-topology-ancestor-junc-');
      const galleryRoot = path.join(root, 'gallery');
      const junctionParent = path.join(root, 'junction-parent');
      await fs.mkdir(galleryRoot, { recursive: true });
      fsSync.symlinkSync(galleryRoot, junctionParent, DIR_LINK_TYPE);

      const ancestorResult = validateStorageTopology({
        galleryRoot,
        thumbnailsDir: path.join(junctionParent, 'nested-thumbs'),
        previewsDir: path.join(root, 'previews')
      });
      expect(ancestorResult.ok).toBe(false);
      expect(ancestorResult.issues.some((issue) => issue.code === 'STORAGE_TOPOLOGY_ANCESTOR_SYMLINK')).toBe(true);
      expect(ancestorResult.issues.some((issue) => issue.code === 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT')).toBe(true);

      const externalTarget = path.join(root, 'external-target');
      await fs.mkdir(externalTarget, { recursive: true });
      fsSync.symlinkSync(
        externalTarget,
        path.join(galleryRoot, PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME),
        DIR_LINK_TYPE
      );
      const quarantineLinkResult = validateStorageTopology({
        galleryRoot,
        thumbnailsDir: path.join(root, 'thumbnails'),
        previewsDir: path.join(root, 'previews')
      });
      expect(quarantineLinkResult.ok).toBe(false);
      expect(quarantineLinkResult.issues.some((issue) => issue.code === 'STORAGE_TOPOLOGY_ROOT_SYMLINK')).toBe(true);
    });
  });

  describe('4. LocalIngestSettingsService topology enforcement', () => {
    it('blocks saving inboxRoot, processingRoot, or waitingRoot overlapping protected storage roots and allows valid separate roots', async () => {
      const root = await makeTempRoot('cosgallery-topology-ingest-settings-');
      const dataRoot = path.join(root, 'data');
      const galleryRoot = path.join(root, 'gallery');
      const dbDir = path.join(dataRoot, 'db');
      const privateDir = path.join(dataRoot, 'private');
      const thumbnailsDir = path.join(dataRoot, 'thumbnails');
      const previewsDir = path.join(dataRoot, 'previews');
      const backupRoot = path.join(root, 'backups');
      const scanErrorReportDir = path.join(dataRoot, 'scan-errors');
      const catalogDir = path.join(dataRoot, 'catalog');
      const inboxRoot = path.join(root, 'inbox');
      const processingRoot = path.join(root, 'processing');
      const waitingRoot = path.join(root, 'waiting');

      await Promise.all(
        [galleryRoot, dbDir, thumbnailsDir, previewsDir, backupRoot, inboxRoot, processingRoot, waitingRoot].map((dir) =>
          fs.mkdir(dir, { recursive: true })
        )
      );

      const values = new Map<string, string>([['local-admission.waiting-root.v1', waitingRoot]]);
      const repository = {
        get: (key: string) => values.get(key) ?? null,
        setMany: vi.fn((entries: Array<{ key: string; value: string }>) => {
          for (const entry of entries) {
            values.set(entry.key, entry.value);
          }
        })
      };

      const service = new LocalIngestSettingsService(
        galleryRoot,
        repository,
        new LocalIngestPasswordStore(privateDir),
        {
          dataRoot,
          dbDir,
          privateDir,
          thumbnailsDir,
          previewsDir,
          backupRoot,
          scanErrorReportDir,
          catalogDir
        }
      );

      const baseSettings = {
        ...defaultLocalIngestSettings(galleryRoot),
        inboxRoot,
        processingRoot
      };

      const forbiddenInputs = [
        { label: 'inbox inside galleryRoot', patch: { inboxRoot: path.join(galleryRoot, 'nested') } },
        { label: 'processing inside dbDir', patch: { processingRoot: path.join(dbDir, 'nested') } },
        { label: 'inbox equal thumbnailsDir', patch: { inboxRoot: thumbnailsDir } },
        { label: 'processing inside previewsDir', patch: { processingRoot: path.join(previewsDir, 'nested') } },
        { label: 'inbox inside backupRoot', patch: { inboxRoot: path.join(backupRoot, 'nested') } },
        { label: 'processing equal privateDir', patch: { processingRoot: privateDir } },
        { label: 'inbox overlapping stored waitingRoot', patch: { inboxRoot: waitingRoot } },
        { label: 'explicit waitingRoot overlapping processingRoot', patch: { waitingRoot: processingRoot } }
      ];

      for (const testCase of forbiddenInputs) {
        expect(() => service.save({ ...baseSettings, ...testCase.patch }), testCase.label).toThrow(StorageTopologyError);
      }

      // NTFS junction inboxRoot pointing to thumbnailsDir must also be blocked.
      const linkedInbox = path.join(root, 'linked-inbox');
      fsSync.symlinkSync(thumbnailsDir, linkedInbox, DIR_LINK_TYPE);
      expect(() => service.save({ ...baseSettings, inboxRoot: linkedInbox })).toThrow(StorageTopologyError);

      // Zero writes occurred during all rejected save attempts.
      expect(repository.setMany).not.toHaveBeenCalled();

      // validate() reports topology errors and never creates a missing overlapping processingRoot inside dbDir.
      const missingProcessingInsideDb = path.join(dbDir, 'must-not-mkdir');
      const invalidCheck = await service.validate({
        ...baseSettings,
        processingRoot: missingProcessingInsideDb
      });
      expect(invalidCheck.valid).toBe(false);
      expect(invalidCheck.errors.some((message) => /dbDir.*processingRoot/i.test(message))).toBe(true);
      expect(fsSync.existsSync(missingProcessingInsideDb)).toBe(false);

      // Valid non-overlapping roots save cleanly.
      const saved = service.save({ ...baseSettings, allowlist: ['CreatorAlpha'] });
      expect(saved.inboxRoot).toBe(inboxRoot);
      expect(saved.processingRoot).toBe(processingRoot);
      expect(saved.allowlist).toEqual(['CreatorAlpha']);
      expect(repository.setMany).toHaveBeenCalledTimes(1);
    });
  });
});
