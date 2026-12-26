import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveBinary } from 'dbmate';
import { TEST_DBMATE_FLAGS } from '../src/db/test-migration-template.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import { ManagedCreatorService } from '../src/services/managed-creator-service.js';
import {
  buildSmartCollectionCoverPreviewSql,
  SmartCollectionService,
  SmartCollectionServiceError
} from '../src/services/smart-collection-service.js';
import { derivativeVersion, imageDerivativeVersion, stampDerivative } from '../src/utils/derivative-version.js';
import { getVisibleWorkPostProjection } from '../src/services/work-tag-projection.js';
import { WorkTagService, WorkTagServiceError } from '../src/services/work-tag-service.js';
import { requestTestApp } from './http-test-utils.js';

const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

function toDbmateUrl(filePath: string): string {
  return `sqlite:${pathToFileURL(filePath).pathname.replace(/^\/([A-Za-z]:)/, '$1')}`;
}

function seedSyntheticLibrary(db: DatabaseSync) {
  const now = '2026-12-15T00:00:00.000Z';

  // Three creators:
  // 1: Alpha (R18, liked, cosplay)
  // 2: Beta (R15, kept, portrait)
  // 3: Unused Manual Creator (R15, no works, for managed-creator-deletion smart_collections audit test)
  db.prepare(
    `INSERT INTO archive_catalog_creators
     (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, effective_rating, preference, is_active, created_at, updated_at)
     VALUES
     (1, 'Synth Creator Alpha', 'synthcreatoralpha', 'manual', 's-1', 'R18', 'liked', 1, ?, ?),
     (2, 'Synth Creator Beta', 'synthcreatorbeta', 'manual', 's-2', 'R15', 'kept', 1, ?, ?),
     (3, 'Synth Creator Gamma', 'synthcreatorgamma', 'manual', 's-3', 'R15', NULL, 1, ?, ?)`
  ).run(now, now, now, now, now, now);

  db.prepare(
    `INSERT INTO archive_catalog_creator_gallery_labels (creator_id, label)
     VALUES (1, 'cosplay'), (2, 'portrait')`
  ).run();

  db.prepare(
    `INSERT INTO folders (id, slug, name, folder_path, role, volume_id)
     VALUES
     (10, 'synth-alpha', 'Synth Creator Alpha', 'Synth Creator Alpha', 'normal', 1),
     (20, 'synth-beta', 'Synth Creator Beta', 'Synth Creator Beta', 'normal', 1)`
  ).run();

  db.prepare(
    `INSERT INTO archive_catalog_local_creator_folders
     (id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, volume_id, scanned_at)
     VALUES
     (100, 1, 10, 'R:/lib', 'Synth Creator Alpha', 'R:/lib/Synth Creator Alpha', 'Synth Creator Alpha', 'matched', 1, 1, ?),
     (200, 2, 20, 'R:/lib', 'Synth Creator Beta', 'R:/lib/Synth Creator Beta', 'Synth Creator Beta', 'matched', 1, 1, ?)`
  ).run(now, now);

  // Works:
  // 1001 -> Post 301 (Creator 1, R18 inherited, 2 images + 1 video = 3 items, sort=3000)
  // 1002 -> Post 302 (Creator 1, R18 inherited, legacy post_id NULL, 1 image, sort=2000)
  // 1003 -> Post 303 (Creator 2, R15 inherited, 5 images, sort=1000)
  db.prepare(
    `INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy, content_rating, created_at, updated_at)
     VALUES
     (1001, 1, 'Alpha Starlight Set', 'manual', NULL, ?, ?),
     (1002, 1, 'Alpha Legacy Moon', 'auto', NULL, ?, ?),
     (1003, 2, 'Beta Garden Day', 'manual', NULL, ?, ?)`
  ).run(now, now, now, now, now, now);

  db.prepare(
    `INSERT INTO posts (id, folder_id, source_path, post_type, content_rating, sort_timestamp, taken_at, is_deleted, is_trashed)
     VALUES
     (301, 10, 'Synth Creator Alpha/Alpha Starlight Set', 'carousel', 'R15', 3000, 3000, 0, 0),
     (302, 10, 'Synth Creator Alpha/Alpha Legacy Moon', 'single', 'R15', 2000, 2000, 0, 0),
     (303, 20, 'Synth Creator Beta/Beta Garden Day', 'carousel', 'R15', 1000, 1000, 0, 0)`
  ).run();

  const insertImage = db.prepare(
    `INSERT INTO images
     (id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path, is_deleted, is_trashed)
     VALUES (?, ?, ?, ?, ?, ?, 1024, 800, 1200, ?, ?, ?, 1000, ?, 1000, ?, ?, 0, 0)`
  );
  const insertPostItem = db.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, ?)');

  insertImage.run(401, 10, '001.jpg', '.jpg', 'Synth Creator Alpha/Alpha Starlight Set/001.jpg', 'R:/lib/1.jpg', 'image', 'image/jpeg', 'fp-401', now, 't/401.webp', 'p/401.webp');
  insertImage.run(402, 10, '002.jpg', '.jpg', 'Synth Creator Alpha/Alpha Starlight Set/002.jpg', 'R:/lib/2.jpg', 'image', 'image/jpeg', 'fp-402', now, 't/402.webp', 'p/402.webp');
  insertImage.run(403, 10, '003.mp4', '.mp4', 'Synth Creator Alpha/Alpha Starlight Set/003.mp4', 'R:/lib/3.mp4', 'video', 'video/mp4', 'fp-403', now, 't/403.webp', 'p/403.mp4');
  insertPostItem.run(301, 401, 1);
  insertPostItem.run(301, 402, 2);
  insertPostItem.run(301, 403, 3);

  insertImage.run(404, 10, '001.jpg', '.jpg', 'Synth Creator Alpha/Alpha Legacy Moon/001.jpg', 'R:/lib/4.jpg', 'image', 'image/jpeg', 'fp-404', now, 't/404.webp', 'p/404.webp');
  insertPostItem.run(302, 404, 1);

  for (let i = 1; i <= 5; i += 1) {
    const imgId = 410 + i;
    insertImage.run(imgId, 20, `00${i}.jpg`, '.jpg', `Synth Creator Beta/Beta Garden Day/00${i}.jpg`, `R:/lib/b${i}.jpg`, 'image', 'image/jpeg', `fp-${imgId}`, now, `t/${imgId}.webp`, `p/${imgId}.webp`);
    insertPostItem.run(303, imgId, i);
  }

  db.prepare(
    `INSERT INTO archive_catalog_local_works
     (id, local_creator_folder_id, work_id, post_id, folder_name, relative_path, absolute_path, match_status, is_active, image_count, video_count, scanned_at, created_at, updated_at)
     VALUES
     (501, 100, 1001, 301, 'Alpha Starlight Set', 'Alpha Starlight Set', 'R:/lib/Synth Creator Alpha/Alpha Starlight Set', 'matched', 1, 2, 1, ?, ?, ?),
     (502, 100, 1002, NULL, 'Alpha Legacy Moon', 'Alpha Legacy Moon', 'R:/lib/Synth Creator Alpha/Alpha Legacy Moon', 'matched', 1, 1, 0, ?, ?, ?),
     (503, 200, 1003, 303, 'Beta Garden Day', 'Beta Garden Day', 'R:/lib/Synth Creator Beta/Beta Garden Day', 'matched', 1, 5, 0, ?, ?, ?)`
  ).run(now, now, now, now, now, now, now, now, now);
}

describe('Wave 1B PR-3: Smart Collections (migration 000042, CRUD, evaluation, PR-1/PR-2/deletion E2E, HTTP auth)', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('migration 000042 passes real dbmate up -> down -> up with integrity_check and foreign_key_check', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-mig042-'));
    tempRoots.push(root);
    const dbPath = path.join(root, 'mig042.sqlite');
    const dbUrl = toDbmateUrl(dbPath);
    const dbmateBin = resolveBinary();

    const up1 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', migrationsDir, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up1.status, up1.stderr).toBe(0);

    let db = new DatabaseSync(dbPath);
    try {
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'smart_collections'")
        .get() as { name: string } | undefined;
      expect(table?.name).toBe('smart_collections');
      const idx = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_smart_collections_order'")
        .get() as { name: string } | undefined;
      expect(idx?.name).toBe('idx_smart_collections_order');
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }

    let newerCount = 0;
    const versionCheckDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const applied = versionCheckDb
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .all() as Array<{ version: string }>;
      newerCount = applied.filter((row) => row.version > '000042').length;
    } finally {
      versionCheckDb.close();
    }

    for (let step = 0; step <= newerCount; step += 1) {
      const down = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', migrationsDir, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'down'], {
        encoding: 'utf8'
      });
      expect(down.status, down.stderr).toBe(0);
    }

    db = new DatabaseSync(dbPath);
    try {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'smart_collections'").get()
      ).toBeUndefined();
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }

    const up2 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', migrationsDir, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up2.status, up2.stderr).toBe(0);

    db = new DatabaseSync(dbPath);
    try {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'smart_collections'").get()
      ).toEqual({ name: 'smart_collections' });
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    } finally {
      db.close();
    }
  }, 30_000);

  it('supports CRUD, CJK/reserved slug fallback, strict validation, carryForward projection cache, and cover trash skipping', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(schemaSql);
    seedSyntheticLibrary(db);

    const tagService = new WorkTagService(() => db);
    const scService = new SmartCollectionService(() => db);

    const tagA = tagService.createTag({ namespace: 'theme', displayName: 'Starlight' });
    const tagB = tagService.createTag({ namespace: 'costume', displayName: 'Maid' });
    tagService.attachTagsToWork(1001, { tagIds: [tagA.id, tagB.id] });
    tagService.attachTagsToWork(1002, { tagIds: [tagA.id] });
    tagService.attachTagsToWork(1003, { tagIds: [tagB.id] });

    // Validation rejections
    expect(() => scService.create({ name: 'Empty', filter: {} })).toThrow(SmartCollectionServiceError);
    try {
      scService.create({ name: 'Empty', filter: {} });
    } catch (error) {
      expect((error as SmartCollectionServiceError).code).toBe('SMART_COLLECTION_EMPTY_FILTER');
    }

    expect(() =>
      scService.create({
        name: 'Contradiction',
        filter: { tagAll: [tagA.id], tagExclude: [tagA.id] }
      })
    ).toThrow(/矛盾/);

    expect(() =>
      scService.create({
        name: 'Invalid tag',
        filter: { tagAll: [999999] }
      })
    ).toThrow(/标签不存在/);

    expect(() =>
      scService.create({
        name: 'Invalid creator',
        filter: { creatorIds: [999999] }
      })
    ).toThrow(/博主不存在/);

    // Warm projection cache before smart_collections writes
    const projBefore = getVisibleWorkPostProjection(db);

    // Create ASCII, duplicate ASCII, CJK-only, and reserved-slug smart collections
    const first = scService.create({
      name: 'Starlight Favorites',
      description: 'All works with Starlight',
      filter: { tagAll: [tagA.id] },
      isPinned: false
    });
    expect(first.slug).toBe('starlight-favorites');
    expect(first.itemCount).toBe(2);
    expect(first.previewImages.map((img) => img.postId)).toEqual([301, 302]);

    const dupAscii = scService.create({
      name: 'Starlight Favorites',
      filter: { tagAny: [tagA.id, tagB.id], sortBy: 'media_count_desc' }
    });
    expect(dupAscii.slug).toBe('starlight-favorites-2');
    expect(dupAscii.itemCount).toBe(3);

    const cjk = scService.create({
      name: '精选视频合集',
      filter: { hasVideo: true },
      isPinned: true
    });
    expect(cjk.slug).toBe(`sc-${cjk.id}`);
    expect(cjk.isPinned).toBe(true);
    expect(cjk.itemCount).toBe(1);

    const reserved = scService.create({
      name: 'preview',
      filter: { contentRating: 'R15' }
    });
    expect(reserved.slug).toBe(`sc-${reserved.id}`);
    expect(reserved.itemCount).toBe(1);

    // D3-2: Projection cache MUST be carried forward (exact same object reference) across create/update/reorder/delete!
    expect(getVisibleWorkPostProjection(db)).toBe(projBefore);

    const updated = scService.update(first.id, { description: 'Updated desc' });
    expect(updated.description).toBe('Updated desc');
    expect(getVisibleWorkPostProjection(db)).toBe(projBefore);

    const reordered = scService.reorder({ orderedIds: [cjk.id, dupAscii.id, first.id, reserved.id] });
    expect(reordered.map((c) => c.id)).toEqual([cjk.id, dupAscii.id, first.id, reserved.id]);
    expect(getVisibleWorkPostProjection(db)).toBe(projBefore);

    scService.delete(reserved.id);
    expect(getVisibleWorkPostProjection(db)).toBe(projBefore);

    // Cover thumbnail skips active media_trash_entries (trash position-1 image 401 -> cover falls back to 402!)
    db.prepare(
      `INSERT INTO media_trash_entries
       (image_id, post_id, original_position, original_post_type, trashed_at, active)
       VALUES (401, 301, 1, 'carousel', '2026-12-15T01:00:00.000Z', 1)`
    ).run();

    const afterTrashCover = scService.getBySlug(first.slug)!;
    expect(afterTrashCover.previewImages[0]?.postId).toBe(301);
    expect(afterTrashCover.previewImages[0]?.thumbnailUrl).toContain('t/402.webp');

    db.close();
  });

  it('evaluates multi-condition filters and reflects single-media video trash with 0 lag and accurate media_count_desc', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(schemaSql);
    seedSyntheticLibrary(db);

    const tagService = new WorkTagService(() => db);
    const scService = new SmartCollectionService(() => db);

    const tagAll = tagService.createTag({ namespace: 'ip', displayName: 'Stellar Archive' });
    const tagOpt = tagService.createTag({ namespace: 'theme', displayName: 'Outdoor' });
    const tagBan = tagService.createTag({ namespace: 'general', displayName: 'Draft' });

    tagService.attachTagsToWork(1001, { tagIds: [tagAll.id, tagOpt.id] });
    tagService.attachTagsToWork(1002, { tagIds: [tagAll.id, tagBan.id] });
    tagService.attachTagsToWork(1003, { tagIds: [tagOpt.id] });

    // Multi-condition: tagAll + tagExclude + creatorGalleryLabels + contentRating(inherited R18!) + creatorPreference + hasVideo
    const sc = scService.create({
      name: 'R18 Liked Video',
      filter: {
        tagAll: [tagAll.id],
        tagExclude: [tagBan.id],
        creatorGalleryLabels: ['cosplay'],
        contentRating: 'R18',
        creatorPreference: 'liked',
        hasVideo: true
      }
    });
    expect(scService.evaluateBySlug(sc.slug)?.orderedPostIds).toEqual([301]);

    // media_count_desc across all works: Post 303 (5) > Post 301 (3) > Post 302 (1)
    const countSorted = scService.create({
      name: 'Count Sorted',
      filter: { tagAny: [tagAll.id, tagOpt.id], sortBy: 'media_count_desc' }
    });
    expect(scService.evaluateBySlug(countSorted.slug)?.orderedPostIds).toEqual([303, 301, 302]);

    // Single-media trash the ONLY video (image 403) in Post 301 and detach from post_items (matching real single-media trash behavior)
    db.prepare('DELETE FROM post_items WHERE post_id = 301 AND image_id = 403').run();
    db.prepare(
      `INSERT INTO media_trash_entries
       (image_id, post_id, original_position, original_post_type, trashed_at, active)
       VALUES (403, 301, 3, 'carousel', '2026-12-15T01:00:00.000Z', 1)`
    ).run();

    // hasVideo: true immediately drops Post 301 (0 lag)!
    expect(scService.evaluateBySlug(sc.slug)?.orderedPostIds).toEqual([]);
    // Post 301 now has 2 post_items (not double-decremented to 1!), still > Post 302 (1)
    expect(scService.evaluateBySlug(countSorted.slug)?.orderedPostIds).toEqual([303, 301, 302]);

    db.close();
  });

  it('integrates end-to-end with PR-1 deleteTag (409 -> force=true -> safe emptyRule 0 items) and PR-2 mergeTags (rewrite + conflict rollback)', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(schemaSql);
    seedSyntheticLibrary(db);

    const tagService = new WorkTagService(() => db);
    const scService = new SmartCollectionService(() => db);

    const tagSource = tagService.createTag({ namespace: 'costume', displayName: 'Maid Outfit' });
    const tagTarget = tagService.createTag({ namespace: 'costume', displayName: 'Maid' });
    const tagSingle = tagService.createTag({ namespace: 'theme', displayName: 'Lonely Tag' });

    tagService.attachTagsToWork(1001, { tagIds: [tagSource.id, tagSingle.id] });
    tagService.attachTagsToWork(1002, { tagIds: [tagTarget.id] });

    // 1. Smart collection solely referencing tagSingle
    const lonelySc = scService.create({
      name: 'Lonely Rule',
      filter: { tagAll: [tagSingle.id] }
    });
    expect(lonelySc.itemCount).toBe(1);

    // PR-1 deleteTag without force -> 409 WORK_TAG_IN_USE listing lonelySc
    let deleteErr: unknown;
    try {
      tagService.deleteTag(tagSingle.id, { force: false });
    } catch (error) {
      deleteErr = error;
    }
    expect(deleteErr).toBeInstanceOf(WorkTagServiceError);
    expect((deleteErr as WorkTagServiceError).code).toBe('WORK_TAG_IN_USE');
    expect((deleteErr as WorkTagServiceError).details?.smartCollections).toEqual([
      { id: lonelySc.id, slug: lonelySc.slug, name: lonelySc.name }
    ]);

    // PR-1 deleteTag with force=true strips tagSingle -> lonelySc becomes emptyRule=true and returns 0 items (NEVER all works!)
    tagService.deleteTag(tagSingle.id, { force: true });
    const emptied = scService.getBySlug(lonelySc.slug)!;
    expect(emptied.emptyRule).toBe(true);
    expect(emptied.itemCount).toBe(0);
    expect(scService.evaluateBySlug(lonelySc.slug)?.orderedPostIds).toEqual([]);

    // 2. PR-2 mergeTags contradictory smart collection -> 409 + full rollback
    const conflictSc = scService.create({
      name: 'Conflict Rule',
      filter: { tagAll: [tagSource.id], tagExclude: [tagTarget.id] }
    });
    const okSc = scService.create({
      name: 'Mergeable Rule',
      filter: { tagAny: [tagSource.id], contentRating: 'R18' }
    });

    let mergeErr: unknown;
    try {
      tagService.mergeTags(tagSource.id, { targetTagId: tagTarget.id, keepSourceNameAsAlias: true });
    } catch (error) {
      mergeErr = error;
    }
    expect(mergeErr).toBeInstanceOf(WorkTagServiceError);
    expect((mergeErr as WorkTagServiceError).code).toBe('WORK_TAG_MERGE_SMART_COLLECTION_CONFLICT');
    expect((mergeErr as WorkTagServiceError).details?.smartCollections).toEqual([
      { id: conflictSc.id, slug: conflictSc.slug, name: conflictSc.name }
    ]);

    // Verify full atomic rollback: tagSource still exists and okSc was NOT mutated
    expect(tagService.getDefinitionById(tagSource.id)).not.toBeNull();
    expect(scService.getBySlug(okSc.slug)?.filter.tagAny).toEqual([tagSource.id]);

    // 3. Remove contradiction on conflictSc -> mergeTags succeeds & atomically rewrites okSc!
    scService.delete(conflictSc.id);
    const merged = tagService.mergeTags(tagSource.id, { targetTagId: tagTarget.id, keepSourceNameAsAlias: true });
    expect(merged.updatedSmartCollections).toBe(1);

    const rewritten = scService.getBySlug(okSc.slug)!;
    expect(rewritten.filter.tagAny).toEqual([tagTarget.id]);
    expect(rewritten.itemCount).toBe(2); // works 1001 (migrated) & 1002

    db.close();
  });

  it('blocks deleting a creator referenced in smart_collections.filter_json.creatorIds until reference is removed', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(schemaSql);
    seedSyntheticLibrary(db);

    const scService = new SmartCollectionService(() => db);
    const managedCreatorService = new ManagedCreatorService(db);

    // Deactivate Creator 3 first (deletion requires inactive status); has no works/folders so it is eligible
    db.prepare('UPDATE archive_catalog_creators SET is_active = 0 WHERE id = 3').run();
    const beforePreview = managedCreatorService.deletionPreview(3);
    expect(beforePreview.eligible).toBe(true);

    // Reference Creator 3 in a smart collection
    const creatorSc = scService.create({
      name: 'Gamma Watch',
      filter: { creatorIds: [3] }
    });

    const blockedPreview = managedCreatorService.deletionPreview(3);
    expect(blockedPreview.eligible).toBe(false);
    expect(blockedPreview.blockers.some((b) => b.code === 'EVIDENCE:smart_collections.filter_json')).toBe(true);
    expect(
      blockedPreview.blockers.find((b) => b.code === 'EVIDENCE:smart_collections.filter_json')?.label
    ).toContain('智能动态合集');

    // Removing Creator 3 from the smart collection unblocks deletion cleanly
    scService.update(creatorSc.id, { filter: { creatorIds: [1] } });
    const unblockedPreview = managedCreatorService.deletionPreview(3);
    expect(unblockedPreview.eligible).toBe(true);
    expect(
      managedCreatorService.deleteUnusedManualCreator(3, {
        confirm: true,
        confirmationToken: unblockedPreview.confirmationToken
      })
    ).toMatchObject({
      deleted: true
    });

    db.close();
  });

  it('enforces admin-only HTTP auth (anon 401, viewer 403), CSRF, PUBLIC_DEMO_MODE=1, paginated /posts, and zero /api/share leakage', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-sc-http-'));
    tempRoots.push(root);
    const galleryRoot = path.join(root, 'gallery');
    await fs.mkdir(galleryRoot, { recursive: true });

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATA_ROOT', path.join(root, 'data'));
    vi.stubEnv('DB_DIR', path.join(root, 'db'));
    vi.stubEnv('GALLERY_ROOT', galleryRoot);
    vi.stubEnv('THUMBNAILS_DIR', path.join(root, 'thumbs'));
    vi.stubEnv('PREVIEWS_DIR', path.join(root, 'previews'));
    vi.resetModules();

    const { databaseManager } = await import('../src/db/database.js');
    const { authService } = await import('../src/services/auth-service.js');
    const { folderShareService } = await import('../src/services/folder-share-service.js');
    const { createApp } = await import('../src/app.js');

    try {
      const db = databaseManager.connection;
      seedSyntheticLibrary(db);
      const app = createApp();
      const csrfHeaders = { 'x-foldergram-intent': '1' };

      // Create tag via admin endpoint (auth off = admin)
      const tagRes = await requestTestApp(app, 'POST', '/api/admin/work-tags', csrfHeaders, {
        namespace: 'theme',
        displayName: 'Starlight'
      });
      expect(tagRes.status).toBe(201);
      const tagId = (tagRes.body as { tag: { id: number } }).tag.id;

      await requestTestApp(app, 'POST', '/api/admin/works/1001/tags', csrfHeaders, { tagIds: [tagId] });
      await requestTestApp(app, 'POST', '/api/admin/works/1002/tags', csrfHeaders, { tagIds: [tagId] });

      // Preview endpoint
      const previewRes = await requestTestApp(app, 'POST', '/api/admin/smart-collections/preview', csrfHeaders, {
        filter: { tagAll: [tagId] }
      });
      expect(previewRes.status).toBe(200);
      expect((previewRes.body as { itemCount: number }).itemCount).toBe(2);

      // Create 2 smart collections
      const create1 = await requestTestApp(app, 'POST', '/api/admin/smart-collections', csrfHeaders, {
        name: 'Starlight Sets',
        filter: { tagAll: [tagId] }
      });
      expect(create1.status).toBe(201);
      const sc1 = (create1.body as { collection: { id: number; slug: string; itemCount: number } }).collection;
      expect(sc1.slug).toBe('starlight-sets');
      expect(sc1.itemCount).toBe(2);

      const create2 = await requestTestApp(app, 'POST', '/api/admin/smart-collections', csrfHeaders, {
        name: 'Video Highlights',
        filter: { hasVideo: true },
        isPinned: true
      });
      expect(create2.status).toBe(201);
      const sc2 = (create2.body as { collection: { id: number; slug: string } }).collection;

      // List returns pinned first
      const listRes = await requestTestApp(app, 'GET', '/api/admin/smart-collections');
      expect(listRes.status).toBe(200);
      expect((listRes.body as { items: Array<{ id: number }> }).items.map((i) => i.id)).toEqual([sc2.id, sc1.id]);

      // Paginated posts endpoint
      const postsPage1 = await requestTestApp(app, 'GET', `/api/admin/smart-collections/${sc1.slug}/posts?page=1&limit=1`);
      expect(postsPage1.status).toBe(200);
      const page1Body = postsPage1.body as {
        collection: { slug: string };
        items: Array<{ id: number }>;
        total: number;
        hasMore: boolean;
      };
      expect(page1Body.collection.slug).toBe(sc1.slug);
      expect(page1Body.total).toBe(2);
      expect(page1Body.hasMore).toBe(true);
      expect(page1Body.items.map((i) => i.id)).toEqual([301]);

      const postsPage2 = await requestTestApp(app, 'GET', `/api/admin/smart-collections/${sc1.slug}/posts?page=2&limit=1`);
      expect(postsPage2.status).toBe(200);
      expect((postsPage2.body as { items: Array<{ id: number }>; hasMore: boolean }).items.map((i) => i.id)).toEqual([302]);
      expect((postsPage2.body as { hasMore: boolean }).hasMore).toBe(false);

      // Reorder & patch
      const reorderRes = await requestTestApp(app, 'PUT', '/api/admin/smart-collections/reorder', csrfHeaders, {
        orderedIds: [sc1.id, sc2.id]
      });
      expect(reorderRes.status).toBe(200);

      const patchRes = await requestTestApp(app, 'PATCH', `/api/admin/smart-collections/${sc1.id}`, csrfHeaders, {
        description: 'Pinned note'
      });
      expect(patchRes.status).toBe(200);
      expect((patchRes.body as { collection: { description: string } }).collection.description).toBe('Pinned note');

      // Contradiction returns 400 with structured code + details
      const conflictRes = await requestTestApp(app, 'POST', '/api/admin/smart-collections', csrfHeaders, {
        name: 'Bad Rule',
        filter: { tagAll: [tagId], tagExclude: [tagId] }
      });
      expect(conflictRes.status).toBe(400);
      expect((conflictRes.body as { code: string }).code).toBe('SMART_COLLECTION_FILTER_CONFLICT');

      // Cross-site CSRF blocked with 403
      const csrfFailRes = await requestTestApp(
        app,
        'POST',
        '/api/admin/smart-collections',
        { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
        { name: 'CSRF Attempt', filter: { hasVideo: true } }
      );
      expect(csrfFailRes.status).toBe(403);

      // Public share link leaks ZERO smart collection data
      const share = folderShareService.createLink('synth-alpha', { expiresAt: null })!;
      const unlockRes = await requestTestApp(
        app,
        'POST',
        '/api/share/folders/synth-alpha/unlock-link',
        csrfHeaders,
        { token: share.rawToken }
      );
      expect(unlockRes.status).toBe(200);
      const shareCookie = (unlockRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      const sharedFolderRes = await requestTestApp(app, 'GET', '/api/share/folders/synth-alpha', { cookie: shareCookie });
      expect(sharedFolderRes.status).toBe(200);
      expect(JSON.stringify(sharedFolderRes.body)).not.toContain('smartCollection');
      expect(JSON.stringify(sharedFolderRes.body)).not.toContain('starlight-sets');

      // Enable admin auth + password viewer mode:
      authService.setAdminPassword('AdminSecret123!');
      authService.setViewerAccess('password', 'ViewerSecret123!');

      // 1) Anonymous -> 401 on read & write
      expect((await requestTestApp(app, 'GET', '/api/admin/smart-collections')).status).toBe(401);
      expect((await requestTestApp(app, 'GET', `/api/admin/smart-collections/${sc1.slug}/posts`)).status).toBe(401);
      expect(
        (await requestTestApp(app, 'POST', '/api/admin/smart-collections/preview', csrfHeaders, { filter: { hasVideo: true } }))
          .status
      ).toBe(401);

      // 2) Viewer -> 403 on read & write (D3-1 strictly admin-only!)
      const viewerLogin = await requestTestApp(app, 'POST', '/api/auth/login', csrfHeaders, {
        password: 'ViewerSecret123!'
      });
      expect(viewerLogin.status).toBe(200);
      const viewerCookie = (viewerLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
      expect((await requestTestApp(app, 'GET', '/api/admin/smart-collections', { cookie: viewerCookie })).status).toBe(403);
      expect(
        (await requestTestApp(app, 'GET', `/api/admin/smart-collections/${sc1.slug}/posts`, { cookie: viewerCookie })).status
      ).toBe(403);
      expect(
        (
          await requestTestApp(
            app,
            'POST',
            '/api/admin/smart-collections',
            { ...csrfHeaders, cookie: viewerCookie },
            { name: 'Viewer Blocked', filter: { hasVideo: true } }
          )
        ).status
      ).toBe(403);
      expect(
        (await requestTestApp(app, 'DELETE', `/api/admin/smart-collections/${sc1.id}`, { ...csrfHeaders, cookie: viewerCookie }))
          .status
      ).toBe(403);

      // 3) Admin login succeeds and can delete
      const adminLogin = await requestTestApp(app, 'POST', '/api/auth/login', csrfHeaders, {
        password: 'AdminSecret123!'
      });
      expect(adminLogin.status).toBe(200);
      const adminCookie = (adminLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
      expect(
        (await requestTestApp(app, 'DELETE', `/api/admin/smart-collections/${sc2.id}`, { ...csrfHeaders, cookie: adminCookie }))
          .status
      ).toBe(200);
    } finally {
      databaseManager.close();
    }
  }, 30_000);

  it('blocks Smart Collection mutations when PUBLIC_DEMO_MODE=1', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-sc-demo-'));
    tempRoots.push(root);
    const galleryRoot = path.join(root, 'gallery');
    await fs.mkdir(galleryRoot, { recursive: true });

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_DEMO_MODE', '1');
    vi.stubEnv('DATA_ROOT', path.join(root, 'data'));
    vi.stubEnv('DB_DIR', path.join(root, 'db'));
    vi.stubEnv('GALLERY_ROOT', galleryRoot);
    vi.stubEnv('THUMBNAILS_DIR', path.join(root, 'thumbs'));
    vi.stubEnv('PREVIEWS_DIR', path.join(root, 'previews'));
    vi.resetModules();

    const { databaseManager } = await import('../src/db/database.js');
    const { createApp } = await import('../src/app.js');

    try {
      const db = databaseManager.connection;
      seedSyntheticLibrary(db);
      const app = createApp();
      const csrfHeaders = { 'x-foldergram-intent': '1' };

      const createBlocked = await requestTestApp(app, 'POST', '/api/admin/smart-collections', csrfHeaders, {
        name: 'Demo Blocked',
        filter: { hasVideo: true }
      });
      expect(createBlocked.status).toBe(403);

      const reorderBlocked = await requestTestApp(app, 'PUT', '/api/admin/smart-collections/reorder', csrfHeaders, {
        orderedIds: [1]
      });
      expect(reorderBlocked.status).toBe(403);
    } finally {
      databaseManager.close();
    }
  }, 30_000);

  it('generates ?v= thumbnail URLs matching imageDerivativeVersion across list/getBySlug/previewFilter and serves 200 through lazyThumbnailsRouter', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-sc-thumb-v-'));
    tempRoots.push(root);
    const galleryRoot = path.join(root, 'gallery');
    const thumbsDir = path.join(root, 'thumbs');
    await fs.mkdir(galleryRoot, { recursive: true });
    await fs.mkdir(path.join(thumbsDir, 't'), { recursive: true });

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATA_ROOT', path.join(root, 'data'));
    vi.stubEnv('DB_DIR', path.join(root, 'db'));
    vi.stubEnv('GALLERY_ROOT', galleryRoot);
    vi.stubEnv('THUMBNAILS_DIR', thumbsDir);
    vi.stubEnv('PREVIEWS_DIR', path.join(root, 'previews'));
    vi.resetModules();

    const { databaseManager } = await import('../src/db/database.js');
    const { createApp } = await import('../src/app.js');
    const { SmartCollectionService: ScServiceMod } = await import('../src/services/smart-collection-service.js');

    try {
      const db = databaseManager.connection;
      seedSyntheticLibrary(db);

      // Give image 401 a realistic non-default file_size/mtime_ms & long fingerprint that never matches `${size}:${mtime}`.
      db.prepare(
        `UPDATE images
         SET file_size = 987654, mtime_ms = 1765760000123, checksum_or_fingerprint = 'sha256:synthetic-fingerprint-401-not-size-mtime'
         WHERE id = 401`
      ).run();
      db.prepare(
        `UPDATE images
         SET file_size = 456789, mtime_ms = 1765760000456, checksum_or_fingerprint = 'sha256:synthetic-fingerprint-404-not-size-mtime'
         WHERE id = 404`
      ).run();

      const expectedV401 = imageDerivativeVersion(
        { file_size: 987654, mtime_ms: 1765760000123, media_type: 'image' },
        'thumbnail'
      );
      const wrongFingerprintV401 = derivativeVersion(
        'sha256:synthetic-fingerprint-401-not-size-mtime',
        'thumbnail',
        'image'
      );
      expect(expectedV401).not.toBe(wrongFingerprintV401);

      const expectedV404 = imageDerivativeVersion(
        { file_size: 456789, mtime_ms: 1765760000456, media_type: 'image' },
        'thumbnail'
      );

      // Seed stamped thumbnail on disk for image 401 so lazyThumbnailsRouter serves it directly when ?v= matches.
      const thumb401Path = path.join(thumbsDir, 't', '401.webp');
      await fs.writeFile(thumb401Path, Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 synthetic'));
      await stampDerivative(thumb401Path, expectedV401);

      const scService = new ScServiceMod(() => db);
      const created = scService.create({
        name: 'Alpha R18 Covers',
        filter: { contentRating: 'R18' }
      });

      const fromList = scService.list().find((item) => item.id === created.id)!;
      const fromSlug = scService.getBySlug(created.slug)!;
      const fromPreview = scService.previewFilter({ filter: { contentRating: 'R18' } });

      for (const previewImages of [fromList.previewImages, fromSlug.previewImages, fromPreview.previewImages]) {
        expect(previewImages.map((item) => item.postId)).toEqual([301, 302]);
        const url401 = new URL(previewImages[0]!.thumbnailUrl, 'http://127.0.0.1');
        const url404 = new URL(previewImages[1]!.thumbnailUrl, 'http://127.0.0.1');
        expect(url401.pathname).toBe('/thumbnails/t/401.webp');
        expect(url401.searchParams.get('v')).toBe(expectedV401);
        expect(url401.searchParams.get('v')).not.toBe(wrongFingerprintV401);
        expect(url404.pathname).toBe('/thumbnails/t/404.webp');
        expect(url404.searchParams.get('v')).toBe(expectedV404);
      }

      // Real HTTP verification through lazyThumbnailsRouter:
      // 1) Matching ?v= from previewImages serves 200 (never 409 DERIVATIVE_VERSION_CHANGED)
      const app = createApp();
      const okRes = await requestTestApp(app, 'GET', fromList.previewImages[0]!.thumbnailUrl);
      expect(okRes.status).toBe(200);

      // 2) Wrong fingerprint-based ?v= is strictly rejected with 409 DERIVATIVE_VERSION_CHANGED
      const staleRes = await requestTestApp(app, 'GET', `/thumbnails/t/401.webp?v=${encodeURIComponent(wrongFingerprintV401)}`);
      expect(staleRes.status).toBe(409);
      expect((staleRes.body as { code?: string }).code).toBe('DERIVATIVE_VERSION_CHANGED');
    } finally {
      databaseManager.close();
    }
  }, 30_000);

  it('uses planner-safe post_items index lookup in loadCoverPreviewsByPostIds (no full images index scan or temp B-tree sort)', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(schemaSql);
    seedSyntheticLibrary(db);
    db.exec('ANALYZE');

    for (const includeMediaTrashGuard of [true, false]) {
      const sql = buildSmartCollectionCoverPreviewSql(includeMediaTrashGuard);
      const planRows = db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(JSON.stringify([301, 302, 303])) as Array<{ detail: string }>;
      const planText = planRows.map((row) => row.detail).join('\n');

      // Must drive post_items lookup via composite PRIMARY KEY index (post_id, position) and probe images by PK
      expect(planText).toContain('sqlite_autoindex_post_items_2');
      expect(planText).toContain('SEARCH i USING INTEGER PRIMARY KEY');
      // Must NEVER invert onto full images visibility index scan or allocate a temp B-tree for ORDER BY
      expect(planText).not.toContain('idx_images_taken_at_source_visibility');
      expect(planText).not.toMatch(/\bSCAN i\b/);
      expect(planText).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    }

    db.close();
  });
});
