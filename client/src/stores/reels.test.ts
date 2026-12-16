import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as galleryApi from '../api/gallery';
import { useReelsOrientationPreference } from '../composables/useReelsOrientationPreference';
import type { AppStatus, ReelItem } from '../types/api';
import { useAppStore } from './app';
import { useAuthStore } from './auth';
import { useReelsStore } from './reels';

function createAppStatus(defaultReelsFeedMode: AppStatus['preferences']['defaultReelsFeedMode'] = 'random'): AppStatus {
  return {
    folders: 2,
    indexedImages: 12,
    indexedVideos: 4,
    scan: {
      isScanning: false,
      scanReason: null,
      phase: 'idle',
      startedAt: null,
      runId: null,
      migrationTotalRows: 0,
      processedMigrationRows: 0,
      migratedDerivativeFiles: 0,
      missingDerivativeFiles: 0,
      discoveredFolders: 0,
      processedFolders: 0,
      discoveredImages: 0,
      processedImages: 0,
      queuedDerivativeJobs: 0,
      processedDerivativeJobs: 0,
      generatedThumbnails: 0,
      generatedPreviews: 0,
      currentFolder: null,
      lastCompletedScan: null
    },
    storage: {
      available: true,
      reason: null
    },
    libraryIndex: {
      rebuildRequired: false,
      reason: null,
      ignoredRootMediaCount: 0
    },
    preferences: {
      defaultHomeFeedMode: 'random',
      defaultReelsFeedMode
    }
  };
}

function createReelItem(id: number): ReelItem {
  return {
    id,
    mediaId: id,
    postId: id + 1000,
    mediaPosition: 1,
    creatorId: null,
    mimeType: 'video/mp4',
    fileSize: 24 * 1024 * 1024,
    originalDownloadUrl: `/api/reels/media/${id}/original?v=fixed&download=1`,
    folderId: 1,
    folderSlug: 'reels-alpha',
    folderName: 'Reels Alpha',
    folderPath: 'reels/alpha',
    folderBreadcrumb: null,
    filename: `reel-${id}.mp4`,
    width: 1080,
    height: 1920,
    mediaType: 'video',
    durationMs: 18_000,
    thumbnailUrl: `/thumbnails/${id}.webp`,
    previewUrl: `/previews/${id}.webp`,
    sortTimestamp: 1_778_400_000_000 + id,
    takenAt: 1_778_400_000_000 + id
  };
}

describe('reels store', () => {
  beforeEach(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.clear();
    }
    useReelsOrientationPreference().setOrientation('all');
    setActivePinia(createPinia());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses the configured random default and passes a session seed to the reels API', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus('random')
    });

    const fetchReelsSpy = vi.spyOn(galleryApi, 'fetchReels').mockResolvedValue({
      mode: 'random',
      items: [createReelItem(11)],
      page: 1,
      limit: 6,
      total: 1,
      hasMore: false
    });

    const reelsStore = useReelsStore();
    await reelsStore.loadInitial();

    expect(reelsStore.mode).toBe('random');
    expect(fetchReelsSpy).toHaveBeenCalledWith(1, 6, 'random', expect.any(Number), {});
    expect(reelsStore.seed).toEqual(expect.any(Number));
    expect(reelsStore.items.map((item) => item.id)).toEqual([11]);
  });

  it('uses the configured app-wide reels default automatically', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus('recent')
    });

    const fetchReelsSpy = vi.spyOn(galleryApi, 'fetchReels').mockResolvedValue({
      mode: 'recent',
      items: [createReelItem(7)],
      page: 1,
      limit: 6,
      total: 1,
      hasMore: false
    });

    const reelsStore = useReelsStore();
    await reelsStore.loadInitial();

    expect(reelsStore.mode).toBe('recent');
    expect(fetchReelsSpy).toHaveBeenCalledWith(1, 6, 'recent', undefined, {});
    expect(reelsStore.items.map((item) => item.id)).toEqual([7]);
  });

  it('reloads initialized reels when the cached queue was not loaded with the active mode', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus('random')
    });

    const fetchReelsSpy = vi.spyOn(galleryApi, 'fetchReels').mockResolvedValue({
      mode: 'random',
      items: [createReelItem(21)],
      page: 1,
      limit: 6,
      total: 1,
      hasMore: false
    });

    const reelsStore = useReelsStore();
    reelsStore.$patch({
      mode: 'random',
      loadedMode: null,
      items: [createReelItem(5)],
      page: 2,
      hasMore: true,
      initialized: true,
      seed: null
    });

    await reelsStore.loadInitial();

    expect(fetchReelsSpy).toHaveBeenCalledWith(1, 6, 'random', expect.any(Number), {});
    expect(reelsStore.items.map((item) => item.id)).toEqual([21]);
    expect(reelsStore.loadedMode).toBe('random');
  });
  it('keeps multiple videos from one album and applies parent caption changes to each',async()=>{
    const items=[{...createReelItem(31),postId:500},{...createReelItem(32),postId:500},{...createReelItem(500),postId:600}];
    const store=useReelsStore();store.items=items;store.setActiveReel(32);expect(store.activeItem?.mediaId).toBe(32);
    store.updateImageCaption(500,'Album caption');expect(store.items.map(item=>item.caption)).toEqual(['Album caption','Album caption',undefined]);
  });
  it('passes opaque continuation cursors and only resets the queue after explicit reload',async()=>{
    const spy=vi.spyOn(galleryApi,'fetchReels').mockResolvedValueOnce({mode:'random',items:[{...createReelItem(1),postId:501}],page:1,limit:6,total:2,hasMore:true,nextCursor:'opaque:page2'})
      .mockResolvedValueOnce({mode:'random',items:[{...createReelItem(2),postId:501}],page:2,limit:6,total:2,hasMore:true,nextCursor:'opaque:page3'});
    const store=useReelsStore();await store.loadInitial();const seed=store.seed;await store.loadMore();
    expect(spy).toHaveBeenLastCalledWith(2,6,'random',seed,{cursor:'opaque:page2'});expect(store.items.map(item=>item.mediaId)).toEqual([1,2]);expect(store.cursor).toBe('opaque:page3');
    spy.mockRejectedValueOnce(new Error('短片队列已过期，请重新加载短片。'));await store.loadMore();expect(store.error).toContain('已过期');expect(store.items.map(item=>item.id)).toEqual([1,2]);expect(store.cursor).toBe('opaque:page3');expect(spy).toHaveBeenCalledTimes(3);
    spy.mockResolvedValueOnce({mode:'random',items:[createReelItem(3)],page:1,limit:6,total:1,hasMore:false,nextCursor:null});await store.loadInitial(true);
    expect(spy).toHaveBeenLastCalledWith(1,6,'random',expect.any(Number),{});expect(store.items.map(item=>item.id)).toEqual([3]);expect(store.cursor).toBeNull();expect(store.error).toBeNull();
    store.cursor='cursor';store.reset();expect(store.cursor).toBeNull();
  });

  it('distinguishes isInitialLoading from isLoadingMore', () => {
    const store = useReelsStore();
    expect(store.isInitialLoading).toBe(false);
    expect(store.isLoadingMore).toBe(false);

    store.$patch({ loading: true, initialized: false, items: [] });
    expect(store.isInitialLoading).toBe(true);
    expect(store.isLoadingMore).toBe(false);

    store.$patch({ loading: true, initialized: true, items: [createReelItem(1)] });
    expect(store.isInitialLoading).toBe(false);
    expect(store.isLoadingMore).toBe(true);

    store.$patch({ loading: false });
    expect(store.isInitialLoading).toBe(false);
    expect(store.isLoadingMore).toBe(false);
  });

  it('opens a deep-linked Reel outside the current page via fetchReel without duplicating mediaId', async () => {
    const reelsStore = useReelsStore();
    reelsStore.$patch({ initialized: true, items: [createReelItem(11), createReelItem(12)], activeReelId: 11 });
    const fetchReelSpy = vi.spyOn(galleryApi, 'fetchReel').mockResolvedValue(createReelItem(99));

    expect(await reelsStore.openReel(99)).toBe(true);
    expect(fetchReelSpy).toHaveBeenCalledWith(99);
    expect(reelsStore.items.map((item) => item.mediaId)).toEqual([99, 11, 12]);
    expect(reelsStore.activeReelId).toBe(99);

    expect(await reelsStore.openReel(99)).toBe(true);
    expect(fetchReelSpy).toHaveBeenCalledTimes(1);
    expect(reelsStore.items.map((item) => item.mediaId)).toEqual([99, 11, 12]);
  });

  it('never lets an older deep-link request override a newer Reel', async () => {
    const reelsStore = useReelsStore();
    reelsStore.$patch({ initialized: true, items: [createReelItem(11)], activeReelId: 11, error: 'Stale error' });

    let resolveOld: ((item: ReelItem) => void) | undefined;
    const oldRequest = new Promise<ReelItem>((resolve) => {
      resolveOld = resolve;
    });
    const fetchReelSpy = vi.spyOn(galleryApi, 'fetchReel').mockImplementation((id) =>
      id === 99 ? oldRequest : Promise.resolve(createReelItem(100))
    );

    const oldOpen = reelsStore.openReel(99);
    const newOpen = reelsStore.openReel(100);
    expect(await newOpen).toBe(true);
    expect(reelsStore.activeReelId).toBe(100);
    expect(reelsStore.error).toBeNull();

    resolveOld?.(createReelItem(99));
    expect(await oldOpen).toBe(false);
    expect(reelsStore.items.map((item) => item.id)).toEqual([100, 11]);
    expect(reelsStore.activeReelId).toBe(100);
    expect(fetchReelSpy).toHaveBeenCalledTimes(2);
  });

  it('cancels an outstanding deep link when invalidated', async () => {
    const reelsStore = useReelsStore();
    reelsStore.$patch({ initialized: true, items: [createReelItem(11)], activeReelId: 11 });
    let resolvePending: ((item: ReelItem) => void) | undefined;
    vi.spyOn(galleryApi, 'fetchReel').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        })
    );

    const pending = reelsStore.openReel(99);
    reelsStore.invalidatePendingOpenReel();
    resolvePending?.(createReelItem(99));
    expect(await pending).toBe(false);
    expect(reelsStore.activeReelId).toBe(11);
  });

  it('rejects invalid and non-video deep links with localized errors', async () => {
    const reelsStore = useReelsStore();
    reelsStore.$patch({ initialized: true, items: [createReelItem(11)] });
    await expect(reelsStore.openReel(-1)).rejects.toThrow('Invalid reel ID.');
    await expect(reelsStore.openReel(0)).rejects.toThrow('Invalid reel ID.');
    vi.spyOn(galleryApi, 'fetchReel').mockResolvedValue({
      ...createReelItem(88),
      mediaType: 'image'
    });
    await expect(reelsStore.openReel(88)).rejects.toThrow('This item is not a reel.');
    expect(reelsStore.items.map((item) => item.id)).toEqual([11]);
  });

  it('continues random pagination across anchor overlap and duplicate-only pages and halts on stuck cursors', async () => {
    useAppStore().$patch({ stats: createAppStatus('random') });
    const pages = [
      [1, 2, 3, 4, 5, 6],
      [7, 8, 9, 10, 11, 12],
      [8, 9, 10, 11, 12, 7],
      [13, 14, 15, 16, 17, 18],
      [19, 20, 21, 22, 23, 24]
    ];
    const fetchSpy = vi.spyOn(galleryApi, 'fetchReels').mockImplementation(async (page, limit, mode) => ({
      mode,
      items: (pages[page - 1] ?? []).map(createReelItem),
      page,
      limit,
      total: 1000,
      hasMore: page < pages.length,
      nextCursor: page < pages.length ? `cursor-${page + 1}` : null
    }));
    vi.spyOn(galleryApi, 'fetchReel').mockResolvedValue(createReelItem(8));

    const store = useReelsStore();
    await store.openReel(8);
    expect(store.items.map((item) => item.id)).toEqual([8, 1, 2, 3, 4, 5, 6]);
    const stableSeed = store.seed;
    await store.loadMore();
    expect(store.items.map((item) => item.id)).toEqual([8, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12]);
    await store.loadMore();
    expect(store.items.map((item) => item.id)).toEqual([8, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
    await store.loadMore();
    expect(store.items).toHaveLength(24);
    expect(new Set(store.items.map((item) => item.mediaId)).size).toBe(24);
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(fetchSpy.mock.calls.every((call) => call[1] === 6 && call[3] === stableSeed)).toBe(true);
    expect(store.hasMore).toBe(false);

    // Stuck non-null cursor breaks out cleanly instead of looping.
    store.$patch({ hasMore: true, cursor: 'stuck-cursor', page: 6 });
    fetchSpy.mockResolvedValueOnce({
      mode: 'random',
      items: [createReelItem(1)],
      page: 6,
      limit: 6,
      total: 1000,
      hasMore: true,
      nextCursor: 'stuck-cursor'
    });
    await store.loadMore();
    expect(store.hasMore).toBe(false);
    expect(store.error).toBe('Reels pagination did not advance');
  });

  it('pages through 1,000 random reels without duplicates and ends recommended queues cleanly', async () => {
    useAppStore().$patch({ stats: createAppStatus('random') });
    const fetchSpy = vi.spyOn(galleryApi, 'fetchReels').mockImplementation(async (page, limit, mode) => {
      const start = (page - 1) * limit + 1;
      const ids = Array.from({ length: Math.max(0, Math.min(limit, 1001 - start)) }, (_, index) => start + index);
      return {
        mode,
        page,
        limit,
        total: 1000,
        items: ids.map(createReelItem),
        hasMore: start + ids.length <= 1000,
        nextCursor: start + ids.length <= 1000 ? `random-${page + 1}` : null
      };
    });
    vi.spyOn(galleryApi, 'fetchReel').mockResolvedValue(createReelItem(8));

    const store = useReelsStore();
    await store.openReel(8);
    while (store.hasMore && fetchSpy.mock.calls.length < 200) {
      await store.loadMore();
    }

    const ids = store.items.map((item) => item.mediaId);
    expect(ids).toHaveLength(1000);
    expect(new Set(ids).size).toBe(1000);
    expect(ids.filter((id) => id === 8)).toEqual([8]);
    expect(store.hasMore).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(167);
    expect(fetchSpy.mock.calls.every((call) => call[1] === 6 && call[3] === store.seed)).toBe(true);
  });

  it('isolates Home sessions, evicts oldest beyond cap, rejects late responses, and updates captions in saved sessions', async () => {
    useAppStore().$patch({ stats: createAppStatus('random') });
    let resolveOldPage!: (value: Awaited<ReturnType<typeof galleryApi.fetchReels>>) => void;
    const oldPage = new Promise<Awaited<ReturnType<typeof galleryApi.fetchReels>>>((resolve) => {
      resolveOldPage = resolve;
    });
    const fetchSpy = vi
      .spyOn(galleryApi, 'fetchReels')
      .mockResolvedValueOnce({
        mode: 'random',
        items: [{ ...createReelItem(1), postId: 500 }, createReelItem(2)],
        page: 1,
        limit: 6,
        total: 1000,
        hasMore: true,
        nextCursor: 'A-2'
      })
      .mockImplementationOnce(() => oldPage)
      .mockResolvedValueOnce({
        mode: 'random',
        items: [createReelItem(24), createReelItem(26)],
        page: 1,
        limit: 6,
        total: 1000,
        hasMore: false,
        nextCursor: null
      });
    vi.spyOn(galleryApi, 'fetchReel').mockImplementation(async (id) => createReelItem(id));

    const store = useReelsStore();
    store.activateSession('home:A');
    await store.openReel(8);
    const seedA = store.seed;
    store.setActiveReel(2);
    const lateLoad = store.loadMore();
    store.pauseSession();
    store.activateSession('home:B');
    await store.openReel(25);
    const seedB = store.seed;
    expect(seedB).not.toBe(seedA);
    expect(store.items.map((item) => item.id)).toEqual([25, 24, 26]);

    resolveOldPage({
      mode: 'random',
      items: [createReelItem(8), createReelItem(9)],
      page: 2,
      limit: 6,
      total: 1000,
      hasMore: false,
      nextCursor: null
    });
    await lateLoad;
    expect(store.items.map((item) => item.id)).toEqual([25, 24, 26]);
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    // Caption updates propagate to saved sessions too.
    store.updateImageCaption(500, 'Updated album caption');

    store.pauseSession();
    store.activateSession('home:A');
    expect(store.items.map((item) => item.id)).toEqual([8, 1, 2]);
    expect(store.items.find((item) => item.mediaId === 1)?.caption).toBe('Updated album caption');
    expect(store.activeReelId).toBe(2);
    expect(store.seed).toBe(seedA);

    // Evicts oldest sessions beyond MAX_SAVED_REEL_SESSIONS (5).
    for (const key of ['home:1', 'home:2', 'home:3', 'home:4', 'home:5', 'home:6']) {
      store.activateSession(key);
      store.$patch({ initialized: true, items: [createReelItem(10)], activeReelId: 10 });
      store.saveSession();
    }
    expect(Object.keys(store.savedSessions).length).toBeLessThanOrEqual(5);
    expect(store.savedSessions['home:A']).toBeUndefined();

    store.reset();
    expect(store.sessionKey).toBe('standalone');
    expect(store.savedSessions).toEqual({});
  });

  it('persists orientation preference, isolates cursors/queues on switch, and preserves deep-link anchors without mutating preference', async () => {
    const storageMap = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => storageMap.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storageMap.set(key, String(value));
        },
        removeItem: (key: string) => {
          storageMap.delete(key);
        },
        clear: () => {
          storageMap.clear();
        }
      }
    });
    useReelsOrientationPreference().setOrientation('all');
    useAppStore().$patch({ stats: createAppStatus('random') });
    let resolveStalePortrait!: (value: Awaited<ReturnType<typeof galleryApi.fetchReels>>) => void;
    const stalePortraitPage = new Promise<Awaited<ReturnType<typeof galleryApi.fetchReels>>>((resolve) => {
      resolveStalePortrait = resolve;
    });
    const fetchReelsSpy = vi
      .spyOn(galleryApi, 'fetchReels')
      .mockResolvedValueOnce({
        mode: 'random',
        orientation: 'all',
        items: [createReelItem(1)],
        page: 1,
        limit: 6,
        total: 10,
        hasMore: true,
        nextCursor: 'cursor-all-2'
      })
      .mockImplementationOnce(() => stalePortraitPage)
      .mockResolvedValueOnce({
        mode: 'random',
        orientation: 'landscape',
        items: [{ ...createReelItem(20), width: 1920, height: 1080 }],
        page: 1,
        limit: 6,
        total: 1,
        hasMore: false,
        nextCursor: null
      })
      .mockResolvedValueOnce({
        mode: 'random',
        orientation: 'portrait',
        items: [createReelItem(30)],
        page: 1,
        limit: 6,
        total: 1,
        hasMore: false,
        nextCursor: null
      });

    const fetchReelSpy = vi.spyOn(galleryApi, 'fetchReel').mockResolvedValue({
      ...createReelItem(99),
      width: 1920,
      height: 1080
    });

    const store = useReelsStore();
    await store.loadInitial();
    expect(store.cursor).toBe('cursor-all-2');
    expect(store.orientation).toBe('all');

    // Start switching to portrait, then quickly switch to landscape before portrait resolves.
    const portraitSwitch = store.setOrientation('portrait');
    const landscapeSwitch = store.setOrientation('landscape');
    await landscapeSwitch;
    expect(window.localStorage.getItem('foldergram-reels-orientation')).toBe('landscape');
    expect(store.orientation).toBe('landscape');
    expect(store.loadedOrientation).toBe('landscape');
    expect(store.cursor).toBeNull();
    expect(store.items.map((item) => item.id)).toEqual([20]);
    expect(fetchReelsSpy).toHaveBeenNthCalledWith(3, 1, 6, 'random', expect.any(Number), { orientation: 'landscape' });

    // Late portrait response must be ignored cleanly.
    resolveStalePortrait({
      mode: 'random',
      orientation: 'portrait',
      items: [createReelItem(999)],
      page: 1,
      limit: 6,
      total: 1,
      hasMore: false,
      nextCursor: 'stale-portrait-cursor'
    });
    await portraitSwitch;
    expect(store.items.map((item) => item.id)).toEqual([20]);
    expect(store.orientation).toBe('landscape');

    // Deep-link to a landscape video while persisted preference is portrait:
    // anchor opens cleanly without overwriting persisted 'portrait', and clears anchor on scroll away.
    useReelsOrientationPreference().setOrientation('portrait');
    expect(await store.openReel(99)).toBe(true);
    expect(fetchReelSpy).toHaveBeenCalledWith(99);
    expect(window.localStorage.getItem('foldergram-reels-orientation')).toBe('portrait');
    expect(store.orientation).toBe('portrait');
    expect(store.activeReelId).toBe(99);
    expect(store.anchorReelId).toBe(99);
    expect(store.items.map((item) => item.id)).toEqual([99, 30]);

    // Scrolling to the next portrait item clears the temporary anchor override.
    store.setActiveReel(30);
    expect(store.anchorReelId).toBeNull();
    expect(store.activeReelId).toBe(30);
  });

  it('discards late fetchReels and fetchReel responses after an auth identity switch (§8.2)', async () => {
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

    let resolveAdminPage!: (value: Awaited<ReturnType<typeof galleryApi.fetchReels>>) => void;
    vi.spyOn(galleryApi, 'fetchReels').mockImplementationOnce(
      () => new Promise((resolve) => { resolveAdminPage = resolve; })
    );
    const store = useReelsStore();
    const pendingPage = store.loadInitial();

    // Switch identity to guest before the admin page returns (even if reset() hasn't fired yet)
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

    resolveAdminPage({
      mode: 'random',
      items: [createReelItem(777)],
      page: 1,
      limit: 6,
      total: 1,
      hasMore: false
    });
    await pendingPage;
    expect(store.items).toEqual([]);
    expect(store.loading).toBe(false);

    // Same guard for fetchReel()
    let resolveGuestDetail!: (value: ReelItem) => void;
    vi.spyOn(galleryApi, 'fetchReel').mockImplementationOnce(
      () => new Promise((resolve) => { resolveGuestDetail = resolve; })
    );
    store.$patch({ initialized: true, items: [], activeReelId: null });
    const pendingOpen = store.openReel(888);
    authStore.$patch({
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
    resolveGuestDetail(createReelItem(888));
    expect(await pendingOpen).toBe(false);
    expect(store.items).toEqual([]);

    // Rejected fetchReel after an auth identity switch also returns false instead of throwing stale error (P3-6)
    let rejectStaleDetail!: (error: Error) => void;
    vi.spyOn(galleryApi, 'fetchReel').mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectStaleDetail = reject; })
    );
    const pendingRejectedOpen = store.openReel(889);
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
    rejectStaleDetail(new Error('404 not found for previous identity'));
    expect(await pendingRejectedOpen).toBe(false);
    expect(store.error).toBeNull();
  });

});
