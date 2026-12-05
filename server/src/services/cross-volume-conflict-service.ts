import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  normalizeCreatorFolderOccupationKey,
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID
} from '../db/storage-volume-bootstrap.js';
import { matchesExcludedFolder } from '../utils/excluded-folder-rules.js';
import { sanitizeHostPathsInMessage } from '../utils/path-sanitization.js';
import { isHiddenPath, matchesRelativeRoot, normalizePath } from '../utils/path-utils.js';
import type { VolumeRuntimeInfo } from './volume-registry-service.js';

export type CrossVolumeCreatorConflictKind =
  | 'CROSS_VOLUME_DUPLICATE_CREATOR'
  | 'REBIND_CANDIDATE_CONFIRMED_ABSENT'
  | 'REBIND_CANDIDATE_SOURCE_OFFLINE'
  | 'CROSS_VOLUME_SOURCE_UNREADABLE';

export type VolumeEnumerationStatus = 'enumerated' | 'offline' | 'read_error';

export interface CrossVolumeEnumerationFailure {
  volumeId: number;
  volumeUuid: string;
  volumeSlug: string;
  volumeDisplayName: string;
  code: string | null;
  message: string;
}

export interface CrossVolumeCreatorConflictEntry {
  kind: CrossVolumeCreatorConflictKind;
  occupationKey: string;
  folderName: string;
  ownerVolumeId: number | null;
  ownerVolumeSlug: string | null;
  ownerVolumeDisplayName: string | null;
  ownerFolderId: number | null;
  ownerFolderPath: string | null;
  targetVolumeIds: number[];
  targetVolumeSlugs: string[];
  targetVolumeDisplayNames: string[];
  message: string;
}

export interface CrossVolumePreflightReport {
  conflicts: CrossVolumeCreatorConflictEntry[];
  duplicateConflicts: CrossVolumeCreatorConflictEntry[];
  rebindCandidates: CrossVolumeCreatorConflictEntry[];
  /** Occupation keys protected from owner soft-delete and target duplicate creation. */
  protectedOccupationKeys: Set<string>;
  /** Occupation keys present on >= 2 online volumes simultaneously (Scenario A) or blocked by unreadable source. */
  duplicateOccupationKeys: Set<string>;
  /** Per-volume enumerated top-level directory names keyed by occupationKey (only populated for 'enumerated' volumes). */
  diskTopLevelByVolumeId: Map<number, Map<string, string>>;
  /** Explicit three-state enumeration evidence per volume (R2-05): PRESENT/ABSENT proof requires 'enumerated'. */
  enumerationStatusByVolumeId: Map<number, VolumeEnumerationStatus>;
  /** Online volumes whose root directory enumeration threw an I/O or permission error. */
  enumerationFailures: CrossVolumeEnumerationFailure[];
}

export class CrossVolumeDuplicateCreatorError extends Error {
  readonly status = 409 as const;
  readonly code = 'CROSS_VOLUME_DUPLICATE_CREATOR' as const;

  constructor(
    readonly conflicts: CrossVolumeCreatorConflictEntry[],
    message?: string
  ) {
    const names = conflicts
      .slice(0, 5)
      .map((entry) => entry.folderName)
      .join(', ');
    super(
      message
        ?? `Duplicate creator directory detected simultaneously across multiple online storage volumes (${names}); remove the duplicate copy before scanning.`
    );
    this.name = 'CrossVolumeDuplicateCreatorError';
  }

  toResponseBody(): {
    ok: false;
    code: 'CROSS_VOLUME_DUPLICATE_CREATOR';
    message: string;
    conflicts: CrossVolumeCreatorConflictEntry[];
  } {
    return {
      ok: false,
      code: this.code,
      message: this.message,
      conflicts: this.conflicts
    };
  }
}

function foldPathKey(value: string): string {
  const normalized = normalizePath(value);
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized;
}

function loadRemovedPrefixesByVolume(database: DatabaseSync): Map<number, string[]> {
  const byVolume = new Map<number, string[]>();
  if (!tableExists(database, 'work_removal_paths')) {
    return byVolume;
  }
  const hasVolumeCol = tableHasColumn(database, 'work_removal_paths', 'volume_id');
  const rows = (
    hasVolumeCol
      ? database.prepare('SELECT volume_id, relative_path FROM work_removal_paths').all()
      : database.prepare('SELECT 1 AS volume_id, relative_path FROM work_removal_paths').all()
  ) as Array<{ volume_id: number | null; relative_path: string }>;

  for (const row of rows) {
    const volId = row.volume_id ?? PRIMARY_VOLUME_ID;
    const key = foldPathKey(row.relative_path);
    if (!key) continue;
    const list = byVolume.get(volId);
    if (list) {
      list.push(key);
    } else {
      byVolume.set(volId, [key]);
    }
  }
  return byVolume;
}

function isPathRemovedForVolume(relativePath: string, removedPrefixes: string[] | undefined): boolean {
  if (!removedPrefixes || removedPrefixes.length === 0) {
    return false;
  }
  const folded = foldPathKey(relativePath);
  return removedPrefixes.some((prefix) => folded === prefix || folded.startsWith(`${prefix}/`));
}

interface ActiveDbCreatorOwner {
  volumeId: number;
  folderId: number | null;
  folderPath: string;
}

function loadActiveDbCreatorOwners(
  database: DatabaseSync,
  excludedFolderRules: string[],
  removedByVolume: Map<number, string[]>
): Map<string, ActiveDbCreatorOwner> {
  const owners = new Map<string, ActiveDbCreatorOwner>();

  if (tableExists(database, 'folders')) {
    const hasVolumeCol = tableHasColumn(database, 'folders', 'volume_id');
    const folderSql = hasVolumeCol
      ? `SELECT f.id, f.folder_path, f.volume_id
         FROM folders AS f
         WHERE f.role = 'normal'
           AND (
             EXISTS (SELECT 1 FROM images AS i WHERE i.folder_id = f.id AND i.is_deleted = 0)
             OR EXISTS (SELECT 1 FROM posts AS p WHERE p.folder_id = f.id AND p.is_deleted = 0)
             OR EXISTS (
               SELECT 1
               FROM folders AS child
               JOIN images AS ci ON ci.folder_id = child.id
               WHERE child.carousel_owner_folder_id = f.id
                 AND ci.is_deleted = 0
             )
             OR EXISTS (
               SELECT 1
               FROM folders AS child
               JOIN images AS ci ON ci.folder_id = child.id
               WHERE child.story_owner_folder_id = f.id
                 AND ci.is_deleted = 0
             )
           )
         ORDER BY f.id ASC`
      : `SELECT f.id, f.folder_path, 1 AS volume_id
         FROM folders AS f
         WHERE f.role = 'normal'
           AND (
             EXISTS (SELECT 1 FROM images AS i WHERE i.folder_id = f.id AND i.is_deleted = 0)
             OR EXISTS (SELECT 1 FROM posts AS p WHERE p.folder_id = f.id AND p.is_deleted = 0)
           )
         ORDER BY f.id ASC`;
    const rows = database.prepare(folderSql).all() as Array<{
      id: number;
      folder_path: string;
      volume_id: number | null;
    }>;
    for (const row of rows) {
      const normalized = normalizePath(row.folder_path);
      if (!normalized) continue;
      const volumeId = row.volume_id ?? PRIMARY_VOLUME_ID;
      if (
        isHiddenPath(normalized)
        || matchesRelativeRoot(normalized, appConfig.managedGalleryRelativeIgnores)
        || matchesExcludedFolder(normalized, excludedFolderRules)
        || isPathRemovedForVolume(normalized, removedByVolume.get(volumeId))
      ) {
        continue;
      }
      const key = normalizeCreatorFolderOccupationKey(normalized);
      if (!key || owners.has(key)) continue;
      owners.set(key, {
        volumeId,
        folderId: row.id,
        folderPath: normalized
      });
    }
  }

  if (tableExists(database, 'archive_catalog_local_creator_folders')) {
    const hasVolumeCol = tableHasColumn(database, 'archive_catalog_local_creator_folders', 'volume_id');
    const catalogSql = hasVolumeCol
      ? `SELECT volume_id, gallery_folder_id, relative_path
         FROM archive_catalog_local_creator_folders
         WHERE is_active = 1
           AND NOT (COALESCE(match_method, '') = 'manual-admission' AND gallery_folder_id IS NULL)
         ORDER BY id ASC`
      : `SELECT 1 AS volume_id, gallery_folder_id, relative_path
         FROM archive_catalog_local_creator_folders
         WHERE is_active = 1
           AND NOT (COALESCE(match_method, '') = 'manual-admission' AND gallery_folder_id IS NULL)
         ORDER BY id ASC`;
    const rows = database.prepare(catalogSql).all() as Array<{
      volume_id: number | null;
      gallery_folder_id: number | null;
      relative_path: string;
    }>;
    for (const row of rows) {
      const normalized = normalizePath(row.relative_path);
      if (!normalized) continue;
      const volumeId = row.volume_id ?? PRIMARY_VOLUME_ID;
      if (
        isHiddenPath(normalized)
        || matchesRelativeRoot(normalized, appConfig.managedGalleryRelativeIgnores)
        || matchesExcludedFolder(normalized, excludedFolderRules)
        || isPathRemovedForVolume(normalized, removedByVolume.get(volumeId))
      ) {
        continue;
      }
      const key = normalizeCreatorFolderOccupationKey(normalized);
      if (!key || owners.has(key)) continue;
      owners.set(key, {
        volumeId,
        folderId: row.gallery_folder_id,
        folderPath: normalized
      });
    }
  }

  return owners;
}

function createEmptyCrossVolumeReport(): CrossVolumePreflightReport {
  return {
    conflicts: [],
    duplicateConflicts: [],
    rebindCandidates: [],
    protectedOccupationKeys: new Set<string>(),
    duplicateOccupationKeys: new Set<string>(),
    diskTopLevelByVolumeId: new Map<number, Map<string, string>>(),
    enumerationStatusByVolumeId: new Map<number, VolumeEnumerationStatus>(),
    enumerationFailures: []
  };
}

function recordVolumeEnumerationError(
  report: CrossVolumePreflightReport,
  info: VolumeRuntimeInfo,
  rootPath: string,
  error: unknown
): void {
  const errno = error as NodeJS.ErrnoException | null | undefined;
  const code = typeof errno?.code === 'string' && /^[A-Z0-9_]+$/i.test(errno.code)
    ? errno.code.toUpperCase()
    : null;
  const sanitizedDetail = code
    ? 'root directory could not be read.'
    : sanitizeHostPathsInMessage(
        error instanceof Error ? error.message : String(error),
        {
          knownRoots: [rootPath, appConfig.galleryRoot],
          knownRootPlaceholder: '<storage-root>'
        }
      );
  report.enumerationStatusByVolumeId.set(info.volume.id, 'read_error');
  report.enumerationFailures.push({
    volumeId: info.volume.id,
    volumeUuid: info.volume.volume_uuid,
    volumeSlug: info.volume.slug,
    volumeDisplayName: info.volume.display_name,
    code,
    message: `Failed to enumerate storage volume "${info.volume.display_name}"${code ? ` (${code})` : ''}: ${sanitizedDetail}`
  });
}

function recordVolumeDirents(
  report: CrossVolumePreflightReport,
  info: VolumeRuntimeInfo,
  entries: fs.Dirent[],
  excludedFolderRules: string[],
  removedForVol: string[] | undefined,
  diskPresenceByKey: Map<string, Array<{ info: VolumeRuntimeInfo; dirName: string }>>
): void {
  report.enumerationStatusByVolumeId.set(info.volume.id, 'enumerated');
  const perVolumeTopLevel = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      continue;
    }
    const normalized = normalizePath(entry.name);
    if (
      !normalized
      || isHiddenPath(normalized)
      || matchesRelativeRoot(normalized, appConfig.managedGalleryRelativeIgnores)
      || matchesExcludedFolder(normalized, excludedFolderRules)
      || isPathRemovedForVolume(normalized, removedForVol)
    ) {
      continue;
    }
    const key = normalizeCreatorFolderOccupationKey(normalized);
    if (!key) continue;
    if (!perVolumeTopLevel.has(key)) {
      perVolumeTopLevel.set(key, normalized);
    }
    const list = diskPresenceByKey.get(key);
    if (list) {
      if (!list.some((item) => item.info.volume.id === info.volume.id)) {
        list.push({ info, dirName: normalized });
      }
    } else {
      diskPresenceByKey.set(key, [{ info, dirName: normalized }]);
    }
  }
  report.diskTopLevelByVolumeId.set(info.volume.id, perVolumeTopLevel);
}

function finalizeCrossVolumeReport(
  report: CrossVolumePreflightReport,
  options: {
    database: DatabaseSync;
    volumes: VolumeRuntimeInfo[];
    excludedFolderRules: string[];
  },
  removedByVolume: Map<number, string[]>,
  diskPresenceByKey: Map<string, Array<{ info: VolumeRuntimeInfo; dirName: string }>>
): CrossVolumePreflightReport {
  const volumeById = new Map<number, VolumeRuntimeInfo>();
  for (const info of options.volumes) {
    volumeById.set(info.volume.id, info);
  }

  const activeOwners = loadActiveDbCreatorOwners(options.database, options.excludedFolderRules, removedByVolume);

  // Fail-closed: protect every active creator owned by a volume whose enumeration failed
  // so neither the unreadable owner nor any sibling volume can soft-delete or duplicate them.
  if (report.enumerationFailures.length > 0) {
    const failedVolumeIds = new Set(report.enumerationFailures.map((entry) => entry.volumeId));
    for (const [occupationKey, owner] of activeOwners.entries()) {
      if (failedVolumeIds.has(owner.volumeId)) {
        report.protectedOccupationKeys.add(occupationKey);
      }
    }
  }

  for (const [occupationKey, presenceList] of [...diskPresenceByKey.entries()].sort((a, b) =>
    a[0].localeCompare(b[0])
  )) {
    const dbOwner = activeOwners.get(occupationKey) ?? null;
    const ownerInfo = dbOwner ? (volumeById.get(dbOwner.volumeId) ?? null) : null;

    if (presenceList.length >= 2) {
      const sortedPresence = [...presenceList].sort(
        (a, b) => a.info.volume.sort_order - b.info.volume.sort_order || a.info.volume.id - b.info.volume.id
      );
      const folderName = dbOwner?.folderPath ?? sortedPresence[0]!.dirName;
      const targetNames = sortedPresence.map((item) => item.info.volume.display_name);
      const entry: CrossVolumeCreatorConflictEntry = {
        kind: 'CROSS_VOLUME_DUPLICATE_CREATOR',
        occupationKey,
        folderName,
        ownerVolumeId: dbOwner?.volumeId ?? null,
        ownerVolumeSlug: ownerInfo?.volume.slug ?? null,
        ownerVolumeDisplayName: ownerInfo?.volume.display_name ?? null,
        ownerFolderId: dbOwner?.folderId ?? null,
        ownerFolderPath: dbOwner?.folderPath ?? null,
        targetVolumeIds: sortedPresence.map((item) => item.info.volume.id),
        targetVolumeSlugs: sortedPresence.map((item) => item.info.volume.slug),
        targetVolumeDisplayNames: targetNames,
        message: `Creator directory "${folderName}" exists simultaneously on multiple online storage volumes (${targetNames.join(', ')}); remove the duplicate copy before scanning.`
      };
      report.conflicts.push(entry);
      report.duplicateConflicts.push(entry);
      report.protectedOccupationKeys.add(occupationKey);
      report.duplicateOccupationKeys.add(occupationKey);
      continue;
    }

    if (presenceList.length === 1 && dbOwner) {
      const target = presenceList[0]!;
      if (target.info.volume.id === dbOwner.volumeId) {
        continue;
      }

      const ownerEnumStatus = report.enumerationStatusByVolumeId.get(dbOwner.volumeId) ?? 'offline';
      const ownerLabel = ownerInfo?.volume.display_name ?? `Volume #${dbOwner.volumeId}`;
      const targetLabel = target.info.volume.display_name;

      if (ownerEnumStatus === 'read_error') {
        const entry: CrossVolumeCreatorConflictEntry = {
          kind: 'CROSS_VOLUME_SOURCE_UNREADABLE',
          occupationKey,
          folderName: target.dirName,
          ownerVolumeId: dbOwner.volumeId,
          ownerVolumeSlug: ownerInfo?.volume.slug ?? null,
          ownerVolumeDisplayName: ownerInfo?.volume.display_name ?? null,
          ownerFolderId: dbOwner.folderId,
          ownerFolderPath: dbOwner.folderPath,
          targetVolumeIds: [target.info.volume.id],
          targetVolumeSlugs: [target.info.volume.slug],
          targetVolumeDisplayNames: [targetLabel],
          message: `Creator directory "${dbOwner.folderPath}" belongs to "${ownerLabel}" whose root could not be enumerated (I/O or permission error), while "${targetLabel}" contains a matching directory; protected fail-closed without claiming source absence.`
        };
        report.conflicts.push(entry);
        report.protectedOccupationKeys.add(occupationKey);
        report.duplicateOccupationKeys.add(occupationKey);
        continue;
      }

      const kind: CrossVolumeCreatorConflictKind =
        ownerEnumStatus === 'enumerated'
          ? 'REBIND_CANDIDATE_CONFIRMED_ABSENT'
          : 'REBIND_CANDIDATE_SOURCE_OFFLINE';
      const message =
        ownerEnumStatus === 'enumerated'
          ? `Creator directory "${dbOwner.folderPath}" disappeared from online volume "${ownerLabel}" and appeared on "${targetLabel}"; protected from soft-delete and duplicate indexing pending safe creator rebind.`
          : `Creator directory "${dbOwner.folderPath}" belongs to offline/unavailable volume "${ownerLabel}" but appeared on online volume "${targetLabel}"; skipped duplicate indexing pending safe creator rebind.`;

      const entry: CrossVolumeCreatorConflictEntry = {
        kind,
        occupationKey,
        folderName: target.dirName,
        ownerVolumeId: dbOwner.volumeId,
        ownerVolumeSlug: ownerInfo?.volume.slug ?? null,
        ownerVolumeDisplayName: ownerInfo?.volume.display_name ?? null,
        ownerFolderId: dbOwner.folderId,
        ownerFolderPath: dbOwner.folderPath,
        targetVolumeIds: [target.info.volume.id],
        targetVolumeSlugs: [target.info.volume.slug],
        targetVolumeDisplayNames: [targetLabel],
        message
      };
      report.conflicts.push(entry);
      report.rebindCandidates.push(entry);
      report.protectedOccupationKeys.add(occupationKey);
    }
  }

  return report;
}

/**
 * Phase 0 cross-volume duplicate creator and manual-move rebind candidate detection (RFC §5.3).
 * Synchronous, uncached, fail-closed inspection used by formal scan gates & admin preflights.
 */
export function detectCrossVolumeCreatorConflicts(options: {
  database: DatabaseSync;
  volumes: VolumeRuntimeInfo[];
  excludedFolderRules: string[];
}): CrossVolumePreflightReport {
  const report = createEmptyCrossVolumeReport();

  if (options.volumes.length <= 1) {
    for (const info of options.volumes) {
      report.enumerationStatusByVolumeId.set(info.volume.id, info.online ? 'enumerated' : 'offline');
    }
    return report;
  }

  const removedByVolume = loadRemovedPrefixesByVolume(options.database);
  const diskPresenceByKey = new Map<string, Array<{ info: VolumeRuntimeInfo; dirName: string }>>();

  for (const info of options.volumes) {
    if (!info.online) {
      report.enumerationStatusByVolumeId.set(info.volume.id, 'offline');
      continue;
    }
    const rootPath =
      info.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
        ? appConfig.galleryRoot
        : info.volume.root_path;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rootPath, { withFileTypes: true });
    } catch (error) {
      recordVolumeEnumerationError(report, info, rootPath, error);
      continue;
    }
    recordVolumeDirents(
      report,
      info,
      entries,
      options.excludedFolderRules,
      removedByVolume.get(info.volume.id),
      diskPresenceByKey
    );
  }

  return finalizeCrossVolumeReport(report, options, removedByVolume, diskPresenceByKey);
}

/**
 * Non-blocking async cross-volume conflict detection using `fs.promises.readdir` (C6-07)
 * so slow or sleeping USB drives never block the Node.js event loop during status polling.
 */
export async function detectCrossVolumeCreatorConflictsAsync(options: {
  database: DatabaseSync;
  volumes: VolumeRuntimeInfo[];
  excludedFolderRules: string[];
}): Promise<CrossVolumePreflightReport> {
  const report = createEmptyCrossVolumeReport();

  if (options.volumes.length <= 1) {
    for (const info of options.volumes) {
      report.enumerationStatusByVolumeId.set(info.volume.id, info.online ? 'enumerated' : 'offline');
    }
    return report;
  }

  const removedByVolume = loadRemovedPrefixesByVolume(options.database);
  const diskPresenceByKey = new Map<string, Array<{ info: VolumeRuntimeInfo; dirName: string }>>();

  await Promise.all(
    options.volumes.map(async (info) => {
      if (!info.online) {
        report.enumerationStatusByVolumeId.set(info.volume.id, 'offline');
        return;
      }
      const rootPath =
        info.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
          ? appConfig.galleryRoot
          : info.volume.root_path;
      let entries: fs.Dirent[];
      try {
        entries = await fsPromises.readdir(rootPath, { withFileTypes: true });
      } catch (error) {
        recordVolumeEnumerationError(report, info, rootPath, error);
        return;
      }
      recordVolumeDirents(
        report,
        info,
        entries,
        options.excludedFolderRules,
        removedByVolume.get(info.volume.id),
        diskPresenceByKey
      );
    })
  );

  return finalizeCrossVolumeReport(report, options, removedByVolume, diskPresenceByKey);
}

export interface CrossVolumeStatusCounts {
  pendingRebindCandidatesCount: number;
  crossVolumeConflictsCount: number;
}

const CROSS_VOLUME_STATUS_CACHE_TTL_MS = 15_000;

interface CrossVolumeStatusCacheEntry {
  key: string;
  counts: CrossVolumeStatusCounts;
  updatedAt: number;
  inFlight: Promise<CrossVolumeStatusCounts> | null;
}

let crossVolumeStatusCache: CrossVolumeStatusCacheEntry | null = null;

function buildCrossVolumeStatusCacheKey(
  dbGeneration: number,
  volumes: readonly VolumeRuntimeInfo[],
  excludedFolderRules: readonly string[]
): string {
  const volPart = volumes
    .map((v) => `${v.volume.id}:${v.volume.is_enabled}:${v.state}:${v.volume.root_path}`)
    .join('|');
  const rulesPart = excludedFolderRules.join('\u0000');
  return `${dbGeneration}#${volPart}#${rulesPart}`;
}

/**
 * Non-blocking, single-flight TTL cached conflict summary for `GET /api/status` (C6-07).
 * NEVER runs synchronous `fs.readdirSync` on the HTTP request thread; refreshes in the background
 * via `fs.promises.readdir` at most once per TTL window per volume/DB generation fingerprint.
 * Formal scans (`scanner-service.ts` Phase 0) do NOT use this cache and remain 100% real-time.
 */
export function getCachedCrossVolumeStatusCounts(options: {
  database: DatabaseSync;
  dbGeneration: number;
  volumes: VolumeRuntimeInfo[];
  excludedFolderRules: string[];
  ttlMs?: number;
}): CrossVolumeStatusCounts {
  if (options.volumes.length <= 1) {
    return { pendingRebindCandidatesCount: 0, crossVolumeConflictsCount: 0 };
  }

  const now = Date.now();
  const ttlMs = options.ttlMs ?? CROSS_VOLUME_STATUS_CACHE_TTL_MS;
  const key = buildCrossVolumeStatusCacheKey(options.dbGeneration, options.volumes, options.excludedFolderRules);

  if (
    crossVolumeStatusCache
    && crossVolumeStatusCache.key === key
    && now - crossVolumeStatusCache.updatedAt < ttlMs
  ) {
    return crossVolumeStatusCache.counts;
  }

  const fallbackCounts: CrossVolumeStatusCounts =
    crossVolumeStatusCache && crossVolumeStatusCache.key === key
      ? crossVolumeStatusCache.counts
      : { pendingRebindCandidatesCount: 0, crossVolumeConflictsCount: 0 };

  if (!crossVolumeStatusCache || crossVolumeStatusCache.key !== key) {
    crossVolumeStatusCache = {
      key,
      counts: fallbackCounts,
      updatedAt: 0,
      inFlight: null
    };
  }

  const entry = crossVolumeStatusCache;
  if (!entry.inFlight) {
    const dbRef = options.database;
    const volsCopy = [...options.volumes];
    const rulesCopy = [...options.excludedFolderRules];
    const refreshPromise = detectCrossVolumeCreatorConflictsAsync({
      database: dbRef,
      volumes: volsCopy,
      excludedFolderRules: rulesCopy
    })
      .then((report) => {
        const nextCounts: CrossVolumeStatusCounts = {
          pendingRebindCandidatesCount: report.rebindCandidates.length,
          crossVolumeConflictsCount: report.duplicateConflicts.length
        };
        if (crossVolumeStatusCache === entry) {
          entry.counts = nextCounts;
          entry.updatedAt = Date.now();
        }
        return nextCounts;
      })
      .catch(() => fallbackCounts)
      .finally(() => {
        if (crossVolumeStatusCache === entry) {
          entry.inFlight = null;
        }
      });
    entry.inFlight = refreshPromise;
  }

  return entry.counts;
}

export function invalidateCrossVolumeStatusCache(): void {
  crossVolumeStatusCache = null;
}

export async function awaitCrossVolumeStatusRefreshForTest(): Promise<CrossVolumeStatusCounts | null> {
  const inflight = crossVolumeStatusCache?.inFlight;
  if (inflight) {
    return inflight;
  }
  return crossVolumeStatusCache?.counts ?? null;
}
