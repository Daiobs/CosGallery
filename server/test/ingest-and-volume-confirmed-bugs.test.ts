import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestTestApp } from './http-test-utils.js';

let tinyJpeg!: Buffer;

async function writeFileEnsuringDir(targetPath: string, content: Buffer | string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, content);
}

describe.sequential('Confirmed Backend Ingest & Multi-Volume Bug Regressions', () => {
  let tempRoot = '';
  let root = '';
  const closers: Array<() => Promise<void> | void> = [];
  const adminHeaders = { 'x-foldergram-intent': '1' };

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-ingest-bugs-'));
    tinyJpeg = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 72, g: 130, b: 196 } }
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
    vi.doUnmock('../src/utils/movable-image-metadata.js');
    vi.restoreAllMocks();
    while (closers.length > 0) {
      try {
        await closers.pop()!();
      } catch {
        // Ignore teardown noise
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
      VOL3_ROOT: path.join(root, 'vol-3-offline'),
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
    for (const [key, dir] of Object.entries(dirs)) {
      if (key === 'VOL3_ROOT') continue;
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
      APP_ENV_FILE: path.join(root, 'absent.env'),
      APP_RUN_CONFIG_FILE: path.join(root, 'absent.run.xml'),
      ...extraEnv
    };
    for (const [key, value] of Object.entries(envVars)) {
      vi.stubEnv(key, value);
    }

    // Let databaseManager.connection perform a single clean test-template bootstrap
    // (avoiding redundant double migration that can misclassify the fresh test DB as a pre-migration upgrade).
    const { databaseManager } = await import('../src/db/database.js');
    const { storageService } = await import('../src/services/storage-service.js');
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const { volumeManagementService } = await import('../src/services/volume-management-service.js');
    const { createApp } = await import('../src/app.js');

    const db = databaseManager.connection;
    db.prepare(
      'INSERT INTO app_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run('local-admission.waiting-root.v1', dirs.WAITING_PRIMARY);
    storageService.refreshAvailability();
    volumeRegistryService.invalidateCache(db);
    volumeManagementService.invalidateCapacityCache();

    closers.push(() => {
      volumeManagementService.invalidateCapacityCache();
      databaseManager.close();
    });

    return { dirs, db, app: createApp(), storageService, volumeRegistryService, volumeManagementService };
  }

  async function createAdmissionReviewFixture(extraMembers: Record<string, Buffer>) {
    const env = await initIsolatedEnv();
    const gallery = env.dirs.GALLERY_ROOT;
    const waiting = path.join(root, `waiting-${Math.random().toString(16).slice(2, 8)}`);
    const creatorInbox = path.join(waiting, 'Sample Creator');
    const workName = 'NO.007 Sample Work';
    const sourceDir = path.join(creatorInbox, workName);
    await Promise.all([fs.mkdir(gallery, { recursive: true }), fs.mkdir(sourceDir, { recursive: true })]);

    const members: Record<string, Buffer> = { '01-valid.jpg': tinyJpeg, ...extraMembers };
    for (const [rel, bytes] of Object.entries(members)) {
      await writeFileEnsuringDir(path.join(sourceDir, rel), bytes);
    }

    const db = env.db;
    const [
      { localReviewWebSchemaSql },
      { LocalFolderAdmissionService },
      { LocalReviewWebService },
      { createLocalReviewRouter },
      { ManagedCreatorService },
      { scannerService }
    ] = await Promise.all([
      import('../src/db/local-review-web-schema.js'),
      import('../src/services/local-folder-admission-service.js'),
      import('../src/services/local-review-web-service.js'),
      import('../src/routes/local-review-routes.js'),
      import('../src/services/managed-creator-service.js'),
      import('../src/services/scanner-service.js')
    ]);

    db.exec(localReviewWebSchemaSql);
    db.prepare('UPDATE storage_volumes SET waiting_root_path = ? WHERE id = 1').run(waiting);
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('local-admission.waiting-root.v1', ?)").run(waiting);
    env.volumeRegistryService.invalidateCache(db);

    const creatorId = new ManagedCreatorService(db, gallery).create({
      name: 'Sample Creator',
      rating: 'R15',
      preference: 'liked'
    }).id;

    const admission = new LocalFolderAdmissionService(db, gallery);
    const preview = await admission.preview({ creatorId, inputRoot: creatorInbox, directories: [workName] });
    const plan = {
      ...preview,
      confirmed: true,
      items: preview.items.map((item) => ({
        ...item,
        identity: { kind: 'new' as const },
        reason: 'Synthetic admission review test'
      }))
    };

    const scanFail = vi
      .spyOn(scannerService, 'scanCosCreators')
      .mockRejectedValueOnce(new Error('Synthetic scan failure after directory move'));
    await expect(admission.apply(plan)).rejects.toThrow('Synthetic scan failure');
    scanFail.mockRestore();

    const web = new LocalReviewWebService(db, { galleryRoot: gallery, admission });
    const app = express();
    app.use(express.json());
    app.use('/review', createLocalReviewRouter(web));

    return {
      db,
      gallery,
      waiting,
      creatorId,
      planId: plan.planId,
      itemKey: plan.items[0]!.key,
      web,
      app
    };
  }

  describe('P0-4: POST /api/admin/storage/volumes/:id/scan surfaces catalogError explicitly', () => {
    it('returns HTTP 409/500 with ok=false instead of silent HTTP 200 when catalog reconciliation fails', async () => {
      const env = await initIsolatedEnv();
      const [{ scannerService }, { CreatorVolumeInvariantError }, { CatalogReconcileSafetyError }] = await Promise.all([
        import('../src/services/scanner-service.js'),
        import('../src/db/storage-volume-bootstrap.js'),
        import('../src/services/archive-catalog-service.js')
      ]);

      const mockScan = vi.spyOn(scannerService, 'scanAllAndRefreshCatalog');

      mockScan.mockResolvedValueOnce({
        lastScan: { id: 1, status: 'completed' } as never,
        archiveCatalog: null,
        discoveryTrusted: true,
        safetyGuard: null,
        catalogError: new CreatorVolumeInvariantError(
          'CREATOR_MULTI_VOLUME_CONFLICT',
          'Canonical creator already belongs to another volume'
        )
      });
      const conflictRes = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/scan', adminHeaders, {});
      expect(conflictRes.status).toBe(409);
      expect(conflictRes.body).toMatchObject({
        ok: false,
        code: 'CREATOR_MULTI_VOLUME_CONFLICT',
        archiveCatalog: null
      });

      mockScan.mockResolvedValueOnce({
        lastScan: { id: 2, status: 'completed' } as never,
        archiveCatalog: null,
        discoveryTrusted: true,
        safetyGuard: null,
        catalogError: new CatalogReconcileSafetyError('Root reverification blocked')
      });
      const safetyRes = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/scan', adminHeaders, {});
      expect(safetyRes.status).toBe(409);
      expect(safetyRes.body).toMatchObject({
        ok: false,
        code: 'CATALOG_ROOT_REVERIFY_FAILED',
        archiveCatalog: null
      });

      mockScan.mockResolvedValueOnce({
        lastScan: { id: 3, status: 'completed' } as never,
        archiveCatalog: null,
        discoveryTrusted: true,
        safetyGuard: null,
        catalogError: new Error('Synthetic catalog refresh failure')
      });
      const errorRes = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/scan', adminHeaders, {});
      expect(errorRes.status).toBe(500);
      expect(errorRes.body).toMatchObject({
        ok: false,
        code: 'CATALOG_REFRESH_FAILED',
        archiveCatalog: null
      });

      mockScan.mockResolvedValueOnce({
        lastScan: { id: 4, status: 'completed' } as never,
        archiveCatalog: { refreshedAt: '2026-01-01T00:00:00.000Z' } as never,
        discoveryTrusted: true,
        safetyGuard: null,
        catalogError: null
      });
      const okRes = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/scan', adminHeaders, {});
      expect(okRes.status).toBe(200);
      expect(okRes.body).toMatchObject({ ok: true });
    }, 30_000);
  });

  describe('P1-2: Catalog reconciliation filters OS/hidden/excluded dirs, reuses indexed gallery stats, and batches bridge', () => {
    it('ignores system, hidden, and configured excluded folders while preserving CG5-02 under preferIndexedGallery', async () => {
      const env = await initIsolatedEnv();
      const [{ ArchiveCatalogService, CatalogReconcileSafetyError }, { EXCLUDED_FOLDERS_SETTING_KEY }] = await Promise.all([
        import('../src/services/archive-catalog-service.js'),
        import('../src/constants/app-setting-keys.js')
      ]);

      const gallery = env.dirs.GALLERY_ROOT;
      await writeFileEnsuringDir(path.join(gallery, 'Real Creator', 'NO.001 Good Work', '01.jpg'), tinyJpeg);
      await writeFileEnsuringDir(path.join(gallery, 'Real Creator', 'NO.001 Good Work', '02.jpg'), tinyJpeg);
      await writeFileEnsuringDir(path.join(gallery, 'Real Creator', 'ExcludedWork', 'skip.jpg'), tinyJpeg);
      await writeFileEnsuringDir(path.join(gallery, '$RECYCLE.BIN', 'S-1-5-21', 'junk.jpg'), tinyJpeg);
      await writeFileEnsuringDir(path.join(gallery, 'System Volume Information', 'meta.dat'), 'meta');
      await writeFileEnsuringDir(path.join(gallery, '__MACOSX', 'junk', '01.jpg'), tinyJpeg);
      await writeFileEnsuringDir(path.join(gallery, '.cosgallery-delete-quarantine', 'q', '01.jpg'), tinyJpeg);
      await writeFileEnsuringDir(path.join(gallery, '.hidden-scratch', '01.jpg'), tinyJpeg);
      await writeFileEnsuringDir(path.join(gallery, 'CustomExcludedRoot', 'WorkX', '01.jpg'), tinyJpeg);

      env.db.prepare('INSERT INTO app_settings(key, value) VALUES(?, ?)').run(
        EXCLUDED_FOLDERS_SETTING_KEY,
        'CustomExcludedRoot\nReal Creator/ExcludedWork'
      );
      env.db.prepare(
        `INSERT INTO archive_catalog_creators(id,canonical_name,normalized_name,preference,effective_rating,seed_source,seed_source_creator_id)
         VALUES(1,'Real Creator','realcreator','liked','R15','test','p1-2')`
      ).run();

      const catalog = new ArchiveCatalogService(env.db);
      const first = await catalog.reconcileLocalRoot(gallery);
      expect(first.creatorFolders).toBe(1);
      expect(first.unmatchedCreatorFolders).toEqual([]);
      expect(first.localWorks).toBe(1);

      const recordedWorks = env.db
        .prepare('SELECT folder_name, image_count, total_bytes FROM archive_catalog_local_works WHERE is_active = 1')
        .all() as Array<{ folder_name: string; image_count: number; total_bytes: number }>;
      expect(recordedWorks).toEqual([
        { folder_name: 'NO.001 Good Work', image_count: 2, total_bytes: tinyJpeg.length * 2 }
      ]);

      // Seed freshly indexed folders/images and verify preferIndexedGallery avoids per-file fs.stat calls.
      env.db.prepare(
        `INSERT INTO folders(id,slug,name,folder_path,volume_id,role)
         VALUES(10,'real-creator','Real Creator','Real Creator',1,'normal'),
               (11,'good-work','NO.001 Good Work','Real Creator/NO.001 Good Work',1,'carousel_source')`
      ).run();
      env.db.prepare(
        `INSERT INTO images(id,folder_id,filename,extension,relative_path,absolute_path,file_size,width,height,media_type,mime_type,checksum_or_fingerprint,mtime_ms,first_seen_at,sort_timestamp,thumbnail_path,preview_path)
         VALUES(101,11,'01.jpg','.jpg','Real Creator/NO.001 Good Work/01.jpg',?,111,16,16,'image','image/jpeg','fp1',1,'2026-01-01',1,'t1','p1'),
               (102,11,'02.jpg','.jpg','Real Creator/NO.001 Good Work/02.jpg',?,222,16,16,'image','image/jpeg','fp2',1,'2026-01-01',2,'t2','p2')`
      ).run(
        path.join(gallery, 'Real Creator', 'NO.001 Good Work', '01.jpg'),
        path.join(gallery, 'Real Creator', 'NO.001 Good Work', '02.jpg')
      );

      const statSpy = vi.spyOn(fs, 'stat');
      await catalog.reconcileLocalRoot(gallery, undefined, {
        volumeId: 1,
        preferIndexedGallery: true,
        expectedWorkRelativePaths: ['Real Creator/NO.001 Good Work']
      });
      const perFileStats = statSpy.mock.calls.filter(([target]) => String(target).includes('NO.001 Good Work'));
      expect(perFileStats).toHaveLength(0);

      const indexedRow = env.db
        .prepare('SELECT image_count, video_count, total_bytes FROM archive_catalog_local_works WHERE is_active = 1')
        .get() as { image_count: number; video_count: number; total_bytes: number };
      expect(indexedRow).toEqual({ image_count: 2, video_count: 0, total_bytes: 333 });

      // Negative CG5-02 check: removing the work dir must still trigger CATALOG_ROOT_REVERIFY_FAILED under preferIndexedGallery.
      await fs.rm(path.join(gallery, 'Real Creator', 'NO.001 Good Work'), { recursive: true, force: true });
      await expect(
        catalog.reconcileLocalRoot(gallery, undefined, {
          volumeId: 1,
          preferIndexedGallery: true,
          expectedWorkRelativePaths: ['Real Creator/NO.001 Good Work']
        })
      ).rejects.toBeInstanceOf(CatalogReconcileSafetyError);
    }, 30_000);

    it('preserves exact, missing, and conflict semantics in O(C+G) LocalCreatorFolderBridgeService.preview()', async () => {
      const env = await initIsolatedEnv();
      const { LocalCreatorFolderBridgeService } = await import('../src/services/local-creator-folder-bridge-service.js');

      const gallery = env.dirs.GALLERY_ROOT;
      env.db.prepare(
        `INSERT INTO folders(id,slug,name,folder_path,volume_id,role)
         VALUES(10,'alpha','Alpha','Alpha',1,'normal'),
               (11,'shared','Shared','Shared',1,'normal')`
      ).run();
      env.db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id,volume_id,creator_id,root_path,relative_path,absolute_path,folder_name,match_status,is_active,scanned_at)
         VALUES(1,1,NULL,?,'Alpha',?,'Alpha','unmatched',1,'2026-01-01'),
               (2,1,NULL,?,'MissingDir',?,'MissingDir','unmatched',1,'2026-01-01'),
               (3,1,NULL,?,'Shared',?,'Shared','unmatched',1,'2026-01-01'),
               (4,1,NULL,?,'SharedCopy',?,'Shared','unmatched',1,'2026-01-01')`
      ).run(
        gallery,
        path.join(gallery, 'Alpha'),
        gallery,
        path.join(gallery, 'MissingDir'),
        gallery,
        path.join(gallery, 'Shared'),
        gallery,
        path.join(gallery, 'Shared')
      );

      const bridge = new LocalCreatorFolderBridgeService(env.db);
      const preview = bridge.preview(gallery);
      const byId = new Map(preview.map((row) => [row.catalogFolderId, row]));
      expect(byId.get(1)).toMatchObject({ status: 'exact', candidates: [10] });
      expect(byId.get(2)).toMatchObject({ status: 'missing', candidates: [] });
      expect(byId.get(3)).toMatchObject({ status: 'conflict', candidates: [11] });
      expect(byId.get(4)).toMatchObject({ status: 'conflict', candidates: [11] });
    }, 30_000);
  });

  describe('P1-3: LocalFolderAdmission & LocalReviewWebService 4 confirmed bugs', () => {
    it('aligns inventoryAdmissionDirectory against .bmp/.avi while keeping inventoryPlannedDirectory compatible with legacy plans', async () => {
      const { inventoryAdmissionDirectory, inventoryPlannedDirectory } = await import(
        '../src/services/local-folder-admission-service.js'
      );

      const pureBmpDir = path.join(root, 'pure-bmp');
      await writeFileEnsuringDir(path.join(pureBmpDir, '01.bmp'), 'BM-synthetic');
      await expect(inventoryAdmissionDirectory(pureBmpDir)).rejects.toThrow('No supported media found; nothing admitted');

      const pureAviDir = path.join(root, 'pure-avi');
      await writeFileEnsuringDir(path.join(pureAviDir, 'clip.avi'), 'RIFF-synthetic');
      await expect(inventoryAdmissionDirectory(pureAviDir)).rejects.toThrow('No supported media found; nothing admitted');

      const mixedDir = path.join(root, 'mixed-media');
      await writeFileEnsuringDir(path.join(mixedDir, '01.jpg'), tinyJpeg);
      await writeFileEnsuringDir(path.join(mixedDir, '02.bmp'), 'BM-synthetic');
      await writeFileEnsuringDir(path.join(mixedDir, '03.avi'), 'RIFF-synthetic');
      await writeFileEnsuringDir(path.join(mixedDir, '04.ts'), 'TS-synthetic');

      const current = await inventoryAdmissionDirectory(mixedDir);
      expect(Object.fromEntries(current.map((e) => [e.relativePath, e.kind]))).toEqual({
        '01.jpg': 'image',
        '02.bmp': 'other',
        '03.avi': 'other',
        '04.ts': 'video'
      });

      const legacyManifest = current.map((entry) => {
        if (entry.relativePath === '02.bmp') return { ...entry, kind: 'image' as const };
        if (entry.relativePath === '03.avi') return { ...entry, kind: 'video' as const };
        if (entry.relativePath === '04.ts') return { ...entry, kind: 'other' as const };
        return entry;
      });
      const legacyCompat = await inventoryPlannedDirectory(mixedDir, legacyManifest);
      expect(Object.fromEntries(legacyCompat.map((e) => [e.relativePath, e.kind]))).toEqual({
        '01.jpg': 'image',
        '02.bmp': 'image',
        '03.avi': 'video',
        '04.ts': 'other'
      });
    });

    it('classifies >64 MiB MovableImageSizeLimitError as decode_failed in LocalReviewWebService instead of crashing the session', async () => {
      const [{ imageRetentionReason }, { MovableImageSizeLimitError, MAX_MOVABLE_IMAGE_BYTES }] = await Promise.all([
        import('../src/utils/image-retention-diagnosis.js'),
        import('../src/utils/movable-image-metadata.js')
      ]);

      expect(
        imageRetentionReason(new MovableImageSizeLimitError(70 * 1024 * 1024, MAX_MOVABLE_IMAGE_BYTES), 'oversized-65mb.jpg')
      ).toBe('decode_failed');
      expect(
        imageRetentionReason(Object.assign(new Error('Permission denied'), { code: 'EACCES' }), 'oversized-65mb.jpg')
      ).toBeNull();

      vi.resetModules();
      vi.doMock('../src/utils/movable-image-metadata.js', async (importOriginal) => {
        const actual = await importOriginal<typeof import('../src/utils/movable-image-metadata.js')>();
        return {
          ...actual,
          readMovableImageMetadata: async (filename: string, options?: { maxBytes?: number }) => {
            if (path.basename(filename) === 'oversized-65mb.jpg') {
              throw new actual.MovableImageSizeLimitError(68 * 1024 * 1024, actual.MAX_MOVABLE_IMAGE_BYTES);
            }
            return actual.readMovableImageMetadata(filename, options);
          }
        };
      });

      const fixture = await createAdmissionReviewFixture({ 'oversized-65mb.jpg': tinyJpeg });

      const openRes = await requestTestApp(fixture.app, 'POST', '/review/sessions', {}, {
        target: { kind: 'admission', planId: fixture.planId, itemKey: fixture.itemKey },
        creatorId: fixture.creatorId,
        requestKey: 'open-oversized'
      });
      expect(openRes.status).toBe(202);
      const sessionId = openRes.body.sessionId as string;
      await fixture.web.wait(sessionId);

      const session = fixture.web.get(sessionId);
      expect(session.status, session.error ?? '').toBe('ready');
      const issues = fixture.web.files(sessionId, { issuesOnly: true }).items;
      expect(issues).toMatchObject([
        {
          relativePath: 'oversized-65mb.jpg',
          issue: 'decode_failed',
          allowedActions: ['retain_original', 'quarantine'],
          suggestedAction: 'retain_original'
        }
      ]);

      const execRes = await requestTestApp(fixture.app, 'POST', `/review/sessions/${sessionId}/execute`, {}, {
        requestKey: 'exec-oversized',
        confirmed: true,
        note: 'Retain oversized original safely',
        choices: [{ relativePath: 'oversized-65mb.jpg', action: 'retain_original', reason: 'decode_failed' }]
      });
      expect(execRes.status).toBe(202);
      await fixture.web.wait(sessionId);
      expect(fixture.web.get(sessionId).status, fixture.web.get(sessionId).error ?? '').toBe('completed');
    });

    it('resolves live quarantineRoot under rebound volume waiting_root_path instead of stale plan.inputRoot', async () => {
      const env = await initIsolatedEnv();
      const [{ LocalReviewWebService }, { admissionPlanSchema, inventoryAdmissionDirectory }] = await Promise.all([
        import('../src/services/local-review-web-service.js'),
        import('../src/services/local-folder-admission-service.js')
      ]);

      // Simulate volume #2 rebound from oldVolRoot -> newVolRoot (same UUID, legacy_gallery_root preserved).
      const oldGallery = path.join(root, 'old-vol2-absent', 'gallery');
      const oldInput = path.join(root, 'old-vol2-absent', 'waiting', 'Rebound Creator');
      const newGallery = path.join(root, 'new-vol2-live', 'gallery');
      const newWaiting = path.join(root, 'new-vol2-live', 'waiting');
      const liveWorkDir = path.join(newGallery, 'Rebound Creator', 'Work Rebound');
      await fs.mkdir(newWaiting, { recursive: true });
      await writeFileEnsuringDir(path.join(liveWorkDir, '01.jpg'), tinyJpeg);
      await writeFileEnsuringDir(path.join(liveWorkDir, 'broken.jpg'), Buffer.alloc(0));

      const volUuid = 'vol2-rebind-uuid-test';
      env.db.prepare(
        `INSERT INTO storage_volumes(id,volume_uuid,slug,display_name,driver_kind,root_path,canonical_root_key,is_primary,is_enabled,is_writable,is_default_ingest_target,access_mode,waiting_root_path,processing_root_path,legacy_gallery_root,sort_order)
         VALUES(2,?,'vol-2-rebound','Volume 2','local',?,?,0,1,1,0,'read_write',?,NULL,?,2)`
      ).run(volUuid, newGallery, newGallery.toLowerCase(), newWaiting, oldGallery);
      env.volumeRegistryService.invalidateCache(env.db);

      env.db.prepare(
        `INSERT INTO archive_catalog_creators(id,canonical_name,normalized_name,preference,effective_rating,seed_source,seed_source_creator_id)
         VALUES(1,'Rebound Creator','reboundcreator','liked','R15','test','rebind-test')`
      ).run();
      const manifest = await inventoryAdmissionDirectory(liveWorkDir);
      const plan = admissionPlanSchema.parse({
        version: 1,
        planId: 'plan-rebound-1',
        confirmed: true,
        creatorId: 1,
        targetVolumeId: 2,
        targetVolumeUuid: volUuid,
        inputRoot: oldInput,
        galleryRoot: oldGallery,
        creatorDirectory: 'Rebound Creator',
        items: [
          {
            key: 'item-1',
            sourceRelativePath: 'Work Rebound',
            targetPath: path.join(oldGallery, 'Rebound Creator', 'Work Rebound'),
            displayTitle: 'Work Rebound',
            manifest,
            identity: { kind: 'new' },
            reason: 'Synthetic rebound test'
          }
        ]
      });
      const payloadJson = JSON.stringify(plan);
      const contentHash = createHash('sha256').update(payloadJson).digest('hex');
      env.db.prepare(
        `INSERT INTO archive_local_admission_plans(plan_id,payload_json,content_hash,target_volume_id,target_volume_uuid)
         VALUES(?,?,?,?,?)`
      ).run(plan.planId, payloadJson, contentHash, 2, volUuid);
      env.db.prepare(
        `INSERT INTO archive_local_admission_items(plan_id,item_key,state,manifest_json,last_error)
         VALUES(?,?,'files_verified',?,?)`
      ).run(plan.planId, 'item-1', JSON.stringify(manifest), 'MEDIA_CONTENT_REVIEW_REQUIRED');

      const web = new LocalReviewWebService(env.db, { galleryRoot: env.dirs.GALLERY_ROOT });
      const created = web.create({
        target: { kind: 'admission', planId: plan.planId, itemKey: 'item-1' },
        creatorId: 1,
        requestKey: 'rebound-open'
      });
      await web.wait(created.sessionId);

      const session = web.get(created.sessionId);
      expect(session.status, session.error ?? '').toBe('ready');
      const row = env.db
        .prepare('SELECT baseline_json FROM local_review_web_sessions WHERE id = ?')
        .get(created.sessionId) as { baseline_json: string };
      const baseline = JSON.parse(row.baseline_json) as { root: string; quarantineRoot: string };
      expect(path.resolve(baseline.root)).toBe(path.resolve(liveWorkDir));
      expect(path.resolve(baseline.quarantineRoot)).toBe(path.resolve(path.join(newWaiting, '.local-review-attachments')));
      expect(baseline.quarantineRoot).not.toContain('old-vol2-absent');
    }, 30_000);

    it('rejects retired kind=stage3 review sessions fail-closed with 400 in Phase 2A/2B', async () => {
      const fixture = await createAdmissionReviewFixture({});
      const rejected = await requestTestApp(fixture.app, 'POST', '/review/sessions', {}, {
        target: { kind: 'stage3', jobId: 1 },
        creatorId: fixture.creatorId,
        requestKey: 'open-nested-retired'
      });
      expect(rejected.status).toBe(400);
    });
  });

  describe('P0-3 & P1-5: Per-volume capacity probe (short-TTL async, skips offline/disabled) & split staging readiness', () => {
    it('returns freeBytes/totalBytes for online volumes, skips statfs for offline/disabled volumes, and splits localAdmissionReady vs stage3ArchiveReady', async () => {
      const env = await initIsolatedEnv();

      // Add Vol 2 online with ONLY waitingRootPath (no processingRootPath yet).
      const createdVol2 = await env.volumeManagementService.createVolume(
        {
          displayName: 'Vol 2 Partial Staging',
          slug: 'vol-2-partial',
          rootPath: env.dirs.VOL2_ROOT,
          waitingRootPath: env.dirs.WAITING_VOL2,
          processingRootPath: null,
          writeIdentityFile: true
        },
        env.db
      );
      expect(createdVol2.volume.localAdmissionReady).toBe(true);
      expect(createdVol2.volume.stage3ArchiveReady).toBe(false);
      expect(createdVol2.volume.stagingConfigured).toBe(false);
      expect(createdVol2.volume.canDirectWebIngest).toBe(true);
      expect(typeof createdVol2.volume.freeBytes).toBe('number');
      expect(typeof createdVol2.volume.totalBytes).toBe('number');
      expect((createdVol2.volume.totalBytes ?? 0) > 0).toBe(true);

      // Register Vol 3 pointing to a missing offline root and Vol 4 disabled.
      const disabledRoot = path.join(root, 'vol-4-disabled');
      await fs.mkdir(disabledRoot, { recursive: true });
      const createdVol4 = await env.volumeManagementService.createVolume(
        {
          displayName: 'Vol 4 Disabled',
          slug: 'vol-4-disabled',
          rootPath: disabledRoot,
          writeIdentityFile: true
        },
        env.db
      );
      await env.volumeManagementService.updateVolume(createdVol4.volume.id, { isEnabled: false }, env.db);

      env.db.prepare(
        `INSERT INTO storage_volumes(volume_uuid,slug,display_name,driver_kind,root_path,canonical_root_key,is_primary,is_enabled,is_writable,is_default_ingest_target,access_mode,sort_order)
         VALUES('vol3-offline-uuid','vol-3-offline','Vol 3 Offline','local',?,?,0,1,1,0,'read_write',3)`
      ).run(env.dirs.VOL3_ROOT, env.dirs.VOL3_ROOT.toLowerCase());
      env.volumeRegistryService.invalidateCache(env.db);
      env.volumeManagementService.invalidateCapacityCache();

      const statfsSpy = vi.spyOn(fs, 'statfs');
      const res = await requestTestApp(env.app, 'GET', '/api/admin/storage/volumes', adminHeaders);
      expect(res.status).toBe(200);
      const volumes = res.body.volumes as Array<{
        id: number;
        slug: string;
        freeBytes: number | null;
        totalBytes: number | null;
        localAdmissionReady: boolean;
        stage3ArchiveReady: boolean;
        stagingConfigured: boolean;
        canDirectWebIngest: boolean;
      }>;

      const vol1 = volumes.find((v) => v.id === 1)!;
      const vol2 = volumes.find((v) => v.slug === 'vol-2-partial')!;
      const vol3 = volumes.find((v) => v.slug === 'vol-3-offline')!;
      const vol4 = volumes.find((v) => v.slug === 'vol-4-disabled')!;

      expect(vol1).toMatchObject({
        localAdmissionReady: true,
        stage3ArchiveReady: true,
        stagingConfigured: true,
        canDirectWebIngest: true
      });
      expect(vol1.freeBytes).not.toBeNull();
      expect(vol1.totalBytes).not.toBeNull();

      expect(vol2).toMatchObject({
        localAdmissionReady: true,
        stage3ArchiveReady: false,
        stagingConfigured: false,
        canDirectWebIngest: true
      });
      expect(vol2.freeBytes).not.toBeNull();
      expect(vol2.totalBytes).not.toBeNull();

      expect(vol3).toMatchObject({
        freeBytes: null,
        totalBytes: null,
        localAdmissionReady: false,
        stage3ArchiveReady: false,
        canDirectWebIngest: false
      });
      expect(vol4).toMatchObject({
        freeBytes: null,
        totalBytes: null,
        localAdmissionReady: false,
        stage3ArchiveReady: false,
        canDirectWebIngest: false
      });

      // Verify offline and disabled volumes were NEVER probed via fs.promises.statfs.
      const probedPaths = statfsSpy.mock.calls.map(([target]) => path.resolve(String(target)));
      expect(probedPaths).not.toContain(path.resolve(env.dirs.VOL3_ROOT));
      expect(probedPaths).not.toContain(path.resolve(disabledRoot));
      expect(probedPaths.length).toBe(2);

      // Second read within 15s TTL reuses short-TTL capacity cache with 0 additional statfs calls.
      statfsSpy.mockClear();
      const cachedRes = await requestTestApp(env.app, 'GET', '/api/admin/storage/volumes', adminHeaders);
      expect(cachedRes.status).toBe(200);
      expect(statfsSpy).not.toHaveBeenCalled();

      // Configuring processingRootPath on Vol 2 completes full staging readiness.
      const updatedVol2 = await env.volumeManagementService.updateVolume(
        vol2.id,
        { processingRootPath: env.dirs.PROCESSING_VOL2 },
        env.db
      );
      expect(updatedVol2).toMatchObject({
        localAdmissionReady: true,
        stage3ArchiveReady: true,
        stagingConfigured: true,
        canDirectWebIngest: true
      });
    }, 30_000);
  });

  describe('Red-Team Round 2 Regressions (P1-1, P1-2, P2-1, P2-2, P3-1)', () => {
    it('P1-1: fails closed on symlink stagingPath, file stagingPath, unmounted drive letter, and cross-device drive root', async () => {
      const env = await initIsolatedEnv();
      const { isStagingPathSameDevice, checkSamePhysicalDevice, VolumeManagementError } = await import(
        '../src/services/volume-management-service.js'
      );

      const rootStat = fsSync.lstatSync(env.dirs.VOL2_ROOT, { bigint: true });

      // 1) Existing symlink/junction stagingPath must fail closed (both isStagingPathSameDevice & checkSamePhysicalDevice).
      const linkTarget = path.join(root, 'real-waiting-target');
      const linkPath = path.join(root, 'symlink-waiting');
      await fs.mkdir(linkTarget, { recursive: true });
      await fs.symlink(linkTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      expect(isStagingPathSameDevice(rootStat, linkPath)).toBe(false);
      expect(() => checkSamePhysicalDevice(rootStat, linkPath, '分卷等待入库目录')).toThrow(VolumeManagementError);
      try {
        checkSamePhysicalDevice(rootStat, linkPath, '分卷等待入库目录');
      } catch (err) {
        expect((err as { code?: string }).code).toBe('STORAGE_TOPOLOGY_INVALID');
      }

      // Symlink ancestor must also fail closed when target child does not exist yet.
      const childUnderLink = path.join(linkPath, 'child-waiting');
      expect(isStagingPathSameDevice(rootStat, childUnderLink)).toBe(false);
      try {
        checkSamePhysicalDevice(rootStat, childUnderLink, '分卷等待入库目录');
        expect.unreachable('Expected symlink ancestor to throw');
      } catch (err) {
        expect((err as { code?: string }).code).toBe('STORAGE_TOPOLOGY_INVALID');
      }

      // Existing regular file at stagingPath must fail closed.
      const regularFileStaging = path.join(root, 'file-not-dir');
      await fs.writeFile(regularFileStaging, 'not-a-dir');
      expect(isStagingPathSameDevice(rootStat, regularFileStaging)).toBe(false);
      try {
        checkSamePhysicalDevice(rootStat, regularFileStaging, '分卷等待入库目录');
        expect.unreachable('Expected file stagingPath to throw');
      } catch (err) {
        expect((err as { code?: string }).code).toBe('STORAGE_TOPOLOGY_INVALID');
      }

      // Verify listVolumesForAdminAsync reflects symlink waiting_root_path as NOT ready.
      env.db.prepare(
        `INSERT INTO storage_volumes(id,volume_uuid,slug,display_name,driver_kind,root_path,canonical_root_key,is_primary,is_enabled,is_writable,is_default_ingest_target,access_mode,waiting_root_path,processing_root_path,sort_order)
         VALUES(2,'vol2-symlink-uuid','vol-2-symlink','Vol 2 Symlink','local',?,?,0,1,1,0,'read_write',?,?,2)`
      ).run(env.dirs.VOL2_ROOT, env.dirs.VOL2_ROOT.toLowerCase(), linkPath, env.dirs.PROCESSING_VOL2);
      env.volumeRegistryService.invalidateCache(env.db);
      const overview = await env.volumeManagementService.listVolumesForAdminAsync(env.db);
      const vol2View = overview.volumes.find((v) => v.id === 2)!;
      expect(vol2View.localAdmissionReady).toBe(false);
      expect(vol2View.stagingConfigured).toBe(false);
      expect(vol2View.canDirectWebIngest).toBe(false);

      // 2) Synthetic Windows drive-root checks via lstatSync spy (deterministic across Windows & Linux CI).
      const origLstatSync = fsSync.lstatSync.bind(fsSync);
      const enoent = (target: string) => Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
      const lstatSpy = vi.spyOn(fsSync, 'lstatSync').mockImplementation(((target: fsSync.PathLike, opts?: unknown) => {
        const key = String(target);
        if (key === 'X:\\CosWaiting' || key === 'X:\\') {
          throw enoent(key);
        }
        if (key === 'Z:\\CosWaiting') {
          throw enoent(key);
        }
        if (key === 'Z:\\') {
          return {
            isDirectory: () => true,
            isSymbolicLink: () => false,
            dev: rootStat.dev + 99n
          } as unknown as fsSync.BigIntStats;
        }
        if (key === 'Y:\\CosWaiting') {
          throw enoent(key);
        }
        if (key === 'Y:\\') {
          return {
            isDirectory: () => true,
            isSymbolicLink: () => false,
            dev: rootStat.dev
          } as unknown as fsSync.BigIntStats;
        }
        return origLstatSync(target, opts as never);
      }) as typeof fsSync.lstatSync);

      try {
        // Non-existent / unmounted drive X:\ -> must fail closed (false / INVALID_INPUT).
        expect(isStagingPathSameDevice(rootStat, 'X:\\CosWaiting')).toBe(false);
        try {
          checkSamePhysicalDevice(rootStat, 'X:\\CosWaiting', '分卷等待入库目录');
          expect.unreachable('Expected unmounted drive X:\\ to throw INVALID_INPUT');
        } catch (err) {
          expect(err).toBeInstanceOf(VolumeManagementError);
          expect((err as { code?: string }).code).toBe('INVALID_INPUT');
        }

        // Uncreated direct child under cross-device drive root Z:\ -> lstatSync('Z:\\') must be checked -> false / STAGING_CROSS_DEVICE.
        expect(isStagingPathSameDevice(rootStat, 'Z:\\CosWaiting')).toBe(false);
        expect(lstatSpy.mock.calls.some(([arg]) => String(arg) === 'Z:\\')).toBe(true);
        try {
          checkSamePhysicalDevice(rootStat, 'Z:\\CosWaiting', '分卷等待入库目录');
          expect.unreachable('Expected cross-device drive root Z:\\ to throw STAGING_CROSS_DEVICE');
        } catch (err) {
          expect(err).toBeInstanceOf(VolumeManagementError);
          expect((err as { code?: string }).code).toBe('STAGING_CROSS_DEVICE');
        }

        // Uncreated direct child under same-device drive root Y:\ -> passes cleanly.
        expect(isStagingPathSameDevice(rootStat, 'Y:\\CosWaiting')).toBe(true);
        expect(() => checkSamePhysicalDevice(rootStat, 'Y:\\CosWaiting', '分卷等待入库目录')).not.toThrow();
      } finally {
        lstatSpy.mockRestore();
      }
    }, 30_000);

    it('P1-2: preferIndexedGallery preserves attachment/ad counts, keeps trashed disk media count, and inspects new unregistered works', async () => {
      const env = await initIsolatedEnv();
      const { ArchiveCatalogService } = await import('../src/services/archive-catalog-service.js');

      const gallery = env.dirs.GALLERY_ROOT;
      const existingWorkDir = path.join(gallery, 'Preserved Creator', 'NO.001 Keep Counts');
      const img1 = path.join(existingWorkDir, '01.jpg');
      const img2 = path.join(existingWorkDir, '02.jpg');
      await writeFileEnsuringDir(img1, tinyJpeg);
      await writeFileEnsuringDir(img2, tinyJpeg);
      await writeFileEnsuringDir(path.join(existingWorkDir, 'promo.txt'), 'ad text');
      await writeFileEnsuringDir(path.join(existingWorkDir, 'bonus.bin'), 'other payload');

      env.db.prepare(
        `INSERT INTO archive_catalog_creators(id,canonical_name,normalized_name,preference,effective_rating,seed_source,seed_source_creator_id)
         VALUES(1,'Preserved Creator','preservedcreator','liked','R15','test','p1-2-r2')`
      ).run();

      const catalog = new ArchiveCatalogService(env.db);
      await catalog.reconcileLocalRoot(gallery);

      const initialRow = env.db
        .prepare('SELECT id, local_creator_folder_id, image_count, advertisement_file_count, other_file_count, total_bytes FROM archive_catalog_local_works WHERE is_active = 1')
        .get() as {
        id: number;
        local_creator_folder_id: number;
        image_count: number;
        advertisement_file_count: number;
        other_file_count: number;
        total_bytes: number;
      };
      expect(initialRow).toMatchObject({
        image_count: 2,
        advertisement_file_count: 1,
        other_file_count: 1
      });

      // Seed folders/images for the existing work, with 02.jpg in-app trashed (is_trashed=1, is_deleted=0).
      const [stat1, stat2] = await Promise.all([fs.stat(img1), fs.stat(img2)]);
      env.db.prepare(
        `INSERT INTO folders(id,slug,name,folder_path,volume_id,role)
         VALUES(10,'preserved-creator','Preserved Creator','Preserved Creator',1,'normal'),
               (11,'keep-counts','NO.001 Keep Counts','Preserved Creator/NO.001 Keep Counts',1,'carousel_source')`
      ).run();
      env.db.prepare(
        `INSERT INTO posts(id,folder_id,source_path,post_type,sort_timestamp)
         VALUES(11,11,'Preserved Creator/NO.001 Keep Counts','carousel',1700000000000)`
      ).run();
      env.db.prepare(
        `INSERT INTO images(id,folder_id,filename,extension,relative_path,absolute_path,file_size,width,height,media_type,mime_type,checksum_or_fingerprint,mtime_ms,first_seen_at,sort_timestamp,thumbnail_path,preview_path,is_deleted,is_trashed)
         VALUES(101,11,'01.jpg','.jpg','Preserved Creator/NO.001 Keep Counts/01.jpg',?,?,16,16,'image','image/jpeg','fp1',?,'2026-01-01',1,'t1','p1',0,0),
               (102,11,'02.jpg','.jpg','Preserved Creator/NO.001 Keep Counts/02.jpg',?,?,16,16,'image','image/jpeg','fp2',?,'2026-01-01',2,'t2','p2',0,1)`
      ).run(img1, stat1.size, stat1.mtimeMs, img2, stat2.size, stat2.mtimeMs);
      env.db.prepare('INSERT INTO post_items(post_id,image_id,position) VALUES(11,101,1),(11,102,2)').run();
      env.db.prepare(
        `INSERT INTO archive_catalog_works(id,creator_id,display_title,primary_local_work_id)
         VALUES(1,1,'Keep Counts',?)`
      ).run(initialRow.id);
      env.db.prepare(
        `UPDATE archive_catalog_local_works
         SET work_id = 1, post_id = 11, match_status = 'matched', match_method = 'manual', provenance_json = ?
         WHERE id = ?`
      ).run(JSON.stringify({ acceptExistingVersion: true }), initialRow.id);
      env.db.prepare(
        `INSERT INTO archive_catalog_work_decisions(decision_key,kind,work_id,local_work_id,reason,payload_json,state,created_at)
         VALUES('p1-2-r2-id','manual',1,?,'test','{}','active','2026-01-01')`
      ).run(initialRow.id);

      const genBefore = Number(
        (env.db.prepare('SELECT generation FROM resource_catalog_state WHERE creator_id = 1').get() as { generation: number } | undefined)?.generation ?? 0
      );

      // Add a brand-new unregistered work directory on disk (already indexed in folders/images, not yet in archive_catalog_local_works).
      const newWorkDir = path.join(gallery, 'Preserved Creator', 'NO.002 Brand New');
      const newImg = path.join(newWorkDir, '01.jpg');
      await writeFileEnsuringDir(newImg, tinyJpeg);
      await writeFileEnsuringDir(path.join(newWorkDir, 'ad.url'), '[InternetShortcut]');
      await writeFileEnsuringDir(path.join(newWorkDir, 'extra.bin'), 'other-new');
      const newImgStat = await fs.stat(newImg);
      env.db.prepare(
        `INSERT INTO folders(id,slug,name,folder_path,volume_id,role)
         VALUES(12,'brand-new','NO.002 Brand New','Preserved Creator/NO.002 Brand New',1,'carousel_source')`
      ).run();
      env.db.prepare(
        `INSERT INTO images(id,folder_id,filename,extension,relative_path,absolute_path,file_size,width,height,media_type,mime_type,checksum_or_fingerprint,mtime_ms,first_seen_at,sort_timestamp,thumbnail_path,preview_path,is_deleted,is_trashed)
         VALUES(103,12,'01.jpg','.jpg','Preserved Creator/NO.002 Brand New/01.jpg',?,?,16,16,'image','image/jpeg','fp3',?,'2026-01-01',3,'t3','p3',0,0)`
      ).run(newImg, newImgStat.size, newImgStat.mtimeMs);

      const statSpy = vi.spyOn(fs, 'stat');
      await catalog.reconcileLocalRoot(gallery, undefined, {
        volumeId: 1,
        preferIndexedGallery: true
      });

      // Existing registered work must reuse indexed stats (0 per-file fs.stat), preserve ad/other counts & total_bytes, and keep image_count=2 (incl. trashed).
      const existingStatCalls = statSpy.mock.calls.filter(([target]) => String(target).includes('NO.001 Keep Counts'));
      expect(existingStatCalls).toHaveLength(0);

      const updatedExisting = env.db
        .prepare('SELECT image_count, advertisement_file_count, other_file_count, total_bytes FROM archive_catalog_local_works WHERE id = ?')
        .get(initialRow.id) as { image_count: number; advertisement_file_count: number; other_file_count: number; total_bytes: number };
      expect(updatedExisting).toEqual({
        image_count: 2,
        advertisement_file_count: 1,
        other_file_count: 1,
        total_bytes: initialRow.total_bytes
      });

      // Brand-new unregistered work must fall back to inspectWorkDirectory and capture real ad/other counts.
      const newStatCalls = statSpy.mock.calls.filter(([target]) => String(target).includes('NO.002 Brand New'));
      expect(newStatCalls.length).toBeGreaterThan(0);
      const newWorkRow = env.db
        .prepare("SELECT image_count, advertisement_file_count, other_file_count FROM archive_catalog_local_works WHERE folder_name = 'NO.002 Brand New' AND is_active = 1")
        .get() as { image_count: number; advertisement_file_count: number; other_file_count: number };
      expect(newWorkRow).toEqual({
        image_count: 1,
        advertisement_file_count: 1,
        other_file_count: 1
      });

      // Verify a second fast scan with both works now registered does not spuriously bump resource_catalog_state.generation.
      const genAfterFirst = Number(
        (env.db.prepare('SELECT generation FROM resource_catalog_state WHERE creator_id = 1').get() as { generation: number } | undefined)?.generation ?? genBefore
      );
      statSpy.mockClear();
      await catalog.reconcileLocalRoot(gallery, undefined, {
        volumeId: 1,
        preferIndexedGallery: true
      });
      expect(statSpy.mock.calls.filter(([target]) => String(target).includes('NO.001 Keep Counts') || String(target).includes('NO.002 Brand New'))).toHaveLength(0);
      const genAfterSecond = Number(
        (env.db.prepare('SELECT generation FROM resource_catalog_state WHERE creator_id = 1').get() as { generation: number } | undefined)?.generation ?? 0
      );
      expect(genAfterSecond).toBe(genAfterFirst);
    }, 30_000);

    it('P2-2: LocalReviewWebService resolves primary liveInputRoot via app_settings fallback and mount-prefix remap when waiting_root_path is NULL', async () => {
      const env = await initIsolatedEnv();
      const [{ LocalReviewWebService }, { admissionPlanSchema, inventoryAdmissionDirectory }] = await Promise.all([
        import('../src/services/local-review-web-service.js'),
        import('../src/services/local-folder-admission-service.js')
      ]);

      // Set up primary volume rebound from mount-old/gallery -> mount-new/gallery with storage_volumes.waiting_root_path = NULL.
      const oldMount = path.join(root, 'mount-old-absent');
      const newMount = path.join(root, 'mount-new-live');
      const oldGallery = path.join(oldMount, 'gallery');
      const newGallery = path.join(newMount, 'gallery');
      const newAppSettingWaiting = path.join(newMount, 'custom-waiting');
      const newRemappedSiblingWaiting = path.join(newMount, 'sibling-waiting', 'Primary Creator');
      const liveWorkDir = path.join(newGallery, 'Primary Creator', 'Work Primary Rebound');

      await fs.mkdir(newAppSettingWaiting, { recursive: true });
      await fs.mkdir(newRemappedSiblingWaiting, { recursive: true });
      await writeFileEnsuringDir(path.join(liveWorkDir, '01.jpg'), tinyJpeg);
      await writeFileEnsuringDir(path.join(liveWorkDir, 'broken.jpg'), Buffer.alloc(0));

      const primaryRow = env.db
        .prepare('SELECT volume_uuid FROM storage_volumes WHERE id = 1')
        .get() as { volume_uuid: string };
      env.db.prepare(
        `UPDATE storage_volumes
         SET root_path = ?, canonical_root_key = ?, legacy_gallery_root = ?, waiting_root_path = NULL
         WHERE id = 1`
      ).run(newGallery, newGallery.toLowerCase(), oldGallery);
      env.db.prepare(
        `INSERT INTO archive_catalog_creators(id,canonical_name,normalized_name,preference,effective_rating,seed_source,seed_source_creator_id)
         VALUES(1,'Primary Creator','primarycreator','liked','R15','test','p2-2')`
      ).run();

      const manifest = await inventoryAdmissionDirectory(liveWorkDir);
      const createPlan = (planId: string, oldInputRoot: string) => {
        const plan = admissionPlanSchema.parse({
          version: 1,
          planId,
          confirmed: true,
          creatorId: 1,
          targetVolumeId: 1,
          targetVolumeUuid: primaryRow.volume_uuid,
          inputRoot: oldInputRoot,
          galleryRoot: oldGallery,
          creatorDirectory: 'Primary Creator',
          items: [
            {
              key: 'item-1',
              sourceRelativePath: 'Work Primary Rebound',
              targetPath: path.join(oldGallery, 'Primary Creator', 'Work Primary Rebound'),
              displayTitle: 'Work Primary Rebound',
              manifest,
              identity: { kind: 'new' },
              reason: 'Synthetic primary rebound test'
            }
          ]
        });
        const payload = JSON.stringify(plan);
        const contentHash = createHash('sha256').update(payload).digest('hex');
        env.db.prepare(
          `INSERT INTO archive_local_admission_plans(plan_id,payload_json,content_hash,target_volume_id,target_volume_uuid)
           VALUES(?,?,?,?,?)`
        ).run(plan.planId, payload, contentHash, 1, primaryRow.volume_uuid);
        env.db.prepare(
          `INSERT INTO archive_local_admission_items(plan_id,item_key,state,manifest_json,last_error)
           VALUES(?,?,'files_verified',?,?)`
        ).run(plan.planId, 'item-1', JSON.stringify(manifest), 'MEDIA_CONTENT_REVIEW_REQUIRED');
        return plan;
      };

      // Subcase A: primary waiting_root_path=NULL -> resolves from app_settings['local-admission.waiting-root.v1'].
      env.db.prepare(
        `INSERT INTO app_settings(key, value) VALUES ('local-admission.waiting-root.v1', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(newAppSettingWaiting);
      env.volumeRegistryService.invalidateCache(env.db);

      const planA = createPlan('plan-primary-app-setting', path.join(oldMount, 'custom-waiting', 'Primary Creator'));
      const web = new LocalReviewWebService(env.db, { galleryRoot: newGallery });
      const createdA = web.create({
        target: { kind: 'admission', planId: planA.planId, itemKey: 'item-1' },
        creatorId: 1,
        requestKey: 'primary-rebind-a'
      });
      await web.wait(createdA.sessionId);
      expect(web.get(createdA.sessionId).status, web.get(createdA.sessionId).error ?? '').toBe('ready');
      const baselineA = JSON.parse(
        (env.db.prepare('SELECT baseline_json FROM local_review_web_sessions WHERE id = ?').get(createdA.sessionId) as { baseline_json: string }).baseline_json
      ) as { quarantineRoot: string };
      expect(path.resolve(baselineA.quarantineRoot)).toBe(
        path.resolve(path.join(newAppSettingWaiting, '.local-review-attachments'))
      );

      // Subcase B: primary waiting_root_path=NULL & app_settings absent -> mount-prefix remapStagingPathForVolumeRebind.
      env.db.prepare("DELETE FROM app_settings WHERE key = 'local-admission.waiting-root.v1'").run();
      env.volumeRegistryService.invalidateCache(env.db);

      const planB = createPlan('plan-primary-mount-remap', path.join(oldMount, 'sibling-waiting', 'Primary Creator'));
      const createdB = web.create({
        target: { kind: 'admission', planId: planB.planId, itemKey: 'item-1' },
        creatorId: 1,
        requestKey: 'primary-rebind-b'
      });
      await web.wait(createdB.sessionId);
      expect(web.get(createdB.sessionId).status, web.get(createdB.sessionId).error ?? '').toBe('ready');
      const baselineB = JSON.parse(
        (env.db.prepare('SELECT baseline_json FROM local_review_web_sessions WHERE id = ?').get(createdB.sessionId) as { baseline_json: string }).baseline_json
      ) as { quarantineRoot: string };
      expect(path.resolve(baselineB.quarantineRoot)).toBe(
        path.resolve(path.join(newRemappedSiblingWaiting, '.local-review-attachments'))
      );
    }, 30_000);
  });
});
