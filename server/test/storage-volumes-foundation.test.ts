import { createHash, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import sharp from 'sharp';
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
    await fs.rm(path.join(through033Dir, '000035_archive_fulfillments_local_work_index.sql'));
    await fs.rm(path.join(through033Dir, '000036_post_wave6_rsi_indexes_and_source_reuse.sql'));
    await fs.rm(path.join(through033Dir, '000037_local_advertisement_rules.sql'));
    await fs.rm(path.join(through033Dir, '000038_post_pr34_rsi_json_safety_and_indexes.sql'));
    await fs.rm(path.join(through033Dir, '000039_upstream_update_radar.sql'));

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

    // 8. Admin storage volume API (#6C opened): GET returns 3 volumes with zero raw host paths; write endpoints enforce validation & non-empty guards instead of 404.
    const listVolumes = await requestTestApp(env.app, 'GET', '/api/admin/storage/volumes');
    expect(listVolumes.status).toBe(200);
    expect((listVolumes.body as { volumes: unknown[] }).volumes).toHaveLength(3);
    expect(JSON.stringify(listVolumes.body)).not.toContain(root);
    const sameOrigin = { 'x-foldergram-intent': '1' };
    expect((await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes', sameOrigin, { displayName: 'Bad', rootPath: '/tmp/nope' })).status).not.toBe(404);
    expect((await requestTestApp(env.app, 'DELETE', '/api/admin/storage/volumes/2', sameOrigin)).status).toBe(409);
    expect((await requestTestApp(env.app, 'POST', '/api/admin/storage/volumes/2/rebind/preflight', sameOrigin, { newRootPath: path.join(root, 'missing-target') })).status).toBe(200);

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

  it('W6-21-01: enforces O(1) verified physical lease (zero readdirSync on steady-state hot path) and immediately blocks runtime/mid-GC/cold-start wrong-disk swaps across originals, lazy derivatives, Reels originals, and stale derivative GC', async () => {
    const env = await initIsolatedServer();
    const conn = env.databaseManager.connection;
    const libraryId = randomUUID();
    const primaryRow = conn.prepare('SELECT volume_uuid FROM storage_volumes WHERE id = 1').get() as { volume_uuid: string };
    const primaryUuid = primaryRow.volume_uuid;

    const validJpeg = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 140, b: 220 } }
    })
      .jpeg({ quality: 85 })
      .toBuffer();
    const wrongJpeg = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 220, g: 30, b: 30 } }
    })
      .jpeg({ quality: 85 })
      .toBuffer();

    const okMedia = await seedMediaInVolume(env, {
      volumeId: 1,
      volumeRoot: env.dirs.GALLERY_ROOT,
      folderPath: 'CreatorAlpha',
      filename: 'ok.jpg',
      writeSource: false,
      writeThumbCache: true,
      writePreviewCache: true
    });
    const uncachedMedia = await seedMediaInVolume(env, {
      volumeId: 1,
      volumeRoot: env.dirs.GALLERY_ROOT,
      folderPath: 'CreatorAlpha',
      filename: 'uncached.jpg',
      writeSource: false,
      writeThumbCache: false,
      writePreviewCache: false
    });
    const reelMedia = await seedMediaInVolume(env, {
      volumeId: 1,
      volumeRoot: env.dirs.GALLERY_ROOT,
      folderPath: 'CreatorAlpha',
      filename: 'clip.mp4',
      mediaType: 'video',
      writeSource: true,
      writeThumbCache: true,
      writePreviewCache: true
    });
    const agedDeleted = await seedMediaInVolume(env, {
      volumeId: 1,
      volumeRoot: env.dirs.GALLERY_ROOT,
      folderPath: 'CreatorAlpha',
      filename: 'aged-deleted.jpg',
      writeSource: false,
      writeThumbCache: true,
      writePreviewCache: false,
      cacheAgeMs: THIRTY_FIVE_DAYS_MS,
      isDeleted: true,
      deletedAgeMs: THIRTY_FIVE_DAYS_MS
    });

    await fs.mkdir(path.dirname(okMedia.absolutePath), { recursive: true });
    await fs.writeFile(okMedia.absolutePath, validJpeg);
    await fs.writeFile(uncachedMedia.absolutePath, validJpeg);
    const okStat = await fs.stat(okMedia.absolutePath);
    const uncachedStat = await fs.stat(uncachedMedia.absolutePath);
    conn.prepare('UPDATE images SET file_size = ?, mtime_ms = ? WHERE id = ?').run(okStat.size, okStat.mtimeMs, okMedia.image.id);
    conn.prepare('UPDATE images SET file_size = ?, mtime_ms = ? WHERE id = ?').run(uncachedStat.size, uncachedStat.mtimeMs, uncachedMedia.image.id);

    // Write genuine v2 anchor and record verified identity baseline on Vol 1.
    await fs.writeFile(
      path.join(env.dirs.GALLERY_ROOT, env.LIBRARY_IDENTITY_FILE_NAME),
      JSON.stringify({ version: 2, libraryId, volumeUuid: primaryUuid, createdAt: new Date().toISOString() })
    );
    const rootStat = await fs.lstat(env.dirs.GALLERY_ROOT, { bigint: true });
    const creatorStat = await fs.lstat(path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha'), { bigint: true });
    conn
      .prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)')
      .run(
        LIBRARY_IDENTITY_SETTING_KEY,
        JSON.stringify({
          version: 1,
          libraryId,
          createdAt: new Date().toISOString(),
          canonicalRoot: env.dirs.GALLERY_ROOT,
          volumeHint: { dev: rootStat.dev.toString(), ino: rootStat.ino.toString() },
          anchorFolders: [{ folderPath: 'CreatorAlpha', dev: creatorStat.dev.toString(), ino: creatorStat.ino.toString() }]
        })
      );
    conn
      .prepare('UPDATE storage_volumes SET identity_meta_json = ? WHERE id = 1')
      .run(
        JSON.stringify({
          anchorVersion: 2,
          volumeHint: { dev: rootStat.dev.toString(), ino: rootStat.ino.toString() },
          anchorFolders: [{ folderPath: 'CreatorAlpha', dev: creatorStat.dev.toString(), ino: creatorStat.ino.toString() }]
        })
      );

    // 1. Prime verified lease via full preflight.
    const verifiedSnap = env.volumeRegistryService.probeSnapshot(conn, { fullIdentityPreflight: true, readOnlyProbe: false });
    expect(verifiedSnap.volumes.find((v) => v.volume.id === 1)?.state).toBe('online_verified');

    // 2. Steady-state hot path MUST reuse O(1) physical lease with ZERO fs.readdirSync calls!
    const readdirSpy = vi.spyOn(fsSync, 'readdirSync');
    for (let i = 0; i < 3; i += 1) {
      const origRes = await requestTestApp(env.app, 'GET', `/api/originals/${okMedia.image.id}`);
      expect(origRes.status).toBe(200);
      expect(Number(origRes.headers.get('content-length'))).toBe(validJpeg.length);
      expect(origRes.body).toBe(validJpeg.toString('utf8'));
      expect(env.volumeRegistryService.verifyVolumeOnlineUnderLock(conn, 1)).toBe(true);
      expect(env.volumeRegistryService.probeSnapshot(conn, { fullIdentityPreflight: false }).volumes[0]?.state).toBe('online_verified');
    }
    expect(readdirSpy).not.toHaveBeenCalled();
    readdirSpy.mockRestore();

    // 3. Runtime hot-swap: move genuine Vol 1 away and place a DIFFERENT disk at the exact same path!
    const genuineStash = path.join(root, 'vol-a-genuine-stash');
    await fs.rename(env.dirs.GALLERY_ROOT, genuineStash);
    await fs.mkdir(path.join(env.dirs.GALLERY_ROOT, 'CreatorAlpha'), { recursive: true });
    await fs.writeFile(
      path.join(env.dirs.GALLERY_ROOT, env.LIBRARY_IDENTITY_FILE_NAME),
      JSON.stringify({ version: 2, libraryId, volumeUuid: randomUUID(), createdAt: new Date().toISOString() })
    );
    await fs.writeFile(okMedia.absolutePath, wrongJpeg);
    await fs.writeFile(uncachedMedia.absolutePath, wrongJpeg);
    await fs.writeFile(reelMedia.absolutePath, 'wrong-disk-video-bytes');

    // WITHOUT calling fullIdentityPreflight=true first, BOTH fast probes MUST detect lease break & block!
    const fastBlockedDefault = env.volumeRegistryService.probeSnapshot(conn, { fullIdentityPreflight: false });
    expect(fastBlockedDefault.volumes[0]?.state).toBe('identity_mismatch_blocked');
    expect(fastBlockedDefault.volumes[0]?.online).toBe(false);
    expect(fastBlockedDefault.volumes[0]?.blocked).toBe(true);

    const fastBlockedStatus = env.volumeRegistryService.probeSnapshot(conn, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: false,
      readOnlyProbe: true
    });
    expect(fastBlockedStatus.volumes[0]?.state).toBe('identity_mismatch_blocked');
    expect(fastBlockedStatus.volumes[0]?.online).toBe(false);

    // Originals, lazy derivatives, and Reels originals MUST return 409 VOLUME_IDENTITY_BLOCKED (ZERO wrong bytes)!
    const origWrong = await requestTestApp(env.app, 'GET', `/api/originals/${okMedia.image.id}`);
    expect(origWrong.status).toBe(409);
    expect(origWrong.body).toMatchObject({ code: 'VOLUME_IDENTITY_BLOCKED' });
    expect(origWrong.body).not.toBe(wrongJpeg.toString('utf8'));

    const lazyWrong = await requestTestApp(env.app, 'GET', `/thumbnails/${uncachedMedia.image.thumbnail_path}`);
    expect(lazyWrong.status).toBe(409);
    expect(lazyWrong.body).toMatchObject({ code: 'VOLUME_IDENTITY_BLOCKED' });
    await expect(fs.access(uncachedMedia.thumbAbs)).rejects.toThrow();

    const reelOrigVer = env.getReelOriginalVersion(reelMedia.image);
    const reelOrigWrong = await requestTestApp(env.app, 'GET', `/api/reels/${reelMedia.post.id}/original?v=${reelOrigVer}`);
    expect(reelOrigWrong.status).toBe(409);
    expect(reelOrigWrong.body).toMatchObject({ code: 'VOLUME_IDENTITY_BLOCKED' });

    // Stale derivative GC MUST delete 0 files and preserve Vol 1's aged soft-deleted derivative + stamp!
    const gcWhileSwapped = await env.derivativeMigrationService.cleanupStaleDerivatives();
    expect(gcWhileSwapped.deletedFiles).toBe(0);
    expect(gcWhileSwapped.deletedOrphans).toBe(0);
    await expect(fs.access(agedDeleted.thumbAbs)).resolves.toBeUndefined();
    await expect(fs.access(env.versions.derivativeStampPath(agedDeleted.thumbAbs))).resolves.toBeUndefined();

    // 4. Cold-start with wrong disk already mounted (no prior lease) MUST also fail closed immediately!
    env.volumeRegistryService.resetForTest(conn);
    const coldStartOrig = await requestTestApp(env.app, 'GET', `/api/originals/${okMedia.image.id}`);
    expect(coldStartOrig.status).toBe(409);
    expect(coldStartOrig.body).toMatchObject({ code: 'VOLUME_IDENTITY_BLOCKED' });

    // 5. Mid-GC hot-swap: Vol 1 passes GC entry preflight, then wrong disk is swapped BEFORE in-lock unlink!
    const wrongStash = path.join(root, 'vol-a-wrong-stash');
    await fs.rename(env.dirs.GALLERY_ROOT, wrongStash);
    await fs.rename(genuineStash, env.dirs.GALLERY_ROOT);
    env.volumeRegistryService.resetForTest(conn);
    expect(env.volumeRegistryService.probeSnapshot(conn, { fullIdentityPreflight: true }).volumes[0]?.state).toBe('online_verified');

    const origVerifyUnderLock = env.volumeRegistryService.verifyVolumeOnlineUnderLock.bind(env.volumeRegistryService);
    let swappedMidGc = false;
    const lockSpy = vi.spyOn(env.volumeRegistryService, 'verifyVolumeOnlineUnderLock').mockImplementation((db, volId) => {
      if (!swappedMidGc && volId === 1) {
        swappedMidGc = true;
        fsSync.renameSync(env.dirs.GALLERY_ROOT, genuineStash);
        fsSync.renameSync(wrongStash, env.dirs.GALLERY_ROOT);
      }
      return origVerifyUnderLock(db, volId);
    });
    const midGcSummary = await env.derivativeMigrationService.cleanupStaleDerivatives();
    lockSpy.mockRestore();
    expect(swappedMidGc).toBe(true);
    expect(midGcSummary.deletedFiles).toBe(0);
    await expect(fs.access(agedDeleted.thumbAbs)).resolves.toBeUndefined();
    await expect(fs.access(env.versions.derivativeStampPath(agedDeleted.thumbAbs))).resolves.toBeUndefined();

    env.databaseManager.close();
  });

  it('W6-21-02: deterministic offline_preserved -> replug valid v2 anchor (changed dev/ino) -> interleaved fast probes -> full probes self-heals reliably while blocking genuine online hot-swap wrong disks', async () => {
    const env = await initIsolatedServer();
    const conn = env.databaseManager.connection;
    const libraryId = randomUUID();
    const vol2Uuid = randomUUID();
    const vol2Root = path.join(root, 'vol-2-interleave');
    await fs.mkdir(path.join(vol2Root, 'CreatorV2'), { recursive: true });
    await fs.writeFile(
      path.join(vol2Root, env.LIBRARY_IDENTITY_FILE_NAME),
      JSON.stringify({ version: 2, libraryId, volumeUuid: vol2Uuid, createdAt: new Date().toISOString() })
    );
    const initialVol2Stat = await fs.lstat(vol2Root, { bigint: true });
    const initialCreatorStat = await fs.lstat(path.join(vol2Root, 'CreatorV2'), { bigint: true });

    conn
      .prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)')
      .run(
        LIBRARY_IDENTITY_SETTING_KEY,
        JSON.stringify({ version: 1, libraryId, createdAt: new Date().toISOString(), canonicalRoot: env.dirs.GALLERY_ROOT, anchorFolders: [] })
      );
    conn
      .prepare(
        `INSERT INTO storage_volumes (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, access_mode, identity_meta_json, sort_order)
         VALUES (2, ?, 'vol-2', 'Interleave Disk', 'local', ?, ?, 0, 1, 1, 'read_write', ?, 1)`
      )
      .run(
        vol2Uuid,
        env.normalizeVolumeRootPath(vol2Root),
        env.computeCanonicalRootKey(vol2Root),
        JSON.stringify({
          anchorVersion: 2,
          volumeHint: { dev: initialVol2Stat.dev.toString(), ino: initialVol2Stat.ino.toString() },
          anchorFolders: [{ folderPath: 'CreatorV2', dev: initialCreatorStat.dev.toString(), ino: initialCreatorStat.ino.toString() }]
        })
      );
    await seedMediaInVolume(env, {
      volumeId: 2,
      volumeRoot: vol2Root,
      folderPath: 'CreatorV2',
      filename: 'v2-photo.jpg',
      writeThumbCache: true
    });

    // Step 1: Verified online baseline.
    const initialSnap = env.volumeRegistryService.probeSnapshot(conn, { fullIdentityPreflight: true, readOnlyProbe: false });
    expect(initialSnap.volumes.find((v) => v.volume.id === 2)?.state).toBe('online_verified');

    // Step 2: Unplug -> offline_preserved.
    const vol2Stash = path.join(root, 'vol-2-offline-stash');
    await fs.rename(vol2Root, vol2Stash);
    const offlineSnap = env.volumeRegistryService.probeSnapshot(conn, { fullIdentityPreflight: true, readOnlyProbe: true });
    expect(offlineSnap.volumes.find((v) => v.volume.id === 2)?.state).toBe('offline_preserved');

    // Step 3: Replug with brand-new directory inode (dev/ino changed) & valid v2 anchor.
    await fs.cp(vol2Stash, vol2Root, { recursive: true });
    const repluggedStat = await fs.lstat(vol2Root, { bigint: true });
    expect(repluggedStat.ino).not.toBe(initialVol2Stat.ino);

    // Step 4: Deterministic interleaving!
    // 4a. Non-security fast status probe MUST NOT clobber offline_preserved or claim online_verified.
    const interleavedStatus = env.volumeRegistryService.probeSnapshot(conn, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: false,
      readOnlyProbe: true
    });
    expect(interleavedStatus.volumes.find((v) => v.volume.id === 2)?.state).not.toBe('online_verified');

    // 4b. Fast media probe (requireVerifiedIdentity=true, readOnlyProbe=true) escalates & self-heals using preserved wasPreviouslyOffline!
    const interleavedMedia = env.volumeRegistryService.probeSnapshot(conn, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: true,
      readOnlyProbe: true
    });
    expect(interleavedMedia.volumes.find((v) => v.volume.id === 2)?.state).toBe('online_verified');

    // 4c. Full identity probe #1 (readOnlyProbe=false) persists refreshed volumeHint + anchorFolders to DB and stays online_verified!
    const fullProbe1 = env.volumeRegistryService.probeSnapshot(conn, {
      fullIdentityPreflight: true,
      readOnlyProbe: false
    });
    expect(fullProbe1.volumes.find((v) => v.volume.id === 2)?.state).toBe('online_verified');

    // 4d. Full identity probe #2 (wasPreviouslyOffline=false) AND simulated restart (resetForTest) BOTH stay online_verified!
    const fullProbe2 = env.volumeRegistryService.probeSnapshot(conn, {
      fullIdentityPreflight: true,
      readOnlyProbe: true
    });
    expect(fullProbe2.volumes.find((v) => v.volume.id === 2)?.state).toBe('online_verified');

    const persistedMeta = JSON.parse(
      (conn.prepare('SELECT identity_meta_json FROM storage_volumes WHERE id = 2').get() as { identity_meta_json: string }).identity_meta_json
    ) as { volumeHint?: { ino?: string }; anchorFolders?: Array<{ ino?: string }> };
    expect(persistedMeta.volumeHint?.ino).toBe(repluggedStat.ino.toString());
    expect(persistedMeta.anchorFolders?.[0]?.ino).not.toBe(initialCreatorStat.ino.toString());

    env.volumeRegistryService.resetForTest(conn);
    const afterRestart = env.volumeRegistryService.probeSnapshot(conn, { fullIdentityPreflight: true, readOnlyProbe: true });
    expect(afterRestart.volumes.find((v) => v.volume.id === 2)?.state).toBe('online_verified');

    // Step 5: Online hot-swap (WITHOUT offline_preserved) to a wrong disk (and even to a cloned-UUID different-inode disk!) MUST block!
    const onlineHotSwapStash = path.join(root, 'vol-2-hotswap-stash');
    await fs.rename(vol2Root, onlineHotSwapStash);
    await fs.cp(onlineHotSwapStash, vol2Root, { recursive: true }); // Different inode, same v2 anchor, NO offline transition!
    const hotSwapFast = env.volumeRegistryService.probeSnapshot(conn, { fullIdentityPreflight: false, requireVerifiedIdentity: true });
    expect(hotSwapFast.volumes.find((v) => v.volume.id === 2)?.state).toBe('identity_mismatch_blocked');
    const hotSwapFull = env.volumeRegistryService.probeSnapshot(conn, { fullIdentityPreflight: true, readOnlyProbe: true });
    expect(hotSwapFull.volumes.find((v) => v.volume.id === 2)?.state).toBe('identity_mismatch_blocked');

    // Step 6: Offline -> replug WRONG-UUID disk MUST also block!
    await fs.rm(vol2Root, { recursive: true, force: true });
    expect(env.volumeRegistryService.probeSnapshot(conn, { fullIdentityPreflight: true }).volumes.find((v) => v.volume.id === 2)?.state).toBe('offline_preserved');
    await fs.mkdir(path.join(vol2Root, 'CreatorV2'), { recursive: true });
    await fs.writeFile(
      path.join(vol2Root, env.LIBRARY_IDENTITY_FILE_NAME),
      JSON.stringify({ version: 2, libraryId, volumeUuid: randomUUID(), createdAt: new Date().toISOString() })
    );
    const wrongReplug = env.volumeRegistryService.probeSnapshot(conn, { fullIdentityPreflight: true });
    expect(wrongReplug.volumes.find((v) => v.volume.id === 2)?.state).toBe('identity_mismatch_blocked');

    env.databaseManager.close();
  });

  it('W6-21-03: allows normal first-time backup, then blocks unmounted writable mountpoint directories and foreign disks until original backup medium returns (plus optional distinct-mount check)', async () => {
    const env = await initIsolatedServer();
    const { generateRecoveryPoint, validateRecoveryRoot } = await import('../src/services/application-recovery-worker.js');
    const { probeBackupStorageReadOnly } = await import('../src/services/volume-registry-service.js');
    const {
      BACKUP_ROOT_IDENTITY_FILENAME,
      BACKUP_TARGET_BINDING_FILENAME,
      verifyBackupTargetMedium
    } = await import('../src/services/backup-target-identity.js');

    const recoveryOpts = {
      backupRoot: env.dirs.BACKUP_ROOT,
      sourceDbPath: env.appConfig.databasePath,
      instanceId: 'test-w6-21-03',
      codeVersion: 'test-6a',
      configFiles: [],
      forbiddenRoots: [env.dirs.GALLERY_ROOT, env.dirs.THUMBNAILS_DIR, env.dirs.PREVIEWS_DIR]
    };

    // 1. Normal first-time backup on a fresh writable directory succeeds and writes paired identity markers (leaving gallery.sqlite untouched).
    expect(probeBackupStorageReadOnly(env.dirs.BACKUP_ROOT).available).toBe(true);
    expect(() => validateRecoveryRoot(recoveryOpts)).not.toThrow();

    const dbBytesBefore = await fs.readFile(env.appConfig.databasePath);
    const point = await generateRecoveryPoint(recoveryOpts, 'manual');
    expect(point.status).toBe('success');
    const dbBytesAfter = await fs.readFile(env.appConfig.databasePath);
    expect(dbBytesAfter.equals(dbBytesBefore)).toBe(true);

    await expect(fs.access(path.join(env.dirs.BACKUP_ROOT, BACKUP_ROOT_IDENTITY_FILENAME))).resolves.toBeUndefined();
    await expect(fs.access(path.join(env.dirs.DB_DIR, BACKUP_TARGET_BINDING_FILENAME))).resolves.toBeUndefined();

    // 2. Simulate Linux/Docker removable backup disk unmount leaving an EMPTY WRITABLE host directory at BACKUP_ROOT!
    const backupDiskStash = path.join(root, 'backup-disk-stashed');
    await fs.rename(env.dirs.BACKUP_ROOT, backupDiskStash);
    await fs.mkdir(env.dirs.BACKUP_ROOT, { recursive: true });

    const probeUnmounted = probeBackupStorageReadOnly(env.dirs.BACKUP_ROOT);
    expect(probeUnmounted.available).toBe(false);
    expect(probeUnmounted.sanitizedReason).toBeTruthy();
    expect(probeUnmounted.sanitizedReason).not.toContain(root);

    let unmountErr: unknown = null;
    try {
      validateRecoveryRoot(recoveryOpts);
    } catch (error) {
      unmountErr = error;
    }
    expect(unmountErr).toMatchObject({ code: 'RECOVERY_BACKUP_ROOT_UNAVAILABLE' });

    // 3. Simulate a DIFFERENT backup medium mounted at BACKUP_ROOT (mismatched backupRootId).
    await fs.writeFile(
      path.join(env.dirs.BACKUP_ROOT, BACKUP_ROOT_IDENTITY_FILENAME),
      JSON.stringify({ version: 1, backupRootId: randomUUID(), createdAt: new Date().toISOString() })
    );
    expect(probeBackupStorageReadOnly(env.dirs.BACKUP_ROOT).available).toBe(false);
    expect(() => validateRecoveryRoot(recoveryOpts)).toThrow();

    // 4. Replug the genuine backup medium -> both read-only probe and validateRecoveryRoot succeed again!
    await fs.rm(env.dirs.BACKUP_ROOT, { recursive: true, force: true });
    await fs.rename(backupDiskStash, env.dirs.BACKUP_ROOT);
    expect(probeBackupStorageReadOnly(env.dirs.BACKUP_ROOT).available).toBe(true);
    expect(() => validateRecoveryRoot(recoveryOpts)).not.toThrow();

    // 5. Optional BACKUP_ROOT_REQUIRE_MOUNT=true (distinct-mount check before even the first backup).
    const freshUnboundRoot = path.join(root, 'fresh-unbound-backup');
    await fs.mkdir(freshUnboundRoot, { recursive: true });
    const sameDevBlock = verifyBackupTargetMedium({
      backupRoot: freshUnboundRoot,
      dbDir: path.join(root, 'fresh-unbound-db'),
      requireDistinctMount: true,
      platform: 'linux',
      statSyncFn: () => ({ dev: 2049n })
    });
    expect(sameDevBlock.ok).toBe(false);
    expect(sameDevBlock.code).toBe('RECOVERY_BACKUP_ROOT_UNAVAILABLE');
    expect(sameDevBlock.sanitizedReason).toMatch(/root filesystem/i);

    const distinctDevAllow = verifyBackupTargetMedium({
      backupRoot: freshUnboundRoot,
      dbDir: path.join(root, 'fresh-unbound-db'),
      requireDistinctMount: true,
      platform: 'linux',
      statSyncFn: (target) => ({ dev: target === '/' ? 2049n : 2065n })
    });
    expect(distinctDevAllow.ok).toBe(true);

    env.databaseManager.close();
  });

  it('Governance #1: authoritatively enforces single-volume canonical creator ownership and full Unicode NFKC/case-folding directory occupation uniqueness', async () => {
    const env = await initIsolatedServer();
    const conn = env.databaseManager.connection;
    const {
      assertCreatorVolumeInvariants,
      assertNoActiveCreatorFolderCaseDuplicates,
      normalizeCreatorFolderOccupationKey
    } = await import('../src/db/storage-volume-bootstrap.js');
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');

    // Full Unicode NFKC + non-ASCII case normalization (beyond SQLite ASCII-only LOWER()).
    expect(normalizeCreatorFolderOccupationKey('Café')).toBe(normalizeCreatorFolderOccupationKey('café'));
    expect(normalizeCreatorFolderOccupationKey('Café')).toBe(normalizeCreatorFolderOccupationKey('Cafe\u0301'));
    expect(normalizeCreatorFolderOccupationKey('Ａlpha')).toBe(normalizeCreatorFolderOccupationKey('alpha'));

    const vol2Root = path.join(root, 'vol-2-gov1');
    await fs.mkdir(vol2Root, { recursive: true });
    conn
      .prepare(
        `INSERT INTO storage_volumes (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, access_mode, sort_order)
         VALUES (2, ?, 'vol-2', 'Vol 2', 'local', ?, ?, 0, 1, 1, 'read_write', 1)`
      )
      .run(randomUUID(), env.normalizeVolumeRootPath(vol2Root), env.computeCanonicalRootKey(vol2Root));

    const now = new Date().toISOString();
    const c1 = Number(
      conn
        .prepare("INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at) VALUES ('CreatorOne', 'creatorone', 'manual', 'seed-c1', 1, ?, ?)")
        .run(now, now).lastInsertRowid
    );
    const c2 = Number(
      conn
        .prepare("INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at) VALUES ('CreatorTwo', 'creatortwo', 'manual', 'seed-c2', 1, ?, ?)")
        .run(now, now).lastInsertRowid
    );

    const f1 = env.repositories.folderRepository.upsert({ slug: 'cafe-upper', name: 'Café', folderPath: 'Café' });
    const f2 = env.repositories.folderRepository.upsert({ slug: 'creator-one-v2', name: 'CreatorOneV2', folderPath: 'CreatorOneV2' });
    const f3 = env.repositories.folderRepository.upsert({ slug: 'cafe-nfd-v2', name: 'Cafe\u0301', folderPath: 'Cafe\u0301' });
    conn.prepare('UPDATE folders SET volume_id = 1 WHERE id = ?').run(f1.id);
    conn.prepare('UPDATE folders SET volume_id = 2 WHERE id IN (?, ?)').run(f2.id, f3.id);

    const managed = new ManagedCreatorService(conn, env.dirs.GALLERY_ROOT);
    managed.linkFolder(f1.id, { creatorId: c1 });

    // 1. Same canonical creator cannot bind a second active folder on another volume (CREATOR_MULTI_VOLUME_CONFLICT)!
    expect(() =>
      assertCreatorVolumeInvariants(conn, {
        creatorId: c1,
        volumeId: 2,
        relativePath: 'CreatorOneV2'
      })
    ).toThrow(/may belong to only one storage volume/i);
    expect(() => managed.linkFolder(f2.id, { creatorId: c1 })).toThrow(/may belong to only one storage volume/i);

    // 2. Different creator on Vol 2 cannot occupy a Unicode NFKC/case-colliding folder name ('Cafe\u0301' / 'café' vs 'Café')!
    expect(() =>
      assertCreatorVolumeInvariants(conn, {
        creatorId: c2,
        volumeId: 2,
        relativePath: 'café'
      })
    ).toThrow(/Unicode NFKC\/case normalization/i);
    expect(() => managed.linkFolder(f3.id, { creatorId: c2 })).toThrow(/Unicode NFKC\/case normalization/i);

    // 3. Direct DB check catches non-ASCII Unicode duplicates (NFD 'Cafe\u0301' vs NFC 'Café') that SQLite ASCII LOWER() misses!
    conn
      .prepare(
        `INSERT INTO archive_catalog_local_creator_folders
           (creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, match_method, is_active, volume_id, scanned_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'matched', 'manual', 1, 2, ?, ?, ?)`
      )
      .run(c2, f3.id, vol2Root, 'Cafe\u0301', path.join(vol2Root, 'Cafe\u0301'), 'Cafe\u0301', now, now, now);
    expect(() => assertNoActiveCreatorFolderCaseDuplicates(conn)).toThrow(/STORAGE_VOLUME_MIGRATION_CONFLICT.*Unicode\/case-folded/i);

    env.databaseManager.close();
  });

  it('Governance #3: unlocks multi-volume scan/catalog/removal in PR #6B while keeping #6C admission/ingest fenced and preserving offline Vol 2 removal_operations untouched', async () => {
    const env = await initIsolatedServer();
    const conn = env.databaseManager.connection;
    const { scannerService } = await import('../src/services/scanner-service.js');
    const { galleryService } = await import('../src/services/gallery-service.js');
    const { permanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
    const { WorkRemovalService } = await import('../src/services/work-removal-service.js');
    const { LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js');
    const { LocalIngestService } = await import('../src/services/local-ingest-service.js');
    const { ArchiveCatalogService } = await import('../src/services/archive-catalog-service.js');

    const vol2Root = path.join(root, 'vol-2-gov3');
    await fs.mkdir(vol2Root, { recursive: true });
    conn
      .prepare(
        `INSERT INTO storage_volumes (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, access_mode, sort_order)
         VALUES (2, ?, 'vol-2', 'Secondary Vol', 'local', ?, ?, 0, 1, 1, 'read_write', 1)`
      )
      .run(randomUUID(), env.normalizeVolumeRootPath(vol2Root), env.computeCanonicalRootKey(vol2Root));

    const vol2Media = await seedMediaInVolume(env, {
      volumeId: 2,
      volumeRoot: vol2Root,
      folderPath: 'CreatorV2/Work01',
      filename: 'v2.jpg',
      writeThumbCache: true,
      writePreviewCache: true
    });
    const vol1Media = await seedMediaInVolume(env, {
      volumeId: 1,
      volumeRoot: env.dirs.GALLERY_ROOT,
      folderPath: 'CreatorV1',
      filename: 'v1.jpg',
      writeThumbCache: true
    });

    const now = new Date().toISOString();
    const creatorId = Number(
      conn
        .prepare("INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at) VALUES ('CreatorV2', 'creatorv2', 'manual', 'seed-v2', 1, ?, ?)")
        .run(now, now).lastInsertRowid
    );
    const localCreatorFolderId = Number(
      conn
        .prepare(
          `INSERT INTO archive_catalog_local_creator_folders
             (creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, match_method, is_active, volume_id, scanned_at, created_at, updated_at)
           VALUES (?, ?, ?, 'CreatorV2', ?, 'CreatorV2', 'matched', 'manual', 1, 2, ?, ?, ?)`
        )
        .run(creatorId, vol2Media.folder.id, vol2Root, path.join(vol2Root, 'CreatorV2'), now, now, now).lastInsertRowid
    );
    const workId = Number(
      conn
        .prepare(
          `INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at)
           VALUES (?, 'Work01', ?, ?)`
        )
        .run(creatorId, now, now).lastInsertRowid
    );
    conn
      .prepare(
        `INSERT INTO archive_catalog_local_works
           (local_creator_folder_id, work_id, post_id, folder_name, relative_path, absolute_path, image_count, video_count, match_status, is_active, scanned_at, created_at, updated_at)
         VALUES (?, ?, ?, 'Work01', 'Work01', ?, 1, 0, 'matched', 1, ?, ?, ?)`
      )
      .run(localCreatorFolderId, workId, vol2Media.post.id, path.join(vol2Root, 'CreatorV2', 'Work01'), now, now, now);

    // 1. PR #6B unlocks multi-volume scan, catalog reconciliation, and online work-removal preview on Vol 2!
    const scanSummary = await scannerService.scanAll('manual');
    expect(scanSummary?.volumeSummaries?.map((entry) => entry.volumeId)).toEqual([1, 2]);
    const catResult = await new ArchiveCatalogService(conn).reconcileLocalRoot(vol2Root);
    expect(catResult.creatorFolders).toBe(1);
    const workRemoval = new WorkRemovalService(() => conn, permanentDeletionService);
    const preview = await workRemoval.preview(workId, 'trash');
    expect(preview.work.id).toBe(workId);

    // 2. PR #6C unlocks multi-volume local folder admission & local ingest (no longer fenced with MULTI_VOLUME_OPERATION_UNSUPPORTED_IN_6A).
    const admission = new LocalFolderAdmissionService(conn, env.dirs.GALLERY_ROOT);
    await expect(
      admission.preview({ creatorId, inputRoot: path.join(root, 'fake-waiting'), directories: ['Work02'] })
    ).rejects.not.toMatchObject({ code: 'MULTI_VOLUME_OPERATION_UNSUPPORTED_IN_6A' });
    const ingest = new LocalIngestService(conn);
    await expect(ingest.scanInbox()).rejects.not.toMatchObject({ code: 'MULTI_VOLUME_OPERATION_UNSUPPORTED_IN_6A' });

    // 3. Seed two Vol 2 removal_operations ('executing' and 'committed'), then unplug Vol 2:
    //    deletion/work-removal fail closed with 503 VOLUME_OFFLINE (never 500)
    //    and startup deletion recovery defers Vol 2 while preserving Vol 2 removal_operations & files untouched!
    const execOpId = randomUUID();
    const committedOpId = randomUUID();
    conn
      .prepare(
        `INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, payload_json, volume_id, created_at, updated_at)
         VALUES (?, 'work', ?, 'permanent', 'executing', '{"snapshot":{"files":[]}}', 2, ?, ?),
                (?, 'work', ?, 'permanent', 'committed', '{"snapshot":{"files":[]}}', 2, ?, ?)`
      )
      .run(execOpId, workId, now, now, committedOpId, workId, now, now);

    const vol2MovedAway = path.join(root, 'vol-2-gov3-offline');
    await fs.rename(vol2Root, vol2MovedAway);
    await expect(galleryService.deleteImage(vol2Media.post.id)).rejects.toMatchObject({ code: 'VOLUME_OFFLINE', status: 503 });
    await expect(permanentDeletionService.deletePost(vol2Media.post.id)).rejects.toMatchObject({ code: 'VOLUME_OFFLINE', status: 503 });
    const httpDel = await requestTestApp(env.app, 'DELETE', `/api/images/${vol2Media.post.id}`, { 'x-foldergram-intent': '1' });
    expect(httpDel.status).toBe(503);
    expect(httpDel.body).toMatchObject({ code: 'VOLUME_OFFLINE', volumeId: 2, retryable: false });
    await expect(workRemoval.preview(workId, 'trash')).rejects.toMatchObject({ code: 'VOLUME_OFFLINE', status: 503 });
    await expect(workRemoval.retry(committedOpId)).rejects.toMatchObject({ code: 'VOLUME_OFFLINE', status: 503 });

    await expect(permanentDeletionService.recoverPendingDeletions()).resolves.toBeUndefined();
    const recoveryStatus = permanentDeletionService.getRecoveryStatus();
    expect(recoveryStatus.deferredOfflineVolumes.some((v) => v.volumeId === 2 && v.pendingOperationsCount >= 2)).toBe(true);
    const opRows = conn
      .prepare('SELECT operation_id, state, error FROM removal_operations WHERE operation_id IN (?, ?) ORDER BY operation_id')
      .all(execOpId, committedOpId) as Array<{ operation_id: string; state: string; error: string | null }>;
    expect(opRows.find((r) => r.operation_id === execOpId)).toMatchObject({ state: 'executing', error: null });
    expect(opRows.find((r) => r.operation_id === committedOpId)).toMatchObject({ state: 'committed', error: null });
    await expect(fs.access(path.join(vol2MovedAway, 'CreatorV2/Work01/v2.jpg'))).resolves.toBeUndefined();
    await expect(fs.access(vol1Media.absolutePath)).resolves.toBeUndefined();
    expect(
      (conn.prepare('SELECT is_deleted FROM images WHERE id = ?').get(vol2Media.image.id) as { is_deleted: number } | undefined)?.is_deleted
    ).toBe(0);

    env.databaseManager.close();
  });
});
