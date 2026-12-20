import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import {
  ArchiveLocalFulfillmentService,
  acquisitionHeldSql,
  captureMediaAdjustment,
  fulfillmentValidSql,
  localVersionMatchesSql,
  recordMediaAdjustment,
  sourceNeedsAcquisitionSql
} from '../src/services/archive-local-fulfillment-service.js';
import { WorkIdentityService } from '../src/services/work-identity-service.js';

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'local-accept-'));
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  db.exec(`INSERT INTO archive_catalog_creators(id,canonical_name,normalized_name,seed_source,seed_source_creator_id) VALUES(1,'Synthetic','synthetic','fixture','one');
  INSERT INTO archive_catalog_works(id,creator_id,display_title) VALUES(1,1,'Local title');
  INSERT INTO archive_catalog_collections(id,creator_id,source,source_collection_id,title,observed_at) VALUES(1,1,'costuan','fixture','Fixture','now');
  INSERT INTO archive_catalog_source_works(id,work_id,collection_id,source,source_work_id,source_order,source_title,media_summary,first_seen_at,last_seen_at) VALUES(1,1,1,'costuan','NO.030',30,'Source title','31P','now','now');
  INSERT INTO archive_catalog_local_creator_folders(id,creator_id,root_path,relative_path,absolute_path,folder_name,match_status,scanned_at) VALUES(1,1,'/fixture','Synthetic','/fixture/Synthetic','Synthetic','matched','now');
  INSERT INTO folders(id,slug,name,folder_path) VALUES(1,'synthetic','Synthetic','/fixture');
  INSERT INTO posts(id,folder_id,source_path,sort_timestamp) VALUES(1,1,'/fixture/32',1);
  INSERT INTO images(id,folder_id,filename,extension,relative_path,absolute_path,file_size,width,height,mime_type,checksum_or_fingerprint,mtime_ms,first_seen_at,sort_timestamp,thumbnail_path,preview_path) VALUES(1,1,'a.jpg','jpg','a.jpg','/fixture/a.jpg',1,1,1,'image/jpeg','fixture',1,'now',1,'thumb','preview');
  INSERT INTO post_items(post_id,image_id,position) VALUES(1,1,1);
  INSERT INTO archive_catalog_download_tasks(id,source_work_id,provider,target_root,target_relative_directory,target_filename,status,claimed_by,attempt_count,created_at,updated_at) VALUES(1,1,'baidu','/inbox','Synthetic','030.7z','staged','historical-worker',3,'before','before');`);
  db.prepare(`INSERT INTO archive_catalog_local_works(id,local_creator_folder_id,work_id,post_id,identity_policy,relative_path,absolute_path,folder_name,image_count,total_bytes,match_status,scanned_at) VALUES(1,1,1,1,'manual','NO.032',?,'NO.032',1,1,'matched','now')`).run(dir);
  db.exec(`INSERT INTO archive_catalog_work_decisions(decision_key,kind,work_id,local_work_id,source_work_id,reason,payload_json) VALUES('identity','same_work',1,1,1,'User confirmed','{}')`);
  const service = new ArchiveLocalFulfillmentService(db);
  const accept = () => service.accept({ decisionKey: 'accept-one', sourceWorkId: 1, localWorkId: 1, taskIds: [1], reason: 'Accept existing version, not byte identical' });
  const evalState = (sourceWorkId = 1) => {
    const row = db.prepare(
      `SELECT
         ${fulfillmentValidSql('s')} AS fulfilled,
         ${sourceNeedsAcquisitionSql('s')} AS missing,
         ${acquisitionHeldSql('s')} AS held
       FROM archive_catalog_source_works s
       WHERE s.id = ?`
    ).get(sourceWorkId) as { fulfilled: number; missing: number; held: number };
    return {
      ...row,
      acquisitionState: row.fulfilled ? 'local_satisfied' : row.held ? 'review_required' : 'missing'
    };
  };
  return { db, accept, evalState, clean() { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

describe('explicit local acquisition satisfaction', () => {
  it('preserves the accepted byte format, media order, and relocation-only fallback', () => {
    const f = fixture();
    try {
      f.db.exec(`UPDATE post_items SET position=2 WHERE post_id=1;
        INSERT INTO images(id,folder_id,filename,extension,relative_path,absolute_path,file_size,width,height,mime_type,checksum_or_fingerprint,mtime_ms,first_seen_at,sort_timestamp,thumbnail_path,preview_path)
        SELECT 2,folder_id,'b.jpg',extension,'b.jpg','/fixture/b.jpg',file_size,width,height,mime_type,'second',mtime_ms,first_seen_at,sort_timestamp,thumbnail_path,preview_path FROM images WHERE id=1;
        INSERT INTO post_items(post_id,image_id,position) VALUES(1,2,1);`);
      f.accept();
      const row = f.db.prepare(`SELECT local_snapshot_json, json_extract(local_snapshot_json,'$.media') AS media
        FROM archive_catalog_local_fulfillments`).get()!;
      const stored = String(row.local_snapshot_json);
      // SQLite versions differ in how scalar subqueries carry the JSON subtype.
      // Compare every byte with the previous ordered aggregate on this same engine.
      const original = f.db.prepare(`SELECT json_object(
        'workId',1,'path','Synthetic/NO.032','images',1,'videos',0,'bytes',1,
        'post',(SELECT json_array(id,source_path,is_deleted,is_trashed) FROM posts WHERE id=1),
        'media',(SELECT json_group_array(json_array(i.position,m.id,m.relative_path,m.media_type,m.file_size,
          m.checksum_or_fingerprint,m.mtime_ms,m.is_deleted,m.is_trashed) ORDER BY i.position,m.id)
          FROM post_items i CROSS JOIN images m ON m.id=i.image_id WHERE i.post_id=1)) AS snapshot`).get()!;
      expect(stored).toBe(original.snapshot);
      expect(JSON.parse(String(row.media))).toEqual([
        [1,2,'b.jpg','image',1,'second',1,0,0], [2,1,'a.jpg','image',1,'fixture',1,0,0]
      ]);
      f.db.exec('PRAGMA reverse_unordered_selects=ON');
      const check = f.db.prepare(`SELECT ${localVersionMatchesSql('$snapshot', 'l')} AS ok FROM archive_catalog_local_works l WHERE l.id=1`);
      const matches = (snapshot: string) => check.get({ $snapshot: snapshot })!.ok;
      expect(matches(stored)).toBe(1);
      expect(matches(' ' + stored)).toBe(0);
      expect(matches('{broken')).toBe(0);
      // Alter only the path. JS JSON re-serialization would also change SQLite's numeric representation.
      const withPath = (value: string) => String(f.db.prepare("SELECT json_set(?, '$.path', ?) AS value").get(stored, value)!.value);
      const legacy = withPath('X:/previous/' + JSON.parse(stored).path);
      expect(matches(legacy)).toBe(1);
      expect(matches(withPath('X:/other'))).toBe(0);
      f.db.exec("UPDATE images SET checksum_or_fingerprint='edited' WHERE id=2");
      expect(matches(stored)).toBe(0);
      expect(matches(legacy)).toBe(0);
    } finally { f.clean(); }
  });

  it('records manual media adjustments without changing accepted history and rejects unrelated subsequent changes', () => {
    const f = fixture();
    try {
      f.db.exec(`INSERT INTO images(id,folder_id,filename,extension,relative_path,absolute_path,file_size,width,height,mime_type,checksum_or_fingerprint,mtime_ms,first_seen_at,sort_timestamp,thumbnail_path,preview_path)
       SELECT 2,folder_id,'ad.jpg',extension,'ad.jpg','/fixture/ad.jpg',file_size,width,height,mime_type,'advertisement',mtime_ms,first_seen_at,sort_timestamp,thumbnail_path,preview_path FROM images WHERE id=1;
       INSERT INTO post_items(post_id,image_id,position) VALUES(1,2,2);`);
      f.accept();
      const before = f.db.prepare('SELECT * FROM archive_catalog_local_fulfillments').all();
      f.db.exec('BEGIN IMMEDIATE');
      const captured = captureMediaAdjustment(f.db, 1);
      expect(captured).toHaveLength(1);
      f.db.exec('DELETE FROM post_items WHERE image_id=2; UPDATE images SET is_trashed=1,is_deleted=1 WHERE id=2');
      recordMediaAdjustment(f.db, captured, 'User removed advertisement');
      f.db.exec('COMMIT');
      expect(f.evalState(1).acquisitionState).toBe('local_satisfied');
      expect(f.db.prepare('SELECT * FROM archive_catalog_local_fulfillments').all()).toEqual(before);
      expect(f.db.prepare('SELECT reason FROM media_fulfillment_adjustments').get()).toEqual({ reason: 'User removed advertisement' });
      f.db.exec("UPDATE images SET checksum_or_fingerprint='changed' WHERE id=1");
      expect(f.evalState(1).acquisitionState).toBe('review_required');
      f.db.exec('BEGIN IMMEDIATE');
      expect(captureMediaAdjustment(f.db, 1)).toEqual([]);
      f.db.exec('ROLLBACK');
    } finally {
      f.clean();
    }
  });

  it('preserves an authorized empty-state adjustment so restoring the last media satisfies the original acceptance', () => {
    const f = fixture();
    try {
      f.accept();
      f.db.exec('BEGIN IMMEDIATE');
      const removed = captureMediaAdjustment(f.db, 1);
      f.db.exec('DELETE FROM post_items; UPDATE images SET is_trashed=1,is_deleted=1; UPDATE posts SET is_trashed=1,is_deleted=1');
      recordMediaAdjustment(f.db, removed, 'Trash last image');
      f.db.exec('COMMIT');
      expect(f.evalState(1)).toMatchObject({ acquisitionState: 'review_required', missing: 1, held: 1 });
      f.db.exec('BEGIN IMMEDIATE');
      const restored = captureMediaAdjustment(f.db, 1);
      expect(restored).toHaveLength(1);
      f.db.exec('INSERT INTO post_items(post_id,image_id,position) VALUES(1,1,1); UPDATE images SET is_trashed=0,is_deleted=0; UPDATE posts SET is_trashed=0,is_deleted=0');
      recordMediaAdjustment(f.db, restored, 'Restore last image');
      f.db.exec('COMMIT');
      expect(f.evalState(1)).toMatchObject({ acquisitionState: 'local_satisfied', fulfilled: 1, missing: 0 });
      expect(f.db.prepare('SELECT COUNT(*) n FROM media_fulfillment_adjustments').get()).toEqual({ n: 2 });
    } finally {
      f.clean();
    }
  });

  it('never approves an already changed source when recording a later media adjustment', () => {
    const f = fixture();
    try {
      f.accept();
      f.db.exec("UPDATE archive_catalog_source_works SET media_summary='Changed' WHERE id=1; BEGIN IMMEDIATE");
      expect(captureMediaAdjustment(f.db, 1)).toEqual([]);
      f.db.exec('ROLLBACK');
      expect(f.evalState(1).acquisitionState).toBe('review_required');
    } finally {
      f.clean();
    }
  });

  it.each([
    "UPDATE images SET checksum_or_fingerprint='different' WHERE id=1",
    'UPDATE images SET mtime_ms=2 WHERE id=1',
    "UPDATE images SET relative_path='changed.jpg' WHERE id=1",
    'UPDATE images SET file_size=2 WHERE id=1',
    'UPDATE images SET is_trashed=1 WHERE id=1',
    'UPDATE post_items SET position=2 WHERE image_id=1',
    "UPDATE posts SET source_path='different' WHERE id=1",
    'UPDATE posts SET is_deleted=1 WHERE id=1',
    "UPDATE archive_catalog_source_works SET source_title='new declaration' WHERE id=1",
    'UPDATE archive_catalog_source_works SET source_order=31 WHERE id=1',
    "UPDATE archive_catalog_source_works SET metadata_json='{}' WHERE id=1",
    "UPDATE archive_catalog_work_decisions SET state='revoked' WHERE kind='accept_version'"
  ])('re-evaluates full acceptance evidence on the next request: %s', (mutation) => {
    const f = fixture();
    try {
      f.accept();
      expect(f.evalState(1)).toMatchObject({ missing: 0, acquisitionState: 'local_satisfied' });
      const history = f.db.prepare('SELECT * FROM archive_catalog_download_tasks').all();
      f.db.exec(mutation);
      expect(f.evalState(1)).toMatchObject({ missing: 1, acquisitionState: 'review_required' });
      expect(f.db.prepare('SELECT * FROM archive_catalog_download_tasks').all()).toEqual(history);
    } finally {
      f.clean();
    }
  });

  it('revokes only fulfillment derived from the exact source binding, preserving staged execution history', () => {
    const f = fixture();
    try {
      const identity = new WorkIdentityService(f.db);
      const binding = identity.bindSource({ workId: 1, collectionId: 1, sourceWorkId: 'NO.030', key: 'bind-source', reason: 'Confirmed external relation' });
      f.accept();
      f.db.exec(`INSERT INTO archive_catalog_source_works(id,work_id,collection_id,source,source_work_id,source_order,source_title,media_summary,first_seen_at,last_seen_at)
       VALUES(2,1,1,'costuan','NO.031',31,'Other source','31P','now','now');
       INSERT INTO archive_catalog_download_tasks(id,source_work_id,provider,target_root,target_relative_directory,target_filename,status,attempt_count)
       VALUES(2,2,'baidu','/inbox','Synthetic','031.7z','staged',2);`);
      new ArchiveLocalFulfillmentService(f.db).accept({ decisionKey: 'accept-other', sourceWorkId: 2, localWorkId: 1, taskIds: [2], reason: 'Separately confirmed' });
      const history = f.db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all();
      identity.revoke(binding, 'Correction requires review');
      expect(f.db.prepare('SELECT source_work_id,state FROM archive_catalog_local_fulfillments ORDER BY source_work_id').all())
        .toEqual([{ source_work_id: 1, state: 'revoked' }, { source_work_id: 2, state: 'active' }]);
      expect(f.evalState(1).acquisitionState).toBe('review_required');
      expect(f.evalState(2).acquisitionState).toBe('local_satisfied');
      expect(f.db.prepare('SELECT * FROM archive_catalog_download_tasks ORDER BY id').all()).toEqual(history);
    } finally {
      f.clean();
    }
  });

  it('retains staged worker/history and replays idempotently', () => {
    const f = fixture();
    try {
      const before = f.db.prepare('SELECT * FROM archive_catalog_download_tasks').all();
      expect(f.accept().replayed).toBe(false);
      expect(f.accept().replayed).toBe(true);
      expect(f.db.prepare('SELECT * FROM archive_catalog_download_tasks').all()).toEqual(before);
      expect(f.evalState(1)).toMatchObject({ missing: 0, acquisitionState: 'local_satisfied' });
    } finally {
      f.clean();
    }
  });

  it('rejects active claims without changing execution ownership or adding decisions', () => {
    const f = fixture();
    try {
      f.db.exec("UPDATE archive_catalog_download_tasks SET status='claimed'");
      expect(f.accept).toThrow(/活动/);
      expect(f.db.prepare('SELECT COUNT(*) n FROM archive_catalog_local_fulfillments').get()).toEqual({ n: 0 });
      expect(f.db.prepare('SELECT claimed_by FROM archive_catalog_download_tasks WHERE id=1').get()).toEqual({ claimed_by: 'historical-worker' });
    } finally {
      f.clean();
    }
  });

  it('changed source or revoked acceptance becomes review hold, not automatic reacquisition', () => {
    const f = fixture();
    try {
      f.accept();
      f.db.exec("UPDATE archive_catalog_source_works SET media_summary='32P'");
      expect(f.evalState(1)).toMatchObject({ missing: 1, held: 1, acquisitionState: 'review_required' });
      f.db.exec("UPDATE archive_catalog_work_decisions SET state='revoked' WHERE kind='accept_version'");
      expect(f.evalState(1)).toMatchObject({ missing: 1, held: 1, acquisitionState: 'review_required' });
    } finally {
      f.clean();
    }
  });

  it('requires indexed nonempty local copy and exact task scope', () => {
    const f = fixture();
    try {
      f.db.exec('DELETE FROM post_items');
      expect(f.accept).toThrow(/媒体索引/);
    } finally {
      f.clean();
    }
  });

  it('review-held source stays missing coverage rather than being counted as satisfied', () => {
    const f = fixture();
    try {
      f.accept();
      f.db.exec("UPDATE archive_catalog_source_works SET media_summary='different declaration'");
      expect(f.evalState(1)).toMatchObject({ fulfilled: 0, missing: 1, held: 1, acquisitionState: 'review_required' });
    } finally {
      f.clean();
    }
  });

  it('invalidates acceptance when indexed bytes change despite identical counts and aggregate size', () => {
    const f = fixture();
    try {
      f.accept();
      f.db.exec("UPDATE archive_catalog_local_works SET scanned_at='later'; UPDATE images SET updated_at='later',thumbnail_path='new-thumb'");
      expect(f.evalState(1).acquisitionState).toBe('local_satisfied');
      f.db.exec("UPDATE images SET checksum_or_fingerprint='changed-content' WHERE id=1");
      expect(f.evalState(1)).toMatchObject({ missing: 1, held: 1, acquisitionState: 'review_required' });
      expect(f.db.prepare('SELECT image_count,total_bytes FROM archive_catalog_local_works WHERE id=1').get()).toEqual({ image_count: 1, total_bytes: 1 });
    } finally {
      f.clean();
    }
  });

  it('soft-deleted primary Post invalidates accepted coverage without rewriting staged history', () => {
    const f = fixture();
    try {
      f.accept();
      const before = f.db.prepare('SELECT * FROM archive_catalog_download_tasks').all();
      f.db.exec('UPDATE posts SET is_deleted=1 WHERE id=1');
      expect(f.evalState(1)).toMatchObject({ fulfilled: 0, missing: 1, held: 1, acquisitionState: 'review_required' });
      expect(f.db.prepare('SELECT * FROM archive_catalog_download_tasks').all()).toEqual(before);
    } finally {
      f.clean();
    }
  });
});
