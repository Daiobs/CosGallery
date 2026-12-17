import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  acquisitionHeldSql,
  legacyLocalCoverageSql,
  sourceNeedsAcquisitionSql
} from '../src/services/archive-local-fulfillment-service.js';

let tinyJpegA!: Buffer;
let tinyJpegB!: Buffer;
let tinyJpegC!: Buffer;

async function writeJpeg(
  volumeRoot: string,
  relativePath: string,
  bytes: Buffer,
  mtimeDate?: Date
): Promise<string> {
  const absolutePath = path.join(volumeRoot, ...relativePath.split('/'));
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, bytes);
  if (mtimeDate) {
    await fs.utimes(absolutePath, mtimeDate, mtimeDate);
  }
  return absolutePath;
}

describe.sequential(
  '§9 Row 2: scanAllAndRefreshCatalog -> catalog reconciliation -> download planning (§5.3 rebind protection + §4.5 empty/attachment/trashed guard + genuine missing work)',
  () => {
    let tempRoot = '';
    let root = '';
    const closers: Array<() => Promise<void> | void> = [];

    beforeAll(async () => {
      tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-xwf-row2-'));
      tinyJpegA = await sharp({
        create: { width: 32, height: 32, channels: 3, background: { r: 205, g: 85, b: 105 } }
      })
        .jpeg({ quality: 82 })
        .toBuffer();
      tinyJpegB = await sharp({
        create: { width: 48, height: 36, channels: 3, background: { r: 65, g: 145, b: 215 } }
      })
        .jpeg({ quality: 86 })
        .toBuffer();
      tinyJpegC = await sharp({
        create: { width: 64, height: 48, channels: 3, background: { r: 95, g: 185, b: 115 } }
      })
        .jpeg({ quality: 90 })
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
        await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
      }
    });

    async function initTwoVolumeScanEnv() {
      const dirs = {
        DATA_ROOT: path.join(root, 'data'),
        GALLERY_ROOT: path.join(root, 'vol-1'),
        VOL2_ROOT: path.join(root, 'vol-2'),
        DB_DIR: path.join(root, 'db'),
        THUMBNAILS_DIR: path.join(root, 'thumbnails'),
        PREVIEWS_DIR: path.join(root, 'previews'),
        BACKUP_ROOT: path.join(root, 'backups'),
        INBOX_ROOT: path.join(root, 'inbox')
      };
      for (const dir of Object.values(dirs)) {
        await fs.mkdir(dir, { recursive: true });
      }

      for (const [key, value] of Object.entries({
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
        SCAN_MEDIA_ERROR_MODE: 'skip'
      })) {
        vi.stubEnv(key, value);
      }

      const { initializePersistentDatabase } = await import('../src/db/init-database.js');
      initializePersistentDatabase();
      const { storageService } = await import('../src/services/storage-service.js');
      const { databaseManager } = await import('../src/db/database.js');
      const repositories = await import('../src/db/repositories.js');
      const { scannerService } = await import('../src/services/scanner-service.js');
      const { watcherService } = await import('../src/services/watcher-service.js');
      const { ArchiveCatalogService } = await import('../src/services/archive-catalog-service.js');
      const { ArchiveDownloadTaskService } = await import('../src/services/archive-download-task-service.js');
      const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
      const { MediaTrashService } = await import('../src/services/media-trash-service.js');
      const { ResourceCatalogBuilder } = await import('../src/services/resource-catalog-builder.js');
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
        conn,
        repositories,
        scannerService,
        ArchiveCatalogService,
        ArchiveDownloadTaskService,
        ManagedCreatorService,
        MediaTrashService,
        ResourceCatalogBuilder
      };
    }

    it('protects Vol 1->Vol 2 moved creator, guards empty/attachment-only/last-media-trashed dirs without auto-fulfillment or blind redownload, AND plans genuinely missing work cleanly in one scanAllAndRefreshCatalog pass', async () => {
      const env = await initTwoVolumeScanEnv();
      const catalog = new env.ArchiveCatalogService(env.conn);
      const tasks = new env.ArchiveDownloadTaskService(env.conn);
      const managed = new env.ManagedCreatorService(env.conn, env.dirs.GALLERY_ROOT);

      // 1. Seed baseline Vol 1 + Vol 2 media (5 stable anchor creators on Vol 1 keep R1-R4 healthy)
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorMoved/CreatorMoved NO.001 MoveAlpha/01.jpg', tinyJpegA);
      await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorMoved/CreatorMoved NO.002 MoveBeta/01.jpg', tinyJpegB);
      await writeJpeg(
        env.dirs.GALLERY_ROOT,
        'CreatorMixed/CreatorMixed NO.003 TrashedLastWithFailed/01.jpg',
        tinyJpegC
      );
      await writeJpeg(
        env.dirs.GALLERY_ROOT,
        'CreatorMixed/CreatorMixed NO.006 TrashedLastNoTask/01.jpg',
        tinyJpegC
      );
      for (let i = 1; i <= 5; i += 1) {
        await writeJpeg(env.dirs.GALLERY_ROOT, `CreatorStay${i}/NO.001 StaySet${i}/01.jpg`, tinyJpegA);
      }
      await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorVol2Keep/NO.001 Vol2Set/01.jpg', tinyJpegB);

      const creatorMoved = managed.create({ name: 'CreatorMoved', rating: 'R15', preference: 'liked' });
      const creatorMixed = managed.create({ name: 'CreatorMixed', rating: 'R15', preference: 'liked' });
      managed.create({ name: 'CreatorVol2Keep', rating: 'R15', preference: 'liked' });

      // Import CreatorMoved source catalog WITH a live, usable Baidu delivery (status = 'saved').
      // If Vol 1->Vol 2 move mistakenly deactivated Vol 1 LocalWorks, planMissing WOULD plan redownloads for CreatorMoved!
      catalog.importCostuanRecord({
        creatorName: 'CreatorMoved',
        costuan: {
          postId: 'col-row2-moved',
          title: 'CreatorMoved COSPLAY写真合集[2套][持续更新]',
          works: [
            { order: 1, sourceOrder: 'NO.001', label: 'MoveAlpha' },
            { order: 2, sourceOrder: 'NO.002', label: 'MoveBeta' }
          ]
        },
        baidu: {
          sourceFolderName: 'CreatorMoved',
          destinationPath: '我的网盘/cos图集',
          status: 'saved'
        }
      });

      // Baseline initial scan via real web entrypoint
      const initial = await env.scannerService.scanAllAndRefreshCatalog('initial', {
        repairUnchangedDerivatives: false,
        catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
      });
      expect(initial.lastScan?.status).toBe('completed');
      expect(initial.discoveryTrusted).toBe(true);
      expect(initial.catalogError).toBeNull();

      // Bind post_id and primary_local_work_id on CreatorMoved's Vol 1 replicas
      const lcfMoved = env.conn
        .prepare(
          "SELECT id, volume_id, creator_id, gallery_folder_id, is_active, match_status FROM archive_catalog_local_creator_folders WHERE volume_id = 1 AND relative_path = 'CreatorMoved' AND is_active = 1"
        )
        .get() as {
          id: number;
          volume_id: number;
          creator_id: number;
          gallery_folder_id: number;
          is_active: number;
          match_status: string;
        };
      expect(lcfMoved).toBeDefined();
      expect(lcfMoved.creator_id).toBe(creatorMoved.id);

      const movedPost1 = env.repositories.postRepository.findBySourcePath(
        'CreatorMoved/CreatorMoved NO.001 MoveAlpha'
      )!;
      const movedPost2 = env.repositories.postRepository.findBySourcePath(
        'CreatorMoved/CreatorMoved NO.002 MoveBeta'
      )!;
      expect(movedPost1).toBeDefined();
      expect(movedPost2).toBeDefined();

      env.conn
        .prepare(
          "UPDATE archive_catalog_local_works SET post_id = ? WHERE local_creator_folder_id = ? AND relative_path = 'CreatorMoved NO.001 MoveAlpha'"
        )
        .run(movedPost1.id, lcfMoved.id);
      env.conn
        .prepare(
          "UPDATE archive_catalog_local_works SET post_id = ? WHERE local_creator_folder_id = ? AND relative_path = 'CreatorMoved NO.002 MoveBeta'"
        )
        .run(movedPost2.id, lcfMoved.id);

      const movedLocalWorksBefore = env.conn
        .prepare(
          'SELECT id, work_id, post_id, relative_path, is_active, match_status FROM archive_catalog_local_works WHERE local_creator_folder_id = ? ORDER BY relative_path'
        )
        .all(lcfMoved.id) as Array<{
          id: number;
          work_id: number;
          post_id: number;
          relative_path: string;
          is_active: number;
          match_status: string;
        }>;
      expect(movedLocalWorksBefore).toHaveLength(2);
      expect(movedLocalWorksBefore.every((row) => row.is_active === 1 && row.match_status === 'matched')).toBe(true);
      for (const row of movedLocalWorksBefore) {
        env.conn.prepare('UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?').run(row.id, row.work_id);
      }

      const builder = new env.ResourceCatalogBuilder(env.conn);
      const movedResourceBefore = builder.generate(creatorMoved.id).page.items.map((item) => ({
        workId: item.workId,
        localState: item.localState,
        primaryLocalWorkId: item.primaryLocalWorkId,
        copyCount: item.copyCount
      }));
      expect(env.repositories.canonicalCreatorGalleryRepository.countVisibleWorks(creatorMoved.id)).toBe(2);
      expect(tasks.list({ creatorId: creatorMoved.id, limit: 20 }).total).toBe(0);

      // 2. Prepare combined §4.5 + §5.3 + genuine missing work state BEFORE the unified scanAllAndRefreshCatalog call:
      // 2a. Import CreatorMixed's 7 Costuan source works with live 'saved' Baidu delivery:
      //     NO.001 = empty dir + pending task
      //     NO.002 = attachment-only dir (.txt/.nfo) + claimed task
      //     NO.003 = last-media-trashed dir (via real MediaTrashService.trash) + failed task
      //     NO.004 = empty dir + NO task (proves NO blind redownload)
      //     NO.005 = attachment-only dir + NO task (proves NO blind redownload)
      //     NO.006 = last-media-trashed dir + NO task (proves NO blind redownload)
      //     NO.007 = genuinely missing dir + NO task (proves genuine planning succeeds cleanly!)
      catalog.importCostuanRecord({
        creatorName: 'CreatorMixed',
        costuan: {
          postId: 'col-row2-mixed',
          title: 'CreatorMixed COSPLAY写真合集[7套][持续更新]',
          works: [
            { order: 1, sourceOrder: 'NO.001', label: 'EmptyWithPending' },
            { order: 2, sourceOrder: 'NO.002', label: 'AttachWithClaimed' },
            { order: 3, sourceOrder: 'NO.003', label: 'TrashedLastWithFailed' },
            { order: 4, sourceOrder: 'NO.004', label: 'EmptyNoTask' },
            { order: 5, sourceOrder: 'NO.005', label: 'AttachNoTask' },
            { order: 6, sourceOrder: 'NO.006', label: 'TrashedLastNoTask' },
            { order: 7, sourceOrder: 'NO.007', label: 'TrulyMissing' }
          ]
        },
        baidu: {
          sourceFolderName: 'CreatorMixed',
          destinationPath: '我的网盘/cos图集',
          status: 'saved'
        }
      });

      const mixedSources = env.conn
        .prepare(
          `SELECT s.id, s.work_id, s.source_order, s.source_title
           FROM archive_catalog_source_works s
           JOIN archive_catalog_collections c ON c.id = s.collection_id
           WHERE c.creator_id = ?
           ORDER BY s.source_order ASC`
        )
        .all(creatorMixed.id) as Array<{ id: number; work_id: number; source_order: number; source_title: string }>;
      expect(mixedSources).toHaveLength(7);
      const [
        sEmptyPending,
        sAttachClaimed,
        sTrashedFailed,
        sEmptyNoTask,
        sAttachNoTask,
        sTrashedNoTask,
        sTrulyMissing
      ] = mixedSources as [
        (typeof mixedSources)[number],
        (typeof mixedSources)[number],
        (typeof mixedSources)[number],
        (typeof mixedSources)[number],
        (typeof mixedSources)[number],
        (typeof mixedSources)[number],
        (typeof mixedSources)[number]
      ];

      // 2b. Create empty & attachment-only directories on Vol 1
      const emptyDir1 = path.join(env.dirs.GALLERY_ROOT, 'CreatorMixed', 'CreatorMixed NO.001 EmptyWithPending');
      const attachDir2 = path.join(env.dirs.GALLERY_ROOT, 'CreatorMixed', 'CreatorMixed NO.002 AttachWithClaimed');
      const emptyDir4 = path.join(env.dirs.GALLERY_ROOT, 'CreatorMixed', 'CreatorMixed NO.004 EmptyNoTask');
      const attachDir5 = path.join(env.dirs.GALLERY_ROOT, 'CreatorMixed', 'CreatorMixed NO.005 AttachNoTask');
      await fs.mkdir(emptyDir1, { recursive: true });
      await fs.mkdir(attachDir2, { recursive: true });
      await fs.writeFile(path.join(attachDir2, 'readme.txt'), 'promo text only', 'utf8');
      await fs.writeFile(path.join(attachDir2, 'info.nfo'), 'metadata attachment only', 'utf8');
      await fs.mkdir(emptyDir4, { recursive: true });
      await fs.mkdir(attachDir5, { recursive: true });
      await fs.writeFile(path.join(attachDir5, 'notes.txt'), 'attachment-only no-task dir', 'utf8');

      // 2c. Trash the ONLY media in NO.003 and NO.006 via the real MediaTrashService
      const mediaTrash = new env.MediaTrashService(
        env.conn,
        env.dirs.GALLERY_ROOT,
        env.dirs.THUMBNAILS_DIR
      );
      for (const workDir of ['CreatorMixed NO.003 TrashedLastWithFailed', 'CreatorMixed NO.006 TrashedLastNoTask']) {
        const trashedPost = env.repositories.postRepository.findBySourcePath(`CreatorMixed/${workDir}`)!;
        const trashedImage = env.repositories.imageRepository.getByRelativePath(`CreatorMixed/${workDir}/01.jpg`)!;
        expect(trashedPost).toBeDefined();
        expect(trashedImage).toBeDefined();
        const trashRes = await mediaTrash.trash(trashedPost.id, trashedImage.id, true);
        expect(trashRes).toMatchObject({ ok: true, remainingMediaCount: 0, postTrashed: true });
      }

      // 2d. Seed pre-existing pending / claimed / failed download tasks for NO.001 / NO.002 / NO.003
      const insertTask = (
        sourceWorkId: number,
        order: number,
        status: 'pending' | 'claimed' | 'failed',
        extra: { claimedBy?: string | null; claimedAt?: string | null; lastError?: string | null } = {}
      ): number =>
        Number(
          env.conn
            .prepare(
              `INSERT INTO archive_catalog_download_tasks (
                 source_work_id, provider, target_root, target_relative_directory, target_filename,
                 status, claimed_by, claimed_at, last_error, created_at, updated_at
               ) VALUES (?, 'baidu', ?, 'CreatorMixed', ?, ?, ?, ?, ?, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`
            )
            .run(
              sourceWorkId,
              env.dirs.INBOX_ROOT,
              `${String(order).padStart(3, '0')}.7z`,
              status,
              extra.claimedBy ?? null,
              extra.claimedAt ?? null,
              extra.lastError ?? null
            ).lastInsertRowid
        );

      const pendingTaskId = insertTask(sEmptyPending.id, 1, 'pending');
      const claimedTaskId = insertTask(sAttachClaimed.id, 2, 'claimed', {
        claimedBy: 'worker-row2-live',
        claimedAt: '2026-10-01T01:00:00.000Z'
      });
      const failedTaskId = insertTask(sTrashedFailed.id, 3, 'failed', {
        lastError: 'baidu 504 gateway timeout'
      });

      // 2e. Manually move CreatorMoved from Vol 1 -> Vol 2 BEFORE running explicit volume rebind!
      await fs.rename(
        path.join(env.dirs.GALLERY_ROOT, 'CreatorMoved'),
        path.join(env.dirs.VOL2_ROOT, 'CreatorMoved')
      );

      const evalFlags = (sourceWorkId: number) =>
        env.conn
          .prepare(
            `SELECT
               ${legacyLocalCoverageSql('s')} AS legacy_covered,
               ${sourceNeedsAcquisitionSql('s')} AS needs_acquisition,
               ${acquisitionHeldSql('s')} AS acquisition_held
             FROM archive_catalog_source_works s
             WHERE s.id = ?`
          )
          .get(sourceWorkId) as { legacy_covered: number; needs_acquisition: number; acquisition_held: number };

      const assertCombinedInvariants = (expectedMissingTaskStatus: 'pending' | 'claimed') => {
        // --- §5.3 invariants for CreatorMoved ---
        expect(
          env.conn
            .prepare(
              'SELECT id, volume_id, creator_id, gallery_folder_id, is_active, match_status FROM archive_catalog_local_creator_folders WHERE id = ?'
            )
            .get(lcfMoved.id)
        ).toEqual(lcfMoved);

        expect(
          env.conn
            .prepare(
              'SELECT id, work_id, post_id, relative_path, is_active, match_status FROM archive_catalog_local_works WHERE local_creator_folder_id = ? ORDER BY relative_path'
            )
            .all(lcfMoved.id)
        ).toEqual(movedLocalWorksBefore);

        expect(
          env.conn
            .prepare("SELECT COUNT(*) AS cnt FROM folders WHERE volume_id = 2 AND LOWER(folder_path) LIKE 'creatormoved%'")
            .get()
        ).toEqual({ cnt: 0 });
        expect(
          env.conn
            .prepare(
              "SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = 2 AND LOWER(relative_path) = 'creatormoved'"
            )
            .get()
        ).toEqual({ cnt: 0 });

        expect(
          builder.generate(creatorMoved.id).page.items.map((item) => ({
            workId: item.workId,
            localState: item.localState,
            primaryLocalWorkId: item.primaryLocalWorkId,
            copyCount: item.copyCount
          }))
        ).toEqual(movedResourceBefore);
        expect(env.repositories.canonicalCreatorGalleryRepository.countVisibleWorks(creatorMoved.id)).toBe(2);
        // Zero redownload tasks planned for CreatorMoved despite live 'saved' Baidu delivery!
        expect(tasks.list({ creatorId: creatorMoved.id, limit: 20 }).total).toBe(0);

        // --- §4.5 invariants for CreatorMixed NO.001..NO.006 ---
        expect(evalFlags(sEmptyPending.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
        expect(evalFlags(sAttachClaimed.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
        expect(evalFlags(sTrashedFailed.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
        expect(evalFlags(sEmptyNoTask.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
        expect(evalFlags(sAttachNoTask.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
        expect(evalFlags(sTrashedNoTask.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });

        expect(tasks.get(pendingTaskId)).toMatchObject({
          status: 'pending',
          acquisitionState: 'review_required'
        });
        expect(tasks.get(claimedTaskId)).toMatchObject({
          status: 'claimed',
          claimedBy: 'worker-row2-live',
          claimedAt: '2026-10-01T01:00:00.000Z',
          acquisitionState: 'review_required'
        });
        expect(tasks.get(failedTaskId)).toMatchObject({
          status: 'failed',
          lastError: 'baidu 504 gateway timeout',
          acquisitionState: 'review_required'
        });
        // NO blind redownload created for empty (NO.004), attachment-only (NO.005), or last-media-trashed (NO.006) dirs!
        for (const noTaskSource of [sEmptyNoTask, sAttachNoTask, sTrashedNoTask]) {
          expect(
            env.conn
              .prepare('SELECT id FROM archive_catalog_download_tasks WHERE source_work_id = ?')
              .get(noTaskSource.id)
          ).toBeUndefined();
        }

        // --- Genuinely missing work NO.007 IS planned cleanly ---
        expect(evalFlags(sTrulyMissing.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 0 });
        const missingTaskRow = env.conn
          .prepare('SELECT id, status, target_filename FROM archive_catalog_download_tasks WHERE source_work_id = ?')
          .get(sTrulyMissing.id) as { id: number; status: string; target_filename: string } | undefined;
        expect(missingTaskRow).toBeDefined();
        expect(missingTaskRow!.status).toBe(expectedMissingTaskStatus);
        expect(missingTaskRow!.target_filename).toBe('007.7z');
        expect(tasks.get(missingTaskRow!.id)).toMatchObject({
          status: expectedMissingTaskStatus,
          acquisitionState: 'required'
        });
        expect(tasks.list({ creatorId: creatorMixed.id, limit: 20 }).total).toBe(4);
      };

      // 3. Run Vol 1-scoped real web entrypoint `scanAllAndRefreshCatalog({ volumeId: 1 })`
      const vol1Scan = await env.scannerService.scanAllAndRefreshCatalog('manual', {
        volumeId: 1,
        repairUnchangedDerivatives: false,
        catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
      });
      expect(vol1Scan.lastScan?.status).toBe('completed');
      expect(vol1Scan.discoveryTrusted).toBe(true);
      expect(vol1Scan.catalogError).toBeNull();
      expect(vol1Scan.safetyGuard).toBeNull();
      expect(
        vol1Scan.lastScan?.rebindCandidates?.some(
          (entry) =>
            entry.kind === 'REBIND_CANDIDATE_CONFIRMED_ABSENT'
            && entry.ownerVolumeId === 1
            && entry.targetVolumeIds.includes(2)
        )
      ).toBe(true);
      // Phase 2A: scanAllAndRefreshCatalog reconciles local catalog without auto-generating legacy Costuan download tasks;
      // explicitly invoke tasks.planMissing to verify §5.3 + §4.5 guard invariants still hold.
      expect('plan' in (vol1Scan.archiveCatalog ?? {})).toBe(false);
      const vol1Plan = tasks.planMissing({ targetRoot: env.dirs.INBOX_ROOT });
      expect(vol1Plan).toMatchObject({
        created: 1,
        reconciledLocal: 0,
        removedOutOfScope: 0
      });

      assertCombinedInvariants('pending');

      // 4. Run full multi-volume `scanAllAndRefreshCatalog()` (scans BOTH Vol 1 & Vol 2) -> strictly idempotent
      const fullScan = await env.scannerService.scanAllAndRefreshCatalog('manual', {
        repairUnchangedDerivatives: false,
        catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
      });
      expect(fullScan.lastScan?.status).toBe('completed');
      expect(fullScan.discoveryTrusted).toBe(true);
      expect(fullScan.catalogError).toBeNull();
      expect(fullScan.safetyGuard).toBeNull();
      expect('plan' in (fullScan.archiveCatalog ?? {})).toBe(false);
      expect(tasks.planMissing({ targetRoot: env.dirs.INBOX_ROOT })).toMatchObject({
        created: 0,
        reconciledLocal: 0,
        removedOutOfScope: 0
      });
      assertCombinedInvariants('pending');

      // 5. Claiming tasks ONLY claims genuinely missing NO.005, NEVER claims held NO.001!
      const claimed = tasks.claim({ workerId: 'worker-row2-claimer', limit: 10 });
      expect(claimed.map((t) => t.sourceWorkId)).toEqual([sTrulyMissing.id]);
      expect(() => tasks.claim({ workerId: 'worker-row2-claimer', seedTaskId: pendingTaskId })).toThrow(/复核/);
      assertCombinedInvariants('claimed');

      // 6. Positive recovery: add real JPEG into NO.001 EmptyWithPending -> next scanAllAndRefreshCatalog
      //    indexes it; explicit planMissing fulfills ONLY NO.001 to 'ingested', while keeping NO.002/NO.003/NO.004 & CreatorMoved protected!
      await writeJpeg(
        env.dirs.GALLERY_ROOT,
        'CreatorMixed/CreatorMixed NO.001 EmptyWithPending/01.jpg',
        tinyJpegA
      );
      const recoveryScan = await env.scannerService.scanAllAndRefreshCatalog('manual', {
        repairUnchangedDerivatives: false,
        catalogOptions: { defaultInboxRoot: env.dirs.INBOX_ROOT }
      });
      expect(recoveryScan.lastScan?.status).toBe('completed');
      expect(recoveryScan.catalogError).toBeNull();
      expect('plan' in (recoveryScan.archiveCatalog ?? {})).toBe(false);
      expect(tasks.planMissing({ targetRoot: env.dirs.INBOX_ROOT })).toMatchObject({
        created: 0,
        reconciledLocal: 1,
        removedOutOfScope: 0
      });

      expect(tasks.get(pendingTaskId)?.status).toBe('ingested');
      expect(evalFlags(sEmptyPending.id)).toEqual({ legacy_covered: 1, needs_acquisition: 0, acquisition_held: 0 });
      // Other guarded items & moved creator remain strictly intact!
      expect(tasks.get(claimedTaskId)).toMatchObject({
        status: 'claimed',
        claimedBy: 'worker-row2-live',
        acquisitionState: 'review_required'
      });
      expect(tasks.get(failedTaskId)).toMatchObject({
        status: 'failed',
        lastError: 'baidu 504 gateway timeout',
        acquisitionState: 'review_required'
      });
      expect(
        env.conn
          .prepare('SELECT id FROM archive_catalog_download_tasks WHERE source_work_id = ?')
          .get(sEmptyNoTask.id)
      ).toBeUndefined();
      expect(
        env.conn
          .prepare('SELECT is_active FROM archive_catalog_local_creator_folders WHERE id = ?')
          .get(lcfMoved.id)
      ).toEqual({ is_active: 1 });
      expect(tasks.list({ creatorId: creatorMoved.id, limit: 20 }).total).toBe(0);
    }, 60_000);
  }
);
