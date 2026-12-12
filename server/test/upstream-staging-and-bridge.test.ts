import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestTestApp } from './http-test-utils.js';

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
    ({ UpstreamStagingService, parseSourcePrefixedCreatorDir, assertCleanBaiduShareUrl } = await import(
      '../src/services/upstream/upstream-staging-service.js'
    ));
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
      DELETE FROM archive_catalog_creators;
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
    const cancelledWithUnpacked = staging.cancelBatch(b1.batch.id);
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
    const cancelledWithIngested = staging.cancelBatch(b2.batch.id);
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

    const cancelRes = staging.cancelTasks({ taskIds: [tFailed!.id, tPending!.id] });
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

  it('Round 3 P1-1: protects claimed group lease & save intent against single-task cancel while keeping failed/pending cancellable', async () => {
    const c1 = seedCreatorWithEntries('SynthClaimGuard', 3201, [201, 202, 203]);
    const staging = new UpstreamStagingService(databaseManager.connection);
    const created = staging.createOrAppendBatch({ entryIds: c1.entryIds });

    const headers = {
      Origin: EXTENSION_ORIGIN,
      'x-cosgallery-bridge-token': bridgeToken,
      'content-type': 'application/json'
    };

    // Claim group of 2 tasks (201, 202), leaving 203 pending
    const claimRes = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/claim',
      headers,
      { workerId: 'worker-lease-guard', limit: 2 }
    );
    expect(claimRes.status).toBe(200);
    const claimedItems = claimRes.body.claim.items as Array<{ taskId: number; attemptCount: number }>;
    expect(claimedItems).toHaveLength(2);
    const [taskA, taskB] = claimedItems as [{ taskId: number; attemptCount: number }, { taskId: number; attemptCount: number }];
    const pendingTask = databaseManager.connection
      .prepare("SELECT id FROM upstream_staging_tasks WHERE batch_id = ? AND status = 'pending'")
      .get(created.batch.id) as { id: number };

    // 1. Before registerIntent: cancelling claimed taskA MUST be rejected with 409 TASK_NOT_CANCELLABLE
    expect(() => staging.cancelTasks({ taskIds: [taskA.taskId] })).toThrowError(
      expect.objectContaining({ status: 409, code: 'TASK_NOT_CANCELLABLE' })
    );

    // 2. Register group save intent for [taskA, taskB] -> succeeds cleanly (no LEASE_MISMATCH)
    const intentRes = await requestTestApp(
      app,
      'POST',
      `/api/archive-bridge/upstream-staging/batches/${created.batch.id}/intent`,
      headers,
      {
        workerId: 'worker-lease-guard',
        taskIds: [taskA.taskId, taskB.taskId],
        expectedAttempts: {
          [String(taskA.taskId)]: taskA.attemptCount,
          [String(taskB.taskId)]: taskB.attemptCount
        }
      }
    );
    expect(intentRes.status).toBe(200);
    expect(intentRes.body.updatedCount).toBe(2);

    // 3. After registerIntent (external save awaiting final report): cancelling claimed taskA is STILL rejected 409
    expect(() => staging.cancelTasks({ taskIds: [taskA.taskId] })).toThrowError(
      expect.objectContaining({ status: 409, code: 'TASK_NOT_CANCELLABLE' })
    );

    // 4. Final group batch-status report succeeds cleanly (A -> staged, B -> failed)
    const reportRes = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      headers,
      {
        workerId: 'worker-lease-guard',
        updates: [
          { taskId: taskA.taskId, status: 'staged', expectedAttempt: taskA.attemptCount },
          { taskId: taskB.taskId, status: 'failed', error: 'REMOTE_FILE_NOT_FOUND: 202', expectedAttempt: taskB.attemptCount }
        ]
      }
    );
    expect(reportRes.status).toBe(200);
    expect(reportRes.body.updatedCount).toBe(2);

    // 5. After plugin report completes: failed taskB & pending taskC CAN be cancelled individually
    const cancelFailed = staging.cancelTasks({ taskIds: [taskB.taskId] });
    expect(cancelFailed.cancelledCount).toBe(1);
    const cancelPending = staging.cancelTasks({ taskIds: [pendingTask.id] });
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
    expect(staging.cancelTasks({ taskIds: [failTask.id] }).cancelledCount).toBe(1);
    const requeued = staging.createOrAppendBatch({ entryIds: [eForFailTest] });
    expect(requeued.createdCount).toBe(1);
  });
});
