import { readonly, ref } from 'vue';

export type WorkViewMode = 'grid' | 'reader';
export type WorkReaderWidth = 'standard' | 'wide' | 'full';

const VIEW_MODE_STORAGE_KEY = 'foldergram-work-view-mode';
const READER_WIDTH_STORAGE_KEY = 'foldergram-work-reader-width';

function readViewMode(): WorkViewMode {
  if (typeof window === 'undefined') return 'grid';
  try {
    return window.localStorage.getItem(VIEW_MODE_STORAGE_KEY) === 'reader' ? 'reader' : 'grid';
  } catch {
    return 'grid';
  }
}

function readReaderWidth(): WorkReaderWidth {
  if (typeof window === 'undefined') return 'standard';
  try {
    const raw = window.localStorage.getItem(READER_WIDTH_STORAGE_KEY);
    if (raw === 'wide' || raw === 'full') return raw;
    return 'standard';
  } catch {
    return 'standard';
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
    readerWidth.value = width;
    try {
      window.localStorage.setItem(READER_WIDTH_STORAGE_KEY, width);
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
