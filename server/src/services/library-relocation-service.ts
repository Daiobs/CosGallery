import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import {
  ARCHIVE_CATALOG_INBOX_ROOT_SETTING_KEY,
  EXCLUDED_FOLDERS_SETTING_KEY,
  LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
  LIBRARY_IDENTITY_SETTING_KEY,
  LIBRARY_REBUILD_REQUIRED_SETTING_KEY,
  LOCAL_INGEST_SETTINGS_SETTING_KEY,
  PREVIOUS_GALLERY_ROOT_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { databaseManager, withImmediateTransaction } from '../db/database.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import { appSettingsRepository, folderRepository, imageRepository } from '../db/repositories.js';
import type { ImageRecord } from '../types/models.js';
import {
  getEffectiveExcludedFolderRules,
  matchesExcludedFolder,
  parseExcludedFolderRulesFromSetting
} from '../utils/excluded-folder-rules.js';
import { resolveOriginalPath } from '../utils/media-paths.js';
import { isHiddenPath, matchesRelativeRoot, normalizePath, safeJoin } from '../utils/path-utils.js';
import {
  areGalleryRootsEquivalent,
  buildLibraryIdentityRecord,
  canonicalizeGalleryRootReadOnly,
  libraryIdentityService,
  readLibraryIdentityFile,
  readStoredLibraryIdentity
} from './library-identity-service.js';
import { PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME } from './maintenance-operation-lock.js';
import { shutdownCoordinator } from './shutdown-coordinator.js';
import { storageService } from './storage-service.js';
import {
  buildAppStorageTopologySnapshot,
  validateStorageTopology
} from './storage-topology-validator.js';
import {
  computeCanonicalRootKey,
  normalizeVolumeRootPath,
  PRIMARY_VOLUME_ID
} from '../db/storage-volume-bootstrap.js';
import { volumeRegistryService } from './volume-registry-service.js';
import {
  extractSuffixAfterRootPrefix,
  foldPathKey,
  normalizePrefixForMatch,
  rewriteAbsolutePathPrefix,
  rewriteSnapshotJsonPathColumn
} from './volume-rebind-core.js';

const LOCAL_ADMISSION_WAITING_ROOT_SETTING_KEY = 'local-admission.waiting-root.v1';
const DEFAULT_MAX_PREVIEW_FILE_CHECKS = 10_000;

export type LibraryRelocationValidationResult =
  | { status: 'not_needed' }
  | { status: 'validated'; checked: number; missing: number; refreshed: number }
  | { status: 'failed'; checked: number; missing: number; reason: string };

export type RelocationBlockerCode =
  | 'DATABASE_NOT_PERSISTENT_WRITABLE'
  | 'INVALID_TARGET_ROOT'
  | 'STORAGE_TOPOLOGY_INVALID'
  | 'SAME_GALLERY_ROOT'
  | 'NO_INDEXED_LIBRARY'
  | 'LIBRARY_IDENTITY_MALFORMED'
  | 'IDENTITY_FILE_MISMATCH'
  | 'PENDING_REMOVAL_OPERATIONS'
  | 'DELETE_QUARANTINE_JOURNALS_PRESENT'
  | 'ACTIVE_LOCAL_INGEST_JOBS'
  | 'UNFINISHED_ADMISSION_PLANS'
  | 'ACTIVE_REVIEW_SESSIONS'
  | 'ACTIVE_TRASH_RECORDS_EXIST'
  | 'LOCAL_CREATOR_FOLDER_CONFLICT'
  | 'TARGET_MEDIA_MISMATCH'
  | 'MULTI_VOLUME_RELOCATION_UNSUPPORTED';

export interface RelocationBlocker {
  code: RelocationBlockerCode;
  message: string;
  guidance: string;
  details?: Record<string, unknown>;
}

export interface AffectedIngestConfigPath {
  settingKey: string;
  field: string;
  configuredPath: string;
  reason: 'within_old_root' | 'same_old_volume' | 'sibling_of_old_root';
}

export interface RelocationPreviewOptions {
  database?: DatabaseSync;
  oldRoot?: string;
  maxFileChecks?: number;
}

export interface RelocationPreviewSummary {
  indexedFolders: number;
  indexedLocalCreatorFolders: number;
  indexedLocalWorks: number;
  matchedLocalWorks: number;
  missingLocalWorkCount: number;
  indexedImages: number;
  checkedImageCount: number;
  sampled: boolean;
  exactMatchCount: number;
  mtimeDriftOnlyCount: number;
  sizeMismatchCount: number;
  missingFileCount: number;
  extraFolderCount: number;
  affectedActiveTrashCount: number;
  activeMediaTrashCount: number;
  activeWorkTrashCount: number;
  affectedIngestConfigPaths: AffectedIngestConfigPath[];
}

export interface RelocationPreviewResult {
  ok: boolean;
  canApply: boolean;
  planDigest: string;
  libraryId: string | null;
  oldCanonicalRoot: string;
  newCanonicalRoot: string | null;
  blockers: RelocationBlocker[];
  warnings: string[];
  summary: RelocationPreviewSummary;
}

export interface ApplyRelocationOptions extends RelocationPreviewOptions {
  planDigest: string;
  /** Optional test-only hook executed inside the BEGIN IMMEDIATE transaction prior to COMMIT. */
  __beforeCommitForTest?: (database: DatabaseSync) => void;
}

export interface RelocationApplyResult {
  ok: true;
  planDigest: string;
  libraryId: string;
  oldCanonicalRoot: string;
  newCanonicalRoot: string;
  updatedCounts: {
    images: number;
    localCreatorFolders: number;
    localWorks: number;
    workRemovalPaths: number;
    localFulfillments: number;
    mediaFulfillmentAdjustments: number;
  };
  warnings: string[];
  affectedIngestConfigPaths: AffectedIngestConfigPath[];
}

export class LibraryRelocationError extends Error {
  readonly status = 409 as const;

  constructor(
    readonly code:
      | 'PLAN_DIGEST_REQUIRED'
      | 'PLAN_DIGEST_MISMATCH'
      | 'RELOCATION_BLOCKED'
      | 'DATABASE_NOT_PERSISTENT_WRITABLE',
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'LibraryRelocationError';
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

function countQuery(database: DatabaseSync, sql: string, ...params: Array<string | number>): number {
  const row = database.prepare(sql).get(...params) as { count?: number | bigint } | undefined;
  return Number(row?.count ?? 0);
}

function resolveDatabaseForRelocation(options: RelocationPreviewOptions): {
  database: DatabaseSync | null;
  persistentWritable: boolean;
} {
  if (options.database) {
    return {
      database: options.database,
      persistentWritable: isDatabasePersistentFile(options.database)
    };
  }

  const persistentWritable = storageService.isPersistentDatabaseWritable();
  if (!persistentWritable) {
    return { database: null, persistentWritable: false };
  }

  try {
    const database = databaseManager.connection;
    return {
      database,
      persistentWritable: isDatabasePersistentFile(database)
    };
  } catch {
    return { database: null, persistentWritable: false };
  }
}

function resolveOldCanonicalRoot(
  database: DatabaseSync | null,
  explicitOldRoot?: string
): {
  oldCanonicalRoot: string;
  oldRootPrefixes: string[];
  storedLibraryId: string | null;
  storedIdentityMalformed: boolean;
  storedIdentityError: string | null;
} {
  const prefixes = new Map<string, string>();
  const addPrefix = (candidate: string | null | undefined) => {
    if (!candidate || !candidate.trim()) return;
    const rawTrimmed = candidate.trim();
    const rawNormalized = normalizePrefixForMatch(rawTrimmed);
    if (rawNormalized) {
      prefixes.set(foldPathKey(rawNormalized), rawTrimmed);
    }
    if (path.isAbsolute(rawTrimmed)) {
      const canonical = canonicalizeGalleryRootReadOnly(rawTrimmed);
      const canonicalNormalized = normalizePrefixForMatch(canonical);
      if (canonicalNormalized) {
        prefixes.set(foldPathKey(canonicalNormalized), canonical);
      }
    }
  };

  let storedLibraryId: string | null = null;
  let storedIdentityMalformed = false;
  let storedIdentityError: string | null = null;
  let primaryRoot: string | null = explicitOldRoot?.trim() ? explicitOldRoot.trim() : null;

  if (database) {
    const storedIdentity = readStoredLibraryIdentity(database);
    if (storedIdentity.status === 'valid') {
      storedLibraryId = storedIdentity.record.libraryId;
      if (!primaryRoot) {
        primaryRoot = storedIdentity.record.canonicalRoot;
      }
      addPrefix(storedIdentity.record.canonicalRoot);
    } else if (storedIdentity.status === 'malformed') {
      storedIdentityMalformed = true;
      storedIdentityError = storedIdentity.error;
    }

    const lastSuccessfulRoot = readAppSetting(database, LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
    if (lastSuccessfulRoot) {
      if (!primaryRoot) {
        primaryRoot = lastSuccessfulRoot;
      }
      addPrefix(lastSuccessfulRoot);
    }

    if (tableExists(database, 'archive_catalog_local_creator_folders')) {
      const creatorRoots = database
        .prepare('SELECT DISTINCT root_path FROM archive_catalog_local_creator_folders')
        .all() as Array<{ root_path: string }>;
      for (const row of creatorRoots) {
        if (!primaryRoot && row.root_path) {
          primaryRoot = row.root_path;
        }
        if (primaryRoot && row.root_path && areGalleryRootsEquivalent(primaryRoot, row.root_path)) {
          addPrefix(row.root_path);
        }
      }
    }
  }

  if (!primaryRoot) {
    primaryRoot = appConfig.galleryRoot;
  }
  addPrefix(primaryRoot);

  const oldCanonicalRoot = path.isAbsolute(primaryRoot)
    ? canonicalizeGalleryRootReadOnly(primaryRoot)
    : path.resolve(primaryRoot);
  addPrefix(oldCanonicalRoot);

  // Longest prefix first so more specific prefixes match before shorter ones.
  const orderedPrefixes = [...prefixes.values()].sort((left, right) => right.length - left.length);

  return {
    oldCanonicalRoot,
    oldRootPrefixes: orderedPrefixes,
    storedLibraryId,
    storedIdentityMalformed,
    storedIdentityError
  };
}

function collectConfiguredIngestRoots(database: DatabaseSync | null): {
  inboxRoot?: string;
  processingRoot?: string;
  waitingRoot?: string;
  entries: Array<{ settingKey: string; field: string; value: string }>;
} {
  const entries: Array<{ settingKey: string; field: string; value: string }> = [];
  let inboxRoot: string | undefined;
  let processingRoot: string | undefined;
  let waitingRoot: string | undefined;

  if (!database) {
    return { entries };
  }

  const ingestRaw = readAppSetting(database, LOCAL_INGEST_SETTINGS_SETTING_KEY);
  if (ingestRaw) {
    try {
      const parsed = JSON.parse(ingestRaw) as Record<string, unknown>;
      for (const field of ['inboxRoot', 'processingRoot', 'libraryRoot'] as const) {
        const value = parsed[field];
        if (typeof value === 'string' && value.trim().length > 0) {
          entries.push({
            settingKey: LOCAL_INGEST_SETTINGS_SETTING_KEY,
            field,
            value: value.trim()
          });
          if (field === 'inboxRoot' && path.isAbsolute(value.trim())) {
            inboxRoot = value.trim();
          } else if (field === 'processingRoot' && path.isAbsolute(value.trim())) {
            processingRoot = value.trim();
          }
        }
      }
    } catch {
      // Ignore malformed legacy settings JSON.
    }
  }

  const archiveInboxRaw = readAppSetting(database, ARCHIVE_CATALOG_INBOX_ROOT_SETTING_KEY);
  if (archiveInboxRaw && archiveInboxRaw.trim().length > 0) {
    entries.push({
      settingKey: ARCHIVE_CATALOG_INBOX_ROOT_SETTING_KEY,
      field: 'inboxRoot',
      value: archiveInboxRaw.trim()
    });
    if (!inboxRoot && path.isAbsolute(archiveInboxRaw.trim())) {
      inboxRoot = archiveInboxRaw.trim();
    }
  }

  const waitingRaw = readAppSetting(database, LOCAL_ADMISSION_WAITING_ROOT_SETTING_KEY);
  if (waitingRaw && waitingRaw.trim().length > 0) {
    entries.push({
      settingKey: LOCAL_ADMISSION_WAITING_ROOT_SETTING_KEY,
      field: 'waitingRoot',
      value: waitingRaw.trim()
    });
    if (path.isAbsolute(waitingRaw.trim())) {
      waitingRoot = waitingRaw.trim();
    }
  }

  return { inboxRoot, processingRoot, waitingRoot, entries };
}

function classifyAffectedIngestConfigPaths(
  entries: ReadonlyArray<{ settingKey: string; field: string; value: string }>,
  oldCanonicalRoot: string,
  newCanonicalRoot: string | null
): AffectedIngestConfigPath[] {
  const affected: AffectedIngestConfigPath[] = [];
  const oldFolded = foldPathKey(normalizePrefixForMatch(oldCanonicalRoot));
  const oldVolume = foldPathKey(path.parse(oldCanonicalRoot).root);
  const oldParent = foldPathKey(normalizePrefixForMatch(path.dirname(oldCanonicalRoot)));
  const newVolume = newCanonicalRoot ? foldPathKey(path.parse(newCanonicalRoot).root) : null;
  const newParent = newCanonicalRoot
    ? foldPathKey(normalizePrefixForMatch(path.dirname(newCanonicalRoot)))
    : null;

  for (const entry of entries) {
    if (!path.isAbsolute(entry.value)) {
      continue;
    }
    const canonicalEntry = canonicalizeGalleryRootReadOnly(entry.value);
    const foldedEntry = foldPathKey(normalizePrefixForMatch(canonicalEntry));

    if (foldedEntry === oldFolded || foldedEntry.startsWith(`${oldFolded}/`)) {
      affected.push({
        settingKey: entry.settingKey,
        field: entry.field,
        configuredPath: entry.value,
        reason: 'within_old_root'
      });
      continue;
    }

    const entryVolume = foldPathKey(path.parse(canonicalEntry).root);
    if (newVolume && oldVolume && oldVolume !== newVolume && entryVolume === oldVolume) {
      affected.push({
        settingKey: entry.settingKey,
        field: entry.field,
        configuredPath: entry.value,
        reason: 'same_old_volume'
      });
      continue;
    }

    const entryParent = foldPathKey(normalizePrefixForMatch(path.dirname(canonicalEntry)));
    if (newParent && oldParent && oldParent !== newParent && entryParent === oldParent) {
      affected.push({
        settingKey: entry.settingKey,
        field: entry.field,
        configuredPath: entry.value,
        reason: 'sibling_of_old_root'
      });
    }
  }

  return affected;
}

function inspectDeleteQuarantineArtifacts(roots: Array<{ role: string; rootPath: string | null }>): Array<{
  role: string;
  journalCount: number;
  quarantinedOperationCount: number;
}> {
  const findings: Array<{ role: string; journalCount: number; quarantinedOperationCount: number }> = [];
  const seenRoots = new Set<string>();

  for (const item of roots) {
    if (!item.rootPath || !path.isAbsolute(item.rootPath)) continue;
    const canonical = canonicalizeGalleryRootReadOnly(item.rootPath);
    const key = foldPathKey(normalizePrefixForMatch(canonical));
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);

    const quarantineRoot = path.join(canonical, PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME);
    let quarantineStats: fs.Stats;
    try {
      quarantineStats = fs.lstatSync(quarantineRoot);
    } catch {
      continue;
    }
    if (quarantineStats.isSymbolicLink() || !quarantineStats.isDirectory()) {
      findings.push({ role: item.role, journalCount: 1, quarantinedOperationCount: 0 });
      continue;
    }

    let journalCount = 0;
    let quarantinedOperationCount = 0;

    try {
      const journalsDir = path.join(quarantineRoot, 'journals');
      const journalEntries = fs.readdirSync(journalsDir);
      journalCount = journalEntries.filter((name) => name.endsWith('.json') || name.endsWith('.moved')).length;
    } catch {
      // Missing journals directory is normal.
    }

    try {
      const filesDir = path.join(quarantineRoot, 'files');
      const fileEntries = fs.readdirSync(filesDir);
      quarantinedOperationCount = fileEntries.length;
    } catch {
      // Missing files directory is normal.
    }

    if (journalCount > 0 || quarantinedOperationCount > 0) {
      findings.push({ role: item.role, journalCount, quarantinedOperationCount });
    }
  }

  return findings;
}

interface InternalBlockerEvaluation {
  database: DatabaseSync | null;
  libraryId: string | null;
  oldCanonicalRoot: string;
  oldRootPrefixes: string[];
  newCanonicalRoot: string | null;
  targetInspectable: boolean;
  blockers: RelocationBlocker[];
  activeMediaTrashCount: number;
  activeWorkTrashCount: number;
  affectedIngestConfigPaths: AffectedIngestConfigPath[];
}

function evaluateRelocationBlockersInternal(
  newRoot: string,
  options: RelocationPreviewOptions = {}
): InternalBlockerEvaluation {
  const blockers: RelocationBlocker[] = [];
  const { database, persistentWritable } = resolveDatabaseForRelocation(options);

  if (!persistentWritable || !database) {
    blockers.push({
      code: 'DATABASE_NOT_PERSISTENT_WRITABLE',
      message: 'Relocation requires a persistent writable SQLite database.',
      guidance: 'Ensure DB_DIR points to a reachable persistent SQLite database before previewing or applying relocation.'
    });
  }

  // C6-09: Reject legacy single-root relocation whenever multiple storage volumes (or non-primary
  // volume data) exist so legacy full-table images/catalog rewrites can never corrupt Vol 2+.
  if (database) {
    const registeredVolumeCount = tableExists(database, 'storage_volumes')
      ? countQuery(database, 'SELECT COUNT(*) AS count FROM storage_volumes')
      : 0;
    const secondaryFoldersCount =
      tableExists(database, 'folders')
      && (database.prepare("PRAGMA table_info(folders)").all() as Array<{ name: string }>).some((c) => c.name === 'volume_id')
        ? countQuery(database, 'SELECT COUNT(*) AS count FROM folders WHERE volume_id <> ?', PRIMARY_VOLUME_ID)
        : 0;
    const secondaryCatalogCount =
      tableExists(database, 'archive_catalog_local_creator_folders')
      && (database.prepare("PRAGMA table_info(archive_catalog_local_creator_folders)").all() as Array<{ name: string }>).some((c) => c.name === 'volume_id')
        ? countQuery(
            database,
            'SELECT COUNT(*) AS count FROM archive_catalog_local_creator_folders WHERE volume_id <> ?',
            PRIMARY_VOLUME_ID
          )
        : 0;
    if (registeredVolumeCount > 1 || secondaryFoldersCount > 0 || secondaryCatalogCount > 0) {
      blockers.push({
        code: 'MULTI_VOLUME_RELOCATION_UNSUPPORTED',
        message: 'Legacy single-root library relocation cannot run on a multi-volume library.',
        guidance: 'Use volume-scoped or batch rebind (Settings -> Storage Volumes or volume-rebind-core) instead of legacy relocate-library.',
        details: {
          registeredVolumeCount,
          secondaryFoldersCount,
          secondaryCatalogCount
        }
      });
    }
  }

  const oldRootInfo = resolveOldCanonicalRoot(database, options.oldRoot);
  const { oldCanonicalRoot, oldRootPrefixes, storedLibraryId } = oldRootInfo;

  if (oldRootInfo.storedIdentityMalformed) {
    blockers.push({
      code: 'LIBRARY_IDENTITY_MALFORMED',
      message: oldRootInfo.storedIdentityError ?? 'Persisted library.identity.v1 metadata is malformed.',
      guidance: 'Inspect or restore the database backup before attempting relocation.'
    });
  }

  const trimmedNewRoot = typeof newRoot === 'string' ? newRoot.trim() : '';
  let newCanonicalRoot: string | null = null;
  let targetInspectable = false;

  const ingestRoots = collectConfiguredIngestRoots(database);

  if (!trimmedNewRoot || !path.isAbsolute(trimmedNewRoot)) {
    blockers.push({
      code: 'INVALID_TARGET_ROOT',
      message: 'Target gallery root must be an absolute directory path.',
      guidance: 'Provide an absolute path to the existing relocated library directory.'
    });
  } else {
    const resolvedNewRoot = path.resolve(trimmedNewRoot);
    const topology = validateStorageTopology(
      buildAppStorageTopologySnapshot({
        galleryRoot: resolvedNewRoot,
        ...(ingestRoots.inboxRoot ? { inboxRoot: ingestRoots.inboxRoot } : {}),
        ...(ingestRoots.processingRoot ? { processingRoot: ingestRoots.processingRoot } : {}),
        ...(ingestRoots.waitingRoot ? { waitingRoot: ingestRoots.waitingRoot } : {})
      })
    );
    if (!topology.ok) {
      blockers.push({
        code: 'STORAGE_TOPOLOGY_INVALID',
        message: `Target gallery root violates storage topology rules: ${topology.issues.map((issue) => issue.sanitizedMessage).join('; ')}`,
        guidance: 'Choose a direct, non-symlinked directory that does not equal or overlap DB, data, cache, backup, or ingest directories.',
        details: { issues: topology.issues }
      });
    }

    try {
      const targetStats = fs.lstatSync(resolvedNewRoot);
      if (targetStats.isSymbolicLink() || !targetStats.isDirectory()) {
        blockers.push({
          code: 'INVALID_TARGET_ROOT',
          message: 'Target gallery root must be a regular direct directory (not a file, symlink, or NTFS junction).',
          guidance: 'Point relocation directly to the real destination directory rather than a symlink or junction.'
        });
      } else {
        fs.accessSync(resolvedNewRoot, fs.constants.R_OK);
        newCanonicalRoot = canonicalizeGalleryRootReadOnly(resolvedNewRoot);
        targetInspectable = topology.ok;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      blockers.push({
        code: 'INVALID_TARGET_ROOT',
        message: `Target gallery root does not exist or is unreadable${code ? ` (${code})` : ''}.`,
        guidance: 'Copy or move the gallery files to the destination directory first, then preview relocation.'
      });
    }
  }

  if (newCanonicalRoot && areGalleryRootsEquivalent(oldCanonicalRoot, newCanonicalRoot)) {
    blockers.push({
      code: 'SAME_GALLERY_ROOT',
      message: 'Target gallery root resolves to the same directory as the current indexed gallery root.',
      guidance: 'Provide a distinct destination directory when relocating the library.'
    });
  }

  // Optional .cosgallery-library-identity.json check at newRoot (read-only, Q1=A).
  if (newCanonicalRoot) {
    const targetIdentityFile = readLibraryIdentityFile(newCanonicalRoot);
    if (targetIdentityFile.present) {
      if (!targetIdentityFile.valid) {
        blockers.push({
          code: 'IDENTITY_FILE_MISMATCH',
          message: `Target root contains an invalid .cosgallery-library-identity.json file: ${targetIdentityFile.error}`,
          guidance: 'Verify the destination disk belongs to this CosGallery library and inspect or remove the corrupt identity file.'
        });
      } else if (storedLibraryId && targetIdentityFile.payload.libraryId !== storedLibraryId) {
        blockers.push({
          code: 'IDENTITY_FILE_MISMATCH',
          message: 'Target root .cosgallery-library-identity.json belongs to a different CosGallery library.',
          guidance: 'Confirm you selected the right destination disk; cross-library relocation is forbidden.',
          details: {
            expectedLibraryId: storedLibraryId,
            targetFileLibraryId: targetIdentityFile.payload.libraryId
          }
        });
      }
    }
  }

  // Delete quarantine journals / quarantined files across old/new gallery and derivative caches.
  const quarantineFindings = inspectDeleteQuarantineArtifacts([
    { role: 'oldGalleryRoot', rootPath: oldCanonicalRoot },
    { role: 'newGalleryRoot', rootPath: newCanonicalRoot },
    { role: 'thumbnailsDir', rootPath: appConfig.thumbnailsDir },
    { role: 'previewsDir', rootPath: appConfig.previewsDir }
  ]);
  if (quarantineFindings.length > 0) {
    blockers.push({
      code: 'DELETE_QUARANTINE_JOURNALS_PRESENT',
      message: `Unrecovered permanent-deletion quarantine journals or files exist in ${quarantineFindings.map((item) => item.role).join(', ')}.`,
      guidance: 'Complete or recover pending permanent deletion journals before relocating the library.',
      details: { locations: quarantineFindings }
    });
  }

  let activeMediaTrashCount = 0;
  let activeWorkTrashCount = 0;

  if (database) {
    const indexedFolderCount = tableExists(database, 'folders')
      ? countQuery(database, 'SELECT COUNT(*) AS count FROM folders')
      : 0;
    const indexedImageCount = tableExists(database, 'images')
      ? countQuery(database, 'SELECT COUNT(*) AS count FROM images')
      : 0;
    const indexedCreatorFolderCount = tableExists(database, 'archive_catalog_local_creator_folders')
      ? countQuery(database, 'SELECT COUNT(*) AS count FROM archive_catalog_local_creator_folders')
      : 0;
    if (indexedFolderCount === 0 && indexedImageCount === 0 && indexedCreatorFolderCount === 0) {
      blockers.push({
        code: 'NO_INDEXED_LIBRARY',
        message: 'No indexed library records exist to relocate.',
        guidance: 'Configure GALLERY_ROOT directly for a fresh library instead of running relocation.'
      });
    }

    // 1. Non-terminal removal_operations.
    if (tableExists(database, 'removal_operations')) {
      const pendingRemovalCount = countQuery(
        database,
        "SELECT COUNT(*) AS count FROM removal_operations WHERE state NOT IN ('completed', 'failed', 'cancelled', 'previewed')"
      );
      if (pendingRemovalCount > 0) {
        blockers.push({
          code: 'PENDING_REMOVAL_OPERATIONS',
          message: `${pendingRemovalCount} non-terminal permanent-deletion or removal operation(s) are still pending.`,
          guidance: 'Finish or recover all pending removal operations before relocating the library.',
          details: { pendingRemovalCount }
        });
      }
    }

    // 2. Active local_ingest_jobs.
    if (tableExists(database, 'local_ingest_jobs')) {
      const activeIngestJobCount = countQuery(
        database,
        "SELECT COUNT(*) AS count FROM local_ingest_jobs WHERE status IN ('pending', 'queued', 'running', 'awaiting_review', 'reconciling')"
      );
      if (activeIngestJobCount > 0) {
        blockers.push({
          code: 'ACTIVE_LOCAL_INGEST_JOBS',
          message: `${activeIngestJobCount} active or pending local ingest job(s) exist.`,
          guidance: 'Complete, resolve review for, or fail out active local ingest jobs before relocating.',
          details: { activeIngestJobCount }
        });
      }
    }

    // 3. Unfinished archive_local_admission_plans and active web admission batches/collections.
    let unfinishedPlanCount = 0;
    if (tableExists(database, 'archive_local_admission_plans') && tableExists(database, 'archive_local_admission_items')) {
      unfinishedPlanCount = countQuery(
        database,
        `SELECT COUNT(*) AS count
         FROM archive_local_admission_plans AS p
         WHERE EXISTS (
           SELECT 1
           FROM archive_local_admission_items AS i
           WHERE i.plan_id = p.plan_id AND i.state <> 'completed'
         ) OR NOT EXISTS (
           SELECT 1
           FROM archive_local_admission_items AS i
           WHERE i.plan_id = p.plan_id
         )`
      );
    }
    const activeWebBatchCount = tableExists(database, 'local_admission_web_batches')
      ? countQuery(
          database,
          "SELECT COUNT(*) AS count FROM local_admission_web_batches WHERE state IN ('queued', 'running')"
        )
      : 0;
    const activeWebCollectionCount = tableExists(database, 'local_admission_web_collections')
      ? countQuery(
          database,
          "SELECT COUNT(*) AS count FROM local_admission_web_collections WHERE state IN ('queued', 'running')"
        )
      : 0;
    if (unfinishedPlanCount > 0 || activeWebBatchCount > 0 || activeWebCollectionCount > 0) {
      blockers.push({
        code: 'UNFINISHED_ADMISSION_PLANS',
        message: `${unfinishedPlanCount} unfinished local admission plan(s) and ${activeWebBatchCount + activeWebCollectionCount} active web admission run(s) exist.`,
        guidance: 'Resume and finish all in-progress local folder admission plans before relocating.',
        details: {
          unfinishedPlanCount,
          activeWebBatchCount,
          activeWebCollectionCount
        }
      });
    }

    // 4. Active local_review_web_sessions.
    if (tableExists(database, 'local_review_web_sessions')) {
      const activeReviewSessionCount = countQuery(
        database,
        "SELECT COUNT(*) AS count FROM local_review_web_sessions WHERE status NOT IN ('completed', 'failed')"
      );
      if (activeReviewSessionCount > 0) {
        blockers.push({
          code: 'ACTIVE_REVIEW_SESSIONS',
          message: `${activeReviewSessionCount} active local media review session(s) exist.`,
          guidance: 'Complete or close active media review sessions before relocating the library.',
          details: { activeReviewSessionCount }
        });
      }
    }

    // 5. Q3 = A: Default block on active unmigrated trash records (NEVER force-clear trash!).
    if (tableExists(database, 'media_trash_entries')) {
      activeMediaTrashCount = countQuery(
        database,
        'SELECT COUNT(*) AS count FROM media_trash_entries WHERE active = 1'
      );
    }
    if (tableExists(database, 'work_removals')) {
      activeWorkTrashCount = countQuery(
        database,
        "SELECT COUNT(*) AS count FROM work_removals WHERE state = 'trashed'"
      );
    }
    const totalActiveTrashCount = activeMediaTrashCount + activeWorkTrashCount;
    if (totalActiveTrashCount > 0) {
      blockers.push({
        code: 'ACTIVE_TRASH_RECORDS_EXIST',
        message: `Relocation blocked by ${totalActiveTrashCount} active recycle-bin record(s) (${activeMediaTrashCount} media trash entry/entries, ${activeWorkTrashCount} trashed work(s)).`,
        guidance: 'Restore or explicitly purge active recycle-bin items in the web UI before relocating; relocation never force-clears trash.',
        details: {
          activeMediaTrashCount,
          activeWorkTrashCount,
          totalActiveTrashCount
        }
      });
    }

    // 6. Check UNIQUE(root_path, relative_path) collision on archive_catalog_local_creator_folders.
    if (newCanonicalRoot && tableExists(database, 'archive_catalog_local_creator_folders')) {
      const creatorFolders = database
        .prepare('SELECT id, root_path, relative_path FROM archive_catalog_local_creator_folders')
        .all() as Array<{ id: number; root_path: string; relative_path: string }>;
      const existingAtNewRoot = new Set<string>();
      const movingFromOldRoot: string[] = [];
      for (const row of creatorFolders) {
        if (areGalleryRootsEquivalent(row.root_path, newCanonicalRoot)) {
          existingAtNewRoot.add(foldPathKey(row.relative_path));
        } else if (extractSuffixAfterRootPrefix(row.root_path, oldRootPrefixes) === '') {
          movingFromOldRoot.push(row.relative_path);
        }
      }
      const conflictingRelPaths = movingFromOldRoot.filter((relPath) =>
        existingAtNewRoot.has(foldPathKey(relPath))
      );
      if (conflictingRelPaths.length > 0) {
        blockers.push({
          code: 'LOCAL_CREATOR_FOLDER_CONFLICT',
          message: `${conflictingRelPaths.length} local creator folder record(s) already exist at the destination root.`,
          guidance: 'Resolve duplicate local creator folder records at the destination root before relocating.',
          details: {
            conflictCount: conflictingRelPaths.length,
            sampleRelativePaths: conflictingRelPaths.slice(0, 10)
          }
        });
      }
    }
  }

  const affectedIngestConfigPaths = classifyAffectedIngestConfigPaths(
    ingestRoots.entries,
    oldCanonicalRoot,
    newCanonicalRoot
  );

  return {
    database,
    libraryId: storedLibraryId,
    oldCanonicalRoot,
    oldRootPrefixes,
    newCanonicalRoot,
    targetInspectable,
    blockers,
    activeMediaTrashCount,
    activeWorkTrashCount,
    affectedIngestConfigPaths
  };
}

export function evaluateRelocationBlockers(
  newRoot: string,
  options: RelocationPreviewOptions = {}
): RelocationBlocker[] {
  return evaluateRelocationBlockersInternal(newRoot, options).blockers;
}

function selectActiveImagesForPreview(
  database: DatabaseSync,
  maxFileChecks: number
): {
  totalActiveImages: number;
  sampled: boolean;
  rows: Array<{ id: number; relative_path: string; file_size: number; mtime_ms: number; extension: string }>;
} {
  if (!tableExists(database, 'images')) {
    return { totalActiveImages: 0, sampled: false, rows: [] };
  }

  const totalActiveImages = countQuery(
    database,
    'SELECT COUNT(*) AS count FROM images WHERE is_deleted = 0 AND is_trashed = 0'
  );
  if (totalActiveImages === 0) {
    return { totalActiveImages: 0, sampled: false, rows: [] };
  }

  if (totalActiveImages <= maxFileChecks) {
    const rows = database
      .prepare(
        `SELECT id, relative_path, file_size, mtime_ms, extension
         FROM images
         WHERE is_deleted = 0 AND is_trashed = 0
         ORDER BY folder_id ASC, id ASC`
      )
      .all() as Array<{ id: number; relative_path: string; file_size: number; mtime_ms: number; extension: string }>;
    return { totalActiveImages, sampled: false, rows };
  }

  // Deterministic bounded stride sampling across folder_id/id order for very large libraries (580k+ files).
  const stride = Math.max(1, Math.floor(totalActiveImages / maxFileChecks));
  const rows = database
    .prepare(
      `SELECT id, relative_path, file_size, mtime_ms, extension
       FROM (
         SELECT
           id, relative_path, file_size, mtime_ms, extension,
           ROW_NUMBER() OVER (ORDER BY folder_id ASC, id ASC) - 1 AS rn
         FROM images
         WHERE is_deleted = 0 AND is_trashed = 0
       )
       WHERE rn % ? = 0
       LIMIT ?`
    )
    .all(stride, maxFileChecks) as Array<{
    id: number;
    relative_path: string;
    file_size: number;
    mtime_ms: number;
    extension: string;
  }>;

  return { totalActiveImages, sampled: true, rows };
}

function computeRelocationPlanDigest(input: {
  libraryId: string | null;
  oldCanonicalRoot: string;
  newCanonicalRoot: string | null;
  newRootDeviceId: string | null;
  newRootInode: string | null;
  indexedFolders: number;
  indexedLocalCreatorFolders: number;
  indexedLocalWorks: number;
  missingLocalWorkCount: number;
  indexedImages: number;
  sizeMismatchCount: number;
  missingFileCount: number;
  blockers: readonly RelocationBlocker[];
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        libraryId: input.libraryId,
        oldCanonicalRoot: foldPathKey(normalizePrefixForMatch(input.oldCanonicalRoot)),
        newCanonicalRoot: input.newCanonicalRoot
          ? foldPathKey(normalizePrefixForMatch(input.newCanonicalRoot))
          : null,
        newRootDeviceId: input.newRootDeviceId,
        newRootInode: input.newRootInode,
        indexedFolders: input.indexedFolders,
        indexedLocalCreatorFolders: input.indexedLocalCreatorFolders,
        indexedLocalWorks: input.indexedLocalWorks,
        missingLocalWorkCount: input.missingLocalWorkCount,
        indexedImages: input.indexedImages,
        sizeMismatchCount: input.sizeMismatchCount,
        missingFileCount: input.missingFileCount,
        blockers: input.blockers.map((blocker) => ({
          code: blocker.code,
          message: blocker.message
        }))
      })
    )
    .digest('hex');
}

/**
 * Stage 1: 100% read-only dry-run relocation preview.
 * Writes ZERO files to oldRoot/newRoot and ZERO rows to SQLite; tolerates mtimeMs jitter without setting rebuild flags.
 */
export function previewRelocation(
  newRoot: string,
  options: RelocationPreviewOptions = {}
): RelocationPreviewResult {
  const evaluation = evaluateRelocationBlockersInternal(newRoot, options);
  const { database, oldCanonicalRoot, newCanonicalRoot } = evaluation;
  const blockers = [...evaluation.blockers];
  const warnings: string[] = [];

  const maxFileChecks = Math.max(1, options.maxFileChecks ?? DEFAULT_MAX_PREVIEW_FILE_CHECKS);

  let indexedFolders = 0;
  let indexedLocalCreatorFolders = 0;
  let indexedLocalWorks = 0;
  let matchedLocalWorks = 0;
  let missingLocalWorkCount = 0;
  let indexedImages = 0;
  let checkedImageCount = 0;
  let sampled = false;
  let exactMatchCount = 0;
  let mtimeDriftOnlyCount = 0;
  let sizeMismatchCount = 0;
  let missingFileCount = 0;
  let extraFolderCount = 0;

  if (database) {
    indexedFolders = tableExists(database, 'folders')
      ? countQuery(database, 'SELECT COUNT(*) AS count FROM folders')
      : 0;
    indexedLocalCreatorFolders = tableExists(database, 'archive_catalog_local_creator_folders')
      ? countQuery(database, 'SELECT COUNT(*) AS count FROM archive_catalog_local_creator_folders WHERE is_active = 1')
      : 0;

    const activeImages = selectActiveImagesForPreview(database, maxFileChecks);
    indexedImages = activeImages.totalActiveImages;
    sampled = activeImages.sampled;

    if (newCanonicalRoot && evaluation.targetInspectable) {
      const sampleMissingFiles: string[] = [];
      const sampleSizeMismatches: string[] = [];

      for (const row of activeImages.rows) {
        checkedImageCount += 1;
        let targetFilePath: string;
        try {
          targetFilePath = safeJoin(newCanonicalRoot, row.relative_path);
        } catch {
          missingFileCount += 1;
          if (sampleMissingFiles.length < 10) sampleMissingFiles.push(row.relative_path);
          continue;
        }

        let stats: fs.Stats;
        try {
          stats = fs.lstatSync(targetFilePath);
        } catch {
          missingFileCount += 1;
          if (sampleMissingFiles.length < 10) sampleMissingFiles.push(row.relative_path);
          continue;
        }

        if (stats.isSymbolicLink() || !stats.isFile()) {
          missingFileCount += 1;
          if (sampleMissingFiles.length < 10) sampleMissingFiles.push(row.relative_path);
          continue;
        }

        if (
          stats.size !== row.file_size
          || path.extname(row.relative_path).toLowerCase() !== row.extension.toLowerCase()
        ) {
          sizeMismatchCount += 1;
          if (sampleSizeMismatches.length < 10) sampleSizeMismatches.push(row.relative_path);
          continue;
        }

        if (Math.round(stats.mtimeMs) === Math.round(row.mtime_ms)) {
          exactMatchCount += 1;
        } else {
          // Tolerate mtimeMs jitter (e.g., 1ms NTFS/copy rounding) without failing relocation or flagging rebuild.
          mtimeDriftOnlyCount += 1;
        }
      }

      if (tableExists(database, 'archive_catalog_local_works') && tableExists(database, 'archive_catalog_local_creator_folders')) {
        const localWorkRows = database
          .prepare(
            `SELECT cf.relative_path AS creator_rel, lw.relative_path AS work_rel
             FROM archive_catalog_local_works AS lw
             JOIN archive_catalog_local_creator_folders AS cf ON cf.id = lw.local_creator_folder_id
             WHERE lw.is_active = 1 AND cf.is_active = 1`
          )
          .all() as Array<{ creator_rel: string; work_rel: string }>;
        indexedLocalWorks = localWorkRows.length;

        for (const row of localWorkRows) {
          const combinedRel = [
            normalizePath(row.creator_rel).replace(/^\/+|\/+$/g, ''),
            normalizePath(row.work_rel).replace(/^\/+|\/+$/g, '')
          ]
            .filter(Boolean)
            .join('/');
          try {
            const targetDir = safeJoin(newCanonicalRoot, combinedRel);
            const stat = fs.lstatSync(targetDir);
            if (stat.isDirectory() && !stat.isSymbolicLink()) {
              matchedLocalWorks += 1;
            } else {
              missingLocalWorkCount += 1;
            }
          } catch {
            missingLocalWorkCount += 1;
          }
        }
      }

      // Count extra top-level folders at newRoot not currently indexed.
      const excludedRules = getEffectiveExcludedFolderRules({
        envRules: appConfig.galleryExcludedFolders,
        customRules: parseExcludedFolderRulesFromSetting(readAppSetting(database, EXCLUDED_FOLDERS_SETTING_KEY))
      });
      const indexedTopLevel = new Set<string>();
      if (tableExists(database, 'folders')) {
        const folderPaths = database
          .prepare('SELECT folder_path FROM folders')
          .all() as Array<{ folder_path: string }>;
        for (const row of folderPaths) {
          const top = normalizePath(row.folder_path).split('/').filter(Boolean)[0];
          if (top) indexedTopLevel.add(foldPathKey(top));
        }
      }
      try {
        const entries = fs.readdirSync(newCanonicalRoot, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          const normalized = normalizePath(entry.name);
          if (
            isHiddenPath(normalized)
            || matchesRelativeRoot(normalized, appConfig.managedGalleryRelativeIgnores)
            || matchesExcludedFolder(normalized, excludedRules)
          ) {
            continue;
          }
          if (!indexedTopLevel.has(foldPathKey(normalized))) {
            extraFolderCount += 1;
          }
        }
      } catch {
        // Ignore directory listing warning if root became unreadable mid-preview.
      }

      if (missingFileCount > 0 || sizeMismatchCount > 0 || missingLocalWorkCount > 0) {
        blockers.push({
          code: 'TARGET_MEDIA_MISMATCH',
          message: `Destination library verification failed: ${missingFileCount} missing file(s), ${sizeMismatchCount} size/extension mismatch(es), ${missingLocalWorkCount} missing local work directory/directories.`,
          guidance: 'Verify the full library copy completed cleanly before retrying relocation preview.',
          details: {
            missingFileCount,
            sizeMismatchCount,
            missingLocalWorkCount,
            sampleMissingFiles,
            sampleSizeMismatches
          }
        });
      }
    } else if (tableExists(database, 'archive_catalog_local_works')) {
      indexedLocalWorks = countQuery(
        database,
        'SELECT COUNT(*) AS count FROM archive_catalog_local_works WHERE is_active = 1'
      );
    }
  }

  if (mtimeDriftOnlyCount > 0) {
    warnings.push(
      `${mtimeDriftOnlyCount} file(s) matched exact size and extension with mtimeMs drift only; tolerated without requiring library rebuild.`
    );
  }
  if (extraFolderCount > 0) {
    warnings.push(
      `${extraFolderCount} additional top-level folder(s) exist at the target root; run a normal scan after relocation to index them.`
    );
  }
  if (sampled) {
    warnings.push(
      `Checked a bounded deterministic sample of ${checkedImageCount}/${indexedImages} indexed active files during dry-run preview.`
    );
  }
  if (evaluation.affectedIngestConfigPaths.length > 0) {
    warnings.push(
      `${evaluation.affectedIngestConfigPaths.length} ingest/admission path setting(s) still reference the previous root or volume; review local ingest and waiting-root settings after relocation.`
    );
  }

  let newRootDeviceId: string | null = null;
  let newRootInode: string | null = null;
  if (newCanonicalRoot && evaluation.targetInspectable) {
    try {
      const targetRootStat = fs.lstatSync(newCanonicalRoot, { bigint: true });
      newRootDeviceId = targetRootStat.dev.toString();
      newRootInode = targetRootStat.ino.toString();
    } catch {
      // Target root disappeared mid-preview; keep null so apply re-check rejects cleanly.
    }
  }

  const planDigest = computeRelocationPlanDigest({
    libraryId: evaluation.libraryId,
    oldCanonicalRoot,
    newCanonicalRoot,
    newRootDeviceId,
    newRootInode,
    indexedFolders,
    indexedLocalCreatorFolders,
    indexedLocalWorks,
    missingLocalWorkCount,
    indexedImages,
    sizeMismatchCount,
    missingFileCount,
    blockers
  });

  const canApply = blockers.length === 0;
  return {
    ok: canApply,
    canApply,
    planDigest,
    libraryId: evaluation.libraryId,
    oldCanonicalRoot,
    newCanonicalRoot,
    blockers,
    warnings,
    summary: {
      indexedFolders,
      indexedLocalCreatorFolders,
      indexedLocalWorks,
      matchedLocalWorks,
      missingLocalWorkCount,
      indexedImages,
      checkedImageCount,
      sampled,
      exactMatchCount,
      mtimeDriftOnlyCount,
      sizeMismatchCount,
      missingFileCount,
      extraFolderCount,
      affectedActiveTrashCount: evaluation.activeMediaTrashCount + evaluation.activeWorkTrashCount,
      activeMediaTrashCount: evaluation.activeMediaTrashCount,
      activeWorkTrashCount: evaluation.activeWorkTrashCount,
      affectedIngestConfigPaths: evaluation.affectedIngestConfigPaths
    }
  };
}

/**
 * Stage 2: Atomic non-destructive library relocation.
 * Re-validates preview + exact planDigest, rewrites only active/path metadata inside ONE BEGIN IMMEDIATE transaction,
 * preserves immutable audit/history tables, and performs zero moves/deletes on derivatives or originals.
 */
export function applyRelocation(
  newRoot: string,
  options: ApplyRelocationOptions
): RelocationApplyResult {
  shutdownCoordinator.assertNotDraining('library relocation');
  const expectedDigest = typeof options?.planDigest === 'string' ? options.planDigest.trim() : '';
  if (!expectedDigest) {
    throw new LibraryRelocationError(
      'PLAN_DIGEST_REQUIRED',
      'Applying library relocation requires an explicit --plan-digest from previewRelocation.'
    );
  }

  const resolvedDb = resolveDatabaseForRelocation(options);
  if (!resolvedDb.persistentWritable || !resolvedDb.database) {
    const preview = previewRelocation(newRoot, options);
    throw new LibraryRelocationError(
      'DATABASE_NOT_PERSISTENT_WRITABLE',
      `Library relocation is blocked: ${preview.blockers.map((blocker) => `${blocker.code}: ${blocker.message}`).join('; ')}`,
      {
        blockers: preview.blockers,
        planDigest: preview.planDigest
      }
    );
  }

  const database = resolvedDb.database;
  const nowIso = new Date().toISOString();

  // Execute blocker evaluation, planDigest verification, identity capture, and all path rewrites
  // inside ONE BEGIN IMMEDIATE transaction to prevent TOCTOU drift between preview and commit.
  const applied = withImmediateTransaction(database, () => {
    const txOptions: RelocationPreviewOptions = { ...options, database };
    const evaluation = evaluateRelocationBlockersInternal(newRoot, txOptions);
    const preview = previewRelocation(newRoot, txOptions);

    if (!preview.canApply || preview.blockers.length > 0 || !preview.newCanonicalRoot) {
      const primaryCode = preview.blockers.some((blocker) => blocker.code === 'DATABASE_NOT_PERSISTENT_WRITABLE')
        ? 'DATABASE_NOT_PERSISTENT_WRITABLE'
        : 'RELOCATION_BLOCKED';
      throw new LibraryRelocationError(
        primaryCode,
        `Library relocation is blocked: ${preview.blockers.map((blocker) => `${blocker.code}: ${blocker.message}`).join('; ')}`,
        {
          blockers: preview.blockers,
          planDigest: preview.planDigest
        }
      );
    }

    if (preview.planDigest !== expectedDigest) {
      throw new LibraryRelocationError(
        'PLAN_DIGEST_MISMATCH',
        'Relocation planDigest does not match the current library state; run previewRelocation again.',
        {
          expectedPlanDigest: expectedDigest,
          actualPlanDigest: preview.planDigest
        }
      );
    }

    const newCanonicalRoot = preview.newCanonicalRoot;
    const oldRootPrefixes = evaluation.oldRootPrefixes;

    // Preserve immutable libraryId/createdAt (or adopt valid target identity file if legacy DB had none).
    const storedIdentity = readStoredLibraryIdentity(database);
    const targetIdentityFile = readLibraryIdentityFile(newCanonicalRoot);
    const libraryId =
      storedIdentity.status === 'valid'
        ? storedIdentity.record.libraryId
        : targetIdentityFile.present && targetIdentityFile.valid
          ? targetIdentityFile.payload.libraryId
          : randomUUID();
    const createdAt =
      storedIdentity.status === 'valid'
        ? storedIdentity.record.createdAt
        : targetIdentityFile.present && targetIdentityFile.valid
          ? targetIdentityFile.payload.createdAt
          : nowIso;

    const nextIdentity = buildLibraryIdentityRecord({
      database,
      canonicalRoot: newCanonicalRoot,
      libraryId,
      createdAt
    });

    let updatedImages = 0;
    let updatedCreatorFolders = 0;
    let updatedLocalWorks = 0;
    let updatedWorkRemovalPaths = 0;
    let updatedFulfillments = 0;
    let updatedAdjustments = 0;

    // 1. Rewrite images.absolute_path for ALL rows matching old root prefix (INCLUDING is_deleted = 1 and trashed rows).
    if (tableExists(database, 'images')) {
      const imageRows = database
        .prepare('SELECT id, absolute_path FROM images ORDER BY id ASC')
        .all() as Array<{ id: number; absolute_path: string }>;
      const updateImage = database.prepare(
        'UPDATE images SET absolute_path = ?, updated_at = ? WHERE id = ?'
      );
      for (const row of imageRows) {
        const rewritten = rewriteAbsolutePathPrefix(row.absolute_path, oldRootPrefixes, newCanonicalRoot);
        if (rewritten !== null && rewritten !== row.absolute_path) {
          const result = updateImage.run(rewritten, nowIso, row.id);
          updatedImages += Number(result.changes ?? 0);
        }
      }
    }

    // 2. Rewrite archive_catalog_local_creator_folders.root_path and absolute_path.
    const relocatedCreatorFolderIds = new Set<number>();
    if (tableExists(database, 'archive_catalog_local_creator_folders')) {
      const folderRows = database
        .prepare('SELECT id, root_path, relative_path, absolute_path FROM archive_catalog_local_creator_folders ORDER BY id ASC')
        .all() as Array<{ id: number; root_path: string; relative_path: string; absolute_path: string }>;
      const updateFolder = database.prepare(
        'UPDATE archive_catalog_local_creator_folders SET root_path = ?, absolute_path = ?, updated_at = ? WHERE id = ?'
      );
      for (const row of folderRows) {
        const rootMatched = extractSuffixAfterRootPrefix(row.root_path, oldRootPrefixes) === '';
        const rewrittenAbsolute = rewriteAbsolutePathPrefix(row.absolute_path, oldRootPrefixes, newCanonicalRoot);
        if (!rootMatched && rewrittenAbsolute === null) {
          continue;
        }
        relocatedCreatorFolderIds.add(row.id);
        const nextRootPath = rootMatched ? newCanonicalRoot : row.root_path;
        const nextAbsolutePath = rewrittenAbsolute ?? safeJoin(newCanonicalRoot, row.relative_path);
        if (nextRootPath !== row.root_path || nextAbsolutePath !== row.absolute_path) {
          const result = updateFolder.run(nextRootPath, nextAbsolutePath, nowIso, row.id);
          updatedCreatorFolders += Number(result.changes ?? 0);
        }
      }
    }

    // 3. Rewrite archive_catalog_local_works.absolute_path (existing SQLite dirty triggers refresh resource_catalog_state).
    if (tableExists(database, 'archive_catalog_local_works')) {
      const workRows = database
        .prepare('SELECT id, local_creator_folder_id, absolute_path FROM archive_catalog_local_works ORDER BY id ASC')
        .all() as Array<{ id: number; local_creator_folder_id: number; absolute_path: string }>;
      const updateWork = database.prepare(
        'UPDATE archive_catalog_local_works SET absolute_path = ?, updated_at = ? WHERE id = ?'
      );
      for (const row of workRows) {
        const rewritten = rewriteAbsolutePathPrefix(row.absolute_path, oldRootPrefixes, newCanonicalRoot);
        if (rewritten !== null && rewritten !== row.absolute_path) {
          const result = updateWork.run(rewritten, nowIso, row.id);
          updatedLocalWorks += Number(result.changes ?? 0);
        } else if (relocatedCreatorFolderIds.has(row.local_creator_folder_id)) {
          // Absolute path did not start with old root (unexpected) — keep untouched rather than corrupting.
        }
      }
    }

    // 4. Rewrite work_removal_paths.absolute_path.
    if (tableExists(database, 'work_removal_paths')) {
      const removalPathRows = database
        .prepare('SELECT work_id, local_work_id, absolute_path FROM work_removal_paths')
        .all() as Array<{ work_id: number; local_work_id: number; absolute_path: string }>;
      const updateRemovalPath = database.prepare(
        'UPDATE work_removal_paths SET absolute_path = ? WHERE work_id = ? AND local_work_id = ?'
      );
      for (const row of removalPathRows) {
        const rewritten = rewriteAbsolutePathPrefix(row.absolute_path, oldRootPrefixes, newCanonicalRoot);
        if (rewritten !== null && rewritten !== row.absolute_path) {
          const result = updateRemovalPath.run(rewritten, row.work_id, row.local_work_id);
          updatedWorkRemovalPaths += Number(result.changes ?? 0);
        }
      }
    }

    // 5. Rewrite embedded absolute path prefixes inside local_snapshot_json and media_fulfillment_adjustments
    //    via SQLite json_set to preserve exact SQLite canonical JSON formatting.
    updatedFulfillments = rewriteSnapshotJsonPathColumn(
      database,
      'archive_catalog_local_fulfillments',
      'id',
      'local_snapshot_json',
      oldRootPrefixes,
      newCanonicalRoot
    );
    const updatedAdjustmentBefore = rewriteSnapshotJsonPathColumn(
      database,
      'media_fulfillment_adjustments',
      'id',
      'before_snapshot_json',
      oldRootPrefixes,
      newCanonicalRoot
    );
    const updatedAdjustmentAfter = rewriteSnapshotJsonPathColumn(
      database,
      'media_fulfillment_adjustments',
      'id',
      'after_snapshot_json',
      oldRootPrefixes,
      newCanonicalRoot
    );
    updatedAdjustments = updatedAdjustmentBefore + updatedAdjustmentAfter;

    // 6. Update app_settings: library.identity.v1, last_successful_gallery_root, and clear rebuild flags.
    const upsertSetting = database.prepare(
      `INSERT INTO app_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    );
    upsertSetting.run(LIBRARY_IDENTITY_SETTING_KEY, JSON.stringify(nextIdentity));
    upsertSetting.run(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY, normalizePath(newCanonicalRoot));
    database
      .prepare('DELETE FROM app_settings WHERE key IN (?, ?)')
      .run(LIBRARY_REBUILD_REQUIRED_SETTING_KEY, PREVIOUS_GALLERY_ROOT_SETTING_KEY);

    // 7. Synchronize primary storage_volumes row (preserving legacy_gallery_root per frozen RFC #4=B).
    if (tableExists(database, 'storage_volumes')) {
      const normalizedVolRoot = normalizeVolumeRootPath(newCanonicalRoot);
      const canonicalVolKey = computeCanonicalRootKey(normalizedVolRoot);
      const nowIso = new Date().toISOString();
      database
        .prepare(
          `UPDATE storage_volumes
           SET root_path = ?,
               canonical_root_key = ?,
               last_applied_env_root = ?,
               identity_meta_json = ?,
               last_verified_at = ?,
               last_seen_online_at = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          normalizedVolRoot,
          canonicalVolKey,
          normalizedVolRoot,
          JSON.stringify({
            volumeHint: nextIdentity.volumeHint,
            anchorFolders: nextIdentity.anchorFolders
          }),
          nowIso,
          nowIso,
          nowIso,
          PRIMARY_VOLUME_ID
        );
    }

    if (options.__beforeCommitForTest) {
      options.__beforeCommitForTest(database);
    }

    return {
      preview,
      nextIdentity,
      newCanonicalRoot,
      updatedCounts: {
        images: updatedImages,
        localCreatorFolders: updatedCreatorFolders,
        localWorks: updatedLocalWorks,
        workRemovalPaths: updatedWorkRemovalPaths,
        localFulfillments: updatedFulfillments,
        mediaFulfillmentAdjustments: updatedAdjustments
      }
    };
  });

  libraryIdentityService.resetSessionBaseline(database);
  volumeRegistryService.invalidateCache(database);
  invalidateGalleryStatisticsCache();

  return {
    ok: true,
    planDigest: applied.preview.planDigest,
    libraryId: applied.nextIdentity.libraryId,
    oldCanonicalRoot: applied.preview.oldCanonicalRoot,
    newCanonicalRoot: applied.newCanonicalRoot,
    updatedCounts: applied.updatedCounts,
    warnings: applied.preview.warnings,
    affectedIngestConfigPaths: applied.preview.summary.affectedIngestConfigPaths
  };
}

function getStoredGalleryRoot(): string | null {
  const storedGalleryRoot = appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
  return storedGalleryRoot ? normalizePath(storedGalleryRoot) : null;
}

function validateSourceFile(
  row: Pick<ImageRecord, 'relative_path' | 'file_size' | 'mtime_ms' | 'extension'>
): { ok: true } | { ok: false; missing: boolean; reason: string } {
  let sourcePath: string;

  try {
    sourcePath = resolveOriginalPath(row.relative_path);
  } catch {
    return {
      ok: false,
      missing: true,
      reason: `Indexed relative path escapes the gallery root: ${row.relative_path}`
    };
  }

  let stats: fs.Stats;
  try {
    stats = fs.statSync(sourcePath);
  } catch {
    return {
      ok: false,
      missing: true,
      reason: `Indexed source file is missing: ${row.relative_path}`
    };
  }

  if (!stats.isFile()) {
    return {
      ok: false,
      missing: true,
      reason: `Indexed source path is not a file: ${row.relative_path}`
    };
  }

  if (stats.size !== row.file_size) {
    return {
      ok: false,
      missing: false,
      reason: `Indexed source file size changed: ${row.relative_path}`
    };
  }

  if (Math.round(stats.mtimeMs) !== Math.round(row.mtime_ms)) {
    return {
      ok: false,
      missing: false,
      reason: `Indexed source file mtime changed: ${row.relative_path}`
    };
  }

  if (path.extname(row.relative_path).toLowerCase() !== row.extension.toLowerCase()) {
    return {
      ok: false,
      missing: false,
      reason: `Indexed source file extension changed: ${row.relative_path}`
    };
  }

  return { ok: true };
}

class LibraryRelocationService {
  validateCurrentGalleryRoot(): LibraryRelocationValidationResult {
    const currentGalleryRoot = normalizePath(appConfig.galleryRoot);
    const storedGalleryRoot = getStoredGalleryRoot();

    if (
      !storedGalleryRoot
      || areGalleryRootsEquivalent(storedGalleryRoot, currentGalleryRoot)
      || !folderRepository.hasAny()
    ) {
      return { status: 'not_needed' };
    }

    const identityFile = readLibraryIdentityFile(appConfig.galleryRoot);
    if (identityFile.present) {
      if (!identityFile.valid) {
        return {
          status: 'failed',
          checked: 0,
          missing: 0,
          reason: `On-disk library identity file is invalid: ${identityFile.error}`
        };
      }
      const storedIdentity = readStoredLibraryIdentity(databaseManager.connection);
      if (storedIdentity.status === 'valid' && identityFile.payload.libraryId !== storedIdentity.record.libraryId) {
        return {
          status: 'failed',
          checked: 0,
          missing: 0,
          reason: 'On-disk .cosgallery-library-identity.json belongs to a different library.'
        };
      }
    }

    let checked = 0;
    let missing = 0;

    // R-01: Strictly scope startup root relocation checks to PRIMARY_VOLUME_ID so secondary
    // storage volumes never cause false relocation failures against GALLERY_ROOT.
    for (const row of imageRepository.iterateActiveRelocationCheck(PRIMARY_VOLUME_ID)) {
      checked += 1;
      const validation = validateSourceFile(row);

      if (!validation.ok) {
        if (validation.missing) {
          missing += 1;
        }

        return {
          status: 'failed',
          checked,
          missing,
          reason: validation.reason
        };
      }
    }

    return {
      status: 'validated',
      checked,
      missing,
      refreshed: imageRepository.refreshAbsolutePathsForGalleryRoot(appConfig.galleryRoot, PRIMARY_VOLUME_ID)
    };
  }

  evaluateRelocationBlockers(newRoot: string, options: RelocationPreviewOptions = {}): RelocationBlocker[] {
    return evaluateRelocationBlockers(newRoot, options);
  }

  previewRelocation(newRoot: string, options: RelocationPreviewOptions = {}): RelocationPreviewResult {
    return previewRelocation(newRoot, options);
  }

  applyRelocation(newRoot: string, options: ApplyRelocationOptions): RelocationApplyResult {
    return applyRelocation(newRoot, options);
  }
}

export const libraryRelocationService = new LibraryRelocationService();
