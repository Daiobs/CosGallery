import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

describe.sequential('§5.1 explicit primary LocalWork visibility with legacy post_id IS NULL sibling replicas', () => {
  let root = '';
  let db: typeof import('../src/db/database.js')['databaseManager'];
  let repos: typeof import('../src/db/repositories.js');
  let gallery: typeof import('../src/services/gallery-service.js')['galleryService'];
  let getGalleryStatistics: typeof import('../src/db/gallery-statistics-repository.js')['getGalleryStatistics'];
  let invalidateGalleryStatisticsCache: typeof import('../src/services/gallery-statistics-cache.js')['invalidateGalleryStatisticsCache'];
  let config: typeof import('../src/config/env.js')['appConfig'];

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'primary-legacy-visibility-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    for (const key of ['DATA_ROOT', 'GALLERY_ROOT', 'DB_DIR', 'THUMBNAILS_DIR', 'PREVIEWS_DIR']) {
      const dir = path.join(root, key);
      await fs.mkdir(dir, { recursive: true });
      vi.stubEnv(key, dir);
    }
    vi.resetModules();
    ({ databaseManager: db } = await import('../src/db/database.js'));
    ({ appConfig: config } = await import('../src/config/env.js'));
    repos = await import('../src/db/repositories.js');
    ({ galleryService: gallery } = await import('../src/services/gallery-service.js'));
    ({ getGalleryStatistics } = await import('../src/db/gallery-statistics-repository.js'));
    ({ invalidateGalleryStatisticsCache } = await import('../src/services/gallery-statistics-cache.js'));
  });

  beforeEach(() => {
    const conn = db.connection;
    conn.exec(`
      UPDATE archive_catalog_works SET primary_local_work_id = NULL;
      DELETE FROM archive_catalog_local_works;
      DELETE FROM archive_catalog_works;
      DELETE FROM archive_catalog_local_creator_folders;
      DELETE FROM archive_catalog_creators;
      DELETE FROM post_items;
      DELETE FROM posts;
      DELETE FROM images;
      DELETE FROM folders;
      DELETE FROM storage_volumes WHERE id <> 1;
    `);
    invalidateGalleryStatisticsCache();
  });

  afterAll(async () => {
    db?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  let seq = 0;

  function seedCreatorAndFolder(options: {
    creatorId: number;
    creatorName: string;
    folderName: string;
    slug: string;
    volumeId?: number;
  }) {
    const conn = db.connection;
    const volumeId = options.volumeId ?? 1;
    conn.prepare(`
      INSERT INTO archive_catalog_creators
        (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active)
      VALUES (?, ?, ?, 'test', ?, 1)
    `).run(options.creatorId, options.creatorName, options.creatorName.toLowerCase(), `seed-${options.creatorId}`);

    const folder = repos.folderRepository.upsert({
      slug: options.slug,
      name: options.folderName,
      folderPath: options.folderName,
      volumeId
    });

    const localFolderId = Number(
      conn.prepare(`
        INSERT INTO archive_catalog_local_creator_folders
          (volume_id, gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'matched', 1, '2026-01-01T00:00:00.000Z')
      `).run(
        volumeId,
        folder.id,
        options.creatorId,
        config.galleryRoot,
        options.folderName,
        path.join(config.galleryRoot, options.folderName),
        options.folderName
      ).lastInsertRowid
    );

    return { creatorId: options.creatorId, folderId: folder.id, folderSlug: folder.slug, folderPath: options.folderName, localFolderId };
  }

  function seedPost(options: {
    folderId: number;
    sourcePath: string;
    filename: string;
    caption?: string | null;
    sortTimestamp?: number;
  }) {
    const conn = db.connection;
    const n = ++seq;
    const ts = options.sortTimestamp ?? (1_700_000_000_000 + n * 1000);
    const relImg = `${options.sourcePath.replace(/\/+$/, '')}/${options.filename}`;
    const imgRow = conn.prepare(`
      INSERT INTO images (
        folder_id, filename, extension, relative_path, absolute_path,
        file_size, width, height, media_type, mime_type,
        checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp,
        taken_at, taken_at_source, thumbnail_path, preview_path, playback_strategy
      ) VALUES (?, ?, '.jpg', ?, ?, 2048, 800, 1200, 'image', 'image/jpeg', ?, ?, '2026-01-01T00:00:00.000Z', ?, ?, 'mtime', ?, ?, 'preview')
      RETURNING id
    `).get(
      options.folderId,
      options.filename,
      relImg,
      path.join(config.galleryRoot, relImg),
      `fp-${n}`,
      ts,
      ts,
      ts,
      `thumb-${n}.webp`,
      `prev-${n}.webp`
    ) as { id: number };
    const postRow = conn.prepare(`
      INSERT INTO posts (
        folder_id, source_path, post_type, caption, sort_timestamp, taken_at, taken_at_source
      ) VALUES (?, ?, 'single', ?, ?, ?, 'mtime')
      RETURNING id
    `).get(
      options.folderId,
      options.sourcePath,
      options.caption ?? null,
      ts,
      ts
    ) as { id: number };
    conn.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, 1)').run(postRow.id, imgRow.id);
    return { postId: postRow.id, imageId: imgRow.id };
  }

  function seedWork(creatorId: number, displayTitle: string) {
    return Number(
      db.connection.prepare(`
        INSERT INTO archive_catalog_works (creator_id, display_title, title_policy)
        VALUES (?, ?, 'manual')
      `).run(creatorId, displayTitle).lastInsertRowid
    );
  }

  function seedLocalWork(options: {
    localFolderId: number;
    workId: number;
    postId: number | null;
    relativePath: string;
    folderName?: string;
    matchStatus?: 'matched' | 'unmatched' | 'ambiguous';
    isActive?: 0 | 1;
  }) {
    const folderName = options.folderName ?? options.relativePath.replace(/^[/\\]+/, '');
    return Number(
      db.connection.prepare(`
        INSERT INTO archive_catalog_local_works
          (local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at)
        VALUES (?, ?, 'manual', ?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z')
      `).run(
        options.localFolderId,
        options.workId,
        options.postId,
        options.relativePath,
        path.join(config.galleryRoot, options.relativePath),
        folderName,
        options.matchStatus ?? 'matched',
        options.isActive ?? 1
      ).lastInsertRowid
    );
  }

  function createUnifiedFixture(options: { legacyOldCopy: boolean }) {
    const owner = seedCreatorAndFolder({
      creatorId: 1,
      creatorName: 'AstraCreator',
      folderName: 'AstraCreator',
      slug: 'astra-creator'
    });
    const workId = seedWork(1, 'Moonlight Archive Set');
    const postA = seedPost({
      folderId: owner.folderId,
      sourcePath: 'AstraCreator/LegacyOldCopy',
      filename: 'old_legacy_frame_alpha.jpg',
      caption: 'LegacyOldReplicaCaption',
      sortTimestamp: 1_700_000_010_000
    });
    const postB = seedPost({
      folderId: owner.folderId,
      sourcePath: 'AstraCreator/PrimaryNewCopy',
      filename: 'new_primary_frame_beta.jpg',
      caption: 'PrimaryNewReplicaCaption',
      sortTimestamp: 1_700_000_020_000
    });
    const localA = seedLocalWork({
      localFolderId: owner.localFolderId,
      workId,
      postId: options.legacyOldCopy ? null : postA.postId,
      relativePath: 'LegacyOldCopy'
    });
    const localB = seedLocalWork({
      localFolderId: owner.localFolderId,
      workId,
      postId: postB.postId,
      relativePath: 'PrimaryNewCopy'
    });
    db.connection.prepare('UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?').run(localB, workId);
    invalidateGalleryStatisticsCache();
    return { owner, workId, postA, postB, localA, localB };
  }

  it('(a) hides legacy post_id IS NULL non-primary sibling across list/count/feed/stats/search while preserving direct links and not backfilling post_id', () => {
    const { owner, postA, postB, localA } = createUnifiedFixture({ legacyOldCopy: true });

    // 1. Default creator works list & countVisibleWorks
    const list = repos.canonicalCreatorGalleryRepository.listVisibleWorks(owner.creatorId, 1, 24);
    expect(list.map((w) => w.id)).toEqual([postB.postId]);
    expect(repos.canonicalCreatorGalleryRepository.countVisibleWorks(owner.creatorId)).toBe(1);
    expect(repos.canonicalCreatorGalleryRepository.getVisibleMediaSummary(owner.creatorId).imageCount).toBe(1);
    expect(repos.canonicalCreatorGalleryRepository.listFolderCandidates(owner.creatorId)[0]?.workCount).toBe(1);

    // 2. Home / Explore / folder summary surfaces
    expect(repos.postRepository.listFeed(1, 24).map((p) => p.id)).toEqual([postB.postId]);
    expect(repos.postRepository.countFeed()).toBe(1);
    expect(repos.postRepository.listRecentCandidates(0, 24).map((p) => p.id)).toEqual([postB.postId]);
    expect(repos.postRepository.listRandom(1, 24, 7).map((p) => p.id)).toEqual([postB.postId]);
    expect(repos.postRepository.listCosGalleryWorks(1, 24).map((p) => p.id)).toEqual([postB.postId]);
    expect(repos.postRepository.countCosGalleryWorks()).toBe(1);
    expect(repos.postRepository.countVisiblePostSummary()).toEqual({ posts: 1, carousels: 0 });
    expect(repos.folderRepository.getSummaryBySlug(owner.folderSlug)?.post_count).toBe(1);
    expect(repos.folderRepository.getAllSummaries()[0]?.post_count).toBe(1);

    // 3. Gallery statistics
    expect(getGalleryStatistics(db.connection)).toEqual({ creators: 1, works: 1, photos: 1 });

    // 4. Site-wide search (creator name, work title, and old replica's unique caption/filename)
    expect(repos.postRepository.searchVisiblePosts('AstraCreator', 1, 24).items.map((p) => p.id)).toEqual([postB.postId]);
    expect(repos.postRepository.searchVisiblePosts('Moonlight Archive', 1, 24).items.map((p) => p.id)).toEqual([postB.postId]);
    expect(repos.postRepository.searchVisiblePosts('LegacyOldReplicaCaption', 1, 24).total).toBe(0);
    expect(repos.postRepository.searchVisiblePosts('old_legacy_frame_alpha', 1, 24).total).toBe(0);

    // 5. Direct links to old non-primary Post A remain 100% readable
    expect(repos.postRepository.getPostDetail(postA.postId)?.id).toBe(postA.postId);
    expect(repos.canonicalCreatorGalleryRepository.ownsVisiblePost(owner.creatorId, postA.postId)).toBe(true);
    expect(gallery.getCanonicalCreatorWork(owner.creatorId, postA.postId)?.id).toBe(postA.postId);

    // 6. Read-only guarantee: legacy post_id was NOT auto-backfilled
    expect(
      db.connection.prepare('SELECT post_id FROM archive_catalog_local_works WHERE id = ?').get(localA)
    ).toEqual({ post_id: null });
  });

  it('(b) does NOT resurrect legacy post_id IS NULL sibling when explicit primary becomes inactive (or folder goes offline), while direct link remains readable', () => {
    const { owner, workId, postA, postB, localB } = createUnifiedFixture({ legacyOldCopy: true });

    db.connection.prepare('UPDATE archive_catalog_local_works SET is_active = 0 WHERE id = ?').run(localB);
    invalidateGalleryStatisticsCache();

    // Creator list / counts / media summary
    expect(repos.canonicalCreatorGalleryRepository.listVisibleWorks(owner.creatorId, 1, 24)).toEqual([]);
    expect(repos.canonicalCreatorGalleryRepository.countVisibleWorks(owner.creatorId)).toBe(0);
    expect(repos.canonicalCreatorGalleryRepository.getVisibleMediaSummary(owner.creatorId).imageCount).toBe(0);
    expect(gallery.getCanonicalCreator(owner.creatorId)?.unavailablePrimaryWorks).toEqual([
      expect.objectContaining({ workId, postId: postB.postId })
    ]);

    // Feed / counts
    expect(repos.postRepository.listFeed(1, 24)).toEqual([]);
    expect(repos.postRepository.countFeed()).toBe(0);
    expect(repos.postRepository.listRecentCandidates(0, 24)).toEqual([]);
    expect(repos.postRepository.listRandom(1, 24, 7)).toEqual([]);
    expect(repos.postRepository.countVisiblePostSummary()).toEqual({ posts: 0, carousels: 0 });

    // Statistics
    expect(getGalleryStatistics(db.connection)).toEqual({ creators: 1, works: 0, photos: 0 });

    // Search
    expect(repos.postRepository.searchVisiblePosts('AstraCreator', 1, 24).total).toBe(0);
    expect(repos.postRepository.searchVisiblePosts('LegacyOldReplicaCaption', 1, 24).total).toBe(0);
    expect(repos.postRepository.searchVisiblePosts('old_legacy_frame_alpha', 1, 24).total).toBe(0);

    // Direct links remain readable
    expect(repos.postRepository.getPostDetail(postA.postId)?.id).toBe(postA.postId);
    expect(gallery.getCanonicalCreatorWork(owner.creatorId, postA.postId)?.id).toBe(postA.postId);

    // Taking the creator folder offline also must NOT resurrect old legacy Post A
    db.connection.prepare('UPDATE archive_catalog_local_works SET is_active = 1 WHERE id = ?').run(localB);
    db.connection.prepare('UPDATE archive_catalog_local_creator_folders SET is_active = 0 WHERE id = ?').run(owner.localFolderId);
    invalidateGalleryStatisticsCache();

    expect(repos.postRepository.listFeed(1, 24)).toEqual([]);
    expect(repos.postRepository.countFeed()).toBe(0);
    expect(repos.postRepository.searchVisiblePosts('LegacyOldReplicaCaption', 1, 24).total).toBe(0);
    expect(getGalleryStatistics(db.connection)).toEqual({ creators: 1, works: 0, photos: 0 });
    expect(repos.postRepository.getPostDetail(postA.postId)?.id).toBe(postA.postId);
  });

  it('(c) safely does NOT misclassify ambiguous legacy post_id IS NULL replicas (colliding Posts, competing LocalWorks, conflicting folder owners, or volume mismatch)', () => {
    // Sub-case c1: Two readable Posts colliding at the same normalized path ('LegacyOldCopy' and 'LegacyOldCopy/')
    {
      const { owner, postA, postB } = createUnifiedFixture({ legacyOldCopy: true });
      const collidingPost = seedPost({
        folderId: owner.folderId,
        sourcePath: 'AstraCreator/LegacyOldCopy/',
        filename: 'colliding_trailing_slash.jpg',
        caption: 'CollidingLegacyPath'
      });
      invalidateGalleryStatisticsCache();

      // Because two readable Posts collide on the normalized path, legacy LocalWork A is ambiguous and must NOT hide either Post
      const visibleIds = repos.canonicalCreatorGalleryRepository.listVisibleWorks(owner.creatorId, 1, 24).map((w) => w.id);
      expect(visibleIds).toContain(postB.postId);
      expect(visibleIds).toContain(postA.postId);
      expect(visibleIds).toContain(collidingPost.postId);
      expect(repos.canonicalCreatorGalleryRepository.countVisibleWorks(owner.creatorId)).toBe(3);
      expect(repos.postRepository.countFeed()).toBe(3);
      // Statistics still counts ONLY the explicit primary (1 Work / 1 photo)
      expect(getGalleryStatistics(db.connection)).toEqual({ creators: 1, works: 1, photos: 1 });
    }

    // Sub-case c2: Two competing LocalWorks from different Works normalizing to the same path
    {
      db.connection.exec(`
        UPDATE archive_catalog_works SET primary_local_work_id = NULL;
        DELETE FROM archive_catalog_local_works;
        DELETE FROM archive_catalog_works;
        DELETE FROM archive_catalog_local_creator_folders;
        DELETE FROM archive_catalog_creators;
        DELETE FROM post_items;
        DELETE FROM posts;
        DELETE FROM images;
        DELETE FROM folders;
      `);
      const { owner, postA, postB } = createUnifiedFixture({ legacyOldCopy: true });
      const work2 = seedWork(owner.creatorId, 'Competing Other Work');
      // Leading slash variant bypasses UNIQUE(local_creator_folder_id, relative_path) but normalizes to the exact same source_path
      seedLocalWork({
        localFolderId: owner.localFolderId,
        workId: work2,
        postId: null,
        relativePath: '/LegacyOldCopy'
      });
      invalidateGalleryStatisticsCache();

      // Ambiguous path between Work 1 and Work 2 -> Post A is NOT hidden by Work 1's primary selection
      expect(repos.canonicalCreatorGalleryRepository.listVisibleWorks(owner.creatorId, 1, 24).map((w) => w.id).sort((a, b) => a - b))
        .toEqual([postA.postId, postB.postId].sort((a, b) => a - b));
      expect(repos.canonicalCreatorGalleryRepository.countVisibleWorks(owner.creatorId)).toBe(2);
      // And statistics must NOT misclassify Post A to Work 2 either -> only Work 1's explicit primary is counted
      expect(getGalleryStatistics(db.connection)).toEqual({ creators: 1, works: 1, photos: 1 });
    }

    // Sub-case c3: Conflicting active creator owners on the same gallery_folder_id
    {
      db.connection.exec(`
        UPDATE archive_catalog_works SET primary_local_work_id = NULL;
        DELETE FROM archive_catalog_local_works;
        DELETE FROM archive_catalog_works;
        DELETE FROM archive_catalog_local_creator_folders;
        DELETE FROM archive_catalog_creators;
        DELETE FROM post_items;
        DELETE FROM posts;
        DELETE FROM images;
        DELETE FROM folders;
      `);
      const { owner, postA, postB } = createUnifiedFixture({ legacyOldCopy: true });
      db.connection.prepare(`
        INSERT INTO archive_catalog_creators
          (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active)
        VALUES (2, 'CompetingCreator', 'competingcreator', 'test', 'seed-2', 1)
      `).run();
      db.connection.exec('DROP INDEX idx_catalog_folder_gallery_active');
      try {
        db.connection.prepare(`
          INSERT INTO archive_catalog_local_creator_folders
            (volume_id, gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at)
          VALUES (1, ?, 2, ?, 'AstraCreatorAmbiguous', ?, 'AstraCreatorAmbiguous', 'matched', 1, '2026-01-01T00:00:00.000Z')
        `).run(owner.folderId, config.galleryRoot, path.join(config.galleryRoot, 'AstraCreatorAmbiguous'));
        invalidateGalleryStatisticsCache();

        // Ambiguous folder owner -> legacy Post A must NOT be hidden in global feed/search
        expect(repos.postRepository.listFeed(1, 24).map((p) => p.id).sort((a, b) => a - b))
          .toEqual([postA.postId, postB.postId].sort((a, b) => a - b));
        expect(repos.postRepository.countFeed()).toBe(2);
        expect(repos.postRepository.searchVisiblePosts('LegacyOldReplicaCaption', 1, 24).items.map((p) => p.id))
          .toEqual([postA.postId]);
      } finally {
        db.connection.prepare('DELETE FROM archive_catalog_local_creator_folders WHERE creator_id = 2').run();
        db.connection.exec(
          'CREATE UNIQUE INDEX idx_catalog_folder_gallery_active ON archive_catalog_local_creator_folders(gallery_folder_id) WHERE is_active=1 AND gallery_folder_id IS NOT NULL'
        );
      }
    }

    // Sub-case c4: Explicit post_id on another Work takes precedence over stale legacy post_id IS NULL row
    {
      db.connection.exec(`
        UPDATE archive_catalog_works SET primary_local_work_id = NULL;
        DELETE FROM archive_catalog_local_works;
        DELETE FROM archive_catalog_works;
        DELETE FROM archive_catalog_local_creator_folders;
        DELETE FROM archive_catalog_creators;
        DELETE FROM post_items;
        DELETE FROM posts;
        DELETE FROM images;
        DELETE FROM folders;
      `);
      const { owner, postA, postB } = createUnifiedFixture({ legacyOldCopy: true });
      const work2 = seedWork(owner.creatorId, 'Explicitly Linked Other Work');
      // Another LocalWork explicitly owns Post A via post_id; stale legacy row must NOT hide it
      seedLocalWork({
        localFolderId: owner.localFolderId,
        workId: work2,
        postId: postA.postId,
        relativePath: 'ExplicitOtherCopy'
      });
      invalidateGalleryStatisticsCache();

      expect(repos.canonicalCreatorGalleryRepository.listVisibleWorks(owner.creatorId, 1, 24).map((w) => w.id).sort((a, b) => a - b))
        .toEqual([postA.postId, postB.postId].sort((a, b) => a - b));
      expect(repos.canonicalCreatorGalleryRepository.countVisibleWorks(owner.creatorId)).toBe(2);
      expect(getGalleryStatistics(db.connection)).toEqual({ creators: 1, works: 2, photos: 2 });
    }

    // Sub-case c5: Volume mismatch between gallery folder and local_creator_folder
    {
      db.connection.exec(`
        UPDATE archive_catalog_works SET primary_local_work_id = NULL;
        DELETE FROM archive_catalog_local_works;
        DELETE FROM archive_catalog_works;
        DELETE FROM archive_catalog_local_creator_folders;
        DELETE FROM archive_catalog_creators;
        DELETE FROM post_items;
        DELETE FROM posts;
        DELETE FROM images;
        DELETE FROM folders;
        DELETE FROM storage_volumes WHERE id <> 1;
      `);
      db.connection.prepare(`
        INSERT INTO storage_volumes
          (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, is_default_ingest_target, access_mode, sort_order)
        VALUES (2, 'vol-2-uuid', 'secondary-vol', 'Secondary Volume', 'local', '/vol2', '/vol2', 0, 1, 1, 0, 'read_write', 1)
      `).run();
      const { owner, postA, postB } = createUnifiedFixture({ legacyOldCopy: true });
      // Move gallery folder to volume 2 while local_creator_folder remains on volume 1
      db.connection.prepare('UPDATE folders SET volume_id = 2 WHERE id = ?').run(owner.folderId);
      invalidateGalleryStatisticsCache();

      // Volume mismatch -> legacy LocalWork A on volume 1 must NOT hide Post A on volume 2
      expect(repos.postRepository.listFeed(1, 24).map((p) => p.id).sort((a, b) => a - b))
        .toEqual([postA.postId, postB.postId].sort((a, b) => a - b));
      expect(repos.postRepository.countFeed()).toBe(2);
      expect(repos.postRepository.searchVisiblePosts('LegacyOldReplicaCaption', 1, 24).items.map((p) => p.id))
        .toEqual([postA.postId]);
    }
  });

  it('(d) keeps standalone unlinked Posts and independent non-primary Works visible normally in list, stats, feed, and search', () => {
    const { owner, postB } = createUnifiedFixture({ legacyOldCopy: true });

    // d1. Standalone Post with NO LocalWork at all
    const standalonePost = seedPost({
      folderId: owner.folderId,
      sourcePath: 'AstraCreator/StandaloneUnlinkedSet',
      filename: 'standalone_frame.jpg',
      caption: 'StandaloneUnlinkedCaption',
      sortTimestamp: 1_700_000_030_000
    });

    // d2. Separate Work with primary_local_work_id IS NULL and a single legacy post_id IS NULL copy
    const work2 = seedWork(owner.creatorId, 'Independent Legacy Work');
    const independentLegacyPost = seedPost({
      folderId: owner.folderId,
      sourcePath: 'AstraCreator/IndependentLegacySet',
      filename: 'independent_legacy_frame.jpg',
      caption: 'IndependentLegacyCaption',
      sortTimestamp: 1_700_000_040_000
    });
    seedLocalWork({
      localFolderId: owner.localFolderId,
      workId: work2,
      postId: null,
      relativePath: 'IndependentLegacySet'
    });
    invalidateGalleryStatisticsCache();

    // Default creator list & countVisibleWorks show primary PostB + standalonePost + independentLegacyPost (NOT hidden old sibling PostA)
    const expectedIds = [independentLegacyPost.postId, standalonePost.postId, postB.postId];
    expect(repos.canonicalCreatorGalleryRepository.listVisibleWorks(owner.creatorId, 1, 24).map((w) => w.id))
      .toEqual(expectedIds);
    expect(repos.canonicalCreatorGalleryRepository.countVisibleWorks(owner.creatorId)).toBe(3);

    // Feed shows all 3
    expect(repos.postRepository.listFeed(1, 24).map((p) => p.id)).toEqual(expectedIds);
    expect(repos.postRepository.countFeed()).toBe(3);

    // Gallery statistics counts both Works (Work 1 primary + Work 2 sole legacy copy) = 2 works / 2 photos
    expect(getGalleryStatistics(db.connection)).toEqual({ creators: 1, works: 2, photos: 2 });

    // Search finds both standalonePost and independentLegacyPost, plus primary postB, and NOT hidden old sibling PostA
    expect(repos.postRepository.searchVisiblePosts('StandaloneUnlinkedCaption', 1, 24).items.map((p) => p.id))
      .toEqual([standalonePost.postId]);
    expect(repos.postRepository.searchVisiblePosts('Independent Legacy Work', 1, 24).items.map((p) => p.id))
      .toEqual([independentLegacyPost.postId]);
    expect(repos.postRepository.searchVisiblePosts('AstraCreator', 1, 24).items.map((p) => p.id).sort((a, b) => a - b))
      .toEqual([...expectedIds].sort((a, b) => a - b));
  });

  it('(e) control: both replicas with explicit post_id behave identically to (a) and (b)', () => {
    const { owner, postA, postB, localB } = createUnifiedFixture({ legacyOldCopy: false });

    // Active primary
    expect(repos.canonicalCreatorGalleryRepository.listVisibleWorks(owner.creatorId, 1, 24).map((w) => w.id))
      .toEqual([postB.postId]);
    expect(repos.canonicalCreatorGalleryRepository.countVisibleWorks(owner.creatorId)).toBe(1);
    expect(getGalleryStatistics(db.connection)).toEqual({ creators: 1, works: 1, photos: 1 });
    expect(repos.postRepository.countFeed()).toBe(1);
    expect(repos.postRepository.searchVisiblePosts('AstraCreator', 1, 24).items.map((p) => p.id))
      .toEqual([postB.postId]);
    expect(repos.postRepository.searchVisiblePosts('LegacyOldReplicaCaption', 1, 24).total).toBe(0);
    expect(repos.postRepository.getPostDetail(postA.postId)?.id).toBe(postA.postId);
    expect(gallery.getCanonicalCreatorWork(owner.creatorId, postA.postId)?.id).toBe(postA.postId);

    // Inactive primary
    db.connection.prepare('UPDATE archive_catalog_local_works SET is_active = 0 WHERE id = ?').run(localB);
    invalidateGalleryStatisticsCache();

    expect(repos.canonicalCreatorGalleryRepository.listVisibleWorks(owner.creatorId, 1, 24)).toEqual([]);
    expect(repos.canonicalCreatorGalleryRepository.countVisibleWorks(owner.creatorId)).toBe(0);
    expect(getGalleryStatistics(db.connection)).toEqual({ creators: 1, works: 0, photos: 0 });
    expect(repos.postRepository.countFeed()).toBe(0);
    expect(repos.postRepository.searchVisiblePosts('AstraCreator', 1, 24).total).toBe(0);
    expect(repos.postRepository.getPostDetail(postA.postId)?.id).toBe(postA.postId);
  });

  it('(f) EXPLAIN QUERY PLAN confirms index-backed lookups and zero full table scans on archive_catalog_local_works or posts', async () => {
    const {
      buildDefaultWorkCopySql,
      buildExcludedLegacyPrimaryCopyPostIdsSql,
      buildUniqueLegacyPostIdSubquerySql
    } = await import('../src/db/work-visibility-predicate.js');
    const { owner } = createUnifiedFixture({ legacyOldCopy: true });
    // Seed realistic multi-creator and multi-work cardinality so SQLite's ANALYZE planner
    // exercises index seeks rather than 1-row table-scan shortcuts.
    for (let c = 2; c <= 16; c += 1) {
      const other = seedCreatorAndFolder({
        creatorId: c,
        creatorName: `BulkCreator_${c}`,
        folderName: `BulkCreator_${c}`,
        slug: `bulk-creator-${c}`
      });
      for (let j = 1; j <= 3; j += 1) {
        const p = seedPost({
          folderId: other.folderId,
          sourcePath: `BulkCreator_${c}/Set_${j}`,
          filename: `c${c}_${j}.jpg`,
          caption: `Bulk_${c}_${j}`
        });
        const w = seedWork(other.creatorId, `Bulk Creator ${c} Work ${j}`);
        seedLocalWork({
          localFolderId: other.localFolderId,
          workId: w,
          postId: j % 2 === 0 ? null : p.postId,
          relativePath: `Set_${j}`
        });
      }
    }
    for (let i = 1; i <= 40; i += 1) {
      const p = seedPost({
        folderId: owner.folderId,
        sourcePath: `AstraCreator/BulkWork_${i}`,
        filename: `bulk_${i}.jpg`,
        caption: `BulkWork_${i}`
      });
      const w = seedWork(owner.creatorId, `Bulk Work ${i}`);
      seedLocalWork({
        localFolderId: owner.localFolderId,
        workId: w,
        postId: i % 2 === 0 ? null : p.postId,
        relativePath: `BulkWork_${i}`
      });
    }
    db.connection.exec('ANALYZE');

    const explainDetails = (sql: string, ...params: unknown[]): string => {
      const rows = db.connection.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
      return rows.map((r) => r.detail).join('\n');
    };

    // 1. countVisibleWorks
    const prepareSpy = vi.spyOn(db.connection, 'prepare');
    try {
      repos.canonicalCreatorGalleryRepository.countVisibleWorks(owner.creatorId);
      const countSql = prepareSpy.mock.calls.find(([sql]) => String(sql).includes('SELECT COUNT(DISTINCT posts.id)'))![0];
      prepareSpy.mockClear();

      repos.canonicalCreatorGalleryRepository.listVisibleWorks(owner.creatorId, 1, 24);
      const listSql = prepareSpy.mock.calls.find(([sql]) => String(sql).includes('WITH creator_confirmed_sort'))![0];
      prepareSpy.mockClear();

      invalidateGalleryStatisticsCache();
      getGalleryStatistics(db.connection);
      const statsSql = prepareSpy.mock.calls.find(([sql]) => String(sql).includes('WITH visible_posts'))![0];
      prepareSpy.mockClear();

      repos.postRepository.searchVisiblePosts('AstraCreator', 1, 24);
      const searchPhase2Sql = prepareSpy.mock.calls.find(([sql]) =>
        String(sql).includes('WHERE posts.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))') &&
        String(sql).includes('presentation_gallery_folder')
      )![0];
      prepareSpy.mockRestore();

      const countPlan = explainDetails(countSql, owner.creatorId);
      expect(countPlan).toMatch(/SEARCH presentation_copy USING INDEX idx_archive_local_work_post/);
      expect(countPlan).toMatch(/SEARCH presentation_folder USING INDEX idx_catalog_folder_gallery/);
      expect(countPlan).toMatch(/SEARCH presentation_copy USING INDEX sqlite_autoindex_archive_catalog_local_works_1/);
      expect(countPlan).not.toMatch(/\bSCAN (?:archive_catalog_local_works|presentation_copy|competing_copy|explicit_copy)\b/);
      expect(countPlan).not.toMatch(/\bSCAN (?:posts|competing_post)\b/);

      const listPlan = explainDetails(listSql, owner.creatorId, owner.creatorId, 24, 0);
      expect(listPlan).toMatch(/SEARCH presentation_copy USING INDEX sqlite_autoindex_archive_catalog_local_works_1/);
      expect(listPlan).not.toMatch(/\bSCAN (?:archive_catalog_local_works|presentation_copy|competing_copy|explicit_copy)\b/);
      expect(listPlan).not.toMatch(/\bSCAN (?:posts|competing_post)\b/);

      const statsPlan = explainDetails(statsSql);
      expect(statsPlan).toMatch(/SEARCH media USING INTEGER PRIMARY KEY/);
      expect(statsPlan).toMatch(/SEARCH presentation_copy USING INDEX sqlite_autoindex_archive_catalog_local_works_1/);
      expect(statsPlan).not.toMatch(/\bSCAN (?:archive_catalog_local_works|presentation_copy|competing_copy|explicit_copy|media)\b/);
      expect(statsPlan).not.toMatch(/\bSCAN (?:posts|legacy|competing_post)\b/);

      const searchPlan = explainDetails(searchPhase2Sql, JSON.stringify([1, 2]));
      expect(searchPlan).toMatch(/SEARCH presentation_copy USING INDEX sqlite_autoindex_archive_catalog_local_works_1/);
      expect(searchPlan).not.toMatch(/\bSCAN (?:archive_catalog_local_works|presentation_copy|competing_copy|explicit_copy)\b/);
      expect(searchPlan).not.toMatch(/\bSCAN (?:posts|competing_post)\b/);

      // 2. Legacy excluded feed post IDs query
      const excludedLegacyPlan = explainDetails(buildExcludedLegacyPrimaryCopyPostIdsSql());
      expect(excludedLegacyPlan).toMatch(/SEARCH presentation_copy USING INDEX idx_archive_catalog_local_works_work/);
      expect(excludedLegacyPlan).toMatch(/SEARCH legacy_post USING INDEX sqlite_autoindex_posts_1/);
      expect(excludedLegacyPlan).not.toMatch(/\bSCAN (?:archive_catalog_local_works|presentation_copy|competing_copy|explicit_copy)\b/);
      expect(excludedLegacyPlan).not.toMatch(/\bSCAN (?:posts|legacy_post|competing_post)\b/);

      // 3. Direct unit check of exported SQL builders
      expect(buildDefaultWorkCopySql('posts')).toContain('presentation_gallery_folder');
      expect(buildUniqueLegacyPostIdSubquerySql('copy', 'local', 'work')).toContain('COUNT(*) = 1');
    } finally {
      prepareSpy.mockRestore();
    }
  });

  it('(g) cross-folder and cross-volume legacy non-primary replica is also excluded consistently across all surfaces', () => {
    db.connection.prepare(`
      INSERT INTO storage_volumes
        (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, is_default_ingest_target, access_mode, sort_order)
      VALUES (2, 'vol-2-cross', 'vol-2-cross', 'Vol 2 Cross', 'local', '/vol2-cross', '/vol2-cross', 0, 1, 1, 0, 'read_write', 1)
    `).run();
    const folder1 = seedCreatorAndFolder({
      creatorId: 1,
      creatorName: 'CrossVolCreator',
      folderName: 'CrossVolCreator_V1',
      slug: 'cross-vol-v1',
      volumeId: 1
    });
    const folder2Rec = repos.folderRepository.upsert({
      slug: 'cross-vol-v2',
      name: 'CrossVolCreator_V2',
      folderPath: 'CrossVolCreator_V2',
      volumeId: 2
    });
    const localFolder2 = Number(
      db.connection.prepare(`
        INSERT INTO archive_catalog_local_creator_folders
          (volume_id, gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at)
        VALUES (2, ?, 1, '/vol2-cross', 'CrossVolCreator_V2', '/vol2-cross/CrossVolCreator_V2', 'CrossVolCreator_V2', 'matched', 1, '2026-01-01T00:00:00.000Z')
      `).run(folder2Rec.id).lastInsertRowid
    );

    const workId = seedWork(1, 'Cross Volume Work');
    const postOld = seedPost({
      folderId: folder1.folderId,
      sourcePath: 'CrossVolCreator_V1/LegacyCopy',
      filename: 'old_v1.jpg',
      caption: 'CrossVolOldLegacy'
    });
    const postPrimary = seedPost({
      folderId: folder2Rec.id,
      sourcePath: 'CrossVolCreator_V2/PrimaryCopy',
      filename: 'new_v2.jpg',
      caption: 'CrossVolNewPrimary'
    });
    seedLocalWork({ localFolderId: folder1.localFolderId, workId, postId: null, relativePath: 'LegacyCopy' });
    const primaryLocalId = seedLocalWork({
      localFolderId: localFolder2,
      workId,
      postId: postPrimary.postId,
      relativePath: 'PrimaryCopy'
    });
    db.connection.prepare('UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?').run(primaryLocalId, workId);
    invalidateGalleryStatisticsCache();

    expect(repos.canonicalCreatorGalleryRepository.listVisibleWorks(1, 1, 24).map((w) => w.id)).toEqual([postPrimary.postId]);
    expect(repos.canonicalCreatorGalleryRepository.countVisibleWorks(1)).toBe(1);
    expect(getGalleryStatistics(db.connection)).toEqual({ creators: 1, works: 1, photos: 1 });
    expect(repos.postRepository.searchVisiblePosts('CrossVolOldLegacy', 1, 24).total).toBe(0);
    expect(repos.postRepository.getPostDetail(postOld.postId)?.id).toBe(postOld.postId);

    // Deactivating primary on Vol 2 must NOT resurrect legacy replica on Vol 1
    db.connection.prepare('UPDATE archive_catalog_local_works SET is_active = 0 WHERE id = ?').run(primaryLocalId);
    invalidateGalleryStatisticsCache();
    expect(repos.canonicalCreatorGalleryRepository.countVisibleWorks(1)).toBe(0);
    expect(getGalleryStatistics(db.connection)).toEqual({ creators: 1, works: 0, photos: 0 });
    expect(repos.postRepository.countFeed()).toBe(0);
  });

  it('(h) degrades safely on minimal :memory: SQLite DBs without archive_catalog_* tables or volume_id columns', async () => {
    const { buildDefaultWorkCopySqlForDb, canUseLegacyWorkVisibilitySql } = await import(
      '../src/db/work-visibility-predicate.js'
    );

    // Minimal DB without archive_catalog_* tables
    const bareDb = new DatabaseSync(':memory:');
    try {
      bareDb.exec(`
        CREATE TABLE folders (id INTEGER PRIMARY KEY, role TEXT NOT NULL DEFAULT 'normal');
        CREATE TABLE posts (id INTEGER PRIMARY KEY, folder_id INTEGER NOT NULL, source_path TEXT NOT NULL, is_deleted INTEGER DEFAULT 0, is_trashed INTEGER DEFAULT 0);
        INSERT INTO folders (id, role) VALUES (1, 'normal');
        INSERT INTO posts (id, folder_id, source_path) VALUES (10, 1, 'Creator/Set1');
      `);
      expect(canUseLegacyWorkVisibilitySql(bareDb)).toEqual({ hasCatalogTables: false, hasVolumeId: false });
      const whereSql = buildDefaultWorkCopySqlForDb(bareDb, 'posts');
      expect(whereSql).toBe('1 = 1');
      const count = bareDb.prepare(`SELECT COUNT(*) AS n FROM posts WHERE ${whereSql}`).get() as { n: number };
      expect(count.n).toBe(1);
    } finally {
      bareDb.close();
    }

    // Minimal DB with archive_catalog_* tables but without volume_id columns
    const preVolumeDb = new DatabaseSync(':memory:');
    try {
      preVolumeDb.exec(`
        CREATE TABLE folders (id INTEGER PRIMARY KEY, role TEXT NOT NULL DEFAULT 'normal');
        CREATE TABLE posts (id INTEGER PRIMARY KEY, folder_id INTEGER NOT NULL, source_path TEXT NOT NULL UNIQUE, is_deleted INTEGER DEFAULT 0, is_trashed INTEGER DEFAULT 0);
        CREATE TABLE archive_catalog_works (id INTEGER PRIMARY KEY, creator_id INTEGER NOT NULL, primary_local_work_id INTEGER NULL);
        CREATE TABLE archive_catalog_local_creator_folders (id INTEGER PRIMARY KEY, gallery_folder_id INTEGER NULL, creator_id INTEGER NULL, relative_path TEXT NOT NULL, match_status TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1);
        CREATE TABLE archive_catalog_local_works (id INTEGER PRIMARY KEY, local_creator_folder_id INTEGER NOT NULL, work_id INTEGER NULL, post_id INTEGER NULL, relative_path TEXT NOT NULL, match_status TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1);
        INSERT INTO folders VALUES (1, 'normal');
        INSERT INTO posts VALUES (10, 1, 'Creator/OldCopy', 0, 0), (11, 1, 'Creator/NewCopy', 0, 0);
        INSERT INTO archive_catalog_local_creator_folders VALUES (1, 1, 1, 'Creator', 'matched', 1);
        INSERT INTO archive_catalog_works VALUES (1, 1, 2);
        INSERT INTO archive_catalog_local_works VALUES (1, 1, 1, NULL, 'OldCopy', 'matched', 1), (2, 1, 1, 11, 'NewCopy', 'matched', 1);
      `);
      expect(canUseLegacyWorkVisibilitySql(preVolumeDb)).toEqual({ hasCatalogTables: true, hasVolumeId: false });
      const whereSql = buildDefaultWorkCopySqlForDb(preVolumeDb, 'posts');
      expect(whereSql).not.toContain('volume_id');
      const visibleIds = (
        preVolumeDb.prepare(`SELECT id FROM posts WHERE ${whereSql} ORDER BY id`).all() as Array<{ id: number }>
      ).map((r) => r.id);
      expect(visibleIds).toEqual([11]);
    } finally {
      preVolumeDb.close();
    }
  });

  it('(i) [PR52-P2-4] aligns media-search Work display_title matching (findWorkDisplayTitlePostIds & loadLinkedWorkTitlesForPosts) with work-visibility-predicate.ts for slash variants, competing posts, volume mismatches, and explicit post_id precedence', () => {
    const owner = seedCreatorAndFolder({
      creatorId: 1,
      creatorName: 'SearchAlignCreator',
      folderName: 'SearchAlignCreator',
      slug: 'search-align-creator'
    });

    // 1. Slash variant: copy.relative_path has leading/trailing slashes and post has trailing slash
    const wSlash = seedWork(1, 'UniqueSlashTokenTitle');
    const postSlash = seedPost({
      folderId: owner.folderId,
      sourcePath: 'SearchAlignCreator/SlashSet/',
      filename: 'slash_01.jpg'
    });
    seedLocalWork({
      localFolderId: owner.localFolderId,
      workId: wSlash,
      postId: null,
      relativePath: '/SlashSet/'
    });

    // 2. Competing readable posts at same normalized path ('AmbigSet' and 'AmbigSet/') -> MUST NOT match display_title
    const wAmbig = seedWork(1, 'AmbiguousPostCollisionTitle');
    seedPost({
      folderId: owner.folderId,
      sourcePath: 'SearchAlignCreator/AmbigSet',
      filename: 'ambig_a.jpg'
    });
    seedPost({
      folderId: owner.folderId,
      sourcePath: 'SearchAlignCreator/AmbigSet/',
      filename: 'ambig_b.jpg'
    });
    seedLocalWork({
      localFolderId: owner.localFolderId,
      workId: wAmbig,
      postId: null,
      relativePath: 'AmbigSet'
    });

    // 3. Explicit post_id precedence: Post is explicitly linked to an inactive/other LocalWork ->
    // a post_id IS NULL copy at the same path MUST NOT attach its Work title to that Post
    const wExplicitOther = seedWork(1, 'OtherInactiveBoundTitle');
    const wBlockedFallback = seedWork(1, 'BlockedFallbackTitleToken');
    const postExplicitlyBound = seedPost({
      folderId: owner.folderId,
      sourcePath: 'SearchAlignCreator/BoundSet',
      filename: 'bound_01.jpg'
    });
    seedLocalWork({
      localFolderId: owner.localFolderId,
      workId: wExplicitOther,
      postId: postExplicitlyBound.postId,
      relativePath: 'BoundSet_old',
      isActive: 0
    });
    seedLocalWork({
      localFolderId: owner.localFolderId,
      workId: wBlockedFallback,
      postId: null,
      relativePath: 'BoundSet',
      isActive: 1
    });

    // 4. Volume mismatch: local_creator_folder has volume_id=2 while gallery_folder has volume_id=1 -> MUST NOT match
    db.connection.prepare(`
      INSERT INTO storage_volumes (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, access_mode, sort_order)
      VALUES (2, 'vol-search-2', 'vol2', 'Vol 2', 'local', 'D:/vol2', 'd:/vol2', 0, 1, 1, 'read_write', 2)
    `).run();
    const ownerVolMismatch = seedCreatorAndFolder({
      creatorId: 2,
      creatorName: 'VolMismatchCreator',
      folderName: 'VolMismatchCreator',
      slug: 'vol-mismatch-creator',
      volumeId: 1
    });
    db.connection.prepare('UPDATE archive_catalog_local_creator_folders SET volume_id = 2 WHERE id = ?').run(ownerVolMismatch.localFolderId);
    const wWrongVol = seedWork(2, 'WrongVolumeLegacyTitleToken');
    seedPost({
      folderId: ownerVolMismatch.folderId,
      sourcePath: 'VolMismatchCreator/WrongVolSet',
      filename: 'wv_01.jpg'
    });
    seedLocalWork({
      localFolderId: ownerVolMismatch.localFolderId,
      workId: wWrongVol,
      postId: null,
      relativePath: 'WrongVolSet'
    });

    // Assert exact parity with work-visibility-predicate.ts across all 4 cases:
    expect(repos.postRepository.searchVisiblePosts('UniqueSlashTokenTitle', 1, 24).items.map((p) => p.id)).toEqual([postSlash.postId]);
    expect(repos.postRepository.searchVisiblePosts('AmbiguousPostCollisionTitle', 1, 24).total).toBe(0);
    expect(repos.postRepository.searchVisiblePosts('BlockedFallbackTitleToken', 1, 24).total).toBe(0);
    expect(repos.postRepository.searchVisiblePosts('WrongVolumeLegacyTitleToken', 1, 24).total).toBe(0);
  });
});
