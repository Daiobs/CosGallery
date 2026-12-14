import type { PostMediaItem } from '../types/api';
import type { WorkReaderWidth } from '../composables/useWorkViewModePreference';

export const READER_ITEM_GAP_PX = 16;
export const READER_MIN_IMAGE_HEIGHT_PX = 120;
export const READER_MIN_VIDEO_HEIGHT_PX = 240;
export const READER_MAX_VIDEO_VIEWPORT_RATIO = 0.8;
export const READER_OVERSCAN_VIEWPORT_RATIO = 1.5;

export const READER_WIDTH_LIMITS: Record<WorkReaderWidth, number> = {
  standard: 860,
  wide: 1200,
  full: Number.POSITIVE_INFINITY
};

export interface ReaderLayout {
  offsets: number[];
  heights: number[];
  totalHeight: number;
  gap: number;
}

export interface ReaderVirtualWindow {
  startIndex: number;
  endIndex: number;
  paddingTop: number;
  paddingBottom: number;
}

export function resolveReaderColumnWidth(containerWidth: number, widthPreset: WorkReaderWidth): number {
  const safeContainer = Math.max(240, Math.floor(containerWidth));
  const limit = READER_WIDTH_LIMITS[widthPreset];
  return Number.isFinite(limit) ? Math.min(safeContainer, limit) : safeContainer;
}

export function computeReaderSlotHeight(
  item: Pick<PostMediaItem, 'mediaType' | 'width' | 'height'>,
  columnWidth: number,
  viewportHeight: number
): number {
  const safeColumn = Math.max(200, columnWidth);
  const safeViewport = Math.max(320, viewportHeight);
  const intrinsicHeight =
    item.width > 0 && item.height > 0
      ? Math.round((safeColumn * item.height) / item.width)
      : Math.round(safeColumn * 0.75);

  if (item.mediaType === 'video') {
    const maxVideoHeight = Math.max(
      READER_MIN_VIDEO_HEIGHT_PX,
      Math.round(safeViewport * READER_MAX_VIDEO_VIEWPORT_RATIO)
    );
    return Math.min(Math.max(intrinsicHeight, READER_MIN_VIDEO_HEIGHT_PX), maxVideoHeight);
  }

  return Math.max(READER_MIN_IMAGE_HEIGHT_PX, intrinsicHeight);
}

export function buildReaderLayout(
  items: readonly Pick<PostMediaItem, 'mediaType' | 'width' | 'height'>[],
  columnWidth: number,
  viewportHeight: number,
  gap = READER_ITEM_GAP_PX
): ReaderLayout {
  const count = items.length;
  const offsets = new Array<number>(count);
  const heights = new Array<number>(count);
  let cursor = 0;

  for (let i = 0; i < count; i += 1) {
    const height = computeReaderSlotHeight(items[i]!, columnWidth, viewportHeight);
    offsets[i] = cursor;
    heights[i] = height;
    cursor += height + (i < count - 1 ? gap : 0);
  }

  return {
    offsets,
    heights,
    totalHeight: cursor,
    gap
  };
}

export function findReaderWindow(
  layout: ReaderLayout,
  relTop: number,
  viewportHeight: number,
  overscanRatio = READER_OVERSCAN_VIEWPORT_RATIO
): ReaderVirtualWindow {
  const total = layout.offsets.length;
  if (total === 0) {
    return { startIndex: 0, endIndex: 0, paddingTop: 0, paddingBottom: 0 };
  }

  const safeViewport = Math.max(320, viewportHeight);
  const overscan = Math.round(safeViewport * overscanRatio);
  const viewTop = relTop - overscan;
  const viewBottom = relTop + safeViewport + overscan;

  let low = 0;
  let high = total - 1;
  let startIndex = total - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (layout.offsets[mid]! + layout.heights[mid]! >= viewTop) {
      startIndex = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }

  let endIndex = startIndex;
  while (endIndex < total && layout.offsets[endIndex]! <= viewBottom) {
    endIndex += 1;
  }
  if (endIndex <= startIndex) {
    endIndex = Math.min(total, startIndex + 1);
  }

  const firstTop = layout.offsets[startIndex]!;
  const lastBottom = layout.offsets[endIndex - 1]! + layout.heights[endIndex - 1]!;
  return {
    startIndex,
    endIndex,
    paddingTop: Math.max(0, firstTop),
    paddingBottom: Math.max(0, layout.totalHeight - lastBottom)
  };
}

export function findTopVisibleItemIndex(layout: ReaderLayout, relTop: number): number {
  const total = layout.offsets.length;
  if (total === 0) return 0;
  const anchor = Math.max(0, relTop + 80);

  let low = 0;
  let high = total - 1;
  let result = total - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (layout.offsets[mid]! + layout.heights[mid]! > anchor) {
      result = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return result;
}
