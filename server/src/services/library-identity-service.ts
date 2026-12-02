import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import {
  EXCLUDED_FOLDERS_SETTING_KEY,
  LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
  LIBRARY_REBUILD_REQUIRED_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { databaseManager } from '../db/database.js';
import { resolvePersistenceMode } from '../db/database-open-guard.js';
import {
  getEffectiveExcludedFolderRules,
  matchesExcludedFolder,
  parseExcludedFolderRulesFromSetting
} from '../utils/excluded-folder-rules.js';
import { isHiddenPath, matchesRelativeRoot, normalizePath } from '../utils/path-utils.js';
import { storageService } from './storage-service.js';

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

export interface LibraryIdentityPreflightResult {
  state: LibraryIdentityState;
  blocking: boolean;
  reasonCode: LibraryIdentityReasonCode | null;
  sanitizedReason: string | null;
  detail: string | null;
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
}

const MAX_SAMPLED_SUBFOLDER_ANCHORS = 24;

function foldPathKey(value: string): string {
  const normalized = normalizePath(value);
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized;
}

function normalizeRootForComparison(rootPath: string): string {
  return foldPathKey(path.resolve(rootPath));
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

function listRemovedRelativePaths(database: DatabaseSync): string[] {
  if (!tableExists(database, 'work_removal_paths')) {
    return [];
  }
  const rows = database
    .prepare('SELECT relative_path FROM work_removal_paths')
    .all() as Array<{ relative_path: string }>;
  return rows.map((row) => foldPathKey(row.relative_path)).filter(Boolean);
}

function listPendingRemovalMetadata(database: DatabaseSync): {
  count: number;
  workPaths: Set<string>;
  topLevelNames: Map<string, string>;
} {
  if (!tableExists(database, 'removal_operations')) {
    return { count: 0, workPaths: new Set(), topLevelNames: new Map() };
  }
  const rows = database
    .prepare(
      `SELECT payload_json
       FROM removal_operations
       WHERE kind = 'work'
         AND mode = 'permanent'
         AND state IN ('executing', 'committed', 'cleanup_pending', 'recovery_pending')`
    )
    .all() as Array<{ payload_json: string }>;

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

function listCatalogLocalCreatorTopLevelNames(database: DatabaseSync): Map<string, string> {
  const names = new Map<string, string>();
  if (!tableExists(database, 'archive_catalog_local_creator_folders')) {
    return names;
  }
  const rows = database
    .prepare('SELECT folder_name FROM archive_catalog_local_creator_folders WHERE is_active = 1')
    .all() as Array<{ folder_name: string }>;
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
    try {
      perDb.delete(foldPathKey(fs.realpathSync.native(path.resolve(galleryRoot))));
    } catch {
      perDb.delete(foldPathKey(path.resolve(galleryRoot)));
    }
  }

  /**
   * Pure read-only identity preflight for GALLERY_ROOT (Q1=A: writes zero files, zero mkdirSync).
   * Prevents wrong-disk, empty-mount, symlink-root, same-path swap, unverified, and unvalidated-relocation runs from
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

    // 1. Read-only filesystem verification (zero mkdirSync).
    let rootStats: fs.BigIntStats;
    try {
      rootStats = fs.lstatSync(resolvedRoot, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return {
        ...baseResult,
        state: 'missing_root',
        blocking: true,
        reasonCode: 'LIBRARY_ROOT_MISSING',
        sanitizedReason: formatSanitizedLibraryIdentityReason('missing_root'),
        detail: `Library root is missing or inaccessible${code ? ` (${code})` : ''}.`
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
      rootRealPath = fs.realpathSync.native(resolvedRoot);
      rootEntries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return {
        ...baseResult,
        state: 'missing_root',
        blocking: true,
        reasonCode: 'LIBRARY_ROOT_MISSING',
        sanitizedReason: formatSanitizedLibraryIdentityReason('missing_root'),
        detail: `Library root could not be read${code ? ` (${code})` : ''}.`
      };
    }

    baseResult.galleryRootRealPath = rootRealPath;

    if (options.skipDatabaseCheck) {
      return {
        ...baseResult,
        detail: 'Database identity check was skipped; library root identity remains unverified.'
      };
    }

    // 2. Resolve database handle without opening if persistence is blocked.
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
      return this.evaluateWithDatabase(database, resolvedRoot, rootRealPath, rootStats, rootEntries, baseResult);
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
    baseResult: LibraryIdentityPreflightResult
  ): LibraryIdentityPreflightResult {
    if (!tableExists(database, 'folders')) {
      return {
        ...baseResult,
        detail: 'Required library schema tables are absent; library root identity could not be verified.'
      };
    }

    const excludedRules = getEffectiveExcludedFolderRules({
      envRules: appConfig.galleryExcludedFolders,
      customRules: parseExcludedFolderRulesFromSetting(readAppSetting(database, EXCLUDED_FOLDERS_SETTING_KEY))
    });
    const removedPaths = listRemovedRelativePaths(database);
    const pendingRemovals = listPendingRemovalMetadata(database);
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

    // 3. Single combined query for all folders + active flag (collapses two full scans into one).
    const folderRows = database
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
      .all() as Array<{ folder_path: string; is_active: number }>;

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

    // 4. Relocation / rebuild-required gate.
    const rebuildRequired = readAppSetting(database, LIBRARY_REBUILD_REQUIRED_SETTING_KEY) === '1';
    const storedGalleryRoot = readAppSetting(database, LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
    const hasConfiguredRootChange = Boolean(
      storedGalleryRoot
      && normalizeRootForComparison(storedGalleryRoot) !== normalizeRootForComparison(resolvedRoot)
    );
    const hasExistingLibraryEvidence = indexedTopLevelNames.size > 0 || pendingRemovals.count > 0;

    if (rebuildRequired || (hasConfiguredRootChange && hasExistingLibraryEvidence)) {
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

    // 5. Handle zero active folders:
    //    - If pending 2PC removal operations exist (e.g., 1-work library right after commit),
    //      NEVER classify as 'uninitialized'; derive top-level anchors from pending removal
    //      manifests / known folders / active catalog folders and fail closed on empty/wrong disk!
    if (indexedTopLevelNames.size === 0) {
      if (pendingRemovals.count === 0) {
        return {
          ...baseResult,
          state: 'uninitialized',
          blocking: false,
          reasonCode: null,
          sanitizedReason: null,
          detail: null,
          anchorFingerprint: createHash('sha256')
            .update(
              JSON.stringify({
                rootRealPath: foldPathKey(rootRealPath),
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
        for (const [key, name] of listCatalogLocalCreatorTopLevelNames(database).entries()) {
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

      for (const [key, name] of fallbackAnchors.entries()) {
        indexedTopLevelNames.set(key, name);
      }
    }

    baseResult.indexedTopLevelCount = indexedTopLevelNames.size;

    // 6. Content-based identity preflight against known top-level & sampled work folders.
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
        sanitizedReason: formatSanitizedLibraryIdentityReason('topology_invalid'),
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

    // 7. In-session physical root identity check (dev, ino) to detect same-path volume/directory swaps
    //    without writing any marker files to GALLERY_ROOT (Q1=A).
    const physicalKey = foldPathKey(rootRealPath);
    let perDb = this.sessionPhysicalRoots.get(database);
    if (!perDb) {
      perDb = new Map();
      this.sessionPhysicalRoots.set(database, perDb);
    }
    const existingPhysical = perDb.get(physicalKey);
    if (existingPhysical && (existingPhysical.dev !== rootStats.dev || existingPhysical.ino !== rootStats.ino)) {
      return {
        ...baseResult,
        state: 'identity_mismatch',
        blocking: true,
        reasonCode: 'LIBRARY_IDENTITY_MISMATCH',
        sanitizedReason: formatSanitizedLibraryIdentityReason('identity_mismatch'),
        detail: 'Library root physical volume or directory identity changed at the same path during this session.'
      };
    }
    if (!existingPhysical) {
      perDb.set(physicalKey, { dev: rootStats.dev, ino: rootStats.ino });
    }

    const anchorFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          rootRealPath: physicalKey,
          rootDeviceId: rootStats.dev.toString(),
          rootInode: rootStats.ino.toString(),
          matchedTopLevel: [...matchedTopLevelKeys].sort((a, b) => a.localeCompare(b))
        })
      )
      .digest('hex');

    return {
      ...baseResult,
      state: 'verified',
      blocking: false,
      reasonCode: null,
      sanitizedReason: null,
      detail: null,
      anchorFingerprint
    };
  }
}

export const libraryIdentityService = new LibraryIdentityService();
