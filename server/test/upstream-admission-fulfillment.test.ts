import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

describe.sequential('M1: zero-sidecar admission fulfillment, assertCreatorIdle interlock & isolated source recycle', () => {
  let root = '';
  let galleryRoot = '';
  let waitingRoot = '';
  let unpackInboxRoot = '';
  let processingRoot = '';
  let creatorId = 0;
  let subscriptionId = 0;
  let manager: typeof import('../src/db/database.js')['databaseManager'];
  let LocalAdmissionWebService: typeof import('../src/services/local-admission-web-service.js')['LocalAdmissionWebService'];
  let LocalFolderAdmissionService: typeof import('../src/services/local-folder-admission-service.js')['LocalFolderAdmissionService'];
  let UpstreamRadarService: typeof import('../src/services/upstream/upstream-radar-service.js')['UpstreamRadarService'];
  let UpstreamStagingService: typeof import('../src/services/upstream/upstream-staging-service.js')['UpstreamStagingService'];
  let SafeArchiveUnpacker: typeof import('../src/services/upstream/safe-archive-unpacker.js')['SafeArchiveUnpacker'];
  let captureWaitingDirectoryProvenance: typeof import('../src/services/upstream/safe-archive-unpacker.js')['captureWaitingDirectoryProvenance'];
  let writeUpstreamUnpackProvenance: typeof import('../src/services/upstream/safe-archive-unpacker.js')['writeUpstreamUnpackProvenance'];

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-m1-fulfill-'));
    galleryRoot = path.join(root, 'gallery');
    waitingRoot = path.join(root, 'waiting');
    unpackInboxRoot = path.join(root, 'unpack-raw');
    processingRoot = path.join(root, 'processing');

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
    for (const dir of [waitingRoot, unpackInboxRoot, processingRoot]) {
      await fs.mkdir(dir, { recursive: true });
    }
    vi.resetModules();

    ({ databaseManager: manager } = await import('../src/db/database.js'));
    ({ LocalAdmissionWebService } = await import('../src/services/local-admission-web-service.js'));
    ({ LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js'));
    ({ UpstreamRadarService } = await import('../src/services/upstream/upstream-radar-service.js'));
    ({ UpstreamStagingService } = await import('../src/services/upstream/upstream-staging-service.js'));
    ({ SafeArchiveUnpacker, captureWaitingDirectoryProvenance, writeUpstreamUnpackProvenance } = await import(
      '../src/services/upstream/safe-archive-unpacker.js'
    ));

    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    creatorId = new ManagedCreatorService(manager.connection, galleryRoot).create({
      name: 'SynthCanonicalCreator',
      rating: 'R15',
      preference: 'liked'
    }).id;

    const db = manager.connection;
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO app_settings (key, value) VALUES ('local-admission.waiting-root.v1', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).run(waitingRoot);
    db.prepare(
      "INSERT INTO app_settings (key, value) VALUES ('upstream_unpack.settings.v1', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).run(JSON.stringify({ unpackInboxRoot, fileStableSeconds: 0 }));

    db.prepare(
      `INSERT OR IGNORE INTO upstream_sources (
         source, adapter_kind, display_name, enabled, mirror_domains_json, active_domain,
         category_slugs_json, excluded_category_ids_json, created_at, updated_at
       ) VALUES ('ecytt', 'wordpress-zibll', 'Synth Ecytt', 1, '["upstream-wp.example"]', 'upstream-wp.example', '[]', '[]', ?, ?)`
    ).run(now, now);

    const sub = db
      .prepare(
        `INSERT INTO upstream_subscriptions (
           source, creator_id, source_collection_id, wp_post_id, collection_title, is_active, created_at, updated_at
         ) VALUES ('ecytt', ?, 'post:5001', 5001, 'SynthCanonicalCreator Collection', 1, ?, ?)`
      )
      .run(creatorId, now, now);
    subscriptionId = Number(sub.lastInsertRowid);
  });

  afterAll(async () => {
    manager.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function seedUnpackedWork(options: {
    order: number;
    snapshotTitle: string;
    waitingDirName: string;
    archiveName: string;
  }) {
    const db = manager.connection;
    const now = new Date().toISOString();
    const padded = String(options.order).padStart(3, '0');
    const entryRes = db
      .prepare(
        `INSERT INTO upstream_catalog_entries (
           subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title,
           media_summary, declared_images, declared_bytes, is_active, first_seen_at, last_seen_at, content_hash
         ) VALUES (?, 'ecytt', ?, ?, ?, ?, ?, '1P 1MB', 1, 1024, 1, ?, ?, ?)`
      )
      .run(
        subscriptionId,
        `ord:${options.order}`,
        options.order,
        `NO.${padded}`,
        `NO.${padded} ${options.snapshotTitle}`,
        options.snapshotTitle,
        now,
        now,
        `hash-${options.order}`
      );
    const entryId = Number(entryRes.lastInsertRowid);

    const staging = new UpstreamStagingService(db, galleryRoot);
    const batchRes = staging.createOrAppendBatch({ entryIds: [entryId] });
    const taskRow = db.prepare('SELECT id FROM upstream_staging_tasks WHERE entry_id = ?').get(entryId) as { id: number };
    db.prepare("UPDATE upstream_staging_tasks SET status = 'unpacked', updated_at = ? WHERE id = ?").run(now, taskRow.id);

    const sourceArchivePath = path.join(unpackInboxRoot, batchRes.batch.id, 'ecytt__SynthCanonicalCreator', options.archiveName);
    await fs.mkdir(path.dirname(sourceArchivePath), { recursive: true });
    const sourceArchiveBytes = Buffer.from('synthetic-source-archive-bytes');
    await fs.writeFile(sourceArchivePath, sourceArchiveBytes);
    const sourceArchiveStat = await fs.lstat(sourceArchivePath);
    const sourceArchiveSha256 = createHash('sha256').update(sourceArchiveBytes).digest('hex').toUpperCase();

    const workDir = path.join(waitingRoot, 'SynthCanonicalCreator', options.waitingDirName);
    await fs.mkdir(workDir, { recursive: true });
    await sharp({ create: { width: 48, height: 64, channels: 3, background: '#2277aa' } })
      .jpeg()
      .toFile(path.join(workDir, 'img-001.jpg'));

    const jobRes = db
      .prepare(
        `INSERT INTO upstream_unpack_jobs (
           staging_task_id, subscription_id, entry_id, creator_id, source,
           source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
           waiting_parent_name, waiting_work_dir_name, status, cleanup_status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'ecytt', ?, ?, ?, ?, ?, 'SynthCanonicalCreator', ?, 'unpacked', 'not_ready', ?, ?)`
      )
      .run(
        taskRow.id,
        subscriptionId,
        entryId,
        creatorId,
        sourceArchivePath,
        options.archiveName,
        sourceArchiveStat.size,
        Math.trunc(sourceArchiveStat.mtimeMs),
        sourceArchiveSha256,
        options.waitingDirName,
        now,
        now
      );

    const unpackJobId = Number(jobRes.lastInsertRowid);
    const provenance = await captureWaitingDirectoryProvenance({
      unpackJobId,
      creatorId,
      targetVolumeId: 1,
      waitingRoot,
      waitingParentName: 'SynthCanonicalCreator',
      waitingWorkDirName: options.waitingDirName,
      targetDirPath: workDir,
      publishedAt: now
    });
    writeUpstreamUnpackProvenance(db, provenance);

    return {
      entryId,
      stagingTaskId: Number(taskRow.id),
      batchId: batchRes.batch.id,
      unpackJobId,
      manifestDigest: provenance.manifestDigest,
      sourceArchivePath,
      workDir
    };
  }

  it('freezes upstreamOrigin without disk sidecars, fulfills radar by primary key despite alias mismatch, recycles source, and enforces assertCreatorIdle', async () => {
    const seeded = await seedUnpackedWork({
      order: 291,
      snapshotTitle: 'Original Snapshot Name',
      // Deliberately completely different alias & wording from snapshotTitle to prove primary-key fulfillment!
      waitingDirName: 'DifferentAlias NO.291 Divergent Folder Name',
      archiveName: '291'
    });

    const radar = new UpstreamRadarService(manager.connection);
    expect(radar.getCreatorReconciliation(creatorId, 'ecytt').counts.netMissing).toBe(1);

    const recycledPaths: string[] = [];
    const mockRecycler = {
      recycle: async (target: string) => {
        recycledPaths.push(target);
        await fs.rm(target, { force: true });
      }
    };

    const admissionEngine = new LocalFolderAdmissionService(manager.connection, galleryRoot, { recycler: mockRecycler });
    const web = new LocalAdmissionWebService(manager.connection, galleryRoot, admissionEngine);

    // assertCreatorIdle blocks admission while an upstream_staging_task is actively 'unpacking' or 'claimed'
    manager.connection.prepare("UPDATE upstream_staging_tasks SET status = 'unpacking' WHERE id = ?").run(seeded.stagingTaskId);
    const previewDraft = await web.preview({
      creatorId,
      parent: 'SynthCanonicalCreator',
      directories: ['DifferentAlias NO.291 Divergent Folder Name'],
      acceptExistingVersion: true
    });
    const draftItem = previewDraft.items[0]!;
    expect(draftItem.upstreamOrigin).toEqual({
      unpackJobId: seeded.unpackJobId,
      stagingTaskId: seeded.stagingTaskId,
      subscriptionId,
      entryId: seeded.entryId,
      source: 'ecytt',
      sourceOrder: 291,
      entryTitle: 'Original Snapshot Name',
      manifestDigest: seeded.manifestDigest
    });

    await expect(
      web.execute(previewDraft.id, {
        requestKey: 'req-blocked-unpacking',
        confirmed: true,
        acceptExistingVersion: true,
        actions: [{ key: draftItem.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
      })
    ).rejects.toThrow(/转存或解包任务/);

    // Once recovered via startup recoverInterruptedJobs(), assertCreatorIdle unlocks immediately!
    const recoveryUnpacker = new SafeArchiveUnpacker({
      db: manager.connection,
      galleryRoot,
      processingRoot,
      waitingRoot
    });
    const recovered = await recoveryUnpacker.recoverInterruptedJobs();
    expect(recovered.revertedTaskCount).toBe(1);

    await web.execute(previewDraft.id, {
      requestKey: 'req-ok-291',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: draftItem.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();

    const completedBatch = web.get(previewDraft.id);
    expect(completedBatch.state).toBe('completed');

    // Verify ZERO sidecar files exist inside the admitted gallery folder!
    const admittedDir = path.join(galleryRoot, 'SynthCanonicalCreator', 'DifferentAlias NO.291 Divergent Folder Name');
    expect(await fs.readdir(admittedDir)).toEqual(['img-001.jpg']);

    // Verify radar netMissing dropped 1 -> 0 and confirmedSatisfied became 1 by primary key!
    const afterRadar = radar.getCreatorReconciliation(creatorId, 'ecytt');
    expect(afterRadar.counts.netMissing).toBe(0);
    expect(afterRadar.counts.confirmedSatisfied).toBe(1);

    // Verify staging task, batch, and unpack job + source archive recycling!
    const jobRow = manager.connection
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(seeded.unpackJobId) as { status: string; cleanup_status: string };
    expect(jobRow).toEqual({ status: 'ingested', cleanup_status: 'recycled' });
    expect(recycledPaths).toEqual([seeded.sourceArchivePath]);

    const taskRow = manager.connection
      .prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?')
      .get(seeded.stagingTaskId) as { status: string };
    expect(taskRow.status).toBe('ingested');

    const batchRow = manager.connection
      .prepare('SELECT status FROM upstream_staging_batches WHERE id = ?')
      .get(seeded.batchId) as { status: string };
    expect(batchRow.status).toBe('completed');
  });

  it('keeps admission completed when source recycle fails (cleanup_status=failed) and supports independent retry + idempotent indexed replay', async () => {
    const seeded = await seedUnpackedWork({
      order: 292,
      snapshotTitle: 'Fault Injection Set',
      waitingDirName: 'Alias NO.292 Fault Injection',
      archiveName: '292'
    });

    const failingRecycler = {
      recycle: async () => {
        throw new Error('Synthetic Recycle Bin failure');
      }
    };
    const admissionEngine = new LocalFolderAdmissionService(manager.connection, galleryRoot, { recycler: failingRecycler });
    const web = new LocalAdmissionWebService(manager.connection, galleryRoot, admissionEngine);

    const preview = await web.preview({
      creatorId,
      parent: 'SynthCanonicalCreator',
      directories: ['Alias NO.292 Fault Injection'],
      acceptExistingVersion: true
    });
    const item = preview.items[0]!;

    await web.execute(preview.id, {
      requestKey: 'req-fault-292',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: item.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();

    // Admission MUST still be completed despite recycle failure!
    expect(web.get(preview.id).state).toBe('completed');
    const radar = new UpstreamRadarService(manager.connection);
    expect(radar.getCreatorReconciliation(creatorId, 'ecytt').counts.netMissing).toBe(0);

    const jobAfterFail = manager.connection
      .prepare('SELECT status, cleanup_status, cleanup_error FROM upstream_unpack_jobs WHERE id = ?')
      .get(seeded.unpackJobId) as { status: string; cleanup_status: string; cleanup_error: string | null };
    expect(jobAfterFail.status).toBe('ingested');
    expect(jobAfterFail.cleanup_status).toBe('failed');
    expect(jobAfterFail.cleanup_error).toContain('Synthetic Recycle Bin failure');
    // Original archive still intact on disk
    expect(await fs.stat(seeded.sourceArchivePath)).toBeTruthy();

    // Independent retryCleanup succeeds cleanly
    const unpacker = new SafeArchiveUnpacker({
      db: manager.connection,
      galleryRoot,
      processingRoot,
      waitingRoot,
      recycler: {
        recycle: async (target) => {
          await fs.rm(target, { force: true });
        }
      }
    });
    const retried = await unpacker.recycleCompletedJobSource(seeded.unpackJobId);
    expect(retried.cleanupStatus).toBe('recycled');
    expect(retried.cleanupError).toBeNull();

    // Fault Injection #2: Simulate replay from state='indexed' -> must be 100% idempotent with ZERO duplicate source_works/fulfillments!
    const confirmedRaw = manager.connection
      .prepare('SELECT confirmed_json FROM local_admission_web_batches WHERE id = ?')
      .get(preview.id) as { confirmed_json: string };
    expect(confirmedRaw.confirmed_json).toBe('{"planRef":true}');
    const immutablePlanRow = manager.connection
      .prepare('SELECT payload_json FROM archive_local_admission_plans WHERE plan_id = ?')
      .get(preview.id) as { payload_json: string };
    const plan = JSON.parse(immutablePlanRow.payload_json);
    const beforeSwCount = Number(
      (manager.connection.prepare('SELECT COUNT(*) AS n FROM archive_catalog_source_works').get() as { n: number }).n
    );
    const beforeFulfillCount = Number(
      (manager.connection.prepare('SELECT COUNT(*) AS n FROM archive_catalog_local_fulfillments').get() as { n: number }).n
    );

    manager.connection
      .prepare("UPDATE archive_local_admission_items SET state = 'indexed' WHERE plan_id = ? AND item_key = ?")
      .run(preview.id, item.key);
    const replayed = await admissionEngine.apply(plan);
    expect(replayed.completed).toBe(true);

    const afterSwCount = Number(
      (manager.connection.prepare('SELECT COUNT(*) AS n FROM archive_catalog_source_works').get() as { n: number }).n
    );
    const afterFulfillCount = Number(
      (manager.connection.prepare('SELECT COUNT(*) AS n FROM archive_catalog_local_fulfillments').get() as { n: number }).n
    );
    expect(afterSwCount).toBe(beforeSwCount);
    expect(afterFulfillCount).toBe(beforeFulfillCount);
  });
});
