import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import { ArchiveCatalogService } from '../src/services/archive-catalog-service.js';
import { ArchiveDownloadTaskService } from '../src/services/archive-download-task-service.js';
import {
  ArchiveLocalFulfillmentService,
  acquisitionHeldSql,
  fulfillmentValidSql,
  insufficientLocalMediaHoldSql,
  legacyLocalCoverageSql,
  sourceNeedsAcquisitionSql
} from '../src/services/archive-local-fulfillment-service.js';
import { seedCreators } from './creator-fixtures.js';

describe('archive empty-dir / attachment-only / trashed / unindexed LocalWork fulfillment guard (§4.5)', () => {
  let db: DatabaseSync;
  let root: string;
  let galleryRoot: string;
  let inboxRoot: string;
  let catalog: ArchiveCatalogService;
  let tasks: ArchiveDownloadTaskService;
  let creatorId: number;
  let seq = 0;

  beforeEach(async () => {
    seq = 0;
    db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'empty-dir-fulfillment-guard-'));
    galleryRoot = path.join(root, 'gallery');
    inboxRoot = path.join(root, 'inbox');
    await fs.mkdir(galleryRoot, { recursive: true });
    await fs.mkdir(inboxRoot, { recursive: true });
    const resolvedGallery = path.resolve(galleryRoot);
    db.prepare(
      `UPDATE storage_volumes
       SET root_path = ?, canonical_root_key = ?
       WHERE id = 1 AND root_path = '__PENDING_PRIMARY_BOOTSTRAP__'`
    ).run(resolvedGallery, resolvedGallery.toLowerCase());
    catalog = new ArchiveCatalogService(db);
    tasks = new ArchiveDownloadTaskService(db);
    seedCreators(db, [{ name: 'Synthetic', preference: 'liked', rating: 'R15' }]);
    creatorId = (
      db.prepare("SELECT id FROM archive_catalog_creators WHERE canonical_name = 'Synthetic'").get() as { id: number }
    ).id;
  });

  afterEach(async () => {
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  function importSourceWorks(labels: string[]) {
    catalog.importCostuanRecord({
      creatorName: 'Synthetic',
      costuan: {
        postId: 'guard-col',
        title: `Synthetic COSPLAY写真合集[${labels.length}套][持续更新]`,
        works: labels.map((label, index) => ({
          order: index + 1,
          sourceOrder: `NO.${String(index + 1).padStart(3, '0')}`,
          label
        }))
      },
      baidu: {
        sourceFolderName: 'guard-col',
        destinationPath: '我的网盘/cos图集',
        status: 'saved'
      }
    });
    return db.prepare(
      `SELECT id, work_id, source_order, source_title
       FROM archive_catalog_source_works
       ORDER BY source_order`
    ).all() as Array<{ id: number; work_id: number; source_order: number; source_title: string }>;
  }

  function insertDownloadTask(
    sourceWorkId: number,
    order: number,
    status: 'pending' | 'claimed' | 'failed' | 'staged',
    extra: { claimedBy?: string | null; claimedAt?: string | null; lastError?: string | null } = {}
  ): number {
    const filename = `${String(order).padStart(3, '0')}.7z`;
    return Number(
      db.prepare(
        `INSERT INTO archive_catalog_download_tasks (
           source_work_id, provider, target_root, target_relative_directory, target_filename,
           status, claimed_by, claimed_at, last_error, created_at, updated_at
         ) VALUES (?, 'baidu', ?, 'Synthetic', ?, ?, ?, ?, ?, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`
      ).run(
        sourceWorkId,
        inboxRoot,
        filename,
        status,
        extra.claimedBy ?? null,
        extra.claimedAt ?? null,
        extra.lastError ?? null
      ).lastInsertRowid
    );
  }

  function insertIndexedPostAndMedia(options: {
    creatorFolderPath?: string;
    workSourcePath: string;
    volumeId?: number;
    mediaType?: 'image' | 'video';
    filename?: string;
    postDeleted?: number;
    postDeletedAt?: string | null;
    postTrashed?: number;
    imageDeleted?: number;
    imageDeletedAt?: string | null;
    imageTrashed?: number;
    attachPostItem?: boolean;
    activeTrashEntry?: boolean;
    ownerFolderId?: number;
    imageVolumeId?: number;
  }) {
    const volumeId = options.volumeId ?? 1;
    const creatorFolderPath = options.creatorFolderPath ?? 'Synthetic';
    let ownerFolderId = options.ownerFolderId;
    if (ownerFolderId === undefined) {
      const existingOwner = db.prepare(
        "SELECT id FROM folders WHERE folder_path = ? AND volume_id = ? AND role = 'normal'"
      ).get(creatorFolderPath, volumeId) as { id: number } | undefined;
      ownerFolderId = existingOwner?.id ?? Number(
        db.prepare(
          "INSERT INTO folders(slug, name, folder_path, volume_id, role) VALUES (?, ?, ?, ?, 'normal')"
        ).run(`owner-${++seq}`, path.basename(creatorFolderPath), creatorFolderPath, volumeId).lastInsertRowid
      );
    }
    const imageVolumeId = options.imageVolumeId ?? volumeId;
    const workFolderSlug = `work-folder-${++seq}`;
    const workFolderId = Number(
      db.prepare(
        "INSERT INTO folders(slug, name, folder_path, volume_id, role, carousel_owner_folder_id) VALUES (?, ?, ?, ?, 'carousel_source', ?)"
      ).run(
        workFolderSlug,
        path.basename(options.workSourcePath),
        `${options.workSourcePath}#${seq}`,
        imageVolumeId,
        ownerFolderId
      ).lastInsertRowid
    );
    const postId = Number(
      db.prepare(
        `INSERT INTO posts(folder_id, source_path, post_type, sort_timestamp, is_deleted, deleted_at, is_trashed, trashed_at)
         VALUES (?, ?, 'single', 1700000000000, ?, ?, ?, ?)`
      ).run(
        ownerFolderId,
        options.workSourcePath,
        options.postDeleted ?? 0,
        options.postDeletedAt ?? null,
        options.postTrashed ?? 0,
        options.postTrashed ? '2026-09-02T00:00:00.000Z' : null
      ).lastInsertRowid
    );
    const mediaType = options.mediaType ?? 'image';
    const filename = options.filename ?? (mediaType === 'video' ? 'clip.mp4' : '01.jpg');
    const ext = path.extname(filename).slice(1) || 'jpg';
    const relPath = `${options.workSourcePath}/${filename}#${seq}`;
    const imageId = Number(
      db.prepare(
        `INSERT INTO images(
           folder_id, filename, extension, relative_path, absolute_path, file_size,
           width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms,
           first_seen_at, sort_timestamp, thumbnail_path, preview_path,
           is_deleted, deleted_at, is_trashed, trashed_at
         ) VALUES (?, ?, ?, ?, ?, 1024, 100, 100, ?, ?, ?, 1000, '2026-09-01', 1700000000000, 't.webp', 'p.webp', ?, ?, ?, ?)`
      ).run(
        workFolderId,
        filename,
        ext,
        relPath,
        path.join(galleryRoot, relPath),
        mediaType,
        mediaType === 'video' ? 'video/mp4' : 'image/jpeg',
        `fp-${seq}`,
        options.imageDeleted ?? 0,
        options.imageDeletedAt ?? null,
        options.imageTrashed ?? 0,
        options.imageTrashed ? '2026-09-02T00:00:00.000Z' : null
      ).lastInsertRowid
    );
    if (options.attachPostItem !== false) {
      db.prepare('INSERT INTO post_items(post_id, image_id, position) VALUES (?, ?, 1)').run(postId, imageId);
    }
    if (options.activeTrashEntry) {
      db.prepare(
        `INSERT INTO media_trash_entries(
           image_id, post_id, original_position, original_post_type,
           original_order_json, original_file_identity, active, trashed_at
         ) VALUES (?, ?, 1, 'single', '[]', 'id-1', 1, '2026-09-02T00:00:00.000Z')`
      ).run(imageId, postId);
    }
    return { ownerFolderId, workFolderId, postId, imageId };
  }

  function evalSourceFlags(sourceWorkId: number) {
    return db.prepare(
      `SELECT
         ${legacyLocalCoverageSql('s')} AS legacy_covered,
         ${sourceNeedsAcquisitionSql('s')} AS needs_acquisition,
         ${acquisitionHeldSql('s')} AS acquisition_held
       FROM archive_catalog_source_works s
       WHERE s.id = ?`
    ).get(sourceWorkId) as { legacy_covered: number; needs_acquisition: number; acquisition_held: number };
  }

  it('guards pre-existing active matched empty LocalWork (image_count=0, video_count=0, post_id=NULL) across pending/claimed/failed tasks and prevents blind redownload', () => {
    const sources = importSourceWorks(['Alpha Empty', 'Beta Empty', 'Gamma Empty', 'Delta Empty NoTask']);

    const localFolderId = Number(
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(
           volume_id, creator_id, root_path, relative_path, absolute_path, folder_name,
           match_status, match_method, is_active, scanned_at
         ) VALUES (1, ?, ?, 'Synthetic', ?, 'Synthetic', 'matched', 'normalized-alias', 1, '2026-09-01')`
      ).run(creatorId, galleryRoot, path.join(galleryRoot, 'Synthetic')).lastInsertRowid
    );

    for (const s of sources) {
      const dirName = `Synthetic NO.${String(s.source_order).padStart(3, '0')} ${s.source_title}`;
      db.prepare(
        `INSERT INTO archive_catalog_local_works(
           local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name,
           image_count, video_count, total_bytes, match_status, match_method, is_active, scanned_at
         ) VALUES (?, ?, NULL, ?, ?, ?, 0, 0, 0, 'matched', 'shared-exact-title', 1, '2026-09-01')`
      ).run(localFolderId, s.work_id, dirName, path.join(galleryRoot, 'Synthetic', dirName), dirName);
    }

    const pendingTaskId = insertDownloadTask(sources[0].id, 1, 'pending');
    const claimedTaskId = insertDownloadTask(sources[1].id, 2, 'claimed', {
      claimedBy: 'worker-live',
      claimedAt: '2026-09-01T01:00:00.000Z'
    });
    const failedTaskId = insertDownloadTask(sources[2].id, 3, 'failed', {
      lastError: 'network timeout 504'
    });
    const tasksBefore = db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all();

    for (const s of sources) {
      expect(evalSourceFlags(s.id)).toEqual({
        legacy_covered: 0,
        needs_acquisition: 1,
        acquisition_held: 1
      });
    }

    // planMissing must NEITHER reconcile pending/claimed/failed to ingested NOR create a blind redownload for Delta.
    expect(tasks.planMissing({ targetRoot: inboxRoot })).toMatchObject({
      created: 0,
      reconciledLocal: 0,
      removedOutOfScope: 0
    });
    expect(db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all()).toEqual(tasksBefore);

    // Verify claimer and error remain intact and surfaced as review_required.
    expect(tasks.get(pendingTaskId)).toMatchObject({ status: 'pending', acquisitionState: 'review_required' });
    expect(tasks.get(claimedTaskId)).toMatchObject({
      status: 'claimed',
      claimedBy: 'worker-live',
      claimedAt: '2026-09-01T01:00:00.000Z',
      acquisitionState: 'review_required'
    });
    expect(tasks.get(failedTaskId)).toMatchObject({
      status: 'failed',
      lastError: 'network timeout 504',
      acquisitionState: 'review_required'
    });

    // Claiming must not blindly redownload or reconcile these held tasks;
    // add a genuinely missing control work to prove claim() itself is unblocked.
    catalog.importCostuanRecord({
      creatorName: 'Synthetic',
      costuan: {
        postId: 'control-col',
        title: 'Synthetic COSPLAY写真合集[1套][持续更新]',
        works: [{ order: 1, sourceOrder: 'NO.001', label: 'Control Missing Work' }]
      },
      baidu: {
        sourceFolderName: 'control-col',
        destinationPath: '我的网盘/cos图集',
        status: 'saved'
      }
    });
    const controlSource = db.prepare(
      "SELECT id FROM archive_catalog_source_works WHERE source_title = 'Control Missing Work'"
    ).get() as { id: number };
    expect(tasks.planMissing({ targetRoot: inboxRoot })).toMatchObject({ created: 1, reconciledLocal: 0 });
    const claimedControl = tasks.claim({ workerId: 'worker-2', limit: 10 });
    expect(claimedControl.map((task) => task.sourceWorkId)).toEqual([controlSource.id]);
    expect(() => tasks.claim({ workerId: 'worker-2', seedTaskId: pendingTaskId })).toThrow(/复核/);
    expect(() => tasks.reconcileReviewedLocalTask(pendingTaskId, creatorId)).toThrow();
    expect(
      db.prepare('SELECT * FROM archive_catalog_download_tasks WHERE source_work_id <> ? ORDER BY id').all(controlSource.id)
    ).toEqual(tasksBefore);

    // Reconciliation report must also treat empty directories as missing rather than matched/fulfilled
    // (4 empty-dir source works + 1 control missing source work = 5 missing, 0 matched).
    const report = catalog.buildReconciliationReport(galleryRoot);
    expect(report.summary).toMatchObject({ remoteWorks: 5, matchedWorks: 0, missingWorks: 5 });
  });

  it('routes freshly scanned empty directories via reconcileLocalRoot to pending-review, holds tasks without redownload, and recovers once real media is indexed', async () => {
    const [s1, s2] = importSourceWorks(['Fresh Empty One', 'Fresh Empty NoTask']);
    const dir1 = path.join(galleryRoot, 'Synthetic', 'Synthetic NO.001 Fresh Empty One');
    const dir2 = path.join(galleryRoot, 'Synthetic', 'Synthetic NO.002 Fresh Empty NoTask');
    await fs.mkdir(dir1, { recursive: true });
    await fs.mkdir(dir2, { recursive: true });

    const pendingTaskId = insertDownloadTask(s1.id, 1, 'pending');
    const tasksBefore = db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all();

    expect(await catalog.reconcileLocalRoot(galleryRoot)).toMatchObject({
      matchedWorks: 0,
      ambiguousWorks: 2,
      unmatchedWorks: 0
    });
    expect(
      db.prepare('SELECT work_id, match_status, match_method FROM archive_catalog_local_works ORDER BY id').all()
    ).toEqual([
      { work_id: null, match_status: 'ambiguous', match_method: 'empty-directory-media-review' },
      { work_id: null, match_status: 'ambiguous', match_method: 'empty-directory-media-review' }
    ]);

    expect(evalSourceFlags(s1.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
    expect(evalSourceFlags(s2.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
    expect(tasks.planMissing({ targetRoot: inboxRoot })).toMatchObject({ created: 0, reconciledLocal: 0 });
    expect(db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all()).toEqual(tasksBefore);
    expect(tasks.get(pendingTaskId)).toMatchObject({ status: 'pending', acquisitionState: 'review_required' });
    expect(tasks.claim({ workerId: 'worker-empty', limit: 10 })).toEqual([]);

    // Once real media is placed in dir1 and indexed, reconciliation resolves cleanly and fulfills s1.
    await fs.writeFile(path.join(dir1, '01.jpg'), 'real-media');
    insertIndexedPostAndMedia({ workSourcePath: 'Synthetic/Synthetic NO.001 Fresh Empty One' });
    expect(await catalog.reconcileLocalRoot(galleryRoot)).toMatchObject({ matchedWorks: 1, ambiguousWorks: 1 });
    expect(evalSourceFlags(s1.id)).toEqual({ legacy_covered: 1, needs_acquisition: 0, acquisition_held: 0 });
    expect(evalSourceFlags(s2.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
    expect(tasks.planMissing({ targetRoot: inboxRoot })).toMatchObject({ created: 0, reconciledLocal: 1 });
    expect(tasks.get(pendingTaskId)?.status).toBe('ingested');
  });

  it('does NOT auto-fulfill attachment-only directories (.txt/.nfo, 0 media) and prevents blind redownload', async () => {
    const [s1, s2] = importSourceWorks(['Attach One', 'Attach Two']);
    for (const s of [s1, s2]) {
      const dir = path.join(galleryRoot, 'Synthetic', `Synthetic NO.${String(s.source_order).padStart(3, '0')} ${s.source_title}`);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'readme.txt'), 'advertisement text');
      await fs.writeFile(path.join(dir, 'info.nfo'), 'metadata attachment');
    }
    expect(await catalog.reconcileLocalRoot(galleryRoot)).toMatchObject({ matchedWorks: 0, ambiguousWorks: 2 });

    const localRow = db.prepare(
      'SELECT work_id, match_status, match_method, image_count, video_count, advertisement_file_count, other_file_count, post_id FROM archive_catalog_local_works ORDER BY id LIMIT 1'
    ).get();
    expect(localRow).toEqual({
      work_id: null,
      match_status: 'ambiguous',
      match_method: 'empty-directory-media-review',
      image_count: 0,
      video_count: 0,
      advertisement_file_count: 1,
      other_file_count: 1,
      post_id: null
    });

    const failedTaskId = insertDownloadTask(s1.id, 1, 'failed', { lastError: 'checksum mismatch' });
    const before = db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all();

    expect(evalSourceFlags(s1.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
    expect(evalSourceFlags(s2.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
    expect(tasks.planMissing({ targetRoot: inboxRoot })).toMatchObject({ created: 0, reconciledLocal: 0 });
    expect(db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all()).toEqual(before);
    expect(tasks.get(failedTaskId)).toMatchObject({
      status: 'failed',
      lastError: 'checksum mismatch',
      acquisitionState: 'review_required'
    });
    expect(tasks.claim({ workerId: 'worker-x', limit: 10 })).toEqual([]);
  });

  it('does NOT auto-fulfill when the last indexed media was moved to trash (is_deleted=1 / deleted_at / is_trashed=1)', async () => {
    const [sExplicitDeleted, sLegacyTrashed, sDeletedAtOnly] = importSourceWorks([
      'Trashed Explicit',
      'Trashed Legacy',
      'DeletedAt Legacy'
    ]);

    const dirs = [sExplicitDeleted, sLegacyTrashed, sDeletedAtOnly].map(
      (s) => `Synthetic NO.${String(s.source_order).padStart(3, '0')} ${s.source_title}`
    );
    for (const dirName of dirs) {
      const full = path.join(galleryRoot, 'Synthetic', dirName);
      await fs.mkdir(full, { recursive: true });
      await fs.writeFile(path.join(full, '01.jpg'), 'synthetic');
    }

    // Seed indexed posts whose last image has been moved to trash / soft-deleted.
    const explicit = insertIndexedPostAndMedia({
      workSourcePath: `Synthetic/${dirs[0]}`,
      postDeleted: 1,
      postDeletedAt: '2026-09-02T00:00:00.000Z',
      postTrashed: 1,
      imageDeleted: 1,
      imageDeletedAt: '2026-09-02T00:00:00.000Z',
      imageTrashed: 1,
      attachPostItem: false,
      activeTrashEntry: true
    });
    insertIndexedPostAndMedia({
      workSourcePath: `Synthetic/${dirs[1]}`,
      ownerFolderId: explicit.ownerFolderId,
      postDeleted: 0,
      imageDeleted: 1,
      imageDeletedAt: '2026-09-02T00:00:00.000Z',
      imageTrashed: 1,
      attachPostItem: true,
      activeTrashEntry: true
    });
    insertIndexedPostAndMedia({
      workSourcePath: `Synthetic/${dirs[2]}`,
      ownerFolderId: explicit.ownerFolderId,
      postDeleted: 0,
      imageDeleted: 0,
      imageDeletedAt: '2026-09-02T00:00:00.000Z',
      imageTrashed: 0,
      attachPostItem: true
    });

    await catalog.reconcileLocalRoot(galleryRoot);
    db.prepare('UPDATE archive_catalog_local_works SET post_id = ? WHERE work_id = ?').run(explicit.postId, sExplicitDeleted.work_id);

    const t1 = insertDownloadTask(sExplicitDeleted.id, 1, 'pending');
    const t2 = insertDownloadTask(sLegacyTrashed.id, 2, 'claimed', { claimedBy: 'worker-trash' });
    // Leave sDeletedAtOnly without an existing task to verify no blind auto-redownload.
    const before = db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all();

    for (const s of [sExplicitDeleted, sLegacyTrashed, sDeletedAtOnly]) {
      expect(evalSourceFlags(s.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
    }
    expect(tasks.planMissing({ targetRoot: inboxRoot })).toMatchObject({ created: 0, reconciledLocal: 0 });
    expect(db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all()).toEqual(before);
    expect(tasks.get(t1)?.status).toBe('pending');
    expect(tasks.get(t2)).toMatchObject({ status: 'claimed', claimedBy: 'worker-trash' });
    expect(tasks.claim({ workerId: 'worker-other', limit: 10 })).toEqual([]);
  });

  it('does NOT auto-fulfill an unindexed directory (files on disk, LocalWork active, not yet indexed in posts/images)', async () => {
    const [s1, s2] = importSourceWorks(['Unindexed WithTask', 'Unindexed NoTask']);
    for (const s of [s1, s2]) {
      const dir = path.join(galleryRoot, 'Synthetic', `Synthetic NO.${String(s.source_order).padStart(3, '0')} ${s.source_title}`);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, '01.jpg'), 'not indexed yet');
    }
    await catalog.reconcileLocalRoot(galleryRoot);

    expect(
      db.prepare('SELECT image_count, post_id, match_status FROM archive_catalog_local_works WHERE work_id = ?').get(s1.work_id)
    ).toEqual({ image_count: 1, post_id: null, match_status: 'matched' });

    const taskId = insertDownloadTask(s1.id, 1, 'pending');
    const before = db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all();

    expect(evalSourceFlags(s1.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
    expect(evalSourceFlags(s2.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
    expect(tasks.planMissing({ targetRoot: inboxRoot })).toMatchObject({ created: 0, reconciledLocal: 0 });
    expect(db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all()).toEqual(before);
    expect(tasks.get(taskId)).toMatchObject({ status: 'pending', acquisitionState: 'review_required' });
    expect(() => tasks.reconcileReviewedLocalTask(taskId, creatorId)).toThrow();
    expect(catalog.buildReconciliationReport(galleryRoot).summary).toMatchObject({
      remoteWorks: 2,
      matchedWorks: 0,
      missingWorks: 2
    });
  });

  it('STILL recognizes legitimate historical replicas (post_id=NULL with unique same-creator same-volume active Post/media, both bare and creator-prefixed relative_path)', async () => {
    const [sImage, sVideo, sPrefixed] = importSourceWorks([
      'Historical Image Set',
      'Historical Video Set',
      'Historical Prefixed Path'
    ]);
    const dirImg = 'Synthetic NO.001 Historical Image Set';
    const dirVid = 'Synthetic NO.002 Historical Video Set';
    const dirPrefixed = 'Synthetic NO.003 Historical Prefixed Path';
    await fs.mkdir(path.join(galleryRoot, 'Synthetic', dirImg), { recursive: true });
    await fs.writeFile(path.join(galleryRoot, 'Synthetic', dirImg, '01.jpg'), 'image');
    await fs.mkdir(path.join(galleryRoot, 'Synthetic', dirVid), { recursive: true });
    await fs.writeFile(path.join(galleryRoot, 'Synthetic', dirVid, '01.mp4'), 'video');
    await fs.mkdir(path.join(galleryRoot, 'Synthetic', dirPrefixed), { recursive: true });
    await fs.writeFile(path.join(galleryRoot, 'Synthetic', dirPrefixed, '01.jpg'), 'image');

    const imgIndexed = insertIndexedPostAndMedia({
      workSourcePath: `Synthetic/${dirImg}`,
      mediaType: 'image'
    });
    insertIndexedPostAndMedia({
      workSourcePath: `Synthetic/${dirVid}`,
      ownerFolderId: imgIndexed.ownerFolderId,
      mediaType: 'video'
    });
    insertIndexedPostAndMedia({
      workSourcePath: `Synthetic/${dirPrefixed}`,
      ownerFolderId: imgIndexed.ownerFolderId,
      mediaType: 'image'
    });

    await catalog.reconcileLocalRoot(galleryRoot);

    // Phase 1 closes the regeneration path by promoting newly reconciled unique Posts;
    // reset to pre-Phase-1 historical shape (post_id=NULL, identity_policy='auto', plus a
    // creator-prefixed relative_path row) to keep testing legacyLocalCoverageSql fallback.
    db.prepare("UPDATE archive_catalog_local_works SET post_id = NULL, identity_policy = 'auto'").run();
    db.prepare('UPDATE archive_catalog_local_works SET relative_path = ? WHERE work_id = ?')
      .run(`Synthetic/${dirPrefixed}`, sPrefixed.work_id);

    // Ensure post_id remains NULL (historical replica) while gallery_folder_id was backfilled.
    const rows = db.prepare('SELECT work_id, post_id FROM archive_catalog_local_works ORDER BY id').all();
    expect(rows).toEqual([
      { work_id: sImage.work_id, post_id: null },
      { work_id: sVideo.work_id, post_id: null },
      { work_id: sPrefixed.work_id, post_id: null }
    ]);

    const t1 = insertDownloadTask(sImage.id, 1, 'pending');
    const t2 = insertDownloadTask(sVideo.id, 2, 'staged', { claimedBy: 'worker-1' });
    const t3 = insertDownloadTask(sPrefixed.id, 3, 'pending');

    expect(evalSourceFlags(sImage.id)).toEqual({ legacy_covered: 1, needs_acquisition: 0, acquisition_held: 0 });
    expect(evalSourceFlags(sVideo.id)).toEqual({ legacy_covered: 1, needs_acquisition: 0, acquisition_held: 0 });
    expect(evalSourceFlags(sPrefixed.id)).toEqual({ legacy_covered: 1, needs_acquisition: 0, acquisition_held: 0 });

    // Also verify historical replica works when gallery_folder_id is NULL (unbackfilled legacy folder row)
    // as long as there is a unique same-creator same-volume normal folder.
    db.prepare('UPDATE archive_catalog_local_creator_folders SET gallery_folder_id = NULL').run();
    expect(evalSourceFlags(sImage.id)).toEqual({ legacy_covered: 1, needs_acquisition: 0, acquisition_held: 0 });
    expect(evalSourceFlags(sPrefixed.id)).toEqual({ legacy_covered: 1, needs_acquisition: 0, acquisition_held: 0 });

    // Reconciling settles all three tasks cleanly.
    expect(tasks.reconcileReviewedLocalTask(t2, creatorId)).toBe(1);
    expect(tasks.get(t2)?.status).toBe('ingested');
    expect(tasks.planMissing({ targetRoot: inboxRoot })).toMatchObject({ created: 0, reconciledLocal: 2 });
    expect(tasks.get(t1)?.status).toBe('ingested');
    expect(tasks.get(t3)?.status).toBe('ingested');
  });

  it('STILL recognizes legitimate explicit replicas (post_id=<id> with active non-deleted media, including partial trash with remaining active media)', async () => {
    const [s1, s2] = importSourceWorks(['Explicit Replica Set', 'Explicit Partial Trash']);
    const dir1 = 'Synthetic NO.001 Explicit Replica Set';
    const dir2 = 'Synthetic NO.002 Explicit Partial Trash';
    for (const dirName of [dir1, dir2]) {
      await fs.mkdir(path.join(galleryRoot, 'Synthetic', dirName), { recursive: true });
      await fs.writeFile(path.join(galleryRoot, 'Synthetic', dirName, '01.jpg'), 'image');
    }

    const indexed1 = insertIndexedPostAndMedia({
      workSourcePath: `Synthetic/${dir1}`,
      mediaType: 'image'
    });
    const indexed2 = insertIndexedPostAndMedia({
      workSourcePath: `Synthetic/${dir2}`,
      ownerFolderId: indexed1.ownerFolderId,
      imageDeleted: 1,
      imageDeletedAt: '2026-09-02T00:00:00.000Z',
      imageTrashed: 1,
      activeTrashEntry: true
    });
    // Add a second active non-deleted image to indexed2 so the Post still has usable media.
    const survivingImgId = Number(
      db.prepare(
        `INSERT INTO images(
           folder_id, filename, extension, relative_path, absolute_path, file_size,
           width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms,
           first_seen_at, sort_timestamp, thumbnail_path, preview_path
         ) VALUES (?, '02.jpg', 'jpg', ?, ?, 1024, 100, 100, 'image', 'image/jpeg', 'fp-surviving', 1000, '2026-09-01', 1700000000000, 't.webp', 'p.webp')`
      ).run(indexed2.workFolderId, `Synthetic/${dir2}/02.jpg`, path.join(galleryRoot, 'Synthetic', dir2, '02.jpg')).lastInsertRowid
    );
    db.prepare('INSERT INTO post_items(post_id, image_id, position) VALUES (?, ?, 2)').run(indexed2.postId, survivingImgId);

    await catalog.reconcileLocalRoot(galleryRoot);
    db.prepare('UPDATE archive_catalog_local_works SET post_id = ? WHERE work_id = ?').run(indexed1.postId, s1.work_id);
    db.prepare('UPDATE archive_catalog_local_works SET post_id = ? WHERE work_id = ?').run(indexed2.postId, s2.work_id);

    const t1 = insertDownloadTask(s1.id, 1, 'pending');
    const t2 = insertDownloadTask(s2.id, 2, 'pending');
    expect(evalSourceFlags(s1.id)).toEqual({ legacy_covered: 1, needs_acquisition: 0, acquisition_held: 0 });
    expect(evalSourceFlags(s2.id)).toEqual({ legacy_covered: 1, needs_acquisition: 0, acquisition_held: 0 });
    expect(tasks.planMissing({ targetRoot: inboxRoot })).toMatchObject({ created: 0, reconciledLocal: 2 });
    expect(tasks.get(t1)?.status).toBe('ingested');
    expect(tasks.get(t2)?.status).toBe('ingested');
  });

  it('does NOT auto-fulfill ambiguous historical post_id=NULL (duplicate Posts on same path, wrong volume, wrong image volume, wrong creator, or already-owned Post)', async () => {
    // Register a second storage volume and a second creator.
    await fs.mkdir(path.join(root, 'vol2'), { recursive: true });
    db.prepare(
      `INSERT INTO storage_volumes(
         id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key,
         is_primary, is_enabled, is_writable, is_default_ingest_target, access_mode, sort_order
       ) VALUES (2, 'vol-2-uuid', 'vol2', 'Volume 2', 'local', ?, ?, 0, 1, 1, 0, 'read_write', 1)`
    ).run(path.join(root, 'vol2'), path.join(root, 'vol2').toLowerCase());
    seedCreators(db, [{ name: 'OtherCreator', preference: 'kept', rating: 'R15' }]);
    const otherCreatorId = (
      db.prepare("SELECT id FROM archive_catalog_creators WHERE canonical_name = 'OtherCreator'").get() as { id: number }
    ).id;

    const [sDup, sWrongVol, sWrongCreator, sOwnedPost, sWrongImgVol] = importSourceWorks([
      'Dup Path',
      'Wrong Volume',
      'Wrong Creator',
      'Already Owned Post',
      'Wrong Image Volume'
    ]);

    const dirDup = 'Synthetic NO.001 Dup Path';
    const dirWrongVol = 'Synthetic NO.002 Wrong Volume';
    const dirWrongCreator = 'Synthetic NO.003 Wrong Creator';
    const dirOwnedPost = 'Synthetic NO.004 Already Owned Post';
    const dirWrongImgVol = 'Synthetic NO.005 Wrong Image Volume';
    for (const d of [dirDup, dirWrongVol, dirWrongCreator, dirOwnedPost, dirWrongImgVol]) {
      await fs.mkdir(path.join(galleryRoot, 'Synthetic', d), { recursive: true });
      await fs.writeFile(path.join(galleryRoot, 'Synthetic', d, '01.jpg'), 'image');
    }

    // 1) Duplicate posts matching the same normalized path (slash variant on same volume).
    const dupA = insertIndexedPostAndMedia({ workSourcePath: `Synthetic/${dirDup}`, volumeId: 1 });
    insertIndexedPostAndMedia({
      workSourcePath: `Synthetic\\${dirDup}`,
      volumeId: 1,
      ownerFolderId: dupA.ownerFolderId
    });

    // 2) Post exists ONLY on volume 2 while LocalWork is on volume 1.
    insertIndexedPostAndMedia({
      creatorFolderPath: 'SyntheticVol2',
      workSourcePath: `Synthetic/${dirWrongVol}`,
      volumeId: 2
    });

    // 3) Post exists in a folder owned by OtherCreator on volume 1.
    const otherOwnerFolderId = Number(
      db.prepare("INSERT INTO folders(slug, name, folder_path, volume_id, role) VALUES ('other-creator', 'OtherCreator', 'OtherCreator', 1, 'normal')").run().lastInsertRowid
    );
    db.prepare(
      `INSERT INTO archive_catalog_local_creator_folders(
         volume_id, gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at
       ) VALUES (1, ?, ?, ?, 'OtherCreator', ?, 'OtherCreator', 'matched', 1, '2026-09-01')`
    ).run(otherOwnerFolderId, otherCreatorId, galleryRoot, path.join(galleryRoot, 'OtherCreator'));
    insertIndexedPostAndMedia({
      workSourcePath: `Synthetic/${dirWrongCreator}`,
      ownerFolderId: otherOwnerFolderId,
      volumeId: 1
    });

    // 4) Post at path is already explicitly bound (post_id) to a different LocalWork row.
    const owned = insertIndexedPostAndMedia({
      workSourcePath: `Synthetic/${dirOwnedPost}`,
      ownerFolderId: dupA.ownerFolderId,
      volumeId: 1
    });

    // 5) Post is on volume 1, but its image folder belongs to volume 2 (cross-volume media mismatch).
    insertIndexedPostAndMedia({
      workSourcePath: `Synthetic/${dirWrongImgVol}`,
      ownerFolderId: dupA.ownerFolderId,
      volumeId: 1,
      imageVolumeId: 2
    });

    // Attach owned.postId to an unrelated LocalWork row on OtherCreator's folder BEFORE
    // reconciling Synthetic so the Post is already occupied when Synthetic is scanned.
    const otherLocalFolderId = (
      db.prepare('SELECT id FROM archive_catalog_local_creator_folders WHERE creator_id = ?').get(otherCreatorId) as { id: number }
    ).id;
    db.prepare(
      `INSERT INTO archive_catalog_local_works(
         local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name,
         image_count, total_bytes, match_status, is_active, scanned_at
       ) VALUES (?, NULL, ?, 'OtherWork', ?, 'OtherWork', 1, 100, 'unmatched', 1, '2026-09-01')`
    ).run(otherLocalFolderId, owned.postId, path.join(galleryRoot, 'OtherCreator', 'OtherWork'));

    await catalog.reconcileLocalRoot(galleryRoot);

    const tDup = insertDownloadTask(sDup.id, 1, 'pending');
    const tWrongVol = insertDownloadTask(sWrongVol.id, 2, 'claimed', { claimedBy: 'worker-v' });
    const tWrongCreator = insertDownloadTask(sWrongCreator.id, 3, 'failed', { lastError: 'err-c' });
    const tOwned = insertDownloadTask(sOwnedPost.id, 4, 'pending');
    const tWrongImgVol = insertDownloadTask(sWrongImgVol.id, 5, 'pending');
    const before = db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all();

    for (const s of [sDup, sWrongVol, sWrongCreator, sOwnedPost, sWrongImgVol]) {
      expect(evalSourceFlags(s.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
    }
    expect(tasks.planMissing({ targetRoot: inboxRoot })).toMatchObject({ created: 0, reconciledLocal: 0 });
    expect(db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all()).toEqual(before);
    expect(tasks.get(tDup)?.status).toBe('pending');
    expect(tasks.get(tWrongVol)).toMatchObject({ status: 'claimed', claimedBy: 'worker-v' });
    expect(tasks.get(tWrongCreator)).toMatchObject({ status: 'failed', lastError: 'err-c' });
    expect(tasks.get(tOwned)?.status).toBe('pending');
    expect(tasks.get(tWrongImgVol)?.status).toBe('pending');
  });

  it('[PR54-P1-1] uses index-backed SQLite plans (zero O(M^2) table/folder scans) and stays fast on 500 post_id=NULL works for one creator, with exact single-pass hold truth table', () => {
    const labels = Array.from({ length: 500 }, (_, i) => `Synthetic Scale Set ${i + 1}`);
    const sources = importSourceWorks(labels);
    const ownerFolderId = Number(
      db.prepare("INSERT INTO folders(slug, name, folder_path, volume_id, role) VALUES ('scale-owner', 'Synthetic', 'Synthetic', 1, 'normal')").run().lastInsertRowid
    );
    const localFolderId = Number(
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(
           volume_id, gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name,
           match_status, match_method, is_active, scanned_at
         ) VALUES (1, ?, ?, ?, 'Synthetic', ?, 'Synthetic', 'matched', 'normalized-alias', 1, '2026-09-01')`
      ).run(ownerFolderId, creatorId, galleryRoot, path.join(galleryRoot, 'Synthetic')).lastInsertRowid
    );

    db.exec('BEGIN IMMEDIATE');
    try {
      const insertLocalWork = db.prepare(
        `INSERT INTO archive_catalog_local_works(
           local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name,
           image_count, video_count, total_bytes, match_status, match_method, is_active, scanned_at
         ) VALUES (?, ?, NULL, ?, ?, ?, 1, 0, 1024, 'matched', 'shared-exact-title', 1, '2026-09-01')`
      );
      for (const s of sources) {
        const dirName = `Synthetic NO.${String(s.source_order).padStart(3, '0')} ${s.source_title}`;
        insertLocalWork.run(localFolderId, s.work_id, dirName, path.join(galleryRoot, 'Synthetic', dirName), dirName);
        insertIndexedPostAndMedia({
          ownerFolderId,
          workSourcePath: `Synthetic/${dirName}`,
          volumeId: 1
        });
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    const planRows = db.prepare(
      `EXPLAIN QUERY PLAN
       SELECT s.id,
         ${legacyLocalCoverageSql('s')} AS covered,
         ${insufficientLocalMediaHoldSql('s')} AS held,
         ${sourceNeedsAcquisitionSql('s')} AS needs_acq
       FROM archive_catalog_source_works s
       WHERE s.is_active = 1`
    ).all() as Array<{ detail: string }>;
    const planText = planRows.map((row) => row.detail).join('\n');

    expect(planText).toContain('SEARCH legacy_post USING INDEX sqlite_autoindex_posts_1 (source_path=?)');
    expect(planText).toContain('SEARCH alt_post USING INDEX sqlite_autoindex_posts_1 (source_path=?)');
    expect(planText).toContain('SEARCH competing_local USING INDEX sqlite_autoindex_archive_catalog_local_works_1 (local_creator_folder_id=? AND relative_path=?)');
    expect(planText).not.toMatch(/SCAN (legacy_post|alt_post|dup_post|competing_local)\b/);
    expect(planText).not.toMatch(/SEARCH legacy_post USING INDEX idx_posts_folder_visible_sort/);

    const startedAt = performance.now();
    const evaluated = db.prepare(
      `SELECT s.id,
         ${legacyLocalCoverageSql('s')} AS covered,
         ${insufficientLocalMediaHoldSql('s')} AS held,
         ${sourceNeedsAcquisitionSql('s')} AS needs_acq
       FROM archive_catalog_source_works s
       WHERE s.is_active = 1`
    ).all() as Array<{ id: number; covered: number; held: number; needs_acq: number }>;
    const elapsedMs = performance.now() - startedAt;

    expect(evaluated).toHaveLength(500);
    expect(evaluated.every((row) => row.covered === 1 && row.held === 0 && row.needs_acq === 0)).toBe(true);
    expect(elapsedMs).toBeLessThan(1000);

    // Also verify single-pass insufficientLocalMediaHoldSql truth table across multi-copy works:
    // Give source #1 a second empty (insufficient) active matched local_work alongside its usable copy.
    const s1 = sources[0]!;
    const s1UsableLocalId = (
      db.prepare('SELECT id FROM archive_catalog_local_works WHERE work_id = ?').get(s1.work_id) as { id: number }
    ).id;
    db.prepare(
      `INSERT INTO archive_catalog_local_works(
         local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name,
         image_count, video_count, total_bytes, match_status, match_method, is_active, scanned_at
       ) VALUES (?, ?, NULL, 'EmptySecondCopy', ?, 'EmptySecondCopy', 0, 0, 0, 'matched', 'manual', 1, '2026-09-01')`
    ).run(localFolderId, s1.work_id, path.join(galleryRoot, 'Synthetic', 'EmptySecondCopy'));

    // Usable copy has NO manual decision -> legacy coverage vetoes hold (held = 0).
    expect(evalSourceFlags(s1.id)).toEqual({ legacy_covered: 1, needs_acquisition: 0, acquisition_held: 0 });

    // Attach a manual decision to the usable copy -> legacy coverage is false, insufficient copy triggers hold (held = 1).
    db.prepare(
      `INSERT INTO archive_catalog_work_decisions(decision_key, kind, work_id, local_work_id, reason, payload_json, state)
       VALUES ('manual-veto-check', 'same_work', ?, ?, 'test', '{}', 'active')`
    ).run(s1.work_id, s1UsableLocalId);
    expect(evalSourceFlags(s1.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });

    // Deactivate the insufficient copy -> only usable copy (with manual decision) remains -> held = 0.
    db.prepare("UPDATE archive_catalog_local_works SET is_active = 0 WHERE relative_path = 'EmptySecondCopy'").run();
    expect(evalSourceFlags(s1.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 0 });
  });

  it('[PR54-P2-2] unifies fulfillmentValidSql and ArchiveLocalFulfillmentService.accept() on postHasActiveIndexedMediaSql (volume, media_type, unsupported & attachment guards)', async () => {
    await fs.mkdir(path.join(root, 'vol2'), { recursive: true });
    db.prepare(
      `INSERT INTO storage_volumes(
         id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key,
         is_primary, is_enabled, is_writable, is_default_ingest_target, access_mode, sort_order
       ) VALUES (2, 'vol-2-p22', 'vol2', 'Volume 2', 'local', ?, ?, 0, 1, 1, 0, 'read_write', 1)`
    ).run(path.join(root, 'vol2'), path.join(root, 'vol2').toLowerCase());

    const [sAttach, sUnsup, sWrongVol, sGood] = importSourceWorks([
      'Accept Attachment Only',
      'Accept Unsupported Only',
      'Accept CrossVol Image',
      'Accept Valid Then Mutated'
    ]);
    const localFolderId = Number(
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(
           volume_id, creator_id, root_path, relative_path, absolute_path, folder_name,
           match_status, match_method, is_active, scanned_at
         ) VALUES (1, ?, ?, 'Synthetic', ?, 'Synthetic', 'matched', 'normalized-alias', 1, '2026-09-01')`
      ).run(creatorId, galleryRoot, path.join(galleryRoot, 'Synthetic')).lastInsertRowid
    );

    const fulfillmentService = new ArchiveLocalFulfillmentService(db);

    const setupCandidate = async (
      source: { id: number; work_id: number; source_order: number; source_title: string },
      postOpts: Parameters<typeof insertIndexedPostAndMedia>[0],
      customImageRelPath?: string
    ) => {
      const dirName = `Synthetic NO.${String(source.source_order).padStart(3, '0')} ${source.source_title}`;
      const absDir = path.join(galleryRoot, 'Synthetic', dirName);
      await fs.mkdir(absDir, { recursive: true });
      const indexed = insertIndexedPostAndMedia({ ...postOpts, workSourcePath: `Synthetic/${dirName}` });
      if (customImageRelPath) {
        db.prepare('UPDATE images SET relative_path = ? WHERE id = ?').run(customImageRelPath, indexed.imageId);
      }
      const localWorkId = Number(
        db.prepare(
          `INSERT INTO archive_catalog_local_works(
             local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name,
             image_count, video_count, total_bytes, match_status, match_method, is_active, scanned_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 1024, 'matched', 'manual', 1, '2026-09-01')`
        ).run(localFolderId, source.work_id, indexed.postId, dirName, absDir, dirName).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO archive_catalog_work_decisions(decision_key, kind, work_id, local_work_id, reason, payload_json, state)
         VALUES (?, 'same_work', ?, ?, 'identity', '{}', 'active')`
      ).run(`id-${source.id}`, source.work_id, localWorkId);
      return { localWorkId, indexed };
    };

    const cAttach = await setupCandidate(sAttach, { workSourcePath: '' }, 'Synthetic/w/.local-admission-attachments/ad.jpg');
    const cUnsup = await setupCandidate(sUnsup, { workSourcePath: '' }, 'Synthetic/w/_未支持格式原件/raw.jpg');
    const cWrongVol = await setupCandidate(sWrongVol, { workSourcePath: '', volumeId: 1, imageVolumeId: 2 });
    const cGood = await setupCandidate(sGood, { workSourcePath: '', volumeId: 1 });

    // accept() must reject attachment-dir, unsupported-orig-dir, and cross-volume-image posts.
    expect(() =>
      fulfillmentService.accept({
        decisionKey: 'acc-attach',
        sourceWorkId: sAttach.id,
        localWorkId: cAttach.localWorkId,
        taskIds: [],
        reason: 'verify guard',
        preverifiedOnlineLocalWorkId: cAttach.localWorkId
      })
    ).toThrow(/真实媒体索引/);
    expect(() =>
      fulfillmentService.accept({
        decisionKey: 'acc-unsup',
        sourceWorkId: sUnsup.id,
        localWorkId: cUnsup.localWorkId,
        taskIds: [],
        reason: 'verify guard',
        preverifiedOnlineLocalWorkId: cUnsup.localWorkId
      })
    ).toThrow(/真实媒体索引/);
    expect(() =>
      fulfillmentService.accept({
        decisionKey: 'acc-wrongvol',
        sourceWorkId: sWrongVol.id,
        localWorkId: cWrongVol.localWorkId,
        taskIds: [],
        reason: 'verify guard',
        preverifiedOnlineLocalWorkId: cWrongVol.localWorkId
      })
    ).toThrow(/真实媒体索引/);

    // Legitimate post accepts cleanly and fulfillmentValidSql returns 1.
    fulfillmentService.accept({
      decisionKey: 'acc-good',
      sourceWorkId: sGood.id,
      localWorkId: cGood.localWorkId,
      taskIds: [],
      reason: 'legitimate media',
      preverifiedOnlineLocalWorkId: cGood.localWorkId
    });
    const isFulfilled = () =>
      (db.prepare(`SELECT ${fulfillmentValidSql('s')} AS ok FROM archive_catalog_source_works s WHERE s.id = ?`).get(sGood.id) as { ok: number }).ok;
    expect(isFulfilled()).toBe(1);

    // Moving the accepted post's only image into /.local-admission-attachments/ or /_未支持格式原件/
    // or switching its media folder to volume 2 invalidates fulfillmentValidSql immediately.
    const origRelPath = (db.prepare('SELECT relative_path FROM images WHERE id = ?').get(cGood.indexed.imageId) as { relative_path: string }).relative_path;
    db.prepare('UPDATE images SET relative_path = ? WHERE id = ?').run('Synthetic/w/.local-admission-attachments/01.jpg', cGood.indexed.imageId);
    expect(isFulfilled()).toBe(0);
    db.prepare('UPDATE images SET relative_path = ? WHERE id = ?').run('Synthetic/w/_未支持格式原件/01.jpg', cGood.indexed.imageId);
    expect(isFulfilled()).toBe(0);
    db.prepare('UPDATE images SET relative_path = ? WHERE id = ?').run(origRelPath, cGood.indexed.imageId);
    expect(isFulfilled()).toBe(1);
    db.prepare('UPDATE folders SET volume_id = 2 WHERE id = ?').run(cGood.indexed.workFolderId);
    expect(isFulfilled()).toBe(0);
  });
});
