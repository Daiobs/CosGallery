import { DatabaseSync } from 'node:sqlite';
import { existsSync, lstatSync, statSync } from 'node:fs';
import path from 'node:path';
import { databaseManager } from '../db/database.js';
import { tableExists } from '../db/schema-compat.js';
import { PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER, PRIMARY_VOLUME_ID } from '../db/storage-volume-bootstrap.js';
import { volumeResolver } from './volume-resolver.js';
import { assertWorkNotRemoved, workRemovedSql } from './work-removal-guards.js';

// Observation timestamps deliberately do not version content. Changes to the
// actual source declaration require another explicit acceptance.
export const sourceVersionSql = (s: string) => `json_object('workId',${s}.work_id,'sourceId',${s}.source_work_id,'order',${s}.source_order,'title',${s}.source_title,'media',${s}.media_summary,'metadata',${s}.metadata_json)`;
const pathFoldSql = (expr: string) => (process.platform === 'win32' ? `lower(${expr})` : expr);
export const localRelativePathSql = (l: string) => `COALESCE(
 (SELECT CASE
   WHEN trim(replace(version_folder.relative_path,char(92),'/'),'/')='' THEN trim(replace(${l}.relative_path,char(92),'/'),'/')
   WHEN trim(replace(${l}.relative_path,char(92),'/'),'/')='' THEN trim(replace(version_folder.relative_path,char(92),'/'),'/')
   ELSE trim(replace(version_folder.relative_path,char(92),'/'),'/') || '/' || trim(replace(${l}.relative_path,char(92),'/'),'/')
  END
  FROM archive_catalog_local_creator_folders version_folder WHERE version_folder.id=${l}.local_creator_folder_id),
 trim(replace(${l}.relative_path,char(92),'/'),'/'))`;
// Reuse the existing media-index evidence, not another filesystem hash pass.
// Ordering is explicit; scan/thumbnail timestamps and host-specific absolute root prefixes are deliberately excluded.
export const localVersionSql = (l: string) => `json_object('workId',${l}.work_id,'path',${localRelativePathSql(l)},'images',${l}.image_count,'videos',${l}.video_count,'bytes',${l}.total_bytes,
 'post',(SELECT json_array(version_post.id,version_post.source_path,version_post.is_deleted,version_post.is_trashed) FROM posts version_post WHERE version_post.id=${l}.post_id),
 'media',(SELECT json_group_array(json_array(version_item.position,version_image.id,version_image.relative_path,version_image.media_type,version_image.file_size,version_image.checksum_or_fingerprint,version_image.mtime_ms,version_image.is_deleted,version_image.is_trashed) ORDER BY version_item.position,version_image.id)
 FROM post_items version_item CROSS JOIN images version_image ON version_image.id=version_item.image_id WHERE version_item.post_id=${l}.post_id))`;
const authorizedLocalVersionSql = (f: string) => `COALESCE((SELECT adjustment.after_snapshot_json
 FROM media_fulfillment_adjustments adjustment WHERE adjustment.fulfillment_id=${f}.id
 ORDER BY adjustment.id DESC LIMIT 1),${f}.local_snapshot_json)`;
/**
 * Accepts exact relative-path snapshots as well as legacy absolute-path snapshots whose
 * `$.path` resolves to the same creator/work relative path after a valid library relocation.
 */
export const localVersionMatchesSql = (snapshotExpr: string, l: string) => {
 const snapPath = `rtrim(replace(CAST(json_extract(${snapshotExpr},'$.path') AS TEXT),char(92),'/'),'/')`;
 const relPath = localRelativePathSql(l);
 const relSuffix = `('/' || ${relPath})`;
 // Evaluate localVersionSql(l) at most once: if $.path already matches the current relative path,
 // compare the full JSON verbatim; otherwise verify relocated path match before computing localVersionSql(l).
 return `(json_valid(${snapshotExpr}) AND (
  CASE
   WHEN json_extract(${snapshotExpr},'$.path')=${relPath} THEN ${snapshotExpr}=${localVersionSql(l)}
   ELSE (
    json_type(${snapshotExpr},'$.path')='text'
    AND (${pathFoldSql(snapPath)}=${pathFoldSql(relPath)}
     OR ${pathFoldSql(snapPath)}=${pathFoldSql(`rtrim(replace(${l}.absolute_path,char(92),'/'),'/')`)}
     OR (${relPath}<>'' AND length(${snapPath})>=length(${relSuffix})
      AND ${pathFoldSql(`substr(${snapPath},length(${snapPath})-length(${relSuffix})+1)`)}=${pathFoldSql(relSuffix)}))
    AND json_remove(${snapshotExpr},'$.path')=json_remove(${localVersionSql(l)},'$.path')
   )
  END
 ))`;
};
export const fulfillmentValidSql = (s: string) => `EXISTS (SELECT 1 FROM archive_catalog_local_fulfillments fulfilled
 JOIN archive_catalog_work_decisions accepted ON accepted.id=fulfilled.decision_id
 JOIN archive_catalog_local_works accepted_local ON accepted_local.id=fulfilled.local_work_id
 JOIN archive_catalog_local_creator_folders accepted_folder ON accepted_folder.id=accepted_local.local_creator_folder_id
 WHERE fulfilled.source_work_id=${s}.id AND fulfilled.work_id=${s}.work_id
 AND fulfilled.state='active' AND accepted.state='active' AND accepted.kind='accept_version'
 AND accepted_local.is_active=1 AND accepted_folder.is_active=1 AND accepted_local.work_id=${s}.work_id
 AND EXISTS (SELECT 1 FROM posts accepted_post CROSS JOIN post_items accepted_item ON accepted_item.post_id=accepted_post.id CROSS JOIN images accepted_image ON accepted_image.id=accepted_item.image_id WHERE accepted_post.id=accepted_local.post_id AND accepted_post.is_deleted=0 AND accepted_post.is_trashed=0 AND accepted_image.is_deleted=0 AND accepted_image.is_trashed=0)
 AND NOT ${workRemovedSql(`${s}.work_id`)}
 AND fulfilled.source_snapshot_json=${sourceVersionSql(s)} AND ${localVersionMatchesSql(authorizedLocalVersionSql('fulfilled'), 'accepted_local')})`;
/** A revoked/changed acceptance is a review hold, never an automatic re-download. */
export const acquisitionHeldSql = (s: string) => `(${workRemovedSql(`${s}.work_id`)} OR EXISTS (SELECT 1 FROM archive_catalog_local_fulfillments held WHERE held.source_work_id=${s}.id)
 OR EXISTS (SELECT 1 FROM archive_catalog_collections reuse_collection,
 json_each(CASE WHEN reuse_collection.metadata_json IS NOT NULL AND json_valid(reuse_collection.metadata_json) AND json_type(reuse_collection.metadata_json,'$.localSourceReuse')='array' THEN json_extract(reuse_collection.metadata_json,'$.localSourceReuse') ELSE '[]' END) reuse_entry
 WHERE reuse_collection.id=${s}.collection_id
 AND reuse_entry.type='object'
 AND CASE WHEN reuse_entry.type='object' AND json_valid(reuse_entry.value) THEN (json_extract(reuse_entry.value,'$.sourceOrder')=${s}.source_work_id AND json_extract(reuse_entry.value,'$.status')='review') ELSE 0 END = 1)
 OR EXISTS (SELECT 1 FROM archive_catalog_local_creator_folders title_folder
 JOIN archive_catalog_local_works title_local ON title_local.local_creator_folder_id=title_folder.id,
 json_each(CASE WHEN title_local.provenance_json IS NOT NULL AND json_valid(title_local.provenance_json) AND json_type(title_local.provenance_json,'$.sourceTitleReview.candidateWorkIds')='array' THEN json_extract(title_local.provenance_json,'$.sourceTitleReview.candidateWorkIds') ELSE '[]' END) title_candidate
 WHERE title_folder.creator_id=(SELECT creator_id FROM archive_catalog_works WHERE id=${s}.work_id)
 AND title_folder.is_active=1 AND title_local.is_active=1 AND title_local.work_id IS NULL
 AND title_local.match_status='ambiguous' AND title_candidate.value=${s}.work_id))`;
export const legacyLocalCoverageSql = (s: string) => `EXISTS (SELECT 1 FROM archive_catalog_local_works legacy_local
 JOIN archive_catalog_local_creator_folders legacy_folder ON legacy_folder.id=legacy_local.local_creator_folder_id
 WHERE legacy_local.work_id=${s}.work_id AND legacy_local.is_active=1 AND legacy_folder.is_active=1
 AND legacy_local.match_status='matched' AND legacy_folder.creator_id=(SELECT creator_id FROM archive_catalog_works WHERE id=${s}.work_id)
 AND NOT EXISTS (SELECT 1 FROM archive_catalog_work_decisions manual_decision WHERE manual_decision.local_work_id=legacy_local.id))`;
// Missing coverage and permission to acquire are separate: stale/revoked
// acceptances remain uncovered, while their hold prevents silent re-download.
export const sourceNeedsAcquisitionSql = (s: string) => `(NOT ${workRemovedSql(`${s}.work_id`)} AND NOT ${legacyLocalCoverageSql(s)} AND NOT ${fulfillmentValidSql(s)})`;

export type MediaAdjustmentCapture = Array<{ fulfillmentId: number; localWorkId: number; before: string }>;

/** Call immediately before and after a manual media trash/restore in one write transaction. */
export function captureMediaAdjustment(db: DatabaseSync, postId: number): MediaAdjustmentCapture {
 if (!db.isTransaction) throw new Error('Media adjustment evidence requires the media write transaction');
 // A previous authorized last-image removal is allowed here even though the
 // empty Post cannot satisfy coverage. This lets its later restore extend the
 // same evidence chain without rewriting the original acceptance snapshot.
 return db.prepare(`SELECT f.id AS fulfillmentId,l.id AS localWorkId,${localVersionSql('l')} AS before
  FROM archive_catalog_local_fulfillments f
  JOIN archive_catalog_work_decisions d ON d.id=f.decision_id
  JOIN archive_catalog_local_works l ON l.id=f.local_work_id
  JOIN archive_catalog_local_creator_folders folder ON folder.id=l.local_creator_folder_id
  JOIN archive_catalog_source_works s ON s.id=f.source_work_id
  WHERE l.post_id=? AND l.work_id=f.work_id AND s.work_id=f.work_id
    AND l.is_active=1 AND folder.is_active=1 AND f.state='active' AND d.state='active' AND d.kind='accept_version'
    AND NOT ${workRemovedSql('f.work_id')}
    AND f.source_snapshot_json=${sourceVersionSql('s')}
    AND ${localVersionMatchesSql(authorizedLocalVersionSql('f'), 'l')}`).all(postId) as unknown as MediaAdjustmentCapture;
}

export function recordMediaAdjustment(db: DatabaseSync, captured: MediaAdjustmentCapture, reason: string): void {
 if (!db.isTransaction || !reason.trim()) throw new Error('Media adjustment requires its write transaction and reason');
 const insert=db.prepare(`INSERT INTO media_fulfillment_adjustments
  (fulfillment_id,before_snapshot_json,after_snapshot_json,reason) VALUES(?,?,?,?)`);
 for (const item of captured) {
  const row=db.prepare(`SELECT ${localVersionSql('l')} AS snapshot FROM archive_catalog_local_works l WHERE id=?`).get(item.localWorkId);
  if (!row) throw new Error('Accepted local copy disappeared during media adjustment');
  if (String(row.snapshot)!==item.before) insert.run(item.fulfillmentId,item.before,String(row.snapshot),reason);
 }
}

export class ArchiveLocalFulfillmentService {
 constructor(private readonly database: DatabaseSync = databaseManager.connection) {}
 accept(options: {
  decisionKey: string;
  sourceWorkId: number;
  localWorkId: number;
  taskIds: number[];
  reason: string;
  /** Internal fast-path: caller already ran outside-tx probeVolumeById + lstatSync and verified the DB TOCTOU fingerprint inside the same transaction. */
  preverifiedOnlineLocalWorkId?: number;
 }) {
  if (!options.decisionKey.trim() || !options.reason.trim() || !Array.isArray(options.taskIds)
   || options.taskIds.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('明确版本接受需要决定键、理由及精确任务集合。');
  this.database.exec('SAVEPOINT accept_local_version');
  try {
   const source=this.database.prepare(`SELECT *,${sourceVersionSql('s')} AS snapshot FROM archive_catalog_source_works s WHERE id=?`).get(options.sourceWorkId) as any;
   const local=this.database.prepare(`SELECT l.*,f.creator_id, f.volume_id, f.root_path AS folder_root_path, f.is_active AS folder_active,${localVersionSql('l')} AS snapshot FROM archive_catalog_local_works l JOIN archive_catalog_local_creator_folders f ON f.id=l.local_creator_folder_id WHERE l.id=?`).get(options.localWorkId) as any;
   if(!source || !local || !source.is_active || !local.is_active || !local.folder_active || local.work_id!==source.work_id) throw new Error('接受版本必须是同一 Work 的有效来源和本地副本。');
   assertWorkNotRemoved(this.database,source.work_id);
   if (options.preverifiedOnlineLocalWorkId !== local.id) {
    const resolvedLocalDir = this.resolveVerifiedLocalDirectoryPath(local);
    if(!existsSync(resolvedLocalDir) || lstatSync(resolvedLocalDir).isSymbolicLink() || !statSync(resolvedLocalDir).isDirectory()) throw new Error('接受版本的本地目录不可用。');
   }
   if(!local.post_id || !this.database.prepare('SELECT 1 FROM posts p JOIN post_items pi ON pi.post_id=p.id JOIN images i ON i.id=pi.image_id WHERE p.id=? AND p.is_deleted=0 AND p.is_trashed=0 AND i.is_deleted=0 AND i.is_trashed=0 LIMIT 1').get(local.post_id)) throw new Error('本地副本尚未完成真实媒体索引，不能接受为空作品。');
   const identity=this.database.prepare(`SELECT id FROM archive_catalog_work_decisions WHERE work_id=? AND local_work_id=? AND state='active' AND kind IN ('same_work','manual','local_only','source_mapping')`).get(local.work_id,local.id);
   if(!identity) throw new Error('需要未撤销的明确作品身份决定。');
   const payload=JSON.stringify({sourceWorkId:source.id,localWorkId:local.id,taskIds:[...new Set(options.taskIds)].sort((a,b)=>a-b),source:source.snapshot,local:local.snapshot});
   const prior=this.database.prepare('SELECT id,payload_json,state FROM archive_catalog_work_decisions WHERE decision_key=?').get(options.decisionKey) as any;
   if(prior) {
    if(prior.payload_json!==payload || prior.state!=='active') throw new Error('决定键已用于不同或撤销内容，请重新明确确认。');
    this.database.exec('RELEASE accept_local_version'); return {decisionId:prior.id,replayed:true};
   }
   const tasks=this.database.prepare('SELECT id,status,claimed_by FROM archive_catalog_download_tasks WHERE source_work_id=?').all(source.id) as any[];
   if(tasks.some(t=>['claimed','downloading'].includes(t.status))) throw new Error('来源存在实际活动领取/下载，不可抢占或核销。');
   if(options.taskIds.length!==tasks.length || tasks.some(t=>!options.taskIds.includes(t.id))) throw new Error('任务集合已变化；必须重新确认该来源的精确任务集合。');
   const running=this.database.prepare(`SELECT id FROM local_ingest_jobs WHERE archive_download_task_id IN (SELECT id FROM archive_catalog_download_tasks WHERE source_work_id=?) AND status IN ('running','reconciling') LIMIT 1`).get(source.id);
   if(running) throw new Error('对应本地入库任务正在执行，暂缓接受版本。');
   const result=this.database.prepare(`INSERT INTO archive_catalog_work_decisions(decision_key,kind,work_id,local_work_id,source_work_id,reason,payload_json,state,created_at) VALUES (?,'accept_version',?,?,?,?,?,'active',?)`).run(options.decisionKey,source.work_id,local.id,source.id,options.reason,payload,new Date().toISOString());
   const decisionId=Number(result.lastInsertRowid);
   const insert=this.database.prepare(`INSERT INTO archive_catalog_local_fulfillments(decision_id,work_id,source_work_id,local_work_id,task_id,source_snapshot_json,local_snapshot_json,reason,state,created_at) VALUES (?,?,?,?,?,?,?,?,'active',?)`);
   for(const taskId of options.taskIds.length?options.taskIds:[null]) insert.run(decisionId,source.work_id,source.id,local.id,taskId,source.snapshot,local.snapshot,options.reason,new Date().toISOString());
   this.database.exec('RELEASE accept_local_version');return {decisionId,replayed:false};
  }catch(error){this.database.exec('ROLLBACK TO accept_local_version; RELEASE accept_local_version');throw error;}
 }

 private resolveVerifiedLocalDirectoryPath(local: {
  volume_id?: number | null;
  folder_root_path?: string | null;
  absolute_path: string;
 }): string {
  const volId = local.volume_id ?? PRIMARY_VOLUME_ID;
  if (!tableExists(this.database, 'storage_volumes')) {
   return local.absolute_path;
  }
  const volumeRow = this.database
   .prepare('SELECT id, root_path FROM storage_volumes WHERE id = ?')
   .get(volId) as { id: number; root_path: string } | undefined;
  if (!volumeRow || volumeRow.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER) {
   return local.absolute_path;
  }
  const fold = (value: string) => (process.platform === 'win32' ? value.toLocaleLowerCase() : value);
  const folderRoot = local.folder_root_path ? path.resolve(local.folder_root_path) : null;
  const rootMatchesVolume = folderRoot !== null && fold(path.resolve(volumeRow.root_path)) === fold(folderRoot);
  if (volId !== PRIMARY_VOLUME_ID || rootMatchesVolume || !existsSync(local.absolute_path)) {
   const relativePath = folderRoot ? path.relative(folderRoot, local.absolute_path).split(path.sep).join('/') : '';
   const resolved = volumeResolver.assertOnlineLocalPath(volId, relativePath, this.database);
   if (!resolved.absolutePath) {
    throw new Error('接受版本的本地目录不可用。');
   }
   return resolved.absolutePath;
  }
  return local.absolute_path;
 }
}
