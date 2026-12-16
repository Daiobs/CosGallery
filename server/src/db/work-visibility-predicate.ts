import type { DatabaseSync } from 'node:sqlite';
import { tableExists, tableHasColumn } from './schema-compat.js';

export interface WorkVisibilitySqlOptions {
  /**
   * When true (default), enforce that legacy post_id IS NULL path matching stays
   * on the same storage volume (`local_creator_folders.volume_id = folders.volume_id`).
   */
  includeVolumeCheck?: boolean;
}

export interface LegacyWorkVisibilitySupport {
  hasCatalogTables: boolean;
  hasVolumeId: boolean;
}

function normalizedFolderPathSql(expr: string): string {
  return `rtrim(replace(${expr}, char(92), '/'), '/')`;
}

function normalizedSourcePathSql(expr: string): string {
  return `rtrim(replace(${expr}, char(92), '/'), '/')`;
}

function normalizedChildPathSql(expr: string): string {
  return `rtrim(ltrim(replace(${expr}, char(92), '/'), '/'), '/')`;
}

function relativePathVariantsSql(childExpr: string): string {
  return `(
    ${childExpr},
    '/' || ${childExpr},
    ${childExpr} || '/',
    '/' || ${childExpr} || '/',
    replace(${childExpr}, '/', char(92)),
    char(92) || replace(${childExpr}, '/', char(92)),
    replace(${childExpr}, '/', char(92)) || char(92),
    char(92) || replace(${childExpr}, '/', char(92)) || char(92)
  )`;
}

function sourcePathVariantsSql(canonicalExpr: string): string {
  return `(
    ${canonicalExpr},
    ${canonicalExpr} || '/',
    replace(${canonicalExpr}, '/', char(92)),
    replace(${canonicalExpr}, '/', char(92)) || char(92)
  )`;
}

export function buildNoCompetingFolderOwnerSql(galleryFolderIdExpr: string, folderAlias: string): string {
  return `NOT EXISTS (
    SELECT 1
    FROM archive_catalog_local_creator_folders competing_folder
    WHERE competing_folder.gallery_folder_id = ${galleryFolderIdExpr}
      AND competing_folder.id <> ${folderAlias}.id
      AND competing_folder.match_status = 'matched'
      AND competing_folder.creator_id IS NOT NULL
      AND (
        (competing_folder.is_active = 1 AND (competing_folder.creator_id <> ${folderAlias}.creator_id OR ${folderAlias}.is_active = 0))
        OR (${folderAlias}.is_active = 0 AND competing_folder.creator_id <> ${folderAlias}.creator_id)
      )
  )`;
}

function buildNoCompetingLocalWorkSql(
  galleryFolderIdExpr: string,
  volumeIdExpr: string | null,
  canonicalPathExpr: string,
  copyAlias: string
): string {
  const compFolderNorm = normalizedFolderPathSql('competing_copy_folder.relative_path');
  const compChildNorm = `substr(${canonicalPathExpr}, length(${compFolderNorm}) + 2)`;
  return `NOT EXISTS (
    SELECT 1
    FROM archive_catalog_local_creator_folders competing_copy_folder
    CROSS JOIN archive_catalog_local_works competing_copy
      ON competing_copy.local_creator_folder_id = competing_copy_folder.id
    WHERE competing_copy_folder.gallery_folder_id = ${galleryFolderIdExpr}
      ${volumeIdExpr ? `AND competing_copy_folder.volume_id = ${volumeIdExpr}` : ''}
      AND competing_copy.id <> ${copyAlias}.id
      AND (competing_copy.is_active = 1 OR ${copyAlias}.is_active = 0)
      AND ${compFolderNorm} <> ''
      AND substr(${canonicalPathExpr}, 1, length(${compFolderNorm}) + 1) = ${compFolderNorm} || '/'
      AND ${compChildNorm} <> ''
      AND substr(${compChildNorm}, 1, 1) <> '/'
      AND competing_copy.relative_path IN ${relativePathVariantsSql(compChildNorm)}
  )`;
}

function buildNoCompetingReadablePostSql(
  folderIdExpr: string,
  postIdExpr: string,
  canonicalPathExpr: string
): string {
  return `NOT EXISTS (
    SELECT 1
    FROM posts competing_post
    WHERE +competing_post.folder_id = ${folderIdExpr}
      AND competing_post.id <> ${postIdExpr}
      AND +competing_post.is_deleted = 0
      AND +competing_post.is_trashed = 0
      AND competing_post.source_path IN ${sourcePathVariantsSql(canonicalPathExpr)}
  )`;
}

/**
 * Inspect whether a SQLite connection exposes the catalog tables and volume columns
 * needed by the legacy primary-copy visibility predicate. Safe for minimal `:memory:` DBs.
 */
export function canUseLegacyWorkVisibilitySql(db: DatabaseSync): LegacyWorkVisibilitySupport {
  const hasCatalogTables =
    tableExists(db, 'archive_catalog_works') &&
    tableExists(db, 'archive_catalog_local_works') &&
    tableExists(db, 'archive_catalog_local_creator_folders') &&
    tableHasColumn(db, 'archive_catalog_works', 'primary_local_work_id') &&
    tableHasColumn(db, 'archive_catalog_local_works', 'post_id') &&
    tableHasColumn(db, 'archive_catalog_local_works', 'local_creator_folder_id') &&
    tableHasColumn(db, 'archive_catalog_local_works', 'relative_path') &&
    tableHasColumn(db, 'archive_catalog_local_creator_folders', 'gallery_folder_id') &&
    tableHasColumn(db, 'archive_catalog_local_creator_folders', 'relative_path');

  if (!hasCatalogTables) {
    return { hasCatalogTables: false, hasVolumeId: false };
  }

  const hasVolumeId =
    tableHasColumn(db, 'folders', 'volume_id') &&
    tableHasColumn(db, 'archive_catalog_local_creator_folders', 'volume_id');

  return { hasCatalogTables: true, hasVolumeId };
}

/**
 * Shared read-only visibility predicate for default Work presentation.
 *
 * Excludes a Post when its Work has an explicit `primary_local_work_id` and this Post
 * corresponds to either:
 * 1. An explicit `archive_catalog_local_works.post_id = <post>.id` replica that is not the
 *    active primary (or whose local creator folder is inactive), OR
 * 2. A unique, unambiguous historical `post_id IS NULL` replica matched strictly by same
 *    gallery folder, same storage volume, same canonical creator, and exact normalized
 *    `source_path` (never guessing by title/numbering, never backfilling `post_id`, and
 *    never misclassifying ambiguous or standalone unlinked Posts).
 *
 * All table accesses are index-backed (`idx_archive_local_work_post`, `idx_catalog_folder_gallery`,
 * `sqlite_autoindex_archive_catalog_local_works_1`, `sqlite_autoindex_posts_1`, and PK lookups).
 */
export function buildDefaultWorkCopySql(
  postAlias = 'posts',
  options: WorkVisibilitySqlOptions = {}
): string {
  const includeVolumeCheck = options.includeVolumeCheck ?? true;
  const postNorm = normalizedSourcePathSql(`${postAlias}.source_path`);
  const folderNorm = normalizedFolderPathSql('presentation_folder.relative_path');
  const childNorm = `substr(${postNorm}, length(${folderNorm}) + 2)`;

  return `(NOT EXISTS (
    SELECT 1
    FROM archive_catalog_local_works presentation_copy
    JOIN archive_catalog_works presentation_work
      ON presentation_work.id = presentation_copy.work_id
    JOIN archive_catalog_local_creator_folders presentation_folder
      ON presentation_folder.id = presentation_copy.local_creator_folder_id
    JOIN folders presentation_gallery_folder
      ON presentation_gallery_folder.id = ${postAlias}.folder_id
    WHERE presentation_copy.post_id = ${postAlias}.id
      AND presentation_work.primary_local_work_id IS NOT NULL
      AND presentation_copy.match_status = 'matched'
      AND presentation_folder.match_status = 'matched'
      AND presentation_folder.creator_id IS NOT NULL
      AND presentation_folder.creator_id = presentation_work.creator_id
      AND presentation_folder.gallery_folder_id = ${postAlias}.folder_id
      AND presentation_gallery_folder.role = 'normal'
      ${includeVolumeCheck ? 'AND presentation_folder.volume_id = presentation_gallery_folder.volume_id' : ''}
      AND ${buildNoCompetingFolderOwnerSql(`${postAlias}.folder_id`, 'presentation_folder')}
      AND (
        presentation_work.primary_local_work_id <> presentation_copy.id
        OR presentation_copy.is_active <> 1
        OR presentation_folder.is_active <> 1
      )
  ) AND (
    EXISTS (
      SELECT 1
      FROM archive_catalog_local_works explicit_copy
      WHERE explicit_copy.post_id = ${postAlias}.id
    )
    OR NOT EXISTS (
      SELECT 1
      FROM folders presentation_gallery_folder
      CROSS JOIN archive_catalog_local_creator_folders presentation_folder
        ON presentation_folder.gallery_folder_id = presentation_gallery_folder.id
      CROSS JOIN archive_catalog_local_works presentation_copy
        ON presentation_copy.local_creator_folder_id = presentation_folder.id
      CROSS JOIN archive_catalog_works presentation_work
        ON presentation_work.id = presentation_copy.work_id
      WHERE presentation_gallery_folder.id = ${postAlias}.folder_id
        AND presentation_gallery_folder.role = 'normal'
        ${includeVolumeCheck ? 'AND presentation_folder.volume_id = presentation_gallery_folder.volume_id' : ''}
        AND presentation_folder.match_status = 'matched'
        AND presentation_folder.creator_id IS NOT NULL
        AND ${folderNorm} <> ''
        AND substr(${postNorm}, 1, length(${folderNorm}) + 1) = ${folderNorm} || '/'
        AND ${childNorm} <> ''
        AND substr(${childNorm}, 1, 1) <> '/'
        AND presentation_copy.relative_path IN ${relativePathVariantsSql(childNorm)}
        AND presentation_copy.post_id IS NULL
        AND presentation_copy.match_status = 'matched'
        AND presentation_work.creator_id = presentation_folder.creator_id
        AND CASE
          WHEN presentation_work.primary_local_work_id IS NOT NULL
            AND (
              presentation_work.primary_local_work_id <> presentation_copy.id
              OR presentation_copy.is_active <> 1
              OR presentation_folder.is_active <> 1
            )
          THEN ${buildNoCompetingFolderOwnerSql(`${postAlias}.folder_id`, 'presentation_folder')}
            AND ${buildNoCompetingLocalWorkSql(
              `${postAlias}.folder_id`,
              includeVolumeCheck ? 'presentation_gallery_folder.volume_id' : null,
              postNorm,
              'presentation_copy'
            )}
            AND ${buildNoCompetingReadablePostSql(`${postAlias}.folder_id`, `${postAlias}.id`, postNorm)}
          ELSE 0
        END
    )
  ))`;
}

/**
 * Schema-aware variant of `buildDefaultWorkCopySql` for arbitrary / minimal `:memory:` DBs.
 */
export function buildDefaultWorkCopySqlForDb(db: DatabaseSync, postAlias = 'posts'): string {
  const support = canUseLegacyWorkVisibilitySql(db);
  if (!support.hasCatalogTables) {
    return '1 = 1';
  }
  return buildDefaultWorkCopySql(postAlias, { includeVolumeCheck: support.hasVolumeId });
}

/**
 * Pre-resolved excluded Post IDs for explicit `post_id IS NOT NULL` replicas whose Work
 * has an explicit `primary_local_work_id`. Mirrors the explicit branch of `buildDefaultWorkCopySql`
 * (including same-volume, normal-folder, same-folder, matched-owner, and unambiguous folder owner).
 */
export function buildExcludedExplicitPrimaryCopyPostIdsSql(
  options: WorkVisibilitySqlOptions = {}
): string {
  const includeVolumeCheck = options.includeVolumeCheck ?? true;
  return `SELECT DISTINCT presentation_copy.post_id AS postId
  FROM archive_catalog_local_works presentation_copy
  JOIN archive_catalog_works presentation_work
    ON presentation_work.id = presentation_copy.work_id
  JOIN archive_catalog_local_creator_folders presentation_folder
    ON presentation_folder.id = presentation_copy.local_creator_folder_id
  JOIN posts explicit_post
    ON explicit_post.id = presentation_copy.post_id
  JOIN folders presentation_gallery_folder
    ON presentation_gallery_folder.id = explicit_post.folder_id
  WHERE presentation_copy.post_id IS NOT NULL
    AND explicit_post.is_deleted = 0
    AND explicit_post.is_trashed = 0
    AND presentation_work.primary_local_work_id IS NOT NULL
    AND presentation_copy.match_status = 'matched'
    AND presentation_folder.match_status = 'matched'
    AND presentation_folder.creator_id IS NOT NULL
    AND presentation_folder.creator_id = presentation_work.creator_id
    AND presentation_folder.gallery_folder_id = explicit_post.folder_id
    AND presentation_gallery_folder.role = 'normal'
    ${includeVolumeCheck ? 'AND presentation_folder.volume_id = presentation_gallery_folder.volume_id' : ''}
    AND ${buildNoCompetingFolderOwnerSql('explicit_post.folder_id', 'presentation_folder')}
    AND (
      presentation_work.primary_local_work_id <> presentation_copy.id
      OR presentation_copy.is_active <> 1
      OR presentation_folder.is_active <> 1
    )`;
}

/**
 * Pre-resolved excluded Post IDs for historical `post_id IS NULL` replicas whose Work
 * has an explicit `primary_local_work_id`. Mirrors `buildDefaultWorkCopySql` exactly for
 * cached feed/explore/reel exclusion lists (`getExcludedFeedPostIds`).
 */
export function buildExcludedLegacyPrimaryCopyPostIdsSql(
  options: WorkVisibilitySqlOptions = {}
): string {
  const includeVolumeCheck = options.includeVolumeCheck ?? true;
  const folderNorm = normalizedFolderPathSql('presentation_folder.relative_path');
  const copyChildNorm = normalizedChildPathSql('presentation_copy.relative_path');
  const canonicalLegacyPath = `${folderNorm} || '/' || ${copyChildNorm}`;

  return `SELECT DISTINCT legacy_post.id AS postId
  FROM archive_catalog_works presentation_work
  CROSS JOIN archive_catalog_local_works presentation_copy
    ON presentation_copy.work_id = presentation_work.id
  CROSS JOIN archive_catalog_local_creator_folders presentation_folder
    ON presentation_folder.id = presentation_copy.local_creator_folder_id
  CROSS JOIN folders presentation_gallery_folder
    ON presentation_gallery_folder.id = presentation_folder.gallery_folder_id
  CROSS JOIN posts legacy_post
    ON +legacy_post.folder_id = presentation_folder.gallery_folder_id
   AND legacy_post.source_path IN ${sourcePathVariantsSql(canonicalLegacyPath)}
  WHERE presentation_work.primary_local_work_id IS NOT NULL
    AND presentation_gallery_folder.role = 'normal'
    AND presentation_copy.post_id IS NULL
    AND presentation_copy.match_status = 'matched'
    AND presentation_folder.match_status = 'matched'
    AND presentation_folder.creator_id IS NOT NULL
    AND presentation_folder.creator_id = presentation_work.creator_id
    ${includeVolumeCheck ? 'AND presentation_folder.volume_id = presentation_gallery_folder.volume_id' : ''}
    AND ${folderNorm} <> ''
    AND ${copyChildNorm} <> ''
    AND (
      presentation_work.primary_local_work_id <> presentation_copy.id
      OR presentation_copy.is_active <> 1
      OR presentation_folder.is_active <> 1
    )
    AND +legacy_post.is_deleted = 0
    AND +legacy_post.is_trashed = 0
    AND NOT EXISTS (
      SELECT 1
      FROM archive_catalog_local_works explicit_copy
      WHERE explicit_copy.post_id = legacy_post.id
    )
    AND ${buildNoCompetingFolderOwnerSql('legacy_post.folder_id', 'presentation_folder')}
    AND ${buildNoCompetingLocalWorkSql(
      'legacy_post.folder_id',
      includeVolumeCheck ? 'presentation_gallery_folder.volume_id' : null,
      canonicalLegacyPath,
      'presentation_copy'
    )}
    AND ${buildNoCompetingReadablePostSql('legacy_post.folder_id', 'legacy_post.id', canonicalLegacyPath)}`;
}

/**
 * Scalar subquery resolving a historical `post_id IS NULL` `archive_catalog_local_works`
 * row to its unique readable `posts.id`, or `NULL` when unlinked or ambiguous.
 * Shared with `gallery-statistics-repository.ts` so statistics and default visibility
 * classify unique / ambiguous / unlinked historical replicas identically.
 */
export function buildUniqueLegacyPostIdSubquerySql(
  copyAlias: string,
  folderAlias: string,
  workAlias: string,
  options: WorkVisibilitySqlOptions = {}
): string {
  const includeVolumeCheck = options.includeVolumeCheck ?? true;
  const folderNorm = normalizedFolderPathSql(`${folderAlias}.relative_path`);
  const copyChildNorm = normalizedChildPathSql(`${copyAlias}.relative_path`);
  const canonicalLegacyPath = `${folderNorm} || '/' || ${copyChildNorm}`;

  return `SELECT CASE WHEN COUNT(*) = 1 THEN MIN(legacy.id) ELSE NULL END
  FROM folders legacy_gallery_folder
  CROSS JOIN posts legacy
    ON +legacy.folder_id = legacy_gallery_folder.id
   AND legacy.source_path IN ${sourcePathVariantsSql(canonicalLegacyPath)}
  WHERE ${copyAlias}.match_status = 'matched'
    AND ${folderAlias}.match_status = 'matched'
    AND ${folderAlias}.creator_id IS NOT NULL
    AND ${folderAlias}.creator_id = ${workAlias}.creator_id
    AND ${folderAlias}.gallery_folder_id IS NOT NULL
    AND legacy_gallery_folder.id = ${folderAlias}.gallery_folder_id
    AND legacy_gallery_folder.role = 'normal'
    ${includeVolumeCheck ? `AND ${folderAlias}.volume_id = legacy_gallery_folder.volume_id` : ''}
    AND ${folderNorm} <> ''
    AND ${copyChildNorm} <> ''
    AND +legacy.is_deleted = 0
    AND +legacy.is_trashed = 0
    AND NOT EXISTS (
      SELECT 1
      FROM archive_catalog_local_works explicit_copy
      WHERE explicit_copy.post_id = legacy.id
    )
    AND ${buildNoCompetingFolderOwnerSql(`${folderAlias}.gallery_folder_id`, folderAlias)}
    AND ${buildNoCompetingLocalWorkSql(
      `${folderAlias}.gallery_folder_id`,
      includeVolumeCheck ? 'legacy_gallery_folder.volume_id' : null,
      canonicalLegacyPath,
      copyAlias
    )}`;
}
