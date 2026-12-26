import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchFeed, fetchFeedSearch, fetchFolders } from '../api/gallery';
import { fetchWorkTags } from '../api/work-tags';
import { i18n } from '../locales';
import { useAuthStore } from '../stores/auth';
import { useWorkTagsStore } from '../stores/work-tags';
import type { FeedItem } from '../types/api';
import ExploreView from './ExploreView.vue';

vi.mock('../api/gallery', () => ({ fetchFeed: vi.fn(), fetchFeedSearch: vi.fn(), fetchFolders: vi.fn() }));
vi.mock('../api/work-tags', () => ({
  fetchWorkTags: vi.fn(),
  attachWorkTags: vi.fn(),
  detachWorkTag: vi.fn(),
  updateWorkTag: vi.fn(),
  createWorkTag: vi.fn(),
  deleteWorkTag: vi.fn()
}));

const routerState = vi.hoisted(() => ({
  route: {
    name: 'explore' as string | undefined,
    fullPath: '/explore',
    query: {} as Record<string, string>
  },
  replace: vi.fn(),
  push: vi.fn()
}));

vi.mock('vue-router', async () => {
  const { reactive, defineComponent } = await import('vue');
  routerState.route = reactive(routerState.route);
  const RouterLink = defineComponent({
    name: 'RouterLink',
    props: { to: [String, Object], custom: Boolean },
    setup(props, { slots }) {
      return () => slots.default?.({ href: '#', navigate: () => routerState.push(props.to) });
    }
  });
  return {
    RouterLink,
    useRoute: () => routerState.route,
    useRouter: () => ({ replace: routerState.replace, push: routerState.push })
  };
});

function makeFeedPage(ids: number[]) {
  return {
    items: ids.map(
      (id) =>
        ({
          id,
          folderId: 1,
          folderSlug: 'sample',
          folderName: 'Sample',
          folderPath: 'sample',
          folderBreadcrumb: null,
          filename: `${id}.jpg`,
          width: 100,
          height: 100,
          mediaType: 'image',
          durationMs: null,
          thumbnailUrl: `/thumb/${id}`,
          previewUrl: `/preview/${id}`,
          sortTimestamp: id,
          takenAt: null
        }) as FeedItem
    ),
    page: 1,
    limit: 30,
    total: ids.length,
    hasMore: false
  };
}

const mountExplore = (attachTo?: HTMLElement) =>
  mount(ExploreView, {
    attachTo,
    global: {
      stubs: {
        Avatar: true,
        ExploreGrid: {
          props: ['items'],
          template: '<div data-test="results">{{ items.map(item => item.id).join(",") }}</div>'
        },
        InfiniteLoader: { template: '<div data-test="infinite-loader" />' }
      }
    }
  });

describe('ExploreView dual-mode Work tag & structured discovery filters (Wave 1B PR-1)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    setActivePinia(createPinia());
    window.localStorage.clear();
    i18n.global.locale.value = 'en';
    routerState.route.query = {};
    routerState.replace.mockImplementation(async (value: { query: Record<string, string> }) => {
      routerState.route.query = value.query;
    });
    vi.mocked(fetchFeed).mockResolvedValue(makeFeedPage([10, 20]));
    vi.mocked(fetchFeedSearch).mockResolvedValue(makeFeedPage([301]));
    vi.mocked(fetchFolders).mockResolvedValue([]);
    vi.mocked(fetchWorkTags).mockResolvedValue({
      items: [
        {
          id: 1,
          namespace: 'ip',
          slug: 'ip:stellar',
          displayName: 'Stellar',
          normalizedName: 'stellar',
          impliedTagId: null,
          impliedTagSlug: null,
          impliedTagDisplayName: null,
          isPinned: true,
          pinnedOrder: 0,
          isBuiltin: false,
          workCount: 5,
          aliases: [],
          createdAt: '2026-12-15T00:00:00Z',
          updatedAt: '2026-12-15T00:00:00Z'
        }
      ],
      pinnedItems: [
        {
          id: 1,
          namespace: 'ip',
          slug: 'ip:stellar',
          displayName: 'Stellar',
          normalizedName: 'stellar',
          impliedTagId: null,
          impliedTagSlug: null,
          impliedTagDisplayName: null,
          isPinned: true,
          pinnedOrder: 0,
          isBuiltin: false,
          workCount: 5,
          aliases: [],
          createdAt: '2026-12-15T00:00:00Z',
          updatedAt: '2026-12-15T00:00:00Z'
        }
      ],
      countsByNamespace: { ip: 1, character: 0, costume: 0, theme: 0, general: 0 }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['default', 'sort-only'])('keeps the %s random feed unsorted until a filter is selected', async mode => {
    if (mode === 'sort-only') routerState.route.query = { sort: 'oldest' };
    const wrapper = mountExplore();
    try {
      await wrapper.get('[data-test="explore-filters-toggle"]').trigger('click');
      await flushPromises();
      expect(fetchFeed).toHaveBeenCalledWith(1, 30, 'random', expect.any(Number));
      expect(fetchFeedSearch).not.toHaveBeenCalled();
      expect(routerState.replace).not.toHaveBeenCalled();
      expect.soft(wrapper.find('[data-test^="explore-filter-sort-"]').exists()).toBe(false);
      await wrapper.get('[data-test="explore-pinned-tag"]').trigger('click');
      await vi.advanceTimersByTimeAsync(180);
      expect(fetchFeedSearch).toHaveBeenCalledWith('', 1, 30, { tags: ['ip:stellar'] });
      expect(routerState.route.query).toEqual({ tags: 'ip:stellar' });
    } finally {
      wrapper.unmount();
    }
  });

  it('applies explicit order only to filtered results and drops it when the last filter is toggled off', async () => {
    routerState.route.query = { rating: 'R18', sort: 'oldest' };
    const wrapper = mountExplore();
    try {
      await wrapper.get('[data-test="explore-filters-toggle"]').trigger('click');
      await vi.advanceTimersByTimeAsync(180);
      expect(fetchFeedSearch).toHaveBeenLastCalledWith('', 1, 30, { rating: 'R18', sort: 'oldest' });
      const oldest = wrapper.get('[data-test="explore-filter-sort-oldest"]');
      expect(oldest.classes()).toContain('explore-filters__pill--active');

      await wrapper.get('[data-test="explore-filter-sort-media_count_desc"]').trigger('click');
      await vi.advanceTimersByTimeAsync(180);
      expect(fetchFeedSearch).toHaveBeenLastCalledWith('', 1, 30, { rating: 'R18', sort: 'media_count_desc' });
      expect(routerState.route.query).toEqual({ rating: 'R18', sort: 'media_count_desc' });
      await oldest.trigger('click');
      await vi.advanceTimersByTimeAsync(180);
      expect(fetchFeedSearch).toHaveBeenLastCalledWith('', 1, 30, { rating: 'R18', sort: 'oldest' });
      await wrapper.get('[data-test="explore-filter-rating-R18"]').trigger('click');
      await flushPromises();
      expect.soft(routerState.route.query).toEqual({});
      expect.soft(wrapper.find('[data-test^="explore-filter-sort-"]').exists()).toBe(false);
      expect(fetchFeed).toHaveBeenCalledTimes(1);

      await wrapper.get('[data-test="explore-filter-has-video"]').trigger('click');
      await vi.advanceTimersByTimeAsync(180);
      expect(fetchFeedSearch).toHaveBeenLastCalledWith('', 1, 30, { hasVideo: true });
      expect(routerState.route.query).toEqual({ hasVideo: '1' });
    } finally {
      wrapper.unmount();
    }
  });

  it('preserves text relevance and ignores conflicting sort parameters without rewriting the initial URL', async () => {
    routerState.route.query = { q: 'sample', rating: 'R18', sort: 'oldest' };
    const wrapper = mountExplore();
    try {
      await wrapper.get('[data-test="explore-filters-toggle"]').trigger('click');
      await vi.advanceTimersByTimeAsync(180);
      expect(wrapper.find('[data-test^="explore-filter-sort-"]').exists()).toBe(false);
      expect(fetchFeedSearch).toHaveBeenCalledWith('sample', 1, 30, { rating: 'R18' });
      expect(routerState.replace).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it('supports pure tag/facet filtering with empty q, hides folders tab, refreshes on tag generation change, and hides preference for non-admin', async () => {
    const authStore = useAuthStore();
    authStore.$patch({
      enabled: true,
      authenticated: false,
      role: 'anonymous',
      accessMode: 'public',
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

    routerState.route.query = { tags: 'ip:stellar', rating: 'R18', hasVideo: '1' };
    const wrapper = mountExplore();
    await vi.advanceTimersByTimeAsync(180);
    await flushPromises();

    // Pure structured filter works without q, and folders tab is hidden while filters are active
    expect(fetchFeedSearch).toHaveBeenCalledWith('', 1, 30, {
      tags: ['ip:stellar'],
      rating: 'R18',
      hasVideo: true
    });
    expect(wrapper.get('[data-test="results"]').text()).toBe('301');
    expect(wrapper.find('[role="tablist"]').exists()).toBe(false);

    // Non-admin does NOT see preference filter group
    await wrapper.get('[data-test="explore-filters-toggle"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="explore-filter-preference-group"]').exists()).toBe(false);

    // Mutating workTagsStore.generation invalidates & reloads active filtered results
    vi.mocked(fetchFeedSearch).mockResolvedValueOnce(makeFeedPage([301, 302]));
    useWorkTagsStore().generation += 1;
    await flushPromises();
    expect(wrapper.get('[data-test="results"]').text()).toBe('301,302');

    // Clearing filters returns cleanly to Explore feed
    await wrapper.get('[data-test="explore-filters-clear"]').trigger('click');
    await vi.advanceTimersByTimeAsync(180);
    await flushPromises();
    expect(wrapper.get('[data-test="results"]').text()).toBe('20,10');
    wrapper.unmount();
  });

  it('triggers 1-click pinned tag filtering and exposes preference filter for admins', async () => {
    const authStore = useAuthStore();
    authStore.$patch({
      enabled: false,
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

    const wrapper = mountExplore();
    await flushPromises();

    // 1-click pinned tag toggles pure tag filter
    await wrapper.get('[data-test="explore-pinned-tag"]').trigger('click');
    await vi.advanceTimersByTimeAsync(180);
    await flushPromises();
    expect(fetchFeedSearch).toHaveBeenCalledWith('', 1, 30, { tags: ['ip:stellar'] });

    // Admin sees preference group in filter panel
    await wrapper.get('[data-test="explore-filters-toggle"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="explore-filter-preference-group"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('keeps recent searches closed when removing the last filter until the input is activated again', async () => {
    const auth = useAuthStore();
    auth.applyStatus(auth.$state);
    localStorage.setItem('foldergram-recent-search-queries', '["saved"]');
    routerState.route.query = { hasVideo: '1' };
    const wrapper = mountExplore(document.body);
    try {
      await vi.advanceTimersByTimeAsync(180);
      const input = wrapper.get<HTMLInputElement>('input[role="combobox"]');
      input.element.focus();
      const down = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
      input.element.dispatchEvent(down);
      expect.soft(down.defaultPrevented).toBe(false);
      const toggle = wrapper.get<HTMLButtonElement>('[data-test="explore-filters-toggle"]');
      await toggle.trigger('pointerdown');
      toggle.element.focus();
      await toggle.trigger('click');
      const video = wrapper.get<HTMLButtonElement>('[data-test="explore-filter-has-video"]');
      await video.trigger('pointerdown');
      video.element.focus();
      await video.trigger('click');
      await flushPromises();
      expect(routerState.route.query).toEqual({});
      expect(document.activeElement).toBe(video.element);
      expect(wrapper.find('[data-test="recent-searches-popover"]').exists()).toBe(false);
      expect(input.attributes('aria-expanded')).toBe('false');
      input.element.focus();
      await input.trigger('click');
      expect(wrapper.get('[data-test="recent-search-option"]').text()).toContain('saved');
      expect(input.attributes('aria-activedescendant')).toBeUndefined();
    } finally {
      wrapper.unmount();
    }
  });

  it('isolates Escape inside the filter panel tag search input without clearing active Explore filters (P2-3)', async () => {
    routerState.route.query = { tags: 'ip:stellar', rating: 'R18' };
    const wrapper = mount(ExploreView, {
      attachTo: document.body,
      global: {
        stubs: {
          Avatar: true,
          ExploreGrid: {
            props: ['items'],
            template: '<div data-test="results">{{ items.map(item => item.id).join(",") }}</div>'
          },
          InfiniteLoader: { template: '<div data-test="infinite-loader" />' }
        }
      }
    });
    try {
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();

      // Open filter panel and type into the tag search input
      await wrapper.get('[data-test="explore-filters-toggle"]').trigger('click');
      await flushPromises();
      const tagSearchInput = wrapper.get('[data-test="explore-filter-tag-search"]');
      await tagSearchInput.setValue('stel');
      expect((tagSearchInput.element as HTMLInputElement).value).toBe('stel');

      // Pressing Escape on the filter tag search input clears only the input and keeps active filters intact
      await tagSearchInput.trigger('keydown', { key: 'Escape' });
      await flushPromises();
      expect((tagSearchInput.element as HTMLInputElement).value).toBe('');
      expect(routerState.route.query).toEqual({ tags: 'ip:stellar', rating: 'R18' });

      // Even a window-level Escape while focus is on the filter tag search input MUST NOT wipe active filters
      (tagSearchInput.element as HTMLInputElement).focus();
      expect(document.activeElement).toBe(tagSearchInput.element);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flushPromises();
      expect(routerState.route.query).toEqual({ tags: 'ip:stellar', rating: 'R18' });
    } finally {
      wrapper.unmount();
    }
  });
});
