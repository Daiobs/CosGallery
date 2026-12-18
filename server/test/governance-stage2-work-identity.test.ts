import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import {
  buildDefaultWorkCopySql,
  buildExcludedExplicitPrimaryCopyPostIdsSql,
  buildExcludedLegacyPrimaryCopyPostIdsSql
} from '../src/db/work-visibility-predicate.js';
import { getGalleryStatistics } from '../src/db/gallery-statistics-repository.js';
import { ArchiveCatalogService } from '../src/services/archive-catalog-service.js';
import { ResourceCatalogBuilder } from '../src/services/resource-catalog-builder.js';
import { UpstreamRadarService } from '../src/services/upstream/upstream-radar-service.js';
import { WorkIdentityService } from '../src/services/work-identity-service.js';
import { getVisibleWorkPostProjection } from '../src/services/work-tag-projection.js';

const NOW = '2026-12-16T00:00:00.000Z';

function seedVolume(db: DatabaseSync, id: number, rootPath: string, slug: string) {
  db.prepare(
    `INSERT OR REPLACE INTO storage_volumes
     (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, is_default_ingest_target, access_mode, sort_order)
     VALUES (?, ?, ?, ?, 'local', ?, ?, ?, 1, 1, ?, 'read_write', ?)`
  ).run(id, `vol-uuid-${id}`, slug, `Vol ${id}`, rootPath, rootPath.toLowerCase(), id === 1 ? 1 : 0, id === 1 ? 1 : 0, id);
}

function seedFolder(
  db: DatabaseSync,
  id: number,
  slug: string,
  folderPath: string,
  volumeId = 1,
  role = 'normal',
  carouselOwnerFolderId: number | null = null
) {
  db.prepare(
    `INSERT INTO folders (id, slug, name, folder_path, volume_id, role, carousel_owner_folder_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, slug, slug, folderPath, volumeId, role, carouselOwnerFolderId, NOW, NOW);
}

function seedPostWithImage(
  db: DatabaseSync,
  postId: number,
  folderId: number,
  sourcePath: string,
  imageId: number,
  options: { deleted?: number; trashed?: number; imageDeleted?: number; imageTrashed?: number; sortTs?: number } = {}
) {
  const deleted = options.deleted ?? 0;
  const trashed = options.trashed ?? 0;
  const imgDel = options.imageDeleted ?? 0;
  const imgTrash = options.imageTrashed ?? 0;
  const sortTs = options.sortTs ?? 1700000000 + postId;
  db.prepare(
    `INSERT INTO posts (id, folder_id, source_path, post_type, content_rating, caption, sort_timestamp, is_deleted, is_trashed, created_at, updated_at)
     VALUES (?, ?, ?, 'carousel', 'R15', ?, ?, ?, ?, ?, ?)`
  ).run(postId, folderId, sourcePath, `Post ${postId}`, sortTs, deleted, trashed, NOW, NOW);
  db.prepare(
    `INSERT INTO images (id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path, is_deleted, is_trashed, created_at, updated_at)
     VALUES (?, ?, '001.jpg', '.jpg', ?, ?, 2048, 800, 1200, 'image', 'image/jpeg', ?, 1700000000000, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    imageId,
    folderId,
    `${sourcePath.replace(/\\/g, '/').replace(/\/+$/g, '')}/001.jpg`,
    `/lib/${sourcePath}/001.jpg`,
    `fp-${imageId}`,
    NOW,
    sortTs,
    `t/${imageId}.webp`,
    `p/${imageId}.webp`,
    imgDel,
    imgTrash,
    NOW,
    NOW
  );
  db.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, 1)').run(postId, imageId);
}

function seedCreator(db: DatabaseSync, id: number, name: string) {
  db.prepare(
    `INSERT INTO archive_catalog_creators
     (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, effective_rating, preference, is_active, created_at, updated_at)
     VALUES (?, ?, ?, 'manual', ?, 'R15', 'liked', 1, ?, ?)`
  ).run(id, name, name.toLowerCase().replace(/\s+/g, ''), `c-${id}`, NOW, NOW);
}

function seedWork(db: DatabaseSync, id: number, creatorId: number, title: string, primaryLocalWorkId: number | null = null, titlePolicy = 'auto') {
  db.prepare(
    `INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy, primary_local_work_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id, creatorId, title, titlePolicy, primaryLocalWorkId, NOW, NOW);
}

function seedLocalFolder(
  db: DatabaseSync,
  id: number,
  creatorId: number | null,
  galleryFolderId: number | null,
  rootPath: string,
  relPath: string,
  options: { volumeId?: number; matchStatus?: string; isActive?: number } = {}
) {
  db.prepare(
    `INSERT INTO archive_catalog_local_creator_folders
     (id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    options.volumeId ?? 1,
    creatorId,
    galleryFolderId,
    rootPath,
    relPath,
    path.join(rootPath, relPath),
    path.basename(relPath),
    options.matchStatus ?? 'matched',
    options.isActive ?? 1,
    NOW,
    NOW,
    NOW
  );
}

function seedLocalWork(
  db: DatabaseSync,
  id: number,
  localFolderId: number,
  workId: number | null,
  relPath: string,
  absPath: string,
  options: {
    postId?: number | null;
    matchStatus?: string;
    isActive?: number;
    imageCount?: number;
    videoCount?: number;
    identityPolicy?: string;
    provenanceJson?: string | null;
  } = {}
) {
  db.prepare(
    `INSERT INTO archive_catalog_local_works
     (id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, match_status, identity_policy, provenance_json, is_active, image_count, video_count, total_bytes, scanned_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2048, ?, ?, ?)`
  ).run(
    id,
    localFolderId,
    workId,
    options.postId ?? null,
    relPath,
    absPath,
    path.basename(relPath.replace(/\\/g, '/').replace(/\/+$/g, '')),
    options.matchStatus ?? (workId !== null ? 'matched' : 'unmatched'),
    options.identityPolicy ?? 'auto',
    options.provenanceJson ?? null,
    options.isActive ?? 1,
    options.imageCount ?? 1,
    options.videoCount ?? 0,
    NOW,
    NOW,
    NOW
  );
}

describe('Governance Stage 2 — Module 2: Work Identity & Display Rule Unification (§4.1, §4.2, §4.3)', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // =========================================================================
  // §4.1: Exact post_id binding, zero path inference, zero sibling substitution
  // =========================================================================
  it('§4.1: WorkIdentityService.attachPost enforces volume/folder/owner/uniqueness/occupancy invariants and never swaps primary', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedVolume(db, 1, '/vol1', 'vol1');
      seedVolume(db, 2, '/vol2', 'vol2');
      seedCreator(db, 1, 'Alpha');
      seedCreator(db, 2, 'Beta');
      seedWork(db, 100, 1, 'Set A');
      seedFolder(db, 10, 'alpha-v1', 'Alpha', 1, 'normal');
      seedFolder(db, 20, 'alpha-v2', 'Alpha-V2', 2, 'normal');
      seedPostWithImage(db, 1001, 10, 'Alpha/SetA', 10001);
      seedPostWithImage(db, 2001, 20, 'Alpha/SetA-v2', 20001);
      seedLocalFolder(db, 10, 1, 10, '/vol1', 'Alpha', { volumeId: 1 });
      seedLocalWork(db, 100, 10, 100, 'SetA', path.join('/vol1', 'Alpha', 'SetA'));

      const identity = new WorkIdentityService(db);

      // Cross-volume / wrong folder rejected
      expect(() => identity.attachPost(100, 2001)).toThrow(/volume|folder/i);

      // Ambiguous folder owner rejected (simulate legacy/imported duplicate owner on same gallery_folder_id)
      db.exec('DROP INDEX IF EXISTS idx_catalog_folder_gallery_active');
      seedLocalFolder(db, 11, 2, 10, '/vol1', 'Alpha-Owner2', { volumeId: 1 });
      expect(() => identity.attachPost(100, 1001)).toThrow(/ambiguously owned/i);
      db.prepare('DELETE FROM archive_catalog_local_creator_folders WHERE id = 11').run();

      // Valid unique attachment succeeds and sets primary_local_work_id only when count === 1
      identity.attachPost(100, 1001);
      expect(db.prepare('SELECT post_id FROM archive_catalog_local_works WHERE id = 100').get()).toEqual({ post_id: 1001 });
      expect(db.prepare('SELECT primary_local_work_id FROM archive_catalog_works WHERE id = 100').get()).toEqual({
        primary_local_work_id: 100
      });

      // Second copy for same Work cannot steal occupied post (test BOTH path mismatch AND true occupancy check)
      seedPostWithImage(db, 1002, 10, 'Alpha/SetA-Copy2', 10002);
      seedLocalWork(db, 101, 10, 100, 'SetA-Copy2', path.join('/vol1', 'Alpha', 'SetA-Copy2'));
      expect(() => identity.attachPost(101, 1001)).toThrow(/path/i);
      // Same exact normalized path on another local work row hits the explicit occupancy check (line 285)
      seedLocalWork(db, 102, 10, 100, 'SetA/', path.join('/vol1', 'Alpha', 'SetA'));
      expect(() => identity.attachPost(102, 1001)).toThrow(/already belongs to another local copy/i);
      db.prepare('DELETE FROM archive_catalog_local_works WHERE id = 102').run();
      identity.attachPost(101, 1002);
      expect(db.prepare('SELECT primary_local_work_id FROM archive_catalog_works WHERE id = 100').get()).toEqual({
        primary_local_work_id: 100
      });
    } finally {
      db.close();
    }
  });

  it('§4.1: ArchiveCatalogPipelineService attaches exact post_id on local-ingest target without title guessing or manual decisions', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-stage2-s41-exact-'));
    tempRoots.push(tempDir);
    const galleryRoot = path.join(tempDir, 'gallery');
    const targetDir = path.join(galleryRoot, 'Alpha', 'NO.007_Sanitized_Title');
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, '001.jpg'), Buffer.from('jpg'));

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedVolume(db, 1, galleryRoot, 'primary');
      seedCreator(db, 1, 'Alpha');
      // Two same-title Works under same creator — title guessing alone would be ambiguous!
      seedWork(db, 100, 1, 'Same Title');
      seedWork(db, 101, 1, 'Same Title');
      db.prepare(
        `INSERT INTO archive_catalog_collections (id, creator_id, source, source_collection_id, title, observed_at)
         VALUES (1, 1, 'costuan', 'col-1', 'Alpha Col', ?)`
      ).run(NOW);
      db.prepare(
        `INSERT INTO archive_catalog_source_works
         (id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, is_active, first_seen_at, last_seen_at)
         VALUES
         (10, 100, 1, 'costuan', 'NO.007', 7, 'NO.007', 'Same Title', 1, ?, ?),
         (11, 101, 1, 'costuan', 'NO.008', 8, 'NO.008', 'Same Title', 1, ?, ?)`
      ).run(NOW, NOW, NOW, NOW);
      db.prepare(
        `INSERT INTO archive_catalog_download_tasks
         (id, source_work_id, provider, target_root, target_relative_directory, target_filename, status, created_at, updated_at)
         VALUES (50, 10, 'baidu', ?, 'Alpha', '007.7z', 'downloaded', ?, ?)`
      ).run(path.join(tempDir, 'inbox'), NOW, NOW);

      // Indexed gallery folder & Post for the committed directory
      seedFolder(db, 10, 'alpha', 'Alpha', 1, 'normal');
      seedFolder(db, 11, 'no-007', 'Alpha/NO.007_Sanitized_Title', 1, 'carousel_source', 10);
      seedPostWithImage(db, 1001, 10, 'Alpha/NO.007_Sanitized_Title', 10001);

      const catalog = new ArchiveCatalogService(db);
      await catalog.reconcileLocalCreators({
        rootPath: galleryRoot,
        creators: [{ creatorId: 1, folderName: 'Alpha' }],
        workFolderName: 'NO.007_Sanitized_Title',
        exactWorkTarget: { workFolderName: 'NO.007_Sanitized_Title', workId: 100, sourceWorkId: 10 }
      });

      const localRow = db
        .prepare('SELECT id, work_id, post_id, match_status, identity_policy FROM archive_catalog_local_works WHERE relative_path = ?')
        .get('NO.007_Sanitized_Title') as {
        id: number;
        work_id: number;
        post_id: number | null;
        match_status: string;
        identity_policy: string;
      };
      expect(localRow).toMatchObject({
        work_id: 100,
        post_id: 1001,
        match_status: 'matched',
        // Phase 1 Stage A promotes attached matched local copies to manual identity without synthetic work_decisions.
        identity_policy: 'manual'
      });
      expect(
        db.prepare('SELECT primary_local_work_id, title_policy FROM archive_catalog_works WHERE id = 100').get()
      ).toEqual({
        primary_local_work_id: localRow.id,
        title_policy: 'manual'
      });
      // Preserves legacy no-manual-decision coverage (0 synthetic decision rows) and settles task 50
      // Preserves legacy no-manual-decision coverage (0 synthetic decision rows)
      expect(db.prepare('SELECT COUNT(*) AS cnt FROM archive_catalog_work_decisions').get()).toEqual({ cnt: 0 });
    } finally {
      db.close();
    }
  });

  it('§4.1 [P1-4]: full-creator interrupted-recovery rescan reserves exactWorkTarget.workId before alphabetically-earlier sibling directories', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-stage2-p14-sibling-order-'));
    tempRoots.push(tempDir);
    const galleryRoot = path.join(tempDir, 'gallery');
    const earlierSiblingDir = path.join(galleryRoot, 'Alpha', '001 Same Title');
    const exactTargetDir = path.join(galleryRoot, 'Alpha', 'NO.007 Same Title');
    await fs.mkdir(earlierSiblingDir, { recursive: true });
    await fs.mkdir(exactTargetDir, { recursive: true });
    await fs.writeFile(path.join(earlierSiblingDir, '001.jpg'), Buffer.from('jpg'));
    await fs.writeFile(path.join(exactTargetDir, '001.jpg'), Buffer.from('jpg'));

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedVolume(db, 1, galleryRoot, 'primary');
      seedCreator(db, 1, 'Alpha');
      seedWork(db, 100, 1, 'Same Title');
      db.prepare(
        `INSERT INTO archive_catalog_collections (id, creator_id, source, source_collection_id, title, observed_at)
         VALUES (1, 1, 'costuan', 'col-1', 'Alpha Col', ?)`
      ).run(NOW);
      db.prepare(
        `INSERT INTO archive_catalog_source_works
         (id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, is_active, first_seen_at, last_seen_at)
         VALUES (10, 100, 1, 'costuan', 'NO.007', 7, 'NO.007', 'Same Title', 1, ?, ?)`
      ).run(NOW, NOW);
      seedFolder(db, 10, 'alpha', 'Alpha', 1, 'normal');
      seedFolder(db, 11, 'no-007', 'Alpha/NO.007 Same Title', 1, 'carousel_source', 10);
      seedPostWithImage(db, 1001, 10, 'Alpha/NO.007 Same Title', 10001);

      const catalog = new ArchiveCatalogService(db);
      await catalog.reconcileLocalCreators({
        rootPath: galleryRoot,
        creators: [{ creatorId: 1, folderName: 'Alpha' }],
        exactWorkTarget: { workFolderName: 'NO.007 Same Title', workId: 100, sourceWorkId: 10 }
      });

      const exactRow = db
        .prepare('SELECT work_id, post_id, match_status FROM archive_catalog_local_works WHERE relative_path = ?')
        .get('NO.007 Same Title') as { work_id: number | null; post_id: number | null; match_status: string };
      const earlierRow = db
        .prepare('SELECT work_id, post_id, match_status FROM archive_catalog_local_works WHERE relative_path = ?')
        .get('001 Same Title') as { work_id: number | null; post_id: number | null; match_status: string };
      expect(exactRow).toEqual({ work_id: 100, post_id: 1001, match_status: 'matched' });
      expect(earlierRow.work_id).toBeNull();
      expect(earlierRow.match_status).toBe('ambiguous');
    } finally {
      db.close();
    }
  });

  // =========================================================================
  // §4.2: Unified 5-case conflict parity across all 5 modules + EXPLAIN check
  // =========================================================================
  it('§4.2: enforces consistent conflict boundaries across visibility predicate, resource catalog, tag projection, and upstream radar on all 5 synthetic cases', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedVolume(db, 1, '/vol1', 'vol1');
      seedVolume(db, 2, '/vol2', 'vol2');
      seedCreator(db, 1, 'Alpha');
      seedCreator(db, 2, 'Beta');
      // Allow testing defensive ambiguous gallery_folder_id guard on case (d2)
      db.exec('DROP INDEX IF EXISTS idx_catalog_folder_gallery_active');
      seedFolder(db, 10, 'alpha-v1', 'Alpha', 1, 'normal');
      seedFolder(db, 20, 'alpha-v2', 'Alpha-V2', 2, 'normal');
      seedFolder(db, 30, 'ambig-folder', 'Ambig', 1, 'normal');
      seedLocalFolder(db, 10, 1, 10, '/vol1', 'Alpha', { volumeId: 1 });
      // Cross-volume local creator folder (volume 1) pointing to gallery_folder_id=20 (volume 2) (case e)
      seedLocalFolder(db, 20, 1, 20, '/vol1', 'Alpha-V2', { volumeId: 1 });
      // Ambiguous gallery_folder_id=30 owned by both Creator 1 and Creator 2 (case d2)
      seedLocalFolder(db, 30, 1, 30, '/vol1', 'Ambig', { volumeId: 1 });
      seedLocalFolder(db, 31, 2, 30, '/vol1', 'Ambig-Owner2', { volumeId: 1 });

      // Case (a): Unique legacy path with trailing/backslash slash variant
      seedWork(db, 101, 1, 'Case A Unique');
      seedPostWithImage(db, 1001, 10, 'Alpha\\CaseA\\', 10001);
      seedLocalWork(db, 101, 10, 101, '/CaseA/', '/vol1/Alpha/CaseA');

      // Case (b): Inactive same-path legacy copy alongside active legacy copy -> active still resolves
      seedWork(db, 102, 1, 'Case B Active+Inactive');
      seedPostWithImage(db, 1002, 10, 'Alpha/CaseB', 10002);
      seedLocalWork(db, 102, 10, 102, 'CaseB', '/vol1/Alpha/CaseB', { isActive: 1 });
      seedLocalWork(db, 103, 10, null, '/CaseB/', '/vol1/Alpha/CaseB', { isActive: 0, matchStatus: 'unmatched' });

      // Case (c): Unowned active sibling competition on same normalized path under gallery_folder_id=10
      seedWork(db, 104, 1, 'Case C Unowned Sibling');
      seedPostWithImage(db, 1004, 10, 'Alpha/CaseC', 10004);
      seedLocalWork(db, 104, 10, 104, 'CaseC', '/vol1/Alpha/CaseC', { isActive: 1 });
      seedLocalWork(db, 105, 10, null, 'CaseC/', '/vol1/Alpha/CaseC', { isActive: 1, matchStatus: 'unmatched' });

      // Case (d1): Legacy copy pointing to a post explicitly occupied by another active copy
      seedWork(db, 106, 1, 'Case D1 Legacy Victim');
      seedWork(db, 107, 1, 'Case D1 Explicit Owner');
      seedPostWithImage(db, 1006, 10, 'Alpha/CaseD1', 10006);
      seedLocalWork(db, 106, 10, 106, 'CaseD1', '/vol1/Alpha/CaseD1', { postId: null });
      seedLocalWork(db, 107, 10, 107, 'CaseD1-Explicit', '/vol1/Alpha/CaseD1-Explicit', { postId: 1006 });

      // Case (d2): Explicit post_id on ambiguously owned gallery_folder_id=30 (non-primary copy MUST NOT hide Post)
      seedWork(db, 108, 1, 'Case D2 Ambig Folder');
      seedPostWithImage(db, 1008, 30, 'Ambig/CopyPrimary', 10008);
      seedPostWithImage(db, 1009, 30, 'Ambig/CopySecondary', 10009);
      seedLocalWork(db, 1081, 30, 108, 'CopyPrimary', '/vol1/Ambig/CopyPrimary', { postId: 1008 });
      seedLocalWork(db, 1082, 30, 108, 'CopySecondary', '/vol1/Ambig/CopySecondary', { postId: 1009 });
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = 1081 WHERE id = 108').run();

      // Case (e): Cross-volume directory (local_folder vol=1 vs gallery folder vol=2) — both legacy (109) and explicit (110, non-primary)
      seedWork(db, 109, 1, 'Case E Legacy CrossVol');
      seedPostWithImage(db, 1010, 20, 'Alpha-V2/CaseELegacy', 10010);
      seedLocalWork(db, 109, 20, 109, 'CaseELegacy', '/vol1/Alpha-V2/CaseELegacy', { postId: null });

      seedWork(db, 110, 1, 'Case E Explicit CrossVol');
      seedPostWithImage(db, 1011, 20, 'Alpha-V2/CaseEExp1', 10011);
      seedPostWithImage(db, 1012, 20, 'Alpha-V2/CaseEExp2', 10012);
      seedLocalWork(db, 1101, 20, 110, 'CaseEExp1', '/vol1/Alpha-V2/CaseEExp1', { postId: 1011 });
      seedLocalWork(db, 1102, 20, 110, 'CaseEExp2', '/vol1/Alpha-V2/CaseEExp2', { postId: 1012 });
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = 1101 WHERE id = 110').run();

      // Deleted legacy Post must never leak into resource-catalog fallback or media counts
      seedWork(db, 111, 1, 'Deleted Legacy Post');
      seedPostWithImage(db, 1013, 10, 'Alpha/DeletedPost', 10013, { deleted: 1 });
      seedLocalWork(db, 111, 10, 111, 'DeletedPost', '/vol1/Alpha/DeletedPost', { postId: null });

      // Non-hollow excludedLegacy test (P3 + P2-6):
      // Work 114 has explicit primary 1141 (Post 1014) + secondary legacy 1142 (Post 1015) contested by
      // an active unowned sibling 1143 under an UNMATCHED creator folder (match_status = 'unmatched') -> 1015 must NOT be excluded!
      seedLocalFolder(db, 15, null, 10, '/vol1', 'Alpha/', { volumeId: 1, matchStatus: 'unmatched' });
      seedWork(db, 114, 1, 'Case C Excluded Legacy Guard');
      seedPostWithImage(db, 1014, 10, 'Alpha/CaseCPrimary', 10014);
      seedPostWithImage(db, 1015, 10, 'Alpha/CaseCSecondary', 10015);
      seedLocalWork(db, 1141, 10, 114, 'CaseCPrimary', '/vol1/Alpha/CaseCPrimary', { postId: 1014 });
      seedLocalWork(db, 1142, 10, 114, 'CaseCSecondary', '/vol1/Alpha/CaseCSecondary', { postId: null });
      seedLocalWork(db, 1143, 15, null, 'CaseCSecondary/', '/vol1/Alpha/CaseCSecondary', { isActive: 1, matchStatus: 'unmatched' });
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = 1141 WHERE id = 114').run();

      // [P2-6] Legacy secondary copy pointing at a non-'normal' (carousel_source) gallery folder must NOT exclude Post 1016
      seedFolder(db, 40, 'carousel-dir', 'CarouselDir', 1, 'carousel_source');
      seedLocalFolder(db, 40, 1, 40, '/vol1', 'CarouselDir', { volumeId: 1 });
      seedWork(db, 115, 1, 'Case P2-6 Non-Normal Folder');
      seedPostWithImage(db, 1016, 40, 'CarouselDir/SecondaryUnderCarousel', 10016);
      seedLocalWork(db, 1151, 10, 115, 'P26Primary', '/vol1/Alpha/P26Primary', { postId: null });
      seedLocalWork(db, 1152, 40, 115, 'SecondaryUnderCarousel', '/vol1/CarouselDir/SecondaryUnderCarousel', { postId: null });
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = 1151 WHERE id = 115').run();

      // 1. Work tag projection parity
      const proj = getVisibleWorkPostProjection(db);
      expect(proj.postToWork.get(1001)?.workId).toBe(101); // (a) unique slash variant resolves
      expect(proj.postToWork.get(1002)?.workId).toBe(102); // (b) active beats inactive sibling
      expect(proj.postToWork.get(1004)).toBeUndefined(); // (c) unowned active sibling blocks
      expect(proj.postToWork.get(1006)?.workId).toBe(107); // (d1) explicit owner wins, legacy blocked
      expect(proj.postToWork.get(1008)).toBeUndefined(); // (d2) ambiguous folder blocks explicit
      expect(proj.postToWork.get(1009)).toBeUndefined(); // (d2)
      expect(proj.postToWork.get(1010)).toBeUndefined(); // (e) cross-volume legacy blocked
      expect(proj.postToWork.get(1011)).toBeUndefined(); // (e) cross-volume explicit blocked
      expect(proj.postToWork.get(1012)).toBeUndefined(); // (e) cross-volume explicit blocked

      // 2. Resource catalog builder parity (including deleted legacy exclusion)
      const snapshot = new ResourceCatalogBuilder(db).generate(1);
      const rowByWork = new Map(snapshot.page.items.map((r) => [r.workId, r]));
      expect(rowByWork.get(101)).toMatchObject({ primaryPostId: 1001, localState: 'indexed', imageCount: 1 });
      expect(rowByWork.get(102)).toMatchObject({ primaryPostId: 1002, localState: 'indexed', imageCount: 1 });
      expect(rowByWork.get(104)).toMatchObject({ primaryPostId: null, localState: 'unarranged', imageCount: null });
      expect(rowByWork.get(106)).toMatchObject({ primaryPostId: null, localState: 'unarranged', imageCount: null });
      expect(rowByWork.get(107)).toMatchObject({ primaryPostId: 1006, localState: 'indexed', imageCount: 1 });
      expect(rowByWork.get(108)).toMatchObject({ primaryPostId: null, localState: 'unarranged', imageCount: null });
      expect(rowByWork.get(109)).toMatchObject({ primaryPostId: null, localState: 'unarranged', imageCount: null });
      expect(rowByWork.get(110)).toMatchObject({ primaryPostId: null, localState: 'unarranged', imageCount: null });
      expect(rowByWork.get(111)).toMatchObject({ primaryPostId: null, localState: 'unarranged', imageCount: null });

      // 3. Work visibility predicate & excluded explicit/legacy post IDs parity
      const excludedExplicit = new Set(
        (db.prepare(buildExcludedExplicitPrimaryCopyPostIdsSql({ includeVolumeCheck: true })).all() as Array<{ postId: number }>).map(
          (r) => Number(r.postId)
        )
      );
      const excludedLegacy = new Set(
        (db.prepare(buildExcludedLegacyPrimaryCopyPostIdsSql({ includeVolumeCheck: true })).all() as Array<{ postId: number }>).map(
          (r) => Number(r.postId)
        )
      );
      // Conflicted explicit bindings (d2 ambiguous folder, e cross-volume) MUST NOT exclude posts 1009 or 1012
      expect(excludedExplicit.has(1009)).toBe(false);
      expect(excludedExplicit.has(1012)).toBe(false);
      // Secondary legacy Post 1015 contested by active unowned copy under an unmatched folder MUST NOT be excluded
      expect(excludedLegacy.has(1015)).toBe(false);
      // [P2-6] Legacy copy under non-'normal' (carousel_source) folder MUST NOT exclude Post 1016
      expect(excludedLegacy.has(1016)).toBe(false);
      const visibleIds = new Set(
        (
          db
            .prepare(`SELECT id FROM posts WHERE is_deleted = 0 AND is_trashed = 0 AND ${buildDefaultWorkCopySql('posts', { includeVolumeCheck: true })}`)
            .all() as Array<{ id: number }>
        ).map((r) => Number(r.id))
      );
      expect(visibleIds.has(1009)).toBe(true);
      expect(visibleIds.has(1012)).toBe(true);
      expect(visibleIds.has(1015)).toBe(true);
      expect(visibleIds.has(1016)).toBe(true);

      // 4. EXPLAIN QUERY PLAN check: no full SCAN on archive_catalog_local_works
      const planRows = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT id FROM posts WHERE folder_id = 10 AND is_deleted = 0 AND is_trashed = 0 AND ${buildDefaultWorkCopySql('posts', { includeVolumeCheck: true })}`
        )
        .all() as Array<{ detail: string }>;
      const planText = planRows.map((r) => r.detail).join('\n');
      expect(planText).not.toMatch(/SCAN archive_catalog_local_works\b/);

      // 5. Upstream radar parity: explicit unavailable primary NEVER silently promotes remaining secondary copy;
      //    cross-volume legacy copy NEVER gets canOneClickConfirm = true!
      seedWork(db, 120, 1, 'Explicit Unavailable Primary');
      seedPostWithImage(db, 1020, 10, 'Alpha/PrimaryOff', 10020);
      seedPostWithImage(db, 1021, 10, 'Alpha/SecondaryLive', 10021);
      seedLocalWork(db, 1201, 10, 120, 'PrimaryOff', '/vol1/Alpha/PrimaryOff', { postId: 1020, isActive: 0 });
      seedLocalWork(db, 1202, 10, 120, 'SecondaryLive', '/vol1/Alpha/SecondaryLive', { postId: 1021, isActive: 1 });
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = 1201 WHERE id = 120').run();

      db.prepare(
        `INSERT INTO upstream_sources (source, adapter_kind, display_name, enabled, active_domain, mirror_domains_json, updated_at)
         VALUES ('ecytt', 'wordpress_ecytt', 'Ecytt', 1, 'example.invalid', '["example.invalid"]', ?)`
      ).run(NOW);
      db.prepare(
        `INSERT INTO upstream_subscriptions (id, creator_id, source, source_collection_id, wp_post_id, collection_title, is_active, created_at, updated_at)
         VALUES (1, 1, 'ecytt', '100', 100, 'Alpha Sub', 1, ?, ?)`
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO upstream_catalog_entries
         (id, subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, media_summary, declared_images, declared_videos, declared_bytes, content_hash, is_active, first_seen_at, last_seen_at)
         VALUES
         (1, 1, 'ecytt', 'ord:1', 1, 'NO.001', 'NO.001 Explicit Unavailable Primary', 'Explicit Unavailable Primary', '1P', 1, 0, 2048, 'h1', 1, ?, ?),
         (2, 1, 'ecytt', 'ord:2', 2, 'NO.002', 'NO.002 Case E Legacy CrossVol', 'Case E Legacy CrossVol', '1P', 1, 0, 2048, 'h2', 1, ?, ?),
         (3, 1, 'ecytt', 'ord:3', 3, 'NO.003', 'NO.003 Case A Unique', 'Case A Unique', '1P', 1, 0, 2048, 'h3', 1, ?, ?)`
      ).run(NOW, NOW, NOW, NOW, NOW, NOW);

      const radar = new UpstreamRadarService(db);
      const rec = radar.getCreatorReconciliation(1, 'ecytt');
      const allBucketEntries = [
        ...rec.buckets.confirmedSatisfied,
        ...rec.buckets.likelyOwnedUnaccepted,
        ...rec.buckets.netMissing
      ];
      const ePrimaryOff = allBucketEntries.find((e) => e.entryKey === 'ord:1')!;
      expect(ePrimaryOff.canOneClickConfirm).toBe(false);
      expect(ePrimaryOff.recommendedLocalWorkId).toBeNull();
      // Secondary copy 1202 must NEVER be silently promoted
      expect(ePrimaryOff.candidates.every((c) => c.localWorkId !== 1202)).toBe(true);

      const eCrossVol = allBucketEntries.find((e) => e.entryKey === 'ord:2')!;
      expect(eCrossVol.canOneClickConfirm).toBe(false);

      const eUnique = allBucketEntries.find((e) => e.entryKey === 'ord:3')!;
      expect(eUnique.canOneClickConfirm).toBe(true);
      expect(eUnique.recommendedLocalWorkId).toBe(101);
    } finally {
      db.close();
    }
  });

  it('§4.2 [P2-4]: confirmLegacyLocalCoverageBatch blocks ambiguous folder owner on explicit post_id, non-primary copy, and unindexed post without media_trash_entries', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-stage2-p24-confirm-'));
    tempRoots.push(tempDir);
    const vol1Root = path.join(tempDir, 'vol1');
    const ambigDir = path.join(vol1Root, 'Ambig', 'CopyPrimary');
    const secondaryDir = path.join(vol1Root, 'Alpha', 'SecondaryLive');
    const deletedMediaDir = path.join(vol1Root, 'Alpha', 'DeletedMedia');
    await Promise.all([
      fs.mkdir(ambigDir, { recursive: true }),
      fs.mkdir(secondaryDir, { recursive: true }),
      fs.mkdir(deletedMediaDir, { recursive: true })
    ]);

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      db.exec('DROP INDEX IF EXISTS idx_catalog_folder_gallery_active');
      seedVolume(db, 1, vol1Root, 'vol1');
      seedCreator(db, 1, 'Alpha');
      seedCreator(db, 2, 'Beta');
      seedFolder(db, 10, 'alpha-v1', 'Alpha', 1, 'normal');
      seedFolder(db, 30, 'ambig-folder', 'Ambig', 1, 'normal');
      seedLocalFolder(db, 10, 1, 10, vol1Root, 'Alpha', { volumeId: 1 });
      seedLocalFolder(db, 30, 1, 30, vol1Root, 'Ambig', { volumeId: 1 });
      seedLocalFolder(db, 31, 2, 30, vol1Root, 'Ambig-Owner2', { volumeId: 1 });

      // 1. Ambiguous folder owner WITH explicit post_id
      seedWork(db, 108, 1, 'Ambig Explicit');
      seedPostWithImage(db, 1008, 30, 'Ambig/CopyPrimary', 10008);
      seedLocalWork(db, 1081, 30, 108, 'CopyPrimary', ambigDir, { postId: 1008 });

      // 2. Non-primary local copy when primary_local_work_id points elsewhere
      seedWork(db, 120, 1, 'Explicit Primary Work');
      seedPostWithImage(db, 1020, 10, 'Alpha/PrimaryOff', 10020);
      seedPostWithImage(db, 1021, 10, 'Alpha/SecondaryLive', 10021);
      seedLocalWork(db, 1201, 10, 120, 'PrimaryOff', path.join(vol1Root, 'Alpha', 'PrimaryOff'), { postId: 1020, isActive: 0 });
      seedLocalWork(db, 1202, 10, 120, 'SecondaryLive', secondaryDir, { postId: 1021, isActive: 1 });
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = 1201 WHERE id = 120').run();

      // 3. Explicit post_id whose image is deleted (tested after dropping media_trash_entries)
      seedWork(db, 130, 1, 'Deleted Media Explicit');
      seedPostWithImage(db, 1030, 10, 'Alpha/DeletedMedia', 10030);
      db.prepare('UPDATE images SET is_deleted = 1 WHERE id = 10030').run();
      seedLocalWork(db, 1301, 10, 130, 'DeletedMedia', deletedMediaDir, { postId: 1030, isActive: 1 });

      db.prepare(
        `INSERT INTO upstream_sources (source, adapter_kind, display_name, enabled, active_domain, mirror_domains_json, updated_at)
         VALUES ('ecytt', 'wordpress_ecytt', 'Ecytt', 1, 'example.invalid', '["example.invalid"]', ?)`
      ).run(NOW);
      db.prepare(
        `INSERT INTO upstream_subscriptions (id, creator_id, source, source_collection_id, wp_post_id, collection_title, is_active, created_at, updated_at)
         VALUES (1, 1, 'ecytt', '100', 100, 'Alpha Sub', 1, ?, ?)`
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO upstream_catalog_entries
         (id, subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, media_summary, declared_images, declared_videos, declared_bytes, content_hash, is_active, first_seen_at, last_seen_at)
         VALUES
         (1, 1, 'ecytt', 'ord:1', 1, 'NO.001', 'NO.001 Ambig Explicit', 'Ambig Explicit', '1P', 1, 0, 2048, 'h1', 1, ?, ?),
         (2, 1, 'ecytt', 'ord:2', 2, 'NO.002', 'NO.002 Explicit Primary Work', 'Explicit Primary Work', '1P', 1, 0, 2048, 'h2', 1, ?, ?),
         (3, 1, 'ecytt', 'ord:3', 3, 'NO.003', 'NO.003 Deleted Media Explicit', 'Deleted Media Explicit', '1P', 1, 0, 2048, 'h3', 1, ?, ?)`
      ).run(NOW, NOW, NOW, NOW, NOW, NOW);

      const radar = new UpstreamRadarService(db);
      expect(() =>
        radar.confirmLegacyLocalCoverageBatch(1, {
          source: 'ecytt',
          requestKey: 'req-p24-1',
          items: [{ entryId: 1, localWorkId: 1081 }]
        })
      ).toThrow(/多博主归属冲突/);

      expect(() =>
        radar.confirmLegacyLocalCoverageBatch(1, {
          source: 'ecytt',
          requestKey: 'req-p24-2',
          items: [{ entryId: 2, localWorkId: 1202 }]
        })
      ).toThrow(/非主副本/);

      db.exec('DROP TABLE media_trash_entries');
      expect(() =>
        radar.confirmLegacyLocalCoverageBatch(1, {
          source: 'ecytt',
          requestKey: 'req-p24-3',
          items: [{ entryId: 3, localWorkId: 1301 }]
        })
      ).toThrow(/有效媒体索引/);
    } finally {
      db.close();
    }
  });

  it('§4.2: galleryService.getCanonicalCreatorWork never leaks prior resolvedWorkId on explicit conflict and keeps valid legacy direct links readable', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-stage2-s42-gallery-'));
    tempRoots.push(tempDir);
    const dbDir = path.join(tempDir, 'db');
    const galleryDir = path.join(tempDir, 'gallery');
    const backupsDir = path.join(tempDir, 'backups');
    await fs.mkdir(galleryDir, { recursive: true });
    await fs.mkdir(dbDir, { recursive: true });
    await fs.mkdir(backupsDir, { recursive: true });

    vi.stubEnv('GALLERY_ROOT', galleryDir);
    vi.stubEnv('DB_DIR', dbDir);
    vi.stubEnv('THUMBNAILS_DIR', path.join(tempDir, 'thumbs'));
    vi.stubEnv('PREVIEWS_DIR', path.join(tempDir, 'previews'));
    vi.stubEnv('BACKUP_ROOT', backupsDir);
    vi.stubEnv('NODE_ENV', 'test');

    vi.resetModules();
    const { databaseManager } = await import('../src/db/database.js');
    const { storageService } = await import('../src/services/storage-service.js');
    const { galleryService } = await import('../src/services/gallery-service.js');
    const { WorkTagService } = await import('../src/services/work-tag-service.js');

    try {
      storageService.refreshAvailability();
      const db = databaseManager.connection;
      seedVolume(db, 2, path.join(tempDir, 'vol2'), 'vol2');
      seedCreator(db, 1, 'Alpha');
      seedCreator(db, 2, 'Beta');
      seedFolder(db, 10, 'alpha', 'Alpha', 1, 'normal');
      seedFolder(db, 20, 'alpha-v2', 'Alpha-V2', 2, 'normal');
      seedLocalFolder(db, 10, 1, 10, galleryDir, 'Alpha', { volumeId: 1 });
      seedLocalFolder(db, 20, 1, 20, galleryDir, 'Alpha-V2', { volumeId: 1 });

      // 1. Valid legacy direct link (post_id IS NULL)
      seedWork(db, 101, 1, 'Valid Legacy');
      seedPostWithImage(db, 1001, 10, 'Alpha/ValidLegacy', 10001);
      seedLocalWork(db, 101, 10, 101, 'ValidLegacy', path.join(galleryDir, 'Alpha', 'ValidLegacy'), { postId: null });

      // 2. Explicit association conflict: inactive explicit lw (post_id = 1002) while active same-path legacy copy exists
      seedWork(db, 102, 1, 'Explicit Conflict Inactive');
      seedPostWithImage(db, 1002, 10, 'Alpha/ConflictInactive', 10002);
      seedLocalWork(db, 102, 10, 102, 'ConflictInactive', path.join(galleryDir, 'Alpha', 'ConflictInactive'), {
        postId: 1002,
        isActive: 0
      });
      seedLocalWork(db, 1022, 10, 102, 'ConflictInactive/', path.join(galleryDir, 'Alpha', 'ConflictInactive'), {
        postId: null,
        isActive: 1
      });

      // 3. Explicit association conflict: cross-volume explicit lw (local_folder vol=1 vs folder vol=2)
      seedWork(db, 103, 1, 'Explicit Conflict CrossVol');
      seedPostWithImage(db, 1003, 20, 'Alpha-V2/ConflictCrossVol', 10003);
      seedLocalWork(db, 103, 20, 103, 'ConflictCrossVol', path.join(galleryDir, 'Alpha-V2', 'ConflictCrossVol'), {
        postId: 1003,
        isActive: 1
      });

      // 4. Explicit association conflict: wrong creator explicit lw (work belongs to Creator 2)
      seedWork(db, 104, 2, 'Explicit Conflict WrongCreator');
      seedPostWithImage(db, 1004, 10, 'Alpha/ConflictWrongCreator', 10004);
      seedLocalWork(db, 104, 10, 104, 'ConflictWrongCreator', path.join(galleryDir, 'Alpha', 'ConflictWrongCreator'), {
        postId: 1004,
        isActive: 1
      });

      const tagService = new WorkTagService(() => db);
      const tag = tagService.createTag({ namespace: 'theme', displayName: 'Sample Tag' });
      tagService.attachTagsToWork(101, { tagIds: [tag.id] });
      tagService.attachTagsToWork(102, { tagIds: [tag.id] });
      tagService.attachTagsToWork(103, { tagIds: [tag.id] });

      // Valid legacy direct link keeps readable media, resolvedWorkId & workTags, canonicalWorkRemovable=false
      const legacyDetail = galleryService.getCanonicalCreatorWork(1, 1001);
      expect(legacyDetail).not.toBeNull();
      expect(legacyDetail!.canonicalWorkId).toBeUndefined();
      expect(legacyDetail!.canonicalWorkRemovable).toBe(false);
      expect(legacyDetail!.resolvedWorkId).toBe(101);
      expect(legacyDetail!.workTags).toHaveLength(1);

      // All 3 explicit conflicts keep media readable, omit resolvedWorkId & canonicalWorkId (zero leak!), workTags=[]
      for (const conflictPostId of [1002, 1003, 1004]) {
        const conflictDetail = galleryService.getCanonicalCreatorWork(1, conflictPostId);
        expect(conflictDetail, `post ${conflictPostId}`).not.toBeNull();
        expect(conflictDetail!.canonicalWorkId, `post ${conflictPostId}`).toBeUndefined();
        expect(conflictDetail!.canonicalWorkRemovable, `post ${conflictPostId}`).toBe(false);
        expect(conflictDetail!.resolvedWorkId, `post ${conflictPostId}`).toBeUndefined();
        expect(conflictDetail!.workTags, `post ${conflictPostId}`).toEqual([]);
      }
    } finally {
      databaseManager.close();
    }
  });

  it('Post-PR71 E03: getGalleryStatistics enforces local.volume_id = folder.volume_id on explicit post_id copies in parity with catalog & tag projection', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    try {
      seedVolume(db, 1, '/lib-v1', 'primary');
      seedVolume(db, 2, '/lib-v2', 'secondary');
      seedCreator(db, 1, 'CrossVolCreator');
      seedFolder(db, 10, 'cross-vol-v1', 'CrossVolCreator', 1);
      seedFolder(db, 20, 'cross-vol-v2', 'CrossVolCreator-V2', 2);

      // Post 101 lives on Volume 1 (folder 10), Posts 201 & 202 live on Volume 2 (folder 20)
      seedPostWithImage(db, 101, 10, 'CrossVolCreator/ValidSet', 1001);
      seedPostWithImage(db, 201, 20, 'CrossVolCreator-V2/DriftedSet', 2001);
      seedPostWithImage(db, 202, 20, 'CrossVolCreator-V2/DriftedSet2', 2002);

      // Valid local creator folder on Volume 1 matching folder 10 (volume_id=1)
      seedLocalFolder(db, 100, 1, 10, '/lib-v1', 'CrossVolCreator', { volumeId: 1 });
      // Cross-volume drifted local creator folder: points to gallery_folder_id=20 (which is on vol 2)
      // while local.volume_id is mismatched as 1!
      seedLocalFolder(db, 200, 1, 20, '/lib-v1', 'CrossVolCreator-Drift', { volumeId: 1 });

      // Work 1: explicit primary is a cross-volume mismatched copy (post_id = 201) -> excluded by ALL 3 readers!
      seedWork(db, 1, 1, 'Drifted Only Work', null);
      seedLocalWork(db, 11, 200, 1, 'DriftedSet', 'CrossVolCreator-V2/DriftedSet', { postId: 201 });
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = 11 WHERE id = 1').run();

      // Work 2: valid explicit primary copy (post 101, 1 photo) -> indexed and counted by ALL 3 readers!
      seedWork(db, 2, 1, 'Valid Explicit Primary Work', null);
      seedLocalWork(db, 21, 100, 2, 'ValidSet', 'CrossVolCreator/ValidSet', { postId: 101 });
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = 21 WHERE id = 2').run();

      // P2-1 non-vacuous checkpoint BEFORE Work 3 exists: Work 1 (cross-volume drifted explicit primary)
      // MUST be excluded (reverting gallery-statistics-repository.ts would leak Work 1 as {works: 2, photos: 2}).
      expect(getGalleryStatistics(db)).toEqual({ creators: 1, works: 1, photos: 1 });

      // Work 3: primary_local_work_id IS NULL, 1 valid copy (post 102 with 2 photos) + 1 cross-volume drifted copy (post 202 with 1 photo) ->
      // cross-volume copy must NOT inflate viable_copy_count to 2 and shadow the sole valid copy!
      // Distinct photo counts (Work 1 = 1 photo, Work 2 = 1 photo, Work 3 = 2 photos) prevent any +1/-1 self-cancellation.
      seedPostWithImage(db, 102, 10, 'CrossVolCreator/ValidSoleSet', 1002);
      db.prepare(
        `INSERT INTO images (id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path, is_deleted, is_trashed, created_at, updated_at)
         VALUES (1003, 10, '002.jpg', '.jpg', 'CrossVolCreator/ValidSoleSet/002.jpg', '/lib/CrossVolCreator/ValidSoleSet/002.jpg', 2048, 800, 1200, 'image', 'image/jpeg', 'fp-1003', 1700000001003, ?, 1700000102, 't/1003.webp', 'p/1003.webp', 0, 0, ?, ?)`
      ).run(NOW, NOW, NOW);
      db.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (102, 1003, 2)').run();
      seedWork(db, 3, 1, 'Valid Sole Plus Drift Work', null);
      seedLocalWork(db, 31, 100, 3, 'ValidSoleSet', 'CrossVolCreator/ValidSoleSet', { postId: 102 });
      seedLocalWork(db, 32, 200, 3, 'DriftedSet2', 'CrossVolCreator-V2/DriftedSet2', { postId: 202 });

      const stats = getGalleryStatistics(db);
      const projection = getVisibleWorkPostProjection(db);
      const catalogSnapshot = new ResourceCatalogBuilder(db).generate(1);
      const catalogWork1 = catalogSnapshot.page.items.find((item) => item.workId === 1);
      const catalogWork2 = catalogSnapshot.page.items.find((item) => item.workId === 2);

      // Work 1 (cross-volume mismatched explicit copy) is excluded by ALL 3 readers;
      // Work 2 is indexed by ALL 3 readers; Work 3 is counted via sole valid copy by both stats & tag projection.
      expect(catalogWork1?.localState).toBe('unarranged');
      expect(catalogWork1?.primaryPostId).toBeNull();
      expect(catalogWork2?.localState).toBe('indexed');
      expect(catalogWork2?.primaryPostId).toBe(101);
      expect(projection.postToWork.get(201)).toBeUndefined();
      expect(projection.postToWork.get(202)).toBeUndefined();
      expect(projection.postToWork.get(101)?.workId).toBe(2);
      expect(projection.postToWork.get(102)?.workId).toBe(3);
      expect(stats).toEqual({ creators: 1, works: 2, photos: 3 });
    } finally {
      db.close();
    }
  });
});
