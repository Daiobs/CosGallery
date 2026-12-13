import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getCachedGalleryStatistics,
  invalidateGalleryStatisticsCache
} from '../src/services/gallery-statistics-cache.js';

describe('galleryStatisticsCache unit behavior', () => {
  let db: DatabaseSync | undefined;

  beforeEach(() => {
    invalidateGalleryStatisticsCache();
    db = new DatabaseSync(':memory:');
  });

  afterEach(() => {
    vi.useRealTimers();
    invalidateGalleryStatisticsCache();
    db?.close();
    db = undefined;
  });

  it('caches within TTL, clones values, refreshes on TTL expiry, and misses on generation change', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));

    const loader = vi
      .fn()
      .mockReturnValueOnce({ creators: 10, works: 20, photos: 300 })
      .mockReturnValueOnce({ creators: 11, works: 21, photos: 310 })
      .mockReturnValueOnce({ creators: 12, works: 22, photos: 320 });

    const first = getCachedGalleryStatistics(db!, 1, loader, 15_000);
    expect(first).toEqual({ creators: 10, works: 20, photos: 300 });
    expect(loader).toHaveBeenCalledTimes(1);

    // Caller mutation must not poison cache
    first.photos = 99999;
    const second = getCachedGalleryStatistics(db!, 1, loader, 15_000);
    expect(second).toEqual({ creators: 10, works: 20, photos: 300 });
    expect(loader).toHaveBeenCalledTimes(1);

    // Advance past TTL -> refreshes
    vi.advanceTimersByTime(15_001);
    const third = getCachedGalleryStatistics(db!, 1, loader, 15_000);
    expect(third).toEqual({ creators: 11, works: 21, photos: 310 });
    expect(loader).toHaveBeenCalledTimes(2);

    // Generation bump -> misses immediately
    const fourth = getCachedGalleryStatistics(db!, 2, loader, 15_000);
    expect(fourth).toEqual({ creators: 12, works: 22, photos: 320 });
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it('bypasses and clears cache during open transactions so rolled-back snapshots never leak', () => {
    const loader = vi
      .fn()
      .mockReturnValueOnce({ creators: 1, works: 2, photos: 3 })
      .mockReturnValueOnce({ creators: 9, works: 9, photos: 9 })
      .mockReturnValueOnce({ creators: 1, works: 2, photos: 3 });

    expect(getCachedGalleryStatistics(db!, 1, loader, 15_000)).toEqual({ creators: 1, works: 2, photos: 3 });
    expect(loader).toHaveBeenCalledTimes(1);

    db!.exec('BEGIN');
    expect(getCachedGalleryStatistics(db!, 1, loader, 15_000)).toEqual({ creators: 9, works: 9, photos: 9 });
    expect(loader).toHaveBeenCalledTimes(2);
    db!.exec('ROLLBACK');

    // Post-rollback read must not see transactional value and must reload cleanly
    expect(getCachedGalleryStatistics(db!, 1, loader, 15_000)).toEqual({ creators: 1, works: 2, photos: 3 });
    expect(loader).toHaveBeenCalledTimes(3);
  });
});

describe.sequential('galleryStatistics short cache integration and write-path invalidation', () => {
  let root: string;
  let db: typeof import('../src/db/database.js')['databaseManager'];
  let repos: typeof import('../src/db/repositories.js');
  let gallery: typeof import('../src/services/gallery-service.js')['galleryService'];
  let scanner: typeof import('../src/services/scanner-service.js')['scannerService'];
  let ManagedCreatorService: typeof import('../src/services/managed-creator-service.js')['ManagedCreatorService'];
  let WorkIdentityService: typeof import('../src/services/work-identity-service.js')['WorkIdentityService'];
  let cacheModule: typeof import('../src/services/gallery-statistics-cache.js');
  let serial = 0;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-stats-cache-int-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    for (const key of ['DATA_ROOT', 'GALLERY_ROOT', 'DB_DIR', 'THUMBNAILS_DIR', 'PREVIEWS_DIR']) {
      const dir = path.join(root, key);
      await fs.mkdir(dir, { recursive: true });
      vi.stubEnv(key, dir);
    }
    vi.resetModules();
    ({ databaseManager: db } = await import('../src/db/database.js'));
    repos = await import('../src/db/repositories.js');
    ({ galleryService: gallery } = await import('../src/services/gallery-service.js'));
    ({ scannerService: scanner } = await import('../src/services/scanner-service.js'));
    ({ ManagedCreatorService } = await import('../src/services/managed-creator-service.js'));
    ({ WorkIdentityService } = await import('../src/services/work-identity-service.js'));
    cacheModule = await import('../src/services/gallery-statistics-cache.js');
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    serial = 0;
    cacheModule.invalidateGalleryStatisticsCache();
    db.connection.exec(`
      UPDATE archive_catalog_works SET primary_local_work_id=NULL;
      DELETE FROM archive_catalog_work_decisions;
      DELETE FROM archive_catalog_local_works;
      DELETE FROM archive_catalog_works;
      DELETE FROM archive_catalog_local_creator_folders;
      DELETE FROM archive_catalog_creators;
      DELETE FROM media_trash_entries;
      DELETE FROM work_removals;
      DELETE FROM likes;
      DELETE FROM post_items;
      DELETE FROM posts;
      DELETE FROM images;
      DELETE FROM folders;
    `);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    db?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true });
  });

  function seedCanonicalWork(options: { creatorId?: number; photoCount?: number } = {}) {
    const creatorId = options.creatorId ?? 1;
    const photoCount = options.photoCount ?? 2;
    const seq = ++serial;

    const existingCreator = db.connection
      .prepare('SELECT id FROM archive_catalog_creators WHERE id=?')
      .get(creatorId);
    if (!existingCreator) {
      db.connection.prepare(`
        INSERT INTO archive_catalog_creators
          (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, preference)
        VALUES (?, ?, ?, 'test', ?, 1, 'liked')
      `).run(creatorId, `Creator ${creatorId}`, `creator ${creatorId}`, String(creatorId));
    }

    const folderPath = `creator-${creatorId}`;
    const folder = repos.folderRepository.upsert({
      slug: folderPath,
      name: `Creator ${creatorId}`,
      folderPath
    });
    const sourceFolder = repos.folderRepository.upsert({
      slug: `${folderPath}-carousels`,
      name: `Creator ${creatorId} Carousels`,
      folderPath: `${folderPath}/carousels`,
      role: 'carousel_source',
      carouselOwnerFolderId: folder.id
    });

    let localFolderRow = db.connection
      .prepare('SELECT id FROM archive_catalog_local_creator_folders WHERE gallery_folder_id=?')
      .get(folder.id) as { id: number } | undefined;
    if (!localFolderRow) {
      const localFolderId = Number(
        db.connection.prepare(`
          INSERT INTO archive_catalog_local_creator_folders
            (gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at)
          VALUES (?, ?, ?, ?, ?, ?, 'matched', '2026-01-01')
        `).run(
          folder.id,
          creatorId,
          path.join(root, 'GALLERY_ROOT'),
          folderPath,
          path.join(root, 'GALLERY_ROOT', folderPath),
          folderPath
        ).lastInsertRowid
      );
      localFolderRow = { id: localFolderId };
    }

    const workId = Number(
      db.connection.prepare(`
        INSERT INTO archive_catalog_works (creator_id, display_title)
        VALUES (?, ?)
      `).run(creatorId, `Work ${seq}`).lastInsertRowid
    );

    const sourcePath = `${folderPath}/work-${seq}`;
    const items: Array<{ imageId: number; position: number }> = [];
    for (let i = 1; i <= photoCount; i += 1) {
      const relativePath = `${sourcePath}/${i}.jpg`;
      const img = repos.imageRepository.upsert({
        folderId: sourceFolder.id,
        filename: `${i}.jpg`,
        extension: '.jpg',
        relativePath,
        absolutePath: path.join(root, 'GALLERY_ROOT', relativePath),
        fileSize: 512,
        width: 800,
        height: 1200,
        mediaType: 'image',
        mimeType: 'image/jpeg',
        durationMs: null,
        fingerprint: `stat-fp-${seq}-${i}`,
        mtimeMs: 1000,
        firstSeenAt: '2026-01-01',
        sortTimestamp: 1000,
        takenAt: 1000,
        takenAtSource: 'mtime',
        exifJson: null,
        thumbnailPath: `stat-${seq}-${i}.webp`,
        previewPath: `stat-${seq}-${i}.webp`
      });
      items.push({ imageId: img.id, position: i });
    }

    const post = repos.postRepository.upsertPostWithItems(
      {
        folderId: folder.id,
        sourcePath,
        postType: photoCount > 1 ? 'carousel' : 'single',
        sortTimestamp: 1000,
        takenAt: 1000,
        takenAtSource: 'mtime'
      },
      items
    );

    const localWorkId = Number(
      db.connection.prepare(`
        INSERT INTO archive_catalog_local_works
          (local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, match_status, scanned_at)
        VALUES (?, ?, ?, ?, ?, ?, 'matched', '2026-01-01')
      `).run(
        localFolderRow.id,
        workId,
        post.id,
        `work-${seq}`,
        path.join(root, 'GALLERY_ROOT', sourcePath),
        `work-${seq}`
      ).lastInsertRowid
    );

    db.connection
      .prepare('UPDATE archive_catalog_works SET primary_local_work_id=? WHERE id=?')
      .run(localWorkId, workId);

    cacheModule.invalidateGalleryStatisticsCache();
    return { creatorId, folder, localFolderId: localFolderRow.id, workId, localWorkId, post, items };
  }

  it('hits short cache across unrelated likes, app_settings, and external connection data_version bumps', () => {
    const seeded = seedCanonicalWork({ photoCount: 2 });
    const prepareSpy = vi.spyOn(db.connection, 'prepare');
    const countHeavyQueries = () =>
      prepareSpy.mock.calls.filter(([sql]) => sql.includes('WITH visible_posts')).length;

    // First getStatus populates cache (1 heavy query)
    expect(gallery.getStatus().galleryStatistics).toEqual({ creators: 1, works: 1, photos: 2 });
    expect(countHeavyQueries()).toBe(1);

    // Unrelated writes to likes and app_settings must NOT bust galleryStatistics cache
    repos.likeRepository.upsert(seeded.post.id);
    repos.appSettingsRepository.set('home_feed_default_mode', 'recent');
    expect(gallery.getStatus().galleryStatistics).toEqual({ creators: 1, works: 1, photos: 2 });
    expect(countHeavyQueries()).toBe(1);

    // Simulate external worker connection bumping PRAGMA data_version (like resource-catalog-worker)
    const dbPath = path.join(root, 'DB_DIR', 'gallery.sqlite');
    const externalDb = new DatabaseSync(dbPath);
    try {
      externalDb.exec('UPDATE resource_catalog_meta SET publication = publication + 1 WHERE id = 1');
    } finally {
      externalDb.close();
    }

    // Still served from short cache without re-running the 6-CTE scan
    expect(gallery.getStatus().galleryStatistics).toEqual({ creators: 1, works: 1, photos: 2 });
    expect(gallery.getStats().galleryStatistics).toEqual({ creators: 1, works: 1, photos: 2 });
    expect(countHeavyQueries()).toBe(1);
  });

  it('invalidates immediately on trash, restore, delete, creator state toggle, primary choice, and scan completion', async () => {
    const seeded = seedCanonicalWork({ photoCount: 2 });
    expect(gallery.getStatus().galleryStatistics).toEqual({ creators: 1, works: 1, photos: 2 });

    // This is a managed Post. Only the Work flow can trash it.
    expect(() => repos.postRepository.trashPost(seeded.post.id))
      .toThrowError(expect.objectContaining({ code: 'WORK_REMOVAL_REQUIRED' }));
    expect(gallery.getStatus().galleryStatistics).toEqual({ creators: 1, works: 1, photos: 2 });
    const { WorkRemovalService } = await import('../src/services/work-removal-service.js');
    const removal = new WorkRemovalService();
    for (const image of repos.postRepository.listImageRecords(seeded.post.id)) {
      await fs.mkdir(path.dirname(image.absolute_path), { recursive: true });
      await fs.writeFile(image.absolute_path, Buffer.alloc(image.file_size), { flag: 'wx' });
    }
    const trash = await removal.preview(seeded.workId, 'trash');
    expect(trash.blockers).toEqual([]);
    await removal.execute(seeded.workId, trash.previewToken);
    expect(repos.postRepository.findById(seeded.post.id)?.is_trashed).toBe(1);
    // Trashing the creator's sole Work into work_removals hides the empty ghost creator until restored.
    expect(gallery.getStatus().galleryStatistics).toEqual({ creators: 0, works: 0, photos: 0 });

    const restore = await removal.preview(seeded.workId, 'restore');
    expect(restore.blockers).toEqual([]);
    await removal.execute(seeded.workId, restore.previewToken);
    expect(repos.postRepository.findById(seeded.post.id)?.is_trashed).toBe(0);
    expect(gallery.getStatus().galleryStatistics).toEqual({ creators: 1, works: 1, photos: 2 });

    // ManagedCreatorService deactivate -> immediately drops creator & work counts to 0
    const managedCreator = new ManagedCreatorService(db.connection, path.join(root, 'GALLERY_ROOT'));
    managedCreator.setActive(seeded.creatorId, false, { confirm: true });
    expect(gallery.getStatus().galleryStatistics).toEqual({ creators: 0, works: 0, photos: 0 });
    managedCreator.setActive(seeded.creatorId, true, { confirm: true });
    expect(gallery.getStatus().galleryStatistics).toEqual({ creators: 1, works: 1, photos: 2 });

    // WorkIdentityService choosePrimary -> immediately reflects new primary copy photo count
    const secondCopy = seedCanonicalWork({ creatorId: seeded.creatorId, photoCount: 4 });
    // Repoint second copy to same workId so choosing primary changes photo count from 2 to 4
    db.connection
      .prepare('UPDATE archive_catalog_local_works SET work_id=? WHERE id=?')
      .run(seeded.workId, secondCopy.localWorkId);
    db.connection.prepare('DELETE FROM archive_catalog_works WHERE id=?').run(secondCopy.workId);
    cacheModule.invalidateGalleryStatisticsCache();
    expect(gallery.getStatus().galleryStatistics).toEqual({ creators: 1, works: 1, photos: 2 });

    const workIdentity = new WorkIdentityService(db.connection);
    workIdentity.choosePrimary(secondCopy.localWorkId, 'Prefer higher quality copy');
    expect(gallery.getStatus().galleryStatistics).toEqual({ creators: 1, works: 1, photos: 4 });

    // Soft-delete post -> immediately invalidates
    repos.postRepository.softDeletePost(secondCopy.post.id);
    expect(gallery.getStatus().galleryStatistics).toEqual({ creators: 1, works: 0, photos: 0 });

    // Scan completion invalidates even when no rows were added
    const invalidateSpy = vi.spyOn(cacheModule, 'invalidateGalleryStatisticsCache');
    await scanner.scanAll('manual');
    expect(invalidateSpy).toHaveBeenCalled();
  });
});
