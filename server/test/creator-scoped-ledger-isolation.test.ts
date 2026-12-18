import { seedCreators } from './creator-fixtures.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import { ArchiveCatalogService } from '../src/services/archive-catalog-service.js';
import { areCostuanTitlesCompatible } from '../src/services/costuan-numbering-service.js';

type CreatorIds = { a: number; b: number; c: number };

function creatorId(database: DatabaseSync, name: string): number {
  const row = database.prepare(
    'SELECT id FROM archive_catalog_creators WHERE canonical_name = ?'
  ).get(name) as { id: number } | undefined;
  if (!row) throw new Error(`Missing synthetic creator ${name}`);
  return row.id;
}

function sourceWork(database: DatabaseSync, creatorIdValue: number, order: number): { id: number; work_id: number; collection_id: number } {
  const row = database.prepare(
    `SELECT source_works.id, source_works.work_id, source_works.collection_id
     FROM archive_catalog_source_works source_works
     JOIN archive_catalog_works works ON works.id = source_works.work_id
     WHERE works.creator_id = ? AND source_works.source_order = ?`
  ).get(creatorIdValue, order) as { id: number; work_id: number; collection_id: number } | undefined;
  if (!row) throw new Error(`Missing synthetic source work ${creatorIdValue}/${order}`);
  return row;
}

function rowsForCreator(database: DatabaseSync, table: string, creatorIdValue: number): unknown[] {
  switch (table) {
    case 'archive_catalog_local_creator_folders':
      return database.prepare(
        `SELECT * FROM archive_catalog_local_creator_folders
         WHERE creator_id = ? ORDER BY id`
      ).all(creatorIdValue);
    case 'archive_catalog_local_works':
      return database.prepare(
        `SELECT local_works.*
         FROM archive_catalog_local_works local_works
         JOIN archive_catalog_local_creator_folders local_folders
           ON local_folders.id = local_works.local_creator_folder_id
         WHERE local_folders.creator_id = ? ORDER BY local_works.id`
      ).all(creatorIdValue);
    case 'archive_catalog_works':
      return database.prepare(
        'SELECT * FROM archive_catalog_works WHERE creator_id = ? ORDER BY id'
      ).all(creatorIdValue);
    case 'archive_catalog_source_works':
      return database.prepare(
        `SELECT source_works.*
         FROM archive_catalog_source_works source_works
         JOIN archive_catalog_works works ON works.id = source_works.work_id
         WHERE works.creator_id = ? ORDER BY source_works.id`
      ).all(creatorIdValue);
    default:
      throw new Error(`Unsupported snapshot table ${table}`);
  }
}

const CREATOR_TABLES = [
  'archive_catalog_local_creator_folders',
  'archive_catalog_local_works',
  'archive_catalog_works',
  'archive_catalog_source_works'
] as const;

function snapshotCreators(database: DatabaseSync, creatorIds: number[]): string {
  return JSON.stringify(creatorIds.map((id) => ({
    id,
    tables: Object.fromEntries(CREATOR_TABLES.map((table) => [table, rowsForCreator(database, table, id)]))
  })));
}

let indexedWorkSeq = 0;

async function writeWork(
  database: DatabaseSync,
  galleryRoot: string,
  creatorName: string,
  folderName: string
): Promise<void> {
  const workPath = path.join(galleryRoot, creatorName, folderName);
  await fs.mkdir(workPath, { recursive: true });
  await fs.writeFile(path.join(workPath, '01.jpg'), 'synthetic-image');
  const resolvedGalleryRoot = path.resolve(galleryRoot);
  database.prepare(
    `UPDATE storage_volumes
     SET root_path = ?, canonical_root_key = ?
     WHERE id = 1 AND root_path = '__PENDING_PRIMARY_BOOTSTRAP__'`
  ).run(resolvedGalleryRoot, resolvedGalleryRoot.toLowerCase());
  const existingOwner = database.prepare(
    "SELECT id FROM folders WHERE folder_path = ? AND volume_id = 1 AND role = 'normal'"
  ).get(creatorName) as { id: number } | undefined;
  const ownerFolderId = existingOwner?.id ?? Number(
    database.prepare(
      "INSERT INTO folders(slug, name, folder_path, volume_id, role) VALUES (?, ?, ?, 1, 'normal')"
    ).run(`owner-${++indexedWorkSeq}`, creatorName, creatorName).lastInsertRowid
  );
  const workSourcePath = `${creatorName}/${folderName}`;
  const workFolderId = Number(
    database.prepare(
      "INSERT INTO folders(slug, name, folder_path, volume_id, role, carousel_owner_folder_id) VALUES (?, ?, ?, 1, 'carousel_source', ?)"
    ).run(`work-${++indexedWorkSeq}`, folderName, workSourcePath, ownerFolderId).lastInsertRowid
  );
  const postId = Number(
    database.prepare(
      "INSERT INTO posts(folder_id, source_path, post_type, sort_timestamp) VALUES (?, ?, 'single', 1700000000000)"
    ).run(ownerFolderId, workSourcePath).lastInsertRowid
  );
  const imageId = Number(
    database.prepare(
      `INSERT INTO images(
         folder_id, filename, extension, relative_path, absolute_path, file_size,
         width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms,
         first_seen_at, sort_timestamp, thumbnail_path, preview_path
       ) VALUES (?, '01.jpg', 'jpg', ?, ?, 15, 1, 1, 'image', 'image/jpeg', ?, 1000, '2026-09-03', 1700000000000, 't.webp', 'p.webp')`
    ).run(workFolderId, `${workSourcePath}/01.jpg`, path.join(workPath, '01.jpg'), `fp-${++indexedWorkSeq}`).lastInsertRowid
  );
  database.prepare('INSERT INTO post_items(post_id, image_id, position) VALUES (?, ?, 1)').run(postId, imageId);
}

function seedCollection(
  database: DatabaseSync,
  creatorIdValue: number,
  creatorName: string,
  postId: string,
  works: Array<{ order: number; sourceOrder: string; label: string }>
): void {
  const now = '2026-09-03T00:00:00.000Z';
  const collectionId = Number(
    database.prepare(
      `INSERT INTO archive_catalog_collections (
         creator_id, source, source_collection_id, title, observed_at, is_active, created_at, updated_at
       ) VALUES (?, 'costuan', ?, ?, ?, 1, ?, ?)`
    ).run(creatorIdValue, postId, `${creatorName} COSPLAY写真合集[${works.length}套][持续更新]`, now, now, now).lastInsertRowid
  );
  for (const work of works) {
    const workId = Number(
      database.prepare(
        `INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at)
         VALUES (?, ?, ?, ?)`
      ).run(creatorIdValue, work.label, now, now).lastInsertRowid
    );
    database.prepare(
      `INSERT INTO archive_catalog_source_works (
         work_id, collection_id, source, source_work_id, source_order, source_order_label,
         source_title, raw_title, is_active, first_seen_at, last_seen_at
       ) VALUES (?, ?, 'costuan', ?, ?, ?, ?, ?, 1, ?, ?)`
    ).run(workId, collectionId, `${postId}:${work.sourceOrder}`, work.order, work.sourceOrder, work.label, `${creatorName} ${work.sourceOrder} ${work.label}`, now, now);
  }
}

async function seedThreeCreators(
  database: DatabaseSync,
  galleryRoot: string
): Promise<CreatorIds> {
  seedCreators(database, [
    { name: 'Creator A', preference: 'liked', rating: 'R15' },
    { name: 'Creator B', preference: 'liked', rating: 'R15' },
    { name: 'Creator C', preference: 'liked', rating: 'R18' }
  ]);
  const ids = {
    a: creatorId(database, 'Creator A'),
    b: creatorId(database, 'Creator B'),
    c: creatorId(database, 'Creator C')
  };
  seedCollection(database, ids.a, 'Creator A', 'a', [
    { order: 1, sourceOrder: 'NO.001', label: '已有作品' },
    { order: 2, sourceOrder: 'NO.002', label: '新增作品' },
    { order: 3, sourceOrder: 'NO.003', label: '仍缺作品' },
    { order: 4, sourceOrder: 'NO.004', label: '失效作品' }
  ]);
  seedCollection(database, ids.b, 'Creator B', 'b', [
    { order: 1, sourceOrder: 'NO.001', label: '稳定作品' }
  ]);
  seedCollection(database, ids.c, 'Creator C', 'c', [
    { order: 1, sourceOrder: 'NO.001', label: '原始名称' }
  ]);
  const catalog = new ArchiveCatalogService(database);
  await Promise.all([
    writeWork(database, galleryRoot, 'Creator A', 'Creator A NO.001 已有作品'),
    writeWork(database, galleryRoot, 'Creator B', 'Creator B NO.001 稳定作品'),
    writeWork(database, galleryRoot, 'Creator C', 'Creator C NO.001 原始名称')
  ]);
  await catalog.reconcileLocalRoot(galleryRoot);
  return ids;
}

describe('creator-scoped archive ledger isolation', () => {
  let tempRoot: string;
  let galleryRoot: string;
  let database: DatabaseSync;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-scoped-ledger-'));
    galleryRoot = path.join(tempRoot, 'gallery');
    database = new DatabaseSync(':memory:');
    database.exec(schemaSql);
  });

  afterEach(async () => {
    database.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('reconciles only the target creator while preserving other rows byte-for-byte', async () => {
    const ids = await seedThreeCreators(database, galleryRoot);
    const c1 = sourceWork(database, ids.c, 1);
    database.prepare(
      `UPDATE archive_catalog_source_works
       SET source_title = '完全不同的远端标题'
       WHERE id = ?`
    ).run(c1.id);

    expect(areCostuanTitlesCompatible(
      'Creator C NO.001 原始名称',
      '完全不同的远端标题',
      ['Creator C']
    )).toBe(false);
    const nonTargetBefore = snapshotCreators(database, [ids.b, ids.c]);
    const a1Before = database.prepare(
      `SELECT local_works.work_id, local_works.match_status, local_works.match_method
       FROM archive_catalog_local_works local_works
       JOIN archive_catalog_local_creator_folders local_folders
         ON local_folders.id = local_works.local_creator_folder_id
       WHERE local_folders.creator_id = ? AND local_works.parsed_source_order = 1`
    ).get(ids.a);

    await writeWork(database, galleryRoot, 'Creator A', 'Creator A NO.002 新增作品');
    const catalog = new ArchiveCatalogService(database);
    const first = await catalog.reconcileLocalCreators({
      rootPath: galleryRoot,
      creators: [{ creatorId: ids.a, folderName: 'Creator A' }]
    });

    expect(first).toMatchObject({
      creatorFolders: 1,
      matchedCreatorFolders: 1,
      localWorks: 2,
      matchedWorks: 2,
      ambiguousWorks: 0
    });
    expect(database.prepare(
      `SELECT local_works.work_id, local_works.match_status, local_works.match_method
       FROM archive_catalog_local_works local_works
       JOIN archive_catalog_local_creator_folders local_folders
         ON local_folders.id = local_works.local_creator_folder_id
       WHERE local_folders.creator_id = ? AND local_works.parsed_source_order = 1`
    ).get(ids.a)).toEqual(a1Before);
    expect(snapshotCreators(database, [ids.b, ids.c])).toBe(nonTargetBefore);

    const cLink = database.prepare(
      `SELECT local_works.work_id, local_works.match_status, local_works.match_method
       FROM archive_catalog_local_works local_works
       JOIN archive_catalog_local_creator_folders local_folders
         ON local_folders.id = local_works.local_creator_folder_id
       WHERE local_folders.creator_id = ?`
    ).get(ids.c);
    expect(cLink).toMatchObject({ work_id: c1.work_id, match_status: 'matched' });
  });

  it('fails closed for empty, invalid, mismatched, or non-direct creator scopes', async () => {
    const ids = await seedThreeCreators(database, galleryRoot);
    const catalog = new ArchiveCatalogService(database);
    const before = snapshotCreators(database, [ids.a, ids.b, ids.c]);

    await expect(catalog.reconcileLocalCreators({ rootPath: galleryRoot, creators: [] }))
      .rejects.toThrow(/at least one|\u81f3\u5c11/u);
    await expect(catalog.reconcileLocalCreators({
      rootPath: galleryRoot,
      creators: [{ creatorId: 999_999, folderName: 'Creator A' }]
    })).rejects.toThrow(/does not exist|\u4e0d\u5b58\u5728/u);
    await expect(catalog.reconcileLocalCreators({
      rootPath: galleryRoot,
      creators: [{ creatorId: ids.b, folderName: 'Creator A' }]
    })).rejects.toThrow(/cannot uniquely match|\u65e0\u6cd5\u552f\u4e00\u5bf9\u5e94/u);
    await expect(catalog.reconcileLocalCreators({
      rootPath: galleryRoot,
      creators: [{ creatorId: ids.a, folderName: path.join('Creator A', 'nested') }]
    })).rejects.toThrow(/direct child|\u76f4\u63a5\u5b50\u76ee\u5f55/u);
    expect(snapshotCreators(database, [ids.a, ids.b, ids.c])).toBe(before);
  });

  it('keeps a valid persistent relationship stable across repeated explicit full reconciliation', async () => {
    const ids = await seedThreeCreators(database, galleryRoot);
    const c1 = sourceWork(database, ids.c, 1);
    database.prepare(
      `UPDATE archive_catalog_source_works
       SET source_title = '改名后与本地完全不兼容'
       WHERE id = ?`
    ).run(c1.id);
    expect(areCostuanTitlesCompatible(
      'Creator C NO.001 原始名称',
      '改名后与本地完全不兼容',
      ['Creator C']
    )).toBe(false);

    const catalog = new ArchiveCatalogService(database);
    const before = snapshotCreators(database, [ids.a, ids.b, ids.c]);
    const first = await catalog.reconcileLocalRoot(galleryRoot);
    const afterFirst = snapshotCreators(database, [ids.a, ids.b, ids.c]);
    const second = await catalog.reconcileLocalRoot(galleryRoot);
    expect(first).toMatchObject({ matchedWorks: 3, ambiguousWorks: 0 });
    expect(second).toMatchObject({ matchedWorks: 3, ambiguousWorks: 0 });
    expect(afterFirst).toBe(before);
    expect(snapshotCreators(database, [ids.a, ids.b, ids.c])).toBe(afterFirst);

    const cLink = database.prepare(
      `SELECT work_id, match_status, match_method
       FROM archive_catalog_local_works
       WHERE work_id = ?`
    ).get(c1.work_id);
    expect(cLink).toMatchObject({ work_id: c1.work_id, match_status: 'matched' });
  });
});
