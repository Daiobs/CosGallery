import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import {
  EXCLUDED_FOLDERS_SETTING_KEY,
  LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
  LIBRARY_IDENTITY_SETTING_KEY,
  LIBRARY_REBUILD_REQUIRED_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { databaseManager } from '../db/database.js';
import { registerLibraryIndexResetHook } from '../db/library-reset-hooks.js';
import { assertStoragePersistentWritable, resolvePersistenceMode } from '../db/database-open-guard.js';
import { tableHasColumn } from '../db/schema-compat.js';
import type { StorageVolumeIdentityMeta } from '../db/storage-volume-bootstrap.js';
import {
  getEffectiveExcludedFolderRules,
  matchesExcludedFolder,
  parseExcludedFolderRulesFromSetting
} from '../utils/excluded-folder-rules.js';
import { isHiddenPath, matchesRelativeRoot, normalizePath } from '../utils/path-utils.js';
import { storageService } from './storage-service.js';
import {
  assertValidStorageTopology,
  buildAppStorageTopologySnapshot
} from './storage-topology-validator.js';

interface PreflightDbProjection {
  excludedRules: ReturnType<typeof getEffectiveExcludedFolderRules>;
  removedPaths: ReturnType<typeof listRemovedRelativePaths>;
  pendingRemovals: ReturnType<typeof listPendingRemovalMetadata>;
  allKnownTopLevelKeys: Map<string, string>;
  indexedTopLevelNames: Map<string, string>;
  activeSubFoldersByTopLevel: Map<string, string[]>;
}

const preflightDbProjectionCache = new WeakMap<
  DatabaseSync,
  Map<string, { versionKey: string; value: PreflightDbProjection }>
>();

function readPreflightDbVersionKey(database: DatabaseSync, configKey: string): string | null {
  if ((database as DatabaseSync & { isTransaction?: boolean }).isTransaction !== false) {
    preflightDbProjectionCache.delete(database);
    return null;
  }
  const row = database.prepare(
    'SELECT total_changes() AS changes, data_version, schema_version FROM pragma_data_version, pragma_schema_version'
  ).get() as { changes: number; data_version: number; schema_version: number };
  return `${row.changes}:${row.data_version}:${row.schema_version}:${configKey}`;
}

function readPreflightDbProjection(database: DatabaseSync, volumeId?: number): PreflightDbProjection {
  const scopeKey = volumeId !== undefined ? `vol:${volumeId}` : 'all';
  const configKey = JSON.stringify([appConfig.galleryExcludedFolders, appConfig.managedGalleryRelativeIgnores, scopeKey]);
  const beforeKey = readPreflightDbVersionKey(database, configKey);
  if (beforeKey !== null) {
    const cached = preflightDbProjectionCache.get(database)?.get(scopeKey);
    if (cached?.versionKey === beforeKey) {
      return cached.value;
    }
  }

  const excludedRules = getEffectiveExcludedFolderRules({
    envRules: appConfig.galleryExcludedFolders,
    customRules: parseExcludedFolderRulesFromSetting(readAppSetting(database, EXCLUDED_FOLDERS_SETTING_KEY))
  });
  const removedPaths = listRemovedRelativePaths(database, volumeId);
  const pendingRemovals = listPendingRemovalMetadata(database, volumeId);

  const filterByVolume = volumeId !== undefined && tableHasColumn(database, 'folders', 'volume_id');
  const folderRows = (filterByVolume
    ? database
        .prepare(
          `SELECT
             f.folder_path,
             CASE
               WHEN EXISTS (SELECT 1 FROM images AS i WHERE i.folder_id = f.id AND i.is_deleted = 0)
                 OR EXISTS (SELECT 1 FROM posts AS p WHERE p.folder_id = f.id AND p.is_deleted = 0)
               THEN 1 ELSE 0
             END AS is_active
           FROM folders AS f
           WHERE f.volume_id = ?
           ORDER BY f.folder_path ASC`
        )
        .all(volumeId)
    : database
        .prepare(
          `SELECT
             f.folder_path,
             CASE
               WHEN EXISTS (SELECT 1 FROM images AS i WHERE i.folder_id = f.id AND i.is_deleted = 0)
                 OR EXISTS (SELECT 1 FROM posts AS p WHERE p.folder_id = f.id AND p.is_deleted = 0)
               THEN 1 ELSE 0
             END AS is_active
           FROM folders AS f
           ORDER BY f.folder_path ASC`
        )
        .all()) as Array<{ folder_path: string; is_active: number }>;

  const allKnownTopLevelKeys = new Map<string, string>();
  const indexedTopLevelNames = new Map<string, string>();
  const activeSubFoldersByTopLevel = new Map<string, string[]>();

  for (const row of folderRows) {
    const normalized = normalizePath(row.folder_path);
    if (!normalized) continue;
    const segments = normalized.split('/').filter(Boolean);
    const top = segments[0];
    if (!top) continue;
    const topKey = foldPathKey(top);
    if (!allKnownTopLevelKeys.has(topKey)) {
      allKnownTopLevelKeys.set(topKey, top);
    }

    if (row.is_active !== 1) continue;
    if (
      isHiddenPath(normalized)
      || matchesRelativeRoot(normalized, appConfig.managedGalleryRelativeIgnores)
      || matchesExcludedFolder(normalized, excludedRules)
      || isPathCoveredByRemovedList(normalized, removedPaths)
    ) {
      continue;
    }
    if (!indexedTopLevelNames.has(topKey)) {
      indexedTopLevelNames.set(topKey, top);
    }
    if (segments.length >= 2 && !pendingRemovals.workPaths.has(foldPathKey(normalized))) {
      const list = activeSubFoldersByTopLevel.get(topKey) ?? [];
      list.push(normalized);
      activeSubFoldersByTopLevel.set(topKey, list);
    }
  }

  const projection: PreflightDbProjection = {
    excludedRules,
    removedPaths,
    pendingRemovals,
    allKnownTopLevelKeys,
    indexedTopLevelNames,
    activeSubFoldersByTopLevel
  };
  if (beforeKey !== null && beforeKey === readPreflightDbVersionKey(database, configKey)) {
    let byScope = preflightDbProjectionCache.get(database);
    if (!byScope) {
      byScope = new Map();
      preflightDbProjectionCache.set(database, byScope);
    }
    byScope.set(scopeKey, { versionKey: beforeKey, value: projection });
  } else {
    preflightDbProjectionCache.delete(database);
  }
  return projection;
}

export const LIBRARY_IDENTITY_FILE_NAME = '.cosgallery-library-identity.json';
export const MAX_PERSISTED_ANCHOR_FOLDERS = 10;

export type LibraryIdentityState =
  | 'verified'
  | 'unverified'
  | 'uninitialized'
  | 'missing_root'
  | 'empty_mismatch'
  | 'identity_mismatch'
  | 'relocation_required'
  | 'topology_invalid';

export type LibraryIdentityReasonCode =
  | 'LIBRARY_ROOT_MISSING'
  | 'LIBRARY_ROOT_TOPOLOGY_INVALID'
  | 'EMPTY_LIBRARY_ROOT'
  | 'LIBRARY_IDENTITY_MISMATCH'
  | 'LIBRARY_IDENTITY_UNVERIFIED'
  | 'LIBRARY_RELOCATION_REQUIRED';

export type LibraryIdentityFileStatus =
  | 'absent'
  | 'matched'
  | 'unclaimed'
  | 'mismatch'
  | 'malformed';

export interface LibraryIdentityAnchor {
  folderPath: string;
  sampleWorkPath?: string;
  dev?: string;
  ino?: string;
}

export interface LibraryIdentityRecord {
  version: 1;
  libraryId: string;
  createdAt: string;
  canonicalRoot: string;
  volumeHint?: {
    dev?: string;
    ino?: string;
  };
  anchorFolders: LibraryIdentityAnchor[];
}

export interface LibraryIdentityFilePayloadV1 {
  version: 1;
  libraryId: string;
  createdAt: string;
}

export interface LibraryIdentityFilePayloadV2 {
  version: 2;
  libraryId: string;
  volumeUuid: string;
  createdAt: string;
}

export type LibraryIdentityFilePayload = LibraryIdentityFilePayloadV1 | LibraryIdentityFilePayloadV2;

export type LibraryIdentityFileReadResult =
  | { present: false }
  | { present: true; valid: true; payload: LibraryIdentityFilePayload; filePath: string }
  | { present: true; valid: false; error: string; filePath: string };

export interface LibraryIdentityPreflightResult {
  state: LibraryIdentityState;
  blocking: boolean;
  reasonCode: LibraryIdentityReasonCode | null;
  sanitizedReason: string | null;
  detail: string | null;
  libraryId: string | null;
  identityFileStatus: LibraryIdentityFileStatus;
  identityFileVersion?: 1 | 2 | null;
  volumeUuidFromFile?: string | null;
  volumeHintRefreshed?: { dev: string; ino: string } | null;
  anchorFoldersRefreshed?: LibraryIdentityAnchor[] | null;
  galleryRoot: string;
  galleryRootRealPath: string | null;
  rootDeviceId: string | null;
  rootInode: string | null;
  anchorFingerprint: string | null;
  indexedTopLevelCount: number;
  matchedTopLevelCount: number;
  foreignTopLevelCount: number;
  sampledSubFolderCount: number;
  matchedSubFolderCount: number;
  actualTopLevelDirNames: string[];
  pendingRemovalOperations: number;
}

export interface LibraryIdentityPreflightOptions {
  galleryRoot?: string;
  database?: DatabaseSync;
  skipDatabaseCheck?: boolean;
  volumeId?: number;
  volumeUuid?: string;
  isPrimary?: boolean;
  storedVolumeMeta?: StorageVolumeIdentityMeta | null;
  wasPreviouslyOffline?: boolean;
  readOnlyProbe?: boolean;
}

export interface WriteLibraryIdentityFileOptions {
  galleryRoot?: string;
  database?: DatabaseSync;
  confirmWrite: boolean;
  volumeId?: number;
  volumeUuid?: string;
  version?: 1 | 2;
}

export interface WriteLibraryIdentityFileResult {
  written: boolean;
  alreadyExisted: boolean;
  version: 1 | 2;
  libraryId: string;
  volumeUuid?: string;
  createdAt: string;
  fileName: string;
  filePath: string;
}

export type LibraryIdentityWriteErrorCode =
  | 'CONFIRMATION_REQUIRED'
  | 'DATABASE_NOT_PERSISTENT'
  | 'TOPOLOGY_INVALID'
  | 'IDENTITY_NOT_VERIFIED'
  | 'IDENTITY_UNINITIALIZED'
  | 'IDENTITY_FILE_MISMATCH'
  | 'IDENTITY_FILE_UNSAFE_TARGET';

export class LibraryIdentityWriteError extends Error {
  constructor(
    readonly code: LibraryIdentityWriteErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'LibraryIdentityWriteError';
  }
}

const MAX_SAMPLED_SUBFOLDER_ANCHORS = 24;
const MAX_IDENTITY_FILE_BYTES = 65_536;

function stripWindowsDevicePrefix(value: string): string {
  if (process.platform !== 'win32') {
    return value;
  }
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(value)) {
    return value.slice(4);
  }
  return value;
}

function foldPathKey(value: string): string {
  const normalized = normalizePath(value);
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized;
}

function tryRealpathNative(targetPath: string): string | null {
  try {
    return path.normalize(stripWindowsDevicePrefix(fs.realpathSync.native(targetPath)));
  } catch {
    return null;
  }
}

/**
 * Pure read-only canonicalization via nearest existing ancestor + realpathSync.native.
 * Never creates directories or files (Q1=A).
 */
export function canonicalizeGalleryRootReadOnly(rootPath: string): string {
  let cursor = path.normalize(path.resolve(stripWindowsDevicePrefix(rootPath)));
  const missingSegments: string[] = [];

  for (;;) {
    try {
      fs.lstatSync(cursor);
      const realBase = tryRealpathNative(cursor) ?? cursor;
      return missingSegments.length > 0
        ? path.normalize(path.resolve(realBase, ...missingSegments))
        : path.normalize(realBase);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return path.normalize(path.resolve(stripWindowsDevicePrefix(rootPath)));
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return path.normalize(path.resolve(stripWindowsDevicePrefix(rootPath)));
      }
      missingSegments.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function canonicalRootComparisonKey(rootPath: string): string {
  const canonical = canonicalizeGalleryRootReadOnly(rootPath);
  const parsed = path.parse(canonical);
  const stripped = canonical === parsed.root ? canonical : canonical.replace(/[\\/]+$/, '');
  return foldPathKey(stripped);
}

export function areGalleryRootsEquivalent(left: string, right: string): boolean {
  return canonicalRootComparisonKey(left) === canonicalRootComparisonKey(right);
}

export function isBlockingLibraryIdentityState(state: LibraryIdentityState): boolean {
  return (
    state === 'unverified'
    || state === 'missing_root'
    || state === 'topology_invalid'
    || state === 'empty_mismatch'
    || state === 'identity_mismatch'
    || state === 'relocation_required'
  );
}

export function formatSanitizedLibraryIdentityReason(state: LibraryIdentityState): string | null {
  switch (state) {
    case 'unverified':
      return 'Configured library root identity could not be verified.';
    case 'missing_root':
      return 'Configured library storage is unavailable.';
    case 'topology_invalid':
      return 'Configured library root is not a valid direct directory.';
    case 'empty_mismatch':
      return 'Configured library root is empty while indexed library records exist.';
    case 'identity_mismatch':
      return 'Configured library root does not match the indexed library.';
    case 'relocation_required':
      return 'Configured library root changed and requires relocation validation or rebuild.';
    default:
      return null;
  }
}

function tableExists(database: DatabaseSync, tableName: string): boolean {
  const row = database
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { found: number } | undefined;
  return row?.found === 1;
}

function readAppSetting(database: DatabaseSync, key: string): string | null {
  if (!tableExists(database, 'app_settings')) {
    return null;
  }
  const row = database
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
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

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function readLibraryIdentityFile(galleryRoot: string): LibraryIdentityFileReadResult {
  const filePath = path.join(path.resolve(galleryRoot), LIBRARY_IDENTITY_FILE_NAME);
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code === 'ENOENT') {
      return { present: false };
    }
    return {
      present: true,
      valid: false,
      filePath,
      error: `Library identity file could not be inspected${code ? ` (${code})` : ''}.`
    };
  }

  if (stats.isSymbolicLink() || !stats.isFile()) {
    return {
      present: true,
      valid: false,
      filePath,
      error: 'Library identity file must be a regular file (not a directory or symbolic link).'
    };
  }

  if (stats.size <= 0 || stats.size > MAX_IDENTITY_FILE_BYTES) {
    return {
      present: true,
      valid: false,
      filePath,
      error: 'Library identity file size is invalid.'
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {
      present: true,
      valid: false,
      filePath,
      error: 'Library identity file is not valid JSON.'
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      present: true,
      valid: false,
      filePath,
      error: 'Library identity file must contain a JSON object.'
    };
  }

  const candidate = parsed as Record<string, unknown>;
  if (candidate.version === 2) {
    if (
      !isNonEmptyString(candidate.libraryId)
      || !isNonEmptyString(candidate.volumeUuid)
      || !isNonEmptyString(candidate.createdAt)
    ) {
      return {
        present: true,
        valid: false,
        filePath,
        error: 'Library identity file is missing required version 2 fields.'
      };
    }

    return {
      present: true,
      valid: true,
      filePath,
      payload: {
        version: 2,
        libraryId: candidate.libraryId.trim(),
        volumeUuid: candidate.volumeUuid.trim(),
        createdAt: candidate.createdAt.trim()
      }
    };
  }

  if (
    candidate.version !== 1
    || !isNonEmptyString(candidate.libraryId)
    || !isNonEmptyString(candidate.createdAt)
  ) {
    return {
      present: true,
      valid: false,
      filePath,
      error: 'Library identity file is missing required version 1 or 2 fields.'
    };
  }

  return {
    present: true,
    valid: true,
    filePath,
    payload: {
      version: 1,
      libraryId: candidate.libraryId.trim(),
      createdAt: candidate.createdAt.trim()
    }
  };
}

export type StoredLibraryIdentityReadResult =
  | { status: 'absent' }
  | { status: 'valid'; record: LibraryIdentityRecord }
  | { status: 'malformed'; error: string };

export function readStoredLibraryIdentity(database: DatabaseSync): StoredLibraryIdentityReadResult {
  const raw = readAppSetting(database, LIBRARY_IDENTITY_SETTING_KEY);
  if (raw === null) {
    return { status: 'absent' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'malformed', error: 'Stored library.identity.v1 setting is not valid JSON.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'malformed', error: 'Stored library.identity.v1 setting must be a JSON object.' };
  }

  const candidate = parsed as Record<string, unknown>;
  if (
    candidate.version !== 1
    || !isNonEmptyString(candidate.libraryId)
    || !isNonEmptyString(candidate.createdAt)
    || !isNonEmptyString(candidate.canonicalRoot)
    || !Array.isArray(candidate.anchorFolders)
  ) {
    return { status: 'malformed', error: 'Stored library.identity.v1 setting is missing required fields.' };
  }

  let volumeHint: { dev?: string; ino?: string } | undefined;
  if (candidate.volumeHint !== undefined) {
    if (!candidate.volumeHint || typeof candidate.volumeHint !== 'object' || Array.isArray(candidate.volumeHint)) {
      return { status: 'malformed', error: 'Stored library.identity.v1 volumeHint is invalid.' };
    }
    const hint = candidate.volumeHint as Record<string, unknown>;
    volumeHint = {
      ...(isNonEmptyString(hint.dev) ? { dev: hint.dev.trim() } : {}),
      ...(isNonEmptyString(hint.ino) ? { ino: hint.ino.trim() } : {})
    };
  }

  const anchorFolders: LibraryIdentityAnchor[] = [];
  for (const item of candidate.anchorFolders.slice(0, MAX_PERSISTED_ANCHOR_FOLDERS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { status: 'malformed', error: 'Stored library.identity.v1 anchor entry is invalid.' };
    }
    const anchor = item as Record<string, unknown>;
    if (!isNonEmptyString(anchor.folderPath)) {
      return { status: 'malformed', error: 'Stored library.identity.v1 anchor folderPath is invalid.' };
    }
    anchorFolders.push({
      folderPath: normalizePath(anchor.folderPath.trim()),
      ...(isNonEmptyString(anchor.sampleWorkPath) ? { sampleWorkPath: normalizePath(anchor.sampleWorkPath.trim()) } : {}),
      ...(isNonEmptyString(anchor.dev) ? { dev: anchor.dev.trim() } : {}),
      ...(isNonEmptyString(anchor.ino) ? { ino: anchor.ino.trim() } : {})
    });
  }

  return {
    status: 'valid',
    record: {
      version: 1,
      libraryId: candidate.libraryId.trim(),
      createdAt: candidate.createdAt.trim(),
      canonicalRoot: candidate.canonicalRoot.trim(),
      ...(volumeHint && (volumeHint.dev || volumeHint.ino) ? { volumeHint } : {}),
      anchorFolders
    }
  };
}

function listRemovedRelativePaths(database: DatabaseSync, volumeId?: number): string[] {
  if (!tableExists(database, 'work_removal_paths')) {
    return [];
  }
  const hasVolumeCol = volumeId !== undefined && tableHasColumn(database, 'work_removal_paths', 'volume_id');
  const rows = (hasVolumeCol
    ? database
        .prepare('SELECT relative_path FROM work_removal_paths WHERE volume_id = ? OR (volume_id IS NULL AND ? = 1)')
        .all(volumeId, volumeId)
    : database
        .prepare('SELECT relative_path FROM work_removal_paths')
        .all()) as Array<{ relative_path: string }>;
  return rows.map((row) => foldPathKey(row.relative_path)).filter(Boolean);
}

function listPendingRemovalMetadata(database: DatabaseSync, volumeId?: number): {
  count: number;
  workPaths: Set<string>;
  topLevelNames: Map<string, string>;
} {
  if (!tableExists(database, 'removal_operations')) {
    return { count: 0, workPaths: new Set(), topLevelNames: new Map() };
  }
  const hasVolumeCol = volumeId !== undefined && tableHasColumn(database, 'removal_operations', 'volume_id');
  const rows = (hasVolumeCol
    ? database
        .prepare(
          `SELECT payload_json
           FROM removal_operations
           WHERE kind = 'work'
             AND mode = 'permanent'
             AND state IN ('executing', 'committed', 'cleanup_pending', 'recovery_pending')
             AND (volume_id = ? OR (volume_id IS NULL AND ? = 1))`
        )
        .all(volumeId, volumeId)
    : database
        .prepare(
          `SELECT payload_json
           FROM removal_operations
           WHERE kind = 'work'
             AND mode = 'permanent'
             AND state IN ('executing', 'committed', 'cleanup_pending', 'recovery_pending')`
        )
        .all()) as Array<{ payload_json: string }>;

  const workPaths = new Set<string>();
  const topLevelNames = new Map<string, string>();
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload_json) as {
        snapshot?: { files?: Array<{ root?: string; relativePath?: string }> };
      };
      for (const file of payload.snapshot?.files ?? []) {
        if (file.root !== 'gallery' || typeof file.relativePath !== 'string') continue;
        const normalized = normalizePath(file.relativePath);
        const segments = normalized.split('/').filter(Boolean);
        if (segments.length >= 1) {
          topLevelNames.set(foldPathKey(segments[0]!), segments[0]!);
        }
        if (segments.length >= 2) {
          workPaths.add(foldPathKey(`${segments[0]}/${segments[1]}`));
        } else if (segments.length === 1) {
          workPaths.add(foldPathKey(segments[0]!));
        }
      }
    } catch {
      // Malformed payload still keeps count > 0 so fail-closed protection remains active.
    }
  }

  return { count: rows.length, workPaths, topLevelNames };
}

function listCatalogLocalCreatorTopLevelNames(database: DatabaseSync, volumeId?: number): Map<string, string> {
  const names = new Map<string, string>();
  if (!tableExists(database, 'archive_catalog_local_creator_folders')) {
    return names;
  }
  const hasVolumeCol = volumeId !== undefined && tableHasColumn(database, 'archive_catalog_local_creator_folders', 'volume_id');
  const rows = (hasVolumeCol
    ? database
        .prepare('SELECT folder_name FROM archive_catalog_local_creator_folders WHERE is_active = 1 AND volume_id = ?')
        .all(volumeId)
    : database
        .prepare('SELECT folder_name FROM archive_catalog_local_creator_folders WHERE is_active = 1')
        .all()) as Array<{ folder_name: string }>;
  for (const row of rows) {
    const normalized = normalizePath(row.folder_name);
    const top = normalized.split('/')[0];
    if (top) names.set(foldPathKey(top), top);
  }
  return names;
}

function isPathCoveredByRemovedList(relativePath: string, removedPaths: string[]): boolean {
  const folded = foldPathKey(relativePath);
  return removedPaths.some((removed) => folded === removed || folded.startsWith(`${removed}/`));
}

function sampleSubFolderAnchors(candidatesByTopLevel: Map<string, string[]>, maxSamples: number): string[] {
  const keys = [...candidatesByTopLevel.keys()].sort((left, right) => left.localeCompare(right));
  const sampled: string[] = [];
  let round = 0;

  while (sampled.length < maxSamples) {
    let addedInRound = false;
    for (const key of keys) {
      const list = candidatesByTopLevel.get(key);
      if (!list || round >= list.length) continue;
      sampled.push(list[round]!);
      addedInRound = true;
      if (sampled.length >= maxSamples) break;
    }
    if (!addedInRound) break;
    round += 1;
  }

  return sampled;
}

function selectRepresentativeTopLevelKeys(keys: string[], maxCount: number): string[] {
  const sorted = [...keys].sort((left, right) => left.localeCompare(right));
  if (sorted.length <= maxCount) {
    return sorted;
  }
  const selected: string[] = [];
  const step = sorted.length / maxCount;
  for (let index = 0; index < maxCount; index += 1) {
    selected.push(sorted[Math.floor(index * step)]!);
  }
  return selected;
}

function collectAnchorFoldersFromIndex(
  canonicalRoot: string,
  indexedTopLevelNames: Map<string, string>,
  activeSubFoldersByTopLevel: Map<string, string[]>
): LibraryIdentityAnchor[] {
  const selectedKeys = selectRepresentativeTopLevelKeys(
    [...indexedTopLevelNames.keys()],
    MAX_PERSISTED_ANCHOR_FOLDERS
  );
  const anchors: LibraryIdentityAnchor[] = [];

  for (const key of selectedKeys) {
    const folderPath = indexedTopLevelNames.get(key);
    if (!folderPath) continue;
    const subFolders = activeSubFoldersByTopLevel.get(key);
    const sampleWorkPath = subFolders && subFolders.length > 0
      ? [...subFolders].sort((left, right) => left.localeCompare(right))[0]
      : undefined;

    let dev: string | undefined;
    let ino: string | undefined;
    try {
      const stat = fs.lstatSync(path.join(canonicalRoot, folderPath), { bigint: true });
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        dev = stat.dev.toString();
        ino = stat.ino.toString();
      }
    } catch {
      // Skip stat metadata if folder is not currently statable.
    }

    anchors.push({
      folderPath,
      ...(sampleWorkPath ? { sampleWorkPath } : {}),
      ...(dev !== undefined ? { dev } : {}),
      ...(ino !== undefined ? { ino } : {})
    });
  }

  return anchors;
}

export function buildLibraryIdentityRecord(options: {
  database: DatabaseSync;
  canonicalRoot: string;
  libraryId?: string;
  createdAt?: string;
  volumeId?: number;
}): LibraryIdentityRecord {
  const canonicalRoot = canonicalizeGalleryRootReadOnly(options.canonicalRoot);
  let volumeHint: { dev?: string; ino?: string } | undefined;
  try {
    const rootStats = fs.lstatSync(canonicalRoot, { bigint: true });
    if (rootStats.isDirectory() && !rootStats.isSymbolicLink()) {
      volumeHint = {
        dev: rootStats.dev.toString(),
        ino: rootStats.ino.toString()
      };
    }
  } catch {
    // Keep volumeHint omitted if root cannot be stat'd.
  }

  const excludedRules = getEffectiveExcludedFolderRules({
    envRules: appConfig.galleryExcludedFolders,
    customRules: parseExcludedFolderRulesFromSetting(readAppSetting(options.database, EXCLUDED_FOLDERS_SETTING_KEY))
  });
  const removedPaths = listRemovedRelativePaths(options.database, options.volumeId);

  const indexedTopLevelNames = new Map<string, string>();
  const activeSubFoldersByTopLevel = new Map<string, string[]>();

  if (tableExists(options.database, 'folders')) {
    const filterByVolume = options.volumeId !== undefined && tableHasColumn(options.database, 'folders', 'volume_id');
    const folderRows = (filterByVolume
      ? options.database
          .prepare(
            `SELECT
               f.folder_path,
               CASE
                 WHEN EXISTS (SELECT 1 FROM images AS i WHERE i.folder_id = f.id AND i.is_deleted = 0)
                   OR EXISTS (SELECT 1 FROM posts AS p WHERE p.folder_id = f.id AND p.is_deleted = 0)
                 THEN 1 ELSE 0
               END AS is_active
             FROM folders AS f
             WHERE f.volume_id = ?
             ORDER BY f.folder_path ASC`
          )
          .all(options.volumeId!)
      : options.database
          .prepare(
            `SELECT
               f.folder_path,
               CASE
                 WHEN EXISTS (SELECT 1 FROM images AS i WHERE i.folder_id = f.id AND i.is_deleted = 0)
                   OR EXISTS (SELECT 1 FROM posts AS p WHERE p.folder_id = f.id AND p.is_deleted = 0)
                 THEN 1 ELSE 0
               END AS is_active
             FROM folders AS f
             ORDER BY f.folder_path ASC`
          )
          .all()) as Array<{ folder_path: string; is_active: number }>;

    for (const row of folderRows) {
      if (row.is_active !== 1) continue;
      const normalized = normalizePath(row.folder_path);
      if (
        !normalized
        || isHiddenPath(normalized)
        || matchesRelativeRoot(normalized, appConfig.managedGalleryRelativeIgnores)
        || matchesExcludedFolder(normalized, excludedRules)
        || isPathCoveredByRemovedList(normalized, removedPaths)
      ) {
        continue;
      }
      const segments = normalized.split('/').filter(Boolean);
      const top = segments[0];
      if (!top) continue;
      const topKey = foldPathKey(top);
      if (!indexedTopLevelNames.has(topKey)) {
        indexedTopLevelNames.set(topKey, top);
      }
      if (segments.length >= 2) {
        const list = activeSubFoldersByTopLevel.get(topKey) ?? [];
        list.push(normalized);
        activeSubFoldersByTopLevel.set(topKey, list);
      }
    }
  }

  return {
    version: 1,
    libraryId: options.libraryId ?? randomUUID(),
    createdAt: options.createdAt ?? new Date().toISOString(),
    canonicalRoot,
    ...(volumeHint ? { volumeHint } : {}),
    anchorFolders: collectAnchorFoldersFromIndex(
      canonicalRoot,
      indexedTopLevelNames,
      activeSubFoldersByTopLevel
    )
  };
}

function upsertLibraryIdentitySetting(
  database: DatabaseSync,
  record: LibraryIdentityRecord,
  mode: 'insert_if_absent' | 'upsert'
): boolean {
  if (!tableExists(database, 'app_settings')) {
    return false;
  }
  const sql = mode === 'insert_if_absent'
    ? 'INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)'
    : `INSERT INTO app_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
  try {
    database.prepare(sql).run(LIBRARY_IDENTITY_SETTING_KEY, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

class LibraryIdentityService {
  private readonly sessionPhysicalRoots = new WeakMap<
    DatabaseSync,
    Map<string, { dev: bigint; ino: bigint }>
  >();

  resetSessionBaseline(database?: DatabaseSync, galleryRoot?: string): void {
    let targetDb = database;
    if (!targetDb) {
      try {
        targetDb = databaseManager.connection;
      } catch {
        return;
      }
    }
    const perDb = this.sessionPhysicalRoots.get(targetDb);
    if (!perDb) {
      return;
    }
    if (!galleryRoot) {
      perDb.clear();
      return;
    }
    perDb.delete(canonicalRootComparisonKey(galleryRoot));
  }

  readStoredIdentity(database?: DatabaseSync): LibraryIdentityRecord | null {
    let targetDb = database;
    if (!targetDb) {
      try {
        targetDb = databaseManager.connection;
      } catch {
        return null;
      }
    }
    const stored = readStoredLibraryIdentity(targetDb);
    return stored.status === 'valid' ? stored.record : null;
  }

  /**
   * Initializes or refreshes DB-only library.identity.v1 after a trusted scan or rebuild.
   * Preserves immutable libraryId/createdAt once established and NEVER writes to GALLERY_ROOT (Q1=A).
   */
  ensureOrRefreshAfterScan(
    database: DatabaseSync,
    galleryRoot = appConfig.galleryRoot,
    preservedIdentity: { libraryId: string; createdAt: string } | null = null,
    options: { volumeId?: number } = {}
  ): LibraryIdentityRecord | null {
    if (!tableExists(database, 'app_settings')) {
      return null;
    }

    const stored = readStoredLibraryIdentity(database);
    const identityFile = readLibraryIdentityFile(galleryRoot);

    let libraryId: string;
    let createdAt: string;
    if (stored.status === 'valid') {
      libraryId = stored.record.libraryId;
      createdAt = stored.record.createdAt;
    } else if (preservedIdentity) {
      libraryId = preservedIdentity.libraryId;
      createdAt = preservedIdentity.createdAt;
    } else if (identityFile.present && identityFile.valid) {
      libraryId = identityFile.payload.libraryId;
      createdAt = identityFile.payload.createdAt;
    } else {
      libraryId = randomUUID();
      createdAt = new Date().toISOString();
    }

    const effectiveVolumeId = options.volumeId ?? (tableExists(database, 'storage_volumes') ? 1 : undefined);
    const record = buildLibraryIdentityRecord({
      database,
      canonicalRoot: galleryRoot,
      libraryId,
      createdAt,
      volumeId: effectiveVolumeId
    });
    upsertLibraryIdentitySetting(database, record, 'upsert');
    return record;
  }

  /**
   * Refreshes per-volume identity_meta_json + last_verified_at / last_seen_online_at after a trusted
   * per-volume scan. For primary volume (id=1) also updates app_settings['library.identity.v1'].
   * NEVER writes files to disk (Q1=A).
   */
  refreshVolumeIdentityAfterScan(
    database: DatabaseSync,
    options: {
      volumeId: number;
      volumeRoot: string;
      isPrimary: boolean;
      preservedIdentity?: { libraryId: string; createdAt: string } | null;
    }
  ): StorageVolumeIdentityMeta | null {
    const identityFile = readLibraryIdentityFile(options.volumeRoot);
    const stored = readStoredLibraryIdentity(database);

    let libraryId: string;
    let createdAt: string;
    if (stored.status === 'valid') {
      libraryId = stored.record.libraryId;
      createdAt = stored.record.createdAt;
    } else if (options.preservedIdentity) {
      libraryId = options.preservedIdentity.libraryId;
      createdAt = options.preservedIdentity.createdAt;
    } else if (identityFile.present && identityFile.valid) {
      libraryId = identityFile.payload.libraryId;
      createdAt = identityFile.payload.createdAt;
    } else {
      libraryId = randomUUID();
      createdAt = new Date().toISOString();
    }

    const record = buildLibraryIdentityRecord({
      database,
      canonicalRoot: options.volumeRoot,
      libraryId,
      createdAt,
      volumeId: options.volumeId
    });

    if (options.isPrimary) {
      upsertLibraryIdentitySetting(database, record, 'upsert');
    } else if (stored.status !== 'valid' && tableExists(database, 'app_settings')) {
      const primaryRecord = buildLibraryIdentityRecord({
        database,
        canonicalRoot: appConfig.galleryRoot,
        libraryId,
        createdAt,
        volumeId: 1
      });
      upsertLibraryIdentitySetting(database, primaryRecord, 'insert_if_absent');
    }

    let existingMeta: StorageVolumeIdentityMeta | null = null;
    if (tableExists(database, 'storage_volumes')) {
      const row = database
        .prepare('SELECT identity_meta_json FROM storage_volumes WHERE id = ?')
        .get(options.volumeId) as { identity_meta_json: string | null } | undefined;
      if (row?.identity_meta_json) {
        try {
          existingMeta = JSON.parse(row.identity_meta_json) as StorageVolumeIdentityMeta;
        } catch {
          existingMeta = null;
        }
      }
      const detectedAnchorVersion: 1 | 2 | undefined =
        identityFile.present && identityFile.valid
          ? identityFile.payload.version
          : existingMeta?.anchorVersion;
      const nextMeta: StorageVolumeIdentityMeta = {
        ...(detectedAnchorVersion ? { anchorVersion: detectedAnchorVersion } : {}),
        ...(record.volumeHint ? { volumeHint: record.volumeHint } : {}),
        anchorFolders: record.anchorFolders
      };
      database
        .prepare(
          `UPDATE storage_volumes
           SET identity_meta_json = ?,
               last_verified_at = CURRENT_TIMESTAMP,
               last_seen_online_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        )
        .run(JSON.stringify(nextMeta), options.volumeId);
      return nextMeta;
    }
    return null;
  }

  writeIdentityFile(options: WriteLibraryIdentityFileOptions): WriteLibraryIdentityFileResult {
    return writeLibraryIdentityFile(options);
  }

  /**
   * Pure read-only-on-disk identity preflight for GALLERY_ROOT (Q1=A: writes zero files, zero mkdirSync to GALLERY_ROOT).
   * Prevents wrong-disk, empty-mount, symlink-root, same-path swap (in-session & cross-restart),
   * identity-file mismatch/corruption, unverified, and unvalidated-relocation runs from
   * reaching destructive scans, catalog deactivation, or 2PC deletion recovery.
   */
  preflight(options: LibraryIdentityPreflightOptions = {}): LibraryIdentityPreflightResult {
    const resolvedRoot = path.resolve(options.galleryRoot ?? appConfig.galleryRoot);
    const baseResult: LibraryIdentityPreflightResult = {
      state: 'unverified',
      blocking: true,
      reasonCode: 'LIBRARY_IDENTITY_UNVERIFIED',
      sanitizedReason: formatSanitizedLibraryIdentityReason('unverified'),
      detail: 'Library root identity could not be verified.',
      libraryId: null,
      identityFileStatus: 'absent',
      galleryRoot: resolvedRoot,
      galleryRootRealPath: null,
      rootDeviceId: null,
      rootInode: null,
      anchorFingerprint: null,
      indexedTopLevelCount: 0,
      matchedTopLevelCount: 0,
      foreignTopLevelCount: 0,
      sampledSubFolderCount: 0,
      matchedSubFolderCount: 0,
      actualTopLevelDirNames: [],
      pendingRemovalOperations: 0
    };

    // 1. Read-only filesystem verification (zero mkdirSync, zero writes to GALLERY_ROOT).
    const isOfflineMissingErrno = (errno: string | undefined): boolean =>
      errno === 'ENOENT' || errno === 'ENOTDIR' || errno === 'ENODEV' || errno === 'ENXIO';

    let rootStats: fs.BigIntStats;
    try {
      rootStats = fs.lstatSync(resolvedRoot, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (isOfflineMissingErrno(code)) {
        return {
          ...baseResult,
          state: 'missing_root',
          blocking: true,
          reasonCode: 'LIBRARY_ROOT_MISSING',
          sanitizedReason: formatSanitizedLibraryIdentityReason('missing_root'),
          detail: `Library root is missing or offline${code ? ` (${code})` : ''}.`
        };
      }
      const safeCode = typeof code === 'string' && /^[A-Z0-9_]+$/i.test(code) ? code.toUpperCase() : 'IO_ERROR';
      return {
        ...baseResult,
        state: 'unverified',
        blocking: true,
        reasonCode: 'LIBRARY_IDENTITY_UNVERIFIED',
        sanitizedReason: `Configured library storage could not be accessed due to a filesystem or I/O error (${safeCode}).`,
        detail: `Library root could not be inspected due to I/O or permission error (${safeCode}).`
      };
    }

    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
      return {
        ...baseResult,
        state: 'topology_invalid',
        blocking: true,
        reasonCode: 'LIBRARY_ROOT_TOPOLOGY_INVALID',
        sanitizedReason: formatSanitizedLibraryIdentityReason('topology_invalid'),
        detail: 'Library root must be a regular direct directory (not a file or symbolic link).'
      };
    }

    baseResult.rootDeviceId = rootStats.dev.toString();
    baseResult.rootInode = rootStats.ino.toString();

    let rootRealPath: string;
    let rootEntries: fs.Dirent[];
    try {
      fs.accessSync(resolvedRoot, fs.constants.R_OK);
      rootRealPath = path.normalize(stripWindowsDevicePrefix(fs.realpathSync.native(resolvedRoot)));
      rootEntries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (isOfflineMissingErrno(code)) {
        return {
          ...baseResult,
          state: 'missing_root',
          blocking: true,
          reasonCode: 'LIBRARY_ROOT_MISSING',
          sanitizedReason: formatSanitizedLibraryIdentityReason('missing_root'),
          detail: `Library root became unavailable during read${code ? ` (${code})` : ''}.`
        };
      }
      const safeCode = typeof code === 'string' && /^[A-Z0-9_]+$/i.test(code) ? code.toUpperCase() : 'IO_ERROR';
      return {
        ...baseResult,
        state: 'unverified',
        blocking: true,
        reasonCode: 'LIBRARY_IDENTITY_UNVERIFIED',
        sanitizedReason: `Configured library storage could not be read due to a filesystem or I/O error (${safeCode}).`,
        detail: `Library root could not be read due to I/O or permission error (${safeCode}).`
      };
    }

    baseResult.galleryRootRealPath = rootRealPath;

    // 2. Read-only inspection of optional .cosgallery-library-identity.json (NEVER creates or modifies it).
    const identityFile = readLibraryIdentityFile(resolvedRoot);
    if (identityFile.present && !identityFile.valid) {
      baseResult.identityFileStatus = 'malformed';
    }

    if (options.skipDatabaseCheck) {
      return {
        ...baseResult,
        detail: 'Database identity check was skipped; library root identity remains unverified.'
      };
    }

    // 3. Resolve database handle without opening if persistence is blocked.
    let database = options.database;
    if (!database) {
      const storageState =
        typeof storageService.prepareStartup === 'function'
          ? storageService.prepareStartup()
          : typeof storageService.getState === 'function'
            ? storageService.getState()
            : null;
      if (storageState && resolvePersistenceMode(storageState) === 'blocked') {
        return {
          ...baseResult,
          detail: 'Database persistence is blocked; library root identity could not be verified.'
        };
      }
      try {
        database = databaseManager.connection;
      } catch {
        return {
          ...baseResult,
          detail: 'Database connection is unavailable; library root identity could not be verified.'
        };
      }
    }

    // Wrap all SQLite queries so transient SQLITE_BUSY/corrupt errors fail closed as
    // blocking 'unverified' instead of crashing unauthenticated /api/health with HTTP 500.
    try {
      return this.evaluateWithDatabase(
        database,
        resolvedRoot,
        rootRealPath,
        rootStats,
        rootEntries,
        identityFile,
        baseResult,
        options
      );
    } catch {
      return {
        ...baseResult,
        detail: 'Database query failed while verifying library root identity.'
      };
    }
  }

  private evaluateWithDatabase(
    database: DatabaseSync,
    resolvedRoot: string,
    rootRealPath: string,
    rootStats: fs.BigIntStats,
    rootEntries: fs.Dirent[],
    identityFile: LibraryIdentityFileReadResult,
    baseResult: LibraryIdentityPreflightResult,
    options: LibraryIdentityPreflightOptions = {}
  ): LibraryIdentityPreflightResult {
    const isSecondaryVolume = options.isPrimary === false || (options.volumeId !== undefined && options.volumeId !== 1);
    const effectiveVolumeId = options.volumeId;
    if (!tableExists(database, 'folders')) {
      return {
        ...baseResult,
        detail: 'Required library schema tables are absent; library root identity could not be verified.'
      };
    }

    // Malformed / symlinked / corrupt identity file on disk ALWAYS blocks as identity_mismatch.
    if (identityFile.present && !identityFile.valid) {
      return {
        ...baseResult,
        state: 'identity_mismatch',
        blocking: true,
        reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
        sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
        identityFileStatus: 'malformed',
        detail: `Library identity file is malformed or invalid: ${identityFile.error}`
      };
    }

    const storedIdentityRead = readStoredLibraryIdentity(database);
    if (storedIdentityRead.status === 'malformed') {
      return {
        ...baseResult,
        state: 'identity_mismatch',
        blocking: true,
        reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
        sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
        detail: storedIdentityRead.error
      };
    }
    const storedIdentity = storedIdentityRead.status === 'valid' ? storedIdentityRead.record : null;
    if (storedIdentity) {
      baseResult.libraryId = storedIdentity.libraryId;
    }

    let v2AnchorMatched = false;
    // Validate optional on-disk identity file (v1 or v2) against stored DB libraryId & volumeUuid.
    if (identityFile.present && identityFile.valid) {
      baseResult.identityFileVersion = identityFile.payload.version;
      if (identityFile.payload.version === 2) {
        baseResult.volumeUuidFromFile = identityFile.payload.volumeUuid;
      }

      if (storedIdentity) {
        if (identityFile.payload.libraryId !== storedIdentity.libraryId) {
          return {
            ...baseResult,
            state: 'identity_mismatch',
            blocking: true,
            reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
            sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
            identityFileStatus: 'mismatch',
            detail: 'On-disk .cosgallery-library-identity.json libraryId does not match the database library identity.'
          };
        }
        if (identityFile.payload.version === 2 && options.volumeUuid) {
          if (identityFile.payload.volumeUuid !== options.volumeUuid) {
            return {
              ...baseResult,
              state: 'identity_mismatch',
              blocking: true,
              reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
              sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
              identityFileStatus: 'mismatch',
              detail: 'On-disk v2 volume anchor volumeUuid belongs to a different volume in this library.'
            };
          }
          v2AnchorMatched = true;
        } else if (isSecondaryVolume && identityFile.payload.version === 1) {
          return {
            ...baseResult,
            state: 'identity_mismatch',
            blocking: true,
            reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
            sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
            identityFileStatus: 'mismatch',
            detail: 'Secondary storage volume cannot use a legacy v1 primary anchor file.'
          };
        }
        baseResult.identityFileStatus = 'matched';
      } else {
        if (identityFile.payload.version === 2 && options.volumeUuid && identityFile.payload.volumeUuid !== options.volumeUuid) {
          return {
            ...baseResult,
            state: 'identity_mismatch',
            blocking: true,
            reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
            sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
            identityFileStatus: 'mismatch',
            detail: 'On-disk v2 volume anchor volumeUuid does not match the registered volume.'
          };
        }
        if (identityFile.payload.version === 2 && options.volumeUuid && identityFile.payload.volumeUuid === options.volumeUuid) {
          v2AnchorMatched = true;
        }
        baseResult.identityFileStatus = 'unclaimed';
      }
    }

    // 4. DB-side folder & removal anchor projection (partitioned by volumeId when specified).
    const dbProjection = readPreflightDbProjection(database, effectiveVolumeId);
    const {
      excludedRules,
      removedPaths,
      pendingRemovals,
      allKnownTopLevelKeys,
      activeSubFoldersByTopLevel
    } = dbProjection;
    let indexedTopLevelNames = dbProjection.indexedTopLevelNames;
    baseResult.pendingRemovalOperations = pendingRemovals.count;

    const actualTopLevelDirs = new Map<string, string>();
    const actualTopLevelSymlinks = new Map<string, string>();
    for (const entry of rootEntries) {
      const normalized = normalizePath(entry.name);
      if (
        isHiddenPath(normalized)
        || matchesRelativeRoot(normalized, appConfig.managedGalleryRelativeIgnores)
        || matchesExcludedFolder(normalized, excludedRules)
        || isPathCoveredByRemovedList(normalized, removedPaths)
      ) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        actualTopLevelSymlinks.set(foldPathKey(normalized), normalized);
        continue;
      }
      if (!entry.isDirectory()) continue;
      actualTopLevelDirs.set(foldPathKey(normalized), normalized);
    }
    baseResult.actualTopLevelDirNames = [...actualTopLevelDirs.values()].sort((a, b) => a.localeCompare(b));

    // 5. Relocation / rebuild-required gate (primary volume only; secondary volumes track their own root_path).
    const rebuildRequired = readAppSetting(database, LIBRARY_REBUILD_REQUIRED_SETTING_KEY) === '1';
    const storedGalleryRoot = readAppSetting(database, LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
    const currentCanonicalKey = canonicalRootComparisonKey(rootRealPath);
    const hasConfiguredRootChange = !isSecondaryVolume && Boolean(
      storedGalleryRoot
      && canonicalRootComparisonKey(storedGalleryRoot) !== currentCanonicalKey
    );
    const hasIdentityRootChange = !isSecondaryVolume && Boolean(
      storedIdentity
      && canonicalRootComparisonKey(storedIdentity.canonicalRoot) !== currentCanonicalKey
    );
    const hasExistingLibraryEvidence =
      indexedTopLevelNames.size > 0
      || pendingRemovals.count > 0
      || (!isSecondaryVolume && Boolean(storedIdentity && storedIdentity.anchorFolders.length > 0));

    if ((!isSecondaryVolume && rebuildRequired) || ((hasConfiguredRootChange || hasIdentityRootChange) && hasExistingLibraryEvidence)) {
      baseResult.indexedTopLevelCount = indexedTopLevelNames.size;
      return {
        ...baseResult,
        state: 'relocation_required',
        blocking: true,
        reasonCode: 'LIBRARY_RELOCATION_REQUIRED',
        sanitizedReason: formatSanitizedLibraryIdentityReason('relocation_required'),
        detail: 'Configured gallery root changed or rebuild is required before scanning or recovery.'
      };
    }

    const effectiveVolumeHint = isSecondaryVolume
      ? options.storedVolumeMeta?.volumeHint
      : (options.storedVolumeMeta?.volumeHint ?? storedIdentity?.volumeHint);
    const effectiveAnchorFolders = isSecondaryVolume
      ? (options.storedVolumeMeta?.anchorFolders ?? [])
      : (options.storedVolumeMeta?.anchorFolders ?? storedIdentity?.anchorFolders ?? []);
    const allowV2OfflineReconnectHeal = Boolean(options.wasPreviouslyOffline && v2AnchorMatched);

    // 6. Handle zero active folders:
    //    - If pending 2PC removal operations exist (e.g., 1-work library right after commit),
    //      NEVER classify as 'uninitialized'; derive top-level anchors from pending removal
    //      manifests / known folders / active catalog folders and fail closed on empty/wrong disk!
    if (indexedTopLevelNames.size === 0) {
      if (pendingRemovals.count === 0) {
        if (
          !allowV2OfflineReconnectHeal
          && effectiveVolumeHint?.dev
          && effectiveVolumeHint.ino
          && (effectiveVolumeHint.dev !== rootStats.dev.toString()
            || effectiveVolumeHint.ino !== rootStats.ino.toString())
        ) {
          return {
            ...baseResult,
            state: 'identity_mismatch',
            blocking: true,
            reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
            sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
            detail: 'Library root physical volume or directory identity changed at the same path across restarts.'
          };
        }

        let volumeHintRefreshed: { dev: string; ino: string } | null = null;
        if (
          allowV2OfflineReconnectHeal
          && effectiveVolumeHint?.dev
          && effectiveVolumeHint.ino
          && (effectiveVolumeHint.dev !== rootStats.dev.toString()
            || effectiveVolumeHint.ino !== rootStats.ino.toString())
        ) {
          volumeHintRefreshed = { dev: rootStats.dev.toString(), ino: rootStats.ino.toString() };
          const perDb = this.sessionPhysicalRoots.get(database);
          perDb?.set(currentCanonicalKey, { dev: rootStats.dev, ino: rootStats.ino });
        }

        return {
          ...baseResult,
          state: 'uninitialized',
          blocking: false,
          reasonCode: null,
          sanitizedReason: null,
          detail: null,
          volumeHintRefreshed,
          anchorFingerprint: createHash('sha256')
            .update(
              JSON.stringify({
                rootRealPath: currentCanonicalKey,
                rootDeviceId: rootStats.dev.toString(),
                rootInode: rootStats.ino.toString(),
                state: 'uninitialized'
              })
            )
            .digest('hex')
        };
      }

      const fallbackAnchors = new Map<string, string>();
      for (const [key, name] of pendingRemovals.topLevelNames.entries()) {
        fallbackAnchors.set(key, name);
      }
      if (fallbackAnchors.size === 0) {
        for (const [key, name] of allKnownTopLevelKeys.entries()) {
          if (!isPathCoveredByRemovedList(name, removedPaths)) {
            fallbackAnchors.set(key, name);
          }
        }
      }
      if (fallbackAnchors.size === 0) {
        for (const [key, name] of listCatalogLocalCreatorTopLevelNames(database, effectiveVolumeId).entries()) {
          fallbackAnchors.set(key, name);
        }
      }

      if (fallbackAnchors.size === 0) {
        // Pending removal exists but no anchor names could be derived (e.g. malformed payload) -> fail closed.
        const isEmpty = actualTopLevelDirs.size === 0;
        const state: LibraryIdentityState = isEmpty ? 'empty_mismatch' : 'identity_mismatch';
        const reasonCode: LibraryIdentityReasonCode = isEmpty ? 'EMPTY_LIBRARY_ROOT' : 'LIBRARY_IDENTITY_MISMATCH';
        return {
          ...baseResult,
          state,
          blocking: true,
          reasonCode,
          sanitizedReason: formatSanitizedLibraryIdentityReason(state),
          detail: 'Pending permanent deletion operation exists but gallery root anchors could not be verified.'
        };
      }

      indexedTopLevelNames = new Map(fallbackAnchors);
    }

    baseResult.indexedTopLevelCount = indexedTopLevelNames.size;

    // 7. Content-based identity preflight against known top-level & sampled work folders.
    const matchedTopLevelKeys: string[] = [];
    for (const topKey of indexedTopLevelNames.keys()) {
      if (actualTopLevelDirs.has(topKey)) {
        matchedTopLevelKeys.push(topKey);
      }
    }

    let foreignTopLevelCount = 0;
    for (const actualKey of actualTopLevelDirs.keys()) {
      if (!indexedTopLevelNames.has(actualKey) && !allKnownTopLevelKeys.has(actualKey)) {
        foreignTopLevelCount += 1;
      }
    }

    baseResult.matchedTopLevelCount = matchedTopLevelKeys.length;
    baseResult.foreignTopLevelCount = foreignTopLevelCount;

    const symlinkedIndexedAnchors: string[] = [];
    for (const [topKey, displayName] of indexedTopLevelNames.entries()) {
      if (actualTopLevelSymlinks.has(topKey)) {
        symlinkedIndexedAnchors.push(displayName);
      }
    }
    if (symlinkedIndexedAnchors.length > 0 && matchedTopLevelKeys.length === 0) {
      return {
        ...baseResult,
        state: 'topology_invalid',
        blocking: true,
        reasonCode: 'LIBRARY_ROOT_TOPOLOGY_INVALID',
        sanitizedReason: 'An indexed library directory was replaced by a symbolic link.',
        detail: `Indexed library directory was replaced by a symbolic link: ${symlinkedIndexedAnchors.join(', ')}.`
      };
    }

    if (actualTopLevelDirs.size === 0) {
      return {
        ...baseResult,
        state: 'empty_mismatch',
        blocking: true,
        reasonCode: 'EMPTY_LIBRARY_ROOT',
        sanitizedReason: formatSanitizedLibraryIdentityReason('empty_mismatch'),
        detail: `Library root has 0 directories while ${indexedTopLevelNames.size} indexed top-level directory anchor(s) exist.`
      };
    }

    if (matchedTopLevelKeys.length === 0) {
      return {
        ...baseResult,
        state: 'identity_mismatch',
        blocking: true,
        reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
        sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
        detail: `0 of ${indexedTopLevelNames.size} indexed top-level directory anchor(s) matched the configured library root.`
      };
    }

    const topLevelOverlapRatio = matchedTopLevelKeys.length / indexedTopLevelNames.size;
    if (indexedTopLevelNames.size >= 3 && topLevelOverlapRatio < 0.25 && foreignTopLevelCount > 0) {
      return {
        ...baseResult,
        state: 'identity_mismatch',
        blocking: true,
        reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
        sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
        detail: `Only ${matchedTopLevelKeys.length}/${indexedTopLevelNames.size} top-level anchors matched alongside ${foreignTopLevelCount} unknown top-level directory(s).`
      };
    }

    // Bounded read-only sampling of indexed sub-folders inside matched top-level dirs (<= 24 lstatSync calls).
    const matchedSubCandidates = new Map<string, string[]>();
    for (const topKey of matchedTopLevelKeys) {
      const subFolders = activeSubFoldersByTopLevel.get(topKey);
      if (subFolders && subFolders.length > 0) {
        matchedSubCandidates.set(topKey, subFolders);
      }
    }
    const sampledSubFolders = sampleSubFolderAnchors(matchedSubCandidates, MAX_SAMPLED_SUBFOLDER_ANCHORS);
    let matchedSubFolderCount = 0;
    for (const relativeSubFolder of sampledSubFolders) {
      try {
        const subStats = fs.lstatSync(path.join(resolvedRoot, relativeSubFolder));
        if (subStats.isDirectory() && !subStats.isSymbolicLink()) {
          matchedSubFolderCount += 1;
        }
      } catch {
        // Missing or inaccessible sampled sub-folder does not match.
      }
    }

    baseResult.sampledSubFolderCount = sampledSubFolders.length;
    baseResult.matchedSubFolderCount = matchedSubFolderCount;

    if (
      sampledSubFolders.length > 0
      && matchedSubFolderCount === 0
      && pendingRemovals.count === 0
      && (foreignTopLevelCount > 0 || indexedTopLevelNames.size >= 2 || sampledSubFolders.length >= 2)
    ) {
      return {
        ...baseResult,
        state: 'identity_mismatch',
        blocking: true,
        reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
        sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
        detail: `0 of ${sampledSubFolders.length} sampled indexed work/subfolder anchor(s) existed under matched top-level directories.`
      };
    }

    // 8. Cross-restart persisted physical & anchor verification (<= 10 lstatSync calls).
    //    RFC §2.1 #4: When reconnecting from offline_preserved with a matching v2 anchor
    //    (libraryId + volumeUuid) and passing folder anchors, allow smooth dev/ino self-heal.
    let volumeHintRefreshed: { dev: string; ino: string } | null = null;
    let anchorFoldersRefreshed: LibraryIdentityAnchor[] | null = null;
    if (effectiveVolumeHint || effectiveAnchorFolders.length > 0) {
      const rootPhysicalChanged = Boolean(
        effectiveVolumeHint?.dev
        && effectiveVolumeHint.ino
        && (effectiveVolumeHint.dev !== rootStats.dev.toString()
          || effectiveVolumeHint.ino !== rootStats.ino.toString())
      );
      if (rootPhysicalChanged && !allowV2OfflineReconnectHeal) {
        return {
          ...baseResult,
          state: 'identity_mismatch',
          blocking: true,
          reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
          sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
          detail: 'Library root physical volume or directory identity changed at the same path across restarts.'
        };
      }
      if (rootPhysicalChanged && allowV2OfflineReconnectHeal) {
        volumeHintRefreshed = { dev: rootStats.dev.toString(), ino: rootStats.ino.toString() };
      }

      const activePersistedAnchors = effectiveAnchorFolders
        .slice(0, MAX_PERSISTED_ANCHOR_FOLDERS)
        .filter((anchor) => {
          const normalized = normalizePath(anchor.folderPath);
          const topKey = foldPathKey(normalized.split('/')[0] ?? normalized);
          return (
            !isHiddenPath(normalized)
            && !matchesRelativeRoot(normalized, appConfig.managedGalleryRelativeIgnores)
            && !matchesExcludedFolder(normalized, excludedRules)
            && !isPathCoveredByRemovedList(normalized, removedPaths)
            && !pendingRemovals.topLevelNames.has(topKey)
          );
        });

      let presentAnchors = 0;
      let missingAnchors = 0;
      let matchedIdentityAnchors = 0;
      let changedVolumeAnchors = 0;
      let changedInodeSameVolumeAnchors = 0;
      const observedRefreshedAnchors: LibraryIdentityAnchor[] = [];

      for (const anchor of activePersistedAnchors) {
        try {
          const anchorStat = fs.lstatSync(path.join(resolvedRoot, anchor.folderPath), { bigint: true });
          if (!anchorStat.isDirectory() || anchorStat.isSymbolicLink()) {
            missingAnchors += 1;
            continue;
          }
          presentAnchors += 1;
          observedRefreshedAnchors.push({
            folderPath: anchor.folderPath,
            ...(anchor.sampleWorkPath ? { sampleWorkPath: anchor.sampleWorkPath } : {}),
            dev: anchorStat.dev.toString(),
            ino: anchorStat.ino.toString()
          });
          if (anchor.dev && anchor.ino) {
            if (anchorStat.dev.toString() !== anchor.dev) {
              changedVolumeAnchors += 1;
            } else if (anchorStat.ino.toString() === anchor.ino) {
              matchedIdentityAnchors += 1;
            } else {
              changedInodeSameVolumeAnchors += 1;
            }
          }
        } catch {
          missingAnchors += 1;
        }
      }

      if (allowV2OfflineReconnectHeal && (volumeHintRefreshed || changedVolumeAnchors > 0 || changedInodeSameVolumeAnchors > 0)) {
        volumeHintRefreshed = { dev: rootStats.dev.toString(), ino: rootStats.ino.toString() };
        if (observedRefreshedAnchors.length > 0) {
          anchorFoldersRefreshed = observedRefreshedAnchors;
        }
      }

      // Root (dev, ino) was already verified above; on the same physical root & volume,
      // a single recreated directory (e.g. deleted and re-created via permanent deletion)
      // is not a disk swap. Block on any volume change OR majority multi-anchor inode replacement
      // (unless smooth v2 offline->online reconnect self-heal applies with surviving anchors).
      if (
        !allowV2OfflineReconnectHeal
        && (
          changedVolumeAnchors > 0
          || (
            changedInodeSameVolumeAnchors >= 2
            && (matchedIdentityAnchors === 0 || changedInodeSameVolumeAnchors * 2 > presentAnchors)
          )
        )
      ) {
        return {
          ...baseResult,
          state: 'identity_mismatch',
          blocking: true,
          reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
          sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
          detail: 'Library root physical volume or directory identity changed for persisted anchor folders across restarts.'
        };
      }

      if (
        activePersistedAnchors.length > 0
        && missingAnchors * 2 > activePersistedAnchors.length
        && (foreignTopLevelCount > 0 || presentAnchors === 0)
      ) {
        return {
          ...baseResult,
          state: 'identity_mismatch',
          blocking: true,
          reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
          sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
          detail: `Majority of persisted library anchor folders (${missingAnchors}/${activePersistedAnchors.length}) disappeared while the library root is non-empty.`
        };
      }
    }

    // 9. In-session physical root identity check (dev, ino) to detect same-path volume/directory swaps
    //    without writing any marker files to GALLERY_ROOT (Q1=A).
    let perDb = this.sessionPhysicalRoots.get(database);
    if (!perDb) {
      perDb = new Map();
      this.sessionPhysicalRoots.set(database, perDb);
    }
    const existingPhysical = perDb.get(currentCanonicalKey);
    if (existingPhysical && (existingPhysical.dev !== rootStats.dev || existingPhysical.ino !== rootStats.ino)) {
      if (allowV2OfflineReconnectHeal) {
        perDb.set(currentCanonicalKey, { dev: rootStats.dev, ino: rootStats.ino });
        volumeHintRefreshed = { dev: rootStats.dev.toString(), ino: rootStats.ino.toString() };
      } else {
        return {
          ...baseResult,
          state: 'identity_mismatch',
          blocking: true,
          reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
          sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
          detail: 'Library root physical volume or directory identity changed at the same path during this session.'
        };
      }
    } else if (!existingPhysical) {
      perDb.set(currentCanonicalKey, { dev: rootStats.dev, ino: rootStats.ino });
    }

    // 10. Legacy seamless migration: initialize library.identity.v1 in DB ONLY (zero writes to GALLERY_ROOT!)
    //     when indexed library evidence exists, root matches last_successful_gallery_root (or unset), and anchors passed.
    let activeLibraryId = storedIdentity?.libraryId ?? null;
    if (!options.readOnlyProbe && !isSecondaryVolume && !storedIdentity && indexedTopLevelNames.size > 0 && !hasConfiguredRootChange && !rebuildRequired) {
      const migratedRecord: LibraryIdentityRecord = {
        version: 1,
        libraryId: identityFile.present && identityFile.valid ? identityFile.payload.libraryId : randomUUID(),
        createdAt: identityFile.present && identityFile.valid ? identityFile.payload.createdAt : new Date().toISOString(),
        canonicalRoot: rootRealPath,
        volumeHint: {
          dev: rootStats.dev.toString(),
          ino: rootStats.ino.toString()
        },
        anchorFolders: collectAnchorFoldersFromIndex(
          rootRealPath,
          indexedTopLevelNames,
          activeSubFoldersByTopLevel
        )
      };
      if (upsertLibraryIdentitySetting(database, migratedRecord, 'insert_if_absent')) {
        const persisted = readStoredLibraryIdentity(database);
        if (persisted.status === 'valid') {
          activeLibraryId = persisted.record.libraryId;
          if (identityFile.present && identityFile.valid) {
            baseResult.identityFileStatus =
              identityFile.payload.libraryId === activeLibraryId ? 'matched' : 'mismatch';
          }
        }
      }
    }

    const anchorFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          libraryId: activeLibraryId,
          volumeUuid: options.volumeUuid ?? null,
          rootRealPath: currentCanonicalKey,
          rootDeviceId: rootStats.dev.toString(),
          rootInode: rootStats.ino.toString(),
          matchedTopLevel: [...matchedTopLevelKeys].sort((a, b) => a.localeCompare(b))
        })
      )
      .digest('hex');

    return {
      ...baseResult,
      libraryId: activeLibraryId,
      state: 'verified',
      blocking: false,
      reasonCode: null,
      sanitizedReason: null,
      detail: null,
      volumeHintRefreshed,
      anchorFoldersRefreshed,
      anchorFingerprint
    };
  }
}

export const libraryIdentityService = new LibraryIdentityService();
registerLibraryIndexResetHook((database) => {
  libraryIdentityService.resetSessionBaseline(database);
});

/**
 * Explicit opt-in writer for `<GALLERY_ROOT>/.cosgallery-library-identity.json` (Q1=A).
 * NEVER called automatically during startup, health checks, scans, preflight, or relocation preview.
 */
export function writeLibraryIdentityFile(
  options: WriteLibraryIdentityFileOptions
): WriteLibraryIdentityFileResult {
  if (options.confirmWrite !== true) {
    throw new LibraryIdentityWriteError(
      'CONFIRMATION_REQUIRED',
      'Explicit confirmation (--confirm-write-identity-file) is required before writing an identity file into GALLERY_ROOT.'
    );
  }

  // 1. Require a persistent writable database (never in-memory or blocked).
  let database = options.database;
  if (!database) {
    try {
      assertStoragePersistentWritable(storageService, 'write library identity file');
    } catch (error) {
      throw new LibraryIdentityWriteError(
        'DATABASE_NOT_PERSISTENT',
        error instanceof Error ? error.message : 'Persistent writable database is required.'
      );
    }
    database = databaseManager.connection;
  }
  if (!isDatabasePersistentFile(database)) {
    throw new LibraryIdentityWriteError(
      'DATABASE_NOT_PERSISTENT',
      'Writing an on-disk library identity file requires a persistent SQLite database file.'
    );
  }

  let volumeRow:
    | { id: number; volume_uuid: string; root_path: string; is_primary: number; identity_meta_json: string | null }
    | undefined;
  if (options.volumeId !== undefined && tableExists(database, 'storage_volumes')) {
    volumeRow = database
      .prepare('SELECT id, volume_uuid, root_path, is_primary, identity_meta_json FROM storage_volumes WHERE id = ?')
      .get(options.volumeId) as
      | { id: number; volume_uuid: string; root_path: string; is_primary: number; identity_meta_json: string | null }
      | undefined;
    if (!volumeRow) {
      throw new LibraryIdentityWriteError(
        'IDENTITY_NOT_VERIFIED',
        `Storage volume #${options.volumeId} was not found.`
      );
    }
  } else if (options.volumeUuid && tableExists(database, 'storage_volumes')) {
    volumeRow = database
      .prepare('SELECT id, volume_uuid, root_path, is_primary, identity_meta_json FROM storage_volumes WHERE volume_uuid = ?')
      .get(options.volumeUuid) as
      | { id: number; volume_uuid: string; root_path: string; is_primary: number; identity_meta_json: string | null }
      | undefined;
    if (!volumeRow) {
      throw new LibraryIdentityWriteError(
        'IDENTITY_NOT_VERIFIED',
        `Storage volume ${options.volumeUuid} was not found.`
      );
    }
  } else if (options.version === 2 && tableExists(database, 'storage_volumes')) {
    volumeRow = database
      .prepare('SELECT id, volume_uuid, root_path, is_primary, identity_meta_json FROM storage_volumes WHERE is_primary = 1 LIMIT 1')
      .get() as
      | { id: number; volume_uuid: string; root_path: string; is_primary: number; identity_meta_json: string | null }
      | undefined;
  }

  const isVolumeScoped = Boolean(volumeRow || options.volumeId !== undefined || options.volumeUuid);
  const targetVersion: 1 | 2 = options.version ?? (isVolumeScoped ? 2 : 1);
  const effectiveVolumeUuid = options.volumeUuid ?? volumeRow?.volume_uuid;
  if (targetVersion === 2 && !effectiveVolumeUuid) {
    throw new LibraryIdentityWriteError(
      'IDENTITY_UNINITIALIZED',
      'Writing a v2 volume identity anchor requires a registered storage volume UUID.'
    );
  }

  const resolvedRoot = path.resolve(
    options.galleryRoot
      ?? (volumeRow && volumeRow.root_path !== '__PENDING_PRIMARY_BOOTSTRAP__' ? volumeRow.root_path : appConfig.galleryRoot)
  );

  // 2. Validate global storage topology for the target gallery root.
  try {
    assertValidStorageTopology(buildAppStorageTopologySnapshot({ galleryRoot: resolvedRoot }));
  } catch (error) {
    throw new LibraryIdentityWriteError(
      'TOPOLOGY_INVALID',
      error instanceof Error ? error.message : 'Storage topology validation failed.'
    );
  }

  // 3. Refuse symlink / junction / non-directory galleryRoot.
  let rootStats: fs.Stats;
  try {
    rootStats = fs.lstatSync(resolvedRoot);
  } catch {
    throw new LibraryIdentityWriteError(
      'TOPOLOGY_INVALID',
      'Target gallery root does not exist or is inaccessible.'
    );
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new LibraryIdentityWriteError(
      'IDENTITY_FILE_UNSAFE_TARGET',
      'Refusing to write library identity file into a symbolic link, junction, or non-directory.'
    );
  }

  // 4. Verify active library identity via preflight (also runs DB-only legacy migration if needed).
  let storedVolumeMeta: StorageVolumeIdentityMeta | null = null;
  if (volumeRow?.identity_meta_json) {
    try {
      storedVolumeMeta = JSON.parse(volumeRow.identity_meta_json) as StorageVolumeIdentityMeta;
    } catch {
      storedVolumeMeta = null;
    }
  }
  const preflight = libraryIdentityService.preflight({
    galleryRoot: resolvedRoot,
    database,
    ...(volumeRow ? { volumeId: volumeRow.id, volumeUuid: volumeRow.volume_uuid, isPrimary: volumeRow.is_primary === 1, storedVolumeMeta } : {})
  });
  const isSecondaryVolume = Boolean(volumeRow && volumeRow.is_primary === 0);
  if (preflight.state === 'uninitialized' && !isSecondaryVolume) {
    throw new LibraryIdentityWriteError(
      'IDENTITY_UNINITIALIZED',
      'Library has no indexed records yet; scan the library before writing an on-disk identity file.'
    );
  }
  if (preflight.state !== 'verified' && !(isSecondaryVolume && preflight.state === 'uninitialized')) {
    throw new LibraryIdentityWriteError(
      preflight.identityFileStatus === 'mismatch' || preflight.identityFileStatus === 'malformed'
        ? 'IDENTITY_FILE_MISMATCH'
        : 'IDENTITY_NOT_VERIFIED',
      preflight.detail ?? preflight.sanitizedReason ?? `Library identity is not verified (${preflight.state}).`
    );
  }

  const stored = readStoredLibraryIdentity(database);
  if (stored.status !== 'valid') {
    throw new LibraryIdentityWriteError(
      'IDENTITY_UNINITIALIZED',
      'Persisted library.identity.v1 metadata is unavailable or malformed.'
    );
  }

  if (!isSecondaryVolume && !areGalleryRootsEquivalent(stored.record.canonicalRoot, resolvedRoot)) {
    throw new LibraryIdentityWriteError(
      'IDENTITY_NOT_VERIFIED',
      'Target gallery root does not match the persisted canonical library root.'
    );
  }

  // 5. Inspect existing target file (refuse symlinks/directories/mismatched files).
  const targetPath = path.join(resolvedRoot, LIBRARY_IDENTITY_FILE_NAME);
  const existingFile = readLibraryIdentityFile(resolvedRoot);
  if (existingFile.present) {
    if (!existingFile.valid) {
      throw new LibraryIdentityWriteError(
        'IDENTITY_FILE_UNSAFE_TARGET',
        existingFile.error
      );
    }
    if (existingFile.payload.libraryId !== stored.record.libraryId) {
      throw new LibraryIdentityWriteError(
        'IDENTITY_FILE_MISMATCH',
        'Existing .cosgallery-library-identity.json belongs to a different library.'
      );
    }
    if (
      existingFile.payload.version === 2
      && effectiveVolumeUuid
      && existingFile.payload.volumeUuid !== effectiveVolumeUuid
    ) {
      throw new LibraryIdentityWriteError(
        'IDENTITY_FILE_MISMATCH',
        'Existing v2 .cosgallery-library-identity.json belongs to a different storage volume.'
      );
    }
    const needsV1ToV2Upgrade = targetVersion === 2 && existingFile.payload.version === 1 && !isSecondaryVolume;
    if (!needsV1ToV2Upgrade) {
      return {
        written: false,
        alreadyExisted: true,
        version: existingFile.payload.version,
        libraryId: stored.record.libraryId,
        ...(existingFile.payload.version === 2 ? { volumeUuid: existingFile.payload.volumeUuid } : {}),
        createdAt: existingFile.payload.createdAt,
        fileName: LIBRARY_IDENTITY_FILE_NAME,
        filePath: targetPath
      };
    }
  }

  // 6. Atomic write via exclusive temp file + fsync + rename (refuses symlink targets).
  const payload: LibraryIdentityFilePayload =
    targetVersion === 2
      ? {
          version: 2,
          libraryId: stored.record.libraryId,
          volumeUuid: effectiveVolumeUuid!,
          createdAt: stored.record.createdAt
        }
      : {
          version: 1,
          libraryId: stored.record.libraryId,
          createdAt: stored.record.createdAt
        };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tempPath = path.join(
    resolvedRoot,
    `${LIBRARY_IDENTITY_FILE_NAME}.tmp.${process.pid}.${randomUUID()}`
  );

  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644);
    fs.writeFileSync(fd, serialized, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    // Final TOCTOU safety check on parent root and target path before rename.
    const recheckRoot = fs.lstatSync(resolvedRoot);
    if (recheckRoot.isSymbolicLink() || !recheckRoot.isDirectory()) {
      throw new LibraryIdentityWriteError(
        'IDENTITY_FILE_UNSAFE_TARGET',
        'Target gallery root changed to an unsafe link before atomic rename.'
      );
    }
    try {
      const targetStat = fs.lstatSync(targetPath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        throw new LibraryIdentityWriteError(
          'IDENTITY_FILE_UNSAFE_TARGET',
          'Refusing to overwrite a symlink or non-regular target at the identity file path.'
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null | undefined)?.code !== 'ENOENT') {
        throw error;
      }
    }

    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error during cleanup.
      }
    }
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup error if temp file was never created or already moved.
    }
    throw error;
  }

  if (volumeRow && targetVersion === 2 && tableExists(database, 'storage_volumes')) {
    const nextMeta: StorageVolumeIdentityMeta = {
      ...(storedVolumeMeta ?? {}),
      anchorVersion: 2
    };
    database
      .prepare('UPDATE storage_volumes SET identity_meta_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(JSON.stringify(nextMeta), volumeRow.id);
  }

  return {
    written: true,
    alreadyExisted: false,
    version: payload.version,
    libraryId: payload.libraryId,
    ...(payload.version === 2 ? { volumeUuid: payload.volumeUuid } : {}),
    createdAt: payload.createdAt,
    fileName: LIBRARY_IDENTITY_FILE_NAME,
    filePath: targetPath
  };
}
