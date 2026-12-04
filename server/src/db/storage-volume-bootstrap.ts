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

export function assertNoActiveCreatorFolderCaseDuplicates(database: DatabaseSync): void {
  if (!tableExists(database, 'archive_catalog_local_creator_folders')) {
    return;
  }
  const duplicates = database
    .prepare(
      `SELECT LOWER(relative_path) AS folded_path, GROUP_CONCAT(id) AS ids, COUNT(*) AS cnt
       FROM archive_catalog_local_creator_folders
       WHERE is_active = 1
         AND NOT (COALESCE(match_method, '') = 'manual-admission' AND gallery_folder_id IS NULL)
       GROUP BY LOWER(relative_path)
       HAVING COUNT(*) > 1`
    )
    .all() as Array<{ folded_path: string; ids: string; cnt: number }>;

  if (duplicates.length > 0) {
    const summary = duplicates.map((row) => `[ids=${row.ids}, count=${row.cnt}]`).join(', ');
    throw new Error(
      `STORAGE_VOLUME_MIGRATION_CONFLICT: archive_catalog_local_creator_folders contains duplicate active case-insensitive creator folders (${summary}). Resolve active duplicates before applying migration 000034.`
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
