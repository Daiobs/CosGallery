import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestTestApp } from './http-test-utils.js';

let tinyJpeg!: Buffer;

async function writeFileEnsuringDir(targetPath: string, content: Buffer | string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, content);
}

describe.sequential('Post-Wave 6 Cross-PR RSI Regression & Concurrency Suite (R28-01..R28-06)', () => {
  let tempRoot = '';
  let root = '';
  const closers: Array<() => Promise<void> | void> = [];
  const adminHeaders = { 'x-foldergram-intent': '1' };

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-rsi-reg-'));
    tinyJpeg = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 90, g: 140, b: 210 } }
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
    vi.restoreAllMocks();
    while (closers.length > 0) {
      try {
        await closers.pop()!();
      } catch {
        // Ignore teardown noise
      }
    }
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
    }
  });

  async function initIsolatedEnv(extraEnv: Record<string, string> = {}) {
    const dirs = {
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: path.join(root, 'vol-1'),
      VOL2_ROOT: path.join(root, 'vol-2'),
      VOL3_ROOT: path.join(root, 'vol-3'),
      VOL_OFFLINE: path.join(root, 'vol-offline'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbnails'),
      PREVIEWS_DIR: path.join(root, 'previews'),
      BACKUP_ROOT: path.join(root, 'backups'),
      WAITING_PRIMARY: path.join(root, 'waiting-1'),
      INBOX_PRIMARY: path.join(root, 'inbox-1'),
      PROCESSING_PRIMARY: path.join(root, 'processing-1'),
      WAITING_VOL2: path.join(root, 'waiting-2'),
      PROCESSING_VOL2: path.join(root, 'processing-2'),
      WAITING_VOL3: path.join(root, 'waiting-3'),
      PROCESSING_VOL3: path.join(root, 'processing-3')
    };
    for (const [key, dir] of Object.entries(dirs)) {
      if (key === 'VOL_OFFLINE') continue;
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
      DERIVATIVE_MODE: 'lazy',
      LOCAL_INGEST_STARTUP_SCAN: 'false',
      BACKUP_AUTO_ENABLED: 'false',
      SCAN_MEDIA_ERROR_MODE: 'skip',
      APP_ENV_FILE: path.join(root, 'absent.env'),
      APP_RUN_CONFIG_FILE: path.join(root, 'absent.run.xml'),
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
    const { volumeManagementService } = await import('../src/services/volume-management-service.js');
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const { LocalAdmissionWebService } = await import('../src/services/local-admission-web-service.js');
    const { LocalSourceReuseService } = await import('../src/services/local-source-reuse-service.js');
    const { MediaTrashService } = await import('../src/services/media-trash-service.js');
    const { scannerService } = await import('../src/services/scanner-service.js');
    const { permanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
    const { createApp } = await import('../src/app.js');

    const db = databaseManager.connection;
    db.prepare(
      'INSERT INTO app_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run('local-admission.waiting-root.v1', dirs.WAITING_PRIMARY);
    storageService.refreshAvailability();
    volumeRegistryService.invalidateCache(db);
    volumeManagementService.invalidateCapacityCache();

    closers.push(() => {
      volumeManagementService.invalidateCapacityCache();
      databaseManager.close();
    });

    return {
      dirs,
      db,
      app: createApp(),
      storageService,
      volumeRegistryService,
      volumeManagementService,
      ManagedCreatorService,
      LocalAdmissionWebService,
      LocalSourceReuseService,
      MediaTrashService,
      scannerService,
      permanentDeletionService
    };
  }

  describe('R28-01: Concurrent storage volume mutations & lock/cache invariants', () => {
    it('prevents concurrent PATCH rename from silently resurrecting a disabled volume or reverting read_only_archive', async () => {
      const env = await initIsolatedEnv();
      const created = await env.volumeManagementService.createVolume(
        {
          displayName: 'Vol 2 Initial',
          slug: 'vol-2-conc',
          rootPath: env.dirs.VOL2_ROOT,
          writeIdentityFile: true
        },
        env.db
      );
      const vol2Id = created.volume.id;

      // Case 1A: emergency disable interleaved with displayName rename
      await Promise.all([
        env.volumeManagementService.updateVolume(vol2Id, { isEnabled: false }, env.db),
        env.volumeManagementService.updateVolume(vol2Id, { displayName: 'Vol 2 Renamed' }, env.db)
      ]);
      const rowAfterDisable = env.db
        .prepare('SELECT is_enabled, display_name FROM storage_volumes WHERE id = ?')
        .get(vol2Id) as { is_enabled: number; display_name: string };
      expect(rowAfterDisable.is_enabled).toBe(0);
      expect(rowAfterDisable.display_name).toBe('Vol 2 Renamed');

      // Re-enable for Case 1B
      await env.volumeManagementService.updateVolume(vol2Id, { isEnabled: true }, env.db);

      // Case 1B: read_only_archive interleaved with waitingRootPath update
      await Promise.all([
        env.volumeManagementService.updateVolume(vol2Id, { accessMode: 'read_only_archive' }, env.db),
        env.volumeManagementService.updateVolume(vol2Id, { waitingRootPath: env.dirs.WAITING_VOL2 }, env.db)
      ]);
      const rowAfterRo = env.db
        .prepare('SELECT access_mode, is_writable, waiting_root_path FROM storage_volumes WHERE id = ?')
        .get(vol2Id) as { access_mode: string; is_writable: number; waiting_root_path: string | null };
      expect(rowAfterRo.access_mode).toBe('read_only_archive');
      expect(rowAfterRo.is_writable).toBe(0);
      expect(rowAfterRo.waiting_root_path).toBeTruthy();
    }, 30_000);

    it('preserves single default ingest target invariant across concurrent default switches, renames, and removals', async () => {
      const env = await initIsolatedEnv();
      const v2 = await env.volumeManagementService.createVolume(
        { displayName: 'Vol 2', slug: 'vol-2-def', rootPath: env.dirs.VOL2_ROOT, writeIdentityFile: true },
        env.db
      );
      const v3 = await env.volumeManagementService.createVolume(
        { displayName: 'Vol 3', slug: 'vol-3-def', rootPath: env.dirs.VOL3_ROOT, writeIdentityFile: true },
        env.db
      );

      // Case 1C-ii: promote Vol 2 to default concurrently with renaming Vol 2 (must NOT leave 0 default targets!)
      await Promise.all([
        env.volumeManagementService.updateVolume(v2.volume.id, { isDefaultIngestTarget: true }, env.db),
        env.volumeManagementService.updateVolume(v2.volume.id, { displayName: 'Vol 2 Default' }, env.db)
      ]);
      const defaults1 = env.db
        .prepare('SELECT id, display_name FROM storage_volumes WHERE is_default_ingest_target = 1')
        .all() as Array<{ id: number; display_name: string }>;
      expect(defaults1).toHaveLength(1);
      expect(defaults1[0]!.id).toBe(v2.volume.id);
      expect(defaults1[0]!.display_name).toBe('Vol 2 Default');

      // Case 1C-i: switch default back to Vol 1 concurrently with renaming Vol 2 (must NOT throw UNIQUE 500!)
      await Promise.all([
        env.volumeManagementService.updateVolume(1, { isDefaultIngestTarget: true }, env.db),
        env.volumeManagementService.updateVolume(v2.volume.id, { displayName: 'Vol 2 NonDefault' }, env.db)
      ]);
      const defaults2 = env.db
        .prepare('SELECT id FROM storage_volumes WHERE is_default_ingest_target = 1')
        .all() as Array<{ id: number }>;
      expect(defaults2).toHaveLength(1);
      expect(defaults2[0]!.id).toBe(1);

      // Case 1D: removeVolume(v2) concurrently with updateVolume(v2, { isDefaultIngestTarget: true })
      // Must NOT wipe Vol 1's default target before failing with VOLUME_NOT_FOUND!
      const [remRes, updRes] = await Promise.allSettled([
        env.volumeManagementService.removeVolume(v2.volume.id, env.db),
        env.volumeManagementService.updateVolume(v2.volume.id, { isDefaultIngestTarget: true }, env.db)
      ]);
      expect(remRes.status).toBe('fulfilled');
      expect(updRes.status).toBe('rejected');
      const defaultsAfterDel = env.db
        .prepare('SELECT id FROM storage_volumes WHERE is_default_ingest_target = 1')
        .all() as Array<{ id: number }>;
      expect(defaultsAfterDel).toHaveLength(1);
      expect(defaultsAfterDel[0]!.id).toBe(1);

      // Case 3B: Vol 3 is default -> concurrently promote Vol 1 and remove Vol 3 (must NOT throw UNIQUE 500!)
      await env.volumeManagementService.updateVolume(v3.volume.id, { isDefaultIngestTarget: true }, env.db);
      await Promise.all([
        env.volumeManagementService.updateVolume(1, { isDefaultIngestTarget: true }, env.db),
        env.volumeManagementService.removeVolume(v3.volume.id, env.db)
      ]);
      const defaultsFinal = env.db
        .prepare('SELECT id FROM storage_volumes WHERE is_default_ingest_target = 1')
        .all() as Array<{ id: number }>;
      expect(defaultsFinal).toHaveLength(1);
      expect(defaultsFinal[0]!.id).toBe(1);
    }, 30_000);

    it('rejects concurrent overlapping waitingRootPath updates and nested createVolume roots cleanly', async () => {
      const env = await initIsolatedEnv();
      const v2 = await env.volumeManagementService.createVolume(
        { displayName: 'Vol 2', slug: 'vol-2-ov', rootPath: env.dirs.VOL2_ROOT, writeIdentityFile: true },
        env.db
      );
      const v3 = await env.volumeManagementService.createVolume(
        { displayName: 'Vol 3', slug: 'vol-3-ov', rootPath: env.dirs.VOL3_ROOT, writeIdentityFile: true },
        env.db
      );

      const sharedWait = path.join(root, 'shared-wait-race');
      await fs.mkdir(sharedWait, { recursive: true });
      const waitResults = await Promise.allSettled([
        env.volumeManagementService.updateVolume(v2.volume.id, { waitingRootPath: sharedWait }, env.db),
        env.volumeManagementService.updateVolume(v3.volume.id, { waitingRootPath: sharedWait }, env.db)
      ]);
      expect(waitResults.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(waitResults.filter((r) => r.status === 'rejected')).toHaveLength(1);

      const nestedParent = path.join(root, 'nested-parent');
      const nestedChild = path.join(nestedParent, 'child');
      await fs.mkdir(nestedChild, { recursive: true });
      const createResults = await Promise.allSettled([
        env.volumeManagementService.createVolume({ displayName: 'Nested Parent', rootPath: nestedParent }, env.db),
        env.volumeManagementService.createVolume({ displayName: 'Nested Child', rootPath: nestedChild }, env.db)
      ]);
      expect(createResults.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(createResults.filter((r) => r.status === 'rejected')).toHaveLength(1);
    }, 30_000);

    it('enforces zero-write on read_only_archive and disabled volumes for upgrade-identity', async () => {
      const env = await initIsolatedEnv();
      const roRoot = path.join(root, 'ro-archive-vol');
      await fs.mkdir(roRoot, { recursive: true });
      const created = await env.volumeManagementService.createVolume(
        {
          displayName: 'ReadOnly Archive',
          slug: 'ro-archive',
          rootPath: roRoot,
          accessMode: 'read_only_archive',
          writeIdentityFile: false
        },
        env.db
      );
      const res = await requestTestApp(
        env.app,
        'POST',
        `/api/admin/storage/volumes/${created.volume.id}/upgrade-identity`,
        adminHeaders,
        {}
      );
      expect(res.status).toBe(409);
      expect(fsSync.existsSync(path.join(roRoot, '.cosgallery-library-identity.json'))).toBe(false);
    }, 30_000);
  });

  describe('R28-02 & R28-03: Creator owning volume discovery and unified readiness consistency', () => {
    it('returns accurate offline/blocked/deleted-waiting/cross-device readiness consistently across Settings API and Admission API', async () => {
      const env = await initIsolatedEnv();
      const v2 = await env.volumeManagementService.createVolume(
        {
          displayName: 'Vol 2 Deleted Wait',
          slug: 'vol-2-del-wait',
          rootPath: env.dirs.VOL2_ROOT,
          waitingRootPath: env.dirs.WAITING_VOL2,
          processingRootPath: env.dirs.PROCESSING_VOL2,
          writeIdentityFile: true
        },
        env.db
      );
      // Externally delete Vol 2's waiting directory from disk (parent drive still exists!)
      await fs.rm(env.dirs.WAITING_VOL2, { recursive: true, force: true });

      // Insert an offline read_write Vol 3
      env.db.prepare(
        `INSERT INTO storage_volumes(volume_uuid,slug,display_name,driver_kind,root_path,canonical_root_key,is_primary,is_enabled,is_writable,is_default_ingest_target,access_mode,sort_order)
         VALUES('vol-off-uuid','vol-offline','Offline RW Disk','local',?,?,0,1,1,0,'read_write',3)`
      ).run(env.dirs.VOL_OFFLINE, env.dirs.VOL_OFFLINE.toLowerCase());
      env.volumeRegistryService.invalidateCache(env.db);

      const adminRes = await requestTestApp(env.app, 'GET', '/api/admin/storage/volumes', adminHeaders);
      const admRes = await requestTestApp(env.app, 'GET', '/api/admin/local-admission/settings', adminHeaders);
      expect(adminRes.status).toBe(200);
      expect(admRes.status).toBe(200);

      const adminVols = adminRes.body.volumes as Array<Record<string, unknown>>;
      const admVols = admRes.body.volumes as Array<Record<string, unknown>>;

      const adminV2 = adminVols.find((v) => v.id === v2.volume.id)!;
      const admV2 = admVols.find((v) => v.id === v2.volume.id)!;
      // Waiting directory was externally deleted: localAdmissionReady MUST be false on BOTH surfaces,
      // while Stage 3 processingRoot still exists so stage3ArchiveReady stays true!
      expect(adminV2.localAdmissionReady).toBe(false);
      expect(adminV2.canDirectWebIngest).toBe(false);
      expect(adminV2.stage3ArchiveReady).toBe(true);
      expect(admV2.localAdmissionReady).toBe(false);
      expect(admV2.canDirectWebIngest).toBe(false);
      expect(admV2.stage3ArchiveReady).toBe(true);
      expect(admV2.webIngestDisabledReason).toBe(adminV2.webIngestDisabledReason);

      const adminOff = adminVols.find((v) => v.slug === 'vol-offline')!;
      const admOff = admVols.find((v) => v.id === adminOff.id)!;
      // Offline read_write volume MUST NOT be misreported as "只读归档模式"!
      expect(String(adminOff.webIngestDisabledReason ?? '')).not.toContain('只读归档');
      expect(String(adminOff.webIngestDisabledReason ?? '')).toMatch(/离线|不可用|offline/i);
      expect(admOff.webIngestDisabledReason).toBe(adminOff.webIngestDisabledReason);
    }, 30_000);

    it('exposes creator owningVolumeId on GET /local-admission/settings?creatorId= and handles unready default workspace gracefully', async () => {
      const env = await initIsolatedEnv();
      const v2 = await env.volumeManagementService.createVolume(
        {
          displayName: 'Vol 2 Owner',
          slug: 'vol-2-owner',
          rootPath: env.dirs.VOL2_ROOT,
          waitingRootPath: null,
          processingRootPath: null,
          writeIdentityFile: true
        },
        env.db
      );
      const creator = new env.ManagedCreatorService(env.db, env.dirs.GALLERY_ROOT).create({
        name: 'Vol2Creator',
        rating: 'R15',
        preference: 'liked'
      });
      env.db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(creator_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at, volume_id)
         VALUES(?, ?, 'Vol2Creator', ?, 'Vol2Creator', 'matched', 1, ?, ?)`
      ).run(creator.id, env.dirs.VOL2_ROOT, path.join(env.dirs.VOL2_ROOT, 'Vol2Creator'), new Date().toISOString(), v2.volume.id);

      // Default ingest volume is Vol 1, creator belongs to Vol 2 (which has no waitingRoot configured)
      const settingsRes = await requestTestApp(
        env.app,
        'GET',
        `/api/admin/local-admission/settings?creatorId=${creator.id}`,
        adminHeaders
      );
      expect(settingsRes.status).toBe(200);
      expect(settingsRes.body.creator).toMatchObject({
        id: creator.id,
        name: 'Vol2Creator',
        owningVolumeId: v2.volume.id,
        owningVolumeName: 'Vol 2 Owner',
        owningVolumeCanDirectWebIngest: false
      });

      // Make Vol 2 default (still unconfigured waitingRoot) -> GET /workspace (no volumeId) must return 200 graceful empty instead of 409 crash
      await env.volumeManagementService.updateVolume(v2.volume.id, { isDefaultIngestTarget: true }, env.db);
      const wsRes = await requestTestApp(env.app, 'GET', '/api/admin/local-admission/workspace', adminHeaders);
      expect(wsRes.status).toBe(200);
      expect(wsRes.body.activeVolumeId).toBe(v2.volume.id);
      expect(wsRes.body.items).toEqual([]);
      expect(Array.isArray(wsRes.body.volumes)).toBe(true);
    }, 30_000);
  });

  describe('R28-06: PR #26 & PR #27 regression blind spots', () => {
    it('preserves MediaTrashService-recycled photo counts in preferIndexedGallery: true so LocalSourceReuseService gate stays closed', async () => {
      const env = await initIsolatedEnv();
      const { ArchiveCatalogPipelineService } = await import('../src/services/archive-catalog-pipeline-service.js');
      const creator = new env.ManagedCreatorService(env.db, env.dirs.GALLERY_ROOT).create({
        name: 'TrashCreator',
        rating: 'R15',
        preference: 'liked'
      });
      await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'TrashCreator', 'NO.001 SetA', '01.jpg'), tinyJpeg);
      await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'TrashCreator', 'NO.001 SetA', '02.jpg'), tinyJpeg);
      await env.scannerService.scanAllAndRefreshCatalog('manual', { repairDerivatives: false });

      const post = env.db.prepare('SELECT id FROM posts LIMIT 1').get() as { id: number };
      const imgs = env.db.prepare('SELECT id FROM images WHERE is_deleted = 0 ORDER BY id ASC').all() as Array<{ id: number }>;
      expect(imgs).toHaveLength(2);

      const initialLocalWork = env.db
        .prepare('SELECT id, image_count FROM archive_catalog_local_works WHERE is_active = 1 LIMIT 1')
        .get() as { id: number; image_count: number };
      expect(initialLocalWork).toBeDefined();
      expect(initialLocalWork.image_count).toBe(2);
      // Bind work + post to exercise LocalSourceReuseService gate too
      env.db.prepare('UPDATE archive_catalog_local_works SET post_id = ? WHERE id = ?').run(post.id, initialLocalWork.id);

      // Recycle 1 photo via MediaTrashService (sets is_deleted=1, is_trashed=1 while file stays on disk!)
      const mediaTrash = new env.MediaTrashService(env.db, env.dirs.GALLERY_ROOT, env.dirs.THUMBNAILS_DIR);
      await mediaTrash.trash(post.id, imgs[0]!.id);

      // Re-reconcile with preferIndexedGallery: true (exact path scanner-service.ts uses!)
      await new ArchiveCatalogPipelineService().refreshAfterGalleryScan({
        onlineVolumeIds: [1],
        preferIndexedGallery: true,
        verifyGalleryRootIdentity: false
      });

      const localWorkAfter = env.db
        .prepare('SELECT id, image_count, video_count FROM archive_catalog_local_works WHERE id = ?')
        .get(initialLocalWork.id) as { id: number; image_count: number; video_count: number };
      expect(localWorkAfter).toBeDefined();
      // Both original files remain on disk, so image_count MUST stay 2 (NOT shrink to 1!)
      expect(localWorkAfter.image_count).toBe(2);
      expect(creator.id).toBeGreaterThan(0);
    }, 30_000);

    it('uses PK keyset seek without USE TEMP B-TREE FOR ORDER BY when querying 1 online volume in a 2-volume DB', async () => {
      const env = await initIsolatedEnv();
      await env.volumeManagementService.createVolume(
        { displayName: 'Vol 2', slug: 'vol-2-eqp', rootPath: env.dirs.VOL2_ROOT, writeIdentityFile: true },
        env.db
      );
      const nowIso = new Date().toISOString();
      env.db.exec('BEGIN IMMEDIATE');
      const insF = env.db.prepare(`INSERT INTO folders(id, slug, name, folder_path, volume_id, role) VALUES(?, ?, ?, ?, ?, 'carousel_source')`);
      const insI = env.db.prepare(
        `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path, is_deleted, is_trashed)
         VALUES(?, ?, '01.jpg', '.jpg', ?, ?, 100, 10, 10, 'image', 'image/jpeg', 'fp', 1000, ?, 1000, 't', 'p', 0, 0)`
      );
      let imgId = 1;
      for (let f = 1; f <= 40; f++) {
        // Skew distribution (Vol 1 = 4 folders, Vol 2 = 36 folders) like a 1-online multi-volume DB
        const vol = f <= 4 ? 1 : 2;
        insF.run(f, `s-${f}`, `F${f}`, `C/F${f}`, vol);
        for (let k = 1; k <= 25; k++) {
          insI.run(imgId++, f, `C/F${f}/${k}.jpg`, path.join(env.dirs.GALLERY_ROOT, `C/F${f}/${k}.jpg`), nowIso);
        }
      }
      env.db.exec('COMMIT');
      env.db.exec('ANALYZE');

      const { imageRepository } = await import('../src/db/repositories.js');
      // Capture actual SQL executed by imageRepository.listActiveForVolumesBatch([1], 0, 50)
      let capturedSql = '';
      const origPrepare = env.db.prepare.bind(env.db);
      const prepareSpy = vi.spyOn(env.db, 'prepare').mockImplementation(((sql: string) => {
        if (sql.includes('folders.volume_id IN')) {
          capturedSql = sql;
        }
        return origPrepare(sql);
      }) as typeof env.db.prepare);
      const rows = imageRepository.listActiveForVolumesBatch([1], 0, 50);
      prepareSpy.mockRestore();
      expect(rows.length).toBe(50);
      expect(capturedSql).toBeTruthy();

      const plan = env.db.prepare(`EXPLAIN QUERY PLAN ${capturedSql}`).all(0, 1, 50) as Array<{ detail: string }>;
      const details = plan.map((r) => r.detail);
      expect(details.some((d) => d.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false);
    }, 30_000);

    it('caches clean volumes in verifiedCleanVolumes when quarantine journals directory is absent', async () => {
      const env = await initIsolatedEnv();
      const { libraryIdentityService } = await import('../src/services/library-identity-service.js');
      const preflightSpy = vi.spyOn(libraryIdentityService, 'preflight');
      const { maintenanceOperationLock } = await import('../src/services/maintenance-operation-lock.js');

      await maintenanceOperationLock.runExclusive(async () => {
        await env.permanentDeletionService.ensureDeferredRecoveryForVolumeWhileLocked(1);
      });
      const firstCalls = preflightSpy.mock.calls.length;
      expect(firstCalls).toBeGreaterThan(0);

      preflightSpy.mockClear();
      await maintenanceOperationLock.runExclusive(async () => {
        await env.permanentDeletionService.ensureDeferredRecoveryForVolumeWhileLocked(1);
      });
      // Second call on unchanged clean volume MUST hit verifiedCleanVolumes O(1) fast path (0 preflight calls)!
      expect(preflightSpy.mock.calls.length).toBe(0);
    }, 30_000);

    it('does not report a hot-swapped wrong disk as online via Fast path 2 after scheduleAsyncVolumeRefresh mismatch', async () => {
      const env = await initIsolatedEnv();
      // Create Vol 2 with v2 identity anchor and 1 indexed work so it reaches online_verified with a verified lease
      await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'SwapCreator', 'NO.001 SwapSet', '01.jpg'), tinyJpeg);
      const created = await env.volumeManagementService.createVolume(
        {
          displayName: 'HotSwap Disk B',
          slug: 'hotswap-disk-b',
          rootPath: env.dirs.VOL2_ROOT,
          writeIdentityFile: true
        },
        env.db
      );
      const vol2Id = created.volume.id;
      await env.scannerService.scanAll('manual', { volumeId: vol2Id, repairDerivatives: false });
      const initial = env.volumeRegistryService.probeVolumeById(env.db, vol2Id, {
        fullIdentityPreflight: true,
        requireVerifiedIdentity: true,
        readOnlyProbe: true
      });
      expect(initial?.state).toBe('online_verified');

      // Swap Vol 2's identity anchor with a different libraryId (simulating wrong disk hot-swap)
      await fs.writeFile(
        path.join(env.dirs.VOL2_ROOT, '.cosgallery-library-identity.json'),
        JSON.stringify({ version: 2, libraryId: 'wrong-disk-library-id', volumeUuid: 'wrong-disk-uuid', createdAt: new Date().toISOString() })
      );

      // Simulate scheduleAsyncVolumeRefresh detecting physical mismatch
      const reg = env.volumeRegistryService as unknown as {
        scheduleAsyncVolumeRefresh: (db: DatabaseSync, rec: unknown, rootPath: string) => void;
        getRecordById: (db: DatabaseSync, id: number) => unknown;
      };
      const rec = reg.getRecordById(env.db, vol2Id);
      reg.scheduleAsyncVolumeRefresh(env.db, rec, env.dirs.VOL2_ROOT);
      await new Promise((r) => setTimeout(r, 150));

      // Next non-security probe (requireVerifiedIdentity: false) MUST escalate and catch identity_mismatch_blocked,
      // NEVER enter Fast path 2 reporting { state: 'online_uninitialized', online: true, blocked: false }!
      const afterSwap = env.volumeRegistryService.probeVolumeById(env.db, vol2Id, {
        fullIdentityPreflight: false,
        requireVerifiedIdentity: false,
        readOnlyProbe: true,
        includeBackupProbe: false,
        includeIndexedCounts: false
      });
      expect(afterSwap?.blocked).toBe(true);
      expect(afterSwap?.online).toBe(false);
      expect(afterSwap?.state).toBe('identity_mismatch_blocked');
    }, 30_000);

    it('keeps MediaTrashService volume probe and disk lstatSync outside SQLite BEGIN IMMEDIATE (CONC-05)', async () => {
      const env = await initIsolatedEnv();
      await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'LockCreator', 'NO.001 SetLock', '01.jpg'), tinyJpeg);
      await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'LockCreator', 'NO.001 SetLock', '02.jpg'), tinyJpeg);
      await env.scannerService.scanAll('manual', { repairDerivatives: false });

      const post = env.db.prepare('SELECT id FROM posts LIMIT 1').get() as { id: number };
      const img = env.db.prepare('SELECT id FROM images WHERE is_deleted = 0 ORDER BY id ASC LIMIT 1').get() as { id: number };

      let probeInsideTx = false;
      let lstatInsideTx = false;
      const origProbeSnapshot = env.volumeRegistryService.probeSnapshot.bind(env.volumeRegistryService);
      const probeSnapshotSpy = vi.spyOn(env.volumeRegistryService, 'probeSnapshot').mockImplementation((dbArg, optsArg) => {
        if (dbArg.isTransaction) {
          probeInsideTx = true;
        }
        return origProbeSnapshot(dbArg, optsArg);
      });
      const origProbeById = env.volumeRegistryService.probeVolumeById.bind(env.volumeRegistryService);
      const probeByIdSpy = vi.spyOn(env.volumeRegistryService, 'probeVolumeById').mockImplementation((dbArg, idArg, optsArg) => {
        if (dbArg.isTransaction) {
          probeInsideTx = true;
        }
        return origProbeById(dbArg, idArg, optsArg);
      });
      const origLstatSync = fsSync.lstatSync.bind(fsSync);
      const lstatSpy = vi.spyOn(fsSync, 'lstatSync').mockImplementation(((...args: Parameters<typeof fsSync.lstatSync>) => {
        if (env.db.isTransaction) {
          lstatInsideTx = true;
        }
        return (origLstatSync as (...a: unknown[]) => unknown)(...args) as ReturnType<typeof fsSync.lstatSync>;
      }) as typeof fsSync.lstatSync);

      const mediaTrash = new env.MediaTrashService(env.db, env.dirs.GALLERY_ROOT, env.dirs.THUMBNAILS_DIR);
      await mediaTrash.trash(post.id, img.id);
      await mediaTrash.restore(post.id, img.id);
      lstatSpy.mockRestore();

      expect(probeByIdSpy).toHaveBeenCalled();
      expect(probeInsideTx).toBe(false);
      expect(lstatInsideTx).toBe(false);
      // No probeSnapshot call may request indexed counts or backup probe during MediaTrash
      for (const call of probeSnapshotSpy.mock.calls) {
        expect(call[1]?.includeIndexedCounts).toBe(false);
        expect(call[1]?.includeBackupProbe).toBe(false);
      }
    }, 30_000);

    it('syncs primary storage_volumes.waiting_root_path on PUT /local-admission/settings and validates topology overlap', async () => {
      const env = await initIsolatedEnv();
      const v2 = await env.volumeManagementService.createVolume(
        {
          displayName: 'Vol 2 Wait',
          slug: 'vol-2-wait-sync',
          rootPath: env.dirs.VOL2_ROOT,
          waitingRootPath: env.dirs.WAITING_VOL2,
          writeIdentityFile: true
        },
        env.db
      );
      // Set primary storage_volumes.waiting_root_path first (simulating Settings -> Storage Volumes edit)
      await env.volumeManagementService.updateVolume(1, { waitingRootPath: env.dirs.WAITING_PRIMARY }, env.db);

      const newPrimaryWait = path.join(root, 'waiting-1-updated');
      await fs.mkdir(newPrimaryWait, { recursive: true });
      const putRes = await requestTestApp(env.app, 'PUT', '/api/admin/local-admission/settings', adminHeaders, {
        waitingRoot: newPrimaryWait
      });
      expect(putRes.status).toBe(200);
      // Primary volume's waiting_root_path MUST stay synced so it does not silently shadow app_settings!
      const primaryRow = env.db.prepare('SELECT waiting_root_path FROM storage_volumes WHERE id = 1').get() as { waiting_root_path: string | null };
      expect(primaryRow.waiting_root_path?.toLowerCase()).toBe(path.resolve(newPrimaryWait).toLowerCase());
      expect(putRes.body.waitingRoot?.toLowerCase()).toBe(path.resolve(newPrimaryWait).toLowerCase());

      // Attempting to set primary waitingRoot equal to Vol 2's waitingRoot MUST be rejected by V2 topology check!
      const overlapRes = await requestTestApp(env.app, 'PUT', '/api/admin/local-admission/settings', adminHeaders, {
        waitingRoot: env.dirs.WAITING_VOL2
      });
      expect(overlapRes.status).toBe(409);
      expect(v2.volume.id).toBeGreaterThan(1);
    }, 30_000);

    it('prevents AB-BA deadlock in creator-volume-rebind by calling watcherService.stopVolume with waitForIdle: false (CONC-01)', async () => {
      const env = await initIsolatedEnv();
      const { watcherService } = await import('../src/services/watcher-service.js');
      const { CreatorVolumeRebindService } = await import(
        '../src/services/creator-volume-rebind-service.js'
      );
      const { maintenanceOperationLock } = await import('../src/services/maintenance-operation-lock.js');
      const rebindService = new CreatorVolumeRebindService();

      const v2 = await env.volumeManagementService.createVolume(
        { displayName: 'Vol 2 Rebind', slug: 'vol-2-rebind', rootPath: env.dirs.VOL2_ROOT, writeIdentityFile: true },
        env.db
      );
      await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'RebindC', 'NO.001 SetR', '01.jpg'), tinyJpeg);
      await env.scannerService.scanAll('manual', { repairDerivatives: false });
      const creatorFolder = env.db
        .prepare("SELECT id FROM folders WHERE role = 'normal' AND name = 'RebindC' LIMIT 1")
        .get() as { id: number };
      // Physically move creator directory from Vol 1 to Vol 2 (rebind requires source absent on online Vol 1)
      await fs.rename(path.join(env.dirs.GALLERY_ROOT, 'RebindC'), path.join(env.dirs.VOL2_ROOT, 'RebindC'));

      const preview = rebindService.preflight(
        { creatorFolderId: creatorFolder.id, toVolumeId: v2.volume.id },
        env.db
      );
      expect(preview.canCommit).toBe(true);

      // Simulate watcher running with an active batch that would block on maintenanceOperationLock if awaited
      const stopArgs: Array<{ volumeId: number; options?: { waitForIdle?: boolean } }> = [];
      vi.spyOn(watcherService, 'getWatchedVolumeIds').mockReturnValue([1, v2.volume.id]);
      vi.spyOn(watcherService, 'stopVolume').mockImplementation(async (volumeId, options) => {
        stopArgs.push({ volumeId, options });
        if (options?.waitForIdle !== false) {
          // Simulates waiting on an in-flight watcher batch waiting for maintenanceOperationLock -> AB-BA deadlock!
          await maintenanceOperationLock.runExclusive(async () => {});
        }
      });
      vi.spyOn(watcherService, 'start').mockResolvedValue();

      const committed = await rebindService.commit(
        { creatorFolderId: creatorFolder.id, toVolumeId: v2.volume.id, planDigest: preview.planDigest },
        env.db
      );
      expect(committed.ok).toBe(true);
      expect(stopArgs.length).toBeGreaterThanOrEqual(2);
      for (const call of stopArgs) {
        expect(call.options?.waitForIdle).toBe(false);
      }
    }, 30_000);

    it('keeps migration 000036 materialized source-reuse triggers resilient to malformed JSON and fully reversible (down -> up)', async () => {
      const env = await initIsolatedEnv();
      const { readSourceReuse } = await import('../src/routes/source-reuse-read.js');
      const creator = new env.ManagedCreatorService(env.db, env.dirs.GALLERY_ROOT).create({
        name: 'JsonResilienceCreator',
        rating: 'R15',
        preference: 'liked'
      });

      const validPayload = JSON.stringify({
        localSourceReuse: [
          {
            sourceOrder: '001',
            rawTitle: 'Valid Reuse Item',
            normalizedTitle: 'valid reuse item',
            status: 'reuse',
            satisfied: true,
            reason: 'matched',
            ruleVersion: 'v1',
            workId: 10,
            localWorkId: 20
          },
          {
            sourceOrder: '002',
            rawTitle: 'Unpublished Existing',
            normalizedTitle: 'unpublished existing',
            status: 'existing',
            satisfied: false,
            reason: 'incomplete',
            ruleVersion: 'v1'
          },
          {
            sourceOrder: '003',
            rawTitle: 'Needs Review',
            normalizedTitle: 'needs review',
            status: 'review',
            satisfied: false,
            reason: 'ambiguous',
            ruleVersion: 'v1'
          }
        ]
      });

      // 1. Insert valid collection + malformed JSON collection (must NOT throw inside trigger!)
      const nowIso = new Date().toISOString();
      const insCol = env.db.prepare(
        `INSERT INTO archive_catalog_collections(creator_id, source, source_collection_id, title, metadata_json, observed_at)
         VALUES(?, 'costuan', ?, ?, ?, ?)`
      );
      const c1 = Number(insCol.run(creator.id, 'col-valid', 'Valid Col', validPayload, nowIso).lastInsertRowid);
      const c2 = Number(insCol.run(creator.id, 'col-bad-json', 'Bad JSON Col', '{not-valid-json', nowIso).lastInsertRowid);

      // Update malformed JSON -> valid -> malformed -> delete
      env.db.prepare('UPDATE archive_catalog_collections SET metadata_json = ? WHERE id = ?').run('{still-broken', c2);
      const page = readSourceReuse(env.db, 1, 20);
      expect(page.total).toBe(2);
      expect(page.items.map((item) => item.sourceOrder)).toEqual(['001', '003']);

      // 2. Verify migration 000036 down -> up reversibility + backfill parity
      const sqlFile = path.resolve(
        process.cwd(),
        'db/migrations/000036_post_wave6_rsi_indexes_and_source_reuse.sql'
      );
      const rawMigration = await fs.readFile(sqlFile, 'utf8');
      const [upPart, downPart] = rawMigration.split('-- migrate:down');
      expect(upPart).toBeTruthy();
      expect(downPart).toBeTruthy();

      env.db.exec(downPart!);
      // Fallback path (without materialized table) must return IDENTICAL output!
      const fallbackPage = readSourceReuse(env.db, 1, 20);
      expect(fallbackPage).toEqual(page);

      // Re-apply up migration (backfill must handle malformed JSON safely & match exact rows)
      env.db.exec(upPart!.replace('-- migrate:up', ''));
      const rebuiltPage = readSourceReuse(env.db, 1, 20);
      expect(rebuiltPage).toEqual(page);

      // Delete collection cascades via trigger
      env.db.prepare('DELETE FROM archive_catalog_collections WHERE id = ?').run(c1);
      expect(readSourceReuse(env.db, 1, 20).total).toBe(0);
    }, 30_000);
  });
});
