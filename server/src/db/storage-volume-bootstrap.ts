import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { LIBRARY_IDENTITY_SETTING_KEY } from '../constants/app-setting-keys.js';
import { tableExists } from './schema-compat.js';

export const PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER = '__PENDING_PRIMARY_BOOTSTRAP__';
export const PRIMARY_VOLUME_ID = 1;

export interface StorageVolumeIdentityMeta {
  anchorVersion?: 1 | 2;
  volumeHint?: {
    dev?: string;
    ino?: string;
  };
  anchorFolders?: Array<{
    folderPath: string;
    sampleWorkPath?: string;
    dev?: string;
    ino?: string;
  }>;
}

function stripWindowsDevicePrefix(value: string): string {
  if (process.platform !== 'win32') {
    return value;
  }
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(value)) {
    return value.slice(4);
  }
  return value;
}

/**
 * Pure lexical platform-normalized path for storage_volumes.root_path.
 * Never performs filesystem writes or requires the target volume to be mounted.
 */
export function normalizeVolumeRootPath(rawPath: string): string {
  const trimmed = stripWindowsDevicePrefix(rawPath.trim());
  const isWindowsStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed);
  const pathImpl = isWindowsStyle ? path.win32 : path.posix;
  const normalized = pathImpl.normalize(pathImpl.resolve(trimmed));
  const parsed = pathImpl.parse(normalized);
  return normalized === parsed.root ? normalized : normalized.replace(/[\\/]+$/, '');
}

/**
 * Platform deduplication key for storage_volumes.canonical_root_key.
 * Windows: lowercased normalized backslash path; POSIX: exact normalized path.
 */
export function computeCanonicalRootKey(rawPath: string): string {
  const normalized = normalizeVolumeRootPath(rawPath);
  const isWindowsStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]|^\\\\/.test(normalized);
  return isWindowsStyle ? normalized.toLocaleLowerCase() : normalized;
}

export function resolveVolumeIdByRootPath(database: DatabaseSync, rootPath: string): { volumeId: number; matched: boolean } {
  if (!tableExists(database, 'storage_volumes')) {
    return { volumeId: PRIMARY_VOLUME_ID, matched: false };
  }
  const key = computeCanonicalRootKey(rootPath);
  const row = database
    .prepare('SELECT id FROM storage_volumes WHERE canonical_root_key = ? LIMIT 1')
    .get(key) as { id: number } | undefined;
  if (row) {
    return { volumeId: row.id, matched: true };
  }
  return { volumeId: PRIMARY_VOLUME_ID, matched: false };
}

export function listVolumeRootPathsById(database: DatabaseSync): Map<number, string> {
  const map = new Map<number, string>();
  if (!tableExists(database, 'storage_volumes')) {
    return map;
  }
  const rows = database
    .prepare('SELECT id, root_path FROM storage_volumes ORDER BY id ASC')
    .all() as Array<{ id: number; root_path: string }>;
  for (const row of rows) {
    if (row.root_path && row.root_path !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER) {
      map.set(row.id, row.root_path);
    }
  }
  return map;
}

/**
 * Authoritative Unicode directory occupation key for cross-volume creator folder uniqueness.
 * Applies NFKC normalization + full Unicode case-folding (toLowerCase()) + slash normalization.
 * SQLite's built-in LOWER() is ASCII-only and acts solely as secondary DB defense-in-depth;
 * full Unicode uniqueness is enforced here in the TypeScript service & preflight layer.
 */
export function normalizeCreatorFolderOccupationKey(relativePath: string): string {
  const normalized = relativePath.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  const topSegment = normalized.split('/')[0] ?? normalized;
  return topSegment.normalize('NFKC').toLowerCase();
}

export function assertNoActiveCreatorFolderCaseDuplicates(database: DatabaseSync): void {
  if (!tableExists(database, 'archive_catalog_local_creator_folders')) {
    return;
  }
  const activeRows = database
    .prepare(
      `SELECT id, relative_path
       FROM archive_catalog_local_creator_folders
       WHERE is_active = 1
         AND NOT (COALESCE(match_method, '') = 'manual-admission' AND gallery_folder_id IS NULL)
       ORDER BY id ASC`
    )
    .all() as Array<{ id: number; relative_path: string }>;

  const idsByKey = new Map<string, number[]>();
  for (const row of activeRows) {
    const key = normalizeCreatorFolderOccupationKey(row.relative_path);
    const list = idsByKey.get(key) ?? [];
    list.push(row.id);
    idsByKey.set(key, list);
  }

  const duplicates: Array<{ ids: string; cnt: number }> = [];
  for (const ids of idsByKey.values()) {
    if (ids.length > 1) {
      duplicates.push({ ids: ids.join(','), cnt: ids.length });
    }
  }

  if (duplicates.length > 0) {
    const summary = duplicates.map((row) => `[ids=${row.ids}, count=${row.cnt}]`).join(', ');
    throw new Error(
      `STORAGE_VOLUME_MIGRATION_CONFLICT: archive_catalog_local_creator_folders contains duplicate active Unicode/case-folded creator folders (${summary}). Resolve active duplicates before applying migration 000034.`
    );
  }
}

export class CreatorVolumeInvariantError extends Error {
  public readonly status = 409;

  constructor(
    public readonly code: 'CREATOR_MULTI_VOLUME_CONFLICT' | 'CREATOR_FOLDER_UNICODE_CONFLICT',
    message: string
  ) {
    super(message);
    this.name = 'CreatorVolumeInvariantError';
  }
}

/**
 * Authoritative TypeScript enforcement of Wave 6 invariants:
 * 1. One canonical creator belongs to at most one storage volume (all active local folders share volume_id).
 * 2. Cross-volume creator directory occupation is unique under full Unicode NFKC + case folding
 *    (never relying solely on SQLite's ASCII-only LOWER()).
 */
export function assertCreatorVolumeInvariants(
  database: DatabaseSync,
  input: {
    creatorId: number | null;
    volumeId: number;
    relativePath: string;
    excludeRowId?: number;
    allowTransitionalManualAdmission?: boolean;
  }
): void {
  if (!tableExists(database, 'archive_catalog_local_creator_folders')) {
    return;
  }
  const hasVolumeCol = database
    .prepare("SELECT 1 FROM pragma_table_info('archive_catalog_local_creator_folders') WHERE name = 'volume_id' LIMIT 1")
    .get();
  if (!hasVolumeCol) {
    return;
  }

  if (input.creatorId !== null) {
    const otherVolumeRow = database
      .prepare(
        `SELECT id, volume_id
         FROM archive_catalog_local_creator_folders
         WHERE creator_id = ?
           AND is_active = 1
           AND volume_id <> ?
           AND (? IS NULL OR id <> ?)
         LIMIT 1`
      )
      .get(input.creatorId, input.volumeId, input.excludeRowId ?? null, input.excludeRowId ?? null) as
      | { id: number; volume_id: number }
      | undefined;

    if (otherVolumeRow) {
      throw new CreatorVolumeInvariantError(
        'CREATOR_MULTI_VOLUME_CONFLICT',
        `Canonical creator #${input.creatorId} already has an active folder on storage volume #${otherVolumeRow.volume_id}; a canonical creator may belong to only one storage volume.`
      );
    }
  }

  if (!input.allowTransitionalManualAdmission) {
    const targetKey = normalizeCreatorFolderOccupationKey(input.relativePath);
    const activeRows = database
      .prepare(
        `SELECT id, volume_id, relative_path
         FROM archive_catalog_local_creator_folders
         WHERE is_active = 1
           AND NOT (COALESCE(match_method, '') = 'manual-admission' AND gallery_folder_id IS NULL)
           AND (? IS NULL OR id <> ?)`
      )
      .all(input.excludeRowId ?? null, input.excludeRowId ?? null) as Array<{
      id: number;
      volume_id: number;
      relative_path: string;
    }>;

    for (const row of activeRows) {
      if (normalizeCreatorFolderOccupationKey(row.relative_path) === targetKey) {
        throw new CreatorVolumeInvariantError(
          'CREATOR_FOLDER_UNICODE_CONFLICT',
          `Active creator folder occupation collides under Unicode NFKC/case normalization with existing folder #${row.id} on storage volume #${row.volume_id}.`
        );
      }
    }
  }
}

export class MultiVolumeOperationUnsupportedError extends Error {
  public readonly status = 409;
  public readonly code = 'MULTI_VOLUME_OPERATION_UNSUPPORTED_IN_6A' as const;

  constructor(message: string) {
    super(message);
    this.name = 'MultiVolumeOperationUnsupportedError';
  }
}

/**
 * Returns true if the loaded SQLite database contains any secondary storage volume rows or
 * references outside PRIMARY_VOLUME_ID (1). Used by #6A fail-closed guards on legacy
 * single-volume scan/delete/ingest paths before #6B multi-volume writers land.
 */
export function hasSecondaryVolumeData(database: DatabaseSync): boolean {
  if (!tableExists(database, 'storage_volumes')) {
    return false;
  }
  if (database.prepare('SELECT 1 FROM storage_volumes WHERE id <> ? LIMIT 1').get(PRIMARY_VOLUME_ID)) {
    return true;
  }
  const checkTableVolume = (tableName: string, columnName: string): boolean => {
    if (!tableExists(database, tableName)) return false;
    const hasCol = database
      .prepare(`SELECT 1 FROM pragma_table_info('${tableName}') WHERE name = ? LIMIT 1`)
      .get(columnName);
    if (!hasCol) return false;
    return Boolean(
      database
        .prepare(`SELECT 1 FROM ${tableName} WHERE ${columnName} IS NOT NULL AND ${columnName} <> ? LIMIT 1`)
        .get(PRIMARY_VOLUME_ID)
    );
  };
  return (
    checkTableVolume('folders', 'volume_id') ||
    checkTableVolume('archive_catalog_local_creator_folders', 'volume_id') ||
    checkTableVolume('removal_operations', 'volume_id')
  );
}

export function assertPrimaryOnlyOperationSupportedIn6A(
  database: DatabaseSync,
  operationLabel: string,
  targetVolumeId?: number | null
): void {
  if (targetVolumeId !== undefined && targetVolumeId !== null) {
    if (targetVolumeId !== PRIMARY_VOLUME_ID) {
      throw new MultiVolumeOperationUnsupportedError(
        `${operationLabel} targeting secondary storage volume #${targetVolumeId} is blocked in PR #6A (multi-volume mutations require #6B).`
      );
    }
    return;
  }
  if (hasSecondaryVolumeData(database)) {
    throw new MultiVolumeOperationUnsupportedError(
      `${operationLabel} is blocked because this database contains secondary storage volume records; multi-volume scanning and mutations require #6B.`
    );
  }
}

export interface StorageVolumeBootstrapResult {
  bootstrapped: boolean;
  volumeId: number;
  volumeUuid: string;
  rootPath: string;
  legacyGalleryRoot: string | null;
}

/**
 * Phase B runtime bootstrap for migration 000034.
 * Runs synchronously inside a SAVEPOINT / BEGIN IMMEDIATE transaction immediately after
 * migration 000034 (and before completeManagedCreatorMigration) as well as on :memory: DBs.
 * Performs ZERO filesystem I/O against GALLERY_ROOT (Q1=A).
 */
export function completeStorageVolumeBootstrap(
  database: DatabaseSync,
  galleryRoot: string
): StorageVolumeBootstrapResult | null {
  if (!tableExists(database, 'storage_volumes')) {
    return null;
  }

  const row = database
    .prepare(
      `SELECT id, volume_uuid, root_path, canonical_root_key, last_applied_env_root, legacy_gallery_root, identity_meta_json
       FROM storage_volumes
       WHERE id = ?`
    )
    .get(PRIMARY_VOLUME_ID) as
    | {
        id: number;
        volume_uuid: string;
        root_path: string;
        canonical_root_key: string;
        last_applied_env_root: string | null;
        legacy_gallery_root: string | null;
        identity_meta_json: string | null;
      }
    | undefined;

  const normalizedRoot = normalizeVolumeRootPath(galleryRoot);
  const rootKey = computeCanonicalRootKey(normalizedRoot);

  // Extract persisted legacy identity metadata if present (pure DB read, zero disk writes).
  let legacyCanonicalRoot: string | null = null;
  let inheritedIdentityMeta: StorageVolumeIdentityMeta | null = null;
  if (tableExists(database, 'app_settings')) {
    const rawIdentity = database
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(LIBRARY_IDENTITY_SETTING_KEY) as { value: string } | undefined;
    if (rawIdentity?.value) {
      try {
        const parsed = JSON.parse(rawIdentity.value) as {
          canonicalRoot?: unknown;
          volumeHint?: { dev?: string; ino?: string };
          anchorFolders?: Array<{ folderPath: string; sampleWorkPath?: string; dev?: string; ino?: string }>;
        };
        if (typeof parsed.canonicalRoot === 'string' && parsed.canonicalRoot.trim().length > 0) {
          legacyCanonicalRoot = parsed.canonicalRoot.trim();
        }
        if (parsed.volumeHint || (Array.isArray(parsed.anchorFolders) && parsed.anchorFolders.length > 0)) {
          inheritedIdentityMeta = {
            anchorVersion: 1,
            ...(parsed.volumeHint ? { volumeHint: parsed.volumeHint } : {}),
            ...(Array.isArray(parsed.anchorFolders) ? { anchorFolders: parsed.anchorFolders.slice(0, 10) } : {})
          };
        }
      } catch {
        // Ignore malformed legacy identity JSON during bootstrap; preflight handles it fail-closed.
      }
    }
  }

  // Persist the exact original galleryRoot string used by legacy reelSourceIdentity hashes.
  // Once persisted in legacy_gallery_root, it is NEVER overwritten by rebinds or env changes (#4=B).
  const initialLegacyGalleryRoot = legacyCanonicalRoot ?? galleryRoot;

  if (!row) {
    const volumeUuid = randomUUID();
    const runInsert = () => {
      database
        .prepare(
          `INSERT INTO storage_volumes (
             id, volume_uuid, slug, display_name, driver_kind,
             root_path, canonical_root_key, last_applied_env_root, legacy_gallery_root,
             is_primary, is_enabled, is_writable, is_default_ingest_target, access_mode,
             identity_meta_json, sort_order
           ) VALUES (?, ?, 'primary', 'Primary Library', 'local', ?, ?, ?, ?, 1, 1, 1, 1, 'read_write', ?, 0)`
        )
        .run(
          PRIMARY_VOLUME_ID,
          volumeUuid,
          normalizedRoot,
          rootKey,
          normalizedRoot,
          initialLegacyGalleryRoot,
          inheritedIdentityMeta ? JSON.stringify(inheritedIdentityMeta) : null
        );
    };
    runInBootstrapTransaction(database, runInsert);
    return {
      bootstrapped: true,
      volumeId: PRIMARY_VOLUME_ID,
      volumeUuid,
      rootPath: normalizedRoot,
      legacyGalleryRoot: initialLegacyGalleryRoot
    };
  }

  const needsPrimaryBootstrap =
    row.volume_uuid === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER ||
    row.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER ||
    row.canonical_root_key === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER;

  if (!needsPrimaryBootstrap) {
    // Idempotent backfill ONLY if legacy_gallery_root is somehow still NULL on primary volume.
    if (row.legacy_gallery_root === null) {
      runInBootstrapTransaction(database, () => {
        database
          .prepare('UPDATE storage_volumes SET legacy_gallery_root = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND legacy_gallery_root IS NULL')
          .run(initialLegacyGalleryRoot, PRIMARY_VOLUME_ID);
      });
    }
    return {
      bootstrapped: false,
      volumeId: row.id,
      volumeUuid: row.volume_uuid,
      rootPath: row.root_path,
      legacyGalleryRoot: row.legacy_gallery_root ?? initialLegacyGalleryRoot
    };
  }

  const volumeUuid = randomUUID();
  runInBootstrapTransaction(database, () => {
    database
      .prepare(
        `UPDATE storage_volumes
         SET volume_uuid = ?,
             root_path = ?,
             canonical_root_key = ?,
             last_applied_env_root = ?,
             legacy_gallery_root = COALESCE(legacy_gallery_root, ?),
             identity_meta_json = COALESCE(identity_meta_json, ?),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run(
        volumeUuid,
        normalizedRoot,
        rootKey,
        normalizedRoot,
        initialLegacyGalleryRoot,
        inheritedIdentityMeta ? JSON.stringify(inheritedIdentityMeta) : null,
        PRIMARY_VOLUME_ID
      );
  });

  return {
    bootstrapped: true,
    volumeId: PRIMARY_VOLUME_ID,
    volumeUuid,
    rootPath: normalizedRoot,
    legacyGalleryRoot: row.legacy_gallery_root ?? initialLegacyGalleryRoot
  };
}

function runInBootstrapTransaction(database: DatabaseSync, fn: () => void): void {
  const inTx = (database as DatabaseSync & { isTransaction?: boolean }).isTransaction === true;
  if (inTx) {
    database.exec('SAVEPOINT storage_volume_bootstrap');
    try {
      fn();
      database.exec('RELEASE storage_volume_bootstrap');
    } catch (error) {
      try {
        database.exec('ROLLBACK TO storage_volume_bootstrap; RELEASE storage_volume_bootstrap');
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
    return;
  }

  database.exec('BEGIN IMMEDIATE');
  try {
    fn();
    database.exec('COMMIT');
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // Ignore rollback failure.
    }
    throw error;
  }
}
