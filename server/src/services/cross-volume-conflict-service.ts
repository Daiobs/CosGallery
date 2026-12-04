import fs from 'node:fs';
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

/**
 * Phase 0 cross-volume duplicate creator and manual-move rebind candidate detection (RFC §5.3).
 * Pure read-only inspection across all online volumes vs DB active owners (both online and offline).
 */
export function detectCrossVolumeCreatorConflicts(options: {
  database: DatabaseSync;
  volumes: VolumeRuntimeInfo[];
  excludedFolderRules: string[];
}): CrossVolumePreflightReport {
  const empty: CrossVolumePreflightReport = {
    conflicts: [],
    duplicateConflicts: [],
    rebindCandidates: [],
    protectedOccupationKeys: new Set<string>(),
    duplicateOccupationKeys: new Set<string>(),
    diskTopLevelByVolumeId: new Map<number, Map<string, string>>(),
    enumerationStatusByVolumeId: new Map<number, VolumeEnumerationStatus>(),
    enumerationFailures: []
  };

  if (options.volumes.length <= 1) {
    for (const info of options.volumes) {
      empty.enumerationStatusByVolumeId.set(info.volume.id, info.online ? 'enumerated' : 'offline');
    }
    return empty;
  }

  const volumeById = new Map<number, VolumeRuntimeInfo>();
  for (const info of options.volumes) {
    volumeById.set(info.volume.id, info);
  }

  const removedByVolume = loadRemovedPrefixesByVolume(options.database);
  const diskPresenceByKey = new Map<string, Array<{ info: VolumeRuntimeInfo; dirName: string }>>();

  for (const info of options.volumes) {
    if (!info.online) {
      empty.enumerationStatusByVolumeId.set(info.volume.id, 'offline');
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
      // Three-state evidence (R2-05) & host-path redaction (R3-02): an online volume whose
      // root cannot be enumerated is UNKNOWN ('read_error'), NEVER treated as empty or
      // CONFIRMED_ABSENT, and its diagnostic message must never expose raw host absolute paths.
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
      empty.enumerationStatusByVolumeId.set(info.volume.id, 'read_error');
      empty.enumerationFailures.push({
        volumeId: info.volume.id,
        volumeUuid: info.volume.volume_uuid,
        volumeSlug: info.volume.slug,
        volumeDisplayName: info.volume.display_name,
        code,
        message: `Failed to enumerate storage volume "${info.volume.display_name}"${code ? ` (${code})` : ''}: ${sanitizedDetail}`
      });
      continue;
    }

    empty.enumerationStatusByVolumeId.set(info.volume.id, 'enumerated');
    const perVolumeTopLevel = new Map<string, string>();
    const removedForVol = removedByVolume.get(info.volume.id);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        continue;
      }
      const normalized = normalizePath(entry.name);
      if (
        !normalized
        || isHiddenPath(normalized)
        || matchesRelativeRoot(normalized, appConfig.managedGalleryRelativeIgnores)
        || matchesExcludedFolder(normalized, options.excludedFolderRules)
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
    empty.diskTopLevelByVolumeId.set(info.volume.id, perVolumeTopLevel);
  }

  const activeOwners = loadActiveDbCreatorOwners(options.database, options.excludedFolderRules, removedByVolume);

  // Fail-closed: protect every active creator owned by a volume whose enumeration failed
  // so neither the unreadable owner nor any sibling volume can soft-delete or duplicate them.
  if (empty.enumerationFailures.length > 0) {
    const failedVolumeIds = new Set(empty.enumerationFailures.map((entry) => entry.volumeId));
    for (const [occupationKey, owner] of activeOwners.entries()) {
      if (failedVolumeIds.has(owner.volumeId)) {
        empty.protectedOccupationKeys.add(occupationKey);
      }
    }
  }

  for (const [occupationKey, presenceList] of [...diskPresenceByKey.entries()].sort((a, b) =>
    a[0].localeCompare(b[0])
  )) {
    const dbOwner = activeOwners.get(occupationKey) ?? null;
    const ownerInfo = dbOwner ? (volumeById.get(dbOwner.volumeId) ?? null) : null;

    if (presenceList.length >= 2) {
      // Scenario A: Same creator directory exists simultaneously on >= 2 online volumes.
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
      empty.conflicts.push(entry);
      empty.duplicateConflicts.push(entry);
      empty.protectedOccupationKeys.add(occupationKey);
      empty.duplicateOccupationKeys.add(occupationKey);
      continue;
    }

    if (presenceList.length === 1 && dbOwner) {
      const target = presenceList[0]!;
      if (target.info.volume.id === dbOwner.volumeId) {
        continue;
      }

      const ownerEnumStatus = empty.enumerationStatusByVolumeId.get(dbOwner.volumeId) ?? 'offline';
      const ownerLabel = ownerInfo?.volume.display_name ?? `Volume #${dbOwner.volumeId}`;
      const targetLabel = target.info.volume.display_name;

      if (ownerEnumStatus === 'read_error') {
        // Owner volume is online in registry, but Phase-0 enumeration failed with I/O/permission error.
        // Never classify as CONFIRMED_ABSENT; protect from both duplicate creation and soft-delete.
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
        empty.conflicts.push(entry);
        empty.protectedOccupationKeys.add(occupationKey);
        empty.duplicateOccupationKeys.add(occupationKey);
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
      empty.conflicts.push(entry);
      empty.rebindCandidates.push(entry);
      empty.protectedOccupationKeys.add(occupationKey);
    }
  }

  return empty;
}
