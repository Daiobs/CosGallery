import type { DatabaseSync } from 'node:sqlite';

import { normalizeCreatorIdentity } from '../utils/creator-identity.js';

export interface MediaSearchMatch {
  postId: number;
  searchRank: number;
  sortTimestamp: number;
}

interface SearchDependencies {
  database: DatabaseSync;
  visiblePostWhereSql: string;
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

function findWorkDisplayTitlePostIds(
  database: DatabaseSync,
  token: string,
  uniqueOwnerByFolderId: Map<number, CreatorOwnerInfo>
): Set<number> {
  const likePattern = toContainsLike(token);
  const rows = database
    .prepare(
      `
      WITH matched_works AS MATERIALIZED (
        SELECT id AS workId, creator_id AS creatorId
        FROM archive_catalog_works
        WHERE LOWER(COALESCE(display_title, '')) LIKE ? ESCAPE '\\'
          AND NOT EXISTS (SELECT 1 FROM work_removals AS removed WHERE removed.work_id = archive_catalog_works.id)
      )
      SELECT
        posts.id AS postId,
        posts.folder_id AS folderId,
        posts.source_path AS sourcePath,
        mw.workId AS workId,
        copy.post_id AS copyPostId,
        copy.match_status AS copyMatchStatus
      FROM matched_works AS mw
      CROSS JOIN archive_catalog_local_works AS copy
        ON copy.work_id = mw.workId AND copy.is_active = 1
      CROSS JOIN archive_catalog_local_creator_folders AS local_folder
        ON local_folder.id = copy.local_creator_folder_id
       AND local_folder.is_active = 1
       AND local_folder.match_status = 'matched'
       AND local_folder.creator_id = mw.creatorId
       AND local_folder.gallery_folder_id IS NOT NULL
      CROSS JOIN posts
        ON posts.folder_id = local_folder.gallery_folder_id
       AND (
         copy.post_id = posts.id
         OR (
           copy.post_id IS NULL
           AND copy.match_status = 'matched'
           AND posts.source_path = rtrim(replace(local_folder.relative_path, char(92), '/'), '/') || '/' || ltrim(replace(copy.relative_path, char(92), '/'), '/')
         )
       )
      CROSS JOIN folders ON folders.id = posts.folder_id
      WHERE ${FAST_VISIBLE_CANDIDATE_WHERE_SQL}
      `
    )
    .all(likePattern) as Array<{
      postId: number;
      folderId: number;
      sourcePath: string;
      workId: number;
      copyPostId: number | null;
      copyMatchStatus: string;
    }>;

  const matched = new Set<number>();
  if (rows.length === 0) {
    return matched;
  }

  for (const row of rows) {
    const owner = uniqueOwnerByFolderId.get(row.folderId);
    if (!owner) continue;
    if (row.copyPostId === row.postId) {
      matched.add(row.postId);
      continue;
    }
    // Check competing_copy exclusion only for fallback path-matched rows (rare legacy rows).
    const competing = database
      .prepare(
        `
        SELECT 1 AS found
        FROM archive_catalog_local_works AS competing_copy
        INNER JOIN archive_catalog_local_creator_folders AS competing_owner
          ON competing_owner.id = competing_copy.local_creator_folder_id
        WHERE competing_copy.is_active = 1
          AND competing_copy.work_id IS NOT NULL
          AND competing_copy.work_id <> ?
          AND competing_owner.is_active = 1
          AND competing_owner.match_status = 'matched'
          AND competing_owner.gallery_folder_id = ?
          AND (
            competing_copy.post_id = ?
            OR (
              competing_copy.post_id IS NULL
              AND competing_copy.match_status = 'matched'
              AND ? = rtrim(replace(competing_owner.relative_path, char(92), '/'), '/') || '/' || ltrim(replace(competing_copy.relative_path, char(92), '/'), '/')
            )
          )
        LIMIT 1
        `
      )
      .get(row.workId, row.folderId, row.postId, row.sourcePath) as { found: number } | undefined;
    if (!competing) {
      matched.add(row.postId);
    }
  }

  return matched;
}

function loadLinkedWorkTitlesForPosts(
  database: DatabaseSync,
  postIds: number[],
  uniqueOwnerByFolderId: Map<number, CreatorOwnerInfo>
): Map<number, string[]> {
  if (postIds.length === 0) return new Map();

  const rows = database
    .prepare(
      `
      SELECT
        posts.id AS postId,
        posts.folder_id AS folderId,
        posts.source_path AS sourcePath,
        work.id AS workId,
        LOWER(COALESCE(work.display_title, '')) AS titleLc,
        copy.post_id AS copyPostId
      FROM posts
      INNER JOIN archive_catalog_local_creator_folders AS local_folder
        ON local_folder.gallery_folder_id = posts.folder_id
       AND local_folder.is_active = 1
       AND local_folder.match_status = 'matched'
       AND local_folder.creator_id IS NOT NULL
      INNER JOIN archive_catalog_local_works AS copy
        ON copy.local_creator_folder_id = local_folder.id
       AND copy.is_active = 1
       AND (
         copy.post_id = posts.id
         OR (
           copy.post_id IS NULL
           AND copy.match_status = 'matched'
           AND posts.source_path = rtrim(replace(local_folder.relative_path, char(92), '/'), '/') || '/' || ltrim(replace(copy.relative_path, char(92), '/'), '/')
         )
       )
      INNER JOIN archive_catalog_works AS work
        ON work.id = copy.work_id
       AND work.creator_id = local_folder.creator_id
      WHERE posts.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM work_removals AS removed WHERE removed.work_id = work.id)
      `
    )
    .all(JSON.stringify(postIds)) as Array<{
      postId: number;
      folderId: number;
      sourcePath: string;
      workId: number;
      titleLc: string;
      copyPostId: number | null;
    }>;

  const result = new Map<number, string[]>();
  for (const row of rows) {
    if (!uniqueOwnerByFolderId.has(row.folderId)) continue;
    if (row.copyPostId !== row.postId) {
      const competing = database
        .prepare(
          `
          SELECT 1 AS found
          FROM archive_catalog_local_works AS competing_copy
          INNER JOIN archive_catalog_local_creator_folders AS competing_owner
            ON competing_owner.id = competing_copy.local_creator_folder_id
          WHERE competing_copy.is_active = 1
            AND competing_copy.work_id IS NOT NULL
            AND competing_copy.work_id <> ?
            AND competing_owner.is_active = 1
            AND competing_owner.match_status = 'matched'
            AND competing_owner.gallery_folder_id = ?
            AND (
              competing_copy.post_id = ?
              OR (
                competing_copy.post_id IS NULL
                AND competing_copy.match_status = 'matched'
                AND ? = rtrim(replace(competing_owner.relative_path, char(92), '/'), '/') || '/' || ltrim(replace(competing_copy.relative_path, char(92), '/'), '/')
              )
            )
          LIMIT 1
          `
        )
        .get(row.workId, row.folderId, row.postId, row.sourcePath) as { found: number } | undefined;
      if (competing) continue;
    }
    let list = result.get(row.postId);
    if (!list) {
      list = [];
      result.set(row.postId, list);
    }
    list.push(row.titleLc);
  }
  return result;
}

function findMatchingFilenames(database: DatabaseSync, token: string): string[] {
  const codepointLength = [...token].length;
  const likePattern = toContainsLike(token);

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
          `
        )
        .all(ftsLiteral, likePattern) as Array<{ filenameLc: string }>;
      return rows.map((row) => row.filenameLc);
    } catch {
      // Fall back to dictionary scan if an unusual character triggers FTS5 parser rejection.
    }
  }

  const rows = database
    .prepare(
      `SELECT filename_lc AS filenameLc
       FROM search_filename_dict
       WHERE filename_lc LIKE ? ESCAPE '\\'`
    )
    .all(likePattern) as Array<{ filenameLc: string }>;
  return rows.map((row) => row.filenameLc);
}

function findImageMatchedPostIdsForToken(
  database: DatabaseSync,
  token: string
): Set<number> {
  const matchedPostIds = new Set<number>();
  const likePattern = toContainsLike(token);

  // 1. Dictionary EXIF lookup (~753 rows -> sub-millisecond).
  const matchingExifDictRows = database
    .prepare(
      `
      SELECT id
      FROM search_exif_dict
      WHERE camera_make LIKE ? ESCAPE '\\'
         OR camera_model LIKE ? ESCAPE '\\'
         OR lens_model LIKE ? ESCAPE '\\'
      `
    )
    .all(likePattern, likePattern, likePattern) as Array<{ id: number }>;

  if (matchingExifDictRows.length > 0) {
    const exifDictIds = matchingExifDictRows.map((row) => row.id);
    const postRows = database
      .prepare(
        `
        SELECT DISTINCT pi.post_id AS postId
        FROM json_each(?) AS d
        INNER JOIN image_search_exif AS e ON e.exif_dict_id = CAST(d.value AS INTEGER)
        INNER JOIN post_items AS pi ON pi.image_id = e.image_id
        INNER JOIN posts ON posts.id = pi.post_id
        INNER JOIN folders ON folders.id = posts.folder_id
        WHERE ${FAST_VISIBLE_CANDIDATE_WHERE_SQL}
        `
      )
      .all(JSON.stringify(exifDictIds)) as Array<{ postId: number }>;
    for (const row of postRows) {
      matchedPostIds.add(row.postId);
    }
  }

  // 2. Dictionary/FTS5 filename lookup -> index seek on idx_images_filename_lc_visible.
  const filenames = findMatchingFilenames(database, token);
  if (filenames.length > 0) {
    const postRows = database
      .prepare(
        `
        SELECT DISTINCT pi.post_id AS postId
        FROM json_each(?) AS fn
        INNER JOIN images AS i INDEXED BY idx_images_filename_lc_visible
          ON LOWER(i.filename) = fn.value AND i.is_deleted = 0 AND i.is_trashed = 0
        INNER JOIN post_items AS pi ON pi.image_id = i.id
        INNER JOIN posts ON posts.id = pi.post_id
        INNER JOIN folders ON folders.id = posts.folder_id
        WHERE ${FAST_VISIBLE_CANDIDATE_WHERE_SQL}
        `
      )
      .all(JSON.stringify(filenames)) as Array<{ postId: number }>;
    for (const row of postRows) {
      matchedPostIds.add(row.postId);
    }
  }

  return matchedPostIds;
}

export function searchVisiblePostMatches(
  query: string,
  deps: SearchDependencies
): MediaSearchMatch[] {
  const { database, visiblePostWhereSql } = deps;
  const normalizedQuery = normalizeSearchQuery(query);
  if (normalizedQuery.length === 0) {
    return [];
  }

  const normalizedTokens = [...new Set(normalizedQuery.split(' ').filter(Boolean))];
  const uniqueOwnerByFolderId = loadUniqueFolderOwners(database);
  const tokenIdentityTerms = normalizedTokens.map((token) => normalizeCreatorIdentity(token));
  const queryIdentityTerm = normalizeCreatorIdentity(normalizedQuery);

  let candidatePostIds: Set<number> | null = null;
  const anyImageMatchedPostIds = new Set<number>();

  for (let i = 0; i < normalizedTokens.length; i += 1) {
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

    // 1d. Image filename + EXIF matches via dictionary & FTS5.
    const imageMatchedPostIds = findImageMatchedPostIdsForToken(database, token);
    for (const postId of imageMatchedPostIds) {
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
  const postRows = database
    .prepare(
      `
      SELECT
        posts.id AS postId,
        posts.folder_id AS folderId,
        posts.sort_timestamp AS sortTimestamp,
        LOWER(COALESCE(posts.caption, '')) AS captionLc,
        LOWER(posts.source_path) AS sourcePathLc,
        LOWER(folders.name) AS folderNameLc,
        LOWER(folders.slug) AS folderSlugLc,
        LOWER(folders.folder_path) AS folderPathLc
      FROM posts
      INNER JOIN folders ON folders.id = posts.folder_id
      WHERE posts.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
        AND ${visiblePostWhereSql}
      `
    )
    .all(JSON.stringify(candidateIdList)) as Array<{
      postId: number;
      folderId: number;
      sortTimestamp: number;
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
    postRows.map((row) => row.postId),
    uniqueOwnerByFolderId
  );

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
      let matched = false;
      if (row.captionLc.includes(token)) { postRank += 20; matched = true; }
      if (row.folderNameLc.includes(token)) { postRank += 12; matched = true; }
      if (row.folderSlugLc.includes(token)) { postRank += 8; matched = true; }
      if (row.folderPathLc.includes(token)) { postRank += 8; matched = true; }
      if (row.sourcePathLc.includes(token)) { postRank += 8; matched = true; }
      if (workTitles.some((title) => title.includes(token))) { postRank += 20; matched = true; }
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
    if (needsImageInspection) {
      postsNeedingImageScan.push(row.postId);
    }
  }

  const bestImageRankByPost = new Map<number, number>();
  if (postsNeedingImageScan.length > 0) {
    const imageRows = database
      .prepare(
        `
        SELECT
          pi.post_id AS postId,
          LOWER(i.filename) AS filenameLc,
          COALESCE(d.camera_make, '') AS cameraMake,
          COALESCE(d.camera_model, '') AS cameraModel,
          COALESCE(d.lens_model, '') AS lensModel
        FROM json_each(?) AS p
        INNER JOIN post_items AS pi ON pi.post_id = CAST(p.value AS INTEGER)
        INNER JOIN images AS i ON i.id = pi.image_id
        LEFT JOIN image_search_exif AS e ON e.image_id = i.id
        LEFT JOIN search_exif_dict AS d ON d.id = e.exif_dict_id
        `
      )
      .all(JSON.stringify(postsNeedingImageScan)) as Array<{
        postId: number;
        filenameLc: string;
        cameraMake: string;
        cameraModel: string;
        lensModel: string;
      }>;

    for (const img of imageRows) {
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
  }

  const matches: MediaSearchMatch[] = [];
  for (const [postId, state] of postState) {
    if (state.needsImageInspection) {
      const bestImageRank = bestImageRankByPost.get(postId);
      if (bestImageRank === undefined) {
        // Multi-token mismatch: no single image row satisfied the unmatched tokens,
        // or the post had 0 post_items.
        continue;
      }
      matches.push({
        postId,
        searchRank: state.postRank + bestImageRank,
        sortTimestamp: state.sortTimestamp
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
