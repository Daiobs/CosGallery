import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let tinyJpegA!: Buffer;
let tinyJpegB!: Buffer;
let tinyJpegC!: Buffer;

async function writeJpeg(
  volumeRoot: string,
  relativePath: string,
  bytes: Buffer,
  mtimeDate?: Date
): Promise<string> {
  const absolutePath = path.join(volumeRoot, ...relativePath.split('/'));
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, bytes);
  if (mtimeDate) {
    await fs.utimes(absolutePath, mtimeDate, mtimeDate);
  }
  return absolutePath;
}

describe.sequential('§5.2 cross-creator move isolation & §5.3 rebind protection in scanAllAndRefreshCatalog', () => {
  let tempRoot = '';
  let root = '';
  const closers: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-move-rebind-'));
    tinyJpegA = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 200, g: 80, b: 100 } }
    })
      .jpeg({ quality: 82 })
      .toBuffer();
    tinyJpegB = await sharp({
      create: { width: 48, height: 36, channels: 3, background: { r: 60, g: 150, b: 210 } }
    })
      .jpeg({ quality: 86 })
      .toBuffer();
    tinyJpegC = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 90, g: 190, b: 110 } }
    })
      .jpeg({ quality: 90 })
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
        // Ignore transient Windows handle teardown
      });
    }
  });

  async function initEnv(options: { twoVolumes?: boolean; extraEnv?: Record<string, string> } = {}) {
    const dirs = {
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: path.join(root, 'vol-1'),
      VOL2_ROOT: path.join(root, 'vol-2'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbnails'),
      PREVIEWS_DIR: path.join(root, 'previews'),
      BACKUP_ROOT: path.join(root, 'backups'),
      INBOX_ROOT: path.join(root, 'inbox')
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
      ...(options.extraEnv ?? {})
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
    const { scannerService, CrossVolumeDuplicateCreatorError } = await import('../src/services/scanner-service.js');
    const { watcherService } = await import('../src/services/watcher-service.js');
    const { ArchiveCatalogService, CatalogReconcileSafetyError } = await import('../src/services/archive-catalog-service.js');
    const { ArchiveCatalogPipelineService } = await import('../src/services/archive-catalog-pipeline-service.js');
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const { ResourceCatalogBuilder } = await import('../src/services/resource-catalog-builder.js');
    const { LIBRARY_IDENTITY_FILE_NAME } = await import('../src/services/library-identity-service.js');
    const { VolumeAvailabilityError } = await import('../src/services/volume-resolver.js');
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

    let vol2Uuid: string | null = null;
    if (options.twoVolumes) {
      vol2Uuid = randomUUID();
      conn
        .prepare(
          `INSERT INTO storage_volumes
             (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, access_mode, sort_order)
           VALUES (2, ?, 'vol-2', 'Archive Disk B', 'local', ?, ?, 0, 1, 1, 'read_write', 1)`
        )
        .run(vol2Uuid, normalizeVolumeRootPath(dirs.VOL2_ROOT), computeCanonicalRootKey(dirs.VOL2_ROOT));
    }

    storageService.refreshAvailability();

    return {
      dirs,
      vol2Uuid,
      appConfig,
      storageService,
      databaseManager,
      conn,
      repositories,
      scannerService,
      CrossVolumeDuplicateCreatorError,
      ArchiveCatalogService,
      CatalogReconcileSafetyError,
      ArchiveCatalogPipelineService,
      ManagedCreatorService,
      ResourceCatalogBuilder,
      LIBRARY_IDENTITY_FILE_NAME,
      VolumeAvailabilityError
    };
  }

  describe('Part 1 (§5.2): Cross-creator move exclusion & atomic cross-work handoff', () => {
    it('does NOT re-home Creator B image row into Creator A on cross-creator move (A scanned before B) and keeps Post B members, paths, likes, collections & repeat scans intact', async () => {
      const env = await initEnv();
      const fixedTimeA = new Date('2026-04-01T10:00:00.000Z');
      const fixedTimeB1 = new Date('2026-04-02T11:00:00.000Z');
      const fixedTimeB2 = new Date('2026-04-03T12:00:00.000Z');

      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/WorkA1/a1.jpg', tinyJpegA, fixedTimeA);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorBeta/WorkB1/b1.jpg', tinyJpegB, fixedTimeB1);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorBeta/WorkB1/b2.jpg', tinyJpegC, fixedTimeB2);

      const initialScan = await env.scannerService.scanAll('initial', { repairUnchangedDerivatives: false });
      expect(initialScan?.status).toBe('completed');

      const folderAlpha = env.repositories.folderRepository.getByFolderPath('CreatorAlpha')!;
      const folderBeta = env.repositories.folderRepository.getByFolderPath('CreatorBeta')!;
      const folderWorkA1 = env.repositories.folderRepository.getByFolderPath('CreatorAlpha/WorkA1')!;
      const folderWorkB1 = env.repositories.folderRepository.getByFolderPath('CreatorBeta/WorkB1')!;
      const postA = env.repositories.postRepository.findBySourcePath('CreatorAlpha/WorkA1')!;
      const postB = env.repositories.postRepository.findBySourcePath('CreatorBeta/WorkB1')!;
      const imgB1Before = env.repositories.imageRepository.getByRelativePath('CreatorBeta/WorkB1/b1.jpg')!;
      const imgB2Before = env.repositories.imageRepository.getByRelativePath('CreatorBeta/WorkB1/b2.jpg')!;

      // Attach user state (likes + default Saved collection + custom collection) to Post B.
      env.repositories.likeRepository.upsert(postB.id);
      const savedCollection = env.repositories.collectionRepository.ensureDefaultCollection();
      env.repositories.collectionRepository.addItem(savedCollection.id, postB.id);
      const customCollection = env.repositories.collectionRepository.create('Favorites B');
      env.repositories.collectionRepository.addItem(customCollection.id, postB.id);

      // Move b1.jpg from CreatorBeta/WorkB1 -> CreatorAlpha/WorkA1 preserving exact size + mtime + ext.
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorBeta', 'WorkB1', 'b1.jpg'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'WorkA1', 'b1.jpg')
      );

      // CreatorAlpha is scanned BEFORE CreatorBeta alphabetically!
      const moveScan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(moveScan?.status).toBe('completed');
      expect(moveScan?.error_text).toBeNull();

      // Old b1.jpg row MUST NOT have been re-homed into CreatorAlpha!
      const oldB1Row = env.repositories.imageRepository.getById(imgB1Before.id)!;
      expect(oldB1Row.folder_id).toBe(folderWorkB1.id);
      expect(oldB1Row.relative_path).toBe('CreatorBeta/WorkB1/b1.jpg');
      expect(oldB1Row.is_deleted).toBe(1);

      // CreatorAlpha/WorkA1/b1.jpg MUST be a separate newly indexed image owned by CreatorAlpha/WorkA1.
      const newA1B1 = env.repositories.imageRepository.getByRelativePath('CreatorAlpha/WorkA1/b1.jpg')!;
      expect(newA1B1).toBeDefined();
      expect(newA1B1.id).not.toBe(imgB1Before.id);
      expect(newA1B1.folder_id).toBe(folderWorkA1.id);
      expect(newA1B1.is_deleted).toBe(0);

      // Post B MUST remain owned by CreatorBeta, active, with likes & collections intact,
      // and ZERO members pointing into CreatorAlpha!
      const postBAfter = env.repositories.postRepository.findById(postB.id)!;
      expect(postBAfter.folder_id).toBe(folderBeta.id);
      expect(postBAfter.source_path).toBe('CreatorBeta/WorkB1');
      expect(postBAfter.is_deleted).toBe(0);
      const postBMembers = env.repositories.postRepository.listImageRecords(postB.id);
      expect(postBMembers.map((m) => m.id)).toEqual([imgB2Before.id]);
      expect(postBMembers.every((m) => m.relative_path.startsWith('CreatorBeta/WorkB1/'))).toBe(true);
      expect(env.repositories.likeRepository.getByPostId(postB.id)).toBeDefined();
      expect(
        env.conn
          .prepare('SELECT collection_id FROM collection_items WHERE post_id = ? ORDER BY collection_id')
          .all(postB.id)
      ).toEqual([{ collection_id: savedCollection.id }, { collection_id: customCollection.id }]);

      // Post A MUST NOT hijack Post B's likes or collections, and owns [a1.jpg, new b1.jpg].
      const postAAfter = env.repositories.postRepository.findById(postA.id)!;
      expect(postAAfter.folder_id).toBe(folderAlpha.id);
      expect(env.repositories.postRepository.listImageRecords(postA.id).map((m) => m.relative_path)).toEqual([
        'CreatorAlpha/WorkA1/a1.jpg',
        'CreatorAlpha/WorkA1/b1.jpg'
      ]);
      expect(env.repositories.likeRepository.getByPostId(postA.id)).toBeUndefined();
      expect(
        env.conn.prepare('SELECT COUNT(*) AS cnt FROM collection_items WHERE post_id = ?').get(postA.id)
      ).toEqual({ cnt: 0 });

      // Second scan MUST be 100% consistent and idempotent.
      const secondScan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(secondScan?.status).toBe('completed');
      expect(secondScan?.new_files).toBe(0);
      expect(secondScan?.updated_files).toBe(0);
      expect(secondScan?.removed_files).toBe(0);
      expect(env.repositories.postRepository.listImageRecords(postB.id).map((m) => m.id)).toEqual([imgB2Before.id]);
      expect(env.repositories.likeRepository.getByPostId(postB.id)).toBeDefined();
    });

    it('keeps sole-file work in Creator B untouched from cross-creator path hijacking when moved into a new work directory in Creator A', async () => {
      const env = await initEnv();
      const t1 = new Date('2026-04-05T10:00:00.000Z');
      const t2 = new Date('2026-04-06T10:00:00.000Z');

      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/WorkA1/a1.jpg', tinyJpegA, t1);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorBeta/WorkB1/only.jpg', tinyJpegB, t2);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorBeta/WorkB2/stay.jpg', tinyJpegC, t1);

      expect((await env.scannerService.scanAll('initial', { repairUnchangedDerivatives: false }))?.status).toBe('completed');

      const postB1 = env.repositories.postRepository.findBySourcePath('CreatorBeta/WorkB1')!;
      const onlyImgBefore = env.repositories.imageRepository.getByRelativePath('CreatorBeta/WorkB1/only.jpg')!;
      const workB1Folder = env.repositories.folderRepository.getByFolderPath('CreatorBeta/WorkB1')!;
      env.repositories.likeRepository.upsert(postB1.id);

      // Move CreatorBeta/WorkB1/only.jpg -> CreatorAlpha/WorkA2/only.jpg and remove empty WorkB1.
      await fs.mkdir(path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'WorkA2'), { recursive: true });
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorBeta', 'WorkB1', 'only.jpg'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'WorkA2', 'only.jpg')
      );
      await fs.rmdir(path.join(env.dirs.GALLERY_ROOT, 'CreatorBeta', 'WorkB1'));

      const scan1 = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(scan1?.status).toBe('completed');

      // Old image row MUST stay under CreatorBeta/WorkB1 (never rewritten to CreatorAlpha/WorkA2).
      const oldRow = env.repositories.imageRepository.getById(onlyImgBefore.id)!;
      expect(oldRow.folder_id).toBe(workB1Folder.id);
      expect(oldRow.relative_path).toBe('CreatorBeta/WorkB1/only.jpg');

      // New work under CreatorAlpha/WorkA2 has a distinct image & Post and did NOT steal Post B1's like.
      const newPostA2 = env.repositories.postRepository.findBySourcePath('CreatorAlpha/WorkA2')!;
      expect(newPostA2).toBeDefined();
      expect(newPostA2.id).not.toBe(postB1.id);
      const newImgA2 = env.repositories.imageRepository.getByRelativePath('CreatorAlpha/WorkA2/only.jpg')!;
      expect(newImgA2.id).not.toBe(onlyImgBefore.id);
      expect(env.repositories.likeRepository.getByPostId(newPostA2.id)).toBeUndefined();

      // Repeat scan succeeds cleanly.
      const scan2 = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(scan2?.status).toBe('completed');
    });

    it('never leaves half-committed "new path, old Post ownership" when same-creator cross-work topology rejects (active owner conflict & liked legacy split)', async () => {
      const env = await initEnv();
      const t1 = new Date('2026-04-10T10:00:00.000Z');
      const t2 = new Date('2026-04-11T10:00:00.000Z');
      const t3 = new Date('2026-04-12T10:00:00.000Z');

      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/Work1/a1.jpg', tinyJpegA, t1);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/Work1/a2.jpg', tinyJpegB, t2);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/Work2/b1.jpg', tinyJpegC, t3);

      expect((await env.scannerService.scanAll('initial', { repairUnchangedDerivatives: false }))?.status).toBe('completed');

      const work1Folder = env.repositories.folderRepository.getByFolderPath('CreatorAlpha/Work1')!;
      const post1 = env.repositories.postRepository.findBySourcePath('CreatorAlpha/Work1')!;
      const imgA2Before = env.repositories.imageRepository.getByRelativePath('CreatorAlpha/Work1/a2.jpg')!;
      env.repositories.likeRepository.upsert(post1.id);
      const savedCollection = env.repositories.collectionRepository.ensureDefaultCollection();
      env.repositories.collectionRepository.addItem(savedCollection.id, post1.id);

      // Subcase A: move one image from still-active Work1 -> active Work2 (same creator).
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work1', 'a2.jpg'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work2', 'a2.jpg')
      );

      const conflictScan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(conflictScan?.status).toBe('failed');
      expect(conflictScan?.error_text).toMatch(/POST_ITEM_ACTIVE_OWNER_CONFLICT/);

      // CRITICAL: imgA2 MUST STILL have its ORIGINAL folder_id and relative_path (rolled back, NOT half-committed!).
      const imgA2AfterReject = env.repositories.imageRepository.getById(imgA2Before.id)!;
      expect(imgA2AfterReject.folder_id).toBe(work1Folder.id);
      expect(imgA2AfterReject.relative_path).toBe('CreatorAlpha/Work1/a2.jpg');
      expect(env.repositories.postRepository.listImageRecords(post1.id).map((m) => m.relative_path)).toEqual([
        'CreatorAlpha/Work1/a1.jpg',
        'CreatorAlpha/Work1/a2.jpg'
      ]);
      expect(env.repositories.likeRepository.getByPostId(post1.id)).toBeDefined();

      // Moving the file back restores clean scan immediately (proves DB was NOT permanently wedged!).
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work2', 'a2.jpg'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work1', 'a2.jpg')
      );
      const recoveredScan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(recoveredScan?.status).toBe('completed');

      // Subcase B: split a LIKED legacy work (Work1 vanished, split into Work1A + Work1B) -> LEGACY_POST_SPLIT_REQUIRES_REVIEW.
      await fs.mkdir(path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work1A'), { recursive: true });
      await fs.mkdir(path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work1B'), { recursive: true });
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work1', 'a1.jpg'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work1A', 'a1.jpg')
      );
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work1', 'a2.jpg'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work1B', 'a2.jpg')
      );
      await fs.rmdir(path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work1'));

      const splitRejectScan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(splitRejectScan?.status).toBe('failed');
      expect(splitRejectScan?.error_text).toMatch(/LEGACY_POST_SPLIT_REQUIRES_REVIEW/);

      // BOTH images MUST still have original Work1 paths & folder_id (zero half-committed moves)!
      expect(env.repositories.postRepository.listImageRecords(post1.id).map((m) => ({
        folderId: m.folder_id,
        relativePath: m.relative_path
      }))).toEqual([
        { folderId: work1Folder.id, relativePath: 'CreatorAlpha/Work1/a1.jpg' },
        { folderId: work1Folder.id, relativePath: 'CreatorAlpha/Work1/a2.jpg' }
      ]);
      expect(env.repositories.likeRepository.getByPostId(post1.id)).toBeDefined();
      expect(
        env.conn.prepare('SELECT COUNT(*) AS cnt FROM collection_items WHERE post_id = ?').get(post1.id)
      ).toEqual({ cnt: 1 });
    });

    it('preserves image ID, Post ID, likes, and collections on legitimate same-creator work rename and same-work file rename', async () => {
      const env = await initEnv();
      const t1 = new Date('2026-04-15T10:00:00.000Z');
      const t2 = new Date('2026-04-16T10:00:00.000Z');

      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/WorkOld/01.jpg', tinyJpegA, t1);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/WorkOld/02.jpg', tinyJpegB, t2);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/WorkStay/01.jpg', tinyJpegC, t1);

      expect((await env.scannerService.scanAll('initial', { repairUnchangedDerivatives: false }))?.status).toBe('completed');

      const postBefore = env.repositories.postRepository.findBySourcePath('CreatorAlpha/WorkOld')!;
      const img1Before = env.repositories.imageRepository.getByRelativePath('CreatorAlpha/WorkOld/01.jpg')!;
      const img2Before = env.repositories.imageRepository.getByRelativePath('CreatorAlpha/WorkOld/02.jpg')!;
      env.repositories.likeRepository.upsert(postBefore.id);
      const savedCollection = env.repositories.collectionRepository.ensureDefaultCollection();
      env.repositories.collectionRepository.addItem(savedCollection.id, postBefore.id);

      // 1) Whole work directory rename within CreatorAlpha
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'WorkOld'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'WorkRenamed')
      );
      const renameWorkScan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(renameWorkScan?.status).toBe('completed');

      const postAfterWorkRename = env.repositories.postRepository.findBySourcePath('CreatorAlpha/WorkRenamed')!;
      expect(postAfterWorkRename.id).toBe(postBefore.id);
      expect(env.repositories.postRepository.listImageRecords(postBefore.id).map((m) => m.id)).toEqual([
        img1Before.id,
        img2Before.id
      ]);
      expect(env.repositories.likeRepository.getByPostId(postBefore.id)).toBeDefined();
      expect(
        env.conn.prepare('SELECT COUNT(*) AS cnt FROM collection_items WHERE post_id = ?').get(postBefore.id)
      ).toEqual({ cnt: 1 });

      // 2) File rename inside the same work
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'WorkRenamed', '01.jpg'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'WorkRenamed', '01-cover.jpg')
      );
      const renameFileScan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(renameFileScan?.status).toBe('completed');

      const img1AfterFileRename = env.repositories.imageRepository.getByRelativePath('CreatorAlpha/WorkRenamed/01-cover.jpg')!;
      expect(img1AfterFileRename.id).toBe(img1Before.id);
      expect(env.repositories.postRepository.findBySourcePath('CreatorAlpha/WorkRenamed')?.id).toBe(postBefore.id);
      expect(env.repositories.likeRepository.getByPostId(postBefore.id)).toBeDefined();
    });

    it('handles cross-creator move when source is scanned before target, creator-scoped scan of target only, and same-creator move alongside identical missing file in another creator', async () => {
      const env = await initEnv();
      const sharedTime = new Date('2026-04-20T10:00:00.000Z');
      const otherTime = new Date('2026-04-21T10:00:00.000Z');

      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/WorkA1/01.jpg', tinyJpegA, sharedTime);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/WorkA1/02.jpg', tinyJpegB, otherTime);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorBeta/WorkB1/01.jpg', tinyJpegA, sharedTime);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorBeta/WorkB1/02.jpg', tinyJpegC, otherTime);

      expect((await env.scannerService.scanAll('initial', { repairUnchangedDerivatives: false }))?.status).toBe('completed');

      const postA1 = env.repositories.postRepository.findBySourcePath('CreatorAlpha/WorkA1')!;
      const postB1 = env.repositories.postRepository.findBySourcePath('CreatorBeta/WorkB1')!;
      const imgA01Before = env.repositories.imageRepository.getByRelativePath('CreatorAlpha/WorkA1/01.jpg')!;
      const imgB01Before = env.repositories.imageRepository.getByRelativePath('CreatorBeta/WorkB1/01.jpg')!;
      const workA1Folder = env.repositories.folderRepository.getByFolderPath('CreatorAlpha/WorkA1')!;
      env.repositories.likeRepository.upsert(postA1.id);
      env.repositories.likeRepository.upsert(postB1.id);

      // 1) Move CreatorAlpha/WorkA1/01.jpg -> CreatorBeta/WorkB2/01.jpg (source Alpha scanned BEFORE target Beta!)
      //    AND scan ONLY CreatorBeta via scanCosCreators first!
      await fs.mkdir(path.join(env.dirs.GALLERY_ROOT, 'CreatorBeta', 'WorkB2'), { recursive: true });
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'WorkA1', '01.jpg'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorBeta', 'WorkB2', '01.jpg')
      );

      const scopedTargetScan = await env.scannerService.scanCosCreators(['CreatorBeta'], 'manual', {
        repairUnchangedDerivatives: false
      });
      expect(scopedTargetScan?.status).toBe('completed');
      // CreatorAlpha's 01.jpg MUST remain untouched at CreatorAlpha/WorkA1/01.jpg!
      const imgA01AfterScoped = env.repositories.imageRepository.getById(imgA01Before.id)!;
      expect(imgA01AfterScoped.folder_id).toBe(workA1Folder.id);
      expect(imgA01AfterScoped.relative_path).toBe('CreatorAlpha/WorkA1/01.jpg');
      expect(imgA01AfterScoped.is_deleted).toBe(0);
      // CreatorBeta/WorkB2/01.jpg MUST be a new distinct image row!
      const imgB2New = env.repositories.imageRepository.getByRelativePath('CreatorBeta/WorkB2/01.jpg')!;
      expect(imgB2New.id).not.toBe(imgA01Before.id);

      // 2) Now ALSO rename CreatorBeta/WorkB1 -> CreatorBeta/WorkB1Renamed while CreatorAlpha/WorkA1/01.jpg
      //    is STILL missing on disk with identical size+mtime+ext+filename!
      //    Cross-creator filtering MUST ignore CreatorAlpha's missing 01.jpg so CreatorBeta's move uniquely matches imgB01Before!
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorBeta', 'WorkB1'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorBeta', 'WorkB1Renamed')
      );
      const fullScan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(fullScan?.status).toBe('completed');

      const postB1Renamed = env.repositories.postRepository.findBySourcePath('CreatorBeta/WorkB1Renamed')!;
      expect(postB1Renamed.id).toBe(postB1.id);
      expect(env.repositories.imageRepository.getByRelativePath('CreatorBeta/WorkB1Renamed/01.jpg')?.id).toBe(imgB01Before.id);
      expect(env.repositories.likeRepository.getByPostId(postB1.id)).toBeDefined();
      expect(env.repositories.likeRepository.getByPostId(postA1.id)).toBeDefined();
      expect(env.repositories.imageRepository.getById(imgA01Before.id)?.relative_path).toBe('CreatorAlpha/WorkA1/01.jpg');
    });

    it('[P1-1] does NOT soft-delete a rolled-back renamed work or write stale folder_scan_state when sibling work throws MediaContentError in skip mode, and completes cleanly on next scan', async () => {
      const env = await initEnv({ extraEnv: { SCAN_MEDIA_ERROR_MODE: 'skip' } });
      const t1 = new Date('2026-04-22T10:00:00.000Z');
      const t2 = new Date('2026-04-22T11:00:00.000Z');

      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/Work1/a1.jpg', tinyJpegA, t1);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorStay/WorkS1/s1.jpg', tinyJpegB, t2);

      expect((await env.scannerService.scanAll('initial', { repairUnchangedDerivatives: false }))?.status).toBe('completed');

      const work1Folder = env.repositories.folderRepository.getByFolderPath('CreatorAlpha/Work1')!;
      const post1Before = env.repositories.postRepository.findBySourcePath('CreatorAlpha/Work1')!;
      const img1Before = env.repositories.imageRepository.getByRelativePath('CreatorAlpha/Work1/a1.jpg')!;
      env.repositories.likeRepository.upsert(post1Before.id);
      const savedCollection = env.repositories.collectionRepository.ensureDefaultCollection();
      env.repositories.collectionRepository.addItem(savedCollection.id, post1Before.id);
      const customCollection = env.repositories.collectionRepository.create('Alpha Favs');
      env.repositories.collectionRepository.addItem(customCollection.id, post1Before.id);

      // Rename Work1 -> Work1Renamed while sibling WorkBad/corrupt.jpg throws MediaContentError in skip mode!
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work1'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work1Renamed')
      );
      await writeJpeg(
        env.dirs.GALLERY_ROOT,
        'CreatorAlpha/WorkBad/corrupt.jpg',
        Buffer.from('not-a-valid-jpeg-payload-for-p1-1')
      );

      const errorScan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(errorScan?.status).toBe('completed_with_errors');

      // a1.jpg MUST NOT be soft-deleted and MUST stay at its original Work1 path/folder!
      const img1AfterErr = env.repositories.imageRepository.getById(img1Before.id)!;
      expect(img1AfterErr.is_deleted).toBe(0);
      expect(img1AfterErr.folder_id).toBe(work1Folder.id);
      expect(img1AfterErr.relative_path).toBe('CreatorAlpha/Work1/a1.jpg');

      // Post 1, likes, and collections MUST survive completely intact!
      const post1AfterErr = env.repositories.postRepository.findById(post1Before.id)!;
      expect(post1AfterErr.is_deleted).toBe(0);
      expect(post1AfterErr.source_path).toBe('CreatorAlpha/Work1');
      expect(env.repositories.likeRepository.getByPostId(post1Before.id)).toBeDefined();
      expect(
        env.conn
          .prepare('SELECT collection_id FROM collection_items WHERE post_id = ? ORDER BY collection_id')
          .all(post1Before.id)
      ).toEqual([{ collection_id: savedCollection.id }, { collection_id: customCollection.id }]);

      // Destination Work1Renamed MUST NOT have a stale folder_scan_state claiming rolled-back moves were indexed!
      expect(
        env.conn.prepare("SELECT folder_path FROM folder_scan_state WHERE folder_path = 'CreatorAlpha/Work1Renamed'").get()
      ).toBeUndefined();
      // Source Work1 scan state was NOT pruned!
      expect(
        env.conn.prepare("SELECT folder_path FROM folder_scan_state WHERE folder_path = 'CreatorAlpha/Work1'").get()
      ).toEqual({ folder_path: 'CreatorAlpha/Work1' });

      // Remove corrupt WorkBad and rescan -> rename completes cleanly preserving exact image ID, Post ID, likes & collections!
      await fs.rm(path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'WorkBad'), { recursive: true, force: true });
      const recoveryScan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(recoveryScan?.status).toBe('completed');
      expect(recoveryScan?.error_text).toBeNull();

      const post1Recovered = env.repositories.postRepository.findBySourcePath('CreatorAlpha/Work1Renamed')!;
      expect(post1Recovered.id).toBe(post1Before.id);
      expect(post1Recovered.is_deleted).toBe(0);
      const img1Recovered = env.repositories.imageRepository.getByRelativePath('CreatorAlpha/Work1Renamed/a1.jpg')!;
      expect(img1Recovered.id).toBe(img1Before.id);
      expect(img1Recovered.is_deleted).toBe(0);
      expect(env.repositories.likeRepository.getByPostId(post1Before.id)).toBeDefined();
      expect(
        env.conn
          .prepare('SELECT collection_id FROM collection_items WHERE post_id = ? ORDER BY collection_id')
          .all(post1Before.id)
      ).toEqual([{ collection_id: savedCollection.id }, { collection_id: customCollection.id }]);
    });

    it('[P1-2 & P2-2] commits ZERO half-committed image moves when deferredTopologyCommits is blocked by R4 safety gate, and completes cleanly (even with owner avatar_image_id === null) once R4 clears', async () => {
      const env = await initEnv();
      const t1 = new Date('2026-04-23T10:00:00.000Z');
      const t2 = new Date('2026-04-23T11:00:00.000Z');
      const t3 = new Date('2026-04-23T12:00:00.000Z');

      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorSplit/Keep/k1.jpg', tinyJpegA, t1);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorSplit/Merged/a1.jpg', tinyJpegA, t1);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorSplit/Merged/a2.jpg', tinyJpegB, t2);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorSplit/Merged/b1.jpg', tinyJpegC, t3);
      for (let i = 1; i <= 5; i += 1) {
        await writeJpeg(env.dirs.GALLERY_ROOT, `CreatorWiped/Work${i}/w${i}.jpg`, tinyJpegA, t1);
      }
      // Seed enough unchanged sibling creators & works so removing CreatorWiped specifically triggers R4 (not R2/R3).
      for (let c = 1; c <= 5; c += 1) {
        for (let w = 1; w <= 5; w += 1) {
          await writeJpeg(env.dirs.GALLERY_ROOT, `CreatorAnchor${c}/Work${w}/x.jpg`, tinyJpegA, t1);
        }
      }

      expect((await env.scannerService.scanAll('initial', { repairUnchangedDerivatives: false }))?.status).toBe('completed');

      const ownerSplit = env.repositories.folderRepository.getByFolderPath('CreatorSplit')!;
      const folderMerged = env.repositories.folderRepository.getByFolderPath('CreatorSplit/Merged')!;
      const postMerged = env.repositories.postRepository.findBySourcePath('CreatorSplit/Merged')!;
      const imgA1 = env.repositories.imageRepository.getByRelativePath('CreatorSplit/Merged/a1.jpg')!;
      const imgA2 = env.repositories.imageRepository.getByRelativePath('CreatorSplit/Merged/a2.jpg')!;
      const imgB1 = env.repositories.imageRepository.getByRelativePath('CreatorSplit/Merged/b1.jpg')!;

      // Split CreatorSplit/Merged -> WorkA (a1, a2) + WorkB (b1) (triggers deferredTopologyCommits because postsToRetire === 1)
      await fs.mkdir(path.join(env.dirs.GALLERY_ROOT, 'CreatorSplit', 'WorkA'), { recursive: true });
      await fs.mkdir(path.join(env.dirs.GALLERY_ROOT, 'CreatorSplit', 'WorkB'), { recursive: true });
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorSplit', 'Merged', 'a1.jpg'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorSplit', 'WorkA', 'a1.jpg')
      );
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorSplit', 'Merged', 'a2.jpg'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorSplit', 'WorkA', 'a2.jpg')
      );
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorSplit', 'Merged', 'b1.jpg'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorSplit', 'WorkB', 'b1.jpg')
      );
      await fs.rmdir(path.join(env.dirs.GALLERY_ROOT, 'CreatorSplit', 'Merged'));

      // Temporarily remove CreatorWiped (5 works) to trigger R4 SINGLE_CREATOR_WIPED and block commitDeferredAbsences()!
      const wipedBackup = path.join(root, 'wiped-backup');
      await fs.rename(path.join(env.dirs.GALLERY_ROOT, 'CreatorWiped'), wipedBackup);

      const blockedScan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(blockedScan?.status).toBe('failed');
      expect(blockedScan?.safetyGuard?.blocked).toBe(true);
      expect(blockedScan?.safetyGuard?.rule).toBe('R4');
      expect(blockedScan?.safetyGuard?.code).toBe('SINGLE_CREATOR_WIPED');
      expect(blockedScan?.safetyGuard?.partialWriteWithoutAbsenceCommit).toBe(false);

      // CRITICAL [P1-2]: ZERO half-committed folder_id/relative_path rewrites in CreatorSplit!
      for (const [imgId, expectedPath] of [
        [imgA1.id, 'CreatorSplit/Merged/a1.jpg'],
        [imgA2.id, 'CreatorSplit/Merged/a2.jpg'],
        [imgB1.id, 'CreatorSplit/Merged/b1.jpg']
      ] as const) {
        const row = env.repositories.imageRepository.getById(imgId)!;
        expect(row.folder_id).toBe(folderMerged.id);
        expect(row.relative_path).toBe(expectedPath);
        expect(row.is_deleted).toBe(0);
      }
      const postMergedBlocked = env.repositories.postRepository.findById(postMerged.id)!;
      expect(postMergedBlocked.is_deleted).toBe(0);
      expect(env.repositories.postRepository.listImageRecords(postMerged.id).map((m) => m.id)).toEqual([
        imgA1.id,
        imgA2.id,
        imgB1.id
      ]);
      expect(env.repositories.postRepository.findBySourcePath('CreatorSplit/WorkA')).toBeUndefined();
      expect(env.repositories.postRepository.findBySourcePath('CreatorSplit/WorkB')).toBeUndefined();
      expect(
        env.conn.prepare("SELECT folder_path FROM folder_scan_state WHERE folder_path = 'CreatorSplit/WorkA'").get()
      ).toBeUndefined();
      expect(
        env.conn.prepare("SELECT folder_path FROM folder_scan_state WHERE folder_path = 'CreatorSplit/WorkB'").get()
      ).toBeUndefined();

      // [P2-2]: Clear ownerFolder.avatar_image_id = NULL before restoring CreatorWiped to verify deferred
      // syncAvatarSelection does NOT mutate folders before commitDeferredAbsences and trigger CONCURRENT_CHANGE!
      env.conn.prepare("UPDATE folders SET avatar_image_id = NULL, avatar_source = 'auto' WHERE id = ?").run(ownerSplit.id);
      await fs.rename(wipedBackup, path.join(env.dirs.GALLERY_ROOT, 'CreatorWiped'));

      const cleanScan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
      expect(cleanScan?.status).toBe('completed');
      expect(cleanScan?.discoveryTrusted).toBe(true);
      expect(cleanScan?.error_text).toBeNull();

      // Legacy post retired; new WorkA and WorkB posts own the moved images with exact original image IDs!
      expect(env.repositories.postRepository.findById(postMerged.id)?.is_deleted).toBe(1);
      const postA = env.repositories.postRepository.findBySourcePath('CreatorSplit/WorkA')!;
      const postB = env.repositories.postRepository.findBySourcePath('CreatorSplit/WorkB')!;
      expect(postA.is_deleted).toBe(0);
      expect(postB.is_deleted).toBe(0);
      expect(env.repositories.postRepository.listImageRecords(postA.id).map((m) => m.id)).toEqual([imgA1.id, imgA2.id]);
      expect(env.repositories.postRepository.listImageRecords(postB.id).map((m) => m.id)).toEqual([imgB1.id]);
      expect(env.repositories.imageRepository.getById(imgA1.id)?.relative_path).toBe('CreatorSplit/WorkA/a1.jpg');
      expect(env.repositories.imageRepository.getById(imgB1.id)?.relative_path).toBe('CreatorSplit/WorkB/b1.jpg');
      // Owner folder avatar was synced inside commitDeferredAbsences!
      expect(env.repositories.folderRepository.getById(ownerSplit.id)?.avatar_image_id).not.toBeNull();
    });
  });

  describe('Part 2 (§5.3): Manual cross-volume migration rebind protection forwarded in scanAllAndRefreshCatalog', () => {
    async function seedMultiVolumeCatalogFixture() {
      const env = await initEnv({ twoVolumes: true });
      const now = new Date().toISOString();

      // Seed Vol 1 with CreatorMove + CreatorDeleteMe + 5 stable creators so R1-R4 allow normal reconciliation
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorMove/NO.001 MoveSet/01.jpg', tinyJpegA);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorMove/NO.002 MoveSetTwo/01.jpg', tinyJpegB);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorDeleteMe/NO.001 DelSet/01.jpg', tinyJpegC);
      for (let i = 1; i <= 5; i += 1) {
        await writeJpeg(env.dirs.GALLERY_ROOT, `CreatorStay${i}/NO.001 StaySet${i}/01.jpg`, tinyJpegA);
      }
      // Seed Vol 2 with CreatorV2
      await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorV2/NO.001 Vol2Set/01.jpg', tinyJpegB);

      // Register canonical creators BEFORE initial scan+catalog refresh
      const managed = new env.ManagedCreatorService(env.conn, env.dirs.GALLERY_ROOT);
      const creatorMove = managed.create({ name: 'CreatorMove', rating: 'R15', preference: 'liked' });
      const creatorDeleteMe = managed.create({ name: 'CreatorDeleteMe', rating: 'R15', preference: 'kept' });
      const creatorV2 = managed.create({ name: 'CreatorV2', rating: 'R15', preference: 'liked' });

      // Seed Costuan source works + Baidu delivery for CreatorMove so missing LocalWork would immediately trigger planMissing!
      const collectionId = Number(
        env.conn
          .prepare(
            `INSERT INTO archive_catalog_collections
               (creator_id, source, source_collection_id, title, declared_work_count, observed_at, is_active, created_at, updated_at)
             VALUES (?, 'costuan', 'col-move-1', 'CreatorMove 合集 [2套]', 2, ?, 1, ?, ?)`
          )
          .run(creatorMove.id, now, now, now).lastInsertRowid
      );
      const work1Id = Number(
        env.conn
          .prepare(
            `INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at)
             VALUES (?, 'NO.001 MoveSet', ?, ?)`
          )
          .run(creatorMove.id, now, now).lastInsertRowid
      );
      const work2Id = Number(
        env.conn
          .prepare(
            `INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at)
             VALUES (?, 'NO.002 MoveSetTwo', ?, ?)`
          )
          .run(creatorMove.id, now, now).lastInsertRowid
      );
      env.conn
        .prepare(
          `INSERT INTO archive_catalog_source_works
             (work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, is_active, first_seen_at, last_seen_at)
           VALUES (?, ?, 'costuan', 'NO.001', 1, 'NO.001', 'NO.001 MoveSet', 1, ?, ?),
                  (?, ?, 'costuan', 'NO.002', 2, 'NO.002', 'NO.002 MoveSetTwo', 1, ?, ?)`
        )
        .run(work1Id, collectionId, now, now, work2Id, collectionId, now, now);
      env.conn
        .prepare(
          `INSERT INTO archive_catalog_deliveries
             (collection_id, provider, delivery_key, delivery_type, status, source_folder_name, destination_path, first_seen_at, last_seen_at)
           VALUES (?, 'baidu', 'primary', 'share-folder', 'available', 'CreatorMove', '/cos/CreatorMove', ?, ?)`
        )
        .run(collectionId, now, now);

      const initial = await env.scannerService.scanAllAndRefreshCatalog('initial', {
        repairUnchangedDerivatives: false,
        catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
      });
      expect(initial.lastScan?.status).toBe('completed');
      expect(initial.discoveryTrusted).toBe(true);
      expect(initial.catalogError).toBeNull();
      expect(initial.archiveCatalog).not.toBeNull();

      // Bind post_id and primary_local_work_id on CreatorMove's local works to verify primary replica stability too
      const lcfMove = env.conn
        .prepare("SELECT * FROM archive_catalog_local_creator_folders WHERE volume_id = 1 AND relative_path = 'CreatorMove' AND is_active = 1")
        .get() as { id: number; creator_id: number; gallery_folder_id: number; volume_id: number; is_active: number };
      expect(lcfMove).toBeDefined();
      expect(lcfMove.creator_id).toBe(creatorMove.id);
      expect(lcfMove.gallery_folder_id).toBeGreaterThan(0);

      const post1 = env.repositories.postRepository.findBySourcePath('CreatorMove/NO.001 MoveSet')!;
      const post2 = env.repositories.postRepository.findBySourcePath('CreatorMove/NO.002 MoveSetTwo')!;
      env.conn
        .prepare("UPDATE archive_catalog_local_works SET post_id = ? WHERE local_creator_folder_id = ? AND relative_path = 'NO.001 MoveSet'")
        .run(post1.id, lcfMove.id);
      env.conn
        .prepare("UPDATE archive_catalog_local_works SET post_id = ? WHERE local_creator_folder_id = ? AND relative_path = 'NO.002 MoveSetTwo'")
        .run(post2.id, lcfMove.id);

      const lwRows = env.conn
        .prepare('SELECT id, work_id, post_id, relative_path, is_active, match_status FROM archive_catalog_local_works WHERE local_creator_folder_id = ? ORDER BY relative_path')
        .all(lcfMove.id) as Array<{
          id: number;
          work_id: number | null;
          post_id: number | null;
          relative_path: string;
          is_active: number;
          match_status: string;
        }>;
      expect(lwRows).toHaveLength(2);
      expect(lwRows.every((r) => r.is_active === 1 && r.match_status === 'matched' && r.work_id !== null)).toBe(true);

      env.conn.prepare('UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?').run(lwRows[0]!.id, work1Id);
      env.conn.prepare('UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?').run(lwRows[1]!.id, work2Id);

      // Baseline -> 0 download tasks for CreatorMove
      const tasksBefore = env.conn.prepare(
        `SELECT COUNT(*) AS cnt FROM archive_catalog_download_tasks t
         JOIN archive_catalog_source_works s ON s.id = t.source_work_id
         JOIN archive_catalog_works w ON w.id = s.work_id
         WHERE w.creator_id = ?`
      ).get(creatorMove.id) as { cnt: number };
      expect(tasksBefore.cnt).toBe(0);

      return { env, creatorMove, creatorDeleteMe, creatorV2, lcfMove, lwRows, work1Id, work2Id };
    }

    it('preserves Vol 1 LocalCreatorFolder, LocalWork, primary replica, default visibility & download plan across Vol 1-scoped AND full scanAllAndRefreshCatalog after manual Vol 1 -> Vol 2 move', async () => {
      const { env, creatorMove, lcfMove, lwRows } = await seedMultiVolumeCatalogFixture();

      const builder = new env.ResourceCatalogBuilder(env.conn);
      const resourceSnapshotBefore = builder.generate(creatorMove.id).page.items.map((item) => ({
        workId: item.workId,
        localState: item.localState,
        primaryLocalWorkId: item.primaryLocalWorkId,
        copyCount: item.copyCount
      }));
      const visibleCountBefore = env.repositories.canonicalCreatorGalleryRepository.countVisibleWorks(creatorMove.id);
      expect(visibleCountBefore).toBe(2);

      // Manually move CreatorMove from Vol 1 -> Vol 2 BEFORE running explicit volume rebind!
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorMove'),
        path.join(env.dirs.VOL2_ROOT, 'CreatorMove')
      );

      // 1) Web entrypoint: rescan Vol 1 specifically via scanAllAndRefreshCatalog({ volumeId: 1 })
      const vol1Rescan = await env.scannerService.scanAllAndRefreshCatalog('manual', {
        volumeId: 1,
        repairUnchangedDerivatives: false,
        catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
      });
      expect(vol1Rescan.lastScan?.status).toBe('completed');
      expect(vol1Rescan.discoveryTrusted).toBe(true);
      expect(vol1Rescan.catalogError).toBeNull();
      expect(vol1Rescan.safetyGuard).toBeNull();
      expect(
        vol1Rescan.lastScan?.rebindCandidates?.some(
          (entry) =>
            entry.kind === 'REBIND_CANDIDATE_CONFIRMED_ABSENT'
            && entry.ownerVolumeId === 1
            && entry.targetVolumeIds.includes(2)
        )
      ).toBe(true);

      const assertAllProtectedInvariantsIntact = () => {
        // Vol 1 LocalCreatorFolder MUST remain active with the exact same ID and volume_id = 1
        const lcfAfter = env.conn
          .prepare('SELECT id, volume_id, creator_id, gallery_folder_id, is_active, match_status FROM archive_catalog_local_creator_folders WHERE id = ?')
          .get(lcfMove.id) as {
            id: number;
            volume_id: number;
            creator_id: number;
            gallery_folder_id: number;
            is_active: number;
            match_status: string;
          };
        expect(lcfAfter).toEqual({
          id: lcfMove.id,
          volume_id: 1,
          creator_id: creatorMove.id,
          gallery_folder_id: lcfMove.gallery_folder_id,
          is_active: 1,
          match_status: 'matched'
        });

        // Vol 1 LocalWorks MUST remain active with exact same IDs, work_ids, post_ids
        const lwAfter = env.conn
          .prepare('SELECT id, work_id, post_id, relative_path, is_active, match_status FROM archive_catalog_local_works WHERE local_creator_folder_id = ? ORDER BY relative_path')
          .all(lcfMove.id);
        expect(lwAfter).toEqual(lwRows);

        // ZERO duplicate folders or LocalCreatorFolders created on Vol 2!
        expect(
          env.conn
            .prepare("SELECT COUNT(*) AS cnt FROM folders WHERE volume_id = 2 AND LOWER(folder_path) LIKE 'creatormove%'")
            .get()
        ).toEqual({ cnt: 0 });
        expect(
          env.conn
            .prepare("SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = 2 AND LOWER(relative_path) = 'creatormove'")
            .get()
        ).toEqual({ cnt: 0 });

        // Primary replica in ResourceCatalogBuilder MUST remain unchanged!
        const resourceSnapshotAfter = builder.generate(creatorMove.id).page.items.map((item) => ({
          workId: item.workId,
          localState: item.localState,
          primaryLocalWorkId: item.primaryLocalWorkId,
          copyCount: item.copyCount
        }));
        expect(resourceSnapshotAfter).toEqual(resourceSnapshotBefore);

        // Default gallery visibility MUST remain unchanged!
        expect(env.repositories.canonicalCreatorGalleryRepository.countVisibleWorks(creatorMove.id)).toBe(visibleCountBefore);

        // Missing download planning MUST NOT create spurious download tasks for CreatorMove!
        const tasksAfter = env.conn.prepare(
          `SELECT COUNT(*) AS cnt FROM archive_catalog_download_tasks t
           JOIN archive_catalog_source_works s ON s.id = t.source_work_id
           JOIN archive_catalog_works w ON w.id = s.work_id
           WHERE w.creator_id = ?`
        ).get(creatorMove.id) as { cnt: number };
        expect(tasksAfter.cnt).toBe(0);
      };

      assertAllProtectedInvariantsIntact();

      // 2) Full multi-volume rescan (BOTH Vol 1 and Vol 2!) via scanAllAndRefreshCatalog()
      const fullRescan = await env.scannerService.scanAllAndRefreshCatalog('manual', {
        repairUnchangedDerivatives: false,
        catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
      });
      expect(fullRescan.lastScan?.status).toBe('completed');
      expect(fullRescan.discoveryTrusted).toBe(true);
      expect(fullRescan.catalogError).toBeNull();
      expect(fullRescan.safetyGuard).toBeNull();
      assertAllProtectedInvariantsIntact();

      // 3) Repeat full scan remains strictly idempotent
      const repeatRescan = await env.scannerService.scanAllAndRefreshCatalog('manual', {
        repairUnchangedDerivatives: false,
        catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
      });
      expect(repeatRescan.lastScan?.status).toBe('completed');
      expect(repeatRescan.catalogError).toBeNull();
      assertAllProtectedInvariantsIntact();
    });

    it('protects Scenario C (REBIND_CANDIDATE_SOURCE_OFFLINE) during scanAllAndRefreshCatalog without creating duplicate catalog rows or throwing CreatorVolumeInvariantError', async () => {
      const { env, creatorV2 } = await seedMultiVolumeCatalogFixture();

      const lcfV2Before = env.conn
        .prepare("SELECT id, volume_id, is_active FROM archive_catalog_local_creator_folders WHERE volume_id = 2 AND relative_path = 'CreatorV2' AND is_active = 1")
        .get() as { id: number; volume_id: number; is_active: number };
      expect(lcfV2Before).toBeDefined();

      // Unplug Vol 2, then place a CreatorV2 directory on online Vol 1
      const vol2OfflinePath = path.join(root, 'vol-2-offline');
      await fs.rename(env.dirs.VOL2_ROOT, vol2OfflinePath);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorV2/NO.001 Vol2Set/01.jpg', tinyJpegB);

      const scan = await env.scannerService.scanAllAndRefreshCatalog('manual', {
        repairUnchangedDerivatives: false,
        catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
      });
      expect(scan.lastScan?.status).toBe('completed');
      expect(scan.discoveryTrusted).toBe(true);
      expect(scan.catalogError).toBeNull();
      expect(
        scan.lastScan?.rebindCandidates?.some(
          (entry) => entry.kind === 'REBIND_CANDIDATE_SOURCE_OFFLINE' && entry.ownerVolumeId === 2
        )
      ).toBe(true);

      // Vol 2 LocalCreatorFolder preserved active, ZERO duplicate rows created on Vol 1
      expect(
        env.conn
          .prepare('SELECT id, volume_id, is_active FROM archive_catalog_local_creator_folders WHERE id = ?')
          .get(lcfV2Before.id)
      ).toEqual(lcfV2Before);
      expect(
        env.conn
          .prepare("SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = 1 AND LOWER(relative_path) = 'creatorv2'")
          .get()
      ).toEqual({ cnt: 0 });
      expect(creatorV2.id).toBeGreaterThan(0);
    });

    it('counterexamples: genuinely deleted creator still deactivates; empty source volume, untrusted root, and duplicate-path conflict still abort/block fail-closed', async () => {
      const { env, lcfMove } = await seedMultiVolumeCatalogFixture();

      // Counterexample 1: genuinely delete CreatorDeleteMe on Vol 1 (NOT moved to Vol 2)
      // while simultaneously moving CreatorMove Vol 1 -> Vol 2.
      const lcfDeleteMe = env.conn
        .prepare("SELECT id FROM archive_catalog_local_creator_folders WHERE volume_id = 1 AND relative_path = 'CreatorDeleteMe' AND is_active = 1")
        .get() as { id: number };
      await fs.rm(path.join(env.dirs.GALLERY_ROOT, 'CreatorDeleteMe'), { recursive: true, force: true });
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorMove'),
        path.join(env.dirs.VOL2_ROOT, 'CreatorMove')
      );

      const mixedScan = await env.scannerService.scanAllAndRefreshCatalog('manual', {
        repairUnchangedDerivatives: false,
        catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
      });
      expect(mixedScan.lastScan?.status).toBe('completed');
      expect(mixedScan.catalogError).toBeNull();
      // CreatorDeleteMe WAS genuinely deleted -> MUST deactivate normally!
      expect(
        env.conn.prepare('SELECT is_active FROM archive_catalog_local_creator_folders WHERE id = ?').get(lcfDeleteMe.id)
      ).toEqual({ is_active: 0 });
      expect(
        env.conn.prepare('SELECT COUNT(*) AS cnt FROM archive_catalog_local_works WHERE local_creator_folder_id = ? AND is_active = 1').get(lcfDeleteMe.id)
      ).toEqual({ cnt: 0 });
      // CreatorMove WAS moved to Vol 2 -> MUST stay protected active!
      expect(
        env.conn.prepare('SELECT is_active FROM archive_catalog_local_creator_folders WHERE id = ?').get(lcfMove.id)
      ).toEqual({ is_active: 1 });

      // Counterexample 2: Different-volume same-path duplicate conflict (Scenario A)
      // Recreate CreatorMove on Vol 1 while it ALSO exists on Vol 2 -> CrossVolumeDuplicateCreatorError!
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorMove/NO.001 MoveSet/01.jpg', tinyJpegA);
      await expect(
        env.scannerService.scanAllAndRefreshCatalog('manual', {
          repairUnchangedDerivatives: false,
          catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
        })
      ).rejects.toBeInstanceOf(env.CrossVolumeDuplicateCreatorError);

      // Clean up Vol 2 duplicate so Vol 1 owns CreatorMove again
      await fs.rm(path.join(env.dirs.VOL2_ROOT, 'CreatorMove'), { recursive: true, force: true });

      // Counterexample 3: Untrusted root (corrupt Vol 1 identity anchor file) -> aborts early fail-closed without catalog refresh
      const idFilePath = path.join(env.dirs.GALLERY_ROOT, env.LIBRARY_IDENTITY_FILE_NAME);
      const originalIdFile = await fs.readFile(idFilePath, 'utf8').catch(() => null);
      await fs.writeFile(
        idFilePath,
        JSON.stringify({ version: 2, libraryId: randomUUID(), volumeUuid: randomUUID(), createdAt: new Date().toISOString() }),
        'utf8'
      );
      await expect(
        env.scannerService.scanAllAndRefreshCatalog('manual', {
          volumeId: 1,
          repairUnchangedDerivatives: false,
          catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
        })
      ).rejects.toMatchObject({
        name: 'VolumeAvailabilityError',
        status: 409,
        code: 'VOLUME_IDENTITY_BLOCKED'
      });
      // Direct catalog reconciliation on untrusted root also fails closed with CatalogReconcileSafetyError!
      await expect(
        new env.ArchiveCatalogService(env.conn).reconcileLocalRoot(env.dirs.GALLERY_ROOT, undefined, {
          volumeId: 1,
          verifyGalleryRootIdentity: true
        })
      ).rejects.toBeInstanceOf(env.CatalogReconcileSafetyError);
      if (originalIdFile !== null) {
        await fs.writeFile(idFilePath, originalIdFile, 'utf8');
      } else {
        await fs.rm(idFilePath, { force: true });
      }

      // Counterexample 4: Empty source volume -> remove ALL creators from Vol 1 (even if one moved to Vol 2)
      for (let i = 1; i <= 5; i += 1) {
        await fs.rm(path.join(env.dirs.GALLERY_ROOT, `CreatorStay${i}`), { recursive: true, force: true });
      }
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorMove'),
        path.join(env.dirs.VOL2_ROOT, 'CreatorMove')
      );
      await expect(
        env.scannerService.scanAllAndRefreshCatalog('manual', {
          volumeId: 1,
          repairUnchangedDerivatives: false,
          catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
        })
      ).rejects.toBeInstanceOf(env.VolumeAvailabilityError);
      // Direct catalog reconciliation on empty source volume also aborts fail-closed even with rebind protection passed!
      await expect(
        new env.ArchiveCatalogService(env.conn).reconcileLocalRoot(env.dirs.GALLERY_ROOT, undefined, {
          volumeId: 1,
          verifyGalleryRootIdentity: false,
          protectedRebindSourceOccupationKeys: ['creatormove']
        })
      ).rejects.toBeInstanceOf(env.CatalogReconcileSafetyError);
      // All active Vol 1 catalog rows remain untouched!
      expect(
        env.conn.prepare('SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = 1 AND is_active = 1').get()
      ).toEqual({ cnt: 6 });
    });

    it('supports manual migration to a brand-new empty secondary volume with case-variant dir name AND protects direct refreshAfterGalleryScan callers', async () => {
      const env = await initEnv({ twoVolumes: true });
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorMove/NO.001 MoveSet/01.jpg', tinyJpegA);
      for (let i = 1; i <= 5; i += 1) {
        await writeJpeg(env.dirs.GALLERY_ROOT, `CreatorStay${i}/NO.001 StaySet${i}/01.jpg`, tinyJpegB);
      }
      // Vol 2 intentionally starts completely EMPTY (0 creators)!
      const managed = new env.ManagedCreatorService(env.conn, env.dirs.GALLERY_ROOT);
      managed.create({ name: 'CreatorMove', rating: 'R15', preference: 'liked' });

      const initial = await env.scannerService.scanAllAndRefreshCatalog('initial', {
        repairUnchangedDerivatives: false,
        catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
      });
      expect(initial.lastScan?.status).toBe('completed');
      expect(initial.catalogError).toBeNull();

      const lcfMove = env.conn
        .prepare("SELECT id FROM archive_catalog_local_creator_folders WHERE volume_id = 1 AND relative_path = 'CreatorMove' AND is_active = 1")
        .get() as { id: number };
      expect(lcfMove).toBeDefined();

      // Move CreatorMove from Vol 1 -> empty Vol 2 with lowercase variant directory name 'creatormove'
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorMove'),
        path.join(env.dirs.VOL2_ROOT, 'creatormove')
      );

      // 1) Full scanAllAndRefreshCatalog across Vol 1 + previously-empty Vol 2
      const fullScan = await env.scannerService.scanAllAndRefreshCatalog('manual', {
        repairUnchangedDerivatives: false,
        catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
      });
      expect(fullScan.lastScan?.status).toBe('completed');
      expect(fullScan.discoveryTrusted).toBe(true);
      expect(fullScan.catalogError).toBeNull();
      expect(
        env.conn.prepare('SELECT is_active FROM archive_catalog_local_creator_folders WHERE id = ?').get(lcfMove.id)
      ).toEqual({ is_active: 1 });
      expect(
        env.conn.prepare('SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = 2').get()
      ).toEqual({ cnt: 0 });

      // 2) Direct ArchiveCatalogPipelineService.refreshAfterGalleryScan caller (defense-in-depth)
      const directResult = await new env.ArchiveCatalogPipelineService(env.conn).refreshAfterGalleryScan({
        onlineVolumeIds: [1, 2],
        defaultInboxRoot: env.dirs.INBOX_ROOT,
        verifyGalleryRootIdentity: true
      });
      expect(directResult.local).toBeDefined();
      expect(
        env.conn.prepare('SELECT is_active FROM archive_catalog_local_creator_folders WHERE id = ?').get(lcfMove.id)
      ).toEqual({ is_active: 1 });
      expect(
        env.conn.prepare('SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = 2').get()
      ).toEqual({ cnt: 0 });
    });

    it('[P1-3] protects CROSS_VOLUME_SOURCE_UNREADABLE on Vol 2 via scanAllAndRefreshCatalog({ volumeId: 2 }) and direct refreshAfterGalleryScan({ onlineVolumeIds: [2] }), and fails closed when target volume is unreadable', async () => {
      const { env, lcfMove } = await seedMultiVolumeCatalogFixture();

      // Place CreatorMove on Vol 2 while Vol 1 still owns CreatorMove in DB (and Vol 1 root becomes unreadable during cross-volume preflight).
      await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorMove/NO.001 MoveSet/01.jpg', tinyJpegA);

      const origReaddirSync = fsSync.readdirSync;
      const normalizedVol1 = path.resolve(env.dirs.GALLERY_ROOT).toLowerCase();
      let injectedCrossVolReadError = 0;
      const readdirSpy = vi.spyOn(fsSync, 'readdirSync').mockImplementation(((targetPath: fsSync.PathLike, options?: unknown) => {
        if (
          path.resolve(String(targetPath)).toLowerCase() === normalizedVol1
          && (new Error().stack ?? '').includes('detectCrossVolumeCreatorConflicts')
        ) {
          injectedCrossVolReadError += 1;
          const err = new Error('EACCES: permission denied reading volume 1 root') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return origReaddirSync(targetPath, options as never);
      }) as typeof fsSync.readdirSync);

      try {
        // 1) Web entrypoint scoped to Vol 2 while Vol 1 triggers CROSS_VOLUME_SOURCE_UNREADABLE
        const vol2Scan = await env.scannerService.scanAllAndRefreshCatalog('manual', {
          volumeId: 2,
          repairUnchangedDerivatives: false,
          catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
        });
        expect(injectedCrossVolReadError).toBeGreaterThan(0);
        expect(vol2Scan.lastScan?.status).toBe('completed');
        expect(vol2Scan.discoveryTrusted).toBe(true);
        expect(vol2Scan.catalogError).toBeNull();
        expect(
          env.conn.prepare('SELECT is_active FROM archive_catalog_local_creator_folders WHERE id = ?').get(lcfMove.id)
        ).toEqual({ is_active: 1 });
        expect(
          env.conn
            .prepare("SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = 2 AND LOWER(relative_path) = 'creatormove'")
            .get()
        ).toEqual({ cnt: 0 });
        expect(
          env.conn
            .prepare("SELECT COUNT(*) AS cnt FROM folders WHERE volume_id = 2 AND LOWER(folder_path) LIKE 'creatormove%'")
            .get()
        ).toEqual({ cnt: 0 });

        // 2) Direct refreshAfterGalleryScan({ onlineVolumeIds: [2] }) skips CreatorMove on Vol 2 cleanly!
        const directVol2 = await new env.ArchiveCatalogPipelineService(env.conn).refreshAfterGalleryScan({
          onlineVolumeIds: [2],
          defaultInboxRoot: env.dirs.INBOX_ROOT,
          verifyGalleryRootIdentity: true
        });
        expect(directVol2.local).toBeDefined();
        expect(
          env.conn
            .prepare("SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = 2 AND LOWER(relative_path) = 'creatormove'")
            .get()
        ).toEqual({ cnt: 0 });

        // 3) Direct refreshAfterGalleryScan({ onlineVolumeIds: [1] }) fails closed with CatalogReconcileSafetyError!
        await expect(
          new env.ArchiveCatalogPipelineService(env.conn).refreshAfterGalleryScan({
            onlineVolumeIds: [1],
            defaultInboxRoot: env.dirs.INBOX_ROOT,
            verifyGalleryRootIdentity: true
          })
        ).rejects.toBeInstanceOf(env.CatalogReconcileSafetyError);
      } finally {
        readdirSpy.mockRestore();
      }
    });

    it('[P2-1] protects explicit-galleryRoot refreshAfterGalleryScan calls in a multi-volume DB for both source Vol 1 and target Vol 2', async () => {
      const { env, lcfMove, lwRows } = await seedMultiVolumeCatalogFixture();

      // Move CreatorMove from Vol 1 -> Vol 2 without explicit rebind
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorMove'),
        path.join(env.dirs.VOL2_ROOT, 'CreatorMove')
      );

      // 1) Explicit galleryRoot pointing to source Vol 1 MUST keep CreatorMove active!
      const vol1Explicit = await new env.ArchiveCatalogPipelineService(env.conn).refreshAfterGalleryScan({
        galleryRoot: env.dirs.GALLERY_ROOT,
        defaultInboxRoot: env.dirs.INBOX_ROOT,
        verifyGalleryRootIdentity: true
      });
      expect(vol1Explicit.local).toBeDefined();
      expect(
        env.conn.prepare('SELECT is_active FROM archive_catalog_local_creator_folders WHERE id = ?').get(lcfMove.id)
      ).toEqual({ is_active: 1 });
      expect(
        env.conn
          .prepare('SELECT id, work_id, post_id, relative_path, is_active, match_status FROM archive_catalog_local_works WHERE local_creator_folder_id = ? ORDER BY relative_path')
          .all(lcfMove.id)
      ).toEqual(lwRows);

      // 2) Explicit galleryRoot pointing to target Vol 2 MUST skip CreatorMove without throwing CreatorVolumeInvariantError or duplicating!
      const vol2Explicit = await new env.ArchiveCatalogPipelineService(env.conn).refreshAfterGalleryScan({
        galleryRoot: env.dirs.VOL2_ROOT,
        defaultInboxRoot: env.dirs.INBOX_ROOT,
        verifyGalleryRootIdentity: true
      });
      expect(vol2Explicit.local).toBeDefined();
      expect(
        env.conn
          .prepare("SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = 2 AND LOWER(relative_path) = 'creatormove'")
          .get()
      ).toEqual({ cnt: 0 });
    });

    it('[P2-3] merges targetVolumeIds across 3+ volumes during mid-scan refresh so every target volume stays protected in scanAllAndRefreshCatalog', async () => {
      const env = await initEnv({ twoVolumes: true });
      const { computeCanonicalRootKey, normalizeVolumeRootPath } = await import(
        '../src/db/storage-volume-bootstrap.js'
      );
      const vol3Root = path.join(root, 'vol-3');
      await fs.mkdir(vol3Root, { recursive: true });
      env.conn
        .prepare(
          `INSERT INTO storage_volumes
             (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, access_mode, sort_order)
           VALUES (3, ?, 'vol-3', 'Archive Disk C', 'local', ?, ?, 0, 1, 1, 'read_write', 2)`
        )
        .run(randomUUID(), normalizeVolumeRootPath(vol3Root), computeCanonicalRootKey(vol3Root));
      env.storageService.refreshAvailability();

      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorMove/NO.001 MoveSet/01.jpg', tinyJpegA);
      for (let i = 1; i <= 5; i += 1) {
        await writeJpeg(env.dirs.GALLERY_ROOT, `CreatorStay${i}/NO.001 StaySet${i}/01.jpg`, tinyJpegB);
      }
      await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorV2/NO.001 Vol2Set/01.jpg', tinyJpegB);
      await writeJpeg(vol3Root, 'CreatorV3/NO.001 Vol3Set/01.jpg', tinyJpegC);

      const managed = new env.ManagedCreatorService(env.conn, env.dirs.GALLERY_ROOT);
      managed.create({ name: 'CreatorMove', rating: 'R15', preference: 'liked' });

      const initial = await env.scannerService.scanAllAndRefreshCatalog('initial', {
        repairUnchangedDerivatives: false,
        catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
      });
      expect(initial.lastScan?.status).toBe('completed');
      expect(initial.catalogError).toBeNull();

      const lcfMove = env.conn
        .prepare("SELECT id FROM archive_catalog_local_creator_folders WHERE volume_id = 1 AND relative_path = 'CreatorMove' AND is_active = 1")
        .get() as { id: number };
      expect(lcfMove).toBeDefined();

      // Start with CreatorMove manually moved Vol 1 -> Vol 2
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorMove'),
        path.join(env.dirs.VOL2_ROOT, 'CreatorMove')
      );

      // Mid-scan hook: while Vol 2 scans CreatorV2 (after Phase 0 saw CreatorMove on Vol 2,
      // and right before Vol 3's mid-scan refresh runs), move CreatorMove from Vol 2 -> Vol 3!
      const origReaddir = fs.readdir;
      const vol2CreatorV2Path = path.resolve(env.dirs.VOL2_ROOT, 'CreatorV2').toLowerCase();
      let movedMidScanToVol3 = false;
      const readdirAsyncSpy = vi.spyOn(fs, 'readdir').mockImplementation((async (targetPath: fsSync.PathLike, options?: unknown) => {
        if (!movedMidScanToVol3 && path.resolve(String(targetPath)).toLowerCase() === vol2CreatorV2Path) {
          movedMidScanToVol3 = true;
          fsSync.renameSync(
            path.join(env.dirs.VOL2_ROOT, 'CreatorMove'),
            path.join(vol3Root, 'CreatorMove')
          );
        }
        return origReaddir(targetPath, options as never);
      }) as typeof fs.readdir);

      try {
        const rescan = await env.scannerService.scanAllAndRefreshCatalog('manual', {
          repairUnchangedDerivatives: false,
          catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
        });
        expect(movedMidScanToVol3).toBe(true);
        expect(rescan.lastScan?.status).toBe('completed');
        expect(rescan.discoveryTrusted).toBe(true);
        expect(rescan.catalogError).toBeNull();

        const mergedCandidate = rescan.lastScan?.rebindCandidates?.find(
          (entry) => entry.kind === 'REBIND_CANDIDATE_CONFIRMED_ABSENT' && entry.occupationKey === 'creatormove'
        );
        expect(mergedCandidate).toBeDefined();
        expect(mergedCandidate?.targetVolumeIds).toEqual(expect.arrayContaining([2, 3]));

        // Vol 1 stays active; ZERO duplicate rows created on Vol 2 OR Vol 3!
        expect(
          env.conn.prepare('SELECT is_active FROM archive_catalog_local_creator_folders WHERE id = ?').get(lcfMove.id)
        ).toEqual({ is_active: 1 });
        expect(
          env.conn
            .prepare("SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id IN (2, 3) AND LOWER(relative_path) = 'creatormove'")
            .get()
        ).toEqual({ cnt: 0 });
        expect(
          env.conn
            .prepare("SELECT COUNT(*) AS cnt FROM folders WHERE volume_id IN (2, 3) AND LOWER(folder_path) LIKE 'creatormove%'")
            .get()
        ).toEqual({ cnt: 0 });
      } finally {
        readdirAsyncSpy.mockRestore();
      }
    });

    it('[PR54-P1-2] prunes deferredCrossWorkMoves when a destination Work is concurrently removed or a moved file is trashed after scanIndexedFolderFiles', async () => {
      const env = await initEnv();
      const t1 = new Date('2026-05-01T10:00:00.000Z');
      const t2 = new Date('2026-05-02T10:00:00.000Z');

      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/Work1/a1.jpg', tinyJpegA, t1);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorAlpha/Work2/b1.jpg', tinyJpegB, t2);
      expect((await env.scannerService.scanAll('initial', { repairUnchangedDerivatives: false }))?.status).toBe('completed');

      const work1Folder = env.repositories.folderRepository.getByFolderPath('CreatorAlpha/Work1')!;
      const imgA1Before = env.repositories.imageRepository.getByRelativePath('CreatorAlpha/Work1/a1.jpg')!;

      // Rename sole-file Work1 -> Work2 (legitimate same-creator cross-work rename that queues into deferredCrossWorkMoves).
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work1', 'a1.jpg'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work2', 'a1.jpg')
      );
      await fs.rmdir(path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work1'));

      // Hook right after scanIndexedFolderFiles completes for Work2 (which pushed the move into deferredCrossWorkMoves)
      // to simulate a concurrent Work2 permanent removal writing work_removal_paths before workExcludedAfterScan runs.
      const origScanIndexed = (env.scannerService as unknown as {
        scanIndexedFolderFiles: (...args: unknown[]) => Promise<unknown>;
      }).scanIndexedFolderFiles;
      let injectedWorkRemoval = false;
      const scanIndexedSpy = vi.spyOn(
        env.scannerService as unknown as { scanIndexedFolderFiles: (...args: unknown[]) => Promise<unknown> },
        'scanIndexedFolderFiles'
      ).mockImplementation(async function (this: unknown, ...args: unknown[]) {
        const res = await origScanIndexed.apply(this, args);
        const input = args[0] as { folderPath?: string } | undefined;
        if (!injectedWorkRemoval && input?.folderPath === 'CreatorAlpha/Work2') {
          injectedWorkRemoval = true;
          env.conn.prepare(
            `INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active)
             VALUES ('CreatorAlpha', 'creatoralpha', 'test', 'ca-p12', 1)`
          ).run();
          const cId = (env.conn.prepare("SELECT id FROM archive_catalog_creators WHERE canonical_name = 'CreatorAlpha'").get() as { id: number }).id;
          const lcfId = Number(
            env.conn.prepare(
              `INSERT INTO archive_catalog_local_creator_folders (volume_id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at)
               VALUES (1, ?, ?, 'CreatorAlpha', ?, 'CreatorAlpha', 'matched', 1, '2026-05-01T00:00:00.000Z')`
            ).run(cId, env.dirs.GALLERY_ROOT, path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha')).lastInsertRowid
          );
          const wId = Number(
            env.conn.prepare("INSERT INTO archive_catalog_works (creator_id, display_title, title_policy) VALUES (?, 'Work2', 'manual')").run(cId).lastInsertRowid
          );
          const lwId = Number(
            env.conn.prepare(
              `INSERT INTO archive_catalog_local_works (local_creator_folder_id, work_id, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at)
               VALUES (?, ?, 'Work2', ?, 'Work2', 'matched', 0, '2026-05-01T00:00:00.000Z')`
            ).run(lcfId, wId, path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work2')).lastInsertRowid
          );
          env.conn.prepare(
            `INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at)
             VALUES ('op-p12-work2', 'work', ?, 'permanent', 'completed', '{}', '2026-05-03T00:00:00.000Z', '2026-05-03T00:00:00.000Z')`
          ).run(wId);
          env.conn.prepare(
            `INSERT INTO work_removals (work_id, state, operation_id, snapshot_json, created_at)
             VALUES (?, 'deleted', 'op-p12-work2', '{}', '2026-05-03T00:00:00.000Z')`
          ).run(wId);
          env.conn.prepare(
            `INSERT INTO work_removal_paths (work_id, local_work_id, absolute_path, relative_path, volume_id)
             VALUES (?, ?, ?, 'CreatorAlpha/Work2', 1)`
          ).run(wId, lwId, path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha', 'Work2'));
        }
        return res;
      });

      try {
        const rescan = await env.scannerService.scanAll('manual', { repairUnchangedDerivatives: false });
        expect(injectedWorkRemoval).toBe(true);
        expect(rescan?.status).toBe('completed');

        // CRITICAL: imgA1 MUST NOT have been resurrected/moved into concurrently removed Work2!
        const imgA1After = env.repositories.imageRepository.getById(imgA1Before.id)!;
        expect(imgA1After.folder_id).toBe(work1Folder.id);
        expect(imgA1After.relative_path).toBe('CreatorAlpha/Work1/a1.jpg');
        expect(
          env.repositories.imageRepository.getByRelativePath('CreatorAlpha/Work2/a1.jpg')
        ).toBeUndefined();
      } finally {
        scanIndexedSpy.mockRestore();
      }
    });

    it('[PR54-P1-3] never bypasses live cross-volume duplicate detection when scanAllAndRefreshCatalog passes empty {} protection maps', async () => {
      const { env, lcfMove } = await seedMultiVolumeCatalogFixture();

      // Hook right before ArchiveCatalogPipelineService.refreshAfterGalleryScan runs during scanAllAndRefreshCatalog:
      // simulate a late-arriving duplicate copy of CreatorMove appearing on Vol 2 while Vol 1 still has CreatorMove.
      const origRefresh = env.ArchiveCatalogPipelineService.prototype.refreshAfterGalleryScan;
      let injectedDuplicate = false;
      const refreshSpy = vi.spyOn(
        env.ArchiveCatalogPipelineService.prototype,
        'refreshAfterGalleryScan'
      ).mockImplementation(async function (this: InstanceType<typeof env.ArchiveCatalogPipelineService>, options) {
        if (!injectedDuplicate) {
          injectedDuplicate = true;
          fsSync.mkdirSync(path.join(env.dirs.VOL2_ROOT, 'CreatorMove', 'NO.001 DupLate'), { recursive: true });
          fsSync.writeFileSync(path.join(env.dirs.VOL2_ROOT, 'CreatorMove', 'NO.001 DupLate', '01.jpg'), tinyJpegA);
        }
        return origRefresh.call(this, options);
      });

      try {
        const result = await env.scannerService.scanAllAndRefreshCatalog('manual', {
          repairUnchangedDerivatives: false,
          catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
        });
        expect(injectedDuplicate).toBe(true);
        expect(result.catalogError).toBeInstanceOf(env.CrossVolumeDuplicateCreatorError);
        expect(result.discoveryTrusted).toBe(false);
        expect(result.archiveCatalog).toBeNull();
        // Zero partial writes or raw SQLite UNIQUE errors: Vol 1 stays active and Vol 2 has 0 rows for CreatorMove.
        expect(
          env.conn.prepare('SELECT is_active FROM archive_catalog_local_creator_folders WHERE id = ?').get(lcfMove.id)
        ).toEqual({ is_active: 1 });
        expect(
          env.conn
            .prepare("SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = 2 AND LOWER(relative_path) = 'creatormove'")
            .get()
        ).toEqual({ cnt: 0 });
      } finally {
        refreshSpy.mockRestore();
      }
    });

    it('[PR54-P2-1] allows 100% migrated volume (snapshots.length === 0 with all active creators protected) without false CatalogReconcileSafetyError while still blocking unprotected empty disk', async () => {
      const { env } = await seedMultiVolumeCatalogFixture();
      const lcfV2 = env.conn
        .prepare("SELECT id FROM archive_catalog_local_creator_folders WHERE volume_id = 2 AND relative_path = 'CreatorV2' AND is_active = 1")
        .get() as { id: number };
      expect(lcfV2).toBeDefined();

      // Move 100% of Vol 2's creators (CreatorV2) onto Vol 1 -> Vol 2 now has 0 directories on disk!
      await fs.rename(
        path.join(env.dirs.VOL2_ROOT, 'CreatorV2'),
        path.join(env.dirs.GALLERY_ROOT, 'CreatorV2')
      );

      // Direct multi-volume refresh (bypassing physical root-empty preflight so reconcileLocalRoot's
      // active-creator count guard runs) succeeds without false CatalogReconcileSafetyError and keeps CreatorV2 active on Vol 2.
      const migratedRefresh = await new env.ArchiveCatalogPipelineService(env.conn).refreshAfterGalleryScan({
        onlineVolumeIds: [1, 2],
        defaultInboxRoot: env.dirs.INBOX_ROOT,
        verifyGalleryRootIdentity: false
      });
      expect(migratedRefresh.local).toBeDefined();
      expect(
        env.conn.prepare('SELECT is_active FROM archive_catalog_local_creator_folders WHERE id = ?').get(lcfV2.id)
      ).toEqual({ is_active: 1 });
      expect(
        env.conn
          .prepare("SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = 1 AND LOWER(relative_path) = 'creatorv2'")
          .get()
      ).toEqual({ cnt: 0 });

      // Counterexample: remove CreatorV2 from Vol 1 as well (genuinely wiped / unprotected empty Vol 2) -> MUST still fail closed at reconcileLocalRoot's 0-creator guard!
      await fs.rm(path.join(env.dirs.GALLERY_ROOT, 'CreatorV2'), { recursive: true, force: true });
      await expect(
        new env.ArchiveCatalogPipelineService(env.conn).refreshAfterGalleryScan({
          galleryRoot: env.dirs.VOL2_ROOT,
          defaultInboxRoot: env.dirs.INBOX_ROOT,
          verifyGalleryRootIdentity: false
        })
      ).rejects.toThrow(/账本二次扫描发现 0 个本地博主目录/);
    });

    it('[PR54-P2-3] protects moved creators on source Vol 1 when single-volume refreshAfterGalleryScan({ galleryRoot: vol1Root }) runs while sibling Vol 2 fails enumeration', async () => {
      const { env, lcfMove, lwRows } = await seedMultiVolumeCatalogFixture();

      // Move CreatorMove from Vol 1 -> Vol 2
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorMove'),
        path.join(env.dirs.VOL2_ROOT, 'CreatorMove')
      );

      // Simulate sibling Vol 2 failing directory enumeration (EACCES) during cross-volume preflight
      const origReaddirSync = fsSync.readdirSync;
      const normalizedVol2 = path.resolve(env.dirs.VOL2_ROOT).toLowerCase();
      let injectedSiblingVol2Error = 0;
      const readdirSpy = vi.spyOn(fsSync, 'readdirSync').mockImplementation(((targetPath: fsSync.PathLike, options?: unknown) => {
        if (
          path.resolve(String(targetPath)).toLowerCase() === normalizedVol2
          && (new Error().stack ?? '').includes('detectCrossVolumeCreatorConflicts')
        ) {
          injectedSiblingVol2Error += 1;
          const err = new Error('EACCES: permission denied reading sibling volume 2 root') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return origReaddirSync(targetPath, options as never);
      }) as typeof fsSync.readdirSync);

      try {
        const vol1Refresh = await new env.ArchiveCatalogPipelineService(env.conn).refreshAfterGalleryScan({
          galleryRoot: env.dirs.GALLERY_ROOT,
          defaultInboxRoot: env.dirs.INBOX_ROOT,
          verifyGalleryRootIdentity: true
        });
        expect(injectedSiblingVol2Error).toBeGreaterThan(0);
        expect(vol1Refresh.local).toBeDefined();
        // CreatorMove on Vol 1 MUST stay active with all LocalWorks intact (never falsely deactivated!).
        expect(
          env.conn.prepare('SELECT is_active FROM archive_catalog_local_creator_folders WHERE id = ?').get(lcfMove.id)
        ).toEqual({ is_active: 1 });
        expect(
          env.conn
            .prepare('SELECT id, work_id, post_id, relative_path, is_active, match_status FROM archive_catalog_local_works WHERE local_creator_folder_id = ? ORDER BY relative_path')
            .all(lcfMove.id)
        ).toEqual(lwRows);
      } finally {
        readdirSpy.mockRestore();
      }
    });
  });
});
