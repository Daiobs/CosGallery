import { createHash } from 'node:crypto';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import { effectiveWorkSortSql } from '../db/work-sort-sql.js';
import {
  buildNoCompetingFolderOwnerSql,
  buildUniqueLegacyPostIdSubquerySql
} from '../db/work-visibility-predicate.js';
import { publicSortEstimate } from './work-sort-estimate.js';
import type { DatabaseSync } from 'node:sqlite';
import { getUpstreamAdapter } from './upstream/upstream-adapters.js';
import { buildMirrorPostUrl } from './upstream/upstream-network.js';
import { FOLDER_IMAGE_DEFAULT_ORDER_SETTING_KEY } from '../constants/app-setting-keys.js';
import type {
  ResourceCatalogCopy,
  ResourceCatalogPage,
  ResourceCatalogRow,
  ResourceCatalogSource,
} from '../types/resource-catalog.js';
export class ResourceCatalogError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
type Work = {
  id: number;
  title: string;
  primaryId: number | null;
  sortEvidence: string | null;
};
type Copy = {
  id: number;
  workId: number;
  postId: number | null;
  directoryName: string;
  active: number;
  folderActive: number;
  ownerId: number | null;
  matchStatus: string;
  localMatchStatus: string;
  folderRole: string | null;
  folderId: number | null;
  postFolderId: number | null;
  sortTimestamp: number | null;
  deleted: number | null;
  trashed: number | null;
  otherFileCount: number;
  retainedOriginalCount: number | null;
  explicitCover: number;
  uniqueFolderOwner: number;
  folderVolumeId?: number | null;
  galleryFolderVolumeId?: number | null;
  postFolderVolumeId?: number | null;
};
type PostMedia = {
  postId: number;
  imageCount: number;
  videoCount: number;
  mediaBytes: number | null;
  memberCount: number;
};
export type Snapshot = {
  page: Omit<ResourceCatalogPage, 'readModel' | 'creator'> & {
    creator: NonNullable<ResourceCatalogPage['creator']>;
  };
  copies: Map<number, ResourceCatalogCopy[]>;
};
// Source metadata is deliberately not serialized. Even administrative exports must not carry credentials.
export function safeResourceSourceUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    url.username = '';
    url.password = '';
    url.hash = '';
    // Keep only ordinary document selectors, never arbitrary share/password/token parameters.
    for (const key of [...url.searchParams.keys()])
      if (!['id', 'p', 'page', 'post', 'article'].includes(key.toLowerCase()))
        url.searchParams.delete(key);
    return url.toString();
  } catch {
    return null;
  }
}
const nameOnly = (value: string) =>
  value.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? '';
const plain = (value: string) => value.replace(/[\r\n\t\u0000-\u001f]/g, ' ');
function capacity(bytes: number | null) {
  return bytes === null
    ? '容量未知'
    : bytes >= 1073741824
      ? `${(bytes / 1073741824).toFixed(2)}GiB`
      : `${(bytes / 1048576).toFixed(2)}MiB`;
}
export function resourceCatalogText(
  creator: string,
  item: ResourceCatalogRow,
): string {
  const media =
    item.imageCount === null || item.videoCount === null
      ? '媒体数量未知'
      : `${item.imageCount}P${item.videoCount ? `${item.videoCount}V` : ''}`;
  return `${plain(creator)} ${item.no ?? '未编排'} ${plain(item.title)} [${media}-${capacity(item.mediaBytes)}]${item.localState === 'unavailable' ? '（主副本不可用，按最后索引记录）' : ''}`;
}
export class ResourceCatalogBuilder {
  constructor(private readonly db: DatabaseSync) {}
  generate(creatorId: number): Snapshot {
    const db = this.db;
    db.exec('SAVEPOINT resource_catalog_read');
    try {
      const creator = db
        .prepare(
          'SELECT id,canonical_name AS canonicalName FROM archive_catalog_creators WHERE id=?',
        )
        .get(creatorId) as
        | {
            id: number;
            canonicalName: string;
          }
        | undefined;
      if (!creator)
        throw new ResourceCatalogError(
          404,
          'CREATOR_NOT_FOUND',
          '博主不存在。',
        );
      const order = db
        .prepare('SELECT value FROM app_settings WHERE key=?')
        .get(FOLDER_IMAGE_DEFAULT_ORDER_SETTING_KEY)?.value;
      const sortOrder = order === 'oldest' ? 'oldest' : 'newest';
      const works = db
        .prepare(
          `SELECT w.id,w.display_title AS title,w.primary_local_work_id AS primaryId,c.evidence_json AS sortEvidence
          FROM archive_catalog_works w LEFT JOIN archive_catalog_work_sort_confirmations c ON c.work_id=w.id AND c.state='confirmed'
          WHERE w.creator_id=? AND NOT EXISTS(SELECT 1 FROM work_removals removed WHERE removed.work_id=w.id) ORDER BY w.id`,
        )
        .all(creatorId) as unknown as Work[];
      const estimates = new Map(works.map(work => [work.id, work.sortEvidence ? publicSortEstimate(work.sortEvidence) : undefined]));
      const legacyFallbackPostSubquery = buildUniqueLegacyPostIdSubquerySql('l', 'f', 'w', {
        includeVolumeCheck: true
      });
      const hasRetainedOriginalColumn = tableHasColumn(db, 'archive_catalog_local_works', 'retained_original_count');
      const locals = db
        .prepare(
          `SELECT l.id,l.work_id AS workId,p.id AS postId,l.folder_name AS directoryName,l.is_active AS active,
        f.is_active AS folderActive,f.creator_id AS ownerId,f.match_status AS matchStatus,l.match_status AS localMatchStatus,
        gallery_folder.role AS folderRole,f.gallery_folder_id AS folderId,
        p.folder_id AS postFolderId,${effectiveWorkSortSql('w.id', 'p.sort_timestamp')} AS sortTimestamp,p.is_deleted AS deleted,p.is_trashed AS trashed,
        l.other_file_count AS otherFileCount,
        ${hasRetainedOriginalColumn ? 'l.retained_original_count' : 'NULL'} AS retainedOriginalCount,
        CASE WHEN first_image.folder_id=p.folder_id AND lower(first_image.filename) IN ('cover.jpg','cover.jpeg','cover.png','cover.webp','cover.avif','cover.gif') THEN 1 ELSE 0 END AS explicitCover,
        CASE WHEN f.gallery_folder_id IS NOT NULL AND ${buildNoCompetingFolderOwnerSql('f.gallery_folder_id', 'f')} THEN 1 ELSE 0 END AS uniqueFolderOwner,
        f.volume_id AS folderVolumeId,gallery_folder.volume_id AS galleryFolderVolumeId,post_folder.volume_id AS postFolderVolumeId
        FROM archive_catalog_works w JOIN archive_catalog_local_works l ON l.work_id=w.id
        JOIN archive_catalog_local_creator_folders f ON f.id=l.local_creator_folder_id
        LEFT JOIN folders gallery_folder ON gallery_folder.id=f.gallery_folder_id
        LEFT JOIN posts p ON p.id=COALESCE(l.post_id,(${legacyFallbackPostSubquery}))
        LEFT JOIN folders post_folder ON post_folder.id=p.folder_id
        LEFT JOIN post_items first_item ON first_item.post_id=p.id AND first_item.position=1
        LEFT JOIN images first_image ON first_image.id=first_item.image_id
        WHERE w.creator_id=? ORDER BY l.id`,
        )
        .all(creatorId) as unknown as Copy[];
      const isCopyOwned = (copy: Copy | undefined): copy is Copy =>
        Boolean(
          copy &&
            copy.ownerId === creatorId &&
            copy.matchStatus === 'matched' &&
            copy.localMatchStatus === 'matched' &&
            copy.folderRole === 'normal' &&
            !copy.explicitCover &&
            copy.folderId !== null &&
            copy.folderId === copy.postFolderId &&
            copy.uniqueFolderOwner === 1 &&
            copy.folderVolumeId === copy.galleryFolderVolumeId &&
            copy.folderVolumeId === copy.postFolderVolumeId
        );
      // Drive this aggregate from already-resolved owned creator-scoped Post IDs in a single batched query
      // (avoids re-running legacy subqueries and strictly enforces p.is_deleted=0 AND p.is_trashed=0).
      const ownedLivePostIds = [
        ...new Set(
          locals
            .filter((copy) => isCopyOwned(copy) && copy.postId !== null && copy.deleted === 0 && copy.trashed === 0)
            .map((copy) => copy.postId!)
        )
      ];
      const mediaByPostId = new Map<number, PostMedia>();
      if (ownedLivePostIds.length > 0) {
        const mediaRows = db
          .prepare(
            `SELECT p.id AS postId,
              COUNT(CASE WHEN i.media_type='image' THEN 1 END) AS imageCount,
              COUNT(CASE WHEN i.media_type='video' THEN 1 END) AS videoCount,
              COUNT(i.id) AS memberCount,
              CASE WHEN COUNT(i.id)=0 OR SUM(CASE WHEN i.file_size<0 OR i.file_size IS NULL THEN 1 ELSE 0 END)>0 THEN NULL ELSE SUM(i.file_size) END AS mediaBytes
            FROM posts p
            CROSS JOIN post_items pi ON pi.post_id=p.id
            CROSS JOIN images i ON i.id=pi.image_id
            WHERE p.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
              AND p.is_deleted=0 AND p.is_trashed=0
              AND i.is_deleted=0 AND i.is_trashed=0 AND i.media_type IN ('image','video')
              AND instr(replace(i.relative_path,char(92),'/'),'/_未支持格式原件/')=0
            GROUP BY p.id`
          )
          .all(JSON.stringify(ownedLivePostIds)) as unknown as PostMedia[];
        for (const row of mediaRows) {
          mediaByPostId.set(Number(row.postId), row);
        }
      }
      const hasUpstreamSourcesTable = tableExists(db, 'upstream_sources');
      const sourceRows = db
        .prepare(
          `SELECT s.work_id AS workId,s.id AS sourceWorkId,s.source AS platform,s.source_order AS sourceOrder,
        s.source_order_label AS sourceOrderLabel,s.source_title AS title,s.media_summary AS mediaSummary,
        c.source_collection_id AS sourceCollectionId,c.source_url AS url,s.is_active AS active,
        ${hasUpstreamSourcesTable ? 'us.active_domain AS activeMirrorDomain,us.mirror_domains_json AS mirrorDomainsJson' : 'NULL AS activeMirrorDomain,NULL AS mirrorDomainsJson'}
        FROM archive_catalog_works w JOIN archive_catalog_source_works s ON s.work_id=w.id
        JOIN archive_catalog_collections c ON c.id=s.collection_id
        ${hasUpstreamSourcesTable ? 'LEFT JOIN upstream_sources us ON us.source=s.source' : ''}
        WHERE w.creator_id=? ORDER BY s.id`,
        )
        .all(creatorId) as unknown as (ResourceCatalogSource & {
        workId: number;
        sourceCollectionId: string;
        activeMirrorDomain: string | null;
        mirrorDomainsJson: string | null;
      })[];
      const candidatePosts = db
        .prepare(
          `SELECT DISTINCT p.id AS postId,COALESCE(p.caption,'Post #' || p.id) AS title,p.folder_id AS folderId FROM posts p
        JOIN folders gf ON gf.id=p.folder_id AND gf.role='normal'
        WHERE p.is_deleted=0 AND p.is_trashed=0 AND EXISTS (SELECT 1 FROM post_items pi CROSS JOIN images i ON i.id=pi.image_id
          WHERE pi.post_id=p.id AND i.is_deleted=0 AND i.is_trashed=0) AND p.folder_id IN
        (SELECT gallery_folder_id FROM archive_catalog_local_creator_folders WHERE creator_id=? AND is_active=1 AND match_status='matched')
        AND NOT EXISTS (SELECT 1 FROM post_items pi JOIN images i ON i.id=pi.image_id WHERE pi.post_id=p.id AND pi.position=1
          AND i.folder_id=p.folder_id AND lower(i.filename) IN ('cover.jpg','cover.jpeg','cover.png','cover.webp','cover.avif','cover.gif'))
        ORDER BY p.id`,
        )
        .all(creatorId) as unknown as Array<{
        postId: number;
        title: string;
        folderId: number;
      }>;
      const owners = db
        .prepare(
          `SELECT f.gallery_folder_id AS folderId,COUNT(DISTINCT f.creator_id) AS ownerCount
        FROM archive_catalog_local_creator_folders f WHERE f.is_active=1 AND f.creator_id IS NOT NULL AND f.match_status='matched'
        AND f.gallery_folder_id IN (SELECT gallery_folder_id FROM archive_catalog_local_creator_folders WHERE creator_id=?)
        GROUP BY f.gallery_folder_id`,
        )
        .all(creatorId) as unknown as Array<{
        folderId: number;
        ownerCount: number;
      }>;
      const ownerCounts = new Map(
        owners.map((owner) => [owner.folderId, owner.ownerCount]),
      );
      const reliablyLinkedPosts = new Set(
        locals
          .filter((copy) => copy.postId !== null && isCopyOwned(copy))
          .map((copy) => copy.postId),
      );
      const legacyGaps = candidatePosts
        .filter(
          (post) =>
            !reliablyLinkedPosts.has(post.postId) &&
            ownerCounts.get(post.folderId) === 1,
        )
        .map(({ postId, title }) => ({ postId, title }));
      const legacyPosts = legacyGaps.length;
      const retainedRows = db
        .prepare(
          `SELECT d.local_work_id AS localId,d.payload_json AS payload FROM archive_catalog_work_decisions d
        JOIN archive_catalog_works w ON w.id=d.work_id WHERE w.creator_id=? AND d.state='active' AND d.kind='admission_file_removal'`,
        )
        .all(creatorId) as unknown as Array<{
        localId: number;
        payload: string;
      }>;
      const retainedCounts = new Map<number, number>();
      for (const row of retainedRows) {
        try {
          const payload = JSON.parse(row.payload) as {
            retainOriginal?: boolean;
          };
          if (payload.retainOriginal)
            retainedCounts.set(
              row.localId,
              (retainedCounts.get(row.localId) ?? 0) + 1,
            );
        } catch {
          /* No invented count for malformed historical evidence. */
        }
      }
      const pathEq = (left: string, right: string) =>
        process.platform === 'win32' ? `lower(${left})=lower(${right})` : `${left}=${right}`;
      const ingestTargetNorm = "rtrim(replace(j.target_path,char(92),'/'),'/')";
      const localAbsNorm = "rtrim(replace(l.absolute_path,char(92),'/'),'/')";
      const localRelSuffix = "'/' || trim(replace(f.relative_path,char(92),'/'),'/') || '/' || trim(replace(l.relative_path,char(92),'/'),'/')";
      const ingestRetention: Array<{
        localId: number;
        minCount: number;
        maxCount: number;
      }> = tableExists(db, 'local_ingest_jobs')
        ? (db
            .prepare(
              `SELECT l.id AS localId,
              MIN(CAST(json_extract(j.summary_json,'$.retainedOriginalCount') AS INTEGER)) AS minCount,
              MAX(CAST(json_extract(j.summary_json,'$.retainedOriginalCount') AS INTEGER)) AS maxCount
              FROM archive_catalog_works w JOIN archive_catalog_local_works l ON l.work_id=w.id
              JOIN archive_catalog_local_creator_folders f ON f.id=l.local_creator_folder_id
              JOIN archive_catalog_source_works s ON s.work_id=w.id
              JOIN local_ingest_jobs j ON j.source_work_id=s.id AND j.creator_id=w.creator_id
              WHERE w.creator_id=? AND j.status='ingested'
              AND j.target_path IS NOT NULL
              AND (
                ${pathEq(ingestTargetNorm, localAbsNorm)}
                OR (
                  trim(replace(f.relative_path,char(92),'/'),'/')<>''
                  AND trim(replace(l.relative_path,char(92),'/'),'/')<>''
                  AND length(${ingestTargetNorm})>=length(${localRelSuffix})
                  AND ${pathEq(
                    `substr(${ingestTargetNorm},length(${ingestTargetNorm})-length(${localRelSuffix})+1)`,
                    localRelSuffix
                  )}
                )
              )
              AND json_valid(j.summary_json) AND json_type(j.summary_json,'$.retainedOriginalCount')='integer'
              AND json_extract(j.summary_json,'$.retainedOriginalCount')>=0
              GROUP BY l.id`,
            )
            .all(creatorId) as unknown as Array<{
            localId: number;
            minCount: number;
            maxCount: number;
          }>)
        : [];
      const retainedByIngest = new Map(
        ingestRetention.map((row) => [
          row.localId,
          row.minCount === row.maxCount ? row.minCount : null,
        ]),
      );
      const persistedRetainedByLocal = new Map<number, number>();
      for (const copy of locals) {
        if (
          typeof copy.retainedOriginalCount === 'number' &&
          Number.isSafeInteger(copy.retainedOriginalCount) &&
          copy.retainedOriginalCount >= 0
        ) {
          persistedRetainedByLocal.set(copy.id, copy.retainedOriginalCount);
        }
      }
      const retentionCount = (localId: number) => {
        const admission = retainedCounts.get(localId);
        const ingest = retainedByIngest.get(localId);
        const persisted = persistedRetainedByLocal.get(localId);
        const decoupled = ingest !== undefined ? ingest : persisted;
        if (decoupled === undefined) return admission ?? null;
        if (admission === undefined) return decoupled;
        return admission === decoupled ? admission : null;
      };
      const byWork = new Map<number, Copy[]>();
      for (const copy of locals) {
        const list = byWork.get(copy.workId) ?? [];
        list.push(copy);
        byWork.set(copy.workId, list);
      }
      const mediaById = new Map<number, PostMedia>();
      for (const copy of locals) {
        if (isCopyOwned(copy) && copy.postId !== null && copy.deleted === 0 && copy.trashed === 0) {
          const postMedia = mediaByPostId.get(copy.postId);
          if (postMedia) mediaById.set(copy.id, postMedia);
        }
      }
      const sourcesByWork = new Map<number, ResourceCatalogSource[]>();
      for (const source of sourceRows) {
        const list = sourcesByWork.get(source.workId) ?? [];
        let resolvedMirrorDomain = source.activeMirrorDomain?.trim() || null;
        if (!resolvedMirrorDomain && source.mirrorDomainsJson) {
          try {
            const parsed = JSON.parse(source.mirrorDomainsJson);
            if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0].trim()) {
              resolvedMirrorDomain = parsed[0].trim();
            }
          } catch {
            // ignore malformed mirror list
          }
        }
        const adapter = getUpstreamAdapter(source.platform);
        const dynamicMirrorUrl = adapter
          ? adapter.buildCollectionUrl(resolvedMirrorDomain, source.sourceCollectionId)
          : buildMirrorPostUrl(resolvedMirrorDomain, source.sourceCollectionId);
        list.push({
          sourceWorkId: source.sourceWorkId,
          platform: source.platform,
          sourceOrder: source.sourceOrder,
          sourceOrderLabel: source.sourceOrderLabel,
          title: source.title,
          mediaSummary: source.mediaSummary,
          url: safeResourceSourceUrl(dynamicMirrorUrl ?? source.url),
          active: Boolean(source.active),
        });
        sourcesByWork.set(source.workId, list);
      }
      let sourceOnlyWorks = 0;
      let excludedDeletedWorks = 0;
      const rows: ResourceCatalogRow[] = [];
      const copies = new Map<number, ResourceCatalogCopy[]>();
      for (const work of works) {
        const all = byWork.get(work.id) ?? [];
        if (!all.length) {
          if (sourcesByWork.has(work.id)) sourceOnlyWorks += 1;
          continue;
        }
        const viable = all.filter((copy) => !copy.deleted && !copy.trashed);
        const primary =
          work.primaryId === null
            ? viable.length === 1
              ? viable[0]
              : undefined
            : all.find((copy) => copy.id === work.primaryId);
        if (
          primary?.deleted ||
          primary?.trashed ||
          (!viable.length && work.primaryId === null)
        ) {
          excludedDeletedWorks += 1;
          continue;
        }
        const owned = isCopyOwned(primary);
        const sortable =
          owned &&
          primary.postId !== null &&
          primary.sortTimestamp !== null &&
          Number.isFinite(primary.sortTimestamp) &&
          primary.sortTimestamp > 0;
        const available = Boolean(
          owned &&
          primary.active &&
          primary.folderActive &&
          primary.deleted === 0 &&
          primary.trashed === 0,
        );
        const stats = owned ? mediaById.get(primary!.id) : undefined;
        const row: ResourceCatalogRow = {
          creatorId,
          creatorName: creator.canonicalName,
          workId: work.id,
          no: null,
          title: work.title,
          sortTimestamp: sortable ? primary!.sortTimestamp : null,
          ...(sortable && estimates.get(work.id) ? { sortEstimate: estimates.get(work.id) } : {}),
          primaryPostId: owned ? primary!.postId : null,
          primaryLocalWorkId: primary?.id ?? null,
          imageCount: stats?.imageCount ?? null,
          videoCount: stats?.videoCount ?? null,
          mediaBytes: stats?.mediaBytes ?? null,
          originalDirectory: primary ? nameOnly(primary.directoryName) : null,
          localState: !sortable
            ? 'unarranged'
            : available
              ? 'indexed'
              : 'unavailable',
          reason: !primary
            ? '无法确定主副本'
            : !owned
              ? '主副本归属或索引关系待核对'
              : !sortable
                ? '缺少可靠排序时间或Post索引'
                : !available
                  ? '主副本不可用，按最后索引记录'
                  : null,
          statisticsBasis: !stats
            ? 'unknown'
            : available
              ? 'indexed'
              : 'last-indexed',
          copyCount: all.length,
          sources: sourcesByWork.get(work.id) ?? [],
          text: '',
        };
        rows.push(row);
        copies.set(
          work.id,
          all.map((copy) => {
            const copyIsOwned = isCopyOwned(copy);
            const m = mediaById.get(copy.id);
            return {
              localWorkId: copy.id,
              postId: !copyIsOwned || copy.deleted || copy.trashed ? null : copy.postId,
              directoryName: nameOnly(copy.directoryName),
              primary: copy.id === primary?.id,
              indexedAvailable: Boolean(
                copyIsOwned &&
                copy.active &&
                copy.folderActive &&
                copy.deleted === 0 &&
                copy.trashed === 0,
              ),
              imageCount: m?.imageCount ?? null,
              videoCount: m?.videoCount ?? null,
              mediaBytes: m?.mediaBytes ?? null,
              otherFileCount: copy.otherFileCount,
              retainedOriginalCount: retentionCount(copy.id),
            };
          }),
        );
      }
      const compareRows = (
        a: ResourceCatalogRow,
        b: ResourceCatalogRow,
        sign: number,
      ) => {
        if (a.sortTimestamp === null || b.sortTimestamp === null)
          return a.sortTimestamp === b.sortTimestamp
            ? a.workId - b.workId
            : a.sortTimestamp === null
              ? 1
              : -1;
        return (
          sign *
            (a.sortTimestamp - b.sortTimestamp ||
              (a.primaryPostId ?? 0) - (b.primaryPostId ?? 0)) ||
          a.workId - b.workId
        );
      };
      // Number the complete collection chronologically, independently of display order.
      rows.sort((a, b) => compareRows(a, b, 1));
      let numberedWorks = 0;
      for (const row of rows) {
        if (row.sortTimestamp !== null)
          row.no = `NO.${String(++numberedWorks).padStart(3, '0')}`;
        row.text = resourceCatalogText(creator.canonicalName, row);
      }
      if (sortOrder === 'newest') rows.sort((a, b) => compareRows(a, b, -1));
      const summary = {
        totalWorks: rows.length,
        numberedWorks,
        unarrangedWorks: rows.length - numberedWorks,
        multipleCopyWorks: rows.filter((row) => row.copyCount > 1).length,
        unavailableWorks: rows.filter((row) => row.localState === 'unavailable')
          .length,
        sourceOnlyWorks,
        legacyPosts,
        excludedDeletedWorks,
      };
      const gaps = legacyGaps.map((gap) => ({
        ...gap,
        reason: '可浏览Post缺少可靠Work对应，本次未补建身份',
      }));
      const revision = createHash('sha256')
        .update(
          JSON.stringify({
            creator,
            sortOrder,
            summary,
            rows,
            copies: [...copies],
            gaps,
          }),
        )
        .digest('hex');
      return {
        page: {
          creator,
          revision,
          generatedAt: new Date().toISOString(),
          sortOrder,
          summary,
          items: rows,
          page: 1,
          pageSize: 50,
          total: rows.length,
          legacyGaps: gaps,
        },
        copies,
      };
    } finally {
      db.exec('RELEASE resource_catalog_read');
    }
  }
}
