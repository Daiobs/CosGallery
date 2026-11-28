import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchFeed, fetchFeedSearch } from '../api/gallery';
import type { FeedItem } from '../types/api';
import { parseStoredRecentSearchQueries, useExploreStore } from './explore';

vi.mock('../api/gallery', () => ({ fetchFeed: vi.fn(), fetchFeedSearch: vi.fn() }));
const item = (id: number) => ({ id } as FeedItem);
const page = (ids: number[], hasMore = true) => ({ items: ids.map(item), page: 1, limit: 30, total: 60, hasMore });

describe('explore request recovery', () => {
  beforeEach(() => { setActivePinia(createPinia()); vi.resetAllMocks(); });

  it('retries the failed search page without dropping earlier results or duplicating concurrent retries', async () => {
    const store = useExploreStore();
    vi.mocked(fetchFeedSearch).mockResolvedValueOnce(page([1])).mockRejectedValueOnce(new Error('Offline'));
    await store.loadSearch('sample');
    await store.loadMoreSearch();
    expect(store.searchItems.map(entry => entry.id)).toEqual([1]);
    expect(store.searchPage).toBe(2);
    let finish!: (value: ReturnType<typeof page>) => void;
    vi.mocked(fetchFeedSearch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const retry = store.retrySearch();
    await store.retrySearch();
    expect(fetchFeedSearch).toHaveBeenCalledTimes(3);
    expect(fetchFeedSearch).toHaveBeenLastCalledWith('sample', 2, 30);
    finish(page([2], false));
    await retry;
    expect(store.searchItems.map(entry => entry.id)).toEqual([1, 2]);
    expect(store.searchError).toBeNull();
    expect(store.searchHasMore).toBe(false);
  });

  it('does not accept a retried old query after a newer search starts', async () => {
    const store = useExploreStore();
    vi.mocked(fetchFeedSearch).mockRejectedValueOnce(new Error('Offline'));
    await store.loadSearch('old');
    let finish!: (value: ReturnType<typeof page>) => void;
    vi.mocked(fetchFeedSearch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(page([2], false));
    const retry = store.retrySearch();
    await store.loadSearch('new');
    finish(page([1]));
    await retry;
    expect(store.searchQuery).toBe('new');
    expect(store.searchItems.map(entry => entry.id)).toEqual([2]);
    expect(store.searchLoading).toBe(false);
    expect(store.searchError).toBeNull();
  });

  it('retries a random-feed page using the same seed and earlier results', async () => {
    const store = useExploreStore();
    vi.mocked(fetchFeed).mockResolvedValueOnce(page([1])).mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(page([2], false));
    await store.loadInitial();
    const seed = store.randomSeed;
    await store.loadMore();
    await store.loadMore();
    expect(fetchFeed).toHaveBeenLastCalledWith(2, 30, 'random', seed);
    expect(store.items.map(entry => entry.id)).toEqual([1, 2]);
    expect(store.error).toBeNull();
  });
});

describe('explore recent search history thresholds', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    window.localStorage.clear();
  });

  it('records 2-character CJK queries and >=3-character queries while rejecting 1-CJK and 2-ASCII queries', () => {
    const store = useExploreStore();

    store.recordRecentSearch('小');
    store.recordRecentSearch('小A');
    store.recordRecentSearch('ab');
    expect(store.recentSearchQueries).toEqual([]);

    store.recordRecentSearch('小柔');
    store.recordRecentSearch('  小 柔  ');
    store.recordRecentSearch('abc');
    store.recordRecentSearch('a小b');
    store.recordRecentSearch('あい');
    store.recordRecentSearch('アイ');
    store.recordRecentSearch('한글');

    expect(store.recentSearchQueries).toEqual([
      '한글',
      'アイ',
      'あい',
      'a小b',
      'abc',
      '小 柔',
      '小柔'
    ]);
  });

  it('retains stored 2-CJK queries across reload while filtering invalid short entries and preserving dedup/cap', () => {
    expect(parseStoredRecentSearchQueries('["小柔", "小", "小A", "ab", "abc"]')).toEqual(['小柔', 'abc']);
    window.localStorage.setItem(
      'foldergram-recent-search-queries',
      JSON.stringify(['小柔', '小', '小A', 'ab', 'abc', 'ABC', '  小 柔  ', 'あい'])
    );
    const store = useExploreStore();
    store.initializeRecentSearches();

    expect(store.recentSearchQueries).toEqual(['小柔', 'abc', '小 柔', 'あい']);

    // Prefix-variant dedup and case-insensitive dedup still apply.
    store.recordRecentSearch('小柔柔');
    expect(store.recentSearchQueries[0]).toBe('小柔柔');
    expect(store.recentSearchQueries).not.toContain('小柔');

    store.recordRecentSearch('小柔');
    expect(store.recentSearchQueries[0]).toBe('小柔');
    expect(store.recentSearchQueries).not.toContain('小柔柔');

    // Cap stays at 12.
    for (let i = 1; i <= 15; i += 1) {
      store.recordRecentSearch(`item-${i}`);
    }
    expect(store.recentSearchQueries).toHaveLength(12);
  });
});
