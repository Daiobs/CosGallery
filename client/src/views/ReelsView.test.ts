import { defineComponent, h } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

import type { AppStatus, ReelItem, FolderSummary } from '../types/api';
import { useAppStore } from '../stores/app';
import { useFoldersStore } from '../stores/folders';
import { useReelsStore } from '../stores/reels';
import ReelsView from './ReelsView.vue';

const deckControls = vi.hoisted(() => ({
  goToPrevious: vi.fn(),
  goToNext: vi.fn(),
  navigateByWheel: vi.fn()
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
          navigateByWheel: deckControls.navigateByWheel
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
    deckControls.goToPrevious.mockReset();
    deckControls.goToNext.mockReset();
    deckControls.navigateByWheel.mockReset();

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
});
