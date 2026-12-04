import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

const tempRoots: string[] = [];

async function setupIsolatedDb() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-perf-search-'));
  tempRoots.push(root);
  const dbDir = path.join(root, 'db');
  const galleryDir = path.join(root, 'gallery');
  await fs.mkdir(dbDir, { recursive: true });
  await fs.mkdir(galleryDir, { recursive: true });

  vi.resetModules();
  process.env.NODE_ENV = 'test';
  process.env.DATA_ROOT = root;
  process.env.DB_DIR = dbDir;
  process.env.GALLERY_ROOT = galleryDir;
  process.env.THUMBNAILS_DIR = path.join(root, 'thumbnails');
  process.env.PREVIEWS_DIR = path.join(root, 'previews');
  process.env.BACKUP_ROOT = path.join(root, 'backup');
  process.env.COSGALLERY_TEST_ISOLATED_ROOT = root;

  const { databaseManager } = await import('../src/db/database.js');
  const { folderRepository, imageRepository, postRepository } = await import('../src/db/repositories.js');
  const { galleryService } = await import('../src/services/gallery-service.js');
  const { storageService } = await import('../src/services/storage-service.js');
  storageService.refreshAvailability();

  return { root, dbDir, galleryDir, databaseManager, folderRepository, imageRepository, postRepository, galleryService };
}

afterEach(async () => {
  try {
    const { databaseManager } = await import('../src/db/database.js');
    databaseManager.close();
  } catch {
    // ignore
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('migration 000033 search dictionaries, triggers, and hot-path indexes', () => {
  it('synchronizes search_filename_dict/fts and image_search_exif across insert, update, malformed JSON, and delete', async () => {
    const { databaseManager, folderRepository, imageRepository, postRepository, galleryService } = await setupIsolatedDb();
    const db = databaseManager.connection;

    const folder = folderRepository.upsert({
      slug: 'synth-studio',
      name: 'Synthetic Studio',
      folderPath: 'synth-studio'
    });

    const img = imageRepository.upsert({
      folderId: folder.id,
      filename: 'AlphaFrame_001.jpg',
      extension: '.jpg',
      relativePath: 'synth-studio/AlphaFrame_001.jpg',
      absolutePath: '/synthetic/synth-studio/AlphaFrame_001.jpg',
      fileSize: 4096,
      width: 1200,
      height: 1600,
      mediaType: 'image',
      mimeType: 'image/jpeg',
      durationMs: null,
      isAnimated: false,
      fingerprint: 'fp-1',
      mtimeMs: 1_700_000_000_000,
      firstSeenAt: 1_700_000_000_000,
      sortTimestamp: 1_700_000_000_000,
      takenAt: 1_700_000_000_000,
      takenAtSource: 'exif',
      exifJson: JSON.stringify({
        cameraMake: 'Leica',
        cameraModel: 'Q3',
        lensModel: 'Summilux 28mm'
      }),
      thumbnailPath: 'thumb/1.webp',
      previewPath: 'prev/1.webp'
    });

    const post = postRepository.findByImageId(img.id)!;
    expect(post).toBeDefined();

    // 3+ char FTS5 trigram filename match, 2-char dictionary match, and EXIF match
    expect(galleryService.searchMedia('alphaframe', 1, 20).items.map((x) => x.id)).toEqual([post.id]);
    expect(galleryService.searchMedia('q3', 1, 20).items.map((x) => x.id)).toEqual([post.id]);
    expect(galleryService.searchMedia('summilux', 1, 20).items.map((x) => x.id)).toEqual([post.id]);
    expect(galleryService.searchMedia('leica alphaframe', 1, 20).items.map((x) => x.id)).toEqual([post.id]);

    // Update filename, source_path & EXIF and verify triggers stay synchronized
    db.prepare('UPDATE images SET filename = ?, relative_path = ?, exif_json = ? WHERE id = ?').run(
      'BetaScene_999.jpg',
      'synth-studio/BetaScene_999.jpg',
      JSON.stringify({ cameraMake: 'Hasselblad', cameraModel: 'X2D' }),
      img.id
    );
    db.prepare('UPDATE posts SET source_path = ? WHERE id = ?').run('synth-studio/BetaScene_999.jpg', post.id);
    expect(galleryService.searchMedia('alphaframe', 1, 20).total).toBe(0);
    expect(galleryService.searchMedia('betascene', 1, 20).items.map((x) => x.id)).toEqual([post.id]);
    expect(galleryService.searchMedia('leica', 1, 20).total).toBe(0);
    expect(galleryService.searchMedia('hasselblad', 1, 20).items.map((x) => x.id)).toEqual([post.id]);

    // Malformed EXIF JSON must not crash trigger and clears previous EXIF match
    db.prepare('UPDATE images SET exif_json = ? WHERE id = ?').run('{invalid-json', img.id);
    expect(galleryService.searchMedia('hasselblad', 1, 20).total).toBe(0);

    // Deleting image cleans image_search_exif row
    db.prepare('DELETE FROM images WHERE id = ?').run(img.id);
    const remainingExif = db.prepare('SELECT COUNT(*) AS n FROM image_search_exif WHERE image_id = ?').get(img.id) as { n: number };
    expect(remainingExif.n).toBe(0);
  });

  it('uses new expression, partial, and FTS5 indexes in SQLite query plans', async () => {
    const { databaseManager } = await setupIsolatedDb();
    const db = databaseManager.connection;

    const feedPlan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id FROM posts
         WHERE is_deleted = 0 AND is_trashed = 0
         ORDER BY COALESCE(taken_at, sort_timestamp) DESC, sort_timestamp DESC, id DESC
         LIMIT 24`
      )
      .all() as Array<{ detail: string }>;
    const feedPlanText = feedPlan.map((r) => r.detail).join('\n');
    expect(feedPlanText).toContain('idx_posts_visible_effective_time');
    expect(feedPlanText).not.toContain('TEMP B-TREE');

    const removalPlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT 1 FROM work_removal_paths WHERE relative_path = ?')
      .all('creator/work') as Array<{ detail: string }>;
    expect(removalPlan.map((r) => r.detail).join('\n')).toContain('idx_work_removal_paths_relative_path');

    const trashPlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT 1 FROM media_trash_entries WHERE active = 1 AND post_id = ?')
      .all(1) as Array<{ detail: string }>;
    expect(trashPlan.map((r) => r.detail).join('\n')).toContain('idx_media_trash_entries_active_post');

    const ftsPlan = db
      .prepare("EXPLAIN QUERY PLAN SELECT rowid FROM search_filename_fts WHERE search_filename_fts MATCH '\"test\"'")
      .all() as Array<{ detail: string }>;
    expect(ftsPlan.map((r) => r.detail).join('\n')).toContain('search_filename_fts VIRTUAL TABLE');

    // Pruned redundant indexes must no longer exist
    const pruned = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
          'idx_images_folder_id', 'idx_images_is_deleted', 'idx_images_visibility_flags',
          'idx_images_taken_at_source', 'idx_images_folder_sort', 'idx_images_folder_media_sort',
          'idx_images_media_type', 'idx_images_sort_timestamp', 'idx_images_taken_at'
        )`
      )
      .all();
    expect(pruned).toEqual([]);
  });

  it('supports reversible migrate:down and clean re-apply of migration 000033', async () => {
    const { databaseManager } = await setupIsolatedDb();
    const db = databaseManager.connection;
    const sqlPath = path.resolve(process.cwd(), 'db/migrations/000033_performance_indexes_and_search.sql');
    const fullSql = await fs.readFile(sqlPath, 'utf8');
    const [upPart, downPart] = fullSql.split(/--\s*migrate:down/i);
    const upSql = upPart!.replace(/--\s*migrate:up/i, '').trim();
    const downSql = downPart!.trim();

    db.exec(downSql);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'search_filename_fts'").get()
    ).toBeUndefined();
    db.exec(upSql);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'search_filename_fts'").get()
    ).toBeDefined();
    expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  });

  it('streams broad-token and multi-token searches with exact rank parity and zero dynamic NOT IN SQL churn', async () => {
    const { databaseManager, folderRepository, imageRepository, postRepository, galleryService } = await setupIsolatedDb();
    const db = databaseManager.connection;

    const folder = folderRepository.upsert({
      slug: 'broad-synth-creator',
      name: 'Broad Synth Creator',
      folderPath: 'broad-synth-creator'
    });

    // Seed >2,050 distinct filenames ending in .jpg to trigger BROAD_FILENAME_DICT_THRESHOLD covering-index fallback.
    db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 1; i <= 2050; i += 1) {
        db.prepare('INSERT OR IGNORE INTO search_filename_dict(filename_lc) VALUES (?)').run(`synthetic_bulk_${i}.jpg`);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    const imgExact = imageRepository.upsert({
      folderId: folder.id,
      filename: 'jpg',
      extension: '.jpg',
      relativePath: 'broad-synth-creator/jpg',
      absolutePath: '/synthetic/broad-synth-creator/jpg',
      fileSize: 1024,
      width: 800,
      height: 600,
      mediaType: 'image',
      mimeType: 'image/jpeg',
      durationMs: null,
      isAnimated: false,
      fingerprint: 'fp-broad-exact',
      mtimeMs: 1_700_000_001_000,
      firstSeenAt: 1_700_000_001_000,
      sortTimestamp: 1_700_000_001_000,
      takenAt: 1_700_000_001_000,
      takenAtSource: 'exif',
      exifJson: JSON.stringify({ cameraMake: 'Sony', cameraModel: 'A7R5', lensModel: 'FE 50mm' }),
      thumbnailPath: 'thumb/b1.webp',
      previewPath: 'prev/b1.webp'
    });
    const imgPrefix = imageRepository.upsert({
      folderId: folder.id,
      filename: 'jpg_prefix_01.jpg',
      extension: '.jpg',
      relativePath: 'broad-synth-creator/jpg_prefix_01.jpg',
      absolutePath: '/synthetic/broad-synth-creator/jpg_prefix_01.jpg',
      fileSize: 1024,
      width: 800,
      height: 600,
      mediaType: 'image',
      mimeType: 'image/jpeg',
      durationMs: null,
      isAnimated: false,
      fingerprint: 'fp-broad-prefix',
      mtimeMs: 1_700_000_002_000,
      firstSeenAt: 1_700_000_002_000,
      sortTimestamp: 1_700_000_002_000,
      takenAt: 1_700_000_002_000,
      takenAtSource: 'exif',
      exifJson: null,
      thumbnailPath: 'thumb/b2.webp',
      previewPath: 'prev/b2.webp'
    });
    const imgContains = imageRepository.upsert({
      folderId: folder.id,
      filename: 'frame_001.jpg',
      extension: '.jpg',
      relativePath: 'broad-synth-creator/frame_001.jpg',
      absolutePath: '/synthetic/broad-synth-creator/frame_001.jpg',
      fileSize: 1024,
      width: 800,
      height: 600,
      mediaType: 'image',
      mimeType: 'image/jpeg',
      durationMs: null,
      isAnimated: false,
      fingerprint: 'fp-broad-contains',
      mtimeMs: 1_700_000_003_000,
      firstSeenAt: 1_700_000_003_000,
      sortTimestamp: 1_700_000_003_000,
      takenAt: 1_700_000_003_000,
      takenAtSource: 'exif',
      exifJson: JSON.stringify({ cameraMake: 'Sony', cameraModel: 'A1', lensModel: 'FE 35mm' }),
      thumbnailPath: 'thumb/b3.webp',
      previewPath: 'prev/b3.webp'
    });

    const pExact = postRepository.findByImageId(imgExact.id)!;
    const pPrefix = postRepository.findByImageId(imgPrefix.id)!;
    const pContains = postRepository.findByImageId(imgContains.id)!;

    // Broad single-token filename-only query exercises covering-index single-pass rank ordering: exact > prefix > contains.
    const broadSingle = galleryService.searchMedia('jpg', 1, 20);
    expect(broadSingle.items.map((p) => p.id)).toEqual([pExact.id, pPrefix.id, pContains.id]);

    // Multi-token combining narrow EXIF + broad filename exercises restricted EXISTS + SQL GROUP BY streaming rank.
    // Both match 'sony' (EXIF +6) and 'jpg' (source_path +8, filename +18) with equal rank; newer sortTimestamp wins.
    const multiExifBroad = galleryService.searchMedia('sony jpg', 1, 20);
    expect(multiExifBroad.items.map((p) => p.id)).toEqual([pContains.id, pExact.id]);

    // Repeated-token query must not falsely activate single-exact-token scoring.
    const repeated = galleryService.searchMedia('jpg jpg', 1, 20);
    expect(repeated.total).toBe(3);

    // Non-empty buildNotInIntegerClause must always use parameterized json_each(?) rather than inline IDs.
    db.prepare("UPDATE images SET filename = 'cover.jpg' WHERE id = ?").run(imgContains.id);
    const prepareSpy = vi.spyOn(db, 'prepare');
    try {
      expect(postRepository.countFeed()).toBe(2);
      const countSqls = prepareSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((sql) => sql.includes('SELECT COUNT(*) AS count FROM posts'));
      expect(countSqls.length).toBeGreaterThan(0);
      expect(countSqls.every((sql) => sql.includes('json_each(?)') && !sql.includes(`NOT IN (${pContains.id})`))).toBe(true);
    } finally {
      prepareSpy.mockRestore();
    }
  });

  it('enforces search ordering, multi-page pagination, visibility boundaries, and atomic mid-000033 failure recovery', async () => {
    const { root, dbDir, databaseManager, folderRepository, imageRepository, postRepository, galleryService } =
      await setupIsolatedDb();
    const db = databaseManager.connection;

    const normalFolder = folderRepository.upsert({
      slug: 'vis-normal',
      name: 'Vis Normal',
      folderPath: 'vis-normal'
    });
    const storyFolder = folderRepository.upsert({
      slug: 'vis-story',
      name: 'Vis Story',
      folderPath: 'vis-normal/stories',
      role: 'story_root',
      storyOwnerFolderId: normalFolder.id
    });

    const seedPost = (opts: {
      folderId: number;
      filename: string;
      caption?: string | null;
      sortTimestamp: number;
      exif?: Record<string, string> | null;
    }) => {
      const rel = `${opts.folderId}/${opts.filename}`;
      const img = imageRepository.upsert({
        folderId: opts.folderId,
        filename: opts.filename,
        extension: '.jpg',
        relativePath: rel,
        absolutePath: `/synthetic/${rel}`,
        fileSize: 2048,
        width: 1000,
        height: 1000,
        mediaType: 'image',
        mimeType: 'image/jpeg',
        durationMs: null,
        isAnimated: false,
        fingerprint: `fp-${rel}`,
        mtimeMs: opts.sortTimestamp,
        firstSeenAt: opts.sortTimestamp,
        sortTimestamp: opts.sortTimestamp,
        takenAt: opts.sortTimestamp,
        takenAtSource: 'mtime',
        exifJson: opts.exif ? JSON.stringify(opts.exif) : null,
        thumbnailPath: `thumb/${rel}.webp`,
        previewPath: `prev/${rel}.webp`
      });
      const post = postRepository.findByImageId(img.id);
      if (post && opts.caption !== undefined) {
        db.prepare('UPDATE posts SET caption = ? WHERE id = ?').run(opts.caption, post.id);
      }
      return { img, post: post! };
    };

    // 4 visible posts with distinct ranks and tie-breaking sortTimestamp/id + CJK/special chars
    const exactCaption = seedPost({
      folderId: normalFolder.id,
      filename: 'img_01.jpg',
      caption: 'aurora_100%',
      sortTimestamp: 1_700_000_010_000
    });
    const prefixFilename = seedPost({
      folderId: normalFolder.id,
      filename: 'aurora_100%_frame.jpg',
      sortTimestamp: 1_700_000_020_000
    });
    const containsOlder = seedPost({
      folderId: normalFolder.id,
      filename: 'x_aurora_100%_a.jpg',
      sortTimestamp: 1_700_000_030_000
    });
    const containsNewer = seedPost({
      folderId: normalFolder.id,
      filename: 'x_aurora_100%_b.jpg',
      sortTimestamp: 1_700_000_040_000
    });
    // Non-visible candidates that must NEVER leak into search results
    const deletedItem = seedPost({
      folderId: normalFolder.id,
      filename: 'aurora_100%_deleted.jpg',
      sortTimestamp: 1_700_000_050_000
    });
    const trashedItem = seedPost({
      folderId: normalFolder.id,
      filename: 'aurora_100%_trashed.jpg',
      sortTimestamp: 1_700_000_060_000
    });
    const coverItem = seedPost({
      folderId: normalFolder.id,
      filename: 'cover_candidate.jpg',
      caption: 'aurora_100%',
      sortTimestamp: 1_700_000_070_000
    });
    db.prepare("UPDATE images SET filename = 'cover.jpg' WHERE id = ?").run(coverItem.img.id);
    seedPost({
      folderId: storyFolder.id,
      filename: 'aurora_100%_story.jpg',
      sortTimestamp: 1_700_000_080_000
    });
    // CJK 3+ char FTS5 trigram test
    const cjkItem = seedPost({
      folderId: normalFolder.id,
      filename: '合成测试作品001.jpg',
      sortTimestamp: 1_700_000_090_000,
      exif: { cameraMake: 'Fujifilm', cameraModel: 'GFX100', lensModel: 'GF 80mm' }
    });

    db.prepare('UPDATE posts SET is_deleted = 1 WHERE id = ?').run(deletedItem.post.id);
    db.prepare('UPDATE images SET is_deleted = 1 WHERE id = ?').run(deletedItem.img.id);
    db.prepare('UPDATE posts SET is_trashed = 1 WHERE id = ?').run(trashedItem.post.id);
    db.prepare('UPDATE images SET is_trashed = 1 WHERE id = ?').run(trashedItem.img.id);

    // Non-primary work copy exclusion (DEFAULT_WORK_COPY_SQL)
    const creatorId = Number(
      db
        .prepare(
          "INSERT INTO archive_catalog_creators(canonical_name, normalized_name, seed_source, seed_source_creator_id) VALUES('SynthCreator', 'synthcreator', 'test', 'sc-1')"
        )
        .run().lastInsertRowid
    );
    const localFolderId = Number(
      db
        .prepare(
          "INSERT INTO archive_catalog_local_creator_folders(gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at) VALUES(?, ?, '/synthetic', 'vis-normal', '/synthetic/vis-normal', 'vis-normal', 'matched', CURRENT_TIMESTAMP)"
        )
        .run(normalFolder.id, creatorId).lastInsertRowid
    );
    const workId = Number(
      db
        .prepare("INSERT INTO archive_catalog_works(creator_id, display_title) VALUES(?, 'Aurora Work')")
        .run(creatorId).lastInsertRowid
    );
    const secondaryCopy = seedPost({
      folderId: normalFolder.id,
      filename: 'aurora_100%_secondary.jpg',
      sortTimestamp: 1_700_000_095_000
    });
    const primaryLocalId = Number(
      db
        .prepare(
          "INSERT INTO archive_catalog_local_works(local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, scanned_at, identity_policy) VALUES(?, ?, ?, 'p', '/synthetic/p', 'p', 1, 1, 'matched', CURRENT_TIMESTAMP, 'manual')"
        )
        .run(localFolderId, workId, exactCaption.post.id).lastInsertRowid
    );
    db.prepare(
      "INSERT INTO archive_catalog_local_works(local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, scanned_at, identity_policy) VALUES(?, ?, ?, 's', '/synthetic/s', 's', 1, 1, 'matched', CURRENT_TIMESTAMP, 'manual')"
    ).run(localFolderId, workId, secondaryCopy.post.id);
    db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?').run(primaryLocalId, workId);

    // Exact expected order: exact caption (270) > prefix filename (198) > contains newer (158, ts=40) > contains older (158, ts=30)
    // Excluded: deleted, trashed, cover.jpg, story_root, secondary work copy.
    const expectedOrder = [
      exactCaption.post.id,
      prefixFilename.post.id,
      containsNewer.post.id,
      containsOlder.post.id
    ];
    expect(coverItem.post.id).toBeDefined();

    const full = galleryService.searchMedia('aurora_100%', 1, 20);
    expect(full.total).toBe(4);
    expect(full.items.map((p) => p.id)).toEqual(expectedOrder);

    // Multi-page pagination parity (page=1, 2, 3 with limit=2)
    const page1 = galleryService.searchMedia('aurora_100%', 1, 2);
    const page2 = galleryService.searchMedia('aurora_100%', 2, 2);
    const page3 = galleryService.searchMedia('aurora_100%', 3, 2);
    expect(page1.total).toBe(4);
    expect(page1.items.map((p) => p.id)).toEqual(expectedOrder.slice(0, 2));
    expect(page2.total).toBe(4);
    expect(page2.items.map((p) => p.id)).toEqual(expectedOrder.slice(2, 4));
    expect(page3.total).toBe(4);
    expect(page3.items).toEqual([]);

    // CJK 3+ char trigram & EXIF combined query
    expect(galleryService.searchMedia('测试作品 gfx100', 1, 20).items.map((p) => p.id)).toEqual([cjkItem.post.id]);

    // Mid-000033 SQL failure must atomically roll back to 000032 and allow clean recovery via dbmate.
    const dbPath = path.join(dbDir, 'gallery.sqlite');
    const sqlPath = path.resolve(process.cwd(), 'db/migrations/000033_performance_indexes_and_search.sql');
    const full033Sql = await fs.readFile(sqlPath, 'utf8');
    const down033Sql = full033Sql.split(/--\s*migrate:down/i)[1]!.trim();
    db.exec(down033Sql);
    db.prepare("DELETE FROM schema_migrations WHERE version = '000033'").run();
    databaseManager.close();

    const brokenMigDir = path.join(root, 'broken-migrations');
    await fs.cp(path.resolve(process.cwd(), 'db/migrations'), brokenMigDir, { recursive: true });
    const broken033Path = path.join(brokenMigDir, '000033_performance_indexes_and_search.sql');
    await fs.writeFile(
      broken033Path,
      full033Sql.replace(
        '-- migrate:down',
        'INSERT INTO search_filename_dict(filename_lc) VALUES (NULL);\n-- migrate:down'
      ),
      'utf8'
    );

    const { runDbmateUp } = await import('../src/db/migration.js');
    expect(() => runDbmateUp(dbPath, { migrationsDirectory: brokenMigDir })).toThrow(/Dbmate exited/);

    const verifyAfterAbort = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(
        verifyAfterAbort.prepare("SELECT version FROM schema_migrations WHERE version = '000033'").get()
      ).toBeUndefined();
      expect(
        verifyAfterAbort.prepare("SELECT name FROM sqlite_master WHERE name = 'search_filename_fts'").get()
      ).toBeUndefined();
      expect(verifyAfterAbort.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    } finally {
      verifyAfterAbort.close();
    }

    // Clean recovery using the real migration directory restores 000033 and search completely.
    runDbmateUp(dbPath);
    const verifyAfterRecovery = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(
        verifyAfterRecovery.prepare("SELECT version FROM schema_migrations WHERE version = '000033'").get()
      ).toEqual({ version: '000033' });
      expect(
        verifyAfterRecovery.prepare("SELECT COUNT(*) AS n FROM search_filename_fts").get()
      ).toMatchObject({ n: expect.any(Number) });
      expect(verifyAfterRecovery.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    } finally {
      verifyAfterRecovery.close();
    }
  });
});
