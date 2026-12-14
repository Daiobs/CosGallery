import { onBeforeUnmount, shallowRef, watch } from 'vue';
import type { ThumbnailStoryboard, ThumbnailTile } from 'vidstack';

import type { VideoStoryboardPayload } from '../types/api';
import { mediaAccessKey } from '../utils/media-load-diagnostics';

export type VideoStoryboardScope = 'gallery' | 'reels';

export interface UseVideoStoryboardOptions {
  scope: VideoStoryboardScope;
  mediaId: () => number | null | undefined;
  enabled: () => boolean;
  storyboardReady?: () => boolean;
  playbackStable: () => boolean;
  prewarmDelayMs?: number;
}

const DEFAULT_PREWARM_DELAY_MS = 1000;
const TRANSIENT_ERROR_COOLDOWN_MS = 30_000;
const MAX_STORYBOARD_CACHE_ENTRIES = 128;
const MAX_UNAVAILABLE_CACHE_ENTRIES = 256;
const MAX_TRANSIENT_COOLDOWN_ENTRIES = 256;

const storyboardCache = new Map<string, ThumbnailStoryboard>();
const unavailableCache = new Set<string>();
const transientCooldownCache = new Map<string, number>();

export function clearVideoStoryboardCache(): void {
  storyboardCache.clear();
  unavailableCache.clear();
  transientCooldownCache.clear();
}

function normalizeMediaId(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function buildCacheKey(scope: VideoStoryboardScope, mediaId: number): string {
  return `${mediaAccessKey()}:${scope}:${mediaId}`;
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

function markUnavailable(key: string): void {
  transientCooldownCache.delete(key);
  if (unavailableCache.has(key)) return;
  if (unavailableCache.size >= MAX_UNAVAILABLE_CACHE_ENTRIES) {
    const oldestKey = unavailableCache.keys().next().value;
    if (oldestKey !== undefined) {
      unavailableCache.delete(oldestKey);
    }
  }
  unavailableCache.add(key);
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
  }

  function cancelPending(): void {
    clearPrewarmTimer();
    abortInFlight();
  }

  async function fetchStoryboard(mediaId: number, key: string): Promise<void> {
    if (disposed) return;
    if (inFlightKey === key && controller) return;

    cancelPending();
    const activeController = new AbortController();
    controller = activeController;
    inFlightKey = key;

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
        controller !== activeController ||
        !options.enabled() ||
        normalizeMediaId(options.mediaId()) !== mediaId
      ) {
        return;
      }
      if (response.status === 404) {
        markUnavailable(key);
        return;
      }
      if (!response.ok) {
        markTransientCooldown(key);
        return;
      }

      const payload: unknown = await response.json();
      if (
        disposed ||
        controller !== activeController ||
        !options.enabled() ||
        normalizeMediaId(options.mediaId()) !== mediaId
      ) {
        return;
      }
      const parsed = toVidstackStoryboard(payload);
      if (!parsed) {
        markTransientCooldown(key);
        return;
      }
      transientCooldownCache.delete(key);
      setCachedStoryboard(key, parsed);
      currentLoadedKey = key;
      storyboard.value = parsed;
    } catch (error) {
      // AbortError is an intentional client cancellation and must never trigger cooldown.
      const isAborted =
        activeController.signal.aborted ||
        (error instanceof Error && error.name === 'AbortError');
      if (!isAborted && !disposed) {
        markTransientCooldown(key);
      }
    } finally {
      if (controller === activeController) {
        controller = null;
        inFlightKey = null;
      }
    }
  }

  function triggerNow(): void {
    if (disposed || !options.enabled()) return;
    const mediaId = normalizeMediaId(options.mediaId());
    if (mediaId === null) return;

    const key = buildCacheKey(options.scope, mediaId);
    const cached = getCachedStoryboard(key);
    if (cached) {
      cancelPending();
      currentLoadedKey = key;
      storyboard.value = cached;
      return;
    }
    if (unavailableCache.has(key) || isInTransientCooldown(key)) return;
    if (inFlightKey === key && controller) return;

    clearPrewarmTimer();
    void fetchStoryboard(mediaId, key);
  }

  watch(
    () => [
      options.enabled(),
      normalizeMediaId(options.mediaId()),
      Boolean(options.storyboardReady?.()),
      options.playbackStable(),
      mediaAccessKey()
    ] as const,
    ([enabled, mediaId, isWarmReady, isStable]) => {
      if (disposed || !enabled || mediaId === null) {
        cancelPending();
        currentLoadedKey = null;
        storyboard.value = null;
        return;
      }

      const key = buildCacheKey(options.scope, mediaId);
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

      if (unavailableCache.has(key) || isInTransientCooldown(key)) {
        cancelPending();
        return;
      }

      if (isWarmReady) {
        clearPrewarmTimer();
        void fetchStoryboard(mediaId, key);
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
          if (
            disposed ||
            !options.enabled() ||
            normalizeMediaId(options.mediaId()) !== mediaId ||
            !options.playbackStable() ||
            unavailableCache.has(key) ||
            isInTransientCooldown(key)
          ) {
            return;
          }
          void fetchStoryboard(mediaId, key);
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
