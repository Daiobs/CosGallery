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
});
