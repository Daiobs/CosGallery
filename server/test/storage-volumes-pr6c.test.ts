import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestTestApp } from './http-test-utils.js';

let tinyJpegA!: Buffer;
let tinyJpegB!: Buffer;

async function writeJpeg(
  volumeRoot: string,
  relativePath: string,
  bytes: Buffer = tinyJpegA
): Promise<string> {
  const absolutePath = path.join(volumeRoot, ...relativePath.split('/'));
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, bytes);
  return absolutePath;
}

describe.sequential('Wave 6 PR #6C: multi-volume management, drive-letter rebind, creator cross-volume rebind & ingest (MV-04 / MV-06 / MV-09)', () => {
  let tempRoot = '';
  let root = '';
  const closers: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-mv-6c-'));
    tinyJpegA = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 160, g: 80, b: 140 } }
    })
      .jpeg({ quality: 82 })
      .toBuffer();
    tinyJpegB = await sharp({
      create: { width: 48, height: 32, channels: 3, background: { r: 45, g: 130, b: 210 } }
    })
      .jpeg({ quality: 82 })
      .toBuffer();
  });

  beforeEach(async () => {
    root = path.join(tempRoot, `case-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    await fs.mkdir(root, { recursive: true });
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'test');
  });

  afterEach(async () => {
    while (closers.length > 0) {
      try {
        await closers.pop()!();
      } catch {
        // Ignore teardown errors
      }
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {
        // Ignore transient Windows SQLite handle release at process teardown
      });
    }
  });

  async function initIsolatedEnv(extraEnv: Record<string, string> = {}) {
    const dirs = {
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: path.join(root, 'vol-1'),
      VOL2_ROOT: path.join(root, 'vol-2'),
      VOL3_ROOT: path.join(root, 'vol-3'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbnails'),
      PREVIEWS_DIR: path.join(root, 'previews'),
      BACKUP_ROOT: path.join(root, 'backups'),
      WAITING_PRIMARY: path.join(root, 'waiting-1'),
      INBOX_PRIMARY: path.join(root, 'inbox-1'),
      PROCESSING_PRIMARY: path.join(root, 'processing-1'),
      WAITING_VOL2: path.join(root, 'waiting-2'),
      PROCESSING_VOL2: path.join(root, 'processing-2')
    };
    for (const dir of Object.values(dirs)) {
      await fs.mkdir(dir, { recursive: true });
    }

    const envVars: Record<string, string> = {
      DATA_ROOT: dirs.DATA_ROOT,
      GALLERY_ROOT: dirs.GALLERY_ROOT,
      DB_DIR: dirs.DB_DIR,
      THUMBNAILS_DIR: dirs.THUMBNAILS_DIR,
      PREVIEWS_DIR: dirs.PREVIEWS_DIR,
      BACKUP_ROOT: dirs.BACKUP_ROOT,
      LOCAL_INGEST_INBOX_ROOT: dirs.INBOX_PRIMARY,
      LOCAL_INGEST_PROCESSING_ROOT: dirs.PROCESSING_PRIMARY,
      COS_GALLERY_MODE: '1',
      DERIVATIVE_MODE: 'eager',
      LOCAL_INGEST_STARTUP_SCAN: 'false',
      BACKUP_AUTO_ENABLED: 'false',
      SCAN_MEDIA_ERROR_MODE: 'skip',
      ...extraEnv
    };
    for (const [key, value] of Object.entries(envVars)) {
      vi.stubEnv(key, value);
    }

    const { initializePersistentDatabase } = await import('../src/db/init-database.js');
    initializePersistentDatabase();
    const { databaseManager } = await import('../src/db/database.js');
    const { storageService } = await import('../src/services/storage-service.js');
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const { scannerService } = await import('../src/services/scanner-service.js');
    const { createApp } = await import('../src/app.js');
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const { LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js');
    const { ArchiveDownloadTaskService } = await import('../src/services/archive-download-task-service.js');
    const { AdmissionPlanVolumeMismatchError } = await import('../src/services/local-admission-plan-ownership.js');

    const db = databaseManager.connection;
    db.prepare('INSERT INTO app_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
      'local_admission_waiting_root',
      dirs.WAITING_PRIMARY
    );
    const app = createApp();
    closers.push(() => {
      databaseManager.close();
    });

    return {
      dirs,
      db,
      app,
      storageService,
      volumeRegistryService,
      scannerService,
      ManagedCreatorService,
      LocalFolderAdmissionService,
      ArchiveDownloadTaskService,
      AdmissionPlanVolumeMismatchError
    };
  }

  const adminHeaders = { 'x-foldergram-intent': '1' };

  function expectNoHostPathLeak(payload: unknown, forbiddenRoot: string): void {
    const rawJson = JSON.stringify(payload);
    expect(rawJson).not.toContain(forbiddenRoot);
    const jsonEscaped = JSON.stringify(forbiddenRoot).slice(1, -1);
    expect(rawJson).not.toContain(jsonEscaped);
    const forwardSlashed = forbiddenRoot.replaceAll('\\', '/');
    expect(rawJson).not.toContain(forwardSlashed);
  }

  it('MV-04: performs single-volume rebind and atomic batch swap with zero images writes, snapshot JSON rewrites, legacy_gallery_root preserved, and zero host path leakage', async () => {
    const env = await initIsolatedEnv();

    // 1. Seed primary volume and add secondary volume via admin API
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorOne/Set01/a1.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorTwo/Set02/b1.jpg', tinyJpegB);

    const createVol2 = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes', adminHeaders, {
      displayName: 'Archive Disk B',
      rootPath: env.dirs.VOL2_ROOT,
      accessMode: 'read_write',
      writeIdentityFile: true
    });
    expect(createVol2.status).toBe(201);
    expectNoHostPathLeak(createVol2.body, root);
    expect((createVol2.body as { identityFile?: Record<string, unknown> }).identityFile).toBeDefined();
    expect((createVol2.body as { identityFile?: Record<string, unknown> }).identityFile?.filePath).toBeUndefined();
    const vol2Id = (createVol2.body as { volume: { id: number } }).volume.id;
    expect(vol2Id).toBeGreaterThan(1);

    // Calling upgrade-identity on primary before first scan fails closed with clean 409 (never 500)
    const upgradeBeforeScan = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/upgrade-identity', adminHeaders, {});
    expect(upgradeBeforeScan.status).toBe(409);

    // Scan both volumes and refresh catalog
    const scanOutcome = await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });
    expect(scanOutcome.lastScan?.status).toBe('completed');

    // Upgrade primary volume to v2 anchor so both volumes have Proof A anchors
    const upgradeVol1 = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/upgrade-identity', adminHeaders, {});
    expect(upgradeVol1.status).toBe(200);
    expectNoHostPathLeak(upgradeVol1.body, root);

    // Diagnostics & volumes list expose multi-volume state with ZERO raw host paths
    const listRes = await requestTestApp(env.app, 'GET', '/api/admin/storage/volumes');
    expect(listRes.status).toBe(200);
    expectNoHostPathLeak(listRes.body, root);

    const diagRes = await requestTestApp(env.app, 'GET', '/api/admin/diagnostics');
    expect(diagRes.status).toBe(200);
    expectNoHostPathLeak(diagRes.body, root);
    expect((diagRes.body as { storageVolumes?: unknown[] }).storageVolumes).toHaveLength(2);
    expect((diagRes.body as { backupStorage?: { available: boolean } }).backupStorage?.available).toBe(true);

    // Record exact images.absolute_path rows BEFORE rebind (must have 0 writes during rebind!)
    const imagesBefore = env.db.prepare('SELECT id, folder_id, relative_path, absolute_path FROM images ORDER BY id ASC').all() as Array<{
      id: number;
      folder_id: number;
      relative_path: string;
      absolute_path: string;
    }>;
    expect(imagesBefore).toHaveLength(2);

    // Seed catalog local creator folder + local work + fulfillment snapshot + media fulfillment adjustment snapshots referencing Vol 1
    const nowIso = new Date().toISOString();
    const creatorOneId = new env.ManagedCreatorService(env.db, env.dirs.GALLERY_ROOT).create({
      name: 'CreatorOne',
      rating: 'R15',
      preference: 'liked'
    }).id;
    const vol1WorkAbs = path.join(env.dirs.GALLERY_ROOT, 'CreatorOne', 'Set01');
    const vol1CreatorAbs = path.join(env.dirs.GALLERY_ROOT, 'CreatorOne');
    const creatorOneFolder = env.db.prepare("SELECT id FROM folders WHERE folder_path = 'CreatorOne'").get() as { id: number };
    const vol1ImgForPost = imagesBefore.find((img) => img.relative_path.includes('CreatorOne'))!;
    const vol1Post = env.db.prepare('SELECT post_id FROM post_items WHERE image_id = ? LIMIT 1').get(vol1ImgForPost.id) as { post_id: number };
    const lcfRow = env.db
      .prepare("SELECT id, creator_id FROM archive_catalog_local_creator_folders WHERE relative_path = 'CreatorOne' AND is_active = 1 LIMIT 1")
      .get() as { id: number; creator_id: number | null } | undefined;
    let lcfId: number;
    if (lcfRow) {
      lcfId = lcfRow.id;
      if (lcfRow.creator_id !== creatorOneId) {
        env.db
          .prepare('UPDATE archive_catalog_local_creator_folders SET creator_id = ?, updated_at = ? WHERE id = ?')
          .run(creatorOneId, nowIso, lcfId);
      }
    } else {
      lcfId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_local_creator_folders
               (creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, match_method, is_active, volume_id, scanned_at, created_at, updated_at)
             VALUES (?, ?, ?, 'CreatorOne', ?, 'CreatorOne', 'matched', 'manual', 1, 1, ?, ?, ?)`
          )
          .run(creatorOneId, creatorOneFolder.id, env.dirs.GALLERY_ROOT, vol1CreatorAbs, nowIso, nowIso, nowIso).lastInsertRowid
      );
    }
    const existingLw = env.db
      .prepare('SELECT id, work_id FROM archive_catalog_local_works WHERE local_creator_folder_id = ? LIMIT 1')
      .get(lcfId) as { id: number; work_id: number | null } | undefined;
    const workId =
      existingLw?.work_id ??
      Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at)
             VALUES (?, 'Set01', ?, ?)`
          )
          .run(creatorOneId, nowIso, nowIso).lastInsertRowid
      );
    let localWorkId: number;
    if (existingLw) {
      localWorkId = existingLw.id;
      if (existingLw.work_id !== workId) {
        env.db
          .prepare('UPDATE archive_catalog_local_works SET work_id = ?, updated_at = ? WHERE id = ?')
          .run(workId, nowIso, localWorkId);
      }
    } else {
      localWorkId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_local_works
               (local_creator_folder_id, work_id, post_id, folder_name, relative_path, absolute_path, image_count, video_count, match_status, is_active, scanned_at, created_at, updated_at)
             VALUES (?, ?, ?, 'Set01', 'Set01', ?, 1, 0, 'matched', 1, ?, ?, ?)`
          )
          .run(lcfId, workId, vol1Post.post_id, vol1WorkAbs, nowIso, nowIso, nowIso).lastInsertRowid
      );
    }
    const srcColId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_collections (creator_id, source, source_collection_id, title, observed_at, created_at, updated_at)
           VALUES (?, 'synthetic', 'mv04-col', 'Synthetic Col', ?, ?, ?)`
        )
        .run(creatorOneId, nowIso, nowIso, nowIso).lastInsertRowid
    );
    const srcWorkId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_source_works (work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
           VALUES (?, ?, 'synthetic', 'mv04-sw-1', 1, 'Set01', 1, ?, ?)`
        )
        .run(workId, srcColId, nowIso, nowIso).lastInsertRowid
    );
    const decisionId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_work_decisions (decision_key, kind, work_id, local_work_id, source_work_id, reason, payload_json, state, created_at)
           VALUES ('mv04-accept-1', 'accept_version', ?, ?, ?, 'Synthetic test', '{}', 'active', ?)`
        )
        .run(workId, localWorkId, srcWorkId, nowIso).lastInsertRowid
    );
    const fulfillmentId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_local_fulfillments
             (decision_id, work_id, source_work_id, local_work_id, source_snapshot_json, local_snapshot_json, reason, state, created_at)
           VALUES (?, ?, ?, ?, '{}', ?, 'Synthetic acceptance', 'active', ?)`
        )
        .run(decisionId, workId, srcWorkId, localWorkId, JSON.stringify({ path: vol1WorkAbs }), nowIso).lastInsertRowid
    );
    const adjustmentId = Number(
      env.db
        .prepare(
          `INSERT INTO media_fulfillment_adjustments (fulfillment_id, before_snapshot_json, after_snapshot_json, reason)
           VALUES (?, ?, ?, 'Synthetic media adjustment')`
        )
        .run(fulfillmentId, JSON.stringify({ path: vol1WorkAbs }), JSON.stringify({ path: vol1WorkAbs })).lastInsertRowid
    );

    // 2. Shift Vol 1 directory to simulate Windows drive-letter drift (vol-1 -> vol-1-shifted)
    const vol1Shifted = path.join(root, 'vol-1-shifted');
    await fs.rename(env.dirs.GALLERY_ROOT, vol1Shifted);
    env.volumeRegistryService.invalidateCache();

    const preflightSingle = await requestTestApp(
      env.app,
      'POST',
      '/api/admin/storage/volumes/1/rebind/preflight',
      adminHeaders,
      { newRootPath: vol1Shifted }
    );
    expect(preflightSingle.status).toBe(200);
    expectNoHostPathLeak(preflightSingle.body, root);
    const singlePlan = preflightSingle.body as {
      canCommit: boolean;
      proofLevel: string;
      planDigest: string;
    };
    expect(singlePlan.canCommit).toBe(true);
    expect(singlePlan.proofLevel).toBe('A_ANCHOR_EXACT');

    const commitSingle = await requestTestApp(
      env.app,
      'POST',
      '/api/admin/storage/volumes/1/rebind/commit',
      adminHeaders,
      { newRootPath: vol1Shifted, planDigest: singlePlan.planDigest }
    );
    expect(commitSingle.status).toBe(200);
    expectNoHostPathLeak(commitSingle.body, root);
    const singleCommitBody = commitSingle.body as {
      ok: boolean;
      updatedCounts: { images: number; localCreatorFolders: number; localWorks: number; localFulfillments: number; mediaFulfillmentAdjustments: number };
    };
    expect(singleCommitBody.ok).toBe(true);
    expect(singleCommitBody.updatedCounts.images).toBe(0);
    expect(singleCommitBody.updatedCounts.localCreatorFolders).toBeGreaterThanOrEqual(1);
    expect(singleCommitBody.updatedCounts.localWorks).toBeGreaterThanOrEqual(1);
    expect(singleCommitBody.updatedCounts.localFulfillments).toBe(1);
    expect(singleCommitBody.updatedCounts.mediaFulfillmentAdjustments).toBe(2);

    // Verify ZERO writes to images table (absolute_path stays untouched!), while storage_volumes.root_path updated and legacy_gallery_root preserved (#4=B)
    const imagesAfterSingle = env.db.prepare('SELECT id, folder_id, relative_path, absolute_path FROM images ORDER BY id ASC').all();
    expect(imagesAfterSingle).toEqual(imagesBefore);

    const vol1Row = env.db.prepare('SELECT root_path, legacy_gallery_root FROM storage_volumes WHERE id = 1').get() as {
      root_path: string;
      legacy_gallery_root: string | null;
    };
    expect(path.resolve(vol1Row.root_path)).toBe(path.resolve(vol1Shifted));
    expect(vol1Row.legacy_gallery_root).toBeTruthy();

    // Verify snapshot JSON columns were rewritten cleanly
    const updatedFulfillment = env.db
      .prepare('SELECT local_snapshot_json FROM archive_catalog_local_fulfillments WHERE id = ?')
      .get(fulfillmentId) as { local_snapshot_json: string };
    expect(updatedFulfillment.local_snapshot_json).toContain('vol-1-shifted');
    const updatedAdjustment = env.db
      .prepare('SELECT before_snapshot_json, after_snapshot_json FROM media_fulfillment_adjustments WHERE id = ?')
      .get(adjustmentId) as { before_snapshot_json: string; after_snapshot_json: string };
    expect(updatedAdjustment.before_snapshot_json).toContain('vol-1-shifted');
    expect(updatedAdjustment.after_snapshot_json).toContain('vol-1-shifted');

    // Verify original media serves 200 from shifted root
    const vol1Img = imagesBefore.find((img) => img.relative_path.includes('CreatorOne'))!;
    const origRes = await requestTestApp(env.app, 'GET', `/api/originals/${vol1Img.id}`);
    expect(origRes.status).toBe(200);

    // Verify envDrift reported since process.env.GALLERY_ROOT still points to old vol-1
    const afterDriftList = await requestTestApp(env.app, 'GET', '/api/admin/storage/volumes');
    expect(afterDriftList.status).toBe(200);
    expect((afterDriftList.body as { envDrift: { hasDrift: boolean } }).envDrift.hasDrift).toBe(true);
    expectNoHostPathLeak(afterDriftList.body, root);

    // 3. Atomic batch swap: swap vol1Shifted <-> VOL2_ROOT on disk (G:\ <-> Z:\ drift!)
    const swapTemp = path.join(root, 'swap-staging-tmp');
    await fs.rename(vol1Shifted, swapTemp);
    await fs.rename(env.dirs.VOL2_ROOT, vol1Shifted);
    await fs.rename(swapTemp, env.dirs.VOL2_ROOT);
    env.volumeRegistryService.invalidateCache();

    const mappings = [
      { volumeId: 1, newRootPath: env.dirs.VOL2_ROOT },
      { volumeId: vol2Id, newRootPath: vol1Shifted }
    ];
    const batchPreflight = await requestTestApp(
      env.app,
      'POST',
      '/api/admin/storage/volumes/rebind-batch/preflight',
      adminHeaders,
      { mappings }
    );
    expect(batchPreflight.status).toBe(200);
    expectNoHostPathLeak(batchPreflight.body, root);
    const batchPlan = batchPreflight.body as { canCommit: boolean; batchPlanDigest: string; items: Array<{ proofLevel: string }> };
    expect(batchPlan.canCommit).toBe(true);
    expect(batchPlan.items).toHaveLength(2);
    expect(batchPlan.items.every((item) => item.proofLevel === 'A_ANCHOR_EXACT')).toBe(true);

    const batchCommit = await requestTestApp(
      env.app,
      'POST',
      '/api/admin/storage/volumes/rebind-batch/commit',
      adminHeaders,
      { mappings, batchPlanDigest: batchPlan.batchPlanDigest }
    );
    expect(batchCommit.status).toBe(200);
    expectNoHostPathLeak(batchCommit.body, root);

    // Still ZERO writes to images table after batch swap, and both volumes serve originals 200!
    expect(env.db.prepare('SELECT id, folder_id, relative_path, absolute_path FROM images ORDER BY id ASC').all()).toEqual(imagesBefore);
    for (const img of imagesBefore) {
      const res = await requestTestApp(env.app, 'GET', `/api/originals/${img.id}`);
      expect(res.status).toBe(200);
    }
  });

  it('MV-06: rebinds a manually moved creator across volumes with LIKE escape, case-mismatch guard, #5=A trash blocker, #6=B honest mtime drift, offline confirmation gate & ID/like/collection preservation', async () => {
    const env = await initIsolatedEnv();

    // Seed two sibling creators whose names test SQLite LIKE `_` wildcard escaping: Alpha_One vs AlphaXOne
    await writeJpeg(env.dirs.GALLERY_ROOT, 'Alpha_One/Album01/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'Alpha_One/Stories/2026-01/s1.jpg', tinyJpegB);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'AlphaXOne/Album02/02.jpg', tinyJpegA);

    const createVol2 = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes', adminHeaders, {
      displayName: 'Secondary Volume B',
      rootPath: env.dirs.VOL2_ROOT,
      accessMode: 'read_write',
      writeIdentityFile: true
    });
    expect(createVol2.status).toBe(201);
    const vol2Id = (createVol2.body as { volume: { id: number } }).volume.id;

    await env.scannerService.scanAllAndRefreshCatalog('manual', { repairUnchangedDerivatives: false });

    const alphaFolder = env.db.prepare("SELECT id, volume_id FROM folders WHERE folder_path = 'Alpha_One'").get() as {
      id: number;
      volume_id: number;
    };
    const siblingFolder = env.db.prepare("SELECT id, volume_id FROM folders WHERE folder_path = 'AlphaXOne'").get() as {
      id: number;
      volume_id: number;
    };
    expect(alphaFolder.volume_id).toBe(1);
    expect(siblingFolder.volume_id).toBe(1);

    const alphaImg = env.db
      .prepare(
        `SELECT i.id, pi.post_id
         FROM images i
         JOIN post_items pi ON pi.image_id = i.id
         WHERE i.relative_path = 'Alpha_One/Album01/01.jpg'`
      )
      .get() as { id: number; post_id: number };
    expect(alphaImg).toBeTruthy();

    // Add a Like and a Collection bookmark on Alpha_One's post/image (must survive cross-volume rebind untouched!)
    const likeRes = await requestTestApp(env.app, 'POST', `/api/posts/${alphaImg.post_id}/like`, adminHeaders);
    expect(likeRes.status).toBe(200);
    const saveRes = await requestTestApp(env.app, 'POST', `/api/posts/${alphaImg.post_id}/save`, adminHeaders);
    expect(saveRes.status).toBe(200);
    const colListRes = await requestTestApp(env.app, 'GET', '/api/collections');
    expect(colListRes.status).toBe(200);
    const defaultColId = (colListRes.body as { items: Array<{ id: number }> }).items[0]!.id;

    // Move Alpha_One manually from Vol 1 -> Vol 2
    const targetAlphaWrongCase = path.join(env.dirs.VOL2_ROOT, 'alpha_one');
    const targetAlphaExact = path.join(env.dirs.VOL2_ROOT, 'Alpha_One');
    await fs.rename(path.join(env.dirs.GALLERY_ROOT, 'Alpha_One'), targetAlphaWrongCase);

    // 1. Exact case-mismatch check (real disk entry name is 'alpha_one', DB has 'Alpha_One')
    const caseMismatchPre = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/preflight', adminHeaders, {
      creatorFolderId: alphaFolder.id,
      toVolumeId: vol2Id
    });
    expect(caseMismatchPre.status).toBe(200);
    expect((caseMismatchPre.body as { canCommit: boolean; blockers: Array<{ code: string }> }).canCommit).toBe(false);
    expect((caseMismatchPre.body as { blockers: Array<{ code: string }> }).blockers.some((b) => b.code === 'CASE_MISMATCH_REQUIRED')).toBe(true);

    // Fix casing on disk to exact 'Alpha_One'
    const caseTemp = path.join(env.dirs.VOL2_ROOT, 'Alpha_One_tmp_case');
    await fs.rename(targetAlphaWrongCase, caseTemp);
    await fs.rename(caseTemp, targetAlphaExact);

    // 2. Active trash blocker (#5=A): insert a media_trash_entries row for Alpha_One -> must block with CREATOR_HAS_TRASHED_WORKS_OR_MEDIA
    env.db
      .prepare(
        `INSERT INTO media_trash_entries (image_id, post_id, original_position, original_post_type, original_order_json, trashed_at, active)
         VALUES (?, ?, 1, 'single', '[]', datetime('now'), 1)`
      )
      .run(alphaImg.id, alphaImg.post_id);

    const trashBlockedPre = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/preflight', adminHeaders, {
      creatorFolderId: alphaFolder.id,
      toVolumeId: vol2Id
    });
    expect(trashBlockedPre.status).toBe(200);
    expect((trashBlockedPre.body as { canCommit: boolean }).canCommit).toBe(false);
    expect(
      (trashBlockedPre.body as { blockers: Array<{ code: string }> }).blockers.some(
        (b) => b.code === 'CREATOR_HAS_TRASHED_WORKS_OR_MEDIA'
      )
    ).toBe(true);

    // Clear the test trash row
    env.db.prepare('DELETE FROM media_trash_entries WHERE image_id = ?').run(alphaImg.id);

    // 3. Induce mtime drift (+120s) on target file (#6=B): must allow commit with honest mtimeDriftCount >= 1 & mtimePreserved = false
    const driftedFile = path.join(targetAlphaExact, 'Album01', '01.jpg');
    const st = await fs.stat(driftedFile);
    const shiftedDate = new Date(st.mtimeMs + 120_000);
    await fs.utimes(driftedFile, shiftedDate, shiftedDate);

    // Verify admin overview detects Alpha_One as a rebind candidate
    const overviewRes = await requestTestApp(env.app, 'GET', '/api/admin/storage/volumes');
    expect(overviewRes.status).toBe(200);
    expect(
      (overviewRes.body as { rebindCandidates: Array<{ ownerFolderId: number | null }> }).rebindCandidates.some(
        (c) => c.ownerFolderId === alphaFolder.id
      )
    ).toBe(true);

    const preflightOk = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/preflight', adminHeaders, {
      creatorFolderId: alphaFolder.id,
      toVolumeId: vol2Id
    });
    expect(preflightOk.status).toBe(200);
    const plan = preflightOk.body as {
      canCommit: boolean;
      planDigest: string;
      summary: { mtimeDriftCount: number; mtimePreserved: boolean; matchedImageCount: number };
    };
    expect(plan.canCommit).toBe(true);
    expect(plan.summary.matchedImageCount).toBeGreaterThanOrEqual(2);
    expect(plan.summary.mtimeDriftCount).toBeGreaterThanOrEqual(1);
    expect(plan.summary.mtimePreserved).toBe(false);

    // 4. Commit cross-volume creator rebind
    const commitRes = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/commit', adminHeaders, {
      creatorFolderId: alphaFolder.id,
      toVolumeId: vol2Id,
      planDigest: plan.planDigest
    });
    expect(commitRes.status).toBe(200);
    const commitBody = commitRes.body as { ok: boolean; eventId: number; mtimePreserved: boolean; updatedCounts: { folders: number } };
    expect(commitBody.ok).toBe(true);
    expect(commitBody.eventId).toBeGreaterThan(0);
    expect(commitBody.mtimePreserved).toBe(false);
    expect(commitBody.updatedCounts.folders).toBeGreaterThanOrEqual(2);

    // Verify Alpha_One + its child folders moved to Vol 2, while sibling AlphaXOne stayed untouched on Vol 1 (SQLite LIKE `_` escaped!)
    const alphaFoldersAfter = env.db
      .prepare("SELECT folder_path, volume_id FROM folders WHERE folder_path = 'Alpha_One' OR folder_path LIKE 'Alpha\\_One/%' ESCAPE '\\'")
      .all() as Array<{ folder_path: string; volume_id: number }>;
    expect(alphaFoldersAfter.length).toBeGreaterThanOrEqual(2);
    expect(alphaFoldersAfter.every((row) => row.volume_id === vol2Id)).toBe(true);

    const siblingAfter = env.db.prepare("SELECT volume_id FROM folders WHERE folder_path = 'AlphaXOne'").get() as { volume_id: number };
    expect(siblingAfter.volume_id).toBe(1);

    // Verify postId, imageId, Like, Collection membership, and original serving from Vol 2 are 100% preserved!
    const alphaImgAfter = env.db
      .prepare(
        `SELECT i.id, pi.post_id
         FROM images i
         JOIN post_items pi ON pi.image_id = i.id
         WHERE i.relative_path = 'Alpha_One/Album01/01.jpg'`
      )
      .get() as { id: number; post_id: number };
    expect(alphaImgAfter).toEqual(alphaImg);
    const likesAfter = await requestTestApp(env.app, 'GET', '/api/likes');
    expect(likesAfter.status).toBe(200);
    expect((likesAfter.body as { items: Array<{ id: number }> }).items.some((item) => item.id === alphaImg.post_id)).toBe(true);
    const colItemsAfter = await requestTestApp(env.app, 'GET', `/api/posts/${alphaImg.post_id}/collections`);
    expect(colItemsAfter.status).toBe(200);
    expect((colItemsAfter.body as { isSaved: boolean; items: Array<{ id: number; containsImage: boolean }> }).isSaved).toBe(true);
    expect(
      (colItemsAfter.body as { items: Array<{ id: number; containsImage: boolean }> }).items.some(
        (item) => item.id === defaultColId && item.containsImage
      )
    ).toBe(true);
    expect((await requestTestApp(env.app, 'GET', `/api/originals/${alphaImg.id}`)).status).toBe(200);

    // 5. Offline source confirmation gate: move AlphaXOne to Vol 2 & take Vol 1 offline
    await fs.rename(path.join(env.dirs.GALLERY_ROOT, 'AlphaXOne'), path.join(env.dirs.VOL2_ROOT, 'AlphaXOne'));
    await fs.rm(env.dirs.GALLERY_ROOT, { recursive: true, force: true });
    env.volumeRegistryService.invalidateCache();

    const offlinePre = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/preflight', adminHeaders, {
      creatorFolderId: siblingFolder.id,
      toVolumeId: vol2Id
    });
    expect(offlinePre.status).toBe(200);
    const offlinePlan = offlinePre.body as {
      canCommit: boolean;
      requiresSourceOfflineConfirmation: boolean;
      planDigest: string;
    };
    expect(offlinePlan.canCommit).toBe(true);
    expect(offlinePlan.requiresSourceOfflineConfirmation).toBe(true);

    // Commit without confirmSourceOffline must return 409
    const rejectedOfflineCommit = await requestTestApp(
      env.app,
      'POST',
      '/api/admin/storage/rebind-creator/commit',
      adminHeaders,
      { creatorFolderId: siblingFolder.id, toVolumeId: vol2Id, planDigest: offlinePlan.planDigest }
    );
    expect(rejectedOfflineCommit.status).toBe(409);

    // Commit with explicit confirmSourceOffline: true succeeds!
    const acceptedOfflineCommit = await requestTestApp(
      env.app,
      'POST',
      '/api/admin/storage/rebind-creator/commit',
      adminHeaders,
      {
        creatorFolderId: siblingFolder.id,
        toVolumeId: vol2Id,
        planDigest: offlinePlan.planDigest,
        confirmSourceOffline: true
      }
    );
    expect(acceptedOfflineCommit.status).toBe(200);
    expect((env.db.prepare("SELECT volume_id FROM folders WHERE folder_path = 'AlphaXOne'").get() as { volume_id: number }).volume_id).toBe(
      vol2Id
    );
  });

  it('MV-09: enforces #1=A secondary staging gate, #3=A pause/resume, safe volume removal, secondary-volume web admission + drive-letter rebind plan resume + cross-volume creator mismatch 409 + download claim filtering', async () => {
    const env = await initIsolatedEnv();

    // 1. Add secondary Vol 2 WITHOUT staging paths + empty Vol 3
    const vol2Create = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes', adminHeaders, {
      displayName: 'Volume B',
      rootPath: env.dirs.VOL2_ROOT,
      accessMode: 'read_write',
      writeIdentityFile: true
    });
    expect(vol2Create.status).toBe(201);
    const vol2Id = (vol2Create.body as { volume: { id: number } }).volume.id;

    const vol3Create = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes', adminHeaders, {
      displayName: 'Temporary Empty Vol C',
      rootPath: env.dirs.VOL3_ROOT,
      accessMode: 'read_only_archive',
      writeIdentityFile: true
    });
    expect(vol3Create.status).toBe(201);
    const vol3Id = (vol3Create.body as { volume: { id: number } }).volume.id;

    // Safe remove empty Vol 3 succeeds (200); primary Vol 1 cannot be removed (409)
    expect((await requestTestApp(env.app, 'DELETE', `/api/admin/storage/volumes/${vol3Id}`, adminHeaders)).status).toBe(200);
    expect((await requestTestApp(env.app, 'DELETE', '/api/admin/storage/volumes/1', adminHeaders)).status).toBe(409);

    // 2. #1=A upfront staging check: Vol 2 has no waiting_root_path -> settings exposes exact locked Chinese hint, preview rejected upfront 409
    const admSettingsBefore = await requestTestApp(env.app, 'GET', '/api/admin/local-admission/settings');
    expect(admSettingsBefore.status).toBe(200);
    const vol2OptionBefore = (
      admSettingsBefore.body as {
        volumes: Array<{ id: number; canDirectWebIngest: boolean; webIngestDisabledReason: string | null }>;
      }
    ).volumes.find((v) => v.id === vol2Id)!;
    expect(vol2OptionBefore.canDirectWebIngest).toBe(false);
    expect(vol2OptionBefore.webIngestDisabledReason).toBe(
      '当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）'
    );

    const creatorId = new env.ManagedCreatorService(env.db, env.dirs.GALLERY_ROOT).create({
      name: 'SecondaryCreator',
      rating: 'R15',
      preference: 'liked'
    }).id;

    const blockedPreview = await requestTestApp(env.app, 'POST', '/api/admin/local-admission/previews', adminHeaders, {
      creatorId,
      parent: 'SecondaryCreator',
      directories: ['SetOne'],
      acceptExistingVersion: true,
      targetVolumeId: vol2Id
    });
    expect(blockedPreview.status).toBe(409);

    // 3. #3=A pause/resume on secondary volume
    const pauseRes = await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      isEnabled: false
    });
    expect(pauseRes.status).toBe(200);
    expect((pauseRes.body as { volume: { state: string; isEnabled: boolean } }).volume).toMatchObject({
      state: 'disabled',
      isEnabled: false
    });

    // Re-enable Vol 2 AND configure same-disk waitingRootPath & processingRootPath
    const enableAndStageRes = await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      isEnabled: true,
      waitingRootPath: env.dirs.WAITING_VOL2,
      processingRootPath: env.dirs.PROCESSING_VOL2
    });
    expect(enableAndStageRes.status).toBe(200);
    expect((enableAndStageRes.body as { volume: { canDirectWebIngest: boolean } }).volume.canDirectWebIngest).toBe(true);

    // 4. Direct local folder admission into secondary Vol 2 (new creator)
    const admissionService = new env.LocalFolderAdmissionService(env.db, env.dirs.GALLERY_ROOT);
    await writeJpeg(env.dirs.WAITING_VOL2, 'SecondaryCreator/SetA/01.jpg', tinyJpegA);
    const previewA = await admissionService.preview({
      creatorId,
      inputRoot: path.join(env.dirs.WAITING_VOL2, 'SecondaryCreator'),
      directories: ['SetA'],
      targetVolumeId: vol2Id
    });
    expect(previewA.targetVolumeId).toBe(vol2Id);
    const applyA = await admissionService.apply({
      ...previewA,
      confirmed: true,
      items: previewA.items.map((item) => ({ ...item, reason: 'Synthetic secondary volume admission' }))
    });
    expect(applyA.completed).toBe(true);
    await expect(fs.stat(path.join(env.dirs.VOL2_ROOT, 'SecondaryCreator', 'SetA', '01.jpg'))).resolves.toBeTruthy();

    const admittedFolder = env.db.prepare("SELECT id, volume_id FROM folders WHERE folder_path = 'SecondaryCreator'").get() as {
      id: number;
      volume_id: number;
    };
    expect(admittedFolder.volume_id).toBe(vol2Id);
    const admittedLcf = env.db
      .prepare('SELECT volume_id FROM archive_catalog_local_creator_folders WHERE creator_id = ? AND is_active = 1')
      .get(creatorId) as { volume_id: number };
    expect(admittedLcf.volume_id).toBe(vol2Id);

    // Non-empty Vol 2 cannot be removed safely (409 VOLUME_NOT_EMPTY)
    expect((await requestTestApp(env.app, 'DELETE', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders)).status).toBe(409);

    // 5. Drive-letter rebind preserves immutable plan content_hash and resumes confirmed plan cleanly!
    await writeJpeg(env.dirs.WAITING_VOL2, 'SecondaryCreator/SetB/02.jpg', tinyJpegB);
    const previewB = await admissionService.preview({
      creatorId,
      inputRoot: path.join(env.dirs.WAITING_VOL2, 'SecondaryCreator'),
      directories: ['SetB'],
      targetVolumeId: vol2Id
    });
    const confirmedPlanB = {
      ...previewB,
      confirmed: true,
      items: previewB.items.map((item) => ({ ...item, reason: 'Resume after drive-letter shift' }))
    };
    // Persist confirmed plan before execution by simulating an interrupted scan during first apply or persisting plan record directly
    const { admissionPlanSchema } = await import('../src/services/local-folder-admission-service.js');
    const parsedPlanB = admissionPlanSchema.parse(confirmedPlanB);
    const { createHash } = await import('node:crypto');
    const originalPlanHash = createHash('sha256').update(JSON.stringify(parsedPlanB)).digest('hex');
    env.db
      .prepare('INSERT INTO archive_local_admission_plans(plan_id, payload_json, content_hash, target_volume_id, target_volume_uuid) VALUES (?, ?, ?, ?, ?)')
      .run(parsedPlanB.planId, JSON.stringify(parsedPlanB), originalPlanHash, parsedPlanB.targetVolumeId ?? null, parsedPlanB.targetVolumeUuid ?? null);
    env.db
      .prepare('INSERT INTO archive_local_admission_items(plan_id, item_key, state, manifest_json) VALUES (?, ?, ?, ?)')
      .run(parsedPlanB.planId, parsedPlanB.items[0]!.key, 'planned', JSON.stringify(parsedPlanB.items[0]!.manifest));

    // Rebind Vol 2 root to vol-2-shifted AND move waiting root to waiting-2-shifted
    const vol2Shifted = path.join(root, 'vol-2-shifted');
    const waiting2Shifted = path.join(root, 'waiting-2-shifted');
    await fs.rename(env.dirs.VOL2_ROOT, vol2Shifted);
    await fs.rename(env.dirs.WAITING_VOL2, waiting2Shifted);
    env.volumeRegistryService.invalidateCache();

    const preVol2Rebind = await requestTestApp(
      env.app,
      'POST',
      `/api/admin/storage/volumes/${vol2Id}/rebind/preflight`,
      adminHeaders,
      { newRootPath: vol2Shifted }
    );
    expect(preVol2Rebind.status).toBe(200);
    const vol2RebindCommit = await requestTestApp(
      env.app,
      'POST',
      `/api/admin/storage/volumes/${vol2Id}/rebind/commit`,
      adminHeaders,
      { newRootPath: vol2Shifted, planDigest: (preVol2Rebind.body as { planDigest: string }).planDigest }
    );
    expect(vol2RebindCommit.status).toBe(200);
    await requestTestApp(env.app, 'PATCH', `/api/admin/storage/volumes/${vol2Id}`, adminHeaders, {
      waitingRootPath: waiting2Shifted
    });

    // Now resume confirmedPlanB — content_hash stays immutable, files move from shifted waiting root to shifted Vol 2 root!
    const resumedB = await admissionService.apply(confirmedPlanB);
    expect(resumedB.completed).toBe(true);
    const savedPlanBAfter = env.db
      .prepare('SELECT content_hash FROM archive_local_admission_plans WHERE plan_id = ?')
      .get(parsedPlanB.planId) as { content_hash: string };
    expect(savedPlanBAfter.content_hash).toBe(originalPlanHash);
    await expect(fs.stat(path.join(vol2Shifted, 'SecondaryCreator', 'SetB', '02.jpg'))).resolves.toBeTruthy();

    // 6. Cross-volume creator rebind fails closed on unexecuted confirmed plan with ADMISSION_PLAN_VOLUME_MISMATCH (409)
    await writeJpeg(waiting2Shifted, 'SecondaryCreator/SetC/03.jpg', tinyJpegA);
    const previewC = await admissionService.preview({
      creatorId,
      inputRoot: path.join(waiting2Shifted, 'SecondaryCreator'),
      directories: ['SetC'],
      targetVolumeId: vol2Id
    });
    const confirmedPlanC = {
      ...previewC,
      confirmed: true,
      items: previewC.items.map((item) => ({ ...item, reason: 'Will mismatch after creator cross-volume rebind' }))
    };

    // Move SecondaryCreator from vol2Shifted -> Vol 1 (keep another creator on Vol 2 so Vol 2 stays non-empty online_verified)
    await writeJpeg(vol2Shifted, 'KeepOnVol2/SetK/k1.jpg', tinyJpegA);
    await fs.rename(path.join(vol2Shifted, 'SecondaryCreator'), path.join(env.dirs.GALLERY_ROOT, 'SecondaryCreator'));
    const creatorPre = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/preflight', adminHeaders, {
      creatorFolderId: admittedFolder.id,
      toVolumeId: 1
    });
    expect(creatorPre.status).toBe(200);
    const creatorPreBody = creatorPre.body as {
      canCommit: boolean;
      requiresSourceOfflineConfirmation: boolean;
      planDigest: string;
    };
    expect(creatorPreBody.canCommit).toBe(true);
    const creatorCommit = await requestTestApp(env.app, 'POST', '/api/admin/storage/rebind-creator/commit', adminHeaders, {
      creatorFolderId: admittedFolder.id,
      toVolumeId: 1,
      planDigest: creatorPreBody.planDigest,
      ...(creatorPreBody.requiresSourceOfflineConfirmation ? { confirmSourceOffline: true } : {})
    });
    expect(creatorCommit.status).toBe(200);

    await expect(admissionService.apply(confirmedPlanC)).rejects.toBeInstanceOf(env.AdmissionPlanVolumeMismatchError);

    // 7. Download task claim() filters out creators whose owning volume is read-only / disabled
    const nowIso9 = new Date().toISOString();
    const vol2ReadOnlyCreatorId = new env.ManagedCreatorService(env.db, env.dirs.GALLERY_ROOT).create({
      name: 'ReadOnlyVolCreator',
      rating: 'R15',
      preference: 'liked'
    }).id;
    env.db
      .prepare(
        `INSERT INTO archive_catalog_local_creator_folders
           (creator_id, root_path, relative_path, absolute_path, folder_name, match_status, match_method, is_active, volume_id, scanned_at, created_at, updated_at)
         VALUES (?, ?, 'ReadOnlyVolCreator', ?, 'ReadOnlyVolCreator', 'matched', 'manual', 1, ?, ?, ?, ?)`
      )
      .run(vol2ReadOnlyCreatorId, vol2Shifted, path.join(vol2Shifted, 'ReadOnlyVolCreator'), vol2Id, nowIso9, nowIso9, nowIso9);

    const srcColId9 = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_collections (creator_id, source, source_collection_id, title, observed_at, created_at, updated_at)
           VALUES (?, 'synthetic', 'mv09-col-1', 'Source Col', ?, ?, ?)`
        )
        .run(vol2ReadOnlyCreatorId, nowIso9, nowIso9, nowIso9).lastInsertRowid
    );
    const workId9 = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at)
           VALUES (?, 'Remote Set 1', ?, ?)`
        )
        .run(vol2ReadOnlyCreatorId, nowIso9, nowIso9).lastInsertRowid
    );
    const srcWorkId9 = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_source_works (work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
           VALUES (?, ?, 'synthetic', 'mv09-sw-1', 1, 'Remote Set 1', 1, ?, ?)`
        )
        .run(workId9, srcColId9, nowIso9, nowIso9).lastInsertRowid
    );
    const dlTaskId = Number(
      env.db
        .prepare(
          `INSERT INTO archive_catalog_download_tasks (source_work_id, provider, target_root, target_relative_directory, target_filename, status, created_at, updated_at)
           VALUES (?, 'baidu', ?, 'ReadOnlyVolCreator', '001.zip', 'pending', ?, ?)`
        )
        .run(srcWorkId9, env.dirs.INBOX_PRIMARY, nowIso9, nowIso9).lastInsertRowid
    );
    env.db
      .prepare(
        `INSERT INTO archive_catalog_deliveries
           (collection_id, provider, delivery_key, delivery_type, status, source_folder_name, destination_path, first_seen_at, last_seen_at)
         VALUES (?, 'baidu', 'mv09-del-1', 'owned-folder', 'saved', 'ReadOnlyVolCreator', '/cos/ReadOnlyVolCreator', ?, ?)`
      )
      .run(srcColId9, nowIso9, nowIso9);

    // Positive control FIRST (C6-05): while Vol 2 is online + read_write, claim() MUST succeed!
    const downloadTaskService = new env.ArchiveDownloadTaskService(env.db);
    const positiveClaimed = downloadTaskService.claim({
      workerId: 'test-worker-positive',
      seedTaskId: dlTaskId,
      limit: 5
    });
    expect(positiveClaimed.map((task) => task.id)).toEqual([dlTaskId]);
    // Reset back to pending before testing non-writable gate
    env.db
      .prepare("UPDATE archive_catalog_download_tasks SET status = 'pending', claimed_by = NULL, claimed_at = NULL WHERE id = ?")
      .run(dlTaskId);

    // Switch Vol 2 to read_only_archive -> both auto-claim and seedTaskId claim MUST block!
    const { volumeManagementService } = await import('../src/services/volume-management-service.js');
    const updatedVol2 = await volumeManagementService.updateVolume(vol2Id, {
      accessMode: 'read_only_archive'
    });
    expect(updatedVol2.accessMode).toBe('read_only_archive');
    expect(updatedVol2.isWritable).toBe(false);
    const claimedWhileReadOnly = downloadTaskService.claim({
      workerId: 'test-worker',
      limit: 5
    });
    expect(claimedWhileReadOnly).toHaveLength(0);
    expect(() =>
      downloadTaskService.claim({
        workerId: 'test-worker',
        seedTaskId: dlTaskId,
        limit: 5
      })
    ).toThrow(/不能领取下载任务/);
  });
});
