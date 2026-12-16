import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import {
  LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
  LIBRARY_IDENTITY_SETTING_KEY,
  LIBRARY_REBUILD_REQUIRED_SETTING_KEY,
  PREVIOUS_GALLERY_ROOT_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { databaseManager } from '../db/database.js';
import { chunkArray, SQLITE_IN_CHUNK_SIZE } from '../db/sql-chunk-utils.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  computeCanonicalRootKey,
  normalizeVolumeRootPath,
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID,
  type StorageVolumeIdentityMeta
} from '../db/storage-volume-bootstrap.js';
import type { StorageVolumeRecord } from '../types/models.js';
import { normalizePath, safeJoin } from '../utils/path-utils.js';
import { sanitizeHostPathsInMessage } from '../utils/path-sanitization.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import {
  areGalleryRootsEquivalent,
  buildLibraryIdentityRecord,
  libraryIdentityService,
  readLibraryIdentityFile,
  type LibraryIdentityAnchor
} from './library-identity-service.js';
import { defaultLocalIngestSettings } from './local-ingest-settings-service.js';
import {
  maintenanceOperationLock,
  PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME
} from './maintenance-operation-lock.js';
import type { VolumeDeletionRecoveryReport } from './permanent-deletion-service.js';
import { shutdownCoordinator } from './shutdown-coordinator.js';
import { storageService } from './storage-service.js';
import {
  validateStorageTopologyV2,
  type StorageTopologyVolumeInput
} from './storage-topology-validator.js';
import { volumeRegistryService } from './volume-registry-service.js';

export type VolumeRebindBlockerCode =
  | 'VOLUME_NOT_FOUND'
  | 'DATABASE_NOT_PERSISTENT_WRITABLE'
  | 'INVALID_TARGET_ROOT'
  | 'STORAGE_TOPOLOGY_INVALID'
  | 'SAME_VOLUME_ROOT'
  | 'IDENTITY_FILE_MISMATCH'
  | 'DELETE_QUARANTINE_JOURNALS_PRESENT'
  | 'DELETE_QUARANTINE_UNREADABLE'
  | 'PENDING_REMOVAL_OPERATIONS'
  | 'ACTIVE_LOCAL_INGEST_JOBS'
  | 'ACTIVE_ADMISSION_RUNNING'
  | 'ACTIVE_REVIEW_SESSIONS'
  | 'ACTIVE_UPSTREAM_UNPACK_JOBS'
  | 'TARGET_MEDIA_MISMATCH'
  | 'BATCH_DUPLICATE_VOLUME'
  | 'BATCH_DUPLICATE_TARGET_ROOT';

export interface VolumeRebindBlocker {
  code: VolumeRebindBlockerCode;
  message: string;
  count?: number;
}

export type VolumeRebindProofLevel = 'A_ANCHOR_EXACT' | 'B_FINGERPRINT_SAMPLE' | 'UNINITIALIZED_EMPTY';

export interface VolumeRebindPreflightResult {
  canCommit: boolean;
  volumeId: number;
  volumeUuid: string;
  volumeSlug: string;
  volumeDisplayName: string;
  isPrimary: boolean;
  oldRootPath: string;
  newRootPath: string;
  nextWaitingRootPath?: string | null;
  nextProcessingRootPath?: string | null;
  proofLevel: VolumeRebindProofLevel;
  planDigest: string;
  blockers: VolumeRebindBlocker[];
  warnings: string[];
  canRetryWithPendingDeletionRecovery?: boolean;
  summary: {
    indexedFolders: number;
    indexedImages: number;
    checkedImageCount: number;
    matchedImageCount: number;
    mtimeDriftCount: number;
    sizeMismatchCount: number;
    missingFileCount: number;
    readErrorSampleCount?: number;
    nonRegularFileSampleCount?: number;
    anchorFolderTotal: number;
    anchorFolderMatched: number;
    affectedLocalCreatorFolders: number;
    affectedLocalWorks: number;
    affectedWorkRemovalPaths: number;
    envGalleryRootDiffers: boolean;
  };
}

export interface VolumeRebindCommitResult {
  ok: true;
  volumeId: number;
  volumeUuid: string;
  oldRootPath: string;
  newRootPath: string;
  nextWaitingRootPath?: string | null;
  nextProcessingRootPath?: string | null;
  planDigest: string;
  proofLevel: VolumeRebindProofLevel;
  updatedCounts: {
    images: 0;
    localCreatorFolders: number;
    localWorks: number;
    workRemovalPaths: number;
    localFulfillments: number;
    mediaFulfillmentAdjustments: number;
  };
  deletionRecovery?: VolumeDeletionRecoveryReport;
  warnings: string[];
}

export interface BatchVolumeRebindMapping {
  volumeId: number;
  newRootPath: string;
  waitingRootPath?: string | null;
  processingRootPath?: string | null;
}

export interface BatchVolumeRebindPreflightResult {
  canCommit: boolean;
  batchPlanDigest: string;
  blockers: VolumeRebindBlocker[];
  warnings: string[];
  items: VolumeRebindPreflightResult[];
}

export interface BatchVolumeRebindCommitResult {
  ok: true;
  batchPlanDigest: string;
  items: VolumeRebindCommitResult[];
  deletionRecoveryReports?: VolumeDeletionRecoveryReport[];
  hasDeletionRecoveryIssues?: boolean;
  warnings: string[];
}

export type VolumeRebindErrorCode =
  | 'VOLUME_NOT_FOUND'
  | 'PLAN_DIGEST_REQUIRED'
  | 'PLAN_DIGEST_MISMATCH'
  | 'REBIND_BLOCKED'
  | 'DATABASE_NOT_PERSISTENT_WRITABLE'
  | 'BATCH_REBIND_CONFLICT';

export class VolumeRebindError extends Error {
  readonly status: 404 | 409 | 503;

  constructor(
    readonly code: VolumeRebindErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
    status?: 404 | 409 | 503
  ) {
    super(message);
    this.name = 'VolumeRebindError';
    this.status =
      status
      ?? (code === 'VOLUME_NOT_FOUND'
        ? 404
        : code === 'DATABASE_NOT_PERSISTENT_WRITABLE'
          ? 503
          : 409);
  }
}

const DEFAULT_MAX_REBIND_FILE_CHECKS = 200;

export function foldPathKey(value: string): string {
  const normalized = normalizePath(value);
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized;
}

export function normalizePrefixForMatch(rootPath: string): string {
  const normalized = normalizePath(path.normalize(rootPath));
  if (normalized === '/') {
    return '/';
  }
  return normalized.replace(/\/+$/, '');
}

export function extractSuffixAfterRootPrefix(rawPath: string, rootPrefixes: readonly string[]): string | null {
  const normalizedRaw = normalizePath(rawPath);
  const foldedRaw = foldPathKey(normalizedRaw);

  for (const prefix of rootPrefixes) {
    const normalizedPrefix = normalizePrefixForMatch(prefix);
    if (!normalizedPrefix) continue;
    const foldedPrefix = foldPathKey(normalizedPrefix);

    if (normalizedPrefix === '/') {
      if (foldedRaw === '/') return '';
      if (foldedRaw.startsWith('/')) return normalizedRaw.slice(1);
      continue;
    }

    if (foldedRaw === foldedPrefix) {
      return '';
    }
    if (foldedRaw.startsWith(`${foldedPrefix}/`)) {
      return normalizedRaw.slice(normalizedPrefix.length + 1);
    }
  }

  return null;
}

export function rewriteAbsolutePathPrefix(
  rawPath: string,
  oldRootPrefixes: readonly string[],
  newCanonicalRoot: string
): string | null {
  const suffix = extractSuffixAfterRootPrefix(rawPath, oldRootPrefixes);
  if (suffix === null) {
    return null;
  }
  if (suffix === '') {
    return path.normalize(newCanonicalRoot);
  }
  const segments = suffix.split('/').filter(Boolean);
  return segments.length > 0
    ? path.join(newCanonicalRoot, ...segments)
    : path.normalize(newCanonicalRoot);
}

/**
 * Remaps a staging/ingest path (`waiting_root_path`, `processing_root_path`, or primary ingest settings)
 * when a storage volume's Windows drive letter or parent mount-point prefix changes (R-05).
 * - Windows drive swap (e.g. G:\Library -> Z:\Library): remaps G:\Waiting -> Z:\Waiting.
 * - Mount prefix swap (e.g. /mnt/disk-g/library -> /mnt/disk-z/library): when parent directories differ
 *   and rawPath sits inside oldParent (and outside appConfig.dataRoot), remaps /mnt/disk-g/waiting -> /mnt/disk-z/waiting.
 * Returns null if rawPath is null/empty; returns rawPath unchanged if it does not reside on the moved drive/mount.
 */
export function remapStagingPathForVolumeRebind(
  rawPath: string | null | undefined,
  oldVolumeRoot: string,
  newVolumeRoot: string
): string | null {
  if (!rawPath || !rawPath.trim()) {
    return null;
  }
  const trimmed = rawPath.trim();
  // P2-3: Never remap paths located inside appConfig.dataRoot (applies uniformly to both Windows
  // drive-letter swaps and POSIX mount-prefix sibling swaps).
  if (appConfig.dataRoot && extractSuffixAfterRootPrefix(trimmed, [appConfig.dataRoot]) !== null) {
    return trimmed;
  }

  const winDriveRe = /^([A-Za-z]):([\\/])/;
  const oldWin = winDriveRe.exec(oldVolumeRoot.trim());
  const newWin = winDriveRe.exec(newVolumeRoot.trim());
  const rawWin = winDriveRe.exec(trimmed);

  if (oldWin && newWin && rawWin) {
    const oldDrive = oldWin[1]!.toUpperCase();
    const newDrive = newWin[1]!.toUpperCase();
    const rawDrive = rawWin[1]!.toUpperCase();
    if (oldDrive !== newDrive && rawDrive === oldDrive) {
      return `${newDrive}:${trimmed.slice(2)}`;
    }
  }

  // POSIX / mount-prefix sibling remapping (e.g. /mnt/vol-g/library -> /mnt/vol-z/library)
  const isWinStyle = process.platform === 'win32' || Boolean(oldWin || newWin || rawWin);
  const pathImpl = isWinStyle ? path.win32 : path.posix;
  const oldNorm = normalizeVolumeRootPath(oldVolumeRoot);
  const newNorm = normalizeVolumeRootPath(newVolumeRoot);
  const oldParent = pathImpl.dirname(oldNorm);
  const newParent = pathImpl.dirname(newNorm);
  const oldParsedRoot = pathImpl.parse(oldNorm).root;
  const newParsedRoot = pathImpl.parse(newNorm).root;

  if (
    oldParent !== oldParsedRoot
    && newParent !== newParsedRoot
    && computeCanonicalRootKey(oldParent) !== computeCanonicalRootKey(newParent)
  ) {
    const siblingSuffix = extractSuffixAfterRootPrefix(trimmed, [oldParent]);
    if (siblingSuffix !== null && siblingSuffix.length > 0) {
      const segments = siblingSuffix.split('/').filter(Boolean);
      return segments.length > 0 ? pathImpl.join(newParent, ...segments) : newParent;
    }
  }

  return trimmed;
}

/**
 * Shared SQLite JSON snapshot path rewriter converged from library-relocation-service.ts.
 * Uses SQLite json_set() to preserve exact canonical JSON formatting while rewriting $.path.
 * Supports chunked IN (...) filtering (`inColumn` + `inValues`) so volumes/creators with >32,766
 * works never exceed SQLITE_MAX_VARIABLE_NUMBER (Track 1 #2).
 */
export function rewriteSnapshotJsonPathColumn(
  database: DatabaseSync,
  tableName: string,
  idColumn: string,
  jsonColumn: string,
  oldRootPrefixes: readonly string[],
  newCanonicalRoot: string,
  options: {
    whereClause?: string;
    whereParams?: readonly (string | number)[];
    inColumn?: string;
    inValues?: readonly (string | number)[];
  } = {}
): number {
  if (!tableExists(database, tableName)) {
    return 0;
  }
  const update = database.prepare(
    `UPDATE ${tableName} SET ${jsonColumn} = json_set(${jsonColumn}, '$.path', ?) WHERE ${idColumn} = ?`
  );
  let updated = 0;

  const processBatch = (extraWhereSql: string, params: readonly (string | number)[]) => {
    const rows = database
      .prepare(
        `SELECT ${idColumn} AS id, json_extract(${jsonColumn}, '$.path') AS path_value
         FROM ${tableName}
         WHERE json_valid(${jsonColumn}) AND json_type(${jsonColumn}, '$.path') = 'text'${extraWhereSql}`
      )
      .all(...params) as Array<{ id: number; path_value: string }>;

    for (const row of rows) {
      const rewritten = rewriteAbsolutePathPrefix(row.path_value, oldRootPrefixes, newCanonicalRoot);
      if (rewritten !== null && rewritten !== row.path_value) {
        const result = update.run(rewritten, row.id);
        updated += Number(result.changes ?? 0);
      }
    }
  };

  if (options.inColumn && options.inValues !== undefined) {
    if (options.inValues.length === 0) {
      return 0;
    }
    const baseWhere = options.whereClause ? ` AND (${options.whereClause})` : '';
    const baseParams = options.whereParams ?? [];
    for (const chunk of chunkArray(options.inValues, SQLITE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',');
      processBatch(`${baseWhere} AND ${options.inColumn} IN (${placeholders})`, [...baseParams, ...chunk]);
    }
    return updated;
  }

  const extraWhere = options.whereClause ? ` AND (${options.whereClause})` : '';
  processBatch(extraWhere, options.whereParams ?? []);
  return updated;
}

function isDatabasePersistentFile(database: DatabaseSync): boolean {
  try {
    const rows = database.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>;
    const main = rows.find((row) => row.name === 'main');
    return typeof main?.file === 'string' && main.file.trim().length > 0;
  } catch {
    return false;
  }
}

function resolveEffectiveVolumeRoot(volume: StorageVolumeRecord): string {
  if (volume.is_primary === 1 && volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER) {
    return normalizeVolumeRootPath(appConfig.galleryRoot);
  }
  return normalizeVolumeRootPath(volume.root_path);
}

function readPersistedLibraryId(database: DatabaseSync): string | null {
  if (!tableExists(database, 'app_settings')) {
    return null;
  }
  const row = database
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(LIBRARY_IDENTITY_SETTING_KEY) as { value: string } | undefined;
  if (!row?.value) return null;
  try {
    const parsed = JSON.parse(row.value) as { libraryId?: unknown };
    return typeof parsed.libraryId === 'string' && parsed.libraryId.trim().length > 0
      ? parsed.libraryId.trim()
      : null;
  } catch {
    return null;
  }
}

function parseIdentityMeta(raw: string | null | undefined): StorageVolumeIdentityMeta | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as StorageVolumeIdentityMeta)
      : null;
  } catch {
    return null;
  }
}

interface QuarantineTopDirIdentity {
  name: string;
  device: string;
  inode: string;
}

type DeleteQuarantineInspectionResult =
  | { state: 'clean'; hasEmptySubdirsOnly?: boolean; fileTopDirs?: QuarantineTopDirIdentity[] }
  | {
      state: 'entries_present';
      journalNames: string[];
      moveMarkerNames: string[];
      unexpectedJournalEntries: string[];
      unexpectedRootEntries: string[];
      unexpectedFileEntries: string[];
      quarantineFileOperationDirs: string[];
      fileTopDirs: QuarantineTopDirIdentity[];
      hasQuarantinedFiles: boolean;
    }
  | { state: 'read_error'; code: string | null };

interface QuarantineFileIdentity {
  device: string;
  inode: string;
  size: string;
  modifiedNanoseconds: string;
}

interface ParsedPendingDeletionJournalEntry {
  root: 'gallery' | 'thumbnails' | 'previews';
  originalRelativePath: string;
  quarantineRelativePath: string;
  wasPresent: boolean;
  identity: QuarantineFileIdentity | null;
}

interface ParsedPendingDeletionJournal {
  version: 1 | 2 | 3;
  operationId: string;
  postId: number;
  folderSlug: string;
  createdAt: string;
  entries: ParsedPendingDeletionJournalEntry[];
  operationKind?: 'work';
  volumeId?: number;
  volumeUuid?: string;
}

interface RebindQuarantineToctouFile {
  relativePath: string;
  identity: QuarantineFileIdentity;
}

interface RebindQuarantineVerification {
  allJournalsValidForVolume: boolean;
  allMissingExplainedByVerifiedQuarantine: boolean;
  verifiedJournalCount: number;
  invalidJournalCount: number;
  quarantineMatchedMissingCount: number;
  unexplainedMissingCount: number;
  journalToctouFiles: RebindQuarantineToctouFile[];
  fingerprint: string;
}

interface ExplicitStagingRootValidationResult {
  normalizedPath: string | null;
  deviceDev: string | null;
}

const MAX_DELETION_JOURNAL_BYTES = 16 * 1024 * 1024;
const MAX_QUARANTINE_WALK_DEPTH = 16;

function normalizeErrnoCode(error: unknown): string | null {
  const raw = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof raw === 'string' && /^[A-Z0-9_]+$/i.test(raw) ? raw.toUpperCase() : null;
}

function toQuarantineFileIdentity(stats: fs.BigIntStats): QuarantineFileIdentity {
  return {
    device: String(stats.dev),
    inode: String(stats.ino),
    size: String(stats.size),
    modifiedNanoseconds:
      stats.mtimeNs !== undefined
        ? String(stats.mtimeNs)
        : String(Math.round(Number(stats.mtimeMs) * 1_000_000))
  };
}

function quarantineFileIdentitiesMatch(left: QuarantineFileIdentity, right: QuarantineFileIdentity): boolean {
  return (
    left.device === right.device
    && left.inode === right.inode
    && left.size === right.size
    && left.modifiedNanoseconds === right.modifiedNanoseconds
  );
}

function assertNoSymlinkSegmentsWithinRootSync(rootPath: string, relativePath: string): string {
  const fullPath = safeJoin(rootPath, relativePath);
  const resolvedRoot = path.resolve(rootPath);
  const rel = path.relative(resolvedRoot, fullPath);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('Path escapes configured root');
  }
  let cursor = resolvedRoot;
  for (const segment of rel.split(path.sep)) {
    cursor = path.join(cursor, segment);
    const st = fs.lstatSync(cursor);
    if (st.isSymbolicLink()) {
      const err = new Error('Symbolic link encountered inside quarantine') as NodeJS.ErrnoException;
      err.code = 'ELOOP';
      throw err;
    }
  }
  return fullPath;
}

type QuarantineWalkResult =
  | { state: 'ok'; hasRealFiles: boolean; sawEmptySubdir: boolean }
  | { state: 'read_error'; code: string | null };

function inspectQuarantineDirForRealFiles(dirPath: string, remainingDepth: number): QuarantineWalkResult {
  let entries: string[];
  try {
    entries = fs.readdirSync(dirPath);
  } catch (error) {
    const code = normalizeErrnoCode(error);
    if (code === 'ENOENT') {
      return { state: 'ok', hasRealFiles: false, sawEmptySubdir: false };
    }
    return { state: 'read_error', code };
  }

  let sawEmptySubdir = false;
  for (const name of entries) {
    const childPath = path.join(dirPath, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(childPath);
    } catch (error) {
      const code = normalizeErrnoCode(error);
      if (code === 'ENOENT') continue;
      return { state: 'read_error', code };
    }
    if (stat.isSymbolicLink()) {
      return { state: 'read_error', code: 'ELOOP' };
    }
    if (stat.isDirectory()) {
      if (remainingDepth <= 0) {
        return { state: 'read_error', code: 'ELOOP' };
      }
      const nested = inspectQuarantineDirForRealFiles(childPath, remainingDepth - 1);
      if (nested.state === 'read_error') {
        return nested;
      }
      if (nested.hasRealFiles) {
        // Short-circuit immediately on the first real file so quarantine probing never walks
        // thousands of quarantined media files (C6-08 / P1-3).
        return { state: 'ok', hasRealFiles: true, sawEmptySubdir };
      }
      sawEmptySubdir = true;
    } else {
      return { state: 'ok', hasRealFiles: true, sawEmptySubdir };
    }
  }
  return { state: 'ok', hasRealFiles: false, sawEmptySubdir };
}

function foldOperationIdKey(operationId: string): string {
  return process.platform === 'win32' ? operationId.toLowerCase() : operationId;
}

function parseStrictRelativeSubpath(raw: string): string | null {
  if (!raw || raw.includes('\0') || raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) {
    return null;
  }
  const segments = raw.replace(/\\/g, '/').split('/');
  if (segments.length === 0) {
    return null;
  }
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      return null;
    }
  }
  return segments.join('/');
}

function verifyOperationQuarantineSubtreeFiles(
  rootPath: string,
  operationId: string,
  expectedGalleryQuarantineKeys: ReadonlySet<string>
): boolean {
  const opDirRel = normalizePath(path.join(PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME, 'files', operationId));
  let opDirFull: string;
  try {
    opDirFull = assertNoSymlinkSegmentsWithinRootSync(rootPath, opDirRel);
  } catch (error) {
    if (normalizeErrnoCode(error) === 'ENOENT') {
      return true;
    }
    return false;
  }

  let opStat: fs.Stats;
  try {
    opStat = fs.lstatSync(opDirFull);
  } catch (error) {
    if (normalizeErrnoCode(error) === 'ENOENT') {
      return true;
    }
    return false;
  }
  if (!opStat.isDirectory() || opStat.isSymbolicLink()) {
    return false;
  }

  const walk = (dirFull: string, relPrefix: string, remainingDepth: number): boolean => {
    let entries: string[];
    try {
      entries = fs.readdirSync(dirFull);
    } catch {
      return false;
    }
    for (const name of entries) {
      const childFull = path.join(dirFull, name);
      const childRel = `${relPrefix}/${name}`;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(childFull);
      } catch (error) {
        if (normalizeErrnoCode(error) === 'ENOENT') continue;
        return false;
      }
      if (st.isSymbolicLink()) {
        return false;
      }
      if (st.isDirectory()) {
        if (remainingDepth <= 0) {
          return false;
        }
        if (!walk(childFull, childRel, remainingDepth - 1)) {
          return false;
        }
      } else if (st.isFile()) {
        if (!expectedGalleryQuarantineKeys.has(foldPathKey(childRel))) {
          return false;
        }
      } else {
        return false;
      }
    }
    return true;
  };

  return walk(opDirFull, opDirRel, MAX_QUARANTINE_WALK_DEPTH);
}

/**
 * Three-state quarantine inspector (C6-04 / G02 / P1-3):
 * - Only ENOENT (or exclusively empty subdirectories with zero real files/journals) means clean.
 * - EACCES/EIO/symlink/non-directory is an explicit read_error so rebind NEVER bypasses unreadable
 *   delete-quarantine journals.
 * - `shallowFilesOnly: true` (used inside BEGIN IMMEDIATE for pending-deletion recovery TOCTOU)
 *   inspects only qRoot direct children, journals/ direct children, and files/ direct children
 *   (dev/ino) with ZERO recursion into files/<opId>/ and ZERO media lstatSync calls (C6-08).
 * - `stopOnFirstEntry: true` (used inside BEGIN IMMEDIATE for normal rebind) returns entries_present
 *   immediately on the first real file/journal discovered.
 */
function inspectDeleteQuarantine(
  rootPath: string,
  options: { shallowFilesOnly?: boolean; stopOnFirstEntry?: boolean } = {}
): DeleteQuarantineInspectionResult {
  const shallowFilesOnly = options.shallowFilesOnly === true;
  const stopOnFirstEntry = options.stopOnFirstEntry === true;
  const qRoot = path.join(rootPath, PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME);
  try {
    const qStat = fs.lstatSync(qRoot);
    if (!qStat.isDirectory() || qStat.isSymbolicLink()) {
      return { state: 'read_error', code: 'ENOTDIR' };
    }
  } catch (error) {
    const code = normalizeErrnoCode(error);
    if (code === 'ENOENT') {
      return { state: 'clean' };
    }
    return { state: 'read_error', code };
  }

  const journalNames: string[] = [];
  const moveMarkerNames: string[] = [];
  const unexpectedJournalEntries: string[] = [];
  const unexpectedRootEntries: string[] = [];
  const unexpectedFileEntries: string[] = [];
  const quarantineFileOperationDirs: string[] = [];
  const fileTopDirs: QuarantineTopDirIdentity[] = [];
  let hasQuarantinedFiles = false;
  let sawEmptySubdir = false;
  const moveMarkerPattern = /^[0-9a-f-]{36}\.\d+\.moved$/i;
  const uuidDirPattern = /^[0-9a-f-]{36}$/i;

  const makePresentResult = (): Extract<DeleteQuarantineInspectionResult, { state: 'entries_present' }> => ({
    state: 'entries_present',
    journalNames: journalNames.sort((a, b) => a.localeCompare(b)),
    moveMarkerNames: moveMarkerNames.sort((a, b) => a.localeCompare(b)),
    unexpectedJournalEntries: unexpectedJournalEntries.sort((a, b) => a.localeCompare(b)),
    unexpectedRootEntries: unexpectedRootEntries.sort((a, b) => a.localeCompare(b)),
    unexpectedFileEntries: unexpectedFileEntries.sort((a, b) => a.localeCompare(b)),
    quarantineFileOperationDirs: quarantineFileOperationDirs.sort((a, b) => a.localeCompare(b)),
    fileTopDirs: fileTopDirs.sort((a, b) => a.name.localeCompare(b.name)),
    hasQuarantinedFiles
  });

  // Check top-level entries directly under .foldergram-delete-quarantine/
  let rootEntries: string[];
  try {
    rootEntries = fs.readdirSync(qRoot);
  } catch (error) {
    return { state: 'read_error', code: normalizeErrnoCode(error) };
  }
  for (const name of rootEntries) {
    if (name === 'journals' || name === 'files') {
      continue;
    }
    const childPath = path.join(qRoot, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(childPath);
    } catch (error) {
      const code = normalizeErrnoCode(error);
      if (code === 'ENOENT') continue;
      return { state: 'read_error', code };
    }
    if (st.isSymbolicLink()) {
      return { state: 'read_error', code: 'ELOOP' };
    }
    if (st.isDirectory()) {
      const nested = inspectQuarantineDirForRealFiles(childPath, 8);
      if (nested.state === 'read_error') {
        return nested;
      }
      if (nested.hasRealFiles) {
        unexpectedRootEntries.push(name);
        if (stopOnFirstEntry) return makePresentResult();
      } else {
        sawEmptySubdir = true;
      }
    } else {
      unexpectedRootEntries.push(name);
      if (stopOnFirstEntry) return makePresentResult();
    }
  }

  const journalsPath = path.join(qRoot, 'journals');
  let journalsStat: fs.Stats | null = null;
  try {
    journalsStat = fs.lstatSync(journalsPath);
  } catch (error) {
    const code = normalizeErrnoCode(error);
    if (code !== 'ENOENT') {
      return { state: 'read_error', code };
    }
  }
  if (journalsStat) {
    if (!journalsStat.isDirectory() || journalsStat.isSymbolicLink()) {
      return { state: 'read_error', code: 'ENOTDIR' };
    }
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(journalsPath, { withFileTypes: true });
    } catch (error) {
      return { state: 'read_error', code: normalizeErrnoCode(error) };
    }
    for (const dirent of dirents) {
      const name = dirent.name;
      const childPath = path.join(journalsPath, name);
      let isSymlink = dirent.isSymbolicLink();
      let isDirectory = dirent.isDirectory();
      let isFile = dirent.isFile();
      const hasKnownType =
        isSymlink
        || isDirectory
        || isFile
        || dirent.isBlockDevice()
        || dirent.isCharacterDevice()
        || dirent.isFIFO()
        || dirent.isSocket();
      // Only fall back to lstatSync when filesystem dirent d_type is DT_UNKNOWN so
      // BEGIN IMMEDIATE quarantine TOCTOU executes ZERO per-.moved-marker lstatSync calls (G02 / C6-08).
      if (!hasKnownType) {
        let st: fs.Stats;
        try {
          st = fs.lstatSync(childPath);
        } catch (error) {
          const code = normalizeErrnoCode(error);
          if (code === 'ENOENT') continue;
          return { state: 'read_error', code };
        }
        isSymlink = st.isSymbolicLink();
        isDirectory = st.isDirectory();
        isFile = st.isFile();
      }
      if (isSymlink) {
        return { state: 'read_error', code: 'ELOOP' };
      }
      if (isDirectory) {
        const nested = inspectQuarantineDirForRealFiles(childPath, 8);
        if (nested.state === 'read_error') {
          return nested;
        }
        if (nested.hasRealFiles) {
          unexpectedJournalEntries.push(name);
          if (stopOnFirstEntry) return makePresentResult();
        } else {
          sawEmptySubdir = true;
        }
      } else if (isFile && name.endsWith('.json')) {
        journalNames.push(name);
        if (stopOnFirstEntry) return makePresentResult();
      } else if (isFile && moveMarkerPattern.test(name)) {
        moveMarkerNames.push(name);
        if (stopOnFirstEntry) return makePresentResult();
      } else {
        unexpectedJournalEntries.push(name);
        if (stopOnFirstEntry) return makePresentResult();
      }
    }
  }

  const filesPath = path.join(qRoot, 'files');
  let filesStat: fs.Stats | null = null;
  try {
    filesStat = fs.lstatSync(filesPath);
  } catch (error) {
    const code = normalizeErrnoCode(error);
    if (code !== 'ENOENT') {
      return { state: 'read_error', code };
    }
  }
  if (filesStat) {
    if (!filesStat.isDirectory() || filesStat.isSymbolicLink()) {
      return { state: 'read_error', code: 'ENOTDIR' };
    }
    let fileNames: string[];
    try {
      fileNames = fs.readdirSync(filesPath);
    } catch (error) {
      return { state: 'read_error', code: normalizeErrnoCode(error) };
    }
    for (const name of fileNames) {
      const childPath = path.join(filesPath, name);
      let st: fs.BigIntStats;
      try {
        st = fs.lstatSync(childPath, { bigint: true });
      } catch (error) {
        const code = normalizeErrnoCode(error);
        if (code === 'ENOENT') continue;
        return { state: 'read_error', code };
      }
      if (st.isSymbolicLink()) {
        return { state: 'read_error', code: 'ELOOP' };
      }
      if (st.isDirectory()) {
        fileTopDirs.push({
          name,
          device: String(st.dev),
          inode: String(st.ino)
        });
        if (shallowFilesOnly) {
          continue;
        }
        const walked = inspectQuarantineDirForRealFiles(childPath, MAX_QUARANTINE_WALK_DEPTH);
        if (walked.state === 'read_error') {
          return walked;
        }
        if (walked.hasRealFiles) {
          hasQuarantinedFiles = true;
          if (uuidDirPattern.test(name)) {
            quarantineFileOperationDirs.push(name);
          } else {
            unexpectedFileEntries.push(name);
          }
          if (stopOnFirstEntry) return makePresentResult();
        } else {
          sawEmptySubdir = true;
        }
      } else {
        hasQuarantinedFiles = true;
        unexpectedFileEntries.push(name);
        if (stopOnFirstEntry) return makePresentResult();
      }
    }
  }

  if (
    journalNames.length > 0
    || moveMarkerNames.length > 0
    || unexpectedJournalEntries.length > 0
    || unexpectedRootEntries.length > 0
    || unexpectedFileEntries.length > 0
    || hasQuarantinedFiles
  ) {
    return makePresentResult();
  }
  const sortedFileTopDirs = fileTopDirs.sort((a, b) => a.name.localeCompare(b.name));
  return sawEmptySubdir || sortedFileTopDirs.length > 0
    ? { state: 'clean', ...(sawEmptySubdir ? { hasEmptySubdirsOnly: true } : {}), ...(sortedFileTopDirs.length > 0 ? { fileTopDirs: sortedFileTopDirs } : {}) }
    : { state: 'clean' };
}

function parsePendingDeletionJournalForRebind(value: unknown, journalName: string): ParsedPendingDeletionJournal | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Partial<ParsedPendingDeletionJournal>;
  if (
    (candidate.version !== 1 && candidate.version !== 2 && candidate.version !== 3)
    || typeof candidate.operationId !== 'string'
    || !/^[0-9a-f-]{36}$/i.test(candidate.operationId)
    || `${candidate.operationId}.json` !== journalName
    || !Number.isSafeInteger(candidate.postId)
    || Number(candidate.postId) <= 0
    || typeof candidate.folderSlug !== 'string'
    || typeof candidate.createdAt !== 'string'
    || !Array.isArray(candidate.entries)
    || (candidate.operationKind !== undefined && candidate.operationKind !== 'work')
    || (candidate.volumeId !== undefined && (!Number.isSafeInteger(candidate.volumeId) || candidate.volumeId <= 0))
    || (candidate.volumeUuid !== undefined && (typeof candidate.volumeUuid !== 'string' || candidate.volumeUuid.trim().length === 0))
  ) {
    return null;
  }
  if (candidate.version === 2) {
    if (
      !Number.isSafeInteger(candidate.volumeId)
      || Number(candidate.volumeId) <= 0
      || typeof candidate.volumeUuid !== 'string'
      || candidate.volumeUuid.trim().length === 0
    ) {
      return null;
    }
  }
  if (
    candidate.version === 3
    && (candidate.operationKind !== undefined
      || candidate.volumeId === undefined
      || (!candidate.volumeUuid && candidate.volumeId !== PRIMARY_VOLUME_ID))
  ) {
    return null;
  }

  const expectedPrefix = `${normalizePath(
    path.join(PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME, 'files', candidate.operationId)
  )}/`;
  for (const entry of candidate.entries) {
    if (
      !entry
      || typeof entry !== 'object'
      || !['gallery', 'thumbnails', 'previews'].includes(entry.root)
      || typeof entry.originalRelativePath !== 'string'
      || typeof entry.quarantineRelativePath !== 'string'
      || typeof entry.wasPresent !== 'boolean'
      || (entry.wasPresent && (!entry.identity || typeof entry.identity !== 'object'))
      || (!entry.wasPresent && entry.identity !== null)
    ) {
      return null;
    }
    if (
      entry.identity
      && (typeof entry.identity.device !== 'string'
        || typeof entry.identity.inode !== 'string'
        || typeof entry.identity.size !== 'string'
        || typeof entry.identity.modifiedNanoseconds !== 'string')
    ) {
      return null;
    }
    const normalizedOriginal = parseStrictRelativeSubpath(entry.originalRelativePath);
    if (
      !normalizedOriginal
      || normalizedOriginal === PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME
      || normalizedOriginal.startsWith(`${PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME}/`)
    ) {
      return null;
    }
    const normalizedQuarantine = parseStrictRelativeSubpath(entry.quarantineRelativePath);
    if (!normalizedQuarantine || !normalizedQuarantine.startsWith(expectedPrefix) || normalizedQuarantine === expectedPrefix) {
      return null;
    }
  }
  return candidate as ParsedPendingDeletionJournal;
}

function journalMatchesVolumeForRebind(
  database: DatabaseSync,
  journal: ParsedPendingDeletionJournal,
  volume: StorageVolumeRecord
): boolean {
  const isPrimary = volume.is_primary === 1;
  if (journal.volumeId !== undefined && journal.volumeId !== volume.id) {
    return false;
  }
  if (journal.volumeUuid !== undefined && journal.volumeUuid !== volume.volume_uuid) {
    return false;
  }
  if (journal.version === 3) {
    if (!journal.volumeUuid && (!isPrimary || volume.id !== PRIMARY_VOLUME_ID || Boolean(volume.volume_uuid))) {
      return false;
    }
  } else if (
    journal.version === 1
    && journal.volumeId === undefined
    && journal.volumeUuid === undefined
    && (!isPrimary || volume.id !== PRIMARY_VOLUME_ID)
  ) {
    return false;
  }

  if (tableExists(database, 'removal_operations')) {
    const hasVolumeCol = tableHasColumn(database, 'removal_operations', 'volume_id');
    const opRow = (
      hasVolumeCol
        ? database
            .prepare(
              'SELECT kind, target_id, mode, state, volume_id, volume_uuid FROM removal_operations WHERE operation_id = ?'
            )
            .get(journal.operationId)
        : database
            .prepare(
              'SELECT kind, target_id, mode, state, NULL AS volume_id, NULL AS volume_uuid FROM removal_operations WHERE operation_id = ?'
            )
            .get(journal.operationId)
    ) as
      | {
          kind: string;
          target_id: number;
          mode: string;
          state: string;
          volume_id: number | null;
          volume_uuid: string | null;
        }
      | undefined;

    if (!opRow) {
      if (journal.version === 3 || journal.operationKind === 'work') {
        return false;
      }
    } else {
      const expectedKind = journal.operationKind === 'work' ? 'work' : 'post';
      if (
        opRow.mode !== 'permanent'
        || opRow.kind !== expectedKind
        || opRow.target_id !== journal.postId
        || opRow.state === 'previewed'
        || opRow.state === 'cancelled'
      ) {
        return false;
      }
      if (opRow.volume_id != null && opRow.volume_id !== volume.id) {
        return false;
      }
      if (opRow.volume_uuid != null && opRow.volume_uuid !== volume.volume_uuid) {
        return false;
      }
      if (opRow.volume_uuid != null && journal.volumeUuid && opRow.volume_uuid !== journal.volumeUuid) {
        return false;
      }
    }
  } else if (journal.version === 3 || journal.operationKind === 'work') {
    return false;
  }

  if (journal.operationKind !== 'work' && journal.version !== 3 && tableExists(database, 'posts') && tableExists(database, 'folders')) {
    const postRow = database
      .prepare('SELECT f.volume_id FROM posts p JOIN folders f ON f.id = p.folder_id WHERE p.id = ?')
      .get(journal.postId) as { volume_id: number } | undefined;
    if (postRow && postRow.volume_id !== volume.id) {
      return false;
    }
  }
  return true;
}

function verifyPendingDeletionQuarantineForRebind(
  database: DatabaseSync,
  volume: StorageVolumeRecord,
  newRootPath: string,
  newQ: Extract<DeleteQuarantineInspectionResult, { state: 'entries_present' }>,
  missingSamples: ReadonlyArray<{ relative_path: string; file_size: number }>
): RebindQuarantineVerification {
  let verifiedJournalCount = 0;
  let invalidJournalCount =
    newQ.unexpectedJournalEntries.length
    + newQ.unexpectedRootEntries.length
    + newQ.unexpectedFileEntries.length;
  if (newQ.hasQuarantinedFiles && newQ.journalNames.length === 0) {
    invalidJournalCount += 1;
  }

  const journalToctouFiles: RebindQuarantineToctouFile[] = [];
  const verifiedMediaIdentitiesForFingerprint: RebindQuarantineToctouFile[] = [];
  const verifiedEntryCountByOperationId = new Map<string, number>();
  const verifiedQuarantinedByOriginalKey = new Map<
    string,
    { identity: QuarantineFileIdentity; quarantineRelativePath: string }
  >();

  for (const journalName of newQ.journalNames) {
    const journalRel = normalizePath(path.join(PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME, 'journals', journalName));
    try {
      const journalFull = assertNoSymlinkSegmentsWithinRootSync(newRootPath, journalRel);
      const jStat = fs.lstatSync(journalFull, { bigint: true });
      if (!jStat.isFile() || jStat.isSymbolicLink() || jStat.size > BigInt(MAX_DELETION_JOURNAL_BYTES)) {
        invalidJournalCount += 1;
        continue;
      }
      const rawJson = fs.readFileSync(journalFull, 'utf8');
      const parsed = parsePendingDeletionJournalForRebind(JSON.parse(rawJson), journalName);
      if (!parsed || !journalMatchesVolumeForRebind(database, parsed, volume)) {
        invalidJournalCount += 1;
        continue;
      }

      let journalEntriesValid = true;
      const expectedGalleryQuarantineKeys = new Set<string>();
      const journalQuarantinedEntries: Array<{
        originalKey: string;
        quarantineRelativePath: string;
        identity: QuarantineFileIdentity;
      }> = [];

      for (const entry of parsed.entries) {
        if (entry.root !== 'gallery' || !entry.wasPresent || !entry.identity) {
          continue;
        }
        const qRel = normalizePath(entry.quarantineRelativePath);
        expectedGalleryQuarantineKeys.add(foldPathKey(qRel));
        try {
          const qFull = assertNoSymlinkSegmentsWithinRootSync(newRootPath, qRel);
          const qStat = fs.lstatSync(qFull, { bigint: true });
          if (!qStat.isFile() || qStat.isSymbolicLink()) {
            journalEntriesValid = false;
            break;
          }
          const actualIdentity = toQuarantineFileIdentity(qStat);
          if (!quarantineFileIdentitiesMatch(actualIdentity, entry.identity)) {
            journalEntriesValid = false;
            break;
          }
          journalQuarantinedEntries.push({
            originalKey: foldPathKey(normalizePath(entry.originalRelativePath)),
            quarantineRelativePath: qRel,
            identity: actualIdentity
          });
        } catch (error) {
          if (normalizeErrnoCode(error) === 'ENOENT') {
            // File may already have been restored to its original path during partial recovery;
            // do not record it as quarantined so any genuinely missing sample remains unexplained.
            continue;
          }
          journalEntriesValid = false;
          break;
        }
      }

      if (
        !journalEntriesValid
        || !verifyOperationQuarantineSubtreeFiles(newRootPath, parsed.operationId, expectedGalleryQuarantineKeys)
      ) {
        invalidJournalCount += 1;
        continue;
      }

      verifiedJournalCount += 1;
      verifiedEntryCountByOperationId.set(foldOperationIdKey(parsed.operationId), parsed.entries.length);
      journalToctouFiles.push({
        relativePath: journalRel,
        identity: toQuarantineFileIdentity(jStat)
      });
      for (const qe of journalQuarantinedEntries) {
        if (!verifiedQuarantinedByOriginalKey.has(qe.originalKey)) {
          verifiedQuarantinedByOriginalKey.set(qe.originalKey, {
            identity: qe.identity,
            quarantineRelativePath: qe.quarantineRelativePath
          });
        }
      }
    } catch {
      invalidJournalCount += 1;
    }
  }

  // Every 2PC move marker (<operationId>.<index>.moved) MUST belong to a validated same-volume journal.
  for (const markerName of newQ.moveMarkerNames) {
    const match = /^([0-9a-f-]{36})\.(\d+)\.moved$/i.exec(markerName);
    if (!match) {
      invalidJournalCount += 1;
      continue;
    }
    const opKey = foldOperationIdKey(match[1]!);
    const entryIndex = Number(match[2]);
    const entryCount = verifiedEntryCountByOperationId.get(opKey);
    if (entryCount === undefined || !Number.isSafeInteger(entryIndex) || entryIndex < 0 || entryIndex >= entryCount) {
      invalidJournalCount += 1;
    }
  }

  // Every non-empty operation directory under files/<opId>/ MUST belong to a validated same-volume journal (P2-10).
  for (const opDirName of newQ.quarantineFileOperationDirs) {
    if (!verifiedEntryCountByOperationId.has(foldOperationIdKey(opDirName))) {
      invalidJournalCount += 1;
    }
  }

  let quarantineMatchedMissingCount = 0;
  let unexplainedMissingCount = 0;
  const matchedQuarantineRelPaths = new Set<string>();
  for (const sample of missingSamples) {
    const key = foldPathKey(normalizePath(sample.relative_path));
    const matched = verifiedQuarantinedByOriginalKey.get(key);
    if (matched && String(sample.file_size) === matched.identity.size) {
      quarantineMatchedMissingCount += 1;
      if (!matchedQuarantineRelPaths.has(matched.quarantineRelativePath)) {
        matchedQuarantineRelPaths.add(matched.quarantineRelativePath);
        verifiedMediaIdentitiesForFingerprint.push({
          relativePath: matched.quarantineRelativePath,
          identity: matched.identity
        });
      }
    } else {
      unexplainedMissingCount += 1;
    }
  }

  const allJournalsValidForVolume =
    invalidJournalCount === 0
    && newQ.unexpectedJournalEntries.length === 0
    && newQ.unexpectedRootEntries.length === 0
    && newQ.unexpectedFileEntries.length === 0
    && !(newQ.hasQuarantinedFiles && verifiedJournalCount === 0);
  const allMissingExplainedByVerifiedQuarantine =
    allJournalsValidForVolume
    && verifiedJournalCount > 0
    && missingSamples.length > 0
    && unexplainedMissingCount === 0
    && quarantineMatchedMissingCount === missingSamples.length;

  journalToctouFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  verifiedMediaIdentitiesForFingerprint.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        journalNames: newQ.journalNames,
        moveMarkerNames: newQ.moveMarkerNames,
        unexpectedJournalEntries: newQ.unexpectedJournalEntries,
        unexpectedRootEntries: newQ.unexpectedRootEntries,
        unexpectedFileEntries: newQ.unexpectedFileEntries,
        quarantineFileOperationDirs: newQ.quarantineFileOperationDirs,
        fileTopDirs: newQ.fileTopDirs,
        hasQuarantinedFiles: newQ.hasQuarantinedFiles,
        journalToctouFiles,
        verifiedMediaIdentitiesForFingerprint
      })
    )
    .digest('hex');

  return {
    allJournalsValidForVolume,
    allMissingExplainedByVerifiedQuarantine,
    verifiedJournalCount,
    invalidJournalCount,
    quarantineMatchedMissingCount,
    unexplainedMissingCount,
    journalToctouFiles,
    fingerprint
  };
}

function validateExplicitStagingRootForRebind(
  rawPath: string | null | undefined,
  label: string,
  newRootStat: fs.BigIntStats | null,
  blockers: VolumeRebindBlocker[]
): ExplicitStagingRootValidationResult {
  if (rawPath === undefined || rawPath === null || rawPath.trim() === '') {
    return { normalizedPath: null, deviceDev: null };
  }
  const trimmed = rawPath.trim();
  const isWindowsStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed);
  const pathImpl = isWindowsStyle ? path.win32 : path.posix;
  if (!pathImpl.isAbsolute(trimmed)) {
    blockers.push({
      code: 'INVALID_TARGET_ROOT',
      message: `${label}必须为有效的绝对路径。`
    });
    return { normalizedPath: null, deviceDev: null };
  }
  const normalized = normalizeVolumeRootPath(trimmed);
  if (normalized === pathImpl.parse(normalized).root) {
    blockers.push({
      code: 'STORAGE_TOPOLOGY_INVALID',
      message: `${label}不允许直接指向磁盘根目录，请指定具体子目录。`
    });
    return { normalizedPath: null, deviceDev: null };
  }

  let probedStat: fs.BigIntStats | null = null;
  try {
    const st = fs.lstatSync(normalized, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink()) {
      blockers.push({
        code: 'STORAGE_TOPOLOGY_INVALID',
        message: `${label}不是有效的直接目录（不允许符号链接或 NTFS 联接点）。`
      });
      return { normalizedPath: normalized, deviceDev: null };
    }
    fs.accessSync(normalized, fs.constants.R_OK);
    probedStat = st;
  } catch (error) {
    const code = normalizeErrnoCode(error);
    if (code !== 'ENOENT') {
      blockers.push({
        code: 'INVALID_TARGET_ROOT',
        message: `${label}不可访问${code ? `（${code}）` : ''}。`
      });
      return { normalizedPath: normalized, deviceDev: null };
    }
  }

  if (!probedStat) {
    let cursor = pathImpl.dirname(normalized);
    for (;;) {
      try {
        const st = fs.lstatSync(cursor, { bigint: true });
        if (!st.isDirectory() || st.isSymbolicLink()) {
          blockers.push({
            code: 'STORAGE_TOPOLOGY_INVALID',
            message: `${label}的上级目录不是有效的直接目录（不允许符号链接或 NTFS 联接点）。`
          });
          return { normalizedPath: normalized, deviceDev: null };
        }
        probedStat = st;
        break;
      } catch (error) {
        const code = normalizeErrnoCode(error);
        if (code !== 'ENOENT') {
          blockers.push({
            code: 'INVALID_TARGET_ROOT',
            message: `${label}的上级目录不可访问${code ? `（${code}）` : ''}。`
          });
          return { normalizedPath: normalized, deviceDev: null };
        }
      }
      const parent = pathImpl.dirname(cursor);
      if (!parent || parent === cursor) {
        break;
      }
      cursor = parent;
    }
  }

  if (!probedStat) {
    blockers.push({
      code: 'INVALID_TARGET_ROOT',
      message: `${label}所在的磁盘或上级目录不存在。`
    });
    return { normalizedPath: normalized, deviceDev: null };
  }

  if (newRootStat && probedStat.dev !== newRootStat.dev) {
    blockers.push({
      code: 'STORAGE_TOPOLOGY_INVALID',
      message: `${label}必须与目标图库存储卷位于同一块物理存储盘/文件系统，否则无法支持原子级同盘移动入库。`
    });
    return { normalizedPath: normalized, deviceDev: String(probedStat.dev) };
  }

  return { normalizedPath: normalized, deviceDev: String(probedStat.dev) };
}

interface RebindToctouCapture {
  rootDev: string | null;
  rootIno: string | null;
  volumeUpdatedAt: string;
  volumeRootPath: string;
  volumeCanonicalRootKey: string;
  volumeIsEnabled: number;
  usedPendingDeletionRecovery: boolean;
  quarantineJournalNames: string[];
  quarantineMoveMarkerNames: string[];
  quarantineFileTopDirs: QuarantineTopDirIdentity[];
  quarantineJournalToctouFiles: RebindQuarantineToctouFile[];
  explicitWaitingRootPath: string | null;
  explicitWaitingRootDev: string | null;
  explicitProcessingRootPath: string | null;
  explicitProcessingRootDev: string | null;
}

function collectActiveDbBlockersForVolume(
  database: DatabaseSync,
  volumeId: number
): VolumeRebindBlocker[] {
  const blockers: VolumeRebindBlocker[] = [];

  if (tableExists(database, 'removal_operations')) {
    const hasVolumeCol = tableHasColumn(database, 'removal_operations', 'volume_id');
    const pendingRemovals = Number(
      (
        (hasVolumeCol
          ? database
              .prepare(
                `SELECT COUNT(*) AS cnt FROM removal_operations
                 WHERE state NOT IN ('completed', 'failed', 'cancelled', 'previewed')
                   AND COALESCE(volume_id, ?) = ?`
              )
              .get(PRIMARY_VOLUME_ID, volumeId)
          : volumeId === PRIMARY_VOLUME_ID
            ? database
                .prepare("SELECT COUNT(*) AS cnt FROM removal_operations WHERE state NOT IN ('completed', 'failed', 'cancelled', 'previewed')")
                .get()
            : { cnt: 0 }) as { cnt: number } | undefined
      )?.cnt ?? 0
    );
    if (pendingRemovals > 0) {
      blockers.push({
        code: 'PENDING_REMOVAL_OPERATIONS',
        message: `该存储卷存在 ${pendingRemovals} 项未完成的永久删除恢复任务，请先完成恢复再重绑路径。`,
        count: pendingRemovals
      });
    }
  }

  if (tableExists(database, 'local_ingest_jobs')) {
    const hasVolCol = tableHasColumn(database, 'local_ingest_jobs', 'target_volume_id');
    const activeJobs = Number(
      (
        (hasVolCol
          ? database
              .prepare(
                `SELECT COUNT(*) AS cnt FROM local_ingest_jobs
                 WHERE status IN ('queued', 'running', 'awaiting_review', 'reconciling')
                   AND COALESCE(target_volume_id, ?) = ?`
              )
              .get(PRIMARY_VOLUME_ID, volumeId)
          : volumeId === PRIMARY_VOLUME_ID
            ? database
                .prepare("SELECT COUNT(*) AS cnt FROM local_ingest_jobs WHERE status IN ('queued', 'running', 'awaiting_review', 'reconciling')")
                .get()
            : { cnt: 0 }) as { cnt: number } | undefined
      )?.cnt ?? 0
    );
    if (activeJobs > 0) {
      blockers.push({
        code: 'ACTIVE_LOCAL_INGEST_JOBS',
        message: `该存储卷有 ${activeJobs} 项运行中的入库任务，请等待其结束后再重绑。`,
        count: activeJobs
      });
    }
  }

  if (tableExists(database, 'local_admission_web_batches')) {
    const hasVolCol = tableHasColumn(database, 'local_admission_web_batches', 'target_volume_id');
    const runningBatches = Number(
      (
        (hasVolCol
          ? database
              .prepare(
                `SELECT COUNT(*) AS cnt FROM local_admission_web_batches
                 WHERE state IN ('queued', 'running') AND COALESCE(target_volume_id, ?) = ?`
              )
              .get(PRIMARY_VOLUME_ID, volumeId)
          : volumeId === PRIMARY_VOLUME_ID
            ? database
                .prepare("SELECT COUNT(*) AS cnt FROM local_admission_web_batches WHERE state IN ('queued', 'running')")
                .get()
            : { cnt: 0 }) as { cnt: number } | undefined
      )?.cnt ?? 0
    );
    let inFlightAdmissionPlans = 0;
    if (
      tableExists(database, 'archive_local_admission_plans') &&
      tableExists(database, 'archive_local_admission_items')
    ) {
      const hasPlanVolCol = tableHasColumn(database, 'archive_local_admission_plans', 'target_volume_id');
      inFlightAdmissionPlans = Number(
        (
          (hasPlanVolCol
            ? database
                .prepare(
                  `SELECT COUNT(*) AS cnt FROM archive_local_admission_plans p
                   WHERE COALESCE(p.target_volume_id, ?) = ?
                     AND EXISTS (
                       SELECT 1 FROM archive_local_admission_items a
                       WHERE a.plan_id = p.plan_id AND a.state IN ('move_intent', 'files_verified', 'indexed')
                     )`
                )
                .get(PRIMARY_VOLUME_ID, volumeId)
            : volumeId === PRIMARY_VOLUME_ID
              ? database
                  .prepare(
                    `SELECT COUNT(*) AS cnt FROM archive_local_admission_plans p
                     WHERE EXISTS (
                       SELECT 1 FROM archive_local_admission_items a
                       WHERE a.plan_id = p.plan_id AND a.state IN ('move_intent', 'files_verified', 'indexed')
                     )`
                  )
                  .get()
              : { cnt: 0 }) as { cnt: number } | undefined
        )?.cnt ?? 0
      );
    }
    const activeAdmissionTotal = runningBatches + inFlightAdmissionPlans;
    if (activeAdmissionTotal > 0) {
      blockers.push({
        code: 'ACTIVE_ADMISSION_RUNNING',
        message: `该存储卷有 ${activeAdmissionTotal} 个执行中的本地入库批次或未收尾计划，请等待执行完成后再重绑。`,
        count: activeAdmissionTotal
      });
    }
  }

  if (tableExists(database, 'local_review_web_sessions')) {
    const activeReviews = Number(
      (
        database
          .prepare("SELECT COUNT(*) AS cnt FROM local_review_web_sessions WHERE status NOT IN ('completed', 'failed')")
          .get() as { cnt: number } | undefined
      )?.cnt ?? 0
    );
    if (activeReviews > 0) {
      blockers.push({
        code: 'ACTIVE_REVIEW_SESSIONS',
        message: `存在 ${activeReviews} 个执行中的本地审核会话，请等待完成后再重绑。`,
        count: activeReviews
      });
    }
  }

  // E04: Block volume rebind while upstream unpack jobs are actively running so waitingRoot/processingRoot
  // cannot be rewritten mid-unpack (checked both in preflight and inside the commit TOCTOU transaction).
  if (tableExists(database, 'upstream_unpack_jobs')) {
    const hasCreatorFolders =
      tableExists(database, 'archive_catalog_local_creator_folders') &&
      tableHasColumn(database, 'archive_catalog_local_creator_folders', 'volume_id');
    const activeUnpacks = Number(
      (
        (volumeId === PRIMARY_VOLUME_ID
          ? database
              .prepare("SELECT COUNT(*) AS cnt FROM upstream_unpack_jobs WHERE status IN ('queued', 'unpacking')")
              .get()
          : hasCreatorFolders
            ? database
                .prepare(
                  `SELECT COUNT(*) AS cnt FROM upstream_unpack_jobs j
                   WHERE j.status IN ('queued', 'unpacking')
                     AND EXISTS (
                       SELECT 1 FROM archive_catalog_local_creator_folders lf
                       WHERE lf.creator_id = j.creator_id AND lf.is_active = 1 AND lf.volume_id = ?
                     )`
                )
                .get(volumeId)
            : { cnt: 0 }) as { cnt: number } | undefined
      )?.cnt ?? 0
    );
    let activeStagingUnpacks = 0;
    if (activeUnpacks === 0 && tableExists(database, 'upstream_staging_tasks')) {
      activeStagingUnpacks = Number(
        (
          (volumeId === PRIMARY_VOLUME_ID
            ? database
                .prepare("SELECT COUNT(*) AS cnt FROM upstream_staging_tasks WHERE status = 'unpacking'")
                .get()
            : hasCreatorFolders
              ? database
                  .prepare(
                    `SELECT COUNT(*) AS cnt FROM upstream_staging_tasks t
                     WHERE t.status = 'unpacking'
                       AND EXISTS (
                         SELECT 1 FROM archive_catalog_local_creator_folders lf
                         WHERE lf.creator_id = t.creator_id AND lf.is_active = 1 AND lf.volume_id = ?
                       )`
                  )
                  .get(volumeId)
              : { cnt: 0 }) as { cnt: number } | undefined
        )?.cnt ?? 0
      );
    }
    const activeUnpackTotal = activeUnpacks + activeStagingUnpacks;
    if (activeUnpackTotal > 0) {
      blockers.push({
        code: 'ACTIVE_UPSTREAM_UNPACK_JOBS',
        message: `该存储卷存在 ${activeUnpackTotal} 项进行中的上游安全解包任务，请等待解包完成后再重绑路径。`,
        count: activeUnpackTotal
      });
    }
  }

  return blockers;
}

function sampleActiveImagesForVolume(
  database: DatabaseSync,
  volumeId: number,
  indexedImages: number,
  limit: number
): Array<{ relative_path: string; file_size: number; mtime_ms: number; extension: string }> {
  if (indexedImages <= 0 || limit <= 0) {
    return [];
  }
  if (indexedImages <= limit) {
    return database
      .prepare(
        `SELECT i.relative_path, i.file_size, i.mtime_ms, i.extension
         FROM folders f
         JOIN images i ON i.folder_id = f.id
         WHERE f.volume_id = ? AND i.is_deleted = 0 AND i.is_trashed = 0
         ORDER BY i.folder_id ASC, i.id ASC
         LIMIT ?`
      )
      .all(volumeId, limit) as Array<{
      relative_path: string;
      file_size: number;
      mtime_ms: number;
      extension: string;
    }>;
  }

  // Indexed folder-strided sampling (C6-08): uses idx_images_folder_visible_sort directly
  // in O(limit * log N) instead of a full-volume ROW_NUMBER() window sort across 603k+ rows.
  const activeFolderIds = (
    database
      .prepare(
        `SELECT f.id
         FROM folders f
         WHERE f.volume_id = ?
           AND EXISTS (
             SELECT 1 FROM images i
             WHERE i.folder_id = f.id AND i.is_deleted = 0 AND i.is_trashed = 0
           )
         ORDER BY f.id ASC`
      )
      .all(volumeId) as Array<{ id: number }>
  ).map((row) => row.id);

  if (activeFolderIds.length === 0) {
    return [];
  }

  const sampled: Array<{ relative_path: string; file_size: number; mtime_ms: number; extension: string }> = [];
  const fetchFolderImages = database.prepare(
    `SELECT relative_path, file_size, mtime_ms, extension
     FROM images
     WHERE folder_id = ? AND is_deleted = 0 AND is_trashed = 0
     ORDER BY sort_timestamp DESC
     LIMIT ?`
  );

  if (activeFolderIds.length >= limit) {
    for (let k = 0; k < limit; k += 1) {
      const folderIndex = Math.floor((k * activeFolderIds.length) / limit);
      const folderId = activeFolderIds[folderIndex]!;
      const rows = fetchFolderImages.all(folderId, 1) as Array<{
        relative_path: string;
        file_size: number;
        mtime_ms: number;
        extension: string;
      }>;
      if (rows[0]) {
        sampled.push(rows[0]);
      }
    }
  } else {
    const perFolder = Math.max(1, Math.ceil(limit / activeFolderIds.length));
    for (const folderId of activeFolderIds) {
      const remaining = limit - sampled.length;
      if (remaining <= 0) break;
      const rows = fetchFolderImages.all(folderId, Math.min(perFolder, remaining)) as Array<{
        relative_path: string;
        file_size: number;
        mtime_ms: number;
        extension: string;
      }>;
      for (const row of rows) {
        sampled.push(row);
        if (sampled.length >= limit) break;
      }
    }
  }
  return sampled;
}

/**
 * O(1) inside-BEGIN-IMMEDIATE TOCTOU verification (C6-08):
 * Performs zero full-table images scans and zero 200-file media sampling while holding the SQLite
 * write lock, verifying only live volume row state, active DB operation blockers, O(1) root stat
 * dev/ino identity, O(1) anchor file identity, and three-state quarantine readiness.
 */
function verifySingleRebindToctouInsideTransaction(
  database: DatabaseSync,
  preview: VolumeRebindPreflightResult,
  captured: RebindToctouCapture,
  options?: { allowPendingDeletionRecovery?: boolean }
): StorageVolumeRecord {
  const volume = volumeRegistryService.getRecordById(database, preview.volumeId);
  if (!volume) {
    throw new VolumeRebindError('VOLUME_NOT_FOUND', `存储卷 #${preview.volumeId} 不存在。`);
  }
  if (
    volume.volume_uuid !== preview.volumeUuid
    || volume.root_path !== captured.volumeRootPath
    || volume.canonical_root_key !== captured.volumeCanonicalRootKey
    || volume.is_enabled !== captured.volumeIsEnabled
    || volume.updated_at !== captured.volumeUpdatedAt
  ) {
    throw new VolumeRebindError(
      'PLAN_DIGEST_MISMATCH',
      '存储卷配置在提交前已发生变化，请重新执行预检后再确认重绑。'
    );
  }

  const allowPendingRecovery =
    captured.usedPendingDeletionRecovery
    && options?.allowPendingDeletionRecovery === true
    && preview.proofLevel === 'A_ANCHOR_EXACT';
  const liveBlockers = collectActiveDbBlockersForVolume(database, volume.id).filter(
    (b) => !(allowPendingRecovery && b.code === 'PENDING_REMOVAL_OPERATIONS')
  );
  if (liveBlockers.length > 0) {
    throw new VolumeRebindError(
      'REBIND_BLOCKED',
      `存储卷重绑被安全预检拦截：${liveBlockers.map((b) => b.message).join('；')}`,
      { blockers: liveBlockers }
    );
  }

  let liveStat: fs.BigIntStats;
  try {
    liveStat = fs.lstatSync(preview.newRootPath, { bigint: true });
    if (!liveStat.isDirectory() || liveStat.isSymbolicLink()) {
      throw new Error('NOT_DIRECT_DIRECTORY');
    }
    fs.accessSync(preview.newRootPath, fs.constants.R_OK);
  } catch {
    throw new VolumeRebindError(
      'PLAN_DIGEST_MISMATCH',
      '目标存储卷目录在提交前不可访问或类型变化，请重新执行预检。'
    );
  }

  if (String(liveStat.dev) !== captured.rootDev || String(liveStat.ino) !== captured.rootIno) {
    throw new VolumeRebindError(
      'PLAN_DIGEST_MISMATCH',
      '目标存储卷设备/目录身份在提交前发生变化，请重新执行预检后再确认重绑。'
    );
  }

  if (preview.proofLevel === 'A_ANCHOR_EXACT') {
    const expectedLibraryId = readPersistedLibraryId(database);
    const idFile = readLibraryIdentityFile(preview.newRootPath);
    const anchorValid =
      idFile.present
      && idFile.valid
      && (!expectedLibraryId || idFile.payload.libraryId === expectedLibraryId)
      && (
        (idFile.payload.version === 2 && idFile.payload.volumeUuid === volume.volume_uuid)
        || (idFile.payload.version === 1 && volume.is_primary === 1)
      );
    if (!anchorValid) {
      throw new VolumeRebindError(
        'PLAN_DIGEST_MISMATCH',
        '目标存储卷身份锚点在提交前发生漂移，请重新执行预检。'
      );
    }
  }

  for (const [label, stagingPath, expectedDev] of [
    ['分卷等待入库目录', captured.explicitWaitingRootPath, captured.explicitWaitingRootDev],
    ['分卷处理暂存目录', captured.explicitProcessingRootPath, captured.explicitProcessingRootDev]
  ] as const) {
    if (!stagingPath) continue;
    const stagingBlockers: VolumeRebindBlocker[] = [];
    const liveStaging = validateExplicitStagingRootForRebind(stagingPath, label, liveStat, stagingBlockers);
    if (stagingBlockers.length > 0) {
      throw new VolumeRebindError(
        'REBIND_BLOCKED',
        `存储卷重绑被安全预检拦截：${stagingBlockers.map((b) => b.message).join('；')}`,
        { blockers: stagingBlockers }
      );
    }
    if (expectedDev && liveStaging.deviceDev !== expectedDev) {
      throw new VolumeRebindError(
        'PLAN_DIGEST_MISMATCH',
        `${label}的设备身份在提交前发生变化，请重新执行预检后再确认重绑。`
      );
    }
  }

  if (allowPendingRecovery) {
    if (volume.is_enabled !== 1 || volume.is_writable !== 1 || volume.access_mode !== 'read_write') {
      throw new VolumeRebindError(
        'REBIND_BLOCKED',
        '当前存储卷未处于启用且可写状态，无法在重绑后自动执行挂起的删除恢复。'
      );
    }
    let oldStillOffline = false;
    try {
      fs.lstatSync(preview.oldRootPath);
    } catch (error) {
      const code = normalizeErrnoCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        oldStillOffline = true;
      }
    }
    if (!oldStillOffline) {
      throw new VolumeRebindError(
        'PLAN_DIGEST_MISMATCH',
        '原存储卷路径已重新上线，请直接在原路径完成挂起删除恢复后再重绑。'
      );
    }
  }

  for (const [label, targetRoot] of [
    ['目标', preview.newRootPath],
    ['原', preview.oldRootPath]
  ] as const) {
    // C6-08 / P1-3: Keep BEGIN IMMEDIATE quarantine TOCTOU strictly O(#journals) with ZERO
    // .jpg media lstatSync calls:
    // - Pending-deletion recovery target uses shallowFilesOnly (journals/ + direct files/<opId>
    //   dir dev/ino + journal .json 4-tuple verification only).
    // - All other paths use stopOnFirstEntry (short-circuits on the very first real file).
    const isRecoveryTarget = allowPendingRecovery && label === '目标';
    const qState = inspectDeleteQuarantine(
      targetRoot,
      isRecoveryTarget ? { shallowFilesOnly: true } : { stopOnFirstEntry: true }
    );
    if (qState.state === 'entries_present' && !isRecoveryTarget) {
      throw new VolumeRebindError(
        'REBIND_BLOCKED',
        `${label}存储卷隔离区存在未清理的删除恢复日志，请先完成恢复再重绑。`,
        { blockers: [{ code: 'DELETE_QUARANTINE_JOURNALS_PRESENT', message: `${label}存储卷隔离区存在未清理的删除恢复日志。` }] }
      );
    }
    if (qState.state === 'read_error') {
      throw new VolumeRebindError(
        'REBIND_BLOCKED',
        `${label}存储卷删除隔离区无法读取${qState.code ? `（${qState.code}）` : ''}，无法确认不存在未恢复日志，拒绝重绑。`,
        { blockers: [{ code: 'DELETE_QUARANTINE_UNREADABLE', message: `${label}存储卷删除隔离区无法读取。` }] }
      );
    }
    if (isRecoveryTarget) {
      const liveNames = qState.state === 'entries_present' ? qState.journalNames : [];
      const liveMarkers = qState.state === 'entries_present' ? qState.moveMarkerNames : [];
      const liveUnexpected =
        qState.state === 'entries_present'
          ? [...qState.unexpectedJournalEntries, ...qState.unexpectedRootEntries, ...qState.unexpectedFileEntries]
          : [];
      const liveFileTopDirs =
        qState.state === 'entries_present'
          ? qState.fileTopDirs
          : (qState.state === 'clean' ? (qState.fileTopDirs ?? []) : []);
      if (
        liveUnexpected.length > 0
        || liveNames.length !== captured.quarantineJournalNames.length
        || liveNames.some((name, idx) => name !== captured.quarantineJournalNames[idx])
        || liveMarkers.length !== captured.quarantineMoveMarkerNames.length
        || liveMarkers.some((name, idx) => name !== captured.quarantineMoveMarkerNames[idx])
        || liveFileTopDirs.length !== captured.quarantineFileTopDirs.length
        || liveFileTopDirs.some((dir, idx) => {
          const expected = captured.quarantineFileTopDirs[idx];
          return !expected || dir.name !== expected.name || dir.device !== expected.device || dir.inode !== expected.inode;
        })
      ) {
        throw new VolumeRebindError(
          'PLAN_DIGEST_MISMATCH',
          '目标存储卷删除隔离区日志在提交前发生变化，请重新执行预检。'
        );
      }
      // Verify O(#journals) journal JSON 4-tuples only (ZERO quarantined .jpg media lstat inside tx).
      for (const expectedJournal of captured.quarantineJournalToctouFiles) {
        try {
          const full = assertNoSymlinkSegmentsWithinRootSync(preview.newRootPath, expectedJournal.relativePath);
          const st = fs.lstatSync(full, { bigint: true });
          if (
            !st.isFile()
            || st.isSymbolicLink()
            || !quarantineFileIdentitiesMatch(toQuarantineFileIdentity(st), expectedJournal.identity)
          ) {
            throw new Error('QUARANTINE_JOURNAL_DRIFT');
          }
        } catch {
          throw new VolumeRebindError(
            'PLAN_DIGEST_MISMATCH',
            '目标存储卷删除隔离区日志文件在提交前发生变化，请重新执行预检。'
          );
        }
      }
    }
  }

  return volume;
}

function readGlobalIngestAndWaitingRoots(database: DatabaseSync): {
  globalInboxRoot?: string | null;
  globalProcessingRoot?: string | null;
  globalWaitingRoot?: string | null;
  downloadTaskRoots: string[];
} {
  let globalInboxRoot: string | null = null;
  let globalProcessingRoot: string | null = null;
  let globalWaitingRoot: string | null = null;
  const downloadTaskRoots: string[] = [];

  if (tableExists(database, 'app_settings')) {
    const ingestRow = database
      .prepare("SELECT value FROM app_settings WHERE key = 'local_ingest.settings'")
      .get() as { value: string } | undefined;
    if (ingestRow?.value) {
      try {
        const parsed = JSON.parse(ingestRow.value) as {
          inboxRoot?: unknown;
          processingRoot?: unknown;
        };
        if (typeof parsed.inboxRoot === 'string' && parsed.inboxRoot.trim()) {
          globalInboxRoot = parsed.inboxRoot.trim();
        }
        if (typeof parsed.processingRoot === 'string' && parsed.processingRoot.trim()) {
          globalProcessingRoot = parsed.processingRoot.trim();
        }
      } catch {
        // Ignore malformed optional setting.
      }
    }
    const waitingRow = database
      .prepare("SELECT value FROM app_settings WHERE key = 'local-admission.waiting-root.v1'")
      .get() as { value: string } | undefined;
    if (waitingRow?.value && waitingRow.value.trim()) {
      globalWaitingRoot = waitingRow.value.trim();
    }
  }

  if (tableExists(database, 'archive_catalog_download_tasks')) {
    const seenInboxKeys = new Set<string>();
    if (globalInboxRoot) {
      seenInboxKeys.add(computeCanonicalRootKey(globalInboxRoot));
    }
    const rows = database
      .prepare("SELECT DISTINCT target_root FROM archive_catalog_download_tasks WHERE target_root IS NOT NULL AND TRIM(target_root) <> ''")
      .all() as Array<{ target_root: string }>;
    for (const row of rows) {
      const trimmed = row.target_root.trim();
      if (!trimmed) {
        continue;
      }
      const key = computeCanonicalRootKey(trimmed);
      if (seenInboxKeys.has(key)) {
        continue;
      }
      seenInboxKeys.add(key);
      downloadTaskRoots.push(trimmed);
    }
  }

  return { globalInboxRoot, globalProcessingRoot, globalWaitingRoot, downloadTaskRoots };
}

export function buildSimulatedTopologyV2(
  database: DatabaseSync,
  overrides: ReadonlyMap<number, Partial<StorageTopologyVolumeInput>>,
  extraVolume?: StorageTopologyVolumeInput,
  globalRootOverrides?: {
    globalInboxRoot?: string | null;
    globalProcessingRoot?: string | null;
    globalWaitingRoot?: string | null;
  }
): ReturnType<typeof validateStorageTopologyV2> {
  const records = volumeRegistryService.listRecords(database);
  const volumes: StorageTopologyVolumeInput[] = records.map((record) => {
    const base: StorageTopologyVolumeInput = {
      volumeId: record.id,
      slug: record.slug,
      label: record.display_name,
      rootPath: resolveEffectiveVolumeRoot(record),
      isEnabled: record.is_enabled === 1,
      waitingRootPath: record.waiting_root_path,
      processingRootPath: record.processing_root_path
    };
    const override = overrides.get(record.id);
    return override ? { ...base, ...override } : base;
  });
  if (extraVolume) {
    volumes.push(extraVolume);
  }
  const extraRoots = readGlobalIngestAndWaitingRoots(database);
  return validateStorageTopologyV2({
    volumes,
    dataRoot: appConfig.dataRoot,
    dbDir: appConfig.dbDir,
    dbPath: appConfig.databasePath,
    thumbnailsDir: appConfig.thumbnailsDir,
    previewsDir: appConfig.previewsDir,
    privateDir: path.join(appConfig.dataRoot, 'private'),
    catalogDir: path.join(appConfig.dataRoot, 'catalog'),
    scanErrorReportDir: appConfig.scanErrorReportDir,
    backupRoot: appConfig.backupRoot,
    globalInboxRoot: globalRootOverrides?.globalInboxRoot !== undefined ? globalRootOverrides.globalInboxRoot : extraRoots.globalInboxRoot,
    globalProcessingRoot: globalRootOverrides?.globalProcessingRoot !== undefined ? globalRootOverrides.globalProcessingRoot : extraRoots.globalProcessingRoot,
    globalWaitingRoot: globalRootOverrides?.globalWaitingRoot !== undefined ? globalRootOverrides.globalWaitingRoot : extraRoots.globalWaitingRoot,
    downloadTaskRoots: extraRoots.downloadTaskRoots
  });
}

function captureAnchorFoldersForVolume(
  database: DatabaseSync,
  volumeId: number,
  volumeRoot: string
): LibraryIdentityAnchor[] {
  if (!tableExists(database, 'folders')) {
    return [];
  }
  const hasVolumeCol = tableHasColumn(database, 'folders', 'volume_id');
  const folderRows = (
    hasVolumeCol
      ? database
          .prepare(
            `SELECT id, folder_path FROM folders
             WHERE role = 'normal' AND volume_id = ?
             ORDER BY folder_path ASC
             LIMIT 16`
          )
          .all(volumeId)
      : volumeId === PRIMARY_VOLUME_ID
        ? database
            .prepare("SELECT id, folder_path FROM folders WHERE role = 'normal' ORDER BY folder_path ASC LIMIT 16")
            .all()
        : []
  ) as Array<{ id: number; folder_path: string }>;

  const anchors: LibraryIdentityAnchor[] = [];
  for (const row of folderRows) {
    const topName = normalizePath(row.folder_path).split('/')[0];
    if (!topName) continue;
    try {
      const fullPath = safeJoin(volumeRoot, topName);
      const stat = fs.lstatSync(fullPath, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      anchors.push({
        folderPath: topName,
        dev: String(stat.dev),
        ino: String(stat.ino)
      });
    } catch {
      // Skip unreadable anchor sample
    }
    if (anchors.length >= 8) break;
  }
  return anchors;
}

function buildFreshVolumeIdentityMeta(
  database: DatabaseSync,
  volume: StorageVolumeRecord,
  newRootPath: string
): StorageVolumeIdentityMeta {
  const prev = parseIdentityMeta(volume.identity_meta_json);
  const stat = fs.lstatSync(newRootPath, { bigint: true });
  const idFile = readLibraryIdentityFile(newRootPath);
  const anchorVersion: 1 | 2 | undefined =
    idFile.present && idFile.valid
      ? idFile.payload.version
      : prev?.anchorVersion;

  return {
    ...(anchorVersion ? { anchorVersion } : {}),
    volumeHint: {
      dev: String(stat.dev),
      ino: String(stat.ino)
    },
    anchorFolders: captureAnchorFoldersForVolume(database, volume.id, newRootPath)
  };
}

function resolveNextStagingRootsForRebind(
  volume: StorageVolumeRecord,
  oldRootPath: string,
  newRootPath: string,
  explicit?: { waitingRootPath?: string | null; processingRootPath?: string | null }
): { nextWaitingRootPath: string | null; nextProcessingRootPath: string | null } {
  const nextWaitingRootPath =
    explicit?.waitingRootPath !== undefined
      ? (explicit.waitingRootPath && explicit.waitingRootPath.trim() ? normalizeVolumeRootPath(explicit.waitingRootPath) : null)
      : remapStagingPathForVolumeRebind(volume.waiting_root_path, oldRootPath, newRootPath);
  const nextProcessingRootPath =
    explicit?.processingRootPath !== undefined
      ? (explicit.processingRootPath && explicit.processingRootPath.trim() ? normalizeVolumeRootPath(explicit.processingRootPath) : null)
      : remapStagingPathForVolumeRebind(volume.processing_root_path, oldRootPath, newRootPath);
  return { nextWaitingRootPath, nextProcessingRootPath };
}

interface PrimaryGlobalStagingPlan {
  globalInboxRoot: string | null;
  globalWaitingRoot: string | null;
  waitingAction: 'upsert' | 'delete' | 'keep';
  globalProcessingRoot: string | null;
  processingAction: 'create' | 'update' | 'keep';
  nextIngestSettingsJson: string | null;
}

function isSyntacticallyValidExplicitStagingRoot(rawPath: string | null | undefined): boolean {
  if (rawPath === undefined || rawPath === null || rawPath.trim() === '') {
    return true;
  }
  const trimmed = rawPath.trim();
  const isWindowsStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed);
  const pathImpl = isWindowsStyle ? path.win32 : path.posix;
  if (!pathImpl.isAbsolute(trimmed)) {
    return false;
  }
  const normalized = normalizeVolumeRootPath(trimmed);
  return normalized !== pathImpl.parse(normalized).root;
}

/**
 * Computes the exact primary-volume global app_settings mutations atomically shared across
 * preflight topology validation, planDigest hashing (P1-1), and BEGIN IMMEDIATE commit (P1-2 / P2-9).
 * - Never deletes `local_ingest.settings.processingRoot` (required by localIngestSettingsSchema).
 * - Creates a valid `local_ingest.settings` row on first-time explicit primary `processingRootPath` rebind.
 */
function computePrimaryGlobalStagingPlanForRebind(
  database: DatabaseSync,
  oldRootPath: string,
  newCanonicalRoot: string,
  options: {
    explicitWaitingRootProvided: boolean;
    nextWaitingRootPath: string | null;
    explicitProcessingRootProvided: boolean;
    nextProcessingRootPath: string | null;
  }
): PrimaryGlobalStagingPlan {
  const hasSettingsTable = tableExists(database, 'app_settings');
  const rawWaitingRow = hasSettingsTable
    ? (database
        .prepare("SELECT value FROM app_settings WHERE key = 'local-admission.waiting-root.v1'")
        .get() as { value: string } | undefined)
    : undefined;
  const rawIngestRow = hasSettingsTable
    ? (database
        .prepare("SELECT value FROM app_settings WHERE key = 'local_ingest.settings'")
        .get() as { value: string } | undefined)
    : undefined;

  let globalWaitingRoot: string | null = null;
  let waitingAction: 'upsert' | 'delete' | 'keep' = 'keep';
  if (options.explicitWaitingRootProvided) {
    if (options.nextWaitingRootPath) {
      globalWaitingRoot = options.nextWaitingRootPath;
      waitingAction = 'upsert';
    } else {
      globalWaitingRoot = null;
      waitingAction = rawWaitingRow ? 'delete' : 'keep';
    }
  } else if (rawWaitingRow?.value && rawWaitingRow.value.trim()) {
    const trimmedWaiting = rawWaitingRow.value.trim();
    const remappedWaiting = remapStagingPathForVolumeRebind(trimmedWaiting, oldRootPath, newCanonicalRoot);
    globalWaitingRoot = remappedWaiting ?? trimmedWaiting;
    waitingAction = remappedWaiting && remappedWaiting !== trimmedWaiting ? 'upsert' : 'keep';
  }

  const defaultIngest = defaultLocalIngestSettings(newCanonicalRoot);
  let globalInboxRoot: string | null = null;
  let globalProcessingRoot: string | null = null;
  let processingAction: 'create' | 'update' | 'keep' = 'keep';
  let nextIngestSettingsJson: string | null = null;

  if (rawIngestRow?.value) {
    try {
      const rawParsed = JSON.parse(rawIngestRow.value) as unknown;
      if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
        const parsed = { ...(rawParsed as Record<string, unknown>) };
        let changed = false;
        if (typeof parsed.libraryRoot === 'string' && parsed.libraryRoot.trim() !== newCanonicalRoot) {
          parsed.libraryRoot = newCanonicalRoot;
          changed = true;
        }
        if (typeof parsed.inboxRoot === 'string' && parsed.inboxRoot.trim()) {
          const nextInbox = remapStagingPathForVolumeRebind(parsed.inboxRoot, oldRootPath, newCanonicalRoot);
          globalInboxRoot = nextInbox ?? parsed.inboxRoot.trim();
          if (nextInbox && nextInbox !== parsed.inboxRoot) {
            parsed.inboxRoot = nextInbox;
            changed = true;
          }
        }
        if (options.explicitProcessingRootProvided) {
          if (options.nextProcessingRootPath) {
            globalProcessingRoot = options.nextProcessingRootPath;
            if (parsed.processingRoot !== options.nextProcessingRootPath) {
              parsed.processingRoot = options.nextProcessingRootPath;
              changed = true;
            }
          } else {
            // P1-2: Clearing primary storage_volumes.processing_root_path MUST NEVER delete
            // the schema-required processingRoot key from local_ingest.settings; keep a valid
            // default processing root on the new primary volume while preserving all other custom settings.
            globalProcessingRoot = defaultIngest.processingRoot;
            if (parsed.processingRoot !== globalProcessingRoot) {
              parsed.processingRoot = globalProcessingRoot;
              changed = true;
            }
          }
        } else if (typeof parsed.processingRoot === 'string' && parsed.processingRoot.trim()) {
          const nextProc = remapStagingPathForVolumeRebind(parsed.processingRoot, oldRootPath, newCanonicalRoot);
          globalProcessingRoot = nextProc ?? parsed.processingRoot.trim();
          if (nextProc && nextProc !== parsed.processingRoot) {
            parsed.processingRoot = nextProc;
            changed = true;
          }
        } else {
          globalProcessingRoot = defaultIngest.processingRoot;
          parsed.processingRoot = globalProcessingRoot;
          changed = true;
        }
        if (changed) {
          processingAction = 'update';
          nextIngestSettingsJson = JSON.stringify(parsed);
        }
      }
    } catch {
      // Ignore malformed legacy settings JSON unless explicit processingRootPath is provided.
      if (options.explicitProcessingRootProvided && options.nextProcessingRootPath) {
        const created = {
          ...defaultIngest,
          processingRoot: options.nextProcessingRootPath
        };
        globalInboxRoot = created.inboxRoot;
        globalProcessingRoot = created.processingRoot;
        processingAction = 'create';
        nextIngestSettingsJson = JSON.stringify(created);
      }
    }
  } else if (options.explicitProcessingRootProvided && options.nextProcessingRootPath) {
    // P2-9: When app_settings['local_ingest.settings'] does not exist yet and primary volume
    // rebind explicitly specifies processingRootPath, persist a complete valid row atomically
    // so SafeArchiveUnpacker / LocalIngestSettingsService immediately pick up the new root.
    const created = {
      ...defaultIngest,
      processingRoot: options.nextProcessingRootPath
    };
    globalInboxRoot = created.inboxRoot;
    globalProcessingRoot = created.processingRoot;
    processingAction = 'create';
    nextIngestSettingsJson = JSON.stringify(created);
  }

  return {
    globalInboxRoot,
    globalWaitingRoot,
    waitingAction,
    globalProcessingRoot,
    processingAction,
    nextIngestSettingsJson
  };
}

function preflightSingleVolumeWithMeta(
  database: DatabaseSync,
  input: {
    volumeId: number;
    newRootPath: string;
    waitingRootPath?: string | null;
    processingRootPath?: string | null;
    maxFileChecks?: number;
    allowPendingDeletionRecovery?: boolean;
    topologyOverrides?: ReadonlyMap<number, Partial<StorageTopologyVolumeInput>>;
    globalRootOverrides?: {
      globalInboxRoot?: string | null;
      globalProcessingRoot?: string | null;
      globalWaitingRoot?: string | null;
    };
  }
): { result: VolumeRebindPreflightResult; captured: RebindToctouCapture } {
  const volume = volumeRegistryService.getRecordById(database, input.volumeId);
  if (!volume) {
    throw new VolumeRebindError('VOLUME_NOT_FOUND', `存储卷 #${input.volumeId} 不存在。`);
  }

  const blockers: VolumeRebindBlocker[] = [];
  const warnings: string[] = [];
  const oldRootPath = resolveEffectiveVolumeRoot(volume);
  const rawNewRoot = typeof input.newRootPath === 'string' ? input.newRootPath.trim() : '';

  const isWindowsStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]|^\\\\/.test(rawNewRoot);
  const pathImpl = isWindowsStyle ? path.win32 : path.posix;
  const isAbsoluteTarget = rawNewRoot.length > 0 && pathImpl.isAbsolute(rawNewRoot);
  const newRootPath = isAbsoluteTarget ? normalizeVolumeRootPath(rawNewRoot) : rawNewRoot;

  if (!isDatabasePersistentFile(database) || !storageService.isPersistentDatabaseWritable()) {
    blockers.push({
      code: 'DATABASE_NOT_PERSISTENT_WRITABLE',
      message: '持久 SQLite 数据库当前不可写，无法执行存储卷重绑。'
    });
  }

  if (!isAbsoluteTarget) {
    blockers.push({
      code: 'INVALID_TARGET_ROOT',
      message: '目标存储卷路径必须为绝对路径。'
    });
  }

  if (isAbsoluteTarget && areGalleryRootsEquivalent(oldRootPath, newRootPath)) {
    // Allow same root ONLY if primary has .env GALLERY_ROOT drift reconciliation? No: same root is a no-op rebind.
    blockers.push({
      code: 'SAME_VOLUME_ROOT',
      message: '目标路径与当前存储卷配置路径相同，无需重绑。'
    });
  }

  let newRootStat: fs.BigIntStats | null = null;
  if (isAbsoluteTarget) {
    const parsedRoot = pathImpl.parse(newRootPath).root;
    if (newRootPath === parsedRoot) {
      blockers.push({
        code: 'INVALID_TARGET_ROOT',
        message: '不允许将磁盘根目录直接配置为图库存储卷，请指定子目录。'
      });
    } else {
      try {
        const stat = fs.lstatSync(newRootPath, { bigint: true });
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          blockers.push({
            code: 'INVALID_TARGET_ROOT',
            message: '目标路径不是有效的直接目录（不允许符号链接或 NTFS 联接点）。'
          });
        } else {
          fs.accessSync(newRootPath, fs.constants.R_OK);
          newRootStat = stat;
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
        blockers.push({
          code: 'INVALID_TARGET_ROOT',
          message: `目标存储卷目录不可访问${code ? `（${code}）` : ''}。`
        });
      }
    }
  }

  const explicitWaitingValidation = validateExplicitStagingRootForRebind(
    input.waitingRootPath,
    '分卷等待入库目录',
    newRootStat,
    blockers
  );
  const explicitProcessingValidation = validateExplicitStagingRootForRebind(
    input.processingRootPath,
    '分卷处理暂存目录',
    newRootStat,
    blockers
  );

  const explicitWaitingRootProvided = input.waitingRootPath !== undefined;
  const explicitProcessingRootProvided = input.processingRootPath !== undefined;

  const { nextWaitingRootPath, nextProcessingRootPath } = isAbsoluteTarget
    ? resolveNextStagingRootsForRebind(
        volume,
        oldRootPath,
        newRootPath,
        {
          waitingRootPath:
            explicitWaitingRootProvided ? explicitWaitingValidation.normalizedPath : undefined,
          processingRootPath:
            explicitProcessingRootProvided ? explicitProcessingValidation.normalizedPath : undefined
        }
      )
    : { nextWaitingRootPath: null, nextProcessingRootPath: null };

  const primaryGlobalPlan: PrimaryGlobalStagingPlan | null =
    isAbsoluteTarget && volume.is_primary === 1
      ? computePrimaryGlobalStagingPlanForRebind(database, oldRootPath, newRootPath, {
          explicitWaitingRootProvided,
          nextWaitingRootPath,
          explicitProcessingRootProvided,
          nextProcessingRootPath
        })
      : null;

  // Topology V2 check with simulated override(s) (including R-05 remapped or explicit G06 staging roots)
  if (isAbsoluteTarget && !blockers.some((b) => b.code === 'INVALID_TARGET_ROOT')) {
    const overrides = new Map<number, Partial<StorageTopologyVolumeInput>>(input.topologyOverrides ?? []);
    if (!overrides.has(volume.id)) {
      overrides.set(volume.id, {
        rootPath: newRootPath,
        waitingRootPath: nextWaitingRootPath,
        processingRootPath: nextProcessingRootPath
      });
    }
    let effectiveGlobalOverrides = input.globalRootOverrides;
    if (!effectiveGlobalOverrides && primaryGlobalPlan) {
      effectiveGlobalOverrides = {
        globalInboxRoot: primaryGlobalPlan.globalInboxRoot,
        globalProcessingRoot: primaryGlobalPlan.globalProcessingRoot,
        globalWaitingRoot: primaryGlobalPlan.globalWaitingRoot
      };
    }
    const topo = buildSimulatedTopologyV2(database, overrides, undefined, effectiveGlobalOverrides);
    const relevantIssues = topo.issues.filter(
      (issue) => !issue.volumeIds || issue.volumeIds.length === 0 || issue.volumeIds.includes(volume.id)
    );
    if (relevantIssues.length > 0) {
      blockers.push({
        code: 'STORAGE_TOPOLOGY_INVALID',
        message: `存储拓扑校验未通过：${relevantIssues.map((i) => i.sanitizedMessage).join('；')}`
      });
    }
  }

  // Volume-scoped counts & operation blockers
  const indexedFolders = tableExists(database, 'folders')
    ? Number(
        (
          database
            .prepare("SELECT COUNT(*) AS cnt FROM folders WHERE role = 'normal' AND volume_id = ?")
            .get(volume.id) as { cnt: number } | undefined
        )?.cnt ?? 0
      )
    : 0;
  const indexedImages = tableExists(database, 'images')
    ? Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM images i
               JOIN folders f ON f.id = i.folder_id
               WHERE f.volume_id = ? AND i.is_deleted = 0 AND i.is_trashed = 0`
            )
            .get(volume.id) as { cnt: number } | undefined
        )?.cnt ?? 0
      )
    : 0;
  const affectedLocalCreatorFolders = tableExists(database, 'archive_catalog_local_creator_folders')
    ? Number(
        (
          database
            .prepare('SELECT COUNT(*) AS cnt FROM archive_catalog_local_creator_folders WHERE volume_id = ?')
            .get(volume.id) as { cnt: number } | undefined
        )?.cnt ?? 0
      )
    : 0;
  const affectedLocalWorks = tableExists(database, 'archive_catalog_local_works')
    ? Number(
        (
          database
            .prepare(
              `SELECT COUNT(*) AS cnt FROM archive_catalog_local_works lw
               JOIN archive_catalog_local_creator_folders cf ON cf.id = lw.local_creator_folder_id
               WHERE cf.volume_id = ?`
            )
            .get(volume.id) as { cnt: number } | undefined
        )?.cnt ?? 0
      )
    : 0;
  const affectedWorkRemovalPaths =
    tableExists(database, 'work_removal_paths') && tableHasColumn(database, 'work_removal_paths', 'volume_id')
      ? Number(
          (
            database
              .prepare('SELECT COUNT(*) AS cnt FROM work_removal_paths WHERE volume_id = ?')
              .get(volume.id) as { cnt: number } | undefined
          )?.cnt ?? 0
        )
      : 0;

  for (const dbBlocker of collectActiveDbBlockersForVolume(database, volume.id)) {
    blockers.push(dbBlocker);
  }

  let oldRootOffline = false;
  try {
    fs.lstatSync(oldRootPath);
  } catch (error) {
    const code = normalizeErrnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      oldRootOffline = true;
    }
  }

  let newQResult: DeleteQuarantineInspectionResult = { state: 'clean' };
  let oldQResult: DeleteQuarantineInspectionResult = { state: 'clean' };
  if (newRootStat) {
    newQResult = inspectDeleteQuarantine(newRootPath);
    oldQResult = inspectDeleteQuarantine(oldRootPath);
    if (newQResult.state === 'entries_present' || oldQResult.state === 'entries_present') {
      blockers.push({
        code: 'DELETE_QUARANTINE_JOURNALS_PRESENT',
        message: '目标或原存储卷隔离区存在未清理的删除恢复日志，请先完成恢复再重绑。'
      });
    }
    if (newQResult.state === 'read_error' || oldQResult.state === 'read_error') {
      const errCode =
        newQResult.state === 'read_error'
          ? newQResult.code
          : (oldQResult.state === 'read_error' ? oldQResult.code : null);
      blockers.push({
        code: 'DELETE_QUARANTINE_UNREADABLE',
        message: `目标或原存储卷删除隔离区无法读取${errCode ? `（${errCode}）` : ''}，无法确认不存在未恢复删除日志，拒绝重绑。`
      });
    }
  }

  // Identity anchor & media proof verification
  let proofLevel: VolumeRebindProofLevel = 'B_FINGERPRINT_SAMPLE';
  let anchorFolderTotal = 0;
  let anchorFolderMatched = 0;
  let checkedImageCount = 0;
  let matchedImageCount = 0;
  let mtimeDriftCount = 0;
  let sizeMismatchCount = 0;
  let missingFileCount = 0;
  let readErrorSampleCount = 0;
  let nonRegularFileSampleCount = 0;
  const missingSamples: Array<{ relative_path: string; file_size: number }> = [];

  if (newRootStat) {
    const expectedLibraryId = readPersistedLibraryId(database);
    const idFile = readLibraryIdentityFile(newRootPath);

    if (idFile.present && !idFile.valid) {
      blockers.push({
        code: 'IDENTITY_FILE_MISMATCH',
        message: '目标目录的身份锚点文件已损坏，拒绝重绑。'
      });
    } else if (idFile.present && idFile.valid) {
      if (expectedLibraryId && idFile.payload.libraryId !== expectedLibraryId) {
        blockers.push({
          code: 'IDENTITY_FILE_MISMATCH',
          message: '目标目录属于其他图库实例（libraryId 不匹配），严禁错挂重绑。'
        });
      } else if (idFile.payload.version === 2) {
        if (idFile.payload.volumeUuid !== volume.volume_uuid) {
          blockers.push({
            code: 'IDENTITY_FILE_MISMATCH',
            message: '目标目录的 v2 卷锚点 volumeUuid 与当前存储卷不匹配，请确认盘符归属或使用批量互换重绑。'
          });
        } else {
          proofLevel = 'A_ANCHOR_EXACT';
        }
      } else if (idFile.payload.version === 1) {
        if (volume.is_primary === 1) {
          proofLevel = 'A_ANCHOR_EXACT';
        } else {
          blockers.push({
            code: 'IDENTITY_FILE_MISMATCH',
            message: '目标目录持有主卷 v1 身份锚点，不能绑定到附加存储卷。'
          });
        }
      }
    }

    // Check top-level creator folders & sampled media files belonging to this volume
    const topFolders = tableExists(database, 'folders')
      ? (
          database
            .prepare(
              `SELECT DISTINCT folder_path FROM folders
               WHERE role = 'normal' AND volume_id = ?
               ORDER BY folder_path ASC`
            )
            .all(volume.id) as Array<{ folder_path: string }>
        )
          .map((row) => normalizePath(row.folder_path).split('/')[0] ?? '')
          .filter(Boolean)
      : [];
    const uniqueTopFolders = [...new Set(topFolders)];
    anchorFolderTotal = uniqueTopFolders.length;

    if (anchorFolderTotal > 0) {
      let diskDirSet = new Set<string>();
      try {
        diskDirSet = new Set(
          fs
            .readdirSync(newRootPath, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
            .map((entry) => (process.platform === 'win32' ? entry.name.toLocaleLowerCase() : entry.name))
        );
      } catch {
        // Already checked readable above
      }
      for (const topDir of uniqueTopFolders) {
        const key = process.platform === 'win32' ? topDir.toLocaleLowerCase() : topDir;
        if (diskDirSet.has(key)) {
          anchorFolderMatched += 1;
        }
      }

      if (proofLevel !== 'A_ANCHOR_EXACT') {
        const requiredRatio = anchorFolderTotal <= 3 ? 1 : 0.8;
        if (anchorFolderMatched / anchorFolderTotal < requiredRatio) {
          blockers.push({
            code: 'TARGET_MEDIA_MISMATCH',
            message: `目标目录仅命中 ${anchorFolderMatched}/${anchorFolderTotal} 个已索引顶层博主目录，未达到无锚点重绑证明门槛。`,
            count: anchorFolderTotal - anchorFolderMatched
          });
        }
      }
    } else if (indexedImages === 0 && proofLevel !== 'A_ANCHOR_EXACT') {
      proofLevel = 'UNINITIALIZED_EMPTY';
    }

    if (indexedImages > 0) {
      const limit = Math.max(1, Math.min(input.maxFileChecks ?? DEFAULT_MAX_REBIND_FILE_CHECKS, 10_000));
      const sampledRows = sampleActiveImagesForVolume(database, volume.id, indexedImages, limit);

      for (const sample of sampledRows) {
        checkedImageCount += 1;
        try {
          const full = safeJoin(newRootPath, sample.relative_path);
          const st = fs.lstatSync(full);
          if (!st.isFile() || st.isSymbolicLink()) {
            nonRegularFileSampleCount += 1;
            continue;
          }
          if (st.size !== sample.file_size) {
            sizeMismatchCount += 1;
            continue;
          }
          matchedImageCount += 1;
          if (Math.round(st.mtimeMs) !== Math.round(sample.mtime_ms)) {
            mtimeDriftCount += 1;
          }
        } catch (error) {
          const code = normalizeErrnoCode(error);
          if (code === 'ENOENT') {
            missingFileCount += 1;
            missingSamples.push({ relative_path: sample.relative_path, file_size: sample.file_size });
          } else if (code === 'ENOTDIR') {
            nonRegularFileSampleCount += 1;
          } else {
            readErrorSampleCount += 1;
          }
        }
      }

      const anomalousCount = missingFileCount + sizeMismatchCount + readErrorSampleCount + nonRegularFileSampleCount;
      if (checkedImageCount > 0 && anomalousCount > 0) {
        const hitRate = matchedImageCount / checkedImageCount;
        const hasHardSampleAnomaly = readErrorSampleCount > 0 || nonRegularFileSampleCount > 0;
        if (hasHardSampleAnomaly || proofLevel !== 'A_ANCHOR_EXACT' || hitRate < 0.8) {
          const detailParts = [
            `缺失 ${missingFileCount}`,
            `大小不一致 ${sizeMismatchCount}`,
            ...(readErrorSampleCount > 0 ? [`读取异常 ${readErrorSampleCount}`] : []),
            ...(nonRegularFileSampleCount > 0 ? [`非普通文件/符号链接 ${nonRegularFileSampleCount}`] : [])
          ];
          blockers.push({
            code: 'TARGET_MEDIA_MISMATCH',
            message: `目标目录媒体抽样核验失败（${detailParts.join('、')}，抽样 ${checkedImageCount} 项）。`,
            count: anomalousCount
          });
        } else {
          warnings.push(
            `抽样发现 ${missingFileCount} 项缺失、${sizeMismatchCount} 项大小变化（v2 身份锚点已精确匹配，重绑后请按需执行扫描同步）。`
          );
        }
      }
      if (mtimeDriftCount > 0) {
        warnings.push(
          `检测到 ${mtimeDriftCount} 项抽样文件存在跨文件系统时间戳漂移；按防篡改原则不会伪造派生 stamp，访问时将诚实按需刷新缓存。`
        );
      }
    }
  }

  // Break the offline USB drive-letter change Catch-22 safely (G02):
  // Only permit allowPendingDeletionRecovery when:
  // - volume is enabled + writable + read_write (so post-rebind recovery can actually run)
  // - old root is genuinely offline and old quarantine is clean
  // - new root matches cryptographic v1/v2 identity anchor (A_ANCHOR_EXACT)
  // - if new quarantine has entries, EVERY journal is parsed, valid, and bound to THIS volume
  // - TARGET_MEDIA_MISMATCH is ONLY exempted when there are zero read errors, zero non-regular/symlink
  //   samples, zero size mismatches, and EVERY missing sample matches 1:1 to a verified same-volume
  //   2PC deletion journal entry AND its intact quarantined original file on disk.
  const pendingDeletionBlockerCodes = new Set<VolumeRebindBlockerCode>([
    'PENDING_REMOVAL_OPERATIONS',
    'DELETE_QUARANTINE_JOURNALS_PRESENT'
  ]);
  const hasPendingDeletionBlocker = blockers.some((b) => pendingDeletionBlockerCodes.has(b.code));
  const quarantineVerification: RebindQuarantineVerification | null =
    newRootStat
    && oldRootOffline
    && oldQResult.state === 'clean'
    && proofLevel === 'A_ANCHOR_EXACT'
    && hasPendingDeletionBlocker
    && newQResult.state === 'entries_present'
      ? verifyPendingDeletionQuarantineForRebind(database, volume, newRootPath, newQResult, missingSamples)
      : null;

  const quarantineValidForPendingRecovery =
    newQResult.state === 'clean'
    || (newQResult.state === 'entries_present' && quarantineVerification?.allJournalsValidForVolume === true);
  const quarantineExplainsMissingSamples =
    newQResult.state === 'entries_present'
    && readErrorSampleCount === 0
    && nonRegularFileSampleCount === 0
    && sizeMismatchCount === 0
    && missingFileCount > 0
    && quarantineVerification?.allMissingExplainedByVerifiedQuarantine === true;
  const hasOnlyPendingDeletionBlockers =
    hasPendingDeletionBlocker
    && blockers.every(
      (b) =>
        pendingDeletionBlockerCodes.has(b.code)
        || (quarantineExplainsMissingSamples && b.code === 'TARGET_MEDIA_MISMATCH')
    );
  const volumeCanRunRecovery =
    volume.is_enabled === 1 && volume.is_writable === 1 && volume.access_mode === 'read_write';
  const eligibleForPendingDeletionRecoveryRebind =
    Boolean(newRootStat)
    && volumeCanRunRecovery
    && oldRootOffline
    && oldQResult.state === 'clean'
    && newQResult.state !== 'read_error'
    && quarantineValidForPendingRecovery
    && proofLevel === 'A_ANCHOR_EXACT'
    && hasOnlyPendingDeletionBlockers;

  const allowPendingDeletionRecovery = input.allowPendingDeletionRecovery === true;
  const usedPendingDeletionRecovery =
    allowPendingDeletionRecovery && eligibleForPendingDeletionRecoveryRebind;
  if (usedPendingDeletionRecovery) {
    const deferredMessages = blockers.map((b) => b.message).join('；');
    blockers.length = 0;
    warnings.push(
      `已启用离线换盘符删除恢复重绑（身份锚点精确匹配）：重绑提交后将立即对新路径执行挂起的 2PC 删除恢复（原拦截项：${deferredMessages}）。`
    );
  }
  const canRetryWithPendingDeletionRecovery =
    !allowPendingDeletionRecovery && eligibleForPendingDeletionRecoveryRebind;

  const envGalleryRootDiffers =
    volume.is_primary === 1 && !areGalleryRootsEquivalent(appConfig.galleryRoot, newRootPath);
  if (envGalleryRootDiffers) {
    warnings.push('主卷重绑后的路径与当前环境变量 GALLERY_ROOT 不同，重绑后以数据库主卷路径为准，建议稍后同步更新启动配置。');
  }

  const digestPayload = {
    volumeId: volume.id,
    volumeUuid: volume.volume_uuid,
    oldRootPath: computeCanonicalRootKey(oldRootPath),
    newRootPath: isAbsoluteTarget ? computeCanonicalRootKey(newRootPath) : newRootPath,
    explicitWaitingRootProvided,
    explicitProcessingRootProvided,
    nextWaitingRootPath: nextWaitingRootPath ? computeCanonicalRootKey(nextWaitingRootPath) : null,
    nextProcessingRootPath: nextProcessingRootPath ? computeCanonicalRootKey(nextProcessingRootPath) : null,
    primaryGlobalWaitingAction: primaryGlobalPlan?.waitingAction ?? null,
    primaryGlobalWaitingRoot: primaryGlobalPlan?.globalWaitingRoot
      ? computeCanonicalRootKey(primaryGlobalPlan.globalWaitingRoot)
      : null,
    primaryGlobalProcessingAction: primaryGlobalPlan?.processingAction ?? null,
    primaryGlobalProcessingRoot: primaryGlobalPlan?.globalProcessingRoot
      ? computeCanonicalRootKey(primaryGlobalPlan.globalProcessingRoot)
      : null,
    newRootDev: newRootStat ? String(newRootStat.dev) : null,
    newRootIno: newRootStat ? String(newRootStat.ino) : null,
    proofLevel,
    allowPendingDeletionRecovery,
    quarantineFingerprint: quarantineVerification?.fingerprint ?? null,
    indexedFolders,
    indexedImages,
    checkedImageCount,
    matchedImageCount,
    missingFileCount,
    readErrorSampleCount,
    nonRegularFileSampleCount,
    sizeMismatchCount,
    blockers: blockers.map((b) => ({ code: b.code, count: b.count ?? null }))
  };
  const planDigest = createHash('sha256').update(JSON.stringify(digestPayload)).digest('hex');

  return {
    result: {
      canCommit: blockers.length === 0,
      volumeId: volume.id,
      volumeUuid: volume.volume_uuid,
      volumeSlug: volume.slug,
      volumeDisplayName: volume.display_name,
      isPrimary: volume.is_primary === 1,
      oldRootPath,
      newRootPath,
      ...(nextWaitingRootPath !== null || explicitWaitingRootProvided
        ? { nextWaitingRootPath }
        : {}),
      ...(nextProcessingRootPath !== null || explicitProcessingRootProvided
        ? { nextProcessingRootPath }
        : {}),
      proofLevel,
      planDigest,
      blockers,
      warnings,
      ...(canRetryWithPendingDeletionRecovery ? { canRetryWithPendingDeletionRecovery: true } : {}),
      summary: {
        indexedFolders,
        indexedImages,
        checkedImageCount,
        matchedImageCount,
        mtimeDriftCount,
        sizeMismatchCount,
        missingFileCount,
        ...(readErrorSampleCount > 0 ? { readErrorSampleCount } : {}),
        ...(nonRegularFileSampleCount > 0 ? { nonRegularFileSampleCount } : {}),
        anchorFolderTotal,
        anchorFolderMatched,
        affectedLocalCreatorFolders,
        affectedLocalWorks,
        affectedWorkRemovalPaths,
        envGalleryRootDiffers
      }
    },
    captured: {
      rootDev: newRootStat ? String(newRootStat.dev) : null,
      rootIno: newRootStat ? String(newRootStat.ino) : null,
      volumeUpdatedAt: volume.updated_at,
      volumeRootPath: volume.root_path,
      volumeCanonicalRootKey: volume.canonical_root_key,
      volumeIsEnabled: volume.is_enabled,
      usedPendingDeletionRecovery,
      quarantineJournalNames: newQResult.state === 'entries_present' ? [...newQResult.journalNames] : [],
      quarantineMoveMarkerNames: newQResult.state === 'entries_present' ? [...newQResult.moveMarkerNames] : [],
      quarantineFileTopDirs:
        newQResult.state === 'entries_present'
          ? [...newQResult.fileTopDirs]
          : (newQResult.state === 'clean' ? [...(newQResult.fileTopDirs ?? [])] : []),
      quarantineJournalToctouFiles: quarantineVerification ? [...quarantineVerification.journalToctouFiles] : [],
      explicitWaitingRootPath: explicitWaitingValidation.normalizedPath,
      explicitWaitingRootDev: explicitWaitingValidation.deviceDev,
      explicitProcessingRootPath: explicitProcessingValidation.normalizedPath,
      explicitProcessingRootDev: explicitProcessingValidation.deviceDev
    }
  };
}

function preflightSingleVolumeInternal(
  database: DatabaseSync,
  input: {
    volumeId: number;
    newRootPath: string;
    waitingRootPath?: string | null;
    processingRootPath?: string | null;
    maxFileChecks?: number;
    allowPendingDeletionRecovery?: boolean;
    topologyOverrides?: ReadonlyMap<number, Partial<StorageTopologyVolumeInput>>;
  }
): VolumeRebindPreflightResult {
  return preflightSingleVolumeWithMeta(database, input).result;
}

function applySingleVolumeRebindInsideTransaction(
  database: DatabaseSync,
  volume: StorageVolumeRecord,
  preview: VolumeRebindPreflightResult,
  options: {
    updateLastAppliedEnvRoot?: boolean;
    waitingRootPath?: string | null;
    processingRootPath?: string | null;
  } = {}
): VolumeRebindCommitResult {
  const now = new Date().toISOString();
  const newCanonicalRoot = normalizeVolumeRootPath(preview.newRootPath);
  const newCanonicalKey = computeCanonicalRootKey(newCanonicalRoot);
  const oldRootPrefixes = [...new Set([preview.oldRootPath, volume.root_path].filter((p) => Boolean(p) && p !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER))];
  const { nextWaitingRootPath, nextProcessingRootPath } = resolveNextStagingRootsForRebind(
    volume,
    preview.oldRootPath,
    newCanonicalRoot,
    { waitingRootPath: options.waitingRootPath, processingRootPath: options.processingRootPath }
  );

  const freshMeta = buildFreshVolumeIdentityMeta(database, volume, newCanonicalRoot);
  const shouldUpdateLastAppliedEnvRoot =
    volume.is_primary === 1
    && (options.updateLastAppliedEnvRoot === true
      || computeCanonicalRootKey(appConfig.galleryRoot) === newCanonicalKey);

  // 1. Update storage_volumes (NEVER touch legacy_gallery_root per frozen RFC #4=B; remap staging paths per R-05!).
  database
    .prepare(
      `UPDATE storage_volumes
       SET root_path = ?,
           canonical_root_key = ?,
           waiting_root_path = ?,
           processing_root_path = ?,
           last_applied_env_root = CASE WHEN ? = 1 THEN ? ELSE last_applied_env_root END,
           identity_meta_json = ?,
           last_verified_at = ?,
           last_seen_online_at = ?,
           updated_at = ?
       WHERE id = ?`
    )
    .run(
      newCanonicalRoot,
      newCanonicalKey,
      nextWaitingRootPath,
      nextProcessingRootPath,
      shouldUpdateLastAppliedEnvRoot ? 1 : 0,
      normalizeVolumeRootPath(appConfig.galleryRoot),
      JSON.stringify(freshMeta),
      now,
      now,
      now,
      volume.id
    );

  // 2. Rewrite archive_catalog_local_creator_folders (scoped strictly to volume.id).
  let updatedCreatorFolders = 0;
  const affectedLocalCreatorFolderIds: number[] = [];
  if (tableExists(database, 'archive_catalog_local_creator_folders')) {
    const folderRows = database
      .prepare('SELECT id, relative_path, root_path, absolute_path FROM archive_catalog_local_creator_folders WHERE volume_id = ?')
      .all(volume.id) as Array<{ id: number; relative_path: string; root_path: string; absolute_path: string }>;
    const updateFolder = database.prepare(
      'UPDATE archive_catalog_local_creator_folders SET root_path = ?, absolute_path = ?, updated_at = ? WHERE id = ?'
    );
    for (const row of folderRows) {
      affectedLocalCreatorFolderIds.push(row.id);
      const segments = normalizePath(row.relative_path).split('/').filter(Boolean);
      const nextAbsolute = segments.length > 0 ? path.join(newCanonicalRoot, ...segments) : newCanonicalRoot;
      const result = updateFolder.run(newCanonicalRoot, nextAbsolute, now, row.id);
      updatedCreatorFolders += Number(result.changes ?? 0);
    }
  }

  // 3. Rewrite archive_catalog_local_works (scoped strictly to folders on volume.id).
  let updatedLocalWorks = 0;
  const affectedLocalWorkIds: number[] = [];
  if (tableExists(database, 'archive_catalog_local_works') && affectedLocalCreatorFolderIds.length > 0) {
    const workRows = database
      .prepare(
        `SELECT lw.id, cf.relative_path AS creator_rel, lw.relative_path AS work_rel, lw.absolute_path
         FROM archive_catalog_local_works lw
         JOIN archive_catalog_local_creator_folders cf ON cf.id = lw.local_creator_folder_id
         WHERE cf.volume_id = ?`
      )
      .all(volume.id) as Array<{ id: number; creator_rel: string; work_rel: string; absolute_path: string }>;
    const updateWork = database.prepare(
      'UPDATE archive_catalog_local_works SET absolute_path = ?, updated_at = ? WHERE id = ?'
    );
    for (const row of workRows) {
      affectedLocalWorkIds.push(row.id);
      const combinedRel = `${normalizePath(row.creator_rel)}/${normalizePath(row.work_rel)}`;
      const segments = combinedRel.split('/').filter(Boolean);
      const nextAbsolute = segments.length > 0 ? path.join(newCanonicalRoot, ...segments) : newCanonicalRoot;
      if (nextAbsolute !== row.absolute_path) {
        const result = updateWork.run(nextAbsolute, now, row.id);
        updatedLocalWorks += Number(result.changes ?? 0);
      }
    }
  }

  // 4. Rewrite work_removal_paths.absolute_path (scoped strictly to volume.id).
  let updatedWorkRemovalPaths = 0;
  if (tableExists(database, 'work_removal_paths') && tableHasColumn(database, 'work_removal_paths', 'volume_id')) {
    const removalRows = database
      .prepare('SELECT work_id, local_work_id, relative_path, absolute_path FROM work_removal_paths WHERE volume_id = ?')
      .all(volume.id) as Array<{ work_id: number; local_work_id: number; relative_path: string; absolute_path: string }>;
    const updateRemoval = database.prepare(
      'UPDATE work_removal_paths SET absolute_path = ? WHERE work_id = ? AND local_work_id = ?'
    );
    for (const row of removalRows) {
      const segments = normalizePath(row.relative_path).split('/').filter(Boolean);
      const nextAbsolute =
        segments.length > 0
          ? path.join(newCanonicalRoot, ...segments)
          : (rewriteAbsolutePathPrefix(row.absolute_path, oldRootPrefixes, newCanonicalRoot) ?? row.absolute_path);
      if (nextAbsolute !== row.absolute_path) {
        const result = updateRemoval.run(nextAbsolute, row.work_id, row.local_work_id);
        updatedWorkRemovalPaths += Number(result.changes ?? 0);
      }
    }
  }

  // 5. Rewrite embedded $.path in archive_catalog_local_fulfillments and media_fulfillment_adjustments
  //    strictly for local_works belonging to this volume (chunked <= 500 vars per query per Track 1 #2;
  //    ZERO touching of 603k images table!).
  let updatedFulfillments = 0;
  let updatedAdjustments = 0;
  if (affectedLocalWorkIds.length > 0) {
    updatedFulfillments = rewriteSnapshotJsonPathColumn(
      database,
      'archive_catalog_local_fulfillments',
      'id',
      'local_snapshot_json',
      oldRootPrefixes,
      newCanonicalRoot,
      {
        inColumn: 'local_work_id',
        inValues: affectedLocalWorkIds
      }
    );
    if (tableExists(database, 'archive_catalog_local_fulfillments')) {
      const fulfillmentIds: number[] = [];
      for (const chunk of chunkArray(affectedLocalWorkIds, SQLITE_IN_CHUNK_SIZE)) {
        const placeholders = chunk.map(() => '?').join(',');
        const rows = database
          .prepare(`SELECT id FROM archive_catalog_local_fulfillments WHERE local_work_id IN (${placeholders})`)
          .all(...chunk) as Array<{ id: number }>;
        for (const row of rows) {
          fulfillmentIds.push(row.id);
        }
      }
      if (fulfillmentIds.length > 0) {
        const beforeUpdated = rewriteSnapshotJsonPathColumn(
          database,
          'media_fulfillment_adjustments',
          'id',
          'before_snapshot_json',
          oldRootPrefixes,
          newCanonicalRoot,
          {
            inColumn: 'fulfillment_id',
            inValues: fulfillmentIds
          }
        );
        const afterUpdated = rewriteSnapshotJsonPathColumn(
          database,
          'media_fulfillment_adjustments',
          'id',
          'after_snapshot_json',
          oldRootPrefixes,
          newCanonicalRoot,
          {
            inColumn: 'fulfillment_id',
            inValues: fulfillmentIds
          }
        );
        updatedAdjustments = beforeUpdated + afterUpdated;
      }
    }
  }

  // 6. If primary volume, keep app_settings['library.identity.v1'], scanner root metadata,
  //    and same-drive/same-mount global staging settings synchronized (R-05).
  if (volume.is_primary === 1 && tableExists(database, 'app_settings')) {
    const existingIdentityRow = database
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(LIBRARY_IDENTITY_SETTING_KEY) as { value: string } | undefined;
    let existingLibraryId: string | undefined;
    let existingCreatedAt: string | undefined;
    if (existingIdentityRow?.value) {
      try {
        const parsed = JSON.parse(existingIdentityRow.value) as { libraryId?: string; createdAt?: string };
        existingLibraryId = parsed.libraryId;
        existingCreatedAt = parsed.createdAt;
      } catch {
        // Ignore malformed legacy value
      }
    }
    const nextIdentity = buildLibraryIdentityRecord({
      database,
      canonicalRoot: newCanonicalRoot,
      libraryId: existingLibraryId,
      createdAt: existingCreatedAt
    });
    const upsertSetting = database.prepare(
      `INSERT INTO app_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    );
    upsertSetting.run(LIBRARY_IDENTITY_SETTING_KEY, JSON.stringify(nextIdentity));
    upsertSetting.run(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY, normalizePath(newCanonicalRoot));
    database
      .prepare('DELETE FROM app_settings WHERE key IN (?, ?)')
      .run(LIBRARY_REBUILD_REQUIRED_SETTING_KEY, PREVIOUS_GALLERY_ROOT_SETTING_KEY);

    // R-05 / G06 / P1-2 / P2-9: Synchronize primary global waiting root and local_ingest.settings
    // atomically inside the same BEGIN IMMEDIATE transaction using the exact same target plan
    // validated in preflight and bound into planDigest.
    const primaryGlobalPlan = computePrimaryGlobalStagingPlanForRebind(database, preview.oldRootPath, newCanonicalRoot, {
      explicitWaitingRootProvided: options.waitingRootPath !== undefined,
      nextWaitingRootPath,
      explicitProcessingRootProvided: options.processingRootPath !== undefined,
      nextProcessingRootPath
    });
    if (primaryGlobalPlan.waitingAction === 'upsert' && primaryGlobalPlan.globalWaitingRoot) {
      upsertSetting.run('local-admission.waiting-root.v1', primaryGlobalPlan.globalWaitingRoot);
    } else if (primaryGlobalPlan.waitingAction === 'delete') {
      database.prepare("DELETE FROM app_settings WHERE key = 'local-admission.waiting-root.v1'").run();
    }
    if (
      (primaryGlobalPlan.processingAction === 'create' || primaryGlobalPlan.processingAction === 'update')
      && primaryGlobalPlan.nextIngestSettingsJson
    ) {
      upsertSetting.run('local_ingest.settings', primaryGlobalPlan.nextIngestSettingsJson);
    }
  }

  return {
    ok: true,
    volumeId: volume.id,
    volumeUuid: volume.volume_uuid,
    oldRootPath: preview.oldRootPath,
    newRootPath: newCanonicalRoot,
    ...(nextWaitingRootPath !== null || options.waitingRootPath !== undefined
      ? { nextWaitingRootPath }
      : {}),
    ...(nextProcessingRootPath !== null || options.processingRootPath !== undefined
      ? { nextProcessingRootPath }
      : {}),
    planDigest: preview.planDigest,
    proofLevel: preview.proofLevel,
    updatedCounts: {
      images: 0,
      localCreatorFolders: updatedCreatorFolders,
      localWorks: updatedLocalWorks,
      workRemovalPaths: updatedWorkRemovalPaths,
      localFulfillments: updatedFulfillments,
      mediaFulfillmentAdjustments: updatedAdjustments
    },
    warnings: [...preview.warnings]
  };
}

async function runPostRebindDeletionRecoveryForVolume(
  volumeId: number,
  options: {
    usedPendingDeletionRecovery: boolean;
    knownRoots?: readonly (string | null | undefined)[];
  }
): Promise<VolumeDeletionRecoveryReport> {
  const sanitizeOptions = options.knownRoots?.length ? { knownRoots: options.knownRoots } : undefined;
  try {
    const { permanentDeletionService } = await import('./permanent-deletion-service.js');
    const report = await permanentDeletionService.recoverPendingDeletionsForVolumeWhileLocked(
      volumeId,
      options.usedPendingDeletionRecovery ? {} : { deferIfReadOnly: true }
    );
    return {
      ...report,
      failureMessages: report.failureMessages.map((msg) => sanitizeHostPathsInMessage(msg, sanitizeOptions))
    };
  } catch (error) {
    const sanitized = sanitizeHostPathsInMessage(
      error instanceof Error ? error.message : String(error),
      sanitizeOptions
    );
    return {
      volumeId,
      hasUnresolvedFailures: true,
      hasIndeterminateFailure: true,
      hasUnresolvedRestoreWithMissingOriginals: false,
      unresolvedOperationIds: [],
      failureMessages: [sanitized || '挂起的 2PC 删除恢复执行失败，请检查删除恢复状态。']
    };
  }
}

function runImmediateTransaction<T>(database: DatabaseSync, fn: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors
    }
    throw error;
  }
}

export function preflightVolumeRebind(
  input: {
    volumeId: number;
    newRootPath: string;
    waitingRootPath?: string | null;
    processingRootPath?: string | null;
    maxFileChecks?: number;
    allowPendingDeletionRecovery?: boolean;
  },
  database: DatabaseSync = databaseManager.connection
): VolumeRebindPreflightResult {
  return preflightSingleVolumeInternal(database, input);
}

export async function commitVolumeRebind(
  input: {
    volumeId: number;
    newRootPath: string;
    planDigest: string;
    waitingRootPath?: string | null;
    processingRootPath?: string | null;
    updateLastAppliedEnvRoot?: boolean;
    maxFileChecks?: number;
    allowPendingDeletionRecovery?: boolean;
  },
  database: DatabaseSync = databaseManager.connection
): Promise<VolumeRebindCommitResult> {
  shutdownCoordinator.assertNotDraining('storage volume rebind');
  const expectedDigest = typeof input.planDigest === 'string' ? input.planDigest.trim() : '';
  if (!expectedDigest) {
    throw new VolumeRebindError('PLAN_DIGEST_REQUIRED', '提交存储卷重绑必须提供预检生成的 planDigest。');
  }

  const result = await maintenanceOperationLock.runExclusive(async () => {
    // C6-08: Perform full read-only preflight (including indexed media sampling + disk lstat I/O)
    // OUTSIDE SQLite BEGIN IMMEDIATE so slow/spinning USB I/O never stalls the SQLite write lock.
    const { result: preview, captured } = preflightSingleVolumeWithMeta(database, {
      volumeId: input.volumeId,
      newRootPath: input.newRootPath,
      waitingRootPath: input.waitingRootPath,
      processingRootPath: input.processingRootPath,
      maxFileChecks: input.maxFileChecks,
      allowPendingDeletionRecovery: input.allowPendingDeletionRecovery
    });
    if (!preview.canCommit || preview.blockers.length > 0) {
      throw new VolumeRebindError(
        'REBIND_BLOCKED',
        `存储卷重绑被安全预检拦截：${preview.blockers.map((b) => b.message).join('；')}`,
        { blockers: preview.blockers }
      );
    }
    if (preview.planDigest !== expectedDigest) {
      throw new VolumeRebindError(
        'PLAN_DIGEST_MISMATCH',
        '存储卷状态或目录指纹在预检后发生变化，请重新执行预检后再确认重绑。'
      );
    }

    const applied = runImmediateTransaction(database, () => {
      const volume = verifySingleRebindToctouInsideTransaction(database, preview, captured, {
        allowPendingDeletionRecovery: input.allowPendingDeletionRecovery === true
      });
      return applySingleVolumeRebindInsideTransaction(database, volume, preview, {
        updateLastAppliedEnvRoot: input.updateLastAppliedEnvRoot,
        waitingRootPath: input.waitingRootPath,
        processingRootPath: input.processingRootPath
      });
    });

    libraryIdentityService.resetSessionBaseline(database);
    volumeRegistryService.invalidateCache(database);
    storageService.refreshAvailability();
    invalidateGalleryStatisticsCache();

    // Prioritize any deferred 2PC deletion recovery for the newly rebound volume while holding lock (G02).
    // Never swallow or discard the VolumeDeletionRecoveryReport; attach it and surface warnings clearly
    // without rolling back the committed SQLite rebind.
    const deletionRecovery = await runPostRebindDeletionRecoveryForVolume(input.volumeId, {
      usedPendingDeletionRecovery: captured.usedPendingDeletionRecovery,
      knownRoots: [
        preview.oldRootPath,
        preview.newRootPath,
        applied.nextWaitingRootPath,
        applied.nextProcessingRootPath,
        appConfig.galleryRoot,
        appConfig.dataRoot
      ]
    });
    applied.deletionRecovery = deletionRecovery;
    if (deletionRecovery.hasUnresolvedFailures) {
      const detail = deletionRecovery.failureMessages.join('；') || '存在未解决的删除恢复项';
      applied.warnings.push(`重绑已提交，但后置 2PC 删除恢复存在未解决项（${detail}），原恢复材料已完整保留。`);
    }

    return applied;
  });

  // Reconcile watcher roots if watcher is active.
  try {
    const { watcherService } = await import('./watcher-service.js');
    if (watcherService.getWatchedVolumeIds().length > 0) {
      await watcherService.start();
    }
  } catch {
    // Ignore watcher restart noise in headless/test contexts.
  }

  return result;
}

function preflightBatchVolumeRebindWithMeta(
  mappings: readonly BatchVolumeRebindMapping[],
  database: DatabaseSync = databaseManager.connection
): {
  result: BatchVolumeRebindPreflightResult;
  capturedByVolumeId: Map<number, RebindToctouCapture>;
} {
  const blockers: VolumeRebindBlocker[] = [];
  const warnings: string[] = [];
  const capturedByVolumeId = new Map<number, RebindToctouCapture>();

  if (!Array.isArray(mappings) || mappings.length === 0) {
    blockers.push({
      code: 'INVALID_TARGET_ROOT',
      message: '批量重绑至少需要指定一个存储卷映射。'
    });
  }

  const seenVolumeIds = new Set<number>();
  const seenTargetKeys = new Set<string>();
  const overrides = new Map<number, Partial<StorageTopologyVolumeInput>>();
  const existingRecordsById = new Map(
    volumeRegistryService.listRecords(database).map((rec) => [rec.id, rec])
  );
  let batchGlobalOverrides: {
    globalInboxRoot?: string | null;
    globalProcessingRoot?: string | null;
    globalWaitingRoot?: string | null;
  } | undefined;

  for (const mapping of mappings) {
    if (seenVolumeIds.has(mapping.volumeId)) {
      blockers.push({
        code: 'BATCH_DUPLICATE_VOLUME',
        message: `批量重绑包含重复的存储卷 ID #${mapping.volumeId}。`
      });
    }
    seenVolumeIds.add(mapping.volumeId);

    const trimmed = typeof mapping.newRootPath === 'string' ? mapping.newRootPath.trim() : '';
    const isWindowsStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed);
    const pathImpl = isWindowsStyle ? path.win32 : path.posix;
    if (trimmed && pathImpl.isAbsolute(trimmed)) {
      const key = computeCanonicalRootKey(trimmed);
      if (seenTargetKeys.has(key)) {
        blockers.push({
          code: 'BATCH_DUPLICATE_TARGET_ROOT',
          message: '批量重绑中存在多个存储卷指向同一目标目录。'
        });
      }
      seenTargetKeys.add(key);
      const normalizedTarget = normalizeVolumeRootPath(trimmed);
      // P2-11: Do not inject unvalidated disk-root targets or syntactically invalid staging roots
      // (relative paths or bare disk roots like H:\) into shared cross-volume simulation overrides,
      // which would falsely trigger STORAGE_TOPOLOGY_INVALID on healthy sibling volumes.
      if (normalizedTarget !== pathImpl.parse(normalizedTarget).root) {
        const existingRec = existingRecordsById.get(mapping.volumeId);
        const oldRoot = existingRec ? resolveEffectiveVolumeRoot(existingRec) : normalizedTarget;
        const safeWaitingOverride = isSyntacticallyValidExplicitStagingRoot(mapping.waitingRootPath)
          ? mapping.waitingRootPath
          : undefined;
        const safeProcessingOverride = isSyntacticallyValidExplicitStagingRoot(mapping.processingRootPath)
          ? mapping.processingRootPath
          : undefined;
        const staging = existingRec
          ? resolveNextStagingRootsForRebind(existingRec, oldRoot, normalizedTarget, {
              waitingRootPath: safeWaitingOverride,
              processingRootPath: safeProcessingOverride
            })
          : {
              nextWaitingRootPath:
                safeWaitingOverride && safeWaitingOverride.trim()
                  ? normalizeVolumeRootPath(safeWaitingOverride)
                  : null,
              nextProcessingRootPath:
                safeProcessingOverride && safeProcessingOverride.trim()
                  ? normalizeVolumeRootPath(safeProcessingOverride)
                  : null
            };
        overrides.set(mapping.volumeId, {
          rootPath: normalizedTarget,
          waitingRootPath: staging.nextWaitingRootPath,
          processingRootPath: staging.nextProcessingRootPath
        });
        if (existingRec?.is_primary === 1) {
          const primaryPlan = computePrimaryGlobalStagingPlanForRebind(database, oldRoot, normalizedTarget, {
            explicitWaitingRootProvided: safeWaitingOverride !== undefined,
            nextWaitingRootPath: staging.nextWaitingRootPath,
            explicitProcessingRootProvided: safeProcessingOverride !== undefined,
            nextProcessingRootPath: staging.nextProcessingRootPath
          });
          batchGlobalOverrides = {
            globalInboxRoot: primaryPlan.globalInboxRoot,
            globalProcessingRoot: primaryPlan.globalProcessingRoot,
            globalWaitingRoot: primaryPlan.globalWaitingRoot
          };
        }
      }
    }
  }

  const items: VolumeRebindPreflightResult[] = [];
  for (const mapping of mappings) {
    try {
      const { result: item, captured } = preflightSingleVolumeWithMeta(database, {
        volumeId: mapping.volumeId,
        newRootPath: mapping.newRootPath,
        waitingRootPath: mapping.waitingRootPath,
        processingRootPath: mapping.processingRootPath,
        topologyOverrides: overrides,
        globalRootOverrides: batchGlobalOverrides
      });
      items.push(item);
      capturedByVolumeId.set(item.volumeId, captured);
      for (const w of item.warnings) {
        warnings.push(`[${item.volumeDisplayName}] ${w}`);
      }
    } catch (error) {
      if (error instanceof VolumeRebindError) {
        blockers.push({
          code: error.code === 'VOLUME_NOT_FOUND' ? 'VOLUME_NOT_FOUND' : 'INVALID_TARGET_ROOT',
          message: sanitizeHostPathsInMessage(error.message)
        });
      } else {
        throw error;
      }
    }
  }

  const allItemsCanCommit = items.length === mappings.length && items.every((item) => item.canCommit);
  const batchPlanDigest = createHash('sha256')
    .update(
      JSON.stringify({
        blockers: blockers.map((b) => b.code),
        items: items.map((item) => ({ volumeId: item.volumeId, planDigest: item.planDigest }))
      })
    )
    .digest('hex');

  return {
    result: {
      canCommit: blockers.length === 0 && allItemsCanCommit,
      batchPlanDigest,
      blockers,
      warnings,
      items
    },
    capturedByVolumeId
  };
}

export function preflightBatchVolumeRebind(
  mappings: readonly BatchVolumeRebindMapping[],
  database: DatabaseSync = databaseManager.connection
): BatchVolumeRebindPreflightResult {
  return preflightBatchVolumeRebindWithMeta(mappings, database).result;
}

export async function commitBatchVolumeRebind(
  input: {
    mappings: readonly BatchVolumeRebindMapping[];
    batchPlanDigest: string;
  },
  database: DatabaseSync = databaseManager.connection
): Promise<BatchVolumeRebindCommitResult> {
  shutdownCoordinator.assertNotDraining('batch storage volume rebind');
  const expectedDigest = typeof input.batchPlanDigest === 'string' ? input.batchPlanDigest.trim() : '';
  if (!expectedDigest) {
    throw new VolumeRebindError('PLAN_DIGEST_REQUIRED', '提交批量盘符重绑必须提供预检生成的 batchPlanDigest。');
  }

  const committed = await maintenanceOperationLock.runExclusive(async () => {
    // C6-08: Perform batch read-only preflight OUTSIDE SQLite BEGIN IMMEDIATE.
    const { result: preview, capturedByVolumeId } = preflightBatchVolumeRebindWithMeta(input.mappings, database);
    if (!preview.canCommit) {
      const allBlockers = [
        ...preview.blockers,
        ...preview.items.flatMap((item) => item.blockers)
      ];
      throw new VolumeRebindError(
        'REBIND_BLOCKED',
        `批量存储卷重绑被安全预检拦截：${allBlockers.map((b) => b.message).join('；')}`,
        { blockers: allBlockers }
      );
    }
    if (preview.batchPlanDigest !== expectedDigest) {
      throw new VolumeRebindError(
        'PLAN_DIGEST_MISMATCH',
        '批量重绑预检后卷状态发生变化，请重新预检后再确认提交。'
      );
    }

    const appliedItems = runImmediateTransaction(database, () => {
      // Phase 1: Verify O(1) TOCTOU for every volume and assign temporary unique canonical_root_key
      // values to avoid intermediate UNIQUE collisions during atomic swaps (G:\ <-> Z:\).
      const volumeRecords = new Map<number, StorageVolumeRecord>();
      for (const item of preview.items) {
        const captured = capturedByVolumeId.get(item.volumeId);
        if (!captured) {
          throw new VolumeRebindError('PLAN_DIGEST_MISMATCH', '批量重绑缺少卷指纹快照，请重新预检。');
        }
        const vol = verifySingleRebindToctouInsideTransaction(database, item, captured);
        volumeRecords.set(item.volumeId, vol);
        database
          .prepare('UPDATE storage_volumes SET canonical_root_key = ? WHERE id = ?')
          .run(`__REBIND_SWAP_TMP_${vol.id}_${vol.volume_uuid}`, vol.id);
      }

      // Phase 2: Apply final root_path, canonical_root_key, staging roots, catalog, work_removal_paths, and JSON snapshots.
      const mappingByVolumeId = new Map(input.mappings.map((m) => [m.volumeId, m]));
      const results: VolumeRebindCommitResult[] = [];
      for (const item of preview.items) {
        const vol = volumeRecords.get(item.volumeId)!;
        const mapping = mappingByVolumeId.get(item.volumeId);
        results.push(
          applySingleVolumeRebindInsideTransaction(database, vol, item, {
            updateLastAppliedEnvRoot: vol.is_primary === 1,
            waitingRootPath: mapping?.waitingRootPath,
            processingRootPath: mapping?.processingRootPath
          })
        );
      }

      return { items: results, warnings: preview.warnings, batchPlanDigest: preview.batchPlanDigest };
    });

    libraryIdentityService.resetSessionBaseline(database);
    volumeRegistryService.invalidateCache(database);
    storageService.refreshAvailability();
    invalidateGalleryStatisticsCache();

    // G02: Run post-rebind 2PC deletion recovery per volume independently so one failing volume
    // never skips the rest, and never discard or swallow any VolumeDeletionRecoveryReport.
    const deletionRecoveryReports: VolumeDeletionRecoveryReport[] = [];
    for (const item of appliedItems.items) {
      const report = await runPostRebindDeletionRecoveryForVolume(item.volumeId, {
        usedPendingDeletionRecovery: false,
        knownRoots: [
          item.oldRootPath,
          item.newRootPath,
          item.nextWaitingRootPath,
          item.nextProcessingRootPath,
          appConfig.galleryRoot,
          appConfig.dataRoot
        ]
      });
      item.deletionRecovery = report;
      deletionRecoveryReports.push(report);
      if (report.hasUnresolvedFailures) {
        const detail = report.failureMessages.join('；') || '存在未解决的删除恢复项';
        const warningText = `重绑已提交，但后置 2PC 删除恢复存在未解决项（${detail}），原恢复材料已完整保留。`;
        item.warnings.push(warningText);
        appliedItems.warnings.push(`[卷 #${item.volumeId}] ${warningText}`);
      }
    }

    return {
      ...appliedItems,
      deletionRecoveryReports,
      hasDeletionRecoveryIssues: deletionRecoveryReports.some((report) => report.hasUnresolvedFailures)
    };
  });

  try {
    const { watcherService } = await import('./watcher-service.js');
    if (watcherService.getWatchedVolumeIds().length > 0) {
      await watcherService.start();
    }
  } catch {
    // Ignore watcher restart noise
  }

  return {
    ok: true,
    batchPlanDigest: committed.batchPlanDigest,
    items: committed.items,
    deletionRecoveryReports: committed.deletionRecoveryReports,
    hasDeletionRecoveryIssues: committed.hasDeletionRecoveryIssues,
    warnings: committed.warnings
  };
}
