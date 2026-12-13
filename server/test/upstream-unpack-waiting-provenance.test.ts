import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const VALID_7Z_HEADER = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00]);

async function createSyntheticJpeg(filePath: string, background: string, width = 32, height = 48): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await sharp({ create: { width, height, channels: 3, background } })
    .jpeg()
    .toFile(filePath);
}

describe.sequential('§4.2 & §7.1-narrow: unpack-to-waiting provenance proof, ambiguity guard & vault failure cleanup', () => {
  let root = '';
  let galleryRoot = '';
  let waitingRootA = '';
  let waitingRootB = '';
  let unpackInboxRoot = '';
  let processingRoot = '';
  let legacyInboxRoot = '';
  let privateRoot = '';
  let creatorId = 0;
  let subscriptionId = 0;
  const creatorName = 'SynthProvCreator';

  let manager: typeof import('../src/db/database.js')['databaseManager'];
  let LocalAdmissionWebService: typeof import('../src/services/local-admission-web-service.js')['LocalAdmissionWebService'];
  let LocalFolderAdmissionService: typeof import('../src/services/local-folder-admission-service.js')['LocalFolderAdmissionService'];
  let UpstreamRadarService: typeof import('../src/services/upstream/upstream-radar-service.js')['UpstreamRadarService'];
  let UpstreamStagingService: typeof import('../src/services/upstream/upstream-staging-service.js')['UpstreamStagingService'];
  let SafeArchiveUnpacker: typeof import('../src/services/upstream/safe-archive-unpacker.js')['SafeArchiveUnpacker'];
  let readUpstreamUnpackProvenance: typeof import('../src/services/upstream/safe-archive-unpacker.js')['readUpstreamUnpackProvenance'];
  let normalizeWaitingDirLookupKey: typeof import('../src/services/upstream/safe-archive-unpacker.js')['normalizeWaitingDirLookupKey'];
  let SourceEvidenceService: typeof import('../src/services/source-evidence-service.js')['SourceEvidenceService'];
  let UpstreamPasswordVault: typeof import('../src/services/upstream/upstream-password-vault.js')['UpstreamPasswordVault'];
  let UpstreamPasswordVaultError: typeof import('../src/services/upstream/upstream-password-vault.js')['UpstreamPasswordVaultError'];

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-unpack-prov-'));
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
    ({ LocalAdmissionWebService } = await import('../src/services/local-admission-web-service.js'));
    ({ LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js'));
    ({ UpstreamRadarService } = await import('../src/services/upstream/upstream-radar-service.js'));
    ({ UpstreamStagingService } = await import('../src/services/upstream/upstream-staging-service.js'));
    ({ SafeArchiveUnpacker, readUpstreamUnpackProvenance, normalizeWaitingDirLookupKey } = await import(
      '../src/services/upstream/safe-archive-unpacker.js'
    ));
    ({ SourceEvidenceService } = await import('../src/services/source-evidence-service.js'));
    ({ UpstreamPasswordVault, UpstreamPasswordVaultError } = await import('../src/services/upstream/upstream-password-vault.js'));

    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    creatorId = new ManagedCreatorService(manager.connection, galleryRoot).create({
      name: creatorName,
      rating: 'R15',
      preference: 'liked'
    }).id;

    const db = manager.connection;
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO app_settings (key, value) VALUES ('local-admission.waiting-root.v1', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).run(waitingRootA);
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
         ) VALUES ('ecytt', ?, 'post:7001', 7001, 'SynthProvCreator Collection', 1, ?, ?)`
      )
      .run(creatorId, now, now);
    subscriptionId = Number(sub.lastInsertRowid);
  }, 30_000);

  afterAll(async () => {
    manager.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  function setWaitingRoot(targetWaitingRoot: string) {
    manager.connection
      .prepare(
        "INSERT INTO app_settings (key, value) VALUES ('local-admission.waiting-root.v1', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
      )
      .run(targetWaitingRoot);
  }

  function isEntryConfirmedSatisfied(entryId: number): boolean {
    const radar = new UpstreamRadarService(manager.connection);
    const recon = radar.getCreatorReconciliation(creatorId, 'ecytt');
    return recon.buckets.confirmedSatisfied.some((entry) => entry.entryId === entryId);
  }

  async function seedStagedArchive(options: {
    order: number;
    title: string;
    archiveName: string;
    archiveContentSuffix?: string;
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
        `NO.${padded} ${options.title}`,
        options.title,
        now,
        now,
        `hash-prov-${options.order}`
      );
    const entryId = Number(entryRes.lastInsertRowid);

    const staging = new UpstreamStagingService(db, galleryRoot);
    const batchRes = staging.createOrAppendBatch({
      entryIds: [entryId],
      batchId: `batch-prov-${options.order}`
    });
    const taskRow = db.prepare('SELECT id FROM upstream_staging_tasks WHERE entry_id = ?').get(entryId) as { id: number };
    db.prepare("UPDATE upstream_staging_tasks SET status = 'staged', updated_at = ? WHERE id = ?").run(now, taskRow.id);
    db.prepare("UPDATE upstream_staging_batches SET status = 'staged', updated_at = ? WHERE id = ?").run(now, batchRes.batch.id);

    const sourceArchivePath = path.join(unpackInboxRoot, batchRes.batch.id, `ecytt__${creatorName}`, options.archiveName);
    await fs.mkdir(path.dirname(sourceArchivePath), { recursive: true });
    await fs.writeFile(
      sourceArchivePath,
      Buffer.concat([VALID_7Z_HEADER, Buffer.from(options.archiveContentSuffix ?? `archive-${options.order}`)])
    );

    return {
      entryId,
      stagingTaskId: Number(taskRow.id),
      batchId: batchRes.batch.id,
      sourceArchivePath
    };
  }

  function makeUnpacker(options: {
    waitingRoot: string;
    workDirName: string;
    imageColor: string;
    passwordVault?: InstanceType<typeof UpstreamPasswordVault>;
  }) {
    return new SafeArchiveUnpacker({
      db: manager.connection,
      galleryRoot,
      inboxRoot: legacyInboxRoot,
      processingRoot,
      waitingRoot: options.waitingRoot,
      passwordVault: options.passwordVault ?? new UpstreamPasswordVault(manager.connection, privateRoot),
      diskGuard: { assertSufficientSpace: async () => undefined },
      sleepFn: async () => undefined,
      skipMultiVolumeTopologyCheck: true,
      sevenZipRunner: async (_req, args) => {
        if (args[0] === 'l') {
          return { code: 0, stdout: `----------\nPath = ${options.workDirName}/photo-001.jpg\nSize = 2048\n`, stderr: '' };
        }
        if (args[0] === 'x') {
          const outArg = args.find((a) => a.startsWith('-o')) ?? '';
          const outDir = outArg.slice(2);
          const workDir = path.join(outDir, options.workDirName);
          await createSyntheticJpeg(path.join(workDir, 'photo-001.jpg'), options.imageColor);
          return { code: 0, stdout: 'Everything is Ok', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });
  }

  it('Positive: normal SafeArchiveUnpacker publish -> SQLite provenance stored with zero disk sidecars -> preview attaches verified upstreamOrigin -> execute fulfills radar & recycles source archive', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.501 Verified Unpack Set';
    const staged = await seedStagedArchive({
      order: 501,
      title: 'Verified Unpack Set',
      archiveName: '501'
    });

    const unpacker = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName,
      imageColor: '#1166aa'
    });
    const job = await unpacker.unpackItem({
      mode: 'staging',
      stagingTaskId: staged.stagingTaskId,
      archivePath: staged.sourceArchivePath
    });
    expect(job.status).toBe('unpacked');

    // ZERO disk sidecars in waiting dir! Provenance lives strictly in SQLite.
    const unpackedDir = path.join(waitingRootA, creatorName, workDirName);
    expect(await fs.readdir(unpackedDir)).toEqual(['photo-001.jpg']);
    const storedProv = readUpstreamUnpackProvenance(manager.connection, job.id);
    expect(storedProv).toMatchObject({
      version: 1,
      unpackJobId: job.id,
      creatorId,
      waitingParentName: creatorName,
      waitingWorkDirName: workDirName,
      fileCount: 1
    });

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

    // workspace().unpackedReadySummary includes the verified unpacked directory
    const ws = await web.workspace();
    expect(ws.unpackedReadySummary?.dirCount).toBe(1);
    expect(ws.unpackedReadySummary?.groups[0]?.directories).toEqual([workDirName]);

    const preview = await web.preview({
      creatorId,
      parent: creatorName,
      directories: [workDirName],
      acceptExistingVersion: true
    });
    const item = preview.items[0]!;
    expect(item.upstreamOrigin).toEqual({
      unpackJobId: job.id,
      stagingTaskId: staged.stagingTaskId,
      subscriptionId,
      entryId: staged.entryId,
      source: 'ecytt',
      sourceOrder: 501,
      entryTitle: 'Verified Unpack Set',
      manifestDigest: storedProv!.manifestDigest
    });
    expect(item.upstreamOriginNotice).toBeUndefined();

    await web.execute(preview.id, {
      requestKey: 'req-prov-positive-501',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: item.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();

    expect(web.get(preview.id).state).toBe('completed');
    const jobAfter = manager.connection
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(job.id) as { status: string; cleanup_status: string };
    expect(jobAfter).toEqual({ status: 'ingested', cleanup_status: 'recycled' });
    expect(recycledPaths).toEqual([staged.sourceArchivePath]);
    expect(isEntryConfirmedSatisfied(staged.entryId)).toBe(true);
  });

  it('Positive 2: nested subdirectory + approved ad exclusion preserves provenance match through preview & execute', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.512 Nested Subdir With Ad';
    const staged = await seedStagedArchive({
      order: 512,
      title: 'Nested Subdir With Ad',
      archiveName: '512'
    });

    const unpacker = new SafeArchiveUnpacker({
      db: manager.connection,
      galleryRoot,
      inboxRoot: legacyInboxRoot,
      processingRoot,
      waitingRoot: waitingRootA,
      passwordVault: new UpstreamPasswordVault(manager.connection, privateRoot),
      diskGuard: { assertSufficientSpace: async () => undefined },
      sleepFn: async () => undefined,
      skipMultiVolumeTopologyCheck: true,
      sevenZipRunner: async (_req, args) => {
        if (args[0] === 'l') {
          return {
            code: 0,
            stdout:
              `----------\nPath = ${workDirName}/001.jpg\nSize = 2048\n` +
              `----------\nPath = ${workDirName}/492.jpg\nSize = 1024\n` +
              `----------\nPath = ${workDirName}/说明.txt\nSize = 32\n`,
            stderr: ''
          };
        }
        if (args[0] === 'x') {
          const outArg = args.find((a) => a.startsWith('-o')) ?? '';
          const workDir = path.join(outArg.slice(2), workDirName);
          await createSyntheticJpeg(path.join(workDir, '001.jpg'), '#3388cc');
          await createSyntheticJpeg(path.join(workDir, '492.jpg'), '#cccccc', 16, 16);
          await fs.writeFile(path.join(workDir, '说明.txt'), 'synthetic promo');
          await fs.mkdir(path.join(workDir, '空子目录'), { recursive: true });
          return { code: 0, stdout: 'Everything is Ok', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });

    const job = await unpacker.unpackItem({
      mode: 'staging',
      stagingTaskId: staged.stagingTaskId,
      archivePath: staged.sourceArchivePath
    });
    expect(job.status).toBe('unpacked');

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
    expect(item.upstreamOrigin?.unpackJobId).toBe(job.id);
    expect(item.ads.map((a) => a.relativePath).sort()).toEqual(['492.jpg', '说明.txt']);

    await web.execute(preview.id, {
      requestKey: 'req-prov-positive-512',
      confirmed: true,
      acceptExistingVersion: true,
      adsConfirmed: true,
      actions: [{ key: item.key, action: 'new', approvedAds: ['492.jpg', '说明.txt'], acceptSourceIds: [] }]
    });
    await web.waitForIdle();

    expect(web.get(preview.id).state).toBe('completed');
    expect(isEntryConfirmedSatisfied(staged.entryId)).toBe(true);
    expect(recycledPaths).toEqual([staged.sourceArchivePath]);
  });

  it('Negative 1 (§4.2 Defect A): directory replaced at same Creator/WorkDir BEFORE preview -> pure local admission succeeds, NO false fulfillment, NO recycle', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.502 Replaced Before Preview';
    const staged = await seedStagedArchive({
      order: 502,
      title: 'Replaced Before Preview',
      archiveName: '502'
    });

    const unpacker = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName,
      imageColor: '#22aa55'
    });
    const job = await unpacker.unpackItem({
      mode: 'staging',
      stagingTaskId: staged.stagingTaskId,
      archivePath: staged.sourceArchivePath
    });

    // Replace unpacked dir A with a completely different dir B at the exact same path before preview!
    const targetDir = path.join(waitingRootA, creatorName, workDirName);
    const movedAway = path.join(root, 'moved-away-502');
    await fs.rename(targetDir, movedAway);
    await createSyntheticJpeg(path.join(targetDir, 'different-file.jpg'), '#cc3311', 64, 64);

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

    // workspace().unpackedReadySummary must NOT claim the swapped directory is verified ready!
    const ws = await web.workspace();
    expect(ws.unpackedReadySummary?.groups.flatMap((g) => g.directories)).not.toContain(workDirName);

    const preview = await web.preview({
      creatorId,
      parent: creatorName,
      directories: [workDirName],
      acceptExistingVersion: true
    });
    const item = preview.items[0]!;
    expect(item.upstreamOrigin).toBeUndefined();
    expect(item.upstreamOriginNotice).toMatch(/纯本地目录/);

    // Pure local admission still succeeds cleanly!
    await web.execute(preview.id, {
      requestKey: 'req-prov-neg1-502',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: item.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();
    expect(web.get(preview.id).state).toBe('completed');

    // Original archive A is NOT recycled, job stays 'unpacked', radar entry stays unfulfilled!
    expect(recycledPaths).toEqual([]);
    expect(await fs.stat(staged.sourceArchivePath)).toBeTruthy();
    const jobAfter = manager.connection
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(job.id) as { status: string; cleanup_status: string };
    expect(jobAfter).toEqual({ status: 'unpacked', cleanup_status: 'not_ready' });
    expect(isEntryConfirmedSatisfied(staged.entryId)).toBe(false);
  });

  it('Negative 1b (§4.2 Defect A in-place tamper): files modified inside same directory inode BEFORE preview -> caught by manifestDigest, pure local admission allowed, NO false fulfillment/recycle', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.510 InPlace Tampered Files';
    const staged = await seedStagedArchive({
      order: 510,
      title: 'InPlace Tampered Files',
      archiveName: '510'
    });

    const unpacker = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName,
      imageColor: '#123456'
    });
    const job = await unpacker.unpackItem({
      mode: 'staging',
      stagingTaskId: staged.stagingTaskId,
      archivePath: staged.sourceArchivePath
    });

    // Keep the exact same directory inode, but add an extra file inside before preview
    const targetDir = path.join(waitingRootA, creatorName, workDirName);
    await createSyntheticJpeg(path.join(targetDir, 'injected-extra.jpg'), '#654321', 40, 40);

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
      requestKey: 'req-prov-neg1b-510',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: item.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();
    expect(web.get(preview.id).state).toBe('completed');
    expect(recycledPaths).toEqual([]);
    expect(isEntryConfirmedSatisfied(staged.entryId)).toBe(false);
    const jobAfter = manager.connection
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(job.id) as { status: string; cleanup_status: string };
    expect(jobAfter).toEqual({ status: 'unpacked', cleanup_status: 'not_ready' });
  });

  it('Negative 2 (§4.2): directory replaced AFTER preview / BEFORE execute -> blocked/unfulfilled, original archive NOT recycled', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.503 Replaced After Preview';
    const staged = await seedStagedArchive({
      order: 503,
      title: 'Replaced After Preview',
      archiveName: '503'
    });

    const unpacker = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName,
      imageColor: '#3344cc'
    });
    const job = await unpacker.unpackItem({
      mode: 'staging',
      stagingTaskId: staged.stagingTaskId,
      archivePath: staged.sourceArchivePath
    });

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
    expect(item.upstreamOrigin?.unpackJobId).toBe(job.id);

    // Replace directory AFTER preview and BEFORE execute!
    const targetDir = path.join(waitingRootA, creatorName, workDirName);
    await fs.rm(targetDir, { recursive: true, force: true });
    await createSyntheticJpeg(path.join(targetDir, 'swapped-after-preview.jpg'), '#ff8800', 80, 80);

    await web.execute(preview.id, {
      requestKey: 'req-prov-neg2-503',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: item.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();

    expect(web.get(preview.id).state).toBe('needs_review');
    expect(recycledPaths).toEqual([]);
    expect(await fs.stat(staged.sourceArchivePath)).toBeTruthy();
    const jobAfter = manager.connection
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(job.id) as { status: string; cleanup_status: string };
    expect(jobAfter).toEqual({ status: 'unpacked', cleanup_status: 'not_ready' });
    expect(isEntryConfirmedSatisfied(staged.entryId)).toBe(false);
  });

  it('Negative 2b (§4.2 execute defense-in-depth): direct LocalFolderAdmissionService.apply() with tampered/mismatched upstreamOrigin skips fulfillment & recycle without corrupting pure local ingest', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.511 Direct Apply Mismatch';
    const staged = await seedStagedArchive({
      order: 511,
      title: 'Direct Apply Mismatch',
      archiveName: '511'
    });

    const unpacker = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName,
      imageColor: '#225588'
    });
    const job = await unpacker.unpackItem({
      mode: 'staging',
      stagingTaskId: staged.stagingTaskId,
      archivePath: staged.sourceArchivePath
    });

    // Replace dir on disk so its manifest differs from job's recorded provenance
    const targetDir = path.join(waitingRootA, creatorName, workDirName);
    await fs.rm(targetDir, { recursive: true, force: true });
    await createSyntheticJpeg(path.join(targetDir, 'foreign-work.jpg'), '#885522', 44, 44);

    const recycledPaths: string[] = [];
    const admissionEngine = new LocalFolderAdmissionService(manager.connection, galleryRoot, {
      recycler: {
        recycle: async (target) => {
          recycledPaths.push(target);
          await fs.rm(target, { force: true });
        }
      }
    });

    const rawPreview = await admissionEngine.preview({
      creatorId,
      inputRoot: path.join(waitingRootA, creatorName),
      directories: [workDirName]
    });
    const planItem = rawPreview.items[0]!;
    const forgedPlan = {
      version: 1 as const,
      planId: 'plan-forged-origin-511',
      confirmed: true as const,
      creatorId,
      inputRoot: rawPreview.inputRoot,
      galleryRoot: rawPreview.galleryRoot,
      creatorDirectory: rawPreview.creatorDirectory,
      items: [
        {
          key: planItem.key,
          sourceRelativePath: planItem.sourceRelativePath,
          targetPath: planItem.targetPath,
          displayTitle: planItem.displayTitle,
          manifest: planItem.manifest,
          identity: { kind: 'new' as const },
          reason: 'Synthetic direct apply mismatch check',
          localOnly: false,
          acceptExistingVersion: true,
          excludeSourceIds: [],
          primary: false,
          approvedAds: [],
          acceptVersions: [],
          // Explicitly attach mismatched upstreamOrigin pointing to job!
          upstreamOrigin: {
            unpackJobId: job.id,
            stagingTaskId: staged.stagingTaskId,
            subscriptionId,
            entryId: staged.entryId,
            source: 'ecytt',
            sourceOrder: 511,
            entryTitle: 'Direct Apply Mismatch'
          }
        }
      ]
    };

    const applied = await admissionEngine.apply(forgedPlan);
    expect(applied.completed).toBe(true);
    // Pure local ingest succeeded and moved the work into gallery
    expect(await fs.readdir(path.join(galleryRoot, creatorName, workDirName))).toEqual(['foreign-work.jpg']);
    // Provenance verification blocked false fulfillment AND blocked recycling Archive 511!
    expect(recycledPaths).toEqual([]);
    expect(await fs.stat(staged.sourceArchivePath)).toBeTruthy();
    expect(isEntryConfirmedSatisfied(staged.entryId)).toBe(false);
    const jobAfter = manager.connection
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(job.id) as { status: string; cleanup_status: string };
    expect(jobAfter).toEqual({ status: 'unpacked', cleanup_status: 'not_ready' });
  });

  it('Negative 3 (§4.2 Defect C): waitingRoot switched to another root with same Creator/WorkDir -> pure local admission allowed, NO false fulfillment, NO recycle', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.504 Root Switch Same Name';
    const staged = await seedStagedArchive({
      order: 504,
      title: 'Root Switch Same Name',
      archiveName: '504'
    });

    const unpacker = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName,
      imageColor: '#662299'
    });
    const job = await unpacker.unpackItem({
      mode: 'staging',
      stagingTaskId: staged.stagingTaskId,
      archivePath: staged.sourceArchivePath
    });

    // Switch waitingRoot to waitingRootB and place a directory with exact same Creator/WorkDir there!
    setWaitingRoot(waitingRootB);
    const dirInB = path.join(waitingRootB, creatorName, workDirName);
    await createSyntheticJpeg(path.join(dirInB, 'photo-001.jpg'), '#662299');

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

    // workspace() on waitingRootB must NOT advertise job unpacked into waitingRootA
    const wsB = await web.workspace();
    expect(wsB.unpackedReadySummary?.groups.flatMap((g) => g.directories)).not.toContain(workDirName);

    const preview = await web.preview({
      creatorId,
      parent: creatorName,
      directories: [workDirName],
      acceptExistingVersion: true
    });
    const item = preview.items[0]!;
    expect(item.upstreamOrigin).toBeUndefined();
    expect(item.upstreamOriginNotice).toMatch(/等待区|存储卷/);

    await web.execute(preview.id, {
      requestKey: 'req-prov-neg3-504',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: item.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();
    expect(web.get(preview.id).state).toBe('completed');

    expect(recycledPaths).toEqual([]);
    expect(await fs.stat(staged.sourceArchivePath)).toBeTruthy();
    expect(isEntryConfirmedSatisfied(staged.entryId)).toBe(false);
    const jobAfter = manager.connection
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(job.id) as { status: string; cleanup_status: string };
    expect(jobAfter).toEqual({ status: 'unpacked', cleanup_status: 'not_ready' });

    setWaitingRoot(waitingRootA);
  });

  it('Negative 4 (§4.2 Defect B): two unpacked jobs sharing same (creator, parent, workDir) -> ambiguous, refuses auto-select, neither fulfilled nor recycled', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.505 Ambiguous Duplicate Slot';
    const staged1 = await seedStagedArchive({
      order: 505,
      title: 'Ambiguous Slot First',
      archiveName: '505-a'
    });
    const staged2 = await seedStagedArchive({
      order: 506,
      title: 'Ambiguous Slot Second',
      archiveName: '506-b'
    });

    const unpacker1 = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName,
      imageColor: '#115522'
    });
    const job1 = await unpacker1.unpackItem({
      mode: 'staging',
      stagingTaskId: staged1.stagingTaskId,
      archivePath: staged1.sourceArchivePath
    });

    // User moves first unpacked dir away, then second archive unpacks into the exact same directory name while job1 is still 'unpacked'
    const slotPath = path.join(waitingRootA, creatorName, workDirName);
    await fs.rename(slotPath, path.join(root, 'moved-away-505-first'));

    const unpacker2 = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName,
      imageColor: '#551122'
    });
    const job2 = await unpacker2.unpackItem({
      mode: 'staging',
      stagingTaskId: staged2.stagingTaskId,
      archivePath: staged2.sourceArchivePath
    });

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

    // workspace().unpackedReadySummary must NOT claim ambiguous slot is verified!
    const ws = await web.workspace();
    expect(ws.unpackedReadySummary?.groups.flatMap((g) => g.directories)).not.toContain(workDirName);

    const preview = await web.preview({
      creatorId,
      parent: creatorName,
      directories: [workDirName],
      acceptExistingVersion: true
    });
    const item = preview.items[0]!;
    expect(item.upstreamOrigin).toBeUndefined();
    expect(item.upstreamOriginNotice).toMatch(/多条/);

    await web.execute(preview.id, {
      requestKey: 'req-prov-neg4-505',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: item.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();
    expect(web.get(preview.id).state).toBe('completed');

    expect(recycledPaths).toEqual([]);
    expect(await fs.stat(staged1.sourceArchivePath)).toBeTruthy();
    expect(await fs.stat(staged2.sourceArchivePath)).toBeTruthy();

    for (const jId of [job1.id, job2.id]) {
      const row = manager.connection
        .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
        .get(jId) as { status: string; cleanup_status: string };
      expect(row).toEqual({ status: 'unpacked', cleanup_status: 'not_ready' });
    }
    expect(isEntryConfirmedSatisfied(staged1.entryId)).toBe(false);
    expect(isEntryConfirmedSatisfied(staged2.entryId)).toBe(false);
  });

  it('Negative 4b (§4.2 Defect B late ambiguity): second unpacked job arrives AFTER preview / BEFORE execute -> execute strips upstreamOrigin and proceeds as pure local admission', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.513 Late Ambiguous Slot';
    const staged1 = await seedStagedArchive({
      order: 513,
      title: 'Late Ambiguous First',
      archiveName: '513-a'
    });
    const staged2 = await seedStagedArchive({
      order: 514,
      title: 'Late Ambiguous Second',
      archiveName: '514-b'
    });

    const unpacker1 = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName,
      imageColor: '#446622'
    });
    const job1 = await unpacker1.unpackItem({
      mode: 'staging',
      stagingTaskId: staged1.stagingTaskId,
      archivePath: staged1.sourceArchivePath
    });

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
    expect(item.upstreamOrigin?.unpackJobId).toBe(job1.id);

    // Before execute(), a second conflicting 'unpacked' job appears for the exact same (creator, parent, workDir)
    const now = new Date().toISOString();
    const stat2 = await fs.lstat(staged2.sourceArchivePath);
    const sha2 = createHash('sha256')
      .update(await fs.readFile(staged2.sourceArchivePath))
      .digest('hex')
      .toUpperCase();
    const job2Id = Number(
      manager.connection
        .prepare(
          `INSERT INTO upstream_unpack_jobs (
             staging_task_id, subscription_id, entry_id, creator_id, source,
             source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
             waiting_parent_name, waiting_work_dir_name, status, cleanup_status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'ecytt', ?, '514-b', ?, ?, ?, ?, ?, 'unpacked', 'not_ready', ?, ?)`
        )
        .run(
          staged2.stagingTaskId,
          subscriptionId,
          staged2.entryId,
          creatorId,
          staged2.sourceArchivePath,
          stat2.size,
          Math.trunc(stat2.mtimeMs),
          sha2,
          creatorName,
          workDirName,
          now,
          now
        ).lastInsertRowid
    );

    await web.execute(preview.id, {
      requestKey: 'req-prov-neg4b-513',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: item.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();

    expect(web.get(preview.id).state).toBe('completed');
    expect(recycledPaths).toEqual([]);
    expect(isEntryConfirmedSatisfied(staged1.entryId)).toBe(false);
    expect(isEntryConfirmedSatisfied(staged2.entryId)).toBe(false);
    const savedBatchItem = web.items(preview.id).items[0]!;
    expect(savedBatchItem.upstreamOrigin).toBeUndefined();
    expect(savedBatchItem.upstreamOriginNotice).toMatch(/多条/);
    for (const jId of [job1.id, job2Id]) {
      const row = manager.connection
        .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
        .get(jId) as { status: string; cleanup_status: string };
      expect(row).toEqual({ status: 'unpacked', cleanup_status: 'not_ready' });
    }
  });

  it('Negative 5 (§4.2 Legacy): legacy unpacked job with NO stored provenance -> refuses to fabricate proof, pure local admission allowed, radar & archive preserved', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.507 Legacy Unproven Job';
    const staged = await seedStagedArchive({
      order: 507,
      title: 'Legacy Unproven Job',
      archiveName: '507'
    });
    const now = new Date().toISOString();
    const archiveStat = await fs.lstat(staged.sourceArchivePath);
    const archiveSha = createHash('sha256')
      .update(await fs.readFile(staged.sourceArchivePath))
      .digest('hex')
      .toUpperCase();

    // Insert raw legacy unpacked job WITHOUT writing any provenance record
    manager.connection
      .prepare("UPDATE upstream_staging_tasks SET status = 'unpacked', updated_at = ? WHERE id = ?")
      .run(now, staged.stagingTaskId);
    const legacyJobId = Number(
      manager.connection
        .prepare(
          `INSERT INTO upstream_unpack_jobs (
             staging_task_id, subscription_id, entry_id, creator_id, source,
             source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
             waiting_parent_name, waiting_work_dir_name, status, cleanup_status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'ecytt', ?, '507', ?, ?, ?, ?, ?, 'unpacked', 'not_ready', ?, ?)`
        )
        .run(
          staged.stagingTaskId,
          subscriptionId,
          staged.entryId,
          creatorId,
          staged.sourceArchivePath,
          archiveStat.size,
          Math.trunc(archiveStat.mtimeMs),
          archiveSha,
          creatorName,
          workDirName,
          now,
          now
        ).lastInsertRowid
    );

    const legacyDir = path.join(waitingRootA, creatorName, workDirName);
    await createSyntheticJpeg(path.join(legacyDir, 'photo-001.jpg'), '#887733');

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

    // workspace().unpackedReadySummary must NOT claim legacy unproven job is verified
    const ws = await web.workspace();
    expect(ws.unpackedReadySummary?.groups.flatMap((g) => g.directories)).not.toContain(workDirName);

    const preview = await web.preview({
      creatorId,
      parent: creatorName,
      directories: [workDirName],
      acceptExistingVersion: true
    });
    const item = preview.items[0]!;
    expect(item.upstreamOrigin).toBeUndefined();
    expect(item.upstreamOriginNotice).toMatch(/历史解包记录缺少落盘证明/);
    // Must NOT backfill provenance from disk files!
    expect(readUpstreamUnpackProvenance(manager.connection, legacyJobId)).toBeNull();

    await web.execute(preview.id, {
      requestKey: 'req-prov-neg5-507',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: item.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();
    expect(web.get(preview.id).state).toBe('completed');

    expect(recycledPaths).toEqual([]);
    expect(await fs.stat(staged.sourceArchivePath)).toBeTruthy();
    expect(isEntryConfirmedSatisfied(staged.entryId)).toBe(false);
    const jobAfter = manager.connection
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(legacyJobId) as { status: string; cleanup_status: string };
    expect(jobAfter).toEqual({ status: 'unpacked', cleanup_status: 'not_ready' });
  });

  it('Negative 6 (§7.1-narrow): passwordVault.getCandidatePasswords error must NOT strand job or staging task in unpacking or wedge assertCreatorIdle', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.508 Broken Vault Set';
    const staged = await seedStagedArchive({
      order: 508,
      title: 'Broken Vault Set',
      archiveName: '508'
    });

    const brokenVault = new UpstreamPasswordVault(manager.connection, privateRoot);
    vi.spyOn(brokenVault, 'getCandidatePasswords').mockImplementation(() => {
      throw new UpstreamPasswordVaultError(
        'Unable to read or protect upstream unpack passwords',
        'PASSWORD_VAULT_DECRYPT_FAILED',
        500
      );
    });

    const unpacker = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName,
      imageColor: '#992244',
      passwordVault: brokenVault
    });

    await expect(
      unpacker.unpackItem({
        mode: 'staging',
        stagingTaskId: staged.stagingTaskId,
        archivePath: staged.sourceArchivePath
      })
    ).rejects.toMatchObject({ code: 'PASSWORD_VAULT_DECRYPT_FAILED' });

    // ZERO stuck 'unpacking' rows in upstream_unpack_jobs or upstream_staging_tasks!
    const stuckJobs = manager.connection
      .prepare("SELECT id FROM upstream_unpack_jobs WHERE status = 'unpacking'")
      .all();
    expect(stuckJobs).toHaveLength(0);

    const taskAfter = manager.connection
      .prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?')
      .get(staged.stagingTaskId) as { status: string };
    expect(taskAfter.status).toBe('staged');

    // assertCreatorIdle MUST NOT be wedged!
    const pureLocalDir = path.join(waitingRootA, creatorName, 'NO.508 Pure Local Check');
    await createSyntheticJpeg(path.join(pureLocalDir, '001.jpg'), '#445566');
    const admissionEngine = new LocalFolderAdmissionService(manager.connection, galleryRoot);
    const web = new LocalAdmissionWebService(manager.connection, galleryRoot, admissionEngine);
    const preview = await web.preview({
      creatorId,
      parent: creatorName,
      directories: ['NO.508 Pure Local Check'],
      acceptExistingVersion: true
    });
    await expect(
      web.execute(preview.id, {
        requestKey: 'req-prov-neg6-508',
        confirmed: true,
        acceptExistingVersion: true,
        actions: [{ key: preview.items[0]!.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
      })
    ).resolves.toBeTruthy();
    await web.waitForIdle();
    expect(web.get(preview.id).state).toBe('completed');
  });

  it('Red-Team P1-1: injecting .local-admission-extra/injected.jpg inside <WorkDir> before preview MUST break provenance digest (no filter blind spot)', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.515 Reserved Subdir Tamper';
    const staged = await seedStagedArchive({
      order: 515,
      title: 'Reserved Subdir Tamper',
      archiveName: '515'
    });

    const unpacker = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName,
      imageColor: '#335577'
    });
    const job = await unpacker.unpackItem({
      mode: 'staging',
      stagingTaskId: staged.stagingTaskId,
      archivePath: staged.sourceArchivePath
    });

    // Inject payload under a `.local-admission-*` folder INSIDE <WorkDir>
    const targetDir = path.join(waitingRootA, creatorName, workDirName);
    await createSyntheticJpeg(path.join(targetDir, '.local-admission-extra', 'injected.jpg'), '#ff1122', 24, 24);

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
    expect(item.upstreamOriginNotice).toMatch(/落盘证明不一致|纯本地目录/);

    await web.execute(preview.id, {
      requestKey: 'req-prov-p1-515',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: item.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();
    expect(web.get(preview.id).state).toBe('completed');
    expect(recycledPaths).toEqual([]);
    expect(isEntryConfirmedSatisfied(staged.entryId)).toBe(false);
    const jobAfter = manager.connection
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(job.id) as { status: string; cleanup_status: string };
    expect(jobAfter).toEqual({ status: 'unpacked', cleanup_status: 'not_ready' });
  });

  it('Red-Team P2-1: leading-space directory name " NO.516 Space Guard" does NOT collide with "NO.516 Space Guard" in lookup or provenance', async () => {
    expect(normalizeWaitingDirLookupKey(' NO.516 Space Guard')).not.toBe(
      normalizeWaitingDirLookupKey('NO.516 Space Guard')
    );

    setWaitingRoot(waitingRootA);
    const genuineDirName = 'NO.516 Space Guard';
    const leadingSpaceDirName = ' NO.516 Space Guard';
    const staged = await seedStagedArchive({
      order: 516,
      title: 'Space Guard',
      archiveName: '516'
    });

    const unpacker = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName: genuineDirName,
      imageColor: '#448822'
    });
    const job = await unpacker.unpackItem({
      mode: 'staging',
      stagingTaskId: staged.stagingTaskId,
      archivePath: staged.sourceArchivePath
    });

    // Place a distinct sibling directory with a leading space in the same creator parent
    await createSyntheticJpeg(path.join(waitingRootA, creatorName, leadingSpaceDirName, 'other.jpg'), '#882244');

    const web = new LocalAdmissionWebService(
      manager.connection,
      galleryRoot,
      new LocalFolderAdmissionService(manager.connection, galleryRoot)
    );

    // Leading-space directory must NOT match or steal NO.516's unpack job (and emits no false mismatch notice)
    const spacePreview = await web.preview({
      creatorId,
      parent: creatorName,
      directories: [leadingSpaceDirName],
      acceptExistingVersion: true
    });
    expect(spacePreview.items[0]!.upstreamOrigin).toBeUndefined();
    expect(spacePreview.items[0]!.upstreamOriginNotice).toBeUndefined();

    // Genuine directory still verifies cleanly against job!
    const genuinePreview = await web.preview({
      creatorId,
      parent: creatorName,
      directories: [genuineDirName],
      acceptExistingVersion: true
    });
    expect(genuinePreview.items[0]!.upstreamOrigin?.unpackJobId).toBe(job.id);
  });

  it('Red-Team P2-2: SafeArchiveUnpacker without explicit galleryRoot tags primary volume (1) even if a secondary volume occupies appConfig.galleryRoot', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.517 Primary Vol Drift Guard';
    const staged = await seedStagedArchive({
      order: 517,
      title: 'Primary Vol Drift Guard',
      archiveName: '517'
    });

    const db = manager.connection;
    const origRows = db.prepare('SELECT id, root_path, canonical_root_key, is_primary FROM storage_volumes').all() as Array<{
      id: number;
      root_path: string;
      canonical_root_key: string;
      is_primary: number;
    }>;
    const rebindPrimaryPath = path.join(root, 'rebound-primary-gallery');
    await fs.mkdir(rebindPrimaryPath, { recursive: true });
    const { computeCanonicalRootKey } = await import('../src/db/storage-volume-bootstrap.js');
    const now = new Date().toISOString();

    // Simulate drive-letter rebind: primary volume (id=1) moved to rebindPrimaryPath, while Vol 2 now occupies appConfig.galleryRoot!
    db.prepare('UPDATE storage_volumes SET root_path = ?, canonical_root_key = ? WHERE id = 1').run(
      rebindPrimaryPath,
      computeCanonicalRootKey(rebindPrimaryPath)
    );
    const vol2Res = db
      .prepare(
        `INSERT INTO storage_volumes (
           volume_uuid, slug, display_name, root_path, canonical_root_key,
           is_primary, is_enabled, is_writable, is_default_ingest_target, access_mode, created_at, updated_at
         ) VALUES ('synth-drift-vol2-uuid', 'vol2-drift', 'Drift Vol2', ?, ?, 0, 1, 1, 0, 'read_write', ?, ?)`
      )
      .run(galleryRoot, computeCanonicalRootKey(galleryRoot), now, now);
    const vol2Id = Number(vol2Res.lastInsertRowid);

    try {
      // Omit galleryRoot option (production default): must resolve targetVolumeId = 1 (primary), NOT vol2Id!
      const unpacker = new SafeArchiveUnpacker({
        db,
        inboxRoot: legacyInboxRoot,
        processingRoot,
        waitingRoot: waitingRootA,
        passwordVault: new UpstreamPasswordVault(db, privateRoot),
        diskGuard: { assertSufficientSpace: async () => undefined },
        sleepFn: async () => undefined,
        skipMultiVolumeTopologyCheck: true,
        sevenZipRunner: async (_req, args) => {
          if (args[0] === 'l') {
            return { code: 0, stdout: `----------\nPath = ${workDirName}/photo-001.jpg\nSize = 2048\n`, stderr: '' };
          }
          if (args[0] === 'x') {
            const outArg = args.find((a) => a.startsWith('-o')) ?? '';
            await createSyntheticJpeg(path.join(outArg.slice(2), workDirName, 'photo-001.jpg'), '#557799');
            return { code: 0, stdout: 'Everything is Ok', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        }
      });

      const job = await unpacker.unpackItem({
        mode: 'staging',
        stagingTaskId: staged.stagingTaskId,
        archivePath: staged.sourceArchivePath
      });
      const prov = readUpstreamUnpackProvenance(db, job.id)!;
      expect(prov.targetVolumeId).toBe(1);
      expect(prov.targetVolumeId).not.toBe(vol2Id);
    } finally {
      db.prepare('DELETE FROM storage_volumes WHERE id = ?').run(vol2Id);
      for (const row of origRows) {
        db.prepare('UPDATE storage_volumes SET root_path = ?, canonical_root_key = ? WHERE id = ?').run(
          row.root_path,
          row.canonical_root_key,
          row.id
        );
      }
    }
  });

  it('Red-Team P3-2: fulfillUpstreamOrigin strictly rejects origin.entryId=null when unpackJob.entry_id is non-null', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.518 Strict Nullable EntryId';
    const staged = await seedStagedArchive({
      order: 518,
      title: 'Strict Nullable EntryId',
      archiveName: '518'
    });

    const unpacker = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName,
      imageColor: '#227744'
    });
    const job = await unpacker.unpackItem({
      mode: 'staging',
      stagingTaskId: staged.stagingTaskId,
      archivePath: staged.sourceArchivePath
    });
    const prov = readUpstreamUnpackProvenance(manager.connection, job.id)!;

    const recycledPaths: string[] = [];
    const admissionEngine = new LocalFolderAdmissionService(manager.connection, galleryRoot, {
      recycler: {
        recycle: async (target) => {
          recycledPaths.push(target);
          await fs.rm(target, { force: true });
        }
      }
    });
    const rawPreview = await admissionEngine.preview({
      creatorId,
      inputRoot: path.join(waitingRootA, creatorName),
      directories: [workDirName]
    });
    const planItem = rawPreview.items[0]!;

    const mismatchedPlan = {
      version: 1 as const,
      planId: 'plan-strict-null-518',
      confirmed: true as const,
      creatorId,
      inputRoot: rawPreview.inputRoot,
      galleryRoot: rawPreview.galleryRoot,
      creatorDirectory: rawPreview.creatorDirectory,
      items: [
        {
          key: planItem.key,
          sourceRelativePath: planItem.sourceRelativePath,
          targetPath: planItem.targetPath,
          displayTitle: planItem.displayTitle,
          manifest: planItem.manifest,
          identity: { kind: 'new' as const },
          reason: 'Synthetic strict optional ID check',
          localOnly: false,
          acceptExistingVersion: true,
          excludeSourceIds: [],
          primary: false,
          approvedAds: [],
          acceptVersions: [],
          upstreamOrigin: {
            unpackJobId: job.id,
            stagingTaskId: staged.stagingTaskId,
            subscriptionId,
            // Deliberately null while unpackJob.entry_id === staged.entryId!
            entryId: null,
            source: 'ecytt',
            sourceOrder: 518,
            entryTitle: 'Strict Nullable EntryId',
            manifestDigest: prov.manifestDigest
          }
        }
      ]
    };

    const applied = await admissionEngine.apply(mismatchedPlan);
    expect(applied.completed).toBe(true);
    expect(recycledPaths).toEqual([]);
    expect(isEntryConfirmedSatisfied(staged.entryId)).toBe(false);
    const jobAfter = manager.connection
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(job.id) as { status: string; cleanup_status: string };
    expect(jobAfter).toEqual({ status: 'unpacked', cleanup_status: 'not_ready' });
  });

  it('Red-Team P3-3: crash between fulfillUpstreamOrigin (indexed) and completed resumes idempotently via fulfilledByPlanKey and completes source recycle', async () => {
    setWaitingRoot(waitingRootA);
    const workDirName = 'NO.519 Crash Replay FulfilledByPlanKey';
    const staged = await seedStagedArchive({
      order: 519,
      title: 'Crash Replay FulfilledByPlanKey',
      archiveName: '519'
    });

    const unpacker = makeUnpacker({
      waitingRoot: waitingRootA,
      workDirName,
      imageColor: '#aa5511'
    });
    const job = await unpacker.unpackItem({
      mode: 'staging',
      stagingTaskId: staged.stagingTaskId,
      archivePath: staged.sourceArchivePath
    });

    // Create a confirmed SourceEvidence observation so linkAdmission runs right between fulfillUpstreamOrigin and completed
    const evidenceSvc = new SourceEvidenceService(manager.connection);
    const obs = evidenceSvc.save({
      creatorId,
      requestId: 'req-obs-crash-519',
      record: {
        platform: 'ecytt',
        pageUrl: 'https://upstream-wp.example/519.html',
        pageTitle: `${creatorName} 合集`,
        method: 'manual',
        rawDirectoryText: 'NO.519 Crash Replay FulfilledByPlanKey'
      }
    });
    if (obs.identityState !== 'confirmed') {
      evidenceSvc.confirmIdentity(obs.id, {
        creatorId,
        requestId: 'req-obs-confirm-519',
        reason: 'Synthetic crash replay test confirmation',
        expectedRevision: obs.identityRevision
      });
    }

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
      sourceEvidenceId: obs.id,
      acceptExistingVersion: true
    });
    const item = preview.items[0]!;
    expect(item.upstreamOrigin?.unpackJobId).toBe(job.id);

    // Fail ONCE right after fulfillUpstreamOrigin() commits and before state='completed' / recycle!
    const linkSpy = vi.spyOn(SourceEvidenceService.prototype, 'linkAdmission').mockImplementationOnce(() => {
      throw new Error('Simulated crash after fulfillUpstreamOrigin before completed');
    });

    try {
      await web.execute(preview.id, {
        requestKey: 'req-prov-crash-exec-519',
        confirmed: true,
        acceptExistingVersion: true,
        actions: [{ key: item.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
      });
      await web.waitForIdle();
    } finally {
      linkSpy.mockRestore();
    }

    // Batch paused at 'failed' with item at 'indexed', fulfillment committed with fulfilledByPlanKey, archive NOT recycled yet
    expect(web.get(preview.id).state).toBe('failed');
    const midItemState = manager.connection
      .prepare('SELECT state FROM archive_local_admission_items WHERE plan_id = ? AND item_key = ?')
      .get(preview.id, item.key) as { state: string };
    expect(midItemState.state).toBe('indexed');
    const midProv = readUpstreamUnpackProvenance(manager.connection, job.id)!;
    expect(midProv.fulfilledByPlanKey).toBe(`${preview.id}:${item.key}`);
    const midJob = manager.connection
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(job.id) as { status: string; cleanup_status: string };
    expect(midJob).toEqual({ status: 'ingested', cleanup_status: 'pending' });
    expect(recycledPaths).toEqual([]);
    expect(await fs.stat(staged.sourceArchivePath)).toBeTruthy();

    const swCountBeforeResume = Number(
      (manager.connection.prepare('SELECT COUNT(*) AS n FROM archive_catalog_source_works').get() as { n: number }).n
    );
    const fulfillCountBeforeResume = Number(
      (manager.connection.prepare('SELECT COUNT(*) AS n FROM archive_catalog_local_fulfillments').get() as { n: number }).n
    );

    // Resume the exact batch -> replays fulfillUpstreamOrigin idempotently via fulfilledByPlanKey, completes item, AND recycles source archive!
    web.resume(preview.id, {
      requestKey: 'req-prov-crash-resume-519',
      confirmed: true
    });
    await web.waitForIdle();

    expect(web.get(preview.id).state).toBe('completed');
    expect(isEntryConfirmedSatisfied(staged.entryId)).toBe(true);
    expect(recycledPaths).toEqual([staged.sourceArchivePath]);
    const finalJob = manager.connection
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(job.id) as { status: string; cleanup_status: string };
    expect(finalJob).toEqual({ status: 'ingested', cleanup_status: 'recycled' });
    expect(
      Number((manager.connection.prepare('SELECT COUNT(*) AS n FROM archive_catalog_source_works').get() as { n: number }).n)
    ).toBe(swCountBeforeResume);
    expect(
      Number((manager.connection.prepare('SELECT COUNT(*) AS n FROM archive_catalog_local_fulfillments').get() as { n: number }).n)
    ).toBe(fulfillCountBeforeResume);
  });
});
