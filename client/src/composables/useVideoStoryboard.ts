import { onBeforeUnmount, shallowRef, watch } from 'vue';
import type { ThumbnailStoryboard, ThumbnailTile } from 'vidstack';

import type { VideoStoryboardPayload } from '../types/api';
import { mediaAccessKey } from '../utils/media-load-diagnostics';

export type VideoStoryboardScope = 'gallery' | 'reels';

export interface UseVideoStoryboardOptions {
  scope: VideoStoryboardScope;
  mediaId: () => number | null | undefined;
  mediaVersion?: () => string | null | undefined;
  enabled: () => boolean;
  storyboardReady?: () => boolean;
  playbackStable: () => boolean;
  prewarmDelayMs?: number;
}

interface UnavailableCacheEntry {
  expiresAt: number;
  fromWarmHint: boolean;
}

const DEFAULT_PREWARM_DELAY_MS = 1000;
const TRANSIENT_ERROR_COOLDOWN_MS = 30_000;
const UNAVAILABLE_CACHE_TTL_MS = 120_000;
const MAX_STORYBOARD_CACHE_ENTRIES = 128;
const MAX_UNAVAILABLE_CACHE_ENTRIES = 256;
const MAX_TRANSIENT_COOLDOWN_ENTRIES = 256;

const storyboardCache = new Map<string, ThumbnailStoryboard>();
const unavailableCache = new Map<string, UnavailableCacheEntry>();
const transientCooldownCache = new Map<string, number>();
let cacheEpoch = 0;

export function clearVideoStoryboardCache(): void {
  cacheEpoch += 1;
  storyboardCache.clear();
  unavailableCache.clear();
  transientCooldownCache.clear();
}

function normalizeMediaId(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function normalizeMediaVersion(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.includes('?')) {
    try {
      const parsed = new URL(trimmed, resolveOrigin());
      return parsed.searchParams.get('v')?.trim() ?? '';
    } catch {
      return '';
    }
  }
  if (trimmed.startsWith('/') || /^https?:\/\//i.test(trimmed)) {
    return '';
  }
  return trimmed;
}

function buildCacheKey(scope: VideoStoryboardScope, mediaId: number, mediaVersion: string): string {
  return `${mediaAccessKey()}:${scope}:${mediaId}:${mediaVersion}`;
}

function getCachedStoryboard(key: string): ThumbnailStoryboard | null {
  const existing = storyboardCache.get(key);
  if (!existing) return null;
  storyboardCache.delete(key);
  storyboardCache.set(key, existing);
  return existing;
}

function setCachedStoryboard(key: string, value: ThumbnailStoryboard): void {
  if (storyboardCache.has(key)) {
    storyboardCache.delete(key);
  } else if (storyboardCache.size >= MAX_STORYBOARD_CACHE_ENTRIES) {
    const oldestKey = storyboardCache.keys().next().value;
    if (oldestKey !== undefined) {
      storyboardCache.delete(oldestKey);
    }
  }
  storyboardCache.set(key, value);
}

function getActiveUnavailableEntry(key: string): UnavailableCacheEntry | null {
  const entry = unavailableCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    unavailableCache.delete(key);
    return null;
  }
  return entry;
}

function isBlockedByUnavailableCache(key: string, isWarmReady: boolean): boolean {
  const entry = getActiveUnavailableEntry(key);
  if (!entry) return false;
  // A cold 404 (e.g. anonymous viewer before an admin warmed the storyboard) is
  // invalidated as soon as playback metadata reports `storyboardReady: true`.
  if (isWarmReady && !entry.fromWarmHint) {
    unavailableCache.delete(key);
    return false;
  }
  return true;
}

function markUnavailable(key: string, fromWarmHint: boolean): void {
  transientCooldownCache.delete(key);
  if (unavailableCache.has(key)) {
    unavailableCache.delete(key);
  } else if (unavailableCache.size >= MAX_UNAVAILABLE_CACHE_ENTRIES) {
    const oldestKey = unavailableCache.keys().next().value;
    if (oldestKey !== undefined) {
      unavailableCache.delete(oldestKey);
    }
  }
  unavailableCache.set(key, {
    expiresAt: Date.now() + UNAVAILABLE_CACHE_TTL_MS,
    fromWarmHint
  });
}

function isInTransientCooldown(key: string): boolean {
  const expiresAt = transientCooldownCache.get(key);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    transientCooldownCache.delete(key);
    return false;
  }
  return true;
}

function markTransientCooldown(key: string): void {
  if (transientCooldownCache.has(key)) {
    transientCooldownCache.delete(key);
  } else if (transientCooldownCache.size >= MAX_TRANSIENT_COOLDOWN_ENTRIES) {
    const oldestKey = transientCooldownCache.keys().next().value;
    if (oldestKey !== undefined) {
      transientCooldownCache.delete(oldestKey);
    }
  }
  transientCooldownCache.set(key, Date.now() + TRANSIENT_ERROR_COOLDOWN_MS);
}

function resolveOrigin(): string {
  if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    return window.location.origin;
  }
  return 'http://localhost';
}

export function toVidstackStoryboard(payload: unknown): ThumbnailStoryboard | null {
  if (!payload || typeof payload !== 'object') return null;
  const candidate = payload as Partial<VideoStoryboardPayload>;
  if (
    typeof candidate.sheetUrl !== 'string' ||
    !candidate.sheetUrl.trim() ||
    typeof candidate.tileWidth !== 'number' ||
    !Number.isFinite(candidate.tileWidth) ||
    candidate.tileWidth <= 0 ||
    typeof candidate.tileHeight !== 'number' ||
    !Number.isFinite(candidate.tileHeight) ||
    candidate.tileHeight <= 0 ||
    !Array.isArray(candidate.tiles) ||
    candidate.tiles.length === 0
  ) {
    return null;
  }

  let absoluteUrl: string;
  try {
    absoluteUrl = new URL(candidate.sheetUrl, resolveOrigin()).href;
  } catch {
    return null;
  }

  const tiles: ThumbnailTile[] = [];
  for (const tile of candidate.tiles) {
    if (
      !tile ||
      typeof tile !== 'object' ||
      typeof tile.startTime !== 'number' ||
      !Number.isFinite(tile.startTime) ||
      tile.startTime < 0 ||
      typeof tile.x !== 'number' ||
      !Number.isFinite(tile.x) ||
      tile.x < 0 ||
      typeof tile.y !== 'number' ||
      !Number.isFinite(tile.y) ||
      tile.y < 0
    ) {
      return null;
    }
    tiles.push({
      startTime: tile.startTime,
      x: tile.x,
      y: tile.y
    });
  }

  if (tiles.length === 0) return null;
  if (tiles[0].startTime !== 0) {
    tiles[0] = { ...tiles[0], startTime: 0 };
  }

  return {
    url: absoluteUrl,
    tileWidth: candidate.tileWidth,
    tileHeight: candidate.tileHeight,
    tiles
  };
}

export function useVideoStoryboard(options: UseVideoStoryboardOptions) {
  const storyboard = shallowRef<ThumbnailStoryboard | null>(null);
  const prewarmDelayMs = Math.max(0, options.prewarmDelayMs ?? DEFAULT_PREWARM_DELAY_MS);

  let controller: AbortController | null = null;
  let inFlightKey: string | null = null;
  let inFlightEpoch: number | null = null;
  let currentLoadedKey: string | null = null;
  let prewarmTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduledKey: string | null = null;
  let disposed = false;

  function clearPrewarmTimer(): void {
    if (prewarmTimer !== null) {
      clearTimeout(prewarmTimer);
      prewarmTimer = null;
    }
    scheduledKey = null;
  }

  function abortInFlight(): void {
    if (controller) {
      controller.abort();
      controller = null;
    }
    inFlightKey = null;
    inFlightEpoch = null;
  }

  function cancelPending(): void {
    clearPrewarmTimer();
    abortInFlight();
  }

  function currentKeyFor(mediaId: number): string {
    return buildCacheKey(options.scope, mediaId, normalizeMediaVersion(options.mediaVersion?.()));
  }

  async function fetchStoryboard(mediaId: number, key: string, fromWarmHint: boolean): Promise<void> {
    if (disposed) return;
    if (inFlightKey === key && inFlightEpoch === cacheEpoch && controller) return;

    cancelPending();
    const requestEpoch = cacheEpoch;
    const activeController = new AbortController();
    controller = activeController;
    inFlightKey = key;
    inFlightEpoch = requestEpoch;

    const endpoint =
      options.scope === 'reels'
        ? `/api/reels/media/${mediaId}/storyboard`
        : `/api/gallery/media/${mediaId}/storyboard`;

    try {
      const response = await fetch(endpoint, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        signal: activeController.signal
      });
      if (
        disposed ||
        requestEpoch !== cacheEpoch ||
        controller !== activeController ||
        !options.enabled() ||
        normalizeMediaId(options.mediaId()) !== mediaId ||
        currentKeyFor(mediaId) !== key
      ) {
        return;
      }
      if (response.status === 404) {
        markUnavailable(key, fromWarmHint);
        return;
      }
      if (!response.ok) {
        markTransientCooldown(key);
        return;
      }

      const payload: unknown = await response.json();
      if (
        disposed ||
        requestEpoch !== cacheEpoch ||
        controller !== activeController ||
        !options.enabled() ||
        normalizeMediaId(options.mediaId()) !== mediaId ||
        currentKeyFor(mediaId) !== key
      ) {
        return;
      }
      const parsed = toVidstackStoryboard(payload);
      if (!parsed) {
        markTransientCooldown(key);
        return;
      }
      unavailableCache.delete(key);
      transientCooldownCache.delete(key);
      setCachedStoryboard(key, parsed);
      currentLoadedKey = key;
      storyboard.value = parsed;
    } catch (error) {
      // AbortError is an intentional client cancellation and must never trigger cooldown.
      const isAborted =
        activeController.signal.aborted ||
        (error instanceof Error && error.name === 'AbortError');
      if (!isAborted && !disposed && requestEpoch === cacheEpoch) {
        markTransientCooldown(key);
      }
    } finally {
      if (controller === activeController) {
        controller = null;
        inFlightKey = null;
        inFlightEpoch = null;
      }
    }
  }

  function triggerNow(): void {
    if (disposed || !options.enabled()) return;
    const mediaId = normalizeMediaId(options.mediaId());
    if (mediaId === null) return;

    const key = currentKeyFor(mediaId);
    const cached = getCachedStoryboard(key);
    if (cached) {
      cancelPending();
      currentLoadedKey = key;
      storyboard.value = cached;
      return;
    }
    const isWarmReady = Boolean(options.storyboardReady?.());
    if (isBlockedByUnavailableCache(key, isWarmReady) || isInTransientCooldown(key)) return;
    if (inFlightKey === key && inFlightEpoch === cacheEpoch && controller) return;

    clearPrewarmTimer();
    void fetchStoryboard(mediaId, key, isWarmReady);
  }

  watch(
    () => [
      options.enabled(),
      normalizeMediaId(options.mediaId()),
      normalizeMediaVersion(options.mediaVersion?.()),
      Boolean(options.storyboardReady?.()),
      options.playbackStable(),
      mediaAccessKey()
    ] as const,
    ([enabled, mediaId, mediaVersion, isWarmReady, isStable]) => {
      if (disposed || !enabled || mediaId === null) {
        cancelPending();
        currentLoadedKey = null;
        storyboard.value = null;
        return;
      }

      const key = buildCacheKey(options.scope, mediaId, mediaVersion);
      const cached = getCachedStoryboard(key);
      if (cached) {
        cancelPending();
        currentLoadedKey = key;
        storyboard.value = cached;
        return;
      }

      if (currentLoadedKey !== key) {
        currentLoadedKey = null;
        storyboard.value = null;
      }

      if (inFlightKey !== null && inFlightKey !== key) {
        abortInFlight();
      }
      if (scheduledKey !== null && scheduledKey !== key) {
        clearPrewarmTimer();
      }

      if (isBlockedByUnavailableCache(key, isWarmReady) || isInTransientCooldown(key)) {
        cancelPending();
        return;
      }

      if (isWarmReady) {
        clearPrewarmTimer();
        void fetchStoryboard(mediaId, key, true);
        return;
      }

      if (inFlightKey === key && controller) {
        return;
      }

      if (isStable) {
        if (scheduledKey === key && prewarmTimer !== null) {
          return;
        }
        clearPrewarmTimer();
        scheduledKey = key;
        prewarmTimer = setTimeout(() => {
          prewarmTimer = null;
          scheduledKey = null;
          const warmNow = Boolean(options.storyboardReady?.());
          if (
            disposed ||
            !options.enabled() ||
            normalizeMediaId(options.mediaId()) !== mediaId ||
            currentKeyFor(mediaId) !== key ||
            !options.playbackStable() ||
            isBlockedByUnavailableCache(key, warmNow) ||
            isInTransientCooldown(key)
          ) {
            return;
          }
          void fetchStoryboard(mediaId, key, warmNow);
        }, prewarmDelayMs);
      } else {
        clearPrewarmTimer();
      }
    },
    { immediate: true }
  );

  onBeforeUnmount(() => {
    disposed = true;
    cancelPending();
  });

  return {
    storyboard,
    triggerNow
  };
}
