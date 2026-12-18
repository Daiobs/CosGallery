import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import { ArchiveCatalogService } from '../src/services/archive-catalog-service.js';
import {
  acquisitionHeldSql,
  legacyLocalCoverageSql,
  sourceNeedsAcquisitionSql
} from '../src/services/archive-local-fulfillment-service.js';
import { seedCreators } from './creator-fixtures.js';

describe('legacy reconciliation consumes shared identity evidence', () => {
  let db: DatabaseSync;
  let root: string;
  let catalog: ArchiveCatalogService;
  let creatorId: number;

  beforeEach(async () => {
    db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'title-boundary-'));
    const resolvedRoot = path.resolve(root);
    db.prepare(
      `UPDATE storage_volumes SET root_path = ?, canonical_root_key = ? WHERE id = 1 AND root_path = '__PENDING_PRIMARY_BOOTSTRAP__'`
    ).run(resolvedRoot, resolvedRoot.toLowerCase());
    catalog = new ArchiveCatalogService(db);
    seedCreators(db, [{ name: 'Synthetic', preference: 'liked', rating: 'R15' }]);
    creatorId = (
      db.prepare("SELECT id FROM archive_catalog_creators WHERE canonical_name = 'Synthetic'").get() as { id: number }
    ).id;
  });

  afterEach(async () => {
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  function seedSourceWorks(works: Array<{ order: number; sourceOrder: string; label: string }>) {
    const now = '2026-09-01T00:00:00.000Z';
    const collectionId = Number(
      db.prepare(
        `INSERT INTO archive_catalog_collections (
           creator_id, source, source_collection_id, title, observed_at, is_active, created_at, updated_at
         ) VALUES (?, 'costuan', 'synthetic', 'Synthetic collection', ?, 1, ?, ?)`
      ).run(creatorId, now, now, now).lastInsertRowid
    );
    for (const work of works) {
      const workId = Number(
        db.prepare(
          `INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at)
           VALUES (?, ?, ?, ?)`
        ).run(creatorId, work.label, now, now).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO archive_catalog_source_works (
           work_id, collection_id, source, source_work_id, source_order, source_order_label,
           source_title, raw_title, is_active, first_seen_at, last_seen_at
         ) VALUES (?, ?, 'costuan', ?, ?, ?, ?, ?, 1, ?, ?)`
      ).run(workId, collectionId, work.sourceOrder, work.order, work.sourceOrder, work.label, `Synthetic ${work.sourceOrder} ${work.label}`, now, now);
    }
    return db.prepare('SELECT id, work_id FROM archive_catalog_source_works ORDER BY source_order').all() as Array<{ id: number; work_id: number }>;
  }

  function source(label: string) {
    return seedSourceWorks([{ order: 1, sourceOrder: 'NO.001', label }])[0]!;
  }

  function evalSourceFlags(sourceWorkId: number) {
    return db.prepare(
      `SELECT
         ${legacyLocalCoverageSql('s')} AS legacy_covered,
         ${sourceNeedsAcquisitionSql('s')} AS needs_acquisition,
         ${acquisitionHeldSql('s')} AS acquisition_held
       FROM archive_catalog_source_works s
       WHERE s.id = ?`
    ).get(sourceWorkId) as { legacy_covered: number; needs_acquisition: number; acquisition_held: number };
  }

  async function local(name: string) {
    const directory = path.join(root, 'Synthetic', name);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'one.jpg'), 'synthetic');
    return directory;
  }

  it.each([
    ['Synthetic 001 Summer', 'Summer'],
    ['Synthetic summer', 'Summer'],
    ['Synthetic Summer-Night', 'Summer Night'],
    ['Synthetic NO.001 Summer Night Extra', 'Summer Night'],
    ['Synthetic NO.001 黑咝自怕', '黑丝自拍'],
    ['Synthetic 黑咝自怕', '黑丝自拍'],
    ['Synthetic NO.001 Theme 2', 'Theme 3']
  ])('holds %s for review without guessing Work identity or creating acquisition', async (name, title) => {
    const sw = source(title);
    const count = db.prepare('SELECT COUNT(*) AS count FROM archive_catalog_works').get();
    await local(name);
    expect(await catalog.reconcileLocalRoot(root)).toMatchObject({ matchedWorks: 0, ambiguousWorks: 1, unmatchedWorks: 0 });
    expect(db.prepare('SELECT work_id,match_status FROM archive_catalog_local_works').get())
      .toEqual({ work_id: null, match_status: 'ambiguous' });
    expect(evalSourceFlags(sw.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM archive_catalog_work_decisions').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM archive_catalog_local_fulfillments').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM archive_catalog_works').get()).toEqual(count);
  });

  it('holds ambiguous match for review, then settles only after exact title match and gallery indexing', async () => {
    const sw = source('Summer');
    const directory = await local('Synthetic 001 Summer');
    await catalog.reconcileLocalRoot(root);
    expect(evalSourceFlags(sw.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
    await fs.rename(directory, path.join(root, 'Synthetic', 'Synthetic NO.009 Summer'));
    // Local/source numbering differs, but the unique conservative title is exact.
    expect(await catalog.reconcileLocalRoot(root)).toMatchObject({ matchedWorks: 1, ambiguousWorks: 0 });
    expect(db.prepare('SELECT work_id,match_method FROM archive_catalog_local_works WHERE is_active=1').get())
      .toMatchObject({ work_id: expect.any(Number), match_method: 'shared-exact-title' });
    // Unindexed media stays held for review until gallery indexing backs the resolved directory.
    expect(evalSourceFlags(sw.id)).toEqual({ legacy_covered: 0, needs_acquisition: 1, acquisition_held: 1 });
    const ownerFolderId = Number(db.prepare(
      "INSERT INTO folders(slug,name,folder_path,volume_id,role) VALUES('synthetic','Synthetic','Synthetic',1,'normal')"
    ).run().lastInsertRowid);
    const workFolderId = Number(db.prepare(
      "INSERT INTO folders(slug,name,folder_path,volume_id,role,carousel_owner_folder_id) VALUES('synthetic-summer','Synthetic NO.009 Summer','Synthetic/Synthetic NO.009 Summer',1,'carousel_source',?)"
    ).run(ownerFolderId).lastInsertRowid);
    const postId = Number(db.prepare(
      "INSERT INTO posts(folder_id,source_path,post_type,sort_timestamp) VALUES(?,'Synthetic/Synthetic NO.009 Summer','single',1700000000000)"
    ).run(ownerFolderId).lastInsertRowid);
    const imageId = Number(db.prepare(
      `INSERT INTO images(folder_id,filename,extension,relative_path,absolute_path,file_size,width,height,media_type,mime_type,checksum_or_fingerprint,mtime_ms,first_seen_at,sort_timestamp,thumbnail_path,preview_path)
       VALUES(?,'one.jpg','jpg','Synthetic/Synthetic NO.009 Summer/one.jpg',?,9,1,1,'image','image/jpeg','fp-one',1000,'now',1700000000000,'t.webp','p.webp')`
    ).run(workFolderId, path.join(root, 'Synthetic', 'Synthetic NO.009 Summer', 'one.jpg')).lastInsertRowid);
    db.prepare('INSERT INTO post_items(post_id,image_id,position) VALUES(?,?,1)').run(postId, imageId);
    expect(await catalog.reconcileLocalRoot(root)).toMatchObject({ matchedWorks: 1, ambiguousWorks: 0 });
    expect(evalSourceFlags(sw.id)).toEqual({ legacy_covered: 1, needs_acquisition: 0, acquisition_held: 0 });
  });

  it('does not use a source number to disambiguate two separate Work identities with the same title', async () => {
    seedSourceWorks([
      { order: 1, sourceOrder: 'NO.001', label: 'Summer' },
      { order: 2, sourceOrder: 'NO.002', label: 'Winter' }
    ]);
    // Simulate legacy identities; current imports already reject duplicate titles.
    db.prepare("UPDATE archive_catalog_source_works SET source_title='Summer' WHERE source_work_id='NO.002'").run();
    db.prepare("UPDATE archive_catalog_works SET display_title='Summer' WHERE display_title='Winter'").run();
    await local('Synthetic NO.001 Summer');
    expect(await catalog.reconcileLocalRoot(root)).toMatchObject({ matchedWorks: 0, ambiguousWorks: 1 });
    expect(db.prepare('SELECT work_id FROM archive_catalog_local_works').get()).toEqual({ work_id: null });
  });
});
