import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import { log } from '../src/services/log-service.js';
import {
  configureUpstreamRadarSchedulerForTest,
  triggerUpstreamRadarSchedulerTick
} from '../src/services/upstream/upstream-scheduler.js';
import { isValidGmtTimestamp, parseGmtTimestampMs } from '../src/services/upstream/upstream-parser-shared.js';
import {
  buildCanonicalDeclarationSnapshot,
  detectSubstantiveDeclarationDrift,
  invalidateUpstreamRadarCache,
  UpstreamRadarService
} from '../src/services/upstream/upstream-radar-service.js';
import { ArchiveLocalFulfillmentService } from '../src/services/archive-local-fulfillment-service.js';
import { LocalFolderAdmissionService } from '../src/services/local-folder-admission-service.js';
import {
  computeWaitingManifestSummaryFromEntries,
  computeWaitingRootKey,
  writeUpstreamUnpackProvenance
} from '../src/services/upstream/safe-archive-unpacker.js';
import { loadOccupiedStagingTasksByEntryId } from '../src/services/upstream/upstream-staging-occupancy.js';
import { UpstreamStagingService } from '../src/services/upstream/upstream-staging-service.js';
import { WorkIdentityService } from '../src/services/work-identity-service.js';

const NOW = '2026-12-16T00:00:00.000Z';
const TEST_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

function seedVolume(db: DatabaseSync, rootPath: string) {
  db.prepare(
    `INSERT OR REPLACE INTO storage_volumes
     (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, is_default_ingest_target, access_mode, sort_order)
     VALUES (1, 'vol-uuid-1', 'primary', 'Primary', 'local', ?, ?, 1, 1, 1, 1, 'read_write', 1)`
  ).run(rootPath, rootPath.toLowerCase());
}

function seedSource(db: DatabaseSync, cursorModifiedGmt: string | null = null) {
  db.prepare(
    `INSERT OR REPLACE INTO upstream_sources
     (source, adapter_kind, display_name, enabled, mirror_domains_json, active_domain, category_slugs_json, excluded_category_ids_json, sync_interval_minutes, cursor_modified_gmt, last_synced_at, last_sync_status, last_sync_error, updated_at)
     VALUES ('ecytt', 'wordpress-zibll', 'Ecytt', 1, '["example.invalid"]', 'example.invalid', '["cosplay-gallery"]', '[10]', 720, ?, ?, ?, NULL, ?)`
  ).run(cursorModifiedGmt, cursorModifiedGmt ? NOW : null, cursorModifiedGmt ? 'ok' : null, NOW);
}

function seedCreatorWithLiveWork(
  db: DatabaseSync,
  options: {
    creatorId: number;
    creatorName: string;
    workId: number;
    workTitle: string;
    localFolderId: number;
    localWorkId: number;
    galleryFolderId: number;
    postId: number;
    imageId: number;
    galleryRoot: string;
    workDirName: string;
    images?: number;
    videos?: number;
    bytes?: number;
  }
) {
  db.prepare(
    `INSERT OR IGNORE INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
     VALUES (?, ?, ?, 'test', ?, 1, ?, ?)`
  ).run(options.creatorId, options.creatorName, options.creatorName.toLowerCase(), `creator-${options.creatorId}`, NOW, NOW);

  db.prepare(
    `INSERT OR IGNORE INTO folders (id, slug, name, folder_path, volume_id, role, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, 'normal', ?, ?)`
  ).run(options.galleryFolderId, `folder-${options.galleryFolderId}`, options.creatorName, options.creatorName, NOW, NOW);

  const sourcePath = `${options.creatorName}/${options.workDirName}`;
  db.prepare(
    `INSERT INTO posts (id, folder_id, source_path, post_type, sort_timestamp, is_deleted, is_trashed, created_at, updated_at)
     VALUES (?, ?, ?, 'carousel', 1700000000, 0, 0, ?, ?)`
  ).run(options.postId, options.galleryFolderId, sourcePath, NOW, NOW);

  db.prepare(
    `INSERT INTO images (id, folder_id, relative_path, absolute_path, filename, extension, mime_type, media_type, width, height, file_size, mtime_ms, checksum_or_fingerprint, first_seen_at, sort_timestamp, thumbnail_path, preview_path, is_deleted, is_trashed, created_at, updated_at)
     VALUES (?, ?, ?, ?, '001.jpg', '.jpg', 'image/jpeg', 'image', 1000, 1000, 1024, 1700000000000, ?, ?, 1700000000, ?, ?, 0, 0, ?, ?)`
  ).run(
    options.imageId,
    options.galleryFolderId,
    `${sourcePath}/001.jpg`,
    path.join(options.galleryRoot, options.creatorName, options.workDirName, '001.jpg'),
    `fp-${options.imageId}`,
    NOW,
    `t/${options.imageId}.webp`,
    `p/${options.imageId}.webp`,
    NOW,
    NOW
  );

  db.prepare(`INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, 1)`).run(options.postId, options.imageId);

  db.prepare(
    `INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy, created_at, updated_at)
     VALUES (?, ?, ?, 'auto', ?, ?)`
  ).run(options.workId, options.creatorId, options.workTitle, NOW, NOW);

  db.prepare(
    `INSERT OR IGNORE INTO archive_catalog_local_creator_folders
     (id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at, created_at, updated_at)
     VALUES (?, 1, ?, ?, ?, ?, ?, ?, 'matched', 1, ?, ?, ?)`
  ).run(
    options.localFolderId,
    options.creatorId,
    options.galleryFolderId,
    options.galleryRoot,
    options.creatorName,
    path.join(options.galleryRoot, options.creatorName),
    options.creatorName,
    NOW,
    NOW,
    NOW
  );

  db.prepare(
    `INSERT INTO archive_catalog_local_works
     (id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, match_status, is_active, image_count, video_count, total_bytes, scanned_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'matched', 1, ?, ?, ?, ?, ?, ?)`
  ).run(
    options.localWorkId,
    options.localFolderId,
    options.workId,
    options.postId,
    options.workDirName,
    path.join(options.galleryRoot, options.creatorName, options.workDirName),
    options.workDirName,
    options.images ?? 40,
    options.videos ?? 0,
    options.bytes ?? 200 * 1024 * 1024,
    NOW,
    NOW,
    NOW
  );
  db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?').run(
    options.localWorkId,
    options.workId
  );
}

function seedSubscription(
  db: DatabaseSync,
  options: {
    id: number;
    creatorId: number;
    wpPostId: number;
    title: string;
    lastModifiedGmt?: string | null;
  }
) {
  db.prepare(
    `INSERT INTO upstream_subscriptions
     (id, source, creator_id, source_collection_id, wp_post_id, collection_title, is_active, last_modified_gmt, last_sync_status, created_at, updated_at)
     VALUES (?, 'ecytt', ?, ?, ?, ?, 1, ?, ?, ?, ?)`
  ).run(
    options.id,
    options.creatorId,
    `post:${options.wpPostId}`,
    options.wpPostId,
    options.title,
    options.lastModifiedGmt ?? null,
    options.lastModifiedGmt ? 'ok' : null,
    NOW,
    NOW
  );
}

function seedEntry(
  db: DatabaseSync,
  options: {
    id: number;
    subscriptionId: number;
    entryKey: string;
    sourceOrder: number | null;
    sourceOrderLabel: string | null;
    cleanTitle: string;
    mediaSummary: string | null;
    declaredImages: number | null;
    declaredVideos: number | null;
    declaredBytes: number | null;
    orderCollision?: number;
    isActive?: number;
  }
) {
  db.prepare(
    `INSERT INTO upstream_catalog_entries
     (id, subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, media_summary,
      declared_images, declared_videos, declared_bytes, order_collision, is_active, first_seen_at, last_seen_at, content_hash, metadata_json)
     VALUES (?, ?, 'ecytt', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')`
  ).run(
    options.id,
    options.subscriptionId,
    options.entryKey,
    options.sourceOrder,
    options.sourceOrderLabel,
    `${options.sourceOrderLabel ?? ''} ${options.cleanTitle}`.trim(),
    options.cleanTitle,
    options.mediaSummary,
    options.declaredImages,
    options.declaredVideos,
    options.declaredBytes,
    options.orderCollision ?? 0,
    options.isActive ?? 1,
    NOW,
    NOW,
    `hash-${options.id}`
  );
}

describe('Governance Stage 2 — Module 3: Upstream Declaration Drift, Sync Hardening & Subtraction (§5.2, §5.3, §7.3)', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    invalidateUpstreamRadarCache();
    await UpstreamRadarService.waitForIdle();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // =========================================================================
  // §5.2: Substantive source declaration drift (all 5 scenarios)
  // =========================================================================
  it('§5.2: routes same-key declaration drift to manual review, blocks HWM/staging/stale-preview, and preserves audit history on re-confirm', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-stage2-s52-drift-'));
    tempRoots.push(tempDir);
    const galleryRoot = path.join(tempDir, 'gallery');
    await fs.mkdir(path.join(galleryRoot, 'Alpha', 'Spring Set'), { recursive: true });

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedVolume(db, galleryRoot);
      seedSource(db, '2026-12-10T00:00:00');
      seedCreatorWithLiveWork(db, {
        creatorId: 1,
        creatorName: 'Alpha',
        workId: 100,
        workTitle: 'Spring Set',
        localFolderId: 10,
        localWorkId: 100,
        galleryFolderId: 10,
        postId: 1001,
        imageId: 10001,
        galleryRoot,
        workDirName: 'Spring Set',
        images: 40,
        videos: 0,
        bytes: 200 * 1024 * 1024
      });
      seedSubscription(db, { id: 1, creatorId: 1, wpPostId: 500, title: 'Alpha 合集' });
      seedEntry(db, {
        id: 10,
        subscriptionId: 1,
        entryKey: 'ord:10',
        sourceOrder: 10,
        sourceOrderLabel: 'NO.010',
        cleanTitle: 'Spring Set',
        mediaSummary: '40P-200MB',
        declaredImages: 40,
        declaredVideos: 0,
        declaredBytes: 200 * 1024 * 1024
      });

      const radar = new UpstreamRadarService(db);
      // Initial sign-off succeeds
      const initReceipt = radar.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'init-signoff-1',
        items: [{ entryId: 10, localWorkId: 100 }]
      });
      expect(initReceipt.confirmedCount).toBe(1);

      // Scenario 4: Harmless formatting / whitespace / punctuation / unit spelling noise -> ZERO drift!
      db.prepare(
        `UPDATE upstream_catalog_entries
         SET clean_title = '  Spring   Set!  ', media_summary = '40P / 200M',
             declared_images = 40, declared_videos = NULL, declared_bytes = ?
         WHERE id = 10`
      ).run(200 * 1024 * 1024);
      invalidateUpstreamRadarCache();
      const noiseRec = radar.getCreatorReconciliation(1, 'ecytt');
      expect(noiseRec.counts.confirmedSatisfied).toBe(1);
      expect(noiseRec.counts.likelyOwnedDeclarationChanged).toBe(0);
      expect(noiseRec.buckets.confirmedSatisfied).toHaveLength(1);

      // Scenario 1: Substantive declaration drift (title + counts + size expanded)
      db.prepare(
        `UPDATE upstream_catalog_entries
         SET clean_title = 'Spring Set Deluxe Edition', media_summary = '65P2V-680MB',
             declared_images = 65, declared_videos = 2, declared_bytes = ?
         WHERE id = 10`
      ).run(680 * 1024 * 1024);
      invalidateUpstreamRadarCache();

      const ov = radar.getOverview('ecytt');
      const driftRec = radar.getCreatorReconciliation(1, 'ecytt');
      // Overview and detail counts agree 100%
      expect(ov[0]!.counts).toEqual(driftRec.counts);
      expect(driftRec.counts.confirmedSatisfied).toBe(0);
      expect(driftRec.counts.likelyOwnedDeclarationChanged).toBe(1);
      expect(driftRec.counts.likelyOwnedUnaccepted).toBe(1);
      expect(driftRec.counts.likelyOwnedConfirmable).toBe(0);
      expect(driftRec.counts.netMissing).toBe(0);
      expect(driftRec.counts.reliableHighWaterMark).toBeNull();

      const drifted = driftRec.buckets.likelyOwnedUnaccepted[0]!;
      expect(drifted.subKind).toBe('source_declaration_changed');
      expect(drifted.canOneClickConfirm).toBe(false);
      expect(drifted.recommendedLocalWorkId).toBeNull();
      expect(drifted.declarationFingerprint).toBeTruthy();
      expect(drifted.declarationChange).toMatchObject({
        kind: 'same_key_drift',
        previousSourceWorkId: 'ord:10',
        previousWorkId: 100
      });
      expect(drifted.declarationChange!.changedFields).toEqual(expect.arrayContaining(['title', 'images', 'videos', 'bytes']));

      // Excluded from pending-feed, backlog-preview (Tier 0 & highConfidenceManual), and staging enqueue
      expect(radar.getPendingFeed({ source: 'ecytt' }).totalEntries).toBe(0);
      const backlog = radar.getBacklogPreview('ecytt');
      expect(backlog.tier0Confirm.totalConfirmableEntries).toBe(0);
      expect(backlog.highConfidenceManual.totalEntries).toBe(0);
      const staging = new UpstreamStagingService(db);
      expect(() => staging.createOrAppendBatch({ entryIds: [10], source: 'ecytt' })).toThrow(/没有可加入暂存批次/);

      // Re-confirm without expectedDeclarationFingerprint -> 409 DECLARATION_CONFIRMATION_REQUIRED
      expect(() =>
        radar.confirmLegacyLocalCoverageBatch(1, {
          source: 'ecytt',
          requestKey: 'reconfirm-missing-fp',
          items: [{ entryId: 10, localWorkId: 100 }]
        })
      ).toThrow(/声明指纹/);

      // Scenario 5: Preview stale before re-confirm (wrong fingerprint) -> 409 DECLARATION_CHANGED_SINCE_PREVIEW
      expect(() =>
        radar.confirmLegacyLocalCoverageBatch(1, {
          source: 'ecytt',
          requestKey: 'reconfirm-stale-fp',
          items: [{ entryId: 10, localWorkId: 100, expectedDeclarationFingerprint: '000000000000000000000000' }]
        })
      ).toThrow(/再次变化/);

      // Re-confirm with current preview declarationFingerprint succeeds without revoking historical rows
      const reconfirmReceipt = radar.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'reconfirm-ok-1',
        items: [{ entryId: 10, localWorkId: 100, expectedDeclarationFingerprint: drifted.declarationFingerprint! }]
      });
      expect(reconfirmReceipt.confirmedCount).toBe(1);

      // Historical decisions & fulfillments remain active/unrevoked, and a new active accept_version was appended
      const acceptDecisions = db
        .prepare("SELECT id, state FROM archive_catalog_work_decisions WHERE kind = 'accept_version' ORDER BY id")
        .all() as Array<{ id: number; state: string }>;
      expect(acceptDecisions).toHaveLength(2);
      expect(acceptDecisions.every((d) => d.state === 'active')).toBe(true);

      // Now back in confirmed_satisfied, and replaying same requestKey + fingerprint is idempotent
      const afterRec = radar.getCreatorReconciliation(1, 'ecytt');
      expect(afterRec.counts.confirmedSatisfied).toBe(1);
      expect(afterRec.counts.likelyOwnedDeclarationChanged).toBe(0);

      const replay = radar.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'reconfirm-ok-1',
        items: [{ entryId: 10, localWorkId: 100, expectedDeclarationFingerprint: drifted.declarationFingerprint! }]
      });
      expect(replay.confirmedCount).toBe(0);
      expect(replay.skippedAlreadyFulfilled).toBe(1);
    } finally {
      db.close();
    }
  });

  it('§5.2 Scenarios 2 & 3: handles order-collision key shift with superseding and protects cross-platform sibling Work', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-stage2-s52-collision-'));
    tempRoots.push(tempDir);
    const galleryRoot = path.join(tempDir, 'gallery');
    await fs.mkdir(path.join(galleryRoot, 'Alpha', 'Set 263 A'), { recursive: true });
    await fs.mkdir(path.join(galleryRoot, 'Alpha', 'Other Work'), { recursive: true });

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedVolume(db, galleryRoot);
      seedSource(db, '2026-12-10T00:00:00');
      seedCreatorWithLiveWork(db, {
        creatorId: 1,
        creatorName: 'Alpha',
        workId: 100,
        workTitle: 'Set 263 A',
        localFolderId: 10,
        localWorkId: 100,
        galleryFolderId: 10,
        postId: 1001,
        imageId: 10001,
        galleryRoot,
        workDirName: 'Set 263 A',
        images: 40,
        bytes: 200 * 1024 * 1024
      });
      // Second distinct Work for cross-work merge protection check
      seedCreatorWithLiveWork(db, {
        creatorId: 1,
        creatorName: 'Alpha',
        workId: 200,
        workTitle: 'Other Work',
        localFolderId: 10,
        localWorkId: 200,
        galleryFolderId: 10,
        postId: 1002,
        imageId: 10002,
        galleryRoot,
        workDirName: 'Other Work',
        images: 30,
        bytes: 150 * 1024 * 1024
      });
      // Cross-platform Costuan source attached to Work 100
      db.prepare(
        `INSERT INTO archive_catalog_collections (id, creator_id, source, source_collection_id, title, observed_at)
         VALUES (99, 1, 'costuan', 'costuan-col-1', 'Alpha Costuan', ?)`
      ).run(NOW);
      db.prepare(
        `INSERT INTO archive_catalog_source_works
         (id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, media_summary, is_active, first_seen_at, last_seen_at)
         VALUES (999, 100, 99, 'costuan', 'NO.263', 263, 'NO.263', 'Set 263 A', '40P-200MB', 1, ?, ?)`
      ).run(NOW, NOW);

      seedSubscription(db, { id: 1, creatorId: 1, wpPostId: 500, title: 'Alpha 合集' });
      seedEntry(db, {
        id: 263,
        subscriptionId: 1,
        entryKey: 'ord:263',
        sourceOrder: 263,
        sourceOrderLabel: 'NO.263',
        cleanTitle: 'Set 263 A',
        mediaSummary: '40P-200MB',
        declaredImages: 40,
        declaredVideos: 0,
        declaredBytes: 200 * 1024 * 1024
      });

      const radar = new UpstreamRadarService(db);
      const signoff = radar.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'signoff-263',
        items: [{ entryId: 263, localWorkId: 100 }]
      });
      expect(signoff.confirmedCount).toBe(1);
      expect(signoff.coMigratedSiblingCount).toBe(1);

      // Upstream splits NO.263 into two colliding keys (deactivating ord:263)
      db.prepare('UPDATE upstream_catalog_entries SET is_active = 0 WHERE id = 263').run();
      seedEntry(db, {
        id: 264,
        subscriptionId: 1,
        entryKey: 'ord:263#c:aaaaaaaa',
        sourceOrder: 263,
        sourceOrderLabel: 'NO.263',
        cleanTitle: 'Set 263 A',
        mediaSummary: '40P-200MB',
        declaredImages: 40,
        declaredVideos: 0,
        declaredBytes: 200 * 1024 * 1024,
        orderCollision: 1
      });
      seedEntry(db, {
        id: 265,
        subscriptionId: 1,
        entryKey: 'ord:263#c:bbbbbbbb',
        sourceOrder: 263,
        sourceOrderLabel: 'NO.263',
        cleanTitle: 'Set 263 Brand New B',
        mediaSummary: '55P-350MB',
        declaredImages: 55,
        declaredVideos: 0,
        declaredBytes: 350 * 1024 * 1024,
        orderCollision: 1
      });
      invalidateUpstreamRadarCache();

      // Before manual re-confirm: BOTH colliding entries route to source_declaration_changed (zero auto-confirm, zero HWM)
      const splitRec = radar.getCreatorReconciliation(1, 'ecytt');
      expect(splitRec.counts.confirmedSatisfied).toBe(0);
      expect(splitRec.counts.likelyOwnedDeclarationChanged).toBe(2);
      expect(splitRec.counts.likelyOwnedConfirmable).toBe(0);
      expect(splitRec.counts.netMissing).toBe(0);

      const entryA = splitRec.buckets.likelyOwnedUnaccepted.find((e) => e.entryId === 264)!;
      expect(entryA.subKind).toBe('source_declaration_changed');
      expect(entryA.declarationChange?.kind).toBe('order_collision_key_shift');
      expect(entryA.canOneClickConfirm).toBe(false);

      // Missing fingerprint rejected with 409
      expect(() =>
        radar.confirmLegacyLocalCoverageBatch(1, {
          source: 'ecytt',
          requestKey: 'confirm-split-a-no-fp',
          items: [{ entryId: 264, localWorkId: 100 }]
        })
      ).toThrow(/声明指纹/);

      // Manually confirming entryA onto Work 100 succeeds and supersedes orphaned ord:263!
      const confirmA = radar.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'confirm-split-a',
        items: [{ entryId: 264, localWorkId: 100, expectedDeclarationFingerprint: entryA.declarationFingerprint! }]
      });
      expect(confirmA.confirmedCount).toBe(1);

      // Now entryA is confirmed_satisfied, Costuan sibling Work 100 is untouched, and entryB cleanly returns to net_missing!
      const postSplitRec = radar.getCreatorReconciliation(1, 'ecytt');
      expect(postSplitRec.counts.confirmedSatisfied).toBe(1);
      expect(postSplitRec.counts.likelyOwnedDeclarationChanged).toBe(0);
      expect(postSplitRec.counts.netMissing).toBe(1);
      expect(postSplitRec.buckets.netMissing[0]).toMatchObject({
        entryId: 265,
        orderCollision: true
      });
      expect(db.prepare('SELECT work_id, is_active FROM archive_catalog_source_works WHERE id = 999').get()).toEqual({
        work_id: 100,
        is_active: 1
      });

      // Cross-work protection: drifting entryA cannot be bound onto Work 200 (409 EXISTING_WORK_MERGE_UNSUPPORTED)
      db.prepare("UPDATE upstream_catalog_entries SET clean_title = 'Set 263 A v2' WHERE id = 264").run();
      invalidateUpstreamRadarCache();
      const driftedA = radar.getCreatorReconciliation(1, 'ecytt').buckets.likelyOwnedUnaccepted[0]!;
      expect(() =>
        radar.confirmLegacyLocalCoverageBatch(1, {
          source: 'ecytt',
          requestKey: 'bad-cross-work',
          items: [{ entryId: 264, localWorkId: 200, expectedDeclarationFingerprint: driftedA.declarationFingerprint! }]
        })
      ).toThrow(/禁止合并 Work/);
    } finally {
      db.close();
    }
  });

  // =========================================================================
  // §5.3: Incremental sync cap/completeness, cursor safety, lockKey & isolation
  // =========================================================================
  it('§5.3: detects 5-page cap truncation and headerless cap without advancing cursor, while accepting WP 400 EOF cleanly', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSource(db, '2026-12-10T00:00:00');
      db.prepare(
        `INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES (1, 'Alpha', 'alpha', 'test', 'creator-1', 1, ?, ?)`
      ).run(NOW, NOW);
      seedSubscription(db, {
        id: 1,
        creatorId: 1,
        wpPostId: 500,
        title: 'Alpha 合集',
        lastModifiedGmt: '2026-12-10T00:00:00'
      });

      const makePageItems = (startId: number, count: number, modifiedGmt: string) =>
        Array.from({ length: count }, (_, idx) => ({
          id: startId + idx,
          modified_gmt: modifiedGmt,
          categories: [2]
        }));

      // Case 1: 5 full pages with x-wp-totalpages: 6 -> truncated, cursor MUST NOT advance, status = 'partial'
      const radarTruncated = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (url: string | URL) => {
          const u = new URL(String(url));
          const page = Number(u.searchParams.get('page') ?? '1');
          return new Response(JSON.stringify(makePageItems(page * 1000, 100, '2026-12-12T12:00:00')), {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-wp-totalpages': '6' }
          });
        }) as typeof fetch
      });
      const res1 = await radarTruncated.syncSource('ecytt');
      expect(res1.incrementalTruncated).toBe(true);
      expect(res1.isComplete).toBe(false);
      expect(res1.cursorAdvanced).toBe(false);
      expect(res1.cursorModifiedGmt).toBe('2026-12-10T00:00:00');
      expect(db.prepare("SELECT last_sync_status, cursor_modified_gmt FROM upstream_sources WHERE source = 'ecytt'").get()).toEqual({
        last_sync_status: 'partial',
        cursor_modified_gmt: '2026-12-10T00:00:00'
      });

      // Case 2: Missing x-wp-totalpages header on 5 full 100-item pages -> also fail-safe truncated!
      const radarHeaderlessCap = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (url: string | URL) => {
          const u = new URL(String(url));
          const page = Number(u.searchParams.get('page') ?? '1');
          return new Response(JSON.stringify(makePageItems(page * 1000, 100, '2026-12-12T12:00:00')), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }) as typeof fetch
      });
      const res2 = await radarHeaderlessCap.syncSource('ecytt');
      expect(res2.incrementalTruncated).toBe(true);
      expect(res2.isComplete).toBe(false);
      expect(res2.cursorModifiedGmt).toBe('2026-12-10T00:00:00');

      // Case 3: Missing x-wp-totalpages on page 1 (exact 100 items) followed by WP 400 rest_post_invalid_page_number on page 2 -> clean EOF!
      const radarClean400 = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (url: string | URL) => {
          const u = new URL(String(url));
          const page = Number(u.searchParams.get('page') ?? '1');
          if (page === 1) {
            return new Response(JSON.stringify(makePageItems(1000, 100, '2026-12-12T15:00:00')), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          return new Response(JSON.stringify({ code: 'rest_post_invalid_page_number', message: 'Invalid page' }), {
            status: 400,
            headers: { 'content-type': 'application/json' }
          });
        }) as typeof fetch
      });
      const res3 = await radarClean400.syncSource('ecytt');
      expect(res3.incrementalTruncated).toBe(false);
      expect(res3.isComplete).toBe(true);
      expect(res3.cursorAdvanced).toBe(true);
      expect(res3.cursorModifiedGmt).toBe('2026-12-12T15:00:00');
    } finally {
      db.close();
    }
  });

  it('§5.3: marks Stage-A discovered post missing in Stage-B as missing_from_upstream, isolates targeted syncs, and removes subMaxRow cursor leap', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSource(db, '2026-12-10T00:00:00');
      db.prepare(
        `INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES (1, 'Alpha', 'alpha', 'test', 'creator-1', 1, ?, ?), (2, 'Beta', 'beta', 'test', 'creator-2', 1, ?, ?)`
      ).run(NOW, NOW, NOW, NOW);
      seedSubscription(db, {
        id: 1,
        creatorId: 1,
        wpPostId: 501,
        title: 'Alpha 合集',
        lastModifiedGmt: '2026-12-10T00:00:00'
      });
      seedSubscription(db, {
        id: 2,
        creatorId: 2,
        wpPostId: 502,
        title: 'Beta 合集',
        lastModifiedGmt: '2026-12-10T00:00:00'
      });

      // 1. Stage-A discovers post 501 modified, Stage-B include=501 returns [] -> missing_from_upstream, cursor held!
      const radarMissingBody = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (url: string | URL) => {
          const u = new URL(String(url));
          if (u.searchParams.has('modified_after')) {
            return new Response(
              JSON.stringify([{ id: 501, modified_gmt: '2026-12-11T00:00:00', categories: [2] }]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }) as typeof fetch
      });
      const missingRes = await radarMissingBody.syncSource('ecytt');
      expect(missingRes.errorCount).toBe(1);
      expect(missingRes.isComplete).toBe(false);
      expect(missingRes.missingPostIds).toEqual([501]);
      expect(missingRes.outcomes.find((o) => o.subscriptionId === 1)?.status).toBe('missing_from_upstream');
      expect(missingRes.cursorModifiedGmt).toBe('2026-12-10T00:00:00');

      // Reset source status to ok before testing targeted isolation
      db.prepare(
        "UPDATE upstream_sources SET last_sync_status = 'ok', last_sync_error = NULL, last_synced_at = '2026-12-10T01:00:00.000Z' WHERE source = 'ecytt'"
      ).run();

      // 2. Targeted sync failure MUST NOT touch upstream_sources.last_sync_status/error/last_synced_at/cursor
      const radarTargetedFail = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async () => new Response('fail', { status: 503 })) as typeof fetch
      });
      await expect(radarTargetedFail.syncSource('ecytt', { creatorId: 1, force: true })).rejects.toThrow();
      expect(
        db.prepare("SELECT cursor_modified_gmt, last_synced_at, last_sync_status, last_sync_error FROM upstream_sources WHERE source = 'ecytt'").get()
      ).toEqual({
        cursor_modified_gmt: '2026-12-10T00:00:00',
        last_synced_at: '2026-12-10T01:00:00.000Z',
        last_sync_status: 'ok',
        last_sync_error: null
      });
      expect(db.prepare('SELECT last_sync_status FROM upstream_subscriptions WHERE id = 1').get()).toEqual({
        last_sync_status: 'error'
      });

      // 3. Targeted sync success (post 502 updated to 2026-12-15T00:00:00) MUST NOT overwrite upstream_sources
      //    AND a subsequent full-site sync returning maxModifiedGmt 2026-12-11T06:00:00 MUST NOT leapfrog cursor to 2026-12-15 via subMaxRow!
      const radarTargetedOk = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify([
              {
                id: 502,
                modified_gmt: '2026-12-15T00:00:00',
                categories: [2],
                title: { rendered: 'Beta 合集 [1套]' },
                content: { rendered: '<blockquote>NO.001 Beta Work [10P-20MB]</blockquote>' }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )) as typeof fetch
      });
      const targetedRes = await radarTargetedOk.syncSource('ecytt', { creatorId: 2, force: true });
      expect(targetedRes.isTargeted).toBe(true);
      expect(targetedRes.updatedCount).toBe(1);
      expect(
        db.prepare("SELECT cursor_modified_gmt, last_synced_at, last_sync_status FROM upstream_sources WHERE source = 'ecytt'").get()
      ).toEqual({
        cursor_modified_gmt: '2026-12-10T00:00:00',
        last_synced_at: '2026-12-10T01:00:00.000Z',
        last_sync_status: 'ok'
      });

      const radarFull = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (url: string | URL) => {
          const u = new URL(String(url));
          if (u.searchParams.has('modified_after')) {
            return new Response(
              JSON.stringify([{ id: 501, modified_gmt: '2026-12-11T06:00:00', categories: [2] }]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          return new Response(
            JSON.stringify([
              {
                id: 501,
                modified_gmt: '2026-12-11T06:00:00',
                categories: [2],
                title: { rendered: 'Alpha 合集 [1套]' },
                content: { rendered: '<blockquote>NO.001 Alpha Work [10P-20MB]</blockquote>' }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }) as typeof fetch
      });
      const fullRes = await radarFull.syncSource('ecytt');
      expect(fullRes.isComplete).toBe(true);
      // MUST advance ONLY to 2026-12-11T06:00:00, NEVER 2026-12-15T00:00:00!
      expect(fullRes.cursorModifiedGmt).toBe('2026-12-11T06:00:00');
    } finally {
      db.close();
    }
  });

  it('§5.3: disambiguates lockKey across creatorId/subscriptionId/force and prevents out-of-order full-site regression', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSource(db, '2026-12-10T00:00:00');
      db.prepare(
        `INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES (5, 'Creator5', 'creator5', 'test', 'creator-5', 1, ?, ?), (6, 'Creator6', 'creator6', 'test', 'creator-6', 1, ?, ?)`
      ).run(NOW, NOW, NOW, NOW);
      // Subscription 5 belongs to Creator 6, while Creator 5 owns Subscription 9 -> creatorId=5 and subscriptionId=5 are DIFFERENT!
      seedSubscription(db, { id: 5, creatorId: 6, wpPostId: 605, title: 'Creator6 Sub', lastModifiedGmt: '2026-12-10T00:00:00' });
      seedSubscription(db, { id: 9, creatorId: 5, wpPostId: 609, title: 'Creator5 Sub', lastModifiedGmt: '2026-12-10T00:00:00' });

      const requestedIncludes: string[] = [];
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let calls = 0;

      const radarLock = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (url: string | URL) => {
          const u = new URL(String(url));
          const inc = u.searchParams.get('include') ?? '';
          requestedIncludes.push(inc);
          calls += 1;
          if (calls === 1) await firstGate;
          const id = Number(inc);
          return new Response(
            JSON.stringify([
              {
                id,
                modified_gmt: '2026-12-12T00:00:00',
                categories: [2],
                title: { rendered: `Title ${id}` },
                content: { rendered: '<blockquote>NO.001 Work [10P-20MB]</blockquote>' }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }) as typeof fetch
      });

      const p1 = radarLock.syncSource('ecytt', { creatorId: 5 });
      const p2 = radarLock.syncSource('ecytt', { subscriptionId: 5 });
      const p3 = radarLock.syncSource('ecytt', { creatorId: 5, force: true });
      releaseFirst();
      await Promise.all([p1, p2, p3]);
      // All 3 distinct lockKeys executed independently (post 609, post 605, and forced post 609)
      expect(requestedIncludes.sort()).toEqual(['605', '609', '609']);

      // Out-of-order full-site sync: older non-force full sync finishes AFTER newer force full sync -> MUST NOT regress cursor or status!
      let releaseSlowFull!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlowFull = resolve;
      });
      const radarOutOfOrder = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (url: string | URL) => {
          const u = new URL(String(url));
          if (u.searchParams.has('modified_after')) {
            await slowGate;
            throw new Error('slow older sync network fail');
          }
          return new Response(
            JSON.stringify([
              {
                id: 605,
                modified_gmt: '2026-12-14T00:00:00',
                categories: [2],
                title: { rendered: 'Creator6 Sub' },
                content: { rendered: '<blockquote>NO.001 Work [10P-20MB]</blockquote>' }
              },
              {
                id: 609,
                modified_gmt: '2026-12-14T00:00:00',
                categories: [2],
                title: { rendered: 'Creator5 Sub' },
                content: { rendered: '<blockquote>NO.001 Work [10P-20MB]</blockquote>' }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }) as typeof fetch
      });

      const slowOlder = radarOutOfOrder.syncSource('ecytt', { force: false });
      const fastNewer = await radarOutOfOrder.syncSource('ecytt', { force: true });
      expect(fastNewer.cursorModifiedGmt).toBe('2026-12-14T00:00:00');
      releaseSlowFull();
      await expect(slowOlder).rejects.toThrow();

      // Newer full sync's cursor & ok status remain 100% intact!
      expect(
        db.prepare("SELECT cursor_modified_gmt, last_sync_status, last_sync_error FROM upstream_sources WHERE source = 'ecytt'").get()
      ).toEqual({
        cursor_modified_gmt: '2026-12-14T00:00:00',
        last_sync_status: 'ok',
        last_sync_error: null
      });
    } finally {
      db.close();
    }
  });

  // =========================================================================
  // §7.3(1)(2): Unified occupancy helper & stateless getSummary()
  // =========================================================================
  it('§7.3(1)(2): unifies staging occupancy across failed/unpacked/cancelled and computes getSummary without mutable instance side-channel', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-stage2-s73-'));
    tempRoots.push(tempDir);
    const galleryRoot = path.join(tempDir, 'gallery');
    await fs.mkdir(path.join(galleryRoot, 'Alpha', 'Owned Work'), { recursive: true });

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedVolume(db, galleryRoot);
      seedSource(db, '2026-12-10T00:00:00');
      seedCreatorWithLiveWork(db, {
        creatorId: 1,
        creatorName: 'Alpha',
        workId: 100,
        workTitle: 'Owned Work',
        localFolderId: 10,
        localWorkId: 100,
        galleryFolderId: 10,
        postId: 1001,
        imageId: 10001,
        galleryRoot,
        workDirName: 'Owned Work'
      });
      seedSubscription(db, { id: 1, creatorId: 1, wpPostId: 700, title: 'Alpha 合集' });
      seedEntry(db, {
        id: 1,
        subscriptionId: 1,
        entryKey: 'ord:1',
        sourceOrder: 1,
        sourceOrderLabel: 'NO.001',
        cleanTitle: 'Missing Free',
        mediaSummary: '10P-20MB',
        declaredImages: 10,
        declaredVideos: 0,
        declaredBytes: 20 * 1024 * 1024
      });
      seedEntry(db, {
        id: 2,
        subscriptionId: 1,
        entryKey: 'ord:2',
        sourceOrder: 2,
        sourceOrderLabel: 'NO.002',
        cleanTitle: 'Missing Failed Task',
        mediaSummary: '10P-20MB',
        declaredImages: 10,
        declaredVideos: 0,
        declaredBytes: 20 * 1024 * 1024
      });
      seedEntry(db, {
        id: 3,
        subscriptionId: 1,
        entryKey: 'ord:3',
        sourceOrder: 3,
        sourceOrderLabel: 'NO.003',
        cleanTitle: 'Missing Unpacked Task',
        mediaSummary: '10P-20MB',
        declaredImages: 10,
        declaredVideos: 0,
        declaredBytes: 20 * 1024 * 1024
      });

      const staging = new UpstreamStagingService(db);
      const batch = staging.createOrAppendBatch({ entryIds: [2, 3], batchId: '2026-12-16-s73' });
      db.prepare("UPDATE upstream_staging_tasks SET status = 'failed', last_error = 'net err' WHERE entry_id = 2").run();
      db.prepare("UPDATE upstream_staging_tasks SET status = 'unpacked' WHERE entry_id = 3").run();
      db.prepare(
        `INSERT INTO upstream_unpack_jobs
         (staging_task_id, subscription_id, entry_id, creator_id, source, source_archive_path, source_archive_name,
          source_archive_size, source_archive_mtime, source_archive_sha256, status, cleanup_status, created_at, updated_at)
         VALUES ((SELECT id FROM upstream_staging_tasks WHERE entry_id = 3), 1, 3, 1, 'ecytt', '/inbox/003.7z', '003.7z',
                 100, 1, 'sha-3', 'unpacked', 'not_ready', ?, ?)`
      ).run(NOW, NOW);

      // Shared helper sees BOTH failed (2) and unpacked (3), not free (1)
      const occupied = loadOccupiedStagingTasksByEntryId(db);
      expect([...occupied.keys()].sort((a, b) => a - b)).toEqual([2, 3]);
      expect(occupied.get(2)?.status).toBe('failed');
      expect(occupied.get(3)?.status).toBe('unpacked');

      // Enqueue deduplication blocks both failed (2) and unpacked (3) consistently:
      // appending to existing batch skips both (createdCount=0, skippedActiveCount=2), and creating a new batch fails closed.
      const appendRes = staging.createOrAppendBatch({ entryIds: [2, 3], batchId: batch.batch.id });
      expect(appendRes.createdCount).toBe(0);
      expect(appendRes.skippedActiveCount).toBe(2);
      expect(() => staging.createOrAppendBatch({ entryIds: [2, 3] })).toThrow(/已在活跃暂存批次中/);

      const radar = new UpstreamRadarService(db);
      // Interleaving filtered getOverview('ecytt') and getSummary() never mutates instance state
      expect(radar.getOverview('ecytt')).toHaveLength(1);
      const summary = radar.getSummary(0);
      expect(summary.ownedNetMissing).toBe(3);
      expect(summary.pipeline).toEqual({
        unscheduledOwnedNetMissing: 1, // only entry 1 is unscheduled; 2 (failed) and 3 (unpacked) are occupied!
        stagingInFlightCount: 1, // only entry 2 (failed); entry 3 (unpacked) is NOT in-flight staging!
        stagingFailedCount: 1,
        recycleFailedCount: 0,
        unpackedReadyCount: 1 // entry 3 unpack job!
      });

      const feed = radar.getPendingFeed({ source: 'ecytt', excludeInFlight: true }, 0);
      expect(feed.totalEntries).toBe(1);
      expect(feed.creators[0]!.entries.map((e) => e.entryId)).toEqual([1]);

      const rec = radar.getCreatorReconciliation(1, 'ecytt');
      expect(rec.buckets.netMissing.find((e) => e.entryId === 2)?.stagingStatus).toBe('failed');
      expect(rec.buckets.netMissing.find((e) => e.entryId === 3)?.stagingStatus).toBe('unpacked');

      // Sanity check exported canonical snapshot & drift helper
      const snapA = buildCanonicalDeclarationSnapshot({
        entryKey: 'ord:1',
        sourceOrder: 1,
        title: 'Work A [10P-20MB]',
        mediaSummary: '10P-20MB'
      });
      const snapB = buildCanonicalDeclarationSnapshot({
        entryKey: 'ord:1',
        sourceOrder: 1,
        title: 'Work A',
        mediaSummary: '10P / 20M'
      });
      expect(detectSubstantiveDeclarationDrift(snapA, snapB)).toEqual([]);
    } finally {
      db.close();
    }
  });

  // =========================================================================
  // Round 2 Red-Team Regressions: P1-5, P1-6, P1-7 & P3
  // =========================================================================
  it('§5.2 [P1-5]: detects unnumbered entry (unnum:<hash>) expansion drift and blocks blind Tier-0/confirm', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-stage2-p15-unnum-'));
    tempRoots.push(tempDir);
    const galleryRoot = path.join(tempDir, 'gallery');
    await fs.mkdir(path.join(galleryRoot, 'Alpha', '春樱物语'), { recursive: true });

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedVolume(db, galleryRoot);
      seedSource(db, '2026-12-10T00:00:00');
      seedCreatorWithLiveWork(db, {
        creatorId: 1,
        creatorName: 'Alpha',
        workId: 100,
        workTitle: '春樱物语',
        localFolderId: 10,
        localWorkId: 100,
        galleryFolderId: 10,
        postId: 1001,
        imageId: 10001,
        galleryRoot,
        workDirName: '春樱物语'
      });
      seedSubscription(db, { id: 1, creatorId: 1, wpPostId: 710, title: 'Alpha 合集' });
      seedEntry(db, {
        id: 1,
        subscriptionId: 1,
        entryKey: 'unnum:oldhash1',
        sourceOrder: null,
        sourceOrderLabel: null,
        cleanTitle: '春樱物语',
        mediaSummary: '40P-200MB',
        declaredImages: 40,
        declaredVideos: null,
        declaredBytes: 200 * 1024 * 1024
      });

      const radar = new UpstreamRadarService(db);
      radar.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'rk-unnum-init',
        items: [{ entryId: 1, localWorkId: 100 }]
      });
      expect(radar.getCreatorReconciliation(1, 'ecytt').buckets.confirmedSatisfied).toHaveLength(1);

      // Upstream expands unnumbered entry -> content hash changes -> new entry_key 'unnum:newhash2'
      db.prepare('UPDATE upstream_catalog_entries SET is_active = 0 WHERE id = 1').run();
      seedEntry(db, {
        id: 2,
        subscriptionId: 1,
        entryKey: 'unnum:newhash2',
        sourceOrder: null,
        sourceOrderLabel: null,
        cleanTitle: '春樱物语',
        mediaSummary: '100P2V-2GB',
        declaredImages: 100,
        declaredVideos: 2,
        declaredBytes: 2 * 1024 * 1024 * 1024
      });
      // Also seed an unrelated unnumbered entry on the same creator to assert 0 false positives
      seedEntry(db, {
        id: 9,
        subscriptionId: 1,
        entryKey: 'unnum:unrelated9',
        sourceOrder: null,
        sourceOrderLabel: null,
        cleanTitle: 'Autumn Forest',
        mediaSummary: '50P-300MB',
        declaredImages: 50,
        declaredVideos: null,
        declaredBytes: 300 * 1024 * 1024
      });
      invalidateUpstreamRadarCache();

      const rec = radar.getCreatorReconciliation(1, 'ecytt');
      expect(rec.counts.confirmedSatisfied).toBe(0);
      expect(rec.counts.likelyOwnedConfirmable).toBe(0);
      expect(rec.buckets.netMissing.map((e) => e.entryId)).toEqual([9]);
      const drifted = rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryId === 2);
      expect(drifted).toBeDefined();
      expect(drifted!.subKind).toBe('source_declaration_changed');
      expect(drifted!.canOneClickConfirm).toBe(false);
      expect(drifted!.declarationChange?.kind).toBe('unnumbered_key_shift');
      expect(drifted!.declarationChange?.changedFields).toEqual(expect.arrayContaining(['entry_key', 'images', 'videos', 'bytes']));

      // Blind confirmation without expectedDeclarationFingerprint MUST fail closed (409)
      expect(() =>
        radar.confirmLegacyLocalCoverageBatch(1, {
          source: 'ecytt',
          requestKey: 'rk-unnum-blind',
          items: [{ entryId: 2, localWorkId: 100 }]
        })
      ).toThrow(/声明指纹/);

      // Confirmation WITH previewed fingerprint succeeds and converges cleanly
      const ok = radar.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'rk-unnum-confirm',
        items: [{ entryId: 2, localWorkId: 100, expectedDeclarationFingerprint: drifted!.declarationFingerprint! }]
      });
      expect(ok.confirmedCount).toBe(1);
      invalidateUpstreamRadarCache();
      const recAfterSameTitle = radar.getCreatorReconciliation(1, 'ecytt');
      expect(recAfterSameTitle.counts.confirmedSatisfied).toBe(1);
      expect(recAfterSameTitle.counts.likelyOwnedDeclarationChanged).toBe(0);
      expect(recAfterSameTitle.buckets.netMissing.map((e) => e.entryId)).toEqual([9]);

      // [P1-R2-2] Title-changed unnumbered entry recalled via Tier 3B (different normalizedTitle & exactKey,
      // matched via book-bracket quoted core) against orphaned fulfilled Work 100
      // MUST promote to source_declaration_changed + emit declarationFingerprint (0 UI 409 deadlock)
      db.prepare('UPDATE upstream_catalog_entries SET is_active = 0 WHERE id = 2').run();
      seedEntry(db, {
        id: 3,
        subscriptionId: 1,
        entryKey: 'unnum:newhash3',
        sourceOrder: null,
        sourceOrderLabel: null,
        cleanTitle: '特别企划 『春樱物语』',
        mediaSummary: '140P3V-2.5GB',
        declaredImages: 140,
        declaredVideos: 3,
        declaredBytes: 2_684_354_560
      });
      invalidateUpstreamRadarCache();

      const recRenamed = radar.getCreatorReconciliation(1, 'ecytt');
      expect(recRenamed.counts.confirmedSatisfied).toBe(0);
      expect(recRenamed.counts.likelyOwnedDeclarationChanged).toBe(1);
      expect(recRenamed.buckets.netMissing.map((e) => e.entryId)).toEqual([9]);
      const driftedRenamed = recRenamed.buckets.likelyOwnedUnaccepted.find((e) => e.entryId === 3);
      expect(driftedRenamed).toBeDefined();
      expect(driftedRenamed!.subKind).toBe('source_declaration_changed');
      expect(driftedRenamed!.canOneClickConfirm).toBe(false);
      expect(driftedRenamed!.declarationChange?.kind).toBe('unnumbered_key_shift');
      expect(driftedRenamed!.declarationChange?.changedFields).toEqual(
        expect.arrayContaining(['entry_key', 'title', 'images', 'videos', 'bytes'])
      );
      expect(typeof driftedRenamed!.declarationFingerprint).toBe('string');
      expect(driftedRenamed!.declarationFingerprint!.length).toBeGreaterThan(0);

      // Blind confirmation fails closed (409); confirmation using reconciliation fingerprint succeeds and converges
      expect(() =>
        radar.confirmLegacyLocalCoverageBatch(1, {
          source: 'ecytt',
          requestKey: 'rk-unnum-renamed-blind',
          items: [{ entryId: 3, localWorkId: 100 }]
        })
      ).toThrow(/声明指纹/);
      const okRenamed = radar.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'rk-unnum-renamed-ok',
        items: [{ entryId: 3, localWorkId: 100, expectedDeclarationFingerprint: driftedRenamed!.declarationFingerprint! }]
      });
      expect(okRenamed.confirmedCount).toBe(1);
      invalidateUpstreamRadarCache();
      const recFinal = radar.getCreatorReconciliation(1, 'ecytt');
      expect(recFinal.counts.confirmedSatisfied).toBe(1);
      expect(recFinal.buckets.confirmedSatisfied.map((e) => e.entryId)).toEqual([3]);
      expect(recFinal.counts.likelyOwnedDeclarationChanged).toBe(0);
      expect(recFinal.buckets.netMissing.map((e) => e.entryId)).toEqual([9]);
    } finally {
      db.close();
    }
  });

  it('§5.2 [P1-6 + P3]: refreshes unfulfilled/inactive source_works on confirm & local-admission re-ingest, and handles pre-PR70 metadata with 0 false positives', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-stage2-p16-refresh-'));
    tempRoots.push(tempDir);
    const galleryRoot = path.join(tempDir, 'gallery');
    const waitingRoot = path.join(tempDir, 'waiting');
    await fs.mkdir(path.join(galleryRoot, 'Alpha', 'Set A'), { recursive: true });
    await fs.mkdir(path.join(galleryRoot, 'Alpha', 'Set B'), { recursive: true });
    await fs.mkdir(path.join(galleryRoot, 'Alpha', 'Set B2'), { recursive: true });
    await fs.mkdir(path.join(galleryRoot, 'Alpha', 'Set C'), { recursive: true });
    await fs.mkdir(path.join(galleryRoot, 'Alpha', 'LegacyPre70'), { recursive: true });
    await fs.mkdir(path.join(waitingRoot, 'Alpha', 'Set C Updated'), { recursive: true });
    await fs.writeFile(path.join(waitingRoot, 'Alpha', 'Set C Updated', '001.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedVolume(db, galleryRoot);
      seedSource(db, '2026-12-10T00:00:00');
      seedCreatorWithLiveWork(db, {
        creatorId: 1,
        creatorName: 'Alpha',
        workId: 101,
        workTitle: 'Set A',
        localFolderId: 10,
        localWorkId: 101,
        galleryFolderId: 10,
        postId: 1001,
        imageId: 10001,
        galleryRoot,
        workDirName: 'Set A'
      });
      // Additional works under Creator 1
      for (const [wid, lid, pid, iid, title] of [
        [102, 102, 1002, 10002, 'Set B'],
        [105, 105, 1005, 10005, 'Set B2'],
        [103, 103, 1003, 10003, 'Set C'],
        [104, 104, 1004, 10004, 'LegacyPre70']
      ] as const) {
        db.prepare(
          `INSERT INTO archive_catalog_works (id, creator_id, display_title, created_at, updated_at)
           VALUES (?, 1, ?, ?, ?)`
        ).run(wid, title, NOW, NOW);
        db.prepare(
          `INSERT INTO posts (id, folder_id, source_path, post_type, sort_timestamp, is_deleted, is_trashed)
           VALUES (?, 10, ?, 'carousel', 1700000000000, 0, 0)`
        ).run(pid, `Alpha/${title}`);
        db.prepare(
          `INSERT INTO images (id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path, is_deleted, is_trashed)
           VALUES (?, 10, '001.jpg', '.jpg', ?, ?, 2048, 100, 100, 'image', 'image/jpeg', ?, 1700000000000, ?, 1700000000000, 'thumb.webp', 'prev.webp', 0, 0)`
        ).run(iid, `Alpha/${title}/001.jpg`, path.join(galleryRoot, 'Alpha', title, '001.jpg'), `fp-${iid}`, NOW);
        db.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, 1)').run(pid, iid);
        db.prepare(
          `INSERT INTO archive_catalog_local_works
           (id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, total_bytes, match_status, is_active, scanned_at, created_at, updated_at)
           VALUES (?, 10, ?, ?, ?, ?, ?, 1, 0, 2048, 'matched', 1, ?, ?, ?)`
        ).run(lid, wid, pid, title, path.join(galleryRoot, 'Alpha', title), title, NOW, NOW, NOW);
      }

      seedSubscription(db, { id: 1, creatorId: 1, wpPostId: 720, title: 'Alpha 合集' });
      db.prepare(
        `INSERT INTO archive_catalog_collections (id, creator_id, source, source_collection_id, title, observed_at, is_active, created_at, updated_at)
         VALUES (1, 1, 'ecytt', 'post:720', 'Alpha 合集', ?, 1, ?, ?)`
      ).run(NOW, NOW, NOW);

      // (a) existingSw active=1, fulfilled=0 with stale declaration -> confirm refreshes declaration so next reconcile is confirmed_satisfied
      seedEntry(db, {
        id: 1,
        subscriptionId: 1,
        entryKey: 'ord:1',
        sourceOrder: 1,
        sourceOrderLabel: 'NO.001',
        cleanTitle: 'Set A',
        mediaSummary: '65P2V-680MB',
        declaredImages: 65,
        declaredVideos: 2,
        declaredBytes: 680 * 1024 * 1024
      });
      db.prepare(
        `INSERT INTO archive_catalog_source_works
         (id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, media_summary, metadata_json, is_active, first_seen_at, last_seen_at)
         VALUES (11, 101, 1, 'ecytt', 'ord:1', 1, 'NO.001', 'Set A', '40P-200MB', '{}', 1, ?, ?)`
      ).run(NOW, NOW);

      const radar = new UpstreamRadarService(db);
      radar.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'rk-p16-unfulfilled',
        items: [{ entryId: 1, localWorkId: 101 }]
      });
      expect(db.prepare('SELECT media_summary FROM archive_catalog_source_works WHERE id = 11').get()).toEqual({
        media_summary: '65P2V-680MB'
      });
      expect(radar.getCreatorReconciliation(1, 'ecytt').buckets.confirmedSatisfied.map((e) => e.entryId)).toContain(1);

      // (b1) [P1-R2-1] existingSw is_active=0 && fulfilled=0 with stale declaration ->
      //      reconciliation & confirm stay 100% symmetric: NO 409 fingerprint deadlock; confirm refreshes & reactivates directly
      seedEntry(db, {
        id: 2,
        subscriptionId: 1,
        entryKey: 'ord:2',
        sourceOrder: 2,
        sourceOrderLabel: 'NO.002',
        cleanTitle: 'Set B',
        mediaSummary: '80P-900MB',
        declaredImages: 80,
        declaredVideos: 0,
        declaredBytes: 900 * 1024 * 1024
      });
      db.prepare(
        `INSERT INTO archive_catalog_source_works
         (id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, media_summary, metadata_json, is_active, first_seen_at, last_seen_at)
         VALUES (12, 102, 1, 'ecytt', 'ord:2', 2, 'NO.002', 'Set B', '20P-100MB', '{}', 0, ?, ?)`
      ).run(NOW, NOW);
      invalidateUpstreamRadarCache();
      const recInactiveUnfulfilled = radar.getCreatorReconciliation(1, 'ecytt');
      const entry2Preview = recInactiveUnfulfilled.buckets.likelyOwnedUnaccepted.find((e) => e.entryId === 2);
      expect(entry2Preview).toBeDefined();
      expect(entry2Preview!.canOneClickConfirm).toBe(true);
      expect(entry2Preview!.declarationFingerprint).toBeUndefined();
      // Confirm WITHOUT fingerprint succeeds cleanly (no UI 409 deadlock) and refreshes stale declaration
      radar.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'rk-p16-inactive-unfulfilled-ok',
        items: [{ entryId: 2, localWorkId: 102 }]
      });
      expect(db.prepare('SELECT is_active, media_summary FROM archive_catalog_source_works WHERE id = 12').get()).toEqual({
        is_active: 1,
        media_summary: '80P-900MB'
      });
      expect(radar.getCreatorReconciliation(1, 'ecytt').buckets.confirmedSatisfied.map((e) => e.entryId)).toContain(2);

      // (b2) [P1-R2-1] existingSw is_active=0 && fulfilled=1 with drifted declaration ->
      //      reconciliation MUST emit source_declaration_changed + declarationFingerprint; confirm uses THAT fingerprint
      seedEntry(db, {
        id: 5,
        subscriptionId: 1,
        entryKey: 'ord:5',
        sourceOrder: 5,
        sourceOrderLabel: 'NO.005',
        cleanTitle: 'Set B2',
        mediaSummary: '90P-1.0GB',
        declaredImages: 90,
        declaredVideos: 0,
        declaredBytes: 1_073_741_824
      });
      db.prepare(
        `INSERT INTO archive_catalog_source_works
         (id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, media_summary, metadata_json, is_active, first_seen_at, last_seen_at)
         VALUES (15, 105, 1, 'ecytt', 'ord:5', 5, 'NO.005', 'Set B2', '20P-100MB', '{}', 1, ?, ?)`
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO archive_catalog_work_decisions (id, decision_key, kind, work_id, local_work_id, source_work_id, state, reason, payload_json)
         VALUES (150, 'k-p1r21-id-105', 'same_work', 105, 105, NULL, 'active', 'test-identity', '{}')`
      ).run();
      new ArchiveLocalFulfillmentService(db).accept({
        decisionKey: 'k-p1r21-old-accept-105',
        sourceWorkId: 15,
        localWorkId: 105,
        taskIds: [],
        reason: 'old-accept',
        preverifiedOnlineLocalWorkId: 105
      });
      // Deactivate the fulfilled row so it is now is_active=0 && fulfilled=1 with drifted declaration
      db.prepare('UPDATE archive_catalog_source_works SET is_active = 0 WHERE id = 15').run();
      invalidateUpstreamRadarCache();

      const recInactiveFulfilled = radar.getCreatorReconciliation(1, 'ecytt');
      const entry5Drifted = recInactiveFulfilled.buckets.likelyOwnedUnaccepted.find((e) => e.entryId === 5);
      expect(entry5Drifted).toBeDefined();
      expect(entry5Drifted!.subKind).toBe('source_declaration_changed');
      expect(entry5Drifted!.canOneClickConfirm).toBe(false);
      expect(typeof entry5Drifted!.declarationFingerprint).toBe('string');
      expect(entry5Drifted!.declarationFingerprint!.length).toBeGreaterThan(0);

      expect(() =>
        radar.confirmLegacyLocalCoverageBatch(1, {
          source: 'ecytt',
          requestKey: 'rk-p1r21-inactive-fulfilled-blind',
          items: [{ entryId: 5, localWorkId: 105 }]
        })
      ).toThrow(/声明指纹/);
      // Confirm using the EXACT fingerprint returned by getCreatorReconciliation (zero hand-computed bypass)
      radar.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'rk-p1r21-inactive-fulfilled-ok',
        items: [{ entryId: 5, localWorkId: 105, expectedDeclarationFingerprint: entry5Drifted!.declarationFingerprint! }]
      });
      expect(db.prepare('SELECT is_active, media_summary FROM archive_catalog_source_works WHERE id = 15').get()).toEqual({
        is_active: 1,
        media_summary: '90P-1.0GB'
      });
      const acceptDecisions105 = db
        .prepare("SELECT COUNT(*) AS n FROM archive_catalog_work_decisions WHERE work_id = 105 AND kind = 'accept_version'")
        .get() as { n: number };
      expect(Number(acceptDecisions105.n)).toBe(2);
      invalidateUpstreamRadarCache();
      expect(radar.getCreatorReconciliation(1, 'ecytt').buckets.confirmedSatisfied.map((e) => e.entryId)).toContain(5);

      // (c) LocalFolderAdmissionService.fulfillUpstreamOrigin refreshes existing source_work on re-ingest after drift
      seedEntry(db, {
        id: 3,
        subscriptionId: 1,
        entryKey: 'ord:3',
        sourceOrder: 3,
        sourceOrderLabel: 'NO.003',
        cleanTitle: 'Set C',
        mediaSummary: '118P2V 2.0GB',
        declaredImages: 118,
        declaredVideos: 2,
        declaredBytes: 2_147_483_648
      });
      db.prepare(
        `INSERT INTO archive_catalog_source_works
         (id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, media_summary, metadata_json, is_active, first_seen_at, last_seen_at)
         VALUES (13, 103, 1, 'ecytt', 'ord:3', 3, 'NO.003', 'Set C', '118P2V-847MB', '{}', 1, ?, ?)`
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO archive_catalog_work_decisions (id, decision_key, kind, work_id, local_work_id, source_work_id, state, reason, payload_json)
         VALUES (130, 'k-p16-id-103', 'same_work', 103, 103, NULL, 'active', 'test-identity', '{}')`
      ).run();
      new ArchiveLocalFulfillmentService(db).accept({
        decisionKey: 'k-p16-old-accept-103',
        sourceWorkId: 13,
        localWorkId: 103,
        taskIds: [],
        reason: 'old-accept',
        preverifiedOnlineLocalWorkId: 103
      });
      invalidateUpstreamRadarCache();
      expect(
        radar.getCreatorReconciliation(1, 'ecytt').buckets.likelyOwnedUnaccepted.find((e) => e.entryId === 3)?.declarationChange?.kind
      ).toBe('same_key_drift');
      db.prepare(
        `INSERT INTO upstream_unpack_jobs
         (id, subscription_id, entry_id, creator_id, source, source_archive_path, source_archive_name,
          source_archive_size, source_archive_mtime, source_archive_sha256, status, cleanup_status,
          waiting_parent_name, waiting_work_dir_name, created_at, updated_at)
         VALUES (301, 1, 3, 1, 'ecytt', '/inbox/003.7z', '003.7z', 100, 1, 'sha-301', 'unpacked', 'not_ready', 'Alpha', 'Set C Updated', ?, ?)`
      ).run(NOW, NOW);

      const canonicalWaitingRoot = await fs.realpath(waitingRoot);
      const manifestEntries = [{ relativePath: '001.jpg', size: 4, kind: 'image' as const, dev: '0', ino: '0', mtimeNs: '0' }];
      const manifestSummary = computeWaitingManifestSummaryFromEntries(manifestEntries);
      writeUpstreamUnpackProvenance(db, {
        version: 1,
        unpackJobId: 301,
        creatorId: 1,
        targetVolumeId: 1,
        waitingRootKey: computeWaitingRootKey(canonicalWaitingRoot),
        waitingParentName: 'Alpha',
        waitingWorkDirName: 'Set C Updated',
        dirDev: '0',
        dirIno: '0',
        fileCount: manifestSummary.fileCount,
        totalBytes: manifestSummary.totalBytes,
        manifestDigest: manifestSummary.manifestDigest,
        publishedAt: NOW
      });

      const admission = new LocalFolderAdmissionService(db, galleryRoot);
      const liveInputRoot = path.join(waitingRoot, 'Alpha');
      const fulfilled = await (
        admission as unknown as {
          fulfillUpstreamOrigin: (
            plan: { planId: string; creatorId: number; inputRoot: string },
            item: {
              key: string;
              sourceRelativePath: string;
              manifest: Array<{ relativePath: string; size: number; kind: string }>;
              upstreamOrigin?: { unpackJobId: number; entryId: number | null; source: string; stagingTaskId: number | null };
            },
            identity: WorkIdentityService,
            workId: number,
            localWorkId: number,
            volumeCtx: { volumeId: number; isRebound: boolean },
            liveInputRoot: string
          ) => Promise<boolean>;
        }
      ).fulfillUpstreamOrigin(
        { planId: 'plan-p16', creatorId: 1, inputRoot: liveInputRoot },
        {
          key: 'item-p16',
          sourceRelativePath: 'Set C Updated',
          manifest: manifestEntries,
          upstreamOrigin: { unpackJobId: 301, entryId: 3, source: 'ecytt', stagingTaskId: null }
        },
        new WorkIdentityService(db),
        103,
        103,
        { volumeId: 1, isRebound: false },
        liveInputRoot
      );
      expect(fulfilled).toBe(true);
      const swC = db
        .prepare('SELECT media_summary, metadata_json FROM archive_catalog_source_works WHERE id = 13')
        .get() as { media_summary: string; metadata_json: string };
      expect(swC.media_summary).toBe('118P2V 2.0GB');
      const swCMeta = JSON.parse(swC.metadata_json) as { declaredBytes?: number; declarationFingerprint?: string };
      expect(swCMeta.declaredBytes).toBe(2_147_483_648);
      expect(typeof swCMeta.declarationFingerprint).toBe('string');
      expect(swCMeta.declarationFingerprint?.length).toBeGreaterThan(0);
      const acceptDecisions103 = db
        .prepare("SELECT COUNT(*) AS n FROM archive_catalog_work_decisions WHERE work_id = 103 AND kind = 'accept_version'")
        .get() as { n: number };
      expect(Number(acceptDecisions103.n)).toBe(2);
      invalidateUpstreamRadarCache();
      expect(radar.getCreatorReconciliation(1, 'ecytt').buckets.confirmedSatisfied.map((e) => e.entryId)).toContain(3);

      // (d) [P3] Pre-PR70 source_work WITHOUT declaredBytes in metadata_json: 0 false positives when unchanged,
      //     and exact drift detection when declaredBytes changes from 888,143,872 (847MB) -> 2,147,483,648 (2.0GB)
      seedEntry(db, {
        id: 4,
        subscriptionId: 1,
        entryKey: 'ord:296',
        sourceOrder: 296,
        sourceOrderLabel: 'NO.296',
        cleanTitle: 'LegacyPre70',
        mediaSummary: '118P2V-847MB',
        declaredImages: 118,
        declaredVideos: 2,
        declaredBytes: 888_143_872
      });
      db.prepare(
        `INSERT INTO archive_catalog_source_works
         (id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, media_summary, metadata_json, is_active, first_seen_at, last_seen_at)
         VALUES (14, 104, 1, 'ecytt', 'ord:296', 296, 'NO.296', 'LegacyPre70', '118P2V-847MB', '{"orderCollision":false}', 1, ?, ?)`
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO archive_catalog_work_decisions (id, decision_key, kind, work_id, local_work_id, source_work_id, state, reason, payload_json)
         VALUES (140, 'k-pre70-id', 'same_work', 104, 104, NULL, 'active', 'pre70-id', '{}')`
      ).run();
      new ArchiveLocalFulfillmentService(db).accept({
        decisionKey: 'k-pre70',
        sourceWorkId: 14,
        localWorkId: 104,
        taskIds: [],
        reason: 'pre70',
        preverifiedOnlineLocalWorkId: 104
      });
      invalidateUpstreamRadarCache();
      expect(radar.getCreatorReconciliation(1, 'ecytt').buckets.confirmedSatisfied.map((e) => e.entryId)).toContain(4);

      db.prepare(
        "UPDATE upstream_catalog_entries SET media_summary = '118P2V 2.0GB', declared_bytes = 2147483648 WHERE id = 4"
      ).run();
      invalidateUpstreamRadarCache();
      const pre70Drifted = radar.getCreatorReconciliation(1, 'ecytt').buckets.likelyOwnedUnaccepted.find((e) => e.entryId === 4);
      expect(pre70Drifted?.subKind).toBe('source_declaration_changed');
      expect(pre70Drifted?.declarationChange?.changedFields).toEqual(['bytes']);
    } finally {
      db.close();
    }
  });

  it('§5.3 [P1-7 + P3]: blocks force:true out-of-order snapshot regression, guards circuit.tripped with syncStartedAt, and fails closed on non-EOF HTTP 400', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSource(db, '2026-12-10T00:00:00');
      db.prepare(
        `INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES (1, 'Alpha', 'alpha', 'test', 'creator-1', 1, ?, ?)`
      ).run(NOW, NOW);
      seedSubscription(db, {
        id: 1,
        creatorId: 1,
        wpPostId: 801,
        title: 'Alpha 合集',
        lastModifiedGmt: '2026-12-10T00:00:00'
      });

      // 1. [P1-R2-3] Deterministic concurrency test (zero setTimeout):
      //    1st fetch (slow force:true full sync) MUST enter slowForceGate and later return older T1;
      //    2nd fetch (fast targeted sync) runs while 1st is stalled and commits newer T2 (with NO.002).
      let slowForceEntered = false;
      let markSlowForceEntered!: () => void;
      const slowForceEnteredPromise = new Promise<void>((resolve) => {
        markSlowForceEntered = resolve;
      });
      let releaseSlowForce!: () => void;
      const slowForceGate = new Promise<void>((resolve) => {
        releaseSlowForce = resolve;
      });
      let forceFetchCallIndex = 0;
      const radarForce = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (url: string | URL) => {
          const parsedUrl = new URL(String(url));
          if (parsedUrl.searchParams.get('per_page') === '1' && parsedUrl.searchParams.get('orderby') === 'modified') {
            return new Response(
              JSON.stringify([{ id: 801, modified_gmt: '2026-12-11T00:00:00' }]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          forceFetchCallIndex += 1;
          if (forceFetchCallIndex === 1) {
            slowForceEntered = true;
            markSlowForceEntered();
            await slowForceGate;
            return new Response(
              JSON.stringify([
                {
                  id: 801,
                  modified_gmt: '2026-12-11T00:00:00',
                  categories: [2],
                  title: { rendered: 'Alpha 合集 [1套]' },
                  content: { rendered: '<blockquote>NO.001 Old [10P-20MB]</blockquote>' }
                }
              ]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          return new Response(
            JSON.stringify([
              {
                id: 801,
                modified_gmt: '2026-12-15T00:00:00',
                categories: [2],
                title: { rendered: 'Alpha 合集 [2套]' },
                content: { rendered: '<blockquote>NO.001 Old [10P-20MB]<br>NO.002 New [15P-30MB]</blockquote>' }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
          );
        }) as typeof fetch
      });

      const slowForcePromise = radarForce.syncSource('ecytt', { force: true });
      await slowForceEnteredPromise;
      expect(slowForceEntered).toBe(true);
      const fastTargeted = await radarForce.syncSource('ecytt', { creatorId: 1, force: true });
      expect(fastTargeted.updatedCount).toBe(1);
      releaseSlowForce();
      const slowForceRes = await slowForcePromise;
      expect(forceFetchCallIndex).toBe(2);
      expect(slowForceRes.unchangedCount).toBe(1);
      expect(slowForceRes.updatedCount).toBe(0);

      // Newer T2 snapshot & NO.002 MUST NOT be regressed or deactivated by slow force:true full sync!
      expect(
        db.prepare('SELECT last_modified_gmt, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({
        last_modified_gmt: '2026-12-15T00:00:00',
        last_parsed_entry_count: 2
      });
      expect(
        db.prepare("SELECT is_active FROM upstream_catalog_entries WHERE subscription_id = 1 AND entry_key = 'ord:2'").get()
      ).toEqual({ is_active: 1 });

      // 2. [P1-7 + P3-R2-1] Older full sync hitting circuit.tripped after a newer sync already updated last_synced_at
      //    MUST NOT clobber upstream_subscriptions OR upstream_sources.last_sync_status with 'circuit_open'
      let circuitEntered = false;
      let markCircuitEntered!: () => void;
      const circuitEnteredPromise = new Promise<void>((resolve) => {
        markCircuitEntered = resolve;
      });
      let releaseCircuitSync!: () => void;
      const circuitGate = new Promise<void>((resolve) => {
        releaseCircuitSync = resolve;
      });
      let circuitFetchCallIndex = 0;
      const radarCircuit = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (url: string | URL) => {
          const parsedUrl = new URL(String(url));
          if (parsedUrl.searchParams.get('per_page') === '1' && parsedUrl.searchParams.get('orderby') === 'modified') {
            return new Response(
              JSON.stringify([{ id: 801, modified_gmt: '2026-12-16T00:00:00' }]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          circuitFetchCallIndex += 1;
          if (circuitFetchCallIndex === 1) {
            circuitEntered = true;
            markCircuitEntered();
            await circuitGate;
            // Empty content triggers circuit breaker against existing last_parsed_entry_count = 2
            return new Response(
              JSON.stringify([
                {
                  id: 801,
                  modified_gmt: '2026-12-16T00:00:00',
                  categories: [2],
                  title: { rendered: 'Alpha 合集' },
                  content: { rendered: '<p>temporarily broken HTML</p>' }
                }
              ]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          return new Response(
            JSON.stringify([
              {
                id: 801,
                modified_gmt: '2026-12-16T00:00:00',
                categories: [2],
                title: { rendered: 'Alpha 合集 [2套]' },
                content: { rendered: '<blockquote>NO.001 Old [10P-20MB]<br>NO.002 New [15P-30MB]</blockquote>' }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
          );
        }) as typeof fetch
      });
      const olderCircuitPromise = radarCircuit.syncSource('ecytt', { force: true });
      await circuitEnteredPromise;
      expect(circuitEntered).toBe(true);
      // Ensure newer sync's millisecond ISO timestamp is strictly > older sync's syncStartedAt
      await new Promise((r) => setTimeout(r, 15));
      await radarCircuit.syncSource('ecytt', { subscriptionId: 1, force: true });
      releaseCircuitSync();
      const olderCircuitRes = await olderCircuitPromise;
      expect(circuitFetchCallIndex).toBe(2);
      expect(olderCircuitRes.circuitOpenCount).toBe(0);
      expect(
        db.prepare('SELECT last_sync_status, circuit_breaker_tripped FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({
        last_sync_status: 'ok',
        circuit_breaker_tripped: 0
      });
      expect(db.prepare("SELECT last_sync_status FROM upstream_sources WHERE source = 'ecytt'").get()).toEqual({
        last_sync_status: 'ok'
      });

      // 3. [P3] Non-EOF real HTTP 400 errors MUST fail closed instead of being swallowed as EOF
      // Helper returning a full 100-item page 1 (without x-wp-totalpages) so adapter fetches page 2
      const fullPage1 = Array.from({ length: 100 }, (_, i) => ({
        id: 2000 + i,
        modified_gmt: '2026-12-11T00:00:00',
        categories: [2]
      }));

      // 3a: rest_invalid_param JSON 400 on page 2 -> throws (not treated as EOF)
      const radarInvalidParam = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (url: string | URL) => {
          const u = new URL(String(url));
          const page = Number(u.searchParams.get('page') ?? '1');
          if (page === 1) {
            return new Response(JSON.stringify(fullPage1), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          return new Response(JSON.stringify({ code: 'rest_invalid_param', message: 'Invalid parameter' }), {
            status: 400,
            headers: { 'content-type': 'application/json' }
          });
        }) as typeof fetch
      });
      await expect(radarInvalidParam.syncSource('ecytt')).rejects.toThrow();

      // 3b: Non-JSON HTML 400 on page 2 -> throws
      const radarHtml400 = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (url: string | URL) => {
          const u = new URL(String(url));
          const page = Number(u.searchParams.get('page') ?? '1');
          if (page === 1) {
            return new Response(JSON.stringify(fullPage1), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          return new Response('<html>400 Bad Request</html>', {
            status: 400,
            headers: { 'content-type': 'text/html' }
          });
        }) as typeof fetch
      });
      await expect(radarHtml400.syncSource('ecytt')).rejects.toThrow();

      // 3c: rest_post_invalid_page_number on page 1 -> throws (EOF only valid on page > 1)
      const radarPage1Eof = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async () =>
          new Response(JSON.stringify({ code: 'rest_post_invalid_page_number', message: 'Invalid page' }), {
            status: 400,
            headers: { 'content-type': 'application/json' }
          })) as typeof fetch
      });
      await expect(radarPage1Eof.syncSource('ecytt')).rejects.toThrow();
    } finally {
      db.close();
    }
  });

  it('Post-PR71 P2-01 + P2-02 + M-02: prevents Stage B cursor leapfrog, breaks >500 unsubscribed truncation loop via full sync, and logs scheduler warnings', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    try {
      seedVolume(db, '/lib');
      seedSource(db, '2026-12-10T00:00:00');
      db.prepare(
        `INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES (1, 'Alpha', 'alpha', 'manual', 'alpha-1', 1, ?, ?), (2, 'Beta', 'beta', 'manual', 'beta-2', 1, ?, ?)`
      ).run(NOW, NOW, NOW, NOW);
      db.prepare(
        `INSERT INTO upstream_subscriptions
         (id, creator_id, source, source_collection_id, wp_post_id, collection_title, last_modified_gmt, last_synced_at, last_sync_status, last_parsed_entry_count, is_active, created_at, updated_at)
         VALUES
         (1, 1, 'ecytt', 'post:901', 901, 'Alpha 合集', '2026-12-10T00:00:00', ?, 'ok', 1, 1, ?, ?),
         (2, 2, 'ecytt', 'post:902', 902, 'Beta 合集', '2026-12-10T00:00:00', ?, 'ok', 1, 1, ?, ?)`
      ).run(NOW, NOW, NOW, NOW, NOW, NOW);

      // 1. P2-01: Round 1 Stage A covers up to T_A = 10:00:00 (sees post 901),
      //    while Stage B returns post 901 edited later at 10:05:00.
      //    Post 902 was edited at 10:02:00 (after Stage A, before 10:05:00).
      //    Cursor MUST stop at 10:00:00 so Round 2 catches post 902 AND does not regress post 901!
      let round = 1;
      const observedModifiedAfter: string[] = [];
      const radarP201 = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (input: string | URL) => {
          const u = new URL(String(input));
          if (u.searchParams.has('modified_after')) {
            observedModifiedAfter.push(u.searchParams.get('modified_after')!);
            if (round === 1) {
              return new Response(
                JSON.stringify([{ id: 901, modified_gmt: '2026-12-10T10:00:00', categories: [2] }]),
                { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
              );
            }
            return new Response(
              JSON.stringify([
                { id: 901, modified_gmt: '2026-12-10T10:05:00', categories: [2] },
                { id: 902, modified_gmt: '2026-12-10T10:02:00', categories: [2] }
              ]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          const includeIds = (u.searchParams.get('include') ?? '').split(',').map(Number);
          const payload = [];
          if (includeIds.includes(901)) {
            payload.push({
              id: 901,
              modified_gmt: round === 1 ? '2026-12-10T10:05:00' : '2026-12-10T10:00:00',
              categories: [2],
              title: { rendered: 'Alpha 合集 [2套]' },
              content: { rendered: '<blockquote>NO.001 A1 [10P-20MB]<br>NO.002 A2 [10P-20MB]</blockquote>' }
            });
          }
          if (includeIds.includes(902)) {
            payload.push({
              id: 902,
              modified_gmt: '2026-12-10T10:02:00',
              categories: [2],
              title: { rendered: 'Beta 合集 [2套]' },
              content: { rendered: '<blockquote>NO.001 B1 [10P-20MB]<br>NO.002 B2 [10P-20MB]</blockquote>' }
            });
          }
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' }
          });
        }) as typeof fetch
      });

      const r1 = await radarP201.syncSource('ecytt');
      expect(r1.isComplete).toBe(true);
      expect(r1.cursorModifiedGmt).toBe('2026-12-10T10:00:00');
      expect(
        db.prepare('SELECT last_modified_gmt FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({ last_modified_gmt: '2026-12-10T10:05:00' });

      round = 2;
      const r2 = await radarP201.syncSource('ecytt');
      expect(r2.isComplete).toBe(true);
      // Round 2 queried from 10:00:00 - 60s (NOT 10:05:00 - 60s), catching post 902 without regressing 901!
      expect(observedModifiedAfter[1]).toBe('2026-12-10T09:59:00.000Z');
      expect(
        db.prepare('SELECT last_modified_gmt, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 2').get()
      ).toEqual({ last_modified_gmt: '2026-12-10T10:02:00', last_parsed_entry_count: 2 });
      expect(
        db.prepare('SELECT last_modified_gmt FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({ last_modified_gmt: '2026-12-10T10:05:00' });

      // 2. P2-02 + M-02: >500 unsubscribed edits newer than subscribed posts cause incremental truncation ->
      //    force:true full sync captures site-wide watermark W = 2026-12-12T18:00:00 -> next ordinary incremental
      //    queries modified_after = 2026-12-12T17:59:00 and finishes cleanly without re-truncating!
      const loopAfterQueries: string[] = [];
      const radarLoop = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (input: string | URL) => {
          const u = new URL(String(input));
          if (u.searchParams.get('per_page') === '1' && u.searchParams.get('orderby') === 'modified') {
            return new Response(
              JSON.stringify([{ id: 999999, modified_gmt: '2026-12-12T18:00:00' }]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          if (u.searchParams.has('modified_after')) {
            const after = u.searchParams.get('modified_after')!;
            loopAfterQueries.push(after);
            // If cursor is still stuck before 2026-12-12T17:59:00, >500 unsubscribed posts sit in front (6 pages)!
            if (after < '2026-12-12T17:00:00') {
              const page = Number(u.searchParams.get('page') ?? '1');
              const items = Array.from({ length: 100 }, (_, i) => ({
                id: 50000 + page * 100 + i,
                modified_gmt: '2026-12-12T18:00:00',
                categories: [2]
              }));
              return new Response(JSON.stringify(items), {
                status: 200,
                headers: { 'content-type': 'application/json', 'x-wp-totalpages': '6' }
              });
            }
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' }
            });
          }
          return new Response(
            JSON.stringify([
              {
                id: 901,
                modified_gmt: '2026-12-10T10:05:00',
                categories: [2],
                title: { rendered: 'Alpha 合集 [2套]' },
                content: { rendered: '<blockquote>NO.001 A1 [10P-20MB]<br>NO.002 A2 [10P-20MB]</blockquote>' }
              },
              {
                id: 902,
                modified_gmt: '2026-12-10T10:02:00',
                categories: [2],
                title: { rendered: 'Beta 合集 [2套]' },
                content: { rendered: '<blockquote>NO.001 B1 [10P-20MB]<br>NO.002 B2 [10P-20MB]</blockquote>' }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
          );
        }) as typeof fetch
      });

      const truncated = await radarLoop.syncSource('ecytt');
      expect(truncated.incrementalTruncated).toBe(true);
      expect(truncated.isComplete).toBe(false);
      expect(truncated.cursorAdvanced).toBe(false);
      expect(db.prepare("SELECT last_sync_status, last_sync_error FROM upstream_sources WHERE source = 'ecytt'").get()).toMatchObject({
        last_sync_status: 'partial'
      });

      // Full sync captures pre-Stage-B site watermark 2026-12-12T18:00:00 even though subscribed posts are from 2026-12-10!
      const fullRecovery = await radarLoop.syncSource('ecytt', { force: true });
      expect(fullRecovery.isComplete).toBe(true);
      expect(fullRecovery.cursorModifiedGmt).toBe('2026-12-12T18:00:00');
      expect(fullRecovery.cursorAdvanced).toBe(true);
      expect(db.prepare("SELECT last_sync_status, last_sync_error FROM upstream_sources WHERE source = 'ecytt'").get()).toEqual({
        last_sync_status: 'ok',
        last_sync_error: null
      });

      // Next ordinary incremental poll starts from 2026-12-12T17:59:00 and completes cleanly with 0 truncation!
      const afterFull = await radarLoop.syncSource('ecytt');
      expect(afterFull.incrementalTruncated).toBe(false);
      expect(afterFull.isComplete).toBe(true);
      expect(loopAfterQueries.at(-1)).toBe('2026-12-12T17:59:00.000Z');

      // 3. M-02: Scheduler emits log.warn when incremental sync truncates or returns isComplete=false (even with 0 updates)
      const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
      try {
        configureUpstreamRadarSchedulerForTest({
          isDraining: () => false,
          isWritable: () => true,
          getSignal: () => new AbortController().signal,
          createService: () => ({
            listSources: () => [
              {
                source: 'ecytt',
                adapterKind: 'wordpress-zibll',
                displayName: 'ecytt',
                enabled: true,
                mirrorDomains: ['example.invalid'],
                activeDomain: 'example.invalid',
                categorySlugs: ['cosplay-gallery'],
                excludedCategoryIds: [10],
                syncIntervalMinutes: 60,
                cursorModifiedGmt: '2026-12-10T00:00:00',
                lastSyncedAt: null,
                lastSyncStatus: 'ok',
                lastSyncError: null,
                subscriptionCount: 2,
                circuitOpenCount: 0
              }
            ],
            syncSource: async () => ({
              source: 'ecytt',
              resolvedDomain: 'example.invalid',
              pagesFetched: 5,
              subscriptionsChecked: 2,
              updatedCount: 0,
              unchangedCount: 2,
              circuitOpenCount: 0,
              errorCount: 0,
              cursorModifiedGmt: '2026-12-10T00:00:00',
              isTargeted: false,
              incrementalTruncated: true,
              isComplete: false,
              cursorAdvanced: false,
              missingPostIds: [],
              outcomes: []
            })
          })
        });
        await triggerUpstreamRadarSchedulerTick();
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('truncated=true');
      } finally {
        warnSpy.mockRestore();
        configureUpstreamRadarSchedulerForTest();
      }
    } finally {
      db.close();
    }
  });

  // =========================================================================
  // Post-PR78 RSI-B: R78-03 + M-03 (Unconditional Monotonicity & Stale In-Flight Guard)
  // =========================================================================
  it('Post-PR78 RSI-B [R78-03 + M-03]: enforces unconditional snapshot monotonicity under error/circuit_open, blocks 3-request A/B/C interleave & late T2===T2 washing, while keeping self-healing retries and force re-parse', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSource(db, '2026-12-10T10:00:00');
      db.prepare(
        `INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES (1, 'SynthMonotonic', 'synthmonotonic', 'test', 'creator-mono-1', 1, ?, ?)`
      ).run(NOW, NOW);
      seedSubscription(db, {
        id: 1,
        creatorId: 1,
        wpPostId: 910,
        title: 'SynthMonotonic 合集',
        lastModifiedGmt: '2026-12-10T10:00:00'
      });

      // 1) Deterministic 3-request interleave:
      //    A starts and stalls holding older T1 = 10:03:00 (1 entry);
      //    B runs while A is in-flight and commits newer T2 = 10:08:00 (2 entries, status = 'ok');
      //    C runs while A is STILL in-flight, fails to find post 910 and sets status = 'error' (preserving T2);
      //    Release A -> MUST NOT roll back entries to 10:03:00 and MUST NOT wash status 'error' -> 'ok'!
      let markAEntered!: () => void;
      const aEntered = new Promise<void>((resolve) => {
        markAEntered = resolve;
      });
      let releaseA!: () => void;
      const aGate = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let phase: 'A' | 'B' | 'C' = 'A';
      const radarInterleave = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (url: string | URL) => {
          const parsedUrl = new URL(String(url));
          if (parsedUrl.searchParams.get('per_page') === '1' && parsedUrl.searchParams.get('orderby') === 'modified') {
            return new Response(JSON.stringify([{ id: 910, modified_gmt: '2026-12-10T10:08:00' }]), {
              status: 200,
              headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' }
            });
          }
          const current = phase;
          if (current === 'A') {
            markAEntered();
            await aGate;
            return new Response(
              JSON.stringify([
                {
                  id: 910,
                  modified_gmt: '2026-12-10T10:03:00',
                  categories: [2],
                  title: { rendered: 'SynthMonotonic 合集 [1套]' },
                  content: { rendered: '<blockquote>NO.001 Old One [10P-20MB]</blockquote>' }
                }
              ]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          if (current === 'B') {
            return new Response(
              JSON.stringify([
                {
                  id: 910,
                  modified_gmt: '2026-12-10T10:08:00',
                  categories: [2],
                  title: { rendered: 'SynthMonotonic 合集 [2套]' },
                  content: {
                    rendered:
                      '<blockquote>NO.001 Fresh One [10P-20MB]<br>NO.002 Fresh Two [15P-30MB]</blockquote>'
                  }
                }
              ]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          // Phase C: post missing from response -> marks subscription last_sync_status = 'error'
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' }
          });
        }) as typeof fetch
      });

      const promiseA = radarInterleave.syncSource('ecytt', { creatorId: 1, force: true });
      await aEntered;
      phase = 'B';
      await radarInterleave.syncSource('ecytt', { subscriptionId: 1, force: false });
      expect(
        db.prepare('SELECT last_modified_gmt, last_sync_status, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({
        last_modified_gmt: '2026-12-10T10:08:00',
        last_sync_status: 'ok',
        last_parsed_entry_count: 2
      });

      phase = 'C';
      await radarInterleave.syncSource('ecytt', { subscriptionId: 1, force: true });
      expect(
        db.prepare('SELECT last_modified_gmt, last_sync_status, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({
        last_modified_gmt: '2026-12-10T10:08:00',
        last_sync_status: 'error',
        last_parsed_entry_count: 2
      });

      releaseA();
      await promiseA;
      expect(
        db.prepare('SELECT last_modified_gmt, last_sync_status, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({
        last_modified_gmt: '2026-12-10T10:08:00',
        last_sync_status: 'error',
        last_parsed_entry_count: 2
      });
      const activeOrdersAfterA = (
        db.prepare('SELECT source_order FROM upstream_catalog_entries WHERE subscription_id = 1 AND is_active = 1 ORDER BY source_order ASC').all() as Array<{ source_order: number }>
      ).map((r) => r.source_order);
      expect(activeOrdersAfterA).toEqual([1, 2]);

      // 2) Single stale-mirror hit (non-concurrent) under 'error' AND under 'circuit_open' (both force:false & force:true):
      //    MUST NEVER roll back T2 -> T1 or wash error/circuit_open!
      const radarStaleMirror = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify([
              {
                id: 910,
                modified_gmt: '2026-12-10T10:02:00',
                categories: [2],
                title: { rendered: 'SynthMonotonic 合集 [1套]' },
                content: { rendered: '<blockquote>NO.001 Stale Mirror [10P-20MB]</blockquote>' }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
          )) as typeof fetch
      });
      await radarStaleMirror.syncSource('ecytt', { creatorId: 1, force: false });
      await radarStaleMirror.syncSource('ecytt', { creatorId: 1, force: true });
      expect(
        db.prepare('SELECT last_modified_gmt, last_sync_status, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({
        last_modified_gmt: '2026-12-10T10:08:00',
        last_sync_status: 'error',
        last_parsed_entry_count: 2
      });

      db.prepare(
        "UPDATE upstream_subscriptions SET last_sync_status = 'circuit_open', last_sync_error = 'circuit open hold' WHERE id = 1"
      ).run();
      await radarStaleMirror.syncSource('ecytt', { creatorId: 1, force: true });
      expect(
        db.prepare('SELECT last_modified_gmt, last_sync_status, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({
        last_modified_gmt: '2026-12-10T10:08:00',
        last_sync_status: 'circuit_open',
        last_parsed_entry_count: 2
      });

      // 3) Same-timestamp (T2 === T2) late in-flight sync arriving AFTER a newer sync flipped status to circuit_open:
      //    MUST skip with ZERO DB writes (does NOT wash circuit_open -> ok, does NOT bump last_synced_at)!
      db.prepare("UPDATE upstream_subscriptions SET last_sync_status = 'ok', last_sync_error = NULL WHERE id = 1").run();
      let markLateEqEntered!: () => void;
      const lateEqEntered = new Promise<void>((resolve) => {
        markLateEqEntered = resolve;
      });
      let releaseLateEq!: () => void;
      const lateEqGate = new Promise<void>((resolve) => {
        releaseLateEq = resolve;
      });
      let eqCall = 0;
      const radarLateEq = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async () => {
          eqCall += 1;
          if (eqCall === 1) {
            markLateEqEntered();
            await lateEqGate;
            return new Response(
              JSON.stringify([
                {
                  id: 910,
                  modified_gmt: '2026-12-10T10:08:00',
                  categories: [2],
                  title: { rendered: 'SynthMonotonic 合集 [2套]' },
                  content: {
                    rendered:
                      '<blockquote>NO.001 Fresh One [10P-20MB]<br>NO.002 Fresh Two [15P-30MB]</blockquote>'
                  }
                }
              ]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          // Newer request triggers circuit breaker (50% drop from 2 entries -> 0 entries while declared >= 1)
          return new Response(
            JSON.stringify([
              {
                id: 910,
                modified_gmt: '2026-12-10T10:08:00',
                categories: [2],
                title: { rendered: 'SynthMonotonic 合集 [2套]' },
                content: { rendered: '<div>temporary html layout break</div>' }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
          );
        }) as typeof fetch
      });

      const lateEqPromise = radarLateEq.syncSource('ecytt', { creatorId: 1, force: true });
      await lateEqEntered;
      await radarLateEq.syncSource('ecytt', { subscriptionId: 1, force: true });
      const beforeLateEqRow = db
        .prepare('SELECT last_modified_gmt, last_sync_status, last_synced_at FROM upstream_subscriptions WHERE id = 1')
        .get() as { last_modified_gmt: string; last_sync_status: string; last_synced_at: string };
      expect(beforeLateEqRow.last_sync_status).toBe('circuit_open');

      releaseLateEq();
      await lateEqPromise;
      expect(
        db.prepare('SELECT last_modified_gmt, last_sync_status, last_synced_at FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual(beforeLateEqRow);

      // 4) Positive controls:
      //    (a) Fresh non-stale retry returning valid T2 === T2 heals circuit_open -> ok
      const radarHeal = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify([
              {
                id: 910,
                modified_gmt: '2026-12-10T10:08:00',
                categories: [2],
                title: { rendered: 'SynthMonotonic 合集 [2套]' },
                content: {
                  rendered:
                    '<blockquote>NO.001 Healed One [10P-20MB]<br>NO.002 Healed Two [15P-30MB]</blockquote>'
                }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
          )) as typeof fetch
      });
      const healRes = await radarHeal.syncSource('ecytt', { creatorId: 1, force: false });
      expect(healRes.updatedCount).toBe(1);
      expect(
        db.prepare('SELECT last_sync_status, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({ last_sync_status: 'ok', last_parsed_entry_count: 2 });

      //    (b) Fresh force:true sync with same T2 === T2 re-parses and updates title
      const radarForceSame = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify([
              {
                id: 910,
                modified_gmt: '2026-12-10T10:08:00',
                categories: [2],
                title: { rendered: 'SynthMonotonic 合集 [2套]' },
                content: {
                  rendered:
                    '<blockquote>NO.001 Reparsed One [10P-20MB]<br>NO.002 Reparsed Two [15P-30MB]</blockquote>'
                }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
          )) as typeof fetch
      });
      const forceRes = await radarForceSame.syncSource('ecytt', { creatorId: 1, force: true });
      expect(forceRes.updatedCount).toBe(1);
      expect(
        (
          db.prepare('SELECT clean_title FROM upstream_catalog_entries WHERE subscription_id = 1 AND source_order = 1').get() as {
            clean_title: string;
          }
        ).clean_title
      ).toBe('Reparsed One');

      //    (c) Real epoch comparison across timezone offset (+08:00 vs bare UTC; NOT localeCompare)
      //        2026-12-10T18:09:00+08:00 === 2026-12-10T10:09:00Z > 2026-12-10T10:08:00Z
      const radarTz = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify([
              {
                id: 910,
                modified_gmt: '2026-12-10T18:09:00+08:00',
                categories: [2],
                title: { rendered: 'SynthMonotonic 合集 [3套]' },
                content: {
                  rendered:
                    '<blockquote>NO.001 One [10P-20MB]<br>NO.002 Two [15P-30MB]<br>NO.003 Three [20P-40MB]</blockquote>'
                }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
          )) as typeof fetch
      });
      const tzRes = await radarTz.syncSource('ecytt', { creatorId: 1, force: false });
      expect(tzRes.updatedCount).toBe(1);
      expect(
        db.prepare('SELECT last_modified_gmt, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({ last_modified_gmt: '2026-12-10T18:09:00+08:00', last_parsed_entry_count: 3 });

      // Lexicographically '2026-12-10T10:09:30Z' < '2026-12-10T18:09:00+08:00',
      // yet in UTC epoch ms 10:09:30Z > 10:09:00Z -> MUST update (proves real epoch comparison, zero localeCompare!)
      const radarTzNewerUtc = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify([
              {
                id: 910,
                modified_gmt: '2026-12-10T10:09:30Z',
                categories: [2],
                title: { rendered: 'SynthMonotonic 合集 [4套]' },
                content: {
                  rendered:
                    '<blockquote>NO.001 One [10P-20MB]<br>NO.002 Two [15P-30MB]<br>NO.003 Three [20P-40MB]<br>NO.004 Four [25P-50MB]</blockquote>'
                }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
          )) as typeof fetch
      });
      const tzNewerRes = await radarTzNewerUtc.syncSource('ecytt', { creatorId: 1, force: false });
      expect(tzNewerRes.updatedCount).toBe(1);
      expect(
        db.prepare('SELECT last_modified_gmt, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({ last_modified_gmt: '2026-12-10T10:09:30', last_parsed_entry_count: 4 });

      // 5) Round 2 P2-1: When liveSub.last_modified_gmt is NULL (liveMs === null, e.g. brand-new subscription),
      //    an earlier-started in-flight sync arriving AFTER a newer sync set status='error' (missing_from_upstream)
      //    MUST skip with ZERO DB writes (does NOT overwrite NULL snapshot or wash out 'error' -> 'ok')!
      db.prepare(
        `INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES (2, 'SynthNullLive', 'synthnulllive', 'test', 'creator-mono-2', 1, ?, ?)`
      ).run(NOW, NOW);
      seedSubscription(db, {
        id: 2,
        creatorId: 2,
        wpPostId: 911,
        title: 'SynthNullLive 合集',
        lastModifiedGmt: null
      });

      let markNullLiveAEntered!: () => void;
      const nullLiveAEntered = new Promise<void>((resolve) => {
        markNullLiveAEntered = resolve;
      });
      let releaseNullLiveA!: () => void;
      const nullLiveAGate = new Promise<void>((resolve) => {
        releaseNullLiveA = resolve;
      });
      let nullLiveCall = 0;
      const radarNullLive = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async () => {
          nullLiveCall += 1;
          if (nullLiveCall === 1) {
            markNullLiveAEntered();
            await nullLiveAGate;
            return new Response(
              JSON.stringify([
                {
                  id: 911,
                  modified_gmt: '2026-12-10T10:05:00',
                  categories: [2],
                  title: { rendered: 'SynthNullLive 合集 [1套]' },
                  content: { rendered: '<blockquote>NO.001 Late Overwrite [10P-20MB]</blockquote>' }
                }
              ]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          if (nullLiveCall === 2) {
            // Newer request observes missing_from_upstream -> keeps last_modified_gmt = NULL and sets status = 'error'
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' }
            });
          }
          // Fresh non-stale retry afterwards recovers cleanly!
          return new Response(
            JSON.stringify([
              {
                id: 911,
                modified_gmt: '2026-12-10T10:06:00',
                categories: [2],
                title: { rendered: 'SynthNullLive 合集 [1套]' },
                content: { rendered: '<blockquote>NO.001 Fresh Recovery [10P-20MB]</blockquote>' }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
          );
        }) as typeof fetch
      });

      const lateNullLiveA = radarNullLive.syncSource('ecytt', { creatorId: 2, force: false });
      await nullLiveAEntered;
      await radarNullLive.syncSource('ecytt', { subscriptionId: 2, force: true });
      const sub2AfterError = db
        .prepare('SELECT last_modified_gmt, last_sync_status, last_synced_at, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 2')
        .get() as {
        last_modified_gmt: string | null;
        last_sync_status: string;
        last_synced_at: string;
        last_parsed_entry_count: number;
      };
      expect(sub2AfterError.last_modified_gmt).toBeNull();
      expect(sub2AfterError.last_sync_status).toBe('error');

      releaseNullLiveA();
      await lateNullLiveA;
      expect(
        db
          .prepare('SELECT last_modified_gmt, last_sync_status, last_synced_at, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 2')
          .get()
      ).toEqual(sub2AfterError);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM upstream_catalog_entries WHERE subscription_id = 2').get() as { cnt: number }).cnt
      ).toBe(0);

      // Fresh non-stale retry recovers cleanly
      const recoveredSub2 = await radarNullLive.syncSource('ecytt', { creatorId: 2, force: false });
      expect(recoveredSub2.updatedCount).toBe(1);
      expect(
        db.prepare('SELECT last_modified_gmt, last_sync_status, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 2').get()
      ).toEqual({
        last_modified_gmt: '2026-12-10T10:06:00',
        last_sync_status: 'ok',
        last_parsed_entry_count: 1
      });
    } finally {
      db.close();
    }
  });

  // =========================================================================
  // Post-PR78 RSI-B: R78-04 (Stage A/B Cross-Mirror Stale Detail Detection)
  // =========================================================================
  it('Post-PR78 RSI-B [R78-04]: flags Stage B stale mirror detail against Stage A, holds cursor for catch-up, avoids false-stale loops on malformed timestamps, and keeps Stage A cursor when Stage B is newer', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSource(db, '2026-12-10T10:00:00');
      db.prepare(
        `INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES (1, 'SynthStageAB', 'synthstageab', 'test', 'creator-ab-1', 1, ?, ?)`
      ).run(NOW, NOW);
      seedSubscription(db, {
        id: 1,
        creatorId: 1,
        wpPostId: 920,
        title: 'SynthStageAB 合集',
        lastModifiedGmt: '2026-12-10T10:00:00'
      });
      seedEntry(db, {
        id: 1,
        subscriptionId: 1,
        entryKey: 'ord:1',
        sourceOrder: 1,
        sourceOrderLabel: 'NO.001',
        cleanTitle: 'Existing Usable Work',
        mediaSummary: '10P-20MB',
        declaredImages: 10,
        declaredVideos: 0,
        declaredBytes: 20 * 1024 * 1024
      });

      // 1) Round 1: Stage A sees post 920 at 10:05:00 & site-wide max 10:09:00;
      //    Stage B returns stale cached detail body 10:00:00!
      //    -> MUST mark isComplete=false, cursorAdvanced=false, stalePostIds=[920], preserve existing snapshot!
      let stageBMode: 'stale' | 'fresh' | 'malformed' | 'newer_than_stage_a' = 'stale';
      const radarAB = new UpstreamRadarService(db, {
        dnsLookupImpl: TEST_DNS,
        fetchImpl: (async (url: string | URL) => {
          const parsedUrl = new URL(String(url));
          if (parsedUrl.searchParams.has('modified_after')) {
            if (stageBMode === 'stale' || stageBMode === 'fresh') {
              return new Response(
                JSON.stringify([
                  { id: 9999, modified_gmt: '2026-12-10T10:09:00', categories: [2] },
                  { id: 920, modified_gmt: '2026-12-10T10:05:00', categories: [2] }
                ]),
                { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
              );
            }
            if (stageBMode === 'malformed') {
              return new Response(
                JSON.stringify([
                  { id: 9998, modified_gmt: '2026-02-31T10:00:00', categories: [2] },
                  { id: 9997, modified_gmt: '2026-02-29T10:00:00', categories: [2] },
                  { id: 920, modified_gmt: '', categories: [2] }
                ]),
                { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
              );
            }
            // newer_than_stage_a positive control: Stage A sees 10:15:00, Stage B returns 10:19:00
            return new Response(
              JSON.stringify([{ id: 920, modified_gmt: '2026-12-10T10:15:00', categories: [2] }]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }

          if (stageBMode === 'stale') {
            return new Response(
              JSON.stringify([
                {
                  id: 920,
                  modified_gmt: '2026-12-10T10:00:00',
                  categories: [2],
                  title: { rendered: 'SynthStageAB 合集 [1套]' },
                  content: { rendered: '<blockquote>NO.001 Stale Body [10P-20MB]</blockquote>' }
                }
              ]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          if (stageBMode === 'fresh') {
            return new Response(
              JSON.stringify([
                {
                  id: 920,
                  modified_gmt: '2026-12-10T10:05:00',
                  categories: [2],
                  title: { rendered: 'SynthStageAB 合集 [2套]' },
                  content: {
                    rendered:
                      '<blockquote>NO.001 Existing Usable Work [10P-20MB]<br>NO.002 Newly Added Work [12P-25MB]</blockquote>'
                  }
                }
              ]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          if (stageBMode === 'malformed') {
            return new Response(
              JSON.stringify([
                {
                  id: 920,
                  modified_gmt: '2026-02-29T10:00:00',
                  categories: [2],
                  title: { rendered: 'SynthStageAB 合集 [2套]' },
                  content: {
                    rendered:
                      '<blockquote>NO.001 Existing Usable Work [10P-20MB]<br>NO.002 Newly Added Work [12P-25MB]</blockquote>'
                  }
                }
              ]),
              { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
            );
          }
          return new Response(
            JSON.stringify([
              {
                id: 920,
                modified_gmt: '2026-12-10T10:19:00',
                categories: [2],
                title: { rendered: 'SynthStageAB 合集 [3套]' },
                content: {
                  rendered:
                    '<blockquote>NO.001 Work 1 [10P-20MB]<br>NO.002 Work 2 [12P-25MB]<br>NO.003 Work 3 [15P-30MB]</blockquote>'
                }
              }
            ]),
            { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
          );
        }) as typeof fetch
      });

      const rStale = await radarAB.syncSource('ecytt');
      expect(rStale.isComplete).toBe(false);
      expect(rStale.cursorAdvanced).toBe(false);
      expect(rStale.stalePostIds).toEqual([920]);
      expect(rStale.cursorModifiedGmt).toBe('2026-12-10T10:00:00');
      expect(db.prepare("SELECT cursor_modified_gmt, last_sync_status FROM upstream_sources WHERE source = 'ecytt'").get()).toEqual({
        cursor_modified_gmt: '2026-12-10T10:00:00',
        last_sync_status: 'partial'
      });
      // Existing usable snapshot stays intact (not overwritten by stale body)
      expect(
        (db.prepare('SELECT clean_title FROM upstream_catalog_entries WHERE id = 1').get() as { clean_title: string }).clean_title
      ).toBe('Existing Usable Work');

      // 2) Round 2: Stage B now serves fresh 10:05:00 -> catches up post 920 and advances cursor to 10:09:00!
      stageBMode = 'fresh';
      const rFresh = await radarAB.syncSource('ecytt');
      expect(rFresh.isComplete).toBe(true);
      expect(rFresh.cursorAdvanced).toBe(true);
      expect(rFresh.stalePostIds).toEqual([]);
      expect(rFresh.cursorModifiedGmt).toBe('2026-12-10T10:09:00');
      expect(
        db.prepare('SELECT last_modified_gmt, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({ last_modified_gmt: '2026-12-10T10:05:00', last_parsed_entry_count: 2 });

      // 3) Calendar-rollover dates with valid HH:MM:SS ('2026-02-31T10:00:00', '2026-02-29T10:00:00') MUST be rejected
      //    by V8 UTC calendar round-trip validation while leap-year '2024-02-29T10:00:00' is accepted,
      //    and malformed/empty timestamps NEVER trigger false-stale loops or corrupt cursor / last_modified_gmt!
      expect(isValidGmtTimestamp('2026-02-31T10:00:00')).toBe(false);
      expect(parseGmtTimestampMs('2026-02-31T10:00:00')).toBeNull();
      expect(isValidGmtTimestamp('2026-02-29T10:00:00')).toBe(false);
      expect(parseGmtTimestampMs('2026-02-29T10:00:00')).toBeNull();
      expect(isValidGmtTimestamp('2024-02-29T10:00:00')).toBe(true);
      expect(parseGmtTimestampMs('2024-02-29T10:00:00')).toBe(Date.UTC(2024, 1, 29, 10, 0, 0));

      stageBMode = 'malformed';
      const rMalformed = await radarAB.syncSource('ecytt');
      expect(rMalformed.isComplete).toBe(true);
      expect(rMalformed.stalePostIds).toEqual([]);
      expect(
        db.prepare("SELECT cursor_modified_gmt FROM upstream_sources WHERE source = 'ecytt'").get()
      ).toEqual({ cursor_modified_gmt: '2026-12-10T10:09:00' });
      expect(
        db.prepare('SELECT last_modified_gmt FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({ last_modified_gmt: '2026-12-10T10:05:00' });

      // 4) Positive control: Stage A list sees 10:15:00 while Stage B detail returns 10:19:00 ->
      //    NOT flagged stale, subscription updates to 10:19:00, source cursor stays at Stage A's 10:15:00!
      stageBMode = 'newer_than_stage_a';
      const rNewer = await radarAB.syncSource('ecytt');
      expect(rNewer.isComplete).toBe(true);
      expect(rNewer.stalePostIds).toEqual([]);
      expect(rNewer.cursorModifiedGmt).toBe('2026-12-10T10:15:00');
      expect(
        db.prepare('SELECT last_modified_gmt, last_parsed_entry_count FROM upstream_subscriptions WHERE id = 1').get()
      ).toEqual({ last_modified_gmt: '2026-12-10T10:19:00', last_parsed_entry_count: 3 });
    } finally {
      db.close();
    }
  });

  // =========================================================================
  // Post-PR78 RSI-B: §9.1b + M-07 (fetchIndex Bounded Cap Truncation Signals)
  // =========================================================================
  it('Post-PR78 RSI-B [§9.1b + M-07]: propagates indexTruncated / categoriesTruncated / unmatchedCategorySlugs with log.warn at cap and emits false at exact 10-page EOF', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      db.prepare(
        `INSERT OR REPLACE INTO upstream_sources
         (source, adapter_kind, display_name, enabled, mirror_domains_json, active_domain, category_slugs_json, excluded_category_ids_json, sync_interval_minutes, updated_at)
         VALUES ('ecytt', 'wordpress-zibll', 'Ecytt', 1, '["example.invalid"]', 'example.invalid', '["cosplay-gallery","missing-cat"]', '[]', 720, ?)`
      ).run(NOW);

      // 1) 11-page post index + 6-page categories where only 1 of 2 slugs resolves -> BOTH truncated + log.warn!
      let postPagesRequested = 0;
      let catPagesRequested = 0;
      const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
      try {
        const radarTrunc = new UpstreamRadarService(db, {
          dnsLookupImpl: TEST_DNS,
          fetchImpl: (async (url: string | URL) => {
            const u = new URL(String(url));
            const page = Number(u.searchParams.get('page') ?? '1');
            if (u.pathname.endsWith('/categories')) {
              catPagesRequested += 1;
              const items =
                page === 1
                  ? [{ id: 2, slug: 'cosplay-gallery' }]
                  : [{ id: 100 + page, slug: `other-cat-${page}` }];
              return new Response(JSON.stringify(items), {
                status: 200,
                headers: { 'content-type': 'application/json', 'x-wp-totalpages': '6' }
              });
            }
            postPagesRequested += 1;
            const items = [
              {
                id: 5000 + page,
                modified_gmt: '2026-12-10T10:00:00',
                categories: [2],
                title: { rendered: `SynthCreator${page} 合集 [10套]` }
              }
            ];
            return new Response(JSON.stringify(items), {
              status: 200,
              headers: { 'content-type': 'application/json', 'x-wp-totalpages': '11' }
            });
          }) as typeof fetch
        });

        const preview = await radarTrunc.previewColdStartBindings('ecytt');
        expect(catPagesRequested).toBe(5);
        expect(postPagesRequested).toBe(10);
        expect(preview.categoriesTruncated).toBe(true);
        expect(preview.unmatchedCategorySlugs).toEqual(['missing-cat']);
        expect(preview.reportedCategoryTotalPages).toBe(6);
        expect(preview.indexTruncated).toBe(true);
        expect(preview.reportedIndexTotalPages).toBe(11);
        expect(warnSpy).toHaveBeenCalled();
        const warnMessages = warnSpy.mock.calls.map((c) => String(c[0] ?? ''));
        expect(warnMessages.some((m) => m.includes('Upstream category discovery truncated'))).toBe(true);
        expect(warnMessages.some((m) => m.includes('Upstream post index truncated'))).toBe(true);

        // 2) Exact 10-page EOF (x-wp-totalpages: 10) + all slugs matched on page 1 -> ZERO truncation & ZERO warn!
        warnSpy.mockClear();
        db.prepare(`UPDATE upstream_sources SET category_slugs_json = '["cosplay-gallery"]' WHERE source = 'ecytt'`).run();
        const radarExact = new UpstreamRadarService(db, {
          dnsLookupImpl: TEST_DNS,
          fetchImpl: (async (url: string | URL) => {
            const u = new URL(String(url));
            const page = Number(u.searchParams.get('page') ?? '1');
            if (u.pathname.endsWith('/categories')) {
              return new Response(JSON.stringify([{ id: 2, slug: 'cosplay-gallery' }]), {
                status: 200,
                headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' }
              });
            }
            return new Response(
              JSON.stringify([
                {
                  id: 6000 + page,
                  modified_gmt: '2026-12-10T10:00:00',
                  categories: [2],
                  title: { rendered: `SynthExact${page} 合集 [5套]` }
                }
              ]),
              {
                status: 200,
                headers: { 'content-type': 'application/json', 'x-wp-totalpages': '10' }
              }
            );
          }) as typeof fetch
        });

        const exactPreview = await radarExact.previewColdStartBindings('ecytt');
        expect(exactPreview.categoriesTruncated).toBe(false);
        expect(exactPreview.unmatchedCategorySlugs).toEqual([]);
        expect(exactPreview.indexTruncated).toBe(false);
        expect(exactPreview.reportedIndexTotalPages).toBe(10);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    } finally {
      db.close();
    }
  });
});
