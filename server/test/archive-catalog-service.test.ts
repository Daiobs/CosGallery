import { seedCreators } from './creator-fixtures.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import {
  ArchiveCatalogService,
  parseArchiveSourceOrder
} from '../src/services/archive-catalog-service.js';
import { ArchiveCatalogPipelineService } from '../src/services/archive-catalog-pipeline-service.js';
import { ArchiveCatalogQueryService } from '../src/services/archive-catalog-query-service.js';
import { ArchiveBridgeService } from '../src/services/archive-bridge-service.js';
import { ManagedCreatorService } from '../src/services/managed-creator-service.js';

describe('archive catalog first-stage pipeline', () => {
  let tempRoot: string;
  let database: DatabaseSync;
  let service: ArchiveCatalogService;
  let indexSeq = 0;

  function seedSourceCollection(options: {
    creatorName: string;
    aliases?: string[];
    postId: string;
    title: string;
    url?: string;
    collectionCount?: number;
    works: Array<{ order: number; sourceOrder: string; label: string }>;
    delivery?: { sourceFolderName: string; destinationPath: string; status: string };
  }): void {
    const now = '2026-08-31T00:00:00.000Z';
    const creatorRow = database.prepare(
      'SELECT id FROM archive_catalog_creators WHERE canonical_name = ?'
    ).get(options.creatorName) as { id: number } | undefined;
    if (!creatorRow) throw new Error(`Missing creator ${options.creatorName}`);
    for (const alias of options.aliases ?? []) {
      database.prepare(
        `INSERT OR IGNORE INTO archive_catalog_creator_aliases (creator_id, alias, normalized_alias, source, created_at)
         VALUES (?, ?, ?, 'costuan', ?)`
      ).run(creatorRow.id, alias, alias.toLocaleLowerCase().replace(/\s+/g, ''), now);
    }
    const collectionId = Number(
      database.prepare(
        `INSERT INTO archive_catalog_collections (
           creator_id, source, source_collection_id, title, source_url, declared_work_count,
           observed_at, is_active, created_at, updated_at
         ) VALUES (?, 'costuan', ?, ?, ?, ?, ?, 1, ?, ?)`
      ).run(
        creatorRow.id,
        options.postId,
        options.title,
        options.url ?? null,
        options.collectionCount ?? options.works.length,
        now,
        now,
        now
      ).lastInsertRowid
    );
    if (options.delivery) {
      database.prepare(
        `INSERT INTO archive_catalog_deliveries (
           collection_id, provider, delivery_key, delivery_type, status, source_folder_name, destination_path,
           first_seen_at, last_seen_at
         ) VALUES (?, 'baidu', ?, 'share-folder', ?, ?, ?, ?, ?)`
      ).run(
        collectionId,
        options.delivery.sourceFolderName,
        options.delivery.status,
        options.delivery.sourceFolderName,
        options.delivery.destinationPath,
        now,
        now
      );
    }
    for (const work of options.works) {
      const workId = Number(
        database.prepare(
          `INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at)
           VALUES (?, ?, ?, ?)`
        ).run(creatorRow.id, work.label, now, now).lastInsertRowid
      );
      database.prepare(
        `INSERT INTO archive_catalog_source_works (
           work_id, collection_id, source, source_work_id, source_order, source_order_label,
           source_title, raw_title, is_active, first_seen_at, last_seen_at
         ) VALUES (?, ?, 'costuan', ?, ?, ?, ?, ?, 1, ?, ?)`
      ).run(
        workId,
        collectionId,
        `${options.postId}:${work.sourceOrder}`,
        work.order,
        work.sourceOrder,
        work.label,
        `${options.creatorName} ${work.sourceOrder} ${work.label}`,
        now,
        now
      );
    }
  }

  function seedIndexedWork(
    galleryRoot: string,
    creatorFolder: string,
    workFolder: string,
    filename: string
  ): void {
    const resolvedGalleryRoot = path.resolve(galleryRoot);
    database.prepare(
      `UPDATE storage_volumes
       SET root_path = ?, canonical_root_key = ?
       WHERE id = 1 AND root_path = '__PENDING_PRIMARY_BOOTSTRAP__'`
    ).run(resolvedGalleryRoot, resolvedGalleryRoot.toLowerCase());
    const existingOwner = database.prepare(
      "SELECT id FROM folders WHERE folder_path = ? AND volume_id = 1 AND role = 'normal'"
    ).get(creatorFolder) as { id: number } | undefined;
    const ownerFolderId = existingOwner?.id ?? Number(
      database.prepare(
        "INSERT INTO folders(slug, name, folder_path, volume_id, role) VALUES (?, ?, ?, 1, 'normal')"
      ).run(`owner-${++indexSeq}`, creatorFolder, creatorFolder).lastInsertRowid
    );
    const workSourcePath = `${creatorFolder}/${workFolder}`;
    const existingWorkFolder = database.prepare(
      "SELECT id FROM folders WHERE folder_path = ? AND volume_id = 1"
    ).get(workSourcePath) as { id: number } | undefined;
    const workFolderId = existingWorkFolder?.id ?? Number(
      database.prepare(
        "INSERT INTO folders(slug, name, folder_path, volume_id, role, carousel_owner_folder_id) VALUES (?, ?, ?, 1, 'carousel_source', ?)"
      ).run(`work-${++indexSeq}`, workFolder, workSourcePath, ownerFolderId).lastInsertRowid
    );
    const postId = Number(
      database.prepare(
        "INSERT INTO posts(folder_id, source_path, post_type, sort_timestamp) VALUES (?, ?, 'single', 1700000000000)"
      ).run(ownerFolderId, workSourcePath).lastInsertRowid
    );
    const ext = path.extname(filename).toLowerCase().slice(1) || 'jpg';
    const isVideo = ext === 'mp4';
    const relPath = `${workSourcePath}/${filename}`;
    const imageId = Number(
      database.prepare(
        `INSERT INTO images(
           folder_id, filename, extension, relative_path, absolute_path, file_size,
           width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms,
           first_seen_at, sort_timestamp, thumbnail_path, preview_path
         ) VALUES (?, ?, ?, ?, ?, 5, 1, 1, ?, ?, ?, 1000, '2026-08-31', 1700000000000, 't.webp', 'p.webp')`
      ).run(
        workFolderId,
        filename,
        ext,
        relPath,
        path.join(galleryRoot, creatorFolder, workFolder, filename),
        isVideo ? 'video' : 'image',
        isVideo ? 'video/mp4' : 'image/jpeg',
        `fp-${++indexSeq}`
      ).lastInsertRowid
    );
    database.prepare('INSERT INTO post_items(post_id, image_id, position) VALUES (?, ?, 1)').run(postId, imageId);
  }

  beforeEach(async () => {
    indexSeq = 0;
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-catalog-'));
    database = new DatabaseSync(':memory:');
    database.exec(schemaSql);
    service = new ArchiveCatalogService(database);
  });

  afterEach(async () => {
    database.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('shares the roster projection only until the database changes and never exposes mutable cached rows', () => {
    const file = path.join(tempRoot, 'catalog.sqlite');
    const db = new DatabaseSync(file);
    const writer = new DatabaseSync(file);
    try {
      db.exec(schemaSql);
      seedCreators(db, [{ name: 'First', preference: 'liked', rating: null }]);
      const prepare = vi.spyOn(db, 'prepare');
      const read = (page = 1, query?: string) => new ArchiveCatalogQueryService(db).listCreators({ page, limit: 1, query });
      const projections = () => prepare.mock.calls.filter(([sql]) => sql.includes('SELECT DISTINCT works.creator_id')).length;
      const first = read();
      first.items[0].name = 'Mutated';
      first.summary.creators = 99;
      expect(read(1, 'first')).toMatchObject({ items: [{ name: 'First' }], summary: { creators: 1 } });
      expect(read(2).items).toEqual([]);
      if (db.isTransaction === false) expect(projections()).toBe(1);

      seedCreators(db, [{ name: 'Second', preference: 'kept', rating: null }]);
      expect(read(2).total).toBe(2);
      writer.exec("UPDATE archive_catalog_creators SET canonical_name='Other' WHERE canonical_name='First'");
      expect(read(1, 'Other').items[0].name).toBe('Other');
      db.exec('BEGIN');
      db.exec("UPDATE archive_catalog_creators SET canonical_name='Temporary' WHERE canonical_name='Other'");
      expect(read(1, 'Temporary').total).toBe(1);
      db.exec('ROLLBACK');
      expect(read(1, 'Temporary').total).toBe(0);
      expect(read(1, 'Other').total).toBe(1);
    } finally {
      writer.close();
      db.close();
    }
  });

  it('preserves stable folder IDs on canonical rename and fails closed on physical path changes', async () => {
    const galleryRoot = path.join(tempRoot, 'gallery');
    const managed = new ManagedCreatorService(database, galleryRoot);
    const creator = managed.create({ name: 'Original' });
    seedSourceCollection({
      creatorName: 'Original',
      postId: 'fixed',
      title: 'Original collection',
      works: [{ order: 1, sourceOrder: 'NO.001', label: 'First' }]
    });
    const work = path.join(galleryRoot, 'Original', 'Original NO.001 First');
    await fs.mkdir(work, { recursive: true });
    await fs.writeFile(path.join(work, 'image.jpg'), 'synthetic');
    const folderId = Number(database.prepare("INSERT INTO folders(slug,name,folder_path) VALUES('fixed','Original','Original')").run().lastInsertRowid);
    await service.reconcileLocalRoot(galleryRoot);
    const snapshot = () => JSON.stringify(['archive_catalog_local_creator_folders', 'archive_catalog_local_works'].map(table => database.prepare('SELECT * FROM ' + table + ' ORDER BY id').all()));
    const before = snapshot();
    managed.update(creator.id, { name: 'Chosen' });
    await service.reconcileLocalRoot(galleryRoot);
    expect(snapshot()).toBe(before);
    managed.unlinkFolder(folderId, { confirm: true });
    const unlinked = snapshot();
    await service.reconcileLocalRoot(galleryRoot);
    expect(snapshot()).toBe(unlinked);
    managed.linkFolder(folderId, { creatorId: creator.id });
    const linked = snapshot();
    await fs.rename(path.join(galleryRoot, 'Original'), path.join(galleryRoot, 'NewPath'));
    database.prepare("UPDATE folders SET folder_path='NewPath' WHERE id=?").run(folderId);
    const result = await service.reconcileLocalRoot(galleryRoot);
    expect(result.bridgeReview).toEqual([expect.objectContaining({ status: 'path-changed', candidates: [folderId] })]);
    expect(snapshot()).toBe(linked);
    await expect(service.reconcileLocalCreators({ rootPath: galleryRoot, creators: [{ creatorId: creator.id, folderName: 'NewPath' }] })).rejects.toThrow();
    expect(snapshot()).toBe(linked);
  });

  it('reconciles a partial local archive read-only and serves catalog queries and bridge tokens', async () => {
    const galleryRoot = path.join(tempRoot, 'gallery');
    seedCreators(database, [
      { name: 'rua阮阮', preference: 'liked', rating: 'R18' },
      { name: 'lunana', preference: 'kept', rating: 'R15' }
    ]);
    seedSourceCollection({
      creatorName: 'rua阮阮',
      aliases: ['rua阮阮'],
      postId: '10049',
      title: 'rua阮阮COSPLAY写真图片包合集[3套][持续更新]',
      url: 'https://www.costuan.com/10049.html',
      collectionCount: 3,
      works: [
        { order: 1, sourceOrder: 'NO.001', label: '第一套' },
        { order: 2, sourceOrder: 'NO.002', label: '第二套' },
        { order: 3, sourceOrder: 'NO.003', label: '第三套' }
      ],
      delivery: {
        sourceFolderName: '360',
        destinationPath: '我的网盘/cos图集',
        status: 'saved'
      }
    });
    seedSourceCollection({
      creatorName: 'lunana',
      aliases: ['lunana', 'lunananya'],
      postId: '10352',
      title: 'lunananya COSPLAY写真图片包合集[1套][持续更新]',
      collectionCount: 1,
      works: [{ order: 1, sourceOrder: 'NO.001', label: '地雷系' }]
    });

    const ruaFirst = path.join(galleryRoot, 'rua阮阮', 'rua阮阮 NO.001 第一套');
    const ruaThird = path.join(galleryRoot, 'rua阮阮', 'rua阮阮 NO.003 第三套');
    const lunanaFirst = path.join(galleryRoot, 'lunananya', 'lunana NO.001 地雷系');
    await Promise.all([
      fs.mkdir(ruaFirst, { recursive: true }),
      fs.mkdir(ruaThird, { recursive: true }),
      fs.mkdir(lunanaFirst, { recursive: true })
    ]);
    await Promise.all([
      fs.writeFile(path.join(ruaFirst, '01.jpg'), 'image'),
      fs.writeFile(path.join(ruaFirst, 'costuan.txt'), 'advertisement'),
      fs.writeFile(path.join(ruaFirst, '孔雀海.URL'), '[InternetShortcut]\nURL=https://example.invalid/ad'),
      fs.writeFile(path.join(ruaThird, '01.mp4'), 'video'),
      fs.writeFile(path.join(lunanaFirst, '01.png'), 'image')
    ]);
    seedIndexedWork(galleryRoot, 'rua阮阮', 'rua阮阮 NO.001 第一套', '01.jpg');
    seedIndexedWork(galleryRoot, 'rua阮阮', 'rua阮阮 NO.003 第三套', '01.mp4');
    seedIndexedWork(galleryRoot, 'lunananya', 'lunana NO.001 地雷系', '01.png');
    const before = await fs.readdir(ruaFirst);

    const localResult = await service.reconcileLocalRoot(galleryRoot);
    const report = service.buildReconciliationReport(galleryRoot);
    expect(localResult).toMatchObject({
      creatorFolders: 2,
      matchedCreatorFolders: 2,
      localWorks: 3,
      matchedWorks: 3,
      unmatchedWorks: 0,
      ambiguousWorks: 0
    });
    const rua = report.creators.find((creator) => creator.creatorName === 'rua阮阮');
    expect(rua).toMatchObject({ remoteWorks: 3, localWorks: 2, matchedWorks: 2, rating: 'R18' });
    expect(rua?.missingWorks.map((work) => work.sourceOrder)).toEqual([2]);
    const lunana = report.creators.find((creator) => creator.creatorName === 'lunana');
    expect(lunana).toMatchObject({ remoteWorks: 1, localWorks: 1, matchedWorks: 1, rating: 'R15' });
    expect(await fs.readdir(ruaFirst)).toEqual(before);

    const localMetadata = database.prepare(
      `SELECT image_count, video_count, advertisement_file_count
       FROM archive_catalog_local_works
       WHERE folder_name = 'rua阮阮 NO.001 第一套'`
    ).get();
    expect(localMetadata).toEqual({ image_count: 1, video_count: 0, advertisement_file_count: 2 });

    const queryService = new ArchiveCatalogQueryService(database);
    const catalog = queryService.listCreators({ page: 1, limit: 50, state: 'missing' });
    expect(catalog.summary).toMatchObject({
      creators: 2,
      liked: 1,
      kept: 1,
      sourceCollections: 2,
      remoteWorks: 4,
      localWorks: 3,
      matchedWorks: 3,
      missingWorks: 1
    });
    expect(catalog.total).toBe(1);
    expect(catalog.items[0]).toMatchObject({
      name: 'rua阮阮',
      preference: 'liked',
      rating: 'R18',
      remoteWorks: 3,
      localWorks: 2,
      missingWorks: 1
    });
    expect(queryService.listCreators({ page: 1, limit: 50, query: 'lunananya' }).items[0]?.name).toBe('lunana');

    const detail = queryService.getCreatorDetail(catalog.items[0].id);
    expect(detail?.collections).toHaveLength(1);
    expect(detail?.collections[0].deliveries).toHaveLength(1);
    expect(detail?.missing).toEqual([
      expect.objectContaining({ sourceOrder: 2, sourceOrderLabel: 'NO.002', title: '第二套' })
    ]);
    expect(queryService.getCreatorDetail(999_999)).toBeNull();

    const bridge = new ArchiveBridgeService(database);
    expect(bridge.isConfigured()).toBe(false);
    const token = bridge.rotateToken();
    expect(bridge.isConfigured()).toBe(true);
    expect(bridge.verifyToken(token)).toBe(true);
    expect(bridge.verifyToken(`${token}x`)).toBe(false);
  });

  it('accepts zero-order extras while rejecting date-like folder prefixes', () => {
    expect(parseArchiveSourceOrder('000桜桃喵 微博配图')).toBe(0);
    expect(parseArchiveSourceOrder('桜桃喵 NO.226 紫色韵味')).toBe(226);
    expect(parseArchiveSourceOrder('2025.03.24更新')).toBeNull();
  });

  it('matches a zero-order extra after removing the creator prefix', async () => {
    const galleryRoot = path.join(tempRoot, 'gallery');
    seedCreators(database, [{ name: '桜桃喵', preference: 'liked', rating: 'R18' }]);
    seedSourceCollection({
      creatorName: '桜桃喵',
      aliases: ['桜桃喵'],
      postId: '768',
      title: '桜桃喵COSPLAY写真图片包合集[226套+微博散图][持续更新]',
      works: [{ order: 0, sourceOrder: 'NO.000', label: '微博配图' }]
    });
    const localWork = path.join(galleryRoot, '桜桃喵', '桜桃喵 微博配图 [981P-740MB]');
    await fs.mkdir(localWork, { recursive: true });
    await fs.writeFile(path.join(localWork, '01.jpg'), 'image');
    seedIndexedWork(galleryRoot, '桜桃喵', '桜桃喵 微博配图 [981P-740MB]', '01.jpg');
    const localResult = await service.reconcileLocalRoot(galleryRoot);
    expect(localResult).toMatchObject({ matchedWorks: 1, unmatchedWorks: 0, ambiguousWorks: 0 });
    expect(database.prepare(
      `SELECT parsed_source_order, match_status, match_method
       FROM archive_catalog_local_works
       WHERE folder_name = ?`
    ).get('桜桃喵 微博配图 [981P-740MB]')).toEqual({
      parsed_source_order: null,
      match_status: 'matched',
      match_method: 'shared-exact-title'
    });
  });

  it('reconciles the local archive idempotently after a gallery scan without creating legacy tasks', async () => {
    const galleryRoot = path.join(tempRoot, 'gallery');
    const reportPath = path.join(tempRoot, 'catalog-report.json');
    seedCreators(database, [{ name: '测试博主', preference: 'liked', rating: 'R15' }]);
    seedSourceCollection({
      creatorName: '测试博主',
      postId: '1',
      title: '测试博主写真合集[2套][持续更新]',
      works: [
        { order: 1, sourceOrder: 'NO.001', label: '第一套' },
        { order: 2, sourceOrder: 'NO.002', label: '第二套' }
      ],
      delivery: {
        sourceFolderName: '001',
        destinationPath: '我的网盘/cos图集',
        status: 'saved'
      }
    });
    const firstWork = path.join(galleryRoot, '测试博主', '测试博主 NO.001 第一套');
    await fs.mkdir(firstWork, { recursive: true });
    await fs.writeFile(path.join(firstWork, '01.jpg'), 'image');
    seedIndexedWork(galleryRoot, '测试博主', '测试博主 NO.001 第一套', '01.jpg');

    const pipeline = new ArchiveCatalogPipelineService(database);
    const first = await pipeline.refreshAfterGalleryScan({
      galleryRoot,
      reportPath,
      defaultInboxRoot: 'G:\\cos待入库'
    });
    expect(first.local).toMatchObject({ matchedCreatorFolders: 1, matchedWorks: 1 });
    expect(JSON.parse(await fs.readFile(reportPath, 'utf8')).summary).toMatchObject({ missingWorks: 1 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM archive_catalog_download_tasks').get()).toEqual({ count: 0 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM archive_catalog_metadata_tasks').get()).toEqual({ count: 0 });

    const secondWork = path.join(galleryRoot, '测试博主', '测试博主 NO.002 第二套');
    await fs.mkdir(secondWork, { recursive: true });
    await fs.writeFile(path.join(secondWork, '01.png'), 'image');
    seedIndexedWork(galleryRoot, '测试博主', '测试博主 NO.002 第二套', '01.png');
    const completed = await pipeline.refreshAfterGalleryScan({ galleryRoot, reportPath });
    expect(completed.local).toMatchObject({ matchedCreatorFolders: 1, matchedWorks: 2 });
    expect(completed.report).toMatchObject({ missingWorks: 0 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM archive_catalog_download_tasks').get()).toEqual({ count: 0 });
  });
});
