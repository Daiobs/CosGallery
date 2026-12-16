import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import {
  buildCanonicalDeclarationSnapshot,
  detectSubstantiveDeclarationDrift,
  invalidateUpstreamRadarCache,
  UpstreamRadarService
} from '../src/services/upstream/upstream-radar-service.js';
import { loadOccupiedStagingTasksByEntryId } from '../src/services/upstream/upstream-staging-occupancy.js';
import { UpstreamStagingService } from '../src/services/upstream/upstream-staging-service.js';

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
});
