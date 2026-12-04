import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import chokidar from 'chokidar';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

describe.sequential('Wave 6 PR #6B second review: isolated fault-injection & identity-preservation regressions (R2-01..R2-09)', () => {
  let tempRoot = '';
  let root = '';
  const closers: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-mv-6b-r2-'));
    tinyJpegA = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 170, g: 85, b: 130 } }
    })
      .jpeg({ quality: 80 })
      .toBuffer();
    tinyJpegB = await sharp({
      create: { width: 48, height: 32, channels: 3, background: { r: 70, g: 150, b: 210 } }
    })
      .jpeg({ quality: 80 })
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
        // Ignore transient Windows handle teardown
      });
    }
  });

  async function initTwoVolumeEnv(extraEnv: Record<string, string> = {}) {
    const dirs = {
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: path.join(root, 'vol-1'),
      VOL2_ROOT: path.join(root, 'vol-2'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbnails'),
      PREVIEWS_DIR: path.join(root, 'previews'),
      BACKUP_ROOT: path.join(root, 'backups')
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
    const { appConfig } = await import('../src/config/env.js');
    const { storageService } = await import('../src/services/storage-service.js');
    const { databaseManager } = await import('../src/db/database.js');
    const repositories = await import('../src/db/repositories.js');
    const { scannerService } = await import('../src/services/scanner-service.js');
    const { watcherService } = await import('../src/services/watcher-service.js');
    const { permanentDeletionService, PermanentDeletionService, SimulatedDeletionInterruptionError } = await import(
      '../src/services/permanent-deletion-service.js'
    );
    const { WorkRemovalService } = await import('../src/services/work-removal-service.js');
    const { isRemovedPath } = await import('../src/services/work-removal-guards.js');
    const { ArchiveCatalogService } = await import('../src/services/archive-catalog-service.js');
    const { ArchiveCatalogPipelineService } = await import('../src/services/archive-catalog-pipeline-service.js');
    const { derivativeMigrationService } = await import('../src/services/derivative-migration-service.js');
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const { detectCrossVolumeCreatorConflicts } = await import('../src/services/cross-volume-conflict-service.js');
    const { computeCanonicalRootKey, normalizeVolumeRootPath } = await import(
      '../src/db/storage-volume-bootstrap.js'
    );

    storageService.prepareStartup();
    const conn = databaseManager.connection;
    closers.push(async () => {
      try {
        await watcherService.stop();
      } catch {
        // ignore
      }
      databaseManager.close();
    });

    const vol1Row = conn
      .prepare('SELECT volume_uuid FROM storage_volumes WHERE id = 1')
      .get() as { volume_uuid: string };
    const vol2Uuid = randomUUID();
    conn
      .prepare(
        `INSERT INTO storage_volumes
           (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, access_mode, sort_order)
         VALUES (2, ?, 'vol-2', 'Archive Disk B', 'local', ?, ?, 0, 1, 1, 'read_write', 1)`
      )
      .run(vol2Uuid, normalizeVolumeRootPath(dirs.VOL2_ROOT), computeCanonicalRootKey(dirs.VOL2_ROOT));

    storageService.refreshAvailability();

    return {
      dirs,
      vol1Uuid: vol1Row.volume_uuid,
      vol2Uuid,
      appConfig,
      storageService,
      databaseManager,
      conn,
      repositories,
      scannerService,
      watcherService,
      permanentDeletionService,
      PermanentDeletionService,
      SimulatedDeletionInterruptionError,
      WorkRemovalService,
      isRemovedPath,
      ArchiveCatalogService,
      ArchiveCatalogPipelineService,
      derivativeMigrationService,
      volumeRegistryService,
      detectCrossVolumeCreatorConflicts,
      computeCanonicalRootKey,
      normalizeVolumeRootPath
    };
  }

  function snapshotIdentityState(conn: ReturnType<typeof Object> & { prepare: (sql: string) => { all: () => unknown[] } }) {
    return {
      folders: conn
        .prepare('SELECT id, slug, folder_path, role, volume_id FROM folders ORDER BY id ASC')
        .all(),
      posts: conn
        .prepare('SELECT id, folder_id, source_path, is_deleted, deleted_at FROM posts ORDER BY id ASC')
        .all(),
      images: conn
        .prepare('SELECT id, folder_id, relative_path, is_deleted, deleted_at, thumbnail_path, preview_path FROM images ORDER BY id ASC')
        .all(),
      likes: conn
        .prepare('SELECT post_id FROM likes ORDER BY post_id ASC')
        .all(),
      collectionItems: conn
        .prepare('SELECT collection_id, post_id FROM collection_items ORDER BY collection_id ASC, post_id ASC')
        .all(),
      catalogCreators: conn
        .prepare('SELECT id, canonical_name, is_active FROM archive_catalog_creators ORDER BY id ASC')
        .all(),
      catalogWorks: conn
        .prepare('SELECT id, creator_id, display_title FROM archive_catalog_works ORDER BY id ASC')
        .all(),
      catalogLocalFolders: conn
        .prepare('SELECT id, creator_id, volume_id, relative_path, gallery_folder_id, is_active FROM archive_catalog_local_creator_folders ORDER BY id ASC')
        .all(),
      catalogLocalWorks: conn
        .prepare('SELECT id, work_id, post_id, relative_path, is_active FROM archive_catalog_local_works ORDER BY id ASC')
        .all()
    };
  }

  it('R2-01: failed restore of an uncommitted legacy Post blocks per-volume & full rescan from soft-deleting displaced media, preserving exact DB/media identities before and after eventual recovery', async () => {
    const env = await initTwoVolumeEnv();

    // Large enough synthetic library on Vol 1 so 1 missing Post is far below R1/R2/R3/R4/R6 thresholds:
    // 6 creators, CreatorA has 6 works; deleting 1 work out of 6 would normally pass every ScanSafetyGate threshold!
    for (let w = 1; w <= 6; w += 1) {
      await writeJpeg(env.dirs.GALLERY_ROOT, `CreatorA/Work0${w}/01.jpg`, tinyJpegA);
    }
    for (let c = 1; c <= 5; c += 1) {
      await writeJpeg(env.dirs.GALLERY_ROOT, `CreatorKeep${c}/Work01/01.jpg`, tinyJpegA);
      await writeJpeg(env.dirs.GALLERY_ROOT, `CreatorKeep${c}/Work02/01.jpg`, tinyJpegA);
    }
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorVol2/Work01/01.jpg', tinyJpegB);

    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const targetPost = env.conn
      .prepare("SELECT id, source_path FROM posts WHERE source_path = 'CreatorA/Work01'")
      .get() as { id: number; source_path: string };
    const targetImg = env.conn
      .prepare("SELECT id, relative_path, thumbnail_path, preview_path FROM images WHERE relative_path = 'CreatorA/Work01/01.jpg'")
      .get() as { id: number; relative_path: string; thumbnail_path: string; preview_path: string };
    expect(targetPost).toBeDefined();
    expect(targetImg).toBeDefined();

    // Attach Like + Collection item to target Post so full relational identity preservation is proven.
    const nowIso = new Date().toISOString();
    env.conn.prepare('INSERT INTO likes (post_id, created_at) VALUES (?, ?)').run(targetPost.id, nowIso);
    const colId = Number(
      env.conn.prepare("INSERT INTO collections (slug, name, created_at, updated_at) VALUES ('fav-set', 'FavSet', ?, ?)").run(nowIso, nowIso).lastInsertRowid
    );
    env.conn.prepare('INSERT INTO collection_items (collection_id, post_id, created_at) VALUES (?, ?, ?)').run(colId, targetPost.id, nowIso);

    const beforeSnapshot = snapshotIdentityState(env.conn);
    const originalFilePath = path.join(env.dirs.GALLERY_ROOT, 'CreatorA', 'Work01', '01.jpg');
    const thumbFilePath = path.join(env.dirs.THUMBNAILS_DIR, ...targetImg.thumbnail_path.split('/'));
    expect(fsSync.existsSync(originalFilePath)).toBe(true);
    expect(fsSync.existsSync(thumbFilePath)).toBe(true);

    // Stage 1: Interrupt legacy Post permanent deletion right AFTER moving files into quarantine (BEFORE DB commit).
    let interruptedOpId = '';
    const interruptingService = new env.PermanentDeletionService({
      afterQuarantine: (journal) => {
        interruptedOpId = journal.operationId;
        throw new env.SimulatedDeletionInterruptionError();
      }
    });
    await expect(interruptingService.deletePost(targetPost.id)).rejects.toBeInstanceOf(
      env.SimulatedDeletionInterruptionError
    );
    expect(interruptedOpId).toMatch(/^[0-9a-f-]{36}$/i);
    // Original file is now absent from gallery path and sitting in quarantine!
    expect(fsSync.existsSync(originalFilePath)).toBe(false);
    const quarantinedGalleryFile = path.join(
      env.dirs.GALLERY_ROOT,
      '.foldergram-delete-quarantine',
      'files',
      interruptedOpId,
      '0000-gallery'
    );
    expect(fsSync.existsSync(quarantinedGalleryFile)).toBe(true);

    // Stage 2: Inject persistent OS restore failure (EACCES when renaming out of quarantine) and run per-volume rescan!
    const origRenameSync = fsSync.renameSync;
    const renameSpy = vi.spyOn(fsSync, 'renameSync').mockImplementation((src, dst) => {
      if (String(src).includes('.foldergram-delete-quarantine')) {
        const err = new Error('EACCES: injected restore rename failure') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return origRenameSync(src, dst);
    });

    const failedVolScan = await env.scannerService.scanAll('manual', { volumeId: 1 });
    expect(failedVolScan?.status).toBe('failed');
    expect(failedVolScan?.discoveryTrusted).toBe(false);
    expect(failedVolScan?.safetyGuard?.blocked).toBe(true);
    expect(failedVolScan?.safetyGuard?.canConfirm).toBe(false);

    // Also run full multi-volume rescan while restore still fails -> Vol 1 MUST remain blocked & untouched!
    const failedFullScan = await env.scannerService.scanAll('manual');
    expect(failedFullScan?.status).toBe('failed');
    expect(failedFullScan?.discoveryTrusted).toBe(false);
    expect(failedFullScan?.volumeSummaries?.find((v) => v.volumeId === 1)?.status).toBe('failed');

    // Assert operation recorded recovery_pending, quarantined file untouched, and EXACT DB identity 100% unchanged!
    expect(
      env.conn.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(interruptedOpId)
    ).toEqual({ state: 'recovery_pending' });
    expect(fsSync.existsSync(quarantinedGalleryFile)).toBe(true);
    expect(snapshotIdentityState(env.conn)).toEqual(beforeSnapshot);

    // Stage 3: Clear injected restore fault and re-run per-volume rescan -> recovery restores originals and scan converges!
    renameSpy.mockRestore();
    const recoveredScan = await env.scannerService.scanAll('manual', { volumeId: 1 });
    expect(recoveredScan?.status).toBe('completed');
    expect(recoveredScan?.discoveryTrusted).toBe(true);
    expect(recoveredScan?.safetyGuard).toBeUndefined();
    expect(fsSync.existsSync(originalFilePath)).toBe(true);
    expect(fsSync.existsSync(thumbFilePath)).toBe(true);
    expect(
      env.conn.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(interruptedOpId)
    ).toEqual({ state: 'failed' });
    // Stage 4: Also prove uncommitted Work permanent removal failed restore blocks per-volume rescan with zero DB mutation!
    env.conn
      .prepare(
        `INSERT INTO archive_catalog_creators
           (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES ('CreatorA', 'creatora', 'manual', 'seed-ca', 1, ?, ?)`
      )
      .run(nowIso, nowIso);
    const caId = Number(
      (env.conn.prepare("SELECT id FROM archive_catalog_creators WHERE canonical_name = 'CreatorA'").get() as { id: number }).id
    );
    await new env.ArchiveCatalogService(env.conn).reconcileLocalRoot(env.dirs.GALLERY_ROOT, undefined, { volumeId: 1 });
    const lw2 = env.conn
      .prepare(
        `SELECT lw.id FROM archive_catalog_local_works lw
         JOIN archive_catalog_local_creator_folders lf ON lf.id = lw.local_creator_folder_id
         WHERE lf.relative_path = 'CreatorA' AND lw.relative_path = 'Work02'`
      )
      .get() as { id: number };
    const postW2 = env.conn.prepare("SELECT id FROM posts WHERE source_path = 'CreatorA/Work02'").get() as { id: number };
    const work2Id = Number(
      env.conn
        .prepare("INSERT INTO archive_catalog_works (creator_id, display_title, primary_local_work_id, created_at, updated_at) VALUES (?, 'Work02', ?, ?, ?)")
        .run(caId, lw2.id, nowIso, nowIso).lastInsertRowid
    );
    env.conn
      .prepare("UPDATE archive_catalog_local_works SET work_id = ?, post_id = ?, match_status = 'matched', identity_policy = 'manual' WHERE id = ?")
      .run(work2Id, postW2.id, lw2.id);

    const workRemoval = new env.WorkRemovalService(() => env.conn, env.permanentDeletionService);
    const trashPrev = await workRemoval.preview(work2Id, 'trash');
    await workRemoval.execute(work2Id, trashPrev.previewToken);

    let interruptedWorkOpId = '';
    const interruptingWorkDel = new env.PermanentDeletionService({
      afterQuarantine: (journal) => {
        interruptedWorkOpId = journal.operationId;
        throw new env.SimulatedDeletionInterruptionError();
      }
    });
    const workRemovalInterrupt = new env.WorkRemovalService(() => env.conn, interruptingWorkDel);
    const permPrev = await workRemovalInterrupt.preview(work2Id, 'permanent');
    await expect(workRemovalInterrupt.execute(work2Id, permPrev.previewToken)).rejects.toBeInstanceOf(
      env.SimulatedDeletionInterruptionError
    );
    expect(interruptedWorkOpId).toMatch(/^[0-9a-f-]{36}$/i);
    const work2OrigPath = path.join(env.dirs.GALLERY_ROOT, 'CreatorA', 'Work02', '01.jpg');
    expect(fsSync.existsSync(work2OrigPath)).toBe(false);

    const workBeforeSnap = snapshotIdentityState(env.conn);
    const workRenameSpy = vi.spyOn(fsSync, 'renameSync').mockImplementation((src, dst) => {
      if (String(src).includes('.foldergram-delete-quarantine')) {
        const err = new Error('EACCES: injected work restore failure') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return origRenameSync(src, dst);
    });
    const failedWorkScan = await env.scannerService.scanAll('manual', { volumeId: 1 });
    expect(failedWorkScan?.status).toBe('failed');
    expect(failedWorkScan?.discoveryTrusted).toBe(false);
    expect(failedWorkScan?.safetyGuard?.blocked).toBe(true);
    expect(
      env.conn.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(interruptedWorkOpId)
    ).toEqual({ state: 'recovery_pending' });
    expect(snapshotIdentityState(env.conn)).toEqual(workBeforeSnap);

    // Clear fault -> per-volume rescan restores Work02's quarantined files cleanly;
    // since Work02 is still in the recycle bin (work_removals.state='trashed'), restoring it
    // from the recycle bin returns Work02 to active state with its original files & IDs intact!
    workRenameSpy.mockRestore();
    const recoveredWorkScan = await env.scannerService.scanAll('manual', { volumeId: 1 });
    expect(recoveredWorkScan?.status).toBe('completed');
    expect(recoveredWorkScan?.discoveryTrusted).toBe(true);
    expect(fsSync.existsSync(work2OrigPath)).toBe(true);
    expect(
      env.conn.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(interruptedWorkOpId)
    ).toEqual({ state: 'failed' });
    const restorePrev = await workRemoval.preview(work2Id, 'restore');
    expect(restorePrev.canExecute).toBe(true);
    await workRemoval.execute(work2Id, restorePrev.previewToken);
    expect(
      env.conn.prepare("SELECT id, is_deleted FROM posts WHERE source_path = 'CreatorA/Work02'").get()
    ).toEqual({ id: postW2.id, is_deleted: 0 });
    expect(
      env.conn.prepare("SELECT is_deleted FROM images WHERE relative_path = 'CreatorA/Work02/01.jpg'").get()
    ).toEqual({ is_deleted: 0 });
  });

  it('R2-02: protects mid-scan external move A->B after Phase 0 and mid-scan Vol B disconnect (dynamic R4=1), preserving exact Work/Post/Likes/Collections/Derivatives/Catalog identities', async () => {
    const env = await initTwoVolumeEnv();

    // Seed 6 creators on Vol 1: 5 stable creators + 1 small 2-work CreatorMoved (< default R4 threshold 5)
    // so 1/6 creators (16.7% < R3 30%) and 2/12 works (16.7% < R3 25%) would pass normal thresholds!
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorMoved/Work01/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorMoved/Work02/01.jpg', tinyJpegA);
    for (let c = 1; c <= 5; c += 1) {
      await writeJpeg(env.dirs.GALLERY_ROOT, `CreatorStable${c}/Work01/01.jpg`, tinyJpegA);
      await writeJpeg(env.dirs.GALLERY_ROOT, `CreatorStable${c}/Work02/01.jpg`, tinyJpegA);
    }
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorOnVol2/Work01/01.jpg', tinyJpegB);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorOnVol2/Work02/01.jpg', tinyJpegB);

    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    // Seed canonical creators so Archive Catalog reconciles CreatorMoved & CreatorOnVol2,
    // plus attach Likes & Collections to CreatorMoved's Posts!
    const nowIso = new Date().toISOString();
    env.conn
      .prepare(
        `INSERT INTO archive_catalog_creators
           (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES ('CreatorMoved', 'creatormoved', 'manual', 'seed-moved', 1, ?, ?)`
      )
      .run(nowIso, nowIso);
    env.conn
      .prepare(
        `INSERT INTO archive_catalog_creators
           (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES ('CreatorOnVol2', 'creatoronvol2', 'manual', 'seed-vol2', 1, ?, ?)`
      )
      .run(nowIso, nowIso);
    const catalogService = new env.ArchiveCatalogService(env.conn);
    await catalogService.reconcileLocalRoot(env.dirs.GALLERY_ROOT, undefined, { volumeId: 1 });
    await catalogService.reconcileLocalRoot(env.dirs.VOL2_ROOT, undefined, { volumeId: 2 });

    const movedPosts = env.conn
      .prepare("SELECT id FROM posts WHERE source_path LIKE 'CreatorMoved/%' ORDER BY id ASC")
      .all() as Array<{ id: number }>;
    const movedImgs = env.conn
      .prepare("SELECT id, thumbnail_path, preview_path FROM images WHERE relative_path LIKE 'CreatorMoved/%' ORDER BY id ASC")
      .all() as Array<{ id: number; thumbnail_path: string; preview_path: string }>;
    expect(movedPosts).toHaveLength(2);
    expect(movedImgs).toHaveLength(2);
    const colId = Number(
      env.conn.prepare("INSERT INTO collections (slug, name, created_at, updated_at) VALUES ('moved-favs', 'MovedFavs', ?, ?)").run(nowIso, nowIso).lastInsertRowid
    );
    for (const post of movedPosts) {
      env.conn.prepare('INSERT INTO likes (post_id, created_at) VALUES (?, ?)').run(post.id, nowIso);
      env.conn.prepare('INSERT INTO collection_items (collection_id, post_id, created_at) VALUES (?, ?, ?)').run(colId, post.id, nowIso);
    }

    const beforeSnapshot = snapshotIdentityState(env.conn);
    expect(beforeSnapshot.catalogLocalWorks.length).toBeGreaterThanOrEqual(2);
    for (const img of movedImgs) {
      expect(fsSync.existsSync(path.join(env.dirs.THUMBNAILS_DIR, ...img.thumbnail_path.split('/')))).toBe(true);
    }

    // --- Subtest A: Controlled external move Vol1 -> Vol2 AFTER Phase 0, BEFORE Vol 1 absence commit ---
    let movedMidScan = false;
    const origGetScanStates = env.repositories.folderScanStateRepository.getAllByVolume.bind(
      env.repositories.folderScanStateRepository
    );
    const midMoveSpy = vi
      .spyOn(env.repositories.folderScanStateRepository, 'getAllByVolume')
      .mockImplementation((volumeId: number) => {
        // Triggered AFTER Phase-0 detectCrossVolumeCreatorConflicts and BEFORE Vol 1 reads disk!
        if (!movedMidScan && volumeId === 1) {
          movedMidScan = true;
          fsSync.renameSync(
            path.join(env.dirs.GALLERY_ROOT, 'CreatorMoved'),
            path.join(env.dirs.VOL2_ROOT, 'CreatorMoved')
          );
        }
        return origGetScanStates(volumeId);
      });

    const midMoveScan = await env.scannerService.scanAll('manual');
    midMoveSpy.mockRestore();
    expect(movedMidScan).toBe(true);
    expect(midMoveScan?.discoveryTrusted).toBe(false);
    // Vol 1 withheld absence commit (zero soft-delete), Vol 2 refreshed Phase-0 and skipped duplicate indexing!
    expect(midMoveScan?.volumeSummaries?.find((v) => v.volumeId === 1)?.discoveryTrusted).toBe(false);
    expect(
      midMoveScan?.rebindCandidates?.some(
        (c) => c.kind === 'REBIND_CANDIDATE_CONFIRMED_ABSENT' && c.ownerVolumeId === 1 && c.targetVolumeIds.includes(2)
      )
    ).toBe(true);
    // EXACT pre/post DB identities (Folders, Posts, Images, Likes, Collections, Catalog Works/Folders) 100% preserved!
    expect(snapshotIdentityState(env.conn)).toEqual(beforeSnapshot);
    for (const img of movedImgs) {
      expect(fsSync.existsSync(path.join(env.dirs.THUMBNAILS_DIR, ...img.thumbnail_path.split('/')))).toBe(true);
    }

    // Move CreatorMoved back to Vol 1 for Subtest B
    fsSync.renameSync(
      path.join(env.dirs.VOL2_ROOT, 'CreatorMoved'),
      path.join(env.dirs.GALLERY_ROOT, 'CreatorMoved')
    );

    // --- Subtest B: Controlled external move Vol1 -> Vol2 AND Vol 2 disconnects AFTER Phase 0 ---
    const vol2OfflinePath = path.join(root, 'vol-2-disconnected-midscan');
    let movedAndDisconnected = false;
    const midDisconnectSpy = vi
      .spyOn(env.repositories.folderScanStateRepository, 'getAllByVolume')
      .mockImplementation((volumeId: number) => {
        if (!movedAndDisconnected && volumeId === 1) {
          movedAndDisconnected = true;
          fsSync.renameSync(
            path.join(env.dirs.GALLERY_ROOT, 'CreatorMoved'),
            path.join(env.dirs.VOL2_ROOT, 'CreatorMoved')
          );
          // Disconnect Vol 2 AFTER Phase 0 snapshot saw both volumes online!
          fsSync.renameSync(env.dirs.VOL2_ROOT, vol2OfflinePath);
        }
        return origGetScanStates(volumeId);
      });

    const midDisconnectScan = await env.scannerService.scanAll('manual');
    midDisconnectSpy.mockRestore();
    expect(movedAndDisconnected).toBe(true);
    // Live non-online re-check tightened R4 threshold from 5 to 1 -> BLOCKED with SINGLE_CREATOR_WIPED!
    expect(midDisconnectScan?.safetyGuard?.blocked).toBe(true);
    expect(midDisconnectScan?.safetyGuard?.code).toBe('SINGLE_CREATOR_WIPED');
    expect(midDisconnectScan?.safetyGuard?.rule).toBe('R4');
    expect(midDisconnectScan?.discoveryTrusted).toBe(false);
    // EXACT pre/post DB identities STILL 100% identical!
    expect(snapshotIdentityState(env.conn)).toEqual(beforeSnapshot);
  });

  it('R2-03: enforces journal v2 volumeId/volumeUuid binding, rejects wrong-volume placement & UUID/ID mismatches, and restricts legacy v1 journals strictly to primary volume', async () => {
    const env = await initTwoVolumeEnv();

    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorV1/Work01/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorV1/Work02/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorV2/Work01/01.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const postV1 = env.conn
      .prepare("SELECT id FROM posts WHERE source_path = 'CreatorV1/Work01'")
      .get() as { id: number };
    const postV1b = env.conn
      .prepare("SELECT id FROM posts WHERE source_path = 'CreatorV1/Work02'")
      .get() as { id: number };

    // 1. Verify newly written journal on hydrated DB uses v2 with exact volumeId + volumeUuid
    let capturedJournal: Record<string, unknown> | null = null;
    const interruptSvc = new env.PermanentDeletionService({
      afterQuarantine: (journal) => {
        capturedJournal = JSON.parse(JSON.stringify(journal)) as Record<string, unknown>;
        throw new env.SimulatedDeletionInterruptionError();
      }
    });
    await expect(interruptSvc.deletePost(postV1.id)).rejects.toBeInstanceOf(
      env.SimulatedDeletionInterruptionError
    );
    expect(capturedJournal).toMatchObject({
      version: 2,
      volumeId: 1,
      volumeUuid: env.vol1Uuid
    });

    // 2. Wrong-volume placement: copy Vol 1's valid v2 journal into Vol 2's journals directory!
    const vol1JournalName = `${capturedJournal!.operationId as string}.json`;
    const vol1JournalPath = path.join(env.dirs.GALLERY_ROOT, '.foldergram-delete-quarantine', 'journals', vol1JournalName);
    const vol2JournalsDir = path.join(env.dirs.VOL2_ROOT, '.foldergram-delete-quarantine', 'journals');
    await fs.mkdir(vol2JournalsDir, { recursive: true });
    await fs.copyFile(vol1JournalPath, path.join(vol2JournalsDir, vol1JournalName));

    // Also place a v2 journal on Vol 2 with matching volumeId=2 but WRONG volumeUuid
    const badUuidOpId = randomUUID();
    await fs.writeFile(
      path.join(vol2JournalsDir, `${badUuidOpId}.json`),
      JSON.stringify({
        version: 2,
        operationId: badUuidOpId,
        postId: postV1.id,
        folderSlug: 'creatorv2',
        createdAt: new Date().toISOString(),
        volumeId: 2,
        volumeUuid: randomUUID(), // Wrong UUID!
        entries: [
          {
            root: 'gallery',
            originalRelativePath: 'CreatorV2/Work01/01.jpg',
            quarantineRelativePath: `.foldergram-delete-quarantine/files/${badUuidOpId}/0000-gallery`,
            wasPresent: true,
            identity: { device: '1', inode: '1', size: '1', modifiedNanoseconds: '1' }
          }
        ]
      })
    );

    // Also place a v2 journal missing volumeUuid (schema violation)
    const missingUuidOpId = randomUUID();
    await fs.writeFile(
      path.join(vol2JournalsDir, `${missingUuidOpId}.json`),
      JSON.stringify({
        version: 2,
        operationId: missingUuidOpId,
        postId: postV1.id,
        folderSlug: 'creatorv2',
        createdAt: new Date().toISOString(),
        volumeId: 2,
        entries: []
      })
    );

    // Also place a legacy v1 journal WITHOUT volume fields onto SECONDARY Vol 2 -> MUST be rejected!
    const v1OnVol2OpId = randomUUID();
    await fs.writeFile(
      path.join(vol2JournalsDir, `${v1OnVol2OpId}.json`),
      JSON.stringify({
        version: 1,
        operationId: v1OnVol2OpId,
        postId: postV1.id,
        folderSlug: 'creatorv2',
        createdAt: new Date().toISOString(),
        entries: [
          {
            root: 'gallery',
            originalRelativePath: 'CreatorV2/Work01/01.jpg',
            quarantineRelativePath: `.foldergram-delete-quarantine/files/${v1OnVol2OpId}/0000-gallery`,
            wasPresent: true,
            identity: { device: '1', inode: '1', size: '1', modifiedNanoseconds: '1' }
          }
        ]
      })
    );

    await env.permanentDeletionService.recoverPendingDeletions();

    // Vol 1 recovered its own genuine v2 journal cleanly; Vol 2 REJECTED all 4 mismatched/foreign/v1 journals without touching Vol 2 media!
    expect(fsSync.existsSync(path.join(env.dirs.GALLERY_ROOT, 'CreatorV1/Work01/01.jpg'))).toBe(true);
    expect(fsSync.existsSync(vol1JournalPath)).toBe(false);
    expect(fsSync.existsSync(path.join(env.dirs.VOL2_ROOT, 'CreatorV2/Work01/01.jpg'))).toBe(true);
    const vol2Failures = env.permanentDeletionService
      .getRecoveryStatus()
      .failures.filter((f) => f.volumeId === 2);
    expect(vol2Failures).toHaveLength(4);
    expect(vol2Failures.some((f) => f.journalName === vol1JournalName && /volumeId/i.test(f.message))).toBe(true);
    expect(vol2Failures.some((f) => f.journalName === `${badUuidOpId}.json` && /volumeUuid/i.test(f.message))).toBe(true);
    expect(vol2Failures.some((f) => f.journalName === `${missingUuidOpId}.json` && /v2 requires valid volumeId and volumeUuid/i.test(f.message))).toBe(true);
    expect(vol2Failures.some((f) => f.journalName === `${v1OnVol2OpId}.json` && /Legacy v1.*primary storage volume/i.test(f.message))).toBe(true);

    // Clean Vol 2 test journals
    await fs.rm(vol2JournalsDir, { recursive: true, force: true });

    // 3. Legacy v1 compatibility on PRIMARY volume: downgrade an interrupted Vol 1 journal to v1 (no volumeId/volumeUuid) -> MUST recover cleanly on Vol 1!
    let v1CompatOpId = '';
    const interruptSvc2 = new env.PermanentDeletionService({
      afterQuarantine: (journal) => {
        v1CompatOpId = journal.operationId;
        throw new env.SimulatedDeletionInterruptionError();
      }
    });
    await expect(interruptSvc2.deletePost(postV1b.id)).rejects.toBeInstanceOf(
      env.SimulatedDeletionInterruptionError
    );
    const v1CompatPath = path.join(env.dirs.GALLERY_ROOT, '.foldergram-delete-quarantine', 'journals', `${v1CompatOpId}.json`);
    const rawCompat = JSON.parse(await fs.readFile(v1CompatPath, 'utf8')) as Record<string, unknown>;
    rawCompat.version = 1;
    delete rawCompat.volumeId;
    delete rawCompat.volumeUuid;
    await fs.writeFile(v1CompatPath, JSON.stringify(rawCompat));
    // Also remove removal_operations row to faithfully simulate a pre-Wave-6 legacy v1 Post deletion!
    env.conn.prepare('DELETE FROM removal_operations WHERE operation_id = ?').run(v1CompatOpId);

    await env.permanentDeletionService.recoverPendingDeletions();
    expect(fsSync.existsSync(path.join(env.dirs.GALLERY_ROOT, 'CreatorV1/Work02/01.jpg'))).toBe(true);
    expect(fsSync.existsSync(v1CompatPath)).toBe(false);
    expect(env.permanentDeletionService.getRecoveryStatus().failedCount).toBe(0);
  });

  it('R2-04: reconciles orphan executing legacy Post operation after crash before journal creation across two restarts and restores normal GC eligibility', async () => {
    const env = await initTwoVolumeEnv();

    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorOrphan/Work01/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorOrphan/Work02/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorV2/Work01/01.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const targetPost = env.conn
      .prepare("SELECT id FROM posts WHERE source_path = 'CreatorOrphan/Work01'")
      .get() as { id: number };
    const targetPost2 = env.conn
      .prepare("SELECT id FROM posts WHERE source_path = 'CreatorOrphan/Work02'")
      .get() as { id: number };

    // Case 1: Crash RIGHT AFTER recordPostRemovalOperation (DB state='executing') and BEFORE writeJournal!
    let crashOpId = '';
    const crashBeforeJournalSvc = new env.PermanentDeletionService({
      beforeJournalWrite: (journal) => {
        crashOpId = journal.operationId;
        throw new env.SimulatedDeletionInterruptionError('Simulated SIGKILL before journal write');
      }
    });
    await expect(crashBeforeJournalSvc.deletePost(targetPost.id)).rejects.toBeInstanceOf(
      env.SimulatedDeletionInterruptionError
    );

    // Immediately after crash: DB row is stuck in 'executing', zero journal file exists on disk.
    expect(
      env.conn.prepare("SELECT kind, state FROM removal_operations WHERE operation_id = ?").get(crashOpId)
    ).toEqual({ kind: 'post', state: 'executing' });
    const journalPath = path.join(env.dirs.GALLERY_ROOT, '.foldergram-delete-quarantine', 'journals', `${crashOpId}.json`);
    expect(fsSync.existsSync(journalPath)).toBe(false);

    // Seed an eligible >35d stale orphan thumbnail in a separate shard to verify GC is NOT permanently blocked!
    const staleShardDir = path.join(env.dirs.THUMBNAILS_DIR, 'zz');
    const staleOrphanFile = path.join(staleShardDir, 'orphan-r2-04-stale.webp');
    await fs.mkdir(staleShardDir, { recursive: true });
    await fs.writeFile(staleOrphanFile, 'stale-orphan');
    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await fs.utimes(staleOrphanFile, oldDate, oldDate);

    // Restart #1: recovery verifies originals unchanged & zero quarantine files -> finalizes 'executing' -> 'failed'!
    const restart1 = new env.PermanentDeletionService();
    await restart1.recoverPendingDeletions();
    expect(
      env.conn.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(crashOpId)
    ).toEqual({ state: 'failed' });
    expect(restart1.getRecoveryStatus().failedCount).toBe(0);
    expect(
      env.conn.prepare("SELECT COUNT(*) AS cnt FROM removal_operations WHERE state IN ('executing','committed','cleanup_pending','recovery_pending')").get()
    ).toEqual({ cnt: 0 });

    // Restart #2 + stale derivative GC: stays finalized, zero phantom pending ops, stale orphan IS cleaned, active originals intact!
    const restart2 = new env.PermanentDeletionService();
    await restart2.recoverPendingDeletions();
    expect(
      env.conn.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(crashOpId)
    ).toEqual({ state: 'failed' });
    await env.derivativeMigrationService.cleanupStaleDerivatives();
    expect(fsSync.existsSync(staleOrphanFile)).toBe(false);
    expect(fsSync.existsSync(path.join(env.dirs.GALLERY_ROOT, 'CreatorOrphan/Work01/01.jpg'))).toBe(true);

    // Case 2 (negative safety guard): If an original WAS altered/missing during that unjournaled crash window,
    // reconciliation MUST transition to 'recovery_pending' (never silently mark 'failed')!
    let crashOpId2 = '';
    const crashBeforeJournalSvc2 = new env.PermanentDeletionService({
      beforeJournalWrite: (journal) => {
        crashOpId2 = journal.operationId;
        throw new env.SimulatedDeletionInterruptionError();
      }
    });
    await expect(crashBeforeJournalSvc2.deletePost(targetPost2.id)).rejects.toBeInstanceOf(
      env.SimulatedDeletionInterruptionError
    );
    // Alter original file on disk before restart
    await fs.writeFile(path.join(env.dirs.GALLERY_ROOT, 'CreatorOrphan/Work02/01.jpg'), tinyJpegB);
    const restart3 = new env.PermanentDeletionService();
    await restart3.recoverPendingDeletions();
    expect(
      env.conn.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(crashOpId2)
    ).toEqual({ state: 'recovery_pending' });
  });

  it('R2-05: Phase-0 readdirSync EIO/EACCES produces explicit read_error state (never false CONFIRMED_ABSENT) and fails closed under R5 without duplicate creation or soft-delete', async () => {
    const env = await initTwoVolumeEnv();

    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorShared/Work01/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorVol2Only/Work01/01.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    // Place a duplicate CreatorShared on Vol 2 while Vol 1 still has CreatorShared on disk!
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorShared/Work99/99.jpg', tinyJpegB);

    // Inject EACCES from fsSync.readdirSync ONLY on Vol 1 root!
    const origReaddirSync = fsSync.readdirSync;
    const normalizedVol1 = path.resolve(env.dirs.GALLERY_ROOT).toLowerCase();
    const readdirSpy = vi.spyOn(fsSync, 'readdirSync').mockImplementation(((targetPath: fsSync.PathLike, options?: unknown) => {
      if (path.resolve(String(targetPath)).toLowerCase() === normalizedVol1) {
        const err = new Error('EACCES: permission denied reading volume 1 root') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return origReaddirSync(targetPath, options as never);
    }) as typeof fsSync.readdirSync);

    const snapshot = env.volumeRegistryService.probeSnapshot(env.conn, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: false,
      readOnlyProbe: true
    });
    const preflight = env.detectCrossVolumeCreatorConflicts({
      database: env.conn,
      volumes: snapshot.volumes,
      excludedFolderRules: []
    });

    // Three-state proof: Vol 1 is 'read_error' (UNKNOWN), Vol 2 is 'enumerated'
    expect(preflight.enumerationStatusByVolumeId.get(1)).toBe('read_error');
    expect(preflight.enumerationStatusByVolumeId.get(2)).toBe('enumerated');
    expect(preflight.enumerationFailures).toHaveLength(1);
    expect(preflight.enumerationFailures[0]).toMatchObject({ volumeId: 1, code: 'EACCES' });
    // MUST NEVER classify as REBIND_CANDIDATE_CONFIRMED_ABSENT!
    expect(preflight.rebindCandidates.some((c) => c.kind === 'REBIND_CANDIDATE_CONFIRMED_ABSENT')).toBe(false);
    expect(preflight.conflicts.some((c) => c.kind === 'CROSS_VOLUME_SOURCE_UNREADABLE' && c.ownerVolumeId === 1)).toBe(true);
    expect(preflight.protectedOccupationKeys.has('creatorshared')).toBe(true);
    expect(preflight.duplicateOccupationKeys.has('creatorshared')).toBe(true);

    // Full scan where Vol 1 passes probeSnapshot preflight and then hits EACCES specifically inside
    // Phase-0 detectCrossVolumeCreatorConflicts -> Vol 1 MUST fail closed with R5 DISCOVERY_IO_ERROR
    // and Vol 2 MUST NOT create a duplicate CreatorShared folder!
    readdirSpy.mockRestore();
    let injectedPhase0Failure = false;
    const phase0ReaddirSpy = vi.spyOn(fsSync, 'readdirSync').mockImplementation(((targetPath: fsSync.PathLike, options?: unknown) => {
      if (
        path.resolve(String(targetPath)).toLowerCase() === normalizedVol1
        && (new Error().stack ?? '').includes('detectCrossVolumeCreatorConflicts')
      ) {
        injectedPhase0Failure = true;
        const err = new Error('EACCES: injected Phase-0 enumeration error on volume 1') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return origReaddirSync(targetPath, options as never);
    }) as typeof fsSync.readdirSync);

    const scanResult = await env.scannerService.scanAll('manual');
    phase0ReaddirSpy.mockRestore();

    expect(injectedPhase0Failure).toBe(true);
    expect(scanResult?.status).toBe('failed');
    expect(scanResult?.discoveryTrusted).toBe(false);
    expect(scanResult?.volumeSummaries?.find((v) => v.volumeId === 1)).toMatchObject({
      status: 'failed',
      reasonCode: 'DISCOVERY_IO_ERROR'
    });
    expect(
      env.conn.prepare("SELECT COUNT(*) AS cnt FROM folders WHERE volume_id = 2 AND LOWER(folder_path) LIKE 'creatorshared%'").get()
    ).toEqual({ cnt: 0 });
    expect(
      env.conn.prepare("SELECT is_deleted FROM images WHERE relative_path = 'CreatorShared/Work01/01.jpg'").get()
    ).toEqual({ is_deleted: 0 });
  });

  it('R2-06: WatcherService waitForIdle tracks detached in-flight batches across stopVolume, root-change start() reattachment, and unplug detection', async () => {
    const env = await initTwoVolumeEnv({
      NODE_ENV: 'development',
      GALLERY_WATCH_ENABLED: 'true'
    });

    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorA/Work01/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorB/Work01/01.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const fakeWatchers = new Map<string, EventEmitter & { close: ReturnType<typeof vi.fn> }>();
    const watchSpy = vi.spyOn(chokidar, 'watch').mockImplementation(((watchPath: string) => {
      const emitter = Object.assign(new EventEmitter(), {
        close: vi.fn().mockResolvedValue(undefined)
      });
      fakeWatchers.set(path.resolve(watchPath), emitter);
      return emitter as unknown as ReturnType<typeof chokidar.watch>;
    }) as typeof chokidar.watch);

    const makeBarrier = () => {
      let release!: () => void;
      let started!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      const startedPromise = new Promise<void>((resolve) => { started = resolve; });
      return { promise, release, started, startedPromise };
    };

    let currentBarrier = makeBarrier();
    const scanChangedSpy = vi.spyOn(env.scannerService, 'scanChangedPaths').mockImplementation(async () => {
      currentBarrier.started();
      await currentBarrier.promise;
      return null;
    });

    const expectWaitForIdleBlockedUntilRelease = async (
      detachAction: () => Promise<void> | void,
      barrier: ReturnType<typeof makeBarrier>
    ) => {
      await barrier.startedPromise;
      await detachAction();
      let idleResolved = false;
      const idlePromise = env.watcherService.waitForIdle().then(() => {
        idleResolved = true;
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(idleResolved).toBe(false);
      barrier.release();
      await idlePromise;
      expect(idleResolved).toBe(true);
    };

    // Path 1: stopVolume(2, { waitForIdle: false }) while batch is blocked
    await env.watcherService.start();
    const vol2Watcher1 = fakeWatchers.get(path.resolve(env.dirs.VOL2_ROOT))!;
    vol2Watcher1.emit('all', 'change', path.join(env.dirs.VOL2_ROOT, 'CreatorB', 'Work01', '01.jpg'));
    await expectWaitForIdleBlockedUntilRelease(
      () => env.watcherService.stopVolume(2, { waitForIdle: false }),
      currentBarrier
    );

    // Path 2: start() root-change reattachment while batch is blocked
    currentBarrier = makeBarrier();
    await env.watcherService.start();
    const vol2Watcher2 = fakeWatchers.get(path.resolve(env.dirs.VOL2_ROOT))!;
    vol2Watcher2.emit('all', 'change', path.join(env.dirs.VOL2_ROOT, 'CreatorB', 'Work01', '01.jpg'));
    const vol2Relocated = path.join(root, 'vol-2-relocated-r206');
    await fs.mkdir(vol2Relocated, { recursive: true });
    await writeJpeg(vol2Relocated, 'CreatorB/Work01/01.jpg', tinyJpegB);
    await expectWaitForIdleBlockedUntilRelease(async () => {
      env.conn
        .prepare('UPDATE storage_volumes SET root_path = ?, canonical_root_key = ?, identity_meta_json = NULL, last_verified_at = NULL WHERE id = 2')
        .run(env.normalizeVolumeRootPath(vol2Relocated), env.computeCanonicalRootKey(vol2Relocated));
      env.storageService.refreshAvailability();
      await env.watcherService.start();
    }, currentBarrier);

    // Path 3: Unplug detected while batch is already in-flight!
    currentBarrier = makeBarrier();
    const vol2Watcher3 = fakeWatchers.get(path.resolve(vol2Relocated));
    expect(vol2Watcher3).toBeDefined();
    vol2Watcher3!.emit('all', 'change', path.join(vol2Relocated, 'CreatorB', 'Work01', '01.jpg'));
    await expectWaitForIdleBlockedUntilRelease(async () => {
      await fs.rename(vol2Relocated, path.join(root, 'vol-2-unplugged-r206'));
      vol2Watcher3!.emit('all', 'unlink', path.join(vol2Relocated, 'CreatorB', 'Work01', '01.jpg'));
    }, currentBarrier);

    watchSpy.mockRestore();
    scanChangedSpy.mockRestore();
    await env.watcherService.stop();
  });

  it('R2-07: global recovery preserves offline volume recoveryFailures & shared-cache target guards across unplug and prunes cleanly upon reconnect', async () => {
    const env = await initTwoVolumeEnv();

    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorV1/WorkA/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorV1/WorkB/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorV2/WorkX/01.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const postV2 = env.conn.prepare("SELECT id FROM posts WHERE source_path = 'CreatorV2/WorkX'").get() as { id: number };
    const imgV2 = env.conn
      .prepare("SELECT id, thumbnail_path FROM images WHERE relative_path = 'CreatorV2/WorkX/01.jpg'")
      .get() as { id: number; thumbnail_path: string };
    const postV1Overlap = env.conn.prepare("SELECT id FROM posts WHERE source_path = 'CreatorV1/WorkA'").get() as { id: number };
    const imgV1Overlap = env.conn
      .prepare("SELECT id FROM images WHERE relative_path = 'CreatorV1/WorkA/01.jpg'")
      .get() as { id: number };
    const postV1Unrelated = env.conn.prepare("SELECT id FROM posts WHERE source_path = 'CreatorV1/WorkB'").get() as { id: number };

    // Interrupt Vol 2 Post deletion & place conflicting replacement file so Vol 2 restore FAILS and records failure metadata.
    const interruptSvc = new env.PermanentDeletionService({
      afterQuarantine: () => {
        throw new env.SimulatedDeletionInterruptionError();
      }
    });
    await expect(interruptSvc.deletePost(postV2.id)).rejects.toBeInstanceOf(
      env.SimulatedDeletionInterruptionError
    );
    const vol2Original = path.join(env.dirs.VOL2_ROOT, 'CreatorV2/WorkX/01.jpg');
    await fs.writeFile(vol2Original, 'conflict-blocker');

    await env.permanentDeletionService.recoverPendingDeletions();
    const statusBeforeUnplug = env.permanentDeletionService.getRecoveryStatus();
    expect(statusBeforeUnplug.failedCount).toBe(1);
    expect(statusBeforeUnplug.failures[0]?.volumeId).toBe(2);

    // Unplug Vol 2 -> run global recoverPendingDeletions()!
    const vol2Offline = path.join(root, 'vol-2-offline-r207');
    await fs.rename(env.dirs.VOL2_ROOT, vol2Offline);
    await env.permanentDeletionService.recoverPendingDeletions();

    // Offline Vol 2 failure metadata MUST be preserved (NOT wiped!), alongside deferredOfflineVolumes!
    const statusWhileOffline = env.permanentDeletionService.getRecoveryStatus();
    expect(statusWhileOffline.failedCount).toBe(1);
    expect(statusWhileOffline.failures[0]?.volumeId).toBe(2);
    expect(statusWhileOffline.deferredOfflineVolumes?.some((v) => v.volumeId === 2)).toBe(true);

    // Shared-cache target overlap guard MUST still block a Vol 1 Post whose thumbnail_path collides with offline Vol 2's pending recovery!
    env.conn.prepare('UPDATE images SET thumbnail_path = ? WHERE id = ?').run(imgV2.thumbnail_path, imgV1Overlap.id);
    await expect(env.permanentDeletionService.deletePost(postV1Overlap.id)).rejects.toThrow(
      /overlap an unresolved deletion recovery journal/i
    );
    // Disjoint Vol 1 Post deletion still succeeds while Vol 2 is offline!
    const deletedDisjoint = await env.permanentDeletionService.deletePost(postV1Unrelated.id);
    expect(deletedDisjoint?.id).toBe(postV1Unrelated.id);
    // And offline Vol 2 failure is STILL preserved after Vol 1's deletePost triggered internal global recovery!
    expect(env.permanentDeletionService.getRecoveryStatus().failedCount).toBe(1);

    // Reconnect Vol 2, clear conflict, run global recovery -> Vol 2 restores & failure metadata prunes cleanly!
    await fs.rename(vol2Offline, env.dirs.VOL2_ROOT);
    await fs.unlink(vol2Original);
    await env.permanentDeletionService.recoverPendingDeletions();
    expect(env.permanentDeletionService.getRecoveryStatus().failedCount).toBe(0);
    expect(env.permanentDeletionService.getRecoveryStatus().deferredOfflineVolumes).toBeUndefined();
    expect(fsSync.existsSync(vol2Original)).toBe(true);
  });

  it('R2-08: scoped metadata handoff allows bridged creators on online Vol 1 when unrelated Vol 2 is offline, while staying fail-closed for Vol 2 creators and unbridged creators', async () => {
    const env = await initTwoVolumeEnv();

    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorOnA/Work01/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorOnB/Work01/01.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const nowIso = new Date().toISOString();
    const creatorAId = Number(
      env.conn
        .prepare(
          `INSERT INTO archive_catalog_creators
             (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
           VALUES ('CreatorOnA', 'creatorona', 'manual', 'seed-a', 1, ?, ?)`
        )
        .run(nowIso, nowIso).lastInsertRowid
    );
    const creatorBId = Number(
      env.conn
        .prepare(
          `INSERT INTO archive_catalog_creators
             (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
           VALUES ('CreatorOnB', 'creatoronb', 'manual', 'seed-b', 1, ?, ?)`
        )
        .run(nowIso, nowIso).lastInsertRowid
    );
    // Create an unbridged creator U (zero rows in archive_catalog_local_creator_folders)
    const creatorUId = Number(
      env.conn
        .prepare(
          `INSERT INTO archive_catalog_creators
             (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
           VALUES ('CreatorUnbridged', 'creatorunbridged', 'manual', 'seed-u', 1, ?, ?)`
        )
        .run(nowIso, nowIso).lastInsertRowid
    );

    const catalogService = new env.ArchiveCatalogService(env.conn);
    await catalogService.reconcileLocalRoot(env.dirs.GALLERY_ROOT, undefined, { volumeId: 1 });
    await catalogService.reconcileLocalRoot(env.dirs.VOL2_ROOT, undefined, { volumeId: 2 });

    const creatorA = { id: creatorAId };
    const creatorB = { id: creatorBId };

    // Unplug Vol 2 (offline_preserved)
    const vol2Offline = path.join(root, 'vol-2-offline-r208');
    await fs.rename(env.dirs.VOL2_ROOT, vol2Offline);

    const pipeline = new env.ArchiveCatalogPipelineService(env.conn);
    const defaultInboxRoot = path.join(root, 'inbox-r208');

    // 1. Bridged Creator A on online Vol 1 succeeds even while unrelated Vol 2 is offline!
    const handoffA = await pipeline.refreshAfterMetadataTasks({
      creatorIds: [creatorA.id],
      defaultInboxRoot
    });
    expect(handoffA.creatorIds).toEqual([creatorA.id]);
    expect(handoffA.local?.matchedCreatorFolders).toBeGreaterThanOrEqual(1);

    // 2. Bridged Creator B whose OWN volume (Vol 2) is offline MUST fail closed!
    await expect(
      pipeline.refreshAfterMetadataTasks({
        creatorIds: [creatorB.id],
        defaultInboxRoot
      })
    ).rejects.toThrow(/图库根目录/);

    // 3. Unbridged Creator U MUST fail closed while Vol 2 is offline (cannot treat unknown offline state as zero works)!
    await expect(
      pipeline.refreshAfterMetadataTasks({
        creatorIds: [creatorUId],
        defaultInboxRoot
      })
    ).rejects.toThrow(/图库根目录/);
  });

  it('R2-09: stale pre-rebind absolute_path in work_removal_paths does not overblock another registered volume mounted at the old root', async () => {
    const env = await initTwoVolumeEnv();

    const oldRootForVol1 = env.dirs.GALLERY_ROOT;
    const newRootForVol1 = path.join(root, 'vol-1-rebound-new');
    await fs.mkdir(newRootForVol1, { recursive: true });

    await writeJpeg(oldRootForVol1, 'CreatorRebind/Work01/01.jpg', tinyJpegA);
    await writeJpeg(oldRootForVol1, 'CreatorKeep/Work02/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorVol2/Work01/01.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const nowIso = new Date().toISOString();
    const creatorId = Number(
      env.conn
        .prepare(
          `INSERT INTO archive_catalog_creators
             (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
           VALUES ('CreatorRebind', 'creatorrebind', 'manual', 'seed-rb', 1, ?, ?)`
        )
        .run(nowIso, nowIso).lastInsertRowid
    );
    const catalogService = new env.ArchiveCatalogService(env.conn);
    await catalogService.reconcileLocalRoot(oldRootForVol1, undefined, { volumeId: 1 });

    const localWork = env.conn
      .prepare(
        `SELECT lw.id, lw.work_id
         FROM archive_catalog_local_works lw
         JOIN archive_catalog_local_creator_folders lf ON lf.id = lw.local_creator_folder_id
         WHERE lf.relative_path = 'CreatorRebind' AND lw.relative_path = 'Work01'`
      )
      .get() as { id: number; work_id: number | null };
    expect(localWork).toBeDefined();
    let workId = localWork.work_id;
    const postWork01 = env.conn
      .prepare("SELECT id FROM posts WHERE source_path = 'CreatorRebind/Work01' AND is_deleted = 0")
      .get() as { id: number };
    if (workId === null) {
      workId = Number(
        env.conn
          .prepare(
            `INSERT INTO archive_catalog_works (creator_id, display_title, primary_local_work_id, created_at, updated_at)
             VALUES (?, 'Work01', ?, ?, ?)`
          )
          .run(creatorId, localWork.id, nowIso, nowIso).lastInsertRowid
      );
      env.conn
        .prepare("UPDATE archive_catalog_local_works SET work_id = ?, post_id = ?, match_status = 'matched', identity_policy = 'manual' WHERE id = ?")
        .run(workId, postWork01.id, localWork.id);
    }

    // Execute real two-step Work removal (trash -> permanent) on Vol 1 while Vol 1 is mounted at oldRootForVol1.
    const removalService = new env.WorkRemovalService(() => env.conn, env.permanentDeletionService);
    const trashPreview = await removalService.preview(workId, 'trash');
    expect(trashPreview.canExecute).toBe(true);
    await removalService.execute(workId, trashPreview.previewToken);
    const permPreview = await removalService.preview(workId, 'permanent');
    expect(permPreview.canExecute).toBe(true);
    const executed = await removalService.execute(workId, permPreview.previewToken);
    expect(executed.state).toBe('completed');

    // Confirm work_removal_paths recorded Vol 1's pre-rebind absolute_path & relative_path.
    const removedRow = env.conn
      .prepare('SELECT volume_id, absolute_path, relative_path FROM work_removal_paths WHERE work_id = ?')
      .get(workId) as { volume_id: number; absolute_path: string; relative_path: string };
    expect(removedRow.volume_id).toBe(1);
    expect(removedRow.relative_path).toBe('CreatorRebind/Work01');

    // Rebind Vol 1 to newRootForVol1 and mount Vol 2 at oldRootForVol1 (simulating drive-letter reuse!)
    env.conn
      .prepare('UPDATE storage_volumes SET root_path = ?, canonical_root_key = ? WHERE id = 1')
      .run(env.normalizeVolumeRootPath(newRootForVol1), env.computeCanonicalRootKey(newRootForVol1));
    env.conn
      .prepare('UPDATE storage_volumes SET root_path = ?, canonical_root_key = ? WHERE id = 2')
      .run(env.normalizeVolumeRootPath(oldRootForVol1), env.computeCanonicalRootKey(oldRootForVol1));

    // Vol 1's removed work remains protected at Vol 1's NEW root
    expect(env.isRemovedPath(env.conn, path.join(newRootForVol1, 'CreatorRebind', 'Work01'))).toBe(true);
    // Vol 2 now mounted at oldRootForVol1 MUST NOT be overblocked by Vol 1's stale pre-rebind absolute_path!
    expect(env.isRemovedPath(env.conn, path.join(oldRootForVol1, 'CreatorRebind', 'Work01'))).toBe(false);
  });
});
