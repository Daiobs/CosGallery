import type { DatabaseSync } from 'node:sqlite';
import { registerLibraryIndexResetHook } from '../db/library-reset-hooks.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  buildUniqueLegacyPostIdSubquerySql,
  canUseLegacyWorkVisibilitySql
} from '../db/work-visibility-predicate.js';

export interface PostToWorkResolution {
  readonly workId: number;
  readonly creatorId: number;
  readonly explicit: boolean;
}

export interface VisibleWorkProjectionMeta {
  readonly workId: number;
  readonly creatorId: number;
  readonly effectiveRating: 'R15' | 'R18' | null;
  readonly creatorPreference: 'liked' | 'kept' | null;
  readonly galleryLabels: readonly string[];
  readonly primaryPostId: number;
  readonly sortTimestamp: number;
}

export interface VisibleWorkPostProjection {
  readonly postToWork: ReadonlyMap<number, PostToWorkResolution>;
  readonly workToPostIds: ReadonlyMap<number, readonly number[]>;
  readonly workMeta: ReadonlyMap<number, VisibleWorkProjectionMeta>;
  readonly postSortTimestamp: ReadonlyMap<number, number>;
}

const COVER_FILENAMES = ['cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp', 'cover.avif', 'cover.gif'] as const;
const COVER_FILENAME_SQL = COVER_FILENAMES.map((name) => `'${name}'`).join(', ');

/**
 * Zero-clone immutable read cache keyed by SQLite `(total_changes, data_version, schema_version)`.
 * Bypasses and invalidates inside open transactions so uncommitted mutations never leak.
 * Unlike `createUnchangedReadCache`, returned snapshots MUST be treated as deeply immutable,
 * eliminating multi-millisecond `structuredClone` overhead on large projections.
 */
export function createReadonlyUnchangedCache<T>() {
  const entries = new WeakMap<DatabaseSync, { version: string; value: T }>();
  const getVersion = (db: DatabaseSync): string =>
    JSON.stringify(
      db
        .prepare(
          `SELECT total_changes() AS changes, data_version, schema_version
           FROM pragma_data_version, pragma_schema_version`
        )
        .get()
    );

  registerLibraryIndexResetHook((db) => {
    entries.delete(db);
  });

  return {
    get(db: DatabaseSync, read: () => T): T {
      if ((db as DatabaseSync & { isTransaction?: boolean }).isTransaction !== false) {
        entries.delete(db);
        return read();
      }
      const before = getVersion(db);
      const cached = entries.get(db);
      if (cached && cached.version === before) {
        return cached.value;
      }
      const value = read();
      if (before === getVersion(db)) {
        entries.set(db, { version: before, value });
      } else {
        entries.delete(db);
      }
      return value;
    },
    delete(db: DatabaseSync): void {
      entries.delete(db);
    }
  };
}

function indexExists(db: DatabaseSync, indexName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'index' AND name = ? LIMIT 1")
    .get(indexName) as { ok?: number } | undefined;
  return Boolean(row?.ok);
}

const EMPTY_PROJECTION: VisibleWorkPostProjection = {
  postToWork: new Map(),
  workToPostIds: new Map(),
  workMeta: new Map(),
  postSortTimestamp: new Map()
};

const EMPTY_VIDEO_SET: ReadonlySet<number> = new Set();

const workPostProjectionCache = createReadonlyUnchangedCache<VisibleWorkPostProjection>();
const visibleVideoPostIdsCache = createReadonlyUnchangedCache<ReadonlySet<number>>();

function buildNotExplicitFolderCoverSql(postAlias: string): string {
  return `NOT EXISTS (
    SELECT 1
    FROM post_items AS cover_items
    INNER JOIN images AS cover_images ON cover_images.id = cover_items.image_id
    WHERE cover_items.post_id = ${postAlias}.id
      AND cover_items.position = 1
      AND cover_images.folder_id = ${postAlias}.folder_id
      AND LOWER(cover_images.filename) IN (${COVER_FILENAME_SQL})
  )`;
}

function buildVisibleWorkPostProjection(db: DatabaseSync): VisibleWorkPostProjection {
  const support = canUseLegacyWorkVisibilitySql(db);
  if (
    !support.hasCatalogTables ||
    !tableExists(db, 'archive_catalog_creators') ||
    !tableExists(db, 'posts') ||
    !tableExists(db, 'folders') ||
    !tableExists(db, 'post_items') ||
    !tableExists(db, 'images')
  ) {
    return EMPTY_PROJECTION;
  }

  const hasRemovalsTable = tableExists(db, 'work_removals');
  const hasFolderRole = tableHasColumn(db, 'folders', 'role');
  const hasWorkContentRating = tableHasColumn(db, 'archive_catalog_works', 'content_rating');
  const hasCreatorEffectiveRating = tableHasColumn(db, 'archive_catalog_creators', 'effective_rating');
  const hasCreatorPreference = tableHasColumn(db, 'archive_catalog_creators', 'preference');
  const hasGalleryLabelsTable = tableExists(db, 'archive_catalog_creator_gallery_labels');
  const hasPostTakenAt = tableHasColumn(db, 'posts', 'taken_at');

  const removalClause = hasRemovalsTable
    ? 'AND NOT EXISTS (SELECT 1 FROM work_removals wr WHERE wr.work_id = w.id)'
    : '';
  const folderRoleClause = hasFolderRole ? "AND gf.role = 'normal'" : '';
  const ratingExpr =
    hasWorkContentRating && hasCreatorEffectiveRating
      ? 'COALESCE(w.content_rating, c.effective_rating)'
      : hasCreatorEffectiveRating
        ? 'c.effective_rating'
        : hasWorkContentRating
          ? 'w.content_rating'
          : 'NULL';
  const preferenceExpr = hasCreatorPreference ? 'c.preference' : 'NULL';
  const postTimeExpr = hasPostTakenAt ? 'COALESCE(p.taken_at, p.sort_timestamp)' : 'p.sort_timestamp';

  // Load creator gallery labels in one fast small scan (~220 rows).
  const labelsByCreator = new Map<number, string[]>();
  if (hasGalleryLabelsTable) {
    const labelRows = db
      .prepare('SELECT creator_id AS creatorId, label FROM archive_catalog_creator_gallery_labels ORDER BY creator_id, label')
      .all() as Array<{ creatorId: number; label: string }>;
    for (const row of labelRows) {
      const list = labelsByCreator.get(row.creatorId);
      if (list) {
        list.push(row.label);
      } else {
        labelsByCreator.set(row.creatorId, [row.label]);
      }
    }
  }

  // Unique matched gallery folder owners to avoid ambiguous physical directories (matches CANONICAL_CREATOR_FOLDER_IDS_SQL).
  const ambiguousFolderIds = new Set<number>();
  const folderOwnerCounts = db
    .prepare(
      `SELECT gallery_folder_id AS folderId
       FROM archive_catalog_local_creator_folders
       WHERE is_active = 1 AND match_status = 'matched' AND creator_id IS NOT NULL AND gallery_folder_id IS NOT NULL
       GROUP BY gallery_folder_id
       HAVING COUNT(DISTINCT creator_id) > 1`
    )
    .all() as Array<{ folderId: number }>;
  for (const row of folderOwnerCounts) {
    ambiguousFolderIds.add(Number(row.folderId));
  }

  interface RawWorkPostRow {
    workId: number;
    creatorId: number;
    postId: number;
    galleryFolderId: number;
    localWorkId: number;
    primaryLocalWorkId: number | null;
    effectiveRating: string | null;
    creatorPreference: string | null;
    sortTimestamp: number;
    isExplicit: number;
  }

  // 1. Explicit lw.post_id bindings.
  const explicitRows = db
    .prepare(
      `SELECT
         lw.work_id AS workId,
         w.creator_id AS creatorId,
         lw.post_id AS postId,
         p.folder_id AS galleryFolderId,
         lw.id AS localWorkId,
         w.primary_local_work_id AS primaryLocalWorkId,
         ${ratingExpr} AS effectiveRating,
         ${preferenceExpr} AS creatorPreference,
         ${postTimeExpr} AS sortTimestamp,
         1 AS isExplicit
       FROM archive_catalog_local_works lw
       INNER JOIN archive_catalog_works w ON w.id = lw.work_id
       INNER JOIN archive_catalog_creators c ON c.id = w.creator_id
       INNER JOIN archive_catalog_local_creator_folders f ON f.id = lw.local_creator_folder_id
       INNER JOIN posts p ON p.id = lw.post_id
       INNER JOIN folders gf ON gf.id = p.folder_id
       WHERE lw.post_id IS NOT NULL
         AND lw.is_active = 1
         AND lw.match_status = 'matched'
         AND lw.work_id IS NOT NULL
         AND f.is_active = 1
         AND f.match_status = 'matched'
         AND f.creator_id = w.creator_id
         AND p.is_deleted = 0
         AND p.is_trashed = 0
         ${folderRoleClause}
         AND ${buildNotExplicitFolderCoverSql('p')}
         AND (w.primary_local_work_id IS NULL OR w.primary_local_work_id = lw.id)
         ${removalClause}`
    )
    .all() as unknown as RawWorkPostRow[];

  // 2. Historical post_id IS NULL copies resolved strictly via shared work-visibility-predicate.ts.
  const legacySubquery = buildUniqueLegacyPostIdSubquerySql('lw', 'f', 'w', {
    includeVolumeCheck: support.hasVolumeId
  });
  const legacyRows = db
    .prepare(
      `WITH legacy_resolved AS MATERIALIZED (
         SELECT
           lw.work_id AS workId,
           w.creator_id AS creatorId,
           (${legacySubquery}) AS postId,
           lw.id AS localWorkId,
           w.primary_local_work_id AS primaryLocalWorkId,
           ${ratingExpr} AS effectiveRating,
           ${preferenceExpr} AS creatorPreference
         FROM archive_catalog_local_works lw
         INNER JOIN archive_catalog_works w ON w.id = lw.work_id
         INNER JOIN archive_catalog_creators c ON c.id = w.creator_id
         INNER JOIN archive_catalog_local_creator_folders f ON f.id = lw.local_creator_folder_id
         WHERE lw.post_id IS NULL
           AND lw.is_active = 1
           AND lw.match_status = 'matched'
           AND lw.work_id IS NOT NULL
           AND f.is_active = 1
           AND f.match_status = 'matched'
           AND f.creator_id = w.creator_id
           AND (w.primary_local_work_id IS NULL OR w.primary_local_work_id = lw.id)
           ${removalClause}
       )
       SELECT
         lr.workId,
         lr.creatorId,
         lr.postId,
         p.folder_id AS galleryFolderId,
         lr.localWorkId,
         lr.primaryLocalWorkId,
         lr.effectiveRating,
         lr.creatorPreference,
         ${postTimeExpr} AS sortTimestamp,
         0 AS isExplicit
       FROM legacy_resolved lr
       INNER JOIN posts p ON p.id = lr.postId
       INNER JOIN folders gf ON gf.id = p.folder_id
       WHERE lr.postId IS NOT NULL
         AND p.is_deleted = 0
         AND p.is_trashed = 0
         ${folderRoleClause}
         AND ${buildNotExplicitFolderCoverSql('p')}`
    )
    .all() as unknown as RawWorkPostRow[];

  const postToWork = new Map<number, PostToWorkResolution>();
  const ambiguousPosts = new Set<number>();
  const postSortTimestamp = new Map<number, number>();
  const workPostsAccumulator = new Map<
    number,
    {
      creatorId: number;
      effectiveRating: 'R15' | 'R18' | null;
      creatorPreference: 'liked' | 'kept' | null;
      posts: Array<{ postId: number; sortTimestamp: number; isPrimary: boolean; isExplicit: boolean }>;
    }
  >();

  const ingestRow = (row: RawWorkPostRow) => {
    const postId = Number(row.postId);
    const workId = Number(row.workId);
    const creatorId = Number(row.creatorId);
    const galleryFolderId = Number(row.galleryFolderId);
    if (!Number.isInteger(postId) || postId <= 0 || !Number.isInteger(workId) || workId <= 0) {
      return;
    }
    if (ambiguousFolderIds.has(galleryFolderId)) {
      return;
    }

    const explicit = row.isExplicit === 1;
    const existing = postToWork.get(postId);
    if (existing) {
      if (existing.workId !== workId) {
        if (explicit && !existing.explicit) {
          postToWork.set(postId, { workId, creatorId, explicit: true });
        } else if (!explicit && existing.explicit) {
          return;
        } else {
          // Ambiguous two-work claim on the same post: fail closed.
          ambiguousPosts.add(postId);
          postToWork.delete(postId);
          return;
        }
      } else if (explicit && !existing.explicit) {
        postToWork.set(postId, { workId, creatorId, explicit: true });
      }
    } else if (!ambiguousPosts.has(postId)) {
      postToWork.set(postId, { workId, creatorId, explicit });
    } else {
      return;
    }

    const sortTimestamp = Number(row.sortTimestamp ?? 0);
    postSortTimestamp.set(postId, sortTimestamp);

    const rating = row.effectiveRating === 'R15' || row.effectiveRating === 'R18' ? row.effectiveRating : null;
    const pref = row.creatorPreference === 'liked' || row.creatorPreference === 'kept' ? row.creatorPreference : null;
    const isPrimary = row.primaryLocalWorkId !== null && Number(row.primaryLocalWorkId) === Number(row.localWorkId);

    let entry = workPostsAccumulator.get(workId);
    if (!entry) {
      entry = {
        creatorId,
        effectiveRating: rating,
        creatorPreference: pref,
        posts: []
      };
      workPostsAccumulator.set(workId, entry);
    }
    if (!entry.posts.some((item) => item.postId === postId)) {
      entry.posts.push({ postId, sortTimestamp, isPrimary, isExplicit: explicit });
    }
  };

  for (const row of explicitRows) ingestRow(row);
  for (const row of legacyRows) ingestRow(row);

  const workToPostIds = new Map<number, readonly number[]>();
  const workMeta = new Map<number, VisibleWorkProjectionMeta>();

  for (const [workId, acc] of workPostsAccumulator) {
    const validPosts = acc.posts.filter((item) => {
      const mapping = postToWork.get(item.postId);
      return mapping !== undefined && mapping.workId === workId;
    });
    if (validPosts.length === 0) {
      continue;
    }
    validPosts.sort(
      (a, b) =>
        Number(b.isPrimary) - Number(a.isPrimary) ||
        Number(b.isExplicit) - Number(a.isExplicit) ||
        b.sortTimestamp - a.sortTimestamp ||
        b.postId - a.postId
    );
    const postIds = Object.freeze(validPosts.map((item) => item.postId));
    workToPostIds.set(workId, postIds);
    const primary = validPosts[0]!;
    workMeta.set(
      workId,
      Object.freeze({
        workId,
        creatorId: acc.creatorId,
        effectiveRating: acc.effectiveRating,
        creatorPreference: acc.creatorPreference,
        galleryLabels: Object.freeze([...(labelsByCreator.get(acc.creatorId) ?? [])]),
        primaryPostId: primary.postId,
        sortTimestamp: primary.sortTimestamp
      })
    );
  }

  return Object.freeze({
    postToWork,
    workToPostIds,
    workMeta,
    postSortTimestamp
  });
}

export function getVisibleWorkPostProjection(db: DatabaseSync): VisibleWorkPostProjection {
  return workPostProjectionCache.get(db, () => buildVisibleWorkPostProjection(db));
}

/**
 * Returns the set of readable visible post IDs containing at least one live (non-deleted,
 * non-trashed, non-active-media-trash) video, using `idx_images_media_visible_sort` once
 * (avoiding the >45s correlated `EXISTS` SQLite planner cliff).
 */
export function getVisibleVideoPostIds(db: DatabaseSync): ReadonlySet<number> {
  return visibleVideoPostIdsCache.get(db, () => {
    if (!tableExists(db, 'images') || !tableExists(db, 'post_items') || !tableExists(db, 'posts')) {
      return EMPTY_VIDEO_SET;
    }
    const useVideoIndex = indexExists(db, 'idx_images_media_visible_sort');
    const hasMediaTrash = tableExists(db, 'media_trash_entries');
    const trashClause = hasMediaTrash
      ? 'AND NOT EXISTS (SELECT 1 FROM media_trash_entries m WHERE m.image_id = i.id AND m.active = 1)'
      : '';
    const rows = db
      .prepare(
        `SELECT DISTINCT pi.post_id AS postId
         FROM images i ${useVideoIndex ? 'INDEXED BY idx_images_media_visible_sort' : ''}
         CROSS JOIN post_items pi ON pi.image_id = i.id
         CROSS JOIN posts p ON p.id = pi.post_id
         WHERE i.media_type = 'video'
           AND i.is_deleted = 0
           AND i.is_trashed = 0
           AND p.is_deleted = 0
           AND p.is_trashed = 0
           ${trashClause}`
      )
      .all() as Array<{ postId: number }>;
    const set = new Set<number>();
    for (const row of rows) {
      set.add(Number(row.postId));
    }
    return set;
  });
}

/**
 * Computes visible media counts for a set of post IDs using ONLY the `post_items` covering index
 * minus active `media_trash_entries` per `post_id` — avoiding the >60s `JOIN images` planner inversion.
 */
export function getVisibleMediaCountsByPostIds(
  db: DatabaseSync,
  postIds: readonly number[]
): Map<number, number> {
  const counts = new Map<number, number>();
  if (postIds.length === 0 || !tableExists(db, 'post_items')) {
    return counts;
  }

  const jsonIds = JSON.stringify(postIds);
  const itemRows = db
    .prepare(
      `SELECT CAST(p.value AS INTEGER) AS postId,
              (SELECT COUNT(*) FROM post_items pi WHERE pi.post_id = CAST(p.value AS INTEGER)) AS cnt
       FROM json_each(?) AS p`
    )
    .all(jsonIds) as Array<{ postId: number; cnt: number }>;
  for (const row of itemRows) {
    counts.set(Number(row.postId), Number(row.cnt ?? 0));
  }

  if (tableExists(db, 'media_trash_entries')) {
    const trashRows = db
      .prepare(
        `SELECT m.post_id AS postId, COUNT(*) AS cnt
         FROM media_trash_entries m
         WHERE m.active = 1
           AND m.post_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
         GROUP BY m.post_id`
      )
      .all(jsonIds) as Array<{ postId: number; cnt: number }>;
    for (const row of trashRows) {
      const postId = Number(row.postId);
      const current = counts.get(postId) ?? 0;
      counts.set(postId, Math.max(0, current - Number(row.cnt ?? 0)));
    }
  }

  return counts;
}
