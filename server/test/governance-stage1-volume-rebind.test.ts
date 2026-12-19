import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestTestApp } from './http-test-utils.js';

let tinyJpegA!: Buffer;
let tinyJpegB!: Buffer;

async function writeFileEnsuringDir(filePath: string, bytes: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, bytes);
}

describe.sequential('Governance Stage 1 Track 3: G02 (Offline Pending-Deletion Rebind & Report Visibility) + G06 (3-Root Single-Tx Rebind)', () => {
  let tempRoot = '';
  let root = '';
  const closers: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    const rawTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-stage1-rebind-'));
    tempRoot = await fs.realpath(rawTmp);
    tinyJpegA = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#994466' } })
      .jpeg({ quality: 82 })
      .toBuffer();
    tinyJpegB = await sharp({ create: { width: 40, height: 32, channels: 3, background: '#3377aa' } })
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
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined);
    }
  });

  async function initTwoVolumeEnv() {
    const dirs = {
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: path.join(root, 'vol-1'),
      VOL2_ROOT: path.join(root, 'vol-2'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbnails'),
      PREVIEWS_DIR: path.join(root, 'previews'),
      BACKUP_ROOT: path.join(root, 'backups'),
      WAITING_1: path.join(root, 'waiting-1'),
      PROCESSING_1: path.join(root, 'processing-1'),
      WAITING_2: path.join(root, 'waiting-2'),
      PROCESSING_2: path.join(root, 'processing-2')
    };
    for (const dir of Object.values(dirs)) {
      await fs.mkdir(dir, { recursive: true });
    }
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
    const { databaseManager } = await import('../src/db/database.js');
    const { volumeManagementService } = await import('../src/services/volume-management-service.js');
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const { scannerService } = await import('../src/services/scanner-service.js');
    const {
      preflightVolumeRebind,
      commitVolumeRebind,
      preflightBatchVolumeRebind,
      commitBatchVolumeRebind,
      VolumeRebindError
    } = await import('../src/services/volume-rebind-core.js');
    const {
      PermanentDeletionService,
      permanentDeletionService,
      SimulatedDeletionInterruptionError
    } = await import('../src/services/permanent-deletion-service.js');
    const { createApp } = await import('../src/app.js');

    const db = databaseManager.connection;
    closers.push(() => databaseManager.close());

    db.prepare(
      "INSERT INTO app_settings(key, value) VALUES ('local-admission.waiting-root.v1', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(dirs.WAITING_1);
    db.prepare(
      "INSERT INTO app_settings(key, value) VALUES ('local_ingest.settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(JSON.stringify({ libraryRoot: dirs.GALLERY_ROOT, processingRoot: dirs.PROCESSING_1 }));

    // Seed 1 indexed media file on primary volume so primary identity anchor can be written cleanly.
    await writeFileEnsuringDir(path.join(dirs.GALLERY_ROOT, 'SeedPrimaryCreator', 'InitSet', '00.jpg'), tinyJpegA);
    expect((await scannerService.scanAll('initial'))?.status).toBe('completed');
    await volumeManagementService.upgradeVolumeIdentityAnchor(1, db);
    const created = await volumeManagementService.createVolume(
      {
        displayName: 'Archive Disk 2',
        rootPath: dirs.VOL2_ROOT,
        waitingRootPath: dirs.WAITING_2,
        processingRootPath: dirs.PROCESSING_2,
        writeIdentityFile: true
      },
      db
    );
    const vol2Id = created.volume.id;
    const app = createApp();

    return {
      dirs,
      db,
      app,
      vol2Id,
      volumeRegistryService,
      scannerService,
      preflightVolumeRebind,
      commitVolumeRebind,
      preflightBatchVolumeRebind,
      commitBatchVolumeRebind,
      VolumeRebindError,
      PermanentDeletionService,
      permanentDeletionService,
      SimulatedDeletionInterruptionError
    };
  }

  describe('G02: Offline volume pending-deletion special rebind hardening', () => {
    it('does NOT allow empty quarantine subdirectories to exempt TARGET_MEDIA_MISMATCH', async () => {
      const env = await initTwoVolumeEnv();
      await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'EmptyQCreator', 'Set01', '01.jpg'), tinyJpegA);
      expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

      const movedVol2 = path.join(root, 'vol2-moved-empty-q');
      await fs.rename(env.dirs.VOL2_ROOT, movedVol2);
      // Delete the actual media file AND leave ONLY an empty subdirectory inside .foldergram-delete-quarantine/files/
      await fs.rm(path.join(movedVol2, 'EmptyQCreator', 'Set01', '01.jpg'), { force: true });
      await fs.mkdir(path.join(movedVol2, '.foldergram-delete-quarantine', 'files', 'empty-op-dir'), {
        recursive: true
      });
      // Seed a pending removal_operations row so PENDING_REMOVAL_OPERATIONS is present.
      env.db
        .prepare(
          `INSERT INTO removal_operations (
             operation_id, kind, target_id, mode, state, payload_json, volume_id, created_at, updated_at
           ) VALUES ('11111111-1111-4111-8111-111111111111', 'post', 1, 'permanent', 'executing', '{}', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
        )
        .run(env.vol2Id);
      env.volumeRegistryService.invalidateCache();

      const pre = env.preflightVolumeRebind(
        { volumeId: env.vol2Id, newRootPath: movedVol2, allowPendingDeletionRecovery: true },
        env.db
      );
      expect(pre.canCommit).toBe(false);
      expect(pre.canRetryWithPendingDeletionRecovery).toBeUndefined();
      expect(pre.blockers.map((b) => b.code)).toContain('TARGET_MEDIA_MISMATCH');
    });

    it('blocks TARGET_MEDIA_MISMATCH exemption when 1 valid quarantined file is mixed with 1 unrelated missing file', async () => {
      const env = await initTwoVolumeEnv();
      await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'MixCreator', 'SetA', '01.jpg'), tinyJpegA);
      await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'MixCreator', 'SetB', '02.jpg'), tinyJpegB);
      expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

      const postA = env.db.prepare("SELECT id FROM posts WHERE source_path = 'MixCreator/SetA'").get() as { id: number };
      const crashing = new env.PermanentDeletionService({
        afterQuarantine: () => {
          throw new env.SimulatedDeletionInterruptionError();
        }
      });
      await expect(crashing.deletePost(postA.id)).rejects.toBeInstanceOf(env.SimulatedDeletionInterruptionError);

      const movedVol2 = path.join(root, 'vol2-moved-mixed');
      await fs.rename(env.dirs.VOL2_ROOT, movedVol2);
      // Also delete unrelated SetB/02.jpg which is NOT in any quarantine journal!
      await fs.rm(path.join(movedVol2, 'MixCreator', 'SetB', '02.jpg'), { force: true });
      env.volumeRegistryService.invalidateCache();

      const pre = env.preflightVolumeRebind(
        { volumeId: env.vol2Id, newRootPath: movedVol2, allowPendingDeletionRecovery: true },
        env.db
      );
      expect(pre.canCommit).toBe(false);
      expect(pre.canRetryWithPendingDeletionRecovery).toBeUndefined();
      expect(pre.blockers.map((b) => b.code)).toContain('TARGET_MEDIA_MISMATCH');
    });

    it('separates EACCES read errors from missingFileCount and blocks exemption even with A_ANCHOR_EXACT', async () => {
      const env = await initTwoVolumeEnv();
      await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'PermCreator', 'SetA', '01.jpg'), tinyJpegA);
      await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'PermCreator', 'SetB', '02.jpg'), tinyJpegB);
      expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

      const movedVol2 = path.join(root, 'vol2-moved-eacces');
      await fs.rename(env.dirs.VOL2_ROOT, movedVol2);
      env.volumeRegistryService.invalidateCache();

      const blockedFile = path.join(movedVol2, 'PermCreator', 'SetB', '02.jpg');
      const realLstat = fsSync.lstatSync.bind(fsSync);
      const lstatSpy = vi.spyOn(fsSync, 'lstatSync').mockImplementation(((p: Parameters<typeof fsSync.lstatSync>[0], opts?: Parameters<typeof fsSync.lstatSync>[1]) => {
        if (path.normalize(String(p)).toLowerCase() === path.normalize(blockedFile).toLowerCase()) {
          const err = new Error('Simulated EACCES on sample') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return realLstat(p, opts);
      }) as typeof fsSync.lstatSync);

      try {
        const pre = env.preflightVolumeRebind(
          { volumeId: env.vol2Id, newRootPath: movedVol2, allowPendingDeletionRecovery: true },
          env.db
        );
        expect(pre.canCommit).toBe(false);
        expect(pre.summary.missingFileCount).toBe(0);
        expect(pre.summary.readErrorSampleCount).toBe(1);
        expect(pre.blockers.map((b) => b.code)).toContain('TARGET_MEDIA_MISMATCH');
      } finally {
        lstatSpy.mockRestore();
      }
    });

    it('blocks foreign-volume or corrupt quarantine journals from qualifying for pending-deletion recovery rebind', async () => {
      const env = await initTwoVolumeEnv();
      await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'ForeignCreator', 'SetA', '01.jpg'), tinyJpegA);
      expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

      const movedVol2 = path.join(root, 'vol2-moved-foreign-journal');
      await fs.rename(env.dirs.VOL2_ROOT, movedVol2);
      const journalsDir = path.join(movedVol2, '.foldergram-delete-quarantine', 'journals');
      await fs.mkdir(journalsDir, { recursive: true });
      const opId = '22222222-2222-4222-8222-222222222222';
      // Journal bound to volume 1 (foreign to vol2!)
      await fs.writeFile(
        path.join(journalsDir, `${opId}.json`),
        JSON.stringify({
          version: 2,
          operationId: opId,
          postId: 1,
          folderSlug: 'foreign',
          createdAt: new Date().toISOString(),
          volumeId: 1,
          volumeUuid: '00000000-0000-4000-8000-000000000000',
          entries: []
        })
      );
      env.volumeRegistryService.invalidateCache();

      const pre = env.preflightVolumeRebind(
        { volumeId: env.vol2Id, newRootPath: movedVol2, allowPendingDeletionRecovery: true },
        env.db
      );
      expect(pre.canCommit).toBe(false);
      expect(pre.canRetryWithPendingDeletionRecovery).toBeUndefined();
      expect(pre.blockers.map((b) => b.code)).toContain('DELETE_QUARANTINE_JOURNALS_PRESENT');
    });

    it('never discards or swallows VolumeDeletionRecoveryReport failures on single AND batch commit (and batch still recovers other volumes)', async () => {
      const env = await initTwoVolumeEnv();
      await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'V1C', 'Set1', '01.jpg'), tinyJpegA);
      await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'V2C', 'Set2', '02.jpg'), tinyJpegB);
      expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

      // 1. Single commit where post-rebind recovery returns unresolved failure report -> returned & warned!
      const movedVol2 = path.join(root, 'vol2-recovery-report');
      await fs.rename(env.dirs.VOL2_ROOT, movedVol2);
      env.volumeRegistryService.invalidateCache();

      const singlePre = env.preflightVolumeRebind({ volumeId: env.vol2Id, newRootPath: movedVol2 }, env.db);
      expect(singlePre.canCommit).toBe(true);

      const recSpy = vi
        .spyOn(env.permanentDeletionService, 'recoverPendingDeletionsForVolumeWhileLocked')
        .mockResolvedValueOnce({
          volumeId: env.vol2Id,
          hasUnresolvedFailures: true,
          hasIndeterminateFailure: false,
          hasUnresolvedRestoreWithMissingOriginals: true,
          unresolvedOperationIds: ['op-unresolved-1'],
          failureMessages: [`Failed restoring file under ${movedVol2}`]
        });

      const singleCommit = await env.commitVolumeRebind(
        { volumeId: env.vol2Id, newRootPath: movedVol2, planDigest: singlePre.planDigest },
        env.db
      );
      expect(singleCommit.ok).toBe(true);
      expect(singleCommit.deletionRecovery?.hasUnresolvedFailures).toBe(true);
      expect(singleCommit.deletionRecovery?.unresolvedOperationIds).toEqual(['op-unresolved-1']);
      expect(singleCommit.warnings.some((w) => w.includes('后置 2PC 删除恢复存在未解决项'))).toBe(true);
      recSpy.mockRestore();

      // 2. Batch commit where volume 1 throws during recovery -> volume 2 STILL runs recovery & report surfaces failure!
      const nextVol1 = path.join(root, 'vol1-batch-next');
      const nextVol2 = path.join(root, 'vol2-batch-next');
      await fs.rename(env.dirs.GALLERY_ROOT, nextVol1);
      await fs.rename(movedVol2, nextVol2);
      env.volumeRegistryService.invalidateCache();

      const batchPre = env.preflightBatchVolumeRebind(
        [
          { volumeId: 1, newRootPath: nextVol1 },
          { volumeId: env.vol2Id, newRootPath: nextVol2 }
        ],
        env.db
      );
      expect(batchPre.canCommit).toBe(true);

      const batchRecSpy = vi
        .spyOn(env.permanentDeletionService, 'recoverPendingDeletionsForVolumeWhileLocked')
        .mockImplementation(async (volumeId: number) => {
          if (volumeId === 1) {
            throw new Error(`Synthetic recovery crash on ${nextVol1}`);
          }
          return {
            volumeId,
            hasUnresolvedFailures: false,
            hasIndeterminateFailure: false,
            hasUnresolvedRestoreWithMissingOriginals: false,
            unresolvedOperationIds: [],
            failureMessages: []
          };
        });

      const batchCommit = await env.commitBatchVolumeRebind(
        {
          mappings: [
            { volumeId: 1, newRootPath: nextVol1 },
            { volumeId: env.vol2Id, newRootPath: nextVol2 }
          ],
          batchPlanDigest: batchPre.batchPlanDigest
        },
        env.db
      );
      expect(batchRecSpy).toHaveBeenCalledTimes(2);
      expect(batchCommit.hasDeletionRecoveryIssues).toBe(true);
      expect(batchCommit.deletionRecoveryReports).toHaveLength(2);
      expect(batchCommit.deletionRecoveryReports![0]!.hasUnresolvedFailures).toBe(true);
      expect(batchCommit.deletionRecoveryReports![0]!.failureMessages[0]).not.toContain(nextVol1);
      expect(batchCommit.deletionRecoveryReports![1]!.hasUnresolvedFailures).toBe(false);
    });
  });

  const adminHeaders = { 'x-foldergram-intent': '1' };

  describe('G06: 3-root single-transaction rebind (rootPath + waitingRootPath + processingRootPath)', () => {
    it('accepts waitingRootPath & processingRootPath over HTTP, binds them into planDigest, sanitizes labels, and commits all 3 roots + primary app_settings in one tx', async () => {
      const env = await initTwoVolumeEnv();
      await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'G06Creator', 'Set01', '01.jpg'), tinyJpegA);
      expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

      const nextPrimaryRoot = path.join(root, 'vol-1-rebound');
      const nextPrimaryWaiting = path.join(root, 'waiting-1-rebound');
      const nextPrimaryProcessing = path.join(root, 'processing-1-rebound');
      await fs.rename(env.dirs.GALLERY_ROOT, nextPrimaryRoot);
      await fs.mkdir(nextPrimaryWaiting, { recursive: true });
      await fs.mkdir(nextPrimaryProcessing, { recursive: true });
      env.volumeRegistryService.invalidateCache();

      // 1. Invalid relative waitingRootPath rejected at preflight with 0 DB mutations.
      const badPre = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/rebind/preflight', adminHeaders, {
        newRootPath: nextPrimaryRoot,
        waitingRootPath: 'relative/waiting/path'
      });
      expect(badPre.status).toBe(200);
      expect(badPre.body.canCommit).toBe(false);
      expect(badPre.body.blockers.some((b: { code: string }) => b.code === 'INVALID_TARGET_ROOT')).toBe(true);

      // 2. Overlapping waitingRootPath inside newRootPath rejected by topology validator.
      const overlapPre = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/rebind/preflight', adminHeaders, {
        newRootPath: nextPrimaryRoot,
        waitingRootPath: path.join(nextPrimaryRoot, 'nested-waiting')
      });
      expect(overlapPre.status).toBe(200);
      expect(overlapPre.body.canCommit).toBe(false);
      expect(overlapPre.body.blockers.some((b: { code: string }) => b.code === 'STORAGE_TOPOLOGY_INVALID')).toBe(true);

      // 3. Valid 3-root preflight returns sanitized labels (zero raw host paths leaked).
      const goodPre = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/rebind/preflight', adminHeaders, {
        newRootPath: nextPrimaryRoot,
        waitingRootPath: nextPrimaryWaiting,
        processingRootPath: nextPrimaryProcessing
      });
      expect(goodPre.status).toBe(200);
      expect(goodPre.body.canCommit).toBe(true);
      expect(goodPre.body.nextWaitingRootLabel).toContain('waiting-1-rebound');
      expect(goodPre.body.nextProcessingRootLabel).toContain('processing-1-rebound');
      expect(JSON.stringify(goodPre.body)).not.toContain(nextPrimaryWaiting);
      expect(JSON.stringify(goodPre.body)).not.toContain(nextPrimaryProcessing);

      // 4. Tampering waitingRootPath at commit time triggers 409 PLAN_DIGEST_MISMATCH!
      const tamperedCommit = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/rebind/commit', adminHeaders, {
        newRootPath: nextPrimaryRoot,
        waitingRootPath: path.join(root, 'waiting-1-other'),
        processingRootPath: nextPrimaryProcessing,
        planDigest: goodPre.body.planDigest
      });
      expect(tamperedCommit.status).toBe(409);
      expect(tamperedCommit.body.code).toBe('PLAN_DIGEST_MISMATCH');

      // 5. Committing with matching 3-root planDigest atomically updates storage_volumes AND primary app_settings!
      const committed = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/rebind/commit', adminHeaders, {
        newRootPath: nextPrimaryRoot,
        waitingRootPath: nextPrimaryWaiting,
        processingRootPath: nextPrimaryProcessing,
        planDigest: goodPre.body.planDigest
      });
      expect(committed.status).toBe(200);
      expect(committed.body.ok).toBe(true);
      expect(committed.body.deletionRecovery?.hasUnresolvedFailures).toBe(false);

      const volRow = env.db
        .prepare('SELECT root_path, waiting_root_path, processing_root_path FROM storage_volumes WHERE id = 1')
        .get() as { root_path: string; waiting_root_path: string | null; processing_root_path: string | null };
      expect(path.normalize(volRow.root_path)).toBe(path.normalize(nextPrimaryRoot));
      expect(path.normalize(volRow.waiting_root_path!)).toBe(path.normalize(nextPrimaryWaiting));
      expect(path.normalize(volRow.processing_root_path!)).toBe(path.normalize(nextPrimaryProcessing));

      const waitingSetting = env.db
        .prepare("SELECT value FROM app_settings WHERE key = 'local-admission.waiting-root.v1'")
        .get() as { value: string };
      expect(path.normalize(waitingSetting.value)).toBe(path.normalize(nextPrimaryWaiting));

      const ingestSetting = JSON.parse(
        (env.db.prepare("SELECT value FROM app_settings WHERE key = 'local_ingest.settings'").get() as { value: string })
          .value
      ) as { libraryRoot: string; processingRoot: string };
      expect(path.normalize(ingestSetting.libraryRoot)).toBe(path.normalize(nextPrimaryRoot));
      expect(path.normalize(ingestSetting.processingRoot)).toBe(path.normalize(nextPrimaryProcessing));
    });

    it('supports per-volume waitingRootPath & processingRootPath in HTTP batch rebind', async () => {
      const env = await initTwoVolumeEnv();
      const nextV1 = path.join(root, 'batch-v1');
      const nextV2 = path.join(root, 'batch-v2');
      const nextW2 = path.join(root, 'batch-w2');
      const nextP2 = path.join(root, 'batch-p2');
      await fs.rename(env.dirs.GALLERY_ROOT, nextV1);
      await fs.rename(env.dirs.VOL2_ROOT, nextV2);
      await fs.mkdir(nextW2, { recursive: true });
      await fs.mkdir(nextP2, { recursive: true });
      env.volumeRegistryService.invalidateCache();

      const mappings = [
        { volumeId: 1, newRootPath: nextV1 },
        { volumeId: env.vol2Id, newRootPath: nextV2, waitingRootPath: nextW2, processingRootPath: nextP2 }
      ];
      const pre = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/rebind-batch/preflight', adminHeaders, { mappings });
      expect(pre.status).toBe(200);
      expect(pre.body.canCommit).toBe(true);

      const commit = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/rebind-batch/commit', adminHeaders, {
        mappings,
        batchPlanDigest: pre.body.batchPlanDigest
      });
      expect(commit.status).toBe(200);
      expect(commit.body.ok).toBe(true);
      expect(commit.body.hasDeletionRecoveryIssues).toBe(false);

      const v2Row = env.db
        .prepare('SELECT root_path, waiting_root_path, processing_root_path FROM storage_volumes WHERE id = ?')
        .get(env.vol2Id) as { root_path: string; waiting_root_path: string | null; processing_root_path: string | null };
      expect(path.normalize(v2Row.root_path)).toBe(path.normalize(nextV2));
      expect(path.normalize(v2Row.waiting_root_path!)).toBe(path.normalize(nextW2));
      expect(path.normalize(v2Row.processing_root_path!)).toBe(path.normalize(nextP2));
    });

    it('P1-1: rejects undefined <-> null/empty staging root tampering on single and batch planDigest with 409 PLAN_DIGEST_MISMATCH', async () => {
      const env = await initTwoVolumeEnv();
      // Default install shape: primary storage_volumes row has waiting_root_path=NULL, processing_root_path=NULL,
      // while app_settings holds global waiting & ingest settings.
      env.db.prepare('UPDATE storage_volumes SET waiting_root_path = NULL, processing_root_path = NULL WHERE id = 1').run();
      env.volumeRegistryService.invalidateCache();

      const nextPrimaryRoot = path.join(root, 'vol-1-p1-1');
      await fs.rename(env.dirs.GALLERY_ROOT, nextPrimaryRoot);
      env.volumeRegistryService.invalidateCache();

      // Forward tampering: preflight with undefined, commit with null / "" -> MUST 409 PLAN_DIGEST_MISMATCH!
      const preUndefined = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/rebind/preflight', adminHeaders, {
        newRootPath: nextPrimaryRoot
      });
      expect(preUndefined.status).toBe(200);
      expect(preUndefined.body.canCommit).toBe(true);

      const tamperNull = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/rebind/commit', adminHeaders, {
        newRootPath: nextPrimaryRoot,
        waitingRootPath: null,
        processingRootPath: null,
        planDigest: preUndefined.body.planDigest
      });
      expect(tamperNull.status).toBe(409);
      expect(tamperNull.body.code).toBe('PLAN_DIGEST_MISMATCH');

      const tamperEmpty = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/rebind/commit', adminHeaders, {
        newRootPath: nextPrimaryRoot,
        waitingRootPath: '',
        processingRootPath: '',
        planDigest: preUndefined.body.planDigest
      });
      expect(tamperEmpty.status).toBe(409);
      expect(tamperEmpty.body.code).toBe('PLAN_DIGEST_MISMATCH');

      // Reverse tampering: preflight with null, commit with undefined -> MUST 409 PLAN_DIGEST_MISMATCH!
      const preNull = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/rebind/preflight', adminHeaders, {
        newRootPath: nextPrimaryRoot,
        waitingRootPath: null,
        processingRootPath: null
      });
      expect(preNull.status).toBe(200);
      expect(preNull.body.canCommit).toBe(true);
      expect(preNull.body.planDigest).not.toBe(preUndefined.body.planDigest);

      const tamperBackUndefined = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/1/rebind/commit', adminHeaders, {
        newRootPath: nextPrimaryRoot,
        planDigest: preNull.body.planDigest
      });
      expect(tamperBackUndefined.status).toBe(409);
      expect(tamperBackUndefined.body.code).toBe('PLAN_DIGEST_MISMATCH');

      // Batch tampering: preflight with undefined, commit with null -> MUST 409 PLAN_DIGEST_MISMATCH!
      const nextV2 = path.join(root, 'vol-2-p1-1');
      await fs.rename(env.dirs.VOL2_ROOT, nextV2);
      env.volumeRegistryService.invalidateCache();
      const batchPre = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/rebind-batch/preflight', adminHeaders, {
        mappings: [
          { volumeId: 1, newRootPath: nextPrimaryRoot },
          { volumeId: env.vol2Id, newRootPath: nextV2 }
        ]
      });
      expect(batchPre.status).toBe(200);
      expect(batchPre.body.canCommit).toBe(true);

      const batchTamper = await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/rebind-batch/commit', adminHeaders, {
        mappings: [
          { volumeId: 1, newRootPath: nextPrimaryRoot, waitingRootPath: null, processingRootPath: null },
          { volumeId: env.vol2Id, newRootPath: nextV2 }
        ],
        batchPlanDigest: batchPre.body.batchPlanDigest
      });
      expect(batchTamper.status).toBe(409);
      expect(batchTamper.body.code).toBe('PLAN_DIGEST_MISMATCH');

      // Confirm app_settings was NEVER silently deleted by any tampered attempt!
      const waitingStillSet = env.db
        .prepare("SELECT value FROM app_settings WHERE key = 'local-admission.waiting-root.v1'")
        .get() as { value: string } | undefined;
      expect(waitingStillSet?.value).toBe(env.dirs.WAITING_1);
    });

    it('P1-2: explicitly clearing primary processingRootPath preserves valid local_ingest.settings and all custom fields', async () => {
      const env = await initTwoVolumeEnv();
      const customInbox = path.join(root, 'custom-inbox-1');
      const customQuarantine = path.join(root, 'custom-quarantine-1');
      await fs.mkdir(customInbox, { recursive: true });
      await fs.mkdir(customQuarantine, { recursive: true });
      const { trustedSevenZip } = await import('../src/utils/trusted-seven-zip.js');
      env.db
        .prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('local_ingest.settings', ?)")
        .run(
          JSON.stringify({
            libraryRoot: env.dirs.GALLERY_ROOT,
            inboxRoot: customInbox,
            processingRoot: env.dirs.PROCESSING_1,
            sevenZipPath: trustedSevenZip.executable,
            fileStableSeconds: 17,
            recycleAfterIngest: false,
            maxExtractionDepth: 2,
            quarantineRoot: customQuarantine
          })
        );
      env.db
        .prepare('UPDATE storage_volumes SET processing_root_path = ? WHERE id = 1')
        .run(env.dirs.PROCESSING_1);
      env.volumeRegistryService.invalidateCache();

      const nextPrimaryRoot = path.join(root, 'vol-1-clear-proc');
      await fs.rename(env.dirs.GALLERY_ROOT, nextPrimaryRoot);
      env.volumeRegistryService.invalidateCache();

      const pre = env.preflightVolumeRebind(
        { volumeId: 1, newRootPath: nextPrimaryRoot, processingRootPath: null },
        env.db
      );
      expect(pre.canCommit).toBe(true);

      const committed = await env.commitVolumeRebind(
        { volumeId: 1, newRootPath: nextPrimaryRoot, processingRootPath: null, planDigest: pre.planDigest },
        env.db
      );
      expect(committed.ok).toBe(true);

      const volRow = env.db.prepare('SELECT processing_root_path FROM storage_volumes WHERE id = 1').get() as {
        processing_root_path: string | null;
      };
      expect(volRow.processing_root_path).toBeNull();

      const rawSettings = (
        env.db.prepare("SELECT value FROM app_settings WHERE key = 'local_ingest.settings'").get() as { value: string }
      ).value;
      const parsed = JSON.parse(rawSettings) as Record<string, unknown>;
      expect(typeof parsed.processingRoot).toBe('string');
      expect(String(parsed.processingRoot).trim().length).toBeGreaterThan(0);
      expect(parsed.fileStableSeconds).toBe(17);
      expect(parsed.recycleAfterIngest).toBe(false);
      expect(parsed.quarantineRoot).toBe(customQuarantine);

      // Verify LocalIngestSettingsService.get() parses cleanly via Zod and retains EVERY custom field!
      const { LocalIngestSettingsService } = await import('../src/services/local-ingest-settings-service.js');
      const fakeRepo = {
        get: (key: string) =>
          (env.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null,
        setMany: () => undefined
      };
      const settingsService = new LocalIngestSettingsService(nextPrimaryRoot, fakeRepo);
      const loaded = settingsService.get();
      expect(loaded.fileStableSeconds).toBe(17);
      expect(loaded.recycleAfterIngest).toBe(false);
      expect(path.normalize(loaded.inboxRoot)).toBe(path.normalize(customInbox));
      expect(path.normalize(loaded.processingRoot)).toBe(path.normalize(String(parsed.processingRoot)));
    });

    it('P2-9: creates app_settings[local_ingest.settings] when absent on first-time explicit primary processingRootPath rebind', async () => {
      const env = await initTwoVolumeEnv();
      env.db.prepare("DELETE FROM app_settings WHERE key = 'local_ingest.settings'").run();
      const nextPrimaryRoot = path.join(root, 'vol-1-create-ingest');
      const nextProc = path.join(root, 'proc-first-time');
      await fs.rename(env.dirs.GALLERY_ROOT, nextPrimaryRoot);
      await fs.mkdir(nextProc, { recursive: true });
      env.volumeRegistryService.invalidateCache();

      const pre = env.preflightVolumeRebind(
        { volumeId: 1, newRootPath: nextPrimaryRoot, processingRootPath: nextProc },
        env.db
      );
      expect(pre.canCommit).toBe(true);

      await env.commitVolumeRebind(
        { volumeId: 1, newRootPath: nextPrimaryRoot, processingRootPath: nextProc, planDigest: pre.planDigest },
        env.db
      );

      const row = env.db
        .prepare("SELECT value FROM app_settings WHERE key = 'local_ingest.settings'")
        .get() as { value: string } | undefined;
      expect(row).toBeDefined();
      const parsed = JSON.parse(row!.value) as { processingRoot: string; libraryRoot: string };
      expect(path.normalize(parsed.processingRoot)).toBe(path.normalize(nextProc));
      expect(path.normalize(parsed.libraryRoot)).toBe(path.normalize(nextPrimaryRoot));
    });

    it('P2-11: invalid staging root on one batch mapping does not poison healthy sibling volumes with STORAGE_TOPOLOGY_INVALID', async () => {
      const env = await initTwoVolumeEnv();
      const nextV1 = path.join(root, 'batch-p2-11-v1');
      const nextV2 = path.join(root, 'batch-p2-11-v2');
      await fs.rename(env.dirs.GALLERY_ROOT, nextV1);
      await fs.rename(env.dirs.VOL2_ROOT, nextV2);
      env.volumeRegistryService.invalidateCache();

      const diskRoot = path.parse(root).root;
      const pre = env.preflightBatchVolumeRebind(
        [
          { volumeId: 1, newRootPath: nextV1, waitingRootPath: diskRoot, processingRootPath: 'relative/bad' },
          { volumeId: env.vol2Id, newRootPath: nextV2 }
        ],
        env.db
      );
      expect(pre.canCommit).toBe(false);
      const item1 = pre.items.find((i) => i.volumeId === 1)!;
      const item2 = pre.items.find((i) => i.volumeId === env.vol2Id)!;
      expect(item1.canCommit).toBe(false);
      expect(item2.canCommit).toBe(true);
      expect(item2.blockers).toEqual([]);
    });

    it('P1-3, P2-10 & P2-12: performs ZERO .jpg lstat inside BEGIN IMMEDIATE, rejects orphan quarantine dirs/files, and blocks .. traversal in journals', async () => {
      const env = await initTwoVolumeEnv();
      await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'P13Creator', 'SetA', '01.jpg'), tinyJpegA);
      await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'P13Creator', 'SetA', '02.jpg'), tinyJpegB);
      expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

      const postA = env.db.prepare("SELECT id FROM posts WHERE source_path = 'P13Creator/SetA'").get() as { id: number };
      const crashing = new env.PermanentDeletionService({
        afterQuarantine: () => {
          throw new env.SimulatedDeletionInterruptionError();
        }
      });
      await expect(crashing.deletePost(postA.id)).rejects.toBeInstanceOf(env.SimulatedDeletionInterruptionError);

      const movedVol2 = path.join(root, 'vol2-moved-p13');
      await fs.rename(env.dirs.VOL2_ROOT, movedVol2);
      env.volumeRegistryService.invalidateCache();

      // P2-10: Adding an orphan UUID directory under files/ alongside 1 valid journal MUST block allowPendingDeletionRecovery!
      const orphanDir = path.join(movedVol2, '.foldergram-delete-quarantine', 'files', '99999999-9999-4999-8999-999999999999');
      await writeFileEnsuringDir(path.join(orphanDir, 'rogue.jpg'), tinyJpegA);
      const preWithOrphan = env.preflightVolumeRebind(
        { volumeId: env.vol2Id, newRootPath: movedVol2, allowPendingDeletionRecovery: true },
        env.db
      );
      expect(preWithOrphan.canCommit).toBe(false);
      expect(preWithOrphan.canRetryWithPendingDeletionRecovery).toBeUndefined();
      await fs.rm(orphanDir, { recursive: true, force: true });

      // P2-10b: Adding a stray file directly under files/ MUST also block!
      const strayFile = path.join(movedVol2, '.foldergram-delete-quarantine', 'files', 'stray.txt');
      await fs.writeFile(strayFile, 'stray');
      const preWithStray = env.preflightVolumeRebind(
        { volumeId: env.vol2Id, newRootPath: movedVol2, allowPendingDeletionRecovery: true },
        env.db
      );
      expect(preWithStray.canCommit).toBe(false);
      await fs.rm(strayFile, { force: true });

      // P2-12: Tampering a journal entry quarantineRelativePath with .. traversal MUST block!
      const journalsDir = path.join(movedVol2, '.foldergram-delete-quarantine', 'journals');
      const journalFile = (await fs.readdir(journalsDir)).find((f) => f.endsWith('.json'))!;
      const journalFull = path.join(journalsDir, journalFile);
      const originalJournalRaw = await fs.readFile(journalFull, 'utf8');
      const tamperedJournal = JSON.parse(originalJournalRaw) as {
        operationId: string;
        entries: Array<{ quarantineRelativePath: string }>;
      };
      tamperedJournal.entries[0]!.quarantineRelativePath =
        `.foldergram-delete-quarantine/files/${tamperedJournal.operationId}/../../../P13Creator/SetA/01.jpg`;
      await fs.writeFile(journalFull, JSON.stringify(tamperedJournal));
      const preWithTraversal = env.preflightVolumeRebind(
        { volumeId: env.vol2Id, newRootPath: movedVol2, allowPendingDeletionRecovery: true },
        env.db
      );
      expect(preWithTraversal.canCommit).toBe(false);
      await fs.writeFile(journalFull, originalJournalRaw);

      // P1-3: Valid offline pending-deletion recovery commit MUST perform ZERO lstatSync calls on
      // quarantined files under files/<opId>/ AND ZERO lstatSync calls on .moved markers inside BEGIN IMMEDIATE!
      const parsedOriginalJournal = JSON.parse(originalJournalRaw) as { operationId: string };
      const opQuarantineDir = path.join(movedVol2, '.foldergram-delete-quarantine', 'files', parsedOriginalJournal.operationId);
      const existingQuarantinedChildren = await fs.readdir(opQuarantineDir);
      expect(existingQuarantinedChildren.length).toBeGreaterThan(0);
      const existingJournalEntries = await fs.readdir(journalsDir);
      expect(existingJournalEntries.some((name) => name.endsWith('.moved'))).toBe(true);

      // On case-sensitive POSIX filesystems (Linux), an uppercase-UUID sibling directory under files/
      // must NOT bypass P2-10 orphan detection by case-folding to a lowercase journal operationId.
      if (process.platform !== 'win32') {
        const upperOpId = parsedOriginalJournal.operationId.toUpperCase();
        if (upperOpId !== parsedOriginalJournal.operationId) {
          const upperOrphanDir = path.join(movedVol2, '.foldergram-delete-quarantine', 'files', upperOpId);
          await writeFileEnsuringDir(path.join(upperOrphanDir, 'upper-rogue.jpg'), tinyJpegA);
          const preWithUpperOrphan = env.preflightVolumeRebind(
            { volumeId: env.vol2Id, newRootPath: movedVol2, allowPendingDeletionRecovery: true },
            env.db
          );
          expect(preWithUpperOrphan.canCommit).toBe(false);
          await fs.rm(upperOrphanDir, { recursive: true, force: true });
        }
      }

      const cleanPre = env.preflightVolumeRebind(
        { volumeId: env.vol2Id, newRootPath: movedVol2, allowPendingDeletionRecovery: true },
        env.db
      );
      expect(cleanPre.canCommit).toBe(true);

      let inImmediateTx = false;
      const forbiddenLstatsInsideTx: string[] = [];
      const quarantineSubpathRe = /[/\\]\.foldergram-delete-quarantine[/\\]files[/\\][^/\\]+[/\\]/i;
      const moveMarkerRe = /[/\\]\.foldergram-delete-quarantine[/\\]journals[/\\][0-9a-f-]{36}\.\d+\.moved$/i;
      const realExec = env.db.exec.bind(env.db);
      const execSpy = vi.spyOn(env.db, 'exec').mockImplementation((sql: string) => {
        if (/BEGIN IMMEDIATE/i.test(sql)) inImmediateTx = true;
        if (/COMMIT|ROLLBACK/i.test(sql)) inImmediateTx = false;
        return realExec(sql);
      });
      const realLstat = fsSync.lstatSync.bind(fsSync);
      const lstatSpy = vi.spyOn(fsSync, 'lstatSync').mockImplementation(((p: Parameters<typeof fsSync.lstatSync>[0], opts?: Parameters<typeof fsSync.lstatSync>[1]) => {
        const target = String(p);
        if (inImmediateTx && (/\.jpg$/i.test(target) || quarantineSubpathRe.test(target) || moveMarkerRe.test(target))) {
          forbiddenLstatsInsideTx.push(target);
        }
        return realLstat(p, opts);
      }) as typeof fsSync.lstatSync);

      try {
        const committed = await env.commitVolumeRebind(
          {
            volumeId: env.vol2Id,
            newRootPath: movedVol2,
            planDigest: cleanPre.planDigest,
            allowPendingDeletionRecovery: true
          },
          env.db
        );
        expect(committed.ok).toBe(true);
        expect(committed.deletionRecovery?.hasUnresolvedFailures).toBe(false);
        expect(forbiddenLstatsInsideTx).toEqual([]);
      } finally {
        lstatSpy.mockRestore();
        execSpy.mockRestore();
      }
    });
  });

  describe('Post-PR71 E04 + M-05(rebind): in-flight upstream_unpack_jobs block volume and creator rebind', () => {
    it('blocks primary volume rebind preflight & commit TOCTOU and creator-level volume rebind while upstream_unpack_jobs is unpacking', async () => {
      const env = await initTwoVolumeEnv();
      const { CreatorVolumeRebindService } = await import('../src/services/creator-volume-rebind-service.js');
      const now = new Date().toISOString();

      // Seed a canonical creator linked to the primary volume's SeedPrimaryCreator folder
      const primaryFolder = env.db
        .prepare("SELECT id, folder_path FROM folders WHERE volume_id = 1 AND folder_path = 'SeedPrimaryCreator'")
        .get() as { id: number; folder_path: string };
      expect(primaryFolder).toBeTruthy();

      const creatorId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
             VALUES ('SeedPrimaryCreator', 'seedprimarycreator', 'manual', 'seed-primary-1', 1, ?, ?)`
          )
          .run(now, now).lastInsertRowid
      );
      env.db
        .prepare(
          `INSERT INTO archive_catalog_local_creator_folders
           (volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at, created_at, updated_at)
           VALUES (1, ?, ?, ?, 'SeedPrimaryCreator', ?, 'SeedPrimaryCreator', 'matched', 1, ?, ?, ?)`
        )
        .run(
          creatorId,
          primaryFolder.id,
          env.dirs.GALLERY_ROOT,
          path.join(env.dirs.GALLERY_ROOT, 'SeedPrimaryCreator'),
          now,
          now,
          now
        );

      // Copy primary volume to a valid moved location for rebind preflight/commit testing
      const movedVol1 = path.join(root, 'vol-1-moved');
      await fs.cp(env.dirs.GALLERY_ROOT, movedVol1, { recursive: true });

      // 1. While idle, preflight succeeds and gives a valid planDigest
      const idlePreflight = env.preflightVolumeRebind({ volumeId: 1, newRootPath: movedVol1 }, env.db);
      expect(idlePreflight.canCommit).toBe(true);
      expect(idlePreflight.blockers).toEqual([]);

      // 2. Insert an active 'unpacking' job -> commit TOCTOU MUST reject with 409!
      const unpackJobId = Number(
        env.db
          .prepare(
            `INSERT INTO upstream_unpack_jobs (
               creator_id, source, source_archive_path, source_archive_name, source_archive_size,
               source_archive_mtime, source_archive_sha256, status, cleanup_status, created_at, updated_at
             ) VALUES (?, 'ecytt', ?, 'active.7z', 64, 1700000000000, 'sha-e04', 'unpacking', 'not_ready', ?, ?)`
          )
          .run(creatorId, path.join(root, 'active.7z'), now, now).lastInsertRowid
      );

      await expect(
        env.commitVolumeRebind(
          { volumeId: 1, newRootPath: movedVol1, planDigest: idlePreflight.planDigest },
          env.db
        )
      ).rejects.toMatchObject({ status: 409 });

      // 3. Preflight while 'unpacking' MUST expose ACTIVE_UPSTREAM_UNPACK_JOBS blocker
      const blockedPreflight = env.preflightVolumeRebind({ volumeId: 1, newRootPath: movedVol1 }, env.db);
      expect(blockedPreflight.canCommit).toBe(false);
      expect(blockedPreflight.blockers).toContainEqual(
        expect.objectContaining({ code: 'ACTIVE_UPSTREAM_UNPACK_JOBS', count: 1 })
      );

      // 4. Creator-level volume rebind preflight MUST also be blocked by CREATOR_HAS_ACTIVE_OPERATIONS!
      const creatorRebind = new CreatorVolumeRebindService();
      const blockedCreatorPlan = await creatorRebind.preflight(
        {
          creatorFolderId: primaryFolder.id,
          toVolumeId: env.vol2Id
        },
        env.db
      );
      expect(blockedCreatorPlan.canCommit).toBe(false);
      expect(blockedCreatorPlan.blockers).toContainEqual(
        expect.objectContaining({ code: 'CREATOR_HAS_ACTIVE_OPERATIONS' })
      );

      // 5. Once unpack transitions to 'unpacked' (no longer active), volume rebind preflight unblocks cleanly!
      env.db.prepare("UPDATE upstream_unpack_jobs SET status = 'unpacked' WHERE id = ?").run(unpackJobId);
      const unblockedPreflight = env.preflightVolumeRebind({ volumeId: 1, newRootPath: movedVol1 }, env.db);
      expect(unblockedPreflight.canCommit).toBe(true);
    });

    it('P1-1: allows offline drive-letter volume rebind when idle review sessions (ready/interrupted), awaiting_review ingest jobs, or paused files_verified admission plans exist, while still blocking genuinely in-flight execution', async () => {
      const env = await initTwoVolumeEnv();
      const now = new Date().toISOString();
      const creatorId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
             VALUES ('PausedFlowCreator', 'pausedflowcreator', 'manual', 'seed-paused-1', 1, ?, ?)`
          )
          .run(now, now).lastInsertRowid
      );

      // 1. Seed idle/paused records that MUST NOT cause a Catch-22 deadlock during drive-letter volume rebind:
      //    - local_review_web_sessions in 'ready' and 'interrupted'
      //    - local_ingest_jobs in 'awaiting_review'
      //    - archive_local_admission_plans + items in 'files_verified'
      env.db
        .prepare(
          `INSERT INTO local_review_web_sessions (id, creator_id, target_key, target_json, request_key, status, phase, created_at, updated_at)
           VALUES ('rev-ready', ?, 'target-ready', '{}', 'req-ready', 'ready', 'ready', ?, ?),
                  ('rev-int', ?, 'target-int', '{}', 'req-int', 'interrupted', 'interrupted', ?, ?)`
        )
        .run(creatorId, now, now, creatorId, now, now);
      env.db
        .prepare(
          `INSERT INTO local_ingest_jobs (
             creator_id, source_archive_path, source_archive_name, source_archive_size, source_archive_mtime,
             source_archive_sha256, status, phase, target_volume_id, created_at, updated_at
           ) VALUES (?, ?, 'paused.7z', 64, 1700000000000, 'sha-awaiting-review', 'awaiting_review', 'validating', 1, ?, ?)`
        )
        .run(creatorId, path.join(root, 'paused.7z'), now, now);
      env.db
        .prepare(
          `INSERT INTO archive_local_admission_plans (plan_id, content_hash, payload_json, target_volume_id, created_at, updated_at)
           VALUES ('plan-paused', 'hash-paused', '{}', 1, ?, ?)`
        )
        .run(now, now);
      env.db
        .prepare(
          `INSERT INTO archive_local_admission_items (plan_id, item_key, state, manifest_json, updated_at)
           VALUES ('plan-paused', 'item-1', 'files_verified', '{}', ?)`
        )
        .run(now);

      const movedVol1 = path.join(root, 'vol-1-p1-1-moved');
      await fs.rename(env.dirs.GALLERY_ROOT, movedVol1);
      env.volumeRegistryService.invalidateCache();

      // Preflight MUST allow rebind (zero false blockers)!
      const allowedPre = env.preflightVolumeRebind({ volumeId: 1, newRootPath: movedVol1 }, env.db);
      expect(allowedPre.canCommit).toBe(true);
      expect(allowedPre.blockers).toEqual([]);

      // 2. Genuinely in-flight statuses MUST still block!
      env.db
        .prepare(
          `INSERT INTO local_review_web_sessions (id, creator_id, target_key, target_json, request_key, status, phase, created_at, updated_at)
           VALUES ('rev-prep', ?, 'target-prep', '{}', 'req-prep', 'preparing', 'preparing', ?, ?)`
        )
        .run(creatorId, now, now);
      env.db
        .prepare(
          `INSERT INTO local_ingest_jobs (
             creator_id, source_archive_path, source_archive_name, source_archive_size, source_archive_mtime,
             source_archive_sha256, status, phase, target_volume_id, created_at, updated_at
           ) VALUES (?, ?, 'running.7z', 64, 1700000000000, 'sha-running', 'running', 'extracting_outer', 1, ?, ?)`
        )
        .run(creatorId, path.join(root, 'running.7z'), now, now);
      env.db
        .prepare(
          `INSERT INTO local_admission_web_batches (id, creator_id, input_root, state, target_volume_id, context_json, created_at, updated_at)
           VALUES ('batch-queued', ?, ?, 'queued', 1, '{}', ?, ?)`
        )
        .run(creatorId, root, now, now);

      const blockedPre = env.preflightVolumeRebind({ volumeId: 1, newRootPath: movedVol1 }, env.db);
      expect(blockedPre.canCommit).toBe(false);
      expect(blockedPre.blockers).toContainEqual(expect.objectContaining({ code: 'ACTIVE_REVIEW_SESSIONS', count: 1 }));
      expect(blockedPre.blockers).toContainEqual(expect.objectContaining({ code: 'ACTIVE_LOCAL_INGEST_JOBS', count: 1 }));
      expect(blockedPre.blockers).toContainEqual(expect.objectContaining({ code: 'ACTIVE_ADMISSION_RUNNING', count: 1 }));

      // Remove only the genuinely in-flight records (keeping idle/paused records) -> commit MUST succeed!
      env.db.prepare("DELETE FROM local_review_web_sessions WHERE id = 'rev-prep'").run();
      env.db.prepare("DELETE FROM local_ingest_jobs WHERE source_archive_sha256 = 'sha-running'").run();
      env.db.prepare("DELETE FROM local_admission_web_batches WHERE id = 'batch-queued'").run();

      const committed = await env.commitVolumeRebind(
        { volumeId: 1, newRootPath: movedVol1, planDigest: allowedPre.planDigest },
        env.db
      );
      expect(committed.ok).toBe(true);
    });

    it('Post-PR78 RSI-B [R78-09 + M-06]: closes pre-registration unpack-vs-rebind TOCTOU (409 UNPACK_STORAGE_CONFIG_CHANGED, 0 DB rows, 0 stale dirs) and dynamically resolves rebound primary roots without restart', async () => {
      const env = await initTwoVolumeEnv();
      const { SafeArchiveUnpacker } = await import('../src/services/upstream/safe-archive-unpacker.js');
      const { UpstreamPasswordVault } = await import('../src/services/upstream/upstream-password-vault.js');
      const now = new Date().toISOString();
      const valid7zHeader = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00]);

      const creatorId = Number(
        env.db
          .prepare(
            `INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
             VALUES ('SynthUnpackRebind', 'synthunpackrebind', 'manual', 'seed-unpack-rebind-1', 1, ?, ?)`
          )
          .run(now, now).lastInsertRowid
      );

      // Start with non-existent old processing/waiting subdirs so we also prove pre-registration
      // does NOT prematurely fs.mkdir old roots before upstream_unpack_start checks config drift!
      const inboxOld = path.join(root, 'unpack-inbox-old');
      const procOld = path.join(root, 'unpack-proc-old-uncreated');
      const waitOld = path.join(root, 'unpack-wait-old-uncreated');
      const privateDir = path.join(root, 'private-vault');
      await fs.mkdir(inboxOld, { recursive: true });
      await fs.mkdir(privateDir, { recursive: true });
      env.db
        .prepare("INSERT OR REPLACE INTO app_settings(key, value) VALUES ('local-admission.waiting-root.v1', ?)")
        .run(waitOld);
      env.db
        .prepare("INSERT OR REPLACE INTO app_settings(key, value) VALUES ('local_ingest.settings', ?)")
        .run(JSON.stringify({ libraryRoot: env.dirs.GALLERY_ROOT, processingRoot: procOld }));

      const archive1 = path.join(inboxOld, '001.7z');
      await fs.writeFile(archive1, valid7zHeader);

      let markSleepEntered!: () => void;
      const sleepEntered = new Promise<void>((resolve) => {
        markSleepEntered = resolve;
      });
      let releaseSleep!: () => void;
      const sleepGate = new Promise<void>((resolve) => {
        releaseSleep = resolve;
      });
      let gateActive = true;

      // Single long-lived SafeArchiveUnpacker instance (NO explicitGalleryRoot/WaitingRoot/ProcessingRoot)
      // to verify BOTH pre-registration TOCTOU (R78-09) AND hot primary rebind root resolution (M-06)!
      const unpacker = new SafeArchiveUnpacker({
        db: env.db,
        passwordVault: new UpstreamPasswordVault(env.db, privateDir),
        diskGuard: { assertSufficientSpace: async () => undefined },
        sleepFn: async () => {
          if (gateActive) {
            markSleepEntered();
            await sleepGate;
          }
        },
        sevenZipRunner: async (_req, args) => {
          if (args[0] === 'l') {
            return { code: 0, stdout: '----------\nPath = NO.001 Synth PostRebind/001.jpg\nSize = 2048\n', stderr: '' };
          }
          if (args[0] === 'x') {
            const outArg = args.find((a) => a.startsWith('-o')) ?? '';
            const outDir = outArg.slice(2);
            await writeFileEnsuringDir(path.join(outDir, 'NO.001 Synth PostRebind', '001.jpg'), tinyJpegA);
            return { code: 0, stdout: 'Everything is Ok', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        }
      });
      unpacker.saveSettings({ unpackInboxRoot: inboxOld, fileStableSeconds: 1 });

      // 1) Concurrent primary volume rebind (T -> U) during SafeArchiveUnpacker's pre-registration window
      const unpackPromise = unpacker.unpackItem({
        mode: 'manual',
        archivePath: archive1,
        source: 'ecytt',
        creatorId,
        entryId: null
      });
      await sleepEntered;

      const movedPrimaryU = path.join(root, 'vol-1-rebound-U');
      const procU = path.join(root, 'unpack-proc-U');
      const waitU = path.join(root, 'unpack-wait-U');
      await fs.rename(env.dirs.GALLERY_ROOT, movedPrimaryU);
      await fs.mkdir(procU, { recursive: true });
      await fs.mkdir(waitU, { recursive: true });
      env.volumeRegistryService.invalidateCache();

      const pre = env.preflightVolumeRebind(
        { volumeId: 1, newRootPath: movedPrimaryU, waitingRootPath: waitU, processingRootPath: procU },
        env.db
      );
      expect(pre.canCommit).toBe(true);
      const committed = await env.commitVolumeRebind(
        {
          volumeId: 1,
          newRootPath: movedPrimaryU,
          waitingRootPath: waitU,
          processingRootPath: procU,
          planDigest: pre.planDigest
        },
        env.db
      );
      expect(committed.ok).toBe(true);

      // Resume unpack -> MUST reject 409 UNPACK_STORAGE_CONFIG_CHANGED, 0 DB rows, 0 old roots created!
      releaseSleep();
      await expect(unpackPromise).rejects.toMatchObject({
        status: 409,
        code: 'UNPACK_STORAGE_CONFIG_CHANGED'
      });
      expect(
        (env.db.prepare('SELECT COUNT(*) AS cnt FROM upstream_unpack_jobs').get() as { cnt: number }).cnt
      ).toBe(0);
      expect(fsSync.existsSync(procOld)).toBe(false);
      expect(fsSync.existsSync(waitOld)).toBe(false);

      // 2) M-06: On the SAME SafeArchiveUnpacker instance (zero restart), settings dynamically reflect rebound U!
      const liveSettingsAfterRebind = unpacker.getSettings();
      expect(path.normalize(liveSettingsAfterRebind.galleryRoot)).toBe(path.normalize(movedPrimaryU));
      expect(path.normalize(liveSettingsAfterRebind.waitingRoot)).toBe(path.normalize(waitU));
      expect(path.normalize(liveSettingsAfterRebind.processingRoot)).toBe(path.normalize(procU));

      // 3) Concurrent settings root change (saveSettings changing unpackInboxRoot during pre-registration)
      const inboxAlt = path.join(root, 'unpack-inbox-alt');
      await fs.mkdir(inboxAlt, { recursive: true });
      let markSleep2Entered!: () => void;
      const sleep2Entered = new Promise<void>((resolve) => {
        markSleep2Entered = resolve;
      });
      let releaseSleep2!: () => void;
      const sleep2Gate = new Promise<void>((resolve) => {
        releaseSleep2 = resolve;
      });
      const unpackerSettingsRace = new SafeArchiveUnpacker({
        db: env.db,
        passwordVault: new UpstreamPasswordVault(env.db, privateDir),
        diskGuard: { assertSufficientSpace: async () => undefined },
        sleepFn: async () => {
          markSleep2Entered();
          await sleep2Gate;
        },
        sevenZipRunner: async () => ({ code: 0, stdout: '', stderr: '' })
      });
      const settingsRacePromise = unpackerSettingsRace.unpackItem({
        mode: 'manual',
        archivePath: archive1,
        source: 'ecytt',
        creatorId,
        entryId: null
      });
      await sleep2Entered;
      unpacker.saveSettings({ unpackInboxRoot: inboxAlt, fileStableSeconds: 1 });
      releaseSleep2();
      await expect(settingsRacePromise).rejects.toMatchObject({
        status: 409,
        code: 'UNPACK_STORAGE_CONFIG_CHANGED'
      });
      expect(
        (env.db.prepare('SELECT COUNT(*) AS cnt FROM upstream_unpack_jobs').get() as { cnt: number }).cnt
      ).toBe(0);

      // 4) Subsequent unpack on the SAME SafeArchiveUnpacker instance with updated inboxAlt succeeds and publishes to waitU!
      gateActive = false;
      const archive2 = path.join(inboxAlt, '002.7z');
      await fs.writeFile(archive2, valid7zHeader);
      const job = await unpacker.unpackItem({
        mode: 'manual',
        archivePath: archive2,
        source: 'ecytt',
        creatorId,
        entryId: null
      });
      expect(job.status).toBe('unpacked');
      expect(fsSync.existsSync(path.join(waitU, 'SynthUnpackRebind', 'NO.001 Synth PostRebind', '001.jpg'))).toBe(true);
    }, 15_000);
  });
});
