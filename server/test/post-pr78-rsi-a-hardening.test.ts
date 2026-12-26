import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const VALID_7Z_HEADER = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00]);
const VALID_ZIP_HEADER = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
const VALID_RAR_HEADER = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00]);

async function createSyntheticJpeg(filePath: string, background = '#2266aa'): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await sharp({ create: { width: 24, height: 32, channels: 3, background } })
    .jpeg()
    .toFile(filePath);
}

describe.sequential('Post-PR78 RSI-A: subscription guards, dual-source staging/unpack & single-batch reconciliation', () => {
  let root = '';
  let galleryRoot = '';
  let waitingRoot = '';
  let unpackInboxRoot = '';
  let processingRoot = '';
  let legacyInboxRoot = '';
  let privateRoot = '';

  let manager: typeof import('../src/db/database.js')['databaseManager'];
  let ManagedCreatorService: typeof import('../src/services/managed-creator-service.js')['ManagedCreatorService'];
  let ArchiveLocalFulfillmentService: typeof import('../src/services/archive-local-fulfillment-service.js')['ArchiveLocalFulfillmentService'];
  let WorkIdentityService: typeof import('../src/services/work-identity-service.js')['WorkIdentityService'];
  let LocalAdmissionWebService: typeof import('../src/services/local-admission-web-service.js')['LocalAdmissionWebService'];
  let LocalFolderAdmissionService: typeof import('../src/services/local-folder-admission-service.js')['LocalFolderAdmissionService'];
  let UpstreamRadarService: typeof import('../src/services/upstream/upstream-radar-service.js')['UpstreamRadarService'];
  let invalidateUpstreamRadarCache: typeof import('../src/services/upstream/upstream-radar-service.js')['invalidateUpstreamRadarCache'];
  let UpstreamStagingService: typeof import('../src/services/upstream/upstream-staging-service.js')['UpstreamStagingService'];
  let deriveExpectedRemoteFilename: typeof import('../src/services/upstream/upstream-staging-service.js')['deriveExpectedRemoteFilename'];
  let SafeArchiveUnpacker: typeof import('../src/services/upstream/safe-archive-unpacker.js')['SafeArchiveUnpacker'];
  let writeUpstreamUnpackRuntimeProof: typeof import('../src/services/upstream/safe-archive-unpacker.js')['writeUpstreamUnpackRuntimeProof'];
  let UpstreamPasswordVault: typeof import('../src/services/upstream/upstream-password-vault.js')['UpstreamPasswordVault'];
  let computeCanonicalRootKey: typeof import('../src/db/storage-volume-bootstrap.js')['computeCanonicalRootKey'];
  let volumeRegistryService: typeof import('../src/services/volume-registry-service.js')['volumeRegistryService'];
  let extractBoundedStagingArchiveOrder: typeof import('../src/services/upstream/upstream-staging-occupancy.js')['extractBoundedStagingArchiveOrder'];
  let matchBoundedStagingArchiveFilename: typeof import('../src/services/upstream/upstream-staging-occupancy.js')['matchBoundedStagingArchiveFilename'];
  let countStandaloneManualUnpackPipeline: typeof import('../src/services/upstream/upstream-staging-occupancy.js')['countStandaloneManualUnpackPipeline'];
  let refreshUpstreamStagingBatchStatusInTx: typeof import('../src/services/upstream/upstream-staging-occupancy.js')['refreshUpstreamStagingBatchStatusInTx'];

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-post-pr78-rsi-a-'));
    galleryRoot = path.join(root, 'gallery');
    waitingRoot = path.join(root, 'waiting');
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
    for (const dir of [waitingRoot, unpackInboxRoot, processingRoot, legacyInboxRoot, privateRoot]) {
      await fs.mkdir(dir, { recursive: true });
    }
    vi.resetModules();

    ({ databaseManager: manager } = await import('../src/db/database.js'));
    ({ ManagedCreatorService } = await import('../src/services/managed-creator-service.js'));
    ({ ArchiveLocalFulfillmentService } = await import('../src/services/archive-local-fulfillment-service.js'));
    ({ WorkIdentityService } = await import('../src/services/work-identity-service.js'));
    ({ LocalAdmissionWebService } = await import('../src/services/local-admission-web-service.js'));
    ({ LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js'));
    ({ UpstreamRadarService, invalidateUpstreamRadarCache } = await import('../src/services/upstream/upstream-radar-service.js'));
    ({ UpstreamStagingService, deriveExpectedRemoteFilename } = await import('../src/services/upstream/upstream-staging-service.js'));
    ({ SafeArchiveUnpacker, writeUpstreamUnpackRuntimeProof } = await import('../src/services/upstream/safe-archive-unpacker.js'));
    ({ UpstreamPasswordVault } = await import('../src/services/upstream/upstream-password-vault.js'));
    ({ computeCanonicalRootKey } = await import('../src/db/storage-volume-bootstrap.js'));
    ({ volumeRegistryService } = await import('../src/services/volume-registry-service.js'));
    ({
      extractBoundedStagingArchiveOrder,
      matchBoundedStagingArchiveFilename,
      countStandaloneManualUnpackPipeline,
      refreshUpstreamStagingBatchStatusInTx
    } = await import('../src/services/upstream/upstream-staging-occupancy.js'));
  }, 30_000);

  afterAll(async () => {
    manager.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    for (const dir of [unpackInboxRoot, processingRoot, waitingRoot, galleryRoot]) {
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
        DELETE FROM app_settings
        WHERE key LIKE 'upstream_unpack.provenance.v1:%'
           OR key LIKE 'upstream_unpack.runtime_proof.v1:%'
           OR key LIKE 'library.%';
      `);
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE storage_volumes
       SET root_path = ?, canonical_root_key = ?, identity_meta_json = NULL,
           last_verified_at = NULL, last_seen_online_at = NULL,
           is_enabled = 1, is_writable = 1, access_mode = 'read_write', updated_at = ?
       WHERE id = 1`
    ).run(galleryRoot, computeCanonicalRootKey(galleryRoot), now);
    volumeRegistryService.resetForTest(db);
    volumeRegistryService.probeSnapshot(db, {
      fullIdentityPreflight: true,
      requireVerifiedIdentity: false,
      readOnlyProbe: false
    });
    db.prepare(
      "INSERT INTO app_settings (key, value) VALUES ('local-admission.waiting-root.v1', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).run(waitingRoot);
    db.prepare(
      "INSERT INTO app_settings (key, value) VALUES ('upstream_unpack.settings.v1', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).run(JSON.stringify({ unpackInboxRoot, fileStableSeconds: 0 }));

    for (const [src, kind] of [
      ['ecytt', 'wordpress-zibll'],
      ['costuan', 'wordpress-b2']
    ] as const) {
      db.prepare(
        `INSERT INTO upstream_sources (
           source, adapter_kind, display_name, enabled, mirror_domains_json, active_domain,
           category_slugs_json, excluded_category_ids_json, created_at, updated_at
         ) VALUES (?, ?, ?, 1, '["synth-upstream.example"]', 'synth-upstream.example', '[]', '[]', ?, ?)
         ON CONFLICT(source) DO UPDATE SET enabled=1, active_domain='synth-upstream.example', updated_at=excluded.updated_at`
      ).run(src, kind, `Synth ${src}`, now, now);
    }
    invalidateUpstreamRadarCache();
  });

  function seedCreator(name: string, options: { withOwnedWork?: boolean; workTitle?: string } = {}): {
    creatorId: number;
    folderId?: number;
    workId?: number;
    localWorkId?: number;
  } {
    const db = manager.connection;
    const creator = new ManagedCreatorService(db, galleryRoot).create({
      name,
      rating: 'R15',
      preference: 'liked'
    });
    if (!options.withOwnedWork) {
      return { creatorId: creator.id };
    }
    const now = new Date().toISOString();
    const folderRel = name;
    const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/gu, '-')}-${creator.id}`;
    const folderId = Number(
      db
        .prepare(`INSERT INTO folders (slug, name, folder_path, role) VALUES (?, ?, ?, 'normal')`)
        .run(slug, name, folderRel).lastInsertRowid
    );
    const lcfId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_creator_folders (
             volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name,
             match_status, scanned_at, is_active
           ) VALUES (1, ?, ?, ?, ?, ?, ?, 'matched', ?, 1)`
        )
        .run(creator.id, folderId, galleryRoot, folderRel, path.join(galleryRoot, folderRel), name, now).lastInsertRowid
    );
    const title = options.workTitle ?? 'NO.001 Synth Existing Owned Set';
    const workId = Number(
      db
        .prepare(`INSERT INTO archive_catalog_works (creator_id, display_title) VALUES (?, ?)`)
        .run(creator.id, title).lastInsertRowid
    );
    const postId = Number(
      db
        .prepare(
          `INSERT INTO posts (folder_id, source_path, sort_timestamp, is_deleted, is_trashed)
           VALUES (?, ?, 1000, 0, 0)`
        )
        .run(folderId, `${folderRel}/${title}`).lastInsertRowid
    );
    const workAbsDir = path.join(galleryRoot, folderRel, title);
    fsSync.mkdirSync(workAbsDir, { recursive: true });
    fsSync.writeFileSync(path.join(workAbsDir, '001.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const imageId = Number(
      db
        .prepare(
          `INSERT INTO images (
             folder_id, filename, extension, relative_path, absolute_path, file_size, width, height,
             mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path,
             is_deleted, is_trashed
           ) VALUES (?, '001.jpg', '.jpg', ?, ?, 2048, 24, 32, 'image/jpeg', ?, 1, ?, 1, 't', 'p', 0, 0)`
        )
        .run(folderId, `${folderRel}/${title}/001.jpg`, path.join(workAbsDir, '001.jpg'), `fp-${creator.id}`, now)
        .lastInsertRowid
    );
    db.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, 1)').run(postId, imageId);
    const localWorkId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_works (
             local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name,
             image_count, video_count, total_bytes, match_status, scanned_at, is_active
           ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 2048, 'matched', ?, 1)`
        )
        .run(lcfId, workId, postId, title, workAbsDir, title, now).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO archive_catalog_work_decisions (
         decision_key, kind, work_id, local_work_id, reason, payload_json, state, created_at
       ) VALUES (?, 'manual', ?, ?, 'seed identity', '{}', 'active', ?)`
    ).run(`seed-identity-${creator.id}-${workId}`, workId, localWorkId, now);
    return { creatorId: creator.id, folderId, workId, localWorkId };
  }

  function seedSubscription(options: {
    creatorId: number;
    source: 'ecytt' | 'costuan';
    wpPostId: number;
    entries: Array<{
      entryKey: string;
      sourceOrder: number | null;
      sourceOrderLabel?: string | null;
      cleanTitle: string;
      metadataJson?: string;
      isActive?: number;
    }>;
  }): { subscriptionId: number; entryIds: number[] } {
    const db = manager.connection;
    const now = new Date().toISOString();
    const subscriptionId = Number(
      db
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
        ).lastInsertRowid
    );
    const insertEntry = db.prepare(
      `INSERT INTO upstream_catalog_entries (
         subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title,
         media_summary, declared_images, declared_bytes, metadata_json, is_active, first_seen_at, last_seen_at, content_hash
       ) VALUES (?, ?, ?, ?, ?, ?, ?, '12P 120MB', 12, 125829120, ?, ?, ?, ?, ?)`
    );
    const entryIds: number[] = [];
    for (const [idx, e] of options.entries.entries()) {
      const label =
        e.sourceOrderLabel !== undefined
          ? e.sourceOrderLabel
          : e.sourceOrder !== null
            ? `NO.${String(e.sourceOrder).padStart(3, '0')}`
            : null;
      const rawTitle = label ? `${label} ${e.cleanTitle}` : e.cleanTitle;
      const id = Number(
        insertEntry.run(
          subscriptionId,
          options.source,
          e.entryKey,
          e.sourceOrder,
          label,
          rawTitle,
          e.cleanTitle,
          e.metadataJson ?? '{}',
          e.isActive ?? 1,
          now,
          now,
          `h-${options.wpPostId}-${idx}-${e.entryKey}`
        ).lastInsertRowid
      );
      entryIds.push(id);
    }
    return { subscriptionId, entryIds };
  }

  function makeUnpacker(workDirByArchiveName: Record<string, string> = {}) {
    return new SafeArchiveUnpacker({
      db: manager.connection,
      galleryRoot,
      inboxRoot: legacyInboxRoot,
      processingRoot,
      waitingRoot,
      passwordVault: new UpstreamPasswordVault(manager.connection, privateRoot),
      diskGuard: { assertSufficientSpace: async () => undefined },
      sleepFn: async () => undefined,
      skipMultiVolumeTopologyCheck: true,
      sevenZipRunner: async (_req, args) => {
        const archiveArg = args[args.length - 1] ?? '';
        const base = path.basename(archiveArg);
        const dirName = workDirByArchiveName[base] ?? `NO.${base} Synth Unpacked`;
        if (args[0] === 'l') {
          return { code: 0, stdout: `----------\nPath = ${dirName}/photo-001.jpg\nSize = 2048\n`, stderr: '' };
        }
        if (args[0] === 'x') {
          const outArg = args.find((a) => a.startsWith('-o')) ?? '';
          const outDir = outArg.slice(2);
          await createSyntheticJpeg(path.join(outDir, dirName, 'photo-001.jpg'));
          return { code: 0, stdout: 'Everything is Ok', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });
  }

  it('[Goal 1.2 · R78-02 + M-02] blocks unsubscribe on unresolved saveIntent, manual/staging UNPACK_PUBLISH_NEEDS_REVIEW & downloaded, allows converged failed, refreshes batches & preserves completed, and enforces batch-delete source scope', () => {
    const db = manager.connection;
    const now = new Date().toISOString();
    const radar = new UpstreamRadarService(db);
    const staging = new UpstreamStagingService(db, galleryRoot);

    const { creatorId: c1 } = seedCreator('SynthSubGuardA', { withOwnedWork: true });
    const { creatorId: c2 } = seedCreator('SynthSubGuardB', { withOwnedWork: true });
    const { creatorId: c3 } = seedCreator('SynthSubGuardC');
    const { creatorId: c4 } = seedCreator('SynthSubGuardD');

    const subIntent = seedSubscription({
      creatorId: c1,
      source: 'ecytt',
      wpPostId: 9101,
      entries: [{ entryKey: 'ord:10', sourceOrder: 10, cleanTitle: 'Intent Guard Set' }]
    });
    const subManualReview = seedSubscription({
      creatorId: c2,
      source: 'costuan',
      wpPostId: 9102,
      entries: [{ entryKey: 'ord:20', sourceOrder: 20, cleanTitle: 'Manual Review Set' }]
    });
    const subCleanFailed = seedSubscription({
      creatorId: c3,
      source: 'ecytt',
      wpPostId: 9103,
      entries: [{ entryKey: 'ord:30', sourceOrder: 30, cleanTitle: 'Converged Failed Set' }]
    });
    const subCompletedBatch = seedSubscription({
      creatorId: c4,
      source: 'costuan',
      wpPostId: 9104,
      entries: [{ entryKey: 'ord:40', sourceOrder: 40, cleanTitle: 'Already Ingested Set' }]
    });

    // 1) Failed task with unresolved save intent -> MUST throw 409 UNRESOLVED_SAVE_INTENT
    const bIntent = staging.createOrAppendBatch({ entryIds: subIntent.entryIds });
    const tIntentId = Number(
      (db.prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ?').get(bIntent.batch.id) as { id: number }).id
    );
    db.prepare(
      `UPDATE upstream_staging_tasks
       SET status = 'failed', claimed_by = 'worker-a', claimed_at = ?, intent_token = 'tok-unresolved', intent_at = ?, staged_at = NULL
       WHERE id = ?`
    ).run(now, now, tIntentId);
    try {
      radar.deleteSubscription(subIntent.subscriptionId);
      expect.fail('Expected 409 UNRESOLVED_SAVE_INTENT');
    } catch (err) {
      expect(err).toMatchObject({ status: 409, code: 'UNRESOLVED_SAVE_INTENT' });
    }
    // Also blocked inside batchDeleteSubscriptions (atomic, zero deletions!)
    try {
      radar.batchDeleteSubscriptions({ subscriptionIds: [subCleanFailed.subscriptionId, subIntent.subscriptionId] });
      expect.fail('Expected batch delete to fail atomically on unresolved intent');
    } catch (err) {
      expect(err).toMatchObject({ status: 409, code: 'UNRESOLVED_SAVE_INTENT' });
    }
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM upstream_subscriptions WHERE id = ?').get(subCleanFailed.subscriptionId) as { n: number }).n
    ).toBe(1);

    // 2) Manual unpack job (staging_task_id IS NULL) in UNPACK_PUBLISH_NEEDS_REVIEW -> MUST throw 409 UNPACK_PUBLISH_NEEDS_REVIEW
    db.prepare(
      `INSERT INTO upstream_unpack_jobs (
         staging_task_id, subscription_id, entry_id, creator_id, source,
         source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
         status, cleanup_status, error_code, error_detail, created_at, updated_at
       ) VALUES (NULL, ?, ?, ?, 'costuan', 'X:/manual/020.7z', '020.7z', 100, 1700000000000, 'sha-20',
                 'failed', 'not_ready', 'UNPACK_PUBLISH_NEEDS_REVIEW', 'manual publish review needed', ?, ?)`
    ).run(subManualReview.subscriptionId, subManualReview.entryIds[0]!, c2, now, now);
    try {
      radar.deleteSubscription(subManualReview.subscriptionId);
      expect.fail('Expected 409 UNPACK_PUBLISH_NEEDS_REVIEW for manual review job');
    } catch (err) {
      expect(err).toMatchObject({ status: 409, code: 'UNPACK_PUBLISH_NEEDS_REVIEW' });
    }

    // 3) Ordinary converged failed staging task (no intent, no needs-review) -> ALLOWED, AND refreshes parent batch to 'cancelled'!
    const bCleanFail = staging.createOrAppendBatch({ entryIds: subCleanFailed.entryIds });
    db.prepare(
      `UPDATE upstream_staging_tasks SET status = 'failed', intent_token = NULL, intent_at = NULL, last_error = '404 missing' WHERE batch_id = ?`
    ).run(bCleanFail.batch.id);
    const delClean = radar.deleteSubscription(subCleanFailed.subscriptionId);
    expect(delClean.deleted).toBe(true);
    const refreshedCleanBatch = db
      .prepare('SELECT status FROM upstream_staging_batches WHERE id = ?')
      .get(bCleanFail.batch.id) as { status: string };
    expect(refreshedCleanBatch.status).toBe('cancelled');

    // 4) M-02: Completed batch whose sole ingested task cascades away on unsubscribe MUST stay 'completed' (never downgrade to 'cancelled')!
    const bDone = staging.createOrAppendBatch({ entryIds: subCompletedBatch.entryIds });
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'ingested', completed_at = ? WHERE batch_id = ?`).run(now, bDone.batch.id);
    db.prepare(`UPDATE upstream_staging_batches SET status = 'completed', updated_at = ? WHERE id = ?`).run(now, bDone.batch.id);
    expect(radar.deleteSubscription(subCompletedBatch.subscriptionId).deleted).toBe(true);
    const doneBatchAfter = db
      .prepare('SELECT status FROM upstream_staging_batches WHERE id = ?')
      .get(bDone.batch.id) as { status: string };
    expect(doneBatchAfter.status).toBe('completed');

    // 5) M-01: batchDeleteSubscriptions with explicit `source` rejects cross-source IDs atomically (0 rows deleted), then succeeds for matching source!
    const { creatorId: cScopeA } = seedCreator('SynthScopeRosterA');
    const { creatorId: cScopeB } = seedCreator('SynthScopeRosterB');
    const subEcytt = seedSubscription({
      creatorId: cScopeA,
      source: 'ecytt',
      wpPostId: 9105,
      entries: [{ entryKey: 'ord:50', sourceOrder: 50, cleanTitle: 'Scope Ecytt' }]
    });
    const subCostuan = seedSubscription({
      creatorId: cScopeB,
      source: 'costuan',
      wpPostId: 9106,
      entries: [{ entryKey: 'ord:60', sourceOrder: 60, cleanTitle: 'Scope Costuan' }]
    });
    try {
      radar.batchDeleteSubscriptions({
        subscriptionIds: [subEcytt.subscriptionId, subCostuan.subscriptionId],
        source: 'costuan'
      });
      expect.fail('Expected 400 SOURCE_MISMATCH');
    } catch (err) {
      expect(err).toMatchObject({ status: 400, code: 'SOURCE_MISMATCH' });
    }
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM upstream_subscriptions WHERE id IN (?, ?)').get(subEcytt.subscriptionId, subCostuan.subscriptionId) as { n: number }).n
    ).toBe(2);

    const scopedRes = radar.batchDeleteSubscriptions({
      subscriptionIds: [subCostuan.subscriptionId],
      source: 'costuan'
    });
    expect(scopedRes.deletedCount).toBe(1);
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM upstream_subscriptions WHERE id = ?').get(subEcytt.subscriptionId) as { n: number }).n
    ).toBe(1);
  });

  it('[Goal 2.1 · R78-05] matches bounded unique fallback archives end-to-end for costuan & ecytt and fails CLOSED on multi-file or multi-task ambiguity', async () => {
    // Pure matcher symmetry matrix (mirrors CosGalleryUpstreamStager core.js)
    expect(extractBoundedStagingArchiveOrder('costuan', '7.zip')).toBe(7);
    expect(extractBoundedStagingArchiveOrder('costuan', '007.rar')).toBe(7);
    expect(extractBoundedStagingArchiveOrder('costuan', '0007.7z')).toBe(7);
    expect(extractBoundedStagingArchiveOrder('costuan', '007')).toBeNull(); // costuan requires archive extension
    expect(extractBoundedStagingArchiveOrder('costuan', '007-extra.7z')).toBeNull();
    expect(extractBoundedStagingArchiveOrder('ecytt', '007')).toBe(7);
    expect(extractBoundedStagingArchiveOrder('ecytt', '007.7z')).toBe(7);
    expect(extractBoundedStagingArchiveOrder('ecytt', '7.zip')).toBe(7);
    expect(extractBoundedStagingArchiveOrder('ecytt', '007.txt')).toBeNull();
    expect(matchBoundedStagingArchiveFilename('costuan', 7, '7.zip')).toBe(true);
    expect(matchBoundedStagingArchiveFilename('costuan', 7, '008.zip')).toBe(false);
    expect(matchBoundedStagingArchiveFilename('ecytt', 7, '7.rar')).toBe(true);

    const db = manager.connection;
    const staging = new UpstreamStagingService(db, galleryRoot);
    const { creatorId } = seedCreator('SynthFallbackCreator', { withOwnedWork: true });

    const subCostuan = seedSubscription({
      creatorId,
      source: 'costuan',
      wpPostId: 9201,
      entries: [
        { entryKey: 'ord:7', sourceOrder: 7, cleanTitle: 'Costuan Zip Fallback Set' },
        { entryKey: 'ord:8', sourceOrder: 8, cleanTitle: 'Costuan Multi-File Ambiguous Set' }
      ]
    });
    const subEcytt = seedSubscription({
      creatorId,
      source: 'ecytt',
      wpPostId: 9202,
      entries: [{ entryKey: 'ord:9', sourceOrder: 9, cleanTitle: 'Ecytt Ext Fallback Set' }]
    });

    const batchRes = staging.createOrAppendBatch({
      entryIds: [subCostuan.entryIds[0]!, subCostuan.entryIds[1]!, subEcytt.entryIds[0]!]
    });
    const batchId = batchRes.batch.id;
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'staged' WHERE batch_id = ?`).run(batchId);

    const tasks = db
      .prepare('SELECT id, source, source_order, expected_remote_filename FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY id ASC')
      .all(batchId) as Array<{ id: number; source: string; source_order: number; expected_remote_filename: string }>;
    const taskCostuan7 = tasks.find((t) => t.source === 'costuan' && t.source_order === 7)!;
    const taskCostuan8 = tasks.find((t) => t.source === 'costuan' && t.source_order === 8)!;
    const taskEcytt9 = tasks.find((t) => t.source === 'ecytt' && t.source_order === 9)!;
    expect(taskCostuan7.expected_remote_filename).toBe('007.7z');
    expect(taskEcytt9.expected_remote_filename).toBe('009');

    const costuanDir = path.join(unpackInboxRoot, batchId, 'costuan__SynthFallbackCreator');
    const ecyttDir = path.join(unpackInboxRoot, batchId, 'ecytt__SynthFallbackCreator');
    await fs.mkdir(costuanDir, { recursive: true });
    await fs.mkdir(ecyttDir, { recursive: true });

    // Unique fallback files: 7.zip for costuan 007.7z; 009.7z for ecytt 009
    const costuan7ZipPath = path.join(costuanDir, '7.zip');
    const ecytt97zPath = path.join(ecyttDir, '009.7z');
    await fs.writeFile(costuan7ZipPath, VALID_ZIP_HEADER);
    await fs.writeFile(ecytt97zPath, VALID_7Z_HEADER);

    // Multi-file collision for costuan task #8: BOTH exact 008.7z AND fallback 8.rar exist!
    const costuan8ExactPath = path.join(costuanDir, '008.7z');
    const costuan8FallbackPath = path.join(costuanDir, '8.rar');
    await fs.writeFile(costuan8ExactPath, VALID_7Z_HEADER);
    await fs.writeFile(costuan8FallbackPath, VALID_RAR_HEADER);

    const unpacker = makeUnpacker({
      '7.zip': 'NO.007 Costuan Zip Set',
      '009.7z': 'NO.009 Ecytt Ext Set'
    });

    const scan = await unpacker.scanInbox();
    expect(scan.stagingItems.map((i) => ({ taskId: i.stagingTaskId, name: i.archiveName })).sort((a, b) => a.taskId - b.taskId)).toEqual([
      { taskId: taskCostuan7.id, name: '7.zip' },
      { taskId: taskEcytt9.id, name: '009.7z' }
    ]);
    // Both 008.7z and 8.rar MUST fail closed into ambiguous manualItems (NEVER stagingItems!)
    const ambiguousFor8 = scan.manualItems.filter((i) => i.archiveName === '008.7z' || i.archiveName === '8.rar');
    expect(ambiguousFor8).toHaveLength(2);
    for (const item of ambiguousFor8) {
      expect(item.ambiguousTarget).toBe(true);
      expect(item.ambiguousTaskIds).toEqual([taskCostuan8.id]);
    }

    // Direct API staging unpack on either competing file for task #8 MUST throw 409 AMBIGUOUS_STAGING_TARGET!
    await expect(
      unpacker.unpackItem({ mode: 'staging', stagingTaskId: taskCostuan8.id, archivePath: costuan8ExactPath })
    ).rejects.toMatchObject({ status: 409, code: 'AMBIGUOUS_STAGING_TARGET' });
    await expect(
      unpacker.unpackItem({ mode: 'staging', stagingTaskId: taskCostuan8.id, archivePath: costuan8FallbackPath })
    ).rejects.toMatchObject({ status: 409, code: 'AMBIGUOUS_STAGING_TARGET' });

    // Unpacking the unique fallback archives succeeds end-to-end!
    const job7 = await unpacker.unpackItem({ mode: 'staging', stagingTaskId: taskCostuan7.id, archivePath: costuan7ZipPath });
    expect(job7.status).toBe('unpacked');
    expect(job7.stagingTaskId).toBe(taskCostuan7.id);
    const job9 = await unpacker.unpackItem({ mode: 'staging', stagingTaskId: taskEcytt9.id, archivePath: ecytt97zPath });
    expect(job9.status).toBe('unpacked');
    expect(job9.stagingTaskId).toBe(taskEcytt9.id);

    // Multi-task ambiguity: add a second non-cancelled task (status='failed') with same source_order=7 -> direct unpack fails 409!
    const now = new Date().toISOString();
    const extraEntryId = Number(
      db
        .prepare(
          `INSERT INTO upstream_catalog_entries (
             subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title,
             is_active, first_seen_at, last_seen_at, content_hash
           ) VALUES (?, 'costuan', 'ord:7#c:dup', 7, 'NO.007', 'NO.007 Dup', 'Dup', 1, ?, ?, 'h-dup7')`
        )
        .run(subCostuan.subscriptionId, now, now).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO upstream_staging_tasks (
         batch_id, subscription_id, entry_id, creator_id, source, source_collection_id,
         source_order, expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'costuan', 'post:9201', 7, '7.zip', ?, 'failed', ?, ?)`
    ).run(batchId, subCostuan.subscriptionId, extraEntryId, creatorId, `${batchId}/costuan__SynthFallbackCreator`, now, now);
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'staged' WHERE id = ?`).run(taskCostuan7.id);
    const scanMultiTask = await unpacker.scanInbox();
    expect(scanMultiTask.stagingItems.some((i) => i.archiveName === '7.zip')).toBe(false);
    const ambig7 = scanMultiTask.manualItems.find((i) => i.archiveName === '7.zip');
    expect(ambig7?.ambiguousTarget).toBe(true);
    await expect(
      unpacker.unpackItem({ mode: 'staging', stagingTaskId: taskCostuan7.id, archivePath: costuan7ZipPath })
    ).rejects.toMatchObject({ status: 409, code: 'AMBIGUOUS_STAGING_TARGET' });
  });

  it('[Goal 2.2 · R78-06] excludes unnumbered entries from automated staging while keeping them in netMissing, preserving NO.000 & manual unpack', async () => {
    const db = manager.connection;
    const radar = new UpstreamRadarService(db);
    const staging = new UpstreamStagingService(db, galleryRoot);
    const { creatorId } = seedCreator('SynthUnnumberedCreator', { withOwnedWork: true });
    const sub = seedSubscription({
      creatorId,
      source: 'costuan',
      wpPostId: 9301,
      entries: [
        { entryKey: 'unnum:abc12345', sourceOrder: null, sourceOrderLabel: null, cleanTitle: 'Special Bonus Photobook' },
        { entryKey: 'ord:0', sourceOrder: 0, sourceOrderLabel: 'NO.000', cleanTitle: 'Zero Prologue Set' },
        { entryKey: 'ord:12', sourceOrder: 12, cleanTitle: 'Regular Numbered Set' }
      ]
    });
    const [unnumId, zeroId, ord12Id] = sub.entryIds as [number, number, number];

    // 1) Visible in reconciliation netMissing & pending-feed
    const rec = radar.getCreatorReconciliation(creatorId, 'costuan');
    expect(rec.buckets.netMissing.map((e) => e.entryId)).toContain(unnumId);
    const feed = radar.getPendingFeed({ source: 'costuan' });
    expect(feed.creators[0]!.entries.map((e) => e.entryId)).toContain(unnumId);

    // 2) Direct deriveExpectedRemoteFilename fails closed on null, succeeds on 0!
    expect(() => deriveExpectedRemoteFilename('costuan', null, 'unnum:abc12345')).toThrowError(/无编号/);
    expect(deriveExpectedRemoteFilename('costuan', 0, 'ord:0')).toBe('000.7z');
    expect(deriveExpectedRemoteFilename('ecytt', 0, 'ord:0')).toBe('000');

    // 3) Enqueuing ONLY unnumbered throws 400 NO_ELIGIBLE_ENTRIES and creates 0 batches!
    try {
      staging.createOrAppendBatch({ entryIds: [unnumId] });
      expect.fail('Expected 400 NO_ELIGIBLE_ENTRIES for unnumbered-only batch');
    } catch (err) {
      expect(err).toMatchObject({ status: 400, code: 'NO_ELIGIBLE_ENTRIES' });
    }
    expect(staging.listBatches()).toHaveLength(0);

    // 4) Mixed entryIds [unnum, ord:0] -> skips unnumbered, stages NO.000 cleanly!
    const mixedRes = staging.createOrAppendBatch({ entryIds: [unnumId, zeroId] });
    expect(mixedRes.createdCount).toBe(1);
    expect(mixedRes.skippedUnnumberedCount).toBe(1);
    expect(
      (db.prepare('SELECT expected_remote_filename FROM upstream_staging_tasks WHERE batch_id = ?').get(mixedRes.batch.id) as {
        expected_remote_filename: string;
      }).expected_remote_filename
    ).toBe('000.7z');

    // 5) subscriptionIds mode skips unnumbered & already-active NO.000, stages ord:12!
    const subRes = staging.createOrAppendBatch({ subscriptionIds: [sub.subscriptionId], batchId: mixedRes.batch.id });
    expect(subRes.createdCount).toBe(1);
    expect(subRes.skippedUnnumberedCount).toBe(1);
    expect(ord12Id).toBeGreaterThan(0);

    // 6) Unnumbered entry remains usable for manual unpack!
    const manualArchivePath = path.join(unpackInboxRoot, 'manual', 'bonus.7z');
    await fs.mkdir(path.dirname(manualArchivePath), { recursive: true });
    await fs.writeFile(manualArchivePath, VALID_7Z_HEADER);
    const unpacker = makeUnpacker({ 'bonus.7z': 'Special Bonus Photobook' });
    const manualJob = await unpacker.unpackItem({
      mode: 'manual',
      archivePath: manualArchivePath,
      source: 'costuan',
      creatorId,
      entryId: unnumId
    });
    expect(manualJob.status).toBe('unpacked');
    expect(manualJob.entryId).toBe(unnumId);
  });

  it('[Goal 2.3 · R78-07a + M-05] claimForBridge cancels head stale tasks & advances without HOL blocking; retryTasks cancels clean stale tasks without reopening closed batches & preserves M-05 guards; eager cancel on ignore/confirm/admission', async () => {
    const db = manager.connection;
    const now = new Date().toISOString();
    const radar = new UpstreamRadarService(db);
    const staging = new UpstreamStagingService(db, galleryRoot);

    const { creatorId: cHead, workId: wHead, localWorkId: lwHead } = seedCreator('SynthHeadStale', { withOwnedWork: true });
    const { creatorId: cTail } = seedCreator('SynthTailHealthy', { withOwnedWork: true });

    const subHead = seedSubscription({
      creatorId: cHead,
      source: 'ecytt',
      wpPostId: 9401,
      entries: [
        { entryKey: 'ord:101', sourceOrder: 101, cleanTitle: 'Will Be Inactive' },
        { entryKey: 'ord:102', sourceOrder: 102, cleanTitle: 'Will Be Ignored' },
        { entryKey: 'ord:103', sourceOrder: 103, cleanTitle: 'Will Be Fulfilled' }
      ]
    });
    const subTail = seedSubscription({
      creatorId: cTail,
      source: 'ecytt',
      wpPostId: 9402,
      entries: [{ entryKey: 'ord:201', sourceOrder: 201, cleanTitle: 'Healthy Tail Set' }]
    });

    const b1 = staging.createOrAppendBatch({ entryIds: subHead.entryIds, batchId: '2026-12-19-b1' });
    const b2 = staging.createOrAppendBatch({ entryIds: subTail.entryIds, batchId: '2026-12-19-b2' });

    // Mutate Head batch entries into stale states via DB (simulating concurrent sync/fulfillment before claim)
    db.prepare('UPDATE upstream_catalog_entries SET is_active = 0 WHERE id = ?').run(subHead.entryIds[0]!);
    db.prepare('UPDATE upstream_catalog_entries SET metadata_json = ? WHERE id = ?').run(
      JSON.stringify({ ignoredAt: now, ignoredReason: 'test' }),
      subHead.entryIds[1]!
    );
    // Authoritatively fulfill entry 103
    const colId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_collections (creator_id, source, source_collection_id, title, observed_at, is_active, created_at, updated_at)
           VALUES (?, 'ecytt', 'post:9401', 'Synth Collection 9401', ?, 1, ?, ?)`
        )
        .run(cHead, now, now, now).lastInsertRowid
    );
    const swId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_source_works (
             work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at
           ) VALUES (?, ?, 'ecytt', 'ord:103', 103, 'Will Be Fulfilled', 1, ?, ?)`
        )
        .run(wHead!, colId, now, now).lastInsertRowid
    );
    new WorkIdentityService(db).bindSource({
      workId: wHead!,
      collectionId: colId,
      sourceWorkId: 'ord:103',
      reason: 'test authoritative bind',
      key: 'bind-r78-07a-103'
    });
    new ArchiveLocalFulfillmentService(db).accept({
      decisionKey: 'dec-r78-07a-103',
      sourceWorkId: swId,
      localWorkId: lwHead!,
      taskIds: [],
      reason: 'test authoritative fulfillment',
      preverifiedOnlineLocalWorkId: lwHead!
    });

    // Single claimForBridge call MUST cancel all 3 stale tasks in b1, mark b1 cancelled, AND claim b2!
    volumeRegistryService.resetForTest(db);
    const claimed = staging.claimForBridge({ workerId: 'worker-hol-test', sources: ['ecytt'] });
    expect(claimed).not.toBeNull();
    expect(claimed!.batch.id).toBe(b2.batch.id);
    expect(claimed!.items).toHaveLength(1);
    expect(claimed!.items[0]!.entryId).toBe(subTail.entryIds[0]!);

    const b1After = staging.getBatch(b1.batch.id)!;
    expect(b1After.status).toBe('cancelled');
    expect(b1After.counts.cancelled).toBe(3);

    // retryTasks on non-terminal 'staged' batch: clean failed stale task gets auto-cancelled without reopening,
    // while M-05 unresolved save-intent task stays protected!
    const { creatorId: cRetry } = seedCreator('SynthRetryStale', { withOwnedWork: true });
    const subRetry = seedSubscription({
      creatorId: cRetry,
      source: 'ecytt',
      wpPostId: 9403,
      entries: [
        { entryKey: 'ord:301', sourceOrder: 301, cleanTitle: 'Stale Clean Failed' },
        { entryKey: 'ord:302', sourceOrder: 302, cleanTitle: 'Stale With Unresolved Intent' },
        { entryKey: 'ord:303', sourceOrder: 303, cleanTitle: 'Staged Sibling' }
      ]
    });
    const bRetry = staging.createOrAppendBatch({ entryIds: subRetry.entryIds, batchId: '2026-12-19-b3' });
    const retryTaskRows = db
      .prepare('SELECT id, entry_id FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY id ASC')
      .all(bRetry.batch.id) as Array<{ id: number; entry_id: number }>;
    const tCleanStale = retryTaskRows[0]!.id;
    const tIntentStale = retryTaskRows[1]!.id;
    const tStagedSibling = retryTaskRows[2]!.id;
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'failed', last_error = 'net err' WHERE id = ?`).run(tCleanStale);
    db.prepare(
      `UPDATE upstream_staging_tasks SET status = 'failed', claimed_by = 'w1', claimed_at = ?, intent_token = 'tok-keep', intent_at = ?, staged_at = NULL WHERE id = ?`
    ).run(now, now, tIntentStale);
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'staged', staged_at = ? WHERE id = ?`).run(now, tStagedSibling);
    db.prepare(`UPDATE upstream_staging_batches SET status = 'staged' WHERE id = ?`).run(bRetry.batch.id);
    db.prepare('UPDATE upstream_catalog_entries SET is_active = 0 WHERE id IN (?, ?)').run(
      subRetry.entryIds[0]!,
      subRetry.entryIds[1]!
    );

    const retryRes = staging.retryTasks({ taskIds: [tCleanStale, tIntentStale] });
    expect(retryRes.retriedCount).toBe(0);
    expect(retryRes.cancelledStaleCount).toBe(1);
    expect(retryRes.cancelledStaleTaskIds).toEqual([tCleanStale]);
    expect(retryRes.skippedUnresolvedIntentCount).toBe(1);
    expect(retryRes.skippedUnresolvedIntentTaskIds).toEqual([tIntentStale]);
    expect(
      (db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(tCleanStale) as { status: string }).status
    ).toBe('cancelled');
    expect(
      (db.prepare('SELECT status, intent_token FROM upstream_staging_tasks WHERE id = ?').get(tIntentStale) as {
        status: string;
        intent_token: string | null;
      })
    ).toEqual({ status: 'failed', intent_token: 'tok-keep' });

    // P1-3: Terminal 'completed' and 'cancelled' batches MUST NEVER be reopened by retryTasks (neither Path A nor Path B)!
    const { creatorId: cTerm } = seedCreator('SynthTerminalRetry', { withOwnedWork: true });
    const subTerm = seedSubscription({
      creatorId: cTerm,
      source: 'ecytt',
      wpPostId: 9409,
      entries: [
        { entryKey: 'ord:351', sourceOrder: 351, cleanTitle: 'Completed Healthy Fail' },
        { entryKey: 'ord:352', sourceOrder: 352, cleanTitle: 'Completed Expired Claim' },
        { entryKey: 'ord:353', sourceOrder: 353, cleanTitle: 'Cancelled Healthy Fail' }
      ]
    });
    const expiredAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const bCompleted = staging.createOrAppendBatch({ entryIds: [subTerm.entryIds[0]!, subTerm.entryIds[1]!], batchId: '2026-12-19-b-comp' });
    const compTasks = db
      .prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY id ASC')
      .all(bCompleted.batch.id) as Array<{ id: number }>;
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'failed', last_error = 'err' WHERE id = ?`).run(compTasks[0]!.id);
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'claimed', claimed_by = 'w-old', claimed_at = ? WHERE id = ?`).run(
      expiredAt,
      compTasks[1]!.id
    );
    db.prepare(`UPDATE upstream_staging_batches SET status = 'completed' WHERE id = ?`).run(bCompleted.batch.id);

    const bCancelled = staging.createOrAppendBatch({ entryIds: [subTerm.entryIds[2]!], batchId: '2026-12-19-b-canc' });
    const cancTask = db
      .prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ?')
      .get(bCancelled.batch.id) as { id: number };
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'failed', last_error = 'err' WHERE id = ?`).run(cancTask.id);
    db.prepare(`UPDATE upstream_staging_batches SET status = 'cancelled' WHERE id = ?`).run(bCancelled.batch.id);

    const termRetryByIds = staging.retryTasks({
      taskIds: [compTasks[0]!.id, compTasks[1]!.id, cancTask.id],
      releaseStuckClaims: true
    });
    expect(termRetryByIds.retriedCount).toBe(0);
    expect(termRetryByIds.cancelledStaleCount ?? 0).toBe(0);
    expect(staging.getBatch(bCompleted.batch.id)!.status).toBe('completed');
    expect(staging.getBatch(bCancelled.batch.id)!.status).toBe('cancelled');

    const termRetryByBatch = staging.retryTasks({ batchId: bCompleted.batch.id, releaseStuckClaims: true });
    expect(termRetryByBatch.retriedCount).toBe(0);
    expect(staging.getBatch(bCompleted.batch.id)!.status).toBe('completed');

    // Path A direct check: refreshUpstreamStagingBatchStatusInTx MUST NEVER downgrade 'completed' -> 'open'
    refreshUpstreamStagingBatchStatusInTx(db, bCompleted.batch.id, now);
    expect(staging.getBatch(bCompleted.batch.id)!.status).toBe('completed');

    // Eager pre-staging cancellation on ignoreEntries (preserves claimed/intent task while cancelling pending!)
    const { creatorId: cEager } = seedCreator('SynthEagerCancel', { withOwnedWork: true });
    const subEager = seedSubscription({
      creatorId: cEager,
      source: 'ecytt',
      wpPostId: 9404,
      entries: [
        { entryKey: 'ord:401', sourceOrder: 401, cleanTitle: 'Eager Pending' },
        { entryKey: 'ord:402', sourceOrder: 402, cleanTitle: 'Eager Claimed' }
      ]
    });
    const bEager = staging.createOrAppendBatch({ entryIds: subEager.entryIds, batchId: '2026-12-19-b4' });
    const eagerTasks = db
      .prepare('SELECT id, entry_id FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY id ASC')
      .all(bEager.batch.id) as Array<{ id: number; entry_id: number }>;
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'claimed', claimed_by = 'w2', claimed_at = ? WHERE id = ?`).run(
      now,
      eagerTasks[1]!.id
    );
    radar.ignoreEntries(cEager, { source: 'ecytt', entryIds: subEager.entryIds });
    expect(
      (db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(eagerTasks[0]!.id) as { status: string }).status
    ).toBe('cancelled');
    expect(
      (db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(eagerTasks[1]!.id) as { status: string }).status
    ).toBe('claimed');

    // Eager pre-staging cancellation on confirmLegacyLocalCoverageBatch
    const { creatorId: cConfirm, localWorkId: lwConfirm } = seedCreator('SynthEagerConfirm', {
      withOwnedWork: true,
      workTitle: 'NO.450 Already Owned Confirm'
    });
    const subConfirm = seedSubscription({
      creatorId: cConfirm,
      source: 'ecytt',
      wpPostId: 9406,
      entries: [{ entryKey: 'ord:450', sourceOrder: 450, cleanTitle: 'Already Owned Confirm' }]
    });
    const entry450 = subConfirm.entryIds[0]!;
    db.prepare(
      `INSERT INTO upstream_staging_batches (id, cloud_root_path, local_unpack_inbox_root, status, created_at, updated_at)
       VALUES ('2026-12-19-b6', '我的网盘/cos待入库总汇', ?, 'open', ?, ?)`
    ).run(unpackInboxRoot, now, now);
    const confirmPendingTaskId = Number(
      db
        .prepare(
          `INSERT INTO upstream_staging_tasks (
             batch_id, subscription_id, entry_id, creator_id, source, source_collection_id,
             source_order, expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
           ) VALUES ('2026-12-19-b6', ?, ?, ?, 'ecytt', 'post:9406', 450, '450', '2026-12-19-b6/ecytt__SynthEagerConfirm', 'pending', ?, ?)`
        )
        .run(subConfirm.subscriptionId, entry450, cConfirm, now, now).lastInsertRowid
    );
    radar.confirmLegacyLocalCoverageBatch(cConfirm, {
      source: 'ecytt',
      requestKey: 'req-eager-confirm-450',
      items: [{ entryId: entry450, localWorkId: lwConfirm! }]
    });
    expect(
      (db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(confirmPendingTaskId) as { status: string }).status
    ).toBe('cancelled');
    expect(staging.getBatch('2026-12-19-b6')!.status).toBe('cancelled');

    // Eager pre-staging cancellation on LocalFolderAdmissionService fulfillment:
    // Manual unpack completes admission -> cancels any leftover pre-staging pending task for that same entry!
    const { creatorId: cAdmit } = seedCreator('SynthEagerAdmit', { withOwnedWork: true });
    const subAdmit = seedSubscription({
      creatorId: cAdmit,
      source: 'ecytt',
      wpPostId: 9405,
      entries: [{ entryKey: 'ord:501', sourceOrder: 501, cleanTitle: 'Manual Admit Set' }]
    });
    const entry501 = subAdmit.entryIds[0]!;
    const manualZip = path.join(unpackInboxRoot, 'manual', '501.7z');
    await fs.mkdir(path.dirname(manualZip), { recursive: true });
    await fs.writeFile(manualZip, VALID_7Z_HEADER);
    const unpacker = makeUnpacker({ '501.7z': 'NO.501 Manual Admit Set' });
    const manualJob = await unpacker.unpackItem({
      mode: 'manual',
      archivePath: manualZip,
      source: 'ecytt',
      creatorId: cAdmit,
      entryId: entry501
    });
    expect(manualJob.status).toBe('unpacked');
    // Insert a pre-staging pending task for the same entry directly to verify admission eagerly cancels it
    db.prepare(
      `INSERT INTO upstream_staging_batches (id, cloud_root_path, local_unpack_inbox_root, status, created_at, updated_at)
       VALUES ('2026-12-19-b5', '我的网盘/cos待入库总汇', ?, 'open', ?, ?)`
    ).run(unpackInboxRoot, now, now);
    const pendingTaskId = Number(
      db
        .prepare(
          `INSERT INTO upstream_staging_tasks (
             batch_id, subscription_id, entry_id, creator_id, source, source_collection_id,
             source_order, expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
           ) VALUES ('2026-12-19-b5', ?, ?, ?, 'ecytt', 'post:9405', 501, '501', '2026-12-19-b5/ecytt__SynthEagerAdmit', 'pending', ?, ?)`
        )
        .run(subAdmit.subscriptionId, entry501, cAdmit, now, now).lastInsertRowid
    );

    const admissionEngine = new LocalFolderAdmissionService(db, galleryRoot, {
      recycler: {
        recycle: async (target) => {
          await fs.rm(target, { force: true });
        }
      }
    });
    const webSvc = new LocalAdmissionWebService(db, galleryRoot, admissionEngine);
    const preview = await webSvc.preview({
      creatorId: cAdmit,
      parent: manualJob.waitingParentName!,
      directories: [manualJob.waitingWorkDirName!],
      acceptExistingVersion: true
    });
    await webSvc.execute(preview.id, {
      requestKey: 'req-eager-admit-501',
      confirmed: true,
      acceptExistingVersion: true,
      actions: preview.items.map((item) => ({
        key: item.key,
        action: 'new' as const,
        approvedAds: [],
        acceptSourceIds: []
      }))
    });
    await webSvc.waitForIdle();
    expect(webSvc.get(preview.id).state).toBe('completed');

    expect(
      (db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(pendingTaskId) as { status: string }).status
    ).toBe('cancelled');
    expect(staging.getBatch('2026-12-19-b5')!.status).toBe('cancelled');
  });

  it('[Goal 2.4 · R78-08 + M-04] unifies manual unpack occupancy across radar, pending-feed, pipeline, peer dedup & reverse 409 manual unpack guard', async () => {
    const db = manager.connection;
    const now = new Date().toISOString();
    const radar = new UpstreamRadarService(db);
    const staging = new UpstreamStagingService(db, galleryRoot);

    const { creatorId } = seedCreator('SynthDualOccupancy', { withOwnedWork: true });
    const subEcytt = seedSubscription({
      creatorId,
      source: 'ecytt',
      wpPostId: 9501,
      entries: [
        { entryKey: 'ord:11', sourceOrder: 11, cleanTitle: 'Cherry Blossom Maid' },
        { entryKey: 'ord:12', sourceOrder: 12, cleanTitle: 'Ordinary Failed Retryable' },
        { entryKey: 'ord:13', sourceOrder: 13, cleanTitle: 'Staged Reverse Guard Set' }
      ]
    });
    const subCostuan = seedSubscription({
      creatorId,
      source: 'costuan',
      wpPostId: 9502,
      entries: [{ entryKey: 'ord:11', sourceOrder: 11, cleanTitle: 'Cherry Blossom Maid' }]
    });
    const [e11, e12, e13] = subEcytt.entryIds as [number, number, number];
    const [c11] = subCostuan.entryIds as [number];

    // 1) Manual unpack e11 -> status='unpacked'
    const zip11 = path.join(unpackInboxRoot, 'manual', '011.7z');
    await fs.mkdir(path.dirname(zip11), { recursive: true });
    await fs.writeFile(zip11, VALID_7Z_HEADER);
    const unpacker = makeUnpacker({ '011.7z': 'NO.011 Cherry Blossom Maid' });
    const job11 = await unpacker.unpackItem({
      mode: 'manual',
      archivePath: zip11,
      source: 'ecytt',
      creatorId,
      entryId: e11
    });
    expect(job11.status).toBe('unpacked');

    // Insert an ordinary failed manual unpack job on e12 (PASSWORD_INVALID) -> must NOT occupy e12!
    db.prepare(
      `INSERT INTO upstream_unpack_jobs (
         staging_task_id, subscription_id, entry_id, creator_id, source,
         source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
         status, cleanup_status, error_code, error_detail, created_at, updated_at
       ) VALUES (NULL, ?, ?, ?, 'ecytt', 'X:/manual/012.7z', '012.7z', 100, 1700000000000, 'sha-12',
                 'failed', 'not_ready', 'PASSWORD_INVALID', 'wrong password', ?, ?)`
    ).run(subEcytt.subscriptionId, e12, creatorId, now, now);
    invalidateUpstreamRadarCache();

    // Pending feed hides e11, keeps e12 & e13; c11 on costuan carries hasInFlightPeerStaging=true with peer unpackStatus='unpacked'!
    const feed = radar.getPendingFeed({ excludeInFlight: true });
    const ecyttGroup = feed.creators.find((g) => g.source === 'ecytt')!;
    const costuanGroup = feed.creators.find((g) => g.source === 'costuan')!;
    expect(ecyttGroup.entries.map((e) => e.entryId)).toEqual([e13, e12]);
    const c11Feed = costuanGroup.entries.find((e) => e.entryId === c11)!;
    expect(c11Feed.hasInFlightPeerStaging).toBe(true);
    expect(c11Feed.peerMatches?.[0]).toMatchObject({ source: 'ecytt', entryId: e11, unpackStatus: 'unpacked' });

    // Pipeline: e11 is counted in Tab 3 (unpackedReadyCount=1) and NOT double-counted in Tab 1;
    // furthermore {e11, c11} form one cross-site cluster so unscheduledOwnedNetMissing = 2 ({e12}, {e13})!
    const summary = radar.getSummary();
    expect(summary.pipeline?.unpackedReadyCount).toBe(1);
    expect(summary.pipeline?.unscheduledOwnedNetMissing).toBe(2);

    // Enqueue e11 -> blocked (400 NO_ELIGIBLE_ENTRIES, 0 empty batches)!
    try {
      staging.createOrAppendBatch({ entryIds: [e11] });
      expect.fail('Expected e11 to be blocked by active manual unpack occupancy');
    } catch (err) {
      expect(err).toMatchObject({ status: 400, code: 'NO_ELIGIBLE_ENTRIES' });
    }
    expect(staging.listBatches()).toHaveLength(0);

    // Enqueue cross-site peer c11 -> blocked by 409 PEER_SOURCE_ALREADY_IN_FLIGHT with unpackStatus!
    try {
      staging.createOrAppendBatch({ entryIds: [c11] });
      expect.fail('Expected 409 PEER_SOURCE_ALREADY_IN_FLIGHT due to peer manual unpack');
    } catch (err) {
      expect(err).toMatchObject({ status: 409, code: 'PEER_SOURCE_ALREADY_IN_FLIGHT' });
      const details = (err as { details?: { skippedPeerInFlightEntries?: Array<{ peerMatches: Array<{ unpackStatus?: string }> }> } }).details;
      expect(details?.skippedPeerInFlightEntries?.[0]?.peerMatches?.[0]?.unpackStatus).toBe('unpacked');
    }

    // Ordinary failed manual job on e12 DOES allow staging & retrying!
    const batch12 = staging.createOrAppendBatch({ entryIds: [e12, e13] });
    expect(batch12.createdCount).toBe(2);

    // Reverse guard in SafeArchiveUnpacker.unpackItem(mode: 'manual'):
    // (a) e13 has active staging task -> throws 409 ENTRY_ALREADY_IN_STAGING
    const zip13 = path.join(unpackInboxRoot, 'manual', '013.7z');
    await fs.writeFile(zip13, VALID_7Z_HEADER);
    await expect(
      unpacker.unpackItem({ mode: 'manual', archivePath: zip13, source: 'ecytt', creatorId, entryId: e13 })
    ).rejects.toMatchObject({ status: 409, code: 'ENTRY_ALREADY_IN_STAGING' });

    // (b) e11 already has unpacked job -> second manual unpack throws 409 ENTRY_ALREADY_UNPACKING
    const zip11Second = path.join(unpackInboxRoot, 'manual', '011-copy.7z');
    await fs.writeFile(zip11Second, VALID_7Z_HEADER);
    await expect(
      unpacker.unpackItem({ mode: 'manual', archivePath: zip11Second, source: 'ecytt', creatorId, entryId: e11 })
    ).rejects.toMatchObject({ status: 409, code: 'ENTRY_ALREADY_UNPACKING' });

    // (c) Pure free manual unpack (entryId: null) stays allowed!
    const zipFree = path.join(unpackInboxRoot, 'manual', 'free.7z');
    await fs.writeFile(zipFree, VALID_7Z_HEADER);
    const freeJob = await unpacker.unpackItem({
      mode: 'manual',
      archivePath: zipFree,
      source: 'ecytt',
      creatorId,
      entryId: null
    });
    expect(freeJob.status).toBe('unpacked');
  });

  it('[Goal 2.5 · §9.2] createOrAppendBatch executes strictly ONE reconcileSubscriptionsBatch call across multi-creator dual-source entryIds & subscriptionIds with full peerMatches parity', () => {
    const db = manager.connection;
    const staging = new UpstreamStagingService(db, galleryRoot);

    const { creatorId: c1 } = seedCreator('SynthBatchPerfA', { withOwnedWork: true });
    const { creatorId: c2 } = seedCreator('SynthBatchPerfB', { withOwnedWork: true });
    const { creatorId: c3 } = seedCreator('SynthBatchPerfC', { withOwnedWork: true });

    const s1E = seedSubscription({
      creatorId: c1,
      source: 'ecytt',
      wpPostId: 9601,
      entries: [
        { entryKey: 'ord:1', sourceOrder: 1, cleanTitle: 'Shared Autumn Kimono' },
        { entryKey: 'ord:2', sourceOrder: 2, cleanTitle: 'Unique Ecytt Set A' }
      ]
    });
    const s1C = seedSubscription({
      creatorId: c1,
      source: 'costuan',
      wpPostId: 9602,
      entries: [{ entryKey: 'ord:1', sourceOrder: 1, cleanTitle: 'Shared Autumn Kimono' }]
    });
    const s2E = seedSubscription({
      creatorId: c2,
      source: 'ecytt',
      wpPostId: 9603,
      entries: [{ entryKey: 'ord:3', sourceOrder: 3, cleanTitle: 'Creator B Ecytt' }]
    });
    const s2C = seedSubscription({
      creatorId: c2,
      source: 'costuan',
      wpPostId: 9604,
      entries: [{ entryKey: 'ord:4', sourceOrder: 4, cleanTitle: 'Creator B Costuan' }]
    });
    const s3E = seedSubscription({
      creatorId: c3,
      source: 'ecytt',
      wpPostId: 9605,
      entries: [{ entryKey: 'ord:5', sourceOrder: 5, cleanTitle: 'Creator C Ecytt' }]
    });
    const s3C = seedSubscription({
      creatorId: c3,
      source: 'costuan',
      wpPostId: 9606,
      entries: [{ entryKey: 'ord:6', sourceOrder: 6, cleanTitle: 'Creator C Costuan' }]
    });

    const batchSpy = vi.spyOn(
      UpstreamRadarService.prototype as unknown as { reconcileSubscriptionsBatch: (...args: unknown[]) => unknown },
      'reconcileSubscriptionsBatch'
    );
    try {
      // 1) entryIds spanning 3 creators & 6 subscriptions (including cross-site duplicate c1 ord:1) -> strictly 1 batch call!
      const resEntries = staging.createOrAppendBatch({
        entryIds: [s1E.entryIds[0]!, s1C.entryIds[0]!, s2E.entryIds[0]!, s2C.entryIds[0]!, s3E.entryIds[0]!]
      });
      expect(batchSpy).toHaveBeenCalledTimes(1);
      // s1C ord:1 is intra-request peer-deduped against s1E ord:1!
      expect(resEntries.createdCount).toBe(4);
      expect(resEntries.skippedPeerInFlightCount).toBe(1);
      expect(resEntries.skippedPeerInFlightEntries[0]!.entryId).toBe(s1C.entryIds[0]!);

      // 2) subscriptionIds spanning 3 creators & 4 subscriptions -> strictly 1 batch call!
      batchSpy.mockClear();
      const resSubs = staging.createOrAppendBatch({
        subscriptionIds: [s1E.subscriptionId, s1C.subscriptionId, s2C.subscriptionId, s3C.subscriptionId],
        batchId: resEntries.batch.id
      });
      expect(batchSpy).toHaveBeenCalledTimes(1);
      // s1E ord:2 + s3C ord:6 created; s1C ord:1 skipped as peer-in-flight against s1E ord:1!
      expect(resSubs.createdCount).toBe(2);
      expect(resSubs.skippedPeerInFlightCount).toBe(1);
    } finally {
      batchSpy.mockRestore();
    }
  });

  it('[Round 2 · P1-2, P1-4, P2-4, P2-5, P2-6] manual unpack allows clean failed tasks vs blocks saveIntent/staged_at, claim/releaseStuckClaims respect local unpack occupancy, batchDelete is order-independent, standalone manual pipeline supersedes cleanly, and R78-05 boundary matrix holds', async () => {
    const db = manager.connection;
    const now = new Date().toISOString();
    const expiredAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const radar = new UpstreamRadarService(db);
    const staging = new UpstreamStagingService(db, galleryRoot);

    // --- 1. P1-2: mode:'manual' allows clean converged failed task, blocks failed+saveIntent & failed+staged_at ---
    const { creatorId: cFallback } = seedCreator('SynthManualFallback', { withOwnedWork: true });
    const subFallback = seedSubscription({
      creatorId: cFallback,
      source: 'ecytt',
      wpPostId: 9701,
      entries: [
        { entryKey: 'ord:601', sourceOrder: 601, cleanTitle: 'Clean Failed Fallback' },
        { entryKey: 'ord:602', sourceOrder: 602, cleanTitle: 'Intent Failed Blocked' },
        { entryKey: 'ord:603', sourceOrder: 603, cleanTitle: 'Staged Failed Blocked' }
      ]
    });
    const [eCleanFail, eIntentFail, eStagedFail] = subFallback.entryIds as [number, number, number];
    const bFallback = staging.createOrAppendBatch({ entryIds: subFallback.entryIds, batchId: '2026-12-19-fb' });
    const fbTasks = db
      .prepare('SELECT id, entry_id FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY id ASC')
      .all(bFallback.batch.id) as Array<{ id: number; entry_id: number }>;
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'failed', last_error = 'share 404' WHERE id = ?`).run(fbTasks[0]!.id);
    db.prepare(
      `UPDATE upstream_staging_tasks SET status = 'failed', claimed_by = 'w1', claimed_at = ?, intent_token = 'tok-fb', intent_at = ?, staged_at = NULL WHERE id = ?`
    ).run(now, now, fbTasks[1]!.id);
    db.prepare(
      `UPDATE upstream_staging_tasks SET status = 'failed', staged_at = ?, last_error = 'post-stage fail' WHERE id = ?`
    ).run(now, fbTasks[2]!.id);

    const fbDir = path.join(unpackInboxRoot, 'manual-fb');
    await fs.mkdir(fbDir, { recursive: true });
    const zip601 = path.join(fbDir, '601.7z');
    const zip602 = path.join(fbDir, '602.7z');
    const zip603 = path.join(fbDir, '603.7z');
    await fs.writeFile(zip601, VALID_7Z_HEADER);
    await fs.writeFile(zip602, VALID_7Z_HEADER);
    await fs.writeFile(zip603, VALID_7Z_HEADER);
    const fbUnpacker = makeUnpacker({
      '601.7z': 'NO.601 Clean Failed Fallback',
      '602.7z': 'NO.602 Intent Failed Blocked',
      '603.7z': 'NO.603 Staged Failed Blocked'
    });

    // Clean failed staging task MUST allow manual fallback unpack!
    const okFallbackJob = await fbUnpacker.unpackItem({
      mode: 'manual',
      archivePath: zip601,
      source: 'ecytt',
      creatorId: cFallback,
      entryId: eCleanFail
    });
    expect(okFallbackJob.status).toBe('unpacked');

    // Failed task with unresolved save intent MUST still throw 409 ENTRY_ALREADY_IN_STAGING
    await expect(
      fbUnpacker.unpackItem({ mode: 'manual', archivePath: zip602, source: 'ecytt', creatorId: cFallback, entryId: eIntentFail })
    ).rejects.toMatchObject({ status: 409, code: 'ENTRY_ALREADY_IN_STAGING' });

    // Failed task with staged_at IS NOT NULL MUST still throw 409 ENTRY_ALREADY_IN_STAGING
    await expect(
      fbUnpacker.unpackItem({ mode: 'manual', archivePath: zip603, source: 'ecytt', creatorId: cFallback, entryId: eStagedFail })
    ).rejects.toMatchObject({ status: 409, code: 'ENTRY_ALREADY_IN_STAGING' });

    // --- 2. P1-4: claimForBridge (mixed same-sub stale + occupied manual unpack + healthy) & releaseStuckClaims ---
    const { creatorId: cMix } = seedCreator('SynthClaimMix', { withOwnedWork: true });
    const subMix = seedSubscription({
      creatorId: cMix,
      source: 'ecytt',
      wpPostId: 9702,
      entries: [
        { entryKey: 'ord:701', sourceOrder: 701, cleanTitle: 'Ignored Stale In Sub' },
        { entryKey: 'ord:702', sourceOrder: 702, cleanTitle: 'Manual Occupied In Sub' },
        { entryKey: 'ord:703', sourceOrder: 703, cleanTitle: 'Healthy In Sub' },
        { entryKey: 'ord:704', sourceOrder: 704, cleanTitle: 'Expired Claim Manual Occupied' }
      ]
    });
    const [e701, e702, e703, e704] = subMix.entryIds as [number, number, number, number];
    const bMix = staging.createOrAppendBatch({ entryIds: subMix.entryIds, batchId: '2026-12-19-mix' });
    const mixTasks = db
      .prepare('SELECT id, entry_id FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY id ASC')
      .all(bMix.batch.id) as Array<{ id: number; entry_id: number }>;

    // Make e701 ignored in metadata, insert active manual unpack on e702 & e704, make t704 an expired claim (no intent)
    db.prepare(`UPDATE upstream_catalog_entries SET metadata_json = ? WHERE id = ?`).run(
      JSON.stringify({ ignoredAt: now }),
      e701
    );
    db.prepare(
      `INSERT INTO upstream_unpack_jobs (
         staging_task_id, subscription_id, entry_id, creator_id, source,
         source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
         status, cleanup_status, created_at, updated_at
       ) VALUES (NULL, ?, ?, ?, 'ecytt', 'X:/m/702.7z', '702.7z', 100, 1700000000000, 'sha-702', 'unpacked', 'not_ready', ?, ?)`
    ).run(subMix.subscriptionId, e702, cMix, now, now);
    db.prepare(
      `INSERT INTO upstream_unpack_jobs (
         staging_task_id, subscription_id, entry_id, creator_id, source,
         source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
         status, cleanup_status, created_at, updated_at
       ) VALUES (NULL, ?, ?, ?, 'ecytt', 'X:/m/704.7z', '704.7z', 100, 1700000000000, 'sha-704', 'unpacking', 'not_ready', ?, ?)`
    ).run(subMix.subscriptionId, e704, cMix, now, now);
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'claimed', claimed_by = 'w-stuck', claimed_at = ? WHERE id = ?`).run(
      expiredAt,
      mixTasks[3]!.id
    );

    // claimForBridge on mixed subscription: auto-cancels e701 (ignored) AND e702 (manual unpack occupied), claims ONLY e703!
    volumeRegistryService.resetForTest(db);
    const mixClaimed = staging.claimForBridge({ workerId: 'worker-mix', sources: ['ecytt'], batchId: bMix.batch.id });
    expect(mixClaimed).not.toBeNull();
    expect(mixClaimed!.items.map((i) => i.entryId)).toEqual([e703]);
    expect(
      (db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(mixTasks[0]!.id) as { status: string }).status
    ).toBe('cancelled');
    expect(
      (db.prepare('SELECT status, last_error FROM upstream_staging_tasks WHERE id = ?').get(mixTasks[1]!.id) as {
        status: string;
        last_error: string;
      })
    ).toMatchObject({ status: 'cancelled' });
    expect(
      (db.prepare('SELECT last_error FROM upstream_staging_tasks WHERE id = ?').get(mixTasks[1]!.id) as { last_error: string })
        .last_error
    ).toContain('STALE_ENTRY_LOCAL_UNPACK_OCCUPIED');

    // retryTasks({ releaseStuckClaims: true }) MUST NOT release expired claimed t704 while e704 is occupied by manual unpack!
    const stuckRes = staging.retryTasks({ taskIds: [mixTasks[3]!.id], releaseStuckClaims: true });
    expect(stuckRes.releasedStuckClaimCount).toBe(0);
    expect(stuckRes.retriedCount).toBe(0);
    expect(stuckRes.skippedConflictCount).toBe(1);
    expect(stuckRes.skippedConflictTaskIds).toEqual([mixTasks[3]!.id]);
    expect(
      (db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(mixTasks[3]!.id) as { status: string }).status
    ).toBe('claimed');

    // --- 3. P2-4: countStandaloneManualUnpackPipeline superseded by newer staging unpack job ---
    const { creatorId: cPipe } = seedCreator('SynthPipelineSupersede', { withOwnedWork: true });
    const subPipe = seedSubscription({
      creatorId: cPipe,
      source: 'ecytt',
      wpPostId: 9703,
      entries: [{ entryKey: 'ord:801', sourceOrder: 801, cleanTitle: 'Supersede Review Entry' }]
    });
    const e801 = subPipe.entryIds[0]!;
    const bPipe = staging.createOrAppendBatch({ entryIds: [e801], batchId: '2026-12-19-pipe' });
    const pipeTaskId = (
      db.prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ?').get(bPipe.batch.id) as { id: number }
    ).id;
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'ingested', completed_at = ? WHERE id = ?`).run(now, pipeTaskId);
    // Clean prior unpack rows to isolate standalone manual pipeline count
    db.prepare('DELETE FROM upstream_unpack_jobs').run();
    // Old manual UNPACK_PUBLISH_NEEDS_REVIEW (no live publishIntent)
    db.prepare(
      `INSERT INTO upstream_unpack_jobs (
         staging_task_id, subscription_id, entry_id, creator_id, source,
         source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
         status, cleanup_status, error_code, error_detail, created_at, updated_at
       ) VALUES (NULL, ?, ?, ?, 'ecytt', 'X:/m/801.7z', '801.7z', 100, 1700000000000, 'sha-801a',
                 'failed', 'not_ready', 'UNPACK_PUBLISH_NEEDS_REVIEW', 'old manual publish ambiguity', ?, ?)`
    ).run(subPipe.subscriptionId, e801, cPipe, now, now);
    expect(countStandaloneManualUnpackPipeline(db)).toEqual({ inFlightCount: 1, failedReviewCount: 1 });
    // Newer staging-linked unpack job supersedes the same entry_id -> MUST clear phantom Tab 2 count!
    db.prepare(
      `INSERT INTO upstream_unpack_jobs (
         staging_task_id, subscription_id, entry_id, creator_id, source,
         source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
         status, cleanup_status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'ecytt', 'X:/s/801.7z', '801.7z', 100, 1700000000000, 'sha-801b',
                 'ingested', 'recycled', ?, ?)`
    ).run(pipeTaskId, subPipe.subscriptionId, e801, cPipe, now, now);
    expect(countStandaloneManualUnpackPipeline(db)).toEqual({ inFlightCount: 0, failedReviewCount: 0 });

    // --- 4. P2-5: batchDeleteSubscriptions order-independence across PK orderings ---
    const { creatorId: cDelA } = seedCreator('SynthBatchDelA', { withOwnedWork: true });
    const { creatorId: cDelB } = seedCreator('SynthBatchDelB', { withOwnedWork: true });
    const { creatorId: cDelC } = seedCreator('SynthBatchDelC', { withOwnedWork: true });
    const { creatorId: cDelD } = seedCreator('SynthBatchDelD', { withOwnedWork: true });

    // Batch 1: S_failed.id < S_ingested.id
    const sFailFirst = seedSubscription({
      creatorId: cDelA,
      source: 'ecytt',
      wpPostId: 9711,
      entries: [{ entryKey: 'ord:911', sourceOrder: 911, cleanTitle: 'Fail First' }]
    });
    const sIngestSecond = seedSubscription({
      creatorId: cDelB,
      source: 'ecytt',
      wpPostId: 9712,
      entries: [{ entryKey: 'ord:912', sourceOrder: 912, cleanTitle: 'Ingest Second' }]
    });
    const bOrder1 = staging.createOrAppendBatch({
      entryIds: [sFailFirst.entryIds[0]!, sIngestSecond.entryIds[0]!],
      batchId: '2026-12-19-del1'
    });
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'failed', last_error = 'err' WHERE subscription_id = ?`).run(
      sFailFirst.subscriptionId
    );
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'ingested', completed_at = ? WHERE subscription_id = ?`).run(
      now,
      sIngestSecond.subscriptionId
    );
    db.prepare(`UPDATE upstream_staging_batches SET status = 'staging' WHERE id = ?`).run(bOrder1.batch.id);

    // Batch 2: S_ingested.id < S_failed.id
    const sIngestFirst = seedSubscription({
      creatorId: cDelC,
      source: 'ecytt',
      wpPostId: 9713,
      entries: [{ entryKey: 'ord:913', sourceOrder: 913, cleanTitle: 'Ingest First' }]
    });
    const sFailSecond = seedSubscription({
      creatorId: cDelD,
      source: 'ecytt',
      wpPostId: 9714,
      entries: [{ entryKey: 'ord:914', sourceOrder: 914, cleanTitle: 'Fail Second' }]
    });
    const bOrder2 = staging.createOrAppendBatch({
      entryIds: [sIngestFirst.entryIds[0]!, sFailSecond.entryIds[0]!],
      batchId: '2026-12-19-del2'
    });
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'ingested', completed_at = ? WHERE subscription_id = ?`).run(
      now,
      sIngestFirst.subscriptionId
    );
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'failed', last_error = 'err' WHERE subscription_id = ?`).run(
      sFailSecond.subscriptionId
    );
    db.prepare(`UPDATE upstream_staging_batches SET status = 'staging' WHERE id = ?`).run(bOrder2.batch.id);

    radar.batchDeleteSubscriptions({ subscriptionIds: [sFailFirst.subscriptionId, sIngestSecond.subscriptionId] });
    radar.batchDeleteSubscriptions({ subscriptionIds: [sIngestFirst.subscriptionId, sFailSecond.subscriptionId] });
    expect(staging.getBatch(bOrder1.batch.id)!.status).toBe('cancelled');
    expect(staging.getBatch(bOrder2.batch.id)!.status).toBe('cancelled');

    // --- 5. P2-6 R78-05 boundary matrix & fallback file hitting publish_needs_review ---
    expect(extractBoundedStagingArchiveOrder('costuan', '000.7z')).toBe(0);
    expect(extractBoundedStagingArchiveOrder('costuan', '0.zip')).toBe(0);
    expect(extractBoundedStagingArchiveOrder('costuan', '007.ZIP')).toBe(7);
    expect(extractBoundedStagingArchiveOrder('costuan', '007.rar')).toBe(7);
    expect(extractBoundedStagingArchiveOrder('costuan', '007.7z.001')).toBeNull();
    expect(extractBoundedStagingArchiveOrder('costuan', '007')).toBeNull();
    expect(extractBoundedStagingArchiveOrder('costuan', '1000000.7z')).toBeNull();
    expect(extractBoundedStagingArchiveOrder('costuan', '99999999999999999999.7z')).toBeNull();
    expect(extractBoundedStagingArchiveOrder('ecytt', '000')).toBe(0);
    expect(extractBoundedStagingArchiveOrder('ecytt', '0')).toBe(0);
    expect(extractBoundedStagingArchiveOrder('ecytt', '007.ZIP')).toBe(7);
    expect(extractBoundedStagingArchiveOrder('ecytt', '007.7z.001')).toBeNull();
    expect(extractBoundedStagingArchiveOrder('custom_source', '007.7z')).toBeNull();
    expect(matchBoundedStagingArchiveFilename('costuan', 0, '000.7z')).toBe(true);
    expect(matchBoundedStagingArchiveFilename('costuan', 7, '007.ZIP')).toBe(true);
    expect(matchBoundedStagingArchiveFilename('costuan', 7, '007.7z.001')).toBe(false);

    // Fallback file (7.zip) whose matched task has unresolved UNPACK_PUBLISH_NEEDS_REVIEW -> ignored as publish_needs_review!
    const { creatorId: cRev } = seedCreator('SynthFallbackReview', { withOwnedWork: true });
    const subRev = seedSubscription({
      creatorId: cRev,
      source: 'costuan',
      wpPostId: 9721,
      entries: [{ entryKey: 'ord:7', sourceOrder: 7, cleanTitle: 'Review Fallback Set' }]
    });
    const bRev = staging.createOrAppendBatch({ entryIds: subRev.entryIds, batchId: '2026-12-19-rev' });
    const revTaskId = (
      db.prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ?').get(bRev.batch.id) as { id: number }
    ).id;
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'staged', staged_at = ? WHERE id = ?`).run(now, revTaskId);
    db.prepare(
      `INSERT INTO upstream_unpack_jobs (
         staging_task_id, subscription_id, entry_id, creator_id, source,
         source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
         status, cleanup_status, error_code, error_detail, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'costuan', 'X:/other/007.7z', '007.7z', 100, 1700000000000, 'sha-rev',
                 'failed', 'not_ready', 'UNPACK_PUBLISH_NEEDS_REVIEW', 'publish review required', ?, ?)`
    ).run(revTaskId, subRev.subscriptionId, subRev.entryIds[0]!, cRev, now, now);

    const revDir = path.join(unpackInboxRoot, bRev.batch.id, 'costuan__SynthFallbackReview');
    await fs.mkdir(revDir, { recursive: true });
    await fs.writeFile(path.join(revDir, '7.zip'), VALID_ZIP_HEADER);
    const revScan = await makeUnpacker({}).scanInbox();
    expect(
      revScan.ignoredItems.some((item) => item.relativePath.includes('7.zip') && item.reason === 'publish_needs_review')
    ).toBe(true);
    expect(revScan.manualItems.some((item) => item.archiveName === '7.zip')).toBe(false);
    expect(revScan.stagingItems.some((item) => item.archiveName === '7.zip')).toBe(false);
  });

  it('[Post-PR78 RSI-B · P3-R2-1] unifies listBatches/getBatch retryableFailed and cancelTasks onto hasUnresolvedPublishNeedsReviewForStagingTask even when historical publishIntent is behind a newer job', () => {
    const db = manager.connection;
    const now = new Date().toISOString();
    const staging = new UpstreamStagingService(db, galleryRoot);

    const { creatorId } = seedCreator('SynthHistNeedsReview', { withOwnedWork: true });
    const sub = seedSubscription({
      creatorId,
      source: 'ecytt',
      wpPostId: 9801,
      entries: [{ entryKey: 'ord:81', sourceOrder: 81, cleanTitle: 'Historical Publish Intent Set' }]
    });
    const entryId = sub.entryIds[0]!;
    const batch = staging.createOrAppendBatch({ entryIds: [entryId], batchId: '2026-12-19-p3r21' });
    const taskId = (
      db.prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ?').get(batch.batch.id) as { id: number }
    ).id;

    // Task failed with staged_at = NULL (so ONLY needs-review helper blocks retryableFailed / cancelTasks)
    db.prepare(`UPDATE upstream_staging_tasks SET status = 'failed', staged_at = NULL, last_error = 'publish review' WHERE id = ?`).run(
      taskId
    );

    // Job J1 (older): UNPACK_PUBLISH_NEEDS_REVIEW WITH live publishIntent in runtime proof
    const job1Id = Number(
      db
        .prepare(
          `INSERT INTO upstream_unpack_jobs (
             staging_task_id, subscription_id, entry_id, creator_id, source,
             source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
             status, cleanup_status, error_code, error_detail, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'ecytt', 'X:/inbox/081.7z', '081.7z', 100, 1700000000000, 'sha-81a',
                     'failed', 'not_ready', 'UNPACK_PUBLISH_NEEDS_REVIEW', 'unresolved publish intent', ?, ?)`
        )
        .run(taskId, sub.subscriptionId, entryId, creatorId, now, now).lastInsertRowid
    );
    writeUpstreamUnpackRuntimeProof(db, {
      version: 1,
      unpackJobId: job1Id,
      workdirProof: null,
      publishIntent: {
        version: 1,
        unpackJobId: job1Id,
        creatorId,
        targetVolumeId: 1,
        waitingRoot,
        waitingRootKey: 'synth-waiting-key',
        waitingParentName: 'SynthHistNeedsReview',
        waitingWorkDirName: 'NO.081 Historical Publish Intent Set',
        sourceDirDev: '1',
        sourceDirIno: '2',
        sourceDirMtimeNs: '3',
        fileCount: 1,
        totalBytes: 2048,
        manifestDigest: 'digest-81',
        preparedAt: now
      }
    });

    // Job J2 (newer MAX(id) > J1): ordinary UNPACK_FAILED -> naive MAX(id) query would MISS J1's live publishIntent!
    db.prepare(
      `INSERT INTO upstream_unpack_jobs (
         staging_task_id, subscription_id, entry_id, creator_id, source,
         source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
         status, cleanup_status, error_code, error_detail, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'ecytt', 'X:/inbox/081.7z', '081.7z', 100, 1700000000000, 'sha-81b',
                 'failed', 'not_ready', 'UNPACK_FAILED', 'ordinary newer failure', ?, ?)`
    ).run(taskId, sub.subscriptionId, entryId, creatorId, now, now);

    // Both listBatches/getBatch AND cancelTasks MUST respect J1's unresolved publishIntent!
    expect(staging.getBatch(batch.batch.id)!.counts.retryableFailed).toBe(0);
    expect(staging.listBatches().find((b) => b.id === batch.batch.id)!.counts.retryableFailed).toBe(0);
    expect(() => staging.cancelTasks({ taskIds: [taskId] })).toThrow(/UNPACK_PUBLISH_NEEDS_REVIEW/);

    // Once J1's publishIntent is cleared (converged), both recover cleanly!
    writeUpstreamUnpackRuntimeProof(db, {
      version: 1,
      unpackJobId: job1Id,
      workdirProof: null,
      publishIntent: null
    });
    const current = staging.getBatch(batch.batch.id)!;
    expect(current.counts.retryableFailed).toBe(1);
    const cancelled = staging.cancelTasks({
      taskIds: [taskId],
      expectedTasks: { [taskId]: { status: 'failed', attemptCount: 0, intentAt: null, updatedAt: current.attentionTasks![0]!.updatedAt } }
    });
    expect(cancelled.cancelledCount).toBe(1);
  });
});
