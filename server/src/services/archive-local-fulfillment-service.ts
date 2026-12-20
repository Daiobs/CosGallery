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
const normalizedPathSql = (expr: string) => `trim(replace(${expr},char(92),'/'),'/')`;
const localWorkExpectedPathSql = (l: string, f: string) => {
 const folderRel = normalizedPathSql(`${f}.relative_path`);
 const workRel = normalizedPathSql(`${l}.relative_path`);
 return `(CASE
  WHEN ${folderRel}='' THEN ${workRel}
  WHEN ${workRel}='' THEN ${folderRel}
  WHEN length(${workRel})>length(${folderRel}) AND ${pathFoldSql(`substr(${workRel},1,length(${folderRel})+1)`)}=${pathFoldSql(`${folderRel} || '/'`)} THEN ${workRel}
  ELSE ${folderRel} || '/' || ${workRel}
 END)`;
};
const localWorkChildPathSql = (l: string, f: string) => {
 const folderRel = normalizedPathSql(`${f}.relative_path`);
 const workRel = normalizedPathSql(`${l}.relative_path`);
 return `(CASE
  WHEN ${folderRel}='' THEN ${workRel}
  WHEN ${workRel}='' THEN ''
  WHEN length(${workRel})>length(${folderRel}) AND ${pathFoldSql(`substr(${workRel},1,length(${folderRel})+1)`)}=${pathFoldSql(`${folderRel} || '/'`)} THEN substr(${workRel},length(${folderRel})+2)
  ELSE ${workRel}
 END)`;
};
const pathVariantsListItemsSql = (expr: string, includeCaseVariants: boolean) => {
 const base = [
  expr,
  `${expr} || '/'`,
  `'/' || ${expr}`,
  `'/' || ${expr} || '/'`,
  `replace(${expr}, '/', char(92))`,
  `replace(${expr}, '/', char(92)) || char(92)`,
  `char(92) || replace(${expr}, '/', char(92))`
 ];
 if (includeCaseVariants) {
  base.push(
   `lower(${expr})`,
   `lower(${expr}) || '/'`,
   `replace(lower(${expr}), '/', char(92))`,
   `upper(${expr})`,
   `replace(upper(${expr}), '/', char(92))`
  );
 }
 return base.join(',');
};
const pathVariantsSql = (expr: string, includeCaseVariants = true) => `(${pathVariantsListItemsSql(expr, includeCaseVariants)})`;
const competingLocalRelativePathVariantsSql = (childExpr: string, expectedExpr: string) =>
 `(${pathVariantsListItemsSql(childExpr, true)},${pathVariantsListItemsSql(expectedExpr, true)})`;
export const postHasActiveIndexedMediaSql = (p: string, f: string) => `EXISTS (SELECT 1 FROM post_items usable_item
 CROSS JOIN images usable_image ON usable_image.id=usable_item.image_id
 JOIN folders usable_media_folder ON usable_media_folder.id=usable_image.folder_id
 WHERE usable_item.post_id=${p}.id
 AND usable_media_folder.volume_id=${f}.volume_id
 AND usable_image.is_deleted=0 AND usable_image.deleted_at IS NULL AND usable_image.is_trashed=0
 AND usable_image.media_type IN ('image','video')
 AND instr('/' || replace(usable_image.relative_path,char(92),'/'),'/_未支持格式原件/')=0
 AND instr('/' || replace(usable_image.relative_path,char(92),'/'),'/.local-admission-attachments/')=0
 AND NOT EXISTS (SELECT 1 FROM media_trash_entries usable_trash WHERE usable_trash.image_id=usable_image.id AND usable_trash.active=1))`;

/**
 * Separates "has directory" from "has usable indexed media".
 * An explicit `post_id` must resolve to an active, non-trashed, same-volume Post with active non-deleted media.
 * A historical replica with `post_id IS NULL` is valid if and ONLY if it resolves to a unique,
 * same-creator, same-volume active Post at the exact normalized path with active non-deleted media.
 *
 * All historical lookups are index-backed (`sqlite_autoindex_posts_1`, `idx_folders_volume_role`,
 * `idx_catalog_folder_gallery`, `idx_archive_local_work_post`, `sqlite_autoindex_archive_catalog_local_works_1`)
 * so 40%+ `post_id IS NULL` production DBs never suffer O(M^2) per-creator scans inside write locks.
 */
/**
 * Checks whether ANY Post row (including deleted, trashed, or attachment-only Posts) exists
 * at the legacy `post_id IS NULL` local work's normalized expected path on the same volume.
 * Uses the exact same path normalization & index-backed `IN` variant probes as `localWorkHasUsableIndexedMediaSql`.
 */
export const localWorkHasAnyLinkedPostSql = (l: string, f: string) => {
 const expectedPath = localWorkExpectedPathSql(l, f);
 const creatorFolderRel = normalizedPathSql(`${f}.relative_path`);
 const winFold = process.platform === 'win32';
 const postExistsForFolderSql = (folderPredicateSql: string) => `EXISTS (SELECT 1 FROM folders any_post_folder
   CROSS JOIN posts any_post ON +any_post.folder_id=any_post_folder.id
   WHERE ${folderPredicateSql}
   AND any_post.source_path IN ${pathVariantsSql(expectedPath, winFold)}
   AND ${pathFoldSql(normalizedPathSql('any_post.source_path'))}=${pathFoldSql(expectedPath)})`;
 return `((${f}.gallery_folder_id IS NOT NULL AND ${postExistsForFolderSql(`any_post_folder.id=${f}.gallery_folder_id AND any_post_folder.volume_id=${f}.volume_id`)})
  OR (${f}.gallery_folder_id IS NULL AND ${postExistsForFolderSql(`any_post_folder.volume_id=${f}.volume_id AND any_post_folder.folder_path IN ${pathVariantsSql(creatorFolderRel, winFold)} AND ${pathFoldSql(normalizedPathSql('any_post_folder.folder_path'))}=${pathFoldSql(creatorFolderRel)}`)}))`;
};

export const localWorkHasUsableIndexedMediaSql = (l: string, f: string) => {
 const expectedPath = localWorkExpectedPathSql(l, f);
 const expectedChild = localWorkChildPathSql(l, f);
 const creatorFolderRel = normalizedPathSql(`${f}.relative_path`);
 const winFold = process.platform === 'win32';
 const legacyPostExistsSql = (folderPredicateSql: string) => `EXISTS (SELECT 1 FROM folders legacy_post_folder
   CROSS JOIN posts legacy_post ON +legacy_post.folder_id=legacy_post_folder.id
   WHERE ${folderPredicateSql}
   AND legacy_post.source_path IN ${pathVariantsSql(expectedPath, winFold)}
   AND +legacy_post.is_deleted=0 AND legacy_post.deleted_at IS NULL AND +legacy_post.is_trashed=0
   AND ${pathFoldSql(normalizedPathSql('legacy_post.source_path'))}=${pathFoldSql(expectedPath)}
   AND NOT EXISTS (SELECT 1 FROM posts alt_post
    CROSS JOIN folders alt_folder ON alt_folder.id=alt_post.folder_id
    WHERE alt_post.source_path IN ${pathVariantsSql(expectedPath, true)}
    AND alt_post.id<>legacy_post.id AND alt_folder.volume_id=${f}.volume_id
    AND +alt_post.is_deleted=0 AND alt_post.deleted_at IS NULL AND +alt_post.is_trashed=0)
   AND NOT EXISTS (SELECT 1 FROM archive_catalog_local_works claimed_local
    WHERE claimed_local.post_id=legacy_post.id AND claimed_local.id<>${l}.id)
   AND NOT EXISTS (SELECT 1 FROM archive_catalog_local_works competing_local
    WHERE competing_local.local_creator_folder_id=${f}.id
    AND competing_local.relative_path IN ${competingLocalRelativePathVariantsSql(expectedChild, expectedPath)}
    AND +competing_local.is_active=1 AND competing_local.id<>${l}.id)
   AND ${postHasActiveIndexedMediaSql('legacy_post', f)})`;
 return `((${l}.post_id IS NOT NULL AND EXISTS (SELECT 1 FROM posts explicit_post
  JOIN folders explicit_post_folder ON explicit_post_folder.id=explicit_post.folder_id
  WHERE explicit_post.id=${l}.post_id
  AND explicit_post.is_deleted=0 AND explicit_post.deleted_at IS NULL AND explicit_post.is_trashed=0
  AND explicit_post_folder.volume_id=${f}.volume_id
  AND (${f}.gallery_folder_id IS NULL OR explicit_post.folder_id=${f}.gallery_folder_id OR explicit_post_folder.carousel_owner_folder_id=${f}.gallery_folder_id)
  AND NOT EXISTS (SELECT 1 FROM archive_catalog_local_creator_folders foreign_owner
   WHERE foreign_owner.is_active=1 AND foreign_owner.gallery_folder_id=explicit_post.folder_id
   AND foreign_owner.creator_id IS NOT NULL AND ${f}.creator_id IS NOT NULL AND foreign_owner.creator_id<>${f}.creator_id)
  AND ${postHasActiveIndexedMediaSql('explicit_post', f)}))
 OR (${l}.post_id IS NULL
  AND ${f}.creator_id IS NOT NULL AND ${f}.match_status='matched'
  AND ${expectedPath}<>''
  AND ((${f}.gallery_folder_id IS NOT NULL AND ${legacyPostExistsSql(
    `legacy_post_folder.id=${f}.gallery_folder_id AND legacy_post_folder.role='normal' AND legacy_post_folder.volume_id=${f}.volume_id
     AND NOT EXISTS (SELECT 1 FROM archive_catalog_local_creator_folders other_cf
      WHERE other_cf.is_active=1 AND other_cf.match_status='matched' AND other_cf.gallery_folder_id=${f}.gallery_folder_id
      AND other_cf.creator_id IS NOT NULL AND other_cf.creator_id<>${f}.creator_id)`
  )})
   OR (${f}.gallery_folder_id IS NULL AND ${creatorFolderRel}<>'' AND ${legacyPostExistsSql(
    `legacy_post_folder.volume_id=${f}.volume_id AND legacy_post_folder.role='normal'
     AND legacy_post_folder.folder_path IN ${pathVariantsSql(creatorFolderRel, winFold)}
     AND ${pathFoldSql(normalizedPathSql('legacy_post_folder.folder_path'))}=${pathFoldSql(creatorFolderRel)}
     AND (SELECT COUNT(*) FROM folders dup_cf
      WHERE dup_cf.volume_id=${f}.volume_id AND dup_cf.role='normal'
      AND dup_cf.folder_path IN ${pathVariantsSql(creatorFolderRel, true)})=1
     AND NOT EXISTS (SELECT 1 FROM archive_catalog_local_creator_folders other_cf_gallery
      WHERE other_cf_gallery.gallery_folder_id=legacy_post_folder.id
      AND other_cf_gallery.is_active=1 AND other_cf_gallery.id<>${f}.id
      AND (other_cf_gallery.creator_id IS NULL OR other_cf_gallery.creator_id<>${f}.creator_id))
     AND NOT EXISTS (SELECT 1 FROM archive_catalog_local_creator_folders other_cf_path
      WHERE other_cf_path.volume_id=${f}.volume_id
      AND other_cf_path.relative_path IN ${pathVariantsSql(creatorFolderRel, true)}
      AND other_cf_path.is_active=1 AND other_cf_path.id<>${f}.id)`
  )}))))`;
};
export const localRelativePathSql = (l: string) => `COALESCE(
 (SELECT CASE
   WHEN trim(replace(version_folder.relative_path,char(92),'/'),'/')='' THEN trim(replace(${l}.relative_path,char(92),'/'),'/')
   WHEN trim(replace(${l}.relative_path,char(92),'/'),'/')='' THEN trim(replace(version_folder.relative_path,char(92),'/'),'/')
   ELSE trim(replace(version_folder.relative_path,char(92),'/'),'/') || '/' || trim(replace(${l}.relative_path,char(92),'/'),'/')
  END
  FROM archive_catalog_local_creator_folders version_folder WHERE version_folder.id=${l}.local_creator_folder_id),
 trim(replace(${l}.relative_path,char(92),'/'),'/'))`;
// Reuse the existing media-index evidence, not another filesystem hash pass.
// Feed the aggregate in post_items index order so it need not sort a second copy of each JSON row.
// Scan/thumbnail timestamps and host-specific absolute root prefixes are deliberately excluded.
export const localVersionSql = (l: string) => `json_object('workId',${l}.work_id,'path',${localRelativePathSql(l)},'images',${l}.image_count,'videos',${l}.video_count,'bytes',${l}.total_bytes,
 'post',(SELECT json_array(version_post.id,version_post.source_path,version_post.is_deleted,version_post.is_trashed) FROM posts version_post WHERE version_post.id=${l}.post_id),
 'media',(SELECT json_group_array(json_array(position,id,relative_path,media_type,file_size,checksum_or_fingerprint,mtime_ms,is_deleted,is_trashed))
 FROM (SELECT version_item.position,version_image.id,version_image.relative_path,version_image.media_type,
              version_image.file_size,version_image.checksum_or_fingerprint,version_image.mtime_ms,version_image.is_deleted,version_image.is_trashed
       FROM post_items version_item CROSS JOIN images version_image ON version_image.id=version_item.image_id
       WHERE version_item.post_id=${l}.post_id ORDER BY version_item.position,version_image.id)))`;
const authorizedLocalVersionSql = (f: string) => `COALESCE((SELECT adjustment.after_snapshot_json
 FROM media_fulfillment_adjustments adjustment WHERE adjustment.fulfillment_id=${f}.id
 ORDER BY adjustment.id DESC LIMIT 1),${f}.local_snapshot_json)`;
/**
 * Accepts exact relative-path snapshots as well as legacy absolute-path snapshots whose
 * `$.path` resolves to the same creator/work relative path after a valid library relocation.
 */
export const localVersionMatchesSql = (snapshotExpr: string, l: string) => {
 const snapPath = `rtrim(replace(CAST(json_extract(saved_snapshot,'$.path') AS TEXT),char(92),'/'),'/')`;
 const relPath = localRelativePathSql(l);
 const relSuffix = `('/' || ${relPath})`;
 // Bind the latest authorized and live snapshots once. An exact match with the
 // generated JSON needs no parsing. Only a different path can use relocation rules.
 return `(SELECT CASE
   WHEN saved_snapshot=live_snapshot THEN 1
   WHEN NOT json_valid(saved_snapshot) THEN 0
   WHEN json_extract(saved_snapshot,'$.path')=${relPath} THEN 0
   ELSE (
    json_type(saved_snapshot,'$.path')='text'
    AND (${pathFoldSql(snapPath)}=${pathFoldSql(relPath)}
     OR ${pathFoldSql(snapPath)}=${pathFoldSql(`rtrim(replace(${l}.absolute_path,char(92),'/'),'/')`)}
     OR (${relPath}<>'' AND length(${snapPath})>=length(${relSuffix})
      AND ${pathFoldSql(`substr(${snapPath},length(${snapPath})-length(${relSuffix})+1)`)}=${pathFoldSql(relSuffix)}))
    AND json_remove(saved_snapshot,'$.path')=json_remove(live_snapshot,'$.path')
   )
  END FROM (SELECT ${snapshotExpr} AS saved_snapshot, ${localVersionSql(l)} AS live_snapshot))`;
};
export const fulfillmentValidSql = (s: string) => `EXISTS (SELECT 1 FROM archive_catalog_local_fulfillments fulfilled
 JOIN archive_catalog_work_decisions accepted ON accepted.id=fulfilled.decision_id
 JOIN archive_catalog_local_works accepted_local ON accepted_local.id=fulfilled.local_work_id
 JOIN archive_catalog_local_creator_folders accepted_folder ON accepted_folder.id=accepted_local.local_creator_folder_id
 WHERE fulfilled.source_work_id=${s}.id AND fulfilled.work_id=${s}.work_id
 AND fulfilled.state='active' AND accepted.state='active' AND accepted.kind='accept_version'
 AND accepted_local.is_active=1 AND accepted_folder.is_active=1 AND accepted_local.work_id=${s}.work_id
 AND EXISTS (SELECT 1 FROM posts accepted_post
  JOIN folders accepted_post_folder ON accepted_post_folder.id=accepted_post.folder_id
  WHERE accepted_post.id=accepted_local.post_id
  AND accepted_post_folder.volume_id=accepted_folder.volume_id
  AND accepted_post.is_deleted=0 AND accepted_post.deleted_at IS NULL AND accepted_post.is_trashed=0
  AND ${postHasActiveIndexedMediaSql('accepted_post', 'accepted_folder')})
 AND NOT ${workRemovedSql(`${s}.work_id`)}
 AND fulfilled.source_snapshot_json=${sourceVersionSql(s)} AND ${localVersionMatchesSql(authorizedLocalVersionSql('fulfilled'), 'accepted_local')})`;
export const legacyLocalCoverageSql = (s: string) => `EXISTS (SELECT 1 FROM archive_catalog_local_works legacy_local
 JOIN archive_catalog_local_creator_folders legacy_folder ON legacy_folder.id=legacy_local.local_creator_folder_id
 WHERE legacy_local.work_id=${s}.work_id AND legacy_local.is_active=1 AND legacy_folder.is_active=1
 AND legacy_local.match_status='matched' AND legacy_folder.creator_id=(SELECT creator_id FROM archive_catalog_works WHERE id=${s}.work_id)
 AND NOT EXISTS (SELECT 1 FROM archive_catalog_work_decisions manual_decision WHERE manual_decision.local_work_id=legacy_local.id)
 AND ${localWorkHasUsableIndexedMediaSql('legacy_local', 'legacy_folder')})`;
/** Explicit work-removal, acceptance/fulfillment, source-reuse, or title-review holds. */
export const explicitAcquisitionHeldSql = (s: string) => `(${workRemovedSql(`${s}.work_id`)} OR EXISTS (SELECT 1 FROM archive_catalog_local_fulfillments held WHERE held.source_work_id=${s}.id)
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
/**
 * An active matched directory with insufficient indexed media is a review hold, never an automatic re-download.
 * Evaluates `localWorkHasUsableIndexedMediaSql` AT MOST ONCE per matched active local work row:
 * state 1 = insufficient media, state 2 = usable media without manual decision (legacy coverage vetoes hold),
 * state 0 = usable media with manual decision. `MAX(state) = 1` iff at least one insufficient row exists AND
 * no row satisfies `legacyLocalCoverageSql`.
 */
export const insufficientLocalMediaHoldSql = (s: string) => `(COALESCE((SELECT MAX(CASE
  WHEN NOT ${localWorkHasUsableIndexedMediaSql('insufficient_local', 'insufficient_folder')} THEN 1
  WHEN NOT EXISTS (SELECT 1 FROM archive_catalog_work_decisions manual_decision WHERE manual_decision.local_work_id=insufficient_local.id) THEN 2
  ELSE 0
 END)
 FROM archive_catalog_local_works insufficient_local
 JOIN archive_catalog_local_creator_folders insufficient_folder ON insufficient_folder.id=insufficient_local.local_creator_folder_id
 WHERE insufficient_local.work_id=${s}.work_id AND insufficient_local.is_active=1 AND insufficient_folder.is_active=1
 AND insufficient_local.match_status='matched'
 AND insufficient_folder.creator_id=(SELECT creator_id FROM archive_catalog_works WHERE id=${s}.work_id)), 0) = 1)`;
/** A revoked/changed acceptance or an active matched directory with insufficient indexed media is a review hold, never an automatic re-download. */
export const acquisitionHeldSql = (s: string) => `(${explicitAcquisitionHeldSql(s)} OR ${insufficientLocalMediaHoldSql(s)})`;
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
   if(!local.post_id || !this.database.prepare(`SELECT 1 FROM posts p JOIN folders pf ON pf.id=p.folder_id JOIN archive_catalog_local_creator_folders f ON f.id=? WHERE p.id=? AND pf.volume_id=f.volume_id AND p.is_deleted=0 AND p.deleted_at IS NULL AND p.is_trashed=0 AND ${postHasActiveIndexedMediaSql('p', 'f')} LIMIT 1`).get(local.local_creator_folder_id, local.post_id)) throw new Error('本地副本尚未完成真实媒体索引，不能接受为空作品。');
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
