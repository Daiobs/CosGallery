import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import type { PostType } from '../types/models.js';
import { matchesExcludedFolder } from '../utils/excluded-folder-rules.js';
import { isHiddenPath, matchesRelativeRoot, normalizePath } from '../utils/path-utils.js';
import type { LibraryIdentityPreflightResult, LibraryIdentityState } from './library-identity-service.js';

export type ScanSafetyGuardReasonCode =
  | 'LIBRARY_ROOT_MISSING'
  | 'LIBRARY_ROOT_TOPOLOGY_INVALID'
  | 'EMPTY_LIBRARY_ROOT'
  | 'LIBRARY_IDENTITY_MISMATCH'
  | 'LIBRARY_IDENTITY_UNVERIFIED'
  | 'LIBRARY_RELOCATION_REQUIRED'
  | 'MASS_CREATOR_DISAPPEARANCE'
  | 'MASS_WORK_DISAPPEARANCE'
  | 'MASS_MEDIA_DISAPPEARANCE'
  | 'SINGLE_CREATOR_WIPED'
  | 'DISCOVERY_IO_ERROR'
  | 'CONFIRMATION_INVALID_OR_EXPIRED'
  | 'CONFIRMATION_MISMATCH'
  | 'CATALOG_ROOT_REVERIFY_FAILED';

export interface ScanSafetyGuardMetrics {
  indexedActiveCreators: number;
  discoveredActiveCreators: number;
  unexplainedMissingCreators: number;
  indexedActiveWorks: number;
  unexplainedMissingWorks: number;
  indexedActiveImages?: number;
  unexplainedMissingImages?: number;
  wipedCreators: string[];
  ioErrorCount: number;
}

export interface ScanSafetyGuardReport {
  blocked: boolean;
  code: ScanSafetyGuardReasonCode;
  rule: 'IDENTITY' | 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6' | 'CONFIRMATION' | 'CATALOG_REVERIFY';
  message: string;
  identityState: LibraryIdentityState;
  canConfirm: boolean;
  missingDigest: string | null;
  missingDigestExpiresAt: string | null;
  partialWriteWithoutAbsenceCommit: boolean;
  metrics: ScanSafetyGuardMetrics;
  volumeId?: number | null;
  volumeUuid?: string | null;
}

export interface DeferredFolderClear {
  folderId: number;
  folderPath: string;
  postType?: PostType;
}

export interface DeferredFolderImageAbsence {
  folderId: number;
  folderPath: string;
  /** Only the actual missing relative_paths computed read-only during scan (never buffers 585k active paths). */
  missingRelativePaths: string[];
}

export interface DeferredCreatorPostAbsence {
  ownerFolderId: number;
  creatorPath: string;
  activeWorkPaths: string[];
}

export interface DeferredReservedCarouselAbsence {
  ownerFolderId: number;
  carouselsRootPath: string;
  activeCarouselPostPaths: string[];
}

export interface DeferredFolderScanStateUpsert {
  folderPath: string;
  signature: string;
  fileCount: number;
  maxMtimeMs: number;
  totalSize: number;
}

export interface DeferredTopologyCommit {
  creatorPath: string;
  retiredLegacyPostIds: number[];
  apply: () => void;
}

export interface DeferredAbsencePlan {
  folderClears: DeferredFolderClear[];
  folderImageAbsences: DeferredFolderImageAbsence[];
  creatorPostAbsences: DeferredCreatorPostAbsence[];
  reservedCarouselAbsences: DeferredReservedCarouselAbsence[];
  deferredTopologyCommits: DeferredTopologyCommit[];
  missingFolderIds: number[];
  missingFolderPaths: string[];
  softDeleteReservedCarouselsForLegacyMode: boolean;
  deleteMissingScanStateActivePaths: string[] | null;
  pendingScanStateUpserts: DeferredFolderScanStateUpsert[];
  avatarSyncFolderIds: Set<number>;
}

export interface BaselineCreatorRecord {
  folderId: number;
  folderPath: string;
  activeWorkPaths: Set<string>;
  activeImagePaths: Set<string>;
}

export interface ScanCoverageBaseline {
  creators: Map<number, BaselineCreatorRecord>;
  indexedActiveCreators: number;
  indexedActiveWorks: number;
  indexedActiveImages: number;
}

export interface ResolvedDeferredAbsences {
  hasPendingAbsences: boolean;
  missingFolderIds: number[];
  missingFolderPaths: string[];
  missingPostPaths: string[];
  missingImagePaths: string[];
  softDeleteReservedCarouselsForLegacyMode: boolean;
  deferredTopologySignatures: string[];
  unexplainedMissingCreators: string[];
  unexplainedMissingWorks: string[];
  unexplainedMissingImages: string[];
  wipedCreators: string[];
}

interface RegisteredMissingDigestEntry {
  payloadHash: string;
  expiresAtMs: number;
  createdAtMs: number;
}

const DEFAULT_MISSING_DIGEST_TTL_MS = 15 * 60 * 1000;
const MAX_REGISTERED_DIGESTS = 64;
const SINGLE_CREATOR_WIPE_WORK_THRESHOLD = 5;
const SQL_IN_CHUNK_SIZE = 500;

function foldPathKey(value: string): string {
  const normalized = normalizePath(value);
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized;
}

function listRemovedPaths(database: DatabaseSync, volumeId?: number): string[] {
  const table = database
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'work_removal_paths'")
    .get() as { found: number } | undefined;
  if (table?.found !== 1) return [];
  if (volumeId !== undefined) {
    const columns = database.prepare('PRAGMA table_info(work_removal_paths)').all() as Array<{ name: string }>;
    if (columns.some((col) => col.name === 'volume_id')) {
      const rows = database
        .prepare('SELECT relative_path FROM work_removal_paths WHERE volume_id = ?')
        .all(volumeId) as Array<{ relative_path: string }>;
      return rows.map((row) => foldPathKey(row.relative_path)).filter(Boolean);
    }
  }
  const rows = database.prepare('SELECT relative_path FROM work_removal_paths').all() as Array<{ relative_path: string }>;
  return rows.map((row) => foldPathKey(row.relative_path)).filter(Boolean);
}

function isExplainedPath(relativePath: string, excludedRules: string[], removedPaths: string[]): boolean {
  const normalized = normalizePath(relativePath);
  if (!normalized) return false;
  if (isHiddenPath(normalized)) return true;
  if (matchesRelativeRoot(normalized, appConfig.managedGalleryRelativeIgnores)) return true;
  if (matchesExcludedFolder(normalized, excludedRules)) return true;
  const folded = foldPathKey(normalized);
  return removedPaths.some((removed) => folded === removed || folded.startsWith(`${removed}/`));
}

export function createDeferredAbsencePlan(): DeferredAbsencePlan {
  return {
    folderClears: [],
    folderImageAbsences: [],
    creatorPostAbsences: [],
    reservedCarouselAbsences: [],
    deferredTopologyCommits: [],
    missingFolderIds: [],
    missingFolderPaths: [],
    softDeleteReservedCarouselsForLegacyMode: false,
    deleteMissingScanStateActivePaths: null,
    pendingScanStateUpserts: [],
    avatarSyncFolderIds: new Set<number>()
  };
}

export function createEmptyCoverageBaseline(): ScanCoverageBaseline {
  return {
    creators: new Map(),
    indexedActiveCreators: 0,
    indexedActiveWorks: 0,
    indexedActiveImages: 0
  };
}

/**
 * Captures active creator/work baseline strictly from folders + posts (O(posts), ~10k rows max),
 * and queries images ONLY for normal folders that have ZERO active posts (0 rows in CosGallery mode,
 * never materializing 585k image rows into heap!).
 */
export function captureScanCoverageBaseline(
  database: DatabaseSync,
  options: {
    excludedRules: string[];
    scopedCreatorNames: Set<string> | null;
    volumeId?: number;
  }
): ScanCoverageBaseline {
  const removedPaths = listRemovedPaths(database, options.volumeId);

  let normalFolders: Array<{ id: number; folder_path: string }>;
  if (options.scopedCreatorNames && options.scopedCreatorNames.size > 0) {
    const names = [...options.scopedCreatorNames];
    normalFolders = [];
    for (let i = 0; i < names.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = names.slice(i, i + SQL_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      normalFolders.push(
        ...(options.volumeId !== undefined
          ? (database
              .prepare(
                `SELECT id, folder_path
                 FROM folders
                 WHERE role = 'normal' AND volume_id = ? AND LOWER(folder_path) IN (${placeholders})
                 ORDER BY id ASC`
              )
              .all(options.volumeId, ...chunk) as Array<{ id: number; folder_path: string }>)
          : (database
              .prepare(
                `SELECT id, folder_path
                 FROM folders
                 WHERE role = 'normal' AND LOWER(folder_path) IN (${placeholders})
                 ORDER BY id ASC`
              )
              .all(...chunk) as Array<{ id: number; folder_path: string }>))
      );
    }
  } else {
    normalFolders = options.volumeId !== undefined
      ? (database
          .prepare("SELECT id, folder_path FROM folders WHERE role = 'normal' AND volume_id = ? ORDER BY id ASC")
          .all(options.volumeId) as Array<{ id: number; folder_path: string }>)
      : (database
          .prepare("SELECT id, folder_path FROM folders WHERE role = 'normal' ORDER BY id ASC")
          .all() as Array<{ id: number; folder_path: string }>);
  }

  const creators = new Map<number, BaselineCreatorRecord>();
  for (const folder of normalFolders) {
    const normalizedPath = normalizePath(folder.folder_path);
    if (isExplainedPath(normalizedPath, options.excludedRules, removedPaths)) {
      continue;
    }
    creators.set(folder.id, {
      folderId: folder.id,
      folderPath: normalizedPath,
      activeWorkPaths: new Set<string>(),
      activeImagePaths: new Set<string>()
    });
  }

  if (creators.size === 0) {
    return createEmptyCoverageBaseline();
  }

  // Load active non-trashed posts (scoped to target creator IDs when creator-scoped).
  if (options.scopedCreatorNames && options.scopedCreatorNames.size > 0) {
    const creatorIds = [...creators.keys()];
    for (let i = 0; i < creatorIds.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = creatorIds.slice(i, i + SQL_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const postRows = database
        .prepare(
          `SELECT folder_id, source_path
           FROM posts
           WHERE folder_id IN (${placeholders}) AND is_deleted = 0 AND is_trashed = 0`
        )
        .all(...chunk) as Array<{ folder_id: number; source_path: string }>;
      for (const post of postRows) {
        const creator = creators.get(post.folder_id);
        if (!creator) continue;
        const normalizedSource = normalizePath(post.source_path);
        if (!isExplainedPath(normalizedSource, options.excludedRules, removedPaths)) {
          creator.activeWorkPaths.add(normalizedSource);
        }
      }
    }
  } else {
    const postStmt = database.prepare(
      'SELECT folder_id, source_path FROM posts WHERE is_deleted = 0 AND is_trashed = 0'
    );
    for (const row of postStmt.iterate() as Iterable<{ folder_id: number; source_path: string }>) {
      const creator = creators.get(row.folder_id);
      if (!creator) continue;
      const normalizedSource = normalizePath(row.source_path);
      if (!isExplainedPath(normalizedSource, options.excludedRules, removedPaths)) {
        creator.activeWorkPaths.add(normalizedSource);
      }
    }
  }

  // Query images ONLY for normal folders that had ZERO active posts (0 folders in normal CosGallery mode!).
  const postlessFolderIds: number[] = [];
  for (const [folderId, record] of creators.entries()) {
    if (record.activeWorkPaths.size === 0) {
      postlessFolderIds.push(folderId);
    }
  }

  if (postlessFolderIds.length > 0) {
    for (let i = 0; i < postlessFolderIds.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = postlessFolderIds.slice(i, i + SQL_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const imgStmt = database.prepare(
        `SELECT i.folder_id, i.relative_path, f.role, f.carousel_owner_folder_id
         FROM images AS i
         JOIN folders AS f ON f.id = i.folder_id
         WHERE i.is_deleted = 0 AND i.is_trashed = 0
           AND (i.folder_id IN (${placeholders}) OR f.carousel_owner_folder_id IN (${placeholders}))`
      );
      for (const image of imgStmt.iterate(...chunk, ...chunk) as Iterable<{
        folder_id: number;
        relative_path: string;
        role: string;
        carousel_owner_folder_id: number | null;
      }>) {
        const ownerFolderId =
          image.role === 'carousel_source' && image.carousel_owner_folder_id !== null
            ? image.carousel_owner_folder_id
            : image.role === 'normal'
              ? image.folder_id
              : null;
        if (ownerFolderId === null) continue;
        const creator = creators.get(ownerFolderId);
        if (!creator) continue;
        const normalizedImagePath = normalizePath(image.relative_path);
        if (!isExplainedPath(normalizedImagePath, options.excludedRules, removedPaths)) {
          creator.activeImagePaths.add(normalizedImagePath);
        }
      }
    }
  }

  let indexedActiveWorks = 0;
  for (const [folderId, record] of [...creators.entries()]) {
    if (record.activeWorkPaths.size === 0 && record.activeImagePaths.size === 0) {
      creators.delete(folderId);
      continue;
    }
    indexedActiveWorks += record.activeWorkPaths.size > 0 ? record.activeWorkPaths.size : 1;
  }

  // O(1)-memory active media count for R6 mass-media disappearance guardrail (CG5-07).
  let indexedActiveImages = 0;
  if (creators.size > 0) {
    if (options.scopedCreatorNames && options.scopedCreatorNames.size > 0) {
      const creatorIds = [...creators.keys()];
      for (let i = 0; i < creatorIds.length; i += SQL_IN_CHUNK_SIZE) {
        const chunk = creatorIds.slice(i, i + SQL_IN_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const row = database
          .prepare(
            `SELECT COUNT(*) AS count
             FROM images AS i
             JOIN folders AS f ON f.id = i.folder_id
             WHERE i.is_deleted = 0 AND i.is_trashed = 0
               AND (i.folder_id IN (${placeholders}) OR f.carousel_owner_folder_id IN (${placeholders}))`
          )
          .get(...chunk, ...chunk) as { count: number } | undefined;
        indexedActiveImages += Number(row?.count ?? 0);
      }
    } else if (options.volumeId !== undefined) {
      const row = database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM images AS i
           JOIN folders AS f ON f.id = i.folder_id
           WHERE i.is_deleted = 0 AND i.is_trashed = 0 AND f.volume_id = ?`
        )
        .get(options.volumeId) as { count: number } | undefined;
      indexedActiveImages = Number(row?.count ?? 0);
    } else {
      const row = database
        .prepare('SELECT COUNT(*) AS count FROM images WHERE is_deleted = 0 AND is_trashed = 0')
        .get() as { count: number } | undefined;
      indexedActiveImages = Number(row?.count ?? 0);
    }
  }

  return {
    creators,
    indexedActiveCreators: creators.size,
    indexedActiveWorks,
    indexedActiveImages
  };
}

/**
 * Lazily computes a deterministic generation fingerprint ONLY when confirmation
 * is needed (R1–R4 triggered & canConfirm === true). Uses covering index
 * `idx_images_move_signature` for SUM(file_size) so SQLite performs zero main-table lookups.
 */
export function computeIndexGeneration(database: DatabaseSync, volumeId?: number): string {
  if (volumeId !== undefined) {
    const scanColumns = database.prepare('PRAGMA table_info(scan_runs)').all() as Array<{ name: string }>;
    const hasScanVolumeId = scanColumns.some((col) => col.name === 'volume_id');
    const latestScanRow = (
      hasScanVolumeId
        ? database
            .prepare(
              "SELECT COALESCE(MAX(id), 0) AS max_id FROM scan_runs WHERE finished_at IS NOT NULL AND status IN ('completed', 'completed_with_errors') AND volume_id = ?"
            )
            .get(volumeId)
        : database
            .prepare(
              "SELECT COALESCE(MAX(id), 0) AS max_id FROM scan_runs WHERE finished_at IS NOT NULL AND status IN ('completed', 'completed_with_errors')"
            )
            .get()
    ) as { max_id: number };

    // Track 1 #4: Fast-path single-volume libraries to covering-index counts (idx_images_move_signature)
    // and consolidate multi-volume counts into 3 single-pass aggregations instead of 9 separate JOIN scans.
    const hasOtherVolumeFolders = Boolean(
      database.prepare('SELECT 1 FROM folders WHERE volume_id <> ? LIMIT 1').get(volumeId)
    );

    let folderCount: number;
    let maxFolderId: number;
    let activePostCount: number;
    let trashedPostCount: number;
    let maxPostId: number;
    let activeImageCount: number;
    let trashedImageCount: number;
    let maxImageId: number;
    let activeTotalBytes: number;

    if (!hasOtherVolumeFolders) {
      const hasMoveSigIndex = Boolean(
        database
          .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'index' AND name = 'idx_images_move_signature'")
          .get()
      );
      const bytesSubquery = hasMoveSigIndex
        ? '(SELECT COALESCE(SUM(file_size), 0) FROM images INDEXED BY idx_images_move_signature WHERE is_deleted = 0 AND is_trashed = 0)'
        : '(SELECT COALESCE(SUM(file_size), 0) FROM images WHERE is_deleted = 0 AND is_trashed = 0)';
      const countsRow = database
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM folders) AS folder_count,
             (SELECT COALESCE(MAX(id), 0) FROM folders) AS max_folder_id,
             (SELECT COUNT(*) FROM posts WHERE is_deleted = 0) AS active_post_count,
             (SELECT COUNT(*) FROM posts WHERE is_trashed = 1) AS trashed_post_count,
             (SELECT COALESCE(MAX(id), 0) FROM posts) AS max_post_id,
             (SELECT COUNT(*) FROM images WHERE is_deleted = 0) AS active_image_count,
             (SELECT COUNT(*) FROM images WHERE is_trashed = 1) AS trashed_image_count,
             (SELECT COALESCE(MAX(id), 0) FROM images) AS max_image_id,
             ${bytesSubquery} AS active_total_bytes`
        )
        .get() as {
        folder_count: number;
        max_folder_id: number;
        active_post_count: number;
        trashed_post_count: number;
        max_post_id: number;
        active_image_count: number;
        trashed_image_count: number;
        max_image_id: number;
        active_total_bytes: number;
      };
      folderCount = countsRow.folder_count;
      maxFolderId = countsRow.max_folder_id;
      activePostCount = countsRow.active_post_count;
      trashedPostCount = countsRow.trashed_post_count;
      maxPostId = countsRow.max_post_id;
      activeImageCount = countsRow.active_image_count;
      trashedImageCount = countsRow.trashed_image_count;
      maxImageId = countsRow.max_image_id;
      activeTotalBytes = countsRow.active_total_bytes;
    } else {
      const folderAgg = database
        .prepare(
          `SELECT COUNT(*) AS folder_count, COALESCE(MAX(id), 0) AS max_folder_id
           FROM folders
           WHERE volume_id = ?`
        )
        .get(volumeId) as { folder_count: number; max_folder_id: number };
      const postAgg = database
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN p.is_deleted = 0 THEN 1 ELSE 0 END), 0) AS active_post_count,
             COALESCE(SUM(CASE WHEN p.is_trashed = 1 THEN 1 ELSE 0 END), 0) AS trashed_post_count,
             COALESCE(MAX(p.id), 0) AS max_post_id
           FROM posts AS p
           JOIN folders AS f ON f.id = p.folder_id
           WHERE f.volume_id = ?`
        )
        .get(volumeId) as { active_post_count: number; trashed_post_count: number; max_post_id: number };
      const imageAgg = database
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN i.is_deleted = 0 THEN 1 ELSE 0 END), 0) AS active_image_count,
             COALESCE(SUM(CASE WHEN i.is_trashed = 1 THEN 1 ELSE 0 END), 0) AS trashed_image_count,
             COALESCE(MAX(i.id), 0) AS max_image_id,
             COALESCE(SUM(CASE WHEN i.is_deleted = 0 AND i.is_trashed = 0 THEN i.file_size ELSE 0 END), 0) AS active_total_bytes
           FROM images AS i
           JOIN folders AS f ON f.id = i.folder_id
           WHERE f.volume_id = ?`
        )
        .get(volumeId) as {
        active_image_count: number;
        trashed_image_count: number;
        max_image_id: number;
        active_total_bytes: number;
      };
      folderCount = folderAgg.folder_count;
      maxFolderId = folderAgg.max_folder_id;
      activePostCount = postAgg.active_post_count;
      trashedPostCount = postAgg.trashed_post_count;
      maxPostId = postAgg.max_post_id;
      activeImageCount = imageAgg.active_image_count;
      trashedImageCount = imageAgg.trashed_image_count;
      maxImageId = imageAgg.max_image_id;
      activeTotalBytes = imageAgg.active_total_bytes;
    }

    return createHash('sha256')
      .update(
        JSON.stringify({
          volumeId,
          latestScanId: latestScanRow.max_id,
          folderCount,
          maxFolderId,
          activePostCount,
          trashedPostCount,
          maxPostId,
          activeImageCount,
          trashedImageCount,
          maxImageId,
          activeTotalBytes
        })
      )
      .digest('hex');
  }

  const latestScanRow = database
    .prepare(
      "SELECT COALESCE(MAX(id), 0) AS max_id FROM scan_runs WHERE finished_at IS NOT NULL AND status IN ('completed', 'completed_with_errors')"
    )
    .get() as { max_id: number };

  const hasMoveSigIndex = Boolean(
    database
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'index' AND name = 'idx_images_move_signature'")
      .get()
  );
  const bytesSubquery = hasMoveSigIndex
    ? '(SELECT COALESCE(SUM(file_size), 0) FROM images INDEXED BY idx_images_move_signature WHERE is_deleted = 0 AND is_trashed = 0)'
    : '(SELECT COALESCE(SUM(file_size), 0) FROM images WHERE is_deleted = 0 AND is_trashed = 0)';

  const countsRow = database
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM folders) AS folder_count,
         (SELECT COALESCE(MAX(id), 0) FROM folders) AS max_folder_id,
         (SELECT COUNT(*) FROM posts WHERE is_deleted = 0) AS active_post_count,
         (SELECT COUNT(*) FROM posts WHERE is_trashed = 1) AS trashed_post_count,
         (SELECT COALESCE(MAX(id), 0) FROM posts) AS max_post_id,
         (SELECT COUNT(*) FROM images WHERE is_deleted = 0) AS active_image_count,
         (SELECT COUNT(*) FROM images WHERE is_trashed = 1) AS trashed_image_count,
         (SELECT COALESCE(MAX(id), 0) FROM images) AS max_image_id,
         ${bytesSubquery} AS active_total_bytes`
    )
    .get() as {
    folder_count: number;
    max_folder_id: number;
    active_post_count: number;
    trashed_post_count: number;
    max_post_id: number;
    active_image_count: number;
    trashed_image_count: number;
    max_image_id: number;
    active_total_bytes: number;
  };

  return createHash('sha256')
    .update(
      JSON.stringify({
        latestScanId: latestScanRow.max_id,
        folderCount: countsRow.folder_count,
        maxFolderId: countsRow.max_folder_id,
        activePostCount: countsRow.active_post_count,
        trashedPostCount: countsRow.trashed_post_count,
        maxPostId: countsRow.max_post_id,
        activeImageCount: countsRow.active_image_count,
        trashedImageCount: countsRow.trashed_image_count,
        maxImageId: countsRow.max_image_id,
        activeTotalBytes: countsRow.active_total_bytes
      })
    )
    .digest('hex');
}

export function resolveDeferredAbsences(
  database: DatabaseSync,
  plan: DeferredAbsencePlan,
  baseline: ScanCoverageBaseline,
  excludedRules: string[],
  options?: {
    volumeId?: number;
    singleCreatorWipeWorkThreshold?: number;
  }
): ResolvedDeferredAbsences {
  const removedPaths = listRemovedPaths(database, options?.volumeId);
  const singleCreatorWipeWorkThreshold = Math.max(
    1,
    options?.singleCreatorWipeWorkThreshold ?? SINGLE_CREATOR_WIPE_WORK_THRESHOLD
  );
  const missingFolderIds = new Set<number>();
  const missingFolderPaths = new Set<string>();
  const missingPostPaths = new Set<string>();
  const missingImagePaths = new Set<string>();

  const folderPathById = new Map<number, string>();
  if (plan.missingFolderIds.length > 0) {
    for (let i = 0; i < plan.missingFolderIds.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = plan.missingFolderIds.slice(i, i + SQL_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      for (const row of database
        .prepare(`SELECT id, folder_path FROM folders WHERE id IN (${placeholders})`)
        .all(...chunk) as Array<{ id: number; folder_path: string }>) {
        folderPathById.set(row.id, normalizePath(row.folder_path));
      }
    }
  }

  const activeReservedCarouselsByOwner = new Map<number, Set<string>>();
  for (const carouselAbsence of plan.reservedCarouselAbsences) {
    const set = activeReservedCarouselsByOwner.get(carouselAbsence.ownerFolderId) ?? new Set<string>();
    for (const activePath of carouselAbsence.activeCarouselPostPaths) {
      set.add(normalizePath(activePath));
    }
    activeReservedCarouselsByOwner.set(carouselAbsence.ownerFolderId, set);
  }

  // Hoist prepared statements outside loops (zero per-iteration SQLite prepare overhead).
  const activeImagesByFolderStmt = database.prepare(
    'SELECT relative_path FROM images WHERE folder_id = ? AND is_deleted = 0'
  );
  const activePostsByFolderStmt = database.prepare(
    'SELECT source_path FROM posts WHERE folder_id = ? AND is_deleted = 0'
  );
  const activePostsByFolderTypeStmt = database.prepare(
    'SELECT source_path FROM posts WHERE folder_id = ? AND post_type = ? AND is_deleted = 0'
  );
  const activeCarouselPostsStmt = database.prepare(
    'SELECT source_path FROM posts WHERE folder_id = ? AND is_deleted = 0 AND source_path LIKE ?'
  );

  const collectFolderImagesAndPosts = (folderId: number, postType?: PostType): boolean => {
    const imgs = activeImagesByFolderStmt.all(folderId) as Array<{ relative_path: string }>;
    const posts = (postType
      ? activePostsByFolderTypeStmt.all(folderId, postType)
      : activePostsByFolderStmt.all(folderId)) as Array<{ source_path: string }>;
    const activeReservedForOwner = postType === 'single' ? activeReservedCarouselsByOwner.get(folderId) : undefined;

    for (const img of imgs) missingImagePaths.add(normalizePath(img.relative_path));
    let matchedPosts = 0;
    for (const post of posts) {
      const normalized = normalizePath(post.source_path);
      if (activeReservedForOwner?.has(normalized)) continue;
      missingPostPaths.add(normalized);
      matchedPosts += 1;
    }
    return imgs.length > 0 || matchedPosts > 0;
  };

  for (const clear of plan.folderClears) {
    if (collectFolderImagesAndPosts(clear.folderId, clear.postType)) {
      missingFolderIds.add(clear.folderId);
      missingFolderPaths.add(normalizePath(clear.folderPath));
    }
  }

  for (const folderId of plan.missingFolderIds) {
    if (collectFolderImagesAndPosts(folderId)) {
      missingFolderIds.add(folderId);
      const fp = folderPathById.get(folderId);
      if (fp) missingFolderPaths.add(fp);
    }
  }

  // Only folders with actual missing relative_paths appear in folderImageAbsences (batch lookup per folder).
  // Re-check against currently active rows in case a file was move-reconciled to another folder scanned later.
  for (const imgAbsence of plan.folderImageAbsences) {
    if (imgAbsence.missingRelativePaths.length === 0) continue;
    const stillActiveInFolder = new Set(
      (activeImagesByFolderStmt.all(imgAbsence.folderId) as Array<{ relative_path: string }>)
        .map((row) => normalizePath(row.relative_path))
    );
    if (stillActiveInFolder.size === 0) continue;
    const folderPostSourcePaths = new Set(
      (activePostsByFolderStmt.all(imgAbsence.folderId) as Array<{ source_path: string }>)
        .map((row) => normalizePath(row.source_path))
    );
    for (const relPath of imgAbsence.missingRelativePaths) {
      const normalized = normalizePath(relPath);
      if (!stillActiveInFolder.has(normalized)) continue;
      missingImagePaths.add(normalized);
      if (folderPostSourcePaths.has(normalized)) {
        missingPostPaths.add(normalized);
      }
    }
  }

  for (const postAbsence of plan.creatorPostAbsences) {
    const active = new Set(postAbsence.activeWorkPaths.map((p) => normalizePath(p)));
    const rows = activePostsByFolderStmt.all(postAbsence.ownerFolderId) as Array<{ source_path: string }>;
    for (const row of rows) {
      const normalized = normalizePath(row.source_path);
      if (!active.has(normalized)) {
        missingPostPaths.add(normalized);
      }
    }
  }

  for (const carouselAbsence of plan.reservedCarouselAbsences) {
    const normalizedPrefix = `${normalizePath(carouselAbsence.carouselsRootPath)}/`;
    const active = new Set(carouselAbsence.activeCarouselPostPaths.map((p) => normalizePath(p)));
    const rows = activeCarouselPostsStmt.all(carouselAbsence.ownerFolderId, `${normalizedPrefix}%`) as Array<{
      source_path: string;
    }>;
    for (const row of rows) {
      const normalized = normalizePath(row.source_path);
      if (!active.has(normalized)) {
        missingPostPaths.add(normalized);
      }
    }
  }

  const unexplainedMissingCreators: string[] = [];
  const unexplainedMissingWorks: string[] = [];
  const wipedCreators: string[] = [];

  for (const creator of baseline.creators.values()) {
    const creatorMissingWholeFolder = missingFolderIds.has(creator.folderId);
    if (creator.activeWorkPaths.size > 0) {
      let missingWorkCountForCreator = 0;
      for (const workPath of creator.activeWorkPaths) {
        if (creatorMissingWholeFolder || missingPostPaths.has(workPath)) {
          if (!isExplainedPath(workPath, excludedRules, removedPaths)) {
            missingWorkCountForCreator += 1;
            unexplainedMissingWorks.push(workPath);
          }
        }
      }
      if (missingWorkCountForCreator === creator.activeWorkPaths.size && creator.activeWorkPaths.size > 0) {
        unexplainedMissingCreators.push(creator.folderPath);
        if (creator.activeWorkPaths.size >= singleCreatorWipeWorkThreshold) {
          wipedCreators.push(creator.folderPath);
        }
      }
    } else if (creator.activeImagePaths.size > 0) {
      let missingImagesForCreator = 0;
      for (const imagePath of creator.activeImagePaths) {
        if (creatorMissingWholeFolder || missingImagePaths.has(imagePath)) {
          if (!isExplainedPath(imagePath, excludedRules, removedPaths)) {
            missingImagesForCreator += 1;
          }
        }
      }
      if (missingImagesForCreator === creator.activeImagePaths.size) {
        unexplainedMissingCreators.push(creator.folderPath);
        unexplainedMissingWorks.push(creator.folderPath);
        if (singleCreatorWipeWorkThreshold <= 1) {
          wipedCreators.push(creator.folderPath);
        }
      }
    }
  }

  const unexplainedMissingImages: string[] = [];
  for (const imagePath of missingImagePaths) {
    if (!isExplainedPath(imagePath, excludedRules, removedPaths)) {
      unexplainedMissingImages.push(imagePath);
    }
  }

  const deferredTopologySignatures = plan.deferredTopologyCommits
    .map((entry) => `${normalizePath(entry.creatorPath)}:${[...entry.retiredLegacyPostIds].sort((a, b) => a - b).join(',')}`)
    .sort((a, b) => a.localeCompare(b));

  const hasPendingAbsences =
    missingFolderIds.size > 0
    || missingPostPaths.size > 0
    || missingImagePaths.size > 0
    || deferredTopologySignatures.length > 0
    || plan.softDeleteReservedCarouselsForLegacyMode;

  return {
    hasPendingAbsences,
    missingFolderIds: [...missingFolderIds].sort((a, b) => a - b),
    missingFolderPaths: [...missingFolderPaths].sort((a, b) => a.localeCompare(b)),
    missingPostPaths: [...missingPostPaths].sort((a, b) => a.localeCompare(b)),
    missingImagePaths: [...missingImagePaths].sort((a, b) => a.localeCompare(b)),
    softDeleteReservedCarouselsForLegacyMode: plan.softDeleteReservedCarouselsForLegacyMode,
    deferredTopologySignatures,
    unexplainedMissingCreators: unexplainedMissingCreators.sort((a, b) => a.localeCompare(b)),
    unexplainedMissingWorks: unexplainedMissingWorks.sort((a, b) => a.localeCompare(b)),
    unexplainedMissingImages: unexplainedMissingImages.sort((a, b) => a.localeCompare(b)),
    wipedCreators: wipedCreators.sort((a, b) => a.localeCompare(b))
  };
}

class MissingDigestRegistry {
  private readonly entries = new Map<string, RegisteredMissingDigestEntry>();

  register(payloadHash: string, ttlMs = DEFAULT_MISSING_DIGEST_TTL_MS): { digest: string; expiresAt: string } {
    const now = Date.now();
    this.pruneExpired(now);
    const effectiveTtlMs = Math.max(1, ttlMs);
    const expiresAtMs = now + effectiveTtlMs;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const digest = createHash('sha256')
      .update(JSON.stringify({ payloadHash, expiresAt, nonce: randomBytes(16).toString('hex') }))
      .digest('hex');

    if (this.entries.size >= MAX_REGISTERED_DIGESTS) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }

    this.entries.set(digest, { payloadHash, expiresAtMs, createdAtMs: now });
    return { digest, expiresAt };
  }

  consume(digest: string, expectedPayloadHash: string): 'valid' | 'invalid_or_expired' | 'mismatch' {
    const now = Date.now();
    this.pruneExpired(now);
    const entry = this.entries.get(digest);
    // Strict single-use: always delete upon consumption attempt.
    this.entries.delete(digest);
    if (!entry || now > entry.expiresAtMs) {
      return 'invalid_or_expired';
    }
    if (entry.payloadHash !== expectedPayloadHash) {
      return 'mismatch';
    }
    return 'valid';
  }

  invalidate(digest: string | undefined): void {
    if (digest) {
      this.entries.delete(digest);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries.entries()) {
      if (now > entry.expiresAtMs) {
        this.entries.delete(key);
      }
    }
  }
}

export const missingDigestRegistry = new MissingDigestRegistry();

export interface EvaluateScanSafetyGateInput {
  scope: string;
  isWorkScoped: boolean;
  isCreatorScoped: boolean;
  cosGalleryMode: boolean;
  excludedRules: string[];
  preScanPreflight: LibraryIdentityPreflightResult;
  postScanPreflight: LibraryIdentityPreflightResult;
  baseline: ScanCoverageBaseline;
  getConfirmationIndexGeneration: () => string;
  resolvedAbsences: ResolvedDeferredAbsences;
  ioErrorCount: number;
  partialWriteOccurred: boolean;
  confirmMissingDigest?: string;
  confirmTtlMs?: number;
  volumeId?: number | null;
  volumeUuid?: string | null;
  singleCreatorWipeWorkThreshold?: number;
  multiVolumeOfflineHint?: boolean;
}

export interface EvaluateScanSafetyGateResult {
  allowAbsenceCommit: boolean;
  discoveryTrusted: boolean;
  safetyGuard: ScanSafetyGuardReport | null;
}

function buildConfirmationPayloadHash(input: {
  libraryIdentityAnchor: string;
  scope: string;
  indexGeneration: string;
  excludedRules: string[];
  resolvedAbsences: ResolvedDeferredAbsences;
  volumeId?: number | null;
  volumeUuid?: string | null;
}): string {
  const hash = createHash('sha256');
  hash.update(
    JSON.stringify({
      version: 1,
      libraryIdentityAnchor: input.libraryIdentityAnchor,
      ...(input.volumeId !== undefined ? { volumeId: input.volumeId } : {}),
      ...(input.volumeUuid !== undefined ? { volumeUuid: input.volumeUuid } : {}),
      scope: input.scope,
      indexGeneration: input.indexGeneration,
      excludedRules: [...input.excludedRules].sort((a, b) => a.localeCompare(b)),
      softDeleteReservedCarouselsForLegacyMode: input.resolvedAbsences.softDeleteReservedCarouselsForLegacyMode,
      deferredTopologySignatures: input.resolvedAbsences.deferredTopologySignatures
    })
  );
  // Stream missing collections incrementally into SHA-256 to avoid giant single-string allocations.
  hash.update('\0folders:');
  for (const id of input.resolvedAbsences.missingFolderIds) hash.update(`${id},`);
  hash.update('\0folderPaths:');
  for (const p of input.resolvedAbsences.missingFolderPaths) hash.update(`${p}\0`);
  hash.update('\0posts:');
  for (const p of input.resolvedAbsences.missingPostPaths) hash.update(`${p}\0`);
  hash.update('\0images:');
  for (const p of input.resolvedAbsences.missingImagePaths) hash.update(`${p}\0`);
  return hash.digest('hex');
}

export function evaluateScanSafetyGate(input: EvaluateScanSafetyGateInput): EvaluateScanSafetyGateResult {
  const volumeMeta = {
    ...(input.volumeId !== undefined ? { volumeId: input.volumeId } : {}),
    ...(input.volumeUuid !== undefined ? { volumeUuid: input.volumeUuid } : {})
  };
  const effectiveR4Threshold = Math.max(
    1,
    input.singleCreatorWipeWorkThreshold ?? SINGLE_CREATOR_WIPE_WORK_THRESHOLD
  );
  const discoveredActiveCreators = Math.max(
    0,
    input.baseline.indexedActiveCreators - input.resolvedAbsences.unexplainedMissingCreators.length
  );
  const metrics: ScanSafetyGuardMetrics = {
    indexedActiveCreators: input.baseline.indexedActiveCreators,
    discoveredActiveCreators,
    unexplainedMissingCreators: input.resolvedAbsences.unexplainedMissingCreators.length,
    indexedActiveWorks: input.baseline.indexedActiveWorks,
    unexplainedMissingWorks: input.resolvedAbsences.unexplainedMissingWorks.length,
    indexedActiveImages: input.baseline.indexedActiveImages,
    unexplainedMissingImages: input.resolvedAbsences.unexplainedMissingImages.length,
    wipedCreators: input.resolvedAbsences.wipedCreators,
    ioErrorCount: input.ioErrorCount
  };

  // 1. Mid-scan root disappearance, physical identity drift (dev/ino), or unverified/blocking state (NEVER confirmable).
  const rootPhysicalDrifted = Boolean(
    (input.preScanPreflight.rootDeviceId
      && input.postScanPreflight.rootDeviceId
      && input.preScanPreflight.rootDeviceId !== input.postScanPreflight.rootDeviceId)
    || (input.preScanPreflight.rootInode
      && input.postScanPreflight.rootInode
      && input.preScanPreflight.rootInode !== input.postScanPreflight.rootInode)
  );
  if (
    input.postScanPreflight.blocking
    || rootPhysicalDrifted
    || (input.preScanPreflight.galleryRootRealPath
      && input.postScanPreflight.galleryRootRealPath
      && foldPathKey(input.preScanPreflight.galleryRootRealPath) !== foldPathKey(input.postScanPreflight.galleryRootRealPath))
  ) {
    missingDigestRegistry.invalidate(input.confirmMissingDigest);
    const code: ScanSafetyGuardReasonCode =
      input.postScanPreflight.reasonCode ?? 'LIBRARY_IDENTITY_MISMATCH';
    const message = rootPhysicalDrifted
      ? 'Library root physical volume or directory identity changed during scan.'
      : (input.postScanPreflight.detail ?? input.postScanPreflight.sanitizedReason ?? 'Library root changed or became unavailable during scan.');
    return {
      allowAbsenceCommit: false,
      discoveryTrusted: false,
      safetyGuard: {
        blocked: true,
        code,
        rule: 'IDENTITY',
        message,
        identityState: rootPhysicalDrifted && !input.postScanPreflight.blocking ? 'identity_mismatch' : input.postScanPreflight.state,
        canConfirm: false,
        missingDigest: null,
        missingDigestExpiresAt: null,
        partialWriteWithoutAbsenceCommit: input.partialWriteOccurred,
        metrics,
        ...volumeMeta
      }
    };
  }

  // 2. Rule R5: Any filesystem/operational I/O error blocks ALL deferred absences (NEVER confirmable).
  if (input.ioErrorCount > 0) {
    missingDigestRegistry.invalidate(input.confirmMissingDigest);
    if (!input.resolvedAbsences.hasPendingAbsences) {
      return {
        allowAbsenceCommit: false,
        discoveryTrusted: false,
        safetyGuard: null
      };
    }
    return {
      allowAbsenceCommit: false,
      discoveryTrusted: false,
      safetyGuard: {
        blocked: true,
        code: 'DISCOVERY_IO_ERROR',
        rule: 'R5',
        message: `Scan encountered ${input.ioErrorCount} I/O or discovery error(s); deferred soft-deletes, Post retirements, and folder-state cleanups were withheld to prevent partial-read data loss.`,
        identityState: input.postScanPreflight.state,
        canConfirm: false,
        missingDigest: null,
        missingDigestExpiresAt: null,
        partialWriteWithoutAbsenceCommit: input.partialWriteOccurred,
        metrics,
        ...volumeMeta
      }
    };
  }

  // 3. Work-scoped scans (e.g., local admission Stage 3) preserve targeted local convergence
  // once root identity and zero I/O errors are proven.
  if (input.isWorkScoped) {
    return {
      allowAbsenceCommit: true,
      discoveryTrusted: true,
      safetyGuard: null
    };
  }

  // 4. Evaluate coverage anomaly rules R1–R4 & R6 on unexplained disappearances.
  let triggeredRule: 'R1' | 'R2' | 'R3' | 'R4' | 'R6' | null = null;
  let triggeredCode: ScanSafetyGuardReasonCode | null = null;
  let triggeredMessage: string | null = null;

  const { indexedActiveCreators, indexedActiveWorks } = input.baseline;
  const unexplainedMissingCreators = input.resolvedAbsences.unexplainedMissingCreators.length;
  const unexplainedMissingWorks = input.resolvedAbsences.unexplainedMissingWorks.length;
  const wipedCreators = input.resolvedAbsences.wipedCreators;

  if (!input.isCreatorScoped) {
    const actualTopLevelCount = input.postScanPreflight.actualTopLevelDirNames.length;
    if (
      indexedActiveCreators > 0
      && discoveredActiveCreators === 0
      && (actualTopLevelCount === 0 || input.cosGalleryMode || indexedActiveWorks >= 2)
    ) {
      triggeredRule = 'R1';
      triggeredCode = 'EMPTY_LIBRARY_ROOT';
      triggeredMessage = `All ${indexedActiveCreators} indexed active creator/folder unit(s) disappeared during scan; destructive soft-deletes were withheld.`;
    }

    if (!triggeredRule && indexedActiveCreators > 0 && indexedActiveCreators < 5) {
      if (unexplainedMissingCreators >= 2) {
        triggeredRule = 'R2';
        triggeredCode = 'MASS_CREATOR_DISAPPEARANCE';
        triggeredMessage = `${unexplainedMissingCreators} of ${indexedActiveCreators} active creator/folder unit(s) disappeared unexpectedly in a small library; confirmation is required.`;
      } else if (
        unexplainedMissingWorks >= 2
        && indexedActiveWorks > 0
        && unexplainedMissingWorks / indexedActiveWorks >= 0.5
      ) {
        triggeredRule = 'R2';
        triggeredCode = 'MASS_WORK_DISAPPEARANCE';
        triggeredMessage = `${unexplainedMissingWorks} of ${indexedActiveWorks} active work/post item(s) (>= 50%) disappeared unexpectedly; confirmation is required.`;
      }
    }

    if (!triggeredRule && indexedActiveCreators >= 5) {
      if (unexplainedMissingCreators / indexedActiveCreators >= 0.3) {
        triggeredRule = 'R3';
        triggeredCode = 'MASS_CREATOR_DISAPPEARANCE';
        triggeredMessage = `${unexplainedMissingCreators} of ${indexedActiveCreators} active creator/folder unit(s) (>= 30%) disappeared unexpectedly; confirmation is required.`;
      } else if (indexedActiveWorks > 0 && unexplainedMissingWorks / indexedActiveWorks >= 0.25) {
        triggeredRule = 'R3';
        triggeredCode = 'MASS_WORK_DISAPPEARANCE';
        triggeredMessage = `${unexplainedMissingWorks} of ${indexedActiveWorks} active work/post item(s) (>= 25%) disappeared unexpectedly; confirmation is required.`;
      }
    }
  }

  if (!triggeredRule && wipedCreators.length > 0) {
    triggeredRule = 'R4';
    triggeredCode = 'SINGLE_CREATOR_WIPED';
    triggeredMessage = input.multiVolumeOfflineHint
      ? `Creator(s) with >= ${effectiveR4Threshold} active work(s) dropped to 0 works while another storage volume is offline/blocked (${wipedCreators.slice(0, 5).join(', ')}); if moved manually to an offline volume, reconnect that volume and run safe rebind instead of confirming deletion.`
      : `Creator(s) with >= ${effectiveR4Threshold} active works dropped to 0 works (${wipedCreators.slice(0, 5).join(', ')}); confirmation is required.`;
  }

  // Rule R6 (CG5-07): Creator & work directories remain present, yet a large share of active media files disappeared.
  if (!triggeredRule) {
    const indexedActiveImages = input.baseline.indexedActiveImages;
    const unexplainedMissingImages = input.resolvedAbsences.unexplainedMissingImages.length;
    if (
      (indexedActiveImages >= 20
        && unexplainedMissingImages >= 10
        && unexplainedMissingImages / indexedActiveImages >= 0.3)
      || (indexedActiveImages >= 10
        && indexedActiveImages < 20
        && unexplainedMissingImages / indexedActiveImages >= 0.5)
    ) {
      triggeredRule = 'R6';
      triggeredCode = 'MASS_MEDIA_DISAPPEARANCE';
      triggeredMessage = `${unexplainedMissingImages} of ${indexedActiveImages} active media file(s) disappeared unexpectedly while creator/work directories remained present; confirmation is required.`;
    }
  }

  if (!triggeredRule || !triggeredCode || !triggeredMessage) {
    return {
      allowAbsenceCommit: true,
      discoveryTrusted: true,
      safetyGuard: null
    };
  }

  // 5. Confirmation eligibility: strictly requires verified root identity + anchorFingerprint + zero I/O errors.
  const canConfirm =
    input.preScanPreflight.state === 'verified'
    && input.postScanPreflight.state === 'verified'
    && Boolean(input.postScanPreflight.anchorFingerprint);

  if (!canConfirm) {
    missingDigestRegistry.invalidate(input.confirmMissingDigest);
    return {
      allowAbsenceCommit: false,
      discoveryTrusted: false,
      safetyGuard: {
        blocked: true,
        code: triggeredCode,
        rule: triggeredRule,
        message: triggeredMessage,
        identityState: input.postScanPreflight.state,
        canConfirm: false,
        missingDigest: null,
        missingDigestExpiresAt: null,
        partialWriteWithoutAbsenceCommit: input.partialWriteOccurred,
        metrics,
        ...volumeMeta
      }
    };
  }

  // Lazily compute indexGeneration ONLY when R1-R4 actually triggers confirmation!
  const payloadHash = buildConfirmationPayloadHash({
    libraryIdentityAnchor: input.postScanPreflight.anchorFingerprint!,
    scope: input.scope,
    indexGeneration: input.getConfirmationIndexGeneration(),
    excludedRules: input.excludedRules,
    resolvedAbsences: input.resolvedAbsences,
    volumeId: input.volumeId,
    volumeUuid: input.volumeUuid
  });

  if (input.confirmMissingDigest) {
    const verdict = missingDigestRegistry.consume(input.confirmMissingDigest, payloadHash);
    if (verdict === 'valid') {
      return {
        allowAbsenceCommit: true,
        discoveryTrusted: true,
        safetyGuard: null
      };
    }

    const fresh = missingDigestRegistry.register(payloadHash, input.confirmTtlMs);
    const code: ScanSafetyGuardReasonCode =
      verdict === 'mismatch' ? 'CONFIRMATION_MISMATCH' : 'CONFIRMATION_INVALID_OR_EXPIRED';
    const message =
      verdict === 'mismatch'
        ? 'Library contents or index state changed since confirmation preview; confirm again with the refreshed digest.'
        : 'Confirmation digest is unknown, expired, or already used; confirm again with the refreshed digest.';

    return {
      allowAbsenceCommit: false,
      discoveryTrusted: false,
      safetyGuard: {
        blocked: true,
        code,
        rule: 'CONFIRMATION',
        message,
        identityState: input.postScanPreflight.state,
        canConfirm: true,
        missingDigest: fresh.digest,
        missingDigestExpiresAt: fresh.expiresAt,
        partialWriteWithoutAbsenceCommit: input.partialWriteOccurred,
        metrics,
        ...volumeMeta
      }
    };
  }

  const registered = missingDigestRegistry.register(payloadHash, input.confirmTtlMs);
  return {
    allowAbsenceCommit: false,
    discoveryTrusted: false,
    safetyGuard: {
      blocked: true,
      code: triggeredCode,
      rule: triggeredRule,
      message: triggeredMessage,
      identityState: input.postScanPreflight.state,
      canConfirm: true,
      missingDigest: registered.digest,
      missingDigestExpiresAt: registered.expiresAt,
      partialWriteWithoutAbsenceCommit: input.partialWriteOccurred,
      metrics,
      ...volumeMeta
    }
  };
}
