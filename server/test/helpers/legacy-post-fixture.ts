import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, vi } from 'vitest';
import { isolatedTestEnvironment } from '../../../scripts/test-environment.mjs';
import type { Express } from 'express';
import type { ImageRecord } from '../../src/types/models.js';

// Each case uses the real SQLite schema, volume resolver, maintenance locks and isolated files.
export async function createLegacyPostFixture({
  managed = true,
  members = 2,
  albumName = 'Album',
  withApp = false
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-legacy-post-'));
  let closeDatabase: (() => void) | undefined;
  async function dispose() {
    try {
      closeDatabase?.();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.resetModules();
      await fs.rm(root, { recursive: true, force: true });
    }
  }
  try {
    const env = isolatedTestEnvironment(root);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    vi.resetModules();
    const waitingRoot = path.join(root, 'waiting');
    const inboxRoot = path.join(root, 'inbox');
    const processingRoot = path.join(root, 'processing');
    for (const dir of [
      env.DB_DIR, env.GALLERY_ROOT, env.THUMBNAILS_DIR, env.PREVIEWS_DIR, env.BACKUP_ROOT, waitingRoot, inboxRoot, processingRoot
    ]) await fs.mkdir(dir, { recursive: true });
    const { appConfig: config } = await import('../../src/config/env.js');
    expect(config.galleryRoot).toBe(env.GALLERY_ROOT);
    const { databaseManager } = await import('../../src/db/database.js');
    closeDatabase = () => databaseManager.close();
    const repo = await import('../../src/db/repositories.js');
    const db = databaseManager.connection;
    expect(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1);
    const { defaultLocalIngestSettings } = await import('../../src/services/local-ingest-settings-service.js');
    const ingest = { ...defaultLocalIngestSettings(config.galleryRoot), inboxRoot, processingRoot };
    repo.appSettingsRepository.setMany([
      { key: 'local-admission.waiting-root.v1', value: waitingRoot },
      { key: 'local_ingest.settings', value: JSON.stringify(ingest) }
    ]);
    let cachedApp: Express | null = withApp ? (await import('../../src/app.js')).createApp() : null;
    async function getApp(): Promise<Express> {
      if (!cachedApp) {
        cachedApp = (await import('../../src/app.js')).createApp();
      }
      return cachedApp;
    }
    const { ResourceCatalogBuilder } = await import('../../src/services/resource-catalog-builder.js');
    const { getGalleryStatistics } = await import('../../src/db/gallery-statistics-repository.js');
    const { PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME } = await import('../../src/services/maintenance-operation-lock.js');
    repo.collectionRepository.ensureDefaultCollection();
    const owner = repo.folderRepository.upsert({ slug: 'synthetic', name: 'Synthetic', folderPath: 'Synthetic' });

    async function createAlbum(name: string, count: number) {
      const folderPath = count === 1 ? owner.folder_path : owner.folder_path + '/' + name;
      const sourceFolder = count === 1 ? owner : repo.folderRepository.upsert({
        slug: name.toLowerCase(), name, folderPath, role: 'carousel_source', carouselOwnerFolderId: owner.id
      });
      const images: ImageRecord[] = [];
      const files: string[] = [];
      const targets = [
        [config.galleryRoot, '.jpg'], [config.thumbnailsDir, '.jpg.webp'], [config.previewsDir, '.jpg.webp']
      ] as const;
      for (const [base] of targets) await fs.mkdir(path.join(base, folderPath), { recursive: true });
      for (let i = 1; i <= count; i++) {
        const filename = i + '.jpg';
        const relativePath = folderPath + '/' + filename;
        const absolutePath = path.join(config.galleryRoot, relativePath);
        for (const [base, suffix] of targets) {
          const file = path.join(base, folderPath, i + suffix);
          await fs.writeFile(file, path.basename(base) + ':' + relativePath);
          files.push(file);
        }
        const stat = await fs.stat(absolutePath);
        images.push(repo.imageRepository.upsert({
          folderId: sourceFolder.id, filename, extension: '.jpg', relativePath, absolutePath,
          fileSize: stat.size, width: 16, height: 16, mimeType: 'image/jpeg', mediaType: 'image',
          durationMs: null, fingerprint: relativePath, mtimeMs: stat.mtimeMs,
          firstSeenAt: new Date().toISOString(), sortTimestamp: i, takenAt: i, takenAtSource: 'mtime',
          exifJson: null, thumbnailPath: relativePath + '.webp', previewPath: relativePath + '.webp'
        }));
      }
      // A normal folder's image upsert already created the corresponding single Post.
      const sourcePath = count === 1 ? images[0]!.relative_path : folderPath;
      const post = count === 1 ? repo.postRepository.findByImageId(images[0]!.id)! : repo.postRepository.upsertPostWithItems({
        folderId: owner.id, sourcePath, postType: 'carousel',
        sortTimestamp: 1, takenAt: 1, takenAtSource: 'mtime', isDeleted: 0, isTrashed: 0
      }, images.map((image, i) => ({ imageId: image.id, position: i + 1 })));
      return { post, images, sourcePath, sourceFolder, files };
    }

    const album = await createAlbum(albumName, members);
    const sibling = await createAlbum('Album-other', 2);
    repo.likeRepository.upsert(album.post.id);
    repo.collectionRepository.saveToDefault(album.post.id);
    repo.folderRepository.setAvatar(owner.id, album.images[0]!.id, 'manual');

    let legacy: ReturnType<typeof registerLegacy> | null = null;
    function registerLegacy() {
      const creatorId = Number(db.prepare(`INSERT INTO archive_catalog_creators
        (canonical_name,normalized_name,seed_source,seed_source_creator_id) VALUES ('Synthetic','synthetic','test','fixture')`).run().lastInsertRowid);
      const localFolderId = Number(db.prepare(`INSERT INTO archive_catalog_local_creator_folders
        (gallery_folder_id,creator_id,root_path,relative_path,absolute_path,folder_name,match_status,scanned_at)
        VALUES(?,?,?,'Synthetic',?,'Synthetic','matched',CURRENT_TIMESTAMP)`).run(
        owner.id, creatorId, config.galleryRoot, path.join(config.galleryRoot, 'Synthetic')
      ).lastInsertRowid);
      const workId = Number(db.prepare("INSERT INTO archive_catalog_works(creator_id,display_title) VALUES(?,'Album')")
        .run(creatorId).lastInsertRowid);
      const localId = Number(db.prepare(`INSERT INTO archive_catalog_local_works
        (local_creator_folder_id,work_id,post_id,relative_path,absolute_path,folder_name,image_count,total_bytes,match_status,scanned_at)
        VALUES(?,?,NULL,?,?,'Album',?,?,'matched',CURRENT_TIMESTAMP)`).run(
        localFolderId, workId, albumName, path.join(config.galleryRoot, album.sourcePath), members,
        album.images.reduce((size, image) => size + image.file_size, 0)
      ).lastInsertRowid);
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id=? WHERE id=?').run(localId, workId);
      const collectionId = db.prepare(`INSERT INTO archive_catalog_collections
        (creator_id,source,source_collection_id,title,observed_at) VALUES(?,'costuan','test','Fixture',CURRENT_TIMESTAMP)`)
        .run(creatorId).lastInsertRowid;
      db.prepare(`INSERT INTO archive_catalog_source_works
        (work_id,collection_id,source,source_work_id,source_order,source_title,first_seen_at,last_seen_at)
        VALUES(?,?,'costuan','fixture-1',1,'Album',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run(workId, collectionId);
      const result = { creatorId, localFolderId, localId, workId };
      legacy = result;
      return result;
    }
    if (managed) registerLegacy();
    const catalog = () => legacy && new ResourceCatalogBuilder(db).generate(legacy.creatorId).page;
    async function snapshot() {
      const tables = [
        'posts', 'post_items', 'images', 'folders', 'likes', 'collection_items', 'archive_catalog_works',
        'archive_catalog_local_creator_folders', 'archive_catalog_local_works', 'archive_catalog_source_works',
        'work_removals', 'work_removal_paths', 'media_trash_entries', 'removal_operations'
      ];
      const files = [];
      for (const file of [...album.files, ...sibling.files]) {
        files.push(createHash('sha256').update(await fs.readFile(file)).digest('hex'));
      }
      const quarantineRoot = path.join(config.galleryRoot, PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME);
      const quarantine = await fs.readdir(quarantineRoot, { recursive: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      return {
        files,
        quarantine: quarantine.sort(),
        rows: Object.fromEntries(tables.map(table => [table, db.prepare('SELECT * FROM ' + table).all()])),
        visible: repo.postRepository.listRecentCandidates(0, 10).map(item => item.id),
        revision: catalog()?.revision,
        statistics: getGalleryStatistics(db),
        violations: db.prepare('PRAGMA foreign_key_check').all()
      };
    }
    const fixture = {
      root, config, databaseManager, db, repo, getApp,
      owner, ...album, sibling,
      registerLegacy, get legacy() { return legacy; }, catalog, snapshot, dispose
    };
    Object.defineProperty(fixture, 'app', {
      enumerable: withApp,
      configurable: true,
      get(): Express {
        if (!cachedApp) {
          throw new Error('LegacyPostFixture.app accessed before initialization; pass { withApp: true } or await f.getApp().');
        }
        return cachedApp;
      }
    });
    return fixture as typeof fixture & { readonly app: Express };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export type LegacyPostFixture = Awaited<ReturnType<typeof createLegacyPostFixture>>;
