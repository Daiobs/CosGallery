import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

const TINY_JPEG_A = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
  0x00, 0x48, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08,
  0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0a, 0x0c, 0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12,
  0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20, 0x24, 0x2e, 0x27, 0x20,
  0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29, 0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27,
  0x39, 0x3d, 0x38, 0x32, 0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
  0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x09, 0xff, 0xc4, 0x00, 0x14,
  0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xd2, 0xcf, 0x20, 0xff,
  0xd9
]);

const TINY_JPEG_B = Buffer.concat([TINY_JPEG_A.subarray(0, TINY_JPEG_A.length - 2), Buffer.from([0x00, 0xff, 0xd9])]);

async function writeFileEnsuringDir(filePath: string, data: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, data);
}

async function initIsolatedTwoVolumeEnv() {
  const root = await makeTempDir('cosgallery-rsi-pr1-');
  const dirs = {
    GALLERY_ROOT: path.join(root, 'gallery-vol1'),
    VOL2_ROOT: path.join(root, 'gallery-vol2'),
    DATA_ROOT: path.join(root, 'data'),
    DB_DIR: path.join(root, 'data', 'db'),
    THUMBNAILS_DIR: path.join(root, 'data', 'thumbnails'),
    PREVIEWS_DIR: path.join(root, 'data', 'previews'),
    BACKUP_ROOT: path.join(root, 'backups')
  };
  await Promise.all(Object.values(dirs).map((d) => fs.mkdir(d, { recursive: true })));

  vi.resetModules();
  for (const [k, v] of Object.entries({
    DATA_ROOT: dirs.DATA_ROOT,
    GALLERY_ROOT: dirs.GALLERY_ROOT,
    DB_DIR: dirs.DB_DIR,
    THUMBNAILS_DIR: dirs.THUMBNAILS_DIR,
    PREVIEWS_DIR: dirs.PREVIEWS_DIR,
    BACKUP_ROOT: dirs.BACKUP_ROOT,
    COS_GALLERY_MODE: '1',
    DERIVATIVE_MODE: 'lazy',
    LOCAL_INGEST_STARTUP_SCAN: 'false',
    BACKUP_AUTO_ENABLED: 'false',
    SCAN_MEDIA_ERROR_MODE: 'skip'
  })) {
    vi.stubEnv(k, v);
  }

  const { initializePersistentDatabase } = await import('../src/db/init-database.js');
  initializePersistentDatabase();
  const { storageService } = await import('../src/services/storage-service.js');
  const { databaseManager } = await import('../src/db/database.js');
  const { volumeManagementService } = await import('../src/services/volume-management-service.js');
  const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
  const { scannerService } = await import('../src/services/scanner-service.js');
  const { WorkRemovalService } = await import('../src/services/work-removal-service.js');
  const { PermanentDeletionService, SimulatedDeletionInterruptionError } = await import(
    '../src/services/permanent-deletion-service.js'
  );
  const { preflightVolumeRebind, commitVolumeRebind, VolumeRebindError } = await import(
    '../src/services/volume-rebind-core.js'
  );
  const { canonicalCreatorGalleryRepository, postRepository } = await import('../src/db/repositories.js');
  const { getGalleryStatistics } = await import('../src/db/gallery-statistics-repository.js');

  storageService.prepareStartup();
  const db = databaseManager.connection;

  const vol2 = await volumeManagementService.createVolume(
    {
      displayName: 'USB Volume 2',
      slug: 'usb-vol-2',
      rootPath: dirs.VOL2_ROOT,
      writeIdentityFile: true
    },
    db
  );

  return {
    root,
    dirs,
    db,
    vol2Id: vol2.volume.id,
    storageService,
    volumeManagementService,
    volumeRegistryService,
    scannerService,
    WorkRemovalService,
    PermanentDeletionService,
    SimulatedDeletionInterruptionError,
    preflightVolumeRebind,
    commitVolumeRebind,
    VolumeRebindError,
    canonicalCreatorGalleryRepository,
    postRepository,
    getGalleryStatistics,
    close: () => {
      try {
        databaseManager.close();
      } catch {
        // ignore
      }
    }
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const dir of tempRoots.splice(0, tempRoots.length)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe.sequential('Post-PR54 RSI PR 1: Deletion recovery, Windows instance lock, shutdown & visibility', () => {
  it('atomically renames server-instance-lock aside on release() so Windows rm failure or transient EPERM never leaves an empty lock dir', async () => {
    const root = await makeTempDir('cosgallery-lock-release-');
    const dbPath = path.join(root, 'gallery.sqlite');
    await fs.writeFile(dbPath, '');

    const { acquireServerInstanceLock } = await import('../src/services/server-instance-lock.js');

    // 1. Transient EPERM on first renameSync during release() must retry and succeed cleanly.
    const handle1 = await acquireServerInstanceLock({ databasePath: dbPath, heartbeatIntervalMs: 0 });
    expect(handle1.skipped).toBe(false);

    const realRenameSync = fsSync.renameSync.bind(fsSync);
    let renameFailOnce = true;
    const renameSpy = vi.spyOn(fsSync, 'renameSync').mockImplementation((src, dst) => {
      if (renameFailOnce && String(src) === handle1.lockDir) {
        renameFailOnce = false;
        const err = new Error('transient EPERM') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      }
      return realRenameSync(src, dst);
    });
    const rmSpy = vi.spyOn(fsSync, 'rmSync').mockImplementation(() => {
      // Simulate Windows Defender holding handle on the moved-aside releasing dir.
      const err = new Error('EBUSY rm') as NodeJS.ErrnoException;
      err.code = 'EBUSY';
      throw err;
    });

    expect(handle1.release()).toBe(true);
    renameSpy.mockRestore();
    rmSpy.mockRestore();

    // Active lock path MUST be gone even though rmSync failed on the moved-aside dir!
    expect(fsSync.existsSync(handle1.lockDir)).toBe(false);

    // Next startup must acquire immediately without SERVER_DB_OWNERSHIP_UNKNOWN!
    const handle2 = await acquireServerInstanceLock({ databasePath: dbPath, heartbeatIntervalMs: 0 });
    expect(handle2.skipped).toBe(false);
    expect(handle2.release()).toBe(true);
  });

  it('prevents automatic-recovery-points drain from starving STOP_TRIGGERS, DRAIN_WORK and MAINTENANCE_LOCK on shutdown timeout', async () => {
    const { ShutdownCoordinator, SHUTDOWN_HOOK_PRIORITY } = await import(
      '../src/services/shutdown-coordinator.js'
    );
    const coordinator = new ShutdownCoordinator({ drainTimeoutMs: 60 });
    const order: string[] = [];

    coordinator.registerDrainHook(
      'automatic-recovery-points-stop',
      () => {
        order.push('stop-scheduler');
      },
      { priority: SHUTDOWN_HOOK_PRIORITY.STOP_TRIGGERS }
    );
    coordinator.registerDrainHook(
      'resource-catalog-updater',
      () => {
        order.push('stop-catalog');
      },
      { priority: SHUTDOWN_HOOK_PRIORITY.STOP_TRIGGERS }
    );
    coordinator.registerDrainHook(
      'local-admission-web',
      () => {
        order.push('drain-admission');
      },
      { priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK }
    );
    coordinator.registerDrainHook(
      'maintenance-operation-lock',
      () => {
        order.push('drain-maintenance-lock');
      },
      { priority: SHUTDOWN_HOOK_PRIORITY.MAINTENANCE_LOCK }
    );
    coordinator.registerDrainHook(
      'automatic-recovery-points-drain',
      async () => {
        order.push('drain-recovery-start');
        await new Promise((resolve) => setTimeout(resolve, 250));
        order.push('drain-recovery-end');
      },
      { priority: SHUTDOWN_HOOK_PRIORITY.MAINTENANCE_LOCK + 10 }
    );

    const res = await coordinator.shutdown('SIGTERM');
    expect(res.timedOut).toBe(true);
    expect(order).toEqual([
      'stop-scheduler',
      'stop-catalog',
      'drain-admission',
      'drain-maintenance-lock',
      'drain-recovery-start'
    ]);
  });

  it('breaks the offline USB drive-letter rebind <-> pending deletion Catch-22 ONLY with A_ANCHOR_EXACT + offline old root + explicit opt-in', async () => {
    const env = await initIsolatedTwoVolumeEnv();
    try {
      await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'CreatorRebind', 'Set01', '01.jpg'), TINY_JPEG_A);
      expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

      const post = env.db.prepare("SELECT id FROM posts WHERE source_path = 'CreatorRebind/Set01'").get() as { id: number };
      expect(post?.id).toBeGreaterThan(0);

      // Crash mid-2PC permanent deletion on Vol 2 (after staging file into quarantine, before DB commit).
      const crashing = new env.PermanentDeletionService({
        afterQuarantine: () => {
          throw new env.SimulatedDeletionInterruptionError();
        }
      });
      await expect(crashing.deletePost(post.id)).rejects.toBeInstanceOf(env.SimulatedDeletionInterruptionError);

      // Simulate Windows USB drive-letter change: move VOL2_ROOT to a new directory path so old root is offline.
      const movedVol2 = path.join(env.root, 'gallery-vol2-new-drive');
      await fs.rename(env.dirs.VOL2_ROOT, movedVol2);
      env.volumeRegistryService.invalidateCache();

      // 1. Default preflight MUST still block with PENDING_REMOVAL_OPERATIONS & DELETE_QUARANTINE_JOURNALS_PRESENT,
      //    and advertise canRetryWithPendingDeletionRecovery = true.
      const defaultPre = env.preflightVolumeRebind({ volumeId: env.vol2Id, newRootPath: movedVol2 }, env.db);
      expect(defaultPre.canCommit).toBe(false);
      expect(defaultPre.proofLevel).toBe('A_ANCHOR_EXACT');
      expect(defaultPre.blockers.map((b) => b.code)).toContain('PENDING_REMOVAL_OPERATIONS');
      expect(defaultPre.blockers.map((b) => b.code)).toContain('DELETE_QUARANTINE_JOURNALS_PRESENT');
      expect(defaultPre.canRetryWithPendingDeletionRecovery).toBe(true);

      // 2. If the old root still exists on disk, allowPendingDeletionRecovery MUST NOT bypass blockers!
      await fs.mkdir(env.dirs.VOL2_ROOT, { recursive: true });
      const onlineOldPre = env.preflightVolumeRebind(
        { volumeId: env.vol2Id, newRootPath: movedVol2, allowPendingDeletionRecovery: true },
        env.db
      );
      expect(onlineOldPre.canCommit).toBe(false);
      await fs.rm(env.dirs.VOL2_ROOT, { recursive: true, force: true });

      // 3. With old root genuinely offline + A_ANCHOR_EXACT + allowPendingDeletionRecovery: true -> succeeds!
      const recoveryPre = env.preflightVolumeRebind(
        { volumeId: env.vol2Id, newRootPath: movedVol2, allowPendingDeletionRecovery: true },
        env.db
      );
      expect(recoveryPre.canCommit).toBe(true);
      expect(recoveryPre.blockers).toHaveLength(0);
      expect(recoveryPre.planDigest).not.toBe(defaultPre.planDigest);

      // Normal digest must NOT be accepted for recovery commit.
      await expect(
        env.commitVolumeRebind(
          {
            volumeId: env.vol2Id,
            newRootPath: movedVol2,
            planDigest: defaultPre.planDigest,
            allowPendingDeletionRecovery: true
          },
          env.db
        )
      ).rejects.toBeInstanceOf(env.VolumeRebindError);

      // Commit with recovery digest -> automatically triggers recoverPendingDeletionsForVolumeWhileLocked!
      const committed = await env.commitVolumeRebind(
        {
          volumeId: env.vol2Id,
          newRootPath: movedVol2,
          planDigest: recoveryPre.planDigest,
          allowPendingDeletionRecovery: true
        },
        env.db
      );
      expect(committed.ok).toBe(true);

      // Post should be cleanly restored on the new drive letter and all pending removal operations cleared!
      const pendingOps = Number(
        (
          env.db
            .prepare("SELECT COUNT(*) AS cnt FROM removal_operations WHERE state NOT IN ('completed','failed','cancelled','previewed')")
            .get() as { cnt: number }
        ).cnt
      );
      expect(pendingOps).toBe(0);
      const restoredFile = path.join(movedVol2, 'CreatorRebind', 'Set01', '01.jpg');
      await expect(fs.access(restoredFile)).resolves.toBeUndefined();
    } finally {
      env.close();
    }
  }, 30_000);

  it('recovers hot-replugged executing Work deletion and retries unjournaled recovery_pending once originals are restored', async () => {
    const env = await initIsolatedTwoVolumeEnv();
    try {
      const imgPath = path.join(env.dirs.VOL2_ROOT, 'CreatorHot', 'Set01', '01.jpg');
      await writeFileEnsuringDir(imgPath, TINY_JPEG_A);
      expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');
      const creatorId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_creators(canonical_name, normalized_name, seed_source, seed_source_creator_id)
             VALUES ('CreatorHot', 'creatorhot', 'test', 'creator-hot-1')`
          )
          .run().lastInsertRowid
      );
      const folder = env.db.prepare("SELECT id FROM folders WHERE folder_path = 'CreatorHot'").get() as { id: number };
      const post = env.db.prepare("SELECT id FROM posts WHERE source_path = 'CreatorHot/Set01'").get() as { id: number };
      const lcfId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_local_creator_folders(creator_id, root_path, relative_path, folder_name, absolute_path, gallery_folder_id, volume_id, match_status, is_active, scanned_at)
             VALUES (?, ?, 'CreatorHot', 'CreatorHot', ?, ?, ?, 'matched', 1, CURRENT_TIMESTAMP)`
          )
          .run(creatorId, env.dirs.VOL2_ROOT, path.join(env.dirs.VOL2_ROOT, 'CreatorHot'), folder.id, env.vol2Id)
          .lastInsertRowid
      );
      const workId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_works(creator_id, display_title, title_policy)
             VALUES (?, 'Set01', 'auto')`
          )
          .run(creatorId).lastInsertRowid
      );
      const lwId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_local_works(local_creator_folder_id, work_id, post_id, folder_name, relative_path, absolute_path, match_status, is_active, image_count, video_count, total_bytes, identity_policy, scanned_at)
             VALUES (?, ?, ?, 'Set01', 'Set01', ?, 'matched', 1, 1, 0, ?, 'local_only', CURRENT_TIMESTAMP)`
          )
          .run(lcfId, workId, post.id, path.join(env.dirs.VOL2_ROOT, 'CreatorHot', 'Set01'), TINY_JPEG_A.length)
          .lastInsertRowid
      );
      env.db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?').run(lwId, workId);

      const removalService = new env.WorkRemovalService(() => env.db);
      const trashPreview = await removalService.preview(workId, 'trash');
      await removalService.execute(workId, trashPreview.previewToken);

      const permPreview = await removalService.preview(workId, 'permanent');
      // Simulate a power crash immediately after WorkRemovalService marks state='executing'
      // and before any journal file is written on disk (while Vol 2 was offline at startup).
      env.db
        .prepare("UPDATE removal_operations SET state = 'executing', updated_at = CURRENT_TIMESTAMP WHERE operation_id = ?")
        .run(permPreview.previewToken);

      // Operation is now in state='executing' with NO journal on disk.
      expect(
        env.db.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(permPreview.previewToken)
      ).toEqual({ state: 'executing' });

      // listTrash() MUST surface the interrupted 'executing' operation!
      const trashList = removalService.listTrash();
      expect(trashList.pendingOperations.some((op) => op.operationId === permPreview.previewToken)).toBe(true);

      // Temporarily move original aside & write replacement so retry transitions executing -> recovery_pending (fail closed).
      const savedOrig = path.join(env.root, 'saved-orig-01.jpg');
      await fs.rename(imgPath, savedOrig);
      await fs.writeFile(imgPath, TINY_JPEG_B);
      const failedRetry = await removalService.retry(permPreview.previewToken);
      expect(failedRetry.state).toBe('recovery_pending');

      // Restore exact original file (preserving device:inode:size:mtimeNs) -> retry MUST now resolve recovery_pending -> failed!
      await fs.unlink(imgPath);
      await fs.rename(savedOrig, imgPath);
      const recovered = await removalService.retry(permPreview.previewToken);
      expect(recovered.state).toBe('failed');

      // Work preview must now succeed cleanly again!
      const nextPreview = await removalService.preview(workId, 'permanent');
      expect(nextPreview.canExecute).toBe(true);
    } finally {
      env.close();
    }
  }, 30_000);

  it('hides ghost 0-work creator cards for trashed primary works and recognizes valid legacy post_id IS NULL primary copies', async () => {
    const env = await initIsolatedTwoVolumeEnv();
    try {
      await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'GhostCreator', 'Set01', '01.jpg'), TINY_JPEG_A);
      await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'LegacyCreator', 'Set02', '01.jpg'), TINY_JPEG_B);
      expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

      const seedCatalog = (creatorName: string, setName: string, byteSize: number, linkPost: boolean) => {
        const creatorId = Number(
          env.db
            .prepare(
              `INSERT INTO archive_catalog_creators(canonical_name, normalized_name, seed_source, seed_source_creator_id)
               VALUES (?, ?, 'test', ?)`
            )
            .run(creatorName, creatorName.toLowerCase(), `seed-${creatorName.toLowerCase()}`).lastInsertRowid
        );
        const folder = env.db
          .prepare('SELECT id FROM folders WHERE folder_path = ?')
          .get(creatorName) as { id: number };
        const post = env.db
          .prepare('SELECT id FROM posts WHERE source_path = ?')
          .get(`${creatorName}/${setName}`) as { id: number };
        const lcfId = Number(
          env.db
            .prepare(
              `INSERT INTO archive_catalog_local_creator_folders(creator_id, root_path, relative_path, folder_name, absolute_path, gallery_folder_id, volume_id, match_status, is_active, scanned_at)
               VALUES (?, ?, ?, ?, ?, ?, 1, 'matched', 1, CURRENT_TIMESTAMP)`
            )
            .run(creatorId, env.dirs.GALLERY_ROOT, creatorName, creatorName, path.join(env.dirs.GALLERY_ROOT, creatorName), folder.id)
            .lastInsertRowid
        );
        const workId = Number(
          env.db
            .prepare(
              `INSERT INTO archive_catalog_works(creator_id, display_title, title_policy)
               VALUES (?, ?, 'auto')`
            )
            .run(creatorId, setName).lastInsertRowid
        );
        const lwId = Number(
          env.db
            .prepare(
              `INSERT INTO archive_catalog_local_works(local_creator_folder_id, work_id, post_id, folder_name, relative_path, absolute_path, match_status, is_active, image_count, video_count, total_bytes, identity_policy, scanned_at)
               VALUES (?, ?, ?, ?, ?, ?, 'matched', 1, 1, 0, ?, 'local_only', CURRENT_TIMESTAMP)`
            )
            .run(
              lcfId,
              workId,
              linkPost ? post.id : null,
              setName,
              setName,
              path.join(env.dirs.GALLERY_ROOT, creatorName, setName),
              byteSize
            ).lastInsertRowid
        );
        env.db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?').run(lwId, workId);
        return { creatorId, workId, lwId, postId: post.id };
      };

      const ghost = seedCatalog('GhostCreator', 'Set01', TINY_JPEG_A.length, true);
      const legacy = seedCatalog('LegacyCreator', 'Set02', TINY_JPEG_B.length, false);

      // 1. Legacy primary copy with post_id IS NULL MUST still be reported indexedAvailable = 1 by listPrimaryCopies!
      const primaryCopies = env.canonicalCreatorGalleryRepository.listPrimaryCopies(legacy.creatorId);
      expect(primaryCopies).toHaveLength(1);
      expect(primaryCopies[0]!.indexedAvailable).toBe(1);
      expect(primaryCopies[0]!.postId).toBe(legacy.postId);

      // 2. Trash GhostCreator's sole work -> GhostCreator MUST disappear from listFolderCandidates and getGalleryStatistics().creators!
      const removalService = new env.WorkRemovalService(() => env.db);
      const pre = await removalService.preview(ghost.workId, 'trash');
      await removalService.execute(ghost.workId, pre.previewToken);

      const candidates = env.canonicalCreatorGalleryRepository.listFolderCandidates();
      expect(candidates.some((c) => c.canonicalCreatorId === ghost.creatorId)).toBe(false);
      expect(candidates.some((c) => c.canonicalCreatorId === legacy.creatorId)).toBe(true);

      const stats = env.getGalleryStatistics(env.db);
      expect(stats.creators).toBe(1);
      expect(stats.works).toBe(1);
    } finally {
      env.close();
    }
  }, 30_000);

  it('blocks same-folder reconcile_move from overwriting a trashed/protected source media row', async () => {
    const env = await initIsolatedTwoVolumeEnv();
    try {
      const origPath = path.join(env.dirs.GALLERY_ROOT, 'RenameCreator', 'Set01', '01.jpg');
      await writeFileEnsuringDir(origPath, TINY_JPEG_A);
      expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

      const origRow = env.db
        .prepare("SELECT id, relative_path, mtime_ms FROM images WHERE relative_path = 'RenameCreator/Set01/01.jpg'")
        .get() as { id: number; relative_path: string; mtime_ms: number };
      expect(origRow).toBeTruthy();

      // Mark the original image as actively protected in media_trash_entries, then rename on disk within the SAME folder
      // while preserving exact size + mtime so move-reconciliation would otherwise match it.
      const statBefore = await fs.stat(origPath);
      const postItem = env.db
        .prepare('SELECT post_id, position FROM post_items WHERE image_id = ?')
        .get(origRow.id) as { post_id: number; position: number };
      env.db
        .prepare(
          `INSERT INTO media_trash_entries(
             image_id, post_id, original_position, original_post_type, trashed_at, active
           ) VALUES (?, ?, ?, 'single', CURRENT_TIMESTAMP, 1)`
        )
        .run(origRow.id, postItem.post_id, postItem.position);
      const renamedPath = path.join(env.dirs.GALLERY_ROOT, 'RenameCreator', 'Set01', '01-renamed.jpg');
      await fs.rename(origPath, renamedPath);
      await fs.utimes(renamedPath, statBefore.atime, statBefore.mtime);

      expect((await env.scannerService.scanAll('incremental'))?.status).toBe('completed');

      // The protected source row MUST NOT be overwritten to the new relative path!
      const afterOrig = env.db
        .prepare('SELECT id, relative_path FROM images WHERE id = ?')
        .get(origRow.id) as { id: number; relative_path: string };
      expect(afterOrig.relative_path).toBe('RenameCreator/Set01/01.jpg');
    } finally {
      env.close();
    }
  }, 30_000);

  it('surfaces volume deferred recovery failure as a WorkRemovalService preview blocker and allows clean online rebind with allowPendingDeletionRecovery', async () => {
    const env = await initIsolatedTwoVolumeEnv();
    try {
      await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'PreviewBlockCreator', 'Set01', '01.jpg'), TINY_JPEG_A);
      expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

      const creatorId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_creators(canonical_name, normalized_name, seed_source, seed_source_creator_id)
             VALUES ('PreviewBlockCreator', 'previewblockcreator', 'test', 'seed-preview-block')`
          )
          .run().lastInsertRowid
      );
      const folder = env.db
        .prepare("SELECT id FROM folders WHERE folder_path = 'PreviewBlockCreator'")
        .get() as { id: number };
      const post = env.db
        .prepare("SELECT id FROM posts WHERE source_path = 'PreviewBlockCreator/Set01'")
        .get() as { id: number };
      const lcfId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_local_creator_folders(creator_id, root_path, relative_path, folder_name, absolute_path, gallery_folder_id, volume_id, match_status, is_active, scanned_at)
             VALUES (?, ?, 'PreviewBlockCreator', 'PreviewBlockCreator', ?, ?, 1, 'matched', 1, CURRENT_TIMESTAMP)`
          )
          .run(creatorId, env.dirs.GALLERY_ROOT, path.join(env.dirs.GALLERY_ROOT, 'PreviewBlockCreator'), folder.id)
          .lastInsertRowid
      );
      const workId = Number(
        env.db
          .prepare(`INSERT INTO archive_catalog_works(creator_id, display_title, title_policy) VALUES (?, 'Set01', 'auto')`)
          .run(creatorId).lastInsertRowid
      );
      env.db
        .prepare(
          `INSERT INTO archive_catalog_local_works(local_creator_folder_id, work_id, post_id, folder_name, relative_path, absolute_path, match_status, is_active, image_count, video_count, total_bytes, identity_policy, scanned_at)
           VALUES (?, ?, ?, 'Set01', 'Set01', ?, 'matched', 1, 1, 0, ?, 'local_only', CURRENT_TIMESTAMP)`
        )
        .run(lcfId, workId, post.id, path.join(env.dirs.GALLERY_ROOT, 'PreviewBlockCreator', 'Set01'), TINY_JPEG_A.length);

      const baseFiles = new env.PermanentDeletionService();
      const fakeFiles = Object.assign(Object.create(baseFiles), {
        ensureDeferredRecoveryForVolumeWhileLocked: async () => {
          throw new Error('Corrupt legacy post v3 journal requires manual recovery');
        }
      });
      const removalService = new env.WorkRemovalService(() => env.db, fakeFiles);
      const preview = await removalService.preview(workId, 'trash');
      expect(preview.canExecute).toBe(false);
      expect(preview.blockers.some((b: string) => b.includes('Corrupt legacy post v3 journal'))).toBe(true);

      // Clean online secondary volume passing allowPendingDeletionRecovery=true must NOT fail TOCTOU with PLAN_DIGEST_MISMATCH!
      const cleanRebindTarget = path.join(env.root, 'vol2-clean-online-copy');
      await fs.cp(env.dirs.VOL2_ROOT, cleanRebindTarget, { recursive: true });
      const cleanPre = env.preflightVolumeRebind(
        { volumeId: env.vol2Id, newRootPath: cleanRebindTarget, allowPendingDeletionRecovery: true },
        env.db
      );
      expect(cleanPre.canCommit).toBe(true);
      const committed = await env.commitVolumeRebind(
        {
          volumeId: env.vol2Id,
          newRootPath: cleanRebindTarget,
          planDigest: cleanPre.planDigest,
          allowPendingDeletionRecovery: true
        },
        env.db
      );
      expect(committed.ok).toBe(true);
    } finally {
      env.close();
    }
  }, 30_000);
});
