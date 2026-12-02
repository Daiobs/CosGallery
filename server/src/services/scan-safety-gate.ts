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
  | 'LIBRARY_RELOCATION_REQUIRED'
  | 'MASS_CREATOR_DISAPPEARANCE'
  | 'MASS_WORK_DISAPPEARANCE'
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
  wipedCreators: string[];
  ioErrorCount: number;
}

export interface ScanSafetyGuardReport {
  blocked: boolean;
  code: ScanSafetyGuardReasonCode;
  rule: 'IDENTITY' | 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'CONFIRMATION' | 'CATALOG_REVERIFY';
  message: string;
  identityState: LibraryIdentityState;
  canConfirm: boolean;
  missingDigest: string | null;
  missingDigestExpiresAt: string | null;
  partialWriteWithoutAbsenceCommit: boolean;
  metrics: ScanSafetyGuardMetrics;
}

export interface DeferredFolderClear {
  folderId: number;
  folderPath: string;
  postType?: PostType;
}

export interface DeferredFolderImageAbsence {
  folderId: number;
  folderPath: string;
  activeRelativePaths: string[];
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
  indexGeneration: string;
  creators: Map<number, BaselineCreatorRecord>;
  indexedActiveCreators: number;
  indexedActiveWorks: number;
}

export interface ResolvedDeferredAbsences {
  hasPendingAbsences: boolean;
  missingFolderIds: number[];
  missingFolderPaths: string[];
  missingPostPaths: string[];
  missingImagePaths: string[];
  unexplainedMissingCreators: string[];
  unexplainedMissingWorks: string[];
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

function foldPathKey(value: string): string {
  const normalized = normalizePath(value);
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized;
}

function listRemovedPaths(database: DatabaseSync): string[] {
  const table = database
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'work_removal_paths'")
    .get() as { found: number } | undefined;
  if (table?.found !== 1) return [];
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

export function captureScanCoverageBaseline(
  database: DatabaseSync,
  options: {
    excludedRules: string[];
    scopedCreatorNames: Set<string> | null;
  }
): ScanCoverageBaseline {
  const removedPaths = listRemovedPaths(database);
  const normalFolders = database
    .prepare("SELECT id, folder_path FROM folders WHERE role = 'normal' ORDER BY id ASC")
    .all() as Array<{ id: number; folder_path: string }>;

  const activePosts = database
    .prepare(
      `SELECT id, folder_id, source_path
       FROM posts
       WHERE is_deleted = 0 AND is_trashed = 0`
    )
    .all() as Array<{ id: number; folder_id: number; source_path: string }>;

  const activeImages = database
    .prepare(
      `SELECT i.id, i.folder_id, i.relative_path, f.role, f.carousel_owner_folder_id, f.story_owner_folder_id
       FROM images AS i
       JOIN folders AS f ON f.id = i.folder_id
       WHERE i.is_deleted = 0 AND i.is_trashed = 0`
    )
    .all() as Array<{
    id: number;
    folder_id: number;
    relative_path: string;
    role: string;
    carousel_owner_folder_id: number | null;
    story_owner_folder_id: number | null;
  }>;

  const creators = new Map<number, BaselineCreatorRecord>();
  const normalFolderById = new Map<number, { id: number; folder_path: string }>();

  for (const folder of normalFolders) {
    const normalizedPath = normalizePath(folder.folder_path);
    normalFolderById.set(folder.id, folder);
    if (
      options.scopedCreatorNames
      && !options.scopedCreatorNames.has(normalizedPath.toLocaleLowerCase())
    ) {
      continue;
    }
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

  for (const post of activePosts) {
    const creator = creators.get(post.folder_id);
    if (!creator) continue;
    const normalizedSource = normalizePath(post.source_path);
    if (isExplainedPath(normalizedSource, options.excludedRules, removedPaths)) {
      continue;
    }
    creator.activeWorkPaths.add(normalizedSource);
  }

  for (const image of activeImages) {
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
    if (isExplainedPath(normalizedImagePath, options.excludedRules, removedPaths)) {
      continue;
    }
    creator.activeImagePaths.add(normalizedImagePath);
  }

  // Keep only creators that actually have unexplained active content.
  let indexedActiveWorks = 0;
  for (const [folderId, record] of [...creators.entries()]) {
    if (record.activeWorkPaths.size === 0 && record.activeImagePaths.size === 0) {
      creators.delete(folderId);
      continue;
    }
    indexedActiveWorks += record.activeWorkPaths.size > 0 ? record.activeWorkPaths.size : 1;
  }

  return {
    indexGeneration: computeIndexGeneration(database),
    creators,
    indexedActiveCreators: creators.size,
    indexedActiveWorks
  };
}

/**
 * Computes a deterministic generation fingerprint of the library index state
 * (completed scan runs + folder/post/image counts + active byte total).
 * Evaluated at the commit gate (post-discovery) so idempotent metadata refreshes
 * during a preview scan never cause false self-invalidation, while any real
 * library addition, deletion, trash change, file-size change, or completed scan
 * immediately invalidates pending confirmation digests.
 */
export function computeIndexGeneration(database: DatabaseSync): string {
  const latestScanRow = database
    .prepare(
      "SELECT COALESCE(MAX(id), 0) AS max_id FROM scan_runs WHERE finished_at IS NOT NULL AND status IN ('completed', 'completed_with_errors')"
    )
    .get() as { max_id: number };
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
         (SELECT COALESCE(SUM(file_size), 0) FROM images WHERE is_deleted = 0) AS active_total_bytes`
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
  excludedRules: string[]
): ResolvedDeferredAbsences {
  const removedPaths = listRemovedPaths(database);
  const missingFolderIds = new Set<number>();
  const missingFolderPaths = new Set<string>();
  const missingPostPaths = new Set<string>();
  const missingImagePaths = new Set<string>();

  const folderPathById = new Map<number, string>();
  for (const row of database.prepare('SELECT id, folder_path FROM folders').all() as Array<{ id: number; folder_path: string }>) {
    folderPathById.set(row.id, normalizePath(row.folder_path));
  }

  const activeReservedCarouselsByOwner = new Map<number, Set<string>>();
  for (const carouselAbsence of plan.reservedCarouselAbsences) {
    const set = activeReservedCarouselsByOwner.get(carouselAbsence.ownerFolderId) ?? new Set<string>();
    for (const activePath of carouselAbsence.activeCarouselPostPaths) {
      set.add(normalizePath(activePath));
    }
    activeReservedCarouselsByOwner.set(carouselAbsence.ownerFolderId, set);
  }

  const collectFolderImagesAndPosts = (folderId: number, postType?: PostType): boolean => {
    const imgs = database
      .prepare('SELECT relative_path FROM images WHERE folder_id = ? AND is_deleted = 0')
      .all(folderId) as Array<{ relative_path: string }>;
    const posts = postType
      ? (database
          .prepare('SELECT source_path FROM posts WHERE folder_id = ? AND post_type = ? AND is_deleted = 0')
          .all(folderId, postType) as Array<{ source_path: string }>)
      : (database
          .prepare('SELECT source_path FROM posts WHERE folder_id = ? AND is_deleted = 0')
          .all(folderId) as Array<{ source_path: string }>);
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

  for (const imgAbsence of plan.folderImageAbsences) {
    const active = new Set(imgAbsence.activeRelativePaths.map((p) => normalizePath(p)));
    const rows = database
      .prepare('SELECT relative_path FROM images WHERE folder_id = ? AND is_deleted = 0')
      .all(imgAbsence.folderId) as Array<{ relative_path: string }>;
    for (const row of rows) {
      const normalized = normalizePath(row.relative_path);
      if (!active.has(normalized)) {
        missingImagePaths.add(normalized);
        const matchingPost = database
          .prepare('SELECT source_path FROM posts WHERE source_path = ? AND is_deleted = 0')
          .get(row.relative_path) as { source_path: string } | undefined;
        if (matchingPost) {
          missingPostPaths.add(normalizePath(matchingPost.source_path));
        }
      }
    }
  }

  for (const postAbsence of plan.creatorPostAbsences) {
    const active = new Set(postAbsence.activeWorkPaths.map((p) => normalizePath(p)));
    const rows = database
      .prepare('SELECT source_path FROM posts WHERE folder_id = ? AND is_deleted = 0')
      .all(postAbsence.ownerFolderId) as Array<{ source_path: string }>;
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
    const rows = database
      .prepare('SELECT source_path FROM posts WHERE folder_id = ? AND is_deleted = 0 AND source_path LIKE ?')
      .all(carouselAbsence.ownerFolderId, `${normalizedPrefix}%`) as Array<{ source_path: string }>;
    for (const row of rows) {
      const normalized = normalizePath(row.source_path);
      if (!active.has(normalized)) {
        missingPostPaths.add(normalized);
      }
    }
  }

  // Classify unexplained disappearances against baseline (excluding excluded_folders, work_removals, and trashed items).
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
        if (creator.activeWorkPaths.size >= SINGLE_CREATOR_WIPE_WORK_THRESHOLD) {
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
      }
    }
  }

  const hasPendingAbsences =
    missingFolderIds.size > 0
    || missingPostPaths.size > 0
    || missingImagePaths.size > 0
    || plan.deferredTopologyCommits.length > 0
    || plan.softDeleteReservedCarouselsForLegacyMode;

  return {
    hasPendingAbsences,
    missingFolderIds: [...missingFolderIds].sort((a, b) => a - b),
    missingFolderPaths: [...missingFolderPaths].sort((a, b) => a.localeCompare(b)),
    missingPostPaths: [...missingPostPaths].sort((a, b) => a.localeCompare(b)),
    missingImagePaths: [...missingImagePaths].sort((a, b) => a.localeCompare(b)),
    unexplainedMissingCreators: unexplainedMissingCreators.sort((a, b) => a.localeCompare(b)),
    unexplainedMissingWorks: unexplainedMissingWorks.sort((a, b) => a.localeCompare(b)),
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
  confirmationIndexGeneration?: string;
  resolvedAbsences: ResolvedDeferredAbsences;
  ioErrorCount: number;
  partialWriteOccurred: boolean;
  confirmMissingDigest?: string;
  confirmTtlMs?: number;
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
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        libraryIdentityAnchor: input.libraryIdentityAnchor,
        scope: input.scope,
        indexGeneration: input.indexGeneration,
        excludedRules: [...input.excludedRules].sort((a, b) => a.localeCompare(b)),
        missingFolderIds: input.resolvedAbsences.missingFolderIds,
        missingFolderPaths: input.resolvedAbsences.missingFolderPaths,
        missingPostPaths: input.resolvedAbsences.missingPostPaths,
        missingImagePaths: input.resolvedAbsences.missingImagePaths
      })
    )
    .digest('hex');
}

export function evaluateScanSafetyGate(input: EvaluateScanSafetyGateInput): EvaluateScanSafetyGateResult {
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
    wipedCreators: input.resolvedAbsences.wipedCreators,
    ioErrorCount: input.ioErrorCount
  };

  // 1. Mid-scan root disappearance or identity drift (NEVER confirmable).
  if (
    input.postScanPreflight.blocking
    || (input.preScanPreflight.galleryRootRealPath
      && input.postScanPreflight.galleryRootRealPath
      && foldPathKey(input.preScanPreflight.galleryRootRealPath) !== foldPathKey(input.postScanPreflight.galleryRootRealPath))
  ) {
    missingDigestRegistry.invalidate(input.confirmMissingDigest);
    const code: ScanSafetyGuardReasonCode = input.postScanPreflight.reasonCode ?? 'LIBRARY_IDENTITY_MISMATCH';
    return {
      allowAbsenceCommit: false,
      discoveryTrusted: false,
      safetyGuard: {
        blocked: true,
        code,
        rule: 'IDENTITY',
        message: input.postScanPreflight.detail ?? input.postScanPreflight.sanitizedReason ?? 'Library root changed or became unavailable during scan.',
        identityState: input.postScanPreflight.state,
        canConfirm: false,
        missingDigest: null,
        missingDigestExpiresAt: null,
        partialWriteWithoutAbsenceCommit: input.partialWriteOccurred,
        metrics
      }
    };
  }

  // 2. Rule R5: Any I/O or discovery operational error blocks ALL deferred absences (NEVER confirmable).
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
        metrics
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

  // 4. Evaluate coverage anomaly rules R1–R4 on unexplained disappearances.
  let triggeredRule: 'R1' | 'R2' | 'R3' | 'R4' | null = null;
  let triggeredCode: ScanSafetyGuardReasonCode | null = null;
  let triggeredMessage: string | null = null;

  const { indexedActiveCreators, indexedActiveWorks } = input.baseline;
  const unexplainedMissingCreators = input.resolvedAbsences.unexplainedMissingCreators.length;
  const unexplainedMissingWorks = input.resolvedAbsences.unexplainedMissingWorks.length;
  const wipedCreators = input.resolvedAbsences.wipedCreators;

  if (!input.isCreatorScoped) {
    // R1: Indexed library dropped to 0 discovered active creators/media.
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

    // R2: Small library guard (< 5 active creators).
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

    // R3: Medium/large library drop guard (>= 5 active creators).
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

  // R4: Any single creator with >= 5 active works suddenly wiped to 0 (full OR creator-scoped).
  if (!triggeredRule && wipedCreators.length > 0) {
    triggeredRule = 'R4';
    triggeredCode = 'SINGLE_CREATOR_WIPED';
    triggeredMessage = `Creator(s) with >= ${SINGLE_CREATOR_WIPE_WORK_THRESHOLD} active works dropped to 0 works (${wipedCreators.slice(0, 5).join(', ')}); confirmation is required.`;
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
        metrics
      }
    };
  }

  const payloadHash = buildConfirmationPayloadHash({
    libraryIdentityAnchor: input.postScanPreflight.anchorFingerprint!,
    scope: input.scope,
    indexGeneration: input.confirmationIndexGeneration ?? input.baseline.indexGeneration,
    excludedRules: input.excludedRules,
    resolvedAbsences: input.resolvedAbsences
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
        metrics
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
      metrics
    }
  };
}
