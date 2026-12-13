import type { DatabaseSync } from 'node:sqlite';
import type { GalleryStatistics } from '../db/gallery-statistics-repository.js';

export const DEFAULT_GALLERY_STATISTICS_CACHE_TTL_MS = 300_000;

interface CachedGalleryStatisticsEntry {
  db: DatabaseSync;
  generation: number;
  value: GalleryStatistics;
  expiresAt: number;
}

let cachedEntry: CachedGalleryStatisticsEntry | null = null;
let invalidationVersion = 0;

/**
 * Short-lived summary cache for canonical galleryStatistics.
 *
 * Unlike createUnchangedReadCache (which busts on any SQLite data_version or
 * total_changes bump, including unrelated likes/settings or background
 * resource-catalog worker writes), this cache holds a bounded TTL snapshot
 * per DB connection/generation and is explicitly invalidated by all write
 * paths affecting the 10 canonical statistics tables.
 *
 * Open transactions always bypass and clear the cache so uncommitted or
 * rolled-back snapshots can never leak.
 */
export function getCachedGalleryStatistics(
  db: DatabaseSync,
  generation: number,
  loader: () => GalleryStatistics,
  ttlMs = DEFAULT_GALLERY_STATISTICS_CACHE_TTL_MS
): GalleryStatistics {
  if ((db as DatabaseSync & { isTransaction?: boolean }).isTransaction !== false) {
    cachedEntry = null;
    return loader();
  }

  const now = Date.now();
  if (
    cachedEntry !== null &&
    cachedEntry.db === db &&
    cachedEntry.generation === generation &&
    now < cachedEntry.expiresAt
  ) {
    return { ...cachedEntry.value };
  }

  const value = loader();
  if (ttlMs > 0) {
    cachedEntry = {
      db,
      generation,
      value: { ...value },
      expiresAt: now + ttlMs
    };
  } else {
    cachedEntry = null;
  }

  return { ...value };
}

export function getGalleryStatisticsInvalidationVersion(): number {
  return invalidationVersion;
}

export function invalidateGalleryStatisticsCache(): void {
  invalidationVersion += 1;
  cachedEntry = null;
}
