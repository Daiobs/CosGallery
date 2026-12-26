import { describe, expect, it } from 'vitest';

import { countFeedBursts, diversifyFeedCandidates, listMonthDayKeysAroundDate, listRediscoverPage } from '../src/utils/feed-utils.js';

describe('feed diversification', () => {
  it('keeps one rediscover order across window boundaries, page sizes and the old 2400-item cap', () => {
    const source = Array.from({ length: 2507 }, (_, id) => ({
      id, folderId: Math.floor(id / 7) % 9, sortTimestamp: 5000 - id, takenAt: null
    }));
    const read = (start: number, size: number) => source.slice(start, start + size);
    const all = listRediscoverPage(0, source.length, read);
    expect(new Set(all.map(item => item.id))).toEqual(new Set(source.map(item => item.id)));
    expect(all.slice(0, 2).map(item => item.folderId)).toEqual([0, 1]);
    for (const size of [17, 18, 50]) {
      const ids: number[] = [];
      for (let offset = 0; offset < source.length; offset += size) {
        ids.push(...listRediscoverPage(offset, size, read).map(item => item.id));
      }
      expect(ids).toEqual(all.map(item => item.id));
    }
    expect(listRediscoverPage(2507, 18, read)).toEqual([]);
    expect(listRediscoverPage(0, 18, () => [])).toEqual([]);
  });

  it('spreads bursty runs from the same folder across the feed', () => {
    const items = [
      { id: 1, folderId: 10, sortTimestamp: 600_000, takenAt: 600_000 },
      { id: 2, folderId: 10, sortTimestamp: 590_000, takenAt: 590_000 },
      { id: 3, folderId: 10, sortTimestamp: 580_000, takenAt: 580_000 },
      { id: 4, folderId: 10, sortTimestamp: 570_000, takenAt: 570_000 },
      { id: 5, folderId: 20, sortTimestamp: 560_000, takenAt: 560_000 },
      { id: 6, folderId: 30, sortTimestamp: 550_000, takenAt: 550_000 }
    ];

    expect(diversifyFeedCandidates(items).map((item) => item.id)).toEqual([1, 5, 6, 2, 3, 4]);
  });

  it('treats large time gaps in one folder as separate bursts', () => {
    const items = [
      { id: 1, folderId: 10, sortTimestamp: 3_000_000, takenAt: 3_000_000 },
      { id: 2, folderId: 10, sortTimestamp: 2_400_000, takenAt: 2_400_000 },
      { id: 3, folderId: 10, sortTimestamp: 900_000, takenAt: 900_000 },
      { id: 4, folderId: 10, sortTimestamp: 840_000, takenAt: 840_000 },
      { id: 5, folderId: 20, sortTimestamp: 780_000, takenAt: 780_000 }
    ];

    expect(countFeedBursts(items)).toBe(3);
    expect(diversifyFeedCandidates(items).map((item) => item.id)).toEqual([1, 3, 5, 2, 4]);
  });
});

describe('moment date helpers', () => {
  it('builds week keys across calendar boundaries', () => {
    expect(listMonthDayKeysAroundDate(new Date('2026-01-01T12:00:00.000Z'), 3, 3)).toEqual([
      '12-29',
      '12-30',
      '12-31',
      '01-01',
      '01-02',
      '01-03',
      '01-04'
    ]);
  });
});
