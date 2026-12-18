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
    const now = '2026-12-05T00:00:00Z';
    const colId = Number(
      env.conn
        .prepare(
          `INSERT INTO archive_catalog_collections (
             creator_id, source, source_collection_id, title, observed_at, is_active, created_at, updated_at
           ) VALUES (?, 'costuan', ?, ?, ?, 1, ?, ?)`
        )
        .run(creator.id, options.postId, `${options.name} COS写真图片包合集[${options.works.length}套][持续更新]`, now, now, now)
        .lastInsertRowid
    );
    for (const work of options.works) {
      const workId = Number(
        env.conn
          .prepare('INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .run(creator.id, work.label, now, now).lastInsertRowid
      );
      env.conn
        .prepare(
          `INSERT INTO archive_catalog_source_works (
             work_id, collection_id, source, source_work_id, source_order, source_order_label,
             source_title, raw_title, is_active, first_seen_at, last_seen_at
           ) VALUES (?, ?, 'costuan', ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .run(workId, colId, work.sourceOrder, work.order, work.sourceOrder, work.label, `${options.name} ${work.sourceOrder} ${work.label}`, now, now);
    }
    const taskId = Number(
      env.conn
        .prepare(
          `INSERT INTO archive_catalog_metadata_tasks (creator_id, source, status, created_at, updated_at)
           VALUES (?, 'costuan', 'completed', ?, ?)`
        )
        .run(creator.id, now, now).lastInsertRowid
    );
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

    // 1. Direct central gate checks on ArchiveCatalogService MUST reject disabled Vol B.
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

    // Vol B ledger & download tasks remain 100% byte-for-byte identical.
    expect(snapshotVolBLedger()).toEqual(volBBefore);

    // 2. Control: Bridged Creator A on online enabled Vol A MUST succeed without being over-blocked by disabled Vol B!
    const localA = await catalogService.reconcileLocalCreators({
      rootPath: env.dirs.GALLERY_ROOT,
      volumeId: 1,
      creators: [{ creatorId: creatorAId, folderName: 'CreatorOnA' }]
    });
    expect(localA.matchedCreatorFolders).toBe(1);

    // Vol B ledger STILL 100% untouched after Vol A reconcile!
    expect(snapshotVolBLedger()).toEqual(volBBefore);
    expect(creatorUnbridgedId).toBeGreaterThan(0);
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
    // Completed source task remains intact in DB.
    expect(env.conn.prepare('SELECT status FROM archive_catalog_metadata_tasks WHERE id = ?').get(taskId)).toEqual({
      status: 'completed'
    });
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
});
