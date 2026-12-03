import type { FeedMode, GalleryStatistics } from '../types/api';

export const HOME_FEED_MODE_STORAGE_KEY = 'cosgallery-home-feed-mode';
export const HOME_MODE_COVERS_STORAGE_KEY = 'cosgallery-home-mode-covers';
export const SIDEBAR_GALLERY_STATS_STORAGE_KEY = 'cosgallery-sidebar-gallery-stats';

const VALID_FEED_MODES = new Set<FeedMode>(['recent', 'rediscover', 'random']);

export function parseFeedMode(value: unknown): FeedMode | null {
  if (typeof value !== 'string') {
    return null;
  }

  return VALID_FEED_MODES.has(value as FeedMode) ? (value as FeedMode) : null;
}

export function readRememberedHomeFeedMode(): FeedMode | null {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    return parseFeedMode(window.localStorage.getItem(HOME_FEED_MODE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function writeRememberedHomeFeedMode(mode: FeedMode): void {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    window.localStorage.setItem(HOME_FEED_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota/security errors.
  }
}

export function clearRememberedHomeFeedMode(): void {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    window.localStorage.removeItem(HOME_FEED_MODE_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function readCachedModeCovers(): Array<string | null> {
  if (typeof window === 'undefined') {
    return [];
  }

  try {
    const raw = window.sessionStorage.getItem(HOME_MODE_COVERS_STORAGE_KEY);
    if (!raw) {
      return [];
    }

    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed.slice(0, 3).map((entry) => (typeof entry === 'string' && entry.trim().length > 0 ? entry : null));
  } catch {
    return [];
  }
}

export function writeCachedModeCovers(urls: Array<string | null | undefined>): void {
  if (typeof window === 'undefined') {
    return;
  }

  const normalized = urls
    .slice(0, 3)
    .map((entry) => (typeof entry === 'string' && entry.trim().length > 0 ? entry : null));

  if (!normalized.some((entry) => entry !== null)) {
    return;
  }

  try {
    window.sessionStorage.setItem(HOME_MODE_COVERS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage errors.
  }
}

export function clearCachedModeCovers(): void {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    window.sessionStorage.removeItem(HOME_MODE_COVERS_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

function isValidStatCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isValidGalleryStatistics(value: unknown): value is GalleryStatistics {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return (
    isValidStatCount(candidate.creators) &&
    isValidStatCount(candidate.works) &&
    isValidStatCount(candidate.photos)
  );
}

export function readCachedGalleryStatistics(): GalleryStatistics | null {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    const raw = window.sessionStorage.getItem(SIDEBAR_GALLERY_STATS_STORAGE_KEY);
    if (!raw) {
      return null;
    }

    const parsed = JSON.parse(raw) as unknown;
    if (!isValidGalleryStatistics(parsed)) {
      return null;
    }

    return {
      creators: parsed.creators,
      works: parsed.works,
      photos: parsed.photos
    };
  } catch {
    return null;
  }
}

export function writeCachedGalleryStatistics(stats: GalleryStatistics): void {
  if (typeof window === 'undefined' || !isValidGalleryStatistics(stats)) {
    return;
  }

  try {
    window.sessionStorage.setItem(
      SIDEBAR_GALLERY_STATS_STORAGE_KEY,
      JSON.stringify({
        creators: stats.creators,
        works: stats.works,
        photos: stats.photos
      })
    );
  } catch {
    // Ignore storage errors.
  }
}

export function clearCachedGalleryStatistics(): void {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    window.sessionStorage.removeItem(SIDEBAR_GALLERY_STATS_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}
