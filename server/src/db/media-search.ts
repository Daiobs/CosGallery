import type { DatabaseSync } from 'node:sqlite';

import { normalizeCreatorIdentity } from '../utils/creator-identity.js';
import { normalizeWorkTagText } from '../utils/work-tag-normalization.js';
import { getVisibleWorkPostProjection } from '../services/work-tag-projection.js';
import { tableExists } from './schema-compat.js';
import {
  buildUniqueLegacyPostIdSubquerySql,
  canUseLegacyWorkVisibilitySql
} from './work-visibility-predicate.js';

export interface MediaSearchMatch {
  postId: number;
  searchRank: number;
  sortTimestamp: number;
  /** Token indices (into normalized query tokens) that did not match at post level and required a member match. */
  memberMatchedTokenIndices?: number[];
}

export interface SearchMatchedMember {
  matchedMediaId: number;
  matchedMediaIndex: number;
}

interface SearchDependencies {
  database: DatabaseSync;
  visiblePostWhereSql: string;
  restrictToPostIds?: ReadonlySet<number>;
}

interface CreatorOwnerInfo {
  creatorId: number;
  canonicalNameLc: string;
  normalizedName: string;
  aliases: Array<{ aliasLc: string; normalizedAlias: string }>;
}

function normalizeSearchQuery(query: string): string {
  return query.trim().toLocaleLowerCase().replace(/\s+/g, ' ');
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function toContainsLike(value: string): string {
  return `%${escapeLikePattern(value)}%`;
}

function matchesTermMode(
  rawLc: string,
  normalized: string,
  term: string,
  identityTerm: string,
  mode: 'exact' | 'prefix' | 'contains'
): boolean {
  if (mode === 'exact') {
    if (rawLc === term) return true;
    return identityTerm.length > 0 && normalized === identityTerm;
  }
  if (mode === 'prefix') {
    if (rawLc.startsWith(term)) return true;
    return identityTerm.length > 0 && normalized.startsWith(identityTerm);
  }
  if (rawLc.includes(term)) return true;
  return identityTerm.length > 0 && normalized.includes(identityTerm);
}

function tieredScore(
  value: string,
  query: string,
  weights: readonly [number, number, number]
): number {
  if (value === query) return weights[0];
  if (value.startsWith(query)) return weights[1];
  if (value.includes(query)) return weights[2];
  return 0;
}

function loadUniqueFolderOwners(database: DatabaseSync): Map<number, CreatorOwnerInfo> {
  const folderOwners = database
    .prepare(
      `
      SELECT
        lf.gallery_folder_id AS folderId,
        c.id AS creatorId,
        LOWER(c.canonical_name) AS canonicalNameLc,
        c.normalized_name AS normalizedName
      FROM archive_catalog_local_creator_folders AS lf
      INNER JOIN archive_catalog_creators AS c ON c.id = lf.creator_id
      WHERE lf.is_active = 1
        AND lf.match_status = 'matched'
        AND lf.gallery_folder_id IS NOT NULL
        AND lf.creator_id IS NOT NULL
      `
    )
    .all() as Array<{
      folderId: number;
      creatorId: number;
      canonicalNameLc: string;
      normalizedName: string;
    }>;

  if (folderOwners.length === 0) {
    return new Map();
  }

  // Enforce UNIQUE_ACTIVE_MATCHED_FOLDER_OWNER_SQL: exclude any folder mapped to >1 distinct creator.
  const creatorsPerFolder = new Map<number, Set<number>>();
  for (const row of folderOwners) {
    let set = creatorsPerFolder.get(row.folderId);
    if (!set) {
      set = new Set();
      creatorsPerFolder.set(row.folderId, set);
    }
    set.add(row.creatorId);
  }

  const aliasesByCreator = new Map<number, Array<{ aliasLc: string; normalizedAlias: string }>>();
  const aliasRows = database
    .prepare(
      `SELECT creator_id AS creatorId, LOWER(alias) AS aliasLc, normalized_alias AS normalizedAlias
       FROM archive_catalog_creator_aliases`
    )
    .all() as Array<{ creatorId: number; aliasLc: string; normalizedAlias: string }>;

  for (const row of aliasRows) {
    let list = aliasesByCreator.get(row.creatorId);
    if (!list) {
      list = [];
      aliasesByCreator.set(row.creatorId, list);
    }
    list.push({ aliasLc: row.aliasLc, normalizedAlias: row.normalizedAlias });
  }

  const result = new Map<number, CreatorOwnerInfo>();
  for (const row of folderOwners) {
    if ((creatorsPerFolder.get(row.folderId)?.size ?? 0) !== 1) {
      continue;
    }
    if (!result.has(row.folderId)) {
      result.set(row.folderId, {
        creatorId: row.creatorId,
        canonicalNameLc: row.canonicalNameLc,
        normalizedName: row.normalizedName,
        aliases: aliasesByCreator.get(row.creatorId) ?? []
      });
    }
  }
  return result;
}

const FAST_VISIBLE_CANDIDATE_WHERE_SQL = "posts.is_deleted = 0 AND posts.is_trashed = 0 AND folders.role = 'normal'";

function normalizeLegacyFolderPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '');
}

function normalizeLegacyChildPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function buildCanonicalLegacySourcePath(folderRelativePath: string, copyRelativePath: string): string | null {
  const folderNorm = normalizeLegacyFolderPath(folderRelativePath);
  const childNorm = normalizeLegacyChildPath(copyRelativePath);
  if (!folderNorm || !childNorm) {
    return null;
  }
  return `${folderNorm}/${childNorm}`;
}

function findWorkDisplayTitlePostIds(
  database: DatabaseSync,
  token: string,
  uniqueOwnerByFolderId: Map<number, CreatorOwnerInfo>
): Set<number> {
  const likePattern = toContainsLike(token);
  const visibilitySupport = canUseLegacyWorkVisibilitySql(database);
  const rows = database
    .prepare(
      `
      WITH matched_works AS MATERIALIZED (
        SELECT id AS workId, creator_id AS creator_id
        FROM archive_catalog_works
        WHERE LOWER(COALESCE(display_title, '')) LIKE ? ESCAPE '\\'
          AND NOT EXISTS (SELECT 1 FROM work_removals AS removed WHERE removed.work_id = archive_catalog_works.id)
      ),
      resolved_copies AS (
        SELECT
          local_folder.gallery_folder_id AS folderId,
          CASE
            WHEN copy.post_id IS NOT NULL THEN copy.post_id
            ELSE (${buildUniqueLegacyPostIdSubquerySql('copy', 'local_folder', 'mw', {
              includeVolumeCheck: visibilitySupport.hasVolumeId
            })})
          END AS resolvedPostId
        FROM matched_works AS mw
        CROSS JOIN archive_catalog_local_works AS copy
          ON copy.work_id = mw.workId AND copy.is_active = 1
        CROSS JOIN archive_catalog_local_creator_folders AS local_folder
          ON local_folder.id = copy.local_creator_folder_id
         AND local_folder.is_active = 1
         AND local_folder.match_status = 'matched'
         AND local_folder.creator_id = mw.creator_id
         AND local_folder.gallery_folder_id IS NOT NULL
      )
      SELECT
        posts.id AS postId,
        posts.folder_id AS folderId
      FROM resolved_copies AS rc
      CROSS JOIN posts
        ON posts.id = rc.resolvedPostId
       AND posts.folder_id = rc.folderId
      CROSS JOIN folders ON folders.id = posts.folder_id
      WHERE rc.resolvedPostId IS NOT NULL
        AND ${FAST_VISIBLE_CANDIDATE_WHERE_SQL}
      `
    )
    .all(likePattern) as Array<{
      postId: number;
      folderId: number;
    }>;

  const matched = new Set<number>();
  for (const row of rows) {
    if (uniqueOwnerByFolderId.has(row.folderId)) {
      matched.add(row.postId);
    }
  }

  return matched;
}

function loadLinkedWorkTitlesForPosts(
  database: DatabaseSync,
  postRows: ReadonlyArray<{ postId: number; folderId: number; sourcePath: string }>,
  uniqueOwnerByFolderId: Map<number, CreatorOwnerInfo>
): Map<number, string[]> {
  const result = new Map<number, string[]>();
  const folders = new Map<number, number>();
  for (const post of postRows) {
    if (uniqueOwnerByFolderId.has(post.folderId)) folders.set(post.postId, post.folderId);
  }
  if (!folders.size) return result;

  // Every explicit binding rules out legacy fallback, even if its copy is inactive,
  // removed or no longer belongs to this folder. Only eligible rows supply titles.
  const unbound = new Set(folders.keys());
  const direct = database.prepare(`
    SELECT copy.post_id AS postId, local_folder.gallery_folder_id AS folderId,
      CASE WHEN copy.is_active = 1 AND removed.work_id IS NULL THEN LOWER(work.display_title) END AS titleLc
    FROM json_each(?) AS ids
    CROSS JOIN archive_catalog_local_works AS copy ON copy.post_id = CAST(ids.value AS INTEGER)
    LEFT JOIN archive_catalog_local_creator_folders AS local_folder
      ON local_folder.id = copy.local_creator_folder_id
     AND local_folder.is_active = 1 AND local_folder.match_status = 'matched'
    LEFT JOIN archive_catalog_works AS work
      ON work.id = copy.work_id AND work.creator_id = local_folder.creator_id
    LEFT JOIN work_removals AS removed ON removed.work_id = work.id
  `);
  for (const row of direct.iterate(JSON.stringify([...unbound])) as Iterable<{
    postId: number;
    folderId: number | null;
    titleLc: string | null;
  }>) {
    unbound.delete(row.postId);
    if (!row.titleLc || folders.get(row.postId) !== row.folderId) continue;
    const titles = result.get(row.postId);
    if (titles) titles.push(row.titleLc);
    else result.set(row.postId, [row.titleLc]);
  }
  if (!unbound.size) return result;

  // An unbound post still competes with every active copy in its folder,
  // including explicit bindings to other posts and copies without a work.
  const legacyFolderIds = new Set([...unbound].map(id => folders.get(id)!));
  const visibilitySupport = canUseLegacyWorkVisibilitySql(database);
  const copyRows = database
    .prepare(
      `
      SELECT
        copy.post_id AS copyPostId,
        copy.work_id AS workId,
        copy.match_status AS matchStatus,
        copy.relative_path AS copyRelativePath,
        local_folder.gallery_folder_id AS folderId,
        local_folder.relative_path AS folderRelativePath,
        local_folder.creator_id AS folderCreatorId,
        ${visibilitySupport.hasVolumeId ? 'CASE WHEN local_folder.volume_id = gallery_folder.volume_id THEN 1 ELSE 0 END' : '1'} AS sameVolume,
        LOWER(COALESCE(work.display_title, '')) AS titleLc,
        work.creator_id AS workCreatorId,
        CASE WHEN removed.work_id IS NOT NULL THEN 1 ELSE 0 END AS isRemoved
      FROM archive_catalog_local_creator_folders AS local_folder
      INNER JOIN folders AS gallery_folder
        ON gallery_folder.id = local_folder.gallery_folder_id
      CROSS JOIN archive_catalog_local_works AS copy
        ON copy.local_creator_folder_id = local_folder.id
       AND copy.is_active = 1
      LEFT JOIN archive_catalog_works AS work ON work.id = copy.work_id
      LEFT JOIN work_removals AS removed ON removed.work_id = work.id
      WHERE local_folder.gallery_folder_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
        AND local_folder.is_active = 1
        AND local_folder.match_status = 'matched'
      `
    )
    .all(JSON.stringify([...legacyFolderIds])) as Array<{
      copyPostId: number | null;
      workId: number | null;
      matchStatus: string;
      copyRelativePath: string;
      folderId: number;
      folderRelativePath: string;
      folderCreatorId: number | null;
      sameVolume: number;
      titleLc: string;
      workCreatorId: number | null;
      isRemoved: number;
    }>;

  if (copyRows.length === 0) return result;

  type CopyEntry = (typeof copyRows)[number];
  const activeByFolderNormalizedPath = new Map<string, CopyEntry[]>();
  for (const copy of copyRows) {
    if (copy.sameVolume !== 1) continue;
    const canonicalPath = buildCanonicalLegacySourcePath(copy.folderRelativePath, copy.copyRelativePath);
    if (canonicalPath === null) continue;
    const key = `${copy.folderId}\0${canonicalPath}`;
    const copies = activeByFolderNormalizedPath.get(key);
    if (copies) copies.push(copy);
    else activeByFolderNormalizedPath.set(key, [copy]);
  }

  let competingPostStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  const hasCompetingReadablePost = (folderId: number, postId: number, canonicalPath: string): boolean => {
    if (!competingPostStmt) {
      competingPostStmt = database.prepare(
        `SELECT 1 AS found
         FROM posts AS competing_post
         WHERE +competing_post.folder_id = ?
           AND competing_post.id <> ?
           AND competing_post.is_deleted = 0
           AND competing_post.is_trashed = 0
           AND competing_post.source_path IN (?, ?, ?, ?)
         LIMIT 1`
      );
    }
    const backslashPath = canonicalPath.replace(/\//g, '\\');
    return Boolean(
      competingPostStmt.get(
        folderId,
        postId,
        canonicalPath,
        `${canonicalPath}/`,
        backslashPath,
        `${backslashPath}\\`
      )
    );
  };

  for (const post of postRows) {
    if (!unbound.has(post.postId)) continue;
    const normalizedPostPath = normalizeLegacyFolderPath(post.sourcePath);
    const pathCopies = activeByFolderNormalizedPath.get(`${post.folderId}\0${normalizedPostPath}`);
    if (pathCopies?.length !== 1) continue;
    const candidate = pathCopies[0]!;
    if (
      candidate.copyPostId === null &&
      candidate.workId !== null &&
      candidate.folderCreatorId !== null &&
      candidate.workCreatorId === candidate.folderCreatorId &&
      candidate.isRemoved !== 1 &&
      candidate.matchStatus === 'matched' &&
      !hasCompetingReadablePost(post.folderId, post.postId, normalizedPostPath)
    ) {
      result.set(post.postId, [candidate.titleLc]);
    }
  }
  return result;
}

const BROAD_FILENAME_DICT_THRESHOLD = 2000;
const MAX_BITMASK_TOKENS = 30;
const SCOPED_IMAGE_POST_LIMIT = 4000;

function findMatchingFilenames(
  database: DatabaseSync,
  token: string,
  maxRows = BROAD_FILENAME_DICT_THRESHOLD
): { filenames: string[]; truncated: boolean } {
  const codepointLength = [...token].length;
  const likePattern = toContainsLike(token);
  const fetchLimit = maxRows + 1;

  if (codepointLength >= 3) {
    try {
      const ftsLiteral = `"${token.replaceAll('"', '""')}"`;
      const rows = database
        .prepare(
          `
          SELECT d.filename_lc AS filenameLc
          FROM search_filename_fts f
          INNER JOIN search_filename_dict d ON d.id = f.rowid
          WHERE search_filename_fts MATCH ?
            AND d.filename_lc LIKE ? ESCAPE '\\'
          LIMIT ?
          `
        )
        .all(ftsLiteral, likePattern, fetchLimit) as Array<{ filenameLc: string }>;
      return {
        filenames: rows.length > maxRows ? [] : rows.map((row) => row.filenameLc),
        truncated: rows.length > maxRows
      };
    } catch {
      // Fall back to dictionary scan if an unusual character triggers FTS5 parser rejection.
    }
  }

  const rows = database
    .prepare(
      `SELECT filename_lc AS filenameLc
       FROM search_filename_dict
       WHERE filename_lc LIKE ? ESCAPE '\\'
       LIMIT ?`
    )
    .all(likePattern, fetchLimit) as Array<{ filenameLc: string }>;
  return {
    filenames: rows.length > maxRows ? [] : rows.map((row) => row.filenameLc),
    truncated: rows.length > maxRows
  };
}

// Defer broad filename scans until more selective terms have narrowed the post set.
// Only the candidate intersection changes order. Scoring and member hits use the original indices.
function* candidateTerms(database: DatabaseSync, tokens: string[]) {
  const broad = [];
  for (const [index, token] of tokens.entries()) {
    const term = { index, ...findMatchingFilenames(database, token) };
    if (term.truncated) broad.push(term);
    else yield term;
  }
  yield* broad;
}

// Full-query plus token weights from computeBestImageRankStreamingSql, for one exact token.
const SINGLE_FILENAME_SCORE_SQL = `CASE INSTR(LOWER(i.filename), ?)
  WHEN 0 THEN 0
  WHEN 1 THEN CASE WHEN LOWER(i.filename) = ? THEN 258 ELSE 198 END
  ELSE 158 END`;

function isDenseFilenameToken(database: DatabaseSync, token: string): boolean {
  // Only advance an ASCII final character to form an exact binary prefix range.
  if (token.charCodeAt(token.length - 1) >= 0x7f) return false;
  // A bounded sample chooses the plan only. Old dictionary names and prefix
  // hits (which would still need scoring) are poor predictors of early exits.
  const sample = database.prepare(`
    SELECT AVG(INSTR(LOWER(i.filename), ?) > 1) AS share
    FROM (
      SELECT id FROM posts WHERE is_deleted = 0 AND is_trashed = 0
      ORDER BY sort_timestamp DESC, id DESC LIMIT 256
    ) AS p
    CROSS JOIN post_items AS pi ON pi.post_id = p.id AND pi.position = 1
    CROSS JOIN images AS i ON i.id = pi.image_id
    WHERE i.is_deleted = 0 AND i.is_trashed = 0
  `).get(token) as { share: number | null };
  return (sample.share ?? 0) >= 2 / 3;
}

interface TokenImageMatchResult {
  matchedPostIds: Set<number>;
  hasExifMatch: boolean;
  singlePassImageRankByPost: Map<number, number> | null;
}

function findImageMatchedPostIdsForToken(
  database: DatabaseSync,
  token: string,
  filenameMatch: ReturnType<typeof findMatchingFilenames>,
  options: {
    singleTokenQuery?: string;
    restrictToPostIds?: Set<number> | null;
  } = {}
): TokenImageMatchResult {
  const matchedPostIds = new Set<number>();
  const { filenames, truncated } = filenameMatch;
  const scope = options.restrictToPostIds;
  const limited = truncated && scope && scope.size <= SCOPED_IMAGE_POST_LIMIT;
  const single = options.singleTokenQuery;
  const singlePassImageRankByPost = single === undefined ? null : new Map<number, number>();

  // The dictionary is already lowercased. Use the same literal search as scoring:
  // LIKE stops at embedded NULs that can survive EXIF import.
  // In a restricted search, check the compact EXIF index before fetching the image
  // for visibility. The unrestricted search starts at the matching dictionary IDs.
  const matchingExifDictRows = database
    .prepare(
      `
      SELECT id
      FROM search_exif_dict
      WHERE INSTR(camera_make, ?) > 0
         OR INSTR(camera_model, ?) > 0
         OR INSTR(lens_model, ?) > 0
      `
    )
    .all(token, token, token) as Array<{ id: number }>;

  const hasExifMatch = matchingExifDictRows.length > 0;
  if (hasExifMatch && singlePassImageRankByPost && truncated && !scope) {
    // The filename pass below sees every visible filename hit. Only EXIF hits
    // can improve that maximum. Score both fields on the SAME member here.
    const matches = database.prepare(`
      WITH weighted AS MATERIALIZED (
        SELECT id, (INSTR(camera_make, ?) > 0) * 26 + (INSTR(camera_model, ?) > 0) * 26
                 + (INSTR(lens_model, ?) > 0) * 24 AS bonus
        FROM search_exif_dict
      )
      SELECT DISTINCT pi.post_id AS postId, d.bonus + ${SINGLE_FILENAME_SCORE_SQL} AS rank
      FROM weighted AS d
      CROSS JOIN image_search_exif AS e ON e.exif_dict_id = d.id
      CROSS JOIN post_items AS pi ON pi.image_id = e.image_id
      CROSS JOIN images AS i ON i.id = pi.image_id
      WHERE d.bonus > 0 AND i.is_deleted = 0 AND i.is_trashed = 0
    `);
    for (const row of matches.iterate(token, token, token, token, token) as Iterable<{ postId: number; rank: number }>) {
      if (row.rank > (singlePassImageRankByPost.get(row.postId) ?? 0)) {
        singlePassImageRankByPost.set(row.postId, row.rank);
      }
    }
  } else if (hasExifMatch) {
    const exifDictIds = matchingExifDictRows.map((row) => row.id);
    if (options.restrictToPostIds && options.restrictToPostIds.size <= SCOPED_IMAGE_POST_LIMIT) {
      if (options.restrictToPostIds.size > 0) {
        const restrictedExifStmt = database.prepare(
          `
          SELECT CAST(p.value AS INTEGER) AS postId
          FROM json_each(?) AS p
          WHERE EXISTS (
            SELECT 1
            FROM post_items AS pi
            CROSS JOIN image_search_exif AS e ON e.image_id = pi.image_id
            CROSS JOIN images AS i ON i.id = pi.image_id
            WHERE pi.post_id = CAST(p.value AS INTEGER)
              AND i.is_deleted = 0 AND i.is_trashed = 0
              AND e.exif_dict_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
          )
          `
        );
        for (const row of restrictedExifStmt.iterate(
          JSON.stringify([...options.restrictToPostIds]),
          JSON.stringify(exifDictIds)
        ) as Iterable<{ postId: number }>) {
          matchedPostIds.add(row.postId);
        }
      }
    } else {
      const exifStmt = database.prepare(
        `
        SELECT DISTINCT pi.post_id AS postId
        FROM json_each(?) AS d
        CROSS JOIN image_search_exif AS e ON e.exif_dict_id = CAST(d.value AS INTEGER)
        CROSS JOIN post_items AS pi ON pi.image_id = e.image_id
        CROSS JOIN images AS i ON i.id = pi.image_id
        WHERE i.is_deleted = 0 AND i.is_trashed = 0
        `
      );
      for (const row of exifStmt.iterate(JSON.stringify(exifDictIds)) as Iterable<{ postId: number }>) {
        if (!options.restrictToPostIds || options.restrictToPostIds.has(row.postId)) {
          matchedPostIds.add(row.postId);
        }
      }
    }
  }

  // 2. Bounded dictionary/FTS5 filename lookup with broad-token covering-index fallback.
  if (limited && single === undefined) {
    // For multi-token queries the same-image check still runs later. Stop at the first hit here.
    const restricted = database.prepare(`
      SELECT CAST(p.value AS INTEGER) AS postId
      FROM json_each(?) AS p
      WHERE EXISTS (
        SELECT 1
        FROM post_items AS pi
        CROSS JOIN images AS i ON i.id = pi.image_id
        WHERE pi.post_id = CAST(p.value AS INTEGER)
          AND i.is_deleted = 0 AND i.is_trashed = 0
          AND INSTR(LOWER(i.filename), ?) > 0
      )
    `);
    for (const row of restricted.iterate(JSON.stringify([...scope]), token) as Iterable<{ postId: number }>) {
      matchedPostIds.add(row.postId);
    }
  } else if (truncated || filenames.length > 0) {
    // Preserve selective dictionary lookup and avoid a full index scan for small filtered sets.
    const rank = single === undefined ? '' : `, ${SINGLE_FILENAME_SCORE_SQL} AS rank`;
    const select = `SELECT DISTINCT pi.post_id AS postId${rank}`;
    let sql: string;
    let params: string[] = single === undefined ? [] : [single, single];
    if (!truncated) {
      sql = `${select} FROM json_each(?) AS fn
        CROSS JOIN images AS i INDEXED BY idx_images_filename_lc_visible
          ON LOWER(i.filename) = fn.value AND i.is_deleted = 0 AND i.is_trashed = 0
        CROSS JOIN post_items AS pi ON pi.image_id = i.id`;
      params.push(JSON.stringify(filenames));
    } else if (limited) {
      sql = `${select} FROM json_each(?) AS p
        CROSS JOIN post_items AS pi ON pi.post_id = CAST(p.value AS INTEGER)
        CROSS JOIN images AS i ON i.id = pi.image_id
        WHERE i.is_deleted = 0 AND i.is_trashed = 0 AND INSTR(LOWER(i.filename), ?) > 0`;
      params.push(JSON.stringify([...scope]), token);
    } else if (single !== undefined && !scope && isDenseFilenameToken(database, token)) {
      // One visible containment hit per post suffices for the base score. Only
      // exact/prefix hits can beat it, and those use an indexed prefix range.
      sql = `
        SELECT p.id AS postId, 158 AS rank FROM posts AS p WHERE EXISTS (
          SELECT 1 FROM post_items AS pi
          CROSS JOIN images AS i ON i.id = pi.image_id
          WHERE pi.post_id = p.id AND i.is_deleted = 0 AND i.is_trashed = 0
            AND INSTR(LOWER(i.filename), ?) > 0
        )
        UNION ALL
        ${select} FROM images AS i INDEXED BY idx_images_filename_lc_visible
        CROSS JOIN post_items AS pi ON pi.image_id = i.id
        WHERE i.is_deleted = 0 AND i.is_trashed = 0 AND LOWER(i.filename) >= ? AND LOWER(i.filename) < ?`;
      // Explicit bounds keep the expression index usable for numeric prefixes too.
      const end = token.slice(0, -1) + String.fromCharCode(token.charCodeAt(token.length - 1) + 1);
      params = [token, single, single, token, end];
    } else {
      sql = `${select} FROM images AS i INDEXED BY idx_images_filename_lc_visible
        CROSS JOIN post_items AS pi ON pi.image_id = i.id
        WHERE i.is_deleted = 0 AND i.is_trashed = 0 AND INSTR(LOWER(i.filename), ?) > 0`;
      params.push(token);
    }

    const matches = database.prepare(sql);
    for (const row of matches.iterate(...params) as Iterable<{ postId: number; rank?: number }>) {
      if ((scope && !scope.has(row.postId)) || matchedPostIds.has(row.postId)) continue;
      if (!singlePassImageRankByPost || row.rank === undefined) {
        matchedPostIds.add(row.postId);
      } else if (row.rank > (singlePassImageRankByPost.get(row.postId) ?? 0)) {
        singlePassImageRankByPost.set(row.postId, row.rank);
      }
    }
    if (singlePassImageRankByPost) {
      for (const id of singlePassImageRankByPost.keys()) matchedPostIds.add(id);
    }
  }
  return { matchedPostIds, hasExifMatch, singlePassImageRankByPost };
}

function computeBestImageRankStreamingSql(
  database: DatabaseSync,
  postsNeedingImageScan: number[],
  postState: Map<
    number,
    {
      sortTimestamp: number;
      postRank: number;
      unmatchedTokensAtPostLevel: number[];
      needsImageInspection: boolean;
    }
  >,
  normalizedQuery: string,
  normalizedTokens: string[],
  exifMatchedTokenIndices: Set<number>
): Map<number, number> {
  const bestImageRankByPost = new Map<number, number>();
  if (postsNeedingImageScan.length === 0) {
    return bestImageRankByPost;
  }

  const hasAnyExifMatch = exifMatchedTokenIndices.size > 0;

  // Group posts by their required-token bitmask (typically 1-2 distinct masks) so SQLite
  // aggregates MAX(imgRank) natively in C and streams only 1 tiny row per post via .iterate().
  if (normalizedTokens.length <= MAX_BITMASK_TOKENS) {
    const postsByReqMask = new Map<number, number[]>();
    for (const postId of postsNeedingImageScan) {
      const state = postState.get(postId);
      if (!state) continue;
      let reqMask = 0;
      for (const tokenIdx of state.unmatchedTokensAtPostLevel) {
        reqMask |= 1 << tokenIdx;
      }
      let bucket = postsByReqMask.get(reqMask);
      if (!bucket) {
        bucket = [];
        postsByReqMask.set(reqMask, bucket);
      }
      bucket.push(postId);
    }

    const rankParts: string[] = [
      'CASE WHEN LOWER(i.filename) = ? THEN 240 WHEN INSTR(LOWER(i.filename), ?) = 1 THEN 180 WHEN INSTR(LOWER(i.filename), ?) > 0 THEN 140 ELSE 0 END'
    ];
    const baseRankParams: Array<string | number> = [normalizedQuery, normalizedQuery, normalizedQuery];

    if (hasAnyExifMatch) {
      rankParts.push(
        "CASE WHEN INSTR(COALESCE(d.camera_make, ''), ?) > 0 THEN 20 ELSE 0 END",
        "CASE WHEN INSTR(COALESCE(d.camera_model, ''), ?) > 0 THEN 20 ELSE 0 END",
        "CASE WHEN INSTR(COALESCE(d.lens_model, ''), ?) > 0 THEN 18 ELSE 0 END"
      );
      baseRankParams.push(normalizedQuery, normalizedQuery, normalizedQuery);
    }

    for (let idx = 0; idx < normalizedTokens.length; idx += 1) {
      const token = normalizedTokens[idx]!;
      rankParts.push('CASE WHEN INSTR(LOWER(i.filename), ?) > 0 THEN 18 ELSE 0 END');
      baseRankParams.push(token);
      if (exifMatchedTokenIndices.has(idx)) {
        rankParts.push(
          "CASE WHEN INSTR(COALESCE(d.camera_make, ''), ?) > 0 THEN 6 ELSE 0 END",
          "CASE WHEN INSTR(COALESCE(d.camera_model, ''), ?) > 0 THEN 6 ELSE 0 END",
          "CASE WHEN INSTR(COALESCE(d.lens_model, ''), ?) > 0 THEN 6 ELSE 0 END"
        );
        baseRankParams.push(token, token, token);
      }
    }

    const rankExprSql = rankParts.join(' + ');
    const exifJoinSql = hasAnyExifMatch
      ? 'LEFT JOIN image_search_exif AS e ON e.image_id = i.id\n        LEFT JOIN search_exif_dict AS d ON d.id = e.exif_dict_id'
      : '';

    for (const [reqMask, bucketPostIds] of postsByReqMask) {
      const whereParts: string[] = [];
      const whereParams: Array<string | number> = [];
      if (reqMask !== 0) {
        for (let idx = 0; idx < normalizedTokens.length; idx += 1) {
          if ((reqMask & (1 << idx)) === 0) continue;
          const token = normalizedTokens[idx]!;
          if (exifMatchedTokenIndices.has(idx)) {
            whereParts.push(
              "(INSTR(LOWER(i.filename), ?) > 0 OR INSTR(COALESCE(d.camera_make, ''), ?) > 0 OR INSTR(COALESCE(d.camera_model, ''), ?) > 0 OR INSTR(COALESCE(d.lens_model, ''), ?) > 0)"
            );
            whereParams.push(token, token, token, token);
          } else {
            whereParts.push('INSTR(LOWER(i.filename), ?) > 0');
            whereParams.push(token);
          }
        }
      }

      // Aggregate one indexed post range at a time. A global GROUP BY would sort
      // every eligible member into a temporary B-tree, even for a few large sets.
      const required = whereParts.length > 0 ? `AND ${whereParts.join(' AND ')}` : '';
      const sql = `
        SELECT CAST(p.value AS INTEGER) AS postId, (
          SELECT MAX(${rankExprSql})
          FROM post_items AS pi
          CROSS JOIN images AS i ON i.id = pi.image_id AND i.is_deleted = 0 AND i.is_trashed = 0
          ${exifJoinSql}
          WHERE pi.post_id = CAST(p.value AS INTEGER) ${required}
        ) AS bestRank
        FROM json_each(?) AS p
      `;
      const stmt = database.prepare(sql);
      for (const row of stmt.iterate(...baseRankParams, ...whereParams, JSON.stringify(bucketPostIds)) as Iterable<{
        postId: number;
        bestRank: number | null;
      }>) {
        // MAX over an empty set means no single visible member satisfied every required term.
        if (row.bestRank !== null) bestImageRankByPost.set(row.postId, row.bestRank);
      }
    }

    return bestImageRankByPost;
  }

  // Fallback for unusually long (>30 distinct token) queries: stream via .iterate() with zero full materialization.
  const streamStmt = database.prepare(
    `
    SELECT
      pi.post_id AS postId,
      LOWER(i.filename) AS filenameLc,
      COALESCE(d.camera_make, '') AS cameraMake,
      COALESCE(d.camera_model, '') AS cameraModel,
      COALESCE(d.lens_model, '') AS lensModel
    FROM json_each(?) AS p
    CROSS JOIN post_items AS pi ON pi.post_id = CAST(p.value AS INTEGER)
    CROSS JOIN images AS i ON i.id = pi.image_id AND i.is_deleted = 0 AND i.is_trashed = 0
    LEFT JOIN image_search_exif AS e ON e.image_id = i.id
    LEFT JOIN search_exif_dict AS d ON d.id = e.exif_dict_id
    `
  );

  for (const img of streamStmt.iterate(JSON.stringify(postsNeedingImageScan)) as Iterable<{
    postId: number;
    filenameLc: string;
    cameraMake: string;
    cameraModel: string;
    lensModel: string;
  }>) {
    const state = postState.get(img.postId);
    if (!state) continue;

    let allMissingSatisfied = true;
    for (const tokenIdx of state.unmatchedTokensAtPostLevel) {
      const token = normalizedTokens[tokenIdx]!;
      if (
        !img.filenameLc.includes(token) &&
        !img.cameraMake.includes(token) &&
        !img.cameraModel.includes(token) &&
        !img.lensModel.includes(token)
      ) {
        allMissingSatisfied = false;
        break;
      }
    }
    if (!allMissingSatisfied) continue;

    let imgRank = tieredScore(img.filenameLc, normalizedQuery, [240, 180, 140]);
    if (img.cameraMake.includes(normalizedQuery)) imgRank += 20;
    if (img.cameraModel.includes(normalizedQuery)) imgRank += 20;
    if (img.lensModel.includes(normalizedQuery)) imgRank += 18;

    for (const token of normalizedTokens) {
      if (img.filenameLc.includes(token)) imgRank += 18;
      if (img.cameraMake.includes(token)) imgRank += 6;
      if (img.cameraModel.includes(token)) imgRank += 6;
      if (img.lensModel.includes(token)) imgRank += 6;
    }

    const prev = bestImageRankByPost.get(img.postId);
    if (prev === undefined || imgRank > prev) {
      bestImageRankByPost.set(img.postId, imgRank);
    }
  }

  return bestImageRankByPost;
}

function findWorkTagMatchedPostIds(database: DatabaseSync, token: string): Set<number> {
  const matched = new Set<number>();
  if (
    !tableExists(database, 'work_tags') ||
    !tableExists(database, 'work_tag_definitions') ||
    !tableExists(database, 'work_tag_aliases')
  ) {
    return matched;
  }
  const normalizedToken = normalizeWorkTagText(token);
  if (!normalizedToken) {
    return matched;
  }
  const likeNormalized = toContainsLike(normalizedToken);
  const likeRaw = toContainsLike(token);
  const tagRows = database
    .prepare(
      `SELECT DISTINCT id AS tagId
       FROM work_tag_definitions
       WHERE normalized_name LIKE ? ESCAPE '\\'
          OR LOWER(display_name) LIKE ? ESCAPE '\\'
          OR LOWER(slug) LIKE ? ESCAPE '\\'
       UNION
       SELECT DISTINCT tag_id AS tagId
       FROM work_tag_aliases
       WHERE is_enabled = 1
         AND (normalized_alias LIKE ? ESCAPE '\\' OR LOWER(alias) LIKE ? ESCAPE '\\')`
    )
    .all(likeNormalized, likeRaw, likeRaw, likeNormalized, likeRaw) as Array<{ tagId: number }>;
  if (tagRows.length === 0) {
    return matched;
  }
  const projection = getVisibleWorkPostProjection(database);
  if (projection.workToPostIds.size === 0) {
    return matched;
  }
  const workRows = database
    .prepare(
      `SELECT DISTINCT work_id AS workId
       FROM work_tags
       WHERE status = 'active'
         AND tag_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
    )
    .all(JSON.stringify(tagRows.map((row) => Number(row.tagId)))) as Array<{ workId: number }>;
  for (const row of workRows) {
    const postIds = projection.workToPostIds.get(Number(row.workId));
    if (!postIds) continue;
    for (const postId of postIds) {
      matched.add(postId);
    }
  }
  return matched;
}

function loadLinkedWorkTagTermsForPosts(
  database: DatabaseSync,
  postRows: ReadonlyArray<{ postId: number }>
): Map<number, Array<{ displayLc: string; normalized: string; slugLc: string }>> {
  const result = new Map<number, Array<{ displayLc: string; normalized: string; slugLc: string }>>();
  if (
    postRows.length === 0 ||
    !tableExists(database, 'work_tags') ||
    !tableExists(database, 'work_tag_definitions') ||
    !tableExists(database, 'work_tag_aliases')
  ) {
    return result;
  }
  const projection = getVisibleWorkPostProjection(database);
  const workIds: number[] = [];
  const postToWorkId = new Map<number, number>();
  for (const row of postRows) {
    const resolved = projection.postToWork.get(row.postId);
    if (resolved) {
      postToWorkId.set(row.postId, resolved.workId);
      workIds.push(resolved.workId);
    }
  }
  const uniqueWorkIds = [...new Set(workIds)];
  if (uniqueWorkIds.length === 0) {
    return result;
  }

  const tagRows = database
    .prepare(
      `SELECT
         wt.work_id AS workId,
         d.id AS tagId,
         LOWER(d.display_name) AS displayLc,
         d.normalized_name AS normalized,
         LOWER(d.slug) AS slugLc
       FROM work_tags wt
       INNER JOIN work_tag_definitions d ON d.id = wt.tag_id
       WHERE wt.status = 'active'
         AND wt.work_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
    )
    .all(JSON.stringify(uniqueWorkIds)) as Array<{
    workId: number;
    tagId: number;
    displayLc: string;
    normalized: string;
    slugLc: string;
  }>;
  if (tagRows.length === 0) {
    return result;
  }

  const uniqueTagIds = [...new Set(tagRows.map((row) => Number(row.tagId)))];
  const aliasesByTagId = new Map<number, Array<{ aliasLc: string; normalizedAlias: string }>>();
  const aliasRows = database
    .prepare(
      `SELECT tag_id AS tagId, LOWER(alias) AS aliasLc, normalized_alias AS normalizedAlias
       FROM work_tag_aliases
       WHERE is_enabled = 1
         AND tag_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
    )
    .all(JSON.stringify(uniqueTagIds)) as Array<{
    tagId: number;
    aliasLc: string;
    normalizedAlias: string;
  }>;
  for (const row of aliasRows) {
    const tid = Number(row.tagId);
    const list = aliasesByTagId.get(tid) ?? [];
    list.push({ aliasLc: row.aliasLc, normalizedAlias: row.normalizedAlias });
    aliasesByTagId.set(tid, list);
  }

  const termsByWorkId = new Map<number, Array<{ displayLc: string; normalized: string; slugLc: string }>>();
  for (const row of tagRows) {
    const wid = Number(row.workId);
    const list = termsByWorkId.get(wid) ?? [];
    list.push({ displayLc: row.displayLc, normalized: row.normalized, slugLc: row.slugLc });
    const aliases = aliasesByTagId.get(Number(row.tagId));
    if (aliases) {
      for (const alias of aliases) {
        list.push({ displayLc: alias.aliasLc, normalized: alias.normalizedAlias, slugLc: '' });
      }
    }
    termsByWorkId.set(wid, list);
  }

  for (const [postId, workId] of postToWorkId) {
    const terms = termsByWorkId.get(workId);
    if (terms && terms.length > 0) {
      result.set(postId, terms);
    }
  }
  return result;
}

export function searchVisiblePostMatches(
  query: string,
  deps: SearchDependencies
): MediaSearchMatch[] {
  const { database, visiblePostWhereSql, restrictToPostIds } = deps;
  const normalizedQuery = normalizeSearchQuery(query);
  if (normalizedQuery.length === 0) {
    return [];
  }
  if (restrictToPostIds && restrictToPostIds.size === 0) {
    return [];
  }

  const normalizedTokens = [...new Set(normalizedQuery.split(' ').filter(Boolean))];
  const uniqueOwnerByFolderId = loadUniqueFolderOwners(database);
  const tokenIdentityTerms = normalizedTokens.map((token) => normalizeCreatorIdentity(token));
  const queryIdentityTerm = normalizeCreatorIdentity(normalizedQuery);
  const queryTagTerm = normalizeWorkTagText(normalizedQuery);
  const tokenTagTerms = normalizedTokens.map((token) => normalizeWorkTagText(token));

  let candidatePostIds: Set<number> | null = restrictToPostIds ? new Set(restrictToPostIds) : null;
  const anyImageMatchedPostIds = new Set<number>();
  const exifMatchedTokenIndices = new Set<number>();
  let singlePassImageRankByPost: Map<number, number> | null = null;
  // SQLite LIKE can truncate a pattern at NUL. Keep the full INSTR verification in that case.
  const isSingleExactTokenQuery =
    normalizedTokens.length === 1 && normalizedQuery === normalizedTokens[0] && !normalizedQuery.includes('\0');

  for (const term of candidateTerms(database, normalizedTokens)) {
    const i = term.index;
    const token = normalizedTokens[i]!;
    const identityTerm = tokenIdentityTerms[i]!;
    const likePattern = toContainsLike(token);

    // 1a. Canonical creator name / alias folder matches (in-memory over ~220 folders).
    const matchedCreatorFolderIds: number[] = [];
    for (const [folderId, owner] of uniqueOwnerByFolderId) {
      const nameHit = matchesTermMode(owner.canonicalNameLc, owner.normalizedName, token, identityTerm, 'contains');
      const aliasHit =
        !nameHit &&
        owner.aliases.some((alias) =>
          matchesTermMode(alias.aliasLc, alias.normalizedAlias, token, identityTerm, 'contains')
        );
      if (nameHit || aliasHit) {
        matchedCreatorFolderIds.push(folderId);
      }
    }

    // 1b. Post/folder text matches (only ~11k posts, zero images table scan; full visibility applied in Phase 2).
    const tokenPostIds = new Set<number>();
    const postTextRows = database
      .prepare(
        `
        SELECT posts.id AS postId
        FROM posts
        INNER JOIN folders ON folders.id = posts.folder_id
        WHERE ${FAST_VISIBLE_CANDIDATE_WHERE_SQL}
          AND (
            LOWER(COALESCE(posts.caption, '')) LIKE ? ESCAPE '\\'
            OR LOWER(folders.name) LIKE ? ESCAPE '\\'
            OR LOWER(folders.slug) LIKE ? ESCAPE '\\'
            OR LOWER(folders.folder_path) LIKE ? ESCAPE '\\'
            OR LOWER(posts.source_path) LIKE ? ESCAPE '\\'
          )
        `
      )
      .all(likePattern, likePattern, likePattern, likePattern, likePattern) as Array<{ postId: number }>;
    for (const row of postTextRows) {
      tokenPostIds.add(row.postId);
    }

    if (matchedCreatorFolderIds.length > 0) {
      const creatorPostRows = database
        .prepare(
          `
          SELECT posts.id AS postId
          FROM posts
          INNER JOIN folders ON folders.id = posts.folder_id
          WHERE posts.folder_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
            AND ${FAST_VISIBLE_CANDIDATE_WHERE_SQL}
          `
        )
        .all(JSON.stringify(matchedCreatorFolderIds)) as Array<{ postId: number }>;
      for (const row of creatorPostRows) {
        tokenPostIds.add(row.postId);
      }
    }

    // 1c. Work display title matches.
    for (const postId of findWorkDisplayTitlePostIds(database, token, uniqueOwnerByFolderId)) {
      tokenPostIds.add(postId);
    }

    // 1c-2. Work namespace tag & alias matches.
    for (const postId of findWorkTagMatchedPostIds(database, token)) {
      tokenPostIds.add(postId);
    }

    // 1d. Image filename + EXIF matches via dictionary & FTS5 (bounded for broad tokens).
    const imageMatchResult = findImageMatchedPostIdsForToken(database, token, term, {
      singleTokenQuery: isSingleExactTokenQuery ? normalizedQuery : undefined,
      restrictToPostIds: candidatePostIds
    });
    if (imageMatchResult.hasExifMatch) {
      exifMatchedTokenIndices.add(i);
    }
    if (imageMatchResult.singlePassImageRankByPost) {
      singlePassImageRankByPost = imageMatchResult.singlePassImageRankByPost;
    }
    for (const postId of imageMatchResult.matchedPostIds) {
      tokenPostIds.add(postId);
      anyImageMatchedPostIds.add(postId);
    }

    if (candidatePostIds === null) {
      candidatePostIds = tokenPostIds;
    } else {
      const next = new Set<number>();
      for (const postId of candidatePostIds) {
        if (tokenPostIds.has(postId)) {
          next.add(postId);
        }
      }
      candidatePostIds = next;
    }

    if (candidatePostIds.size === 0) {
      return [];
    }
  }

  if (!candidatePostIds || candidatePostIds.size === 0) {
    return [];
  }

  const candidateIdList = [...candidatePostIds];

  // Phase 2: Exact ranking & exact same-row multi-token verification ONLY on candidate posts.
  // Keep rowid lookups for the candidate IDs. SQLite can otherwise walk the entire visible-time index.
  const postRows = database
    .prepare(
      `
      SELECT
        posts.id AS postId,
        posts.folder_id AS folderId,
        posts.sort_timestamp AS sortTimestamp,
        posts.source_path AS sourcePath,
        LOWER(COALESCE(posts.caption, '')) AS captionLc,
        LOWER(posts.source_path) AS sourcePathLc,
        LOWER(folders.name) AS folderNameLc,
        LOWER(folders.slug) AS folderSlugLc,
        LOWER(folders.folder_path) AS folderPathLc
      FROM posts NOT INDEXED
      INNER JOIN folders ON folders.id = posts.folder_id
      WHERE posts.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
        AND ${visiblePostWhereSql}
      `
    )
    .all(JSON.stringify(candidateIdList)) as Array<{
      postId: number;
      folderId: number;
      sortTimestamp: number;
      sourcePath: string;
      captionLc: string;
      sourcePathLc: string;
      folderNameLc: string;
      folderSlugLc: string;
      folderPathLc: string;
    }>;

  if (postRows.length === 0) {
    return [];
  }

  const workTitlesByPostId = loadLinkedWorkTitlesForPosts(
    database,
    postRows,
    uniqueOwnerByFolderId
  );
  const workTagTermsByPostId = loadLinkedWorkTagTermsForPosts(database, postRows);

  // Compute exact post-level rank and determine which posts need per-image inspection.
  const postState = new Map<
    number,
    {
      sortTimestamp: number;
      postRank: number;
      unmatchedTokensAtPostLevel: number[];
      needsImageInspection: boolean;
    }
  >();
  const postsNeedingImageScan: number[] = [];

  for (const row of postRows) {
    const owner = uniqueOwnerByFolderId.get(row.folderId);
    const workTitles = workTitlesByPostId.get(row.postId) ?? [];
    const workTagTerms = workTagTermsByPostId.get(row.postId) ?? [];

    let postRank = 0;
    postRank += tieredScore(row.captionLc, normalizedQuery, [250, 190, 150]);
    postRank += tieredScore(row.folderNameLc, normalizedQuery, [120, 84, 56]);
    postRank += tieredScore(row.folderSlugLc, normalizedQuery, [76, 52, 36]);
    if (row.folderPathLc.includes(normalizedQuery)) postRank += 32;
    if (row.sourcePathLc.includes(normalizedQuery)) postRank += 32;

    if (workTitles.length > 0) {
      let workExact = false;
      let workPrefix = false;
      let workContains = false;
      for (const title of workTitles) {
        if (title === normalizedQuery) { workExact = true; break; }
        if (title.startsWith(normalizedQuery)) workPrefix = true;
        else if (title.includes(normalizedQuery)) workContains = true;
      }
      postRank += workExact ? 250 : workPrefix ? 190 : workContains ? 150 : 0;
    }

    if (workTagTerms.length > 0) {
      let tagExact = false;
      let tagPrefix = false;
      let tagContains = false;
      for (const term of workTagTerms) {
        if (
          term.displayLc === normalizedQuery ||
          term.slugLc === normalizedQuery ||
          (queryTagTerm.length > 0 && term.normalized === queryTagTerm)
        ) {
          tagExact = true;
          break;
        }
        if (
          term.displayLc.startsWith(normalizedQuery) ||
          term.slugLc.startsWith(normalizedQuery) ||
          (queryTagTerm.length > 0 && term.normalized.startsWith(queryTagTerm))
        ) {
          tagPrefix = true;
        } else if (
          term.displayLc.includes(normalizedQuery) ||
          term.slugLc.includes(normalizedQuery) ||
          (queryTagTerm.length > 0 && term.normalized.includes(queryTagTerm))
        ) {
          tagContains = true;
        }
      }
      postRank += tagExact ? 210 : tagPrefix ? 150 : tagContains ? 110 : 0;
    }

    if (owner) {
      if (matchesTermMode(owner.canonicalNameLc, owner.normalizedName, normalizedQuery, queryIdentityTerm, 'exact')) {
        postRank += 145;
      } else if (matchesTermMode(owner.canonicalNameLc, owner.normalizedName, normalizedQuery, queryIdentityTerm, 'prefix')) {
        postRank += 104;
      } else if (matchesTermMode(owner.canonicalNameLc, owner.normalizedName, normalizedQuery, queryIdentityTerm, 'contains')) {
        postRank += 72;
      }

      if (owner.aliases.length > 0) {
        let aliasExact = false;
        let aliasPrefix = false;
        let aliasContains = false;
        for (const alias of owner.aliases) {
          if (matchesTermMode(alias.aliasLc, alias.normalizedAlias, normalizedQuery, queryIdentityTerm, 'exact')) {
            aliasExact = true;
            break;
          }
          if (matchesTermMode(alias.aliasLc, alias.normalizedAlias, normalizedQuery, queryIdentityTerm, 'prefix')) {
            aliasPrefix = true;
          } else if (matchesTermMode(alias.aliasLc, alias.normalizedAlias, normalizedQuery, queryIdentityTerm, 'contains')) {
            aliasContains = true;
          }
        }
        postRank += aliasExact ? 135 : aliasPrefix ? 96 : aliasContains ? 66 : 0;
      }
    }

    const unmatchedTokensAtPostLevel: number[] = [];
    for (let i = 0; i < normalizedTokens.length; i += 1) {
      const token = normalizedTokens[i]!;
      const identityTerm = tokenIdentityTerms[i]!;
      const tagTerm = tokenTagTerms[i]!;
      let matched = false;
      if (row.captionLc.includes(token)) { postRank += 20; matched = true; }
      if (row.folderNameLc.includes(token)) { postRank += 12; matched = true; }
      if (row.folderSlugLc.includes(token)) { postRank += 8; matched = true; }
      if (row.folderPathLc.includes(token)) { postRank += 8; matched = true; }
      if (row.sourcePathLc.includes(token)) { postRank += 8; matched = true; }
      if (workTitles.some((title) => title.includes(token))) { postRank += 20; matched = true; }
      if (
        workTagTerms.some(
          (term) =>
            term.displayLc.includes(token) ||
            term.slugLc.includes(token) ||
            (tagTerm.length > 0 && term.normalized.includes(tagTerm))
        )
      ) {
        postRank += 22;
        matched = true;
      }
      if (owner && matchesTermMode(owner.canonicalNameLc, owner.normalizedName, token, identityTerm, 'contains')) {
        postRank += 15;
        matched = true;
      }
      if (
        owner &&
        owner.aliases.some((alias) =>
          matchesTermMode(alias.aliasLc, alias.normalizedAlias, token, identityTerm, 'contains')
        )
      ) {
        postRank += 14;
        matched = true;
      }
      if (!matched) {
        unmatchedTokensAtPostLevel.push(i);
      }
    }

    const needsImageInspection = anyImageMatchedPostIds.has(row.postId);
    if (!needsImageInspection && unmatchedTokensAtPostLevel.length > 0) {
      // Cannot match without an image hit.
      continue;
    }

    postState.set(row.postId, {
      sortTimestamp: row.sortTimestamp,
      postRank,
      unmatchedTokensAtPostLevel,
      needsImageInspection
    });
    if (needsImageInspection && !singlePassImageRankByPost?.has(row.postId)) {
      postsNeedingImageScan.push(row.postId);
    }
  }

  const bestImageRankByPost = computeBestImageRankStreamingSql(
    database,
    postsNeedingImageScan,
    postState,
    normalizedQuery,
    normalizedTokens,
    exifMatchedTokenIndices
  );

  const matches: MediaSearchMatch[] = [];
  for (const [postId, state] of postState) {
    if (state.needsImageInspection) {
      const bestImageRank = singlePassImageRankByPost?.get(postId) ?? bestImageRankByPost.get(postId);
      if (bestImageRank === undefined) {
        // Multi-token mismatch: no single image row satisfied the unmatched tokens,
        // or the post had 0 post_items.
        continue;
      }
      matches.push({
        postId,
        searchRank: state.postRank + bestImageRank,
        sortTimestamp: state.sortTimestamp,
        ...(state.unmatchedTokensAtPostLevel.length > 0
          ? { memberMatchedTokenIndices: state.unmatchedTokensAtPostLevel }
          : {})
      });
    } else {
      // Every token matched at post-level AND zero images matched any token -> exact imageRank = 0.
      // Verify the post has at least one post_item (always true for visible posts).
      matches.push({
        postId,
        searchRank: state.postRank,
        sortTimestamp: state.sortTimestamp
      });
    }
  }

  matches.sort(
    (a, b) =>
      b.searchRank - a.searchRank ||
      b.sortTimestamp - a.sortTimestamp ||
      b.postId - a.postId
  );

  return matches;
}

function hasNonAsciiCasedChar(value: string): boolean {
  for (const ch of value) {
    if ((ch.codePointAt(0) ?? 0) > 0x7f && ch.toLocaleUpperCase() !== ch.toLocaleLowerCase()) {
      return true;
    }
  }
  return false;
}

export function resolveSearchMatchedMembers(
  database: DatabaseSync,
  query: string,
  pageMatches: ReadonlyArray<MediaSearchMatch>,
  hydratedPosts: ReadonlyArray<{
    id: number;
    itemCount?: number;
    mediaCount?: number;
    mediaItems?: ReadonlyArray<{ imageId: number; position: number }>;
  }>
): Map<number, SearchMatchedMember> {
  const result = new Map<number, SearchMatchedMember>();
  const normalizedQuery = normalizeSearchQuery(query);
  if (normalizedQuery.length === 0 || pageMatches.length === 0 || hydratedPosts.length === 0) {
    return result;
  }

  const normalizedTokens = [...new Set(normalizedQuery.split(' ').filter(Boolean))];
  if (normalizedTokens.length === 0) {
    return result;
  }

  const postById = new Map(hydratedPosts.map((post) => [post.id, post]));
  const tokenIndicesByPostId = new Map<number, number[]>();
  const targetPostIds: number[] = [];

  for (const match of pageMatches) {
    if (!match.memberMatchedTokenIndices || match.memberMatchedTokenIndices.length === 0) {
      continue;
    }
    const post = postById.get(match.postId);
    if (!post) {
      continue;
    }
    const knownCount =
      typeof post.mediaCount === 'number' && Number.isFinite(post.mediaCount)
        ? post.mediaCount
        : typeof post.itemCount === 'number' && Number.isFinite(post.itemCount)
          ? post.itemCount
          : post.mediaItems?.length;
    if (knownCount !== undefined && knownCount <= 1) {
      continue;
    }
    tokenIndicesByPostId.set(match.postId, match.memberMatchedTokenIndices);
    targetPostIds.push(match.postId);
  }

  if (targetPostIds.length === 0) {
    return result;
  }

  const hasMediaTrashEntries = tableExists(database, 'media_trash_entries');
  const activeMediaTrashClause = hasMediaTrashEntries
    ? 'AND NOT EXISTS (SELECT 1 FROM media_trash_entries AS m WHERE m.image_id = i.id AND m.active = 1)'
    : '';

  let needsUnicodeCaseFold = false;
  if (normalizedTokens.length <= MAX_BITMASK_TOKENS) {
    const usedTokenIndices = new Set<number>();
    for (const indices of tokenIndicesByPostId.values()) {
      for (const idx of indices) {
        usedTokenIndices.add(idx);
      }
    }
    for (const idx of usedTokenIndices) {
      const token = normalizedTokens[idx];
      if (token && hasNonAsciiCasedChar(token)) {
        needsUnicodeCaseFold = true;
        break;
      }
    }
  }

  if (normalizedTokens.length <= MAX_BITMASK_TOKENS && !needsUnicodeCaseFold) {
    const postsByReqMask = new Map<number, number[]>();
    for (const postId of targetPostIds) {
      const requiredTokenIndices = tokenIndicesByPostId.get(postId);
      if (!requiredTokenIndices || requiredTokenIndices.length === 0) {
        continue;
      }
      let reqMask = 0;
      for (const tokenIdx of requiredTokenIndices) {
        if (normalizedTokens[tokenIdx]) {
          reqMask |= 1 << tokenIdx;
        }
      }
      if (reqMask === 0) {
        continue;
      }
      let bucket = postsByReqMask.get(reqMask);
      if (!bucket) {
        bucket = [];
        postsByReqMask.set(reqMask, bucket);
      }
      bucket.push(postId);
    }

    for (const [reqMask, bucketPostIds] of postsByReqMask) {
      const tokenPredicates: string[] = [];
      const tokenParams: string[] = [];
      for (let idx = 0; idx < normalizedTokens.length; idx += 1) {
        if ((reqMask & (1 << idx)) === 0) {
          continue;
        }
        const token = normalizedTokens[idx]!;
        tokenPredicates.push(
          '(INSTR(filenameLc, ?) > 0 OR INSTR(cameraMake, ?) > 0 OR INSTR(cameraModel, ?) > 0 OR INSTR(lensModel, ?) > 0)'
        );
        tokenParams.push(token, token, token, token);
      }

      if (tokenPredicates.length === 0) {
        continue;
      }

      const rows = database
        .prepare(
          `
          WITH visible_members AS (
            SELECT
              pi.post_id AS postId,
              i.id AS imageId,
              ROW_NUMBER() OVER (PARTITION BY pi.post_id ORDER BY pi.position ASC, i.id ASC) AS visibleIndex,
              COUNT(*) OVER (PARTITION BY pi.post_id) AS visibleCount,
              LOWER(i.filename) AS filenameLc,
              COALESCE(d.camera_make, '') AS cameraMake,
              COALESCE(d.camera_model, '') AS cameraModel,
              COALESCE(d.lens_model, '') AS lensModel
            FROM json_each(?) AS p
            CROSS JOIN post_items AS pi ON pi.post_id = CAST(p.value AS INTEGER)
            CROSS JOIN images AS i ON i.id = pi.image_id
            LEFT JOIN image_search_exif AS e ON e.image_id = i.id
            LEFT JOIN search_exif_dict AS d ON d.id = e.exif_dict_id
            WHERE i.is_deleted = 0
              AND i.is_trashed = 0
              ${activeMediaTrashClause}
          ),
          matched_members AS (
            SELECT
              postId,
              imageId,
              visibleIndex,
              ROW_NUMBER() OVER (PARTITION BY postId ORDER BY visibleIndex ASC) AS matchOrdinal
            FROM visible_members
            WHERE visibleCount > 1
              AND ${tokenPredicates.join(' AND ')}
          )
          SELECT
            postId,
            imageId AS matchedMediaId,
            visibleIndex AS matchedMediaIndex
          FROM matched_members
          WHERE matchOrdinal = 1
          `
        )
        .all(JSON.stringify(bucketPostIds), ...tokenParams) as Array<{
          postId: number;
          matchedMediaId: number;
          matchedMediaIndex: number;
        }>;

      for (const row of rows) {
        result.set(row.postId, {
          matchedMediaId: Number(row.matchedMediaId),
          matchedMediaIndex: Number(row.matchedMediaIndex)
        });
      }
    }

    return result;
  }

  // Streaming fallback for >30 distinct tokens or non-ASCII cased characters (no .all() materialization).
  const streamStmt = database.prepare(
    `
    SELECT
      pi.post_id AS postId,
      i.id AS imageId,
      i.filename AS filename,
      COALESCE(d.camera_make, '') AS cameraMake,
      COALESCE(d.camera_model, '') AS cameraModel,
      COALESCE(d.lens_model, '') AS lensModel
    FROM json_each(?) AS p
    CROSS JOIN post_items AS pi ON pi.post_id = CAST(p.value AS INTEGER)
    CROSS JOIN images AS i ON i.id = pi.image_id
    LEFT JOIN image_search_exif AS e ON e.image_id = i.id
    LEFT JOIN search_exif_dict AS d ON d.id = e.exif_dict_id
    WHERE i.is_deleted = 0
      AND i.is_trashed = 0
      ${activeMediaTrashClause}
    ORDER BY pi.post_id ASC, pi.position ASC, i.id ASC
    `
  );

  let currentPostId: number | null = null;
  let visibleCount = 0;
  let firstHit: SearchMatchedMember | null = null;

  const commitPost = () => {
    if (currentPostId !== null && visibleCount > 1 && firstHit !== null) {
      result.set(currentPostId, firstHit);
    }
  };

  for (const row of streamStmt.iterate(JSON.stringify(targetPostIds)) as Iterable<{
    postId: number;
    imageId: number;
    filename: string;
    cameraMake: string;
    cameraModel: string;
    lensModel: string;
  }>) {
    if (row.postId !== currentPostId) {
      commitPost();
      currentPostId = row.postId;
      visibleCount = 0;
      firstHit = null;
    }

    visibleCount += 1;
    if (firstHit !== null) {
      continue;
    }

    const requiredTokenIndices = tokenIndicesByPostId.get(row.postId);
    if (!requiredTokenIndices || requiredTokenIndices.length === 0) {
      continue;
    }

    const filenameLc = row.filename.toLocaleLowerCase();
    const cameraMakeLc = row.cameraMake.toLocaleLowerCase();
    const cameraModelLc = row.cameraModel.toLocaleLowerCase();
    const lensModelLc = row.lensModel.toLocaleLowerCase();

    let satisfiesAll = true;
    for (const tokenIdx of requiredTokenIndices) {
      const token = normalizedTokens[tokenIdx];
      if (!token) continue;
      if (
        !filenameLc.includes(token) &&
        !cameraMakeLc.includes(token) &&
        !cameraModelLc.includes(token) &&
        !lensModelLc.includes(token)
      ) {
        satisfiesAll = false;
        break;
      }
    }

    if (satisfiesAll) {
      firstHit = {
        matchedMediaId: row.imageId,
        matchedMediaIndex: visibleCount
      };
    }
  }

  commitPost();
  return result;
}
