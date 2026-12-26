import type { DatabaseSync } from 'node:sqlite';
import { registerLibraryIndexResetHook } from '../db/library-reset-hooks.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import { canUseLegacyWorkVisibilitySql } from '../db/work-visibility-predicate.js';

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

export interface ReadonlyCacheVersionSnapshot {
  readonly key: string;
  readonly dataVersion: number;
  readonly schemaVersion: number;
}

const COVER_FILENAMES = ['cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp', 'cover.avif', 'cover.gif'] as const;
const COVER_FILENAME_SQL = COVER_FILENAMES.map((name) => `'${name}'`).join(', ');

export function readProjectionCacheVersion(db: DatabaseSync): ReadonlyCacheVersionSnapshot {
  const row = db
    .prepare(
      `SELECT total_changes() AS changes, data_version AS dataVersion, schema_version AS schemaVersion
       FROM pragma_data_version, pragma_schema_version`
    )
    .get() as { changes?: number; dataVersion?: number; schemaVersion?: number } | undefined;
  const changes = Number(row?.changes ?? 0);
  const dataVersion = Number(row?.dataVersion ?? 0);
  const schemaVersion = Number(row?.schemaVersion ?? 0);
  return {
    key: `${changes}:${dataVersion}:${schemaVersion}`,
    dataVersion,
    schemaVersion
  };
}

/**
 * Zero-clone immutable read cache keyed by SQLite `(total_changes, data_version, schema_version)`.
 * Bypasses and invalidates inside open transactions so uncommitted mutations never leak.
 * Unlike `createUnchangedReadCache`, returned snapshots MUST be treated as deeply immutable,
 * eliminating multi-millisecond `structuredClone` overhead on large projections.
 */
export function createReadonlyUnchangedCache<T>() {
  const entries = new WeakMap<DatabaseSync, { version: string; value: T }>();

  registerLibraryIndexResetHook((db) => {
    entries.delete(db);
  });

  return {
    get(db: DatabaseSync, read: () => T, canReuse?: (cached: T) => boolean): T {
      if ((db as DatabaseSync & { isTransaction?: boolean }).isTransaction !== false) {
        entries.delete(db);
        return read();
      }
      const before = readProjectionCacheVersion(db).key;
      const cached = entries.get(db);
      if (cached && cached.version === before && (!canReuse || canReuse(cached.value))) {
        return cached.value;
      }
      const value = read();
      if (before === readProjectionCacheVersion(db).key) {
        entries.set(db, { version: before, value });
      } else {
        entries.delete(db);
      }
      return value;
    },
    carryForward(
      db: DatabaseSync,
      before: ReadonlyCacheVersionSnapshot,
      after: ReadonlyCacheVersionSnapshot
    ): void {
      if (
        before.dataVersion !== after.dataVersion ||
        before.schemaVersion !== after.schemaVersion
      ) {
        return;
      }
      const cached = entries.get(db);
      if (cached && cached.version === before.key) {
        entries.set(db, { version: after.key, value: cached.value });
      }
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

/**
 * Safely carries cached visibility projections across a top-level transaction that is
 * guaranteed to only mutate `work_tag_*` / `smart_collections` tables (never `posts`,
 * `folders`, `images`, `post_items`, `archive_catalog_*`, or `work_removals`).
 */
export function carryForwardWorkTagProjectionCaches(
  db: DatabaseSync,
  before: ReadonlyCacheVersionSnapshot,
  after: ReadonlyCacheVersionSnapshot
): void {
  workPostProjectionCache.carryForward(db, before, after);
  visibleVideoPostIdsCache.carryForward(db, before, after);
}

// Mirrors SQL `rtrim(replace(expr, char(92), '/'), '/')` from `work-visibility-predicate.ts`.
function normalizeFolderPath(value: string): string {
  const s = value.indexOf('\\') >= 0 ? value.replaceAll('\\', '/') : value;
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end -= 1;
  return end === s.length ? s : s.slice(0, end);
}

// Mirrors SQL `rtrim(ltrim(replace(expr, char(92), '/'), '/'), '/')` from `work-visibility-predicate.ts`.
function normalizeChildPath(value: string): string {
  const s = value.indexOf('\\') >= 0 ? value.replaceAll('\\', '/') : value;
  let start = 0;
  let end = s.length;
  while (start < end && s.charCodeAt(start) === 47) start += 1;
  while (end > start && s.charCodeAt(end - 1) === 47) end -= 1;
  return start === 0 && end === s.length ? s : s.slice(start, end);
}

/**
 * Inverse of SQL `relativePathVariantsSql(compChildNorm)` where `compChildNorm` is
 * non-empty, contains no backslashes, and has neither leading nor trailing `/`.
 */
function extractStrictRelativePathChild(relativePath: string): string | null {
  const hasFwd = relativePath.indexOf('/') >= 0;
  const hasBack = relativePath.indexOf('\\') >= 0;
  if (hasFwd && hasBack) {
    return null;
  }
  const sepCode = hasBack ? 92 : 47;
  let start = 0;
  let end = relativePath.length;
  if (end > 0 && relativePath.charCodeAt(0) === sepCode) start = 1;
  if (end > start && relativePath.charCodeAt(end - 1) === sepCode) end -= 1;
  if (start >= end) {
    return null;
  }
  if (relativePath.charCodeAt(start) === sepCode || relativePath.charCodeAt(end - 1) === sepCode) {
    return null;
  }
  const stripped = start === 0 && end === relativePath.length ? relativePath : relativePath.slice(start, end);
  return hasBack ? stripped.replaceAll('\\', '/') : stripped;
}

/**
 * Inverse of SQL `sourcePathVariantsSql(canonicalLegacyPath)` where `canonicalLegacyPath`
 * contains no backslashes and does not end with `/`.
 */
function extractStrictSourcePathCanonical(sourcePath: string): string | null {
  const hasFwd = sourcePath.indexOf('/') >= 0;
  const hasBack = sourcePath.indexOf('\\') >= 0;
  if (hasFwd && hasBack) {
    return null;
  }
  const sepCode = hasBack ? 92 : 47;
  let end = sourcePath.length;
  if (end > 0 && sourcePath.charCodeAt(end - 1) === sepCode) end -= 1;
  if (end <= 0 || sourcePath.charCodeAt(end - 1) === sepCode) {
    return null;
  }
  const stripped = end === sourcePath.length ? sourcePath : sourcePath.slice(0, end);
  return hasBack ? stripped.replaceAll('\\', '/') : stripped;
}

/**
 * Builds the immutable visible Work <-> Post projection using flat single-pass SQL scans
 * plus in-memory HashMap resolution. Preserves exact semantic parity with
 * `work-visibility-predicate.ts` (explicit bindings, unique legacy `post_id IS NULL`
 * path + same-volume matching, competing folder/local-work disambiguation, active
 * `work_removals` exclusion, normal folder role, and explicit `cover.*` post exclusion)
 * without correlated subqueries.
 */
export function buildVisibleWorkPostProjection(db: DatabaseSync): VisibleWorkPostProjection {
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
  const postTimeExpr = hasPostTakenAt ? 'COALESCE(taken_at, sort_timestamp)' : 'sort_timestamp';
  const ratingExpr =
    hasWorkContentRating && hasCreatorEffectiveRating
      ? 'COALESCE(w.content_rating, c.effective_rating)'
      : hasCreatorEffectiveRating
        ? 'c.effective_rating'
        : hasWorkContentRating
          ? 'w.content_rating'
          : 'NULL';
  const preferenceExpr = hasCreatorPreference ? 'c.preference' : 'NULL';

  // 1. Creator gallery labels (~220 rows) — freeze once per creator to avoid 11k array clones.
  const EMPTY_LABELS: readonly string[] = Object.freeze([]);
  const mutableLabelsByCreator = new Map<number, string[]>();
  if (hasGalleryLabelsTable) {
    const labelRows = db
      .prepare('SELECT creator_id AS creatorId, label FROM archive_catalog_creator_gallery_labels ORDER BY creator_id, label')
      .all() as unknown as Array<{ creatorId: number; label: string }>;
    for (const row of labelRows) {
      const creatorId = Number(row.creatorId);
      const list = mutableLabelsByCreator.get(creatorId);
      if (list) {
        list.push(row.label);
      } else {
        mutableLabelsByCreator.set(creatorId, [row.label]);
      }
    }
  }
  const labelsByCreator = new Map<number, readonly string[]>();
  for (const [creatorId, list] of mutableLabelsByCreator) {
    labelsByCreator.set(creatorId, Object.freeze(list));
  }

  // 2. Active work removals.
  const removedWorkIds = new Set<number>();
  if (hasRemovalsTable) {
    const removalRows = db
      .prepare('SELECT work_id AS workId FROM work_removals')
      .all() as unknown as Array<{ workId: number }>;
    for (const row of removalRows) {
      removedWorkIds.add(Number(row.workId));
    }
  }

  // 3. Normal gallery folders only (~222 rows via idx_folders_role; skips ~11k carousel_source rows).
  const normalFolderVolumeById = new Map<number, number | null>();
  const folderRows = db
    .prepare(
      `SELECT id,
              ${support.hasVolumeId ? 'volume_id' : 'NULL'} AS volumeId
       FROM folders
       ${hasFolderRole ? "WHERE role = 'normal'" : ''}`
    )
    .all() as unknown as Array<{ id: number; volumeId: number | null }>;
  for (const row of folderRows) {
    normalFolderVolumeById.set(
      Number(row.id),
      row.volumeId !== null && row.volumeId !== undefined ? Number(row.volumeId) : null
    );
  }

  // 4. Local creator folders (~222 rows) + ambiguous gallery folder owner detection.
  interface LocalCreatorFolderRow {
    id: number;
    creatorId: number | null;
    galleryFolderId: number | null;
    volumeId: number | null;
    normalizedFolderPath: string;
    isActive: number;
    matchStatus: string;
  }
  const localFolderById = new Map<number, LocalCreatorFolderRow>();
  const activeCreatorByGalleryFolderId = new Map<number, number>();
  const ambiguousFolderIds = new Set<number>();
  const localFolderRows = db
    .prepare(
      `SELECT id,
              creator_id AS creatorId,
              gallery_folder_id AS galleryFolderId,
              ${support.hasVolumeId ? 'volume_id' : 'NULL'} AS volumeId,
              relative_path AS relativePath,
              is_active AS isActive,
              match_status AS matchStatus
       FROM archive_catalog_local_creator_folders`
    )
    .all() as unknown as Array<{
    id: number;
    creatorId: number | null;
    galleryFolderId: number | null;
    volumeId: number | null;
    relativePath: string | null;
    isActive: number;
    matchStatus: string | null;
  }>;
  for (const row of localFolderRows) {
    const normalized: LocalCreatorFolderRow = {
      id: Number(row.id),
      creatorId: row.creatorId !== null && row.creatorId !== undefined ? Number(row.creatorId) : null,
      galleryFolderId:
        row.galleryFolderId !== null && row.galleryFolderId !== undefined ? Number(row.galleryFolderId) : null,
      volumeId: row.volumeId !== null && row.volumeId !== undefined ? Number(row.volumeId) : null,
      normalizedFolderPath: normalizeFolderPath(String(row.relativePath ?? '')),
      isActive: Number(row.isActive),
      matchStatus: String(row.matchStatus ?? '')
    };
    localFolderById.set(normalized.id, normalized);
    if (
      normalized.isActive === 1 &&
      normalized.matchStatus === 'matched' &&
      normalized.creatorId !== null &&
      normalized.galleryFolderId !== null
    ) {
      const prevCreator = activeCreatorByGalleryFolderId.get(normalized.galleryFolderId);
      if (prevCreator === undefined) {
        activeCreatorByGalleryFolderId.set(normalized.galleryFolderId, normalized.creatorId);
      } else if (prevCreator !== normalized.creatorId) {
        ambiguousFolderIds.add(normalized.galleryFolderId);
      }
    }
  }

  // 5. Visible posts (~11.3k rows, flat single scan).
  interface VisiblePostRow {
    id: number;
    folderId: number;
    sourcePath: string | null;
    sortTimestamp: number;
  }
  const postById = new Map<number, VisiblePostRow>();
  const postRows = db
    .prepare(
      `SELECT id,
              folder_id AS folderId,
              source_path AS sourcePath,
              ${postTimeExpr} AS sortTimestamp
       FROM posts
       WHERE is_deleted = 0
         AND is_trashed = 0`
    )
    .all() as unknown as VisiblePostRow[];
  for (let i = 0; i < postRows.length; i += 1) {
    const row = postRows[i]!;
    postById.set(Number(row.id), row);
  }

  // 6. Explicit folder cover posts via covering partial index `idx_images_folder_explicit_cover` (~1ms).
  const explicitCoverPostIds = new Set<number>();
  const useCoverIndex = indexExists(db, 'idx_images_folder_explicit_cover');
  const coverRows = db
    .prepare(
      `SELECT pi.post_id AS postId, i.folder_id AS folderId
       FROM images i ${useCoverIndex ? 'INDEXED BY idx_images_folder_explicit_cover' : ''}
       INNER JOIN post_items pi ON pi.image_id = i.id
       WHERE i.is_deleted = 0
         AND i.is_trashed = 0
         AND LOWER(i.filename) IN (${COVER_FILENAME_SQL})
         AND pi.position = 1`
    )
    .all() as unknown as Array<{ postId: number; folderId: number }>;
  for (const row of coverRows) {
    const postId = Number(row.postId);
    const post = postById.get(postId);
    if (post && Number(post.folderId) === Number(row.folderId)) {
      explicitCoverPostIds.add(postId);
    }
  }

  // 7. Single PK-joined flat scan of active local works + work/creator metadata (~22ms, avoids 2 extra table scans & maps).
  interface JoinedActiveLocalWorkRow {
    id: number;
    workId: number | null;
    localCreatorFolderId: number;
    postId: number | null;
    relativePath: string | null;
    matchStatus: string | null;
    creatorId: number | null;
    primaryLocalWorkId: number | null;
    effectiveRating: string | null;
    creatorPreference: string | null;
  }
  const activeLocalWorks = db
    .prepare(
      `SELECT lw.id,
              lw.work_id AS workId,
              lw.local_creator_folder_id AS localCreatorFolderId,
              lw.post_id AS postId,
              lw.relative_path AS relativePath,
              lw.match_status AS matchStatus,
              w.creator_id AS creatorId,
              w.primary_local_work_id AS primaryLocalWorkId,
              ${ratingExpr} AS effectiveRating,
              ${preferenceExpr} AS creatorPreference
       FROM archive_catalog_local_works lw
       LEFT JOIN archive_catalog_works w ON w.id = lw.work_id
       LEFT JOIN archive_catalog_creators c ON c.id = w.creator_id
       WHERE lw.is_active = 1`
    )
    .all() as unknown as JoinedActiveLocalWorkRow[];

  const postToWork = new Map<number, PostToWorkResolution>();
  const ambiguousPosts = new Set<number>();
  const postSortTimestamp = new Map<number, number>();
  const workToPostIds = new Map<number, readonly number[]>();
  const workMeta = new Map<number, VisibleWorkProjectionMeta>();

  interface CandidatePostEntry {
    postId: number;
    sortTimestamp: number;
    isPrimary: boolean;
    isExplicit: boolean;
  }
  // Only populated for the rare works with >1 post or post-level ambiguity conflicts (~0 in typical libraries).
  const multiPostAccumulator = new Map<
    number,
    {
      creatorId: number;
      effectiveRating: 'R15' | 'R18' | null;
      creatorPreference: 'liked' | 'kept' | null;
      posts: CandidatePostEntry[];
    }
  >();
  const singlePostEntryByWork = new Map<number, CandidatePostEntry>();
  const dirtyWorks = new Set<number>();

  const promoteWorkToMulti = (workId: number) => {
    if (multiPostAccumulator.has(workId)) {
      return multiPostAccumulator.get(workId)!;
    }
    const existingMeta = workMeta.get(workId);
    const existingEntry = singlePostEntryByWork.get(workId);
    const acc = {
      creatorId: existingMeta?.creatorId ?? 0,
      effectiveRating: existingMeta?.effectiveRating ?? null,
      creatorPreference: existingMeta?.creatorPreference ?? null,
      posts: existingEntry ? [existingEntry] : []
    };
    multiPostAccumulator.set(workId, acc);
    dirtyWorks.add(workId);
    return acc;
  };

  const ingestMatch = (
    workId: number,
    creatorId: number,
    postId: number,
    galleryFolderId: number,
    localWorkId: number,
    primaryLocalWorkId: number | null,
    effectiveRating: string | null,
    creatorPreference: string | null,
    sortTimestamp: number,
    explicit: boolean
  ) => {
    if (!Number.isInteger(postId) || postId <= 0 || !Number.isInteger(workId) || workId <= 0) {
      return;
    }
    if (ambiguousFolderIds.has(galleryFolderId)) {
      return;
    }

    const existing = postToWork.get(postId);
    if (existing) {
      if (existing.workId !== workId) {
        if (explicit && !existing.explicit) {
          promoteWorkToMulti(existing.workId);
          postToWork.set(postId, { workId, creatorId, explicit: true });
        } else if (!explicit && existing.explicit) {
          return;
        } else {
          ambiguousPosts.add(postId);
          promoteWorkToMulti(existing.workId);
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

    postSortTimestamp.set(postId, sortTimestamp);

    const rating = effectiveRating === 'R15' || effectiveRating === 'R18' ? effectiveRating : null;
    const pref = creatorPreference === 'liked' || creatorPreference === 'kept' ? creatorPreference : null;
    const isPrimary = primaryLocalWorkId !== null && primaryLocalWorkId === localWorkId;
    const postEntry: CandidatePostEntry = { postId, sortTimestamp, isPrimary, isExplicit: explicit };

    const existingMulti = multiPostAccumulator.get(workId);
    if (existingMulti) {
      if (!existingMulti.posts.some((item) => item.postId === postId)) {
        existingMulti.posts.push(postEntry);
      }
      dirtyWorks.add(workId);
      return;
    }

    const prevSingle = singlePostEntryByWork.get(workId);
    if (!prevSingle) {
      singlePostEntryByWork.set(workId, postEntry);
      workToPostIds.set(workId, [postId]);
      workMeta.set(workId, {
        workId,
        creatorId,
        effectiveRating: rating,
        creatorPreference: pref,
        galleryLabels: labelsByCreator.get(creatorId) ?? EMPTY_LABELS,
        primaryPostId: postId,
        sortTimestamp
      });
      return;
    }

    if (prevSingle.postId === postId) {
      return;
    }
    const acc = promoteWorkToMulti(workId);
    acc.posts.push(postEntry);
  };

  // Pass A: process explicit bindings & collect legacy `post_id IS NULL` candidates + involved folders.
  const legacyCandidateIndices: number[] = [];
  const legacyGalleryFolderIds = new Set<number>();

  for (let i = 0; i < activeLocalWorks.length; i += 1) {
    const raw = activeLocalWorks[i]!;
    if (raw.matchStatus !== 'matched' || raw.workId === null || raw.workId === undefined || raw.creatorId === null || raw.creatorId === undefined) {
      continue;
    }
    const workId = Number(raw.workId);
    if (removedWorkIds.has(workId)) {
      continue;
    }
    const lwId = Number(raw.id);
    const primaryLocalWorkId =
      raw.primaryLocalWorkId !== null && raw.primaryLocalWorkId !== undefined
        ? Number(raw.primaryLocalWorkId)
        : null;
    if (primaryLocalWorkId !== null && primaryLocalWorkId !== lwId) {
      continue;
    }
    const creatorId = Number(raw.creatorId);
    const localFolder = localFolderById.get(Number(raw.localCreatorFolderId));
    if (
      !localFolder ||
      localFolder.isActive !== 1 ||
      localFolder.matchStatus !== 'matched' ||
      localFolder.creatorId !== creatorId
    ) {
      continue;
    }

    if (raw.postId === null || raw.postId === undefined) {
      const gfId = localFolder.galleryFolderId;
      if (gfId !== null && !ambiguousFolderIds.has(gfId) && normalFolderVolumeById.has(gfId)) {
        legacyCandidateIndices.push(i);
        legacyGalleryFolderIds.add(gfId);
      }
      continue;
    }

    const postId = Number(raw.postId);
    const post = postById.get(postId);
    if (!post || explicitCoverPostIds.has(postId)) {
      continue;
    }
    const postFolderId = Number(post.folderId);
    if (
      !normalFolderVolumeById.has(postFolderId) ||
      localFolder.galleryFolderId !== postFolderId ||
      ambiguousFolderIds.has(postFolderId)
    ) {
      continue;
    }
    const postFolderVolumeId = normalFolderVolumeById.get(postFolderId) ?? null;
    if (support.hasVolumeId && localFolder.volumeId !== postFolderVolumeId) {
      continue;
    }
    ingestMatch(
      workId,
      creatorId,
      postId,
      postFolderId,
      lwId,
      primaryLocalWorkId,
      raw.effectiveRating,
      raw.creatorPreference,
      Number(post.sortTimestamp ?? 0),
      true
    );
  }

  // Pass B: resolve legacy `post_id IS NULL` copies ONLY when legacy candidates exist,
  // scoping HashMap indexing strictly to `legacyGalleryFolderIds`.
  if (legacyCandidateIndices.length > 0) {
    // Include ALL `post_id IS NOT NULL` rows (including inactive copies) to match `work-visibility-predicate.ts`.
    const explicitPostIds = new Set<number>();
    const explicitIdRows = db
      .prepare('SELECT post_id AS postId FROM archive_catalog_local_works WHERE post_id IS NOT NULL')
      .all() as unknown as Array<{ postId: number }>;
    for (let i = 0; i < explicitIdRows.length; i += 1) {
      explicitPostIds.add(Number(explicitIdRows[i]!.postId));
    }

    // Active competing local works indexed strictly within `legacyGalleryFolderIds`.
    const activeCompetingLocalWorkByKey = new Map<string, number>();
    for (let i = 0; i < activeLocalWorks.length; i += 1) {
      const raw = activeLocalWorks[i]!;
      const cf = localFolderById.get(Number(raw.localCreatorFolderId));
      if (
        !cf ||
        cf.galleryFolderId === null ||
        !legacyGalleryFolderIds.has(cf.galleryFolderId) ||
        cf.normalizedFolderPath === ''
      ) {
        continue;
      }
      const compChild = extractStrictRelativePathChild(String(raw.relativePath ?? ''));
      if (compChild === null) {
        continue;
      }
      const key = support.hasVolumeId
        ? `${cf.galleryFolderId}\0${cf.volumeId ?? ''}\0${cf.normalizedFolderPath}/${compChild}`
        : `${cf.galleryFolderId}\0${cf.normalizedFolderPath}/${compChild}`;
      const lwId = Number(raw.id);
      const prev = activeCompetingLocalWorkByKey.get(key);
      if (prev === undefined) {
        activeCompetingLocalWorkByKey.set(key, lwId);
      } else if (prev !== lwId) {
        activeCompetingLocalWorkByKey.set(key, -1);
      }
    }

    // Visible unlinked posts indexed strictly within `legacyGalleryFolderIds`.
    const legacyPostIdByFolderAndPath = new Map<string, number>();
    for (let i = 0; i < postRows.length; i += 1) {
      const post = postRows[i]!;
      const folderId = Number(post.folderId);
      if (!legacyGalleryFolderIds.has(folderId)) {
        continue;
      }
      const postId = Number(post.id);
      if (explicitPostIds.has(postId)) {
        continue;
      }
      const canonical = extractStrictSourcePathCanonical(String(post.sourcePath ?? ''));
      if (canonical === null) {
        continue;
      }
      const key = `${folderId}\0${canonical}`;
      const prev = legacyPostIdByFolderAndPath.get(key);
      if (prev === undefined) {
        legacyPostIdByFolderAndPath.set(key, postId);
      } else if (prev !== postId) {
        legacyPostIdByFolderAndPath.set(key, -1);
      }
    }

    for (let idx = 0; idx < legacyCandidateIndices.length; idx += 1) {
      const raw = activeLocalWorks[legacyCandidateIndices[idx]!]!;
      const lwId = Number(raw.id);
      const workId = Number(raw.workId);
      const creatorId = Number(raw.creatorId);
      const localFolder = localFolderById.get(Number(raw.localCreatorFolderId))!;
      const galleryFolderId = localFolder.galleryFolderId!;
      const galleryVolumeId = normalFolderVolumeById.get(galleryFolderId) ?? null;
      if (support.hasVolumeId && localFolder.volumeId !== galleryVolumeId) {
        continue;
      }
      const folderNorm = localFolder.normalizedFolderPath;
      const copyChildNorm = normalizeChildPath(String(raw.relativePath ?? ''));
      if (folderNorm === '' || copyChildNorm === '') {
        continue;
      }
      const canonicalLegacyPath = `${folderNorm}/${copyChildNorm}`;

      const competingKey = support.hasVolumeId
        ? `${galleryFolderId}\0${galleryVolumeId ?? ''}\0${canonicalLegacyPath}`
        : `${galleryFolderId}\0${canonicalLegacyPath}`;
      const competingId = activeCompetingLocalWorkByKey.get(competingKey);
      if (competingId !== undefined && competingId !== lwId) {
        continue;
      }

      const resolvedPostId = legacyPostIdByFolderAndPath.get(`${galleryFolderId}\0${canonicalLegacyPath}`);
      if (resolvedPostId === undefined || resolvedPostId <= 0) {
        continue;
      }
      const post = postById.get(resolvedPostId);
      if (!post || explicitCoverPostIds.has(resolvedPostId)) {
        continue;
      }
      const primaryLocalWorkId =
        raw.primaryLocalWorkId !== null && raw.primaryLocalWorkId !== undefined
          ? Number(raw.primaryLocalWorkId)
          : null;
      ingestMatch(
        workId,
        creatorId,
        resolvedPostId,
        Number(post.folderId),
        lwId,
        primaryLocalWorkId,
        raw.effectiveRating,
        raw.creatorPreference,
        Number(post.sortTimestamp ?? 0),
        false
      );
    }
  }

  // Finalize only works that had >1 candidate post or an ambiguity revocation.
  for (const workId of dirtyWorks) {
    const acc = multiPostAccumulator.get(workId);
    if (!acc) {
      continue;
    }
    const validPosts = acc.posts.filter((item) => {
      const mapping = postToWork.get(item.postId);
      return mapping !== undefined && mapping.workId === workId;
    });
    if (validPosts.length === 0) {
      workToPostIds.delete(workId);
      workMeta.delete(workId);
      continue;
    }
    validPosts.sort(
      (a, b) =>
        Number(b.isPrimary) - Number(a.isPrimary) ||
        Number(b.isExplicit) - Number(a.isExplicit) ||
        b.sortTimestamp - a.sortTimestamp ||
        b.postId - a.postId
    );
    workToPostIds.set(workId, validPosts.map((item) => item.postId));
    const primary = validPosts[0]!;
    workMeta.set(workId, {
      workId,
      creatorId: acc.creatorId,
      effectiveRating: acc.effectiveRating,
      creatorPreference: acc.creatorPreference,
      galleryLabels: labelsByCreator.get(acc.creatorId) ?? EMPTY_LABELS,
      primaryPostId: primary.postId,
      sortTimestamp: primary.sortTimestamp
    });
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
 * — matching `repositories.ts` `itemCount` (`MediaTrashService.rebuild()` already removes trashed
 * items from `post_items`) and avoiding the >60s `JOIN images` planner inversion.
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

  return counts;
}
