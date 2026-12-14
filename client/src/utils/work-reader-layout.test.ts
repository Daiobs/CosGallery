import { describe, expect, it } from 'vitest';

import {
  buildReaderLayout,
  computeReaderSlotHeight,
  findReaderWindow,
  findTopVisibleItemIndex,
  resolveReaderColumnWidth
} from './work-reader-layout';

describe('work-reader-layout', () => {
  it('caps vertical 9:16 video slots at 80% viewport height and reacts to viewport height changes', () => {
    const portraitVideo = { mediaType: 'video' as const, width: 1080, height: 1920 };
    const landscapeVideo = { mediaType: 'video' as const, width: 1920, height: 1080 };
    const portraitImage = { mediaType: 'image' as const, width: 1080, height: 1920 };

    // At 860px column, 900px viewport: 9:16 video intrinsic is 1529px -> capped at 720px (80vh).
    expect(computeReaderSlotHeight(portraitVideo, 860, 900)).toBe(720);
    // 16:9 landscape video intrinsic is 484px <= 720px -> exact aspect ratio.
    expect(computeReaderSlotHeight(landscapeVideo, 860, 900)).toBe(484);
    // Portrait image uses full intrinsic height (1529px).
    expect(computeReaderSlotHeight(portraitImage, 860, 900)).toBe(1529);

    // Shrinking viewport height to 600px updates offsets[] for items after the video.
    const items = [portraitVideo, portraitImage];
    const tallLayout = buildReaderLayout(items, 860, 900, 16);
    const shortLayout = buildReaderLayout(items, 860, 600, 16);

    expect(tallLayout.heights[0]).toBe(720);
    expect(tallLayout.offsets[1]).toBe(736);
    expect(shortLayout.heights[0]).toBe(480);
    expect(shortLayout.offsets[1]).toBe(496);
    expect(shortLayout.totalHeight).toBeLessThan(tallLayout.totalHeight);
  });

  it('resolves width presets within container bounds and virtualizes 2,743-item works in O(log n)', () => {
    expect(resolveReaderColumnWidth(1440, 'standard')).toBe(860);
    expect(resolveReaderColumnWidth(1440, 'wide')).toBe(1200);
    expect(resolveReaderColumnWidth(1440, 'full')).toBe(1440);
    expect(resolveReaderColumnWidth(420, 'standard')).toBe(420);

    const items = Array.from({ length: 2743 }, (_, index) =>
      index % 10 === 0
        ? { mediaType: 'video' as const, width: 1080, height: 1920 }
        : { mediaType: 'image' as const, width: 1200, height: 1800 }
    );
    const layout = buildReaderLayout(items, 860, 800, 16);
    expect(layout.offsets).toHaveLength(2743);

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
