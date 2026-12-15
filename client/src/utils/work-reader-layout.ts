import type { PostMediaItem } from '../types/api';
import type { WorkReaderWidth } from '../composables/useWorkViewModePreference';

export const READER_ITEM_GAP_PX = 16;
export const READER_MIN_IMAGE_HEIGHT_PX = 120;
export const READER_MIN_IMAGE_SLOT_WIDTH_PX = 160;
export const READER_MIN_VIDEO_HEIGHT_PX = 240;
export const READER_MIN_VIDEO_SLOT_WIDTH_PX = 360;
export const READER_MAX_FIT_IMAGE_VIEWPORT_RATIO = 0.87;
export const READER_MAX_VIDEO_VIEWPORT_RATIO = 0.8;
export const READER_OVERSCAN_VIEWPORT_RATIO = 1.5;

export const READER_WIDTH_LIMITS: Record<WorkReaderWidth, number> = {
  fit: 1120,
  wide: 1200,
  full: Number.POSITIVE_INFINITY
};

export const READER_WIDTH_OPTIONS: ReadonlyArray<{ value: WorkReaderWidth; labelKey: string }> = [
  { value: 'fit', labelKey: 'workGallery.readerWidthFit' },
  { value: 'wide', labelKey: 'workGallery.readerWidthWide' },
  { value: 'full', labelKey: 'workGallery.readerWidthFull' }
];

export interface ReaderSlotDimensions {
  width: number;
  height: number;
}

export interface ReaderLayout {
  offsets: number[];
  heights: number[];
  widths: number[];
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

export function computeReaderSlotDimensions(
  item: Pick<PostMediaItem, 'mediaType' | 'width' | 'height'>,
  columnWidth: number,
  viewportHeight: number,
  widthPreset: WorkReaderWidth = 'fit'
): ReaderSlotDimensions {
  const safeColumn = Math.max(200, columnWidth);
  const safeViewport = Math.max(320, viewportHeight);
  const hasAspect = item.width > 0 && item.height > 0;
  const intrinsicHeight = hasAspect
    ? Math.round((safeColumn * item.height) / item.width)
    : Math.round(safeColumn * 0.75);

  if (item.mediaType === 'video') {
    const maxVideoHeight = Math.max(
      READER_MIN_VIDEO_HEIGHT_PX,
      Math.round(safeViewport * READER_MAX_VIDEO_VIEWPORT_RATIO)
    );
    const height = Math.min(Math.max(intrinsicHeight, READER_MIN_VIDEO_HEIGHT_PX), maxVideoHeight);
    if (widthPreset === 'fit' && hasAspect && intrinsicHeight > height) {
      const minVideoWidth = Math.min(safeColumn, READER_MIN_VIDEO_SLOT_WIDTH_PX);
      const fittedWidth = Math.round((height * item.width) / item.height);
      return {
        width: Math.min(safeColumn, Math.max(minVideoWidth, fittedWidth)),
        height
      };
    }
    return { width: safeColumn, height };
  }

  if (widthPreset === 'fit') {
    const maxFitHeight = Math.max(
      READER_MIN_IMAGE_HEIGHT_PX,
      Math.round(safeViewport * READER_MAX_FIT_IMAGE_VIEWPORT_RATIO)
    );
    if (intrinsicHeight > maxFitHeight) {
      const height = maxFitHeight;
      if (hasAspect) {
        const minImageWidth = Math.min(safeColumn, READER_MIN_IMAGE_SLOT_WIDTH_PX);
        const fittedWidth = Math.round((height * item.width) / item.height);
        return {
          width: Math.min(safeColumn, Math.max(minImageWidth, fittedWidth)),
          height
        };
      }
      return { width: safeColumn, height };
    }
    return {
      width: safeColumn,
      height: Math.max(READER_MIN_IMAGE_HEIGHT_PX, intrinsicHeight)
    };
  }

  return {
    width: safeColumn,
    height: Math.max(READER_MIN_IMAGE_HEIGHT_PX, intrinsicHeight)
  };
}

export function computeReaderSlotHeight(
  item: Pick<PostMediaItem, 'mediaType' | 'width' | 'height'>,
  columnWidth: number,
  viewportHeight: number,
  widthPreset: WorkReaderWidth = 'fit'
): number {
  return computeReaderSlotDimensions(item, columnWidth, viewportHeight, widthPreset).height;
}

export function buildReaderLayout(
  items: readonly Pick<PostMediaItem, 'mediaType' | 'width' | 'height'>[],
  columnWidth: number,
  viewportHeight: number,
  gap = READER_ITEM_GAP_PX,
  widthPreset: WorkReaderWidth = 'fit'
): ReaderLayout {
  const count = items.length;
  const offsets = new Array<number>(count);
  const heights = new Array<number>(count);
  const widths = new Array<number>(count);
  let cursor = 0;

  for (let i = 0; i < count; i += 1) {
    const slot = computeReaderSlotDimensions(items[i]!, columnWidth, viewportHeight, widthPreset);
    offsets[i] = cursor;
    heights[i] = slot.height;
    widths[i] = slot.width;
    cursor += slot.height + (i < count - 1 ? gap : 0);
  }

  return {
    offsets,
    heights,
    widths,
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
