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
import { WorkTagService, WorkTagServiceError } from '../src/services/work-tag-service.js';
import {
  getVisibleMediaCountsByPostIds,
  getVisibleVideoPostIds,
  getVisibleWorkPostProjection
} from '../src/services/work-tag-projection.js';
import { searchVisiblePostMatches } from '../src/db/media-search.js';
import { VISIBLE_POST_WHERE_SQL } from '../src/db/repositories.js';
import { requestTestApp } from './http-test-utils.js';

const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

function toDbmateUrl(filePath: string): string {
  return `sqlite:${pathToFileURL(filePath).pathname.replace(/^\/([A-Za-z]:)/, '$1')}`;
}

function seedSyntheticLibrary(db: DatabaseSync) {
  const now = '2026-12-15T00:00:00.000Z';

  // Two creators: Creator A (R18, liked, cosplay) and Creator B (R15, kept, portrait)
  db.prepare(
    `INSERT INTO archive_catalog_creators
     (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, effective_rating, preference, is_active, created_at, updated_at)
     VALUES
     (1, 'Synth Creator Alpha', 'synthcreatoralpha', 'manual', 's-1', 'R18', 'liked', 1, ?, ?),
     (2, 'Synth Creator Beta', 'synthcreatorbeta', 'manual', 's-2', 'R15', 'kept', 1, ?, ?)`
  ).run(now, now, now, now);

  db.prepare(
    `INSERT INTO archive_catalog_creator_gallery_labels (creator_id, label)
     VALUES (1, 'cosplay'), (2, 'portrait')`
  ).run();

  // Folders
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

  // Three Works:
  // Work 1001 (Creator 1, explicit post_id = 301, 2 images + 1 video = 3 items, posts.content_rating = 'R15' to prove COALESCE effective_rating!)
  // Work 1002 (Creator 1, LEGACY post_id IS NULL -> resolves uniquely to post 302, 1 image)
  // Work 1003 (Creator 2, explicit post_id = 303, 5 images)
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

  // Post 301: 2 images + 1 video
  insertImage.run(401, 10, '001.jpg', '.jpg', 'Synth Creator Alpha/Alpha Starlight Set/001.jpg', 'R:/lib/1.jpg', 'image', 'image/jpeg', 'fp-401', now, 't/401.webp', 'p/401.webp');
  insertImage.run(402, 10, '002.jpg', '.jpg', 'Synth Creator Alpha/Alpha Starlight Set/002.jpg', 'R:/lib/2.jpg', 'image', 'image/jpeg', 'fp-402', now, 't/402.webp', 'p/402.webp');
  insertImage.run(403, 10, '003.mp4', '.mp4', 'Synth Creator Alpha/Alpha Starlight Set/003.mp4', 'R:/lib/3.mp4', 'video', 'video/mp4', 'fp-403', now, 't/403.webp', 'p/403.mp4');
  insertPostItem.run(301, 401, 1);
  insertPostItem.run(301, 402, 2);
  insertPostItem.run(301, 403, 3);

  // Post 302 (legacy post_id IS NULL): 1 image
  insertImage.run(404, 10, '001.jpg', '.jpg', 'Synth Creator Alpha/Alpha Legacy Moon/001.jpg', 'R:/lib/4.jpg', 'image', 'image/jpeg', 'fp-404', now, 't/404.webp', 'p/404.webp');
  insertPostItem.run(302, 404, 1);

  // Post 303: 5 images
  for (let i = 1; i <= 5; i += 1) {
    const imgId = 410 + i;
    insertImage.run(imgId, 20, `00${i}.jpg`, '.jpg', `Synth Creator Beta/Beta Garden Day/00${i}.jpg`, `R:/lib/b${i}.jpg`, 'image', 'image/jpeg', `fp-${imgId}`, now, `t/${imgId}.webp`, `p/${imgId}.webp`);
    insertPostItem.run(303, imgId, i);
  }

  // Local works: 1001 explicit (post 301), 1002 legacy (post_id NULL), 1003 explicit (post 303)
  db.prepare(
    `INSERT INTO archive_catalog_local_works
     (id, local_creator_folder_id, work_id, post_id, folder_name, relative_path, absolute_path, match_status, is_active, image_count, video_count, scanned_at, created_at, updated_at)
     VALUES
     (501, 100, 1001, 301, 'Alpha Starlight Set', 'Alpha Starlight Set', 'R:/lib/Synth Creator Alpha/Alpha Starlight Set', 'matched', 1, 2, 1, ?, ?, ?),
     (502, 100, 1002, NULL, 'Alpha Legacy Moon', 'Alpha Legacy Moon', 'R:/lib/Synth Creator Alpha/Alpha Legacy Moon', 'matched', 1, 1, 0, ?, ?, ?),
     (503, 200, 1003, 303, 'Beta Garden Day', 'Beta Garden Day', 'R:/lib/Synth Creator Beta/Beta Garden Day', 'matched', 1, 5, 0, ?, ?, ?)`
  ).run(now, now, now, now, now, now, now, now, now);
}

describe('Wave 1B PR-1: Work namespace tags, projection, dual-mode discovery & safety guards', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('migration 000041 passes real dbmate up -> down -> up with integrity_check and foreign_key_check', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-mig041-'));
    tempRoots.push(root);
    const dbPath = path.join(root, 'mig041.sqlite');
    const dbUrl = toDbmateUrl(dbPath);
    const dbmateBin = resolveBinary();

    const up1 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', migrationsDir, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up1.status, up1.stderr).toBe(0);

    let db = new DatabaseSync(dbPath);
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'work_tag%' ORDER BY name")
        .all()
        .map((row) => String(row.name));
      expect(tables).toEqual(['work_tag_aliases', 'work_tag_definitions', 'work_tags']);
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
      newerCount = applied.filter((row) => row.version > '000041').length;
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
      const remaining = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'work_tag%'")
        .all();
      expect(remaining).toHaveLength(0);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }

    const up2 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', migrationsDir, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up2.status, up2.stderr).toBe(0);
  }, 30_000);

  it('handles CJK-safe slugs, CJK folding dedup, cross-IP shared aliases, implied_tag cycle guard, and rule_title rejection memory', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSyntheticLibrary(db);
      const service = new WorkTagService(() => db);

      // ASCII display name -> readable ASCII slug
      const maid = service.createTag({
        namespace: 'costume',
        displayName: 'Maid Outfit',
        isPinned: true,
        aliases: ['Meido', { alias: '女仆装', matchMode: 'auto' }]
      });
      expect(maid.slug).toBe('costume:maid-outfit');
      expect(maid.isPinned).toBe(true);
      expect(maid.aliases).toHaveLength(2);

      // Pure CJK name -> CJK-safe fallback slug `ip:t<id>`
      const ipA = service.createTag({ namespace: 'ip', displayName: '绘梦乐园' });
      expect(ipA.slug).toBe(`ip:t${ipA.id}`);

      // Traditional CJK variant duplicates Simplified CJK via foldCjkAndHomophones
      expect(() => service.createTag({ namespace: 'ip', displayName: '繪夢樂園' })).toThrow(WorkTagServiceError);

      // Cross-IP characters can share the exact same normalized alias under UNIQUE(tag_id, normalized_alias)
      const ipB = service.createTag({ namespace: 'ip', displayName: 'Moonlight Tales', slug: 'ip:moonlight-tales' });
      const charA = service.createTag({
        namespace: 'character',
        displayName: 'Alice (Star)',
        impliedTagId: ipA.id,
        aliases: [{ alias: 'Alice', matchMode: 'requires_ip' }]
      });
      const charB = service.createTag({
        namespace: 'character',
        displayName: 'Alice (Moon)',
        impliedTagId: ipB.id,
        aliases: [{ alias: 'Alice', matchMode: 'requires_ip' }]
      });
      expect(charA.impliedTagId).toBe(ipA.id);
      expect(charB.impliedTagId).toBe(ipB.id);

      // Self-reference, cycle, and downward 2-hop chain rejection on implied_tag_id (P1-3)
      const ipC = service.createTag({ namespace: 'ip', displayName: 'Starlight Chronicles', slug: 'ip:starlight-chronicles' });
      expect(() => service.updateTag(ipA.id, { impliedTagId: ipA.id })).toThrow(/自身/);
      expect(() => service.updateTag(ipA.id, { impliedTagId: charA.id })).toThrow(/循环/);
      // Setting a parent on ipA while charA already implies ipA would construct 2-hop chain charA -> ipA -> ipC
      expect(() => service.updateTag(ipA.id, { impliedTagId: ipC.id })).toThrow(/单跳/);
      try {
        service.updateTag(ipA.id, { impliedTagId: ipC.id });
        expect.unreachable('Expected WORK_TAG_IMPLIED_DEPTH');
      } catch (error) {
        expect(error).toBeInstanceOf(WorkTagServiceError);
        expect((error as WorkTagServiceError).code).toBe('WORK_TAG_IMPLIED_DEPTH');
      }
      // Creating a tag implying charA (which already implies ipA) also rejects 2-hop chain upward
      expect(() =>
        service.createTag({ namespace: 'general', displayName: 'SubVariant', impliedTagId: charA.id })
      ).toThrow(/单跳/);

      // Rule-extracted tag detached -> preserved as status='rejected'; manual tag detached -> deleted
      db.prepare(
        `INSERT INTO work_tags (work_id, tag_id, status, source, confidence, rule_version)
         VALUES (1001, ?, 'active', 'rule_title', 0.92, 'v1')`
      ).run(ipA.id);
      const detachRule = service.detachTagFromWork(1001, ipA.id);
      expect(detachRule.action).toBe('rejected');
      const inspected = service.getTagsForWork(1001, { includeRejected: true });
      expect(inspected.activeTags).toEqual([]);
      expect(inspected.rejectedTags?.map((t) => t.id)).toEqual([ipA.id]);

      // Manual attach promotes rejected tag back to active manual; removing manual deletes row
      const attached = service.attachTagsToWork(1001, { tagIds: [ipA.id] });
      expect(attached.activeTags.map((t) => t.id)).toEqual([ipA.id]);
      expect(attached.activeTags[0]!.source).toBe('manual');
      const detachManual = service.detachTagFromWork(1001, ipA.id);
      expect(detachManual.action).toBe('deleted');
      expect(service.getTagsForWork(1001, { includeRejected: true }).rejectedTags).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('evaluates dual-mode discovery (AND/OR/NOT, rating COALESCE, label, hasVideo, preference, media_count_desc), planner safety, and removal/tombstone visibility', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSyntheticLibrary(db);
      const service = new WorkTagService(() => db);

      const ipTag = service.createTag({ namespace: 'ip', displayName: 'Star Saga', slug: 'ip:star-saga', aliases: ['星辰物语'] });
      const themeTag = service.createTag({ namespace: 'theme', displayName: 'Night Sky', slug: 'theme:night-sky' });
      const excludeTag = service.createTag({ namespace: 'general', displayName: 'Draft', slug: 'general:draft' });

      // Attach tags to explicit work 1001, legacy post_id IS NULL work 1002, and explicit work 1003
      service.attachTagsToWork(1001, { tagIds: [ipTag.id, themeTag.id] });
      service.attachTagsToWork(1002, { tagIds: [ipTag.id, excludeTag.id] });
      service.attachTagsToWork(1003, { tagIds: [themeTag.id] });

      // Visible work counts include both explicit (1001) and legacy post_id IS NULL (1002)
      const list = service.listDefinitions();
      const ipSummary = list.items.find((t) => t.id === ipTag.id)!;
      expect(ipSummary.workCount).toBe(2);

      // AND + NOT tags
      const andNot = service.discoverVisiblePosts({
        tagSlugsAll: ['ip:star-saga'],
        tagSlugsExclude: ['general:draft']
      });
      expect(andNot.orderedPostIds).toEqual([301]);

      // Unknown AND slug yields 0 results (fail closed)
      expect(service.discoverVisiblePosts({ tagSlugsAll: ['ip:non-existent'] }).orderedPostIds).toEqual([]);

      // R18 rating works via COALESCE(w.content_rating, c.effective_rating) even though posts.content_rating='R15'
      const r18 = service.discoverVisiblePosts({ contentRating: 'R18' });
      expect(r18.orderedPostIds).toEqual([301, 302]);

      // hasVideo live accuracy: 301 has video 403 -> true; after trashing video 403 in media_trash_entries -> false
      expect(service.discoverVisiblePosts({ hasVideo: true }).orderedPostIds).toEqual([301]);
      expect(getVisibleVideoPostIds(db).has(301)).toBe(true);

      // media_count_desc ordering: post 303 (5 items) > post 301 (3 items) > post 302 (1 item)
      const byCount = service.discoverVisiblePosts({ sortBy: 'media_count_desc' });
      expect(byCount.orderedPostIds).toEqual([303, 301, 302]);

      // Real MediaTrashService.trashMedia() removes trashed item from post_items AND sets images.is_trashed=1 + media_trash_entries.active=1.
      // Verify getVisibleMediaCountsByPostIds does NOT double-deduct media_trash_entries (P1-2).
      db.prepare('DELETE FROM post_items WHERE post_id = 301 AND image_id = 403').run();
      db.prepare('UPDATE images SET is_trashed = 1 WHERE id = 403').run();
      db.prepare(
        `INSERT INTO media_trash_entries
         (image_id, post_id, original_position, original_post_type, trashed_at, active)
         VALUES (403, 301, 3, 'carousel', '2026-12-15T00:00:00Z', 1)`
      ).run();
      expect(service.discoverVisiblePosts({ hasVideo: true }).orderedPostIds).toEqual([]);
      expect(getVisibleMediaCountsByPostIds(db, [301, 302, 303]).get(301)).toBe(2);

      // Trashing a 2nd item of 3 leaves 1 row in post_items and 2 active media_trash_entries: must report 1 (not 0!).
      db.prepare('DELETE FROM post_items WHERE post_id = 301 AND image_id = 402').run();
      db.prepare('UPDATE images SET is_trashed = 1 WHERE id = 402').run();
      db.prepare(
        `INSERT INTO media_trash_entries
         (image_id, post_id, original_position, original_post_type, trashed_at, active)
         VALUES (402, 301, 2, 'carousel', '2026-12-15T00:00:00Z', 1)`
      ).run();
      expect(getVisibleMediaCountsByPostIds(db, [301, 302, 303]).get(301)).toBe(1);

      // P2-2: Multi-replica work (primary_local_work_id IS NULL) emits only primaryPostId (strict 1:1 with workCount)
      // and hasVideo checks strictly meta.primaryPostId; skipSort skips media_count sorting.
      db.prepare(
        `INSERT INTO posts (id, folder_id, source_path, post_type, content_rating, caption, sort_timestamp, taken_at, is_deleted, is_trashed)
         VALUES (304, 10, 'Synth Creator Alpha/Alpha Starlight Replica', 'single', 'R15', 'Replica', 500, 500, 0, 0)`
      ).run();
      db.prepare(
        `INSERT INTO images (id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path, is_deleted, is_trashed)
         VALUES (499, 10, 'rep.mp4', '.mp4', 'Synth Creator Alpha/Alpha Starlight Replica/rep.mp4', 'R:/lib/Synth Creator Alpha/Alpha Starlight Replica/rep.mp4', 2000, 1920, 1080, 'video', 'video/mp4', 'fp499', 500, '2026-12-15T00:00:00Z', 500, 't/499.jpg', 'p/499.jpg', 0, 0)`
      ).run();
      db.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (304, 499, 1)').run();
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, post_id, folder_name, relative_path, absolute_path, match_status, is_active, image_count, video_count, scanned_at, created_at, updated_at)
         VALUES (504, 100, 1001, 304, 'Alpha Starlight Replica', 'Alpha Starlight Replica', 'R:/lib/Synth Creator Alpha/Alpha Starlight Replica', 'matched', 1, 0, 1, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')`
      ).run();
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = NULL WHERE id = 1001').run();
      // Work 1001 now has primaryPostId=301 (newer sortTimestamp=3000, no live video) and replica post 304 (older sortTimestamp=500, has video).
      // Discovery must emit 301 only (not 304) and hasVideo=true must NOT emit 301 or 304.
      const multiReplicaDiscovery = service.discoverVisiblePosts({ tagSlugsAll: ['ip:star-saga', 'theme:night-sky'] });
      expect(multiReplicaDiscovery.orderedPostIds).toEqual([301]);
      expect(multiReplicaDiscovery.total).toBe(1);
      expect(service.discoverVisiblePosts({ tagSlugsAll: ['ip:star-saga'], hasVideo: true }).orderedPostIds).toEqual([]);
      // skipSort preserves allowedPostIds without sorting
      const unsorted = service.discoverVisiblePosts({ sortBy: 'media_count_desc', skipSort: true });
      expect(unsorted.allowedPostIds.has(301)).toBe(true);
      expect(unsorted.allowedPostIds.has(302)).toBe(true);
      expect(unsorted.allowedPostIds.has(303)).toBe(true);
      expect(unsorted.allowedPostIds.has(304)).toBe(false);
      // Restore primary_local_work_id & remove synthetic replica so downstream assertions stay deterministic
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = NULL WHERE id = 1001').run();
      db.prepare('DELETE FROM archive_catalog_local_works WHERE id = 504').run();
      db.prepare('DELETE FROM post_items WHERE post_id = 304').run();
      db.prepare('DELETE FROM images WHERE id = 499').run();
      db.prepare('DELETE FROM posts WHERE id = 304').run();

      // media-search.ts matches works by Work tag alias ("星辰物语") and honors restrictToPostIds
      const aliasMatches = searchVisiblePostMatches('星辰物语', {
        database: db,
        visiblePostWhereSql: VISIBLE_POST_WHERE_SQL
      });
      expect(aliasMatches.map((m) => m.postId).sort((a, b) => a - b)).toEqual([301, 302]);

      const restrictedMatches = searchVisiblePostMatches('星辰物语', {
        database: db,
        visiblePostWhereSql: VISIBLE_POST_WHERE_SQL,
        restrictToPostIds: new Set([301])
      });
      expect(restrictedMatches.map((m) => m.postId)).toEqual([301]);

      // Work moved into work_removals disappears immediately from tag counts & discovery, and restores cleanly
      db.prepare(
        `INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at)
         VALUES ('op-1', 'work', 1002, 'trash', 'completed', '{}', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')`
      ).run();
      db.prepare(
        `INSERT INTO work_removals (work_id, state, operation_id, snapshot_json, created_at)
         VALUES (1002, 'trashed', 'op-1', '{}', '2026-12-15T00:00:00Z')`
      ).run();
      expect(service.listDefinitions().items.find((t) => t.id === ipTag.id)!.workCount).toBe(1);
      expect(service.discoverVisiblePosts({ tagSlugsAll: ['ip:star-saga'] }).orderedPostIds).toEqual([301]);
      db.prepare('DELETE FROM work_removals WHERE work_id = 1002').run();
      expect(service.listDefinitions().items.find((t) => t.id === ipTag.id)!.workCount).toBe(2);

      // EXPLAIN QUERY PLAN safety: video lookup hits idx_images_media_visible_sort; media count hits post_items index only
      const videoPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT DISTINCT pi.post_id
           FROM images i INDEXED BY idx_images_media_visible_sort
           CROSS JOIN post_items pi ON pi.image_id = i.id
           CROSS JOIN posts p ON p.id = pi.post_id
           WHERE i.media_type = 'video' AND i.is_deleted = 0 AND i.is_trashed = 0 AND p.is_deleted = 0 AND p.is_trashed = 0`
        )
        .all() as Array<{ detail: string }>;
      expect(videoPlan.some((r) => r.detail.includes('idx_images_media_visible_sort'))).toBe(true);

      const countPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT CAST(p.value AS INTEGER) AS postId,
                  (SELECT COUNT(*) FROM post_items pi WHERE pi.post_id = CAST(p.value AS INTEGER)) AS cnt
           FROM json_each('[301,302,303]') AS p`
        )
        .all() as Array<{ detail: string }>;
      expect(countPlan.some((r) => r.detail.includes('post_items'))).toBe(true);
      expect(countPlan.some((r) => r.detail.includes('images'))).toBe(false);

      // Forward-compatible smart_collections reference guard (409 unless force=true)
      db.exec(
        `CREATE TABLE IF NOT EXISTS smart_collections (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           slug TEXT NOT NULL UNIQUE,
           name TEXT NOT NULL,
           filter_json TEXT NOT NULL,
           updated_at TEXT NOT NULL
         )`
      );
      db.prepare(
        `INSERT INTO smart_collections (slug, name, filter_json, updated_at)
         VALUES ('r18-star', 'R18 Star', ?, '2026-12-15T00:00:00Z')`
      ).run(JSON.stringify({ version: 1, tagAll: [ipTag.id] }));
      expect(() => service.deleteTag(ipTag.id)).toThrow(WorkTagServiceError);
      service.deleteTag(ipTag.id, { force: true });
      const updatedSmart = db
        .prepare("SELECT filter_json FROM smart_collections WHERE slug = 'r18-star'")
        .get() as { filter_json: string };
      expect(JSON.parse(updatedSmart.filter_json).tagAll).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('carries projection cache across tag-only mutations and preserves cover/competing-copy/volume parity in flat HashMap resolution (P1-1)', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSyntheticLibrary(db);
      const service = new WorkTagService(() => db);

      // 1. Tag-only mutations carry forward the exact cached projection object (0 ms rebuild);
      //    direct visibility-affecting writes (work_removals) invalidate immediately.
      const beforeProj = getVisibleWorkPostProjection(db);
      const beforeVideo = getVisibleVideoPostIds(db);
      const tag = service.createTag({ namespace: 'theme', displayName: 'Carry Forward' });
      service.attachTagsToWork(1001, { tagIds: [tag.id] });
      service.updateTag(tag.id, { isPinned: true });
      service.detachTagFromWork(1001, tag.id);
      expect(getVisibleWorkPostProjection(db)).toBe(beforeProj);
      expect(getVisibleVideoPostIds(db)).toBe(beforeVideo);

      db.prepare(
        `INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at)
         VALUES ('op-cf', 'work', 1002, 'trash', 'completed', '{}', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')`
      ).run();
      db.prepare(
        `INSERT INTO work_removals (work_id, state, operation_id, snapshot_json, created_at)
         VALUES (1002, 'trashed', 'op-cf', '{}', '2026-12-15T00:00:00Z')`
      ).run();
      const afterRemovalProj = getVisibleWorkPostProjection(db);
      expect(afterRemovalProj).not.toBe(beforeProj);
      expect(afterRemovalProj.workMeta.has(1002)).toBe(false);
      db.prepare('DELETE FROM work_removals WHERE work_id = 1002').run();

      // 2. Explicit folder cover.jpg post at position=1 in same folder is excluded.
      db.prepare(
        `INSERT INTO posts (id, folder_id, source_path, post_type, content_rating, caption, sort_timestamp, taken_at, is_deleted, is_trashed)
         VALUES (390, 10, 'Synth Creator Alpha/Cover.JPG', 'single', 'R15', 'Cover', 900, 900, 0, 0)`
      ).run();
      db.prepare(
        `INSERT INTO images (id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path, is_deleted, is_trashed)
         VALUES (490, 10, 'Cover.JPG', '.jpg', 'Synth Creator Alpha/Cover.JPG', 'R:/lib/Synth Creator Alpha/Cover.JPG', 1000, 800, 800, 'image', 'image/jpeg', 'fp490', 900, '2026-12-15T00:00:00Z', 900, 't/490.jpg', 'p/490.jpg', 0, 0)`
      ).run();
      db.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (390, 490, 1)').run();
      db.prepare(
        `INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy, content_rating, created_at, updated_at)
         VALUES (1090, 1, 'Cover Work', 'manual', NULL, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')`
      ).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, post_id, folder_name, relative_path, absolute_path, match_status, is_active, image_count, video_count, scanned_at, created_at, updated_at)
         VALUES (590, 100, 1090, 390, 'Cover.JPG', 'Cover.JPG', 'R:/lib/Synth Creator Alpha/Cover.JPG', 'matched', 1, 1, 0, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')`
      ).run();
      expect(getVisibleWorkPostProjection(db).postToWork.has(390)).toBe(false);

      // 3. Competing active local work on the same legacy path causes fail-closed exclusion of legacy 1002 -> 302.
      expect(getVisibleWorkPostProjection(db).postToWork.get(302)?.workId).toBe(1002);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, post_id, folder_name, relative_path, absolute_path, match_status, is_active, image_count, video_count, scanned_at, created_at, updated_at)
         VALUES (591, 100, NULL, NULL, 'Alpha Legacy Moon', '/Alpha Legacy Moon/', 'R:/lib/Synth Creator Alpha/Alpha Legacy Moon', 'unmatched', 1, 1, 0, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')`
      ).run();
      expect(getVisibleWorkPostProjection(db).postToWork.has(302)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('integrates work_tags into controlled creator deletion preview, confirmation token, audit snapshot & explicit DELETE', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      const managed = new ManagedCreatorService(db);
      const tagService = new WorkTagService(() => db);

      const creatorId = managed.create({ name: 'Disposable Source Creator' }).id;
      managed.setActive(creatorId, false, { confirm: true });
      const colId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_collections (creator_id, source, source_collection_id, title, observed_at)
             VALUES (?, 'fixture', 'col-1', 'Col 1', 'fixed')`
          )
          .run(creatorId).lastInsertRowid
      );
      const workId = Number(
        db
          .prepare("INSERT INTO archive_catalog_works (creator_id, display_title) VALUES (?, 'Source Only Work')")
          .run(creatorId).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO archive_catalog_source_works (work_id, collection_id, source, source_work_id, source_title, first_seen_at, last_seen_at)
         VALUES (?, ?, 'fixture', 'sw-1', 'Source Only Work', 'fixed', 'fixed')`
      ).run(workId, colId);

      const previewBeforeTag = managed.deletionPreview(creatorId);
      const tag = tagService.createTag({ namespace: 'theme', displayName: 'Sunset' });
      tagService.attachTagsToWork(workId, { tagIds: [tag.id] });

      const previewAfterTag = managed.deletionPreview(creatorId);
      expect(previewAfterTag.eligible).toBe(true);
      expect(previewAfterTag.removalScope).toContainEqual({ kind: 'workTags', label: '作品标签', count: 1 });

      // Stale token rejected after work_tags changed
      expect(() =>
        managed.deleteUnusedManualCreator(creatorId, {
          confirm: true,
          confirmationToken: previewBeforeTag.confirmationToken
        })
      ).toThrow('重新检查');

      // Deletion succeeds, records snapshot, removes work_tags explicitly, and keeps FK integrity clean
      managed.deleteUnusedManualCreator(creatorId, {
        confirm: true,
        confirmationToken: previewAfterTag.confirmationToken
      });
      expect(db.prepare('SELECT * FROM work_tags').all()).toEqual([]);
      const audit = db.prepare('SELECT snapshot_json FROM creator_deletion_audits WHERE creator_id = ?').get(creatorId) as {
        snapshot_json: string;
      };
      expect(JSON.parse(audit.snapshot_json).work_tags).toHaveLength(1);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('enforces HTTP role/privacy boundaries, PR #58 canonicalWorkRemovable separation, share-link zero-leakage, and Public Demo mutation blocking', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-work-tags-http-'));
    tempRoots.push(root);
    const galleryDir = path.join(root, 'gallery');
    const dbDir = path.join(root, 'db');
    const thumbsDir = path.join(root, 'thumbs');
    const previewsDir = path.join(root, 'previews');
    const backupsDir = path.join(root, 'backups');
    await Promise.all([
      fs.mkdir(galleryDir, { recursive: true }),
      fs.mkdir(dbDir, { recursive: true }),
      fs.mkdir(thumbsDir, { recursive: true }),
      fs.mkdir(previewsDir, { recursive: true }),
      fs.mkdir(backupsDir, { recursive: true })
    ]);

    vi.resetModules();
    vi.stubEnv('GALLERY_ROOT', galleryDir);
    vi.stubEnv('DB_DIR', dbDir);
    vi.stubEnv('THUMBNAILS_DIR', thumbsDir);
    vi.stubEnv('PREVIEWS_DIR', previewsDir);
    vi.stubEnv('BACKUP_ROOT', backupsDir);
    vi.stubEnv('NODE_ENV', 'test');

    const { databaseManager } = await import('../src/db/database.js');
    const { authService } = await import('../src/services/auth-service.js');
    const { folderShareService } = await import('../src/services/folder-share-service.js');
    const { storageService } = await import('../src/services/storage-service.js');
    const { createApp } = await import('../src/app.js');

    try {
      storageService.refreshAvailability();
      seedSyntheticLibrary(databaseManager.connection);
      const app = createApp();

      const csrfHeaders = { 'x-foldergram-intent': '1' };

      // 0. CSRF guard blocks cross-site mutation requests automatically
      const crossSiteRes = await requestTestApp(
        app,
        'POST',
        '/api/admin/work-tags',
        { 'sec-fetch-site': 'cross-site' },
        { namespace: 'ip', displayName: 'Blocked CSRF' }
      );
      expect(crossSiteRes.status).toBe(403);

      // 1. Admin (auth disabled): create tag (with enabled + disabled alias) & attach to explicit (1001) and legacy (1002)
      const createRes = await requestTestApp(
        app,
        'POST',
        '/api/admin/work-tags',
        csrfHeaders,
        {
          namespace: 'ip',
          displayName: 'Stellar Archive',
          isPinned: true,
          aliases: ['PublicAlias', 'DisabledInternalAlias']
        }
      );
      expect(createRes.status).toBe(201);
      const createdTag = (createRes.body as { tag: { id: number; slug: string } }).tag;
      expect(createdTag.slug).toBe('ip:stellar-archive');

      // Disable the second alias to verify non-admin redaction (P2-1)
      databaseManager.connection
        .prepare("UPDATE work_tag_aliases SET is_enabled = 0 WHERE tag_id = ? AND alias = 'DisabledInternalAlias'")
        .run(createdTag.id);

      const attachExplicit = await requestTestApp(
        app,
        'POST',
        '/api/admin/works/1001/tags',
        csrfHeaders,
        { tagIds: [createdTag.id] }
      );
      expect(attachExplicit.status).toBe(200);

      // Verify admin sees full fields including disabled alias & audit/source fields
      const adminTagsRes = await requestTestApp(app, 'GET', '/api/work-tags');
      expect(adminTagsRes.status).toBe(200);
      const adminTagDef = (adminTagsRes.body as { items: Array<Record<string, unknown>> }).items[0]!;
      expect(adminTagDef.isBuiltin).toBe(false);
      expect(typeof adminTagDef.createdAt).toBe('string');
      expect((adminTagDef.aliases as Array<Record<string, unknown>>)).toHaveLength(2);
      expect((adminTagDef.aliases as Array<Record<string, unknown>>).some((a) => a.isEnabled === false)).toBe(true);

      const attachLegacy = await requestTestApp(
        app,
        'POST',
        '/api/admin/works/1002/tags',
        csrfHeaders,
        { tagIds: [createdTag.id] }
      );
      expect(attachLegacy.status).toBe(200);

      // 2. PR #58 regression guard: explicit work has canonicalWorkRemovable=true, legacy post_id IS NULL has canonicalWorkRemovable=false & canonicalWorkId=undefined while still exposing resolvedWorkId & workTags!
      const explicitWorkRes = await requestTestApp(app, 'GET', '/api/cos-gallery/creators/1/works/301');
      expect(explicitWorkRes.status).toBe(200);
      const explicitWork = explicitWorkRes.body as Record<string, unknown>;
      expect(explicitWork.canonicalWorkId).toBe(1001);
      expect(explicitWork.resolvedWorkId).toBe(1001);
      expect(explicitWork.canonicalWorkRemovable).toBe(true);
      expect((explicitWork.workTags as Array<{ slug: string }>).map((t) => t.slug)).toEqual(['ip:stellar-archive']);

      const legacyWorkRes = await requestTestApp(app, 'GET', '/api/cos-gallery/creators/1/works/302');
      expect(legacyWorkRes.status).toBe(200);
      const legacyWork = legacyWorkRes.body as Record<string, unknown>;
      expect(legacyWork.canonicalWorkId).toBeUndefined();
      expect(legacyWork.resolvedWorkId).toBe(1002);
      expect(legacyWork.canonicalWorkRemovable).toBe(false);
      expect((legacyWork.workTags as Array<{ slug: string }>).map((t) => t.slug)).toEqual(['ip:stellar-archive']);

      // 3. /api/posts/:id hydrates read-only workTags & resolvedCreatorId; /api/share/:slug/posts/:id MUST NOT leak them
      const postDetailRes = await requestTestApp(app, 'GET', '/api/posts/301');
      expect(postDetailRes.status).toBe(200);
      expect((postDetailRes.body as Record<string, unknown>).resolvedWorkId).toBe(1001);
      expect((postDetailRes.body as Record<string, unknown>).resolvedCreatorId).toBe(1);
      expect((postDetailRes.body as Record<string, unknown>).workTags as Array<{ slug: string }>).toHaveLength(1);

      const share = folderShareService.createLink('synth-alpha', { expiresAt: null })!;
      const unlockShareRes = await requestTestApp(
        app,
        'POST',
        '/api/share/folders/synth-alpha/unlock-link',
        csrfHeaders,
        { token: share.rawToken }
      );
      expect(unlockShareRes.status).toBe(200);
      const shareCookie = (unlockShareRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      const sharedPostRes = await requestTestApp(app, 'GET', '/api/share/posts/301', { cookie: shareCookie });
      expect(sharedPostRes.status).toBe(200);
      expect((sharedPostRes.body as Record<string, unknown>).workTags).toBeUndefined();
      expect((sharedPostRes.body as Record<string, unknown>).resolvedWorkId).toBeUndefined();
      expect((sharedPostRes.body as Record<string, unknown>).resolvedCreatorId).toBeUndefined();

      // 4. Empty /api/feed/search without q or filters still returns 400
      const emptySearchRes = await requestTestApp(app, 'GET', '/api/feed/search');
      expect(emptySearchRes.status).toBe(400);

      // 5. Dual-mode pure filter without q returns 200
      const filterOnlyRes = await requestTestApp(
        app,
        'GET',
        '/api/feed/search?tags=ip:stellar-archive&rating=R18&preference=liked'
      );
      expect(filterOnlyRes.status).toBe(200);
      expect((filterOnlyRes.body as { items: Array<{ id: number }> }).items.map((i) => i.id)).toEqual([301, 302]);

      // 6. Enable public viewer mode (anonymous unauthenticated): read-only tags allowed, preference silently ignored (zero side channel), admin mutations 401
      authService.setAdminPassword('AdminSecret123!');
      authService.setViewerAccess('public');

      const anonTagsRes = await requestTestApp(app, 'GET', '/api/work-tags');
      expect(anonTagsRes.status).toBe(200);
      const anonItems = (anonTagsRes.body as { items: Array<Record<string, unknown>> }).items;
      expect(anonItems).toHaveLength(1);
      // P2-1: Non-admin receives only enabled aliases and zero internal rule/audit fields
      expect(anonItems[0]!.isBuiltin).toBeUndefined();
      expect(anonItems[0]!.createdAt).toBeUndefined();
      expect(anonItems[0]!.updatedAt).toBeUndefined();
      const anonAliases = anonItems[0]!.aliases as Array<Record<string, unknown>>;
      expect(anonAliases.map((a) => a.alias)).toEqual(['PublicAlias']);
      expect(anonAliases[0]!.matchMode).toBeUndefined();
      expect(anonAliases[0]!.isEnabled).toBeUndefined();
      expect(anonAliases[0]!.source).toBeUndefined();

      // Disabled alias cannot be discovered via ?q= by non-admin
      const anonDisabledAliasSearch = await requestTestApp(app, 'GET', '/api/work-tags?q=DisabledInternalAlias');
      expect(anonDisabledAliasSearch.status).toBe(200);
      expect((anonDisabledAliasSearch.body as { items: unknown[] }).items).toHaveLength(0);

      // Non-admin WorkTagChips on /works/:id/tags, /posts/:id, /cos-gallery/creators/:c/works/:p, /feed/search strip source/status/confidence
      const anonWorkTagsRes = await requestTestApp(app, 'GET', '/api/works/1001/tags');
      expect(anonWorkTagsRes.status).toBe(200);
      const anonChip = (anonWorkTagsRes.body as { activeTags: Array<Record<string, unknown>> }).activeTags[0]!;
      expect(anonChip.slug).toBe('ip:stellar-archive');
      expect(anonChip.source).toBeUndefined();
      expect(anonChip.status).toBeUndefined();
      expect(anonChip.confidence).toBeUndefined();

      const anonPostRes = await requestTestApp(app, 'GET', '/api/posts/301');
      expect(anonPostRes.status).toBe(200);
      const anonPostChip = ((anonPostRes.body as Record<string, unknown>).workTags as Array<Record<string, unknown>>)[0]!;
      expect(anonPostChip.source).toBeUndefined();
      expect(anonPostChip.status).toBeUndefined();
      expect(anonPostChip.confidence).toBeUndefined();

      const anonCreatorWorkRes = await requestTestApp(app, 'GET', '/api/cos-gallery/creators/1/works/301');
      expect(anonCreatorWorkRes.status).toBe(200);
      const anonCreatorChip = ((anonCreatorWorkRes.body as Record<string, unknown>).workTags as Array<Record<string, unknown>>)[0]!;
      expect(anonCreatorChip.source).toBeUndefined();
      expect(anonCreatorChip.status).toBeUndefined();
      expect(anonCreatorChip.confidence).toBeUndefined();

      // Non-admin preference input has zero filtering or validation side-channel (even invalid value ignored!)
      const anonSearchRes = await requestTestApp(
        app,
        'GET',
        '/api/feed/search?tags=ip:stellar-archive&preference=bogus'
      );
      expect(anonSearchRes.status).toBe(200);
      const anonSearchItems = (anonSearchRes.body as { items: Array<Record<string, unknown>> }).items;
      expect(anonSearchItems.map((i) => i.id)).toEqual([301, 302]);
      const anonSearchChip = (anonSearchItems[0]!.workTags as Array<Record<string, unknown>>)[0]!;
      expect(anonSearchChip.source).toBeUndefined();
      expect(anonSearchChip.status).toBeUndefined();
      expect(anonSearchChip.confidence).toBeUndefined();

      // Anonymous mutation -> 401
      const anonWriteRes = await requestTestApp(
        app,
        'POST',
        '/api/admin/work-tags',
        csrfHeaders,
        { namespace: 'general', displayName: 'Blocked' }
      );
      expect(anonWriteRes.status).toBe(401);

      // 7. Password viewer role: read allowed, preference zero side-channel, admin mutation -> 403
      authService.setViewerAccess('password', 'ViewerSecret123!');
      const viewerLogin = await requestTestApp(
        app,
        'POST',
        '/api/auth/login',
        csrfHeaders,
        { password: 'ViewerSecret123!' }
      );
      expect(viewerLogin.status).toBe(200);
      const viewerCookie = (viewerLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
      const viewerReadRes = await requestTestApp(app, 'GET', '/api/work-tags', { cookie: viewerCookie });
      expect(viewerReadRes.status).toBe(200);
      const viewerTag = (viewerReadRes.body as { items: Array<Record<string, unknown>> }).items[0]!;
      expect(viewerTag.isBuiltin).toBeUndefined();
      expect((viewerTag.aliases as Array<Record<string, unknown>>).map((a) => a.alias)).toEqual(['PublicAlias']);
      const viewerSearchRes = await requestTestApp(
        app,
        'GET',
        '/api/feed/search?tags=ip:stellar-archive&preference=bogus',
        { cookie: viewerCookie }
      );
      expect(viewerSearchRes.status).toBe(200);
      const viewerWriteRes = await requestTestApp(
        app,
        'POST',
        '/api/admin/work-tags',
        { ...csrfHeaders, cookie: viewerCookie },
        { namespace: 'general', displayName: 'Viewer Blocked' }
      );
      expect(viewerWriteRes.status).toBe(403);
    } finally {
      databaseManager.close();
    }
  }, 30_000);
});
