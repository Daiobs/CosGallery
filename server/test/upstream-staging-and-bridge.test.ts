import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestTestApp } from './http-test-utils.js';
import type { UpstreamStagingBatchView } from '../src/services/upstream/upstream-staging-service.js';

function selectTasks(batch: UpstreamStagingBatchView, ...taskIds: number[]) {
  const expectedTasks = Object.fromEntries(taskIds.map(id => {
    const { status, attemptCount, intentAt, updatedAt, failureStage } = batch.attentionTasks!.find(task => task.taskId === id)!;
    return [id, { status, attemptCount, intentAt: intentAt ?? null, updatedAt, failureStage }];
  }));
  return { taskIds, expectedTasks };
}

describe.sequential('M1: upstream staging service, bridge protocol, deletion guard & radar integration', () => {
  let root = '';
  let bridgeToken = '';
  let app: ReturnType<typeof import('../src/app.js')['createApp']>;
  let databaseManager: typeof import('../src/db/database.js')['databaseManager'];
  let UpstreamStagingService: typeof import('../src/services/upstream/upstream-staging-service.js')['UpstreamStagingService'];
  let UpstreamRadarService: typeof import('../src/services/upstream/upstream-radar-service.js')['UpstreamRadarService'];
  let inspectCreatorDeletion: typeof import('../src/services/managed-creator-deletion.js')['inspectCreatorDeletion'];
  let parseSourcePrefixedCreatorDir: typeof import('../src/services/upstream/upstream-staging-service.js')['parseSourcePrefixedCreatorDir'];
  let assertCleanBaiduShareUrl: typeof import('../src/services/upstream/upstream-staging-service.js')['assertCleanBaiduShareUrl'];
  let parseIsoTimestampMs: typeof import('../src/services/upstream/upstream-staging-service.js')['parseIsoTimestampMs'];
  let isClaimLeaseExpired: typeof import('../src/services/upstream/upstream-staging-service.js')['isClaimLeaseExpired'];
  let SafeArchiveUnpacker: typeof import('../src/services/upstream/safe-archive-unpacker.js')['SafeArchiveUnpacker'];
  let volumeRegistryService: typeof import('../src/services/volume-registry-service.js')['volumeRegistryService'];

  const EXTENSION_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-m1-staging-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    for (const [key, dir] of Object.entries({
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: path.join(root, 'gallery'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbs'),
      PREVIEWS_DIR: path.join(root, 'previews')
    })) {
      vi.stubEnv(key, dir);
      await fs.mkdir(dir, { recursive: true });
    }
    vi.resetModules();

    ({ databaseManager } = await import('../src/db/database.js'));
    ({
      UpstreamStagingService,
      parseSourcePrefixedCreatorDir,
      assertCleanBaiduShareUrl,
      parseIsoTimestampMs,
      isClaimLeaseExpired
    } = await import('../src/services/upstream/upstream-staging-service.js'));
    ({ SafeArchiveUnpacker } = await import('../src/services/upstream/safe-archive-unpacker.js'));
    ({ UpstreamRadarService } = await import('../src/services/upstream/upstream-radar-service.js'));
    ({ inspectCreatorDeletion } = await import('../src/services/managed-creator-deletion.js'));
    ({ volumeRegistryService } = await import('../src/services/volume-registry-service.js'));
    const { ArchiveBridgeService } = await import('../src/services/archive-bridge-service.js');
    const { createApp } = await import('../src/app.js');

    const db = databaseManager.connection;
    expect(db).toBeTruthy();
    bridgeToken = new ArchiveBridgeService().rotateToken();
    app = createApp();
  });

  afterAll(async () => {
    databaseManager.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  function seedCreatorWithEntries(name: string, wpPostId: number, entryOrders: number[]): {
    creatorId: number;
    subscriptionId: number;
    entryIds: number[];
  } {
    const db = databaseManager.connection;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT OR IGNORE INTO upstream_sources (
         source, adapter_kind, display_name, enabled, mirror_domains_json, active_domain,
         category_slugs_json, excluded_category_ids_json, created_at, updated_at
       ) VALUES ('ecytt', 'wordpress-zibll', 'Synth Ecytt', 1, '["upstream-wp.example"]', 'upstream-wp.example', '["cosplay-gallery"]', '[]', ?, ?)`
    ).run(now, now);

    const creatorRes = db
      .prepare(
        `INSERT INTO archive_catalog_creators (
           canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at
         ) VALUES (?, ?, 'manual', ?, 1, ?, ?)`
      )
      .run(name, name.toLowerCase(), `seed:${wpPostId}`, now, now);
    const creatorId = Number(creatorRes.lastInsertRowid);

    const subRes = db
      .prepare(
        `INSERT INTO upstream_subscriptions (
           source, creator_id, source_collection_id, wp_post_id, collection_title, is_active, created_at, updated_at
         ) VALUES ('ecytt', ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(creatorId, `post:${wpPostId}`, wpPostId, `${name} Synthetic Collection`, now, now);
    const subscriptionId = Number(subRes.lastInsertRowid);

    const entryIds: number[] = [];
    const insertEntry = db.prepare(
      `INSERT INTO upstream_catalog_entries (
         subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title,
         media_summary, declared_bytes, is_active, first_seen_at, last_seen_at, content_hash
       ) VALUES (?, 'ecytt', ?, ?, ?, ?, ?, '10P 100MB', 104857600, 1, ?, ?, ?)`
    );
    for (const order of entryOrders) {
      const padded = String(order).padStart(3, '0');
      const res = insertEntry.run(
        subscriptionId,
        `ord:${order}`,
        order,
        `NO.${padded}`,
        `NO.${padded} Synthetic Title ${order}`,
        `Synthetic Title ${order}`,
        now,
        now,
        `hash-${wpPostId}-${order}`
      );
      entryIds.push(Number(res.lastInsertRowid));
    }

    return { creatorId, subscriptionId, entryIds };
  }

  beforeEach(() => {
    const db = databaseManager.connection;
    db.exec(`
      DELETE FROM upstream_unpack_jobs;
      DELETE FROM upstream_staging_tasks;
      DELETE FROM upstream_staging_batches;
      DELETE FROM upstream_collection_deliveries;
      DELETE FROM upstream_catalog_entries;
      DELETE FROM upstream_subscriptions;
      DELETE FROM archive_catalog_local_fulfillments;
      DELETE FROM archive_catalog_source_bindings;
      DELETE FROM archive_catalog_work_decisions;
      DELETE FROM archive_catalog_source_works;
      DELETE FROM archive_catalog_deliveries;
      DELETE FROM archive_catalog_collections;
      DELETE FROM archive_catalog_creator_sources;
      DELETE FROM archive_catalog_creator_aliases;
      DELETE FROM archive_catalog_creator_gallery_labels;
      DELETE FROM archive_catalog_local_works;
      DELETE FROM archive_catalog_works;
      DELETE FROM archive_catalog_local_creator_folders;
      DELETE FROM archive_catalog_creators;
      DELETE FROM post_items;
      DELETE FROM posts;
      UPDATE folders SET avatar_image_id = NULL;
      DELETE FROM images;
      DELETE FROM folders;
    `);
  });

  it('parses A-Slim source prefix strictly by whitelist without breaking creator names containing __', () => {
    expect(parseSourcePrefixedCreatorDir('ecytt__Synth__Creator', ['ecytt', 'costuan'])).toEqual({
      source: 'ecytt',
      creatorName: 'Synth__Creator'
    });
    expect(parseSourcePrefixedCreatorDir('unknown__SynthCreator', ['ecytt', 'costuan'])).toBeNull();
    expect(parseSourcePrefixedCreatorDir('NoPrefixName', ['ecytt', 'costuan'])).toBeNull();
  });

  it('rejects Baidu share URLs containing ?pwd= or #hash and normalizes clean URLs', () => {
    expect(assertCleanBaiduShareUrl('https://pan.baidu.com/s/1SynthToken0001/')).toBe(
      'https://pan.baidu.com/s/1SynthToken0001'
    );
    expect(() => assertCleanBaiduShareUrl('https://pan.baidu.com/s/1SynthToken0001?pwd=abcd')).toThrow(
      'query'
    );
    expect(() => assertCleanBaiduShareUrl('https://pan.baidu.com/s/1SynthToken0001#list/path=%2F')).toThrow(
      'hash'
    );
    expect(() => assertCleanBaiduShareUrl('https://evil.example/s/1SynthToken0001')).toThrow();
  });

  it('advertises capabilities.upstreamStagingV1 on /api/archive-bridge/ping and enforces auth/Origin', async () => {
    const unauth = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', {
      Origin: EXTENSION_ORIGIN
    });
    expect(unauth.status).toBe(401);

    const badOrigin = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', {
      Origin: 'https://evil.example',
      'x-cosgallery-bridge-token': bridgeToken
    });
    expect(badOrigin.status).toBe(403);

    const ok = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', {
      Origin: EXTENSION_ORIGIN,
      'x-cosgallery-bridge-token': bridgeToken
    });
    expect(ok.status).toBe(200);
    expect(ok.body.capabilities.upstreamStagingV1).toBe(true);
  });

  it('enforces maxCreators soft limit, active-entry partial unique index, deletion guards, and radar in-flight status', () => {
    const c1 = seedCreatorWithEntries('SynthCreatorA', 1001, [10, 291]);
    const c2 = seedCreatorWithEntries('SynthCreator__B', 1002, [5]);
    const c3 = seedCreatorWithEntries('SynthCreatorC', 1003, [7]);

    const staging = new UpstreamStagingService(databaseManager.connection);
    const created = staging.createOrAppendBatch({
      entryIds: [...c1.entryIds, ...c2.entryIds],
      maxCreators: 2
    });
    expect(created.createdCount).toBe(3);
    expect(created.creatorCount).toBe(2);
    expect(created.batch.topologyMode).toBe('batch_flat_source');

    // Re-enqueuing same entries skips them cleanly (zero duplicates).
    const dup = staging.createOrAppendBatch({
      batchId: created.batch.id,
      entryIds: c1.entryIds
    });
    expect(dup.createdCount).toBe(0);
    expect(dup.skippedActiveCount).toBe(2);

    // Direct SQLite insert violates idx_upstream_staging_active_entry partial unique index.
    const now = new Date().toISOString();
    expect(() =>
      databaseManager.connection
        .prepare(
          `INSERT INTO upstream_staging_tasks (
             batch_id, subscription_id, entry_id, creator_id, source, source_collection_id,
             expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'ecytt', 'post:1001', '291', 'dir', 'pending', ?, ?)`
        )
        .run(created.batch.id, c1.subscriptionId, c1.entryIds[1], c1.creatorId, now, now)
    ).toThrow(/UNIQUE/i);

    // Appending a 3rd creator exceeds maxCreators=2.
    expect(() =>
      staging.createOrAppendBatch({
        batchId: created.batch.id,
        entryIds: c3.entryIds
      })
    ).toThrow(/上限/);

    // Radar reconciliation surfaces in-flight stagingStatus on net_missing entries.
    const radar = new UpstreamRadarService(databaseManager.connection);
    const rec = radar.getCreatorReconciliation(c1.creatorId, 'ecytt');
    expect(rec.buckets.netMissing).toHaveLength(2);
    expect(rec.buckets.netMissing[0]!.stagingStatus).toBe('pending');
    expect(rec.buckets.netMissing[0]!.stagingBatchId).toBe(created.batch.id);

    // Deleting subscription is blocked while active staging tasks exist.
    expect(() => radar.deleteSubscription(c1.subscriptionId)).toThrow(/暂存任务/);

    // managed-creator-deletion detects upstream_staging_tasks & upstream_collection_deliveries & upstream_unpack_jobs with Chinese labels.
    databaseManager.connection
      .prepare(
        `INSERT INTO upstream_collection_deliveries (
           subscription_id, creator_id, source, provider, share_url, status, created_at, updated_at
         ) VALUES (?, ?, 'ecytt', 'baidu', 'https://pan.baidu.com/s/1SynthToken0001', 'active', ?, ?)`
      )
      .run(c1.subscriptionId, c1.creatorId, now, now);
    databaseManager.connection
      .prepare(
        `INSERT INTO upstream_unpack_jobs (
           creator_id, source, source_archive_path, source_archive_name, source_archive_size,
           source_archive_mtime, source_archive_sha256, status, cleanup_status, created_at, updated_at
         ) VALUES (?, 'ecytt', '/tmp/291', '291', 100, 100, 'ABC', 'unpacked', 'not_ready', ?, ?)`
      )
      .run(c1.creatorId, now, now);

    const preview = inspectCreatorDeletion(databaseManager.connection, c1.creatorId);
    expect(preview?.eligible).toBe(false);
    const blockerLabels = preview?.blockers.map((b) => b.label) ?? [];
    expect(blockerLabels).toContain('上游合集分享档案缓存');
    expect(blockerLabels).toContain('上游多源暂存任务');
    expect(blockerLabels).toContain('上游安全解包记录');
  });

  it('probes volumes OUTSIDE write tx on claim, rejects ?pwd= delivery cache, validates intent, and batch-updates 500 tasks in 1 PATCH', async () => {
    const orders = Array.from({ length: 500 }, (_, i) => i + 1);
    const c1 = seedCreatorWithEntries('SynthBigBatch', 2001, orders);

    const staging = new UpstreamStagingService(databaseManager.connection);
    const created = staging.createOrAppendBatch({ entryIds: c1.entryIds });
    expect(created.createdCount).toBe(500);

    // Spy on volumeRegistryService.probeSnapshot to assert db.isTransaction === false during disk probe!
    let probeCalled = 0;
    let sawTransactionDuringProbe = false;
    const origProbe = volumeRegistryService.probeSnapshot.bind(volumeRegistryService);
    const probeSpy = vi.spyOn(volumeRegistryService, 'probeSnapshot').mockImplementation((db, opts) => {
      probeCalled += 1;
      if ((db as DatabaseSync).isTransaction) {
        sawTransactionDuringProbe = true;
      }
      return origProbe(db, opts);
    });

    const headers = {
      Origin: EXTENSION_ORIGIN,
      'x-cosgallery-bridge-token': bridgeToken,
      'content-type': 'application/json'
    };

    try {
      const claimRes = await requestTestApp(
        app,
        'POST',
        '/api/archive-bridge/upstream-staging/claim',
        headers,
        { workerId: 'worker-m1-test', limit: 500 }
      );
      expect(claimRes.status).toBe(200);
      expect(probeCalled).toBeGreaterThanOrEqual(1);
      expect(sawTransactionDuringProbe).toBe(false);

      const claim = claimRes.body.claim;
      expect(claim.batch.id).toBe(created.batch.id);
      expect(claim.subscription.collectionUrl).toBe('https://upstream-wp.example/2001.html');
      expect(claim.cloudTargetRelativeDir).toBe(`${created.batch.id}/ecytt__SynthBigBatch`);
      expect(claim.items).toHaveLength(500);
      expect(claim.items[0].expectedRemoteFilename).toBe('001');
      expect(claim.items[499].expectedRemoteFilename).toBe('500');

      // Delivery cache MUST reject ?pwd= query and #hash
      const badPwdRes = await requestTestApp(
        app,
        'POST',
        `/api/archive-bridge/upstream-staging/subscriptions/${c1.subscriptionId}/delivery-cache`,
        headers,
        {
          workerId: 'worker-m1-test',
          shareUrl: 'https://pan.baidu.com/s/1SynthToken0001?pwd=9999',
          rootFolderName: '0002SynthBigBatch',
          folderDepth: 1
        }
      );
      expect(badPwdRes.status).toBe(400);
      expect(badPwdRes.body.code).toBe('SHARE_URL_CONTAINS_QUERY_OR_HASH');

      // Unauthorized worker cannot write delivery cache
      const wrongWorkerRes = await requestTestApp(
        app,
        'POST',
        `/api/archive-bridge/upstream-staging/subscriptions/${c1.subscriptionId}/delivery-cache`,
        headers,
        {
          workerId: 'other-worker',
          shareUrl: 'https://pan.baidu.com/s/1SynthToken0001',
          rootFolderName: '0002SynthBigBatch',
          folderDepth: 1
        }
      );
      expect(wrongWorkerRes.status).toBe(409);

      // Valid clean share URL succeeds
      const goodCacheRes = await requestTestApp(
        app,
        'POST',
        `/api/archive-bridge/upstream-staging/subscriptions/${c1.subscriptionId}/delivery-cache`,
        headers,
        {
          workerId: 'worker-m1-test',
          shareUrl: 'https://pan.baidu.com/s/1SynthToken0001',
          rootFolderName: '0002SynthBigBatch',
          folderDepth: 1,
          lastFileCount: 500,
          status: 'active'
        }
      );
      expect(goodCacheRes.status).toBe(200);
      expect(goodCacheRes.body.delivery.shareUrl).toBe('https://pan.baidu.com/s/1SynthToken0001');
      expect(goodCacheRes.body.delivery.rootFolderName).toBe('0002SynthBigBatch');

      // Intent validation checks worker lease & attempt
      const taskIds = claim.items.map((item: { taskId: number }) => item.taskId);
      const badIntent = await requestTestApp(
        app,
        'POST',
        `/api/archive-bridge/upstream-staging/batches/${created.batch.id}/intent`,
        headers,
        { workerId: 'wrong-worker', taskIds: taskIds.slice(0, 5) }
      );
      expect(badIntent.status).toBe(409);

      const goodIntent = await requestTestApp(
        app,
        'POST',
        `/api/archive-bridge/upstream-staging/batches/${created.batch.id}/intent`,
        headers,
        {
          workerId: 'worker-m1-test',
          taskIds,
          expectedAttempts: { [String(taskIds[0])]: 1 }
        }
      );
      expect(goodIntent.status).toBe(200);
      expect(goodIntent.body.updatedCount).toBe(500);
      expect(goodIntent.body.intentToken).toBeTruthy();

      // Single PATCH batch-status updates all 500 tasks atomically without hitting 300 req/min rate limit!
      const batchPatchRes = await requestTestApp(
        app,
        'PATCH',
        '/api/archive-bridge/upstream-staging/tasks/batch-status',
        headers,
        {
          workerId: 'worker-m1-test',
          updates: taskIds.map((taskId: number) => ({ taskId, status: 'staged', expectedAttempt: 1 }))
        }
      );
      expect(batchPatchRes.status).toBe(200);
      expect(batchPatchRes.body.updatedCount).toBe(500);

      const updatedBatch = staging.getBatch(created.batch.id)!;
      expect(updatedBatch.status).toBe('staged');
      expect(updatedBatch.counts.staged).toBe(500);
    } finally {
      probeSpy.mockRestore();
    }
  });

  it('P2-1 & P2-4: forbids creating empty ghost batches, retrieves batches beyond 100 history rows, and preserves active unpacked/ingested state on cancelBatch', () => {
    const c1 = seedCreatorWithEntries('SynthEdgeCreator', 3001, [1, 2, 3, 4]);
    const staging = new UpstreamStagingService(databaseManager.connection);

    const b1 = staging.createOrAppendBatch({ entryIds: [c1.entryIds[0]!, c1.entryIds[1]!] });
    expect(b1.createdCount).toBe(2);

    // P2-1a: Creating a NEW batch (no batchId) when all entryIds are already active MUST throw NO_ELIGIBLE_ENTRIES and create 0 ghost batches.
    const countBefore = Number(
      (databaseManager.connection.prepare('SELECT COUNT(*) AS n FROM upstream_staging_batches').get() as { n: number }).n
    );
    expect(() => staging.createOrAppendBatch({ entryIds: [c1.entryIds[0]!] })).toThrow(/空批次/);
    const countAfter = Number(
      (databaseManager.connection.prepare('SELECT COUNT(*) AS n FROM upstream_staging_batches').get() as { n: number }).n
    );
    expect(countAfter).toBe(countBefore);

    // P2-4: cancelBatch with an already-unpacked task transitions batch to 'downloaded' (NOT 'cancelled') while cancelling pending siblings.
    const tRows = databaseManager.connection
      .prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY id ASC')
      .all(b1.batch.id) as Array<{ id: number }>;
    databaseManager.connection.prepare("UPDATE upstream_staging_tasks SET status = 'unpacked' WHERE id = ?").run(tRows[0]!.id);
    const cancelledWithUnpacked = staging.cancelBatch(b1.batch.id, { expectedVersion: staging.getBatch(b1.batch.id)!.cancelVersion });
    expect(cancelledWithUnpacked.cancelledTaskCount).toBe(1);
    expect(cancelledWithUnpacked.batch.status).toBe('downloaded');
    expect(cancelledWithUnpacked.batch.counts.unpacked).toBe(1);
    expect(cancelledWithUnpacked.batch.counts.cancelled).toBe(1);

    // cancelBatch with an already-ingested task transitions batch to 'completed' (NOT 'cancelled').
    const b2 = staging.createOrAppendBatch({ entryIds: [c1.entryIds[2]!, c1.entryIds[3]!] });
    const b2Tasks = databaseManager.connection
      .prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY id ASC')
      .all(b2.batch.id) as Array<{ id: number }>;
    databaseManager.connection.prepare("UPDATE upstream_staging_tasks SET status = 'ingested' WHERE id = ?").run(b2Tasks[0]!.id);
    const cancelledWithIngested = staging.cancelBatch(b2.batch.id, { expectedVersion: staging.getBatch(b2.batch.id)!.cancelVersion });
    expect(cancelledWithIngested.cancelledTaskCount).toBe(1);
    expect(cancelledWithIngested.batch.status).toBe('completed');

    // P2-1b: getBatch(batchId) still works cleanly when more than 100 historical batches exist!
    const now = new Date().toISOString();
    const insertOldBatch = databaseManager.connection.prepare(
      `INSERT INTO upstream_staging_batches (
         id, cloud_root_path, topology_mode, local_unpack_inbox_root, max_creators, status, created_at, updated_at
       ) VALUES (?, '/cos待入库总汇', 'batch_flat_source', '/tmp/unpack', 50, 'completed', ?, ?)`
    );
    for (let i = 1; i <= 105; i += 1) {
      const id = `2026-12-99-b${String(i).padStart(3, '0')}`;
      insertOldBatch.run(id, `2027-01-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`, now);
    }
    const fetchedBeyond100 = staging.getBatch(b1.batch.id);
    expect(fetchedBeyond100).not.toBeNull();
    expect(fetchedBeyond100?.id).toBe(b1.batch.id);
    expect(fetchedBeyond100?.status).toBe('downloaded');
  });

  it('Phase 3 (b2 #3/#4): exposes sorted attentionTasks on active batches and supports single-task cancel with 409 guards, auto-completion & cache invalidation', () => {
    const c1 = seedCreatorWithEntries('SynthCancelCreator', 3101, [101, 102, 103, 104, 105]);
    const now = new Date().toISOString();
    // Seed a local work so creator is tracked as owned in radar summary/pending-feed
    databaseManager.connection
      .prepare(
        `INSERT INTO folders(id, slug, name, folder_path, role)
         VALUES(9101, 'synthcancelcreator', 'SynthCancelCreator', 'SynthCancelCreator', 'normal')`
      )
      .run();
    databaseManager.connection
      .prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
         VALUES(9101, 1, ?, 9101, 'R:/gallery', 'SynthCancelCreator', 'R:/gallery/SynthCancelCreator', 'SynthCancelCreator', 'matched', ?, 1)`
      )
      .run(c1.creatorId, now);
    databaseManager.connection
      .prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(9101, ?, 'SynthOwnedLocal')`)
      .run(c1.creatorId);
    databaseManager.connection
      .prepare(
        `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, relative_path, absolute_path, folder_name, image_count, video_count, total_bytes, match_status, scanned_at, is_active)
         VALUES(9201, 9101, 9101, 'SynthOwnedLocal', 'R:/gallery/SynthCancelCreator/SynthOwnedLocal', 'SynthOwnedLocal', 10, 0, 1024000, 'matched', ?, 1)`
      )
      .run(now);

    const staging = new UpstreamStagingService(databaseManager.connection);
    const radar = new UpstreamRadarService(databaseManager.connection);

    // Create batch with 5 tasks
    const created = staging.createOrAppendBatch({ entryIds: c1.entryIds });
    const tasks = databaseManager.connection
      .prepare('SELECT id, entry_id, source_order FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY source_order ASC')
      .all(created.batch.id) as Array<{ id: number; entry_id: number; source_order: number }>;

    const [tIngested, tUnpacked, tUnpacking, tFailed, tPending] = tasks;

    // Set distinct states: ingested, unpacked, unpacking, failed (with error), pending
    databaseManager.connection
      .prepare("UPDATE upstream_staging_tasks SET status = 'ingested', updated_at = ? WHERE id = ?")
      .run(now, tIngested!.id);
    databaseManager.connection
      .prepare("UPDATE upstream_staging_tasks SET status = 'unpacked', updated_at = ? WHERE id = ?")
      .run(now, tUnpacked!.id);
    databaseManager.connection
      .prepare("UPDATE upstream_staging_tasks SET status = 'unpacking', updated_at = ? WHERE id = ?")
      .run(now, tUnpacking!.id);
    databaseManager.connection
      .prepare(
        "UPDATE upstream_staging_tasks SET status = 'failed', claimed_by = 'worker-x', last_error = 'REMOTE_FILE_NOT_FOUND: 104', updated_at = ? WHERE id = ?"
      )
      .run(now, tFailed!.id);

    // 1. listBatches().attentionTasks includes failed FIRST, then pending, with lastError
    const activeBatches = staging.listBatches();
    const batchView = activeBatches.find((b) => b.id === created.batch.id)!;
    expect(batchView.attentionTasks).toBeDefined();
    expect(batchView.attentionTasks!.map((t) => [t.taskId, t.status])).toEqual([
      [tFailed!.id, 'failed'],
      [tPending!.id, 'pending']
    ]);
    expect(batchView.attentionTasks![0]).toMatchObject({
      taskId: tFailed!.id,
      creatorId: c1.creatorId,
      creatorName: 'SynthCancelCreator',
      source: 'ecytt',
      sourceOrder: 104,
      expectedRemoteFilename: '104',
      lastError: 'REMOTE_FILE_NOT_FOUND: 104'
    });

    // 2. cancelTasks strictly rejects unpacking / unpacked / ingested with 409 (and atomic rollback when mixed with failed)
    for (const protectedId of [tUnpacking!.id, tUnpacked!.id, tIngested!.id]) {
      expect(() => staging.cancelTasks({ taskIds: [tFailed!.id, protectedId] })).toThrowError(
        expect.objectContaining({ status: 409, code: 'TASK_NOT_CANCELLABLE' })
      );
    }
    // tFailed must remain untouched after atomic 409 rejection
    expect(
      (databaseManager.connection.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(tFailed!.id) as { status: string }).status
    ).toBe('failed');

    // 3. Prime radar cache before cancelling tFailed + tPending, then verify cache invalidation & batch auto-completion!
    databaseManager.connection
      .prepare("UPDATE upstream_staging_tasks SET status = 'ingested', updated_at = ? WHERE id IN (?, ?)")
      .run(now, tUnpacked!.id, tUnpacking!.id);
    const summaryBefore = radar.getSummary();
    // 3 tasks were directly marked 'ingested' without fulfillment (so 3 unscheduled); tFailed + tPending are excluded while active
    expect(summaryBefore.pipeline!.unscheduledOwnedNetMissing).toBe(3);

    const cancelRes = staging.cancelTasks(selectTasks(batchView, tFailed!.id, tPending!.id));
    expect(cancelRes.cancelledCount).toBe(2);
    expect(cancelRes.batchIds).toEqual([created.batch.id]);

    // Cleared claim fields on cancelled task
    const failedRowAfter = databaseManager.connection
      .prepare('SELECT status, claimed_by, claimed_at, intent_token FROM upstream_staging_tasks WHERE id = ?')
      .get(tFailed!.id) as { status: string; claimed_by: string | null; claimed_at: string | null; intent_token: string | null };
    expect(failedRowAfter).toEqual({ status: 'cancelled', claimed_by: null, claimed_at: null, intent_token: null });

    // Remaining 3 non-cancelled tasks are all 'ingested' -> parent batch MUST automatically become 'completed'!
    const batchAfter = staging.getBatch(created.batch.id)!;
    expect(batchAfter.status).toBe('completed');
    expect(batchAfter.attentionTasks).toBeUndefined(); // completed batches omit attentionTasks

    // Radar cache was invalidated so both cancelled entries immediately return to Tab 1 & pending-feed (3 -> 5)!
    const summaryAfter = radar.getSummary();
    expect(summaryAfter.pipeline!.unscheduledOwnedNetMissing).toBe(5);
    const feedAfter = radar.getPendingFeed();
    expect(feedAfter.totalEntries).toBe(5);

    // 4. Placeholder skipping when creating batch via subscriptionIds (manual entryIds override still works)
    databaseManager.connection
      .prepare(
        `INSERT INTO upstream_catalog_entries(subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, media_summary, declared_images, declared_videos, declared_bytes, content_hash, first_seen_at, last_seen_at, is_active)
         VALUES(?, 'ecytt', 'ord:106', 106, 'NO.106', 'NO.106 已删除后续补', '已删除后续补', NULL, NULL, NULL, NULL, 'h106', ?, ?, 1)`
      )
      .run(c1.subscriptionId, now, now);
    const placeholderEntryId = Number(
      (
        databaseManager.connection
          .prepare("SELECT id FROM upstream_catalog_entries WHERE subscription_id = ? AND entry_key = 'ord:106'")
          .get(c1.subscriptionId) as { id: number }
      ).id
    );
    const subBatch = staging.createOrAppendBatch({ subscriptionIds: [c1.subscriptionId] });
    // All 5 real unscheduled entries (101..105) were added; placeholder 106 was strictly skipped!
    expect(subBatch.createdCount).toBe(5);
    const subTaskEntryIds = (
      databaseManager.connection
        .prepare('SELECT entry_id FROM upstream_staging_tasks WHERE batch_id = ?')
        .all(subBatch.batch.id) as Array<{ entry_id: number }>
    ).map((r) => r.entry_id);
    expect(subTaskEntryIds).not.toContain(placeholderEntryId);
  });

  it('W16-B: an old pending page cannot remove a newly staged task or cancel the batch', async () => {
    const db = databaseManager.connection;
    const staging = new UpstreamStagingService(db);
    const { entryIds } = seedCreatorWithEntries('SynthLateTransfer', 3210, [211, 212]);
    const { batch } = staging.createOrAppendBatch({ entryIds });
    const workerId = 'worker-late-transfer';
    const { taskId } = staging.claimForBridge({ batchId: batch.id, workerId, limit: 1 })!.items[0]!;
    const seen = batch.attentionTasks!.find(task => task.taskId === taskId)!;
    expect(seen.status).toBe('pending');
    staging.recordSaveIntent(batch.id, { workerId, taskIds: [taskId] });
    staging.batchUpdateTaskStatus({ workerId, updates: [{ taskId, status: 'staged' }] });
    const headers = { 'x-foldergram-intent': '1' };
    const cancel = (body: unknown) => requestTestApp(app, 'POST', '/api/admin/upstream-radar/staging/tasks/cancel', headers, body);
    const cancelBatch = (body: unknown) => requestTestApp(app, 'POST',
      `/api/admin/upstream-radar/staging/batches/${batch.id}/cancel`, headers, body);

    const pendingId = batch.attentionTasks!.find(task => task.taskId !== taskId)!.taskId;
    const stale = { status: 409, body: { code: 'STAGING_SELECTION_CHANGED', message: expect.stringContaining('重新核对') } };
    expect(await cancel({ taskIds: [taskId] })).toMatchObject(stale);
    expect(await cancel(selectTasks(batch, taskId))).toMatchObject(stale);
    expect(await cancel(selectTasks(batch, pendingId, taskId))).toMatchObject(stale);
    expect(await cancel({ ...selectTasks(batch, pendingId), taskIds: [pendingId, 999999] })).toMatchObject({ status: 404 });
    expect(await cancelBatch({})).toMatchObject(stale);
    expect(await cancelBatch({ expectedVersion: batch.cancelVersion })).toMatchObject(stale);
    expect(staging.getBatch(batch.id)!.counts).toMatchObject({ pending: 1, staged: 1, cancelled: 0 });
    const current = staging.listBatches()[0]!;
    expect(await cancelBatch({ expectedVersion: current.cancelVersion })).toMatchObject({
      status: 200, body: { cancelledCount: 2 }
    });
    expect(db.prepare('SELECT staged_at FROM upstream_staging_tasks WHERE id = ?').get(taskId))
      .toMatchObject({ staged_at: expect.any(String) });
  });

  it.each(['batch', 'task'])('W16-B: a failed unpack returning to downloaded invalidates the previous %s confirmation', async scope => {
    const db = databaseManager.connection;
    const staging = new UpstreamStagingService(db);
    const { entryIds } = seedCreatorWithEntries('SynthUnpackRetry', 3213, [215]);
    const { batch } = staging.createOrAppendBatch({ entryIds });
    const taskId = batch.attentionTasks![0]!.taskId;
    const update = db.prepare('UPDATE upstream_staging_tasks SET status = ?, updated_at = ?, last_error = ? WHERE id = ?');
    const oldTime = '2026-12-26T10:00:00.000Z';
    const currentTime = '2026-12-26T10:02:00.000Z';
    update.run('downloaded', oldTime, null, taskId);
    const seen = staging.getBatch(batch.id)!;
    update.run('unpacking', '2026-12-26T10:01:00.000Z', null, taskId);
    update.run('downloaded', currentTime, 'UNPACK_FAILED', taskId);
    const current = staging.getBatch(batch.id)!;
    expect(current.counts).toEqual(seen.counts);
    const headers = { 'x-foldergram-intent': '1' };
    const cancelTask = (updatedAt?: string) => requestTestApp(
      app, 'POST', '/api/admin/upstream-radar/staging/tasks/cancel', headers, {
        taskIds: [taskId],
        expectedTasks: { [taskId]: { status: 'downloaded', attemptCount: 0, intentAt: null, updatedAt } }
      }
    );
    const cancel = (expectedVersion: string, updatedAt: string) => scope === 'task'
      ? cancelTask(updatedAt)
      : requestTestApp(app, 'POST', `/api/admin/upstream-radar/staging/batches/${batch.id}/cancel`, headers, { expectedVersion });
    if (scope === 'task') expect((await cancelTask()).status).toBe(400);
    expect(await cancel(seen.cancelVersion, oldTime)).toMatchObject({
      status: 409, body: { code: 'STAGING_SELECTION_CHANGED' }
    });
    expect(db.prepare('SELECT status, last_error FROM upstream_staging_tasks WHERE id = ?').get(taskId))
      .toEqual({ status: 'downloaded', last_error: 'UNPACK_FAILED' });
    expect(await cancel(current.cancelVersion, currentTime)).toMatchObject({ status: 200, body: { cancelledCount: 1 } });
  });

  it('W16-B: checks hidden batch members and distinguishes clean from post-transfer failures', () => {
    const db = databaseManager.connection;
    const staging = new UpstreamStagingService(db);
    const { entryIds } = seedCreatorWithEntries('SynthHiddenState', 3212, Array.from({ length: 51 }, (_, i) => i + 1));
    const { batch } = staging.createOrAppendBatch({ entryIds });
    expect(batch.attentionTasks).toHaveLength(50);
    const { taskId } = batch.attentionTasks![0]!;
    db.prepare('UPDATE upstream_staging_tasks SET attempt_count = attempt_count + 1 WHERE id = (SELECT MAX(id) FROM upstream_staging_tasks)').run();
    const changed = staging.getBatch(batch.id)!;
    expect(changed.attentionTasks).toEqual(batch.attentionTasks);
    expect(() => staging.cancelBatch(batch.id, { expectedVersion: batch.cancelVersion })).toThrowError(
      expect.objectContaining({ code: 'STAGING_SELECTION_CHANGED' })
    );
    db.prepare("UPDATE upstream_staging_tasks SET status = 'failed' WHERE id = ?").run(taskId);
    const clean = staging.getBatch(batch.id)!;
    db.prepare('UPDATE upstream_staging_tasks SET staged_at = ? WHERE id = ?').run(new Date().toISOString(), taskId);
    expect(() => staging.cancelTasks(selectTasks(clean, taskId))).toThrowError(
      expect.objectContaining({ code: 'STAGING_SELECTION_CHANGED' })
    );
    const current = staging.getBatch(batch.id)!;
    expect(current.counts.postTransferFailed).toBe(1);
    expect(staging.cancelTasks(selectTasks(current, taskId)).cancelledCount).toBe(1);
  });

  it('W16-B: an old manual decision for intent A cannot resolve a new intent B on the same task', async () => {
    const db = databaseManager.connection;
    const staging = new UpstreamStagingService(db);
    const { entryIds } = seedCreatorWithEntries('SynthIntentGeneration', 3211, [213, 214]);
    const { batch } = staging.createOrAppendBatch({ entryIds });
    const workerId = 'worker-same-id';
    const claim = () => staging.claimForBridge({ batchId: batch.id, workerId, limit: 2 })!;
    const taskIds = claim().items.map(task => task.taskId);
    staging.recordSaveIntent(batch.id, { workerId, taskIds });
    const [peerId, taskId] = taskIds as [number, number];
    const seen = staging.getBatch(batch.id)!;
    staging.resolveUnresolvedIntentTasks({ ...selectTasks(seen, taskId), resolution: 'confirm_not_saved_requeue' });
    expect(claim().items).toMatchObject([{ taskId, attemptCount: 2 }]);
    staging.recordSaveIntent(batch.id, { workerId, taskIds: [taskId] });
    const resolve = (body: unknown) => requestTestApp(app, 'POST', '/api/admin/upstream-radar/staging/tasks/resolve-intent',
      { 'x-foldergram-intent': '1' }, body);
    const current = staging.getBatch(batch.id)!;
    const stale = { status: 409, body: { code: 'STAGING_SELECTION_CHANGED' } };
    expect(await resolve({ taskIds, resolution: 'confirm_cancel' })).toMatchObject(stale);
    for (const resolution of ['mark_staged', 'confirm_not_saved_requeue', 'confirm_cancel']) {
      expect(await resolve({ ...selectTasks(seen, taskId), resolution })).toMatchObject(stale);
      expect(await resolve({ ...selectTasks(seen, ...taskIds), resolution })).toMatchObject(stale);
    }
    expect(await resolve({ ...selectTasks(current, peerId), taskIds, resolution: 'mark_staged' })).toMatchObject(stale);
    // Different attempts can share a timestamp. A fresh registration can also replace an intent on the same attempt.
    const wrongAttempt = selectTasks(current, taskId);
    wrongAttempt.expectedTasks[taskId]!.attemptCount = 1;
    expect(await resolve({ ...wrongAttempt, resolution: 'mark_staged' })).toMatchObject(stale);
    const wrongTime = selectTasks(current, taskId);
    wrongTime.expectedTasks[taskId]!.intentAt = '2000-01-01T00:00:00.000Z';
    expect(await resolve({ ...wrongTime, resolution: 'mark_staged' })).toMatchObject(stale);
    const wrongUpdate = selectTasks(current, taskId);
    wrongUpdate.expectedTasks[taskId]!.updatedAt = '2000-01-01T00:00:00.000Z';
    expect(await resolve({ ...wrongUpdate, resolution: 'mark_staged' })).toMatchObject(stale);
    expect(staging.getBatch(batch.id)).toEqual(current);
    expect(await resolve({ ...selectTasks(current, ...taskIds), resolution: 'mark_staged' }))
      .toMatchObject({ status: 200, body: { resolvedCount: 2 } });
  });

  it('Round 3 P1-1 & §4.4 P0: protects claimed group lease & unresolved save intent against single-task cancel, supports transferNotAttempted and audited confirm_cancel', async () => {
    const c1 = seedCreatorWithEntries('SynthClaimGuard', 3201, [201, 202, 203, 204]);
    const db = databaseManager.connection;
    const staging = new UpstreamStagingService(db);
    const created = staging.createOrAppendBatch({ entryIds: c1.entryIds });

    const headers = {
      Origin: EXTENSION_ORIGIN,
      'x-cosgallery-bridge-token': bridgeToken,
      'content-type': 'application/json'
    };

    // Claim group of 3 tasks (201, 202, 203), leaving 204 pending
    const claimRes = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/claim',
      headers,
      { workerId: 'worker-lease-guard', limit: 3 }
    );
    expect(claimRes.status).toBe(200);
    const claimedItems = claimRes.body.claim.items as Array<{ taskId: number; attemptCount: number }>;
    expect(claimedItems).toHaveLength(3);
    const [taskA, taskB, taskC] = claimedItems as [
      { taskId: number; attemptCount: number },
      { taskId: number; attemptCount: number },
      { taskId: number; attemptCount: number }
    ];
    const pendingTask = db
      .prepare("SELECT id FROM upstream_staging_tasks WHERE batch_id = ? AND status = 'pending'")
      .get(created.batch.id) as { id: number };

    // 1. Before registerIntent: cancelling claimed taskA MUST be rejected with 409 TASK_NOT_CANCELLABLE
    expect(() => staging.cancelTasks({ taskIds: [taskA.taskId] })).toThrowError(
      expect.objectContaining({ status: 409, code: 'TASK_NOT_CANCELLABLE' })
    );

    // 2. Register group save intent for [taskA, taskB, taskC] -> succeeds cleanly (no LEASE_MISMATCH)
    const intentRes = await requestTestApp(
      app,
      'POST',
      `/api/archive-bridge/upstream-staging/batches/${created.batch.id}/intent`,
      headers,
      {
        workerId: 'worker-lease-guard',
        taskIds: [taskA.taskId, taskB.taskId, taskC.taskId],
        expectedAttempts: {
          [String(taskA.taskId)]: taskA.attemptCount,
          [String(taskB.taskId)]: taskB.attemptCount,
          [String(taskC.taskId)]: taskC.attemptCount
        }
      }
    );
    expect(intentRes.status).toBe(200);
    expect(intentRes.body.updatedCount).toBe(3);

    // 3. After registerIntent: cancelling claimed taskA is rejected 409 UNRESOLVED_SAVE_INTENT
    expect(() => staging.cancelTasks({ taskIds: [taskA.taskId] })).toThrowError(
      expect.objectContaining({ status: 409, code: 'UNRESOLVED_SAVE_INTENT' })
    );

    // 4. Final group batch-status report:
    //    - A -> staged
    //    - B -> failed WITHOUT transferNotAttempted (ambiguous post-intent failure -> remains unresolved intent!)
    //    - C -> failed WITH transferNotAttempted: true (pre-click failure -> clears intent -> clean cancellable!)
    const reportRes = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      headers,
      {
        workerId: 'worker-lease-guard',
        updates: [
          { taskId: taskA.taskId, status: 'staged', expectedAttempt: taskA.attemptCount },
          { taskId: taskB.taskId, status: 'failed', error: 'SAVE_RESPONSE_TIMEOUT: 202', expectedAttempt: taskB.attemptCount },
          {
            taskId: taskC.taskId,
            status: 'failed',
            error: 'REMOTE_FILE_NOT_FOUND: 203',
            expectedAttempt: taskC.attemptCount,
            transferNotAttempted: true
          }
        ]
      }
    );
    expect(reportRes.status).toBe(200);
    expect(reportRes.body.updatedCount).toBe(3);

    // 5a. Ambiguous post-intent failure taskB MUST reject plain cancelTasks (409 UNRESOLVED_SAVE_INTENT)
    expect(() => staging.cancelTasks({ taskIds: [taskB.taskId] })).toThrowError(
      expect.objectContaining({ status: 409, code: 'UNRESOLVED_SAVE_INTENT' })
    );
    // Audited manual resolution confirm_cancel succeeds and preserves audit evidence (intent_token, claimed_by)
    const resolvedCancel = staging.resolveUnresolvedIntentTasks({
      ...selectTasks(staging.getBatch(created.batch.id)!, taskB.taskId),
      resolution: 'confirm_cancel',
      note: '网盘核对未生成文件 202'
    });
    expect(resolvedCancel.resolvedCount).toBe(1);
    const taskBAfter = db
      .prepare('SELECT status, claimed_by, intent_token, last_error FROM upstream_staging_tasks WHERE id = ?')
      .get(taskB.taskId) as { status: string; claimed_by: string | null; intent_token: string | null; last_error: string | null };
    expect(taskBAfter.status).toBe('cancelled');
    expect(taskBAfter.claimed_by).toBe('worker-lease-guard');
    expect(taskBAfter.intent_token).toBeTruthy();
    expect(taskBAfter.last_error).toContain('网盘核对未生成文件 202');

    // 5b. Clean transferNotAttempted failure taskC & pendingTask CAN be cancelled individually
    const cancelCleanFailed = staging.cancelTasks(selectTasks(staging.getBatch(created.batch.id)!, taskC.taskId));
    expect(cancelCleanFailed.cancelledCount).toBe(1);
    const cancelPending = staging.cancelTasks(selectTasks(created.batch, pendingTask.id));
    expect(cancelPending.cancelledCount).toBe(1);
    expect(staging.getBatch(created.batch.id)?.status).toBe('staged');
  });

  it('Round 3 P1-3 & P2-2: re-validates explicit entryIds against live reconciliation, allows manual placeholder override, and unifies failed in-flight dedup', async () => {
    const c1 = seedCreatorWithEntries('SynthEligibility', 3301, [301, 302, 303, 304]);
    const now = new Date().toISOString();
    const db = databaseManager.connection;
    const galleryRoot = path.join(root, 'gallery');
    const creatorDir = path.join(galleryRoot, 'SynthEligibility');
    const workDir = path.join(creatorDir, 'NO.302 Synthetic Title 302');
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, '001.jpg'), 'synthetic-jpg');

    // Seed local folder + work matching entry 302 so 302 is confirmedSatisfied (not netMissing)
    db.prepare(
      `INSERT INTO folders(id, slug, name, folder_path, role)
       VALUES(9301, 'syntheligibility', 'SynthEligibility', 'SynthEligibility', 'normal')`
    ).run();
    db.prepare(
      `INSERT INTO posts(id, folder_id, source_path, sort_timestamp, is_deleted, is_trashed)
       VALUES(9301, 9301, 'SynthEligibility/NO.302 Synthetic Title 302', 1000, 0, 0)`
    ).run();
    db.prepare(
      `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path, is_deleted, is_trashed)
       VALUES(9301, 9301, '001.jpg', '.jpg', 'SynthEligibility/NO.302 Synthetic Title 302/001.jpg', ?, 1024, 10, 10, 'image/jpeg', 'fp-synth-302', 1, ?, 1, 't', 'p', 0, 0)`
    ).run(path.join(workDir, '001.jpg'), now);
    db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(9301, 9301, 1)`).run();
    db.prepare(
      `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
       VALUES(9301, 1, ?, 9301, ?, 'SynthEligibility', ?, 'SynthEligibility', 'matched', ?, 1)`
    ).run(c1.creatorId, galleryRoot, creatorDir, now);
    db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(9301, ?, 'NO.302 Synthetic Title 302')`).run(
      c1.creatorId
    );
    db.prepare(
      `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, total_bytes, match_status, scanned_at, is_active)
       VALUES(9301, 9301, 9301, 9301, 'NO.302 Synthetic Title 302', ?, 'NO.302 Synthetic Title 302', 10, 0, 1024000, 'matched', ?, 1)`
    ).run(workDir, now);

    const [eValid, eFulfilled, eIgnored, eForFailTest] = c1.entryIds as [number, number, number, number];
    const staging = new UpstreamStagingService(db);
    const radar = new UpstreamRadarService(db);
    // Confirm eFulfilled through the real legacy coverage batch API so it transitions to confirmedSatisfied!
    const confirmReceipt = radar.confirmLegacyLocalCoverageBatch(c1.creatorId, {
      source: 'ecytt',
      requestKey: 'req-round3-p13-confirm',
      items: [{ entryId: eFulfilled, localWorkId: 9301 }]
    });
    expect(confirmReceipt.confirmedCount).toBe(1);

    // Mark eIgnored with metadata_json.ignoredAt
    db.prepare(`UPDATE upstream_catalog_entries SET metadata_json = ? WHERE id = ?`).run(
      JSON.stringify({ ignoredAt: now, ignoredReason: '手动忽略' }),
      eIgnored
    );
    // Add an explicit placeholder entry (still in netMissing)
    const ePlaceholder = Number(
      db
        .prepare(
          `INSERT INTO upstream_catalog_entries(subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, media_summary, declared_images, declared_videos, declared_bytes, content_hash, first_seen_at, last_seen_at, is_active)
           VALUES(?, 'ecytt', 'ord:305', 305, 'NO.305', 'NO.305 已删除后续补', '已删除后续补', NULL, NULL, NULL, NULL, 'h305', ?, ?, 1)`
        )
        .run(c1.subscriptionId, now, now).lastInsertRowid
    );

    // 1. Explicit submission of ONLY ignored + fulfilled entries -> rejected 400 NO_ELIGIBLE_ENTRIES (0 batches created)
    expect(() => staging.createOrAppendBatch({ entryIds: [eIgnored, eFulfilled] })).toThrowError(
      expect.objectContaining({ status: 400, code: 'NO_ELIGIBLE_ENTRIES' })
    );
    expect(staging.listBatches()).toHaveLength(0);

    // 2. Mixed explicit submission -> filters out ignored & fulfilled (skippedIneligibleCount=2) and queues only eValid
    const mixed = staging.createOrAppendBatch({ entryIds: [eValid, eIgnored, eFulfilled] });
    expect(mixed.createdCount).toBe(1);
    expect(mixed.skippedIneligibleCount).toBe(2);
    expect(mixed.skippedActiveCount).toBe(0);

    // 3. Explicit manual override on a netMissing placeholder entry MUST still be allowed!
    const manualPlaceholder = staging.createOrAppendBatch({ batchId: mixed.batch.id, entryIds: [ePlaceholder] });
    expect(manualPlaceholder.createdCount).toBe(1);
    expect(manualPlaceholder.skippedIneligibleCount).toBe(0);

    // 4. P2-2: Failed task in active non-cancelled batch is treated as in-flight across reconciliation & createOrAppendBatch
    const failBatch = staging.createOrAppendBatch({ entryIds: [eForFailTest] });
    const failTask = db
      .prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ?')
      .get(failBatch.batch.id) as { id: number };
    db.prepare("UPDATE upstream_staging_tasks SET status = 'failed', last_error = 'REMOTE_FILE_NOT_FOUND: 304', updated_at = ? WHERE id = ?").run(
      now,
      failTask.id
    );

    // Single-creator reconciliation surfaces stagingStatus='failed'
    const rec = radar.getCreatorReconciliation(c1.creatorId, 'ecytt');
    expect(rec.buckets.netMissing.find((e) => e.entryId === eForFailTest)?.stagingStatus).toBe('failed');

    // Cannot duplicate-queue eForFailTest into a new batch while failed in an active non-cancelled batch
    expect(() => staging.createOrAppendBatch({ entryIds: [eForFailTest] })).toThrowError(
      expect.objectContaining({ status: 400, code: 'NO_ELIGIBLE_ENTRIES' })
    );
    // Retrying inside original batch still works cleanly
    const retried = staging.retryTasks({ batchId: failBatch.batch.id });
    expect(retried.retriedCount).toBe(1);
    expect(
      (db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(failTask.id) as { status: string }).status
    ).toBe('pending');

    // Mark failed again, remove via cancelTasks, then re-queuing into a new batch succeeds!
    db.prepare("UPDATE upstream_staging_tasks SET status = 'failed', updated_at = ? WHERE id = ?").run(now, failTask.id);
    expect(staging.cancelTasks(selectTasks(staging.getBatch(failBatch.batch.id)!, failTask.id)).cancelledCount).toBe(1);
    const requeued = staging.createOrAppendBatch({ entryIds: [eForFailTest] });
    expect(requeued.createdCount).toBe(1);
  });

  it('§4.4: retryTasks defaults to clean failed tasks only, preserving claimed leases and unresolved save-intent evidence across mixed batches', async () => {
    const c1 = seedCreatorWithEntries('SynthRetryGuard', 3401, [401, 402, 403, 404, 405]);
    const db = databaseManager.connection;
    const staging = new UpstreamStagingService(db);
    const created = staging.createOrAppendBatch({ entryIds: c1.entryIds });

    const tasks = db
      .prepare('SELECT id, source_order FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY source_order ASC')
      .all(created.batch.id) as Array<{ id: number; source_order: number }>;
    const [tFailedClean, tFailedWithIntent, tClaimedNoIntent, tClaimedWithIntent, tPending] = tasks as [
      { id: number; source_order: number },
      { id: number; source_order: number },
      { id: number; source_order: number },
      { id: number; source_order: number },
      { id: number; source_order: number }
    ];

    const headers = {
      Origin: EXTENSION_ORIGIN,
      'x-cosgallery-bridge-token': bridgeToken,
      'content-type': 'application/json'
    };

    // Claim first 4 tasks via bridge protocol (leaving 405 pending)
    const claimRes = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/claim',
      headers,
      { workerId: 'worker-retry-mix', batchId: created.batch.id, limit: 4 }
    );
    expect(claimRes.status).toBe(200);

    // Register external save intent on tFailedWithIntent (402) and tClaimedWithIntent (404)
    const intentRes = await requestTestApp(
      app,
      'POST',
      `/api/archive-bridge/upstream-staging/batches/${created.batch.id}/intent`,
      headers,
      {
        workerId: 'worker-retry-mix',
        taskIds: [tFailedWithIntent.id, tClaimedWithIntent.id],
        expectedAttempts: {
          [String(tFailedWithIntent.id)]: 1,
          [String(tClaimedWithIntent.id)]: 1
        }
      }
    );
    expect(intentRes.status).toBe(200);
    const recordedIntentToken = String(intentRes.body.intentToken);
    const recordedIntentAt = String(intentRes.body.intentAt);

    // Report tFailedClean (no intent) and tFailedWithIntent (post-intent timeout) as failed; leave 403 & 404 claimed
    const reportRes = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      headers,
      {
        workerId: 'worker-retry-mix',
        updates: [
          { taskId: tFailedClean.id, status: 'failed', error: 'SHARE_LINK_EXPIRED', expectedAttempt: 1 },
          { taskId: tFailedWithIntent.id, status: 'failed', error: 'SAVE_RESPONSE_TIMEOUT', expectedAttempt: 1 }
        ]
      }
    );
    expect(reportRes.status).toBe(200);

    const beforeRows = new Map(
      (
        db
          .prepare(
            `SELECT id, status, claimed_by, claimed_at, attempt_count, intent_token, intent_at, last_error
             FROM upstream_staging_tasks WHERE batch_id = ?`
          )
          .all(created.batch.id) as Array<{
          id: number;
          status: string;
          claimed_by: string | null;
          claimed_at: string | null;
          attempt_count: number;
          intent_token: string | null;
          intent_at: string | null;
          last_error: string | null;
        }>
      ).map((r) => [r.id, r])
    );

    // Default batch retry MUST retry ONLY tFailedClean and preserve claimed + unresolved-intent rows untouched!
    const retryRes = staging.retryTasks({ batchId: created.batch.id });
    expect(retryRes.retriedCount).toBe(1);
    expect(retryRes.retriedFailedCount).toBe(1);
    expect(retryRes.releasedStuckClaimCount).toBe(0);
    expect(retryRes.retriedTaskIds).toEqual([tFailedClean.id]);
    expect(retryRes.skippedClaimedCount).toBe(1);
    expect(retryRes.skippedClaimedTaskIds).toEqual([tClaimedNoIntent.id]);
    expect(retryRes.skippedUnresolvedIntentCount).toBe(2);
    expect(retryRes.skippedUnresolvedIntentTaskIds).toEqual([tFailedWithIntent.id, tClaimedWithIntent.id]);
    expect(retryRes.skippedTaskIds.sort((a, b) => a - b)).toEqual(
      [tFailedWithIntent.id, tClaimedNoIntent.id, tClaimedWithIntent.id].sort((a, b) => a - b)
    );

    const readTask = (id: number) =>
      db
        .prepare(
          `SELECT id, status, claimed_by, claimed_at, attempt_count, intent_token, intent_at, last_error
           FROM upstream_staging_tasks WHERE id = ?`
        )
        .get(id) as {
        id: number;
        status: string;
        claimed_by: string | null;
        claimed_at: string | null;
        attempt_count: number;
        intent_token: string | null;
        intent_at: string | null;
        last_error: string | null;
      };

    expect(readTask(tFailedClean.id)).toMatchObject({
      status: 'pending',
      claimed_by: null,
      claimed_at: null,
      intent_token: null,
      intent_at: null,
      last_error: null,
      attempt_count: 1
    });
    expect(readTask(tFailedWithIntent.id)).toEqual(beforeRows.get(tFailedWithIntent.id));
    expect(readTask(tFailedWithIntent.id).intent_token).toBe(recordedIntentToken);
    expect(readTask(tFailedWithIntent.id).intent_at).toBe(recordedIntentAt);
    expect(readTask(tClaimedNoIntent.id)).toEqual(beforeRows.get(tClaimedNoIntent.id));
    expect(readTask(tClaimedWithIntent.id)).toEqual(beforeRows.get(tClaimedWithIntent.id));
    expect(readTask(tClaimedWithIntent.id).intent_token).toBe(recordedIntentToken);
    expect(readTask(tPending.id).status).toBe('pending');

    // Duplicate retry click is idempotent: 0 retried, same protected tasks still preserved
    const secondRetry = staging.retryTasks({ batchId: created.batch.id });
    expect(secondRetry.retriedCount).toBe(0);
    expect(secondRetry.skippedClaimedCount).toBe(1);
    expect(secondRetry.skippedUnresolvedIntentCount).toBe(2);
    expect(readTask(tClaimedWithIntent.id)).toEqual(beforeRows.get(tClaimedWithIntent.id));

    // Batch view surfaces accurate protection counts and attention task reconciliation metadata
    const batchView = staging.getBatch(created.batch.id)!;
    expect(batchView.status).toBe('staging');
    expect(batchView.counts.retryableFailed).toBe(0);
    expect(batchView.counts.unresolvedIntent).toBe(2);
    expect(batchView.counts.activeClaimed).toBe(1);
    expect(batchView.counts.expiredClaimed).toBe(0);
    const attentionById = new Map((batchView.attentionTasks ?? []).map((t) => [t.taskId, t]));
    expect(attentionById.get(tClaimedWithIntent.id)).toMatchObject({
      status: 'claimed',
      claimedBy: 'worker-retry-mix',
      intentAt: recordedIntentAt,
      hasUnresolvedSaveIntent: true,
      claimExpired: false
    });
    expect(attentionById.get(tFailedWithIntent.id)).toMatchObject({
      status: 'failed',
      claimedBy: 'worker-retry-mix',
      intentAt: recordedIntentAt,
      hasUnresolvedSaveIntent: true
    });
  });

  it('§4.4: cancelBatch preserves claimed & unresolved-intent tasks, never falsely marks batch cancelled, is idempotent, and lets late plugin receipts reconcile', async () => {
    const c1 = seedCreatorWithEntries('SynthCancelMix', 3402, [501, 502, 503, 504, 505, 506, 507]);
    const db = databaseManager.connection;
    const staging = new UpstreamStagingService(db);
    const created = staging.createOrAppendBatch({ entryIds: c1.entryIds });

    const tasks = db
      .prepare('SELECT id, source_order FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY source_order ASC')
      .all(created.batch.id) as Array<{ id: number; source_order: number }>;
    const [tStaged, tFailedClean, tFailedWithIntent, tClaimedNoIntent, tClaimedWithIntent, tUnpacked, tPending] = tasks as [
      { id: number; source_order: number },
      { id: number; source_order: number },
      { id: number; source_order: number },
      { id: number; source_order: number },
      { id: number; source_order: number },
      { id: number; source_order: number },
      { id: number; source_order: number }
    ];

    const headers = {
      Origin: EXTENSION_ORIGIN,
      'x-cosgallery-bridge-token': bridgeToken,
      'content-type': 'application/json'
    };

    // Claim first 5 tasks via bridge protocol
    const claimRes = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/claim',
      headers,
      { workerId: 'worker-cancel-mix', batchId: created.batch.id, limit: 5 }
    );
    expect(claimRes.status).toBe(200);

    // Record save intent on tStaged (501), tFailedWithIntent (503), and tClaimedWithIntent (505)
    const intentRes = await requestTestApp(
      app,
      'POST',
      `/api/archive-bridge/upstream-staging/batches/${created.batch.id}/intent`,
      headers,
      {
        workerId: 'worker-cancel-mix',
        taskIds: [tStaged.id, tFailedWithIntent.id, tClaimedWithIntent.id],
        expectedAttempts: {
          [String(tStaged.id)]: 1,
          [String(tFailedWithIntent.id)]: 1,
          [String(tClaimedWithIntent.id)]: 1
        }
      }
    );
    expect(intentRes.status).toBe(200);
    const intentToken = String(intentRes.body.intentToken);

    // Report tStaged -> staged, tFailedClean -> failed (no intent), tFailedWithIntent -> failed (post-intent)
    const reportRes = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      headers,
      {
        workerId: 'worker-cancel-mix',
        updates: [
          { taskId: tStaged.id, status: 'staged', expectedAttempt: 1 },
          { taskId: tFailedClean.id, status: 'failed', error: 'SHARE_404', expectedAttempt: 1 },
          { taskId: tFailedWithIntent.id, status: 'failed', error: 'POST_SAVE_TIMEOUT', expectedAttempt: 1 }
        ]
      }
    );
    expect(reportRes.status).toBe(200);

    // Mark tUnpacked (506) as unpacked; tPending (507) remains pending
    db.prepare("UPDATE upstream_staging_tasks SET status = 'unpacked' WHERE id = ?").run(tUnpacked.id);

    const readTask = (id: number) =>
      db
        .prepare(
          `SELECT id, status, claimed_by, claimed_at, attempt_count, intent_token, intent_at, staged_at, last_error
           FROM upstream_staging_tasks WHERE id = ?`
        )
        .get(id) as {
        id: number;
        status: string;
        claimed_by: string | null;
        claimed_at: string | null;
        attempt_count: number;
        intent_token: string | null;
        intent_at: string | null;
        staged_at: string | null;
        last_error: string | null;
      };

    const beforeClaimedNoIntent = readTask(tClaimedNoIntent.id);
    const beforeClaimedWithIntent = readTask(tClaimedWithIntent.id);
    const beforeFailedWithIntent = readTask(tFailedWithIntent.id);

    // 1. Cancel mixed batch: cancels ONLY tPending, tFailedClean, tStaged; preserves claimed, unresolved intent & unpacked!
    const cancelRes = staging.cancelBatch(created.batch.id, { expectedVersion: staging.getBatch(created.batch.id)!.cancelVersion });
    expect(cancelRes.cancelledTaskCount).toBe(3);
    expect(cancelRes.cancelledCount).toBe(3);
    expect(cancelRes.cancelledTaskIds.sort((a, b) => a - b)).toEqual(
      [tStaged.id, tFailedClean.id, tPending.id].sort((a, b) => a - b)
    );
    expect(cancelRes.skippedClaimedCount).toBe(1);
    expect(cancelRes.skippedClaimedTaskIds).toEqual([tClaimedNoIntent.id]);
    expect(cancelRes.skippedUnresolvedIntentCount).toBe(2);
    expect(cancelRes.skippedUnresolvedIntentTaskIds.sort((a, b) => a - b)).toEqual(
      [tFailedWithIntent.id, tClaimedWithIntent.id].sort((a, b) => a - b)
    );
    expect(cancelRes.skippedInFlightCount).toBe(3);
    expect(cancelRes.skippedUnpackedCount).toBe(1);
    expect(cancelRes.skippedUnpackedTaskIds).toEqual([tUnpacked.id]);
    expect(cancelRes.skippedIngestedCount).toBe(0);
    // Batch MUST NOT be falsely marked 'cancelled' while claimed/unresolved-intent/unpacked tasks remain!
    expect(cancelRes.batch.status).toBe('staging');

    // Protected tasks retain exact lease & external action evidence untouched
    expect(readTask(tClaimedNoIntent.id)).toEqual(beforeClaimedNoIntent);
    expect(readTask(tClaimedWithIntent.id)).toEqual(beforeClaimedWithIntent);
    expect(readTask(tFailedWithIntent.id)).toEqual(beforeFailedWithIntent);
    expect(readTask(tUnpacked.id).status).toBe('unpacked');
    // Cancelled staged task still keeps FULL historical audit trail (claimed_by, claimed_at, intent_token, intent_at, staged_at)
    expect(readTask(tStaged.id).status).toBe('cancelled');
    expect(readTask(tStaged.id).claimed_by).toBe('worker-cancel-mix');
    expect(readTask(tStaged.id).claimed_at).toBeTruthy();
    expect(readTask(tStaged.id).intent_token).toBe(intentToken);
    expect(readTask(tStaged.id).intent_at).toBeTruthy();
    expect(readTask(tStaged.id).staged_at).toBeTruthy();

    // 2. Duplicate cancel click is idempotent and still preserves every protected task
    const cancelAgain = staging.cancelBatch(created.batch.id, { expectedVersion: cancelRes.batch.cancelVersion });
    expect(cancelAgain.cancelledTaskCount).toBe(0);
    expect(cancelAgain.cancelledCount).toBe(0);
    expect(cancelAgain.skippedInFlightCount).toBe(3);
    expect(cancelAgain.batch.status).toBe('staging');
    expect(readTask(tClaimedWithIntent.id)).toEqual(beforeClaimedWithIntent);

    // 3. Late plugin receipt reconciles preserved claimed tasks cleanly!
    const lateReceiptRes = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      headers,
      {
        workerId: 'worker-cancel-mix',
        updates: [
          { taskId: tClaimedWithIntent.id, status: 'staged', expectedAttempt: 1 },
          { taskId: tClaimedNoIntent.id, status: 'cancelled', expectedAttempt: 1 }
        ]
      }
    );
    expect(lateReceiptRes.status).toBe(200);
    expect(readTask(tClaimedWithIntent.id).status).toBe('staged');
    expect(readTask(tClaimedNoIntent.id).status).toBe('cancelled');

    // 4. Separate batch with ONLY pending + failed(with unresolved intent) stays 'open' (NOT 'cancelled') after cancelBatch!
    const c2 = seedCreatorWithEntries('SynthUnresolvedOnly', 3403, [601, 602]);
    const b2 = staging.createOrAppendBatch({ entryIds: c2.entryIds });
    const b2Tasks = db
      .prepare('SELECT id, source_order FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY source_order ASC')
      .all(b2.batch.id) as Array<{ id: number; source_order: number }>;
    const [b2IntentFail, b2Pending] = b2Tasks as [{ id: number; source_order: number }, { id: number; source_order: number }];
    db.prepare(
      `UPDATE upstream_staging_tasks
       SET status = 'failed', claimed_by = 'worker-x', claimed_at = ?, intent_token = 'tok-unresolved-601', intent_at = ?, last_error = 'NETWORK_DROP'
       WHERE id = ?`
    ).run(new Date().toISOString(), new Date().toISOString(), b2IntentFail.id);

    const cancelB2 = staging.cancelBatch(b2.batch.id, { expectedVersion: staging.getBatch(b2.batch.id)!.cancelVersion });
    expect(cancelB2.cancelledTaskCount).toBe(1);
    expect(cancelB2.cancelledTaskIds).toEqual([b2Pending.id]);
    expect(cancelB2.skippedUnresolvedIntentCount).toBe(1);
    expect(cancelB2.skippedUnresolvedIntentTaskIds).toEqual([b2IntentFail.id]);
    expect(cancelB2.batch.status).toBe('open');
    expect(readTask(b2IntentFail.id)).toMatchObject({
      status: 'failed',
      claimed_by: 'worker-x',
      intent_token: 'tok-unresolved-601',
      last_error: 'NETWORK_DROP'
    });
  });

  it('§4.4: releaseStuckClaims requires expired lease without save intent, preserves unresolved intents, and rejects stale-generation receipts after plugin restart', async () => {
    const c1 = seedCreatorWithEntries('SynthLeaseRecovery', 3404, [701, 702, 703]);
    const db = databaseManager.connection;
    const staging = new UpstreamStagingService(db);
    const created = staging.createOrAppendBatch({ entryIds: c1.entryIds });

    const tasks = db
      .prepare('SELECT id, source_order FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY source_order ASC')
      .all(created.batch.id) as Array<{ id: number; source_order: number }>;
    const [tExpiredNoIntent, tFreshNoIntent, tExpiredWithIntent] = tasks as [
      { id: number; source_order: number },
      { id: number; source_order: number },
      { id: number; source_order: number }
    ];

    const headers = {
      Origin: EXTENSION_ORIGIN,
      'x-cosgallery-bridge-token': bridgeToken,
      'content-type': 'application/json'
    };

    const claimRes = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/claim',
      headers,
      { workerId: 'worker-restartable', batchId: created.batch.id, limit: 3 }
    );
    expect(claimRes.status).toBe(200);

    // Record save intent ONLY on tExpiredWithIntent (703)
    const intentRes = await requestTestApp(
      app,
      'POST',
      `/api/archive-bridge/upstream-staging/batches/${created.batch.id}/intent`,
      headers,
      {
        workerId: 'worker-restartable',
        taskIds: [tExpiredWithIntent.id],
        expectedAttempts: { [String(tExpiredWithIntent.id)]: 1 }
      }
    );
    expect(intentRes.status).toBe(200);
    const savedIntentToken = String(intentRes.body.intentToken);

    // Backdate claimed_at by 30 minutes on tExpiredNoIntent (701) and tExpiredWithIntent (703); keep tFreshNoIntent (702) fresh (1 min ago)
    const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const oneMinAgo = new Date(Date.now() - 60 * 1000).toISOString();
    db.prepare('UPDATE upstream_staging_tasks SET claimed_at = ? WHERE id IN (?, ?)').run(
      thirtyMinAgo,
      tExpiredNoIntent.id,
      tExpiredWithIntent.id
    );
    db.prepare('UPDATE upstream_staging_tasks SET claimed_at = ? WHERE id = ?').run(oneMinAgo, tFreshNoIntent.id);

    // Batch view accurately distinguishes expiredClaimed=1, activeClaimed=1, unresolvedIntent=1
    const viewBefore = staging.getBatch(created.batch.id)!;
    expect(viewBefore.counts.expiredClaimed).toBe(1);
    expect(viewBefore.counts.activeClaimed).toBe(1);
    expect(viewBefore.counts.unresolvedIntent).toBe(1);

    // 1. Default retry (without releaseStuckClaims) touches NOTHING
    const defaultRetry = staging.retryTasks({ batchId: created.batch.id });
    expect(defaultRetry.retriedCount).toBe(0);
    expect(defaultRetry.releasedStuckClaimCount).toBe(0);
    expect(defaultRetry.skippedClaimedCount).toBe(2);
    expect(defaultRetry.skippedUnresolvedIntentCount).toBe(1);

    // 2. Explicit releaseStuckClaims releases ONLY tExpiredNoIntent; keeps tFreshNoIntent & tExpiredWithIntent intact!
    const releaseRes = staging.retryTasks({ batchId: created.batch.id, releaseStuckClaims: true });
    expect(releaseRes.retriedCount).toBe(1);
    expect(releaseRes.retriedFailedCount).toBe(0);
    expect(releaseRes.releasedStuckClaimCount).toBe(1);
    expect(releaseRes.retriedTaskIds).toEqual([tExpiredNoIntent.id]);
    expect(releaseRes.skippedClaimedCount).toBe(1);
    expect(releaseRes.skippedClaimedTaskIds).toEqual([tFreshNoIntent.id]);
    expect(releaseRes.skippedUnresolvedIntentCount).toBe(1);
    expect(releaseRes.skippedUnresolvedIntentTaskIds).toEqual([tExpiredWithIntent.id]);

    const releasedRow = db
      .prepare('SELECT status, claimed_by, claimed_at, attempt_count FROM upstream_staging_tasks WHERE id = ?')
      .get(tExpiredNoIntent.id) as { status: string; claimed_by: string | null; claimed_at: string | null; attempt_count: number };
    expect(releasedRow).toEqual({ status: 'pending', claimed_by: null, claimed_at: null, attempt_count: 1 });

    // Expired task WITH unresolved save intent MUST STILL keep its lease and intent_token untouched!
    const preservedIntentRow = db
      .prepare('SELECT status, claimed_by, claimed_at, attempt_count, intent_token FROM upstream_staging_tasks WHERE id = ?')
      .get(tExpiredWithIntent.id) as {
      status: string;
      claimed_by: string | null;
      claimed_at: string | null;
      attempt_count: number;
      intent_token: string | null;
    };
    expect(preservedIntentRow).toMatchObject({
      status: 'claimed',
      claimed_by: 'worker-restartable',
      claimed_at: thirtyMinAgo,
      attempt_count: 1,
      intent_token: savedIntentToken
    });

    // 3. Pre-reclaim late receipt from old attempt 1 on released task is rejected 409 LEASE_MISMATCH
    const preReclaimLate = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      headers,
      {
        workerId: 'worker-restartable',
        updates: [{ taskId: tExpiredNoIntent.id, status: 'staged', expectedAttempt: 1 }]
      }
    );
    expect(preReclaimLate.status).toBe(409);
    expect(preReclaimLate.body.code).toBe('LEASE_MISMATCH');

    // 4. Plugin restarts with the SAME workerId and re-claims tExpiredNoIntent -> attempt_count becomes 2!
    const reclaimRes = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/claim',
      headers,
      { workerId: 'worker-restartable', batchId: created.batch.id, limit: 1 }
    );
    expect(reclaimRes.status).toBe(200);
    expect(reclaimRes.body.claim.items).toHaveLength(1);
    expect(reclaimRes.body.claim.items[0]).toMatchObject({ taskId: tExpiredNoIntent.id, attemptCount: 2 });

    // 5. Stale generation receipt (attempt 1) from pre-restart tab is REJECTED 409 ATTEMPT_MISMATCH on intent & batch-status!
    const staleIntent = await requestTestApp(
      app,
      'POST',
      `/api/archive-bridge/upstream-staging/batches/${created.batch.id}/intent`,
      headers,
      {
        workerId: 'worker-restartable',
        taskIds: [tExpiredNoIntent.id],
        expectedAttempts: { [String(tExpiredNoIntent.id)]: 1 }
      }
    );
    expect(staleIntent.status).toBe(409);
    expect(staleIntent.body.code).toBe('ATTEMPT_MISMATCH');

    const staleStatus = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      headers,
      {
        workerId: 'worker-restartable',
        updates: [{ taskId: tExpiredNoIntent.id, status: 'staged', expectedAttempt: 1 }]
      }
    );
    expect(staleStatus.status).toBe(409);
    expect(staleStatus.body.code).toBe('ATTEMPT_MISMATCH');

    // 6. Valid generation-2 receipt for re-claimed task AND late generation-1 receipt for preserved unresolved-intent task BOTH succeed!
    const validReceipts = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      headers,
      {
        workerId: 'worker-restartable',
        updates: [
          { taskId: tExpiredNoIntent.id, status: 'staged', expectedAttempt: 2 },
          { taskId: tExpiredWithIntent.id, status: 'staged', expectedAttempt: 1 }
        ]
      }
    );
    expect(validReceipts.status).toBe(200);
    expect(validReceipts.body.updatedCount).toBe(2);
  });

  it('§4.4: exposes structured skipped/processed counts over admin HTTP endpoints and skips conflicting duplicate entry retries cleanly', async () => {
    const c1 = seedCreatorWithEntries('SynthHttpRetryCancel', 3405, [801, 802, 803]);
    const db = databaseManager.connection;
    const staging = new UpstreamStagingService(db);
    const b1 = staging.createOrAppendBatch({ entryIds: c1.entryIds });

    const tasks = db
      .prepare('SELECT id, entry_id, source_order FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY source_order ASC')
      .all(b1.batch.id) as Array<{ id: number; entry_id: number; source_order: number }>;
    const [tConflictFail, tCleanFail, tClaimed] = tasks as [
      { id: number; entry_id: number; source_order: number },
      { id: number; entry_id: number; source_order: number },
      { id: number; entry_id: number; source_order: number }
    ];

    const now = new Date().toISOString();
    db.prepare("UPDATE upstream_staging_tasks SET status = 'failed', last_error = 'ERR_1', updated_at = ? WHERE id IN (?, ?)").run(
      now,
      tConflictFail.id,
      tCleanFail.id
    );
    db.prepare(
      "UPDATE upstream_staging_tasks SET status = 'claimed', claimed_by = 'worker-http', claimed_at = ?, intent_token = 'tok-http-803', intent_at = ?, updated_at = ? WHERE id = ?"
    ).run(now, now, now, tClaimed.id);

    // Seed a second batch that holds an active pending task for entry 801 so retrying tConflictFail hits conflict skip cleanly
    db.prepare(
      `INSERT INTO upstream_staging_batches (
         id, cloud_root_path, topology_mode, local_unpack_inbox_root, max_creators, status, created_at, updated_at
       ) VALUES ('2026-12-12-conflict-sib', '/cos待入库总汇', 'batch_flat_source', '/tmp/unpack', 50, 'open', ?, ?)`
    ).run(now, now);
    db.prepare(
      `INSERT INTO upstream_staging_tasks (
         batch_id, subscription_id, entry_id, creator_id, source, source_collection_id,
         source_order, expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
       ) VALUES ('2026-12-12-conflict-sib', ?, ?, ?, 'ecytt', 'post:3405', 801, '801', 'dir', 'pending', ?, ?)`
    ).run(c1.subscriptionId, tConflictFail.entry_id, c1.creatorId, now, now);

    const adminHeaders = { 'content-type': 'application/json', 'x-foldergram-intent': '1' };

    // HTTP retry with duplicate taskIds in array
    const retryHttp = await requestTestApp(
      app,
      'POST',
      '/api/admin/upstream-radar/staging/tasks/retry',
      adminHeaders,
      { taskIds: [tConflictFail.id, tCleanFail.id, tCleanFail.id, tClaimed.id] }
    );
    expect(retryHttp.status).toBe(200);
    expect(retryHttp.body).toMatchObject({
      retriedCount: 1,
      retriedFailedCount: 1,
      releasedStuckClaimCount: 0,
      retriedTaskIds: [tCleanFail.id],
      skippedClaimedCount: 0,
      skippedUnresolvedIntentCount: 1,
      skippedConflictCount: 1,
      skippedUnresolvedIntentTaskIds: [tClaimed.id],
      skippedConflictTaskIds: [tConflictFail.id]
    });

    // Strict schema rejects unknown lease-bypass fields with 400
    const badRetryHttp = await requestTestApp(
      app,
      'POST',
      '/api/admin/upstream-radar/staging/tasks/retry',
      adminHeaders,
      { batchId: b1.batch.id, claimLeaseMs: 1 }
    );
    expect(badRetryHttp.status).toBe(400);

    // HTTP batch cancel returns full structured cancelled + skipped counts and leaves batch in 'staging'
    const cancelHttp = await requestTestApp(
      app,
      'POST',
      `/api/admin/upstream-radar/staging/batches/${encodeURIComponent(b1.batch.id)}/cancel`,
      adminHeaders,
      { expectedVersion: staging.getBatch(b1.batch.id)!.cancelVersion }
    );
    expect(cancelHttp.status).toBe(200);
    expect(cancelHttp.body).toMatchObject({
      cancelledTaskCount: 2,
      cancelledCount: 2,
      skippedInFlightCount: 1,
      skippedClaimedCount: 0,
      skippedUnresolvedIntentCount: 1,
      skippedUnresolvedIntentTaskIds: [tClaimed.id]
    });
    expect(cancelHttp.body.batch.status).toBe('staging');
  });

  it('§4.4 Red-Team P0/P1/P2: blocks bridge pending-reset on save intent, preserves staged audit on cancel, provides audited 3-way intent resolution (incl. scanInbox after mark_staged), isolates releaseStuckClaims from failed tasks, enforces batchId+taskIds intersection, fails closed on bad timestamps, and transitions downloaded batch on append', async () => {
    const db = databaseManager.connection;
    const staging = new UpstreamStagingService(db);
    const bridgeHeaders = {
      Origin: EXTENSION_ORIGIN,
      'x-cosgallery-bridge-token': bridgeToken,
      'content-type': 'application/json'
    };
    const adminHeaders = { 'content-type': 'application/json', 'x-foldergram-intent': '1' };

    // --- 1. P1-3: batchUpdateTaskStatus('pending') MUST reject tasks with registered save intent (409 UNRESOLVED_SAVE_INTENT) ---
    const c1 = seedCreatorWithEntries('SynthRedTeamA', 3501, [901, 902, 903, 904, 905]);
    const b1 = staging.createOrAppendBatch({ entryIds: c1.entryIds });
    const claim1 = await requestTestApp(app, 'POST', '/api/archive-bridge/upstream-staging/claim', bridgeHeaders, {
      workerId: 'worker-rt-1',
      batchId: b1.batch.id,
      limit: 5
    });
    expect(claim1.status).toBe(200);
    const [rtNoIntent, rtMarkStaged, rtRequeue, rtConfirmCancel, rtStagedAudit] = claim1.body.claim.items as Array<{
      taskId: number;
      attemptCount: number;
    }>;

    // Register save intent on tasks 2..5 (leave task 1 without save intent)
    const intent1 = await requestTestApp(
      app,
      'POST',
      `/api/archive-bridge/upstream-staging/batches/${b1.batch.id}/intent`,
      bridgeHeaders,
      {
        workerId: 'worker-rt-1',
        taskIds: [rtMarkStaged!.taskId, rtRequeue!.taskId, rtConfirmCancel!.taskId, rtStagedAudit!.taskId]
      }
    );
    expect(intent1.status).toBe(200);
    const rtIntentToken = String(intent1.body.intentToken);

    // Attempting to reset a save-intent task back to 'pending' MUST fail 409 UNRESOLVED_SAVE_INTENT (and rollback atomically!)
    const badPendingReset = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      bridgeHeaders,
      {
        workerId: 'worker-rt-1',
        updates: [
          { taskId: rtNoIntent!.taskId, status: 'pending', expectedAttempt: 1 },
          { taskId: rtMarkStaged!.taskId, status: 'pending', expectedAttempt: 1 }
        ]
      }
    );
    expect(badPendingReset.status).toBe(409);
    expect(badPendingReset.body.code).toBe('UNRESOLVED_SAVE_INTENT');
    // Atomic rollback: rtNoIntent still claimed, rtMarkStaged still has intent_token intact
    expect(
      (db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(rtNoIntent!.taskId) as { status: string }).status
    ).toBe('claimed');
    expect(
      (
        db.prepare('SELECT intent_token FROM upstream_staging_tasks WHERE id = ?').get(rtMarkStaged!.taskId) as {
          intent_token: string | null;
        }
      ).intent_token
    ).toBe(rtIntentToken);

    // Non-intent task CAN still be released to 'pending' cleanly; rtStagedAudit moves to 'staged'
    const okBridgePatch = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      bridgeHeaders,
      {
        workerId: 'worker-rt-1',
        updates: [
          { taskId: rtNoIntent!.taskId, status: 'pending', expectedAttempt: 1 },
          { taskId: rtStagedAudit!.taskId, status: 'staged', expectedAttempt: 1 }
        ]
      }
    );
    expect(okBridgePatch.status).toBe(200);

    // --- 2. P0-1 & P1-5: cancelTasks preserves claimed_by/claimed_at/intent_token/intent_at/staged_at on staged rows, and rejects unresolved intent atomically ---
    expect(() =>
      staging.cancelTasks({ taskIds: [rtNoIntent!.taskId, rtMarkStaged!.taskId] })
    ).toThrowError(expect.objectContaining({ status: 409, code: 'UNRESOLVED_SAVE_INTENT' }));
    // Atomic rollback: rtNoIntent stayed pending
    expect(
      (db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(rtNoIntent!.taskId) as { status: string }).status
    ).toBe('pending');

    // Cancelling already-staged task preserves FULL audit trail (claimed_by, claimed_at, intent_token, intent_at, staged_at)
    const stagedTask = db.prepare('SELECT updated_at FROM upstream_staging_tasks WHERE id = ?')
      .get(rtStagedAudit!.taskId) as { updated_at: string };
    expect(staging.cancelTasks({
      taskIds: [rtStagedAudit!.taskId],
      expectedTasks: {
        [rtStagedAudit!.taskId]: { status: 'staged', attemptCount: 1, intentAt: intent1.body.intentAt, updatedAt: stagedTask.updated_at }
      }
    }).cancelledCount).toBe(1);
    const stagedCancelledRow = db
      .prepare('SELECT status, claimed_by, claimed_at, intent_token, intent_at, staged_at FROM upstream_staging_tasks WHERE id = ?')
      .get(rtStagedAudit!.taskId) as {
      status: string;
      claimed_by: string | null;
      claimed_at: string | null;
      intent_token: string | null;
      intent_at: string | null;
      staged_at: string | null;
    };
    expect(stagedCancelledRow).toMatchObject({
      status: 'cancelled',
      claimed_by: 'worker-rt-1',
      intent_token: rtIntentToken
    });
    expect(stagedCancelledRow.claimed_at).toBeTruthy();
    expect(stagedCancelledRow.intent_at).toBeTruthy();
    expect(stagedCancelledRow.staged_at).toBeTruthy();

    // --- 3. P0-2: resolveUnresolvedIntentTasks all 3 resolutions + HTTP route + negative guards + scanInbox unpackability after mark_staged ---
    // Negative: non-unresolved pending task rejected 409 TASK_NOT_UNRESOLVED_INTENT
    const badResolve = await requestTestApp(
      app,
      'POST',
      '/api/admin/upstream-radar/staging/tasks/resolve-intent',
      adminHeaders,
      { taskIds: [rtNoIntent!.taskId], resolution: 'mark_staged' }
    );
    expect(badResolve.status).toBe(409);
    expect(badResolve.body.code).toBe('TASK_NOT_UNRESOLVED_INTENT');

    // Negative: non-existent task ID rejected 404 TASK_NOT_FOUND
    const missingResolve = await requestTestApp(
      app,
      'POST',
      '/api/admin/upstream-radar/staging/tasks/resolve-intent',
      adminHeaders,
      { taskIds: [9999999], resolution: 'confirm_cancel' }
    );
    expect(missingResolve.status).toBe(404);
    expect(missingResolve.body.code).toBe('TASK_NOT_FOUND');

    // 3a. mark_staged via HTTP: preserves intent & claimer audit, sets staged_at, clears last_error, immediately scanInbox-ready!
    const beforeResolution = staging.getBatch(b1.batch.id)!;
    const markStagedRes = await requestTestApp(
      app,
      'POST',
      '/api/admin/upstream-radar/staging/tasks/resolve-intent',
      adminHeaders,
      { ...selectTasks(beforeResolution, rtMarkStaged!.taskId), resolution: 'mark_staged', note: '已核对百度网盘有 902' }
    );
    expect(markStagedRes.status).toBe(200);
    expect(markStagedRes.body).toMatchObject({
      resolution: 'mark_staged',
      resolvedCount: 1,
      resolvedTaskIds: [rtMarkStaged!.taskId],
      skippedConflictCount: 0
    });
    const markedRow = db
      .prepare('SELECT status, staged_at, claimed_by, claimed_at, intent_token, intent_at, last_error FROM upstream_staging_tasks WHERE id = ?')
      .get(rtMarkStaged!.taskId) as {
      status: string;
      staged_at: string | null;
      claimed_by: string | null;
      claimed_at: string | null;
      intent_token: string | null;
      intent_at: string | null;
      last_error: string | null;
    };
    expect(markedRow).toMatchObject({
      status: 'staged',
      claimed_by: 'worker-rt-1',
      intent_token: rtIntentToken,
      last_error: null
    });
    expect(markedRow.staged_at).toBeTruthy();

    // Verify SafeArchiveUnpacker.scanInbox() immediately matches the mark_staged archive for unpacking!
    const unpackInboxRoot = path.join(root, 'rt-unpack-inbox');
    const archive902 = path.join(unpackInboxRoot, b1.batch.id, 'ecytt__SynthRedTeamA', '902');
    await fs.mkdir(path.dirname(archive902), { recursive: true });
    await fs.writeFile(archive902, Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]));
    const unpacker = new SafeArchiveUnpacker({ db, galleryRoot: path.join(root, 'gallery') });
    unpacker.saveSettings({ unpackInboxRoot, fileStableSeconds: 0 });
    const scanAfterMark = await unpacker.scanInbox();
    const matched902 = scanAfterMark.stagingItems.find((item) => item.stagingTaskId === rtMarkStaged!.taskId);
    expect(matched902).toBeDefined();
    expect(matched902?.stagingStatus).toBe('staged');
    expect(matched902?.alreadyProcessed).toBe(false);

    // 3b. confirm_not_saved_requeue via HTTP: resets to pending, clears lease/intent, keeps monotonic attempt_count=1
    const requeueRes = await requestTestApp(
      app,
      'POST',
      '/api/admin/upstream-radar/staging/tasks/resolve-intent',
      adminHeaders,
      { ...selectTasks(beforeResolution, rtRequeue!.taskId), resolution: 'confirm_not_saved_requeue' }
    );
    expect(requeueRes.status).toBe(200);
    expect(requeueRes.body).toMatchObject({ resolution: 'confirm_not_saved_requeue', resolvedCount: 1 });
    const requeuedRow = db
      .prepare('SELECT status, claimed_by, claimed_at, intent_token, intent_at, attempt_count, last_error FROM upstream_staging_tasks WHERE id = ?')
      .get(rtRequeue!.taskId) as Record<string, unknown>;
    expect(requeuedRow).toEqual({
      status: 'pending',
      claimed_by: null,
      claimed_at: null,
      intent_token: null,
      intent_at: null,
      attempt_count: 1,
      last_error: null
    });
    // Late receipt from old worker on requeued task is rejected 409 LEASE_MISMATCH
    const lateOnRequeued = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      bridgeHeaders,
      { workerId: 'worker-rt-1', updates: [{ taskId: rtRequeue!.taskId, status: 'staged', expectedAttempt: 1 }] }
    );
    expect(lateOnRequeued.status).toBe(409);

    // 3c. confirm_cancel via HTTP: sets cancelled, preserves intent/claimer audit, frees entry_id for a new batch!
    const cancelResolveRes = await requestTestApp(
      app,
      'POST',
      '/api/admin/upstream-radar/staging/tasks/resolve-intent',
      adminHeaders,
      { ...selectTasks(beforeResolution, rtConfirmCancel!.taskId), resolution: 'confirm_cancel', note: '人工核对网盘缺失' }
    );
    expect(cancelResolveRes.status).toBe(200);
    expect(cancelResolveRes.body).toMatchObject({ resolution: 'confirm_cancel', resolvedCount: 1 });
    const cancelledIntentRow = db
      .prepare('SELECT status, claimed_by, claimed_at, intent_token, intent_at, last_error FROM upstream_staging_tasks WHERE id = ?')
      .get(rtConfirmCancel!.taskId) as {
      status: string;
      claimed_by: string | null;
      claimed_at: string | null;
      intent_token: string | null;
      intent_at: string | null;
      last_error: string | null;
    };
    expect(cancelledIntentRow).toMatchObject({
      status: 'cancelled',
      claimed_by: 'worker-rt-1',
      intent_token: rtIntentToken
    });
    expect(cancelledIntentRow.last_error).toContain('人工核对网盘缺失');
    // Freed entry 904 can now be cleanly queued in a new batch!
    const rebatch904 = staging.createOrAppendBatch({ entryIds: [c1.entryIds[3]!] });
    expect(rebatch904.createdCount).toBe(1);

    // --- 4. P1-4: releaseStuckClaims:true releases ONLY expired non-intent claims and NEVER touches clean failed tasks! ---
    const c2 = seedCreatorWithEntries('SynthReleaseOnly', 3502, [911, 912, 913, 914]);
    const b2 = staging.createOrAppendBatch({ entryIds: c2.entryIds });
    const b2Tasks = db
      .prepare('SELECT id, source_order FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY source_order ASC')
      .all(b2.batch.id) as Array<{ id: number; source_order: number }>;
    const [b2CleanFail, b2ExpiredClaim, b2NullClaimedAt, b2BadClaimedAt] = b2Tasks as [
      { id: number; source_order: number },
      { id: number; source_order: number },
      { id: number; source_order: number },
      { id: number; source_order: number }
    ];
    const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const nowIso = new Date().toISOString();
    db.prepare("UPDATE upstream_staging_tasks SET status = 'failed', last_error = 'KEEP_MY_ERROR_911', updated_at = ? WHERE id = ?").run(
      nowIso,
      b2CleanFail.id
    );
    db.prepare("UPDATE upstream_staging_tasks SET status = 'claimed', claimed_by = 'worker-old', claimed_at = ?, attempt_count = 1 WHERE id = ?").run(
      thirtyMinAgo,
      b2ExpiredClaim.id
    );
    // P2 fail-closed: NULL or malformed claimed_at MUST NEVER be treated as expired!
    db.prepare("UPDATE upstream_staging_tasks SET status = 'claimed', claimed_by = 'worker-null', claimed_at = NULL, attempt_count = 1 WHERE id = ?").run(
      b2NullClaimedAt.id
    );
    db.prepare("UPDATE upstream_staging_tasks SET status = 'claimed', claimed_by = 'worker-bad', claimed_at = 'not-a-date', attempt_count = 1 WHERE id = ?").run(
      b2BadClaimedAt.id
    );

    const releaseOnly = staging.retryTasks({ batchId: b2.batch.id, releaseStuckClaims: true });
    expect(releaseOnly.retriedCount).toBe(1);
    expect(releaseOnly.releasedStuckClaimCount).toBe(1);
    expect(releaseOnly.retriedFailedCount).toBe(0);
    expect(releaseOnly.retriedTaskIds).toEqual([b2ExpiredClaim.id]);
    expect(releaseOnly.skippedClaimedCount).toBe(2);
    expect(releaseOnly.skippedClaimedTaskIds.sort((a, b) => a - b)).toEqual(
      [b2NullClaimedAt.id, b2BadClaimedAt.id].sort((a, b) => a - b)
    );
    // Clean failed task MUST be 100% untouched (status='failed' & last_error preserved!)
    expect(
      db.prepare('SELECT status, last_error FROM upstream_staging_tasks WHERE id = ?').get(b2CleanFail.id)
    ).toEqual({ status: 'failed', last_error: 'KEEP_MY_ERROR_911' });

    // --- 5. P2: retryTasks enforces batchId + taskIds intersection ---
    const c3 = seedCreatorWithEntries('SynthBatchScope', 3503, [921]);
    const b3 = staging.createOrAppendBatch({ entryIds: c3.entryIds });
    const b3Task = db.prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ?').get(b3.batch.id) as { id: number };
    db.prepare("UPDATE upstream_staging_tasks SET status = 'failed', last_error = 'OTHER_BATCH_FAIL' WHERE id = ?").run(b3Task.id);
    const scopedRetry = staging.retryTasks({ batchId: b2.batch.id, taskIds: [b2CleanFail.id, b3Task.id] });
    expect(scopedRetry.retriedTaskIds).toEqual([b2CleanFail.id]);
    expect(
      (db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(b3Task.id) as { status: string }).status
    ).toBe('failed');

    // --- 6. P2: parseIsoTimestampMs & isClaimLeaseExpired handle lowercase z, compact +0800, SQLite space format, and fail closed ---
    const nowMs = Date.parse('2026-12-12T10:30:00.000Z');
    expect(parseIsoTimestampMs('2026-12-12T10:00:00.000z')).toBe(Date.parse('2026-12-12T10:00:00.000Z'));
    expect(parseIsoTimestampMs('2026-12-12T18:00:00+0800')).toBe(Date.parse('2026-12-12T10:00:00.000Z'));
    expect(parseIsoTimestampMs('2026-12-12 10:00:00')).toBe(Date.parse('2026-12-12T10:00:00.000Z'));
    expect(parseIsoTimestampMs(null)).toBeNull();
    expect(parseIsoTimestampMs('')).toBeNull();
    expect(parseIsoTimestampMs('garbage')).toBeNull();
    expect(isClaimLeaseExpired('2026-12-12T18:00:00+0800', nowMs)).toBe(true);
    expect(isClaimLeaseExpired('2026-12-12T18:25:00+0800', nowMs)).toBe(false);
    expect(isClaimLeaseExpired(null, nowMs)).toBe(false);
    expect(isClaimLeaseExpired('garbage', nowMs)).toBe(false);

    // --- 7. P2: createOrAppendBatch transitions a 'downloaded' batch to 'staging' when appending new pending entries ---
    const c4 = seedCreatorWithEntries('SynthDownloadedAppend', 3504, [931, 932]);
    const b4 = staging.createOrAppendBatch({ entryIds: [c4.entryIds[0]!] });
    const b4FirstTask = db.prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ?').get(b4.batch.id) as { id: number };
    db.prepare("UPDATE upstream_staging_tasks SET status = 'downloaded' WHERE id = ?").run(b4FirstTask.id);
    db.prepare("UPDATE upstream_staging_batches SET status = 'downloaded' WHERE id = ?").run(b4.batch.id);
    expect(staging.getBatch(b4.batch.id)?.status).toBe('downloaded');

    const appended = staging.createOrAppendBatch({ batchId: b4.batch.id, entryIds: [c4.entryIds[1]!] });
    expect(appended.createdCount).toBe(1);
    expect(appended.batch.status).toBe('staging');
  });

  it('[PR50-P1-1] rejects cancelling a claimed task with unresolved save intent unless transferNotAttempted is attested', async () => {
    const c = seedCreatorWithEntries('SynthCancelIntentGuard', 3510, [941, 942]);
    const db = databaseManager.connection;
    const staging = new UpstreamStagingService(db);
    const created = staging.createOrAppendBatch({ entryIds: c.entryIds });

    const claimed = staging.claimForBridge({ workerId: 'worker-cancel-guard' });
    expect(claimed).not.toBeNull();
    expect(claimed!.items).toHaveLength(2);
    const [t1, t2] = claimed!.items as [(typeof claimed.items)[number], (typeof claimed.items)[number]];

    const intent = staging.recordSaveIntent(created.batch.id, {
      workerId: 'worker-cancel-guard',
      taskIds: [t1.taskId, t2.taskId]
    });

    // Direct status='cancelled' without transferNotAttempted MUST fail closed with 409 UNRESOLVED_SAVE_INTENT!
    expect(() =>
      staging.batchUpdateTaskStatus({
        workerId: 'worker-cancel-guard',
        updates: [{ taskId: t1.taskId, status: 'cancelled', expectedAttempt: 1 }]
      })
    ).toThrow(/UNRESOLVED_SAVE_INTENT|已登记云端转存意图/);

    // Verify task #1 remained claimed with intact intent evidence!
    expect(
      db.prepare('SELECT status, claimed_by, intent_token FROM upstream_staging_tasks WHERE id = ?').get(t1.taskId)
    ).toEqual({ status: 'claimed', claimed_by: 'worker-cancel-guard', intent_token: intent.intentToken });

    // Explicit transferNotAttempted: true succeeds and clears intent evidence cleanly!
    const cancelledRes = staging.batchUpdateTaskStatus({
      workerId: 'worker-cancel-guard',
      updates: [{ taskId: t2.taskId, status: 'cancelled', transferNotAttempted: true, expectedAttempt: 1 }]
    });
    expect(cancelledRes.updatedCount).toBe(1);
    expect(
      db.prepare('SELECT status, claimed_by, intent_token, intent_at FROM upstream_staging_tasks WHERE id = ?').get(t2.taskId)
    ).toEqual({ status: 'cancelled', claimed_by: null, intent_token: null, intent_at: null });
  });

  it('[PR50-P2-4] orders unresolved save intents first in attentionTasks before 50-item truncation', () => {
    const orders = Array.from({ length: 55 }, (_, i) => i + 1);
    const c = seedCreatorWithEntries('SynthAttentionOrder', 3511, orders);
    const db = databaseManager.connection;
    const staging = new UpstreamStagingService(db);
    const created = staging.createOrAppendBatch({ entryIds: c.entryIds });

    const rows = db
      .prepare('SELECT id, source_order FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY source_order ASC')
      .all(created.batch.id) as Array<{ id: number; source_order: number }>;
    // Mark first 53 as newer failed (no intent), last 2 as older claimed/failed WITH unresolved save intent!
    const newerTs = '2026-12-13T12:00:00.000Z';
    const olderTs = '2026-12-13T08:00:00.000Z';
    for (let i = 0; i < 53; i += 1) {
      db.prepare("UPDATE upstream_staging_tasks SET status = 'failed', last_error = 'NET_ERR', updated_at = ? WHERE id = ?").run(
        newerTs,
        rows[i]!.id
      );
    }
    const intentClaimedId = rows[53]!.id;
    const intentFailedId = rows[54]!.id;
    db.prepare(
      "UPDATE upstream_staging_tasks SET status = 'claimed', claimed_by = 'w1', claimed_at = ?, intent_token = 'tok-1', intent_at = ?, updated_at = ? WHERE id = ?"
    ).run(olderTs, olderTs, olderTs, intentClaimedId);
    db.prepare(
      "UPDATE upstream_staging_tasks SET status = 'failed', claimed_by = 'w1', claimed_at = ?, intent_token = 'tok-2', intent_at = ?, last_error = 'TIMEOUT', updated_at = ? WHERE id = ?"
    ).run(olderTs, olderTs, olderTs, intentFailedId);

    const batch = staging.getBatch(created.batch.id)!;
    expect(batch.attentionTasks).toHaveLength(50);
    // Both unresolved-intent tasks MUST appear first (never dropped by the 50-row truncation)!
    const firstTwoIds = batch.attentionTasks!.slice(0, 2).map((t) => t.taskId).sort((a, b) => a - b);
    expect(firstTwoIds).toEqual([intentClaimedId, intentFailedId].sort((a, b) => a - b));
    expect(batch.attentionTasks![0]!.hasUnresolvedSaveIntent).toBe(true);
    expect(batch.attentionTasks![1]!.hasUnresolvedSaveIntent).toBe(true);
  });
});
