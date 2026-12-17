import { readFileSync } from 'node:fs';
import path from 'node:path';
import { defineComponent, h, reactive } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

import { useReelsOrientationPreference } from '../composables/useReelsOrientationPreference';
import type { AppStatus, ReelItem, FolderSummary } from '../types/api';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { useFoldersStore } from '../stores/folders';
import { useReelsStore } from '../stores/reels';
import ReelsView from './ReelsView.vue';

const routeMocks = vi.hoisted(() => ({
  route: { params: {} as Record<string, string>, query: {} as Record<string, string> },
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn()
}));

vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-router')>()),
  RouterLink: (await import('@vue/test-utils')).RouterLinkStub,
  useRoute: () => routeMocks.route,
  useRouter: () => ({ push: routeMocks.push, replace: routeMocks.replace, back: routeMocks.back })
}));

const deckControls = vi.hoisted(() => ({
  goToPrevious: vi.fn(),
  goToNext: vi.fn(),
  navigateByWheel: vi.fn(),
  scrollToReel: vi.fn()
}));

vi.mock('../components/ReelDeck.vue', async () => {
  const { defineComponent, h } = await import('vue');

  return {
    default: defineComponent({
      name: 'ReelDeck',
      props: {
        items: {
          type: Array,
          required: true
        },
        folders: {
          type: Array,
          required: true
        },
        activeReelId: {
          type: Number,
          default: null
        },
        loading: {
          type: Boolean,
          default: false
        }
      },
      emits: ['active-change', 'prefetch'],
      setup(props, { emit, expose, slots }) {
        expose({
          goToPrevious: deckControls.goToPrevious,
          goToNext: deckControls.goToNext,
          navigateByWheel: deckControls.navigateByWheel,
          scrollToReel: deckControls.scrollToReel
        });

        const activeItem = () =>
          (props.items.find((item) => item.id === props.activeReelId) as ReelItem | undefined) ?? (props.items[0] as ReelItem | undefined);

        return () =>
          h('div', { 'data-test': 'reel-deck' }, [
            slots['mobile-action-rail']?.({
              item: activeItem(),
              folder: null
            }),
            h(
              'button',
              {
                'data-test': 'emit-active-change',
                onClick: () => emit('active-change', (props.items[1] as ReelItem | undefined)?.id ?? null)
              },
              'emit active change'
            ),
            h(
              'button',
              {
                'data-test': 'emit-prefetch',
                onClick: () => emit('prefetch', 1)
              },
              'emit prefetch'
            )
          ]);
      }
    })
  };
});

vi.mock('../components/ReelActionRail.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'ReelActionRail',
      props: {
        item: {
          type: Object,
          required: true
        },
        infoOpen: {
          type: Boolean,
          default: false
        }
      },
      emits: ['toggle-info'],
      template:
        '<div data-test="action-rail" :data-open="infoOpen ? \'true\' : \'false\'">{{ item.id }}<button data-test="toggle-info" @click="$emit(\'toggle-info\')">toggle</button><slot name="info-panel" /></div>'
    })
  };
});

vi.mock('../components/ReelInfoSidebar.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'ReelInfoSidebar',
      props: {
        item: {
          type: Object,
          required: true
        },
        folder: {
          type: Object,
          default: null
        },
        open: {
          type: Boolean,
          default: false
        },
        anchor: {
          type: String,
          default: 'left'
        }
      },
      emits: ['close'],
      template:
        '<aside data-test="info-sidebar" :data-anchor="anchor">{{ item.id }}<button data-test="close-info" @click="$emit(\'close\')">close</button></aside>'
    })
  };
});

function createAppStatus(): AppStatus {
  return {
    folders: 2,
    indexedImages: 0,
    indexedVideos: 2,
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
      defaultReelsFeedMode: 'random'
    }
  };
}

function createReelItem(id: number, folderSlug: string, folderName: string): ReelItem {
  return {
    id,
    mediaId: id,
    postId: id + 1000,
    mediaPosition: 1,
    creatorId: null,
    mimeType: 'video/mp4',
    fileSize: 24 * 1024 * 1024,
    originalDownloadUrl: `/api/reels/media/${id}/original?v=fixed&download=1`,
    folderId: id,
    folderSlug,
    folderName,
    folderPath: folderSlug,
    folderBreadcrumb: null,
    filename: `reel-${id}.mp4`,
    width: 1080,
    height: 1920,
    mediaType: 'video',
    durationMs: 18_000,
    thumbnailUrl: `/thumbs/${id}.webp`,
    previewUrl: `/previews/${id}.mp4`,
    sortTimestamp: 1_777_000_000_000 + id,
    takenAt: 1_777_000_000_000 + id
  };
}

function createFolder(id: number, slug: string, name: string): FolderSummary {
  return {
    id,
    slug,
    name,
    description: `${name} description`,
    folderPath: slug,
    breadcrumb: null,
    imageCount: 0,
    videoCount: 1,
    latestImageMtimeMs: null,
    avatarImageId: null,
    avatarUrl: null
  };
}

describe('ReelsView', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useReelsOrientationPreference().setOrientation('all');
    setActivePinia(createPinia());
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1280
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 720
    });
    routeMocks.route = reactive({
      params: {} as Record<string, string>,
      query: {} as Record<string, string>
    });
    routeMocks.push.mockReset();
    routeMocks.replace.mockReset();
    routeMocks.back.mockReset();
    window.history.replaceState(null, '', '/reels');
    deckControls.goToPrevious.mockReset();
    deckControls.goToNext.mockReset();
    deckControls.navigateByWheel.mockReset();
    deckControls.scrollToReel.mockReset();

    const appStore = useAppStore();
    const foldersStore = useFoldersStore();
    const reelsStore = useReelsStore();

    appStore.$patch({
      stats: createAppStatus()
    });

    foldersStore.$patch({
      items: [createFolder(1, 'alpha', 'Alpha'), createFolder(2, 'beta', 'Beta')]
    });

    reelsStore.$patch({
      items: [createReelItem(101, 'alpha', 'Alpha'), createReelItem(202, 'beta', 'Beta')],
      initialized: true,
      loading: false,
      error: null,
      activeReelId: 101,
      hasMore: true
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loads a directly linked Reel as a standalone page without a Close button', async () => {
    routeMocks.route.params = { id: '202' };
    const reelsStore = useReelsStore();
    const openSpy = vi.spyOn(reelsStore, 'openReel').mockImplementation(async (id) => {
      reelsStore.setActiveReel(id);
      return true;
    });

    const wrapper = mount(ReelsView);
    await flushPromises();

    expect(openSpy).toHaveBeenCalledWith(202);
    expect(deckControls.scrollToReel).toHaveBeenCalledWith(202);
    expect(wrapper.get('.reels-view__action-rail--desktop').text()).toContain('202');
    expect(wrapper.find('.reels-view__close').exists()).toBe(false);
    expect(wrapper.classes()).not.toContain('reels-view--home-overlay');
    expect(routeMocks.push).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('shows the Close button only for a Home-backed Reel overlay and uses back or replace appropriately', async () => {
    routeMocks.route.params = { id: '101' };
    routeMocks.route.query = { from: 'home' };
    useAppStore().setReelModalBackground('/');
    window.history.replaceState({ reelSessionKey: 'home:session-a' }, '', '/reels/101?from=home');

    const wrapper = mount(ReelsView);
    await flushPromises();

    expect(wrapper.classes()).toContain('reels-view--home-overlay');
    const close = wrapper.get('.reels-view__close');
    expect(close.find('svg').exists()).toBe(true);
    await close.trigger('click');
    expect(routeMocks.replace).toHaveBeenCalledWith('/');
    expect(routeMocks.back).not.toHaveBeenCalled();

    // When history.state.back matches the Home background, Close pops the history entry.
    window.history.replaceState({ back: '/', reelSessionKey: 'home:session-a' }, '', '/reels/101?from=home');
    await close.trigger('click');
    expect(routeMocks.back).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('recovers from an invalid deep link without remounting the viewer', async () => {
    routeMocks.route.params = { id: 'invalid' };
    const reelsStore = useReelsStore();
    const wrapper = mount(ReelsView);
    await flushPromises();

    expect(reelsStore.error).toBe('Invalid reel ID.');
    expect(wrapper.find('.reels-view__message-card').exists()).toBe(true);

    routeMocks.route.params = { id: '202' };
    await flushPromises();
    expect(reelsStore.error).toBeNull();
    expect(reelsStore.activeReelId).toBe(202);
    expect(wrapper.find('.reels-view__message-card').exists()).toBe(false);
    expect(deckControls.scrollToReel).toHaveBeenCalledWith(202);
    wrapper.unmount();
  });

  it('ignores a failed older Reel URL after a successful newer navigation', async () => {
    routeMocks.route.params = { id: '101' };
    const reelsStore = useReelsStore();
    const wrapper = mount(ReelsView);
    await flushPromises();

    let rejectOlder: ((error: Error) => void) | undefined;
    vi.spyOn(reelsStore, 'openReel').mockImplementation((id) =>
      id === 999
        ? new Promise<boolean>((_resolve, reject) => {
            rejectOlder = reject;
          })
        : Promise.resolve(true)
    );

    routeMocks.route.params = { id: '999' };
    await flushPromises();
    routeMocks.route.params = { id: '202' };
    await flushPromises();
    rejectOlder?.(new Error('Old video failed'));
    await flushPromises();

    expect(reelsStore.error).toBeNull();
    expect(wrapper.find('.reels-view__message-card').exists()).toBe(false);
    expect(deckControls.scrollToReel).toHaveBeenCalledWith(202);
    wrapper.unmount();
  });

  it('restores scroll URL updates when returning to /reels during a pending deep link', async () => {
    routeMocks.route.params = { id: '101' };
    const reelsStore = useReelsStore();
    const wrapper = mount(ReelsView);
    await flushPromises();

    let resolvePending: ((applied: boolean) => void) | undefined;
    vi.spyOn(reelsStore, 'openReel').mockImplementation((id) =>
      id === 99
        ? new Promise<boolean>((resolve) => {
            resolvePending = resolve;
          })
        : Promise.resolve(true)
    );
    vi.spyOn(reelsStore, 'loadInitial').mockResolvedValue(undefined);

    routeMocks.route.params = { id: '99' };
    await flushPromises();
    routeMocks.route.params = {};
    await flushPromises();

    routeMocks.replace.mockClear();
    await wrapper.get('[data-test="emit-active-change"]').trigger('click');
    expect(reelsStore.activeReelId).toBe(202);
    expect(routeMocks.replace).toHaveBeenCalledWith({
      name: 'reels',
      params: { id: '202' },
      query: {}
    });

    resolvePending?.(false);
    await flushPromises();
    expect(reelsStore.activeReelId).toBe(202);
    wrapper.unmount();
  });

  it('canonicalizes /reels to /reels/:id, preserves reelSessionKey in Home overlay, and pauses session on unmount', async () => {
    const reelsStore = useReelsStore();
    vi.spyOn(reelsStore, 'loadInitial').mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(reelsStore, 'pauseSession');

    const wrapper = mount(ReelsView);
    await flushPromises();

    expect(routeMocks.replace).toHaveBeenCalledWith({
      name: 'reels',
      params: { id: '101' },
      query: {}
    });
    routeMocks.replace.mockClear();
    await wrapper.get('[data-test="emit-active-change"]').trigger('click');
    expect(routeMocks.replace).toHaveBeenCalledWith({
      name: 'reels',
      params: { id: '202' },
      query: {}
    });
    wrapper.unmount();
    expect(pauseSpy).toHaveBeenCalled();

    // Home overlay preserves reelSessionKey on replace.
    routeMocks.replace.mockClear();
    routeMocks.route.params = { id: '101' };
    routeMocks.route.query = { from: 'home' };
    useAppStore().setReelModalBackground('/');
    window.history.replaceState({ reelSessionKey: 'home:session-1' }, '', '/reels/101?from=home');
    reelsStore.$patch({
      sessionKey: 'standalone',
      items: [createReelItem(101, 'alpha', 'Alpha'), createReelItem(202, 'beta', 'Beta')],
      initialized: true,
      activeReelId: 101
    });
    vi.spyOn(reelsStore, 'openReel').mockResolvedValue(true);
    const overlay = mount(ReelsView);
    await flushPromises();
    expect(reelsStore.sessionKey).toBe('home:session-1');
    reelsStore.$patch({
      items: [createReelItem(101, 'alpha', 'Alpha'), createReelItem(202, 'beta', 'Beta')],
      initialized: true,
      activeReelId: 101
    });
    await flushPromises();
    await overlay.get('[data-test="emit-active-change"]').trigger('click');
    expect(routeMocks.replace).toHaveBeenCalledWith({
      name: 'reels',
      params: { id: '202' },
      query: { from: 'home' },
      state: { reelSessionKey: 'home:session-1' }
    });
    overlay.unmount();
  });

  it('uses desktop rail at 768px and mobile rail at 767px', async () => {
    const reelsStore = useReelsStore();
    vi.spyOn(reelsStore, 'loadInitial').mockResolvedValue(undefined);

    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 768 });
    const desktopWrapper = mount(ReelsView);
    await flushPromises();
    expect(desktopWrapper.find('.reels-view__action-rail--desktop').exists()).toBe(true);
    expect(desktopWrapper.find('.reels-view__action-rail--mobile').exists()).toBe(false);
    desktopWrapper.unmount();

    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 767 });
    const mobileWrapper = mount(ReelsView);
    await flushPromises();
    expect(mobileWrapper.find('.reels-view__action-rail--desktop').exists()).toBe(false);
    expect(mobileWrapper.find('.reels-view__action-rail--mobile').exists()).toBe(true);
    mobileWrapper.unmount();
  });

  it('offers an explicit fresh reload after an expired queue without restarting automatically',async()=>{
    const store=useReelsStore();store.error='短片队列已过期，请重新加载短片。';
    const load=vi.spyOn(store,'loadInitial').mockResolvedValue(undefined);const wrapper=mount(ReelsView);await flushPromises();
    expect(wrapper.text()).toContain('已过期');expect(wrapper.get('button').text()).toBe('Reload reels');expect(load).toHaveBeenCalledTimes(1);
    await wrapper.get('button').trigger('click');expect(load).toHaveBeenLastCalledWith(true);expect(load).toHaveBeenCalledTimes(2);
  });

  it('loads the route view and shows the right rail for the active reel', async () => {
    const reelsStore = useReelsStore();
    const loadInitialSpy = vi.spyOn(reelsStore, 'loadInitial').mockResolvedValue(undefined);

    const wrapper = mount(ReelsView);
    await flushPromises();

    expect(loadInitialSpy).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-test="reel-deck"]').exists()).toBe(true);
    expect(wrapper.get('.reels-view__action-rail--desktop').text()).toContain('101');
    expect(wrapper.get('.reels-view__action-rail--desktop').attributes('data-open')).toBe('false');
    expect(wrapper.find('.reels-view__action-rail--mobile').exists()).toBe(false);
    expect(wrapper.find('[data-test="info-shell"]').exists()).toBe(false);
  });

  it('updates the active reel and action rail when the deck emits an active change', async () => {
    const reelsStore = useReelsStore();
    vi.spyOn(reelsStore, 'loadInitial').mockResolvedValue(undefined);

    const wrapper = mount(ReelsView);
    await flushPromises();

    await wrapper.get('[data-test="emit-active-change"]').trigger('click');
    await flushPromises();

    expect(reelsStore.activeReelId).toBe(202);
    expect(wrapper.get('.reels-view__action-rail--desktop').text()).toContain('202');
  });

  it('toggles the info sidebar from the action rail and can close it again', async () => {
    const reelsStore = useReelsStore();
    vi.spyOn(reelsStore, 'loadInitial').mockResolvedValue(undefined);

    const wrapper = mount(ReelsView);
    await flushPromises();

    await wrapper.get('.reels-view__action-rail--desktop [data-test="toggle-info"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('.reels-view__action-rail--desktop').attributes('data-open')).toBe('true');
    expect(wrapper.find('[data-test="info-shell"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="info-sidebar"]').text()).toContain('101');
    expect(wrapper.get('[data-test="info-sidebar"]').attributes('data-anchor')).toBe('left');
    expect(wrapper.find('button[aria-label="Next reel"]').exists()).toBe(true);

    await wrapper.get('[data-test="close-info"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('.reels-view__action-rail--desktop').attributes('data-open')).toBe('false');
    expect(wrapper.find('[data-test="info-shell"]').exists()).toBe(false);
  });

  it('opens desktop reel details back over the reel in portrait-style desktop viewports', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 920
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 1280
    });

    const reelsStore = useReelsStore();
    vi.spyOn(reelsStore, 'loadInitial').mockResolvedValue(undefined);

    const wrapper = mount(ReelsView);
    await flushPromises();

    await wrapper.get('.reels-view__action-rail--desktop [data-test="toggle-info"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-test="info-sidebar"]').attributes('data-anchor')).toBe('right');
  });

  it('renders the action rail inside the active reel on mobile viewports', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 390
    });

    const reelsStore = useReelsStore();
    vi.spyOn(reelsStore, 'loadInitial').mockResolvedValue(undefined);

    const wrapper = mount(ReelsView);
    await flushPromises();

    expect(wrapper.find('.reels-view__action-rail--desktop').exists()).toBe(false);
    expect(wrapper.get('.reels-view__action-rail--mobile').text()).toContain('101');

    await wrapper.get('.reels-view__action-rail--mobile [data-test="toggle-info"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('.reels-view__action-rail--mobile').attributes('data-open')).toBe('true');
    expect(wrapper.find('[data-test="info-shell"]').exists()).toBe(true);
  });

  it('delegates deck prefetch and fixed navigation controls', async () => {
    const reelsStore = useReelsStore();
    vi.spyOn(reelsStore, 'loadInitial').mockResolvedValue(undefined);
    const prefetchSpy = vi.spyOn(reelsStore, 'prefetchIfNeeded').mockResolvedValue(undefined);

    const wrapper = mount(ReelsView);
    await flushPromises();

    expect(wrapper.get('button[aria-label="Previous reel"]').attributes('disabled')).toBeDefined();

    await wrapper.get('[data-test="emit-prefetch"]').trigger('click');
    await flushPromises();

    expect(prefetchSpy).toHaveBeenCalledWith(1);

    await wrapper.get('button[aria-label="Next reel"]').trigger('click');
    expect(deckControls.goToNext).toHaveBeenCalledTimes(1);

    reelsStore.setActiveReel(202);
    await flushPromises();

    await wrapper.get('button[aria-label="Previous reel"]').trigger('click');
    expect(deckControls.goToPrevious).toHaveBeenCalledTimes(1);
  });

  it('forwards mouse-wheel scrolling from outside the sidebar into the reel deck only', async () => {
    const reelsStore = useReelsStore();
    vi.spyOn(reelsStore, 'loadInitial').mockResolvedValue(undefined);

    const wrapper = mount(ReelsView, {
      attachTo: document.body
    });
    await flushPromises();

    document.body.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: 180,
        bubbles: true,
        cancelable: true
      })
    );

    expect(deckControls.navigateByWheel).toHaveBeenCalledWith(180);

    const sidebar = document.createElement('aside');
    sidebar.className = 'sidebar';
    document.body.appendChild(sidebar);

    sidebar.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: 220,
        bubbles: true,
        cancelable: true
      })
    );

    expect(deckControls.navigateByWheel).toHaveBeenCalledTimes(1);

    sidebar.remove();
    wrapper.unmount();
  });

  it('keeps the deck mounted during initial loading and does not capture wheel events inside collection bookmark popovers', async () => {
    const reelsStore = useReelsStore();
    reelsStore.$patch({ items: [], activeReelId: null, initialized: false, loading: true });
    let finishLoading!: () => void;
    vi.spyOn(reelsStore, 'loadInitial').mockImplementation(() => new Promise((resolve) => { finishLoading = resolve; }));

    const wrapper = mount(ReelsView, { attachTo: document.body });
    await flushPromises();

    // Deck stays mounted during initial loading (no text message card flash)
    expect(wrapper.find('[data-test="reel-deck"]').exists()).toBe(true);
    expect(wrapper.find('.reels-view__message-card').exists()).toBe(false);

    // Wheel inside collection bookmark popover does not scroll the Reels deck
    const popover = document.createElement('div');
    popover.className = 'collection-bookmark__popover';
    document.body.appendChild(popover);
    popover.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, bubbles: true, cancelable: true }));
    expect(deckControls.navigateByWheel).not.toHaveBeenCalled();

    reelsStore.$patch({ items: [createReelItem(101, 'alpha', 'Alpha')], activeReelId: 101, initialized: true, loading: false });
    finishLoading();
    await flushPromises();
    expect(wrapper.find('[data-test="reel-deck"]').exists()).toBe(true);

    popover.remove();
    wrapper.unmount();
  });

  it('renders desktop orientation switcher, hides it on mobile, switches stage to 16:9 landscape, and keeps Info Sidebar inside viewport', async () => {
    const reelsStore = useReelsStore();
    vi.spyOn(reelsStore, 'loadInitial').mockResolvedValue(undefined);
    const setOrientationSpy = vi.spyOn(reelsStore, 'setOrientation').mockImplementation(async (next) => {
      useReelsOrientationPreference().setOrientation(next);
      reelsStore.$patch({
        orientation: next,
        loadedOrientation: next,
        items: next === 'landscape'
          ? [{ ...createReelItem(301, 'alpha', 'Alpha'), width: 1920, height: 1080 }]
          : [createReelItem(101, 'alpha', 'Alpha')],
        activeReelId: next === 'landscape' ? 301 : 101,
        anchorReelId: null,
        initialized: true,
        error: null
      });
    });

    const wrapper = mount(ReelsView);
    await flushPromises();

    // Desktop shows the 3-way switcher; default stage is portrait (9:16).
    expect(wrapper.find('[data-test="reels-orientation-switcher"]').exists()).toBe(true);
    expect(wrapper.get('.reels-view__layout').attributes('data-stage-mode')).toBe('portrait');
    expect(wrapper.get('.reels-view__layout').classes()).not.toContain('reels-view__layout--landscape');

    // Switch to landscape: calls setOrientation, applies 16:9 stage class, canonicalizes URL, and flips Info Sidebar inward.
    await wrapper.get('[data-test="reels-orientation-landscape"]').trigger('click');
    await flushPromises();
    expect(setOrientationSpy).toHaveBeenCalledWith('landscape');
    expect(wrapper.get('.reels-view__layout').attributes('data-stage-mode')).toBe('landscape');
    expect(wrapper.get('.reels-view__layout').classes()).toContain('reels-view__layout--landscape');
    expect(routeMocks.replace).toHaveBeenCalledWith({
      name: 'reels',
      params: { id: '301' },
      query: {}
    });

    await wrapper.get('.reels-view__action-rail--desktop [data-test="toggle-info"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="info-sidebar"]').attributes('data-anchor')).toBe('right');
    wrapper.unmount();

    // Mobile (<768px) hides the desktop orientation switcher to keep full-screen mobile Reels untouched.
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    const mobileWrapper = mount(ReelsView);
    await flushPromises();
    expect(mobileWrapper.find('[data-test="reels-orientation-switcher"]').exists()).toBe(false);
    mobileWrapper.unmount();
  });

  it('adapts stage temporarily for a cross-orientation deep-link anchor without overwriting persisted preference and offers reset when filtered queue is empty', async () => {
    useReelsOrientationPreference().setOrientation('portrait');
    routeMocks.route.params = { id: '900' };
    const reelsStore = useReelsStore();
    reelsStore.$patch({
      orientation: 'portrait',
      loadedOrientation: 'portrait',
      items: [
        { ...createReelItem(900, 'alpha', 'Alpha'), width: 1920, height: 1080 },
        { ...createReelItem(102, 'beta', 'Beta'), width: 1080, height: 1920 }
      ],
      activeReelId: 900,
      anchorReelId: 900,
      initialized: true
    });
    vi.spyOn(reelsStore, 'openReel').mockResolvedValue(true);

    const wrapper = mount(ReelsView);
    await flushPromises();

    // Landscape anchor temporarily renders in 16:9 while persisted orientation stays portrait.
    expect(window.localStorage.getItem('foldergram-reels-orientation')).toBe('portrait');
    expect(wrapper.get('.reels-view__layout').attributes('data-stage-mode')).toBe('landscape');
    expect(wrapper.get('[data-test="reels-orientation-portrait"]').attributes('aria-pressed')).toBe('true');

    // Scrolling to the next portrait item clears anchor and returns cleanly to 9:16 stage.
    await wrapper.get('[data-test="emit-active-change"]').trigger('click');
    await flushPromises();
    expect(reelsStore.anchorReelId).toBeNull();
    expect(wrapper.get('.reels-view__layout').attributes('data-stage-mode')).toBe('portrait');

    // Empty filtered orientation keeps switcher visible and provides a 1-click Show all reels reset button.
    const setOrientationSpy = vi.spyOn(reelsStore, 'setOrientation').mockResolvedValue(undefined);
    reelsStore.$patch({
      orientation: 'landscape',
      loadedOrientation: 'landscape',
      items: [],
      activeReelId: null,
      initialized: true
    });
    await flushPromises();
    expect(wrapper.find('[data-test="reels-orientation-switcher"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="reels-reset-orientation"]').exists()).toBe(true);
    await wrapper.get('[data-test="reels-reset-orientation"]').trigger('click');
    expect(setOrientationSpy).toHaveBeenCalledWith('all');

    // Verify outer/inner stage CSS coordination across ReelsView, ReelStage, and ReelDeck.
    const reelsViewSource = readFileSync(path.resolve(process.cwd(), 'src/views/ReelsView.vue'), 'utf8');
    const reelStageSource = readFileSync(path.resolve(process.cwd(), 'src/components/ReelStage.vue'), 'utf8');
    const reelDeckSource = readFileSync(path.resolve(process.cwd(), 'src/components/ReelDeck.vue'), 'utf8');
    expect(reelsViewSource).toContain('--reels-desktop-stage-aspect: 16 / 9');
    expect(reelsViewSource).toContain('--reels-desktop-stage-ratio: 1.7777778');
    expect(reelStageSource).toContain('aspect-ratio: var(--reels-desktop-stage-aspect, 9 / 16)');
    expect(reelDeckSource).toContain('aspect-ratio: var(--reels-desktop-stage-aspect, 9 / 16)');
    wrapper.unmount();
  });

  it('stacks desktop nav controls and action rail in normal flex flow for 16:9 landscape stages without overlap', () => {
    const reelsViewSource = readFileSync(path.resolve(process.cwd(), 'src/views/ReelsView.vue'), 'utf8');

    const landscapeColumnRule = reelsViewSource.match(
      /\.reels-view__layout--landscape\s+\.reels-view__right-column\s*\{([^}]*)\}/
    );
    expect(landscapeColumnRule).not.toBeNull();
    const columnBlock = landscapeColumnRule![1];
    expect(columnBlock).toContain('justify-content: space-between');
    expect(columnBlock).toContain('min-height: var(--reels-desktop-stage-height)');
    expect(columnBlock).toContain('height: auto');
    expect(columnBlock).toContain('max-height: calc(100cqh - var(--reel-stage-block-gap))');
    expect(columnBlock).toContain('z-index: 8');
    expect(columnBlock).not.toMatch(/\boverflow(?:-y)?\s*:\s*(?:hidden|auto|scroll)/);

    const landscapeRailRule = reelsViewSource.match(
      /\.reels-view__layout--landscape\s+\.reels-view__action-rail--desktop\s*\{([^}]*)\}/
    );
    expect(landscapeRailRule).not.toBeNull();
    const railBlock = landscapeRailRule![1];
    expect(railBlock).toContain('position: relative');
    expect(railBlock).toContain('bottom: auto');
    expect(railBlock).toContain('left: auto');
    expect(railBlock).toContain('transform: none');

    // Keep portrait 9:16 desktop right column untouched.
    const defaultRailRule = reelsViewSource.match(
      /(?:^|\n)\.reels-view__action-rail--desktop\s*\{([^}]*)\}/
    );
    expect(defaultRailRule).not.toBeNull();
    expect(defaultRailRule![1]).toContain('position: absolute');
  });

  it('clears stale :id from URL when switching orientation returns empty or errors so refresh/retry does not resurrect the old reel (G10)', async () => {
    routeMocks.route.params = { id: '101' };
    const reelsStore = useReelsStore();
    const openReelSpy = vi.spyOn(reelsStore, 'openReel').mockResolvedValue(true);
    const loadInitialSpy = vi.spyOn(reelsStore, 'loadInitial').mockResolvedValue(undefined);
    routeMocks.replace.mockImplementation(async (location: { params?: Record<string, string> }) => {
      routeMocks.route.params = { ...(location.params ?? {}) };
    });

    const wrapper = mount(ReelsView);
    await flushPromises();
    openReelSpy.mockClear();
    routeMocks.replace.mockClear();

    // Case 1: switch to landscape returns 0 matching videos -> clears stale :id to /reels without triggering openReelsEntry loop
    vi.spyOn(reelsStore, 'setOrientation').mockImplementationOnce(async (next) => {
      useReelsOrientationPreference().setOrientation(next);
      reelsStore.$patch({
        orientation: next,
        loadedOrientation: next,
        items: [],
        activeReelId: null,
        anchorReelId: null,
        initialized: true,
        error: null
      });
    });

    await wrapper.get('[data-test="reels-orientation-landscape"]').trigger('click');
    await flushPromises();

    expect(routeMocks.replace).toHaveBeenCalledWith({
      name: 'reels',
      params: {},
      query: {}
    });
    expect(routeMocks.route.params).toEqual({});
    expect(loadInitialSpy).not.toHaveBeenCalled();
    expect(openReelSpy).not.toHaveBeenCalled();

    // Case 2: switch from /reels/101 to portrait fails -> clears stale :id; clicking Reload calls loadInitial(true) NOT openReel(101)
    routeMocks.route.params = { id: '101' };
    await flushPromises();
    openReelSpy.mockClear();
    loadInitialSpy.mockClear();
    routeMocks.replace.mockClear();

    vi.spyOn(reelsStore, 'setOrientation').mockImplementationOnce(async (next) => {
      useReelsOrientationPreference().setOrientation(next);
      reelsStore.$patch({
        orientation: next,
        loadedOrientation: null,
        items: [],
        activeReelId: null,
        anchorReelId: null,
        initialized: false,
        error: 'Network failed'
      });
    });

    await wrapper.get('[data-test="reels-orientation-portrait"]').trigger('click');
    await flushPromises();

    expect(routeMocks.replace).toHaveBeenCalledWith({
      name: 'reels',
      params: {},
      query: {}
    });
    expect(routeMocks.route.params).toEqual({});
    expect(wrapper.find('.reels-view__message-card').exists()).toBe(true);

    // Reload button reloads portrait orientation instead of resurrecting stale 101
    loadInitialSpy.mockImplementationOnce(async () => {
      reelsStore.$patch({
        orientation: 'portrait',
        loadedOrientation: 'portrait',
        items: [createReelItem(404, 'beta', 'Beta')],
        activeReelId: 404,
        initialized: true,
        error: null
      });
    });
    await wrapper.get('.reels-view__message-actions button').trigger('click');
    await flushPromises();

    expect(loadInitialSpy).toHaveBeenCalledWith(true);
    expect(openReelSpy).not.toHaveBeenCalled();
    expect(routeMocks.replace).toHaveBeenLastCalledWith({
      name: 'reels',
      params: { id: '404' },
      query: {}
    });
    wrapper.unmount();
  });

  it('resets and reloads ReelsView in place on same-route auth identity switches (§8.2)', async () => {
    routeMocks.route.params = { id: '202' };
    const authStore = useAuthStore();
    authStore.$patch({
      enabled: true,
      accessMode: 'public',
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

    const reelsStore = useReelsStore();
    const openReelSpy = vi.spyOn(reelsStore, 'openReel').mockImplementation(async (id) => {
      reelsStore.$patch({
        items: [createReelItem(id, 'beta', 'Beta')],
        activeReelId: id,
        initialized: true,
        error: null
      });
      return true;
    });
    const resetSpy = vi.spyOn(reelsStore, 'reset');

    const wrapper = mount(ReelsView);
    await flushPromises();
    expect(openReelSpy).toHaveBeenCalledTimes(1);

    // Guest -> Admin on same /reels/202 route resets stale guest queue and reloads cleanly
    openReelSpy.mockClear();
    resetSpy.mockClear();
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
    await flushPromises();
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(openReelSpy).toHaveBeenCalledWith(202);

    // Admin -> Private unauthenticated (accessGranted=false) clears queue and does not refetch
    openReelSpy.mockClear();
    resetSpy.mockClear();
    authStore.$patch({
      accessMode: 'off',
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
    await flushPromises();
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(openReelSpy).not.toHaveBeenCalled();
    expect(reelsStore.items).toEqual([]);
    wrapper.unmount();
  });

  it('replaces invalid /reels/:id route cleanly when clicking Reload on error card (P2-4)', async () => {
    routeMocks.route.params = { id: 'abc' };
    routeMocks.replace.mockImplementation(async (location: { params?: Record<string, string> }) => {
      routeMocks.route.params = { ...(location.params ?? {}) };
    });

    const reelsStore = useReelsStore();
    const wrapper = mount(ReelsView);
    await flushPromises();
    expect(reelsStore.error).toBe('Invalid reel ID.');

    // Case 1: Reload recovers with active reel 505 -> replaces invalid /reels/abc with /reels/505
    vi.spyOn(reelsStore, 'loadInitial').mockImplementationOnce(async () => {
      reelsStore.$patch({
        items: [createReelItem(505, 'alpha', 'Alpha')],
        activeReelId: 505,
        initialized: true,
        error: null
      });
    });
    await wrapper.get('.reels-view__message-actions button').trigger('click');
    await flushPromises();
    expect(routeMocks.replace).toHaveBeenCalledWith({
      name: 'reels',
      params: { id: '505' },
      query: {}
    });
    expect(routeMocks.route.params).toEqual({ id: '505' });

    // Case 2: Invalid /reels/xyz reloaded with empty queue -> clears invalid :id to /reels
    routeMocks.replace.mockClear();
    routeMocks.route.params = { id: 'xyz' };
    await flushPromises();
    expect(reelsStore.error).toBe('Invalid reel ID.');

    vi.spyOn(reelsStore, 'loadInitial').mockImplementationOnce(async () => {
      reelsStore.$patch({
        items: [],
        activeReelId: null,
        initialized: true,
        error: null
      });
    });
    await wrapper.get('.reels-view__message-actions button').trigger('click');
    await flushPromises();
    expect(routeMocks.replace).toHaveBeenCalledWith({
      name: 'reels',
      params: {},
      query: {}
    });
    expect(routeMocks.route.params).toEqual({});
    wrapper.unmount();
  });

  it('Post-PR71 P2-06: automatically recovers /reels and /reels/:id when isLibraryUnavailable transitions true -> false', async () => {
    const appStore = useAppStore();
    const reelsStore = useReelsStore();
    appStore.stats = {
      storage: { available: false },
      scan: { lastCompletedScan: null }
    } as never;

    // 1. /reels route mounted while library is unavailable -> does not load until storage returns online
    routeMocks.route.params = {};
    const loadInitialSpy = vi.spyOn(reelsStore, 'loadInitial').mockImplementation(async () => {
      reelsStore.$patch({
        items: [createReelItem(501, 'alpha', 'Alpha')],
        activeReelId: 501,
        initialized: true,
        error: null
      });
    });

    const wrapper = mount(ReelsView);
    await flushPromises();
    expect(loadInitialSpy).toHaveBeenCalledTimes(0);

    appStore.stats = {
      storage: { available: true },
      scan: { lastCompletedScan: null }
    } as never;
    await flushPromises();
    expect(loadInitialSpy).toHaveBeenCalledTimes(1);
    wrapper.unmount();

    // 2. /reels/:id route mounted while library is unavailable -> loads linked reel once online
    reelsStore.reset();
    const openReelSpy = vi.spyOn(reelsStore, 'openReel').mockImplementation(async (id: number) => {
      reelsStore.$patch({
        items: [createReelItem(id, 'beta', 'Beta')],
        activeReelId: id,
        initialized: true,
        error: null
      });
      return true;
    });
    appStore.stats = {
      storage: { available: false },
      scan: { lastCompletedScan: null }
    } as never;
    routeMocks.route.params = { id: '502' };

    const wrapper2 = mount(ReelsView);
    await flushPromises();
    expect(openReelSpy).toHaveBeenCalledTimes(0);

    appStore.stats = {
      storage: { available: true },
      scan: { lastCompletedScan: null }
    } as never;
    await flushPromises();
    expect(openReelSpy).toHaveBeenCalledTimes(1);
    expect(openReelSpy).toHaveBeenCalledWith(502);
    wrapper2.unmount();
  });

  it('Post-PR71 P1-2: ignores stats -> null transition (auth reset) while storage is unavailable instead of triggering a false online reload', async () => {
    const appStore = useAppStore();
    const reelsStore = useReelsStore();
    appStore.stats = {
      storage: { available: false },
      scan: { lastCompletedScan: null }
    } as never;
    routeMocks.route.params = {};
    const loadInitialSpy = vi.spyOn(reelsStore, 'loadInitial').mockResolvedValue(undefined);

    const wrapper = mount(ReelsView);
    await flushPromises();
    expect(loadInitialSpy).toHaveBeenCalledTimes(0);

    // Simulate resetProtectedState() setting stats = null while storage is still offline
    appStore.stats = null;
    await flushPromises();
    expect(loadInitialSpy).toHaveBeenCalledTimes(0);

    // Returning to offline stats still does not reload
    appStore.stats = {
      storage: { available: false },
      scan: { lastCompletedScan: null }
    } as never;
    await flushPromises();
    expect(loadInitialSpy).toHaveBeenCalledTimes(0);

    // Genuine recovery to available: true triggers exactly one reload
    appStore.stats = {
      storage: { available: true },
      scan: { lastCompletedScan: null }
    } as never;
    await flushPromises();
    expect(loadInitialSpy).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});
