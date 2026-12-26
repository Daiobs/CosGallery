import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchAuthStatus, fetchFeed, fetchFeedSearch, logout } from '../api/gallery';
import type { FeedItem, FolderSummary } from '../types/api';
import { findMatchedFolderAlias, searchFolders } from '../utils/explore';
import { useAuthStore } from './auth';
import { parseStoredRecentSearchQueries, useExploreStore } from './explore';

vi.mock('../api/gallery', () => ({ fetchAuthStatus: vi.fn(), fetchFeed: vi.fn(), fetchFeedSearch: vi.fn(), logout: vi.fn() }));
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
    authStore.applyStatus({
      ...authStore.$state,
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
    authStore.applyStatus({
      ...authStore.$state,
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
    const auth = useAuthStore();
    auth.applyStatus(auth.$state);
    vi.resetAllMocks();
    window.localStorage.clear();
  });

  it('does not expose unscoped history before initial auth, on failed initialization or on a blocked status', async () => {
    const auth = useAuthStore();
    const store = useExploreStore();
    window.localStorage.setItem('foldergram-recent-search-queries', '["legacy"]');
    auth.$reset();
    store.initializeRecentSearches();
    expect(store.recentSearchQueries).toEqual([]);
    vi.mocked(fetchAuthStatus).mockRejectedValueOnce(new Error('status unavailable'));
    await expect(auth.initialize()).rejects.toThrow('status unavailable');
    expect(auth.ready).toBe(true);
    store.initializeRecentSearches();
    expect(store.recentSearchQueries).toEqual([]);
    auth.clearError();
    store.initializeRecentSearches();
    expect(store.recentSearchQueries).toEqual([]);
    store.recordRecentSearch('not authorized');
    store.clearRecentSearches();
    expect(window.localStorage.getItem('foldergram-recent-search-queries')).toBe('["legacy"]');
    auth.applyStatus({
      ...auth.$state, authenticated: false, role: 'anonymous',
      capabilities: { ...auth.capabilities, canAccessSettings: false }
    });
    store.initializeRecentSearches();
    expect(store.recentSearchQueries).toEqual([]);
    store.recordRecentSearch('do not persist');
    expect(window.localStorage.getItem('foldergram-recent-search-queries')).toBe('["legacy"]');
  });

  it('hides cached history after a failed status refresh until a successful retry', async () => {
    const auth = useAuthStore();
    const store = useExploreStore();
    const status = { ...auth.$state, enabled: true, accessMode: 'public' as const };
    auth.applyStatus(status);
    store.recordRecentSearch('previous admin term');
    vi.mocked(fetchAuthStatus).mockRejectedValueOnce(new Error('status unavailable'));
    await expect(auth.initialize(true)).rejects.toThrow('status unavailable');
    auth.clearError();
    expect(store.recentSearchQueries).toEqual([]);
    auth.handleUnauthorized();
    expect(store.recentSearchKey).toBeNull();
    store.clearRecentSearches();
    vi.mocked(fetchAuthStatus).mockResolvedValueOnce(status);
    await auth.initialize(true);
    store.initializeRecentSearches();
    expect(store.recentSearchQueries).toEqual(['previous admin term']);
  });

  it('keeps unowned history separate from enabled roles, including logout and a fresh store', async () => {
    const oldKey = 'foldergram-recent-search-queries';
    window.localStorage.setItem(oldKey, '["legacy"]');
    const auth = useAuthStore();
    auth.applyStatus({ ...auth.$state, enabled: true, accessMode: 'public' });
    const store = useExploreStore();
    store.initializeRecentSearches();
    expect(store.recentSearchQueries).toEqual([]);
    store.recordRecentSearch('admin search');
    auth.applyStatus({ ...auth.$state, role: 'viewer', capabilities: { ...auth.capabilities, canAccessSettings: false } });
    expect(store.recentSearchQueries).toEqual([]);
    store.recordRecentSearch('viewer search');
    expect(store.recentSearchQueries).toEqual(['viewer search']);
    vi.mocked(logout).mockResolvedValueOnce({ ok: true, auth: {
      enabled: true, authenticated: false, role: 'anonymous', accessMode: 'public',
      likesMode: 'local', defaultLocale: null, capabilities: { ...auth.capabilities }
    } });
    await auth.logout();
    expect(store.recentSearchQueries).toEqual([]);
    store.recordRecentSearch('guest search');
    store.clearRecentSearches();
    expect(window.localStorage.getItem(oldKey)).toBe('["legacy"]');

    setActivePinia(createPinia());
    const restoredAuth = useAuthStore();
    restoredAuth.applyStatus({ ...restoredAuth.$state, enabled: true, accessMode: 'public' });
    const reopened = useExploreStore();
    reopened.initializeRecentSearches();
    expect(reopened.recentSearchQueries).toEqual(['admin search']);
  });

  it('keeps searches in memory when the browser rejects history reads without replacing unread history', () => {
    const store = useExploreStore();
    const storage = window.localStorage;
    storage.setItem('foldergram-recent-search-queries', '["unread"]');
    const denied = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('Denied'); });
    try {
      store.initializeRecentSearches();
      store.recordRecentSearch('session only');
      expect(store.recentSearchQueries).toEqual(['session only']);
      store.removeRecentSearch('session only');
      expect(store.recentSearchQueries).toEqual([]);
      store.clearRecentSearches();
      expect(store.recentHistory?.sessionOnly).toBe(true);
    } finally {
      denied.mockRestore();
    }
    expect(storage.getItem('foldergram-recent-search-queries')).toBe('["unread"]');
  });

  it.each(['["prior",', '{"prior":true}', 'null', ''])('preserves damaged history %j until this role explicitly clears it', raw => {
    const auth = useAuthStore();
    auth.applyStatus({ ...auth.$state, enabled: true, accessMode: 'public' });
    const key = 'foldergram-recent-search-queries:v1:admin';
    const otherKey = 'foldergram-recent-search-queries:v1:viewer';
    window.localStorage.setItem(key, raw);
    window.localStorage.setItem(otherKey, '["other"]');
    const store = useExploreStore();
    store.recordRecentSearch('session only');
    expect(store.recentSearchQueries).toEqual(['session only']);
    expect(window.localStorage.getItem(key)).toBe(raw);
    expect(store.recentHistory?.sessionOnly).toBe(true);
    store.removeRecentSearch('session only');
    expect(window.localStorage.getItem(key)).toBe(raw);

    store.recordRecentSearch('another search');
    store.clearRecentSearches();
    expect(window.localStorage.getItem(key)).toBeNull();
    expect(store.recentHistory?.sessionOnly).toBe(false);
    store.recordRecentSearch('fresh');
    expect(window.localStorage.getItem(key)).toBe('["fresh"]');
    expect(window.localStorage.getItem(otherKey)).toBe('["other"]');
  });

  it('does not resume writes over damaged history if clearing fails', () => {
    const key = 'foldergram-recent-search-queries';
    window.localStorage.setItem(key, '[');
    const store = useExploreStore();
    const denied = vi.spyOn(Storage.prototype, 'removeItem').mockImplementationOnce(() => { throw new DOMException('Denied'); });
    try {
      store.clearRecentSearches();
    } finally {
      denied.mockRestore();
    }
    store.recordRecentSearch('session only');
    expect(window.localStorage.getItem(key)).toBe('[');
    expect(store.recentHistory?.sessionOnly).toBe(true);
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
