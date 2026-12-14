import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ImageRecord } from '../types/models.js';
import { appConfig } from '../config/env.js';
import { LIBRARY_IDENTITY_SETTING_KEY } from '../constants/app-setting-keys.js';
import { databaseManager } from '../db/database.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import { PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER, PRIMARY_VOLUME_ID } from '../db/storage-volume-bootstrap.js';
import {
  derivativeVersion,
  derivativeSourceVersion,
} from './derivative-version.js';
import { safeJoin } from './path-utils.js';

export type ReelVersionRecord = Pick<
  ImageRecord,
  'id' | 'relative_path' | 'checksum_or_fingerprint' | 'file_size' | 'mtime_ms'
> & {
  folder_id?: number;
};

export interface ReelRemuxLocation {
  version: string;
  mediaType: string;
  output: string;
  namespace: string;
  isLegacy: boolean;
}

export type VideoStoryboardLocation = ReelRemuxLocation;

interface CachedReelDbNamespaces {
  versionKey: string;
  primaryNamespace: string;
  primaryVolumeUuid: string | null;
  primaryLegacyGalleryRoot: string | null;
  hasStorageVolumes: boolean;
}

const MAX_REEL_ORIGINAL_VERSION_CACHE_SIZE = 32_768;
const reelOriginalVersionCache = new Map<string, string>();
const dbNamespaceCache = new WeakMap<DatabaseSync, CachedReelDbNamespaces>();
const dbVersionStmtCache = new WeakMap<DatabaseSync, StatementSync>();

function readDbVersionKey(database: DatabaseSync): string {
  let stmt = dbVersionStmtCache.get(database);
  if (!stmt) {
    stmt = database.prepare(
      'SELECT total_changes() AS changes, data_version, schema_version FROM pragma_data_version, pragma_schema_version'
    );
    dbVersionStmtCache.set(database, stmt);
  }
  const row = stmt.get() as { changes: number; data_version: number; schema_version: number };
  return `${row.changes}:${row.data_version}:${row.schema_version}`;
}

function normalizeNonPlaceholder(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER) {
    return null;
  }
  return trimmed;
}

function readDbReelNamespaces(): CachedReelDbNamespaces | null {
  const database = databaseManager.getOpenConnectionOrNull();
  if (!database) {
    return null;
  }

  let versionKey: string;
  try {
    versionKey = readDbVersionKey(database);
  } catch {
    return null;
  }

  const cached = dbNamespaceCache.get(database);
  if (cached && cached.versionKey === versionKey) {
    return cached;
  }

  let libraryId: string | null = null;
  if (tableExists(database, 'app_settings')) {
    try {
      const raw = database
        .prepare('SELECT value FROM app_settings WHERE key = ?')
        .get(LIBRARY_IDENTITY_SETTING_KEY) as { value?: string } | undefined;
      if (raw?.value) {
        const parsed = JSON.parse(raw.value) as { libraryId?: unknown };
        libraryId = normalizeNonPlaceholder(parsed?.libraryId);
      }
    } catch {
      libraryId = null;
    }
  }

  let primaryVolumeUuid: string | null = null;
  let primaryLegacyGalleryRoot: string | null = null;
  const hasStorageVolumes = tableExists(database, 'storage_volumes');
  if (hasStorageVolumes) {
    try {
      const row = database
        .prepare(
          `SELECT volume_uuid, legacy_gallery_root
           FROM storage_volumes
           WHERE is_primary = 1 OR id = ?
           ORDER BY is_primary DESC, id ASC
           LIMIT 1`
        )
        .get(PRIMARY_VOLUME_ID) as { volume_uuid?: string; legacy_gallery_root?: string | null } | undefined;
      primaryVolumeUuid = normalizeNonPlaceholder(row?.volume_uuid);
      primaryLegacyGalleryRoot = normalizeNonPlaceholder(row?.legacy_gallery_root);
    } catch {
      primaryVolumeUuid = null;
      primaryLegacyGalleryRoot = null;
    }
  }

  const primaryNamespace = libraryId ?? primaryVolumeUuid ?? appConfig.galleryRoot;
  const snapshot: CachedReelDbNamespaces = {
    versionKey,
    primaryNamespace,
    primaryVolumeUuid,
    primaryLegacyGalleryRoot,
    hasStorageVolumes
  };
  dbNamespaceCache.set(database, snapshot);
  return snapshot;
}

function readFolderVolumeLegacyGalleryRoot(folderId: number | undefined): string | null {
  if (folderId === undefined) {
    return null;
  }
  const database = databaseManager.getOpenConnectionOrNull();
  if (!database || !tableExists(database, 'storage_volumes') || !tableHasColumn(database, 'folders', 'volume_id')) {
    return null;
  }
  try {
    const row = database
      .prepare(
        `SELECT sv.legacy_gallery_root
         FROM folders f
         JOIN storage_volumes sv ON sv.id = f.volume_id
         WHERE f.id = ?`
      )
      .get(folderId) as { legacy_gallery_root?: string | null } | undefined;
    return normalizeNonPlaceholder(row?.legacy_gallery_root);
  } catch {
    return null;
  }
}

function resolvePrimaryReelNamespace(): string {
  return readDbReelNamespaces()?.primaryNamespace ?? appConfig.galleryRoot;
}

function reelSourceIdentityWithNamespace(namespace: string, image: ReelVersionRecord): string {
  // IDs can be reused after an index reset. Bind caches to the stable library/volume
  // namespace and the specific indexed source, without exposing paths.
  return createHash('sha256')
    .update(
      JSON.stringify([
        namespace,
        image.id,
        image.relative_path,
        image.checksum_or_fingerprint,
      ]),
    )
    .digest('hex')
    .slice(0, 24);
}

function buildReelRemuxLocationForNamespace(
  namespace: string,
  image: ReelVersionRecord,
  isLegacy: boolean
): ReelRemuxLocation {
  const mediaType = `video-remux:${reelSourceIdentityWithNamespace(namespace, image)}`;
  const version = derivativeVersion(
    derivativeSourceVersion(image.file_size, image.mtime_ms),
    'preview',
    mediaType,
  );
  return {
    version,
    mediaType,
    output: safeJoin(
      appConfig.previewsDir,
      `${REEL_REMUX_DIRECTORY_NAME}/${image.id}/${version}.mp4`,
    ),
    namespace,
    isLegacy
  };
}

function buildVideoStoryboardLocationForNamespace(
  namespace: string,
  image: ReelVersionRecord,
  isLegacy: boolean
): VideoStoryboardLocation {
  const mediaType = `video-storyboard:${reelSourceIdentityWithNamespace(namespace, image)}`;
  const version = derivativeVersion(
    derivativeSourceVersion(image.file_size, image.mtime_ms),
    'preview',
    mediaType,
  );
  return {
    version,
    mediaType,
    output: safeJoin(
      appConfig.previewsDir,
      `${VIDEO_STORYBOARDS_DIRECTORY_NAME}/${image.id}/${version}.webp`,
    ),
    namespace,
    isLegacy
  };
}

function collectOrderedReelNamespaces(image: ReelVersionRecord): Array<{ namespace: string; isLegacy: boolean }> {
  const dbNamespaces = readDbReelNamespaces();
  const primaryNamespace = dbNamespaces?.primaryNamespace ?? appConfig.galleryRoot;
  const seen = new Set<string>([primaryNamespace]);
  const ordered: Array<{ namespace: string; isLegacy: boolean }> = [
    { namespace: primaryNamespace, isLegacy: false }
  ];

  // Fallback 1: primary volume UUID if libraryId was persisted after an earlier write.
  if (dbNamespaces?.primaryVolumeUuid && !seen.has(dbNamespaces.primaryVolumeUuid)) {
    seen.add(dbNamespaces.primaryVolumeUuid);
    ordered.push({ namespace: dbNamespaces.primaryVolumeUuid, isLegacy: true });
  }

  // Fallback 2 (#4=B hard requirement): DB-persisted legacy_gallery_root ONLY (never runtime appConfig.galleryRoot).
  const folderLegacyRoot = readFolderVolumeLegacyGalleryRoot(image.folder_id);
  if (folderLegacyRoot && !seen.has(folderLegacyRoot)) {
    seen.add(folderLegacyRoot);
    ordered.push({ namespace: folderLegacyRoot, isLegacy: true });
  }

  if (dbNamespaces?.primaryLegacyGalleryRoot && !seen.has(dbNamespaces.primaryLegacyGalleryRoot)) {
    seen.add(dbNamespaces.primaryLegacyGalleryRoot);
    ordered.push({ namespace: dbNamespaces.primaryLegacyGalleryRoot, isLegacy: true });
  }

  return ordered;
}

export function clearReelSourceVersionCache(): void {
  reelOriginalVersionCache.clear();
}

export function getReelOriginalVersion(image: ReelVersionRecord): string {
  const namespace = resolvePrimaryReelNamespace();
  const sourceVer = derivativeSourceVersion(image.file_size, image.mtime_ms);
  const cacheKey = `${namespace}\0${image.id}\0${image.relative_path}\0${image.checksum_or_fingerprint}\0${sourceVer}`;
  const cached = reelOriginalVersionCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const digest = createHash('sha256')
    .update(
      `${reelSourceIdentityWithNamespace(namespace, image)}|${sourceVer}|reel-original-v1`,
    )
    .digest('hex')
    .slice(0, 24);
  if (reelOriginalVersionCache.size >= MAX_REEL_ORIGINAL_VERSION_CACHE_SIZE) {
    const oldestKey = reelOriginalVersionCache.keys().next().value;
    if (oldestKey !== undefined) {
      reelOriginalVersionCache.delete(oldestKey);
    }
  }
  reelOriginalVersionCache.set(cacheKey, digest);
  return digest;
}

export const REEL_REMUX_DIRECTORY_NAME = '.reel-remux';
export const VIDEO_STORYBOARDS_DIRECTORY_NAME = '.video-storyboards';

export function getReelRemuxRootDir(): string {
  return safeJoin(appConfig.previewsDir, REEL_REMUX_DIRECTORY_NAME);
}

export function getVideoStoryboardsRootDir(): string {
  return safeJoin(appConfig.previewsDir, VIDEO_STORYBOARDS_DIRECTORY_NAME);
}

export function getReelRemuxCandidateLocations(image: ReelVersionRecord): ReelRemuxLocation[] {
  return collectOrderedReelNamespaces(image).map(({ namespace, isLegacy }) =>
    buildReelRemuxLocationForNamespace(namespace, image, isLegacy)
  );
}

export function getReelRemuxLocation(image: ReelVersionRecord) {
  const primary = buildReelRemuxLocationForNamespace(resolvePrimaryReelNamespace(), image, false);
  return {
    version: primary.version,
    mediaType: primary.mediaType,
    output: primary.output
  };
}

export function getVideoStoryboardCandidateLocations(image: ReelVersionRecord): VideoStoryboardLocation[] {
  return collectOrderedReelNamespaces(image).map(({ namespace, isLegacy }) =>
    buildVideoStoryboardLocationForNamespace(namespace, image, isLegacy)
  );
}

export function getVideoStoryboardLocation(image: ReelVersionRecord) {
  const primary = buildVideoStoryboardLocationForNamespace(resolvePrimaryReelNamespace(), image, false);
  return {
    version: primary.version,
    mediaType: primary.mediaType,
    output: primary.output
  };
}
