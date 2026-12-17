import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { sanitizeHostPathsInMessage } from '../src/utils/path-sanitization.js';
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

describe.sequential('Wave 6 PR #6B third review: R3-01..R3-04 targeted counter-examples & regressions', () => {
  let tempRoot = '';
  let root = '';
  const closers: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-mv-6b-r3-'));
    tinyJpegA = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 165, g: 90, b: 140 } }
    })
      .jpeg({ quality: 80 })
      .toBuffer();
    tinyJpegB = await sharp({
      create: { width: 48, height: 32, channels: 3, background: { r: 80, g: 145, b: 205 } }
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
      VOL2_ROOT: path.join(root, 'vol-2-synthetic-vault'),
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
    const { scannerService } = await import('../src/services/scanner-service.js');
    const { watcherService } = await import('../src/services/watcher-service.js');
    const { permanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
    const { ArchiveCatalogService } = await import('../src/services/archive-catalog-service.js');
    const { ArchiveCatalogPipelineService } = await import('../src/services/archive-catalog-pipeline-service.js');
    const { ArchiveBridgeService } = await import('../src/services/archive-bridge-service.js');
    const { ArchiveMetadataTaskService } = await import('../src/services/archive-metadata-task-service.js');
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const { VolumeAvailabilityError } = await import('../src/services/volume-resolver.js');
    const { createApp } = await import('../src/app.js');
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
      vol2Uuid,
      appConfig,
      storageService,
      databaseManager,
      conn,
      scannerService,
      watcherService,
      permanentDeletionService,
      ArchiveCatalogService,
      ArchiveCatalogPipelineService,
      ArchiveBridgeService,
      ArchiveMetadataTaskService,
      ManagedCreatorService,
      VolumeAvailabilityError,
      createApp
    };
  }

  function seedCreatorWithAcceptedSource(
    env: Awaited<ReturnType<typeof initTwoVolumeEnv>>,
    options: { name: string; postId: string; works: Array<{ order: number; sourceOrder: string; label: string; fileName: string }> }
  ): { creatorId: number; taskId: number } {
    const creator = new env.ManagedCreatorService(env.conn).create({ name: options.name, rating: 'R15' });
    const metaService = new env.ArchiveMetadataTaskService(env.conn);
    const planned = metaService.planSelected({
      creatorIds: [creator.id],
      requestId: `round-${options.postId}`
    });
    const taskId = planned.taskIds[0]!;
    const checkRoundId = planned.items[0]!.task!.checkRoundId!;
    metaService.claim({
      workerId: 'worker-r3',
      taskIds: [taskId],
      rounds: [{ taskId, checkRoundId }]
    });
    metaService.complete({
      id: taskId,
      workerId: 'worker-r3',
      canonicalCreatorId: creator.id,
      expectedAttempt: 1,
      receiptId: `receipt-${options.postId}`,
      record: {
        creatorName: options.name,
        costuan: {
          postId: options.postId,
          title: `${options.name} COS写真图片包合集[${options.works.length}套][持续更新]`,
          works: options.works.map((work) => ({
            order: work.order,
            sourceOrder: work.sourceOrder,
            label: work.label
          })),
          directoryVerification: {
            complete: true,
            checkedAt: '2026-12-05T00:00:00Z',
            parsedWorkCount: options.works.length
          }
        },
        baidu: {
          status: 'saved',
          sourceFolderName: options.postId,
          destinationPath: '我的网盘/cos图集',
          verification: {
            method: 'saved',
            checkedAt: '2026-12-05T00:00:00Z',
            sourceDirectory: `我的网盘/cos图集/${options.postId}`,
            checkRoundId,
            files: options.works.map((work) => work.fileName)
          }
        }
      }
    });
    return { creatorId: creator.id, taskId };
  }

  it('R3-01a: disabled mounted volume (is_enabled=0) is blocked by central catalog admission gate without over-blocking online Vol A', async () => {
    const env = await initTwoVolumeEnv();

    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorOnA/NO.001 Alpha/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorOnB/NO.001 Beta/01.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const { creatorId: creatorAId } = seedCreatorWithAcceptedSource(env, {
      name: 'CreatorOnA',
      postId: 'r301-a',
      works: [
        { order: 1, sourceOrder: 'NO.001', label: 'Alpha', fileName: '001.7z' },
        { order: 2, sourceOrder: 'NO.002', label: 'Missing Alpha', fileName: '002.7z' }
      ]
    });
    const { creatorId: creatorBId } = seedCreatorWithAcceptedSource(env, {
      name: 'CreatorOnB',
      postId: 'r301-b',
      works: [
        { order: 1, sourceOrder: 'NO.001', label: 'Beta', fileName: '001.7z' },
        { order: 2, sourceOrder: 'NO.002', label: 'Missing Beta', fileName: '002.7z' }
      ]
    });
    const { creatorId: creatorUnbridgedId } = seedCreatorWithAcceptedSource(env, {
      name: 'CreatorUnbridgedR301',
      postId: 'r301-u',
      works: [{ order: 1, sourceOrder: 'NO.001', label: 'Unbridged', fileName: '001.7z' }]
    });

    const catalogService = new env.ArchiveCatalogService(env.conn);
    await catalogService.reconcileLocalRoot(env.dirs.GALLERY_ROOT, undefined, { volumeId: 1 });
    await catalogService.reconcileLocalRoot(env.dirs.VOL2_ROOT, undefined, { volumeId: 2 });

    // Disable Volume B while keeping its physical directory mounted and valid on disk!
    env.conn.prepare('UPDATE storage_volumes SET is_enabled = 0 WHERE id = 2').run();
    env.storageService.refreshAvailability();

    // Mutate disk under mounted-but-disabled Volume B so any accidental reconcile would visibly alter DB rows.
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorOnB/NO.003 Unscanned On Disabled/01.jpg', tinyJpegB);

    const snapshotVolBLedger = () => ({
      folders: env.conn
        .prepare('SELECT * FROM archive_catalog_local_creator_folders WHERE volume_id = 2 ORDER BY id ASC')
        .all(),
      works: env.conn
        .prepare(
          `SELECT lw.* FROM archive_catalog_local_works lw
           JOIN archive_catalog_local_creator_folders lf ON lf.id = lw.local_creator_folder_id
           WHERE lf.volume_id = 2
           ORDER BY lw.id ASC`
        )
        .all(),
      downloadTasksForB: env.conn
        .prepare(
          `SELECT dt.* FROM archive_catalog_download_tasks dt
           JOIN archive_catalog_source_works sw ON sw.id = dt.source_work_id
           JOIN archive_catalog_works w ON w.id = sw.work_id
           WHERE w.creator_id = ?
           ORDER BY dt.id ASC`
        )
        .all(creatorBId)
    });
    const volBBefore = snapshotVolBLedger();

    const pipeline = new env.ArchiveCatalogPipelineService(env.conn);
    const defaultInboxRoot = path.join(root, 'inbox-r301');

    // 1. Metadata handoff for Creator B on disabled mounted Vol B MUST fail closed with VOLUME_DISABLED.
    await expect(
      pipeline.refreshAfterMetadataTasks({ creatorIds: [creatorBId], defaultInboxRoot })
    ).rejects.toMatchObject({ name: 'VolumeAvailabilityError', code: 'VOLUME_DISABLED', status: 409, volumeId: 2 });

    // 2. Direct central gate checks on ArchiveCatalogService MUST also reject disabled Vol B.
    await expect(
      catalogService.reconcileLocalRoot(env.dirs.VOL2_ROOT, undefined, { volumeId: 2 })
    ).rejects.toMatchObject({ name: 'VolumeAvailabilityError', code: 'VOLUME_DISABLED', status: 409, volumeId: 2 });
    await expect(
      catalogService.reconcileLocalCreators({
        rootPath: env.dirs.VOL2_ROOT,
        volumeId: 2,
        creators: [{ creatorId: creatorBId, folderName: 'CreatorOnB' }]
      })
    ).rejects.toMatchObject({ name: 'VolumeAvailabilityError', code: 'VOLUME_DISABLED', status: 409, volumeId: 2 });

    // 3. Unbridged creator MUST fail closed when a registered volume is disabled (cannot assume zero works).
    await expect(
      pipeline.refreshAfterMetadataTasks({ creatorIds: [creatorUnbridgedId], defaultInboxRoot })
    ).rejects.toMatchObject({ name: 'VolumeAvailabilityError', code: 'VOLUME_DISABLED', status: 409, volumeId: 2 });

    // Vol B ledger & download tasks remain 100% byte-for-byte identical.
    expect(snapshotVolBLedger()).toEqual(volBBefore);

    // 4. Control: Bridged Creator A on online enabled Vol A MUST succeed without being over-blocked by disabled Vol B!
    const handoffA = await pipeline.refreshAfterMetadataTasks({ creatorIds: [creatorAId], defaultInboxRoot });
    expect(handoffA.creatorIds).toEqual([creatorAId]);
    expect(handoffA.local?.matchedCreatorFolders).toBe(1);
    expect(handoffA.plan.created).toBe(1);

    // Vol B ledger STILL 100% untouched after Vol A handoff!
    expect(snapshotVolBLedger()).toEqual(volBBefore);
  });

  it('R3-01b: retired HTTP POST /api/archive-bridge/metadata-tasks/finalize-selected returns 404 and pipeline rejects disabled Vol B with VOLUME_DISABLED and zero DB mutation', async () => {
    const env = await initTwoVolumeEnv();

    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorHttpA/NO.001 A/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorHttpB/NO.001 B/01.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const { creatorId: creatorBId, taskId } = seedCreatorWithAcceptedSource(env, {
      name: 'CreatorHttpB',
      postId: 'r301-http-b',
      works: [
        { order: 1, sourceOrder: 'NO.001', label: 'B', fileName: '001.7z' },
        { order: 2, sourceOrder: 'NO.002', label: 'Missing B', fileName: '002.7z' }
      ]
    });
    const catalogService = new env.ArchiveCatalogService(env.conn);
    await catalogService.reconcileLocalRoot(env.dirs.VOL2_ROOT, undefined, { volumeId: 2 });
    const metaService = new env.ArchiveMetadataTaskService(env.conn);

    // Disable mounted Volume B before refresh / retired finalize-selected arrives.
    env.conn.prepare('UPDATE storage_volumes SET is_enabled = 0 WHERE id = 2').run();
    env.storageService.refreshAvailability();

    const beforeFolders = env.conn
      .prepare('SELECT * FROM archive_catalog_local_creator_folders WHERE volume_id = 2 ORDER BY id ASC')
      .all();
    const beforeWorks = env.conn.prepare('SELECT * FROM archive_catalog_local_works ORDER BY id ASC').all();
    const beforeDownloads = env.conn.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id ASC').all();

    const app = env.createApp();
    const bridgeToken = new env.ArchiveBridgeService().rotateToken();
    const res = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/metadata-tasks/finalize-selected',
      { 'x-cosgallery-bridge-token': bridgeToken },
      {
        workerId: 'worker-r3',
        creatorIds: [creatorBId],
        taskIds: [taskId],
        attempts: [{ taskId, expectedAttempt: 1 }]
      }
    );

    expect(res.status, JSON.stringify(res.body)).toBe(404);
    await expect(
      new env.ArchiveCatalogPipelineService(env.conn).refreshAfterGalleryScan({
        onlineVolumeIds: [2]
      })
    ).rejects.toMatchObject({ code: 'VOLUME_DISABLED', status: 409 });
    expect(
      env.conn.prepare('SELECT * FROM archive_catalog_local_creator_folders WHERE volume_id = 2 ORDER BY id ASC').all()
    ).toEqual(beforeFolders);
    expect(env.conn.prepare('SELECT * FROM archive_catalog_local_works ORDER BY id ASC').all()).toEqual(beforeWorks);
    expect(env.conn.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id ASC').all()).toEqual(
      beforeDownloads
    );
    // Completed source task remains intact for retry once Volume B is re-enabled.
    expect(metaService.get(taskId)?.status).toBe('completed');
  });

  it('R3-02: Phase-0 filesystem errors redact host absolute paths across HTTP scan responses, scan_runs DB columns, and warning files', async () => {
    // 1. Unit contract on shared path sanitizer (Windows, UNC, POSIX, quoted paths with spaces, non-path prose)
    const sampleWin = "EACCES: permission denied, scandir 'Z:\\Synthetic Vault\\Volume B'";
    const samplePosix = "EIO: i/o error, scandir '/mnt/synthetic vault/volume-b'";
    const sampleUnc = "EACCES: permission denied, scandir '\\\\nas-box\\private-share\\vol-b'";
    const sampleProse = 'Failed volume "Archive Disk B" (EACCES) see https://example.test/docs and R5 guard';

    const cleanWin = sanitizeHostPathsInMessage(sampleWin);
    expect(cleanWin).not.toContain('Z:\\');
    expect(cleanWin).not.toContain('Synthetic Vault');
    expect(cleanWin).toContain('<host-path>');

    const cleanPosix = sanitizeHostPathsInMessage(samplePosix);
    expect(cleanPosix).not.toContain('/mnt/');
    expect(cleanPosix).not.toContain('synthetic vault');
    expect(cleanPosix).toContain('<host-path>');

    const cleanUnc = sanitizeHostPathsInMessage(sampleUnc);
    expect(cleanUnc).not.toContain('nas-box');
    expect(cleanUnc).not.toContain('private-share');
    expect(cleanUnc).toContain('<host-path>');

    expect(sanitizeHostPathsInMessage(sampleProse)).toBe(sampleProse);

    // 2. End-to-end HTTP POST /api/admin/rescan with injected Phase-0 EACCES containing synthetic absolute root path
    const env = await initTwoVolumeEnv();
    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorA/Work01/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorB/Work01/01.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const realReaddirSync = fsSync.readdirSync;
    const normalizedVol2Root = path.resolve(env.dirs.VOL2_ROOT).toLowerCase();
    const posixVol2Root = env.dirs.VOL2_ROOT.replaceAll('\\', '/');
    const spy = vi.spyOn(fsSync, 'readdirSync').mockImplementation(((targetPath: fsSync.PathLike, options?: unknown) => {
      const targetStr = String(targetPath);
      const inPhase0 = new Error().stack?.includes('detectCrossVolumeCreatorConflicts') ?? false;
      if (inPhase0 && path.resolve(targetStr).toLowerCase() === normalizedVol2Root) {
        const err = new Error(`EACCES: permission denied, scandir '${env.dirs.VOL2_ROOT}'`) as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return (realReaddirSync as (...args: unknown[]) => unknown)(targetPath, options);
    }) as typeof fsSync.readdirSync);

    try {
      const app = env.createApp();
      const res = await requestTestApp(
        app,
        'POST',
        '/api/admin/rescan',
        { 'x-foldergram-intent': '1' },
        {}
      );

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe('DISCOVERY_IO_ERROR');

      const serializedHttp = JSON.stringify(res.body);
      const latestRun = env.conn
        .prepare('SELECT error_text, warning_text, volume_summary_json FROM scan_runs ORDER BY id DESC LIMIT 1')
        .get() as { error_text: string | null; warning_text: string | null; volume_summary_json: string | null };

      // Collect any warning log files written under DATA_ROOT
      const dataFiles: string[] = [];
      const walkData = async (dir: string): Promise<void> => {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) await walkData(full);
          else if (/\.(log|txt|json)$/i.test(entry.name)) {
            dataFiles.push(await fs.readFile(full, 'utf8'));
          }
        }
      };
      await walkData(env.dirs.DATA_ROOT);

      const allSinks = [
        serializedHttp,
        latestRun.error_text ?? '',
        latestRun.warning_text ?? '',
        latestRun.volume_summary_json ?? '',
        ...dataFiles
      ].join('\n');

      // Zero leakage of raw native path, POSIX-slash path, or synthetic vault directory name!
      expect(allSinks).not.toContain(env.dirs.VOL2_ROOT);
      expect(allSinks).not.toContain(posixVol2Root);
      expect(allSinks).not.toContain('vol-2-synthetic-vault');
      // Actionable operational diagnostics remain intact.
      expect(allSinks).toContain('Archive Disk B');
      expect(allSinks).toContain('EACCES');
    } finally {
      spy.mockRestore();
    }
  });

  it('R3-03: conscious safety-first ruling — corrupt indeterminate journal on offline Vol B blocks destructive deletion on Vol A while allowing Vol A scan until resolved', async () => {
    const env = await initTwoVolumeEnv();

    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorA/Work01/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorB/Work01/01.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const vol1Post = env.conn
      .prepare(
        `SELECT p.id FROM posts p JOIN folders f ON f.id = p.folder_id
         WHERE f.volume_id = 1 AND p.is_deleted = 0 LIMIT 1`
      )
      .get() as { id: number };
    expect(vol1Post?.id).toBeGreaterThan(0);

    // Plant an unparseable/corrupt journal on Vol 2 so recovery records scopeKnown = false.
    const vol2JournalDir = path.join(env.dirs.VOL2_ROOT, '.foldergram-delete-quarantine', 'journals');
    await fs.mkdir(vol2JournalDir, { recursive: true });
    const corruptJournalPath = path.join(vol2JournalDir, 'corrupt-indeterminate-vol2.json');
    await fs.writeFile(corruptJournalPath, '{not-valid-json', 'utf8');

    await env.permanentDeletionService.recoverPendingDeletions();
    expect(env.permanentDeletionService.getRecoveryStatus().failedCount).toBe(1);
    expect(env.permanentDeletionService.getRecoveryStatus().failures[0]?.volumeId).toBe(2);

    // Unplug Vol 2 (offline_preserved) and re-run global recovery: indeterminate failure MUST persist.
    const vol2Offline = path.join(root, 'vol-2-offline-r303');
    await fs.rename(env.dirs.VOL2_ROOT, vol2Offline);
    env.storageService.refreshAvailability();

    await env.permanentDeletionService.recoverPendingDeletions();
    expect(env.permanentDeletionService.getRecoveryStatus().failedCount).toBe(1);
    expect(env.permanentDeletionService.getRecoveryStatus().failures[0]?.journalName).toBe(
      'corrupt-indeterminate-vol2.json'
    );

    // 1. Destructive permanent deletion on unrelated Vol 1 Post MUST fail closed globally (shared cache protection).
    await expect(env.permanentDeletionService.deletePost(vol1Post.id)).rejects.toThrow(
      /indeterminate targets \(corrupt-indeterminate-vol2\.json\)/
    );
    const vol1PostStillExists = env.conn
      .prepare('SELECT id, is_deleted FROM posts WHERE id = ?')
      .get(vol1Post.id) as { id: number; is_deleted: number } | undefined;
    expect(vol1PostStillExists).toEqual({ id: vol1Post.id, is_deleted: 0 });

    // 2. Non-destructive scan on online Vol 1 STILL succeeds while offline Vol 2 is skipped_offline_preserved.
    const scanWhileOffline = await env.scannerService.scanAll('manual');
    expect(scanWhileOffline?.status).toBe('completed');
    expect(scanWhileOffline?.volumeSummaries?.find((v) => v.volumeId === 1)?.status).toBe('completed');
    expect(scanWhileOffline?.volumeSummaries?.find((v) => v.volumeId === 2)?.status).toBe(
      'skipped_offline_preserved'
    );

    // 3. Reconnect Vol 2, clear the corrupt journal, recover -> failure clears and Vol 1 deletion immediately resumes!
    await fs.rename(vol2Offline, env.dirs.VOL2_ROOT);
    await fs.unlink(corruptJournalPath);
    env.storageService.refreshAvailability();

    await env.permanentDeletionService.recoverPendingDeletions();
    expect(env.permanentDeletionService.getRecoveryStatus().failedCount).toBe(0);

    const deleted = await env.permanentDeletionService.deletePost(vol1Post.id);
    expect(deleted?.id).toBe(vol1Post.id);
  });

  it('R3-04: transitional manual-admission or unbridged (gallery_folder_id IS NULL) rows do not skip offline Vol B during scoped metadata handoff', async () => {
    const env = await initTwoVolumeEnv();

    await writeJpeg(env.dirs.GALLERY_ROOT, 'CreatorVerified/NO.001 V/01.jpg', tinyJpegA);
    await writeJpeg(env.dirs.VOL2_ROOT, 'CreatorColdDisk/NO.001 C/01.jpg', tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const { creatorId: creatorVerifiedId } = seedCreatorWithAcceptedSource(env, {
      name: 'CreatorVerified',
      postId: 'r304-verified',
      works: [
        { order: 1, sourceOrder: 'NO.001', label: 'V', fileName: '001.7z' },
        { order: 2, sourceOrder: 'NO.002', label: 'Missing Verified', fileName: '002.7z' }
      ]
    });
    const { creatorId: creatorTransitionalId } = seedCreatorWithAcceptedSource(env, {
      name: 'CreatorTransitional',
      postId: 'r304-trans',
      works: [{ order: 1, sourceOrder: 'NO.001', label: 'Transitional Remote', fileName: '001.7z' }]
    });
    const { creatorId: creatorNullBridgeId } = seedCreatorWithAcceptedSource(env, {
      name: 'CreatorNullBridge',
      postId: 'r304-null',
      works: [{ order: 1, sourceOrder: 'NO.001', label: 'NullBridge Remote', fileName: '001.7z' }]
    });

    // Reconcile verified creator on Vol 1 (backfills non-null gallery_folder_id pointing to Vol 1 folders.id).
    const catalogService = new env.ArchiveCatalogService(env.conn);
    await catalogService.reconcileLocalRoot(env.dirs.GALLERY_ROOT, undefined, { volumeId: 1 });
    const verifiedRow = env.conn
      .prepare('SELECT gallery_folder_id FROM archive_catalog_local_creator_folders WHERE creator_id = ?')
      .get(creatorVerifiedId) as { gallery_folder_id: number | null };
    expect(verifiedRow.gallery_folder_id).not.toBeNull();

    // Seed Case 1: active transitional manual-admission row (gallery_folder_id IS NULL) on online Vol 1.
    const transDir = path.join(env.dirs.GALLERY_ROOT, 'CreatorTransitional');
    await fs.mkdir(transDir, { recursive: true });
    env.conn
      .prepare(
        `INSERT INTO archive_catalog_local_creator_folders
           (volume_id, creator_id, root_path, relative_path, absolute_path, folder_name, gallery_folder_id, match_status, match_method, is_active, scanned_at)
         VALUES (1, ?, ?, 'CreatorTransitional', ?, 'CreatorTransitional', NULL, 'matched', 'manual-admission', 1, CURRENT_TIMESTAMP)`
      )
      .run(creatorTransitionalId, env.dirs.GALLERY_ROOT, transDir);

    // Seed Case 2: active normalized-alias row without verified folders entity link (gallery_folder_id IS NULL).
    const nullBridgeDir = path.join(env.dirs.GALLERY_ROOT, 'CreatorNullBridge');
    await fs.mkdir(nullBridgeDir, { recursive: true });
    env.conn
      .prepare(
        `INSERT INTO archive_catalog_local_creator_folders
           (volume_id, creator_id, root_path, relative_path, absolute_path, folder_name, gallery_folder_id, match_status, match_method, is_active, scanned_at)
         VALUES (1, ?, ?, 'CreatorNullBridge', ?, 'CreatorNullBridge', NULL, 'matched', 'normalized-alias', 1, CURRENT_TIMESTAMP)`
      )
      .run(creatorNullBridgeId, env.dirs.GALLERY_ROOT, nullBridgeDir);

    // Unplug Vol 2 (offline_preserved)
    const vol2Offline = path.join(root, 'vol-2-offline-r304');
    await fs.rename(env.dirs.VOL2_ROOT, vol2Offline);
    env.storageService.refreshAvailability();

    const pipeline = new env.ArchiveCatalogPipelineService(env.conn);
    const defaultInboxRoot = path.join(root, 'inbox-r304');

    // 1. Transitional manual-admission row (gallery_folder_id IS NULL) MUST fail closed while Vol 2 is offline!
    await expect(
      pipeline.refreshAfterMetadataTasks({ creatorIds: [creatorTransitionalId], defaultInboxRoot })
    ).rejects.toThrow(/图库根目录/);
    expect(
      env.conn
        .prepare(
          `SELECT COUNT(*) AS cnt FROM archive_catalog_download_tasks dt
           JOIN archive_catalog_source_works sw ON sw.id = dt.source_work_id
           JOIN archive_catalog_works w ON w.id = sw.work_id
           WHERE w.creator_id = ?`
        )
        .get(creatorTransitionalId)
    ).toEqual({ cnt: 0 });

    // 2. Unlinked gallery_folder_id=NULL row MUST also fail closed while Vol 2 is offline!
    await expect(
      pipeline.refreshAfterMetadataTasks({ creatorIds: [creatorNullBridgeId], defaultInboxRoot })
    ).rejects.toThrow(/图库根目录/);
    expect(
      env.conn
        .prepare(
          `SELECT COUNT(*) AS cnt FROM archive_catalog_download_tasks dt
           JOIN archive_catalog_source_works sw ON sw.id = dt.source_work_id
           JOIN archive_catalog_works w ON w.id = sw.work_id
           WHERE w.creator_id = ?`
        )
        .get(creatorNullBridgeId)
    ).toEqual({ cnt: 0 });

    // 3. Control: Fully verified entity bridge (gallery_folder_id IS NOT NULL matching Vol 1) STILL succeeds cleanly!
    const ok = await pipeline.refreshAfterMetadataTasks({ creatorIds: [creatorVerifiedId], defaultInboxRoot });
    expect(ok.creatorIds).toEqual([creatorVerifiedId]);
    expect(ok.plan.created).toBe(1);
  });
});
