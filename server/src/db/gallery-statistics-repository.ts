import type { DatabaseSync } from 'node:sqlite';
import { databaseManager } from './database.js';
import { createUnchangedReadCache } from './unchanged-read-cache.js';
import { VISIBLE_POST_WHERE_SQL } from './repositories.js';
import {
  buildUniqueLegacyPostIdSubquerySql,
  canUseLegacyWorkVisibilitySql
} from './work-visibility-predicate.js';

/** Public, unfiltered gallery facts. Counts identities, never directory or Post aliases. */
export interface GalleryStatistics {
  creators: number;
  works: number;
  photos: number;
}

const readUnchanged = createUnchangedReadCache<GalleryStatistics>();

export function getGalleryStatistics(db: DatabaseSync = databaseManager.connection): GalleryStatistics {
  return readUnchanged(db, () => {
    const legacySupport = canUseLegacyWorkVisibilitySql(db);
    const legacyPostSubquerySql = buildUniqueLegacyPostIdSubquerySql('copy', 'local', 'work', {
      includeVolumeCheck: legacySupport.hasVolumeId
    });
    const result = db.prepare(`
      WITH visible_posts AS MATERIALIZED (
        SELECT posts.id, posts.folder_id${legacySupport.hasVolumeId ? ', folders.volume_id AS folder_volume_id' : ''} FROM posts JOIN folders ON folders.id=posts.folder_id
        WHERE ${VISIBLE_POST_WHERE_SQL}
      ), gallery_owners AS (
        -- Same identity eligibility as listFolderCandidates: an offline explicit
        -- primary retains its creator card and explanation, but adds no media.
        SELECT gallery_folder_id, MIN(creator_id) AS creator_id
        FROM archive_catalog_local_creator_folders local
        WHERE match_status='matched' AND creator_id IS NOT NULL
          AND (is_active=1 OR EXISTS (
            SELECT 1 FROM archive_catalog_works work
            JOIN archive_catalog_local_works copy ON copy.id=work.primary_local_work_id
            WHERE copy.local_creator_folder_id=local.id
              AND NOT EXISTS (SELECT 1 FROM work_removals removed WHERE removed.work_id=work.id)))
        GROUP BY gallery_folder_id HAVING COUNT(DISTINCT creator_id)=1
      ), visible_creators AS (
        SELECT DISTINCT creators.id
        FROM gallery_owners owner
        JOIN archive_catalog_creators creators ON creators.id=owner.creator_id AND creators.is_active=1
        JOIN folders ON folders.id=owner.gallery_folder_id AND folders.role='normal'
        WHERE EXISTS (SELECT 1 FROM visible_posts WHERE folder_id=folders.id)
          OR EXISTS (
            SELECT 1 FROM archive_catalog_works work
            JOIN archive_catalog_local_works copy ON copy.id=work.primary_local_work_id
            JOIN archive_catalog_local_creator_folders local ON local.id=copy.local_creator_folder_id
            WHERE local.gallery_folder_id=folders.id
              AND NOT EXISTS (SELECT 1 FROM work_removals removed WHERE removed.work_id=work.id))
      ), local_copies AS MATERIALIZED (
        SELECT work.id AS work_id, work.creator_id, work.primary_local_work_id,
          copy.id AS local_id, copy.is_active AS copy_active, copy.match_status AS copy_match,
          local.is_active AS folder_active, local.match_status AS folder_match,
          local.creator_id AS owner_id, local.gallery_folder_id,
          ${legacySupport.hasVolumeId ? 'local.volume_id AS local_volume_id,' : ''}
          posts.id AS post_id, posts.folder_id AS post_folder_id
        FROM archive_catalog_works work
        JOIN visible_creators creators ON creators.id=work.creator_id
        CROSS JOIN archive_catalog_local_works copy ON copy.work_id=work.id
        CROSS JOIN archive_catalog_local_creator_folders local ON local.id=copy.local_creator_folder_id
        LEFT JOIN posts ON posts.id=COALESCE(copy.post_id, (
          -- Shared read-only legacy linkage: exact indexed source path on the same
          -- creator folder & storage volume, unambiguous across competing Posts/copies.
          ${legacyPostSubquerySql}))
        WHERE NOT EXISTS (SELECT 1 FROM work_removals removed WHERE removed.work_id=work.id)
      ), viable_copies AS MATERIALIZED (
        -- Determine eligibility before counting alternatives. A missing Post,
        -- stale copy or mismatched owner must not make a sole usable copy ambiguous.
        SELECT copy.work_id, copy.post_id, copy.local_id, copy.primary_local_work_id,
          COUNT(*) OVER (PARTITION BY copy.work_id) AS viable_copy_count
        FROM local_copies copy
        JOIN visible_posts ON visible_posts.id=copy.post_id
        WHERE copy.copy_active=1 AND copy.folder_active=1
          AND copy.copy_match='matched' AND copy.folder_match='matched'
          AND copy.owner_id=copy.creator_id AND copy.post_folder_id=copy.gallery_folder_id
          ${legacySupport.hasVolumeId ? 'AND copy.local_volume_id=visible_posts.folder_volume_id' : ''}
          AND NOT EXISTS (
            SELECT 1 FROM archive_catalog_local_creator_folders other
            WHERE other.gallery_folder_id=copy.gallery_folder_id AND other.is_active=1
              AND other.match_status='matched' AND other.creator_id IS NOT NULL
              AND other.creator_id<>copy.creator_id)
      ), selected_copies AS MATERIALIZED (
        SELECT work_id, post_id FROM viable_copies
        -- An explicit unavailable primary remains authoritative; never promote a secondary.
        WHERE primary_local_work_id=local_id
          OR (primary_local_work_id IS NULL AND viable_copy_count=1)
      ), selected_posts AS (
        -- Each Work selected at most one copy. Legacy paths can link several Works to one Post.
        SELECT post_id, COUNT(*) AS work_count FROM selected_copies GROUP BY post_id
      ), post_counts AS MATERIALIZED (
        -- post_items.image_id is unique across Posts. SUM gives NULL for no eligible
        -- media and zero for video-only Posts, without storing every media row.
        SELECT selected.work_count, (
          SELECT SUM(media.media_type='image')
          FROM post_items item
          CROSS JOIN images media ON media.id=item.image_id
          WHERE item.post_id=selected.post_id
            AND media.is_deleted=0 AND media.is_trashed=0 AND media.media_type IN ('image','video')
            -- Check for any active trash once before doing per-image lookups.
            AND (NOT EXISTS (SELECT 1 FROM media_trash_entries WHERE active=1)
              OR NOT EXISTS (SELECT 1 FROM media_trash_entries trash WHERE trash.image_id=media.id AND trash.active=1))
            -- Normalize separators only for paths that might contain an excluded directory.
            AND (instr(media.relative_path,'_未支持格式原件')=0
              OR instr('/' || replace(media.relative_path,char(92),'/'),'/_未支持格式原件/')=0)
            AND (instr(media.relative_path,'.local-admission-attachments')=0
              OR instr('/' || replace(media.relative_path,char(92),'/'),'/.local-admission-attachments/')=0)
        ) AS photos
        FROM selected_posts selected
      )
      SELECT (SELECT COUNT(*) FROM visible_creators) AS creators,
        COALESCE(SUM(work_count),0) AS works,
        COALESCE(SUM(photos),0) AS photos
      FROM post_counts WHERE photos IS NOT NULL
    `).get() as unknown as GalleryStatistics;
    return { creators: Number(result.creators), works: Number(result.works), photos: Number(result.photos) };
  });
}
