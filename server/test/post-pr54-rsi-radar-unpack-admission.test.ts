import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import { ArchiveLocalFulfillmentService } from '../src/services/archive-local-fulfillment-service.js';
import { LocalAdmissionWebService } from '../src/services/local-admission-web-service.js';
import { LocalFolderAdmissionService } from '../src/services/local-folder-admission-service.js';
import {
  computeWaitingManifestSummaryFromEntries,
  computeWaitingRootKey,
  SafeArchiveUnpacker,
  SafeArchiveUnpackError,
  writeUpstreamUnpackProvenance
} from '../src/services/upstream/safe-archive-unpacker.js';
import { UpstreamRadarService } from '../src/services/upstream/upstream-radar-service.js';
import { UpstreamStagingService } from '../src/services/upstream/upstream-staging-service.js';
import { WorkIdentityService } from '../src/services/work-identity-service.js';
import { canonicalizeLocalIngestPath } from '../src/utils/local-ingest-paths.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMigratedMemoryDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  return db;
}

function seedCreator(db: DatabaseSync, id: number, name: string): void {
  db.prepare(
    `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active)
     VALUES(?, ?, ?, 'fixture', ?, 1)`
  ).run(id, name, name.toLowerCase(), `fixture-${id}`);
}

function seedLocalCreatorFolder(db: DatabaseSync, id: number, creatorId: number, name: string, now: string): void {
  db.prepare(`INSERT INTO folders(id, volume_id, slug, name, folder_path, role) VALUES(?, 1, ?, ?, ?, 'normal')`).run(
    id,
    `slug-${id}`,
    name,
    name
  );
  db.prepare(
    `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
     VALUES(?, 1, ?, ?, 'R:/gallery', ?, ?, ?, 'matched', ?, 1)`
  ).run(id, creatorId, id, name, `R:/gallery/${name}`, name, now);
}

function seedPostWithImage(
  db: DatabaseSync,
  options: { folderId: number; postId: number; imageId: number; creatorDir: string; workDir: string; now: string }
): void {
  const sourcePath = `${options.creatorDir}/${options.workDir}`;
  const relPath = `${sourcePath}/01.jpg`;
  db.prepare(`INSERT INTO posts(id, folder_id, source_path, sort_timestamp) VALUES(?, ?, ?, 1000)`).run(
    options.postId,
    options.folderId,
    sourcePath
  );
  db.prepare(
    `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
     VALUES(?, ?, '01.jpg', '.jpg', ?, ?, 2048, 100, 100, 'image/jpeg', ?, 1000, ?, 1000, 't.webp', 'p.webp')`
  ).run(options.imageId, options.folderId, relPath, `R:/gallery/${relPath}`, `fp-${options.imageId}`, options.now);
  db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 1)`).run(options.postId, options.imageId);
}

function seedLocalWork(
  db: DatabaseSync,
  options: { workId: number; creatorId: number; folderId: number; postId: number | null; creatorDir: string; workDir: string; displayTitle: string; now: string }
): void {
  db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(?, ?, ?)`).run(
    options.workId,
    options.creatorId,
    options.displayTitle
  );
  db.prepare(
    `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, match_status, scanned_at, is_active)
     VALUES(?, ?, ?, ?, ?, ?, ?, 1, 0, 'matched', ?, 1)`
  ).run(
    options.workId,
    options.folderId,
    options.workId,
    options.postId,
    options.workDir,
    `R:/gallery/${options.creatorDir}/${options.workDir}`,
    options.workDir,
    options.now
  );
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Post-PR54 RSI PR 2: Radar, Staging, Unpack & Admission closed-loop reliability', () => {
  it('dismissStaleUnpackedJob archives zombie unpacked jobs, cancels linked unpacked staging task, refreshes batch, and blocks active admission', async () => {
    const tmp = await makeTempDir('cosgallery-rsi-pr2-dismiss-');
    const inboxRoot = path.join(tmp, 'inbox');
    const processingRoot = path.join(tmp, 'processing');
    const waitingRoot = path.join(tmp, 'waiting');
    const galleryRoot = path.join(tmp, 'gallery');
    await Promise.all([
      fs.mkdir(inboxRoot, { recursive: true }),
      fs.mkdir(processingRoot, { recursive: true }),
      fs.mkdir(waitingRoot, { recursive: true }),
      fs.mkdir(galleryRoot, { recursive: true })
    ]);

    const db = createMigratedMemoryDb();
    try {
      const now = new Date().toISOString();
      seedCreator(db, 1, 'SynthDismissCreator');
      const radar = new UpstreamRadarService(db);
      const bound = radar.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 8001, creatorId: 1, collectionTitle: 'SynthDismissCreator 合集' }]
      });
      const subId = bound.subscriptionIds[0]!;
      db.prepare(
        `INSERT INTO upstream_catalog_entries(id, subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, content_hash)
         VALUES(901, ?, 'ecytt', 'ord:1', 1, 'NO.001', 'NO.001 僵尸待入库套图 [10P]', '僵尸待入库套图', 'hash901')`
      ).run(subId);

      const staging = new UpstreamStagingService(db);
      const created = staging.createOrAppendBatch({ entryIds: [901], source: 'ecytt' });
      const batchId = created.batch.id;
      const taskRow = db
        .prepare(`SELECT id FROM upstream_staging_tasks WHERE batch_id = ? AND entry_id = 901`)
        .get(batchId) as { id: number };
      db.prepare(`UPDATE upstream_staging_tasks SET status = 'unpacked', updated_at = ? WHERE id = ?`).run(now, taskRow.id);
      db.prepare(`UPDATE upstream_staging_batches SET status = 'downloaded', updated_at = ? WHERE id = ?`).run(now, batchId);

      const archiveFile = path.join(inboxRoot, '001.7z');
      await fs.writeFile(archiveFile, 'synthetic-placeholder-bytes');
      const jobInsert = db
        .prepare(
          `INSERT INTO upstream_unpack_jobs(
             staging_task_id, subscription_id, entry_id, creator_id, source,
             source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
             waiting_parent_name, waiting_work_dir_name, status, cleanup_status, created_at, updated_at
           ) VALUES(?, ?, 901, 1, 'ecytt', ?, '001.7z', 27, 1700000000000, 'sha901', 'SynthDismissCreator', 'NO.001 僵尸待入库套图', 'unpacked', 'not_ready', ?, ?)`
        )
        .run(taskRow.id, subId, archiveFile, now, now);
      const jobId = Number(jobInsert.lastInsertRowid);

      // Seed an active local admission batch for the same creator to verify guard
      db.prepare(
        `INSERT INTO local_admission_web_batches(id, creator_id, input_root, state, created_at, updated_at, context_json)
         VALUES('active-batch-1', 1, ?, 'running', ?, ?, '{}')`
      ).run(waitingRoot, now, now);

      const unpacker = new SafeArchiveUnpacker({
        db,
        galleryRoot,
        waitingRoot,
        inboxRoot,
        processingRoot
      });

      expect(() => unpacker.dismissStaleUnpackedJob(jobId)).toThrow(/执行中的本地入库批次/);

      // Clear active admission batch and dismiss zombie job
      db.prepare(`UPDATE local_admission_web_batches SET state = 'completed' WHERE id = 'active-batch-1'`).run();
      expect(radar.getSummary().pipeline?.unpackedReadyCount).toBe(1);

      const dismissed = unpacker.dismissStaleUnpackedJob(jobId, { reason: '目录已手工移走' });
      expect(dismissed.status).toBe('cancelled');
      expect(dismissed.errorCode).toBe('STALE_UNPACK_DISMISSED');
      expect(dismissed.errorDetail).toContain('目录已手工移走');

      // Linked staging task cancelled & batch refreshed to cancelled
      const taskAfter = db.prepare(`SELECT status FROM upstream_staging_tasks WHERE id = ?`).get(taskRow.id) as { status: string };
      expect(taskAfter.status).toBe('cancelled');
      const batchAfter = db.prepare(`SELECT status FROM upstream_staging_batches WHERE id = ?`).get(batchId) as { status: string };
      expect(batchAfter.status).toBe('cancelled');

      // Radar cache invalidated immediately -> unpackedReadyCount drops to 0 and archive file untouched on disk!
      expect(radar.getSummary().pipeline?.unpackedReadyCount).toBe(0);
      await expect(fs.access(archiveFile)).resolves.toBeUndefined();

      // Re-dismissing non-unpacked job fails closed with 409
      expect(() => unpacker.dismissStaleUnpackedJob(jobId)).toThrow(/仅支持归档待入库/);
    } finally {
      db.close();
    }
  });

  it('acknowledgeCleanupFailure clears persistent recycleFailedCount without touching disk and preserves truthful manual_acknowledged outcome', async () => {
    const tmp = await makeTempDir('cosgallery-rsi-pr2-ack-');
    const inboxRoot = path.join(tmp, 'inbox');
    const processingRoot = path.join(tmp, 'processing');
    const waitingRoot = path.join(tmp, 'waiting');
    const galleryRoot = path.join(tmp, 'gallery');
    await Promise.all([
      fs.mkdir(inboxRoot, { recursive: true }),
      fs.mkdir(processingRoot, { recursive: true }),
      fs.mkdir(waitingRoot, { recursive: true }),
      fs.mkdir(galleryRoot, { recursive: true })
    ]);

    const db = createMigratedMemoryDb();
    try {
      const now = new Date().toISOString();
      seedCreator(db, 1, 'SynthAckCreator');
      const archiveFile = path.join(inboxRoot, '009.7z');
      await fs.writeFile(archiveFile, 'keep-me-on-disk');

      const jobInsert = db
        .prepare(
          `INSERT INTO upstream_unpack_jobs(
             creator_id, source, source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
             waiting_parent_name, waiting_work_dir_name, status, cleanup_status, cleanup_error, created_at, updated_at, completed_at
           ) VALUES(1, 'ecytt', ?, '009.7z', 15, 1700000000000, 'sha909', 'SynthAckCreator', 'NO.009 套装', 'ingested', 'failed', 'EBUSY: file locked', ?, ?, ?)`
        )
        .run(archiveFile, now, now, now);
      const jobId = Number(jobInsert.lastInsertRowid);

      const radar = new UpstreamRadarService(db);
      expect(radar.getSummary().pipeline?.recycleFailedCount).toBe(1);

      const unpacker = new SafeArchiveUnpacker({
        db,
        galleryRoot,
        waitingRoot,
        inboxRoot,
        processingRoot
      });

      const acked = unpacker.acknowledgeCleanupFailure(jobId, { reason: '已手工归档保留原包' });
      expect(acked.cleanupStatus).toBe('recycled');
      expect(acked.cleanupOutcome).toBe('manual_acknowledged');
      expect(acked.sourceArchiveRecycledByTask).toBe(false);
      expect(acked.cleanupError).toContain('MANUAL_CLEANUP_ACKNOWLEDGED');
      expect(radar.getSummary().pipeline?.recycleFailedCount).toBe(0);

      // Original file on disk must never be deleted by acknowledgeCleanupFailure
      await expect(fs.access(archiveFile)).resolves.toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('enforces Post-PR54 indexed-media parity in UpstreamRadarService and returns 409 LOCAL_WORK_NOT_INDEXED instead of 500 when confirming trashed-media local works', async () => {
    const tmp = await makeTempDir('cosgallery-rsi-pr2-parity-');
    const galleryRoot = path.join(tmp, 'gallery');
    const workDirAbs = path.join(galleryRoot, 'SynthMediaParity', 'NO.001 回收中套图');
    await fs.mkdir(workDirAbs, { recursive: true });
    const db = createMigratedMemoryDb();
    try {
      const now = new Date().toISOString();
      seedCreator(db, 1, 'SynthMediaParity');
      db.prepare(`INSERT INTO folders(id, volume_id, slug, name, folder_path, role) VALUES(10, 1, 'slug-10', 'SynthMediaParity', 'SynthMediaParity', 'normal')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
         VALUES(10, 1, 1, 10, ?, 'SynthMediaParity', ?, 'SynthMediaParity', 'matched', ?, 1)`
      ).run(galleryRoot, path.join(galleryRoot, 'SynthMediaParity'), now);

      // Work 100: linked post whose ONLY image is actively trashed in media_trash_entries
      seedPostWithImage(db, {
        folderId: 10,
        postId: 100,
        imageId: 1000,
        creatorDir: 'SynthMediaParity',
        workDir: 'NO.001 回收中套图',
        now
      });
      db.prepare(
        `INSERT INTO media_trash_entries(image_id, post_id, original_position, original_post_type, trashed_at, active)
         VALUES(1000, 100, 1, 'carousel', ?, 1)`
      ).run(now);
      db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(100, 1, '回收中套图')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, match_status, scanned_at, is_active)
         VALUES(100, 10, 100, 100, 'NO.001 回收中套图', ?, 'NO.001 回收中套图', 1, 0, 'matched', ?, 1)`
      ).run(workDirAbs, now);

      const radar = new UpstreamRadarService(db);
      const bound = radar.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 8002, creatorId: 1, collectionTitle: 'SynthMediaParity 合集' }]
      });
      const subId = bound.subscriptionIds[0]!;
      db.prepare(
        `INSERT INTO upstream_catalog_entries(id, subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, content_hash)
         VALUES(911, ?, 'ecytt', 'ord:1', 1, 'NO.001', 'NO.001 回收中套图 [10P]', '回收中套图', 'hash911')`
      ).run(subId);

      // Reconcile must NOT treat trashed-media local work as owned -> stays net_missing!
      const rec = radar.getCreatorReconciliation(1, 'ecytt');
      expect(rec.counts.netMissing).toBe(1);
      expect(rec.counts.likelyOwnedConfirmable).toBe(0);

      // Direct confirmation against the trashed-media local work must throw structured 409 LOCAL_WORK_NOT_INDEXED (never HTTP 500)
      let caught: unknown;
      try {
        radar.confirmLegacyLocalCoverageBatch(1, {
          source: 'ecytt',
          requestKey: 'req-parity-1',
          items: [{ entryId: 911, localWorkId: 100 }]
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({ status: 409, code: 'LOCAL_WORK_NOT_INDEXED' });
    } finally {
      db.close();
    }
  });

  it('vetoes Tier 0 exact_local auto-confirm across VOL.01 vs VOL.02 while allowing cross-site NO. match and flags orderCollision in pending-feed', () => {
    const db = createMigratedMemoryDb();
    try {
      const now = new Date().toISOString();
      seedCreator(db, 1, 'SynthVolCreator');
      seedLocalCreatorFolder(db, 20, 1, 'SynthVolCreator', now);

      // Local Work 201: VOL.01 樱花祭 (live indexed post)
      seedPostWithImage(db, {
        folderId: 20,
        postId: 201,
        imageId: 2001,
        creatorDir: 'SynthVolCreator',
        workDir: 'VOL.01 樱花祭',
        now
      });
      seedLocalWork(db, {
        workId: 201,
        creatorId: 1,
        folderId: 20,
        postId: 201,
        creatorDir: 'SynthVolCreator',
        workDir: 'VOL.01 樱花祭',
        displayTitle: 'VOL.01 樱花祭',
        now
      });

      // Local Work 202: NO.005 星空之夜 (same work across sites with different site NO.)
      seedPostWithImage(db, {
        folderId: 20,
        postId: 202,
        imageId: 2002,
        creatorDir: 'SynthVolCreator',
        workDir: 'NO.005 星空之夜',
        now
      });
      seedLocalWork(db, {
        workId: 202,
        creatorId: 1,
        folderId: 20,
        postId: 202,
        creatorDir: 'SynthVolCreator',
        workDir: 'NO.005 星空之夜',
        displayTitle: 'NO.005 星空之夜',
        now
      });

      const radar = new UpstreamRadarService(db);
      const bound = radar.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 8003, creatorId: 1, collectionTitle: 'SynthVolCreator 合集' }]
      });
      const subId = bound.subscriptionIds[0]!;
      db.prepare(
        `INSERT INTO upstream_catalog_entries(id, subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, content_hash)
         VALUES
           (921, ?, 'ecytt', 'ord:10:a', 10, 'NO.010', 'VOL.02 樱花祭 [40P]', 'VOL.02 樱花祭', 'hash921'),
           (922, ?, 'ecytt', 'ord:10:b', 10, 'NO.010', 'NO.010 同号另一套 [30P]', '同号另一套', 'hash922'),
           (923, ?, 'ecytt', 'ord:100', 100, 'NO.100', 'NO.100 星空之夜 [20P]', '星空之夜', 'hash923')`
      ).run(subId, subId, subId);

      const rec = radar.getCreatorReconciliation(1, 'ecytt');
      const allEntries = [
        ...rec.buckets.confirmedSatisfied,
        ...rec.buckets.likelyOwnedUnaccepted,
        ...rec.buckets.netMissing
      ];
      const vol2Entry = allEntries.find((e) => e.entryId === 921)!;
      const crossSiteNoEntry = allEntries.find((e) => e.entryId === 923)!;

      // VOL.02 MUST NOT auto-confirm against VOL.01!
      expect(vol2Entry.canOneClickConfirm).toBe(false);
      expect(vol2Entry.bucket).toBe('net_missing');
      // Cross-site NO.100 vs NO.005 with identical title and no VOL/date/part conflict STILL matches Tier 0!
      expect(crossSiteNoEntry.bucket).toBe('likely_owned_unaccepted');
      expect(crossSiteNoEntry.canOneClickConfirm).toBe(true);

      // Pending feed marks both order=10 entries with orderCollision: true
      const feed = radar.getPendingFeed({ source: 'ecytt' });
      const feedEntries = feed.creators[0]?.entries ?? [];
      expect(feedEntries.find((e) => e.entryId === 921)?.orderCollision).toBe(true);
      expect(feedEntries.find((e) => e.entryId === 922)?.orderCollision).toBe(true);
    } finally {
      db.close();
    }
  });

  it('fulfillUpstreamOrigin preserves revoked fulfillment bindings, passes real pending download taskIds, and defers cleanly on active claimed downloads', async () => {
    const tmp = await makeTempDir('cosgallery-rsi-pr2-origin-');
    const galleryRoot = path.join(tmp, 'gallery');
    const waitingRoot = path.join(tmp, 'waiting');
    const liveInputRoot = path.join(waitingRoot, 'SynthOriginCreator');
    const workDirAbs = path.join(galleryRoot, 'SynthOriginCreator', 'NO.020 主题');
    await Promise.all([
      fs.mkdir(workDirAbs, { recursive: true }),
      fs.mkdir(liveInputRoot, { recursive: true })
    ]);
    const db = createMigratedMemoryDb();
    try {
      const now = new Date().toISOString();
      seedCreator(db, 1, 'SynthOriginCreator');
      db.prepare(`INSERT INTO folders(id, volume_id, slug, name, folder_path, role) VALUES(30, 1, 'slug-30', 'SynthOriginCreator', 'SynthOriginCreator', 'normal')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
         VALUES(30, 1, 1, 30, ?, 'SynthOriginCreator', ?, 'SynthOriginCreator', 'matched', ?, 1)`
      ).run(galleryRoot, path.join(galleryRoot, 'SynthOriginCreator'), now);
      seedPostWithImage(db, {
        folderId: 30,
        postId: 301,
        imageId: 3001,
        creatorDir: 'SynthOriginCreator',
        workDir: 'NO.020 主题',
        now
      });
      db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(301, 1, 'NO.020 主题')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, match_status, scanned_at, is_active)
         VALUES(301, 30, 301, 301, 'NO.020 主题', ?, 'NO.020 主题', 1, 0, 'matched', ?, 1)`
      ).run(workDirAbs, now);
      db.prepare(
        `INSERT INTO archive_catalog_work_decisions(decision_key, kind, work_id, local_work_id, reason, payload_json, state, created_at)
         VALUES('plan-origin-test:item-origin-1', 'manual', 301, 301, 'test identity', '{}', 'active', ?)`
      ).run(now);

      const radar = new UpstreamRadarService(db);
      const bound = radar.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 8004, creatorId: 1, collectionTitle: 'SynthOriginCreator 合集' }]
      });
      const subId = bound.subscriptionIds[0]!;
      db.prepare(
        `INSERT INTO upstream_catalog_entries(id, subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, content_hash)
         VALUES(931, ?, 'ecytt', 'ord:20', 20, 'NO.020', 'NO.020 主题 [10P]', '主题', 'hash931')`
      ).run(subId);

      // Reuse collection created by commitBatchBindings for post:8004
      const existingCol = db
        .prepare(`SELECT id FROM archive_catalog_collections WHERE source = 'ecytt' AND source_collection_id = 'post:8004'`)
        .get() as { id: number } | undefined;
      const collectionId =
        existingCol?.id ??
        Number(
          db
            .prepare(
              `INSERT INTO archive_catalog_collections(creator_id, source, source_collection_id, title, observed_at)
               VALUES(1, 'ecytt', 'post:8004', 'SynthOriginCreator 合集', ?)`
            )
            .run(now).lastInsertRowid
        );
      db.prepare(
        `INSERT INTO archive_catalog_source_works(id, work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
         VALUES(501, 301, ?, 'ecytt', 'ord:20', 20, 'NO.020 主题', 1, ?, ?)`
      ).run(collectionId, now, now);
      db.prepare(
        `INSERT INTO archive_catalog_download_tasks(id, source_work_id, provider, target_root, target_relative_directory, target_filename, status, created_at, updated_at)
         VALUES(601, 501, 'baidu', '/cos', 'SynthOriginCreator', '020.7z', 'claimed', ?, ?)`
      ).run(now, now);
      db.prepare(
        `INSERT INTO upstream_unpack_jobs(
           id, subscription_id, entry_id, creator_id, source,
           source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
           waiting_parent_name, waiting_work_dir_name, status, cleanup_status, created_at, updated_at
         ) VALUES(701, ?, 931, 1, 'ecytt', ?, '020.7z', 100, 1700000000000, 'sha701', 'SynthOriginCreator', 'NO.020 主题', 'unpacked', 'not_ready', ?, ?)`
      ).run(subId, path.join(tmp, 'inbox', '020.7z'), now, now);

      const canonicalWaiting = await canonicalizeLocalIngestPath(waitingRoot);
      const manifest = [{ relativePath: '01.jpg', size: 2048, mtimeMs: 1000, kind: 'image' as const }];
      const manifestSummary = computeWaitingManifestSummaryFromEntries(manifest);
      writeUpstreamUnpackProvenance(db, {
        version: 1,
        unpackJobId: 701,
        creatorId: 1,
        targetVolumeId: 1,
        waitingRootKey: computeWaitingRootKey(canonicalWaiting),
        waitingParentName: 'SynthOriginCreator',
        waitingWorkDirName: 'NO.020 主题',
        dirDev: '1',
        dirIno: '2',
        fileCount: manifestSummary.fileCount,
        totalBytes: manifestSummary.totalBytes,
        manifestDigest: manifestSummary.manifestDigest,
        publishedAt: now
      });

      const admission = new LocalFolderAdmissionService(db, galleryRoot);
      const identity = new WorkIdentityService(db);
      const planStub = {
        planId: 'plan-origin-test',
        creatorId: 1,
        inputRoot: liveInputRoot,
        galleryRoot,
        creatorDirectory: 'SynthOriginCreator'
      };
      const itemStub = {
        key: 'item-origin-1',
        sourceRelativePath: 'NO.020 主题',
        targetPath: workDirAbs,
        displayTitle: 'NO.020 主题',
        manifest,
        localOnly: false,
        upstreamOrigin: {
          unpackJobId: 701,
          subscriptionId: subId,
          entryId: 931,
          source: 'ecytt',
          sourceOrder: 20,
          manifestDigest: manifestSummary.manifestDigest
        }
      };
      const fulfillFn = (admission as unknown as {
        fulfillUpstreamOrigin: (
          plan: typeof planStub,
          item: typeof itemStub,
          identity: WorkIdentityService,
          workId: number,
          localWorkId: number,
          volumeCtx: { volumeId: number; isRebound: boolean },
          liveInputRoot: string
        ) => Promise<boolean>;
      }).fulfillUpstreamOrigin.bind(admission);

      // 1. Active claimed download task -> returns false safely without throwing AND leaves ZERO newly created bindings!
      expect(await fulfillFn(planStub, itemStub, identity, 301, 301, { volumeId: 1, isRebound: false }, liveInputRoot)).toBe(false);
      const bindingCountAfterClaimed = db
        .prepare(`SELECT COUNT(*) AS n FROM archive_catalog_source_bindings WHERE collection_id = ? AND source_work_id = 'ord:20'`)
        .get(collectionId) as { n: number };
      expect(Number(bindingCountAfterClaimed.n)).toBe(0);

      // 2. Pending download task -> passes real taskIds=[601] into fulfillment acceptance and records task_id=601!
      db.prepare(`UPDATE archive_catalog_download_tasks SET status = 'pending' WHERE id = 601`).run();
      expect(await fulfillFn(planStub, itemStub, identity, 301, 301, { volumeId: 1, isRebound: false }, liveInputRoot)).toBe(true);
      const fulfillmentRow = db
        .prepare(`SELECT id, task_id, state FROM archive_catalog_local_fulfillments WHERE source_work_id = 501 AND local_work_id = 301`)
        .get() as { id: number; task_id: number | null; state: string };
      expect(fulfillmentRow.state).toBe('active');
      expect(fulfillmentRow.task_id).toBe(601);

      // 3. Revoked source binding must NOT be overwritten, crash, OR reactivate an inactive source_work!
      const bindingRow = db
        .prepare(`SELECT decision_id FROM archive_catalog_source_bindings WHERE collection_id = ? AND source_work_id = 'ord:20'`)
        .get(collectionId) as { decision_id: number };
      db.prepare(`UPDATE archive_catalog_work_decisions SET state = 'revoked' WHERE id = ?`).run(bindingRow.decision_id);
      db.prepare(`UPDATE archive_catalog_source_works SET is_active = 0 WHERE id = 501`).run();
      db.prepare(`UPDATE upstream_unpack_jobs SET status = 'unpacked' WHERE id = 701`).run();

      expect(await fulfillFn(planStub, itemStub, identity, 301, 301, { volumeId: 1, isRebound: false }, liveInputRoot)).toBe(false);
      const decisionAfter = db
        .prepare(`SELECT state FROM archive_catalog_work_decisions WHERE id = ?`)
        .get(bindingRow.decision_id) as { state: string };
      expect(decisionAfter.state).toBe('revoked');
      const swActiveAfter = db
        .prepare(`SELECT is_active FROM archive_catalog_source_works WHERE id = 501`)
        .get() as { is_active: number };
      expect(swActiveAfter.is_active).toBe(0);
    } finally {
      db.close();
    }
  });

  it('batchItems attaches live truthful upstreamOutcome for completed items', async () => {
    const tmp = await makeTempDir('cosgallery-rsi-pr2-outcome-');
    const galleryRoot = path.join(tmp, 'gallery');
    const waitingRoot = path.join(tmp, 'waiting');
    await Promise.all([fs.mkdir(galleryRoot, { recursive: true }), fs.mkdir(waitingRoot, { recursive: true })]);
    const db = createMigratedMemoryDb();
    try {
      const now = new Date().toISOString();
      seedCreator(db, 1, 'SynthOutcomeCreator');
      db.prepare(
        `INSERT INTO upstream_unpack_jobs(
           id, creator_id, source, source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
           waiting_parent_name, waiting_work_dir_name, status, cleanup_status, cleanup_error, created_at, updated_at
         ) VALUES(801, 1, 'ecytt', 'R:/inbox/030.7z', '030.7z', 100, 1700000000000, 'sha801', 'SynthOutcomeCreator', 'NO.030 套装', 'ingested', 'failed', 'EBUSY', ?, ?)`
      ).run(now, now);
      db.prepare(
        `INSERT INTO local_admission_web_batches(id, creator_id, input_root, state, created_at, updated_at, context_json)
         VALUES('batch-outcome-1', 1, ?, 'completed', ?, ?, '{}')`
      ).run(waitingRoot, now, now);
      db.prepare(
        `INSERT INTO archive_local_admission_plans(plan_id, content_hash, payload_json)
         VALUES('batch-outcome-1', 'hash-outcome-1', '{"creatorId":1,"items":[{"key":"item-1"}]}')`
      ).run();
      db.prepare(
        `INSERT INTO archive_local_admission_items(plan_id, item_key, state, manifest_json)
         VALUES('batch-outcome-1', 'item-1', 'completed', '[]')`
      ).run();
      db.prepare(
        `INSERT INTO local_admission_web_items(batch_id, item_key, position, summary_json, action)
         VALUES('batch-outcome-1', 'item-1', 0, ?, 'new')`
      ).run(
        JSON.stringify({
          key: 'item-1',
          sourceRelativePath: 'NO.030 套装',
          targetPath: path.join(galleryRoot, 'SynthOutcomeCreator', 'NO.030 套装'),
          displayTitle: 'NO.030 套装',
          group: 'A',
          summary: { images: 1, videos: 0, other: 0, bytes: 100 },
          candidates: [],
          conflicts: [],
          ads: [],
          state: 'completed',
          upstreamOrigin: { unpackJobId: 801, source: 'ecytt', entryId: 941, sourceOrder: 30 }
        })
      );

      const webSvc = new LocalAdmissionWebService(db, galleryRoot);
      const page = webSvc.items('batch-outcome-1', 1, 20);
      expect(page.items).toHaveLength(1);
      expect(page.items[0]?.upstreamOutcome).toEqual({
        fulfilled: true,
        recycled: false,
        jobStatus: 'ingested',
        cleanupStatus: 'failed',
        cleanupOutcome: 'failed'
      });
      db.exec(`UPDATE upstream_unpack_jobs SET cleanup_error='[cleanup_targets:source=recycled,processing=failed] fixture'
               WHERE id=801`);
      expect(webSvc.items('batch-outcome-1', 1, 20).items[0]?.upstreamOutcome).toMatchObject({
        fulfilled: true,
        cleanupStatus: 'failed',
        cleanupTargets: { sourceArchive: 'recycled', processingDir: 'failed' }
      });
    } finally {
      db.close();
    }
  });

  it('prevents Tier 3B quotedCores & Tier 0 asymmetric non-first VOL mismatches from absorbing VOL.02', () => {
    const db = createMigratedMemoryDb();
    try {
      const now = new Date().toISOString();
      seedCreator(db, 1, 'SynthVolTier3B');
      db.prepare(`INSERT INTO folders(id, volume_id, slug, name, folder_path, role) VALUES(40, 1, 'slug-40', 'SynthVolTier3B', 'SynthVolTier3B', 'normal')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
         VALUES(40, 1, 1, 40, 'R:/gallery', 'SynthVolTier3B', 'R:/gallery/SynthVolTier3B', 'SynthVolTier3B', 'matched', ?, 1)`
      ).run(now);
      // Local work 1: VOL.01 《樱花祭》 (triggers Tier 3B quotedCores if VOL conflict isn't vetoed!)
      seedPostWithImage(db, { folderId: 40, postId: 401, imageId: 4001, creatorDir: 'SynthVolTier3B', workDir: 'VOL.01 《樱花祭》', now });
      seedLocalWork(db, { workId: 401, creatorId: 1, folderId: 40, postId: 401, creatorDir: 'SynthVolTier3B', workDir: 'VOL.01 《樱花祭》', displayTitle: 'VOL.01 《樱花祭》', now });
      // Local work 2: unnumbered 《月光曲》 (tests Tier 0 asymmetric non-first VOL.02 guard)
      seedPostWithImage(db, { folderId: 40, postId: 402, imageId: 4002, creatorDir: 'SynthVolTier3B', workDir: '月光曲', now });
      seedLocalWork(db, { workId: 402, creatorId: 1, folderId: 40, postId: 402, creatorDir: 'SynthVolTier3B', workDir: '月光曲', displayTitle: '月光曲', now });

      const radar = new UpstreamRadarService(db);
      const bound = radar.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 8005, creatorId: 1, collectionTitle: 'SynthVolTier3B 合集' }]
      });
      const subId = bound.subscriptionIds[0]!;
      db.prepare(
        `INSERT INTO upstream_catalog_entries(id, subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, content_hash)
         VALUES
           (941, ?, 'ecytt', 'ord:1', 1, 'NO.001', 'VOL.02 《樱花祭》 [40P]', 'VOL.02 《樱花祭》', 'hash941'),
           (942, ?, 'ecytt', 'ord:2', 2, 'NO.002', 'VOL.02 月光曲 [30P]', 'VOL.02 月光曲', 'hash942')`
      ).run(subId, subId);

      const rec = radar.getCreatorReconciliation(1, 'ecytt');
      const all = [...rec.buckets.confirmedSatisfied, ...rec.buckets.likelyOwnedUnaccepted, ...rec.buckets.netMissing];
      const e1 = all.find((e) => e.entryId === 941)!;
      const e2 = all.find((e) => e.entryId === 942)!;

      // Tier 3B must NOT pull VOL.02 《樱花祭》 into likely_owned_unaccepted via quotedCores!
      expect(e1.bucket).toBe('net_missing');
      expect(e1.canOneClickConfirm).toBe(false);
      // Tier 0 must NOT auto-confirm VOL.02 月光曲 against unnumbered local work 月光曲!
      expect(e2.canOneClickConfirm).toBe(false);
    } finally {
      db.close();
    }
  });

  it('excludes ambiguous duplicate waiting slots from bulk staleJobIds when the waiting directory exists on disk', async () => {
    const tmp = await makeTempDir('cosgallery-rsi-pr2-dupslot-');
    const galleryRoot = path.join(tmp, 'gallery');
    const waitingRoot = path.join(tmp, 'waiting');
    const creatorDir = path.join(waitingRoot, 'SynthDupCreator');
    const workDir = path.join(creatorDir, 'NO.050 重复槽位');
    await Promise.all([fs.mkdir(galleryRoot, { recursive: true }), fs.mkdir(workDir, { recursive: true })]);
    const db = createMigratedMemoryDb();
    try {
      const now = new Date().toISOString();
      seedCreator(db, 1, 'SynthDupCreator');
      db.prepare(
        `INSERT INTO upstream_unpack_jobs(
           id, creator_id, source, source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
           waiting_parent_name, waiting_work_dir_name, status, cleanup_status, created_at, updated_at
         ) VALUES
           (901, 1, 'ecytt', 'R:/inbox/050-old.7z', '050-old.7z', 100, 1700000000000, 'sha901', 'SynthDupCreator', 'NO.050 重复槽位', 'unpacked', 'not_ready', ?, ?),
           (902, 1, 'ecytt', 'R:/inbox/050-live.7z', '050-live.7z', 200, 1700000001000, 'sha902', 'SynthDupCreator', 'NO.050 重复槽位', 'unpacked', 'not_ready', ?, ?)`
      ).run(now, now, now, now);

      const webSvc = new LocalAdmissionWebService(db, galleryRoot);
      const summary = await (webSvc as unknown as {
        buildUnpackedReadySummary: (opts: {
          volumeId: number;
          waitingRoot: string;
          waitingRootKey: string;
          pendingSubdirsByParent: Map<string, string[]>;
          owningVolumeByCreatorId: Map<number, { volumeId: number; volumeName: string }>;
        }) => Promise<{ dirCount: number; staleJobCount: number; staleJobIds: number[] }>;
      }).buildUnpackedReadySummary({
        volumeId: 1,
        waitingRoot,
        waitingRootKey: computeWaitingRootKey(await canonicalizeLocalIngestPath(waitingRoot)),
        pendingSubdirsByParent: new Map([['SynthDupCreator', ['NO.050 重复槽位']]]),
        owningVolumeByCreatorId: new Map()
      });

      expect(summary.dirCount).toBe(0);
      expect(summary.staleJobCount).toBe(2);
      // Directory still exists on disk: bulk dismiss MUST NOT include live slot jobs!
      expect(summary.staleJobIds).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('protects unpacked jobs held by unfinished needs_review/failed confirmed admission plans from stale reporting and dismissal', async () => {
    const tmp = await makeTempDir('cosgallery-rsi-pr2-pending-plan-');
    const galleryRoot = path.join(tmp, 'gallery');
    const waitingRoot = path.join(tmp, 'waiting');
    await Promise.all([fs.mkdir(galleryRoot, { recursive: true }), fs.mkdir(waitingRoot, { recursive: true })]);
    const db = createMigratedMemoryDb();
    try {
      const now = new Date().toISOString();
      seedCreator(db, 1, 'SynthResumeCreator');
      db.prepare(
        `INSERT INTO upstream_unpack_jobs(
           id, creator_id, source, source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
           waiting_parent_name, waiting_work_dir_name, status, cleanup_status, created_at, updated_at
         ) VALUES(951, 1, 'ecytt', 'R:/inbox/051.7z', '051.7z', 100, 1700000000000, 'sha951', 'SynthResumeCreator', 'NO.051 已移入待续跑', 'unpacked', 'not_ready', ?, ?)`
      ).run(now, now);

      const confirmedPlanJson = JSON.stringify({
        planId: 'plan-paused-needs-review',
        creatorId: 1,
        items: [{ key: 'item-51', upstreamOrigin: { unpackJobId: 951, source: 'ecytt' } }]
      });
      db.prepare(
        `INSERT INTO local_admission_web_batches(id, creator_id, input_root, state, created_at, updated_at, context_json, confirmed_json)
         VALUES('plan-paused-needs-review', 1, ?, 'needs_review', ?, ?, '{}', ?)`
      ).run(waitingRoot, now, now, confirmedPlanJson);
      db.prepare(
        `INSERT INTO archive_local_admission_plans(plan_id, content_hash, payload_json)
         VALUES('plan-paused-needs-review', 'hash-paused-51', ?)`
      ).run(confirmedPlanJson);
      db.prepare(
        `INSERT INTO archive_local_admission_items(plan_id, item_key, state, manifest_json)
         VALUES('plan-paused-needs-review', 'item-51', 'indexed', '[]')`
      ).run();

      // 1. Even though the waiting directory was already moved into gallery, buildUnpackedReadySummary MUST NOT report it as stale!
      const webSvc = new LocalAdmissionWebService(db, galleryRoot);
      const summary = await (webSvc as unknown as {
        buildUnpackedReadySummary: (opts: {
          volumeId: number;
          waitingRoot: string;
          waitingRootKey: string;
          pendingSubdirsByParent: Map<string, string[]>;
          owningVolumeByCreatorId: Map<number, { volumeId: number; volumeName: string }>;
        }) => Promise<{ dirCount: number; staleJobCount: number; staleJobIds: number[] }>;
      }).buildUnpackedReadySummary({
        volumeId: 1,
        waitingRoot,
        waitingRootKey: computeWaitingRootKey(await canonicalizeLocalIngestPath(waitingRoot)),
        pendingSubdirsByParent: new Map(),
        owningVolumeByCreatorId: new Map()
      });
      expect(summary.staleJobCount).toBe(0);
      expect(summary.staleJobIds).toEqual([]);

      // 2. dismissStaleUnpackedJob MUST reject with 409 ADMISSION_IN_PROGRESS!
      const unpacker = new SafeArchiveUnpacker({ db, galleryRoot, waitingRoot, skipMultiVolumeTopologyCheck: true });
      let caught: unknown;
      try {
        unpacker.dismissStaleUnpackedJob(951);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SafeArchiveUnpackError);
      expect((caught as SafeArchiveUnpackError).status).toBe(409);
      expect((caught as SafeArchiveUnpackError).code).toBe('ADMISSION_IN_PROGRESS');
      const jobAfter = db.prepare('SELECT status FROM upstream_unpack_jobs WHERE id = 951').get() as { status: string };
      expect(jobAfter.status).toBe('unpacked');
    } finally {
      db.close();
    }
  });

  it('returns false without throwing when fulfillUpstreamOrigin encounters a cross-work binding conflict', async () => {
    const tmp = await makeTempDir('cosgallery-rsi-pr2-crosswork-');
    const galleryRoot = path.join(tmp, 'gallery');
    const waitingRoot = path.join(tmp, 'waiting');
    const liveInputRoot = path.join(waitingRoot, 'SynthCrossWork');
    const workDirAbs = path.join(galleryRoot, 'SynthCrossWork', 'NO.060 新套');
    await Promise.all([fs.mkdir(workDirAbs, { recursive: true }), fs.mkdir(liveInputRoot, { recursive: true })]);
    const db = createMigratedMemoryDb();
    try {
      const now = new Date().toISOString();
      seedCreator(db, 1, 'SynthCrossWork');
      db.prepare(`INSERT INTO folders(id, volume_id, slug, name, folder_path, role) VALUES(60, 1, 'slug-60', 'SynthCrossWork', 'SynthCrossWork', 'normal')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
         VALUES(60, 1, 1, 60, ?, 'SynthCrossWork', ?, 'SynthCrossWork', 'matched', ?, 1)`
      ).run(galleryRoot, path.join(galleryRoot, 'SynthCrossWork'), now);
      db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(601, 1, 'Existing Bound Work'), (602, 1, 'NO.060 新套')`).run();
      seedPostWithImage(db, { folderId: 60, postId: 602, imageId: 6002, creatorDir: 'SynthCrossWork', workDir: 'NO.060 新套', now });
      db.prepare(
        `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, match_status, scanned_at, is_active)
         VALUES(602, 60, 602, 602, 'NO.060 新套', ?, 'NO.060 新套', 1, 0, 'matched', ?, 1)`
      ).run(workDirAbs, now);

      const radar = new UpstreamRadarService(db);
      const bound = radar.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 8060, creatorId: 1, collectionTitle: 'SynthCrossWork 合集' }]
      });
      const subId = bound.subscriptionIds[0]!;
      db.prepare(
        `INSERT INTO upstream_catalog_entries(id, subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, content_hash)
         VALUES(960, ?, 'ecytt', 'ord:60', 60, 'NO.060', 'NO.060 新套 [10P]', '新套', 'hash960')`
      ).run(subId);
      const col = db
        .prepare("SELECT id FROM archive_catalog_collections WHERE source = 'ecytt' AND source_collection_id = 'post:8060'")
        .get() as { id: number };
      // Pre-bind ord:60 to DIFFERENT work 601
      db.prepare(
        `INSERT INTO archive_catalog_source_works(id, work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
         VALUES(660, 601, ?, 'ecytt', 'ord:60', 60, 'NO.060 新套', 1, ?, ?)`
      ).run(col.id, now, now);
      db.prepare(
        `INSERT INTO upstream_unpack_jobs(
           id, subscription_id, entry_id, creator_id, source,
           source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
           waiting_parent_name, waiting_work_dir_name, status, cleanup_status, created_at, updated_at
         ) VALUES(760, ?, 960, 1, 'ecytt', ?, '060.7z', 100, 1700000000000, 'sha760', 'SynthCrossWork', 'NO.060 新套', 'unpacked', 'not_ready', ?, ?)`
      ).run(subId, path.join(tmp, 'inbox', '060.7z'), now, now);

      const manifest = [{ relativePath: '01.jpg', size: 2048, mtimeMs: 1000, kind: 'image' as const }];
      const manifestSummary = computeWaitingManifestSummaryFromEntries(manifest);
      writeUpstreamUnpackProvenance(db, {
        version: 1,
        unpackJobId: 760,
        creatorId: 1,
        targetVolumeId: 1,
        waitingRootKey: computeWaitingRootKey(await canonicalizeLocalIngestPath(waitingRoot)),
        waitingParentName: 'SynthCrossWork',
        waitingWorkDirName: 'NO.060 新套',
        dirDev: '1',
        dirIno: '2',
        fileCount: manifestSummary.fileCount,
        totalBytes: manifestSummary.totalBytes,
        manifestDigest: manifestSummary.manifestDigest,
        publishedAt: now
      });

      const admission = new LocalFolderAdmissionService(db, galleryRoot);
      const identity = new WorkIdentityService(db);
      const fulfillFn = (admission as unknown as {
        fulfillUpstreamOrigin: (...args: unknown[]) => Promise<boolean>;
      }).fulfillUpstreamOrigin.bind(admission);

      // Must safely return false (NO throw!) and keep work 601 untouched
      const ok = await fulfillFn(
        { planId: 'plan-cross-60', creatorId: 1, inputRoot: liveInputRoot, galleryRoot, creatorDirectory: 'SynthCrossWork' },
        {
          key: 'item-60',
          sourceRelativePath: 'NO.060 新套',
          targetPath: workDirAbs,
          displayTitle: 'NO.060 新套',
          manifest,
          localOnly: false,
          upstreamOrigin: { unpackJobId: 760, subscriptionId: subId, entryId: 960, source: 'ecytt', sourceOrder: 60, manifestDigest: manifestSummary.manifestDigest }
        },
        identity,
        602,
        602,
        { volumeId: 1, isRebound: false },
        liveInputRoot
      );
      expect(ok).toBe(false);
      const sw = db.prepare('SELECT work_id FROM archive_catalog_source_works WHERE id = 660').get() as { work_id: number };
      expect(sw.work_id).toBe(601);
    } finally {
      db.close();
    }
  });
});
