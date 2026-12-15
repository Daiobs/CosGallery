import { readonly, ref } from 'vue';

export type WorkViewMode = 'grid' | 'reader';
export type WorkReaderWidth = 'fit' | 'wide' | 'full';

const VIEW_MODE_STORAGE_KEY = 'foldergram-work-view-mode';
const READER_WIDTH_STORAGE_KEY = 'foldergram-work-reader-width';

export function normalizeReaderWidth(raw: unknown): WorkReaderWidth {
  if (raw === 'wide' || raw === 'full') return raw;
  // Smoothly migrate legacy persisted 'standard' (PR #60) and any unknown values to 'fit'.
  return 'fit';
}

function readViewMode(): WorkViewMode {
  if (typeof window === 'undefined') return 'grid';
  try {
    return window.localStorage.getItem(VIEW_MODE_STORAGE_KEY) === 'reader' ? 'reader' : 'grid';
  } catch {
    return 'grid';
  }
}

function readReaderWidth(): WorkReaderWidth {
  if (typeof window === 'undefined') return 'fit';
  try {
    return normalizeReaderWidth(window.localStorage.getItem(READER_WIDTH_STORAGE_KEY));
  } catch {
    return 'fit';
  }
}

const viewMode = ref<WorkViewMode>(readViewMode());
const readerWidth = ref<WorkReaderWidth>(readReaderWidth());
let viewModeSaveFailed = false;
let readerWidthSaveFailed = false;

export function useWorkViewModePreference() {
  if (!viewModeSaveFailed) {
    viewMode.value = readViewMode();
  }
  if (!readerWidthSaveFailed) {
    readerWidth.value = readReaderWidth();
  }

  function setViewMode(mode: WorkViewMode): boolean {
    viewMode.value = mode;
    try {
      window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
      viewModeSaveFailed = false;
      return true;
    } catch {
      viewModeSaveFailed = true;
      return false;
    }
  }

  function setReaderWidth(width: WorkReaderWidth): boolean {
    const normalized = normalizeReaderWidth(width);
    readerWidth.value = normalized;
    try {
      window.localStorage.setItem(READER_WIDTH_STORAGE_KEY, normalized);
      readerWidthSaveFailed = false;
      return true;
    } catch {
      readerWidthSaveFailed = true;
      return false;
    }
  }

  return {
    viewMode: readonly(viewMode),
    readerWidth: readonly(readerWidth),
    setViewMode,
    setReaderWidth
  };
}
