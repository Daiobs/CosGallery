import { describe, expect, it } from 'vitest';

import {
  normalizeReaderWidth,
  useWorkViewModePreference
} from '../composables/useWorkViewModePreference';
import {
  buildReaderLayout,
  computeReaderSlotDimensions,
  computeReaderSlotHeight,
  findReaderWindow,
  findTopVisibleItemIndex,
  resolveReaderColumnWidth
} from './work-reader-layout';

describe('work-reader-layout', () => {
  it('fits portrait images inside ~87vh with snug proportional width while letting landscape images expand wide', () => {
    const portrait23 = { mediaType: 'image' as const, width: 1200, height: 1800 };
    const portrait34 = { mediaType: 'image' as const, width: 1200, height: 1600 };
    const portrait916 = { mediaType: 'image' as const, width: 1080, height: 1920 };
    const landscape32 = { mediaType: 'image' as const, width: 1800, height: 1200 };
    const ultraTall = { mediaType: 'image' as const, width: 600, height: 4800 };

    // 1080p viewport (~930px tall, 1120px fit column): 87% -> 809px max image height.
    expect(computeReaderSlotDimensions(portrait23, 1120, 930, 'fit')).toEqual({ width: 539, height: 809 });
    expect(computeReaderSlotDimensions(portrait34, 1120, 930, 'fit')).toEqual({ width: 607, height: 809 });
    expect(computeReaderSlotDimensions(portrait916, 1120, 930, 'fit')).toEqual({ width: 455, height: 809 });
    // Landscape 3:2 stays full 1120px wide (747px <= 809px), never crushed to a narrow strip.
    expect(computeReaderSlotDimensions(landscape32, 1120, 930, 'fit')).toEqual({ width: 1120, height: 747 });
    // Ultra-tall strip clamps width safely to >= 160px floor.
    expect(computeReaderSlotDimensions(ultraTall, 1120, 930, 'fit')).toEqual({ width: 160, height: 809 });

    // Wide / Full modes keep full intrinsic height for zoom-in detail reading.
    expect(computeReaderSlotDimensions(portrait23, 1200, 930, 'wide')).toEqual({ width: 1200, height: 1800 });
    expect(computeReaderSlotDimensions(portrait916, 1440, 930, 'full')).toEqual({ width: 1440, height: 2560 });
  });

  it('caps vertical 9:16 video slots at 80% viewport height, snugs video width in fit mode, and reacts to viewport height changes', () => {
    const portraitVideo = { mediaType: 'video' as const, width: 1080, height: 1920 };
    const landscapeVideo = { mediaType: 'video' as const, width: 1920, height: 1080 };
    const portraitImage = { mediaType: 'image' as const, width: 1080, height: 1920 };

    // At 1120px fit column, 900px viewport: 9:16 video caps at 720px (80vh) with snug 405px width.
    expect(computeReaderSlotDimensions(portraitVideo, 1120, 900, 'fit')).toEqual({ width: 405, height: 720 });
    // At 1200px wide column, 900px viewport: video stays full column width, height capped at 720px.
    expect(computeReaderSlotDimensions(portraitVideo, 1200, 900, 'wide')).toEqual({ width: 1200, height: 720 });
    // 16:9 landscape video intrinsic is 630px <= 720px -> full column width and exact aspect ratio.
    expect(computeReaderSlotHeight(landscapeVideo, 1120, 900, 'fit')).toBe(630);
    // In wide mode, portrait image uses full intrinsic height (1529px at 860px column).
    expect(computeReaderSlotHeight(portraitImage, 860, 900, 'wide')).toBe(1529);

    // Shrinking viewport height 900 -> 600 updates heights, widths, and offsets[] for both videos and fit images.
    const items = [portraitVideo, portraitImage];
    const tallLayout = buildReaderLayout(items, 1120, 900, 16, 'fit');
    const shortLayout = buildReaderLayout(items, 1120, 600, 16, 'fit');

    expect(tallLayout.heights[0]).toBe(720);
    expect(tallLayout.widths[0]).toBe(405);
    expect(tallLayout.heights[1]).toBe(783);
    expect(tallLayout.widths[1]).toBe(440);
    expect(tallLayout.offsets[1]).toBe(736);

    expect(shortLayout.heights[0]).toBe(480);
    expect(shortLayout.widths[0]).toBe(360); // min video width floor protects player controls
    expect(shortLayout.heights[1]).toBe(522);
    expect(shortLayout.offsets[1]).toBe(496);
    expect(shortLayout.totalHeight).toBeLessThan(tallLayout.totalHeight);
  });

  it('migrates legacy standard width preference to fit and virtualizes 2,743-item works in O(log n)', () => {
    expect(normalizeReaderWidth('standard')).toBe('fit');
    expect(normalizeReaderWidth('fit')).toBe('fit');
    expect(normalizeReaderWidth('wide')).toBe('wide');
    expect(normalizeReaderWidth('full')).toBe('full');
    expect(normalizeReaderWidth(null)).toBe('fit');

    window.localStorage.setItem('foldergram-work-reader-width', 'standard');
    expect(useWorkViewModePreference().readerWidth.value).toBe('fit');

    expect(resolveReaderColumnWidth(1440, 'fit')).toBe(1120);
    expect(resolveReaderColumnWidth(1440, 'wide')).toBe(1200);
    expect(resolveReaderColumnWidth(1440, 'full')).toBe(1440);
    expect(resolveReaderColumnWidth(420, 'fit')).toBe(420);

    const items = Array.from({ length: 2743 }, (_, index) =>
      index % 10 === 0
        ? { mediaType: 'video' as const, width: 1080, height: 1920 }
        : { mediaType: 'image' as const, width: 1200, height: 1800 }
    );
    const layout = buildReaderLayout(items, 1120, 800, 16, 'fit');
    expect(layout.offsets).toHaveLength(2743);
    expect(layout.widths).toHaveLength(2743);

    const topWin = findReaderWindow(layout, 0, 800);
    expect(topWin.startIndex).toBe(0);
    expect(topWin.endIndex - topWin.startIndex).toBeLessThan(12);
    expect(topWin.paddingTop).toBe(0);
    expect(topWin.paddingBottom).toBeGreaterThan(100000);

    const midOffset = layout.offsets[1300]!;
    const midWin = findReaderWindow(layout, midOffset, 800);
    expect(midWin.startIndex).toBeLessThanOrEqual(1300);
    expect(midWin.endIndex).toBeGreaterThan(1300);
    expect(midWin.endIndex - midWin.startIndex).toBeLessThan(12);
    expect(findTopVisibleItemIndex(layout, midOffset)).toBe(1300);
  });
});
