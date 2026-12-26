import { databaseManager, runInWriteTransaction, withImmediateTransaction } from './database.js';
import { assertLegacyPostUnowned, requireCurrentTarget, type LegacyPostTarget } from './legacy-post-removal.js';
import { notifyLibraryIndexReset } from './library-reset-hooks.js';
import { createUnchangedReadCache } from './unchanged-read-cache.js';
import { resolveSearchMatchedMembers, searchVisiblePostMatches, type MediaSearchMatch } from './media-search.js';
import { createReadonlyUnchangedCache } from '../services/work-tag-projection.js';
import { invalidateGalleryStatisticsCache } from '../services/gallery-statistics-cache.js';
import { effectivePostSortSql } from './work-sort-sql.js';
import {
  buildDefaultWorkCopySql,
  buildExcludedExplicitPrimaryCopyPostIdsSql,
  buildExcludedLegacyPrimaryCopyPostIdsSql,
  buildUniqueLegacyPostIdSubquerySql,
  canUseLegacyWorkVisibilitySql
} from './work-visibility-predicate.js';
import { getReelOriginalVersion, clearReelSourceVersionCache } from '../utils/reel-source-version.js';
import { listRediscoverPage, type FeedOrderingItem } from '../utils/feed-utils.js';
import type { ReelsOrientation } from '../utils/reels-utils.js';
import { derivativeVersion, derivativeSourceVersion } from '../utils/derivative-version.js';
import { tableExists, tableHasColumn } from './schema-compat.js';
import { PRIMARY_VOLUME_ID } from './storage-volume-bootstrap.js';
import {
  LIBRARY_IDENTITY_SETTING_KEY,
  SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX,
  SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY,
  SHARE_SESSION_SECRET_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { normalizeCreatorIdentity } from '../utils/creator-identity.js';
import { normalizePath, safeJoin } from '../utils/path-utils.js';
import { resolveUniqueSlug, slugifyFolderName } from '../utils/slug.js';
import { RequestInputError } from '../utils/request-input-error.js';
import type {
  AppSettingRecord,
  CollectionMembershipRecord,
  CollectionRecord,
  CollectionSummaryRecord,
  CosGalleryCreatorRecord,
  CanonicalWorkSummary,
  CosGalleryCreatorAliasRecord,
  CosGalleryFolderCandidateRecord,
  CreatorRatingSourceRecord,
  FeedImage,
  FeedPost,
  FolderAvatarSource,
  FolderImageOrder,
  FolderRole,
  FolderScanStateRecord,
  FolderShareLinkRecord,
  FolderSharePasswordRecord,
  ImageDetail,
  ImageRecord,
  LikeRecord,
  MediaType,
  PlaceKind,
  PlaceRecord,
  PlaybackStrategy,
  PostDetail,
  PostItemRecord,
  PostMediaItem,
  PostRecord,
  PostType,
  ReelCandidate,
  FolderRecord,
  FolderSummaryRecord,
  ScanRunRecord,
  TrashImage,
  TrashPost,
  TakenAtSource
} from '../types/models.js';

import type { DatabaseSync } from 'node:sqlite';

export type SearchFeedPost = FeedPost & {
  mediaCount: number;
  imageCount: number;
  videoCount: number;
  hasVideo: boolean;
  matchedMediaId?: number;
  matchedMediaIndex?: number;
};

export interface FeedReadOptions {
  // Candidate selection may defer media, but API results must be batch-hydrated before returning.
  hydrateMedia?: boolean;
  mediaPreviewLimit?: number;
}

type RediscoverReadOptions = FeedReadOptions & { diversify?: boolean };

const boundDatabaseMethodCache = new WeakMap<DatabaseSync, Map<PropertyKey, { raw: unknown; bound: unknown }>>();

const database = new Proxy({} as DatabaseSync, {
  get(_target, prop) {
    const conn = databaseManager.connection;
    let cache = boundDatabaseMethodCache.get(conn);
    if (!cache) {
      cache = new Map();
      boundDatabaseMethodCache.set(conn, cache);
    }
    const value = (conn as any)[prop];
    if (typeof value === 'function') {
      const existing = cache.get(prop);
      if (existing && existing.raw === value) {
        return existing.bound;
      }
      const bound = value.bind(conn);
      cache.set(prop, { raw: value, bound });
      return bound;
    }
    return value;
  }
});

const EFFECTIVE_FEED_TIME_SQL = 'COALESCE(posts.taken_at, posts.sort_timestamp)';
const EFFECTIVE_IMAGE_FEED_TIME_SQL = 'COALESCE(images.taken_at, images.sort_timestamp)';
const DEFAULT_COLLECTION_SLUG = 'saved';
const DEFAULT_COLLECTION_NAME = 'Saved';
const LEGACY_TRASH_SCOPE_SQL = `NOT EXISTS (
  SELECT 1 FROM archive_catalog_local_works removed_local JOIN work_removals removed_work ON removed_work.work_id=removed_local.work_id
  WHERE removed_local.post_id=posts.id)
  AND NOT EXISTS (SELECT 1 FROM media_trash_entries removed_media WHERE removed_media.post_id=posts.id AND removed_media.active=1)`;
const COVER_FILENAMES = ['cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp', 'cover.avif', 'cover.gif'] as const;
const COVER_FILENAME_SQL = COVER_FILENAMES.map((name) => `'${name}'`).join(', ');
const NORMAL_FOLDER_ROLE_SQL = "folders.role = 'normal'";
const NORMAL_FOLDER_ID_SUBQUERY_SQL = "SELECT id FROM folders WHERE role = 'normal'";

const VISIBLE_IMAGE_WHERE_SQL =
  `images.is_deleted = 0 AND images.is_trashed = 0 AND LOWER(images.filename) NOT IN (${COVER_FILENAME_SQL}) AND ${NORMAL_FOLDER_ROLE_SQL}`;
const VISIBLE_IMAGE_WHERE_UNSCOPED_SQL =
  `is_deleted = 0 AND is_trashed = 0 AND LOWER(filename) NOT IN (${COVER_FILENAME_SQL}) AND folder_id IN (${NORMAL_FOLDER_ID_SUBQUERY_SQL})`;

const NOT_EXPLICIT_FOLDER_COVER_SQL =
  `NOT EXISTS (` +
  `SELECT 1 FROM post_items AS cover_items ` +
  `INNER JOIN images AS cover_images ON cover_images.id = cover_items.image_id ` +
  `WHERE cover_items.post_id = posts.id ` +
  `AND cover_items.position = 1 ` +
  `AND cover_images.folder_id = posts.folder_id ` +
  `AND LOWER(cover_images.filename) IN (${COVER_FILENAME_SQL})` +
  `)`;

// Presentation chooses an explicit primary copy, never a title/number match.
// Keep secondary Posts and their media IDs intact for existing direct links.
const DEFAULT_WORK_COPY_SQL = buildDefaultWorkCopySql('posts');
const DEFAULT_WORK_COPY_P_SQL = buildDefaultWorkCopySql('p');
const READABLE_POST_WHERE_SQL =
  `posts.is_deleted = 0 AND posts.is_trashed = 0 AND ${NORMAL_FOLDER_ROLE_SQL} AND ${NOT_EXPLICIT_FOLDER_COVER_SQL}`;
export const VISIBLE_POST_WHERE_SQL = `${READABLE_POST_WHERE_SQL} AND ${DEFAULT_WORK_COPY_SQL}`;
// Match the gallery identity projection: ambiguous physical owners are not a
// canonical creator's readable scope, even if a damaged legacy index permits them.
const CANONICAL_CREATOR_FOLDER_IDS_SQL = `
  SELECT gallery_folder_id FROM archive_catalog_local_creator_folders
  WHERE is_active=1 AND match_status='matched' AND creator_id IS NOT NULL
    AND gallery_folder_id IN (
      SELECT gallery_folder_id FROM archive_catalog_local_creator_folders
      WHERE creator_id=? AND is_active=1 AND match_status='matched'
    )
  GROUP BY gallery_folder_id
  HAVING COUNT(DISTINCT creator_id)=1
`;
const VISIBLE_POST_WHERE_UNSCOPED_SQL =
  `is_deleted = 0 AND is_trashed = 0 AND folder_id IN (${NORMAL_FOLDER_ID_SUBQUERY_SQL}) AND ${NOT_EXPLICIT_FOLDER_COVER_SQL} AND ${DEFAULT_WORK_COPY_SQL}`;

const STORY_IMAGE_WHERE_SQL = 'images.is_deleted = 0 AND images.is_trashed = 0';
const STORY_IMAGE_WHERE_UNSCOPED_SQL = 'is_deleted = 0 AND is_trashed = 0';

const HAS_AVATAR_STORY_SQL = `
  EXISTS (
    SELECT 1
    FROM folders AS story_folders
    CROSS JOIN images AS story_images ON story_images.folder_id = story_folders.id
    WHERE story_folders.story_owner_folder_id = folders.id
      AND story_folders.role IN ('story_root', 'story_capsule')
      AND story_images.is_deleted = 0
      AND story_images.is_trashed = 0
    LIMIT 1
  )
`;

const ACTIVE_FOLDER_AVATAR_IMAGE_ID_SQL = `
  SELECT avatar_images.id
  FROM images AS avatar_images
  WHERE avatar_images.id = folders.avatar_image_id
    AND (
      avatar_images.folder_id = folders.id
      OR EXISTS (
        SELECT 1
        FROM folders AS avatar_source_folders
        WHERE avatar_source_folders.id = avatar_images.folder_id
          AND avatar_source_folders.role = 'carousel_source'
          AND avatar_source_folders.carousel_owner_folder_id = folders.id
      )
    )
    AND avatar_images.is_deleted = 0
    AND avatar_images.is_trashed = 0
  LIMIT 1
`;

const EXPLICIT_FOLDER_COVER_IMAGE_ID_SQL = `
  SELECT cover_images.id
  FROM images AS cover_images
  WHERE cover_images.folder_id = folders.id
    AND cover_images.is_deleted = 0
    AND cover_images.is_trashed = 0
    AND LOWER(cover_images.filename) IN (${COVER_FILENAME_SQL})
  ORDER BY
    CASE LOWER(cover_images.filename)
      WHEN 'cover.jpg' THEN 1
      WHEN 'cover.jpeg' THEN 2
      WHEN 'cover.png' THEN 3
      WHEN 'cover.webp' THEN 4
      WHEN 'cover.avif' THEN 5
      WHEN 'cover.gif' THEN 6
      ELSE 7
    END,
    cover_images.id ASC
  LIMIT 1
`;

const NEWEST_POST_AVATAR_IMAGE_ID_SQL = `
  SELECT pi.image_id
  FROM posts AS p
  JOIN post_items AS pi ON pi.post_id = p.id AND pi.position = 1
  JOIN images AS fallback_images ON fallback_images.id = pi.image_id
  WHERE p.folder_id = folders.id
    AND p.is_deleted = 0
    AND p.is_trashed = 0
    AND ${DEFAULT_WORK_COPY_P_SQL}
  ORDER BY p.sort_timestamp DESC, p.id DESC
  LIMIT 1
`;

const FOLDER_SUMMARY_AVATAR_IMAGE_ID_SQL = `
  COALESCE(
    (${ACTIVE_FOLDER_AVATAR_IMAGE_ID_SQL}),
    (${EXPLICIT_FOLDER_COVER_IMAGE_ID_SQL}),
    (${NEWEST_POST_AVATAR_IMAGE_ID_SQL})
  )
`;

const FOLDER_SUMMARY_AVATAR_THUMBNAIL_PATH_SQL = `
  (
    SELECT thumbnail_path
    FROM images
    WHERE id = (${FOLDER_SUMMARY_AVATAR_IMAGE_ID_SQL})
    LIMIT 1
  )
`;

function getQualifiedFolderPostOrderSql(order: FolderImageOrder): string {
  return order === 'oldest'
    ? 'posts.sort_timestamp ASC, posts.id ASC'
    : 'posts.sort_timestamp DESC, posts.id DESC';
}

function getUnscopedFolderPostOrderSql(order: FolderImageOrder): string {
  return order === 'oldest'
    ? 'sort_timestamp ASC, id ASC'
    : 'sort_timestamp DESC, id DESC';
}

const POST_CAPTION_SEARCH_SQL = 'LOWER(COALESCE(posts.caption, \'\'))';
const FOLDER_NAME_SEARCH_SQL = 'LOWER(folders.name)';
const POST_SOURCE_PATH_SEARCH_SQL = 'LOWER(posts.source_path)';

const POST_SAVED_SELECT_SQL = `
  CASE WHEN EXISTS (
    SELECT 1
    FROM collections
    INNER JOIN collection_items ON collection_items.collection_id = collections.id
    WHERE collections.is_default = 1
      AND collection_items.post_id = posts.id
  ) THEN 1 ELSE 0 END AS isSaved
`;

const WORK_DISPLAY_TITLE_SQL = `(SELECT work.display_title FROM archive_catalog_local_works copy
  JOIN archive_catalog_works work ON work.id=copy.work_id
  WHERE copy.post_id=posts.id AND copy.identity_policy IN ('manual','local_only') ORDER BY copy.id LIMIT 1)`;

const READABLE_VIDEO_WHERE_SQL = `${READABLE_POST_WHERE_SQL}
  AND images.media_type='video' AND images.is_deleted=0 AND images.is_trashed=0
  AND LOWER(images.filename) NOT IN (${COVER_FILENAME_SQL})
  AND NOT EXISTS(SELECT 1 FROM media_trash_entries recycled WHERE recycled.image_id=images.id AND recycled.active=1)
  AND NOT EXISTS(SELECT 1 FROM archive_catalog_local_works copy JOIN work_removals removed ON removed.work_id=copy.work_id WHERE copy.post_id=posts.id)
  AND NOT EXISTS(SELECT 1 FROM work_removal_paths held JOIN work_removals removed ON removed.work_id=held.work_id WHERE held.relative_path=posts.source_path AND COALESCE(held.volume_id, 1)=COALESCE(folders.volume_id, 1))`;
const VISIBLE_REEL_WHERE_SQL = `${READABLE_VIDEO_WHERE_SQL} AND ${DEFAULT_WORK_COPY_SQL}`;
const REEL_FROM_SQL = `FROM images JOIN post_items ON post_items.image_id=images.id
  JOIN posts ON posts.id=post_items.post_id JOIN folders ON folders.id=posts.folder_id`;
const REEL_ORDER_SQL = 'images.sort_timestamp DESC, images.id DESC';

function buildReelOrientationWhereSql(orientation: ReelsOrientation = 'all'): string {
  if (orientation === 'portrait') {
    return ' AND images.width > 0 AND images.height > 0 AND images.height > images.width';
  }
  if (orientation === 'landscape') {
    return ' AND images.width > 0 AND images.height > 0 AND images.width > images.height';
  }
  return '';
}
const REEL_QUEUE_SEED_SELECT_SQL = `SELECT images.id,posts.id AS postId,folders.slug AS folderSlug,
  images.width,images.height,images.duration_ms AS durationMs,
  images.sort_timestamp AS sortTimestamp,images.taken_at AS takenAt,
  likes.created_at AS likedAt,
  images.relative_path AS reelSourcePath,images.checksum_or_fingerprint AS reelFingerprint,
  images.file_size AS fileSize,images.mtime_ms AS reelMtimeMs
  FROM images
  CROSS JOIN post_items ON post_items.image_id=images.id
  CROSS JOIN posts ON posts.id=post_items.post_id
  CROSS JOIN folders ON folders.id=posts.folder_id
  LEFT JOIN likes ON likes.post_id=posts.id`;

export interface ReelQueueSeedRecord {
  id: number;
  postId: number;
  folderSlug: string;
  width: number;
  height: number;
  durationMs: number | null;
  sortTimestamp: number;
  takenAt: number | null;
  likedAt: string | null;
  sourceIdentity: string;
}

const REEL_SELECT_SQL = `SELECT images.id,images.id AS mediaId,posts.id AS postId,post_items.position AS mediaPosition,
  (SELECT CASE WHEN COUNT(DISTINCT cf.creator_id)=1 THEN MIN(cf.creator_id) ELSE NULL END FROM archive_catalog_local_creator_folders cf
    JOIN archive_catalog_creators cc ON cc.id=cf.creator_id AND cc.is_active=1
    WHERE cf.gallery_folder_id=posts.folder_id AND cf.is_active=1 AND cf.match_status='matched') AS creatorId,
  posts.folder_id AS folderId,folders.slug AS folderSlug,folders.name AS folderName,folders.folder_path AS folderPath,
  images.filename,posts.caption,posts.post_type AS postType,posts.content_rating AS contentRating,posts.source_path AS sourcePath,
  ${WORK_DISPLAY_TITLE_SQL} AS workDisplayTitle,images.width,images.height,images.media_type AS mediaType,
  images.duration_ms AS durationMs,images.is_animated AS isAnimated,images.mime_type AS mimeType,images.file_size AS fileSize,
  printf('%lld:%lld',images.file_size,round(images.mtime_ms)) AS derivativeSourceVersion,
  images.thumbnail_path AS thumbnailUrl,images.preview_path AS previewUrl,images.playback_strategy AS playbackStrategy,
  images.sort_timestamp AS sortTimestamp,images.taken_at AS takenAt,1 AS itemCount,${POST_SAVED_SELECT_SQL},
  places.id AS placeId,places.slug AS placeSlug,places.display_name AS placeName,places.kind AS placeKind,places.is_approximate AS placeIsApproximate,
  likes.created_at AS likedAt,images.relative_path AS reelSourcePath,images.checksum_or_fingerprint AS reelFingerprint,images.mtime_ms AS reelMtimeMs
  ${REEL_FROM_SQL} LEFT JOIN places ON places.id=posts.place_id LEFT JOIN likes ON likes.post_id=posts.id`;

function mapReelCandidates(rows: unknown[], withMedia: boolean): ReelCandidate[] {
  return (rows as Array<ReelCandidate & {reelSourcePath:string;reelFingerprint:string;reelMtimeMs:number}>).map(row=>{
    const {reelSourcePath,reelFingerprint,reelMtimeMs,...item}=row;
    const version=getReelOriginalVersion({id:item.id,relative_path:reelSourcePath,checksum_or_fingerprint:reelFingerprint,file_size:item.fileSize,mtime_ms:reelMtimeMs});
    const previewVersion=derivativeVersion(derivativeSourceVersion(item.fileSize,reelMtimeMs),'preview','video');
    return {...item,sourceIdentity:`${item.postId}:${version}`,scopedPreviewUrl:`/api/reels/media/${item.mediaId}/preview?v=${previewVersion}`,originalDownloadUrl:`/api/reels/media/${item.mediaId}/original?v=${version}&download=1`,mediaItems:withMedia?[{
      imageId:item.mediaId,position:item.mediaPosition,filename:item.filename,width:item.width,height:item.height,mediaType:item.mediaType,
      durationMs:item.durationMs,isAnimated:item.isAnimated??false,thumbnailUrl:item.thumbnailUrl,previewUrl:item.previewUrl,
      derivativeSourceVersion:item.derivativeSourceVersion,playbackStrategy:(item as ReelCandidate & {playbackStrategy?:PlaybackStrategy}).playbackStrategy,
      mimeType:item.mimeType,fileSize:item.fileSize
    }]:[]};
  });
}

const BASE_POST_SELECT_NO_COUNT_SQL = `
  SELECT
    posts.id,
    posts.folder_id AS folderId,
    folders.slug AS folderSlug,
    folders.name AS folderName,
    folders.folder_path AS folderPath,
    images.filename,
    posts.caption AS caption,
    posts.post_type AS postType,
    posts.content_rating AS contentRating,
    posts.source_path AS sourcePath,
    ${WORK_DISPLAY_TITLE_SQL} AS workDisplayTitle,
    images.width,
    images.height,
    images.media_type AS mediaType,
    images.duration_ms AS durationMs,
    images.is_animated AS isAnimated,
    printf('%lld:%lld', images.file_size, round(images.mtime_ms)) AS derivativeSourceVersion,
    images.thumbnail_path AS thumbnailUrl,
    images.preview_path AS previewUrl,
    images.playback_strategy AS playbackStrategy,
    posts.sort_timestamp AS sortTimestamp,
    posts.taken_at AS takenAt,
    0 AS itemCount,
    ${POST_SAVED_SELECT_SQL},
    places.id AS placeId,
    places.slug AS placeSlug,
    places.display_name AS placeName,
    places.kind AS placeKind,
    places.is_approximate AS placeIsApproximate
  FROM posts
  INNER JOIN folders ON folders.id = posts.folder_id
  JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
  JOIN images ON images.id = post_items.image_id
  LEFT JOIN places ON places.id = posts.place_id
`;

const BASE_POST_SELECT_SQL = `
  SELECT
    posts.id,
    posts.folder_id AS folderId,
    folders.slug AS folderSlug,
    folders.name AS folderName,
    folders.folder_path AS folderPath,
    images.filename,
    posts.caption AS caption,
    posts.post_type AS postType,
    posts.content_rating AS contentRating,
    posts.source_path AS sourcePath,
    ${WORK_DISPLAY_TITLE_SQL} AS workDisplayTitle,
    images.width,
    images.height,
    images.media_type AS mediaType,
    images.duration_ms AS durationMs,
    images.is_animated AS isAnimated,
    printf('%lld:%lld', images.file_size, round(images.mtime_ms)) AS derivativeSourceVersion,
    images.thumbnail_path AS thumbnailUrl,
    images.preview_path AS previewUrl,
    images.playback_strategy AS playbackStrategy,
    posts.sort_timestamp AS sortTimestamp,
    posts.taken_at AS takenAt,
    (SELECT COUNT(*) FROM post_items AS all_post_items WHERE all_post_items.post_id = posts.id) AS itemCount,
    ${POST_SAVED_SELECT_SQL},
    places.id AS placeId,
    places.slug AS placeSlug,
    places.display_name AS placeName,
    places.kind AS placeKind,
    places.is_approximate AS placeIsApproximate
  FROM posts
  INNER JOIN folders ON folders.id = posts.folder_id
  JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
  JOIN images ON images.id = post_items.image_id
  LEFT JOIN places ON places.id = posts.place_id
`;

type WorkSummaryProjection = Pick<CanonicalWorkSummary, 'itemCount' | 'imageCount' | 'videoCount' | 'cardCover'>;

function readWorkSummaryProjections(postIds: number[]): Map<number, WorkSummaryProjection> {
  if (postIds.length === 0) return new Map();
  // Keep the existing member counts and first-media contract. Only an exact,
  // available image/video pair gets a separate card cover, scoped to this page.
  const rows = database.prepare(`
    WITH member_counts AS (
      SELECT pi.post_id AS postId, COUNT(*) AS itemCount,
        SUM(CASE WHEN img.media_type = 'image' THEN 1 ELSE 0 END) AS imageCount,
        SUM(CASE WHEN img.media_type = 'video' THEN 1 ELSE 0 END) AS videoCount,
        MAX(CASE WHEN img.media_type = 'image' THEN img.id END) AS imageId,
        SUM(CASE WHEN img.is_deleted != 0 OR img.is_trashed != 0 OR EXISTS (
          SELECT 1 FROM media_trash_entries recycled WHERE recycled.image_id = img.id AND recycled.active = 1
        ) THEN 1 ELSE 0 END) AS unavailableCount
      FROM post_items pi JOIN images img ON img.id = pi.image_id
      WHERE pi.post_id IN (${postIds.map(() => '?').join(', ')})
      GROUP BY pi.post_id
    )
    SELECT counts.postId, counts.itemCount, counts.imageCount, counts.videoCount,
      cover.id AS coverImageId, cover.filename AS coverFilename, cover.thumbnail_path AS coverThumbnailPath,
      CASE WHEN cover.id IS NOT NULL THEN printf('%lld:%lld', cover.file_size, round(cover.mtime_ms)) END AS coverSourceVersion
    FROM member_counts counts
    LEFT JOIN images cover ON counts.itemCount = 2 AND counts.imageCount = 1 AND counts.videoCount = 1
      AND counts.unavailableCount = 0 AND cover.id = counts.imageId
  `).all(...postIds) as Array<{
    postId: number; itemCount: number; imageCount: number; videoCount: number;
    coverImageId: number | null; coverFilename: string | null; coverThumbnailPath: string | null; coverSourceVersion: string | null;
  }>;
  return new Map(rows.map(row => [row.postId, {
    itemCount: row.itemCount, imageCount: row.imageCount, videoCount: row.videoCount,
    ...(row.coverImageId === null ? {} : { cardCover: {
      imageId: row.coverImageId, filename: row.coverFilename!, thumbnailUrl: row.coverThumbnailPath!,
      derivativeSourceVersion: row.coverSourceVersion!
    } })
  }]));
}

const FOLDER_SUMMARY_SELECT_SQL = `
  SELECT
    folders.*,
    CASE WHEN EXISTS (
      SELECT 1
      FROM posts
      WHERE posts.folder_id = folders.id
        AND posts.is_deleted = 0
        AND posts.is_trashed = 0
        AND posts.content_rating = 'R18'
        AND ${DEFAULT_WORK_COPY_SQL}
    ) THEN 'R18' ELSE 'R15' END AS content_rating,
    (
      SELECT COUNT(*)
      FROM posts
      WHERE posts.folder_id = folders.id
        AND posts.is_deleted = 0
        AND posts.is_trashed = 0
        AND ${DEFAULT_WORK_COPY_SQL}
    ) AS post_count,
    (
      SELECT COUNT(*)
      FROM posts p
      JOIN post_items pi ON pi.post_id = p.id AND pi.position = 1
      JOIN images img ON img.id = pi.image_id
      WHERE p.folder_id = folders.id
        AND p.is_deleted = 0
        AND p.is_trashed = 0
        AND ${DEFAULT_WORK_COPY_P_SQL}
        AND NOT (
          img.folder_id = p.folder_id
          AND LOWER(img.filename) IN (${COVER_FILENAME_SQL})
        )
    ) AS image_count,
    (
      SELECT COUNT(*)
      FROM posts p
      JOIN post_items pi ON pi.post_id = p.id AND pi.position = 1
      JOIN images img ON img.id = pi.image_id
      WHERE p.folder_id = folders.id
        AND p.is_deleted = 0
        AND p.is_trashed = 0
        AND p.post_type = 'carousel'
        AND ${DEFAULT_WORK_COPY_P_SQL}
        AND NOT (
          img.folder_id = p.folder_id
          AND LOWER(img.filename) IN (${COVER_FILENAME_SQL})
        )
    ) AS carousel_count,
    (
      SELECT COUNT(*)
      FROM posts p
      JOIN post_items pi ON pi.post_id = p.id AND pi.position = 1
      JOIN images img ON img.id = pi.image_id
      WHERE p.folder_id = folders.id
        AND p.is_deleted = 0
        AND p.is_trashed = 0
        AND p.post_type = 'single'
        AND ${DEFAULT_WORK_COPY_P_SQL}
        AND img.media_type = 'video'
    ) AS video_count,
    (
      SELECT MAX(img.mtime_ms)
      FROM posts p
      JOIN post_items pi ON pi.post_id = p.id
      JOIN images img ON img.id = pi.image_id
      WHERE p.folder_id = folders.id
        AND p.is_deleted = 0
        AND p.is_trashed = 0
        AND ${DEFAULT_WORK_COPY_P_SQL}
    ) AS latest_image_mtime_ms,
    CASE WHEN ${HAS_AVATAR_STORY_SQL} THEN 1 ELSE 0 END AS has_avatar_story,
    ${FOLDER_SUMMARY_AVATAR_IMAGE_ID_SQL} AS summary_avatar_image_id,
    (SELECT printf('%lld:%lld', a.file_size, round(a.mtime_ms)) FROM images a WHERE a.id = (${FOLDER_SUMMARY_AVATAR_IMAGE_ID_SQL})) AS summary_avatar_source_version,
    (SELECT a.media_type FROM images a WHERE a.id = (${FOLDER_SUMMARY_AVATAR_IMAGE_ID_SQL})) AS summary_avatar_media_type,
    ${FOLDER_SUMMARY_AVATAR_THUMBNAIL_PATH_SQL} AS summary_avatar_thumbnail_path
  FROM folders
`;

// Assemble the same physical-folder summaries in batches. In particular, the
// all-member mtime aggregate must not be reevaluated for each avatar projection.
// Keep the single-folder projection above for targeted reads.
const ALL_FOLDER_SUMMARIES_SQL = `
  WITH active_posts AS MATERIALIZED (
    SELECT posts.* FROM posts
    JOIN folders ON folders.id=posts.folder_id AND folders.role='normal'
    WHERE posts.is_deleted=0 AND posts.is_trashed=0
      AND ${DEFAULT_WORK_COPY_SQL}
  ), post_totals AS (
    SELECT folder_id, COUNT(*) AS post_count,
      MAX(CASE WHEN content_rating='R18' THEN 1 ELSE 0 END) AS has_r18
    FROM active_posts GROUP BY folder_id
  ), representative_totals AS (
    SELECT p.folder_id,
      SUM(CASE WHEN NOT (img.folder_id=p.folder_id AND LOWER(img.filename) IN (${COVER_FILENAME_SQL})) THEN 1 ELSE 0 END) AS image_count,
      SUM(CASE WHEN p.post_type='carousel' AND NOT (img.folder_id=p.folder_id AND LOWER(img.filename) IN (${COVER_FILENAME_SQL})) THEN 1 ELSE 0 END) AS carousel_count,
      SUM(CASE WHEN p.post_type='single' AND img.media_type='video' THEN 1 ELSE 0 END) AS video_count
    FROM active_posts p JOIN post_items pi ON pi.post_id=p.id AND pi.position=1
    JOIN images img ON img.id=pi.image_id GROUP BY p.folder_id
  ), media_times AS (
    SELECT p.folder_id, MAX(img.mtime_ms) AS latest_image_mtime_ms
    FROM active_posts p JOIN post_items pi ON pi.post_id=p.id
    JOIN images img ON img.id=pi.image_id GROUP BY p.folder_id
  ), story_owners AS (
    SELECT DISTINCT story_folders.story_owner_folder_id AS folder_id
    FROM folders story_folders CROSS JOIN images story_images ON story_images.folder_id=story_folders.id
    WHERE story_folders.role IN ('story_root','story_capsule')
      AND story_images.is_deleted=0 AND story_images.is_trashed=0
  ), ranked_covers AS (
    SELECT images.folder_id, images.id,
      ROW_NUMBER() OVER (PARTITION BY images.folder_id ORDER BY
        CASE LOWER(images.filename)
          WHEN 'cover.jpg' THEN 1 WHEN 'cover.jpeg' THEN 2 WHEN 'cover.png' THEN 3
          WHEN 'cover.webp' THEN 4 WHEN 'cover.avif' THEN 5 WHEN 'cover.gif' THEN 6 ELSE 7 END,
        images.id ASC) AS rank
    FROM folders CROSS JOIN images ON images.folder_id=folders.id
    WHERE folders.role='normal' AND images.is_deleted=0 AND images.is_trashed=0 AND LOWER(images.filename) IN (${COVER_FILENAME_SQL})
  ), ranked_fallbacks AS (
    SELECT p.folder_id, pi.image_id,
      ROW_NUMBER() OVER (PARTITION BY p.folder_id ORDER BY p.sort_timestamp DESC,p.id DESC) AS rank
    FROM active_posts p JOIN post_items pi ON pi.post_id=p.id AND pi.position=1
    JOIN images fallback_images ON fallback_images.id=pi.image_id
  ), avatar_ids AS MATERIALIZED (
    SELECT folders.id AS folder_id,
      COALESCE((${ACTIVE_FOLDER_AVATAR_IMAGE_ID_SQL}), ranked_covers.id, ranked_fallbacks.image_id) AS image_id
    FROM folders
    LEFT JOIN ranked_covers ON ranked_covers.folder_id=folders.id AND ranked_covers.rank=1
    LEFT JOIN ranked_fallbacks ON ranked_fallbacks.folder_id=folders.id AND ranked_fallbacks.rank=1
    WHERE folders.role='normal'
  )
  SELECT folders.*,
    CASE WHEN post_totals.has_r18=1 THEN 'R18' ELSE 'R15' END AS content_rating,
    COALESCE(post_totals.post_count,0) AS post_count,
    COALESCE(representative_totals.image_count,0) AS image_count,
    COALESCE(representative_totals.carousel_count,0) AS carousel_count,
    COALESCE(representative_totals.video_count,0) AS video_count,
    media_times.latest_image_mtime_ms,
    CASE WHEN story_owners.folder_id IS NULL THEN 0 ELSE 1 END AS has_avatar_story,
    avatar_ids.image_id AS summary_avatar_image_id,
    CASE WHEN avatar_image.id IS NOT NULL THEN printf('%lld:%lld', avatar_image.file_size, round(avatar_image.mtime_ms)) END AS summary_avatar_source_version,
    avatar_image.media_type AS summary_avatar_media_type,
    avatar_image.thumbnail_path AS summary_avatar_thumbnail_path
  FROM folders
  LEFT JOIN post_totals ON post_totals.folder_id=folders.id
  LEFT JOIN representative_totals ON representative_totals.folder_id=folders.id
  LEFT JOIN media_times ON media_times.folder_id=folders.id
  LEFT JOIN story_owners ON story_owners.folder_id=folders.id
  LEFT JOIN avatar_ids ON avatar_ids.folder_id=folders.id
  LEFT JOIN images avatar_image ON avatar_image.id=avatar_ids.image_id
  WHERE folders.role='normal' AND (COALESCE(post_totals.post_count,0)>0 OR avatar_ids.image_id IS NOT NULL)
  ORDER BY latest_image_mtime_ms DESC, name COLLATE NOCASE ASC, folder_path COLLATE NOCASE ASC
`;

interface SqlPredicate {
  sql: string;
  params: string[];
}

const COS_GALLERY_WORK_SEARCH_FIELD_SQL = [
  POST_SOURCE_PATH_SEARCH_SQL,
  POST_CAPTION_SEARCH_SQL,
  FOLDER_NAME_SEARCH_SQL
] as const;

const UNIQUE_ACTIVE_MATCHED_FOLDER_OWNER_SQL = `
  local_folder.gallery_folder_id = posts.folder_id
  AND local_folder.is_active = 1
  AND local_folder.match_status = 'matched'
  AND local_folder.creator_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM archive_catalog_local_creator_folders AS competing_folder
    WHERE competing_folder.gallery_folder_id = posts.folder_id
      AND competing_folder.is_active = 1
      AND competing_folder.match_status = 'matched'
      AND competing_folder.creator_id IS NOT NULL
      AND competing_folder.creator_id <> local_folder.creator_id
  )
`;

const POST_LINKED_ACTIVE_WORK_FROM_WHERE_SQL = `
  FROM archive_catalog_local_works AS copy
  INNER JOIN archive_catalog_works AS work ON work.id = copy.work_id
  INNER JOIN archive_catalog_local_creator_folders AS local_folder
    ON local_folder.id = copy.local_creator_folder_id
  WHERE copy.is_active = 1
    AND ${UNIQUE_ACTIVE_MATCHED_FOLDER_OWNER_SQL}
    AND local_folder.creator_id = work.creator_id
    AND NOT EXISTS (
      SELECT 1
      FROM work_removals AS removed
      WHERE removed.work_id = work.id
    )
    AND (
      copy.post_id = posts.id
      OR (
        copy.post_id IS NULL
        AND copy.match_status = 'matched'
        AND posts.source_path = rtrim(replace(local_folder.relative_path, char(92), '/'), '/') || '/' || ltrim(replace(copy.relative_path, char(92), '/'), '/')
        AND NOT EXISTS (
          SELECT 1
          FROM archive_catalog_local_works AS competing_copy
          INNER JOIN archive_catalog_local_creator_folders AS competing_owner
            ON competing_owner.id = competing_copy.local_creator_folder_id
          WHERE competing_copy.is_active = 1
            AND competing_copy.work_id IS NOT NULL
            AND competing_copy.work_id <> work.id
            AND competing_owner.is_active = 1
            AND competing_owner.match_status = 'matched'
            AND competing_owner.gallery_folder_id = posts.folder_id
            AND (
              competing_copy.post_id = posts.id
              OR (
                competing_copy.post_id IS NULL
                AND competing_copy.match_status = 'matched'
                AND posts.source_path = rtrim(replace(competing_owner.relative_path, char(92), '/'), '/') || '/' || ltrim(replace(competing_copy.relative_path, char(92), '/'), '/')
              )
            )
        )
      )
    )
`;

function nowIso(): string {
  return new Date().toISOString();
}

function serializeAnimatedFlag(isAnimated: boolean | null | undefined): number {
  return isAnimated ? 1 : 0;
}

function normalizeSearchQuery(query: string): string {
  return query.trim().toLocaleLowerCase().replace(/\s+/g, ' ');
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function parseJsonSafe<T = unknown>(str: string | null | undefined): T | null {
  if (!str || str === '{}') {
    return null;
  }
  try {
    return JSON.parse(str) as T;
  } catch {
    return null;
  }
}

function buildLocalMonthDayRanges(
  monthDayKeys: string[],
  minTimestampMs: number,
  maxYearExclusive: number
): Array<{ s: number; e: number }> | null {
  if (!Number.isFinite(minTimestampMs) || minTimestampMs < 0) {
    return null;
  }
  const parsedKeys: Array<{ month: number; day: number }> = [];
  for (const key of monthDayKeys) {
    const match = /^(\d{2})-(\d{2})$/.exec(key);
    if (!match) return null;
    const month = Number(match[1]);
    const day = Number(match[2]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    parsedKeys.push({ month, day });
  }
  const minYear = Math.max(1970, new Date(minTimestampMs).getFullYear());
  if (minYear >= maxYearExclusive) {
    return [];
  }
  const raw: Array<{ s: number; e: number }> = [];
  for (let year = minYear; year < maxYearExclusive; year += 1) {
    for (const { month, day } of parsedKeys) {
      const start = new Date(year, month - 1, day, 0, 0, 0, 0);
      if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) {
        continue;
      }
      const end = new Date(year, month - 1, day + 1, 0, 0, 0, 0);
      raw.push({ s: start.getTime(), e: end.getTime() });
    }
  }
  if (raw.length === 0) {
    return [];
  }
  raw.sort((a, b) => a.s - b.s);
  const merged: Array<{ s: number; e: number }> = [raw[0]!];
  for (let i = 1; i < raw.length; i += 1) {
    const curr = merged[merged.length - 1]!;
    const next = raw[i]!;
    if (next.s <= curr.e) {
      if (next.e > curr.e) curr.e = next.e;
    } else {
      merged.push(next);
    }
  }
  return merged;
}

function loadFeedPostsByOrderedIds(postIds: number[]): FeedPost[] {
  if (postIds.length === 0) {
    return [];
  }
  const placeholders = postIds.map(() => '?').join(', ');
  const rows = database.prepare(
    `
    ${BASE_POST_SELECT_SQL}
    WHERE posts.id IN (${placeholders})
    `
  ).all(...postIds) as unknown as FeedPost[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const ordered: FeedPost[] = [];
  for (const id of postIds) {
    const row = byId.get(id);
    if (row) ordered.push(row);
  }
  return ordered;
}

export function resolvePostIdByImageId(imageId: number): number | undefined {
  const itemRow = database.prepare('SELECT post_id FROM post_items WHERE image_id = ?').get(imageId) as { post_id: number } | undefined;
  return itemRow?.post_id;
}

export function resolveImageId(id: number): number {
  const imgRow = database.prepare('SELECT id FROM images WHERE id = ?').get(id) as { id: number } | undefined;
  if (imgRow) {
    return imgRow.id;
  }
  const itemRow = database.prepare('SELECT image_id FROM post_items WHERE post_id = ? ORDER BY position ASC LIMIT 1').get(id) as { image_id: number } | undefined;
  if (itemRow) {
    return itemRow.image_id;
  }
  return id;
}

function toLikePattern(value: string, mode: 'prefix' | 'contains'): string {
  const escaped = escapeLikePattern(value);
  return mode === 'prefix' ? `${escaped}%` : `%${escaped}%`;
}

function buildCanonicalCreatorNamePredicate(term: string, mode: 'exact' | 'prefix' | 'contains'): SqlPredicate {
  const identityTerm = normalizeCreatorIdentity(term);
  const comparisons: string[] = [];
  const params: string[] = [];

  if (mode === 'exact') {
    comparisons.push('LOWER(creator.canonical_name) = ?');
    params.push(term);
    if (identityTerm.length > 0) {
      comparisons.push('creator.normalized_name = ?');
      params.push(identityTerm);
    }
  } else {
    comparisons.push("LOWER(creator.canonical_name) LIKE ? ESCAPE '\\'");
    params.push(toLikePattern(term, mode));
    if (identityTerm.length > 0) {
      comparisons.push("creator.normalized_name LIKE ? ESCAPE '\\'");
      params.push(toLikePattern(identityTerm, mode));
    }
  }

  return {
    sql: `EXISTS (
      SELECT 1
      FROM archive_catalog_local_creator_folders AS local_folder
      INNER JOIN archive_catalog_creators AS creator ON creator.id = local_folder.creator_id
      WHERE ${UNIQUE_ACTIVE_MATCHED_FOLDER_OWNER_SQL}
        AND (${comparisons.join(' OR ')})
    )`,
    params
  };
}

function buildCanonicalCreatorAliasPredicate(term: string, mode: 'exact' | 'prefix' | 'contains'): SqlPredicate {
  const identityTerm = normalizeCreatorIdentity(term);
  const comparisons: string[] = [];
  const params: string[] = [];

  if (mode === 'exact') {
    comparisons.push('LOWER(alias_row.alias) = ?');
    params.push(term);
    if (identityTerm.length > 0) {
      comparisons.push('alias_row.normalized_alias = ?');
      params.push(identityTerm);
    }
  } else {
    comparisons.push("LOWER(alias_row.alias) LIKE ? ESCAPE '\\'");
    params.push(toLikePattern(term, mode));
    if (identityTerm.length > 0) {
      comparisons.push("alias_row.normalized_alias LIKE ? ESCAPE '\\'");
      params.push(toLikePattern(identityTerm, mode));
    }
  }

  return {
    sql: `EXISTS (
      SELECT 1
      FROM archive_catalog_local_creator_folders AS local_folder
      INNER JOIN archive_catalog_creators AS creator ON creator.id = local_folder.creator_id
      INNER JOIN archive_catalog_creator_aliases AS alias_row ON alias_row.creator_id = creator.id
      WHERE ${UNIQUE_ACTIVE_MATCHED_FOLDER_OWNER_SQL}
        AND (${comparisons.join(' OR ')})
    )`,
    params
  };
}

function buildWorkDisplayTitlePredicate(term: string, mode: 'exact' | 'prefix' | 'contains'): SqlPredicate {
  const condition = mode === 'exact'
    ? "LOWER(COALESCE(work.display_title, '')) = ?"
    : "LOWER(COALESCE(work.display_title, '')) LIKE ? ESCAPE '\\'";
  const param = mode === 'exact' ? term : toLikePattern(term, mode);

  return {
    sql: `EXISTS (
      SELECT 1
      ${POST_LINKED_ACTIVE_WORK_FROM_WHERE_SQL}
        AND ${condition}
    )`,
    params: [param]
  };
}

function buildCanonicalSearchTokenPredicates(token: string): SqlPredicate[] {
  return [
    buildCanonicalCreatorNamePredicate(token, 'contains'),
    buildCanonicalCreatorAliasPredicate(token, 'contains'),
    buildWorkDisplayTitlePredicate(token, 'contains')
  ];
}

function appendTieredRankPredicate(
  rankSqlParts: string[],
  rankParams: string[],
  exact: SqlPredicate,
  prefix: SqlPredicate,
  contains: SqlPredicate,
  weights: readonly [number, number, number]
): void {
  rankSqlParts.push(`CASE
      WHEN ${exact.sql} THEN ${weights[0]}
      WHEN ${prefix.sql} THEN ${weights[1]}
      WHEN ${contains.sql} THEN ${weights[2]}
      ELSE 0
    END`);
  rankParams.push(...exact.params, ...prefix.params, ...contains.params);
}

function appendTokenRankPredicate(
  rankSqlParts: string[],
  rankParams: string[],
  predicate: SqlPredicate,
  weight: number
): void {
  rankSqlParts.push(`CASE WHEN ${predicate.sql} THEN ${weight} ELSE 0 END`);
  rankParams.push(...predicate.params);
}

function buildCosGalleryWorkSearchSql(query?: string): { whereSql: string; whereParams: string[] } | null {
  if (!query) {
    return null;
  }

  const normalizedQuery = normalizeSearchQuery(query);
  if (normalizedQuery.length === 0) {
    return null;
  }

  const normalizedTokens = [...new Set(normalizedQuery.split(' ').filter(Boolean))];
  const tokenClauses: string[] = [];
  const whereParams: string[] = [];

  for (const token of normalizedTokens) {
    const tokenPattern = toLikePattern(token, 'contains');
    const fieldClauses = COS_GALLERY_WORK_SEARCH_FIELD_SQL.map((fieldSql) => `${fieldSql} LIKE ? ESCAPE '\\'`);
    const tokenParams = COS_GALLERY_WORK_SEARCH_FIELD_SQL.map(() => tokenPattern);

    for (const predicate of buildCanonicalSearchTokenPredicates(token)) {
      fieldClauses.push(predicate.sql);
      tokenParams.push(...predicate.params);
    }

    tokenClauses.push(`(${fieldClauses.join(' OR ')})`);
    whereParams.push(...tokenParams);
  }

  return {
    whereSql: tokenClauses.join(' AND '),
    whereParams
  };
}

export interface UpsertFolderInput {
  slug: string;
  name: string;
  folderPath: string;
  role?: FolderRole;
  storyOwnerFolderId?: number | null;
  carouselOwnerFolderId?: number | null;
  volumeId?: number;
}

export interface SaveFolderResult {
  folder: FolderRecord;
  wrote: boolean;
}

export interface CreateFolderShareLinkInput {
  folderId: number;
  tokenHash: string;
  tokenPrefix: string;
  expiresAt: string | null;
}

export interface UpsertFolderSharePasswordInput {
  folderId: number;
  passwordHash: string;
  passwordSalt: string;
}

export interface UpsertPostInput {
  existingPostId?: number;
  id?: number;
  folderId: number;
  placeId?: number | null;
  sourcePath: string;
  postType: PostType;
  caption?: string | null;
  sortTimestamp: number;
  takenAt?: number | null;
  takenAtSource?: TakenAtSource | null;
  isDeleted?: number;
  isTrashed?: number;
}

export interface UpsertImageInput {
  folderId: number;
  placeId?: number | null;
  assetKey?: string | null;
  filename: string;
  extension: string;
  relativePath: string;
  absolutePath: string;
  fileSize: number;
  width: number;
  height: number;
  displayOrientation?: number | null;
  mediaType: MediaType;
  mimeType: string;
  durationMs: number | null;
  isAnimated?: boolean | null;
  fingerprint: string;
  mtimeMs: number;
  firstSeenAt: string;
  sortTimestamp: number;
  takenAt: number;
  takenAtSource: TakenAtSource;
  exifJson: string | null;
  thumbnailPath: string;
  previewPath: string;
  playbackStrategy?: PlaybackStrategy | null;
}

export interface RefreshIndexedImageInput {
  folderId: number;
  placeId?: number | null;
  assetKey?: string | null;
  filename: string;
  extension: string;
  relativePath: string;
  absolutePath: string;
  fileSize: number;
  width: number;
  height: number;
  displayOrientation?: number | null;
  mediaType: MediaType;
  mimeType: string;
  durationMs: number | null;
  isAnimated?: boolean | null;
  fingerprint: string;
  mtimeMs: number;
  takenAt: number;
  takenAtSource: TakenAtSource;
  exifJson: string | null;
  thumbnailPath: string;
  previewPath: string;
  playbackStrategy?: PlaybackStrategy | null;
}

export interface ReconcileImageMoveInput {
  id: number;
  folderId: number;
  placeId?: number | null;
  filename: string;
  extension: string;
  relativePath: string;
  absolutePath: string;
  fileSize: number;
  width: number;
  height: number;
  displayOrientation?: number | null;
  mediaType: MediaType;
  mimeType: string;
  durationMs: number | null;
  isAnimated?: boolean | null;
  fingerprint: string;
  mtimeMs: number;
  takenAt: number;
  takenAtSource: TakenAtSource;
  exifJson: string | null;
  playbackStrategy?: PlaybackStrategy | null;
}

export interface UpsertFolderScanStateInput {
  folderPath: string;
  signature: string;
  fileCount: number;
  maxMtimeMs: number;
  totalSize: number;
  volumeId?: number;
}

export interface UpsertCityPlaceInput {
  geonamesId: number;
  displayName: string;
  slug: string;
  latitude: number;
  longitude: number;
  cityName: string;
  admin1Name?: string | null;
  countryName?: string | null;
  countryCode?: string | null;
  confidence?: number | null;
}

const readFolderSummaries = createUnchangedReadCache<FolderSummaryRecord[]>();
const readPendingDerivativeCount = createUnchangedReadCache<number>();
const readVisibleFolderCount = createUnchangedReadCache<number>();
const readHasLegacyStoriesCandidates = createUnchangedReadCache<boolean>();
const readHasLegacyCarouselsCandidates = createUnchangedReadCache<boolean>();
const readVisiblePostSummary = createUnchangedReadCache<{ posts: number; carousels: number }>();
const readVisibleMediaAssetsCount = createUnchangedReadCache<number>();
const readVisibleVideoCandidatesCount = createUnchangedReadCache<number>();
const readFeedCount = createUnchangedReadCache<number>();
const readExifTakenAtCount = createUnchangedReadCache<number>();
const readUnscopedFolderCandidates = createUnchangedReadCache<CosGalleryFolderCandidateRecord[]>();
const readMinVisiblePostEffectiveTime = createUnchangedReadCache<number | null>();
const readExcludedFeedPostIdsCache = createUnchangedReadCache<number[]>();
const readExcludedReelScopeCache = createUnchangedReadCache<{ postIds: number[]; imageIds: number[] }>();
const readHasAnyWorkRemovals = createUnchangedReadCache<boolean>();

function getExcludedFeedPostIds(): number[] {
  return readExcludedFeedPostIdsCache(databaseManager.connection, () => {
    const legacySupport = canUseLegacyWorkVisibilitySql(databaseManager.connection);
    const explicitUnionSql = legacySupport.hasCatalogTables
      ? `\n      UNION\n      ${buildExcludedExplicitPrimaryCopyPostIdsSql({ includeVolumeCheck: legacySupport.hasVolumeId })}`
      : '';
    const legacyUnionSql = legacySupport.hasCatalogTables
      ? `\n      UNION\n      ${buildExcludedLegacyPrimaryCopyPostIdsSql({ includeVolumeCheck: legacySupport.hasVolumeId })}`
      : '';
    const rows = database.prepare(
      `
      SELECT DISTINCT pi.post_id AS postId
      FROM folders f
      CROSS JOIN images cover ON cover.folder_id = f.id
      JOIN post_items pi ON pi.image_id = cover.id AND pi.position = 1
      JOIN posts p ON p.id = pi.post_id AND p.folder_id = f.id
      WHERE f.role = 'normal'
        AND LOWER(cover.filename) IN (${COVER_FILENAME_SQL})${explicitUnionSql}${legacyUnionSql}
      `
    ).all() as Array<{ postId: number }>;
    return rows.map((r) => Number(r.postId)).filter((id) => Number.isSafeInteger(id));
  });
}

function getExcludedReelScope(): { postIds: number[]; imageIds: number[] } {
  return readExcludedReelScopeCache(databaseManager.connection, () => {
    const basePostIds = getExcludedFeedPostIds();
    const removedRows = database.prepare(
      `
      SELECT DISTINCT copy.post_id AS postId
      FROM work_removals removed
      JOIN archive_catalog_local_works copy ON copy.work_id = removed.work_id
      WHERE copy.post_id IS NOT NULL
      UNION
      SELECT DISTINCT p.id AS postId
      FROM work_removals removed
      JOIN work_removal_paths held ON held.work_id = removed.work_id
      JOIN posts p ON p.source_path = held.relative_path
      JOIN folders f ON f.id = p.folder_id
      WHERE COALESCE(held.volume_id, 1) = COALESCE(f.volume_id, 1)
      `
    ).all() as Array<{ postId: number }>;
    const postIdSet = new Set<number>(basePostIds);
    for (const row of removedRows) {
      const id = Number(row.postId);
      if (Number.isSafeInteger(id)) postIdSet.add(id);
    }
    const trashedImageRows = database.prepare(
      'SELECT DISTINCT image_id AS imageId FROM media_trash_entries WHERE active = 1'
    ).all() as Array<{ imageId: number }>;
    const imageIds = trashedImageRows
      .map((r) => Number(r.imageId))
      .filter((id) => Number.isSafeInteger(id));
    return { postIds: [...postIdSet], imageIds };
  });
}

function buildNotInIntegerClause(columnSql: string, ids: number[]): { sql: string; params: string[] } {
  if (ids.length === 0) return { sql: '', params: [] };
  return { sql: ` AND ${columnSql} NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`, params: [JSON.stringify(ids)] };
}

export const folderRepository = {
  hasAny(): boolean {
    return Boolean(database.prepare('SELECT 1 FROM folders LIMIT 1').get());
  },

  getAll(): FolderRecord[] {
    return database.prepare('SELECT * FROM folders ORDER BY folder_path COLLATE NOCASE ASC').all() as unknown as FolderRecord[];
  },

  getAllByVolume(volumeId: number): FolderRecord[] {
    if (!tableHasColumn(database, 'folders', 'volume_id')) {
      return volumeId === PRIMARY_VOLUME_ID ? this.getAll() : [];
    }
    return database
      .prepare('SELECT * FROM folders WHERE volume_id = ? ORDER BY folder_path COLLATE NOCASE ASC')
      .all(volumeId) as unknown as FolderRecord[];
  },

  getNormalBySlug(slug: string): FolderRecord | undefined {
    return database.prepare("SELECT * FROM folders WHERE slug = ? AND role = 'normal'").get(slug) as FolderRecord | undefined;
  },

  getAllSummaries(): FolderSummaryRecord[] {
    return readFolderSummaries(databaseManager.connection, () => database
      .prepare(ALL_FOLDER_SUMMARIES_SQL)
      .all() as unknown as FolderSummaryRecord[]);
  },

  getBySlug(slug: string): FolderRecord | undefined {
    return database.prepare('SELECT * FROM folders WHERE slug = ?').get(slug) as FolderRecord | undefined;
  },

  getById(id: number): FolderRecord | undefined {
    return database.prepare('SELECT * FROM folders WHERE id = ?').get(id) as FolderRecord | undefined;
  },

  getByFolderPath(folderPath: string): FolderRecord | undefined {
    return database
      .prepare('SELECT * FROM folders WHERE folder_path = ?')
      .get(normalizePath(folderPath)) as FolderRecord | undefined;
  },

  getNamesByFolderPaths(folderPaths: string[]): Map<string, string> {
    const result = new Map<string, string>();
    if (folderPaths.length === 0) {
      return result;
    }
    const unique = [...new Set(folderPaths.map((p) => normalizePath(p)))];
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = database
        .prepare(`SELECT folder_path, name FROM folders WHERE folder_path IN (${placeholders})`)
        .all(...chunk) as Array<{ folder_path: string; name: string }>;
      for (const row of rows) {
        result.set(row.folder_path, row.name);
      }
    }
    return result;
  },

  getSummaryBySlug(slug: string): FolderSummaryRecord | undefined {
    return database
      .prepare(
        `
        WITH folder_summary_base AS (
          SELECT
            folders.*,
            CASE WHEN EXISTS (
              SELECT 1
              FROM posts rating_posts
              WHERE rating_posts.folder_id = folders.id
                AND rating_posts.is_deleted = 0
                AND rating_posts.is_trashed = 0
                AND rating_posts.content_rating = 'R18'
            ) THEN 'R18' ELSE 'R15' END AS content_rating,
            (
              SELECT COUNT(*)
              FROM posts
              WHERE posts.folder_id = folders.id
                AND posts.is_deleted = 0
                AND posts.is_trashed = 0
                AND ${DEFAULT_WORK_COPY_SQL}
            ) AS post_count,
            (
              SELECT COUNT(*)
              FROM posts p
              JOIN post_items pi ON pi.post_id = p.id AND pi.position = 1
              JOIN images img ON img.id = pi.image_id
              WHERE p.folder_id = folders.id
                AND p.is_deleted = 0
                AND p.is_trashed = 0
                AND ${DEFAULT_WORK_COPY_P_SQL}
                AND NOT (
                  img.folder_id = p.folder_id
                  AND LOWER(img.filename) IN (${COVER_FILENAME_SQL})
                )
            ) AS image_count,
            (
              SELECT COUNT(*)
              FROM posts p
              JOIN post_items pi ON pi.post_id = p.id AND pi.position = 1
              JOIN images img ON img.id = pi.image_id
              WHERE p.folder_id = folders.id
                AND p.is_deleted = 0
                AND p.is_trashed = 0
                AND p.post_type = 'carousel'
                AND ${DEFAULT_WORK_COPY_P_SQL}
                AND NOT (
                  img.folder_id = p.folder_id
                  AND LOWER(img.filename) IN (${COVER_FILENAME_SQL})
                )
            ) AS carousel_count,
            (
              SELECT COUNT(*)
              FROM posts p
              JOIN post_items pi ON pi.post_id = p.id AND pi.position = 1
              JOIN images img ON img.id = pi.image_id
              WHERE p.folder_id = folders.id
                AND p.is_deleted = 0
                AND p.is_trashed = 0
                AND p.post_type = 'single'
                AND ${DEFAULT_WORK_COPY_P_SQL}
                AND img.media_type = 'video'
            ) AS video_count,
            (
              SELECT MAX(img.mtime_ms)
              FROM posts p
              JOIN post_items pi ON pi.post_id = p.id
              JOIN images img ON img.id = pi.image_id
              WHERE p.folder_id = folders.id
                AND p.is_deleted = 0
                AND p.is_trashed = 0
                AND ${DEFAULT_WORK_COPY_P_SQL}
            ) AS latest_image_mtime_ms,
            CASE WHEN ${HAS_AVATAR_STORY_SQL} THEN 1 ELSE 0 END AS has_avatar_story,
            ${FOLDER_SUMMARY_AVATAR_IMAGE_ID_SQL} AS summary_avatar_image_id
          FROM folders
          WHERE folders.slug = ? AND folders.role = 'normal'
        )
        SELECT
          folder_summary_base.*,
          CASE WHEN avatar_image.id IS NOT NULL THEN printf('%lld:%lld', avatar_image.file_size, round(avatar_image.mtime_ms)) END AS summary_avatar_source_version,
          avatar_image.media_type AS summary_avatar_media_type,
          avatar_image.thumbnail_path AS summary_avatar_thumbnail_path
        FROM folder_summary_base
        LEFT JOIN images AS avatar_image ON avatar_image.id = folder_summary_base.summary_avatar_image_id
        `
      )
      .get(slug) as FolderSummaryRecord | undefined;
  },

  upsert(input: UpsertFolderInput): FolderRecord {
    const normalizedFolderPath = normalizePath(input.folderPath);
    const role = input.role ?? 'normal';
    const storyOwnerFolderId = input.storyOwnerFolderId ?? null;
    const carouselOwnerFolderId = input.carouselOwnerFolderId ?? null;
    const volumeId = input.volumeId ?? PRIMARY_VOLUME_ID;
    if (tableHasColumn(database, 'folders', 'volume_id')) {
      // Never silently overwrite volume_id on an existing folder during ON CONFLICT; cross-volume
      // ownership changes require explicit rebind.
      database.prepare(
        `
        INSERT INTO folders (slug, name, folder_path, role, story_owner_folder_id, carousel_owner_folder_id, volume_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(folder_path) DO UPDATE SET
          slug = excluded.slug,
          name = excluded.name,
          role = excluded.role,
          story_owner_folder_id = excluded.story_owner_folder_id,
          carousel_owner_folder_id = excluded.carousel_owner_folder_id,
          updated_at = excluded.updated_at
        `
      ).run(input.slug, input.name, normalizedFolderPath, role, storyOwnerFolderId, carouselOwnerFolderId, volumeId, nowIso());
    } else {
      database.prepare(
        `
        INSERT INTO folders (slug, name, folder_path, role, story_owner_folder_id, carousel_owner_folder_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(folder_path) DO UPDATE SET
          slug = excluded.slug,
          name = excluded.name,
          role = excluded.role,
          story_owner_folder_id = excluded.story_owner_folder_id,
          carousel_owner_folder_id = excluded.carousel_owner_folder_id,
          updated_at = excluded.updated_at
        `
      ).run(input.slug, input.name, normalizedFolderPath, role, storyOwnerFolderId, carouselOwnerFolderId, nowIso());
    }
    invalidateGalleryStatisticsCache();

    return this.getByFolderPath(normalizedFolderPath) as FolderRecord;
  },

  save(input: UpsertFolderInput): SaveFolderResult {
    const normalizedFolderPath = normalizePath(input.folderPath);
    const existing = this.getByFolderPath(normalizedFolderPath);
    const role = input.role ?? 'normal';
    const storyOwnerFolderId = input.storyOwnerFolderId ?? null;
    const carouselOwnerFolderId = input.carouselOwnerFolderId ?? null;

    if (
      existing &&
      existing.slug === input.slug &&
      existing.role === role &&
      existing.story_owner_folder_id === storyOwnerFolderId &&
      existing.carousel_owner_folder_id === carouselOwnerFolderId
    ) {
      return {
        folder: existing,
        wrote: false
      };
    }

    if (existing) {
      database
        .prepare('UPDATE folders SET slug = ?, role = ?, story_owner_folder_id = ?, carousel_owner_folder_id = ?, updated_at = ? WHERE id = ?')
        .run(input.slug, role, storyOwnerFolderId, carouselOwnerFolderId, nowIso(), existing.id);
      invalidateGalleryStatisticsCache();

      return {
        folder: this.getById(existing.id) as FolderRecord,
        wrote: true
      };
    }

    return {
      folder: this.upsert({
        ...input,
        folderPath: normalizedFolderPath
      }),
      wrote: true
    };
  },

  count(): number {
    return readVisibleFolderCount(databaseManager.connection, () =>
      Number(
        (
          database
            .prepare(
              `
              SELECT COUNT(*) AS count
              FROM folders
              WHERE folders.role = 'normal'
                AND (
                  EXISTS (
                    SELECT 1
                    FROM posts
                    WHERE posts.folder_id = folders.id AND posts.is_deleted = 0 AND posts.is_trashed = 0
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM images
                    WHERE images.folder_id = folders.id AND ${VISIBLE_IMAGE_WHERE_UNSCOPED_SQL}
                  )
                )
              `
            )
            .get() as { count: number }
        ).count
      )
    );
  },

  setAvatar(folderId: number, imageId: number | null, source: FolderAvatarSource = 'auto'): void {
    database.prepare(
      'UPDATE folders SET avatar_image_id = ?, avatar_source = ?, updated_at = ? WHERE id = ? AND (avatar_image_id IS NOT ? OR avatar_source != ?)'
    ).run(
      imageId,
      source,
      nowIso(),
      folderId,
      imageId,
      source
    );
  },

  updateMetadata(slug: string, name: string, description: string | null): FolderRecord | undefined {
    database.prepare("UPDATE folders SET name = ?, description = ?, updated_at = ? WHERE slug = ? AND role = 'normal'").run(
      name,
      description,
      nowIso(),
      slug
    );
    return this.getNormalBySlug(slug);
  },

  delete(id: number): void {
    database.prepare('DELETE FROM folders WHERE id = ?').run(id);
    invalidateGalleryStatisticsCache();
  },

  resolveAvatarSelection(folderId: number): { imageId: number | null; source: FolderAvatarSource } | null {
    const folder = this.getById(folderId);
    if (!folder) {
      return null;
    }

    if (folder.avatar_source === 'manual' && folder.avatar_image_id !== null) {
      const manualImage = imageRepository.getById(folder.avatar_image_id);
      const manualImageFolder = manualImage ? this.getById(manualImage.folder_id) : undefined;
      const belongsToFolder = manualImage?.folder_id === folderId || (
        manualImageFolder?.role === 'carousel_source' &&
        manualImageFolder.carousel_owner_folder_id === folderId
      );
      if (
        manualImage &&
        belongsToFolder &&
        manualImage.is_trashed === 0
      ) {
        // Keep manual cover selection intact across scan-driven soft-deletes (is_deleted = 1);
        // read queries automatically fall back while missing and restore it when the file returns.
        return {
          imageId: manualImage.id,
          source: 'manual'
        };
      }
    }

    const explicitCoverImageId = imageRepository.getExplicitCoverImageId(folderId);
    if (explicitCoverImageId !== null) {
      return {
        imageId: explicitCoverImageId,
        source: 'cover'
      };
    }

    return {
      imageId: imageRepository.getLatestFolderImageId(folderId),
      source: 'auto'
    };
  },

  syncAvatarSelection(folderId: number): void {
    const nextSelection = this.resolveAvatarSelection(folderId);
    if (!nextSelection) {
      return;
    }

    this.setAvatar(folderId, nextSelection.imageId, nextSelection.source);
  },

  listOwnedStoryFolders(ownerFolderId: number): FolderRecord[] {
    return database
      .prepare(
        `
        SELECT *
        FROM folders
        WHERE story_owner_folder_id = ?
          AND role IN ('story_root', 'story_capsule')
        ORDER BY
          CASE role
            WHEN 'story_root' THEN 0
            ELSE 1
          END,
          name COLLATE NOCASE ASC,
          folder_path COLLATE NOCASE ASC
        `
      )
      .all(ownerFolderId) as unknown as FolderRecord[];
  },

  getOwnedStoryFolderBySlug(ownerFolderId: number, slug: string): FolderRecord | undefined {
    return database
      .prepare(
        `
        SELECT *
        FROM folders
        WHERE story_owner_folder_id = ?
          AND slug = ?
          AND role IN ('story_root', 'story_capsule')
        `
      )
      .get(ownerFolderId, slug) as FolderRecord | undefined;
  },

  hasLegacyStoriesCandidates(): boolean {
    return readHasLegacyStoriesCandidates(databaseManager.connection, () => {
      const row = database
        .prepare(
          `
          SELECT 1 AS found
          FROM folders
          WHERE
            LOWER(folder_path) = 'stories'
            OR LOWER(folder_path) LIKE '%/stories'
            OR LOWER(folder_path) LIKE 'stories/%'
            OR LOWER(folder_path) LIKE '%/stories/%'
          LIMIT 1
          `
        )
        .get() as { found: number } | undefined;

      return row?.found === 1;
    });
  },

  hasLegacyCarouselsCandidates(): boolean {
    return readHasLegacyCarouselsCandidates(databaseManager.connection, () => {
      const row = database
        .prepare(
          `
          SELECT 1 AS found
          FROM folders
          WHERE
            LOWER(folder_path) = 'carousels'
            OR LOWER(folder_path) LIKE '%/carousels'
            OR LOWER(folder_path) LIKE 'carousels/%'
            OR LOWER(folder_path) LIKE '%/carousels/%'
          LIMIT 1
          `
        )
        .get() as { found: number } | undefined;

      return row?.found === 1;
    });
  }
};

export const placeRepository = {
  hasVisiblePlaces(): boolean {
    const row = database
      .prepare(
        `
        SELECT 1 AS found
        FROM places
        CROSS JOIN posts ON posts.place_id = places.id
        INNER JOIN folders ON folders.id = posts.folder_id
        WHERE ${VISIBLE_POST_WHERE_SQL}
        LIMIT 1
        `
      )
      .get() as { found: number } | undefined;
    return Boolean(row);
  },

  list(): Array<PlaceRecord & { post_count: number }> {
    return database
      .prepare(
        `
        SELECT places.*, COUNT(posts.id) AS post_count
        FROM places
        CROSS JOIN posts ON posts.place_id = places.id
        INNER JOIN folders ON folders.id = posts.folder_id
        WHERE ${VISIBLE_POST_WHERE_SQL}
        GROUP BY places.id
        ORDER BY post_count DESC, places.display_name COLLATE NOCASE ASC
        `
      )
      .all() as unknown as Array<PlaceRecord & { post_count: number }>;
  },

  getBySlug(slug: string): PlaceRecord | undefined {
    return database.prepare('SELECT * FROM places WHERE slug = ?').get(slug) as PlaceRecord | undefined;
  },

  getByGeonamesId(geonamesId: number): PlaceRecord | undefined {
    return database.prepare('SELECT * FROM places WHERE geonames_id = ? LIMIT 1').get(geonamesId) as PlaceRecord | undefined;
  },

  getAllSlugs(): string[] {
    return (database.prepare('SELECT slug FROM places').all() as Array<{ slug: string }>).map((row) => row.slug);
  },

  upsertCity(input: UpsertCityPlaceInput): PlaceRecord {
    const existing = this.getByGeonamesId(input.geonamesId);
    if (existing) {
      database
        .prepare(
          `
          UPDATE places
          SET
            display_name = ?,
            source_confidence = ?,
            latitude = ?,
            longitude = ?,
            city_name = ?,
            admin1_name = ?,
            country_name = ?,
            country_code = ?,
            updated_at = ?
          WHERE id = ?
          `
        )
        .run(
          input.displayName,
          input.confidence ?? null,
          input.latitude,
          input.longitude,
          input.cityName,
          input.admin1Name ?? null,
          input.countryName ?? input.countryCode ?? null,
          input.countryCode ?? null,
          nowIso(),
          existing.id
        );

      return this.getById(existing.id) as PlaceRecord;
    }

    database
      .prepare(
        `
        INSERT INTO places (
          slug, display_name, kind, source, source_confidence, provider, provider_place_id,
          latitude, longitude, city_name, admin1_name, country_name, country_code,
          geonames_id, is_approximate, updated_at
        )
        VALUES (?, ?, 'city', 'offline_city', ?, 'geonames', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        `
      )
      .run(
        input.slug,
        input.displayName,
        input.confidence ?? null,
        String(input.geonamesId),
        input.latitude,
        input.longitude,
        input.cityName,
        input.admin1Name ?? null,
        input.countryName ?? input.countryCode ?? null,
        input.countryCode ?? null,
        input.geonamesId,
        nowIso()
      );

    return this.getByGeonamesId(input.geonamesId) as PlaceRecord;
  },

  getById(id: number): PlaceRecord | undefined {
    return database.prepare('SELECT * FROM places WHERE id = ?').get(id) as PlaceRecord | undefined;
  },

  countVisibleImages(placeId: number, mediaType?: MediaType): number {
    if (mediaType) {
      return Number(
        (
          database
            .prepare(
              `
              SELECT COUNT(DISTINCT posts.id) AS count
              FROM posts
              INNER JOIN folders ON folders.id = posts.folder_id
              INNER JOIN post_items pi ON pi.post_id = posts.id
              INNER JOIN images ON images.id = pi.image_id
              WHERE posts.place_id = ? AND ${VISIBLE_POST_WHERE_SQL} AND images.media_type = ?
              `
            )
            .get(placeId, mediaType) as { count: number }
        ).count
      );
    }
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM posts
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE posts.place_id = ? AND ${VISIBLE_POST_WHERE_SQL}
            `
          )
          .get(placeId) as { count: number }
      ).count
    );
  }
};

// One ranking per connection. Never retain hydrated posts or authorized responses.
const lastSearchRanking = createReadonlyUnchangedCache<{
  query: string;
  allowed?: ReadonlySet<number>;
  matches: readonly MediaSearchMatch[];
}>();

function sameSearchScope(saved?: ReadonlySet<number>, current?: ReadonlySet<number>): boolean {
  if (!saved || !current) return saved === current;
  if (saved.size !== current.size) return false;
  for (const id of current) if (!saved.has(id)) return false;
  return true;
}

export const postRepository = {
  upsertPost(input: UpsertPostInput): PostRecord {
    const isDeleted = input.isDeleted ?? 0;
    const isTrashed = input.isTrashed ?? 0;
    const updatedAt = nowIso();

    const existingByMembership = input.existingPostId !== undefined ? this.findById(input.existingPostId) : undefined;
    const existingBySource = this.findBySourcePath(input.sourcePath);
    const targetPost = existingByMembership ?? existingBySource;

    if (targetPost) {
      database.prepare(
        `
        UPDATE posts
        SET folder_id = ?,
            place_id = ?,
            source_path = ?,
            post_type = ?,
            caption = COALESCE(caption, ?),
            sort_timestamp = ?,
            taken_at = ?,
            taken_at_source = ?,
            is_deleted = ?,
            deleted_at = CASE WHEN ? = 1 THEN ? ELSE NULL END,
            updated_at = ?
        WHERE id = ?
        `
      ).run(
        input.folderId,
        input.placeId ?? null,
        input.sourcePath,
        input.postType,
        input.caption ?? null,
        input.sortTimestamp,
        input.takenAt ?? null,
        input.takenAtSource ?? null,
        isDeleted,
        isDeleted,
        updatedAt,
        updatedAt,
        targetPost.id
      );
      invalidateGalleryStatisticsCache();
      return this.findById(targetPost.id)!;
    }

    const preferredIdAvailable = input.id !== undefined && !this.findById(input.id);
    if (preferredIdAvailable) {
      database.prepare(
        `
        INSERT INTO posts (
          id, folder_id, place_id, source_path, post_type, caption, sort_timestamp, taken_at, taken_at_source,
          is_deleted, deleted_at, is_trashed, trashed_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN ? ELSE NULL END, ?, CASE WHEN ? = 1 THEN ? ELSE NULL END, ?)
        ON CONFLICT(source_path) DO UPDATE SET
          folder_id = excluded.folder_id,
          place_id = excluded.place_id,
          post_type = excluded.post_type,
          caption = COALESCE(posts.caption, excluded.caption),
          sort_timestamp = excluded.sort_timestamp,
          taken_at = excluded.taken_at,
          taken_at_source = excluded.taken_at_source,
          is_deleted = excluded.is_deleted,
          deleted_at = excluded.deleted_at,
          updated_at = excluded.updated_at
        `
      ).run(
        input.id!,
        input.folderId,
        input.placeId ?? null,
        input.sourcePath,
        input.postType,
        input.caption ?? null,
        input.sortTimestamp,
        input.takenAt ?? null,
        input.takenAtSource ?? null,
        isDeleted,
        isDeleted,
        updatedAt,
        isTrashed,
        isTrashed,
        updatedAt,
        updatedAt
      );
    } else {
      database.prepare(
        `
        INSERT INTO posts (
          folder_id, place_id, source_path, post_type, caption, sort_timestamp, taken_at, taken_at_source,
          is_deleted, deleted_at, is_trashed, trashed_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN ? ELSE NULL END, ?, CASE WHEN ? = 1 THEN ? ELSE NULL END, ?)
        ON CONFLICT(source_path) DO UPDATE SET
          folder_id = excluded.folder_id,
          place_id = excluded.place_id,
          post_type = excluded.post_type,
          caption = COALESCE(posts.caption, excluded.caption),
          sort_timestamp = excluded.sort_timestamp,
          taken_at = excluded.taken_at,
          taken_at_source = excluded.taken_at_source,
          is_deleted = excluded.is_deleted,
          deleted_at = excluded.deleted_at,
          updated_at = excluded.updated_at
        `
      ).run(
        input.folderId,
        input.placeId ?? null,
        input.sourcePath,
        input.postType,
        input.caption ?? null,
        input.sortTimestamp,
        input.takenAt ?? null,
        input.takenAtSource ?? null,
        isDeleted,
        isDeleted,
        updatedAt,
        isTrashed,
        isTrashed,
        updatedAt,
        updatedAt
      );
    }

    invalidateGalleryStatisticsCache();
    return this.findBySourcePath(input.sourcePath) as PostRecord;
  },

  setPostItems(postId: number, items: Array<{ imageId: number; position: number }>): void {
    runInWriteTransaction(databaseManager.connection, 'set_post_items', () => {
      this.replacePostItems(postId, items);
    });
    invalidateGalleryStatisticsCache();
  },

  upsertPostWithItems(input: UpsertPostInput, items: Array<{ imageId: number; position: number }>): PostRecord {
    const post = runInWriteTransaction(databaseManager.connection, 'upsert_post_with_items', () => {
      const saved = this.upsertPost(input);
      this.replacePostItems(saved.id, items);
      return saved;
    });
    invalidateGalleryStatisticsCache();
    return post;
  },

  replacePostItems(postId: number, items: Array<{ imageId: number; position: number }>): void {
    database.prepare('DELETE FROM post_items WHERE post_id = ?').run(postId);
    const statement = database.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, ?)');
    for (const item of items) {
      statement.run(postId, item.imageId, item.position);
    }
    invalidateGalleryStatisticsCache();
  },

  syncRepresentativePlaces(): number {
    const updatedAt = nowIso();
    const result = database.prepare(
      `
      UPDATE posts
      SET
        place_id = (
          SELECT images.place_id
          FROM post_items
          INNER JOIN images ON images.id = post_items.image_id
          WHERE post_items.post_id = posts.id AND post_items.position = 1
        ),
        updated_at = ?
      WHERE EXISTS (
        SELECT 1
        FROM post_items
        WHERE post_items.post_id = posts.id AND post_items.position = 1
      )
        AND place_id IS NOT (
          SELECT images.place_id
          FROM post_items
          INNER JOIN images ON images.id = post_items.image_id
          WHERE post_items.post_id = posts.id AND post_items.position = 1
        )
      `
    ).run(updatedAt);
    return Number(result.changes ?? 0);
  },

  findById(id: number): PostRecord | undefined {
    return database.prepare('SELECT * FROM posts WHERE id = ?').get(id) as PostRecord | undefined;
  },

  findBySourcePath(sourcePath: string): PostRecord | undefined {
    return database.prepare('SELECT * FROM posts WHERE source_path = ?').get(sourcePath) as PostRecord | undefined;
  },

  listCarouselRecordsByFolder(folderId: number): PostRecord[] {
    return database
      .prepare(
        `SELECT * FROM posts
         WHERE folder_id = ? AND post_type = 'carousel' AND is_deleted = 0 AND is_trashed = 0
         ORDER BY source_path COLLATE NOCASE ASC, id ASC`
      )
      .all(folderId) as unknown as PostRecord[];
  },

  setCaption(id: number, caption: string | null): boolean {
    const result = database.prepare('UPDATE posts SET caption = ?, updated_at = ? WHERE id = ?').run(caption, nowIso(), id);
    return Number(result.changes ?? 0) > 0;
  },

  findByImageId(imageId: number): PostRecord | undefined {
    const row = database.prepare('SELECT post_id FROM post_items WHERE image_id = ? LIMIT 1').get(imageId) as { post_id: number } | undefined;
    return row ? this.findById(row.post_id) : undefined;
  },

  findByExactImageIds(imageIds: number[]): PostRecord | undefined {
    if (imageIds.length === 0) return undefined;
    const uniqueImageIds = [...new Set(imageIds)];
    if (uniqueImageIds.length !== imageIds.length) return undefined;
    const placeholders = uniqueImageIds.map(() => '?').join(',');
    // Scope candidate post_ids via the first image_id before aggregating post_items,
    // avoiding a full 600k-row post_items table scan.
    const matchingPosts = database
      .prepare(
        `
        SELECT post_id
        FROM post_items
        WHERE post_id IN (SELECT post_id FROM post_items WHERE image_id = ?)
        GROUP BY post_id
        HAVING COUNT(*) = ?
          AND SUM(CASE WHEN image_id IN (${placeholders}) THEN 1 ELSE 0 END) = ?
        LIMIT 2
        `
      )
      .all(uniqueImageIds[0]!, uniqueImageIds.length, ...uniqueImageIds, uniqueImageIds.length) as Array<{ post_id: number }>;

    if (matchingPosts.length === 1) {
      return this.findById(matchingPosts[0].post_id);
    }
    return undefined;
  },

  findByUnambiguousImageMembership(imageIds: number[]): PostRecord | undefined {
    if (imageIds.length === 0) return undefined;
    const placeholders = imageIds.map(() => '?').join(',');
    const owners = database
      .prepare(`SELECT DISTINCT post_id FROM post_items WHERE image_id IN (${placeholders}) LIMIT 2`)
      .all(...imageIds) as Array<{ post_id: number }>;

    // New or modified slides may have no owner. Never merge multiple existing posts.
    return owners.length === 1 ? this.findById(owners[0].post_id) : undefined;
  },

  listCarouselSourceImages(volumeId?: number): Array<{
    postId: number;
    sourcePath: string;
    relativePath: string;
    fileSize: number;
    mtimeMs: number;
    extension: string;
  }> {
    if (volumeId !== undefined && tableHasColumn(database, 'folders', 'volume_id')) {
      return database.prepare(`
        SELECT posts.id AS postId, posts.source_path AS sourcePath,
          images.relative_path AS relativePath, images.file_size AS fileSize,
          images.mtime_ms AS mtimeMs, images.extension
        FROM post_items
        INNER JOIN posts ON posts.id = post_items.post_id
        INNER JOIN images ON images.id = post_items.image_id
        INNER JOIN folders AS source_folders ON source_folders.id = images.folder_id
        WHERE source_folders.role = 'carousel_source'
          AND source_folders.volume_id = ?
          AND images.is_deleted = 0
      `).all(volumeId) as Array<{
        postId: number;
        sourcePath: string;
        relativePath: string;
        fileSize: number;
        mtimeMs: number;
        extension: string;
      }>;
    }
    return database.prepare(`
      SELECT posts.id AS postId, posts.source_path AS sourcePath,
        images.relative_path AS relativePath, images.file_size AS fileSize,
        images.mtime_ms AS mtimeMs, images.extension
      FROM post_items
      INNER JOIN posts ON posts.id = post_items.post_id
      INNER JOIN images ON images.id = post_items.image_id
      INNER JOIN folders AS source_folders ON source_folders.id = images.folder_id
      WHERE source_folders.role = 'carousel_source' AND images.is_deleted = 0
    `).all() as Array<{
      postId: number;
      sourcePath: string;
      relativePath: string;
      fileSize: number;
      mtimeMs: number;
      extension: string;
    }>;
  },

  isExplicitFolderCover(postId: number): boolean {
    const row = database
      .prepare(
        `
        SELECT 1 AS found
        FROM posts
        INNER JOIN folders ON folders.id = posts.folder_id
        INNER JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
        INNER JOIN images ON images.id = post_items.image_id
        WHERE posts.id = ?
          AND folders.role = 'normal'
          AND images.folder_id = posts.folder_id
          AND LOWER(images.filename) IN (${COVER_FILENAME_SQL})
        LIMIT 1
        `
      )
      .get(postId) as { found: number } | undefined;
    return row?.found === 1;
  },

  listImageRecords(postId: number): ImageRecord[] {
    return database.prepare(
      `SELECT images.*
       FROM post_items
       INNER JOIN images ON images.id = post_items.image_id
       WHERE post_items.post_id = ?
       ORDER BY post_items.position ASC`
    ).all(postId) as unknown as ImageRecord[];
  },

  deletePostAndImages(postId: number, expected?: LegacyPostTarget): { id: number; folderSlug: string } | undefined {
    const deleted = runInWriteTransaction(databaseManager.connection, 'delete_post_and_images', () => {
      const db = databaseManager.connection;
      if (!expected && !this.findById(postId)) return undefined;
      const current = requireCurrentTarget(db, postId, expected);
      assertLegacyPostUnowned(db, current, { permanent: true });
      const { post } = current;

      const folder = folderRepository.getById(post.folder_id);
      const imageIds = current.members.map(image => image.id);
      const affectedAvatarFolderIds = new Set<number>([post.folder_id]);

      if (imageIds.length > 0) {
        const placeholders = imageIds.map(() => '?').join(', ');
        const avatarRows = database
          .prepare(`SELECT id FROM folders WHERE avatar_image_id IN (${placeholders})`)
          .all(...imageIds) as Array<{ id: number }>;
        for (const avatarRow of avatarRows) {
          affectedAvatarFolderIds.add(avatarRow.id);
        }

        database
          .prepare(`UPDATE folders SET avatar_image_id = NULL, avatar_source = 'auto', updated_at = ? WHERE avatar_image_id IN (${placeholders})`)
          .run(nowIso(), ...imageIds);
      }

      database.prepare('DELETE FROM likes WHERE post_id = ?').run(post.id);
      database.prepare('DELETE FROM collection_items WHERE post_id = ?').run(post.id);
      database.prepare('DELETE FROM post_items WHERE post_id = ?').run(post.id);
      database.prepare('DELETE FROM posts WHERE id = ?').run(post.id);
      const deleteImage = database.prepare('DELETE FROM images WHERE id = ?');
      for (const imageId of imageIds) {
        deleteImage.run(imageId);
      }

      for (const folderId of affectedAvatarFolderIds) {
        folderRepository.syncAvatarSelection(folderId);
      }

      return { id: post.id, folderSlug: folder?.slug ?? '' };
    });
    if (deleted) {
      invalidateGalleryStatisticsCache();
    }
    return deleted;
  },

  hydratePostItems(
    posts: FeedPost[],
    options?: { maxItemsPerPost?: number; includeExif?: boolean }
  ): FeedPost[] {
    if (posts.length === 0) {
      return posts;
    }

    const hasMaxItems = typeof options?.maxItemsPerPost === 'number' && Number.isFinite(options.maxItemsPerPost);
    const maxItemsPerPost = hasMaxItems ? Math.max(0, Math.floor(options!.maxItemsPerPost!)) : undefined;
    const includeExif = options?.includeExif !== false;
    const CHUNK_SIZE = 500;

    if (maxItemsPerPost === 0) {
      for (const post of posts) {
        const preservedCount = typeof post.itemCount === 'number' && Number.isFinite(post.itemCount)
          ? Number(post.itemCount)
          : 0;
        post.mediaItems = [];
        post.itemCount = preservedCount;
        post.postType = preservedCount > 1 ? 'carousel' : (post.postType || 'single');
      }
      return posts;
    }

    const postIds = [...new Set(posts.map((p) => p.id))];
    const positionLimitClause = maxItemsPerPost !== undefined ? ' AND pi.position <= ?' : '';
    const exifSelectSql = includeExif ? ',\n          img.exif_json AS exifJson' : '';
    const itemsByPostId = new Map<number, PostMediaItem[]>();

    for (let offset = 0; offset < postIds.length; offset += CHUNK_SIZE) {
      const chunk = postIds.slice(offset, offset + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const queryParams = maxItemsPerPost !== undefined ? [...chunk, maxItemsPerPost] : chunk;
      const rows = database
        .prepare(
          `
          SELECT
            pi.post_id AS postId,
            pi.position,
            img.id AS imageId,
            img.filename,
            img.width,
            img.height,
            img.media_type AS mediaType,
            img.duration_ms AS durationMs,
            img.is_animated AS isAnimated,
            printf('%lld:%lld', img.file_size, round(img.mtime_ms)) AS derivativeSourceVersion,
            img.thumbnail_path AS thumbnailUrl,
            img.preview_path AS previewUrl,
            img.relative_path AS relativePath,
            img.mime_type AS mimeType,
            img.file_size AS fileSize,
            img.playback_strategy AS playbackStrategy${exifSelectSql}
          FROM post_items pi
          JOIN images img ON pi.image_id = img.id
          WHERE pi.post_id IN (${placeholders})${positionLimitClause}
          ORDER BY pi.post_id, pi.position ASC
          `
        )
        .all(...queryParams) as Array<{
          postId: number;
          position: number;
          imageId: number;
          filename: string;
          width: number;
          height: number;
          mediaType: MediaType;
          durationMs: number | null;
          isAnimated: number | null;
          derivativeSourceVersion: string;
          thumbnailUrl: string;
          previewUrl: string;
          relativePath: string;
          mimeType: string;
          fileSize: number;
          playbackStrategy: PlaybackStrategy | null;
          exifJson?: string | null;
        }>;

      for (const row of rows) {
        if (!itemsByPostId.has(row.postId)) {
          itemsByPostId.set(row.postId, []);
        }
        itemsByPostId.get(row.postId)!.push({
          imageId: row.imageId,
          position: row.position,
          filename: row.filename,
          width: row.width,
          height: row.height,
          mediaType: row.mediaType,
          durationMs: row.durationMs,
          isAnimated: row.isAnimated === 1,
          derivativeSourceVersion: row.derivativeSourceVersion,
          thumbnailUrl: row.thumbnailUrl,
          previewUrl: row.previewUrl,
          originalUrl: `/api/originals/${row.imageId}`,
          playbackStrategy: row.playbackStrategy,
          mimeType: row.mimeType,
          fileSize: row.fileSize,
          relativePath: row.relativePath,
          exif: includeExif ? parseJsonSafe(row.exifJson ?? null) : null
        });
      }
    }

    const totalCountsByPostId = new Map<number, number>();
    if (maxItemsPerPost !== undefined) {
      const missingCountIds = [
        ...new Set(
          posts
            .filter((post) => typeof post.itemCount !== 'number' || !Number.isFinite(post.itemCount))
            .map((post) => post.id)
        )
      ];
      for (let offset = 0; offset < missingCountIds.length; offset += CHUNK_SIZE) {
        const chunk = missingCountIds.slice(offset, offset + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const countRows = database
          .prepare(
            `
            SELECT post_id AS postId, COUNT(*) AS itemCount
            FROM post_items
            WHERE post_id IN (${placeholders})
            GROUP BY post_id
            `
          )
          .all(...chunk) as Array<{ postId: number; itemCount: number }>;
        for (const row of countRows) {
          totalCountsByPostId.set(row.postId, Number(row.itemCount));
        }
      }
    }

    for (const post of posts) {
      const items = itemsByPostId.get(post.id) ?? [];
      post.mediaItems = items;
      if (maxItemsPerPost !== undefined) {
        const preservedCount = typeof post.itemCount === 'number' && Number.isFinite(post.itemCount)
          ? Number(post.itemCount)
          : totalCountsByPostId.get(post.id);
        post.itemCount = preservedCount !== undefined ? Math.max(preservedCount, items.length) : items.length;
      } else {
        post.itemCount = items.length;
      }
      post.postType = post.itemCount > 1 ? 'carousel' : (post.postType || 'single');

      if (items.length > 0) {
        const first = items[0];
        post.filename = first.filename;
        post.width = first.width;
        post.height = first.height;
        post.mediaType = first.mediaType;
        post.durationMs = first.durationMs;
        post.isAnimated = first.isAnimated;
        post.derivativeSourceVersion = first.derivativeSourceVersion;
        post.thumbnailUrl = first.thumbnailUrl;
        post.previewUrl = first.previewUrl;
      }
    }

    return posts;
  },

  getReadablePostMedia(postId: number): { id: number; itemCount: number; mediaItems: PostMediaItem[] } | undefined {
    const row = database.prepare(
      `
      SELECT posts.id
      FROM posts
      INNER JOIN folders ON folders.id = posts.folder_id
      WHERE posts.id = ? AND posts.is_deleted = 0 AND posts.is_trashed = 0 AND ${NORMAL_FOLDER_ROLE_SQL}
      `
    ).get(postId) as { id: number } | undefined;

    if (!row) {
      return undefined;
    }

    const hydrated = this.hydratePostItems([{ id: row.id } as FeedPost])[0];
    return {
      id: row.id,
      itemCount: hydrated.mediaItems.length,
      mediaItems: hydrated.mediaItems
    };
  },

  listFeed(page: number, limit: number): FeedPost[] {
    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      ${BASE_POST_SELECT_SQL}
      WHERE ${VISIBLE_POST_WHERE_SQL}
      ORDER BY posts.sort_timestamp DESC, posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(limit, offset) as unknown as FeedPost[];

    return this.hydratePostItems(posts);
  },

  listCosGalleryWorks(
    page: number,
    limit: number,
    contentRating?: 'R15' | 'R18',
    query?: string
  ): FeedPost[] {
    const clauses = [VISIBLE_POST_WHERE_SQL];
    const params: Array<string | number> = [];
    if (contentRating) {
      clauses.push('posts.content_rating = ?');
      params.push(contentRating);
    }
    const workSearch = buildCosGalleryWorkSearchSql(query);
    if (workSearch) {
      clauses.push(workSearch.whereSql);
      params.push(...workSearch.whereParams);
    }

    const offset = (page - 1) * limit;
    const idRows = database.prepare(
      `
      SELECT posts.id
      FROM posts
      CROSS JOIN folders ON folders.id = posts.folder_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY posts.sort_timestamp DESC, posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(...params, limit, offset) as Array<{ id: number }>;
    const posts = loadFeedPostsByOrderedIds(idRows.map((r) => r.id));
    return posts.map((post) => ({
      ...post,
      mediaItems: []
    }));
  },

  countCosGalleryWorks(contentRating?: 'R15' | 'R18', query?: string): number {
    if (!contentRating && !query?.trim()) {
      return this.countFeed();
    }
    const clauses = [VISIBLE_POST_WHERE_SQL];
    const params: string[] = [];
    if (contentRating) {
      clauses.push('posts.content_rating = ?');
      params.push(contentRating);
    }
    const workSearch = buildCosGalleryWorkSearchSql(query);
    if (workSearch) {
      clauses.push(workSearch.whereSql);
      params.push(...workSearch.whereParams);
    }

    const row = database.prepare(
      `
      SELECT COUNT(*) AS count
      FROM posts
      CROSS JOIN folders ON folders.id = posts.folder_id
      WHERE ${clauses.join(' AND ')}
      `
    ).get(...params) as { count: number };
    return Number(row.count);
  },

  countFeed(): number {
    return readFeedCount(databaseManager.connection, () => {
      const excluded = buildNotInIntegerClause('id', getExcludedFeedPostIds());
      return Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS count FROM posts
               WHERE is_deleted = 0 AND is_trashed = 0
                 AND folder_id IN (${NORMAL_FOLDER_ID_SUBQUERY_SQL})${excluded.sql}`
            )
            .get(...excluded.params) as { count: number }
        ).count
      );
    });
  },

  countVisibleMediaAssets(): number {
    return readVisibleMediaAssetsCount(databaseManager.connection, () =>
      Number((database.prepare(
        `SELECT COUNT(*) AS count
         FROM post_items
         INNER JOIN posts ON posts.id = post_items.post_id
         WHERE posts.is_deleted = 0
           AND posts.is_trashed = 0
           AND posts.folder_id IN (${NORMAL_FOLDER_ID_SUBQUERY_SQL})`
      ).get() as { count: number }).count)
    );
  },

  countVisibleCarousels(): number {
    return Number((database.prepare(
      `SELECT COUNT(*) AS count FROM posts WHERE ${VISIBLE_POST_WHERE_UNSCOPED_SQL} AND post_type = 'carousel'`
    ).get() as { count: number }).count);
  },

  countVisiblePostSummary(): { posts: number; carousels: number } {
    // Status needs both counts: apply the identical cover/primary-copy rules once.
    // Media assets and single videos intentionally retain their separate scope.
    return readVisiblePostSummary(databaseManager.connection, () => {
      const row = database.prepare(
        `SELECT COUNT(*) AS posts,
                COALESCE(SUM(CASE WHEN post_type = 'carousel' THEN 1 ELSE 0 END), 0) AS carousels
         FROM posts WHERE ${VISIBLE_POST_WHERE_UNSCOPED_SQL}`
      ).get() as { posts: number; carousels: number };
      return { posts: Number(row.posts), carousels: Number(row.carousels) };
    });
  },

  countVisibleSingleVideos(): number {
    return Number((database.prepare(
      `SELECT COUNT(*) AS count
       FROM posts
       INNER JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
       INNER JOIN images ON images.id = post_items.image_id
       WHERE posts.is_deleted = 0
         AND posts.is_trashed = 0
         AND posts.folder_id IN (${NORMAL_FOLDER_ID_SUBQUERY_SQL})
         AND posts.post_type = 'single'
         AND images.media_type = 'video'`
    ).get() as { count: number }).count);
  },

  listVisibleByFolder(
    folderId: number,
    page: number,
    limit: number,
    order: FolderImageOrder = 'newest',
    mediaType?: MediaType
  ): FeedPost[] {
    const offset = (page - 1) * limit;
    const orderBySql = getQualifiedFolderPostOrderSql(order);
    const mediaTypeClause = mediaType ? ' AND images.media_type = ?' : '';
    const posts = database.prepare(
      `
      ${BASE_POST_SELECT_SQL}
      WHERE posts.folder_id = ? AND ${VISIBLE_POST_WHERE_SQL}${mediaTypeClause}
      ORDER BY ${orderBySql}
      LIMIT ? OFFSET ?
      `
    ).all(...(mediaType ? [folderId, mediaType, limit, offset] : [folderId, limit, offset])) as unknown as FeedPost[];

    return this.hydratePostItems(posts, { maxItemsPerPost: 1, includeExif: false });
  },

  countVisibleByFolder(folderId: number, mediaType?: MediaType): number {
    const mediaTypeClause = mediaType ? ' AND images.media_type = ?' : '';
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM posts
            INNER JOIN folders ON folders.id = posts.folder_id
            JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
            JOIN images ON images.id = post_items.image_id
            WHERE posts.folder_id = ? AND ${VISIBLE_POST_WHERE_SQL}${mediaTypeClause}
            `
          )
          .get(...(mediaType ? [folderId, mediaType] : [folderId])) as { count: number }
      ).count
    );
  },

  listRecentCandidates(offset: number, limit: number, options: FeedReadOptions = {}): FeedPost[] {
    const excluded = buildNotInIntegerClause('posts.id', getExcludedFeedPostIds());
    const idRows = database.prepare(
      `
      SELECT posts.id
      FROM posts
      CROSS JOIN folders ON folders.id = posts.folder_id
      WHERE posts.is_deleted = 0 AND posts.is_trashed = 0 AND ${NORMAL_FOLDER_ROLE_SQL}${excluded.sql}
      ORDER BY ${EFFECTIVE_FEED_TIME_SQL} DESC, posts.sort_timestamp DESC, posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(...excluded.params, limit, offset) as Array<{ id: number }>;
    const posts = loadFeedPostsByOrderedIds(idRows.map((r) => r.id));

    return options.hydrateMedia === false
      ? posts.map((post) => ({ ...post, mediaItems: [] }))
      : this.hydratePostItems(
          posts,
          options.mediaPreviewLimit !== undefined ? { maxItemsPerPost: options.mediaPreviewLimit } : undefined
        );
  },

  countRediscover(cutoffTimestamp: number): number {
    const excluded = buildNotInIntegerClause('id', getExcludedFeedPostIds());
    return Number(
      (
        database
          .prepare(
            `SELECT COUNT(*) AS count FROM posts
             WHERE is_deleted = 0 AND is_trashed = 0
               AND folder_id IN (${NORMAL_FOLDER_ID_SUBQUERY_SQL})
               AND ${EFFECTIVE_FEED_TIME_SQL} <= ?${excluded.sql}`
          )
          .get(cutoffTimestamp, ...excluded.params) as { count: number }
      ).count
    );
  },

  listRediscoverCandidates(offset: number, limit: number, cutoffTimestamp: number, options: RediscoverReadOptions = {}): FeedPost[] {
    // Liked posts always precede unliked posts, each ordered by effective time DESC.
    // Querying the small likes table first lets the unliked slice stream directly
    // from idx_posts_visible_effective_time with zero temp B-tree sort.
    const excluded = buildNotInIntegerClause('posts.id', getExcludedFeedPostIds());
    const likedRows = database.prepare(
      `
      SELECT posts.id, posts.folder_id AS folderId, posts.sort_timestamp AS sortTimestamp, posts.taken_at AS takenAt
      FROM likes
      CROSS JOIN posts ON posts.id = likes.post_id
      CROSS JOIN folders ON folders.id = posts.folder_id
      WHERE posts.is_deleted = 0 AND posts.is_trashed = 0 AND ${NORMAL_FOLDER_ROLE_SQL}${excluded.sql}
        AND ${EFFECTIVE_FEED_TIME_SQL} <= ?
      ORDER BY ${EFFECTIVE_FEED_TIME_SQL} DESC, posts.sort_timestamp DESC, posts.id DESC
      `
    ).all(...excluded.params, cutoffTimestamp) as unknown as FeedOrderingItem[];
    const readWindow = (start: number, size: number) => {
      const picked = likedRows.slice(start, start + size);
      const remaining = size - picked.length;
      if (remaining === 0) return picked;
      const unlikedOffset = Math.max(0, start - likedRows.length);
      const unlikedRows = database.prepare(
        `
        SELECT posts.id, posts.folder_id AS folderId, posts.sort_timestamp AS sortTimestamp, posts.taken_at AS takenAt
        FROM posts
        CROSS JOIN folders ON folders.id = posts.folder_id
        WHERE posts.is_deleted = 0 AND posts.is_trashed = 0 AND ${NORMAL_FOLDER_ROLE_SQL}${excluded.sql}
          AND ${EFFECTIVE_FEED_TIME_SQL} <= ?
          AND NOT EXISTS (SELECT 1 FROM likes WHERE likes.post_id = posts.id)
        ORDER BY ${EFFECTIVE_FEED_TIME_SQL} DESC, posts.sort_timestamp DESC, posts.id DESC
        LIMIT ? OFFSET ?
        `
      ).all(...excluded.params, cutoffTimestamp, remaining, unlikedOffset) as unknown as FeedOrderingItem[];
      return picked.concat(unlikedRows);
    };
    const rows = options.diversify ? listRediscoverPage(offset, limit, readWindow) : readWindow(offset, limit);
    const posts = loadFeedPostsByOrderedIds(rows.map(row => row.id));

    return options.hydrateMedia === false
      ? posts.map((post) => ({ ...post, mediaItems: [] }))
      : this.hydratePostItems(
          posts,
          options.mediaPreviewLimit !== undefined ? { maxItemsPerPost: options.mediaPreviewLimit } : undefined
        );
  },

  listRandom(page: number, limit: number, seed: number, options: FeedReadOptions = {}): FeedPost[] {
    const offset = (page - 1) * limit;
    const excluded = buildNotInIntegerClause('posts.id', getExcludedFeedPostIds());
    const idRows = database.prepare(
      `
      SELECT posts.id
      FROM posts
      CROSS JOIN folders ON folders.id = posts.folder_id
      WHERE posts.is_deleted = 0 AND posts.is_trashed = 0 AND ${NORMAL_FOLDER_ROLE_SQL}${excluded.sql}
      ORDER BY ABS(((posts.id * 1103515245) + (? * 1013904223)) % 2147483647), posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(...excluded.params, seed, limit, offset) as Array<{ id: number }>;
    const posts = loadFeedPostsByOrderedIds(idRows.map((r) => r.id));

    return options.hydrateMedia === false
      ? posts.map((post) => ({ ...post, mediaItems: [] }))
      : this.hydratePostItems(
          posts,
          options.mediaPreviewLimit !== undefined ? { maxItemsPerPost: options.mediaPreviewLimit } : undefined
        );
  },

  getReelPlaybackImage(postId: number): ImageRecord | undefined {
    return database.prepare(`SELECT images.* ${REEL_FROM_SQL}
      WHERE posts.id=? AND ${VISIBLE_REEL_WHERE_SQL} AND posts.post_type='single'
        AND (SELECT COUNT(*) FROM post_items member WHERE member.post_id=posts.id)=1`).get(postId) as ImageRecord | undefined;
  },

  getVisiblePostSummary(postId: number): CanonicalWorkSummary | undefined {
    const row = database.prepare(`${BASE_POST_SELECT_SQL} WHERE posts.id=? AND ${VISIBLE_POST_WHERE_SQL}
      AND NOT EXISTS(SELECT 1 FROM archive_catalog_local_works copy JOIN work_removals removed ON removed.work_id=copy.work_id WHERE copy.post_id=posts.id)
      AND NOT EXISTS(SELECT 1 FROM work_removal_paths held JOIN work_removals removed ON removed.work_id=held.work_id WHERE held.relative_path=posts.source_path AND COALESCE(held.volume_id, 1)=COALESCE(folders.volume_id, 1))`)
      .get(postId) as Omit<FeedPost, 'mediaItems'> | undefined;
    if (!row) return undefined;
    const counts = readWorkSummaryProjections([postId]).get(postId)!;
    return {...row, ...counts, representation:'summary', isAnimated:Boolean(row.isAnimated)};
  },

  getReelPlaybackMedia(mediaId: number): (ImageRecord & {post_id:number;media_position:number}) | undefined {
    return database.prepare(`SELECT images.*,posts.id AS post_id,post_items.position AS media_position ${REEL_FROM_SQL}
      WHERE images.id=? AND ${VISIBLE_REEL_WHERE_SQL}`).get(mediaId) as (ImageRecord & {post_id:number;media_position:number}) | undefined;
  },

  // Direct gallery links retain readable secondary copies. Reels keep their
  // separate primary-copy presentation contract.
  getGalleryPlaybackMedia(mediaId: number): (ImageRecord & {post_id:number;media_position:number}) | undefined {
    return database.prepare(`SELECT images.*,posts.id AS post_id,post_items.position AS media_position ${REEL_FROM_SQL}
      WHERE images.id=? AND ${READABLE_VIDEO_WHERE_SQL}`).get(mediaId) as (ImageRecord & {post_id:number;media_position:number}) | undefined;
  },

  countVisibleVideoCandidates(): number {
    return readVisibleVideoCandidatesCount(databaseManager.connection, () =>
      Number(database.prepare(`SELECT COUNT(*) n ${REEL_FROM_SQL} WHERE ${VISIBLE_REEL_WHERE_SQL}`).get()!.n)
    );
  },

  listVisibleVideoCandidates(orientation: ReelsOrientation = 'all'): ReelCandidate[] {
    // Queue construction only needs ranking fields and sourceIdentity; full presentation
    // fields (creatorId, workDisplayTitle, isSaved, places, preview URLs) are hydrated
    // per page by listVisibleVideoCandidatesByIds().
    // Excluded posts (covers, secondary copies, removed works) and active recycled images
    // are pre-resolved once per unchanged DB version instead of running 5 correlated
    // NOT EXISTS subqueries on every video row.
    const scope = getExcludedReelScope();
    const excludedPosts = buildNotInIntegerClause('posts.id', scope.postIds);
    const excludedImages = buildNotInIntegerClause('images.id', scope.imageIds);
    const orientationClause = buildReelOrientationWhereSql(orientation);
    const rows = database
      .prepare(
        `${REEL_QUEUE_SEED_SELECT_SQL}
         WHERE images.media_type = 'video'
           AND images.is_deleted = 0
           AND images.is_trashed = 0
           AND posts.is_deleted = 0
           AND posts.is_trashed = 0
           AND ${NORMAL_FOLDER_ROLE_SQL}
           AND LOWER(images.filename) NOT IN (${COVER_FILENAME_SQL})
           ${orientationClause}${excludedPosts.sql}${excludedImages.sql}
         ORDER BY ${REEL_ORDER_SQL}`
      )
      .all(...excludedPosts.params, ...excludedImages.params) as Array<{
        id: number;
        postId: number;
        folderSlug: string;
        width: number;
        height: number;
        durationMs: number | null;
        sortTimestamp: number;
        takenAt: number | null;
        likedAt: string | null;
        reelSourcePath: string;
        reelFingerprint: string;
        fileSize: number;
        reelMtimeMs: number;
      }>;
    return rows.map((row) => {
      const version = getReelOriginalVersion({
        id: row.id,
        relative_path: row.reelSourcePath,
        checksum_or_fingerprint: row.reelFingerprint,
        file_size: row.fileSize,
        mtime_ms: row.reelMtimeMs
      });
      return {
        id: row.id,
        mediaId: row.id,
        postId: row.postId,
        mediaPosition: 1,
        creatorId: null,
        folderId: 0,
        folderSlug: row.folderSlug,
        folderName: '',
        folderPath: '',
        filename: '',
        caption: null,
        postType: 'single',
        sourcePath: '',
        workDisplayTitle: null,
        width: row.width,
        height: row.height,
        mediaType: 'video',
        durationMs: row.durationMs,
        isAnimated: false,
        mimeType: '',
        fileSize: row.fileSize,
        thumbnailUrl: '',
        previewUrl: '',
        sortTimestamp: row.sortTimestamp,
        takenAt: row.takenAt,
        itemCount: 1,
        isSaved: false,
        place: null,
        likedAt: row.likedAt,
        sourceIdentity: `${row.postId}:${version}`,
        scopedPreviewUrl: '',
        originalDownloadUrl: '',
        mediaItems: []
      } as unknown as ReelCandidate;
    });
  },

  listVisibleVideoCandidatesByIds(mediaIds: number[], orientation: ReelsOrientation = 'all'): ReelCandidate[] {
    if(!mediaIds.length)return [];
    const unique=[...new Set(mediaIds)];
    const orientationClause=buildReelOrientationWhereSql(orientation);
    const rows=mapReelCandidates(database.prepare(`${REEL_SELECT_SQL} WHERE images.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) AND ${VISIBLE_REEL_WHERE_SQL}${orientationClause}`).all(JSON.stringify(unique)),true);
    const byId=new Map(rows.map(row=>[row.mediaId,row]));
    return unique.flatMap(id=>byId.has(id)?[byId.get(id)!]:[]);
  },

  hydrateSearchPostsByIds(
    pageIds: readonly number[],
    options: FeedReadOptions = {}
  ): SearchFeedPost[] {
    if (pageIds.length === 0) {
      return [];
    }
    const hasMediaTrashEntries = tableExists(databaseManager.connection, 'media_trash_entries');
    const activeMediaTrashClause = hasMediaTrashEntries
      ? 'AND NOT EXISTS (SELECT 1 FROM media_trash_entries AS m WHERE m.image_id = img.id AND m.active = 1)'
      : '';
    const rows = database.prepare(
      `
      WITH page_ids AS MATERIALIZED (
        SELECT CAST(value AS INTEGER) AS post_id
        FROM json_each(?)
      ),
      member_counts AS (
        SELECT
          pi.post_id AS postId,
          COUNT(*) AS mediaCount,
          SUM(CASE WHEN img.media_type = 'image' THEN 1 ELSE 0 END) AS imageCount,
          SUM(CASE WHEN img.media_type = 'video' THEN 1 ELSE 0 END) AS videoCount
        FROM page_ids
        CROSS JOIN post_items AS pi ON pi.post_id = page_ids.post_id
        CROSS JOIN images AS img ON img.id = pi.image_id
        WHERE img.is_deleted = 0
          AND img.is_trashed = 0
          ${activeMediaTrashClause}
        GROUP BY pi.post_id
      )
      SELECT
        posts.id,
        posts.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        posts.caption AS caption,
        posts.post_type AS postType,
        posts.content_rating AS contentRating,
        posts.source_path AS sourcePath,
        ${WORK_DISPLAY_TITLE_SQL} AS workDisplayTitle,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        printf('%lld:%lld', images.file_size, round(images.mtime_ms)) AS derivativeSourceVersion,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        posts.sort_timestamp AS sortTimestamp,
        posts.taken_at AS takenAt,
        COALESCE(member_counts.mediaCount, 0) AS itemCount,
        COALESCE(member_counts.mediaCount, 0) AS mediaCount,
        COALESCE(member_counts.imageCount, 0) AS imageCount,
        COALESCE(member_counts.videoCount, 0) AS videoCount,
        ${POST_SAVED_SELECT_SQL},
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM page_ids
      CROSS JOIN posts ON posts.id = page_ids.post_id
      INNER JOIN folders ON folders.id = posts.folder_id
      JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
      JOIN images ON images.id = post_items.image_id
      LEFT JOIN member_counts ON member_counts.postId = posts.id
      LEFT JOIN places ON places.id = posts.place_id
      `
    ).all(JSON.stringify(pageIds)) as unknown as SearchFeedPost[];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ordered: SearchFeedPost[] = [];
    for (const id of pageIds) {
      const row = byId.get(id);
      if (!row) continue;
      const mediaCount = Number(row.mediaCount ?? row.itemCount ?? 0);
      const imageCount = Number(row.imageCount ?? 0);
      const videoCount = Number(row.videoCount ?? 0);
      row.itemCount = mediaCount;
      row.mediaCount = mediaCount;
      row.imageCount = imageCount;
      row.videoCount = videoCount;
      row.hasVideo = videoCount > 0;
      row.isAnimated = Boolean(row.isAnimated);
      ordered.push(row);
    }
    return (
      options.hydrateMedia === false
        ? ordered.map((post) => ({
            ...post,
            mediaItems: [],
            postType: post.itemCount > 1 ? 'carousel' : (post.postType || 'single')
          }))
        : this.hydratePostItems(
            ordered,
            options.mediaPreviewLimit !== undefined ? { maxItemsPerPost: options.mediaPreviewLimit } : undefined
          )
    ) as SearchFeedPost[];
  },

  searchVisiblePosts(
    query: string,
    page: number,
    limit: number,
    options: FeedReadOptions & { restrictToPostIds?: ReadonlySet<number>; reuseRanking?: boolean } = {}
  ): { total: number; items: SearchFeedPost[] } {
    const db = databaseManager.connection;
    const allowed = options.restrictToPostIds;
    const rank = () => searchVisiblePostMatches(query, {
      database: db,
      visiblePostWhereSql: VISIBLE_POST_WHERE_SQL,
      restrictToPostIds: allowed
    });
    // Always rerank an explicit first page. Snapshot the filter set rather than trusting a mutable reference.
    const matches = options.reuseRanking
      ? lastSearchRanking.get(
          db,
          () => ({ query, allowed: allowed && new Set(allowed), matches: rank() }),
          saved => page > 1 && query === saved.query && sameSearchScope(saved.allowed, allowed)
        ).matches
      : rank();
    const total = matches.length;
    if (total === 0) {
      return { total: 0, items: [] };
    }
    const offset = (page - 1) * limit;
    const pageMatches = matches.slice(offset, offset + limit);
    if (pageMatches.length === 0) {
      return { total, items: [] };
    }
    const pageIds = pageMatches.map((match) => match.postId);
    const hydrated = this.hydrateSearchPostsByIds(pageIds, options);
    const matchedMembersByPostId = resolveSearchMatchedMembers(
      databaseManager.connection,
      query,
      pageMatches,
      hydrated
    );
    if (matchedMembersByPostId.size > 0) {
      for (const post of hydrated) {
        const hit = matchedMembersByPostId.get(post.id);
        if (hit) {
          post.matchedMediaId = hit.matchedMediaId;
          post.matchedMediaIndex = hit.matchedMediaIndex;
        }
      }
    }
    return {
      total,
      items: hydrated
    };
  },

  listVisibleSearch(query: string, page: number, limit: number): SearchFeedPost[] {
    return this.searchVisiblePosts(query, page, limit).items;
  },

  countVisibleSearch(query: string): number {
    return searchVisiblePostMatches(query, {
      database: databaseManager.connection,
      visiblePostWhereSql: VISIBLE_POST_WHERE_SQL
    }).length;
  },

  getMinVisibleEffectiveTime(): number | null {
    return readMinVisiblePostEffectiveTime(databaseManager.connection, () => {
      const row = database.prepare(
        `SELECT ${EFFECTIVE_FEED_TIME_SQL} AS minTs
         FROM posts
         WHERE is_deleted = 0 AND is_trashed = 0
         ORDER BY ${EFFECTIVE_FEED_TIME_SQL} ASC
         LIMIT 1`
      ).get() as { minTs: number | null } | undefined;
      return row?.minTs ?? null;
    });
  },

  countByMonthDayKeys(monthDayKeys: string[], maxYearExclusive: number): number {
    if (monthDayKeys.length === 0) {
      return 0;
    }

    const minTs = this.getMinVisibleEffectiveTime();
    if (minTs === null) {
      return 0;
    }
    const ranges = buildLocalMonthDayRanges(monthDayKeys, minTs, maxYearExclusive);
    if (ranges !== null) {
      if (ranges.length === 0) return 0;
      return Number(
        (
          database.prepare(
            `
            WITH ranges AS (
              SELECT
                CAST(json_extract(value, '$.s') AS INTEGER) AS start_ms,
                CAST(json_extract(value, '$.e') AS INTEGER) AS end_ms
              FROM json_each(?)
            )
            SELECT COUNT(*) AS count
            FROM ranges
            CROSS JOIN posts
            WHERE ${VISIBLE_POST_WHERE_UNSCOPED_SQL}
              AND ${EFFECTIVE_FEED_TIME_SQL} >= ranges.start_ms
              AND ${EFFECTIVE_FEED_TIME_SQL} < ranges.end_ms
            `
          ).get(JSON.stringify(ranges)) as { count: number }
        ).count
      );
    }

    const placeholders = monthDayKeys.map(() => '?').join(', ');
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM posts
            WHERE ${VISIBLE_POST_WHERE_UNSCOPED_SQL}
              AND strftime('%m-%d', ${EFFECTIVE_FEED_TIME_SQL} / 1000, 'unixepoch', 'localtime') IN (${placeholders})
              AND CAST(strftime('%Y', ${EFFECTIVE_FEED_TIME_SQL} / 1000, 'unixepoch', 'localtime') AS INTEGER) < ?
            `
          )
          .get(...monthDayKeys, maxYearExclusive) as { count: number }
      ).count
    );
  },

  listByMonthDayKeys(monthDayKeys: string[], maxYearExclusive: number, page: number, limit: number, options: FeedReadOptions = {}): FeedPost[] {
    if (monthDayKeys.length === 0) {
      return [];
    }

    const offset = (page - 1) * limit;
    const minTs = this.getMinVisibleEffectiveTime();
    if (minTs === null) {
      return [];
    }
    const ranges = buildLocalMonthDayRanges(monthDayKeys, minTs, maxYearExclusive);
    let posts: FeedPost[];
    if (ranges !== null) {
      if (ranges.length === 0) return [];
      const idRows = database.prepare(
        `
        WITH ranges AS (
          SELECT
            CAST(json_extract(value, '$.s') AS INTEGER) AS start_ms,
            CAST(json_extract(value, '$.e') AS INTEGER) AS end_ms
          FROM json_each(?)
        )
        SELECT posts.id
        FROM ranges
        CROSS JOIN posts
        CROSS JOIN folders ON folders.id = posts.folder_id
        WHERE ${VISIBLE_POST_WHERE_SQL}
          AND ${EFFECTIVE_FEED_TIME_SQL} >= ranges.start_ms
          AND ${EFFECTIVE_FEED_TIME_SQL} < ranges.end_ms
        ORDER BY ${EFFECTIVE_FEED_TIME_SQL} DESC, posts.sort_timestamp DESC, posts.id DESC
        LIMIT ? OFFSET ?
        `
      ).all(JSON.stringify(ranges), limit, offset) as Array<{ id: number }>;
      posts = loadFeedPostsByOrderedIds(idRows.map((r) => r.id));
    } else {
      const placeholders = monthDayKeys.map(() => '?').join(', ');
      const idRows = database.prepare(
        `
        SELECT posts.id
        FROM posts
        CROSS JOIN folders ON folders.id = posts.folder_id
        WHERE ${VISIBLE_POST_WHERE_SQL}
          AND strftime('%m-%d', ${EFFECTIVE_FEED_TIME_SQL} / 1000, 'unixepoch', 'localtime') IN (${placeholders})
          AND CAST(strftime('%Y', ${EFFECTIVE_FEED_TIME_SQL} / 1000, 'unixepoch', 'localtime') AS INTEGER) < ?
        ORDER BY ${EFFECTIVE_FEED_TIME_SQL} DESC, posts.sort_timestamp DESC, posts.id DESC
        LIMIT ? OFFSET ?
        `
      ).all(...monthDayKeys, maxYearExclusive, limit, offset) as Array<{ id: number }>;
      posts = loadFeedPostsByOrderedIds(idRows.map((r) => r.id));
    }

    return options.hydrateMedia === false
      ? posts.map((post) => ({ ...post, mediaItems: [] }))
      : this.hydratePostItems(
          posts,
          options.mediaPreviewLimit !== undefined ? { maxItemsPerPost: options.mediaPreviewLimit } : undefined
        );
  },

  countByEffectiveTimeRange(startTimestamp: number, endTimestamp: number): number {
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM posts
            WHERE ${VISIBLE_POST_WHERE_UNSCOPED_SQL}
              AND ${EFFECTIVE_FEED_TIME_SQL} BETWEEN ? AND ?
            `
          )
          .get(startTimestamp, endTimestamp) as { count: number }
      ).count
    );
  },

  listByEffectiveTimeRange(startTimestamp: number, endTimestamp: number, page: number, limit: number, options: FeedReadOptions = {}): FeedPost[] {
    const offset = (page - 1) * limit;
    const idRows = database.prepare(
      `
      SELECT posts.id
      FROM posts
      CROSS JOIN folders ON folders.id = posts.folder_id
      WHERE ${VISIBLE_POST_WHERE_SQL}
        AND ${EFFECTIVE_FEED_TIME_SQL} BETWEEN ? AND ?
      ORDER BY ${EFFECTIVE_FEED_TIME_SQL} DESC, posts.sort_timestamp DESC, posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(startTimestamp, endTimestamp, limit, offset) as Array<{ id: number }>;
    const posts = loadFeedPostsByOrderedIds(idRows.map((r) => r.id));

    return options.hydrateMedia === false
      ? posts.map((post) => ({ ...post, mediaItems: [] }))
      : this.hydratePostItems(
          posts,
          options.mediaPreviewLimit !== undefined ? { maxItemsPerPost: options.mediaPreviewLimit } : undefined
        );
  },

  listPlacePosts(placeId: number, page: number, limit: number): FeedPost[] {
    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      ${BASE_POST_SELECT_SQL}
      WHERE posts.place_id = ? AND ${VISIBLE_POST_WHERE_SQL}
      ORDER BY posts.sort_timestamp DESC, posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(placeId, limit, offset) as unknown as FeedPost[];

    return this.hydratePostItems(posts, { maxItemsPerPost: 1, includeExif: false });
  },

  listTrashed(page: number, limit: number): TrashPost[] {
    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      SELECT
        posts.id,
        posts.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        posts.caption AS caption,
        posts.post_type AS postType,
        posts.source_path AS sourcePath,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        printf('%lld:%lld', images.file_size, round(images.mtime_ms)) AS derivativeSourceVersion,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        posts.sort_timestamp AS sortTimestamp,
        posts.taken_at AS takenAt,
        ${POST_SAVED_SELECT_SQL},
        posts.trashed_at AS trashedAt,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM posts
      INNER JOIN folders ON folders.id = posts.folder_id
      JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
      JOIN images ON images.id = post_items.image_id
      LEFT JOIN places ON places.id = posts.place_id
      WHERE posts.is_deleted = 0 AND posts.is_trashed = 1
        AND ${LEGACY_TRASH_SCOPE_SQL}
      ORDER BY posts.trashed_at DESC, posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(limit, offset) as unknown as TrashPost[];

    return this.hydratePostItems(posts, { maxItemsPerPost: 1, includeExif: false }) as TrashPost[];
  },

  countTrashed(): number {
    return Number(
      (database.prepare(`SELECT COUNT(*) AS count FROM posts WHERE is_deleted = 0 AND is_trashed = 1 AND ${LEGACY_TRASH_SCOPE_SQL}`).get() as { count: number }).count
    );
  },

  getPostDetail(
    id: number,
    folderImageOrder: FolderImageOrder = 'newest'
  ): PostDetail | undefined {
    const resolvedId = id;
    const nextComparisonSql = folderImageOrder === 'oldest'
      ? '(sort_timestamp > ? OR (sort_timestamp = ? AND id > ?))'
      : '(sort_timestamp < ? OR (sort_timestamp = ? AND id < ?))';
    const previousComparisonSql = folderImageOrder === 'oldest'
      ? '(sort_timestamp < ? OR (sort_timestamp = ? AND id < ?))'
      : '(sort_timestamp > ? OR (sort_timestamp = ? AND id > ?))';
    const nextOrderSql = getUnscopedFolderPostOrderSql(folderImageOrder);
    const previousOrderSql = getUnscopedFolderPostOrderSql(folderImageOrder === 'oldest' ? 'newest' : 'oldest');

    const detailRow = database.prepare(
      `
      SELECT
        posts.id,
        posts.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        folders.avatar_image_id AS folderAvatarImageId,
        images.filename,
        posts.caption AS caption,
        posts.post_type AS postType,
        posts.source_path AS sourcePath,
        ${WORK_DISPLAY_TITLE_SQL} AS workDisplayTitle,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        images.relative_path AS relativePath,
        images.mime_type AS mimeType,
        images.file_size AS fileSize,
        printf('%lld:%lld', images.file_size, round(images.mtime_ms)) AS derivativeSourceVersion,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        images.exif_json AS exifJson,
        '' AS originalUrl,
        posts.sort_timestamp AS sortTimestamp,
        posts.taken_at AS takenAt,
        ${POST_SAVED_SELECT_SQL},
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM posts
      INNER JOIN folders ON folders.id = posts.folder_id
      JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
      JOIN images ON images.id = post_items.image_id
      LEFT JOIN places ON places.id = posts.place_id
      WHERE posts.id = ? AND posts.is_deleted = 0 AND posts.is_trashed = 0 AND ${NORMAL_FOLDER_ROLE_SQL}
      `
    ).get(resolvedId) as (Omit<PostDetail, 'nextPostId' | 'previousPostId' | 'nextImageId' | 'previousImageId' | 'exif' | 'mediaItems' | 'itemCount'> & { originalUrl: string; exifJson: string | null }) | undefined;

    if (!detailRow) {
      return undefined;
    }

    const hydratedPosts = this.hydratePostItems([detailRow as unknown as FeedPost]);
    const hydratedPost = hydratedPosts[0];

    const next = database.prepare(
      `
      SELECT id
      FROM posts
      WHERE folder_id = ? AND ${VISIBLE_POST_WHERE_UNSCOPED_SQL}
        AND ${nextComparisonSql}
      ORDER BY ${nextOrderSql}
      LIMIT 1
      `
    ).get(hydratedPost.folderId, hydratedPost.sortTimestamp, hydratedPost.sortTimestamp, hydratedPost.id) as { id: number } | undefined;

    const previous = database.prepare(
      `
      SELECT id
      FROM posts
      WHERE folder_id = ? AND ${VISIBLE_POST_WHERE_UNSCOPED_SQL}
        AND ${previousComparisonSql}
      ORDER BY ${previousOrderSql}
      LIMIT 1
      `
    ).get(hydratedPost.folderId, hydratedPost.sortTimestamp, hydratedPost.sortTimestamp, hydratedPost.id) as { id: number } | undefined;

    const nextPostId = next?.id ?? null;
    const previousPostId = previous?.id ?? null;

    return {
      ...hydratedPost,
      folderAvatarImageId: detailRow.folderAvatarImageId,
      relativePath: detailRow.relativePath,
      mimeType: detailRow.mimeType,
      fileSize: detailRow.fileSize,
      exif: parseJsonSafe(detailRow.exifJson),
      originalUrl: detailRow.originalUrl,
      playbackStrategy: detailRow.playbackStrategy,
      nextPostId,
      previousPostId,
      nextImageId: nextPostId,
      previousImageId: previousPostId
    } as PostDetail;
  },

  getPostCoverDetails(ids: number[]): Map<number, PostDetail> {
    const uniqueIds = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
    const result = new Map<number, PostDetail>();
    if (uniqueIds.length === 0) {
      return result;
    }

    type RawCoverDetailRow = Omit<
      PostDetail,
      'nextPostId' | 'previousPostId' | 'nextImageId' | 'previousImageId' | 'exif' | 'mediaItems' | 'itemCount'
    > & { originalUrl: string };
    const detailRows: RawCoverDetailRow[] = [];
    const CHUNK_SIZE = 500;
    for (let offset = 0; offset < uniqueIds.length; offset += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(offset, offset + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const chunkRows = database
        .prepare(
          `
          SELECT
            posts.id,
            posts.folder_id AS folderId,
            folders.slug AS folderSlug,
            folders.name AS folderName,
            folders.folder_path AS folderPath,
            folders.avatar_image_id AS folderAvatarImageId,
            images.filename,
            posts.caption AS caption,
            posts.post_type AS postType,
            posts.source_path AS sourcePath,
            ${WORK_DISPLAY_TITLE_SQL} AS workDisplayTitle,
            images.width,
            images.height,
            images.media_type AS mediaType,
            images.duration_ms AS durationMs,
            images.is_animated AS isAnimated,
            images.relative_path AS relativePath,
            images.mime_type AS mimeType,
            images.file_size AS fileSize,
            printf('%lld:%lld', images.file_size, round(images.mtime_ms)) AS derivativeSourceVersion,
            images.thumbnail_path AS thumbnailUrl,
            images.preview_path AS previewUrl,
            images.playback_strategy AS playbackStrategy,
            '' AS originalUrl,
            posts.sort_timestamp AS sortTimestamp,
            posts.taken_at AS takenAt,
            ${POST_SAVED_SELECT_SQL},
            places.id AS placeId,
            places.slug AS placeSlug,
            places.display_name AS placeName,
            places.kind AS placeKind,
            places.is_approximate AS placeIsApproximate
          FROM posts
          INNER JOIN folders ON folders.id = posts.folder_id
          JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
          JOIN images ON images.id = post_items.image_id
          LEFT JOIN places ON places.id = posts.place_id
          WHERE posts.id IN (${placeholders}) AND posts.is_deleted = 0 AND posts.is_trashed = 0 AND ${NORMAL_FOLDER_ROLE_SQL}
          `
        )
        .all(...chunk) as unknown as RawCoverDetailRow[];
      detailRows.push(...chunkRows);
    }

    if (detailRows.length === 0) {
      return result;
    }

    const hydratedPosts = this.hydratePostItems(detailRows as unknown as FeedPost[], {
      maxItemsPerPost: 1,
      includeExif: false
    });
    for (let index = 0; index < hydratedPosts.length; index += 1) {
      const hydratedPost = hydratedPosts[index]!;
      const detailRow = detailRows[index]!;
      result.set(hydratedPost.id, {
        ...hydratedPost,
        folderAvatarImageId: detailRow.folderAvatarImageId,
        relativePath: detailRow.relativePath,
        mimeType: detailRow.mimeType,
        fileSize: detailRow.fileSize,
        exif: null,
        originalUrl: detailRow.originalUrl,
        playbackStrategy: detailRow.playbackStrategy,
        nextPostId: null,
        previousPostId: null,
        nextImageId: null,
        previousImageId: null
      } as PostDetail);
    }

    return result;
  },

  updateCaption(id: number, caption: string | null): PostDetail | undefined {
    const resolvedId = id;
    this.setCaption(resolvedId, caption);
    return this.getPostDetail(resolvedId);
  },

  updateContentRating(id: number, contentRating: 'R15' | 'R18'): PostRecord | undefined {
    const result = database
      .prepare('UPDATE posts SET content_rating = ?, updated_at = ? WHERE id = ?')
      .run(contentRating, nowIso(), id);
    return Number(result.changes ?? 0) > 0 ? this.findById(id) : undefined;
  },

  softDeletePost(id: number): void {
    const deletedAt = nowIso();
    database.prepare('UPDATE posts SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE id = ?').run(deletedAt, deletedAt, id);
    invalidateGalleryStatisticsCache();
  },

  softDeleteMissingByFolder(folderId: number, activeSourcePaths: string[], postType?: PostType): number {
    const rows = postType
      ? (database.prepare('SELECT source_path FROM posts WHERE folder_id = ? AND post_type = ? AND is_deleted = 0').all(folderId, postType) as Array<{ source_path: string }>)
      : (database.prepare('SELECT source_path FROM posts WHERE folder_id = ? AND is_deleted = 0').all(folderId) as Array<{ source_path: string }>);
    const active = new Set(activeSourcePaths);
    let removedCount = 0;

    for (const row of rows) {
      if (!active.has(row.source_path)) {
        this.softDeletePostBySourcePath(row.source_path);
        removedCount += 1;
      }
    }

    return removedCount;
  },

  softDeleteMissingReservedCarousels(folderId: number, carouselsRootPath: string, activeSourcePaths: string[]): number {
    const normalizedPrefix = `${normalizePath(carouselsRootPath)}/`;
    const rows = database
      .prepare('SELECT source_path FROM posts WHERE folder_id = ? AND is_deleted = 0 AND source_path LIKE ?')
      .all(folderId, `${normalizedPrefix}%`) as Array<{ source_path: string }>;
    const active = new Set(activeSourcePaths.map((sourcePath) => normalizePath(sourcePath)));
    let removedCount = 0;

    for (const row of rows) {
      if (!active.has(normalizePath(row.source_path))) {
        this.softDeletePostBySourcePath(row.source_path);
        removedCount += 1;
      }
    }

    return removedCount;
  },

  softDeleteReservedCarouselsForLegacyMode(volumeId?: number): number {
    const deletedAt = nowIso();
    const useVolumeFilter = volumeId !== undefined && tableHasColumn(database, 'folders', 'volume_id');
    const result = useVolumeFilter
      ? database.prepare(`
          UPDATE posts
          SET is_deleted = 1,
              deleted_at = COALESCE(deleted_at, ?),
              updated_at = ?
          WHERE is_deleted = 0
            AND EXISTS (
              SELECT 1
              FROM folders
              WHERE folders.id = posts.folder_id
                AND folders.volume_id = ?
                AND LOWER(posts.source_path) LIKE LOWER(folders.folder_path || '/carousels/%')
            )
        `).run(deletedAt, deletedAt, volumeId)
      : database.prepare(`
          UPDATE posts
          SET is_deleted = 1,
              deleted_at = COALESCE(deleted_at, ?),
              updated_at = ?
          WHERE is_deleted = 0
            AND EXISTS (
              SELECT 1
              FROM folders
              WHERE folders.id = posts.folder_id
                AND LOWER(posts.source_path) LIKE LOWER(folders.folder_path || '/carousels/%')
            )
        `).run(deletedAt, deletedAt);

    if (Number(result.changes ?? 0) > 0) {
      invalidateGalleryStatisticsCache();
    }
    return Number(result.changes ?? 0);
  },

  softDeletePostBySourcePath(sourcePath: string): void {
    const deletedAt = nowIso();
    database.prepare('UPDATE posts SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE source_path = ?').run(deletedAt, deletedAt, sourcePath);
    invalidateGalleryStatisticsCache();
  },

  restorePost(id: number): void {
    database.prepare('UPDATE posts SET is_deleted = 0, deleted_at = NULL, updated_at = ? WHERE id = ?').run(nowIso(), id);
    invalidateGalleryStatisticsCache();
  },

  trashPost(id: number, trashedAt = nowIso(), expected?: LegacyPostTarget): boolean {
    const db = databaseManager.connection;
    return runInWriteTransaction(db, 'trash_post', () => {
      if (!expected && !this.findById(id)) return false;
      assertLegacyPostUnowned(db, requireCurrentTarget(db, id, expected));
      const now = nowIso();
      const result = db.prepare(`UPDATE posts SET is_trashed = 1, trashed_at = ?, updated_at = ?
        WHERE id = ? AND is_deleted = 0 AND is_trashed = 0`).run(trashedAt, now, id);
      if (!result.changes) return false;
      db.prepare(`UPDATE images SET is_trashed = 1, trashed_at = ?, updated_at = ?
        WHERE id IN (SELECT image_id FROM post_items WHERE post_id = ?)`).run(trashedAt, now, id);
      invalidateGalleryStatisticsCache();
      return true;
    });
  },

  restoreTrashedPost(id: number): boolean {
    const resolvedId = id;
    const now = nowIso();
    const result = database
      .prepare(
        `
        UPDATE posts
        SET is_trashed = 0, trashed_at = NULL, updated_at = ?
        WHERE id = ? AND is_deleted = 0 AND is_trashed = 1
        `
      )
      .run(now, resolvedId);

    if (Number(result.changes ?? 0) > 0) {
      database.prepare(
        `
        UPDATE images
        SET is_trashed = 0, trashed_at = NULL, updated_at = ?
        WHERE id IN (SELECT image_id FROM post_items WHERE post_id = ?)
        `
      ).run(now, resolvedId);
      invalidateGalleryStatisticsCache();
      return true;
    }
    return false;
  },

  deletePost(id: number): { id: number; folderSlug: string } | undefined {
    const db = databaseManager.connection;
    return runInWriteTransaction(db, 'delete_legacy_post', () => {
      const post = this.findById(id);
      if (!post) return undefined;
      assertLegacyPostUnowned(db, requireCurrentTarget(db, id));
      const folder = folderRepository.getById(post.folder_id);
      database.prepare('DELETE FROM posts WHERE id = ?').run(post.id);
      invalidateGalleryStatisticsCache();
      return { id: post.id, folderSlug: folder?.slug ?? '' };
    });
  },

  countAll(): number {
    return Number((database.prepare('SELECT COUNT(*) AS count FROM posts').get() as { count: number }).count);
  },

  countCarousels(): number {
    return Number((database.prepare("SELECT COUNT(*) AS count FROM posts WHERE post_type = 'carousel' AND is_deleted = 0 AND is_trashed = 0").get() as { count: number }).count);
  }
};

export const creatorRatingRepository = {
  listByFolder(folderId: number): CreatorRatingSourceRecord[] {
    return database.prepare(
      `SELECT * FROM creator_rating_sources
       WHERE folder_id = ?
       ORDER BY is_manual DESC, source ASC, source_display_name ASC`
    ).all(folderId) as unknown as CreatorRatingSourceRecord[];
  },

  listCreators(): CosGalleryCreatorRecord[] {
    return database.prepare(
      `
      WITH ranked_photos AS (
        SELECT
          posts.folder_id,
          images.id AS cover_image_id,
          images.thumbnail_path AS cover_thumbnail_path,
          images.width AS cover_width,
          images.height AS cover_height,
          ROW_NUMBER() OVER (
            PARTITION BY posts.folder_id
            ORDER BY posts.sort_timestamp DESC, posts.id DESC, post_items.position ASC
          ) AS photo_rank
        FROM posts
        JOIN post_items ON post_items.post_id = posts.id
        JOIN images ON images.id = post_items.image_id
        WHERE posts.is_deleted = 0
          AND posts.is_trashed = 0
          AND ${DEFAULT_WORK_COPY_SQL}
          AND images.is_deleted = 0
          AND images.is_trashed = 0
          AND images.media_type = 'image'
      ),
      creator_works AS (
        SELECT
          folder_id,
          COUNT(*) AS work_count,
          MAX(sort_timestamp) AS latest_work_at
        FROM posts
        WHERE is_deleted = 0 AND is_trashed = 0 AND ${DEFAULT_WORK_COPY_SQL}
        GROUP BY folder_id
      )
      SELECT
        folders.id,
        folders.slug,
        folders.name,
        folders.folder_path AS folderPath,
        creator_works.work_count AS workCount,
        creator_works.latest_work_at AS latestWorkAt,
        creators.id AS canonicalCreatorId,
        creators.canonical_name AS canonicalName,
        CASE WHEN creators.id IS NULL THEN 'unlinked' WHEN creators.is_active=1 THEN 'active' ELSE 'inactive' END AS rosterStatus,
        CASE WHEN creators.id IS NULL THEN 'unlinked' ELSE 'linked' END AS linkStatus,
        creators.effective_rating AS contentRating,
        (SELECT COUNT(*) FROM archive_catalog_creator_sources sources WHERE sources.creator_id=creators.id) AS ratingSourceCount,
        0 AS ratingConflict,
        ranked_photos.cover_image_id AS coverImageId,
        ranked_photos.cover_thumbnail_path AS coverThumbnailPath,
        ranked_photos.cover_width AS coverWidth,
        ranked_photos.cover_height AS coverHeight
      FROM folders
      JOIN creator_works ON creator_works.folder_id = folders.id
      LEFT JOIN archive_catalog_local_creator_folders local ON local.gallery_folder_id=folders.id AND local.is_active=1 AND local.match_status='matched'
      LEFT JOIN archive_catalog_creators creators ON creators.id=local.creator_id
      LEFT JOIN ranked_photos
        ON ranked_photos.folder_id = folders.id AND ranked_photos.photo_rank = 1
      WHERE folders.role = 'normal'
      ORDER BY creator_works.latest_work_at DESC, folders.name COLLATE NOCASE ASC
      `
    ).all() as unknown as CosGalleryCreatorRecord[];
  }
};

export const canonicalCreatorGalleryRepository = {
  listPrimaryCopies(creatorId: number) {
    const legacySupport = canUseLegacyWorkVisibilitySql(database);
    const legacyPostSubquerySql = buildUniqueLegacyPostIdSubquerySql('copy', 'local_folder', 'work', {
      includeVolumeCheck: legacySupport.hasVolumeId
    });
    return database.prepare(`SELECT work.id AS workId, work.display_title AS title,
      COALESCE(copy.post_id, posts.id) AS postId, copy.absolute_path AS absolutePath,
      CASE WHEN copy.is_active=1 AND local_folder.is_active=1 AND posts.id IS NOT NULL AND posts.is_deleted=0 AND posts.is_trashed=0
        THEN 1 ELSE 0 END AS indexedAvailable
      FROM archive_catalog_works work
      LEFT JOIN archive_catalog_local_works copy ON copy.id=work.primary_local_work_id AND copy.work_id=work.id
      LEFT JOIN archive_catalog_local_creator_folders local_folder ON local_folder.id=copy.local_creator_folder_id
      LEFT JOIN posts ON posts.id=COALESCE(copy.post_id, (${legacyPostSubquerySql}))
      WHERE work.creator_id=? AND work.primary_local_work_id IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM work_removals removed WHERE removed.work_id=work.id)
      ORDER BY work.id`).all(creatorId) as unknown as Array<{
        workId: number; title: string; postId: number | null; absolutePath: string | null; indexedAvailable: number;
      }>;
  },
  listUniqueFolderCreators(): Array<{ folderId: number; creatorId: number; canonicalName: string }> {
    return database.prepare(`SELECT local.gallery_folder_id AS folderId, MIN(local.creator_id) AS creatorId,
      MIN(creators.canonical_name) AS canonicalName
      FROM archive_catalog_local_creator_folders local
      JOIN archive_catalog_creators creators ON creators.id=local.creator_id
      JOIN folders ON folders.id=local.gallery_folder_id AND folders.role='normal'
      WHERE local.is_active=1 AND local.match_status='matched'
      GROUP BY local.gallery_folder_id HAVING COUNT(DISTINCT local.creator_id)=1`).all() as unknown as Array<{
        folderId: number; creatorId: number; canonicalName: string;
      }>;
  },

  listUniqueFolderCreatorIds(): Array<{ folderId: number; creatorId: number }> {
    return this.listUniqueFolderCreators().map(({ folderId, creatorId }) => ({ folderId, creatorId }));
  },

  getVisibleMediaSummary(creatorId: number) {
    // SQLite otherwise prefers the global media visibility index on real libraries.
    // Keep the bounded Post scope as the driver, then visit only its members by PK.
    return database.prepare(`SELECT
      COUNT(DISTINCT CASE WHEN media.media_type='image' THEN media.id END) AS imageCount,
      COUNT(DISTINCT CASE WHEN media.media_type='video' THEN media.id END) AS videoCount,
      MAX(media.mtime_ms) AS latestImageMtimeMs
      FROM posts JOIN folders ON folders.id=posts.folder_id
      CROSS JOIN post_items ON post_items.post_id=posts.id
      CROSS JOIN images media ON media.id=post_items.image_id
      WHERE posts.folder_id IN (${CANONICAL_CREATOR_FOLDER_IDS_SQL}) AND ${VISIBLE_POST_WHERE_SQL}
        AND media.is_deleted=0 AND media.is_trashed=0`).get(creatorId) as {
          imageCount: number; videoCount: number; latestImageMtimeMs: number | null;
        };
  },

  getUniqueCreatorForFolder(folderId: number): { creatorId: number; canonicalName: string } | null {
    const row = database.prepare(`SELECT MIN(local.creator_id) AS creatorId, MIN(creators.canonical_name) AS canonicalName
      FROM archive_catalog_local_creator_folders local
      JOIN archive_catalog_creators creators ON creators.id=local.creator_id
      JOIN folders ON folders.id=local.gallery_folder_id AND folders.role='normal'
      WHERE local.gallery_folder_id=? AND local.is_active=1 AND local.match_status='matched'
      HAVING COUNT(DISTINCT local.creator_id)=1`).get(folderId) as { creatorId: number; canonicalName: string } | undefined;
    return row ? { creatorId: row.creatorId, canonicalName: row.canonicalName } : null;
  },

  getUniqueCreatorIdForFolder(folderId: number): number | null {
    return this.getUniqueCreatorForFolder(folderId)?.creatorId ?? null;
  },

  listFolderCandidates(creatorId?: number): CosGalleryFolderCandidateRecord[] {
    const queryCandidates = (): CosGalleryFolderCandidateRecord[] => {
      // Scope before aggregating Posts/media, not after projecting the full gallery.
      // Keep all owners of the selected folders in the ownership grouping below:
      // filtering that grouping to creatorId would hide ambiguous legacy ownership.
      const scoped = creatorId !== undefined;
      return database.prepare(
        `
        WITH ${scoped ? `selected_folders AS (
          SELECT DISTINCT gallery_folder_id FROM archive_catalog_local_creator_folders WHERE creator_id=?
        ),` : ''} visible_works AS (
          SELECT
            posts.id,
            posts.folder_id,
            posts.sort_timestamp
          FROM posts
          INNER JOIN folders ON folders.id = posts.folder_id
          WHERE posts.is_deleted = 0
            AND posts.is_trashed = 0
            AND ${DEFAULT_WORK_COPY_SQL}
            AND folders.role = 'normal'
            ${scoped ? 'AND posts.folder_id IN (SELECT gallery_folder_id FROM selected_folders)' : ''}
            AND NOT EXISTS (
              SELECT 1
              FROM post_items AS cover_items
              INNER JOIN images AS cover_images ON cover_images.id = cover_items.image_id
              WHERE cover_items.post_id = posts.id
                AND cover_items.position = 1
                AND cover_images.folder_id = posts.folder_id
                AND LOWER(cover_images.filename) IN (${COVER_FILENAME_SQL})
            )
        ),
        folder_totals AS (
          SELECT
            folder_id,
            COUNT(DISTINCT id) AS work_count,
            MAX(sort_timestamp) AS latest_work_at
          FROM visible_works
          GROUP BY folder_id
        ),
        candidate_base AS (
          SELECT
            folders.id AS folderId,
            folders.slug,
            folders.name AS folderName,
            folders.folder_path AS folderPath,
            folders.description,
            creators.id AS canonicalCreatorId,
            creators.canonical_name AS canonicalName,
            creators.is_active AS creatorIsActive,
            creators.effective_rating AS contentRating,
            creators.preference,
            CASE WHEN creators.id IS NULL THEN 0 ELSE (
              SELECT COUNT(*)
              FROM archive_catalog_creator_sources AS sources
              WHERE sources.creator_id = creators.id
            ) END AS ratingSourceCount,
            COALESCE(folder_totals.work_count, 0) AS workCount,
            folder_totals.latest_work_at AS latestWorkAt,
            (
              SELECT avatar.id
              FROM images AS avatar
              WHERE avatar.id = folders.avatar_image_id
                AND avatar.is_deleted = 0
                AND avatar.is_trashed = 0
              LIMIT 1
            ) AS explicitAvatarId,
            (
              SELECT cover.id
              FROM images AS cover ${scoped ? 'INDEXED BY idx_images_folder_visible_sort' : ''}
              WHERE cover.folder_id = folders.id
                AND cover.is_deleted = 0
                AND cover.is_trashed = 0
                AND LOWER(cover.filename) IN (${COVER_FILENAME_SQL})
              ORDER BY cover.id ASC
              LIMIT 1
            ) AS explicitCoverId
          FROM folders
          LEFT JOIN folder_totals ON folder_totals.folder_id = folders.id
          LEFT JOIN (
            SELECT gallery_folder_id, MIN(creator_id) AS creator_id
            FROM archive_catalog_local_creator_folders
            WHERE ${scoped ? 'gallery_folder_id IN (SELECT gallery_folder_id FROM selected_folders) AND' : ''}
              match_status='matched' AND creator_id IS NOT NULL AND (is_active=1 OR EXISTS (
              SELECT 1 FROM archive_catalog_works known_work JOIN archive_catalog_local_works known_copy
                ON known_copy.id=known_work.primary_local_work_id
              WHERE known_copy.local_creator_folder_id=archive_catalog_local_creator_folders.id
                AND NOT EXISTS (SELECT 1 FROM work_removals removed WHERE removed.work_id=known_work.id)
            ))
            GROUP BY gallery_folder_id HAVING COUNT(DISTINCT creator_id)=1
          ) AS local
            ON local.gallery_folder_id = folders.id
          LEFT JOIN archive_catalog_creators AS creators ON creators.id = local.creator_id
          WHERE folders.role = 'normal'
            ${scoped ? 'AND folders.id IN (SELECT gallery_folder_id FROM selected_folders) AND creators.id=?' : ''}
            AND (folder_totals.work_count>0 OR EXISTS (
              SELECT 1 FROM archive_catalog_works primary_work
              JOIN archive_catalog_local_works primary_copy ON primary_copy.id=primary_work.primary_local_work_id
              JOIN archive_catalog_local_creator_folders primary_folder ON primary_folder.id=primary_copy.local_creator_folder_id
              WHERE primary_folder.gallery_folder_id=folders.id
                AND NOT EXISTS (SELECT 1 FROM work_removals removed WHERE removed.work_id=primary_work.id)
            ))
        )
        SELECT
          folderId,
          slug,
          folderName,
          folderPath,
          description,
          canonicalCreatorId,
          canonicalName,
          creatorIsActive,
          contentRating,
          preference,
          ratingSourceCount,
          workCount,
          latestWorkAt,
          COALESCE(
            explicitAvatarId,
            explicitCoverId,
            (
              SELECT media.id
              FROM visible_works AS candidate_works
              ${scoped ? 'CROSS' : 'INNER'} JOIN post_items AS candidate_items ON candidate_items.post_id = candidate_works.id
              ${scoped ? 'CROSS' : 'INNER'} JOIN images AS media ON media.id = candidate_items.image_id
              WHERE candidate_works.folder_id = candidate_base.folderId
                AND media.is_deleted = 0
                AND media.is_trashed = 0
                AND media.media_type = 'image'
              ORDER BY candidate_works.sort_timestamp DESC, candidate_works.id DESC, candidate_items.position ASC
              LIMIT 1
            )
          ) AS coverImageId,
          CASE
            WHEN explicitAvatarId IS NOT NULL THEN 1
            WHEN explicitCoverId IS NOT NULL THEN 2
            ELSE 3
          END AS coverPriority
        FROM candidate_base
        ORDER BY latestWorkAt DESC, folderId ASC
        `
      ).all(...(scoped ? [creatorId, creatorId] : [])) as unknown as CosGalleryFolderCandidateRecord[];
    };
    if (creatorId === undefined) {
      return readUnscopedFolderCandidates(databaseManager.connection, queryCandidates);
    }
    return queryCandidates();
  },

  listAliases(creatorId?: number): CosGalleryCreatorAliasRecord[] {
    return database.prepare(
      `SELECT creator_id AS creatorId, alias
       FROM archive_catalog_creator_aliases
       ${creatorId === undefined ? '' : 'WHERE creator_id=?'}
       ORDER BY creator_id, alias COLLATE NOCASE`
    ).all(...(creatorId === undefined ? [] : [creatorId])) as unknown as CosGalleryCreatorAliasRecord[];
  },

  listVisibleWorks(
    creatorId: number,
    page: number,
    limit: number,
    order: FolderImageOrder = 'newest',
    mediaType?: MediaType
  ): CanonicalWorkSummary[] {
    const offset = (page - 1) * limit;
    const direction = order === 'oldest' ? 'ASC' : 'DESC';
    const mediaTypeClause = mediaType ? ' AND images.media_type = ?' : '';
    const params = mediaType
      ? [creatorId, creatorId, mediaType, limit, offset]
      : [creatorId, creatorId, limit, offset];
    // Pre-materialize this creator's confirmed sort overrides once per query (0 rows for
    // typical creators) instead of executing a 4-table correlated join for every post.
    const effectiveSortFromCteSql = `COALESCE((SELECT MIN(cs.adopted_timestamp)
      FROM creator_confirmed_sort cs
      WHERE cs.gallery_folder_id=posts.folder_id
        AND (cs.post_id=posts.id OR (cs.post_id IS NULL AND posts.source_path=cs.legacy_source_path))
        AND NOT EXISTS (
          SELECT 1 FROM archive_catalog_local_works other
          JOIN archive_catalog_local_creator_folders owner ON owner.id=other.local_creator_folder_id
          WHERE other.work_id IS NOT NULL AND other.work_id<>cs.work_id
            AND owner.gallery_folder_id=posts.folder_id
            AND (other.post_id=posts.id OR (other.post_id IS NULL AND
              posts.source_path=rtrim(replace(owner.relative_path,char(92),'/'),'/') || '/' || ltrim(replace(other.relative_path,char(92),'/'),'/')))
        )
      HAVING COUNT(DISTINCT cs.work_id)=1), posts.sort_timestamp)`;
    const posts = database.prepare(
      `
      WITH creator_confirmed_sort AS MATERIALIZED (
        SELECT c.work_id, c.adopted_timestamp, l.post_id, f.gallery_folder_id,
          rtrim(replace(f.relative_path,char(92),'/'),'/') || '/' || ltrim(replace(l.relative_path,char(92),'/'),'/') AS legacy_source_path
        FROM archive_catalog_work_sort_confirmations c
        JOIN archive_catalog_works w ON w.id=c.work_id
        JOIN archive_catalog_local_works l ON l.work_id=w.id
        JOIN archive_catalog_local_creator_folders f ON f.id=l.local_creator_folder_id
        WHERE c.state='confirmed' AND w.creator_id=?
          AND f.creator_id=w.creator_id AND f.match_status='matched' AND l.match_status='matched'
      )
      ${BASE_POST_SELECT_NO_COUNT_SQL.replace('posts.sort_timestamp AS sortTimestamp', `${effectiveSortFromCteSql} AS sortTimestamp`)}
      WHERE posts.folder_id IN (${CANONICAL_CREATOR_FOLDER_IDS_SQL})
        AND ${VISIBLE_POST_WHERE_SQL}${mediaTypeClause}
      ORDER BY sortTimestamp ${direction}, posts.id ${direction}
      LIMIT ? OFFSET ?
      `
    ).all(...params) as unknown as Omit<FeedPost, 'mediaItems'>[];
    if (posts.length === 0) return [];

    const countsByPost = readWorkSummaryProjections(posts.map(post => post.id));
    return posts.map(post => {
      const count = countsByPost.get(post.id);
      const itemCount = count?.itemCount ?? 0;
      return {
        ...post,
        representation: 'summary',
        postType: itemCount > 1 ? 'carousel' : post.postType,
        isAnimated: Boolean(post.isAnimated),
        itemCount,
        imageCount: count?.imageCount ?? 0,
        videoCount: count?.videoCount ?? 0,
        ...(count?.cardCover ? { cardCover: count.cardCover } : {})
      };
    });
  },

  countVisibleWorks(creatorId: number, mediaType?: MediaType): number {
    const mediaTypeClause = mediaType ? ' AND images.media_type = ?' : '';
    const row = database.prepare(
      `SELECT COUNT(DISTINCT posts.id) AS count
       FROM posts
       INNER JOIN folders ON folders.id = posts.folder_id
       INNER JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
       INNER JOIN images ON images.id = post_items.image_id
       WHERE posts.folder_id IN (${CANONICAL_CREATOR_FOLDER_IDS_SQL})
         AND ${VISIBLE_POST_WHERE_SQL}${mediaTypeClause}`
    ).get(...(mediaType ? [creatorId, mediaType] : [creatorId])) as { count: number };
    return Number(row.count);
  },

  effectiveSortTimestamp(postId: number): number | undefined {
    const row = database.prepare(`SELECT ${effectivePostSortSql()} AS value FROM posts WHERE posts.id=?`)
      .get(postId) as { value: number } | undefined;
    return row?.value;
  },

  ownsVisiblePost(creatorId: number, postId: number): boolean {
    return Boolean(database.prepare(
      `SELECT posts.id
       FROM posts
       INNER JOIN folders ON folders.id = posts.folder_id
       WHERE posts.id = ?
         AND posts.folder_id IN (${CANONICAL_CREATOR_FOLDER_IDS_SQL})
         AND ${READABLE_POST_WHERE_SQL}
       LIMIT 1`
    ).get(postId, creatorId));
  }
};

export const imageRepository = {
  getByRelativePath(relativePath: string): ImageRecord | undefined {
    return database.prepare('SELECT * FROM images WHERE relative_path = ?').get(relativePath) as ImageRecord | undefined;
  },

  getByRelativePaths(relativePaths: string[]): Map<string, ImageRecord> {
    const result = new Map<string, ImageRecord>();
    if (relativePaths.length === 0) return result;
    const unique = [...new Set(relativePaths)];
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = database
        .prepare(`SELECT * FROM images WHERE relative_path IN (${placeholders})`)
        .all(...chunk) as unknown as ImageRecord[];
      for (const row of rows) {
        result.set(row.relative_path, row);
      }
    }
    return result;
  },

  getFolderShortcutSnapshot(folderId: number): {
    activeRelativePaths: Set<string>;
    hasMissingTimestampMetadata: boolean;
    hasMissingPlaybackStrategy: boolean;
  } {
    const rows = database
      .prepare(
        `
        SELECT
          relative_path,
          (taken_at IS NULL OR taken_at_source IS NULL) AS missing_ts,
          (media_type = 'video' AND (playback_strategy IS NULL OR playback_strategy = '')) AS missing_playback
        FROM images
        WHERE folder_id = ? AND is_deleted = 0
        `
      )
      .all(folderId) as Array<{ relative_path: string; missing_ts: number; missing_playback: number }>;
    const activeRelativePaths = new Set<string>();
    let hasMissingTimestampMetadata = false;
    let hasMissingPlaybackStrategy = false;
    for (const row of rows) {
      activeRelativePaths.add(row.relative_path);
      if (row.missing_ts) hasMissingTimestampMetadata = true;
      if (row.missing_playback) hasMissingPlaybackStrategy = true;
    }
    return {
      activeRelativePaths,
      hasMissingTimestampMetadata,
      hasMissingPlaybackStrategy
    };
  },

  hasAnyWorkRemovals(): boolean {
    return readHasAnyWorkRemovals(databaseManager.connection, () =>
      Boolean(database.prepare('SELECT 1 FROM work_removals LIMIT 1').get())
    );
  },

  getById(id: number): ImageRecord | undefined {
    return database.prepare('SELECT * FROM images WHERE id = ?').get(id) as ImageRecord | undefined;
  },

  getByIds(ids: number[]): Map<number, ImageRecord> {
    const result = new Map<number, ImageRecord>();
    if (ids.length === 0) return result;
    const unique = [...new Set(ids)];
    if (unique.length === 1) {
      const row = this.getById(unique[0]!);
      if (row) result.set(row.id, row);
      return result;
    }
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = database
        .prepare(`SELECT * FROM images WHERE id IN (${placeholders})`)
        .all(...chunk) as unknown as ImageRecord[];
      for (const row of rows) {
        result.set(row.id, row);
      }
    }
    return result;
  },

  getByThumbnailPath(thumbnailPath: string): ImageRecord | undefined {
    return database.prepare('SELECT * FROM images WHERE thumbnail_path = ?').get(thumbnailPath) as ImageRecord | undefined;
  },

  getByPreviewPath(previewPath: string): ImageRecord | undefined {
    return database.prepare('SELECT * FROM images WHERE preview_path = ?').get(previewPath) as ImageRecord | undefined;
  },

  listDerivativeReferences(): Array<Pick<ImageRecord, 'thumbnail_path' | 'preview_path' | 'is_deleted' | 'deleted_at'>> {
    return database
      .prepare('SELECT thumbnail_path, preview_path, is_deleted, deleted_at FROM images')
      .all() as Array<Pick<ImageRecord, 'thumbnail_path' | 'preview_path' | 'is_deleted' | 'deleted_at'>>;
  },

  upsert(input: UpsertImageInput): ImageRecord {
    database.prepare(
      `
      INSERT INTO images (
        folder_id, asset_key, filename, extension, relative_path, absolute_path, file_size, width, height, display_orientation,
        media_type, mime_type, duration_ms, is_animated, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, taken_at, taken_at_source, exif_json,
        thumbnail_path, preview_path, playback_strategy, is_deleted, deleted_at, is_trashed, trashed_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, NULL, ?)
      ON CONFLICT(relative_path) DO UPDATE SET
        folder_id = excluded.folder_id,
        asset_key = COALESCE(images.asset_key, excluded.asset_key),
        filename = excluded.filename,
        extension = excluded.extension,
        absolute_path = excluded.absolute_path,
        file_size = excluded.file_size,
        width = excluded.width,
        height = excluded.height,
        display_orientation = excluded.display_orientation,
        media_type = excluded.media_type,
        mime_type = excluded.mime_type,
        duration_ms = excluded.duration_ms,
        is_animated = excluded.is_animated,
        checksum_or_fingerprint = excluded.checksum_or_fingerprint,
        mtime_ms = excluded.mtime_ms,
        taken_at = excluded.taken_at,
        taken_at_source = excluded.taken_at_source,
        exif_json = excluded.exif_json,
        thumbnail_path = excluded.thumbnail_path,
        preview_path = excluded.preview_path,
        playback_strategy = excluded.playback_strategy,
        is_deleted = 0,
        deleted_at = NULL,
        updated_at = excluded.updated_at
      `
    ).run(
      input.folderId,
      input.assetKey ?? null,
      input.filename,
      input.extension,
      input.relativePath,
      input.absolutePath,
      input.fileSize,
      input.width,
      input.height,
      input.displayOrientation ?? null,
      input.mediaType,
      input.mimeType,
      input.durationMs,
      serializeAnimatedFlag(input.isAnimated),
      input.fingerprint,
      input.mtimeMs,
      input.firstSeenAt,
      input.sortTimestamp,
      input.takenAt,
      input.takenAtSource,
      input.exifJson,
      input.thumbnailPath,
      input.previewPath,
      input.playbackStrategy ?? 'preview',
      nowIso()
    );

    const folder = folderRepository.getById(input.folderId);
    const isNormalPostAsset = folder?.role === 'normal' && !COVER_FILENAMES.includes(input.filename.toLocaleLowerCase() as typeof COVER_FILENAMES[number]);

    const record = this.getByRelativePath(input.relativePath) as ImageRecord;
    if (record && isNormalPostAsset) {
      const existingPost = postRepository.findByImageId(record.id) ?? postRepository.findBySourcePath(input.relativePath);
      postRepository.upsertPostWithItems({
        existingPostId: existingPost?.id,
        id: existingPost ? undefined : record.id,
        folderId: input.folderId,
        placeId: record.place_id,
        postType: 'single',
        sourcePath: input.relativePath,
        caption: null,
        takenAt: input.takenAt ?? null,
        sortTimestamp: input.sortTimestamp,
        isDeleted: 0,
        isTrashed: 0
      }, [{ imageId: record.id, position: 1 }]);
    }

    invalidateGalleryStatisticsCache();
    return record;
  },

  refreshIndexed(input: RefreshIndexedImageInput): ImageRecord {
    database.prepare(
      `
      UPDATE images
      SET
        folder_id = ?,
        asset_key = COALESCE(asset_key, ?),
        filename = ?,
        extension = ?,
        absolute_path = ?,
        file_size = ?,
        width = ?,
        height = ?,
        display_orientation = ?,
        media_type = ?,
        mime_type = ?,
        duration_ms = ?,
        is_animated = ?,
        checksum_or_fingerprint = ?,
        mtime_ms = ?,
        taken_at = ?,
        taken_at_source = ?,
        exif_json = ?,
        thumbnail_path = ?,
        preview_path = ?,
        playback_strategy = ?,
        is_deleted = 0,
        deleted_at = NULL,
        updated_at = ?
      WHERE relative_path = ?
      `
    ).run(
      input.folderId,
      input.assetKey ?? null,
      input.filename,
      input.extension,
      input.absolutePath,
      input.fileSize,
      input.width,
      input.height,
      input.displayOrientation ?? null,
      input.mediaType,
      input.mimeType,
      input.durationMs,
      serializeAnimatedFlag(input.isAnimated),
      input.fingerprint,
      input.mtimeMs,
      input.takenAt,
      input.takenAtSource,
      input.exifJson,
      input.thumbnailPath,
      input.previewPath,
      input.playbackStrategy ?? 'preview',
      nowIso(),
      input.relativePath
    );

    const folder = folderRepository.getById(input.folderId);
    const isNormalPostAsset = folder?.role === 'normal' && !COVER_FILENAMES.includes(input.filename.toLocaleLowerCase() as typeof COVER_FILENAMES[number]);

    const record = this.getByRelativePath(input.relativePath) as ImageRecord;
    if (record && isNormalPostAsset) {
      const existingPost = postRepository.findByImageId(record.id) ?? postRepository.findBySourcePath(input.relativePath);
      postRepository.upsertPostWithItems({
        existingPostId: existingPost?.id,
        id: existingPost ? undefined : record.id,
        folderId: input.folderId,
        placeId: record.place_id,
        postType: 'single',
        sourcePath: input.relativePath,
        caption: null,
        takenAt: input.takenAt ?? null,
        sortTimestamp: record.sort_timestamp,
        isDeleted: 0,
        isTrashed: 0
      }, [{ imageId: record.id, position: 1 }]);
    }

    invalidateGalleryStatisticsCache();
    return record;
  },

  markDeleted(relativePath: string): void {
    const deletedAt = nowIso();
    database
      .prepare('UPDATE images SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE relative_path = ?')
      .run(deletedAt, deletedAt, relativePath);
    database
      .prepare('UPDATE posts SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE source_path = ?')
      .run(deletedAt, deletedAt, relativePath);
    invalidateGalleryStatisticsCache();
  },

  markFolderImagesDeleted(folderId: number, activeRelativePaths: string[]): number {
    const rows = database.prepare('SELECT relative_path FROM images WHERE folder_id = ? AND is_deleted = 0').all(folderId) as Array<{ relative_path: string }>;
    const active = new Set(activeRelativePaths);
    let removedCount = 0;

    for (const row of rows) {
      if (!active.has(row.relative_path)) {
        this.markDeleted(row.relative_path);
        removedCount += 1;
      }
    }

    return removedCount;
  },

  markAllDeletedByFolder(folderId: number, postType?: PostType, excludedSourcePaths: string[] = []): number {
    const deletedAt = nowIso();
    const result = database
      .prepare('UPDATE images SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE folder_id = ? AND is_deleted = 0')
      .run(deletedAt, deletedAt, folderId);
    const excludedSet = new Set(excludedSourcePaths.map((value) => normalizePath(value)).filter(Boolean));
    if (excludedSet.size === 0) {
      if (postType) {
        database
          .prepare('UPDATE posts SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE folder_id = ? AND post_type = ? AND is_deleted = 0')
          .run(deletedAt, deletedAt, folderId, postType);
      } else {
        database
          .prepare('UPDATE posts SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE folder_id = ? AND is_deleted = 0')
          .run(deletedAt, deletedAt, folderId);
      }
      invalidateGalleryStatisticsCache();
      return Number(result.changes ?? 0);
    }

    const postRows = (postType
      ? database.prepare('SELECT id, source_path FROM posts WHERE folder_id = ? AND post_type = ? AND is_deleted = 0').all(folderId, postType)
      : database.prepare('SELECT id, source_path FROM posts WHERE folder_id = ? AND is_deleted = 0').all(folderId)
    ) as Array<{ id: number; source_path: string }>;
    const toSoftDeleteIds = postRows
      .filter((row) => !excludedSet.has(normalizePath(row.source_path)))
      .map((row) => row.id);
    for (let i = 0; i < toSoftDeleteIds.length; i += 500) {
      const chunk = toSoftDeleteIds.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(', ');
      database
        .prepare(`UPDATE posts SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE id IN (${placeholders}) AND is_deleted = 0`)
        .run(deletedAt, deletedAt, ...chunk);
    }
    invalidateGalleryStatisticsCache();
    return Number(result.changes ?? 0);
  },

  reactivate(relativePath: string): void {
    const timestamp = nowIso();
    database.prepare('UPDATE images SET is_deleted = 0, deleted_at = NULL, updated_at = ? WHERE relative_path = ?').run(timestamp, relativePath);
    database.prepare('UPDATE posts SET is_deleted = 0, deleted_at = NULL, updated_at = ? WHERE source_path = ?').run(timestamp, relativePath);
    invalidateGalleryStatisticsCache();
  },

  countByMediaType(mediaType?: MediaType): number {
    if (mediaType) {
      return Number(
        (
          database
            .prepare(`SELECT COUNT(*) AS count FROM images WHERE ${VISIBLE_IMAGE_WHERE_UNSCOPED_SQL} AND media_type = ?`)
            .get(mediaType) as { count: number }
        ).count
      );
    }
    return Number(
      (
        database
          .prepare(`SELECT COUNT(*) AS count FROM images WHERE ${VISIBLE_IMAGE_WHERE_UNSCOPED_SQL}`)
          .get() as { count: number }
      ).count
    );
  },

  updateAssetKey(id: number, assetKey: string): void {
    database.prepare('UPDATE images SET asset_key = ?, updated_at = ? WHERE id = ?').run(assetKey, nowIso(), id);
  },

  updateDerivativePaths(id: number, thumbnailPath: string, previewPath: string): void {
    database
      .prepare('UPDATE images SET thumbnail_path = ?, preview_path = ?, updated_at = ? WHERE id = ?')
      .run(thumbnailPath, previewPath, nowIso(), id);
  },

  updateCaption(id: number, caption: string | null): void {
    database.prepare('UPDATE images SET caption = ?, updated_at = ? WHERE id = ?').run(caption, nowIso(), id);
    const post = postRepository.findByImageId(id);
    if (post) {
      postRepository.updateCaption(post.id, caption);
    }
  },

  hasRepresentativePostPlaceMismatch(id: number, placeId: number | null): boolean {
    return Boolean(
      database.prepare(
        `
        SELECT 1
        FROM posts
        INNER JOIN post_items ON post_items.post_id = posts.id
        WHERE post_items.image_id = ?
          AND post_items.position = 1
          AND posts.place_id IS NOT ?
        LIMIT 1
        `
      ).get(id, placeId)
    );
  },

  assignPlace(id: number, placeId: number | null): void {
    const currentImage = database.prepare('SELECT place_id FROM images WHERE id = ?').get(id) as
      | { place_id: number | null }
      | undefined;
    if (!currentImage) {
      return;
    }
    const hasMismatchedPost = this.hasRepresentativePostPlaceMismatch(id, placeId);
    if (currentImage.place_id === placeId && !hasMismatchedPost) {
      return;
    }

    const updatedAt = nowIso();
    runInWriteTransaction(databaseManager.connection, 'assign_image_place', () => {
      if (currentImage.place_id !== placeId) {
        database.prepare('UPDATE images SET place_id = ?, updated_at = ? WHERE id = ?').run(placeId, updatedAt, id);
      }
      if (hasMismatchedPost) {
        database.prepare(
          `
          UPDATE posts
          SET place_id = ?, updated_at = ?
          WHERE id IN (
            SELECT post_id
            FROM post_items
            WHERE image_id = ? AND position = 1
          )
            AND place_id IS NOT ?
          `
        ).run(placeId, updatedAt, id, placeId);
      }
    });
  },

  reconcileMove(input: ReconcileImageMoveInput): ImageRecord {
    database.prepare(
      `
      UPDATE images
      SET
        folder_id = ?,
        filename = ?,
        extension = ?,
        relative_path = ?,
        absolute_path = ?,
        file_size = ?,
        width = ?,
        height = ?,
        display_orientation = ?,
        media_type = ?,
        mime_type = ?,
        duration_ms = ?,
        is_animated = ?,
        checksum_or_fingerprint = ?,
        mtime_ms = ?,
        taken_at = ?,
        taken_at_source = ?,
        exif_json = ?,
        playback_strategy = ?,
        is_deleted = 0,
        deleted_at = NULL,
        updated_at = ?
      WHERE id = ?
      `
    ).run(
      input.folderId,
      input.filename,
      input.extension,
      input.relativePath,
      input.absolutePath,
      input.fileSize,
      input.width,
      input.height,
      input.displayOrientation ?? null,
      input.mediaType,
      input.mimeType,
      input.durationMs,
      serializeAnimatedFlag(input.isAnimated),
      input.fingerprint,
      input.mtimeMs,
      input.takenAt,
      input.takenAtSource,
      input.exifJson,
      input.playbackStrategy ?? 'preview',
      nowIso(),
      input.id
    );

    const record = this.getById(input.id) as ImageRecord;
    const folder = folderRepository.getById(input.folderId);
    const isNormalPostAsset =
      folder?.role === 'normal' &&
      !COVER_FILENAMES.includes(input.filename.toLocaleLowerCase() as typeof COVER_FILENAMES[number]);
    if (isNormalPostAsset) {
      const existingPost = postRepository.findByImageId(record.id) ?? postRepository.findBySourcePath(input.relativePath);
      postRepository.upsertPostWithItems({
        existingPostId: existingPost?.id,
        id: existingPost ? undefined : record.id,
        folderId: input.folderId,
        placeId: record.place_id,
        postType: 'single',
        sourcePath: input.relativePath,
        caption: existingPost?.caption ?? null,
        takenAt: input.takenAt,
        takenAtSource: input.takenAtSource,
        sortTimestamp: existingPost?.sort_timestamp ?? record.sort_timestamp,
        isDeleted: 0,
        isTrashed: existingPost?.is_trashed ?? 0
      }, [{ imageId: record.id, position: 1 }]);
    }

    invalidateGalleryStatisticsCache();
    return record;
  },

  moveToTrash(postId: number, trashedAt = nowIso(), expected?: LegacyPostTarget): boolean {
    return postRepository.trashPost(postId, trashedAt, expected);
  },

  restoreFromTrash(id: number): boolean {
    return postRepository.restoreTrashedPost(id);
  },

  deleteById(id: number): boolean {
    const db = databaseManager.connection;
    return runInWriteTransaction(db, 'delete_legacy_image', () => {
      // This repository method accepts an Image ID. A same-numbered Post may be unrelated.
      const post = postRepository.findByImageId(id);
      if (!post) return false;
      const target = requireCurrentTarget(db, post.id, undefined, id);
      assertLegacyPostUnowned(db, target);
      if (target.members.length !== 1) return false;
      db.prepare('DELETE FROM posts WHERE id=?').run(post.id);
      const result = db.prepare('DELETE FROM images WHERE id = ?').run(id);
      invalidateGalleryStatisticsCache();
      return Number(result.changes) > 0;
    });
  },

  listFeed(page: number, limit: number): FeedImage[] {
    return postRepository.listFeed(page, limit);
  },

  countFeed(): number {
    return postRepository.countFeed();
  },

  countVisibleMediaAssets(): number {
    return postRepository.countVisibleMediaAssets();
  },

  countVisibleCarousels(): number {
    return postRepository.countVisibleCarousels();
  },

  countVisiblePostSummary(): { posts: number; carousels: number } {
    return postRepository.countVisiblePostSummary();
  },

  countVisibleSingleVideos(): number {
    return postRepository.countVisibleSingleVideos();
  },

  countVisibleSearch(query: string): number {
    return postRepository.countVisibleSearch(query);
  },

  listRecentCandidates(offset: number, limit: number, options: FeedReadOptions = {}): FeedPost[] {
    return postRepository.listRecentCandidates(offset, limit, options);
  },

  countRediscover(cutoffTimestamp: number): number {
    return postRepository.countRediscover(cutoffTimestamp);
  },

  listRediscoverCandidates(offset: number, limit: number, cutoffTimestamp: number, options: RediscoverReadOptions = {}): FeedPost[] {
    return postRepository.listRediscoverCandidates(offset, limit, cutoffTimestamp, options);
  },

  listRandom(page: number, limit: number, seed: number, options: FeedReadOptions = {}): FeedPost[] {
    return postRepository.listRandom(page, limit, seed, options);
  },

  listVisibleVideoCandidates(orientation: ReelsOrientation = 'all'): ReelCandidate[] {
    return postRepository.listVisibleVideoCandidates(orientation);
  },

  countVisibleVideoCandidates(): number { return postRepository.countVisibleVideoCandidates(); },
  listVisibleVideoCandidatesByIds(mediaIds: number[], orientation: ReelsOrientation = 'all'): ReelCandidate[] {
    return postRepository.listVisibleVideoCandidatesByIds(mediaIds, orientation);
  },

  listVisibleSearch(query: string, page: number, limit: number): FeedImage[] {
    return postRepository.listVisibleSearch(query, page, limit);
  },

  countByMonthDayKeys(monthDayKeys: string[], maxYearExclusive: number): number {
    return postRepository.countByMonthDayKeys(monthDayKeys, maxYearExclusive);
  },

  listByMonthDayKeys(monthDayKeys: string[], maxYearExclusive: number, page: number, limit: number, options: FeedReadOptions = {}): FeedPost[] {
    return postRepository.listByMonthDayKeys(monthDayKeys, maxYearExclusive, page, limit, options);
  },

  countByEffectiveTimeRange(startTimestamp: number, endTimestamp: number): number {
    return postRepository.countByEffectiveTimeRange(startTimestamp, endTimestamp);
  },

  listByEffectiveTimeRange(startTimestamp: number, endTimestamp: number, page: number, limit: number, options: FeedReadOptions = {}): FeedPost[] {
    return postRepository.listByEffectiveTimeRange(startTimestamp, endTimestamp, page, limit, options);
  },

  listFolderImages(
    folderId: number,
    page: number,
    limit: number,
    mediaType?: MediaType,
    order: FolderImageOrder = 'newest'
  ): FeedImage[] {
    return postRepository.listVisibleByFolder(folderId, page, limit, order, mediaType);
  },

  listPlaceImages(placeId: number, page: number, limit: number, mediaType?: MediaType): FeedImage[] {
    const posts = postRepository.listPlacePosts(placeId, page, limit);
    if (mediaType) {
      return posts.filter((p) => p.mediaType === mediaType);
    }
    return posts;
  },

  listStoryFolderImages(folderId: number, page: number, limit: number, mediaType?: MediaType): FeedImage[] {
    const offset = (page - 1) * limit;
    const mediaTypeClause = mediaType ? ' AND images.media_type = ?' : '';
    return database.prepare(
      `
      SELECT
        images.id,
        images.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        images.caption AS caption,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        printf('%lld:%lld', images.file_size, round(images.mtime_ms)) AS derivativeSourceVersion,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        images.sort_timestamp AS sortTimestamp,
        images.taken_at AS takenAt,
        0 AS isSaved,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM images
      INNER JOIN folders ON folders.id = images.folder_id
      LEFT JOIN places ON places.id = images.place_id
      WHERE images.folder_id = ? AND ${STORY_IMAGE_WHERE_SQL}${mediaTypeClause}
      ORDER BY images.sort_timestamp DESC, images.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(...(mediaType ? [folderId, mediaType, limit, offset] : [folderId, limit, offset])) as unknown as FeedImage[];
  },

  listStoryCapsuleImagesByOwnerFolder(ownerFolderId: number, page: number, limit: number, mediaType?: MediaType): FeedImage[] {
    const offset = (page - 1) * limit;
    const mediaTypeClause = mediaType ? ' AND images.media_type = ?' : '';
    return database.prepare(
      `
      SELECT
        images.id,
        images.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        images.caption AS caption,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        printf('%lld:%lld', images.file_size, round(images.mtime_ms)) AS derivativeSourceVersion,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        images.sort_timestamp AS sortTimestamp,
        images.taken_at AS takenAt,
        0 AS isSaved,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM images
      INNER JOIN folders ON folders.id = images.folder_id
      LEFT JOIN places ON places.id = images.place_id
      WHERE folders.story_owner_folder_id = ?
        AND folders.role = 'story_capsule'
        AND ${STORY_IMAGE_WHERE_SQL}${mediaTypeClause}
      ORDER BY ${EFFECTIVE_IMAGE_FEED_TIME_SQL} DESC, images.sort_timestamp DESC, images.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(...(mediaType ? [ownerFolderId, mediaType, limit, offset] : [ownerFolderId, limit, offset])) as unknown as FeedImage[];
  },

  listTrashed(page: number, limit: number): TrashImage[] {
    return postRepository.listTrashed(page, limit);
  },

  countTrashed(): number {
    return postRepository.countTrashed();
  },

  countByFolder(folderId: number, mediaType?: MediaType): number {
    const mediaTypeClause = mediaType ? ' AND media_type = ?' : '';
    return Number(
      (
        database
          .prepare(`SELECT COUNT(*) AS count FROM images WHERE folder_id = ? AND is_deleted = 0${mediaTypeClause}`)
          .get(...(mediaType ? [folderId, mediaType] : [folderId])) as { count: number }
      ).count
    );
  },

  countVisibleByFolder(folderId: number, mediaType?: MediaType): number {
    return postRepository.countVisibleByFolder(folderId, mediaType);
  },

  countStoryMediaByFolder(folderId: number, mediaType?: MediaType): number {
    const mediaTypeClause = mediaType ? ' AND media_type = ?' : '';
    return Number(
      (
        database
          .prepare(`SELECT COUNT(*) AS count FROM images WHERE folder_id = ? AND ${STORY_IMAGE_WHERE_UNSCOPED_SQL}${mediaTypeClause}`)
          .get(...(mediaType ? [folderId, mediaType] : [folderId])) as { count: number }
      ).count
    );
  },

  countStoryCapsuleMediaByOwnerFolder(ownerFolderId: number, mediaType?: MediaType): number {
    const mediaTypeClause = mediaType ? ' AND images.media_type = ?' : '';
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM images
            INNER JOIN folders ON folders.id = images.folder_id
            WHERE folders.story_owner_folder_id = ?
              AND folders.role = 'story_capsule'
              AND ${STORY_IMAGE_WHERE_SQL}${mediaTypeClause}
            `
          )
          .get(...(mediaType ? [ownerFolderId, mediaType] : [ownerFolderId])) as { count: number }
      ).count
    );
  },

  listActiveByFolder(folderId: number): ImageRecord[] {
    return database
      .prepare('SELECT * FROM images WHERE folder_id = ? AND is_deleted = 0 ORDER BY id ASC')
      .all(folderId) as unknown as ImageRecord[];
  },

  listForFolderDeletion(folderId: number): ImageRecord[] {
    return database
      .prepare('SELECT * FROM images WHERE folder_id = ? ORDER BY id ASC')
      .all(folderId) as unknown as ImageRecord[];
  },

  listActive(): ImageRecord[] {
    return database
      .prepare('SELECT * FROM images WHERE is_deleted = 0 ORDER BY folder_id ASC, sort_timestamp DESC, id DESC')
      .all() as unknown as ImageRecord[];
  },

  listActiveForVolumes(volumeIds: readonly number[]): ImageRecord[] {
    if (volumeIds.length === 0) {
      return [];
    }
    const placeholders = volumeIds.map(() => '?').join(', ');
    return database
      .prepare(
        `SELECT images.*
         FROM images
         JOIN folders ON folders.id = images.folder_id
         WHERE images.is_deleted = 0
           AND folders.volume_id IN (${placeholders})
         ORDER BY images.folder_id ASC, images.sort_timestamp DESC, images.id DESC`
      )
      .all(...volumeIds) as unknown as ImageRecord[];
  },

  /**
   * Keyset-paginated active image loader scoped to specific volumes (PK order, zero temp B-tree,
   * bounded V8 heap, safe across async awaits between batches).
   */
  listActiveForVolumesBatch(volumeIds: readonly number[], afterId: number, limit: number): ImageRecord[] {
    if (volumeIds.length === 0 || limit <= 0) {
      return [];
    }
    if (!tableHasColumn(database, 'folders', 'volume_id')) {
      if (!volumeIds.includes(PRIMARY_VOLUME_ID)) {
        return [];
      }
      return database
        .prepare('SELECT * FROM images WHERE is_deleted = 0 AND id > ? ORDER BY id ASC LIMIT ?')
        .all(afterId, limit) as unknown as ImageRecord[];
    }
    const placeholders = volumeIds.map(() => '?').join(', ');
    // CROSS JOIN pins images as outer table so SQLite streams strictly along images PRIMARY KEY
    // (id > ? ORDER BY images.id ASC) with ZERO temp B-tree even when querying 1 online volume
    // in a multi-volume database (R28-06).
    return database
      .prepare(
        `SELECT images.*
         FROM images
         CROSS JOIN folders ON folders.id = images.folder_id
         WHERE images.is_deleted = 0
           AND images.id > ?
           AND folders.volume_id IN (${placeholders})
         ORDER BY images.id ASC
         LIMIT ?`
      )
      .all(afterId, ...volumeIds, limit) as unknown as ImageRecord[];
  },

  /**
   * Slim streaming iterator for library rebuild derivative reuse (excludes exif_json to keep V8 heap bounded).
   */
  iterateActiveForRebuildReuse(): IterableIterator<
    Pick<
      ImageRecord,
      | 'id'
      | 'filename'
      | 'relative_path'
      | 'file_size'
      | 'mtime_ms'
      | 'extension'
      | 'media_type'
      | 'asset_key'
      | 'thumbnail_path'
      | 'preview_path'
      | 'first_seen_at'
      | 'sort_timestamp'
      | 'taken_at'
      | 'taken_at_source'
      | 'width'
      | 'height'
      | 'duration_ms'
      | 'display_orientation'
      | 'playback_strategy'
      | 'is_animated'
    >
  > {
    return database
      .prepare(
        `SELECT id, filename, relative_path, file_size, mtime_ms, extension, media_type,
                asset_key, thumbnail_path, preview_path,
                first_seen_at, sort_timestamp, taken_at, taken_at_source,
                width, height, duration_ms, display_orientation, playback_strategy, is_animated
         FROM images
         WHERE is_deleted = 0
         ORDER BY id ASC`
      )
      .iterate() as IterableIterator<
      Pick<
        ImageRecord,
        | 'id'
        | 'filename'
        | 'relative_path'
        | 'file_size'
        | 'mtime_ms'
        | 'extension'
        | 'media_type'
        | 'asset_key'
        | 'thumbnail_path'
        | 'preview_path'
        | 'first_seen_at'
        | 'sort_timestamp'
        | 'taken_at'
        | 'taken_at_source'
        | 'width'
        | 'height'
        | 'duration_ms'
        | 'display_orientation'
        | 'playback_strategy'
        | 'is_animated'
      >
    >;
  },

  iterateActiveRelocationCheck(volumeId?: number): IterableIterator<
    Pick<ImageRecord, 'relative_path' | 'file_size' | 'mtime_ms' | 'extension'>
  > {
    if (volumeId !== undefined && tableHasColumn(database, 'folders', 'volume_id')) {
      return database
        .prepare(
          `SELECT images.relative_path, images.file_size, images.mtime_ms, images.extension
           FROM images
           CROSS JOIN folders ON folders.id = images.folder_id
           WHERE images.is_deleted = 0 AND folders.volume_id = ?
           ORDER BY images.id ASC`
        )
        .iterate(volumeId) as IterableIterator<
        Pick<ImageRecord, 'relative_path' | 'file_size' | 'mtime_ms' | 'extension'>
      >;
    }
    return database
      .prepare('SELECT relative_path, file_size, mtime_ms, extension FROM images WHERE is_deleted = 0 ORDER BY id ASC')
      .iterate() as IterableIterator<Pick<ImageRecord, 'relative_path' | 'file_size' | 'mtime_ms' | 'extension'>>;
  },

  refreshAbsolutePathsForGalleryRoot(galleryRoot: string, volumeId?: number): number {
    const scopeByVolume = volumeId !== undefined && tableHasColumn(database, 'folders', 'volume_id');
    const selectStmt = scopeByVolume
      ? database.prepare(
          `SELECT images.id, images.relative_path, images.absolute_path
           FROM images
           CROSS JOIN folders ON folders.id = images.folder_id
           WHERE images.is_deleted = 0 AND folders.volume_id = ?
           ORDER BY images.id ASC`
        )
      : database.prepare('SELECT id, relative_path, absolute_path FROM images WHERE is_deleted = 0 ORDER BY id ASC');
    const rows = (scopeByVolume ? selectStmt.iterate(volumeId) : selectStmt.iterate()) as IterableIterator<
      Pick<ImageRecord, 'id' | 'relative_path' | 'absolute_path'>
    >;
    const update = database.prepare('UPDATE images SET absolute_path = ?, updated_at = ? WHERE id = ?');
    const updatedAt = nowIso();
    let refreshed = 0;

    for (const row of rows) {
      const nextAbsolutePath = safeJoin(galleryRoot, row.relative_path);

      if (normalizePath(row.absolute_path) === normalizePath(nextAbsolutePath)) {
        continue;
      }

      const result = update.run(nextAbsolutePath, updatedAt, row.id);
      refreshed += Number(result.changes ?? 0);
    }

    return refreshed;
  },

  listByIdRange(afterId: number, limit: number): ImageRecord[] {
    return database
      .prepare('SELECT * FROM images WHERE id > ? ORDER BY id ASC LIMIT ?')
      .all(afterId, limit) as unknown as ImageRecord[];
  },

  listWithExifForPlaceRebuild(afterId: number, limit: number): ImageRecord[] {
    return database
      .prepare(
        `
        SELECT *
        FROM images
        WHERE id > ? AND is_deleted = 0 AND exif_json IS NOT NULL
        ORDER BY id ASC
        LIMIT ?
        `
      )
      .all(afterId, limit) as unknown as ImageRecord[];
  },

  countAll(): number {
    return Number((database.prepare('SELECT COUNT(*) AS count FROM images').get() as { count: number }).count);
  },

  countUpToId(id: number): number {
    return Number((database.prepare('SELECT COUNT(*) AS count FROM images WHERE id <= ?').get(id) as { count: number }).count);
  },

  countMissingAssetKeys(): number {
    return Number(
      (database.prepare('SELECT COUNT(*) AS count FROM images WHERE asset_key IS NULL OR asset_key = \'\'').get() as { count: number }).count
    );
  },

  countPendingDerivativeMigrationRows(): number {
    // Preserve the exact legacy all-row/case/whitespace contract. Reuse only
    // while SQLite proves the database unchanged, including external writers.
    return readPendingDerivativeCount(databaseManager.connection, () => Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM images
            WHERE asset_key IS NULL
              OR TRIM(asset_key) = ''
              OR LOWER(thumbnail_path) != LOWER(SUBSTR(TRIM(asset_key), 1, 2) || '/' || LOWER(TRIM(asset_key)) || '.webp')
              OR LOWER(preview_path) != LOWER(
                SUBSTR(TRIM(asset_key), 1, 2)
                || '/'
                || LOWER(TRIM(asset_key))
                || CASE WHEN media_type = 'video' THEN '.mp4' ELSE '.webp' END
              )
            `
          )
          .get() as { count: number }
      ).count
    ));
  },

  countMissingTimestampMetadataByFolder(folderId: number): number {
    return Number(
      (
        database
          .prepare(
            'SELECT COUNT(*) AS count FROM images WHERE folder_id = ? AND is_deleted = 0 AND (taken_at IS NULL OR taken_at_source IS NULL)'
          )
          .get(folderId) as { count: number }
      ).count
    );
  },

  countMissingPlaybackStrategyByFolder(folderId: number): number {
    return Number(
      (
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM images WHERE folder_id = ? AND is_deleted = 0 AND media_type = 'video' AND (playback_strategy IS NULL OR playback_strategy = '')"
          )
          .get(folderId) as { count: number }
      ).count
    );
  },

  countByTakenAtSource(source: TakenAtSource): number {
    const read = () => Number(
      (
        database
          .prepare(`SELECT COUNT(*) AS count FROM images WHERE ${VISIBLE_IMAGE_WHERE_UNSCOPED_SQL} AND taken_at_source = ?`)
          .get(source) as { count: number }
      ).count
    );
    if (source === 'exif') {
      return readExifTakenAtCount(databaseManager.connection, read);
    }
    return read();
  },

  getLatestFolderImageId(folderId: number): number | null {
    const row = database.prepare(
      `SELECT pi.image_id
       FROM posts p
       JOIN post_items pi ON pi.post_id = p.id AND pi.position = 1
       WHERE p.folder_id = ? AND p.is_deleted = 0 AND p.is_trashed = 0
       ORDER BY p.sort_timestamp DESC, p.id DESC LIMIT 1`
    ).get(folderId) as { image_id: number } | undefined;
    if (row) return row.image_id;

    const imgRow = database.prepare(
      `SELECT id FROM images WHERE folder_id = ? AND ${VISIBLE_IMAGE_WHERE_UNSCOPED_SQL} ORDER BY sort_timestamp DESC, id DESC LIMIT 1`
    ).get(folderId) as { id: number } | undefined;
    return imgRow?.id ?? null;
  },

  getLatestStoryImageId(folderId: number): number | null {
    const row = database.prepare(
      `SELECT id FROM images WHERE folder_id = ? AND ${STORY_IMAGE_WHERE_UNSCOPED_SQL} ORDER BY sort_timestamp DESC, id DESC LIMIT 1`
    ).get(folderId) as { id: number } | undefined;
    return row?.id ?? null;
  },

  getLatestEffectiveTimestampByFolder(folderId: number): number | null {
    const row = database.prepare(
      `SELECT MAX(COALESCE(taken_at, sort_timestamp)) AS latestTimestamp FROM images WHERE folder_id = ? AND ${STORY_IMAGE_WHERE_UNSCOPED_SQL}`
    ).get(folderId) as { latestTimestamp: number | null } | undefined;
    return row?.latestTimestamp ?? null;
  },

  getExplicitCoverImageId(folderId: number): number | null {
    const row = database.prepare(
      `
      SELECT id
      FROM images
      WHERE folder_id = ?
        AND is_deleted = 0
        AND is_trashed = 0
        AND LOWER(filename) IN (${COVER_FILENAME_SQL})
      ORDER BY
        CASE LOWER(filename)
          WHEN 'cover.jpg' THEN 1
          WHEN 'cover.jpeg' THEN 2
          WHEN 'cover.png' THEN 3
          WHEN 'cover.webp' THEN 4
          WHEN 'cover.avif' THEN 5
          WHEN 'cover.gif' THEN 6
          ELSE 7
        END,
        id ASC
      LIMIT 1
      `
    ).get(folderId) as { id: number } | undefined;

    return row?.id ?? null;
  },

  getImageDetail(
    id: number,
    mediaType?: MediaType,
    allowHiddenCover = false,
    folderImageOrder: FolderImageOrder = 'newest'
  ): ImageDetail | undefined {
    return postRepository.getPostDetail(id, folderImageOrder) as ImageDetail | undefined;
  },

  countDeleted(): number {
    return Number((database.prepare('SELECT COUNT(*) AS count FROM images WHERE is_deleted = 1').get() as { count: number }).count);
  },

  listMoveCandidates(fileSize: number, mtimeMs: number, extension: string, volumeId?: number): ImageRecord[] {
    if (volumeId === undefined || !tableHasColumn(database, 'folders', 'volume_id')) {
      return database.prepare(
        `
        SELECT *
        FROM images
        WHERE file_size = ?
          AND ROUND(mtime_ms) = ?
          AND LOWER(extension) = LOWER(?)
          AND is_deleted = 0
          AND is_trashed = 0
        ORDER BY id ASC
        `
      ).all(fileSize, Math.round(mtimeMs), extension) as unknown as ImageRecord[];
    }
    return database.prepare(
      `
      SELECT images.*
      FROM images
      INNER JOIN folders ON folders.id = images.folder_id
      WHERE images.file_size = ?
        AND ROUND(images.mtime_ms) = ?
        AND LOWER(images.extension) = LOWER(?)
        AND images.is_deleted = 0
        AND images.is_trashed = 0
        AND folders.volume_id = ?
      ORDER BY images.id ASC
      `
    ).all(fileSize, Math.round(mtimeMs), extension, volumeId) as unknown as ImageRecord[];
  },

  listSoftDeletedDerivativeCandidates(
    cutoffIso: string,
    onlineVolumeIds?: readonly number[]
  ): Array<Pick<ImageRecord, 'id' | 'thumbnail_path' | 'preview_path'>> {
    if (onlineVolumeIds !== undefined) {
      if (onlineVolumeIds.length === 0) {
        return [];
      }
      const placeholders = onlineVolumeIds.map(() => '?').join(', ');
      return database.prepare(
        `
        SELECT images.id, images.thumbnail_path, images.preview_path
        FROM images
        JOIN folders ON folders.id = images.folder_id
        WHERE images.is_deleted = 1
          AND images.deleted_at IS NOT NULL
          AND images.deleted_at <= ?
          AND folders.volume_id IN (${placeholders})
        ORDER BY images.id ASC
        `
      ).all(cutoffIso, ...onlineVolumeIds) as Array<Pick<ImageRecord, 'id' | 'thumbnail_path' | 'preview_path'>>;
    }
    return database.prepare(
      `
      SELECT id, thumbnail_path, preview_path
      FROM images
      WHERE is_deleted = 1
        AND deleted_at IS NOT NULL
        AND deleted_at <= ?
      ORDER BY id ASC
      `
    ).all(cutoffIso) as Array<Pick<ImageRecord, 'id' | 'thumbnail_path' | 'preview_path'>>;
  }
};

export const likeRepository = {
  listAll(): LikeRecord[] {
    return database.prepare('SELECT post_id, post_id AS image_id, created_at FROM likes ORDER BY created_at DESC, post_id DESC').all() as unknown as LikeRecord[];
  },

  listAllLikes(): LikeRecord[] {
    return this.listAll();
  },

  getByImageId(imageId: number): LikeRecord | undefined {
    const postId = resolvePostIdByImageId(imageId);
    if (!postId) return undefined;
    return database.prepare('SELECT post_id, post_id AS image_id, created_at FROM likes WHERE post_id = ?').get(postId) as LikeRecord | undefined;
  },

  getByPostId(postId: number): LikeRecord | undefined {
    return database.prepare('SELECT post_id, post_id AS image_id, created_at FROM likes WHERE post_id = ?').get(postId) as LikeRecord | undefined;
  },

  count(): number {
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM likes
            INNER JOIN posts ON posts.id = likes.post_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE ${VISIBLE_POST_WHERE_SQL}
            `
          )
          .get() as { count: number }
      ).count
    );
  },

  listLikedImages(page: number = 1, limit: number = 1000): FeedImage[] {
    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      SELECT
        posts.id,
        posts.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        posts.caption AS caption,
        posts.post_type AS postType,
        posts.source_path AS sourcePath,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        printf('%lld:%lld', images.file_size, round(images.mtime_ms)) AS derivativeSourceVersion,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        posts.sort_timestamp AS sortTimestamp,
        posts.taken_at AS takenAt,
        1 AS isSaved,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM likes
      CROSS JOIN posts ON posts.id = likes.post_id
      INNER JOIN folders ON folders.id = posts.folder_id
      JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
      JOIN images ON images.id = post_items.image_id
      LEFT JOIN places ON places.id = posts.place_id
      WHERE ${VISIBLE_POST_WHERE_SQL}
      ORDER BY likes.created_at DESC, likes.post_id DESC
      LIMIT ? OFFSET ?
      `
    ).all(limit, offset) as unknown as FeedPost[];

    return postRepository.hydratePostItems(posts, { maxItemsPerPost: 1, includeExif: false });
  },

  listLikedOlderThan(page: number, limit: number, cutoffTimestamp: number, options: FeedReadOptions = {}): FeedPost[] {
    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      SELECT
        posts.id,
        posts.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        posts.caption AS caption,
        posts.post_type AS postType,
        posts.source_path AS sourcePath,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        printf('%lld:%lld', images.file_size, round(images.mtime_ms)) AS derivativeSourceVersion,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        posts.sort_timestamp AS sortTimestamp,
        posts.taken_at AS takenAt,
        1 AS isSaved,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM likes
      CROSS JOIN posts ON posts.id = likes.post_id
      INNER JOIN folders ON folders.id = posts.folder_id
      JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
      JOIN images ON images.id = post_items.image_id
      LEFT JOIN places ON places.id = posts.place_id
      WHERE ${VISIBLE_POST_WHERE_SQL} AND ${EFFECTIVE_FEED_TIME_SQL} <= ?
      ORDER BY likes.created_at DESC, likes.post_id DESC
      LIMIT ? OFFSET ?
      `
    ).all(cutoffTimestamp, limit, offset) as unknown as FeedPost[];

    return options.hydrateMedia === false
      ? posts.map((post) => ({ ...post, mediaItems: [] }))
      : postRepository.hydratePostItems(posts, {
          maxItemsPerPost: options.mediaPreviewLimit ?? 1,
          includeExif: false
        });
  },

  listRecentCandidates(offset: number, limit: number, cutoffTimestamp: number): FeedImage[] {
    const posts = database.prepare(
      `
      SELECT
        posts.id,
        posts.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        posts.caption AS caption,
        posts.post_type AS postType,
        posts.source_path AS sourcePath,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        printf('%lld:%lld', images.file_size, round(images.mtime_ms)) AS derivativeSourceVersion,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        posts.sort_timestamp AS sortTimestamp,
        posts.taken_at AS takenAt,
        1 AS isSaved,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM likes
      INNER JOIN posts ON posts.id = likes.post_id
      INNER JOIN folders ON folders.id = posts.folder_id
      JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
      JOIN images ON images.id = post_items.image_id
      LEFT JOIN places ON places.id = posts.place_id
      WHERE ${VISIBLE_POST_WHERE_SQL} AND ${EFFECTIVE_FEED_TIME_SQL} <= ?
      ORDER BY likes.created_at DESC, likes.post_id DESC
      LIMIT ? OFFSET ?
      `
    ).all(cutoffTimestamp, limit, offset) as unknown as FeedPost[];

    return postRepository.hydratePostItems(posts, { maxItemsPerPost: 1, includeExif: false });
  },

  upsert(postId: number): LikeRecord {
    const createdAt = nowIso();
    database.prepare(
      `
      INSERT INTO likes (post_id, created_at)
      VALUES (?, ?)
      ON CONFLICT(post_id) DO UPDATE SET
        created_at = excluded.created_at
      `
    ).run(postId, createdAt);

    return (this.getByPostId(postId) ?? { post_id: postId, image_id: postId, created_at: createdAt }) as LikeRecord;
  },

  remove(postId: number): boolean {
    const result = database.prepare('DELETE FROM likes WHERE post_id = ?').run(postId);
    return Number(result.changes ?? 0) > 0;
  },

  removeByFolder(folderId: number): number {
    const result = database.prepare(
      'DELETE FROM likes WHERE post_id IN (SELECT id FROM posts WHERE folder_id = ?)'
    ).run(folderId);
    return Number(result.changes ?? 0);
  }
};

export const collectionRepository = {
  ensureDefaultCollection(): CollectionRecord {
    const existingDefault = database.prepare('SELECT * FROM collections WHERE is_default = 1 LIMIT 1').get() as CollectionRecord | undefined;
    if (existingDefault) {
      if (existingDefault.name !== DEFAULT_COLLECTION_NAME) {
        database.prepare('UPDATE collections SET name = ?, updated_at = ? WHERE id = ?').run(DEFAULT_COLLECTION_NAME, nowIso(), existingDefault.id);
      }

      return this.getById(existingDefault.id) as CollectionRecord;
    }

    const savedCollection = this.getBySlug(DEFAULT_COLLECTION_SLUG);
    if (savedCollection) {
      database
        .prepare('UPDATE collections SET name = ?, is_default = 1, updated_at = ? WHERE id = ?')
        .run(DEFAULT_COLLECTION_NAME, nowIso(), savedCollection.id);
      return this.getById(savedCollection.id) as CollectionRecord;
    }

    database
      .prepare('INSERT INTO collections (slug, name, is_default, created_at, updated_at) VALUES (?, ?, 1, ?, ?)')
      .run(DEFAULT_COLLECTION_SLUG, DEFAULT_COLLECTION_NAME, nowIso(), nowIso());

    return this.getBySlug(DEFAULT_COLLECTION_SLUG) as CollectionRecord;
  },

  getById(id: number): CollectionRecord | undefined {
    return database.prepare('SELECT * FROM collections WHERE id = ?').get(id) as CollectionRecord | undefined;
  },

  getDefaultCollection(): CollectionRecord {
    return this.ensureDefaultCollection();
  },

  repairDefaultMemberships(): number {
    const defaultCollection = this.ensureDefaultCollection();
    const timestamp = nowIso();
    const result = database
      .prepare(
        `
        INSERT OR IGNORE INTO collection_items (collection_id, post_id, created_at)
        SELECT ?, custom_items.post_id, ?
        FROM collection_items AS custom_items
        INNER JOIN collections AS custom_collections ON custom_collections.id = custom_items.collection_id
        LEFT JOIN collection_items AS default_items
          ON default_items.collection_id = ? AND default_items.post_id = custom_items.post_id
        WHERE custom_collections.is_default = 0
          AND default_items.post_id IS NULL
        `
      )
      .run(defaultCollection.id, timestamp, defaultCollection.id);

    const repairedCount = Number(result.changes ?? 0);
    if (repairedCount > 0) {
      database.prepare('UPDATE collections SET updated_at = ? WHERE id = ?').run(timestamp, defaultCollection.id);
    }

    return repairedCount;
  },

  getBySlug(slug: string): CollectionRecord | undefined {
    return database.prepare('SELECT * FROM collections WHERE slug = ?').get(slug) as CollectionRecord | undefined;
  },

  create(name: string): CollectionRecord {
    this.ensureDefaultCollection();
    const normalizedName = name.trim().toLocaleLowerCase();
    const existingName = database
      .prepare('SELECT id FROM collections WHERE LOWER(name) = ? LIMIT 1')
      .get(normalizedName) as { id: number } | undefined;
    if (existingName) {
      throw new Error('Collection name already exists.');
    }

    const existingSlugs = new Set((database.prepare('SELECT slug FROM collections').all() as Array<{ slug: string }>).map((row) => row.slug));
    const slug = resolveUniqueSlug(name, existingSlugs, slugifyFolderName);
    const timestamp = nowIso();

    database
      .prepare('INSERT INTO collections (slug, name, is_default, created_at, updated_at) VALUES (?, ?, 0, ?, ?)')
      .run(slug, name, timestamp, timestamp);

    return this.getBySlug(slug) as CollectionRecord;
  },

  updateName(slug: string, name: string): CollectionRecord | undefined {
    this.ensureDefaultCollection();
    const collection = this.getBySlug(slug);
    if (!collection || collection.is_default === 1) {
      return undefined;
    }

    const normalizedName = name.trim().toLocaleLowerCase();
    const existingName = database
      .prepare('SELECT id FROM collections WHERE LOWER(name) = ? AND id != ? LIMIT 1')
      .get(normalizedName, collection.id) as { id: number } | undefined;
    if (existingName) {
      throw new Error('Collection name already exists.');
    }

    database
      .prepare('UPDATE collections SET name = ?, updated_at = ? WHERE id = ?')
      .run(name.trim(), nowIso(), collection.id);

    return this.getById(collection.id);
  },

  delete(slug: string): CollectionRecord | undefined {
    const collection = this.getBySlug(slug);
    if (!collection || collection.is_default === 1) {
      return undefined;
    }

    database.prepare('DELETE FROM collections WHERE id = ?').run(collection.id);

    return collection;
  },

  listSummaries(): CollectionSummaryRecord[] {
    this.ensureDefaultCollection();
    return database
      .prepare(
        `
        SELECT
          collections.*,
          (
            SELECT COUNT(*)
            FROM collection_items
            CROSS JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
          ) AS item_count,
          (
            SELECT pi.image_id
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
            ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
            LIMIT 1
          ) AS cover_image_id,
          (
            SELECT images.thumbnail_path
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
            ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
            LIMIT 1
          ) AS cover_thumbnail_path,
          (
            SELECT GROUP_CONCAT(preview_images.image_id)
            FROM (
              SELECT pi.image_id
              FROM collection_items
              INNER JOIN posts ON posts.id = collection_items.post_id
              JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
              JOIN images ON images.id = pi.image_id
              INNER JOIN folders ON folders.id = posts.folder_id
              WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
              ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
              LIMIT 4
            ) AS preview_images
          ) AS preview_image_ids,
          (
            SELECT collection_items.post_id
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
            ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
            LIMIT 1
          ) AS cover_post_id,
          (
            SELECT GROUP_CONCAT(preview_posts.post_id)
            FROM (
              SELECT collection_items.post_id
              FROM collection_items
              INNER JOIN posts ON posts.id = collection_items.post_id
              JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
              JOIN images ON images.id = pi.image_id
              INNER JOIN folders ON folders.id = posts.folder_id
              WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
              ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
              LIMIT 4
            ) AS preview_posts
          ) AS preview_post_ids
        FROM collections
        ORDER BY collections.is_default DESC, collections.updated_at DESC, collections.id DESC
        `
      )
      .all() as unknown as CollectionSummaryRecord[];
  },

  listMembershipsForImage(postId: number): CollectionMembershipRecord[] {
    this.ensureDefaultCollection();
    return database
      .prepare(
        `
        SELECT
          collections.*,
          (
            SELECT COUNT(*)
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
          ) AS item_count,
          (
            SELECT pi.image_id
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
            ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
            LIMIT 1
          ) AS cover_image_id,
          (
            SELECT images.thumbnail_path
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
            ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
            LIMIT 1
          ) AS cover_thumbnail_path,
          (
            SELECT GROUP_CONCAT(preview_images.image_id)
            FROM (
              SELECT pi.image_id
              FROM collection_items
              INNER JOIN posts ON posts.id = collection_items.post_id
              JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
              JOIN images ON images.id = pi.image_id
              INNER JOIN folders ON folders.id = posts.folder_id
              WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
              ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
              LIMIT 4
            ) AS preview_images
          ) AS preview_image_ids,
          (
            SELECT collection_items.post_id
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
            ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
            LIMIT 1
          ) AS cover_post_id,
          (
            SELECT GROUP_CONCAT(preview_posts.post_id)
            FROM (
              SELECT collection_items.post_id
              FROM collection_items
              INNER JOIN posts ON posts.id = collection_items.post_id
              JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
              JOIN images ON images.id = pi.image_id
              INNER JOIN folders ON folders.id = posts.folder_id
              WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
              ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
              LIMIT 4
            ) AS preview_posts
          ) AS preview_post_ids,
          (
            CASE WHEN EXISTS (
              SELECT 1
              FROM collection_items
              WHERE collection_items.collection_id = collections.id
                AND collection_items.post_id = ?
            ) THEN 1 ELSE 0 END
          ) AS contains_image,
          (
            CASE WHEN EXISTS (
              SELECT 1
              FROM collection_items
              WHERE collection_items.collection_id = collections.id
                AND collection_items.post_id = ?
            ) THEN 1 ELSE 0 END
          ) AS contains_post
        FROM collections
        ORDER BY collections.is_default DESC, collections.updated_at DESC, collections.id DESC
        `
      )
      .all(postId, postId) as unknown as CollectionMembershipRecord[];
  },

  getSummaryBySlug(slug: string): CollectionSummaryRecord | undefined {
    return this.listSummaries().find((item) => item.slug === slug);
  },

  countImages(slug: string): number {
    const collection = this.getBySlug(slug);
    if (!collection) {
      return 0;
    }
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = ? AND ${VISIBLE_POST_WHERE_SQL}
            `
          )
          .get(collection.id) as { count: number }
      ).count
    );
  },

  listCollectionImages(slug: string, page: number, limit: number): FeedPost[] {
    const collection = this.getBySlug(slug);
    if (!collection) {
      return [];
    }

    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      SELECT
        posts.id,
        posts.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        posts.caption AS caption,
        posts.post_type AS postType,
        posts.source_path AS sourcePath,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        printf('%lld:%lld', images.file_size, round(images.mtime_ms)) AS derivativeSourceVersion,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        posts.sort_timestamp AS sortTimestamp,
        posts.taken_at AS takenAt,
        1 AS isSaved,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM collection_items
      INNER JOIN posts ON posts.id = collection_items.post_id
      INNER JOIN folders ON folders.id = posts.folder_id
      JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
      JOIN images ON images.id = post_items.image_id
      LEFT JOIN places ON places.id = posts.place_id
      WHERE collection_items.collection_id = ? AND ${VISIBLE_POST_WHERE_SQL}
      ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
      LIMIT ? OFFSET ?
      `
    ).all(collection.id, limit, offset) as unknown as FeedPost[];

    return postRepository.hydratePostItems(posts, { maxItemsPerPost: 1, includeExif: false });
  },

  listImages(slug: string, page: number, limit: number): FeedPost[] {
    return this.listCollectionImages(slug, page, limit);
  },

  isImageSaved(postId: number): boolean {
    const defaultCollection = this.ensureDefaultCollection();
    return Number(
      (
        database
          .prepare('SELECT COUNT(*) AS count FROM collection_items WHERE collection_id = ? AND post_id = ?')
          .get(defaultCollection.id, postId) as { count: number }
      ).count
    ) > 0;
  },

  saveToDefault(postId: number): CollectionRecord {
    const defaultCollection = this.ensureDefaultCollection();
    this.addItem(defaultCollection.id, postId);
    return defaultCollection;
  },

  unsaveEverywhere(postId: number): void {
    database.prepare('DELETE FROM collection_items WHERE post_id = ?').run(postId);
  },

  addImage(slug: string, postId: number): CollectionRecord | undefined {
    const collection = this.getBySlug(slug);
    if (!collection) {
      return undefined;
    }
    this.addItem(collection.id, postId);
    return collection;
  },

  removeImage(slug: string, postId: number): CollectionRecord {
    const collection = this.getBySlug(slug);
    if (!collection) {
      throw new Error(`Collection not found: ${slug}`);
    }
    this.removeItem(collection.id, postId);
    return collection;
  },

  addItem(collectionId: number, postId: number): boolean {
    const collection = this.getById(collectionId);
    if (!collection) {
      return false;
    }

    const timestamp = nowIso();
    database.prepare('INSERT OR IGNORE INTO collection_items (collection_id, post_id, created_at) VALUES (?, ?, ?)').run(
      collectionId,
      postId,
      timestamp
    );

    if (collection.is_default === 0) {
      this.repairDefaultMemberships();
    }

    database.prepare('UPDATE collections SET updated_at = ? WHERE id = ?').run(timestamp, collectionId);
    return true;
  },

  removeItem(collectionId: number, postId: number): boolean {
    const collection = this.getById(collectionId);
    if (!collection) {
      return false;
    }

    const timestamp = nowIso();
    database.prepare('DELETE FROM collection_items WHERE collection_id = ? AND post_id = ?').run(collectionId, postId);

    database.prepare('UPDATE collections SET updated_at = ? WHERE id = ?').run(timestamp, collectionId);
    return true;
  },

  toggleDefaultMembership(postId: number): boolean {
    const defaultCollection = this.ensureDefaultCollection();
    const isCurrentlySaved = Number(
      (
        database
          .prepare('SELECT COUNT(*) AS count FROM collection_items WHERE collection_id = ? AND post_id = ?')
          .get(defaultCollection.id, postId) as { count: number }
      ).count
    ) > 0;

    if (isCurrentlySaved) {
      this.removeItem(defaultCollection.id, postId);
      return false;
    }

    this.addItem(defaultCollection.id, postId);
    return true;
  }
};

export const folderShareLinkRepository = {
  create(input: CreateFolderShareLinkInput): FolderShareLinkRecord {
    return this.createLink(input);
  },

  createLink(input: CreateFolderShareLinkInput): FolderShareLinkRecord {
    database
      .prepare(
        `
        INSERT INTO folder_share_links (
          folder_id, token_hash, token_prefix, expires_at, revoked_at, allow_original_downloads, created_at
        )
        VALUES (?, ?, ?, ?, NULL, 0, ?)
        `
      )
      .run(input.folderId, input.tokenHash, input.tokenPrefix, input.expiresAt, nowIso());

    return database
      .prepare('SELECT * FROM folder_share_links WHERE token_hash = ?')
      .get(input.tokenHash) as unknown as FolderShareLinkRecord;
  },

  getById(id: number): FolderShareLinkRecord | undefined {
    return database.prepare('SELECT * FROM folder_share_links WHERE id = ?').get(id) as FolderShareLinkRecord | undefined;
  },

  getByTokenHash(tokenHash: string): FolderShareLinkRecord | undefined {
    return database.prepare('SELECT * FROM folder_share_links WHERE token_hash = ?').get(tokenHash) as FolderShareLinkRecord | undefined;
  },

  listByFolder(folderId: number): FolderShareLinkRecord[] {
    return database
      .prepare('SELECT * FROM folder_share_links WHERE folder_id = ? ORDER BY created_at DESC, id DESC')
      .all(folderId) as unknown as FolderShareLinkRecord[];
  },

  revoke(id: number, folderId: number): FolderShareLinkRecord | undefined {
    return this.revokeLink(folderId, id);
  },

  revokeLink(folderId: number, id: number): FolderShareLinkRecord | undefined {
    const revokedAt = nowIso();
    database
      .prepare(
        `
        UPDATE folder_share_links
        SET revoked_at = ?
        WHERE id = ? AND folder_id = ? AND revoked_at IS NULL
        `
      )
      .run(revokedAt, id, folderId);

    return this.getById(id);
  },

  touchLastUsed(id: number): void {
    database.prepare('UPDATE folder_share_links SET last_used_at = ? WHERE id = ?').run(nowIso(), id);
  }
};

export const folderShareRepository = folderShareLinkRepository;

export const folderSharePasswordRepository = {
  get(folderId: number): FolderSharePasswordRecord | undefined {
    return database
      .prepare('SELECT * FROM folder_share_passwords WHERE folder_id = ?')
      .get(folderId) as FolderSharePasswordRecord | undefined;
  },

  upsert(input: UpsertFolderSharePasswordInput): FolderSharePasswordRecord {
    database.exec('BEGIN TRANSACTION;');
    try {
      database.prepare('UPDATE folders SET share_password_version = share_password_version + 1 WHERE id = ?').run(input.folderId);
      const folder = database.prepare('SELECT share_password_version FROM folders WHERE id = ?').get(input.folderId) as { share_password_version: number } | undefined;
      const version = folder ? folder.share_password_version : 1;

      database
        .prepare(
          `
          INSERT INTO folder_share_passwords (
            folder_id,
            password_hash,
            password_salt,
            version,
            updated_at
          )
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(folder_id) DO UPDATE SET
            password_hash = excluded.password_hash,
            password_salt = excluded.password_salt,
            version = excluded.version,
            updated_at = excluded.updated_at
          `
        )
        .run(input.folderId, input.passwordHash, input.passwordSalt, version, nowIso());

      database.exec('COMMIT;');
      return this.get(input.folderId) as FolderSharePasswordRecord;
    } catch (error) {
      database.exec('ROLLBACK;');
      throw error;
    }
  },

  remove(folderId: number): boolean {
    database.exec('BEGIN TRANSACTION;');
    try {
      database.prepare('UPDATE folders SET share_password_version = share_password_version + 1 WHERE id = ?').run(folderId);
      const result = database.prepare('DELETE FROM folder_share_passwords WHERE folder_id = ?').run(folderId);
      database.exec('COMMIT;');
      return Number(result.changes ?? 0) > 0;
    } catch (error) {
      database.exec('ROLLBACK;');
      throw error;
    }
  }
};

export const collectionConstants = {
  defaultCollectionSlug: DEFAULT_COLLECTION_SLUG,
  defaultCollectionName: DEFAULT_COLLECTION_NAME
} as const;

export const appSettingsRepository = {
  get(key: string): string | null {
    const row = database.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as Pick<AppSettingRecord, 'value'> | undefined;
    return row?.value ?? null;
  },

  getMany(keys: readonly string[]): Map<string, string | null> {
    const result = new Map<string, string | null>();
    if (keys.length === 0) return result;
    const unique = [...new Set(keys)];
    for (const key of unique) result.set(key, null);
    const placeholders = unique.map(() => '?').join(', ');
    const rows = database
      .prepare(`SELECT key, value FROM app_settings WHERE key IN (${placeholders})`)
      .all(...unique) as Array<Pick<AppSettingRecord, 'key' | 'value'>>;
    for (const row of rows) {
      result.set(row.key, row.value);
    }
    return result;
  },

  set(key: string, value: string): void {
    database
      .prepare(
        `
        INSERT INTO app_settings (key, value)
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `
      )
      .run(key, value);
  },

  setMany(entries: { key: string; value: string }[]): void {
    if (entries.length === 0) return;
    const stmt = database.prepare(
      `
      INSERT INTO app_settings (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `
    );
    database.exec('BEGIN');
    try {
      for (const entry of entries) {
        stmt.run(entry.key, entry.value);
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  },

  remove(key: string): void {
    database.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
  },

  applyMutationBatch(batch: { set?: Array<{ key: string; value: string }>; remove?: string[] }): void {
    const setEntries = batch.set ?? [];
    const removeKeys = batch.remove ?? [];
    if (setEntries.length === 0 && removeKeys.length === 0) return;

    const conn = databaseManager.connection;
    withImmediateTransaction(conn, () => {
      const upsertStmt = conn.prepare(
        `
        INSERT INTO app_settings (key, value)
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `
      );
      const deleteStmt = conn.prepare('DELETE FROM app_settings WHERE key = ?');

      for (const entry of setEntries) {
        upsertStmt.run(entry.key, entry.value);
      }

      for (const key of removeKeys) {
        deleteStmt.run(key);
      }
    });
  }
};

export const maintenanceRepository = {
  assertLibraryIndexResetAllowed(): void {
    // Reassigning index IDs would break retained Work and recycle-bin identities.
    // A full identity migration is required before these libraries can be reset.
    if (database.prepare(`SELECT 1 WHERE
      EXISTS (SELECT 1 FROM archive_catalog_local_works) OR
      EXISTS (SELECT 1 FROM work_removals) OR
      EXISTS (SELECT 1 FROM work_removal_paths) OR
      EXISTS (SELECT 1 FROM media_trash_entries)`).get()) {
      throw new RequestInputError(
        '当前图库保留了独立作品身份或回收记录，暂不支持重建索引。请使用普通扫描更新图库；现有作品、回收记录和恢复材料均已保留。',
        'LIBRARY_REBUILD_RETAINED_IDENTITIES'
      );
    }
  },
  resetLibraryIndex(): void {
    this.assertLibraryIndexResetAllowed();
    runInWriteTransaction(databaseManager.connection, 'reset_library_index', () => {
      this.assertLibraryIndexResetAllowed();
      database.exec(`
      UPDATE folders SET avatar_image_id = NULL;
      DELETE FROM likes;
      DELETE FROM collection_items;
      DELETE FROM collections WHERE is_default = 0;
      DELETE FROM folder_share_passwords;
      DELETE FROM folder_share_links;
      DELETE FROM post_items;
      DELETE FROM posts;
      DELETE FROM images;
      DELETE FROM folders;
      DELETE FROM folder_scan_state;
      DELETE FROM scan_runs;
      DELETE FROM app_settings WHERE key IN ('${SHARE_SESSION_SECRET_SETTING_KEY}', '${SCAN_DERIVATIVE_REPAIR_PENDING_SETTING_KEY}', '${LIBRARY_IDENTITY_SETTING_KEY}') OR key LIKE '${SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX}%';
      DELETE FROM sqlite_sequence WHERE name IN ('folders', 'images', 'posts', 'scan_runs');
      `);
      if (tableExists(databaseManager.connection, 'storage_volumes')) {
        databaseManager.connection.prepare('UPDATE storage_volumes SET identity_meta_json = NULL').run();
      }
    });
    invalidateGalleryStatisticsCache();
    clearReelSourceVersionCache();
    notifyLibraryIndexReset(databaseManager.connection);
  }
};

export const folderScanStateRepository = {
  getAll(): FolderScanStateRecord[] {
    return database.prepare('SELECT * FROM folder_scan_state ORDER BY folder_path ASC').all() as unknown as FolderScanStateRecord[];
  },

  getAllByVolume(volumeId: number): FolderScanStateRecord[] {
    if (!tableHasColumn(database, 'folder_scan_state', 'volume_id')) {
      return volumeId === PRIMARY_VOLUME_ID ? this.getAll() : [];
    }
    return database
      .prepare('SELECT * FROM folder_scan_state WHERE volume_id = ? ORDER BY folder_path ASC')
      .all(volumeId) as unknown as FolderScanStateRecord[];
  },

  upsert(input: UpsertFolderScanStateInput): void {
    const normalizedFolderPath = normalizePath(input.folderPath);
    const volumeId = input.volumeId ?? PRIMARY_VOLUME_ID;
    if (tableHasColumn(database, 'folder_scan_state', 'volume_id')) {
      database
        .prepare(
          `
          INSERT INTO folder_scan_state (folder_path, signature, file_count, max_mtime_ms, total_size, volume_id, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(folder_path) DO UPDATE SET
            signature = excluded.signature,
            file_count = excluded.file_count,
            max_mtime_ms = excluded.max_mtime_ms,
            total_size = excluded.total_size,
            volume_id = excluded.volume_id,
            updated_at = excluded.updated_at
          `
        )
        .run(normalizedFolderPath, input.signature, input.fileCount, input.maxMtimeMs, input.totalSize, volumeId, nowIso());
      return;
    }
    database
      .prepare(
        `
        INSERT INTO folder_scan_state (folder_path, signature, file_count, max_mtime_ms, total_size, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(folder_path) DO UPDATE SET
          signature = excluded.signature,
          file_count = excluded.file_count,
          max_mtime_ms = excluded.max_mtime_ms,
          total_size = excluded.total_size,
          updated_at = excluded.updated_at
        `
      )
      .run(normalizedFolderPath, input.signature, input.fileCount, input.maxMtimeMs, input.totalSize, nowIso());
  },

  delete(folderPath: string): number {
    const result = database.prepare('DELETE FROM folder_scan_state WHERE folder_path = ?').run(normalizePath(folderPath));
    return Number(result.changes ?? 0);
  },

  deleteTree(folderPath: string): number {
    const normalizedFolderPath = normalizePath(folderPath);
    const result = database
      .prepare('DELETE FROM folder_scan_state WHERE folder_path = ? OR folder_path LIKE ?')
      .run(normalizedFolderPath, `${normalizedFolderPath}/%`);
    return Number(result.changes ?? 0);
  },

  deleteMissing(activeFolderPaths: string[], volumeId?: number): number {
    const useVolumeFilter = volumeId !== undefined && tableHasColumn(database, 'folder_scan_state', 'volume_id');
    if (activeFolderPaths.length === 0) {
      const result = useVolumeFilter
        ? database.prepare('DELETE FROM folder_scan_state WHERE volume_id = ?').run(volumeId)
        : database.prepare('DELETE FROM folder_scan_state').run();
      return Number(result.changes ?? 0);
    }

    const activeSet = new Set(activeFolderPaths.map((folderPath) => normalizePath(folderPath)));
    const existingRows = (
      useVolumeFilter
        ? database.prepare('SELECT folder_path FROM folder_scan_state WHERE volume_id = ?').all(volumeId)
        : database.prepare('SELECT folder_path FROM folder_scan_state').all()
    ) as Array<{ folder_path: string }>;
    const toDelete = existingRows
      .map((row) => row.folder_path)
      .filter((folderPath) => !activeSet.has(normalizePath(folderPath)));
    if (toDelete.length === 0) {
      return 0;
    }

    let totalDeleted = 0;
    for (let i = 0; i < toDelete.length; i += 500) {
      const chunk = toDelete.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(', ');
      const result = useVolumeFilter
        ? database
            .prepare(`DELETE FROM folder_scan_state WHERE volume_id = ? AND folder_path IN (${placeholders})`)
            .run(volumeId, ...chunk)
        : database
            .prepare(`DELETE FROM folder_scan_state WHERE folder_path IN (${placeholders})`)
            .run(...chunk);
      totalDeleted += Number(result.changes ?? 0);
    }
    return totalDeleted;
  }
};

export const SCAN_RUNS_DEFAULT_RETENTION_LIMIT = 200;

export const scanRunRepository = {
  start(options: { volumeId?: number | null } = {}): number {
    const startedAt = nowIso();
    if (tableHasColumn(database, 'scan_runs', 'volume_id')) {
      const result = database
        .prepare('INSERT INTO scan_runs (started_at, status, scanned_files, new_files, updated_files, removed_files, volume_id) VALUES (?, ?, 0, 0, 0, 0, ?)')
        .run(startedAt, 'running', options.volumeId ?? null);
      return Number(result.lastInsertRowid);
    }
    const result = database
      .prepare('INSERT INTO scan_runs (started_at, status, scanned_files, new_files, updated_files, removed_files) VALUES (?, ?, 0, 0, 0, 0)')
      .run(startedAt, 'running');

    return Number(result.lastInsertRowid);
  },

  finish(runId: number, input: Omit<ScanRunRecord, 'id' | 'started_at'>): void {
    const hasVolumeCols =
      tableHasColumn(database, 'scan_runs', 'volume_id') &&
      tableHasColumn(database, 'scan_runs', 'volume_summary_json');
    if (hasVolumeCols) {
      database.prepare(
        `
        UPDATE scan_runs
        SET finished_at = ?, status = ?, scanned_files = ?, new_files = ?, updated_files = ?, removed_files = ?, error_text = ?, warning_count = ?, warning_text = ?, volume_id = COALESCE(?, volume_id), volume_summary_json = ?
        WHERE id = ?
        `
      ).run(
        input.finished_at,
        input.status,
        input.scanned_files,
        input.new_files,
        input.updated_files,
        input.removed_files,
        input.error_text,
        input.warning_count ?? 0,
        input.warning_text ?? null,
        input.volume_id ?? null,
        input.volume_summary_json ?? null,
        runId
      );
      try {
        this.pruneOldRuns();
      } catch {
        // Best-effort retention pruning must never fail scan completion.
      }
      return;
    }
    database.prepare(
      `
      UPDATE scan_runs
      SET finished_at = ?, status = ?, scanned_files = ?, new_files = ?, updated_files = ?, removed_files = ?, error_text = ?, warning_count = ?, warning_text = ?
      WHERE id = ?
      `
    ).run(
      input.finished_at,
      input.status,
      input.scanned_files,
      input.new_files,
      input.updated_files,
      input.removed_files,
      input.error_text,
      input.warning_count ?? 0,
      input.warning_text ?? null,
      runId
    );
    try {
      this.pruneOldRuns();
    } catch {
      // Best-effort retention pruning must never fail scan completion.
    }
  },

  pruneOldRuns(options: { maxRetained?: number; db?: DatabaseSync } = {}): number {
    const conn = options.db ?? databaseManager.connection;
    const rawMax = options.maxRetained;
    const maxRetained = Math.max(
      1,
      Math.trunc(typeof rawMax === 'number' && Number.isFinite(rawMax) ? rawMax : SCAN_RUNS_DEFAULT_RETENTION_LIMIT)
    );
    // O(log N) PK-index short-circuit: avoid write transactions when row count is already within budget.
    const overflowProbe = conn
      .prepare('SELECT id FROM scan_runs ORDER BY id DESC LIMIT 1 OFFSET ?')
      .get(maxRetained) as { id?: number } | undefined;
    if (!overflowProbe) {
      return 0;
    }

    const hasVolumeId = tableHasColumn(conn, 'scan_runs', 'volume_id');
    const hasWarningCount = tableHasColumn(conn, 'scan_runs', 'warning_count');
    const perVolumeLatestSql = hasVolumeId
      ? `SELECT MAX(id) FROM scan_runs WHERE finished_at IS NOT NULL AND status IN ('completed', 'completed_with_errors') GROUP BY COALESCE(volume_id, -1) HAVING MAX(id) IS NOT NULL`
      : `SELECT id FROM (SELECT id FROM scan_runs WHERE finished_at IS NOT NULL AND status IN ('completed', 'completed_with_errors') ORDER BY id DESC LIMIT 1)`;
    const issueFilterSql = hasWarningCount
      ? `status IN ('failed', 'completed_with_errors', 'skipped_unavailable') OR (status = 'completed' AND COALESCE(warning_count, 0) > 0)`
      : `status IN ('failed', 'completed_with_errors', 'skipped_unavailable')`;

    let deleted = 0;
    const execute = () => {
      const result = conn
        .prepare(
          `DELETE FROM scan_runs
           WHERE finished_at IS NOT NULL
             AND status <> 'running'
             AND id NOT IN (
               SELECT id FROM (SELECT id FROM scan_runs ORDER BY id DESC LIMIT ?)
               UNION
               SELECT id FROM (SELECT id FROM scan_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1)
               UNION
               ${perVolumeLatestSql}
               UNION
               SELECT id FROM (
                 SELECT id FROM scan_runs
                 WHERE finished_at IS NOT NULL AND (${issueFilterSql})
                 ORDER BY id DESC
                 LIMIT 10
               )
             )`
        )
        .run(maxRetained);
      deleted = Number(result.changes ?? 0);
      if (deleted > 0 && tableExists(conn, 'app_settings')) {
        conn
          .prepare(
            `DELETE FROM app_settings
             WHERE substr(key, 1, length(?)) = ?
               AND NOT EXISTS (
                 SELECT 1 FROM scan_runs
                 WHERE (? || scan_runs.id) = app_settings.key
               )`
          )
          .run(SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX, SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX, SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX);
      }
    };
    if (conn.isTransaction) {
      execute();
    } else {
      withImmediateTransaction(conn, execute);
    }
    return deleted;
  },

  getById(id: number): ScanRunRecord | undefined {
    return database.prepare('SELECT * FROM scan_runs WHERE id = ?').get(id) as ScanRunRecord | undefined;
  },

  latest(): ScanRunRecord | undefined {
    return database.prepare('SELECT * FROM scan_runs ORDER BY id DESC LIMIT 1').get() as ScanRunRecord | undefined;
  },

  latestCompleted(): ScanRunRecord | undefined {
    return database
      .prepare('SELECT * FROM scan_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1')
      .get() as ScanRunRecord | undefined;
  },

  recoverInterrupted(): number {
    const result = database.prepare(`
      UPDATE scan_runs
      SET finished_at = ?, status = 'failed', error_text = 'Scan interrupted by server restart. Run a scan to continue.'
      WHERE finished_at IS NULL AND status = 'running'
    `).run(nowIso());
    return Number(result.changes ?? 0);
  },

  recentIssues(): ScanRunRecord[] {
    return database.prepare(`
      SELECT issues.* FROM (
        SELECT * FROM scan_runs
        WHERE finished_at IS NOT NULL
          AND (
            status IN ('failed', 'completed_with_errors', 'skipped_unavailable')
            OR (status = 'completed' AND COALESCE(warning_count, 0) > 0)
          )
        ORDER BY id DESC
        LIMIT 10
      ) AS issues
      WHERE NOT EXISTS (
        SELECT 1 FROM app_settings
        WHERE key = ? || issues.id
          AND value = issues.started_at || '/' || issues.finished_at
      )
      ORDER BY issues.id DESC
    `).all(SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX) as unknown as ScanRunRecord[];
  },

  acknowledgeIssues(results: Pick<ScanRunRecord, 'id' | 'started_at' | 'finished_at'>[]): void {
    if (results.length === 0) {
      return;
    }
    withImmediateTransaction(databaseManager.connection, () => {
      databaseManager.connection.prepare(`
        INSERT INTO app_settings (key, value)
        SELECT ? || scan_runs.id, scan_runs.started_at || '/' || scan_runs.finished_at
        FROM scan_runs
        JOIN json_each(?) AS requested
          ON scan_runs.id = json_extract(requested.value, '$.id')
          AND scan_runs.started_at = json_extract(requested.value, '$.started_at')
          AND scan_runs.finished_at = json_extract(requested.value, '$.finished_at')
        WHERE scan_runs.finished_at IS NOT NULL
          AND (
            scan_runs.status IN ('failed', 'completed_with_errors', 'skipped_unavailable')
            OR (scan_runs.status = 'completed' AND COALESCE(scan_runs.warning_count, 0) > 0)
          )
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX, JSON.stringify(results));
    });
  }
};
