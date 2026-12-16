import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchFeed, fetchFeedSearch } from '../api/gallery';
import type { FeedItem, FolderSummary } from '../types/api';
import { findMatchedFolderAlias, searchFolders } from '../utils/explore';
import { useAuthStore } from './auth';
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

  it('supersedes an in-flight loadMore on forced loadInitial(true) and drops late feed/search responses after auth switches (§8.2)', async () => {
    const authStore = useAuthStore();
    authStore.$patch({
      enabled: true,
      accessMode: 'public',
      authenticated: true,
      role: 'admin',
      capabilities: {
        canManageLibrary: true,
        canDeleteMedia: true,
        canAccessSettings: true,
        canUseSharedLikes: true,
        canUseLocalFavorites: false,
        canUseSharedCollections: true,
        canUseLocalCollections: false
      }
    });

    const store = useExploreStore();
    let resolveAdminFeed!: (value: ReturnType<typeof page>) => void;
    vi.mocked(fetchFeed)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveAdminFeed = resolve; }))
      .mockResolvedValueOnce(page([201], false));

    const firstLoad = store.loadInitial();
    // Forced reload while firstLoad is still in flight supersedes it cleanly
    const secondLoad = store.loadInitial(true);
    await secondLoad;
    expect(store.items.map((entry) => entry.id)).toEqual([201]);

    resolveAdminFeed(page([999], true));
    await firstLoad;
    expect(store.items.map((entry) => entry.id)).toEqual([201]);

    // Late search response after auth identity change is discarded even before reset()
    let resolveAdminSearch!: (value: ReturnType<typeof page>) => void;
    vi.mocked(fetchFeedSearch).mockImplementationOnce(
      () => new Promise((resolve) => { resolveAdminSearch = resolve; })
    );
    const pendingSearch = store.loadSearch('sample');
    authStore.$patch({
      authenticated: false,
      role: 'anonymous',
      capabilities: {
        canManageLibrary: false,
        canDeleteMedia: false,
        canAccessSettings: false,
        canUseSharedLikes: false,
        canUseLocalFavorites: true,
        canUseSharedCollections: false,
        canUseLocalCollections: true
      }
    });
    resolveAdminSearch(page([888], false));
    await pendingSearch;
    expect(store.searchItems).toEqual([]);
    expect(store.searchLoading).toBe(false);

    // invalidate() resets feed & search while preserving recent searches
    store.recordRecentSearch('aurora');
    store.invalidate();
    expect(store.items).toEqual([]);
    expect(store.initialized).toBe(false);
    expect(store.randomSeed).toBeNull();
    expect(store.recentSearchQueries).toEqual(['aurora']);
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

  it('removes a single recent search case-insensitively with trimming and persists to localStorage', () => {
    const store = useExploreStore();
    store.recordRecentSearch('Aurora Nova');
    store.recordRecentSearch('小柔');
    store.recordRecentSearch('Lantern Pavilion');

    expect(store.recentSearchQueries).toEqual(['Lantern Pavilion', '小柔', 'Aurora Nova']);

    store.removeRecentSearch('  aurora   nova  ');
    expect(store.recentSearchQueries).toEqual(['Lantern Pavilion', '小柔']);
    expect(JSON.parse(window.localStorage.getItem('foldergram-recent-search-queries') ?? '[]')).toEqual([
      'Lantern Pavilion',
      '小柔'
    ]);

    // Unknown or blank queries are safe no-ops.
    store.removeRecentSearch('   ');
    store.removeRecentSearch('non-existent');
    expect(store.recentSearchQueries).toEqual(['Lantern Pavilion', '小柔']);

    store.removeRecentSearch('小柔');
    store.removeRecentSearch('LANTERN PAVILION');
    expect(store.recentSearchQueries).toEqual([]);
    expect(JSON.parse(window.localStorage.getItem('foldergram-recent-search-queries') ?? 'null')).toEqual([]);
  });
});

function createFolder(overrides: Partial<FolderSummary> & { id: number; slug: string; name: string }): FolderSummary {
  return {
    description: null,
    folderPath: overrides.name,
    breadcrumb: overrides.name,
    contentRating: 'R15',
    imageCount: 10,
    videoCount: 0,
    latestImageMtimeMs: 1_700_000_000_000,
    avatarImageId: null,
    avatarUrl: null,
    ...overrides
  };
}

describe('explore folder search with canonical creator names and aliases', () => {
  it('matches canonicalCreatorName, creatorAliases, and punctuation/spacing-normalized identities', () => {
    const alpha = createFolder({
      id: 1,
      slug: 'physical-alpha',
      name: 'AlphaDir',
      folderPath: 'Cos/AlphaDir',
      breadcrumb: 'Cos / AlphaDir',
      canonicalCreatorId: 10,
      canonicalCreatorName: 'Aurora-Nova',
      creatorAliases: ['Starlight_Alias', '月光・影']
    });
    const beta = createFolder({
      id: 2,
      slug: 'physical-beta',
      name: 'BetaDir',
      folderPath: 'Cos/BetaDir',
      breadcrumb: 'Cos / BetaDir',
      canonicalCreatorId: 20,
      canonicalCreatorName: 'Solstice',
      creatorAliases: ['@solar.flare']
    });
    const unlinked = createFolder({
      id: 3,
      slug: 'unlinked-gamma',
      name: 'GammaDir',
      folderPath: 'GammaDir',
      breadcrumb: 'GammaDir'
    });
    const folders = [alpha, beta, unlinked];

    expect(searchFolders(folders, 'Aurora-Nova').map((f) => f.id)).toEqual([1]);
    expect(searchFolders(folders, 'auroranova').map((f) => f.id)).toEqual([1]);
    expect(searchFolders(folders, 'Aurora Nova').map((f) => f.id)).toEqual([1]);
    expect(searchFolders(folders, 'Starlight_Alias').map((f) => f.id)).toEqual([1]);
    expect(searchFolders(folders, '@starlight-alias').map((f) => f.id)).toEqual([1]);
    expect(searchFolders(folders, '月光影').map((f) => f.id)).toEqual([1]);
    expect(searchFolders(folders, 'solar flare').map((f) => f.id)).toEqual([2]);
    // Cross-field query: folder path + alias
    expect(searchFolders(folders, 'cos starlightalias').map((f) => f.id)).toEqual([1]);
    // Punctuation-only query whose normalized identity is empty must not match unrelated folders
    expect(searchFolders(folders, '---')).toEqual([]);
    expect(searchFolders(folders, '@@@')).toEqual([]);
    expect(searchFolders(folders, '···')).toEqual([]);
  });

  it('ranks exact canonical creator name above exact folder name and exact alias', () => {
    const canonicalMatch = createFolder({
      id: 1,
      slug: 'dir-one',
      name: 'DirOne',
      canonicalCreatorName: 'Nebula'
    });
    const folderMatch = createFolder({
      id: 2,
      slug: 'dir-two',
      name: 'Nebula'
    });
    const aliasMatch = createFolder({
      id: 3,
      slug: 'dir-three',
      name: 'DirThree',
      canonicalCreatorName: 'OtherCreator',
      creatorAliases: ['Nebula']
    });

    expect(searchFolders([aliasMatch, folderMatch, canonicalMatch], 'nebula').map((f) => f.id)).toEqual([1, 2, 3]);
  });

  it('identifies the first matched alias while excluding display title and canonical name', () => {
    const folder = createFolder({
      id: 1,
      slug: 'alpha',
      name: 'AlphaDir',
      canonicalCreatorName: 'Aurora-Nova',
      creatorAliases: ['Aurora-Nova', 'Starlight_Alias', '月光・影']
    });

    expect(findMatchedFolderAlias(folder, 'starlightalias', ['AlphaDir', 'Aurora-Nova'])).toBe('Starlight_Alias');
    expect(findMatchedFolderAlias(folder, '月光影', ['AlphaDir', 'Aurora-Nova'])).toBe('月光・影');
    expect(findMatchedFolderAlias(folder, 'Aurora-Nova', ['AlphaDir', 'Aurora-Nova'])).toBeNull();
    expect(findMatchedFolderAlias(folder, '---', ['AlphaDir', 'Aurora-Nova'])).toBeNull();
  });
});
