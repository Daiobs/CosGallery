import { createWebHistory, createRouter } from 'vue-router';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from './App.vue';
import WorkGalleryView from './views/WorkGalleryView.vue';
import { mixedOrientationItems, workDetail } from '../test/work-gallery-fixtures';
import { fetchCanonicalCreator, fetchCanonicalCreatorWork, fetchFolder, fetchImage, fetchReel, fetchReels } from './api/gallery';
import { useAppStore } from './stores/app';
import { useAuthStore } from './stores/auth';
import { useCollectionsStore } from './stores/collections';
import { useFoldersStore } from './stores/folders';
import { useLikesStore } from './stores/likes';
import type { ReelItem } from './types/api';

vi.mock('./router', () => ({
  canAccessRoute: () => true,
  routeAllowsPublicShareAccess: () => false,
  routeLoadRecovery: { state: { value: null } }
}));
vi.mock('./components/MediaLoadNotice.vue', () => ({ default: { template: '<div />' } }));
vi.mock('./api/gallery', async () => ({
  ...(await vi.importActual('./api/gallery')),
  fetchCanonicalCreator: vi.fn(),
  fetchCanonicalCreatorWork: vi.fn(),
  fetchImage: vi.fn(),
  fetchFolder: vi.fn().mockResolvedValue({ canonicalCreatorId: null }),
  fetchReel: vi.fn(),
  fetchReels: vi.fn()
}));
vi.mock('./views/PostView.vue', async () => {
  const { defineComponent } = await import('vue');
  return {
    default: defineComponent({
      emits: ['close'],
      template: '<div><button data-work-close @click="$emit(\'close\')">Close</button></div>'
    })
  };
});
vi.mock('./components/ReelDeck.vue', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    default: defineComponent({
      name: 'ReelDeck',
      props: ['items', 'folders', 'activeReelId', 'loading'],
      emits: ['active-change', 'prefetch'],
      setup(_props, { expose }) {
        expose({
          goToPrevious: vi.fn(),
          goToNext: vi.fn(),
          navigateByWheel: vi.fn(),
          scrollToReel: vi.fn()
        });
        return () => h('div', { 'data-test': 'reel-deck-stub' });
      }
    })
  };
});

function createReelItem(id: number, creatorId: number | null = 166): ReelItem {
  return {
    id,
    mediaId: id,
    postId: 123,
    mediaPosition: 1,
    creatorId,
    mimeType: 'video/mp4',
    fileSize: 2048,
    originalDownloadUrl: `/api/reels/media/${id}/original?v=1&download=1`,
    folderId: 1,
    folderSlug: 'alpha',
    folderName: 'Alpha',
    folderPath: 'alpha',
    folderBreadcrumb: null,
    filename: `reel-${id}.mp4`,
    width: 1080,
    height: 1920,
    mediaType: 'video',
    durationMs: 12_000,
    thumbnailUrl: `/thumbs/${id}.webp`,
    previewUrl: `/api/reels/media/${id}/preview?v=1`,
    sortTimestamp: 1_777_000_000_000 + id,
    takenAt: 1_777_000_000_000 + id
  };
}

describe('App Home Reel overlay lifecycle, focus trap, and modal transitions', () => {
  enableAutoUnmount(afterEach);
  const histories: ReturnType<typeof createWebHistory>[] = [];

  let pinia = createPinia();

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    document.body.removeAttribute('style');
    pinia = createPinia();
    setActivePinia(pinia);
    useAuthStore().ready = true;
    vi.spyOn(useAppStore(), 'fetchStats').mockResolvedValue();
    vi.spyOn(useFoldersStore(), 'fetchFolders').mockResolvedValue();
    vi.spyOn(useLikesStore(), 'initialize').mockResolvedValue();
    vi.spyOn(useCollectionsStore(), 'initialize').mockResolvedValue();
    vi.mocked(fetchImage).mockReset().mockResolvedValue(workDetail());
    vi.mocked(fetchCanonicalCreatorWork).mockReset().mockResolvedValue(workDetail(mixedOrientationItems(20)));
    vi.mocked(fetchCanonicalCreator).mockReset().mockResolvedValue({
      creator: { id: 166, canonicalCreatorId: 166, identityType: 'creator', name: 'lunana' }
    } as Awaited<ReturnType<typeof fetchCanonicalCreator>>);
    vi.mocked(fetchFolder).mockResolvedValue({ canonicalCreatorId: null } as Awaited<ReturnType<typeof fetchFolder>>);
    vi.mocked(fetchReels).mockReset().mockResolvedValue({
      mode: 'random',
      items: [createReelItem(8), createReelItem(9)],
      page: 1,
      limit: 6,
      total: 2,
      hasMore: false,
      nextCursor: null
    });
    vi.mocked(fetchReel).mockReset().mockImplementation(async (id) => createReelItem(id));
  });

  afterEach(() => {
    histories.splice(0).forEach((history) => history.destroy());
    document.body.removeAttribute('style');
    vi.restoreAllMocks();
  });

  function createAppRouter() {
    const history = createWebHistory();
    histories.push(history);
    const HomeStub = {
      template: '<section data-home-root><button class="feed-card__video-shell" role="button" data-opener>Play</button></section>'
    };
    const FolderStub = { template: '<div data-folder>Folder</div>' };
    const ReelsStub = { template: '<div data-standalone-reels>Standalone Reels</div>' };
    const router = createRouter({
      history,
      routes: [
        { path: '/', name: 'home', component: HomeStub },
        { path: '/f/:slug', name: 'folder', component: FolderStub },
        { path: '/reels/:id?', name: 'reels', meta: { shell: 'reels' }, component: ReelsStub },
        { path: '/library/:creatorId', name: 'canonical-creator', component: FolderStub },
        { path: '/library/:creatorId/works/:postId', name: 'canonical-work-gallery', props: true, component: WorkGalleryView }
      ]
    });
    return router;
  }

  it('keeps Home mounted and inert behind the overlay, traps focus, and restores scroll & opener focus on Close', async () => {
    const router = createAppRouter();
    await router.replace('/');
    const wrapper = mount(App, {
      attachTo: document.body,
      global: {
        plugins: [pinia, router],
        stubs: {
          AppShell: { template: '<main><slot /></main>' },
          AdminUnlockDialog: true
        }
      }
    });
    await flushPromises();

    const homeRoot = wrapper.get('[data-home-root]').element;
    const opener = wrapper.get<HTMLButtonElement>('[data-opener]').element;
    const scrollToSpy = vi.spyOn(window, 'scrollTo');
    vi.spyOn(window, 'scrollY', 'get').mockReturnValue(720);

    opener.focus();
    expect(document.activeElement).toBe(opener);

    const appStore = useAppStore();
    appStore.setReelModalBackground('/');
    await router.push({
      name: 'reels',
      params: { id: '8' },
      query: { from: 'home' },
      state: { reelSessionKey: 'home:0123456789abcdef0123456789abcdef' }
    });
    await flushPromises();

    // Home stays mounted in DOM, background is inert, overlay dialog is visible, body scroll is locked.
    expect(wrapper.get('[data-home-root]').element).toBe(homeRoot);
    expect(wrapper.get('.app__background-route').attributes('inert')).toBeDefined();
    expect(wrapper.get('.app__background-route').attributes('aria-hidden')).toBe('true');
    const dialog = wrapper.get('.app__reel-modal-layer');
    expect(dialog.attributes('role')).toBe('dialog');
    expect(dialog.attributes('aria-modal')).toBe('true');
    expect(document.body.style.position).toBe('fixed');
    expect(document.body.style.top).toBe('-720px');

    const closeButton = dialog.get<HTMLButtonElement>('.reels-view__close').element;
    expect(document.activeElement).toBe(closeButton);

    // Focus trap wraps Tab / Shift+Tab within the dialog.
    const focusables = Array.from(dialog.element.querySelectorAll<HTMLElement>('a[href], button:not([disabled])'));
    for (const element of focusables) {
      vi.spyOn(element, 'getClientRects').mockReturnValue([{ width: 20, height: 20 } as DOMRect] as unknown as DOMRectList);
    }
    const lastFocusable = focusables.at(-1)!;
    await dialog.trigger('keydown', { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(lastFocusable);
    await dialog.trigger('keydown', { key: 'Tab' });
    expect(document.activeElement).toBe(closeButton);

    // Closing pops back to Home, restores scroll and opener focus, keeps Home DOM intact.
    await dialog.get('.reels-view__close').trigger('click');
    await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('home'));
    await flushPromises();
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));

    expect(wrapper.find('.app__reel-modal-layer').exists()).toBe(false);
    expect(wrapper.get('.app__background-route').attributes('inert')).toBeUndefined();
    expect(wrapper.get('[data-home-root]').element).toBe(homeRoot);
    expect(scrollToSpy).toHaveBeenCalledWith(0, 720);
    expect(document.body.style.position).not.toBe('fixed');
    expect(document.activeElement).toBe(opener);
    // reelModalBackgroundPath remains retained while on Home for browser Forward.
    expect(appStore.reelModalBackgroundPath).toBe('/');
  });

  it('drops Home scroll offset during modal-to-modal transition into canonical WorkGalleryView?media=...', async () => {
    const router = createAppRouter();
    await router.replace('/');
    const wrapper = mount(App, {
      attachTo: document.body,
      global: {
        plugins: [pinia, router],
        stubs: {
          AppShell: { template: '<main><slot /></main>' },
          AdminUnlockDialog: true
        }
      }
    });
    await flushPromises();

    const scrollToSpy = vi.spyOn(window, 'scrollTo');
    vi.spyOn(window, 'scrollY', 'get').mockReturnValue(850);

    const appStore = useAppStore();
    appStore.setReelModalBackground('/');
    await router.push({
      name: 'reels',
      params: { id: '8' },
      query: { from: 'home' },
      state: { reelSessionKey: 'home:fedcba9876543210fedcba9876543210' }
    });
    await flushPromises();
    expect(document.body.style.top).toBe('-850px');

    // Click "Open album at this video" -> transitions directly into canonical-work-gallery?media=8 (another modal).
    await router.push('/library/166/works/123?media=8');
    await flushPromises();

    expect(wrapper.find('.app__reel-modal-layer').exists()).toBe(false);
    expect(appStore.reelModalBackgroundPath).toBeNull();
    expect(document.body.style.position).toBe('fixed');
    expect(document.body.style.top).toBe('0px');

    // Closing the work gallery viewer must NOT restore Home's old 850px scroll offset.
    await wrapper.get('[data-work-close]').trigger('click');
    await flushPromises();

    expect(document.body.style.position).not.toBe('fixed');
    expect(scrollToSpy).not.toHaveBeenCalledWith(0, 850);
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
  });

  it('does not leak Home scroll offset when navigating from Home Reel overlay to a different non-modal route', async () => {
    const router = createAppRouter();
    await router.replace('/');
    const wrapper = mount(App, {
      attachTo: document.body,
      global: {
        plugins: [pinia, router],
        stubs: {
          AppShell: { template: '<main><slot /></main>' },
          AdminUnlockDialog: true
        }
      }
    });
    await flushPromises();

    const scrollToSpy = vi.spyOn(window, 'scrollTo');
    vi.spyOn(window, 'scrollY', 'get').mockReturnValue(910);

    const appStore = useAppStore();
    appStore.setReelModalBackground('/');
    await router.push({
      name: 'reels',
      params: { id: '8' },
      query: { from: 'home' },
      state: { reelSessionKey: 'home:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
    });
    await flushPromises();
    expect(wrapper.find('.app__reel-modal-layer').exists()).toBe(true);
    expect(document.body.style.position).toBe('fixed');
    expect(document.body.style.top).toBe('-910px');

    await router.push('/f/alpha');
    await flushPromises();
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));

    expect(wrapper.find('.app__reel-modal-layer').exists()).toBe(false);
    expect(document.body.style.position).not.toBe('fixed');
    expect(scrollToSpy).not.toHaveBeenCalledWith(0, 910);
    expect(appStore.reelModalBackgroundPath).toBeNull();
  });
});
