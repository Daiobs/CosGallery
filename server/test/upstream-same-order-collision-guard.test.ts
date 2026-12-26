import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestTestApp } from './http-test-utils.js';

const VALID_7Z_HEADER = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00]);

async function createSyntheticJpeg(filePath: string, background: string, width = 32, height = 48): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await sharp({ create: { width, height, channels: 3, background } })
    .jpeg()
    .toFile(filePath);
}

describe.sequential('§4.3: same-order dual-work remote filename collision guard (staging create/append, legacy inbox scan/unpack & §9 row 3)', () => {
  let root = '';
  let galleryRoot = '';
  let waitingRootA = '';
  let waitingRootB = '';
  let unpackInboxRoot = '';
  let processingRoot = '';
  let legacyInboxRoot = '';
  let privateRoot = '';

  let manager: typeof import('../src/db/database.js')['databaseManager'];
  let ManagedCreatorService: typeof import('../src/services/managed-creator-service.js')['ManagedCreatorService'];
  let LocalAdmissionWebService: typeof import('../src/services/local-admission-web-service.js')['LocalAdmissionWebService'];
  let LocalFolderAdmissionService: typeof import('../src/services/local-folder-admission-service.js')['LocalFolderAdmissionService'];
  let UpstreamRadarService: typeof import('../src/services/upstream/upstream-radar-service.js')['UpstreamRadarService'];
  let UpstreamStagingService: typeof import('../src/services/upstream/upstream-staging-service.js')['UpstreamStagingService'];
  let deriveExpectedRemoteFilename: typeof import('../src/services/upstream/upstream-staging-service.js')['deriveExpectedRemoteFilename'];
  let buildStagingBatchFilenameKey: typeof import('../src/services/upstream/upstream-staging-service.js')['buildStagingBatchFilenameKey'];
  let SafeArchiveUnpacker: typeof import('../src/services/upstream/safe-archive-unpacker.js')['SafeArchiveUnpacker'];
  let UpstreamPasswordVault: typeof import('../src/services/upstream/upstream-password-vault.js')['UpstreamPasswordVault'];
  let createUpstreamRadarRouter: typeof import('../src/routes/upstream-radar-routes.js')['createUpstreamRadarRouter'];
  let parseEcyttCollectionHtml: typeof import('../src/services/upstream/ecytt-parser.js')['parseEcyttCollectionHtml'];

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-same-order-guard-'));
    galleryRoot = path.join(root, 'gallery');
    waitingRootA = path.join(root, 'waiting-a');
    waitingRootB = path.join(root, 'waiting-b');
    unpackInboxRoot = path.join(root, 'unpack-raw');
    processingRoot = path.join(root, 'processing');
    legacyInboxRoot = path.join(root, 'legacy-inbox');
    privateRoot = path.join(root, 'private');

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    vi.stubEnv('PUBLIC_DEMO_MODE', '1');
    for (const [key, dir] of Object.entries({
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: galleryRoot,
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbs'),
      PREVIEWS_DIR: path.join(root, 'previews')
    })) {
      vi.stubEnv(key, dir);
      await fs.mkdir(dir, { recursive: true });
    }
    for (const dir of [waitingRootA, waitingRootB, unpackInboxRoot, processingRoot, legacyInboxRoot, privateRoot]) {
      await fs.mkdir(dir, { recursive: true });
    }
    vi.resetModules();

    ({ databaseManager: manager } = await import('../src/db/database.js'));
    ({ ManagedCreatorService } = await import('../src/services/managed-creator-service.js'));
    ({ LocalAdmissionWebService } = await import('../src/services/local-admission-web-service.js'));
    ({ LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js'));
    ({ UpstreamRadarService } = await import('../src/services/upstream/upstream-radar-service.js'));
    ({
      UpstreamStagingService,
      deriveExpectedRemoteFilename,
      buildStagingBatchFilenameKey
    } = await import('../src/services/upstream/upstream-staging-service.js'));
    ({ SafeArchiveUnpacker } = await import('../src/services/upstream/safe-archive-unpacker.js'));
    ({ UpstreamPasswordVault } = await import('../src/services/upstream/upstream-password-vault.js'));
    ({ createUpstreamRadarRouter } = await import('../src/routes/upstream-radar-routes.js'));
    ({ parseEcyttCollectionHtml } = await import('../src/services/upstream/ecytt-parser.js'));
  }, 30_000);

  afterAll(async () => {
    manager.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    for (const dir of [unpackInboxRoot, processingRoot, waitingRootA, waitingRootB, galleryRoot]) {
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true });
    }
    const db = manager.connection;
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec(`
        DELETE FROM local_admission_web_requests;
        DELETE FROM local_admission_web_items;
        DELETE FROM local_admission_web_batches;
        DELETE FROM archive_local_admission_items;
        DELETE FROM archive_local_admission_plans;
        DELETE FROM upstream_unpack_jobs;
        DELETE FROM upstream_staging_tasks;
        DELETE FROM upstream_staging_batches;
        DELETE FROM upstream_collection_deliveries;
        DELETE FROM upstream_catalog_entries;
        DELETE FROM upstream_subscriptions;
        DELETE FROM archive_catalog_local_fulfillments;
        DELETE FROM archive_catalog_source_bindings;
        DELETE FROM archive_catalog_work_decisions;
        DELETE FROM archive_catalog_work_sort_confirmations;
        DELETE FROM archive_catalog_source_works;
        DELETE FROM archive_catalog_deliveries;
        DELETE FROM archive_catalog_collections;
        DELETE FROM archive_catalog_creator_sources;
        DELETE FROM archive_catalog_creator_aliases;
        DELETE FROM archive_catalog_creator_gallery_labels;
        DELETE FROM resource_catalog_rows;
        DELETE FROM archive_catalog_local_works;
        DELETE FROM post_items;
        DELETE FROM posts;
        DELETE FROM archive_catalog_works;
        UPDATE archive_catalog_creators SET preferred_local_creator_folder_id = NULL;
        DELETE FROM archive_catalog_local_creator_folders;
        DELETE FROM archive_catalog_creators;
        DELETE FROM creator_rating_sources;
        DELETE FROM folder_scan_state;
        UPDATE folders SET avatar_image_id = NULL, story_owner_folder_id = NULL, carousel_owner_folder_id = NULL;
        DELETE FROM images;
        DELETE FROM folders;
        DELETE FROM scan_runs;
        DELETE FROM app_settings WHERE key LIKE 'upstream_unpack.provenance.v1:%';
      `);
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO app_settings (key, value) VALUES ('local-admission.waiting-root.v1', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).run(waitingRootA);
    db.prepare(
      "INSERT INTO app_settings (key, value) VALUES ('upstream_unpack.settings.v1', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).run(JSON.stringify({ unpackInboxRoot, fileStableSeconds: 0 }));
    for (const src of ['ecytt', 'costuan']) {
      db.prepare(
        `INSERT OR IGNORE INTO upstream_sources (
           source, adapter_kind, display_name, enabled, mirror_domains_json, active_domain,
           category_slugs_json, excluded_category_ids_json, created_at, updated_at
         ) VALUES (?, 'wordpress-zibll', ?, 1, '["upstream-wp.example"]', 'upstream-wp.example', '[]', '[]', ?, ?)`
      ).run(src, `Synth ${src}`, now, now);
    }
  });

  function seedCreator(name: string): number {
    return new ManagedCreatorService(manager.connection, galleryRoot).create({
      name,
      rating: 'R15',
      preference: 'liked'
    }).id;
  }

  function seedSubscriptionWithEntries(options: {
    creatorId: number;
    source: 'ecytt' | 'costuan';
    wpPostId: number;
    entries: Array<{
      entryKey: string;
      sourceOrder: number | null;
      sourceOrderLabel?: string | null;
      cleanTitle: string;
      orderCollision?: boolean;
    }>;
  }): { subscriptionId: number; entryIds: number[] } {
    const db = manager.connection;
    const now = new Date().toISOString();
    const subRes = db
      .prepare(
        `INSERT INTO upstream_subscriptions (
           source, creator_id, source_collection_id, wp_post_id, collection_title, is_active, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(
        options.source,
        options.creatorId,
        `post:${options.wpPostId}`,
        options.wpPostId,
        `Synth Collection ${options.wpPostId}`,
        now,
        now
      );
    const subscriptionId = Number(subRes.lastInsertRowid);

    const insertEntry = db.prepare(
      `INSERT INTO upstream_catalog_entries (
         subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title,
         media_summary, declared_images, declared_bytes, order_collision, is_active, first_seen_at, last_seen_at, content_hash
       ) VALUES (?, ?, ?, ?, ?, ?, ?, '10P 100MB', 10, 104857600, ?, 1, ?, ?, ?)`
    );
    const entryIds: number[] = [];
    for (const [idx, entry] of options.entries.entries()) {
      const label =
        entry.sourceOrderLabel !== undefined
          ? entry.sourceOrderLabel
          : entry.sourceOrder !== null
            ? `NO.${String(entry.sourceOrder).padStart(3, '0')}`
            : null;
      const rawTitle = label ? `${label} ${entry.cleanTitle}` : entry.cleanTitle;
      const res = insertEntry.run(
        subscriptionId,
        options.source,
        entry.entryKey,
        entry.sourceOrder,
        label,
        rawTitle,
        entry.cleanTitle,
        entry.orderCollision ? 1 : 0,
        now,
        now,
        `hash-${options.wpPostId}-${idx}-${entry.entryKey}`
      );
      entryIds.push(Number(res.lastInsertRowid));
    }
    return { subscriptionId, entryIds };
  }

  function makeUnpacker(options: {
    waitingRoot?: string;
    workDirByArchiveName?: Record<string, { workDirName: string; imageColor: string }>;
  } = {}) {
    const map = options.workDirByArchiveName ?? {};
    return new SafeArchiveUnpacker({
      db: manager.connection,
      galleryRoot,
      inboxRoot: legacyInboxRoot,
      processingRoot,
      waitingRoot: options.waitingRoot ?? waitingRootA,
      passwordVault: new UpstreamPasswordVault(manager.connection, privateRoot),
      diskGuard: { assertSufficientSpace: async () => undefined },
      sleepFn: async () => undefined,
      skipMultiVolumeTopologyCheck: true,
      sevenZipRunner: async (_req, args) => {
        const archiveArg = args[args.length - 1] ?? '';
        const base = path.basename(archiveArg);
        const cfg = map[base] ?? { workDirName: `NO.${base} Unpacked`, imageColor: '#2266aa' };
        if (args[0] === 'l') {
          return { code: 0, stdout: `----------\nPath = ${cfg.workDirName}/photo-001.jpg\nSize = 2048\n`, stderr: '' };
        }
        if (args[0] === 'x') {
          const outArg = args.find((a) => a.startsWith('-o')) ?? '';
          const outDir = outArg.slice(2);
          const workDir = path.join(outDir, cfg.workDirName);
          await createSyntheticJpeg(path.join(workDir, 'photo-001.jpg'), cfg.imageColor);
          return { code: 0, stdout: 'Everything is Ok', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });
  }

  it('Create collision: blocks both colliding NO.263 entries while allowing normal NO.264 to proceed, and fails 400 with 0 empty batches when ALL entries collide', () => {
    const creatorId = seedCreator('SynthDualOrderA');
    const { subscriptionId, entryIds } = seedSubscriptionWithEntries({
      creatorId,
      source: 'ecytt',
      wpPostId: 8001,
      entries: [
        { entryKey: 'ord:263#c:11111111', sourceOrder: 263, cleanTitle: '黑丝旗袍', orderCollision: true },
        { entryKey: 'ord:263#c:22222222', sourceOrder: 263, cleanTitle: '白丝女仆', orderCollision: true },
        { entryKey: 'ord:264', sourceOrder: 264, cleanTitle: '樱花和服' }
      ]
    });
    const [entry263A, entry263B, entry264] = entryIds as [number, number, number];
    const staging = new UpstreamStagingService(manager.connection, galleryRoot);

    // 1. All-colliding submission on brand-new batch -> 400 AMBIGUOUS_REMOTE_FILENAME_COLLISION, 0 empty batches created!
    expect(() =>
      staging.createOrAppendBatch({
        entryIds: [entry263A, entry263B]
      })
    ).toThrowError(/263/);
    try {
      staging.createOrAppendBatch({ entryIds: [entry263A, entry263B] });
    } catch (err) {
      expect(err).toMatchObject({ status: 400, code: 'AMBIGUOUS_REMOTE_FILENAME_COLLISION' });
    }
    expect(staging.listBatches()).toHaveLength(0);
    expect(
      (manager.connection.prepare('SELECT COUNT(*) AS cnt FROM upstream_staging_tasks').get() as { cnt: number }).cnt
    ).toBe(0);

    // 2. Mixed submission [NO.263 #1, NO.263 #2, NO.264] -> BOTH NO.263 blocked, NO.264 succeeds!
    const created = staging.createOrAppendBatch({
      entryIds: [entry263A, entry263B, entry264]
    });
    expect(created.createdCount).toBe(1);
    expect(created.skippedAmbiguousTargetCount).toBe(2);
    expect(created.skippedAmbiguousTargets).toHaveLength(2);
    expect(created.skippedAmbiguousTargets.map((t) => t.entryId).sort((a, b) => a - b)).toEqual(
      [entry263A, entry263B].sort((a, b) => a - b)
    );
    for (const skipped of created.skippedAmbiguousTargets) {
      expect(skipped.expectedRemoteFilename).toBe('263');
      expect(skipped.reason).toBe('duplicate_in_request');
      expect(skipped.conflictingEntryIds).toHaveLength(1);
    }

    const insertedTasks = manager.connection
      .prepare('SELECT entry_id, expected_remote_filename FROM upstream_staging_tasks WHERE batch_id = ?')
      .all(created.batch.id) as Array<{ entry_id: number; expected_remote_filename: string }>;
    expect(insertedTasks).toEqual([{ entry_id: entry264, expected_remote_filename: '264' }]);

    // 3. Whole-creator subscriptionIds submission ALSO blocks both remaining NO.263 entries cleanly without creating an empty batch!
    expect(() =>
      staging.createOrAppendBatch({
        subscriptionIds: [subscriptionId]
      })
    ).toThrowError(/263/);
    expect(staging.listBatches()).toHaveLength(1);

    // 4. Costuan .7z naming profile & case-insensitive normalization produce identical canonical batch filename keys
    expect(deriveExpectedRemoteFilename('costuan', 263, 'ord:263#c:aaaaaaaa')).toBe('263.7z');
    expect(deriveExpectedRemoteFilename('costuan', 263, 'ord:263#c:bbbbbbbb')).toBe('263.7z');
    expect(buildStagingBatchFilenameKey('b-1', 'costuan', creatorId, '263.7Z')).toBe(
      buildStagingBatchFilenameKey('b-1', 'costuan', creatorId, ' 263.7z ')
    );
    expect(buildStagingBatchFilenameKey('b-1', 'ecytt', creatorId, '263')).not.toBe(
      buildStagingBatchFilenameKey('b-1', 'costuan', creatorId, '263.7z')
    );
  });

  it('Append collision: blocks NO.263 (#2) when Batch A already has NO.263 (#1), allows NO.265 to append cleanly, and keeps NO.263 (#1) intact', () => {
    const creatorId = seedCreator('SynthDualAppend');
    const { entryIds } = seedSubscriptionWithEntries({
      creatorId,
      source: 'ecytt',
      wpPostId: 8010,
      entries: [
        { entryKey: 'ord:263#c:11111111', sourceOrder: 263, cleanTitle: '黑丝旗袍', orderCollision: true },
        { entryKey: 'ord:263#c:22222222', sourceOrder: 263, cleanTitle: '白丝女仆', orderCollision: true },
        { entryKey: 'ord:265', sourceOrder: 265, cleanTitle: '夏日泳装' }
      ]
    });
    const [entry263A, entry263B, entry265] = entryIds as [number, number, number];
    const staging = new UpstreamStagingService(manager.connection, galleryRoot);

    const batchA = staging.createOrAppendBatch({
      batchId: '2026-12-12-append-a',
      entryIds: [entry263A]
    });
    expect(batchA.createdCount).toBe(1);
    expect(batchA.skippedAmbiguousTargetCount).toBe(0);

    const task263A = manager.connection
      .prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ? AND entry_id = ?')
      .get(batchA.batch.id, entry263A) as { id: number };

    // Append mixed [NO.263 #2, NO.265] -> NO.263 #2 blocked, NO.265 appended cleanly!
    const appended = staging.createOrAppendBatch({
      batchId: batchA.batch.id,
      entryIds: [entry263B, entry265]
    });
    expect(appended.createdCount).toBe(1);
    expect(appended.skippedAmbiguousTargetCount).toBe(1);
    expect(appended.skippedAmbiguousTargets).toEqual([
      expect.objectContaining({
        entryId: entry263B,
        creatorId,
        source: 'ecytt',
        expectedRemoteFilename: '263',
        reason: 'conflicts_with_existing_batch_task',
        conflictingTaskIds: [Number(task263A.id)],
        conflictingEntryIds: [entry263A]
      })
    ]);

    const batchTasks = manager.connection
      .prepare('SELECT entry_id, expected_remote_filename FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY id ASC')
      .all(batchA.batch.id) as Array<{ entry_id: number; expected_remote_filename: string }>;
    expect(batchTasks).toEqual([
      { entry_id: entry263A, expected_remote_filename: '263' },
      { entry_id: entry265, expected_remote_filename: '265' }
    ]);

    // Appending ONLY colliding NO.263 (#2) to Batch A throws 400 AMBIGUOUS_REMOTE_FILENAME_COLLISION without mutating Batch A
    try {
      staging.createOrAppendBatch({
        batchId: batchA.batch.id,
        entryIds: [entry263B]
      });
      expect.unreachable('should have thrown when only colliding entry appended');
    } catch (err) {
      expect(err).toMatchObject({ status: 400, code: 'AMBIGUOUS_REMOTE_FILENAME_COLLISION' });
    }
    const batchTasksAfter = manager.connection
      .prepare('SELECT entry_id FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY id ASC')
      .all(batchA.batch.id) as Array<{ entry_id: number }>;
    expect(batchTasksAfter.map((r) => Number(r.entry_id))).toEqual([entry263A, entry265]);
  });

  it('Separate-batch resolution & non-colliding peer scopes: NO.263 (#1) in Batch A and NO.263 (#2) in Batch B both succeed and scan unambiguously', async () => {
    const creatorA = seedCreator('SynthSepCreatorA');
    const creatorB = seedCreator('SynthSepCreatorB');
    const { entryIds: aEcytt } = seedSubscriptionWithEntries({
      creatorId: creatorA,
      source: 'ecytt',
      wpPostId: 8020,
      entries: [
        { entryKey: 'ord:263#c:11111111', sourceOrder: 263, cleanTitle: '黑丝旗袍', orderCollision: true },
        { entryKey: 'ord:263#c:22222222', sourceOrder: 263, cleanTitle: '白丝女仆', orderCollision: true }
      ]
    });
    const { entryIds: bEcytt } = seedSubscriptionWithEntries({
      creatorId: creatorB,
      source: 'ecytt',
      wpPostId: 8021,
      entries: [{ entryKey: 'ord:263', sourceOrder: 263, cleanTitle: '同行不同博主263' }]
    });
    const { entryIds: aCostuan } = seedSubscriptionWithEntries({
      creatorId: creatorA,
      source: 'costuan',
      wpPostId: 8022,
      entries: [{ entryKey: 'ord:263', sourceOrder: 263, cleanTitle: '同博主不同来源263' }]
    });
    const [entry263A, entry263B] = aEcytt as [number, number];
    const staging = new UpstreamStagingService(manager.connection, galleryRoot);

    // Batch A contains CreatorA ecytt NO.263(#1) + CreatorB ecytt NO.263 -> ZERO false blocking!
    const batchA = staging.createOrAppendBatch({
      batchId: '2026-12-12-sep-a',
      entryIds: [entry263A, bEcytt[0]!]
    });
    expect(batchA.createdCount).toBe(2);
    expect(batchA.skippedAmbiguousTargetCount).toBe(0);

    // Same creator under a DIFFERENT source (costuan vs ecytt) in the same batch ALSO has a distinct key and scans independently!
    const now = new Date().toISOString();
    const costuanTaskId = Number(
      manager.connection
        .prepare(
          `INSERT INTO upstream_staging_tasks (
             batch_id, subscription_id, entry_id, creator_id, source, source_collection_id,
             source_order, expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'costuan', 'post:8022', 263, '263.7z', ?, 'staged', ?, ?)`
        )
        .run(
          batchA.batch.id,
          (manager.connection.prepare('SELECT subscription_id FROM upstream_catalog_entries WHERE id = ?').get(aCostuan[0]!) as { subscription_id: number }).subscription_id,
          aCostuan[0]!,
          creatorA,
          `${batchA.batch.id}/costuan__SynthSepCreatorA`,
          now,
          now
        ).lastInsertRowid
    );

    // Batch B contains CreatorA ecytt NO.263(#2) -> distinct cloud/inbox directory -> succeeds cleanly!
    const batchB = staging.createOrAppendBatch({
      batchId: '2026-12-12-sep-b',
      entryIds: [entry263B]
    });
    expect(batchB.createdCount).toBe(1);
    expect(batchB.skippedAmbiguousTargetCount).toBe(0);

    manager.connection.prepare("UPDATE upstream_staging_tasks SET status = 'staged'").run();
    manager.connection.prepare("UPDATE upstream_staging_batches SET status = 'staged'").run();

    const archiveA = path.join(unpackInboxRoot, batchA.batch.id, 'ecytt__SynthSepCreatorA', '263');
    const archiveACostuan = path.join(unpackInboxRoot, batchA.batch.id, 'costuan__SynthSepCreatorA', '263.7z');
    const archiveB = path.join(unpackInboxRoot, batchB.batch.id, 'ecytt__SynthSepCreatorA', '263');
    await fs.mkdir(path.dirname(archiveA), { recursive: true });
    await fs.mkdir(path.dirname(archiveACostuan), { recursive: true });
    await fs.mkdir(path.dirname(archiveB), { recursive: true });
    await fs.writeFile(archiveA, Buffer.concat([VALID_7Z_HEADER, Buffer.from('batch-a-263')]));
    await fs.writeFile(archiveACostuan, Buffer.concat([VALID_7Z_HEADER, Buffer.from('batch-a-costuan-263')]));
    await fs.writeFile(archiveB, Buffer.concat([VALID_7Z_HEADER, Buffer.from('batch-b-263')]));

    const unpacker = makeUnpacker();
    const scan = await unpacker.scanInbox();
    expect(scan.manualItems).toHaveLength(0);
    expect(scan.stagingItems).toHaveLength(3);
    const byKey = new Map(scan.stagingItems.map((i) => [`${i.batchId}:${i.source}:${i.archiveName}`, i]));
    expect(byKey.get(`${batchA.batch.id}:ecytt:263`)?.entryId).toBe(entry263A);
    expect(byKey.get(`${batchA.batch.id}:costuan:263.7z`)?.stagingTaskId).toBe(costuanTaskId);
    expect(byKey.get(`${batchB.batch.id}:ecytt:263`)?.entryId).toBe(entry263B);
  });

  it('Cancelled task non-collision: cancelling NO.263 (#1) frees Batch A so NO.263 (#2) appends, scans, and unpacks cleanly', async () => {
    const creatorId = seedCreator('SynthCancelFree');
    const { entryIds } = seedSubscriptionWithEntries({
      creatorId,
      source: 'ecytt',
      wpPostId: 8030,
      entries: [
        { entryKey: 'ord:263#c:11111111', sourceOrder: 263, cleanTitle: '黑丝旗袍', orderCollision: true },
        { entryKey: 'ord:263#c:22222222', sourceOrder: 263, cleanTitle: '白丝女仆', orderCollision: true }
      ]
    });
    const [entry263A, entry263B] = entryIds as [number, number];
    const staging = new UpstreamStagingService(manager.connection, galleryRoot);

    const batchA = staging.createOrAppendBatch({
      batchId: '2026-12-12-cancel-free',
      entryIds: [entry263A]
    });
    const taskA = batchA.batch.attentionTasks!.find(task => task.entryId === entry263A)!;
    staging.cancelTasks({
      taskIds: [taskA.taskId],
      expectedTasks: { [taskA.taskId]: { status: 'pending', attemptCount: 0, intentAt: null, updatedAt: taskA.updatedAt } }
    });

    // Batch status became 'cancelled' because it was the only task; test non-cancelled batch with sibling task so batch remains open
    const { entryIds: extra } = seedSubscriptionWithEntries({
      creatorId: seedCreator('SynthCancelFree2'),
      source: 'ecytt',
      wpPostId: 8031,
      entries: [
        { entryKey: 'ord:263#c:11111111', sourceOrder: 263, cleanTitle: '黑丝旗袍', orderCollision: true },
        { entryKey: 'ord:263#c:22222222', sourceOrder: 263, cleanTitle: '白丝女仆', orderCollision: true },
        { entryKey: 'ord:264', sourceOrder: 264, cleanTitle: '保留同批任务' }
      ]
    });
    const [e263A, e263B, e264] = extra as [number, number, number];
    const openBatch = staging.createOrAppendBatch({
      batchId: '2026-12-12-cancel-open',
      entryIds: [e263A, e264]
    });
    const t263A = openBatch.batch.attentionTasks!.find(task => task.entryId === e263A)!;
    staging.cancelTasks({
      taskIds: [t263A.taskId],
      expectedTasks: { [t263A.taskId]: { status: 'pending', attemptCount: 0, intentAt: null, updatedAt: t263A.updatedAt } }
    });

    // Now appending NO.263 (#2) to openBatch succeeds cleanly!
    const appended = staging.createOrAppendBatch({
      batchId: openBatch.batch.id,
      entryIds: [e263B]
    });
    expect(appended.createdCount).toBe(1);
    expect(appended.skippedAmbiguousTargetCount).toBe(0);

    const t263B = manager.connection
      .prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ? AND entry_id = ?')
      .get(openBatch.batch.id, e263B) as { id: number };
    manager.connection.prepare("UPDATE upstream_staging_tasks SET status = 'staged' WHERE id = ?").run(t263B.id);
    manager.connection.prepare("UPDATE upstream_staging_batches SET status = 'staged' WHERE id = ?").run(openBatch.batch.id);

    const archive263 = path.join(unpackInboxRoot, openBatch.batch.id, 'ecytt__SynthCancelFree2', '263');
    await fs.mkdir(path.dirname(archive263), { recursive: true });
    await fs.writeFile(archive263, Buffer.concat([VALID_7Z_HEADER, Buffer.from('after-cancel-263')]));

    const unpacker = makeUnpacker({
      workDirByArchiveName: { '263': { workDirName: 'NO.263 白丝女仆', imageColor: '#4488cc' } }
    });
    const scan = await unpacker.scanInbox();
    expect(scan.manualItems).toHaveLength(0);
    expect(scan.stagingItems).toHaveLength(1);
    expect(scan.stagingItems[0]!.stagingTaskId).toBe(Number(t263B.id));
    expect(scan.stagingItems[0]!.entryId).toBe(e263B);

    const job = await unpacker.unpackItem({
      mode: 'staging',
      stagingTaskId: Number(t263B.id),
      archivePath: archive263
    });
    expect(job.status).toBe('unpacked');
    expect(job.entryId).toBe(e263B);
  });

  it('Legacy DB 2-task collision: scanInbox flags 263 as ambiguous with BOTH task IDs (never auto-binds max ID), unpackItem rejects 409 AMBIGUOUS_STAGING_TARGET, while 264 proceeds cleanly', async () => {
    const creatorName = 'SynthLegacyCollision';
    const creatorId = seedCreator(creatorName);
    const { subscriptionId, entryIds } = seedSubscriptionWithEntries({
      creatorId,
      source: 'ecytt',
      wpPostId: 8040,
      entries: [
        { entryKey: 'ord:263#c:11111111', sourceOrder: 263, cleanTitle: '黑丝旗袍', orderCollision: true },
        { entryKey: 'ord:263#c:22222222', sourceOrder: 263, cleanTitle: '白丝女仆', orderCollision: true },
        { entryKey: 'ord:264', sourceOrder: 264, cleanTitle: '正常无冲突264' }
      ]
    });
    const [entry263A, entry263B, entry264] = entryIds as [number, number, number];
    const now = new Date().toISOString();
    const batchId = '2026-12-12-legacy-dup';
    const relDir = `${batchId}/ecytt__${creatorName}`;

    // Simulate legacy DB created BEFORE §4.3 fix: 2 staged tasks for NO.263 (#1 & #2) + 1 staged task for NO.264 in the SAME batch
    manager.connection
      .prepare(
        `INSERT INTO upstream_staging_batches (
           id, cloud_root_path, topology_mode, local_unpack_inbox_root, max_creators, status, created_at, updated_at
         ) VALUES (?, '我的网盘/cos待入库总汇', 'batch_flat_source', ?, 50, 'staged', ?, ?)`
      )
      .run(batchId, unpackInboxRoot, now, now);

    const insertTask = manager.connection.prepare(
      `INSERT INTO upstream_staging_tasks (
         batch_id, subscription_id, entry_id, creator_id, source, source_collection_id,
         source_order, expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'ecytt', 'post:8040', ?, ?, ?, 'staged', ?, ?)`
    );
    const task263AId = Number(insertTask.run(batchId, subscriptionId, entry263A, creatorId, 263, '263', relDir, now, now).lastInsertRowid);
    const task263BId = Number(insertTask.run(batchId, subscriptionId, entry263B, creatorId, 263, '263', relDir, now, now).lastInsertRowid);
    const task264Id = Number(insertTask.run(batchId, subscriptionId, entry264, creatorId, 264, '264', relDir, now, now).lastInsertRowid);
    expect(task263BId).toBeGreaterThan(task263AId);

    const dirOnDisk = path.join(unpackInboxRoot, batchId, `ecytt__${creatorName}`);
    await fs.mkdir(dirOnDisk, { recursive: true });
    const archive263 = path.join(dirOnDisk, '263');
    const archive264 = path.join(dirOnDisk, '264');
    await fs.writeFile(archive263, Buffer.concat([VALID_7Z_HEADER, Buffer.from('ambiguous-263-payload')]));
    await fs.writeFile(archive264, Buffer.concat([VALID_7Z_HEADER, Buffer.from('normal-264-payload')]));

    const unpacker = makeUnpacker({
      workDirByArchiveName: {
        '263': { workDirName: 'NO.263 Unknown', imageColor: '#aa3355' },
        '264': { workDirName: 'NO.264 正常无冲突264', imageColor: '#33aa66' }
      }
    });

    // 1. scanInbox(): 263 MUST NOT appear in stagingItems (no auto-bind to max task ID!); 264 matches cleanly!
    const scan = await unpacker.scanInbox();
    expect(scan.stagingItems).toHaveLength(1);
    expect(scan.stagingItems[0]!).toMatchObject({
      archiveName: '264',
      stagingTaskId: task264Id,
      entryId: entry264
    });

    expect(scan.manualItems).toHaveLength(1);
    expect(scan.manualItems[0]!).toMatchObject({
      kind: 'manual',
      archiveName: '263',
      inferredSource: 'ecytt',
      inferredCreatorId: creatorId,
      inferredCreatorName: creatorName,
      ambiguousTarget: true,
      ambiguousBatchId: batchId,
      ambiguousTaskIds: [task263AId, task263BId],
      ambiguousEntryIds: [entry263A, entry263B]
    });
    expect(scan.manualItems[0]!.ambiguousReason).toContain('263');
    expect(scan.manualItems[0]!.ambiguousTasks).toHaveLength(2);

    // 2. Direct staging unpack on EITHER task263BId (max ID) OR task263AId MUST reject 409 AMBIGUOUS_STAGING_TARGET!
    await expect(
      unpacker.unpackItem({ mode: 'staging', stagingTaskId: task263BId, archivePath: archive263 })
    ).rejects.toMatchObject({ status: 409, code: 'AMBIGUOUS_STAGING_TARGET' });
    await expect(
      unpacker.unpackItem({ mode: 'staging', stagingTaskId: task263AId, archivePath: archive263 })
    ).rejects.toMatchObject({ status: 409, code: 'AMBIGUOUS_STAGING_TARGET' });

    // Both tasks remain untouched in 'staged', 0 unpack jobs created for 263, and 263 still exists on disk!
    const statuses = manager.connection
      .prepare('SELECT id, status FROM upstream_staging_tasks WHERE id IN (?, ?) ORDER BY id ASC')
      .all(task263AId, task263BId) as Array<{ id: number; status: string }>;
    expect(statuses).toEqual([
      { id: task263AId, status: 'staged' },
      { id: task263BId, status: 'staged' }
    ]);
    expect(unpacker.listJobs()).toHaveLength(0);
    expect(await fs.stat(archive263)).toBeTruthy();

    // 3. Even if sibling task263A is 'failed' (e.g. unresolved save intent) while task263B is 'staged', ambiguity still blocks!
    manager.connection.prepare("UPDATE upstream_staging_tasks SET status = 'failed' WHERE id = ?").run(task263AId);
    const scanWithFailedSibling = await unpacker.scanInbox();
    expect(scanWithFailedSibling.stagingItems.map((i) => i.archiveName)).toEqual(['264']);
    expect(scanWithFailedSibling.manualItems[0]!).toMatchObject({
      archiveName: '263',
      ambiguousTarget: true,
      ambiguousTaskIds: [task263AId, task263BId]
    });
    await expect(
      unpacker.unpackItem({ mode: 'staging', stagingTaskId: task263BId, archivePath: archive263 })
    ).rejects.toMatchObject({ status: 409, code: 'AMBIGUOUS_STAGING_TARGET' });

    // 4. Normal sibling 264 unpacks cleanly without interference!
    const job264 = await unpacker.unpackItem({
      mode: 'staging',
      stagingTaskId: task264Id,
      archivePath: archive264
    });
    expect(job264.status).toBe('unpacked');
    expect(job264.stagingTaskId).toBe(task264Id);
    expect(job264.entryId).toBe(entry264);
  });

  it('§9 cross-workflow row 3: same-order source -> 2 legacy tasks -> 1 archive -> waiting dir swapped -> preserves both identities, NO auto-fulfillment, NO cleanup', async () => {
    const creatorName = 'SynthRow3Creator';
    const creatorId = seedCreator(creatorName);

    // 1. Parse real dual-NO.263 HTML fixture matching upstream-parser-and-network.test.ts
    const parsed = parseEcyttCollectionHtml(
      `
        <p>NO.263 黑丝旗袍 [45P 310MB]<br/>
        NO.263 白丝女仆 [50P 380MB]</p>
      `,
      { creatorNames: [creatorName] }
    );
    const e263Parsed = parsed.entries.filter((e) => e.sourceOrder === 263);
    expect(e263Parsed).toHaveLength(2);
    expect(parsed.collisionOrders).toEqual([263]);
    expect(e263Parsed[0]!.entryKey).not.toBe(e263Parsed[1]!.entryKey);

    const { subscriptionId, entryIds } = seedSubscriptionWithEntries({
      creatorId,
      source: 'ecytt',
      wpPostId: 8050,
      entries: e263Parsed.map((e) => ({
        entryKey: e.entryKey,
        sourceOrder: e.sourceOrder,
        sourceOrderLabel: e.sourceOrderLabel,
        cleanTitle: e.cleanTitle,
        orderCollision: e.orderCollision
      }))
    });
    const [entry263A, entry263B] = entryIds as [number, number];

    // 2. Two legacy staging tasks in the same batch + ONE archive 263 arriving on disk
    const now = new Date().toISOString();
    const batchId = '2026-12-12-row3-legacy';
    const relDir = `${batchId}/ecytt__${creatorName}`;
    manager.connection
      .prepare(
        `INSERT INTO upstream_staging_batches (
           id, cloud_root_path, topology_mode, local_unpack_inbox_root, max_creators, status, created_at, updated_at
         ) VALUES (?, '我的网盘/cos待入库总汇', 'batch_flat_source', ?, 50, 'staged', ?, ?)`
      )
      .run(batchId, unpackInboxRoot, now, now);

    const insertTask = manager.connection.prepare(
      `INSERT INTO upstream_staging_tasks (
         batch_id, subscription_id, entry_id, creator_id, source, source_collection_id,
         source_order, expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'ecytt', 'post:8050', 263, '263', ?, 'staged', ?, ?)`
    );
    const taskAId = Number(insertTask.run(batchId, subscriptionId, entry263A, creatorId, relDir, now, now).lastInsertRowid);
    const taskBId = Number(insertTask.run(batchId, subscriptionId, entry263B, creatorId, relDir, now, now).lastInsertRowid);

    const archive263 = path.join(unpackInboxRoot, batchId, `ecytt__${creatorName}`, '263');
    await fs.mkdir(path.dirname(archive263), { recursive: true });
    await fs.writeFile(archive263, Buffer.concat([VALID_7Z_HEADER, Buffer.from('row3-single-package-263')]));

    const workDirName = 'NO.263 待核实归属作品';
    const unpacker = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirByArchiveName: {
        '263': { workDirName, imageColor: '#3366aa' }
      }
    });

    // Scan flags ambiguity & direct staging unpack is blocked
    const scan = await unpacker.scanInbox();
    expect(scan.stagingItems).toHaveLength(0);
    expect(scan.manualItems).toHaveLength(1);
    expect(scan.manualItems[0]!.ambiguousTarget).toBe(true);
    expect(scan.manualItems[0]!.ambiguousTaskIds).toEqual([taskAId, taskBId]);

    await expect(
      unpacker.unpackItem({ mode: 'staging', stagingTaskId: taskBId, archivePath: archive263 })
    ).rejects.toMatchObject({ status: 409, code: 'AMBIGUOUS_STAGING_TARGET' });

    // 3. Operator unpacks in pure-local manual mode (no entryId) into waitingRootA, then replaces waiting directory before admission!
    const manualJob = await unpacker.unpackItem({
      mode: 'manual',
      archivePath: archive263,
      source: 'ecytt',
      creatorId
    });
    expect(manualJob.status).toBe('unpacked');
    expect(manualJob.stagingTaskId).toBeNull();
    expect(manualJob.entryId).toBeNull();

    // Waiting-area directory swapped (content replaced at same Creator/WorkDir) before preview & execute!
    const waitingTargetDir = path.join(waitingRootA, creatorName, workDirName);
    await fs.rm(waitingTargetDir, { recursive: true, force: true });
    await createSyntheticJpeg(path.join(waitingTargetDir, 'swapped-photo.jpg'), '#cc4422', 64, 64);

    const recycledPaths: string[] = [];
    const admissionEngine = new LocalFolderAdmissionService(manager.connection, galleryRoot, {
      recycler: {
        recycle: async (target) => {
          recycledPaths.push(target);
          await fs.rm(target, { force: true });
        }
      }
    });
    const web = new LocalAdmissionWebService(manager.connection, galleryRoot, admissionEngine);

    const preview = await web.preview({
      creatorId,
      parent: creatorName,
      directories: [workDirName],
      acceptExistingVersion: true
    });
    const item = preview.items[0]!;
    expect(item.upstreamOrigin).toBeUndefined();
    expect(item.upstreamOriginNotice).toMatch(/纯本地目录/);

    await web.execute(preview.id, {
      requestKey: 'req-row3-same-order-swapped',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: item.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();
    expect(web.get(preview.id).state).toBe('completed');

    // 4. Verify ALL §9 row 3 invariants:
    // (a) Both NO.263 identities remain preserved and active with distinct entry_key values
    const entryRows = manager.connection
      .prepare('SELECT id, entry_key, is_active FROM upstream_catalog_entries WHERE subscription_id = ? ORDER BY id ASC')
      .all(subscriptionId) as Array<{ id: number; entry_key: string; is_active: number }>;
    expect(entryRows).toHaveLength(2);
    expect(entryRows.every((r) => r.is_active === 1)).toBe(true);
    expect(entryRows[0]!.entry_key).not.toBe(entryRows[1]!.entry_key);

    // (b) Neither NO.263 entry was auto-fulfilled; both remain net_missing
    const radar = new UpstreamRadarService(manager.connection);
    const recon = radar.getCreatorReconciliation(creatorId, 'ecytt');
    expect(recon.buckets.confirmedSatisfied).toHaveLength(0);
    expect(recon.buckets.netMissing.map((e) => e.entryId).sort((a, b) => a - b)).toEqual(
      [entry263A, entry263B].sort((a, b) => a - b)
    );
    expect(
      (manager.connection.prepare('SELECT COUNT(*) AS cnt FROM archive_catalog_source_works').get() as { cnt: number }).cnt
    ).toBe(0);
    expect(
      (manager.connection.prepare('SELECT COUNT(*) AS cnt FROM archive_catalog_local_fulfillments').get() as { cnt: number }).cnt
    ).toBe(0);

    // (c) Both legacy staging tasks remain 'staged' (not auto-closed/fulfilled)
    const taskStates = manager.connection
      .prepare('SELECT id, status FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY id ASC')
      .all(batchId) as Array<{ id: number; status: string }>;
    expect(taskStates).toEqual([
      { id: taskAId, status: 'staged' },
      { id: taskBId, status: 'staged' }
    ]);

    // (d) Original archive 263 was NEVER recycled/cleaned and manual unpack job remains un-cleaned
    expect(recycledPaths).toEqual([]);
    expect(await fs.stat(archive263)).toBeTruthy();
    const jobAfter = manager.connection
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(manualJob.id) as { status: string; cleanup_status: string };
    expect(jobAfter).toEqual({ status: 'unpacked', cleanup_status: 'not_ready' });
  });

  it('Legacy case/whitespace filename collision (costuan 263.7z vs 263.7Z) + non-cancelled unpacked/ingested append guard + HTTP route error codes', async () => {
    const creatorName = 'SynthHttpRouteCollision';
    const creatorId = seedCreator(creatorName);
    const { entryIds: ecyttEntries } = seedSubscriptionWithEntries({
      creatorId,
      source: 'ecytt',
      wpPostId: 8060,
      entries: [
        { entryKey: 'ord:263#c:11111111', sourceOrder: 263, cleanTitle: '黑丝旗袍', orderCollision: true },
        { entryKey: 'ord:263#c:22222222', sourceOrder: 263, cleanTitle: '白丝女仆', orderCollision: true },
        { entryKey: 'ord:264', sourceOrder: 264, cleanTitle: '樱花和服' }
      ]
    });
    const { subscriptionId: costuanSubId, entryIds: costuanEntries } = seedSubscriptionWithEntries({
      creatorId,
      source: 'costuan',
      wpPostId: 8061,
      entries: [
        { entryKey: 'ord:263#c:aaaaaaaa', sourceOrder: 263, cleanTitle: '蓝丝水手', orderCollision: true },
        { entryKey: 'ord:263#c:bbbbbbbb', sourceOrder: 263, cleanTitle: '粉丝睡衣', orderCollision: true }
      ]
    });
    const [entry263A, entry263B, entry264] = ecyttEntries as [number, number, number];
    const [costuan263A, costuan263B] = costuanEntries as [number, number];

    const unpacker = makeUnpacker();
    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin/upstream-radar',
      createUpstreamRadarRouter(
        new UpstreamRadarService(manager.connection),
        new UpstreamStagingService(manager.connection, galleryRoot),
        unpacker,
        new UpstreamPasswordVault(manager.connection, privateRoot)
      )
    );

    const headers = { 'content-type': 'application/json' };

    // 1. HTTP 400 AMBIGUOUS_REMOTE_FILENAME_COLLISION when all entries collide
    const allCollideRes = await requestTestApp(app, 'POST', '/api/admin/upstream-radar/staging/batches', headers, {
      entryIds: [entry263A, entry263B]
    });
    expect(allCollideRes.status).toBe(400);
    expect(allCollideRes.body.code).toBe('AMBIGUOUS_REMOTE_FILENAME_COLLISION');

    // 2. HTTP 201 with mixed entries: creates 1, skips 2 ambiguous with structured details
    const mixedRes = await requestTestApp(app, 'POST', '/api/admin/upstream-radar/staging/batches', headers, {
      entryIds: [entry263A, entry263B, entry264]
    });
    expect(mixedRes.status).toBe(201);
    expect(mixedRes.body.createdCount).toBe(1);
    expect(mixedRes.body.skippedAmbiguousTargetCount).toBe(2);
    expect(mixedRes.body.skippedAmbiguousTargets).toHaveLength(2);

    // 3. Non-cancelled 'unpacked' task in a batch still blocks appending colliding NO.263 (#2) to that same batch
    const batchA = await requestTestApp(app, 'POST', '/api/admin/upstream-radar/staging/batches', headers, {
      batchId: '2026-12-12-unpacked-lock',
      entryIds: [entry263A]
    });
    expect(batchA.status).toBe(201);
    manager.connection
      .prepare("UPDATE upstream_staging_tasks SET status = 'unpacked' WHERE batch_id = ? AND entry_id = ?")
      .run('2026-12-12-unpacked-lock', entry263A);
    const appendWhileUnpacked = await requestTestApp(app, 'POST', '/api/admin/upstream-radar/staging/batches', headers, {
      batchId: '2026-12-12-unpacked-lock',
      entryIds: [entry263B]
    });
    expect(appendWhileUnpacked.status).toBe(400);
    expect(appendWhileUnpacked.body.code).toBe('AMBIGUOUS_REMOTE_FILENAME_COLLISION');

    // 4. Legacy costuan case/whitespace collision ('263.7z' vs ' 263.7Z ') caught in HTTP /unpack/scan and /unpack/execute (409)
    const now = new Date().toISOString();
    const legacyBatch = '2026-12-12-costuan-case';
    const relDir = `${legacyBatch}/costuan__${creatorName}`;
    manager.connection
      .prepare(
        `INSERT INTO upstream_staging_batches (
           id, cloud_root_path, topology_mode, local_unpack_inbox_root, max_creators, status, created_at, updated_at
         ) VALUES (?, '我的网盘/cos待入库总汇', 'batch_flat_source', ?, 50, 'staged', ?, ?)`
      )
      .run(legacyBatch, unpackInboxRoot, now, now);
    const insertTask = manager.connection.prepare(
      `INSERT INTO upstream_staging_tasks (
         batch_id, subscription_id, entry_id, creator_id, source, source_collection_id,
         source_order, expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'costuan', 'post:8061', 263, ?, ?, 'staged', ?, ?)`
    );
    const t1 = Number(insertTask.run(legacyBatch, costuanSubId, costuan263A, creatorId, '263.7z', relDir, now, now).lastInsertRowid);
    const t2 = Number(insertTask.run(legacyBatch, costuanSubId, costuan263B, creatorId, ' 263.7Z ', relDir, now, now).lastInsertRowid);

    const archiveCostuan = path.join(unpackInboxRoot, legacyBatch, `costuan__${creatorName}`, '263.7z');
    await fs.mkdir(path.dirname(archiveCostuan), { recursive: true });
    await fs.writeFile(archiveCostuan, Buffer.concat([VALID_7Z_HEADER, Buffer.from('costuan-263-7z')]));

    const scanRes = await requestTestApp(app, 'POST', '/api/admin/upstream-radar/unpack/scan', headers, {});
    expect(scanRes.status).toBe(200);
    expect(scanRes.body.stagingItems).toHaveLength(0);
    expect(scanRes.body.manualItems).toHaveLength(1);
    expect(scanRes.body.manualItems[0]).toMatchObject({
      archiveName: '263.7z',
      ambiguousTarget: true,
      ambiguousBatchId: legacyBatch,
      ambiguousTaskIds: [t1, t2]
    });

    const execRes = await requestTestApp(app, 'POST', '/api/admin/upstream-radar/unpack/execute', headers, {
      mode: 'staging',
      stagingTaskId: t2,
      archivePath: archiveCostuan
    });
    expect(execRes.status).toBe(409);
    expect(execRes.body.code).toBe('AMBIGUOUS_STAGING_TARGET');
  });
});
