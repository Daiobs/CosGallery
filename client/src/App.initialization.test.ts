import { defineComponent, onMounted, type Component } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App.vue';
import * as galleryApi from './api/gallery';
import { fetchAuthStatus, fetchFolders } from './api/gallery';
import SkeletonCard from './components/SkeletonCard.vue';
import * as storyboardModule from './composables/useVideoStoryboard';
import type { AppStatus, AuthStatus, FolderSummary } from './types/api';
import { useAppStore } from './stores/app';
import { useAuthStore } from './stores/auth';
import { useCreatorReadingStore } from './stores/creator-reading';
import { useExploreStore } from './stores/explore';
import { useFoldersStore } from './stores/folders';
import { useLikesStore } from './stores/likes';
import { usePlacesStore } from './stores/places';
import { useCollectionsStore } from './stores/collections';
import HomeView from './views/HomeView.vue';

vi.mock('./router', () => ({
  canAccessRoute: () => true,
  routeAllowsPublicShareAccess: (route: { meta: { publicShare?: boolean } }) => route.meta.publicShare === true,
  routeLoadRecovery: { state: { value: null } }
}));
vi.mock('./components/MediaLoadNotice.vue', () => ({ default: { template: '<div />' } }));
vi.mock('./api/gallery', async () => ({ ...await vi.importActual('./api/gallery'), fetchFolders: vi.fn(), fetchAuthStatus: vi.fn() }));
const stats = (folders = 1, scan = 1) => ({
  folders, indexedPosts: 5, storage: { available: true }, scan: { lastCompletedScan: { id: scan } },
  libraryIndex: { rebuildRequired: false, ignoredRootMediaCount: 0 }, preferences: { defaultHomeFeedMode: 'random' }
} as AppStatus);

function accessStatus(mode: AuthStatus['accessMode']): AuthStatus {
  const admin = mode === 'off';
  return {
    enabled: !admin, authenticated: admin, role: admin ? 'admin' : 'anonymous', accessMode: mode,
    likesMode: admin ? 'shared' : 'local', defaultLocale: null,
    capabilities: {
      canManageLibrary: admin, canDeleteMedia: admin, canAccessSettings: admin,
      canUseSharedLikes: admin, canUseLocalFavorites: !admin, canUseSharedCollections: admin, canUseLocalCollections: !admin
    }
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('protected initial hydration versus business invalidation', () => {
  enableAutoUnmount(afterEach);
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem('cosgallery-home-feed-mode');
    vi.mocked(fetchFolders).mockReset();
    vi.mocked(fetchAuthStatus).mockReset();
    useAuthStore().ready = true;
    vi.spyOn(useLikesStore(), 'initialize').mockResolvedValue();
    vi.spyOn(useCollectionsStore(), 'initialize').mockResolvedValue();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function mountAfterStatusFailure(page: Component = { template: '<div data-test="current-page" />' }, initialStatus?: Promise<AppStatus>) {
    const auth = useAuthStore();
    auth.ready = false;
    vi.mocked(fetchAuthStatus).mockRejectedValueOnce(new Error('503 private details'));
    await expect(auth.initialize()).rejects.toThrow('503');
    const getStatus = vi.spyOn(galleryApi, 'fetchStats').mockResolvedValue(stats());
    if (initialStatus) getStatus.mockReturnValueOnce(initialStatus);
    const getProgress = vi.spyOn(galleryApi, 'fetchScanProgress').mockResolvedValue(stats().scan);
    vi.mocked(fetchFolders).mockResolvedValue([]);
    const router = createRouter({ history: createMemoryHistory(), routes: [
      { path: '/', component: page },
      { path: '/share', component: { template: '<div data-test="share-page" />' }, meta: { publicShare: true } },
      { path: '/reels', component: page, meta: { shell: 'reels' } }
    ] });
    await router.push('/');
    const wrapper = mount(App, { global: { plugins: [router], stubs: {
      AppShell: { template: '<main><slot /></main>' }, AuthGate: true, AdminUnlockDialog: true, InfiniteLoader: true
    } } });
    await flushPromises();
    return { auth, router, wrapper, getStatus, getProgress };
  }

  it('keeps the page usable on access check failure without exposing errors or retrying automatically', async () => {
    const { auth, router, wrapper } = await mountAfterStatusFailure();
    const notice = '[data-test=access-status-notice]';
    const retry = '[data-test=access-status-retry]';
    expect(wrapper.get(notice).attributes('role')).toBe('status');
    expect(wrapper.get(notice).text()).toContain('Could not verify access');
    expect(wrapper.text()).not.toContain('private details');
    expect(fetchAuthStatus).toHaveBeenCalledTimes(1);
    vi.mocked(fetchAuthStatus).mockRejectedValueOnce(new Error('still private details'));
    await wrapper.get(retry).trigger('click');
    await flushPromises();
    expect(wrapper.text()).not.toContain('private details');
    auth.clearError();
    await flushPromises();
    expect(wrapper.get(retry).attributes('disabled')).toBeUndefined();
    expect(wrapper.find('[data-test=current-page]').exists()).toBe(true);
    for (const path of ['/share', '/reels']) {
      await router.push(path);
      expect(wrapper.find(notice).exists()).toBe(false);
    }
    await router.push('/');
    expect(wrapper.find(notice).exists()).toBe(true);
    expect(fetchAuthStatus).toHaveBeenCalledTimes(2);
  });

  it.each(['public', 'password', 'off'] as const)('serializes manual access checks and resumes %s through existing auth state', async mode => {
    const { auth, wrapper } = await mountAfterStatusFailure();
    const page = wrapper.get('[data-test=current-page]').element;
    const pending = deferred<AuthStatus>();
    vi.mocked(fetchAuthStatus).mockReturnValueOnce(pending.promise);
    const retry = wrapper.get('[data-test=access-status-retry]');
    await Promise.all([retry.trigger('click'), retry.trigger('click')]);
    expect(retry.attributes('disabled')).toBeDefined();
    expect(useExploreStore().recentSearchKey).toBeNull();
    expect(fetchAuthStatus).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[data-test=current-page]').element).toBe(page);
    const admin = mode === 'off';
    pending.resolve(accessStatus(mode));
    await flushPromises();
    expect(auth.statusConfirmed).toBe(true);
    expect(auth.canUseLocalFavorites).toBe(!admin);
    const legacyKey = 'foldergram-recent-search-queries';
    expect(useExploreStore().recentSearchKey).toBe(mode === 'password' ? null : admin ? legacyKey : legacyKey + ':v1:anonymous');
    expect(wrapper.find('[data-test=access-status-notice]').exists()).toBe(false);
    expect(wrapper.find('auth-gate-stub').exists()).toBe(mode === 'password');
    if (mode !== 'password') expect(wrapper.get('[data-test=current-page]').element).toBe(page);
    expect(fetchAuthStatus).toHaveBeenCalledTimes(2);
  });

  it('restores the public home feed on the first successful status after an access retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(galleryApi, 'fetchFeed').mockResolvedValue({ items: [], page: 1, limit: 18, total: 0, hasMore: false });
    const { wrapper, getStatus, getProgress } = await mountAfterStatusFailure(HomeView);
    expect(wrapper.text()).toContain('No posts indexed yet');
    const first = deferred<AppStatus>();
    const lateFailure = deferred<void>();
    getStatus.mockClear().mockResolvedValue(stats(0)).mockReturnValueOnce(first.promise).mockImplementationOnce(async () => {
      await lateFailure.promise;
      throw new Error('duplicate request failed');
    });
    vi.mocked(fetchAuthStatus).mockResolvedValueOnce(accessStatus('public'));
    await wrapper.get('[data-test=access-status-retry]').trigger('click');
    await flushPromises();
    const app = useAppStore();
    expect(app.stats).toBeNull();
    expect(wrapper.findComponent(SkeletonCard).exists()).toBe(true);
    expect(wrapper.text()).not.toContain('No posts indexed yet');

    first.resolve(stats(0));
    await flushPromises();
    lateFailure.resolve();
    await flushPromises();
    const snapshot = () => ({
      requests: getStatus.mock.calls.length, folders: app.stats?.folders,
      skeleton: wrapper.findComponent(SkeletonCard).exists(), ready: wrapper.text().includes('No folders found yet')
    });
    const afterResponse = snapshot();
    await vi.advanceTimersByTimeAsync(4999);
    const beforePoll = snapshot();
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    const ready = { requests: 1, folders: 0, skeleton: false, ready: true };
    expect({ afterResponse, beforePoll, afterPoll: snapshot() }).toEqual({ afterResponse: ready, beforePoll: ready, afterPoll: ready });
    expect(getProgress).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('loads the public feed while the former status is still pending (remembered mode: %s)', async remembered => {
    if (remembered) window.localStorage.setItem('cosgallery-home-feed-mode', 'recent');
    vi.mocked(fetchFolders).mockResolvedValueOnce([{ id: 7, name: 'Earlier', avatarUrl: '/previous-cover.webp' } as FolderSummary]);
    const feed = vi.spyOn(galleryApi, 'fetchFeed').mockResolvedValue({ items: [], page: 1, limit: 18, total: 0, hasMore: false });
    const old = deferred<AppStatus>();
    const { wrapper, getStatus } = await mountAfterStatusFailure(HomeView, old.promise);
    const previousCover = () => wrapper.find('img[src="/previous-cover.webp"]').exists();
    expect(previousCover()).toBe(true);
    expect(feed).toHaveBeenCalledTimes(remembered ? 1 : 0);
    feed.mockClear();
    const current = deferred<AppStatus>();
    getStatus.mockReturnValueOnce(current.promise);
    vi.mocked(fetchAuthStatus).mockResolvedValueOnce(accessStatus('public'));
    await wrapper.get('[data-test=access-status-retry]').trigger('click');
    await flushPromises();
    expect(getStatus).toHaveBeenCalledTimes(2);
    expect(useAppStore().stats).toBeNull();
    expect(previousCover()).toBe(false);
    current.resolve(stats(0));
    await flushPromises();
    expect(useAppStore().stats?.folders).toBe(0);
    const beforeOldResponse = {
      skeleton: wrapper.findComponent(SkeletonCard).exists(), ready: wrapper.text().includes('No folders found yet'),
      requests: feed.mock.calls.length
    };
    old.resolve(stats(99));
    await flushPromises();
    expect(beforeOldResponse).toEqual({ skeleton: false, ready: true, requests: 1 });
    expect(useAppStore().stats?.folders).toBe(0);
    expect(feed).toHaveBeenCalledTimes(1);
    expect(feed).toHaveBeenCalledWith(1, 18, 'random', expect.any(Number));
    expect(wrapper.text()).toContain('No folders found yet');
  });

  it.each(['success', 'failure'])('shares one status read on return from a public share to home (%s)', async response => {
    vi.spyOn(galleryApi, 'fetchFeed').mockResolvedValue({ items: [], page: 1, limit: 18, total: 0, hasMore: false });
    const { wrapper, router, getStatus, getProgress } = await mountAfterStatusFailure(HomeView);
    getStatus.mockRejectedValueOnce(new Error('offline'));
    vi.mocked(fetchAuthStatus).mockResolvedValueOnce(accessStatus('public'));
    await wrapper.get('[data-test=access-status-retry]').trigger('click');
    await flushPromises();
    expect(useAppStore().stats).toBeNull();
    await router.push('/share');
    await flushPromises();
    expect(wrapper.find('[data-test=share-page]').exists()).toBe(true);
    expect(useAppStore().stats).toBeNull();
    const first = deferred<void>();
    getStatus.mockClear().mockImplementationOnce(async () => {
      await first.promise;
      if (response === 'failure') throw new Error('offline');
      return stats(0);
    }).mockRejectedValueOnce(new Error('duplicate request failed'));
    await router.push('/');
    await flushPromises();
    first.resolve();
    await flushPromises();
    expect(getStatus).toHaveBeenCalledTimes(1);
    if (response === 'failure') {
      expect(getProgress).not.toHaveBeenCalled();
      expect(wrapper.text()).toContain('Could not load library status');
      getStatus.mockReset().mockResolvedValue(stats(0));
      await wrapper.get('.home-layout .btn-primary').trigger('click');
      await flushPromises();
      expect(getStatus).toHaveBeenCalledTimes(1);
    } else {
      expect(getProgress).toHaveBeenCalledTimes(1);
    }
    expect(wrapper.text()).toContain('No folders found yet');
  });

  it('offers a manual retry when a new role has no status and the first read really fails', async () => {
    vi.spyOn(galleryApi, 'fetchFeed').mockResolvedValue({ items: [], page: 1, limit: 18, total: 0, hasMore: false });
    const { wrapper, getStatus } = await mountAfterStatusFailure(HomeView);
    getStatus.mockClear().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(stats(0));
    vi.mocked(fetchAuthStatus).mockResolvedValueOnce(accessStatus('public'));
    await wrapper.get('[data-test=access-status-retry]').trigger('click');
    await flushPromises();
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('Could not load library status');
    await wrapper.get('.home-layout .btn-primary').trigger('click');
    await flushPromises();
    expect(getStatus).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain('No folders found yet');
  });

  it('retries a failed public status on the next poll and leaves the page mounted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { wrapper, getStatus, getProgress } = await mountAfterStatusFailure();
    const page = wrapper.get('[data-test=current-page]').element;
    getStatus.mockClear().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(stats(0));
    vi.mocked(fetchAuthStatus).mockResolvedValueOnce(accessStatus('public'));
    await wrapper.get('[data-test=access-status-retry]').trigger('click');
    await flushPromises();
    await vi.advanceTimersByTimeAsync(4999);
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(useAppStore().stats).toBeNull();
    expect(getProgress).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(getStatus).toHaveBeenCalledTimes(2);
    expect(useAppStore().stats?.folders).toBe(0);
    expect(getProgress).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-test=current-page]').element).toBe(page);
  });

  it.each(['stats-first', 'folders-first'])('%s makes one list request and retains initial reading state', async order => {
    const firstStats = deferred<AppStatus>();
    const firstFolders = deferred<FolderSummary[]>();
    const app = useAppStore();
    vi.spyOn(app, 'fetchStats').mockImplementation(async () => { app.stats = await firstStats.promise; });
    vi.mocked(fetchFolders).mockReturnValueOnce(firstFolders.promise).mockResolvedValue([]);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div>Current page ready</div>' } }] });
    await router.push('/');
    const wrapper = mount(App, { global: { plugins: [router], stubs: { AppShell: { template: '<main><slot /></main>' }, AdminUnlockDialog: true } } });
    const generation = useCreatorReadingStore().generation;
    expect(wrapper.text()).toContain('Current page ready');
    if (order === 'stats-first') {
      firstStats.resolve(stats()); await flushPromises();
      firstFolders.resolve([{ id: 1 } as FolderSummary]);
    } else {
      firstFolders.resolve([{ id: 1 } as FolderSummary]); await flushPromises();
      firstStats.resolve(stats());
    }
    await flushPromises();
    expect(fetchFolders).toHaveBeenCalledTimes(1);
    expect(useCreatorReadingStore().generation).toBe(generation);
    expect(useFoldersStore().hasLoadedList).toBe(true);
    // A real empty-library transition still refreshes, unlike initial hydration.
    app.stats = stats(0, 2);
    await flushPromises();
    expect(fetchFolders).toHaveBeenCalledTimes(2);
    expect(useFoldersStore().items).toEqual([]);
    expect(useCreatorReadingStore().generation).toBeGreaterThan(generation);
    app.stats = stats(0, 3);
    await flushPromises();
    expect(fetchFolders).toHaveBeenCalledTimes(3);
  });

  it('does not discard an invalidation arriving during the first list request', async () => {
    const first = deferred<FolderSummary[]>();
    const app = useAppStore();
    vi.spyOn(app, 'fetchStats').mockImplementation(async () => { app.stats = stats(); });
    vi.mocked(fetchFolders).mockReturnValueOnce(first.promise).mockResolvedValue([]);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] });
    await router.push('/');
    mount(App, { global: { plugins: [router], stubs: { AppShell: { template: '<main><slot /></main>' }, AdminUnlockDialog: true } } });
    await flushPromises();
    expect(fetchFolders).toHaveBeenCalledTimes(1);
    app.stats = stats(0, 2);
    await flushPromises();
    first.resolve([{ id: 1 } as FolderSummary]);
    await flushPromises();
    expect(fetchFolders).toHaveBeenCalledTimes(2);
    expect(useFoldersStore().items).toEqual([]);
  });

  it('Post-PR71 P2-06 + M-06 + E05: remounts stuck gallery routes once on isLibraryUnavailable true -> false, preserves /settings & /creator-admission, and clears storyboard cache on scan completion & protected reset', async () => {
    const app = useAppStore();
    const auth = useAuthStore();
    vi.spyOn(app, 'fetchStats').mockImplementation(async () => {
      app.stats = { folders: 0, indexedPosts: 0, storage: { available: false }, scan: { lastCompletedScan: { id: 1 } } } as AppStatus;
    });
    vi.mocked(fetchFolders).mockResolvedValue([]);
    const clearStoryboardSpy = vi.spyOn(storyboardModule, 'clearVideoStoryboardCache');

    let galleryMounts = 0;
    let galleryLoads = 0;
    let settingsMounts = 0;
    const GalleryStub = defineComponent({
      setup() {
        onMounted(() => {
          galleryMounts += 1;
          if (!app.isLibraryUnavailable) {
            galleryLoads += 1;
          }
        });
        return {};
      },
      template: '<div data-test="gallery-stub" />'
    });
    const SettingsStub = defineComponent({
      setup() {
        onMounted(() => {
          settingsMounts += 1;
        });
        return {};
      },
      template: '<div data-test="settings-stub" />'
    });

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/reels', name: 'reels', component: GalleryStub },
        { path: '/settings', name: 'settings', component: SettingsStub }
      ]
    });
    await router.push('/reels');

    mount(App, {
      global: {
        plugins: [router],
        stubs: { AppShell: { template: '<main><slot /></main>' }, AdminUnlockDialog: true }
      }
    });
    await flushPromises();

    // Initial hydration with unavailable storage mounts once, loads 0 times, does NOT spuriously clear storyboard cache
    expect(galleryMounts).toBe(1);
    expect(galleryLoads).toBe(0);
    expect(clearStoryboardSpy).toHaveBeenCalledTimes(0);

    // Storage recovers online (true -> false): gallery route remounts cleanly ONCE and loads ONCE, storyboard cache cleared
    app.stats = stats(1, 1);
    await flushPromises();
    expect(galleryMounts).toBe(2);
    expect(galleryLoads).toBe(1);
    expect(clearStoryboardSpy).toHaveBeenCalledTimes(1);

    // Subsequent scan completion (scan id 1 -> 2) clears storyboard cache (E05) without remounting gallery route
    app.stats = stats(1, 2);
    await flushPromises();
    expect(galleryMounts).toBe(2);
    expect(clearStoryboardSpy).toHaveBeenCalledTimes(2);

    // Stateful /settings route MUST NOT be remounted across isLibraryUnavailable true -> false!
    await router.push('/settings');
    await flushPromises();
    expect(settingsMounts).toBe(1);
    app.stats = { folders: 0, indexedPosts: 0, storage: { available: false }, scan: { lastCompletedScan: { id: 2 } } } as AppStatus;
    await flushPromises();
    app.stats = stats(1, 2);
    await flushPromises();
    expect(settingsMounts).toBe(1);

    // Losing access calls resetProtectedState() which also clears storyboard cache (E05) and resets placesStore (P1-4)
    clearStoryboardSpy.mockClear();
    const places = usePlacesStore();
    places.$patch({
      hasLoadedList: true,
      listError: 'Temporary failure',
      items: [{ id: 1, slug: 'tokyo', name: 'Tokyo', kind: 'city', isApproximate: false, latitude: 35, longitude: 139, cityName: 'Tokyo', admin1Name: null, countryName: 'Japan', countryCode: 'JP', description: null, postCount: 1 }]
    });
    auth.$patch({ enabled: true, accessMode: 'password', authenticated: false });
    await flushPromises();
    expect(clearStoryboardSpy).toHaveBeenCalledTimes(1);
    expect(places.items).toEqual([]);
    expect(places.hasLoadedList).toBe(false);
    expect(places.listError).toBeNull();
  });

  it('Post-PR71 P1-2 & P3-2: auth reset (stats -> null) while storage is unavailable does NOT trigger false online remount or duplicate saved-items init, and /work-tags is preserved on real recovery', async () => {
    const app = useAppStore();
    const auth = useAuthStore();
    const likes = useLikesStore();
    const collections = useCollectionsStore();
    // Start in anonymous public guest mode so unlocking admin triggers a real identityChanged -> resetProtectedState()
    auth.$patch({
      enabled: true,
      accessMode: 'public',
      authenticated: false,
      role: 'anonymous',
      likesMode: 'local',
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
    let resolveNextStats!: () => void;
    let statsCallCount = 0;
    vi.spyOn(app, 'fetchStats').mockImplementation(async () => {
      statsCallCount += 1;
      if (statsCallCount === 1) {
        app.stats = { folders: 0, indexedPosts: 0, storage: { available: false }, scan: { lastCompletedScan: null } } as AppStatus;
        return;
      }
      await new Promise<void>((resolve) => {
        resolveNextStats = resolve;
      });
      app.stats = { folders: 0, indexedPosts: 0, storage: { available: false }, scan: { lastCompletedScan: null } } as AppStatus;
    });
    vi.mocked(fetchFolders).mockResolvedValue([]);
    const likesInitSpy = vi.spyOn(likes, 'initialize').mockResolvedValue(undefined);
    const collectionsInitSpy = vi.spyOn(collections, 'initialize').mockResolvedValue(undefined);

    let galleryMounts = 0;
    let workTagsMounts = 0;
    const GalleryStub = defineComponent({
      setup() {
        onMounted(() => { galleryMounts += 1; });
        return {};
      },
      template: '<div data-test="gallery-stub" />'
    });
    const WorkTagsStub = defineComponent({
      setup() {
        onMounted(() => { workTagsMounts += 1; });
        return {};
      },
      template: '<div data-test="work-tags-stub" />'
    });

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/reels', name: 'reels', component: GalleryStub },
        { path: '/work-tags', name: 'work-tags', component: WorkTagsStub }
      ]
    });
    await router.push('/reels');

    mount(App, {
      global: {
        plugins: [router],
        stubs: { AppShell: { template: '<main><slot /></main>' }, AdminUnlockDialog: true }
      }
    });
    await flushPromises();
    expect(galleryMounts).toBe(1);
    expect(app.isLibraryUnavailable).toBe(true);

    // Clear initial boot calls, then simulate unlocking admin while storage is offline:
    // resetProtectedState() flips app.stats = null (isLibraryUnavailable: true -> false with stats === null)
    likesInitSpy.mockClear();
    collectionsInitSpy.mockClear();
    auth.$patch({
      enabled: true,
      accessMode: 'public',
      authenticated: true,
      role: 'admin',
      likesMode: 'shared',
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
    await flushPromises();

    // Must NOT spuriously remount /reels or fire duplicate likes/collections initialize(true) while stats === null!
    expect(galleryMounts).toBe(1);
    expect(likesInitSpy).toHaveBeenCalledTimes(1);
    expect(collectionsInitSpy).toHaveBeenCalledTimes(1);

    // Resolve stats back to offline -> still no remount
    resolveNextStats();
    await flushPromises();
    expect(galleryMounts).toBe(1);
    expect(app.isLibraryUnavailable).toBe(true);

    // P3-2: /work-tags admin workspace MUST be preserved across genuine offline -> online recovery
    await router.push('/work-tags');
    await flushPromises();
    expect(workTagsMounts).toBe(1);
    app.stats = stats(1, 2);
    await flushPromises();
    expect(workTagsMounts).toBe(1);
  });
});
