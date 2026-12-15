import { readonly, ref } from 'vue';

import type { ReelsOrientation } from '../types/api';

const REELS_ORIENTATION_STORAGE_KEY = 'foldergram-reels-orientation';

export function normalizeReelsOrientation(raw: unknown): ReelsOrientation {
  if (raw === 'portrait' || raw === 'landscape') return raw;
  return 'all';
}

function readOrientation(): ReelsOrientation {
  if (typeof window === 'undefined') return 'all';
  try {
    return normalizeReelsOrientation(window.localStorage.getItem(REELS_ORIENTATION_STORAGE_KEY));
  } catch {
    return 'all';
  }
}

const orientation = ref<ReelsOrientation>(readOrientation());
let orientationSaveFailed = false;

export function useReelsOrientationPreference() {
  if (!orientationSaveFailed) {
    orientation.value = readOrientation();
  }

  function setOrientation(next: ReelsOrientation): boolean {
    const normalized = normalizeReelsOrientation(next);
    orientation.value = normalized;
    try {
      window.localStorage.setItem(REELS_ORIENTATION_STORAGE_KEY, normalized);
      orientationSaveFailed = false;
      return true;
    } catch {
      orientationSaveFailed = true;
      return false;
    }
  }

  return {
    orientation: readonly(orientation),
    setOrientation
  };
}
