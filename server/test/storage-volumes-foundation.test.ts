import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LIBRARY_IDENTITY_SETTING_KEY } from '../src/constants/app-setting-keys.js';
import { getPreviewPathForAssetKey, getThumbnailPathForAssetKey } from '../src/utils/derivative-paths.js';
import { createFingerprint, getMimeTypeFromExtension } from '../src/utils/image-utils.js';
import { requestTestApp } from './http-test-utils.js';

const THIRTY_FIVE_DAYS_MS = 1000 * 60 * 60 * 24 * 35;

function parseDownSql(sqlText: string): string {
  const parts = sqlText.split(/--\s*migrate:down[^\r\n]*/i);
  if (parts.length < 2) {
    throw new Error('Missing -- migrate:down section');
  }
  return parts[1]!.trim();
}

describe.sequential('Wave 6 PR #6A: StorageVolume foundation, 000034 migration & cold-disk read-only loop', () => {
  let root = '';
  const closers: Array<() => void> = [];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-mv-6a-'));
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'test');
  });

  afterEach(async () => {
    while (closers.length > 0) {
      try { closers.pop()!(); } catch { /* ignore */ }
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function initIsolatedServer(extraEnv: Record<string, string> = {}) {
    const dirs = {
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: path.join(root, 'vol-a'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbnails'),
      PREVIEWS_DIR: path.join(root, 'previews'),
      BACKUP_ROOT: path.join(root, 'backups')
    };
    for (const dir of Object.values(dirs)) {
      await fs.mkdir(dir, { recursive: true });
    }
    for (const [k, v] of Object.entries({
      ...dirs,
      LOCAL_INGEST_STARTUP_SCAN: 'false',
      DERIVATIVE_MODE: 'lazy',
      BACKUP_AUTO_ENABLED: 'false',
      ...extraEnv
    })) {
      vi.stubEnv(k, v);
    }

    const { appConfig } = await import('../src/config/env.js');
    const { storageService } = await import('../src/services/storage-service.js');
    const { databaseManager } = await import('../src/db/database.js');
    const repositories = await import('../src/db/repositories.js');
    const { createApp } = await import('../src/app.js');
    const { derivativeMigrationService } = await import('../src/services/derivative-migration-service.js');
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const { volumeResolver } = await import('../src/services/volume-resolver.js');
    const { computeCanonicalRootKey, normalizeVolumeRootPath } = await import('../src/db/storage-volume-bootstrap.js');
    const { libraryIdentityService, LIBRARY_IDENTITY_FILE_NAME } = await import('../src/services/library-identity-service.js');
    const {
      getReelOriginalVersion,
      getReelRemuxCandidateLocations,
      getReelRemuxLocation,
      clearReelSourceVersionCache
    } = await import('../src/utils/reel-source-version.js');
    const versions = await import('../src/utils/derivative-version.js');

    storageService.prepareStartup();
    void databaseManager.connection;
    closers.push(() => databaseManager.close());
    storageService.refreshAvailability();
    const app = createApp();

    return {
      dirs,
      appConfig,
      storageService,
      databaseManager,
      repositories,
      app,
      derivativeMigrationService,
      volumeRegistryService,
      volumeResolver,
      computeCanonicalRootKey,
      normalizeVolumeRootPath,
      libraryIdentityService,
      LIBRARY_IDENTITY_FILE_NAME,
      getReelOriginalVersion,
      getReelRemuxCandidateLocations,
      getReelRemuxLocation,
      clearReelSourceVersionCache,
      versions
    };
  }

  async function seedMediaInVolume(
    env: Awaited<ReturnType<typeof initIsolatedServer>>,
    input: {
      volumeId: number;
      volumeRoot: string;
      folderPath: string;
      filename: string;
      mediaType?: 'image' | 'video';
      writeSource?: boolean;
      writeThumbCache?: boolean;
      writePreviewCache?: boolean;
      cacheAgeMs?: number;
      isDeleted?: boolean;
      deletedAgeMs?: number;
    }
  ) {
    const mediaType = input.mediaType ?? 'image';
    const conn = env.databaseManager.connection;
    let folder = env.repositories.folderRepository.getByFolderPath(input.folderPath);
    if (!folder) {
      folder = env.repositories.folderRepository.upsert({
        slug: input.folderPath.replaceAll('/', '-').toLowerCase(),
        name: path.posix.basename(input.folderPath),
        folderPath: input.folderPath
      });
      conn.prepare('UPDATE folders SET volume_id = ? WHERE id = ?').run(input.volumeId, folder.id);
    }

    const relativePath = `${input.folderPath}/${input.filename}`;
    const absolutePath = path.join(input.volumeRoot, ...relativePath.split('/'));
    let fileSize = 64;
    let mtimeMs = Date.now() - 10_000;
    if (input.writeSource !== false) {
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, `synthetic-bytes:${relativePath}`);
      const stat = await fs.stat(absolutePath);
      fileSize = stat.size;
      mtimeMs = stat.mtimeMs;
    }

    const ext = path.extname(input.filename).toLowerCase();
    const assetKey = createHash('sha256').update(`${input.volumeId}:${relativePath}`).digest('hex').slice(0, 32);
    const thumbnailPath = getThumbnailPathForAssetKey(assetKey);
    const previewPath = getPreviewPathForAssetKey(assetKey, mediaType);
    const image = env.repositories.imageRepository.upsert({
      folderId: folder.id,
      assetKey,
      filename: input.filename,
      extension: ext,
      relativePath,
      absolutePath,
      fileSize,
      width: 1200,
      height: 800,
      mediaType,
      mimeType: getMimeTypeFromExtension(ext),
      durationMs: mediaType === 'video' ? 4000 : null,
      isAnimated: false,
      fingerprint: createFingerprint(relativePath, fileSize, mtimeMs),
      mtimeMs,
      firstSeenAt: '2026-01-01T00:00:00.000Z',
      sortTimestamp: mtimeMs,
      takenAt: mtimeMs,
      takenAtSource: 'mtime',
      exifJson: mediaType === 'image' ? '{}' : null,
      thumbnailPath,
      previewPath,
      playbackStrategy: 'preview'
    });
    const post = env.repositories.postRepository.findByImageId(image.id)!;

    const cacheAgeMs = input.cacheAgeMs ?? 0;
    const thumbAbs = path.join(env.appConfig.thumbnailsDir, thumbnailPath);
    const previewAbs = path.join(env.appConfig.previewsDir, previewPath);

    if (input.writeThumbCache) {
      await fs.mkdir(path.dirname(thumbAbs), { recursive: true });
      await fs.writeFile(thumbAbs, 'RIFF____WEBPsynthetic-thumb');
      if (cacheAgeMs > 0) {
        const ts = new Date(Date.now() - cacheAgeMs);
        await fs.utimes(thumbAbs, ts, ts);
      }
      await env.versions.stampDerivative(thumbAbs, env.versions.imageDerivativeVersion(image, 'thumbnail'));
      if (cacheAgeMs > 0) {
        const ts = new Date(Date.now() - cacheAgeMs);
        await fs.utimes(env.versions.derivativeStampPath(thumbAbs), ts, ts);
      }
    }

    if (input.writePreviewCache) {
      await fs.mkdir(path.dirname(previewAbs), { recursive: true });
      await fs.writeFile(previewAbs, mediaType === 'video' ? 'synthetic-mp4-preview' : 'RIFF____WEBPsynthetic-preview');
      if (cacheAgeMs > 0) {
        const ts = new Date(Date.now() - cacheAgeMs);
        await fs.utimes(previewAbs, ts, ts);
      }
      await env.versions.stampDerivative(previewAbs, env.versions.imageDerivativeVersion(image, 'preview'));
      if (cacheAgeMs > 0) {
        const ts = new Date(Date.now() - cacheAgeMs);
        await fs.utimes(env.versions.derivativeStampPath(previewAbs), ts, ts);
      }
    }

    if (input.isDeleted) {
      const deletedAt = new Date(Date.now() - (input.deletedAgeMs ?? THIRTY_FIVE_DAYS_MS)).toISOString();
      conn.prepare('UPDATE images SET is_deleted = 1, deleted_at = ? WHERE id = ?').run(deletedAt, image.id);
      conn.prepare('UPDATE posts SET is_deleted = 1, deleted_at = ? WHERE id = ?').run(deletedAt, post.id);
    }

    return { folder, image, post, thumbAbs, previewAbs, absolutePath };
  }

  it('MV-10: applies 000034 up, supports clean down/up on single-volume, blocks down on multi-volume, recovers from mid-000034 failure, and rejects active case duplicates', async () => {
    const dbDir = path.join(root, 'mig-db');
    const galleryDir = path.join(root, 'mig-gallery');
    await fs.mkdir(dbDir, { recursive: true });
    await fs.mkdir(galleryDir, { recursive: true });
    vi.stubEnv('DB_DIR', dbDir);
    vi.stubEnv('GALLERY_ROOT', galleryDir);
    vi.stubEnv('DATA_ROOT', path.join(root, 'mig-data'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(root, 'mig-thumbs'));
    vi.stubEnv('PREVIEWS_DIR', path.join(root, 'mig-previews'));
    vi.stubEnv('BACKUP_ROOT', path.join(root, 'mig-backups'));

    const { runStartupMigrations, runDbmateUp } = await import('../src/db/migration.js');
    const { tableExists, tableHasColumn } = await import('../src/db/schema-compat.js');
    const migrationsDir = path.resolve(process.cwd(), 'db/migrations');
    const sql034Path = path.join(migrationsDir, '000034_storage_volumes.sql');
    const full034Sql = await fs.readFile(sql034Path, 'utf8');
    const down034Sql = parseDownSql(full034Sql);

    // 1. Build a 000033-only migration directory first.
    const through033Dir = path.join(root, 'migrations-through-033');
    await fs.cp(migrationsDir, through033Dir, { recursive: true });
    await fs.rm(path.join(through033Dir, '000034_storage_volumes.sql'));

    const dbPath = path.join(dbDir, 'gallery.sqlite');
    runStartupMigrations({ databasePath: dbPath, migrationsDirectory: through033Dir });

    // Seed pre-000034 catalog & folder data.
    let db = new DatabaseSync(dbPath);
    try {
      db.prepare(`INSERT INTO folders (slug, name, folder_path, role) VALUES ('creator-alpha', 'CreatorAlpha', 'CreatorAlpha', 'normal')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id)
         VALUES ('CreatorAlpha', 'creatoralpha', 'synthetic', 'seed-alpha')`
      ).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders
           (gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at)
         VALUES (1, 1, ?, 'CreatorAlpha', ?, 'CreatorAlpha', 'matched', CURRENT_TIMESTAMP)`
      ).run(galleryDir, path.join(galleryDir, 'CreatorAlpha'));
    } finally {
      db.close();
    }

    // 2. Upgrade 000033 -> 000034 via real runStartupMigrations().
    runStartupMigrations({ databasePath: dbPath });
    db = new DatabaseSync(dbPath);
    try {
      expect(tableExists(db, 'storage_volumes')).toBe(true);
      expect(tableHasColumn(db, 'folders', 'volume_id')).toBe(true);
      expect(tableHasColumn(db, 'archive_catalog_local_creator_folders', 'volume_id')).toBe(true);
      expect(tableHasColumn(db, 'work_removal_paths', 'volume_id')).toBe(true);
      expect(tableHasColumn(db, 'removal_operations', 'volume_id')).toBe(true);
      expect(tableHasColumn(db, 'local_ingest_jobs', 'target_volume_id')).toBe(true);
      expect(tableHasColumn(db, 'archive_local_admission_plans', 'target_volume_id')).toBe(true);
      expect(tableHasColumn(db, 'local_admission_web_batches', 'target_volume_id')).toBe(true);
      const primaryVol = db.prepare('SELECT * FROM storage_volumes WHERE id = 1').get() as Record<string, unknown>;
      expect(primaryVol.slug).toBe('primary');
      expect(primaryVol.is_primary).toBe(1);
      expect(primaryVol.legacy_gallery_root).toBe(galleryDir);
      // Verify all 3 rc_dirty triggers on archive_catalog_local_creator_folders survived table rebuild.
      const triggers = (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='archive_catalog_local_creator_folders' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(triggers).toEqual([
        'rc_dirty_archive_catalog_local_creator_folders_delete',
        'rc_dirty_archive_catalog_local_creator_folders_insert',
        'rc_dirty_archive_catalog_local_creator_folders_update'
      ]);
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      // 3. Fail-closed 000034 down guard when multi-volume data is present.
      db.prepare(
        `INSERT INTO storage_volumes (id, volume_uuid, slug, display_name, root_path, canonical_root_key, is_primary)
         VALUES (2, ?, 'vol-b', 'Volume B', ?, ?, 0)`
      ).run(randomUUID(), path.join(root, 'vol-b-synth'), path.join(root, 'vol-b-synth').toLowerCase());
      expect(() => db.exec(down034Sql)).toThrow(/MIGRATION_DOWN_MULTI_VOLUME_DATA_PRESENT/);
      // Rollback any aborted transaction cleanly and verify DB is intact.
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM storage_volumes').get()).toEqual({ n: 2 });

      // 4. Clean 000034 down on single-volume DB (Guardrail #3: triggers & indexes dropped before DROP COLUMN).
      db.prepare('DELETE FROM storage_volumes WHERE id = 2').run();
      db.exec(down034Sql);
      db.prepare("DELETE FROM schema_migrations WHERE version = '000034'").run();
      expect(tableExists(db, 'storage_volumes')).toBe(false);
      expect(tableHasColumn(db, 'folders', 'volume_id')).toBe(false);
      expect(tableHasColumn(db, 'archive_catalog_local_creator_folders', 'volume_id')).toBe(false);
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }

    // 5. Mid-000034 failure atomically rolls back, then clean recovery via real dbmate succeeds.
    const brokenMigDir = path.join(root, 'broken-034');
    await fs.cp(migrationsDir, brokenMigDir, { recursive: true });
    const broken034Path = path.join(brokenMigDir, '000034_storage_volumes.sql');
    await fs.writeFile(
      broken034Path,
      full034Sql.replace('COMMIT;', 'INSERT INTO storage_volumes(id, volume_uuid, slug, display_name, root_path, canonical_root_key) VALUES (1, NULL, NULL, NULL, NULL, NULL);\nCOMMIT;'),
      'utf8'
    );
    expect(() => runDbmateUp(dbPath, { migrationsDirectory: brokenMigDir })).toThrow(/Dbmate exited/);

    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(tableExists(db, 'storage_volumes')).toBe(false);
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    } finally {
      db.close();
    }

    // Clean re-apply restores 000034 completely.
    runStartupMigrations({ databasePath: dbPath });
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(tableExists(db, 'storage_volumes')).toBe(true);
      expect(db.prepare("SELECT version FROM schema_migrations WHERE version = '000034'").get()).toEqual({ version: '000034' });
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }

    // 6. Active case-insensitive duplicate preflight check rejects cleanly before 000034.
    const dupDbPath = path.join(dbDir, 'dup-check.sqlite');
    runStartupMigrations({ databasePath: dupDbPath, migrationsDirectory: through033Dir });
    const dupDb = new DatabaseSync(dupDbPath);
    try {
      dupDb.prepare(
        `INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id)
         VALUES ('CreatorDup', 'creatordup', 'synthetic', 'seed-dup')`
      ).run();
      dupDb.prepare(
        `INSERT INTO archive_catalog_local_creator_folders
           (creator_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at)
         VALUES (1, ?, 'CreatorDup', ?, 'CreatorDup', 'matched', 1, CURRENT_TIMESTAMP)`
      ).run(galleryDir, path.join(galleryDir, 'CreatorDup'));
      dupDb.prepare(
        `INSERT INTO archive_catalog_local_creator_folders
           (creator_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at)
         VALUES (1, ?, 'creatordup', ?, 'creatordup', 'matched', 1, CURRENT_TIMESTAMP)`
      ).run(galleryDir, path.join(galleryDir, 'creatordup'));
    } finally {
      dupDb.close();
    }
    expect(() => runStartupMigrations({ databasePath: dupDbPath })).toThrow(/STORAGE_VOLUME_MIGRATION_CONFLICT/);
  });

  it('MV-01: keeps Vol A online + Vol B offline_preserved / disabled readable from cache, fails closed 503 with redacted share responses, and preserves 100% of Vol B derivatives under 5-layer GC', async () => {
    const env = await initIsolatedServer({ IMAGE_DETAIL_SOURCE: 'original' });
    const volBRoot = path.join(root, 'vol-b-cold');
    const volCRoot = path.join(root, 'vol-c-disabled');
    await fs.mkdir(volBRoot, { recursive: true });
    await fs.mkdir(volCRoot, { recursive: true });

    const conn = env.databaseManager.connection;
    conn
      .prepare(
        `INSERT INTO storage_volumes (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, access_mode, sort_order)
         VALUES (2, ?, 'cold-b', 'Cold Archive B', 'local', ?, ?, 0, 1, 1, 'read_write', 1)`
      )
      .run(randomUUID(), env.normalizeVolumeRootPath(volBRoot), env.computeCanonicalRootKey(volBRoot));
    conn
      .prepare(
        `INSERT INTO storage_volumes (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, access_mode, sort_order)
         VALUES (3, ?, 'frozen-c', 'Frozen Volume C', 'local', ?, ?, 0, 0, 0, 'read_only_archive', 2)`
      )
      .run(randomUUID(), env.normalizeVolumeRootPath(volCRoot), env.computeCanonicalRootKey(volCRoot));

    // Seed Vol A (online), Vol B (will go offline), Vol C (disabled).
    const volAImg = await seedMediaInVolume(env, {
      volumeId: 1,
      volumeRoot: env.dirs.GALLERY_ROOT,
      folderPath: 'CreatorAlpha',
      filename: 'alpha-01.jpg',
      writeThumbCache: true,
      writePreviewCache: true
    });
    const volBCached = await seedMediaInVolume(env, {
      volumeId: 2,
      volumeRoot: volBRoot,
      folderPath: 'CreatorBeta',
      filename: 'beta-cached.jpg',
      writeThumbCache: true,
      writePreviewCache: true,
      cacheAgeMs: THIRTY_FIVE_DAYS_MS
    });
    const volBUncached = await seedMediaInVolume(env, {
      volumeId: 2,
      volumeRoot: volBRoot,
      folderPath: 'CreatorBeta',
      filename: 'beta-uncached.jpg',
      writeThumbCache: false,
      writePreviewCache: false
    });
    const volBDeletedExpired = await seedMediaInVolume(env, {
      volumeId: 2,
      volumeRoot: volBRoot,
      folderPath: 'CreatorBeta',
      filename: 'beta-expired-deleted.jpg',
      writeThumbCache: true,
      writePreviewCache: true,
      cacheAgeMs: THIRTY_FIVE_DAYS_MS,
      isDeleted: true,
      deletedAgeMs: THIRTY_FIVE_DAYS_MS
    });
    const volBVideoCached = await seedMediaInVolume(env, {
      volumeId: 2,
      volumeRoot: volBRoot,
      folderPath: 'CreatorBeta',
      filename: 'beta-clip.mp4',
      mediaType: 'video',
      writeThumbCache: true,
      writePreviewCache: true,
      cacheAgeMs: THIRTY_FIVE_DAYS_MS
    });
    const volBVideoUncached = await seedMediaInVolume(env, {
      volumeId: 2,
      volumeRoot: volBRoot,
      folderPath: 'CreatorBeta',
      filename: 'beta-uncached-clip.mp4',
      mediaType: 'video',
      writeThumbCache: false,
      writePreviewCache: false
    });
    const volCDisabled = await seedMediaInVolume(env, {
      volumeId: 3,
      volumeRoot: volCRoot,
      folderPath: 'CreatorGamma',
      filename: 'gamma-01.jpg',
      writeThumbCache: true,
      writePreviewCache: false,
      cacheAgeMs: THIRTY_FIVE_DAYS_MS,
      isDeleted: true,
      deletedAgeMs: THIRTY_FIVE_DAYS_MS
    });

    // Write warm .reel-remux for volBVideoCached (>35d old) and a >35d old stale remux inside its dir.
    const remuxLoc = env.getReelRemuxLocation(volBVideoCached.image);
    await fs.mkdir(path.dirname(remuxLoc.output), { recursive: true });
    await fs.writeFile(remuxLoc.output, 'synthetic-warm-remux-mp4');
    const oldTs = new Date(Date.now() - THIRTY_FIVE_DAYS_MS);
    await fs.utimes(remuxLoc.output, oldTs, oldTs);
    await env.versions.stampDerivative(remuxLoc.output, remuxLoc.version);
    await fs.utimes(env.versions.derivativeStampPath(remuxLoc.output), oldTs, oldTs);

    // Disconnect Vol B physically -> transitions to offline_preserved.
    await fs.rm(volBRoot, { recursive: true, force: true });
    env.storageService.refreshAvailability();

    // 1. /api/ready Scenario 1 (#2=B): online >= 1 && blocked === 0 -> HTTP 200 degraded_offline_volumes.
    const readyRes = await requestTestApp(env.app, 'GET', '/api/ready');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body).toMatchObject({
      ok: true,
      readiness: 'ready',
      readinessDetail: 'degraded_offline_volumes',
      writable: true,
      volumeSummary: { totalEnabled: 2, online: 1, offlinePreserved: 1, blocked: 0, writableOnline: 1, disabled: 1 }
    });

    // 2. Core read-only browsing endpoints return 200.
    expect((await requestTestApp(env.app, 'GET', '/api/feed')).status).toBe(200);
    expect((await requestTestApp(env.app, 'GET', '/api/feed/search?q=beta')).status).toBe(200);
    expect((await requestTestApp(env.app, 'GET', '/api/reels')).status).toBe(200);
    expect((await requestTestApp(env.app, 'GET', '/api/likes')).status).toBe(200);
    expect((await requestTestApp(env.app, 'GET', '/api/collections')).status).toBe(200);

    // 3. IMAGE_DETAIL_SOURCE=original: online Vol A uses /api/originals/:id; offline Vol B falls back to /previews/ WebP!
    const detailA = await requestTestApp(env.app, 'GET', `/api/posts/${volAImg.post.id}`);
    expect(detailA.status).toBe(200);
    expect((detailA.body as { previewUrl: string }).previewUrl).toBe(`/api/originals/${volAImg.image.id}`);

    const detailB = await requestTestApp(env.app, 'GET', `/api/posts/${volBCached.post.id}`);
    expect(detailB.status).toBe(200);
    expect((detailB.body as { previewUrl: string; volume: { state: string; online: boolean } }).previewUrl).toMatch(/^\/previews\//);
    expect((detailB.body as { volume: { state: string; online: boolean } }).volume).toMatchObject({
      state: 'offline_preserved',
      online: false
    });

    // 4. Cached Vol B thumbnail, preview, and .reel-remux return 200!
    const thumbVer = env.versions.imageDerivativeVersion(volBCached.image, 'thumbnail');
    const prevVer = env.versions.imageDerivativeVersion(volBCached.image, 'preview');
    expect((await requestTestApp(env.app, 'GET', `/thumbnails/${volBCached.image.thumbnail_path}?v=${thumbVer}`)).status).toBe(200);
    expect((await requestTestApp(env.app, 'GET', `/previews/${volBCached.image.preview_path}?v=${prevVer}`)).status).toBe(200);

    const warmPlayback = await requestTestApp(env.app, 'GET', `/api/reels/${volBVideoCached.post.id}/playback`);
    expect(warmPlayback.status).toBe(200);
    expect(warmPlayback.body).toMatchObject({ previewReady: true, remuxReady: true, originalUrl: null });

    const warmRemux = await requestTestApp(env.app, 'GET', `/api/reels/${volBVideoCached.post.id}/remux?v=${remuxLoc.version}`);
    expect(warmRemux.status).toBe(200);

    // 5. Uncached Vol B lazy derivative, /api/originals/:id, uncached reel playback & delete -> 503 VOLUME_OFFLINE (ZERO 500, ZERO raw paths!).
    const uncachedThumbVer = env.versions.imageDerivativeVersion(volBUncached.image, 'thumbnail');
    const coldThumb = await requestTestApp(env.app, 'GET', `/thumbnails/${volBUncached.image.thumbnail_path}?v=${uncachedThumbVer}`);
    expect(coldThumb.status).toBe(503);
    expect(coldThumb.body).toMatchObject({
      code: 'VOLUME_OFFLINE',
      volumeId: 2,
      volumeName: 'Cold Archive B',
      volumeStatus: 'offline_preserved',
      retryable: false
    });
    expect(JSON.stringify(coldThumb.body)).not.toContain(volBRoot);

    const coldOrig = await requestTestApp(env.app, 'GET', `/api/originals/${volBCached.image.id}`);
    expect(coldOrig.status).toBe(503);
    expect(coldOrig.body).toMatchObject({ code: 'VOLUME_OFFLINE', volumeId: 2, retryable: false });

    const coldVideo = await requestTestApp(env.app, 'GET', `/api/reels/${volBVideoUncached.post.id}/playback`);
    expect(coldVideo.status).toBe(503);
    expect(coldVideo.body).toMatchObject({ code: 'VOLUME_OFFLINE', volumeId: 2, retryable: false });

    // 6. Share endpoint redacts volumeId / volumeName / volumeStatus on 503!
    const { folderShareService } = await import('../src/services/folder-share-service.js');
    vi.spyOn(folderShareService, 'getFolderGrant').mockReturnValue({
      folderId: volBUncached.folder.id,
      shareLinkId: 1,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      passwordVersion: 0
    } as ReturnType<typeof folderShareService.getFolderGrant>);
    const shareCold = await requestTestApp(env.app, 'GET', `/api/share/images/${volBUncached.image.id}/thumbnail`);
    expect(shareCold.status).toBe(503);
    expect(shareCold.body).toEqual({
      code: 'VOLUME_OFFLINE',
      message: 'Media storage is temporarily offline.',
      retryable: false
    });
    expect((shareCold.body as Record<string, unknown>).volumeId).toBeUndefined();
    expect((shareCold.body as Record<string, unknown>).volumeName).toBeUndefined();

    // 7. 5-Layer GC deletes ZERO files belonging to offline Vol B or disabled Vol C (even >35d expired soft-deletes & .reel-remux)!
    const gcSummary = await env.derivativeMigrationService.cleanupStaleDerivatives();
    expect(gcSummary.deletedFiles).toBe(0);
    expect(gcSummary.deletedOrphans).toBe(0);
    expect(gcSummary.deletedReelRemuxFiles).toBe(0);

    await expect(fs.access(volBCached.thumbAbs)).resolves.toBeUndefined();
    await expect(fs.access(volBCached.previewAbs)).resolves.toBeUndefined();
    await expect(fs.access(volBDeletedExpired.thumbAbs)).resolves.toBeUndefined();
    await expect(fs.access(volBDeletedExpired.previewAbs)).resolves.toBeUndefined();
    await expect(fs.access(remuxLoc.output)).resolves.toBeUndefined();
    await expect(fs.access(volCDisabled.thumbAbs)).resolves.toBeUndefined();

    // 8. Staging fence (#6A): GET /api/admin/storage/volumes works with zero raw paths; write endpoints return 404.
    const listVolumes = await requestTestApp(env.app, 'GET', '/api/admin/storage/volumes');
    expect(listVolumes.status).toBe(200);
    expect((listVolumes.body as { volumes: unknown[] }).volumes).toHaveLength(3);
    expect(JSON.stringify(listVolumes.body)).not.toContain(root);
    const sameOrigin = { 'x-foldergram-intent': '1' };
    expect((await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes', sameOrigin, { rootPath: '/tmp/nope' })).status).toBe(404);
    expect((await requestTestApp(env.app, 'PATCH', '/api/admin/storage/volumes/2', sameOrigin, { isEnabled: false })).status).toBe(404);
    expect((await requestTestApp(env.app, 'DELETE', '/api/admin/storage/volumes/2', sameOrigin)).status).toBe(404);
    expect((await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/2/rebind', sameOrigin, { nextRootPath: '/tmp/nope' })).status).toBe(404);

    env.databaseManager.close();
  });

  it('MV-02: supports all volumes offline_preserved with /api/ready 503, /api/health 200 libraryReadable=true, cached browsing 200, and online recovery point creation', async () => {
    const env = await initIsolatedServer();
    const volAImg = await seedMediaInVolume(env, {
      volumeId: 1,
      volumeRoot: env.dirs.GALLERY_ROOT,
      folderPath: 'CreatorAlpha',
      filename: 'alpha-cached.jpg',
      writeThumbCache: true,
      writePreviewCache: true
    });

    // Disconnect primary Vol A completely after indexing.
    await fs.rm(env.dirs.GALLERY_ROOT, { recursive: true, force: true });
    env.storageService.refreshAvailability();

    // /api/ready -> 503 degraded_all_offline_readonly (#2=B Scenario 2)
    const readyRes = await requestTestApp(env.app, 'GET', '/api/ready');
    expect(readyRes.status).toBe(503);
    expect(readyRes.body).toMatchObject({
      ok: false,
      readiness: 'degraded',
      readinessDetail: 'degraded_all_offline_readonly',
      writable: false,
      volumeSummary: { totalEnabled: 1, online: 0, offlinePreserved: 1, blocked: 0 }
    });

    // /api/health -> 200 with storage.available=true & libraryReadable=true so SPA stays unlocked!
    const healthRes = await requestTestApp(env.app, 'GET', '/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body).toMatchObject({
      ok: false,
      readiness: 'degraded',
      readinessDetail: 'degraded_all_offline_readonly',
      storage: { available: true, mode: 'multi_volume' },
      capabilities: { databaseWritable: true, libraryReadable: true, libraryMutationsAllowed: false }
    });

    // /api/status + /api/feed + cached WebP thumbnail all return 200!
    const statusRes = await requestTestApp(env.app, 'GET', '/api/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toMatchObject({
      storage: { available: true },
      hasOfflineVolumes: true,
      isReadOnlyOfflineMode: true,
      hasWritableOnlineVolume: false
    });
    expect((await requestTestApp(env.app, 'GET', '/api/feed')).status).toBe(200);
    const thumbVer = env.versions.imageDerivativeVersion(volAImg.image, 'thumbnail');
    expect((await requestTestApp(env.app, 'GET', `/thumbnails/${volAImg.image.thumbnail_path}?v=${thumbVer}`)).status).toBe(200);

    // Online application recovery point succeeds while gallery volume is offline and records non-sensitive storageSummary!
    const { generateRecoveryPoint } = await import('../src/services/application-recovery-worker.js');
    const point = await generateRecoveryPoint(
      {
        backupRoot: env.dirs.BACKUP_ROOT,
        sourceDbPath: env.appConfig.databasePath,
        instanceId: 'test-mv02-instance',
        codeVersion: 'test-6a',
        configFiles: [],
        forbiddenRoots: [env.dirs.GALLERY_ROOT, env.dirs.THUMBNAILS_DIR, env.dirs.PREVIEWS_DIR]
      },
      'manual'
    );
    expect(point.status).toBe('success');
    expect(point.storageSummary).toMatchObject({
      volumeCount: 1,
      volumes: [{ id: 1, slug: 'primary', driverKind: 'local', isPrimary: true }]
    });
    expect(JSON.stringify(point.storageSummary)).not.toContain(root);

    env.databaseManager.close();
  });

  it('MV-03: keeps browsing/ready 200 when BACKUP_ROOT is offline independently, reports backupStorage.available=false with zero raw paths, and fails recovery closed', async () => {
    let missingBackupDrive: string;
    if (process.platform === 'win32') {
      missingBackupDrive = 'Q:\\CosGalleryOfflineBackupDrive\\data_backup';
    } else {
      // Simulate an unmounted/non-directory mount point on POSIX that fails closed even under root.
      const unmountedMountStub = path.join(root, 'offline-backup-mount');
      await fs.writeFile(unmountedMountStub, 'unmounted-stub');
      missingBackupDrive = path.join(unmountedMountStub, 'data_backup');
    }
    const env = await initIsolatedServer({ BACKUP_ROOT: missingBackupDrive });
    await seedMediaInVolume(env, {
      volumeId: 1,
      volumeRoot: env.dirs.GALLERY_ROOT,
      folderPath: 'CreatorAlpha',
      filename: 'alpha-01.jpg',
      writeThumbCache: true,
      writePreviewCache: true
    });
    env.storageService.refreshAvailability();

    const readyRes = await requestTestApp(env.app, 'GET', '/api/ready');
    expect(readyRes.status).toBe(200);
    const healthRes = await requestTestApp(env.app, 'GET', '/api/health');
    expect(healthRes.status).toBe(200);
    expect((healthRes.body as { storage: { backupAvailable: boolean } }).storage.backupAvailable).toBe(false);

    const diagRes = await requestTestApp(env.app, 'GET', '/api/admin/diagnostics');
    expect(diagRes.status).toBe(200);
    expect(diagRes.body).toMatchObject({
      backupStorage: { available: false, sanitizedReason: expect.any(String) }
    });
    const diagText = JSON.stringify(diagRes.body);
    expect(diagText).not.toContain(root);
    expect(diagText).not.toMatch(/[A-Za-z]:\\\\/);

    const { validateRecoveryRoot } = await import('../src/services/application-recovery-worker.js');
    let recoveryErr: unknown = null;
    try {
      validateRecoveryRoot({
        backupRoot: missingBackupDrive,
        sourceDbPath: env.appConfig.databasePath,
        instanceId: 'test-mv03',
        codeVersion: 'test-6a',
        configFiles: [],
        forbiddenRoots: [env.dirs.GALLERY_ROOT]
      });
    } catch (error) {
      recoveryErr = error;
    }
    expect(recoveryErr).toMatchObject({ code: 'RECOVERY_BACKUP_ROOT_UNAVAILABLE' });

    env.databaseManager.close();
  });

  it('#4=B: preserves getReelOriginalVersion and hits DB-persisted legacy_gallery_root .reel-remux across drive-letter changes (never runtime appConfig.galleryRoot)', async () => {
    const env = await initIsolatedServer();
    const conn = env.databaseManager.connection;
    const legacyRoot = env.dirs.GALLERY_ROOT;
    const libraryId = randomUUID();
    conn
      .prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)')
      .run(
        LIBRARY_IDENTITY_SETTING_KEY,
        JSON.stringify({ version: 1, libraryId, createdAt: new Date().toISOString(), canonicalRoot: legacyRoot, anchorFolders: [] })
      );

    const video = await seedMediaInVolume(env, {
      volumeId: 1,
      volumeRoot: legacyRoot,
      folderPath: 'CreatorVideo',
      filename: 'clip.mp4',
      mediaType: 'video',
      writeThumbCache: true,
      writePreviewCache: true
    });

    const origVersionBefore = env.getReelOriginalVersion(video.image);

    // Pre-create a pre-000034 legacy .reel-remux keyed on legacyRoot (stored in storage_volumes.legacy_gallery_root).
    const candidatesBefore = env.getReelRemuxCandidateLocations(video.image);
    const legacyCandidate = candidatesBefore.find((c) => c.namespace === legacyRoot);
    expect(legacyCandidate).toBeDefined();
    await fs.mkdir(path.dirname(legacyCandidate!.output), { recursive: true });
    await fs.writeFile(legacyCandidate!.output, 'legacy-remux-bytes');
    const oldTs = new Date(Date.now() - THIRTY_FIVE_DAYS_MS);
    await fs.utimes(legacyCandidate!.output, oldTs, oldTs);
    await env.versions.stampDerivative(legacyCandidate!.output, legacyCandidate!.version);
    await fs.utimes(env.versions.derivativeStampPath(legacyCandidate!.output), oldTs, oldTs);

    // Simulate drive letter / path change: update storage_volumes.root_path AND mutate runtime appConfig.galleryRoot,
    // while storage_volumes.legacy_gallery_root remains immutable.
    const movedRoot = path.join(root, 'vol-a-rebound-drive');
    await fs.rename(legacyRoot, movedRoot);
    conn
      .prepare('UPDATE storage_volumes SET root_path = ?, canonical_root_key = ?, last_applied_env_root = ? WHERE id = 1')
      .run(env.normalizeVolumeRootPath(movedRoot), env.computeCanonicalRootKey(movedRoot), env.normalizeVolumeRootPath(movedRoot));
    (env.appConfig as { galleryRoot: string }).galleryRoot = movedRoot;
    env.clearReelSourceVersionCache();

    // Hard Req #4=B (2): getReelOriginalVersion stays identical!
    expect(env.getReelOriginalVersion(video.image)).toBe(origVersionBefore);

    // Hard Req #4=B (1): candidates include primary(libraryId) + DB legacy_gallery_root, NEVER mutable movedRoot!
    const candidatesAfter = env.getReelRemuxCandidateLocations(video.image);
    expect(candidatesAfter[0]!.namespace).toBe(libraryId);
    expect(candidatesAfter.some((c) => c.namespace === legacyRoot)).toBe(true);
    expect(candidatesAfter.some((c) => c.namespace === movedRoot)).toBe(false);

    // Dual-key warm read hits the legacy-keyed .reel-remux with HTTP 200!
    const playback = await requestTestApp(env.app, 'GET', `/api/reels/${video.post.id}/playback`);
    expect(playback.status).toBe(200);
    expect(playback.body).toMatchObject({
      remuxReady: true,
      remuxUrl: `/api/reels/${video.post.id}/remux?v=${legacyCandidate!.version}`
    });
    const remuxRes = await requestTestApp(env.app, 'GET', `/api/reels/${video.post.id}/remux?v=${legacyCandidate!.version}`);
    expect(remuxRes.status).toBe(200);

    // Dual-key GC retains the >35d legacy-keyed .reel-remux (0 deletions)!
    const gcSummary = await env.derivativeMigrationService.cleanupStaleDerivatives();
    expect(gcSummary.deletedReelRemuxFiles).toBe(0);
    await expect(fs.access(legacyCandidate!.output)).resolves.toBeUndefined();

    env.databaseManager.close();
  });

  it('enforces topology disk-root/offline-lexical-overlap rejection and smooth v2 anchor offline->online reconnect self-heal', async () => {
    const env = await initIsolatedServer();
    const { validateStorageTopologyV2 } = await import('../src/services/storage-topology-validator.js');

    // 1. Disk root forbidden + offline lexical overlap detected without touching unmounted drives.
    const diskRoot = process.platform === 'win32' ? 'G:\\' : '/';
    const offlineVolA = process.platform === 'win32' ? 'Z:\\SyntheticVolA' : '/nonexistent-mv-vol-a';
    const offlineVolB = process.platform === 'win32' ? 'Z:\\SyntheticVolA\\NestedSub' : '/nonexistent-mv-vol-a/nested';
    const topo = validateStorageTopologyV2({
      volumes: [
        { volumeId: 1, slug: 'root-bad', label: 'DiskRoot', rootPath: diskRoot, isEnabled: true },
        { volumeId: 2, slug: 'off-a', label: 'OffA', rootPath: offlineVolA, isEnabled: true },
        { volumeId: 3, slug: 'off-b', label: 'OffB', rootPath: offlineVolB, isEnabled: true }
      ],
      dataRoot: env.dirs.DATA_ROOT,
      dbDir: env.dirs.DB_DIR,
      thumbnailsDir: env.dirs.THUMBNAILS_DIR,
      previewsDir: env.dirs.PREVIEWS_DIR,
      privateDir: path.join(env.dirs.DATA_ROOT, 'private'),
      catalogDir: path.join(env.dirs.DATA_ROOT, 'catalog'),
      scanErrorReportDir: env.appConfig.scanErrorReportDir,
      backupRoot: env.dirs.BACKUP_ROOT
    });
    expect(topo.issues.some((i) => i.code === 'STORAGE_TOPOLOGY_DISK_ROOT_FORBIDDEN')).toBe(true);
    expect(
      topo.issues.some(
        (i) => i.code === 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT' && i.volumeIds?.includes(2) && i.volumeIds?.includes(3)
      )
    ).toBe(true);

    // 2. v2 anchor offline_preserved -> online reconnect smoothly refreshes dev/ino hint instead of blocking!
    const conn = env.databaseManager.connection;
    const libraryId = randomUUID();
    const vol2Uuid = randomUUID();
    const vol2Root = path.join(root, 'vol-2-reconnect');
    await fs.mkdir(path.join(vol2Root, 'CreatorV2'), { recursive: true });
    await fs.writeFile(
      path.join(vol2Root, env.LIBRARY_IDENTITY_FILE_NAME),
      JSON.stringify({ version: 2, libraryId, volumeUuid: vol2Uuid, createdAt: new Date().toISOString() })
    );
    conn
      .prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)')
      .run(
        LIBRARY_IDENTITY_SETTING_KEY,
        JSON.stringify({ version: 1, libraryId, createdAt: new Date().toISOString(), canonicalRoot: env.dirs.GALLERY_ROOT, anchorFolders: [] })
      );
    conn
      .prepare(
        `INSERT INTO storage_volumes (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, access_mode, identity_meta_json, sort_order)
         VALUES (2, ?, 'vol-2', 'Reconnect Disk', 'local', ?, ?, 0, 1, 1, 'read_write', ?, 1)`
      )
      .run(
        vol2Uuid,
        env.normalizeVolumeRootPath(vol2Root),
        env.computeCanonicalRootKey(vol2Root),
        JSON.stringify({ anchorVersion: 2, volumeHint: { dev: '99999999', ino: '88888888' } })
      );
    await seedMediaInVolume(env, {
      volumeId: 2,
      volumeRoot: vol2Root,
      folderPath: 'CreatorV2',
      filename: 'v2-01.jpg',
      writeThumbCache: true
    });

    // Disconnect vol2Root -> probe records offline_preserved.
    const backupCopy = path.join(root, 'vol-2-stashed');
    await fs.rename(vol2Root, backupCopy);
    const snapOffline = env.volumeRegistryService.probeSnapshot(conn);
    expect(snapOffline.volumes.find((v) => v.volume.id === 2)?.state).toBe('offline_preserved');

    // Recreate vol2Root (new inode!) with the same v2 anchor & folder -> smooth reconnect!
    await fs.cp(backupCopy, vol2Root, { recursive: true });
    const snapOnline = env.volumeRegistryService.probeSnapshot(conn);
    const vol2Online = snapOnline.volumes.find((v) => v.volume.id === 2);
    expect(vol2Online?.state).toBe('online_verified');
    expect(vol2Online?.online).toBe(true);

    // Confirm refreshed dev/ino persisted in storage_volumes.identity_meta_json.
    const metaRow = conn.prepare('SELECT identity_meta_json FROM storage_volumes WHERE id = 2').get() as { identity_meta_json: string };
    const refreshedMeta = JSON.parse(metaRow.identity_meta_json) as { volumeHint?: { ino?: string } };
    expect(refreshedMeta.volumeHint?.ino).not.toBe('88888888');

    env.databaseManager.close();
  });
});
