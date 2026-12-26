import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchFeed, fetchFeedSearch, fetchFolders, updateImageCaption } from '../api/gallery';
import { useImageCaptionEditor } from '../composables/useImageCaptionEditor';
import { i18n } from '../locales';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { useCreatorReadingStore } from '../stores/creator-reading';
import { useExploreStore } from '../stores/explore';
import { useWorkTagsStore } from '../stores/work-tags';
import type { AppStatus, FeedItem, FolderSummary } from '../types/api';
import ExploreView from './ExploreView.vue';

vi.mock('../api/gallery', () => ({
  fetchFeed: vi.fn(),
  fetchFeedSearch: vi.fn(),
  fetchFolders: vi.fn(),
  updateImageCaption: vi.fn()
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
      const navigate = () => {
        routerState.push(props.to);
      };
      return () =>
        props.custom
          ? slots.default?.({ href: '#', navigate })
          : slots.default?.();
    }
  });
  return {
    RouterLink,
    useRoute: () => routerState.route,
    useRouter: () => ({ replace: routerState.replace, push: routerState.push })
  };
});
function page(ids: number[], hasMore = false) {
  return { items: ids.map(id => ({ id, folderId: 1, folderSlug: 'sample', folderName: 'Sample', folderPath: 'sample', folderBreadcrumb: null, filename: `${id}.jpg`, width: 100, height: 100, mediaType: 'image', durationMs: null, thumbnailUrl: `/thumb/${id}`, previewUrl: `/preview/${id}`, sortTimestamp: id, takenAt: null } as FeedItem)), page: 1, limit: 30, total: 60, hasMore };
}
const mountView = () => mount(ExploreView, { global: { stubs: {
  Avatar: true,
  ExploreGrid: { props: ['items'], template: '<div data-test="results">{{ items.map(item => item.id).join(",") }}</div>' },
  InfiniteLoader: { template: '<div data-test="infinite-loader" />' }
} } });

describe('explore error recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers(); vi.resetAllMocks(); setActivePinia(createPinia()); window.localStorage.clear();
    i18n.global.locale.value = 'en'; routerState.route.query = {};
    routerState.replace.mockImplementation(async value => { routerState.route.query = value.query; });
    vi.mocked(fetchFeed).mockResolvedValue(page([]));
    vi.mocked(fetchFeedSearch).mockResolvedValue(page([]));
    vi.mocked(fetchFolders).mockResolvedValue([]);
  });
  afterEach(() => { vi.useRealTimers(); });

  it('names the input separately from Clear search and retries a failed first search', async () => {
    routerState.route.query = { q: 'sample' };
    vi.mocked(fetchFeedSearch).mockRejectedValueOnce(new Error('Search unavailable')).mockResolvedValueOnce(page([1]));
    const wrapper = mountView();
    await vi.advanceTimersByTimeAsync(180); await flushPromises();
    expect(wrapper.get('input[type=search]').attributes('aria-label')).toBe(i18n.global.t('explore.searchLabel'));
    expect(wrapper.get('button[aria-label="Clear search"]').exists()).toBe(true);
    expect(wrapper.get('[role=alert]').text()).toContain('Search unavailable');
    await wrapper.get('[data-test=retry-search]').trigger('click'); await flushPromises();
    expect(fetchFeedSearch).toHaveBeenLastCalledWith('sample', 1, 30);
    expect(wrapper.get('[data-test=results]').text()).toBe('1');
    expect(wrapper.find('[role=alert]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('keeps earlier search results visible after a later page fails and retries that page', async () => {
    routerState.route.query = { q: 'sample' };
    vi.mocked(fetchFeedSearch).mockResolvedValueOnce(page([1], true)).mockRejectedValueOnce(new Error('Page unavailable')).mockResolvedValueOnce(page([2]));
    const wrapper = mountView(); await vi.advanceTimersByTimeAsync(180); await flushPromises();
    await useExploreStore().loadMoreSearch(); await flushPromises();
    expect(wrapper.get('[data-test=results]').text()).toBe('1');
    expect(wrapper.find('[data-test=infinite-loader]').exists()).toBe(false);
    await wrapper.get('[data-test=retry-search]').trigger('click'); await flushPromises();
    expect(fetchFeedSearch).toHaveBeenLastCalledWith('sample', 2, 30);
    expect(wrapper.get('[data-test=results]').text()).toBe('1,2');
    wrapper.unmount();
  });

  it('offers a retry for directory lookup failure instead of showing no matches', async () => {
    routerState.route.query = { q: 'sample', tab: 'folders' };
    vi.mocked(fetchFolders).mockRejectedValueOnce(new Error('Directory unavailable')).mockResolvedValueOnce([]);
    const wrapper = mountView(); await flushPromises();
    expect(wrapper.get('[role=alert]').text()).toContain('Directory unavailable');
    expect(wrapper.text()).not.toContain(i18n.global.t('explore.noFoldersFound'));
    await wrapper.get('[data-test=retry-directories]').trigger('click'); await flushPromises();
    expect(fetchFolders).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain(i18n.global.t('explore.noFoldersFound'));
    wrapper.unmount();
  });

  it('retries the random discovery feed without requiring a page reload', async () => {
    vi.mocked(fetchFeed).mockRejectedValueOnce(new Error('Feed unavailable')).mockResolvedValueOnce(page([1]));
    const wrapper = mountView(); await flushPromises();
    const seed = useExploreStore().randomSeed;
    await wrapper.get('[data-test=retry-explore]').trigger('click'); await flushPromises();
    expect(fetchFeed).toHaveBeenLastCalledWith(1, 30, 'random', seed);
    expect(wrapper.get('[data-test=results]').text()).toBe('1');
    wrapper.unmount();
  });
});

describe('explore back-navigation search state preservation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    setActivePinia(createPinia());
    window.localStorage.clear();
    i18n.global.locale.value = 'en';
    routerState.route.query = {};
    routerState.replace.mockImplementation(async value => { routerState.route.query = value.query; });
    vi.mocked(fetchFeed).mockResolvedValue(page([]));
    vi.mocked(fetchFeedSearch).mockResolvedValue(page([]));
    vi.mocked(fetchFolders).mockResolvedValue([]);
  });
  afterEach(() => { vi.useRealTimers(); });

  it.each(['media', 'folders', 'filter'])('loads the random feed only when leaving a direct %s search', async mode => {
    routerState.route.query = mode === 'filter' ? { rating: 'R18' } : { q: 'sample', tab: mode };
    vi.mocked(fetchFeed).mockResolvedValue(page([89]));
    const wrapper = mountView();
    try {
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();
      expect(fetchFolders).toHaveBeenCalledTimes(1);
      expect(fetchFeedSearch).toHaveBeenCalledTimes(mode === 'folders' ? 0 : 1);
      expect(fetchFeed).not.toHaveBeenCalled();
      if (mode === 'media') await wrapper.get('button[aria-label="Clear search"]').trigger('click');
      else await wrapper.get(`button[aria-label="${i18n.global.t('explore.back')}"]`).trigger('click');
      await flushPromises();
      const seed = useExploreStore().randomSeed;
      expect(fetchFeed).toHaveBeenCalledWith(1, 30, 'random', seed);
      expect(wrapper.get('[data-test=results]').text()).toBe('89');
      await wrapper.get('input[type=search]').setValue('brief');
      await wrapper.get('button[aria-label="Clear search"]').trigger('click');
      await vi.advanceTimersByTimeAsync(180);
      expect(fetchFeedSearch).toHaveBeenCalledTimes(mode === 'folders' ? 0 : 1);
      expect(fetchFeed).toHaveBeenCalledTimes(1);
      expect(useExploreStore().randomSeed).toBe(seed);
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps the active filter when clearing text and never loads the random feed behind it', async () => {
    routerState.route.query = { q: 'sample', rating: 'R18' };
    vi.mocked(fetchFeedSearch).mockResolvedValueOnce(page([1])).mockResolvedValueOnce(page([1, 2]));
    const wrapper = mountView();
    try {
      await vi.advanceTimersByTimeAsync(180);
      await wrapper.get('button[aria-label="Clear search"]').trigger('click');
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();
      expect(routerState.route.query).toEqual({ rating: 'R18' });
      expect(fetchFeedSearch).toHaveBeenLastCalledWith('', 1, 30, { rating: 'R18' });
      expect(wrapper.get('[data-test=results]').text()).toBe('1,2');
      expect(fetchFeed).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it.each([179, 180])('keeps the filter-only search when clearing whitespace at %d ms', async elapsed => {
    routerState.route.query = { rating: 'R18' };
    vi.mocked(fetchFeedSearch).mockResolvedValue(page([12], true));
    const wrapper = mountView();
    try {
      await vi.advanceTimersByTimeAsync(elapsed);
      await flushPromises();
      expect(fetchFeedSearch).toHaveBeenCalledTimes(elapsed === 179 ? 0 : 1);
      const input = wrapper.get('input[type=search]');
      await input.setValue('  ');
      await wrapper.get('button[aria-label="Clear search"]').trigger('click');
      expect((input.element as HTMLInputElement).value).toBe('');
      await vi.advanceTimersByTimeAsync(180 - elapsed);
      await flushPromises();
      expect(fetchFeedSearch).toHaveBeenCalledWith('', 1, 30, { rating: 'R18' });
      expect(wrapper.get('[data-test=results]').text()).toBe('12');
      expect(useExploreStore().searchPage).toBe(2);
      await vi.advanceTimersByTimeAsync(180);
      expect(fetchFeedSearch).toHaveBeenCalledTimes(1);
      expect(fetchFeed).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it('submits only the pending media query on explicit Enter, keeping composition and filters intact', async () => {
    routerState.route.query = { rating: 'R15' };
    const wrapper = mountView();
    try {
      const input = wrapper.get('input[type=search]');
      await input.setValue('ab');
      await vi.advanceTimersByTimeAsync(100);
      await input.setValue('abc');
      input.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
      expect(fetchFeedSearch).not.toHaveBeenCalled();
      await input.trigger('keydown', { key: 'Enter' });
      expect(fetchFeedSearch).toHaveBeenCalledWith('abc', 1, 30, { rating: 'R15' });
      await input.trigger('keydown', { key: 'Enter' });
      await vi.advanceTimersByTimeAsync(180);
      expect(fetchFeedSearch).toHaveBeenCalledTimes(1);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['query', 'filter'])('hides stale links and ignores queued pagination while a %s change is debounced', async mode => {
    routerState.route.query = { q: 'sample' };
    vi.mocked(fetchFeedSearch).mockResolvedValueOnce(page([1], true)).mockResolvedValue(page([2]));
    const wrapper = mount(ExploreView, { global: { stubs: {
      Avatar: true, ResilientImage: true,
      InfiniteLoader: { name: 'LoaderProbe', template: '<div />' }
    } } });
    try {
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();
      expect(wrapper.get('a.explore-grid__item').text()).toContain('1.jpg');
      const queuedLoadMore = wrapper.getComponent({ name: 'LoaderProbe' }).vm.$attrs.onLoadMore as () => Promise<void>;
      if (mode === 'query') await wrapper.get('input[type=search]').setValue('new search');
      else routerState.route.query = { q: 'sample', rating: 'R18' };
      await vi.advanceTimersByTimeAsync(179);
      const staleLink = wrapper.find('a.explore-grid__item');
      if (staleLink.exists()) await staleLink.trigger('click', { button: 0 });
      await queuedLoadMore();
      expect.soft(routerState.push).not.toHaveBeenCalled();
      expect.soft(fetchFeedSearch).toHaveBeenCalledTimes(1);
      expect(wrapper.find('a.explore-grid__item').exists()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await flushPromises();
      expect(fetchFeedSearch).toHaveBeenCalledTimes(2);
      if (mode === 'query') expect(fetchFeedSearch).toHaveBeenLastCalledWith('new search', 1, 30);
      else expect(fetchFeedSearch).toHaveBeenLastCalledWith('sample', 1, 30, { rating: 'R18' });
      expect(wrapper.get('a.explore-grid__item').text()).toContain('2.jpg');
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['same', 'auth', 'caption'])('reuses a pending first search only for the same generation on return (%s)', async change => {
    routerState.route.query = { q: 'sample' };
    let finish!: (value: ReturnType<typeof page>) => void;
    vi.mocked(fetchFeedSearch)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(page([2]));
    const first = mountView();
    await vi.advanceTimersByTimeAsync(180);
    first.unmount();
    if (change === 'caption') useExploreStore().updateImageCaption(1, 'edited');
    if (change === 'auth') {
      const auth = useAuthStore();
      auth.applyStatus({
        ...auth.$state, enabled: true, authenticated: false, accessMode: 'public',
        role: 'anonymous', capabilities: { ...auth.capabilities, canAccessSettings: false }
      });
    }
    const returned = mountView();
    try {
      await vi.advanceTimersByTimeAsync(180);
      finish(page([1]));
      await flushPromises();
      expect(fetchFeedSearch).toHaveBeenCalledTimes(change === 'same' ? 1 : 2);
      expect(returned.get('[data-test=results]').text()).toBe(change === 'same' ? '1' : '2');
    } finally {
      returned.unmount();
    }
  });

  it('preserves loaded search pages when remounting with the same query and generation', async () => {
    routerState.route.query = { q: 'sample' };
    vi.mocked(fetchFeedSearch)
      .mockResolvedValueOnce(page([1], true))
      .mockResolvedValueOnce(page([2], true))
      .mockResolvedValueOnce(page([99], false));

    const firstMount = mountView();
    await vi.advanceTimersByTimeAsync(180);
    await flushPromises();
    await useExploreStore().loadMoreSearch();
    await flushPromises();

    expect(fetchFeedSearch).toHaveBeenCalledTimes(2);
    expect(firstMount.get('[data-test=results]').text()).toBe('1,2');
    expect(useExploreStore().searchPage).toBe(3);

    firstMount.unmount();

    // Return to Explore with the exact same query and unchanged data generation.
    const secondMount = mountView();
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();

    expect(fetchFeedSearch).toHaveBeenCalledTimes(2);
    expect(secondMount.get('[data-test=results]').text()).toBe('1,2');
    expect(useExploreStore().searchPage).toBe(3);
    const input = secondMount.get('input[type=search]');
    await input.setValue('brief');
    await vi.advanceTimersByTimeAsync(179);
    expect(secondMount.find('[data-test=results]').exists()).toBe(false);
    await input.setValue('sample');
    expect(secondMount.get('[data-test=results]').text()).toBe('1,2');
    await vi.advanceTimersByTimeAsync(180);
    expect(fetchFeedSearch).toHaveBeenCalledTimes(2);
    expect(useExploreStore().searchPage).toBe(3);
    secondMount.unmount();
  });

  it('reloads fresh when returning with a changed query, changed library generation, changed scan id, or previous search error', async () => {
    routerState.route.query = { q: 'sample' };
    vi.mocked(fetchFeedSearch)
      .mockResolvedValueOnce(page([1], true))
      .mockResolvedValueOnce(page([2], false))
      .mockResolvedValueOnce(page([3], false))
      .mockResolvedValueOnce(page([4], false))
      .mockRejectedValueOnce(new Error('Temporary outage'))
      .mockResolvedValueOnce(page([5], false));

    const appStore = useAppStore();
    appStore.$patch({
      stats: {
        storage: { available: true, reason: null },
        scan: { lastCompletedScan: { id: 10 } }
      } as unknown as AppStatus
    });

    const first = mountView();
    await vi.advanceTimersByTimeAsync(180);
    await flushPromises();
    expect(first.get('[data-test=results]').text()).toBe('1');
    first.unmount();

    // 1. Library invalidation (e.g. removal/edit) must force reload.
    useCreatorReadingStore().invalidate();
    const afterInvalidation = mountView();
    await vi.advanceTimersByTimeAsync(180);
    await flushPromises();
    expect(fetchFeedSearch).toHaveBeenCalledTimes(2);
    expect(afterInvalidation.get('[data-test=results]').text()).toBe('2');
    afterInvalidation.unmount();

    // 2. New completed scan id must force reload.
    appStore.$patch({
      stats: {
        storage: { available: true, reason: null },
        scan: { lastCompletedScan: { id: 11 } }
      } as unknown as AppStatus
    });
    const afterScan = mountView();
    await vi.advanceTimersByTimeAsync(180);
    await flushPromises();
    expect(fetchFeedSearch).toHaveBeenCalledTimes(3);
    expect(afterScan.get('[data-test=results]').text()).toBe('3');
    afterScan.unmount();

    // 3. New query must force reload.
    routerState.route.query = { q: 'other' };
    const afterQueryChange = mountView();
    await vi.advanceTimersByTimeAsync(180);
    await flushPromises();
    expect(fetchFeedSearch).toHaveBeenCalledTimes(4);
    expect(fetchFeedSearch).toHaveBeenLastCalledWith('other', 1, 30);
    expect(afterQueryChange.get('[data-test=results]').text()).toBe('4');
    afterQueryChange.unmount();

    // 4. Previous search error must NOT be reused as valid cache on remount.
    routerState.route.query = { q: 'flaky' };
    const errored = mountView();
    await vi.advanceTimersByTimeAsync(180);
    await flushPromises();
    expect(useExploreStore().searchError).toBe('Temporary outage');
    errored.unmount();

    const recovered = mountView();
    await vi.advanceTimersByTimeAsync(180);
    await flushPromises();
    expect(fetchFeedSearch).toHaveBeenCalledTimes(6);
    expect(recovered.get('[data-test=results]').text()).toBe('5');
    recovered.unmount();
  });

  it('preserves search results across tab switches without extra media fetches on folders tab', async () => {
    routerState.route.query = { q: 'sample' };
    vi.mocked(fetchFeedSearch).mockResolvedValueOnce(page([1], true)).mockResolvedValueOnce(page([2], false));

    const wrapper = mountView();
    await vi.advanceTimersByTimeAsync(180);
    await flushPromises();
    await useExploreStore().loadMoreSearch();
    await flushPromises();
    expect(fetchFeedSearch).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[data-test=results]').text()).toBe('1,2');

    const tabs = wrapper.findAll('[role="tab"]');
    await tabs[1]!.trigger('click');
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();
    expect(fetchFeedSearch).toHaveBeenCalledTimes(2);

    await tabs[0]!.trigger('click');
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();
    expect(fetchFeedSearch).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[data-test=results]').text()).toBe('1,2');
    wrapper.unmount();
  });
});

describe('explore search popover (Plan A) and canonical folder search', () => {
  const mountAttached = () =>
    mount(ExploreView, {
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

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    setActivePinia(createPinia());
    const auth = useAuthStore();
    auth.applyStatus(auth.$state);
    window.localStorage.clear();
    i18n.global.locale.value = 'en';
    routerState.route.query = {};
    routerState.replace.mockImplementation(async (value) => {
      routerState.route.query = value.query;
    });
    vi.mocked(fetchFeed).mockResolvedValue(page([10, 20, 30], true));
    vi.mocked(fetchFeedSearch).mockResolvedValue(page([99], false));
    vi.mocked(fetchFolders).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('drops the open popover and its highlighted entry on role changes, including an expired session', async () => {
    const auth = useAuthStore();
    vi.spyOn(useWorkTagsStore(), 'ensureLoaded').mockResolvedValue();
    auth.applyStatus({ ...auth.$state, enabled: true, accessMode: 'public' });
    const store = useExploreStore();
    store.recordRecentSearch('admin term');
    const wrapper = mountAttached();
    try {
      const input = wrapper.get('input[type=search]');
      await input.trigger('focus');
      await input.trigger('keydown', { key: 'ArrowDown' });
      expect(wrapper.get('[role=option]').text()).toContain('admin term');
      auth.applyStatus({
        ...auth.$state, role: 'viewer', capabilities: { ...auth.capabilities, canAccessSettings: false }
      });
      await flushPromises();
      expect(input.attributes('aria-activedescendant')).toBeUndefined();
      await input.trigger('click');
      expect(wrapper.find('[role=option]').exists()).toBe(false);
      store.recordRecentSearch('viewer term');
      await input.trigger('click');
      expect(wrapper.findAll('[role=option]').map(item => item.text())).toEqual(['viewer term']);
      auth.handleUnauthorized();
      await flushPromises();
      await input.trigger('click');
      expect(wrapper.find('[role=option]').exists()).toBe(false);
      auth.applyStatus({
        ...auth.$state, authenticated: true, role: 'admin',
        capabilities: { ...auth.capabilities, canAccessSettings: true }
      });
      await flushPromises();
      await input.trigger('click');
      expect(wrapper.findAll('[role=option]').map(item => item.text())).toEqual(['admin term']);
    } finally {
      wrapper.unmount();
    }
  });

  it('continues to search when storage writes fail and warns when a clear cannot be persisted', async () => {
    window.localStorage.setItem('foldergram-recent-search-queries', '["saved"]');
    const wrapper = mountAttached();
    const denied = () => { throw new DOMException('Storage unavailable'); };
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(denied);
    const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(denied);
    try {
      const input = wrapper.get('input[type=search]');
      await input.trigger('focus');
      expect(wrapper.find('[data-test=recent-searches-session-only]').exists()).toBe(false);
      await wrapper.get('[data-test=clear-recent-searches]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[role=option]').exists()).toBe(false);
      expect(wrapper.get('[data-test=recent-searches-session-only]').attributes('role')).toBe('status');
      await input.setValue('new term');
      await input.trigger('keydown', { key: 'Enter' });
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();
      expect(wrapper.get('[data-test=results]').text()).toBe('99');
      expect(useExploreStore().recentSearchQueries).toEqual(['new term']);
      expect(window.localStorage.getItem('foldergram-recent-search-queries')).toBe('["saved"]');
      expect(wrapper.findAll('[data-test=recent-searches-session-only]')).toHaveLength(1);
      write.mockRestore();
      useExploreStore().recordRecentSearch('next term');
      await flushPromises();
      expect(wrapper.find('[data-test=recent-searches-session-only]').exists()).toBe(false);
      expect(window.localStorage.getItem('foldergram-recent-search-queries')).toBe('["next term","new term"]');
    } finally {
      write.mockRestore();
      remove.mockRestore();
      wrapper.unmount();
    }
  });

  it('keeps the explore masonry wall mounted on focus without header layout jump, and closes popover on outside pointerdown or Escape', async () => {
    window.localStorage.setItem(
      'foldergram-recent-search-queries',
      JSON.stringify(['Aurora-Nova', 'Starlight_Alias'])
    );

    const wrapper = mountAttached();
    try {
      await flushPromises();

      const wallBefore = wrapper.get('[data-test="results"]').element;
      const loaderBefore = wrapper.get('[data-test="infinite-loader"]').element;
      const header = wrapper.get('header');
      const input = wrapper.get('input[type="search"]');

      expect(wrapper.find('[data-test="recent-searches-popover"]').exists()).toBe(false);
      expect(wrapper.find(`button[aria-label="${i18n.global.t('explore.back')}"]`).exists()).toBe(false);
      expect(header.classes()).toContain('justify-center');
      expect(header.classes()).not.toContain('max-w-[35rem]');

      // Focus opens the popover while keeping the masonry wall mounted and header stable
      (input.element as HTMLInputElement).focus();
      await input.trigger('focus');
      await flushPromises();

      const popover = wrapper.get('[data-test="recent-searches-popover"]');
      expect(popover.classes()).toContain('explore-view__recent-popover');
      expect(popover.classes()).toContain('inset-x-0');
      expect(popover.classes()).toContain('z-20');
      expect(input.attributes('aria-expanded')).toBe('true');
      expect(input.attributes('aria-controls')).toBe('explore-recent-searches-listbox');
      expect(popover.get('[role="listbox"]').attributes('id')).toBe('explore-recent-searches-listbox');
      expect(popover.findAll('[role="option"]')).toHaveLength(2);

      // Masonry wall and InfiniteLoader stay mounted (same DOM nodes, zero unmount/flash)
      expect(wrapper.get('[data-test="results"]').element).toBe(wallBefore);
      expect(wrapper.get('[data-test="infinite-loader"]').element).toBe(loaderBefore);
      // Header does not show Back button or jump to max-w-[35rem] when !hasActiveQuery
      expect(wrapper.find(`button[aria-label="${i18n.global.t('explore.back')}"]`).exists()).toBe(false);
      expect(header.classes()).toContain('justify-center');
      expect(header.classes()).not.toContain('max-w-[35rem]');

      // Pointerdown inside popover keeps it open
      popover.element.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      await flushPromises();
      expect(wrapper.find('[data-test="recent-searches-popover"]').exists()).toBe(true);

      // Pointerdown outside closes popover
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      await flushPromises();
      expect(wrapper.find('[data-test="recent-searches-popover"]').exists()).toBe(false);
      expect(input.attributes('aria-expanded')).toBe('false');

      // Reopen and dismiss with Escape (blurs input, keeps masonry wall)
      await input.trigger('focus');
      await flushPromises();
      expect(wrapper.find('[data-test="recent-searches-popover"]').exists()).toBe(true);
      await input.trigger('keydown', { key: 'Escape' });
      await flushPromises();
      expect(wrapper.find('[data-test="recent-searches-popover"]').exists()).toBe(false);
      expect(document.activeElement).not.toBe(input.element);
      expect(wrapper.get('[data-test="results"]').element).toBe(wallBefore);

      // Reopen and dismiss via window Escape listener
      await input.trigger('focus');
      await flushPromises();
      expect(wrapper.find('[data-test="recent-searches-popover"]').exists()).toBe(true);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flushPromises();
      expect(wrapper.find('[data-test="recent-searches-popover"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('supports single-item delete and clear all while keeping input focused and closing when empty', async () => {
    window.localStorage.setItem(
      'foldergram-recent-search-queries',
      JSON.stringify(['Aurora-Nova', 'Lantern Pavilion'])
    );

    const wrapper = mountAttached();
    try {
      await flushPromises();
      const input = wrapper.get('input[type="search"]');
      (input.element as HTMLInputElement).focus();
      await input.trigger('focus');
      await flushPromises();

      const deleteButtons = wrapper.findAll('[data-test="remove-recent-search"]');
      expect(deleteButtons).toHaveLength(2);
      expect(deleteButtons[0]!.attributes('aria-label')).toBe(
        i18n.global.t('explore.removeRecentItem', { query: 'Aurora-Nova' })
      );

      // Delete first item -> popover stays open with remaining item, input stays focused
      await deleteButtons[0]!.trigger('mousedown');
      await deleteButtons[0]!.trigger('click');
      await flushPromises();

      expect(wrapper.findAll('[data-test="recent-search-option"]')).toHaveLength(1);
      expect(wrapper.get('[data-test="recent-search-option"]').text()).toContain('Lantern Pavilion');
      expect(document.activeElement).toBe(input.element);

      // Delete last remaining item -> popover closes cleanly, input stays focused
      await wrapper.get('[data-test="remove-recent-search"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="recent-searches-popover"]').exists()).toBe(false);
      expect(useExploreStore().recentSearchQueries).toEqual([]);
      expect(document.activeElement).toBe(input.element);

      // Seed again and verify Clear all closes popover and keeps input focused
      useExploreStore().recordRecentSearch('Midnight Conservatory');
      useExploreStore().recordRecentSearch('Crimson Courtyard');
      await input.trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="recent-searches-popover"]').exists()).toBe(true);

      await wrapper.get('[data-test="clear-recent-searches"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="recent-searches-popover"]').exists()).toBe(false);
      expect(useExploreStore().recentSearchQueries).toEqual([]);
      expect(document.activeElement).toBe(input.element);
    } finally {
      wrapper.unmount();
    }
  });

  it('runs a picked recent query immediately and leaves no delayed duplicate', async () => {
    window.localStorage.setItem('foldergram-recent-search-queries', JSON.stringify(['Lantern Pavilion']));
    const wrapper = mountAttached();
    try {
      await wrapper.get('input[type=search]').trigger('focus');
      await wrapper.get('[data-test=recent-search-option] button').trigger('click');
      await flushPromises();
      expect(fetchFeedSearch).toHaveBeenCalledWith('Lantern Pavilion', 1, 30);
      await vi.advanceTimersByTimeAsync(180);
      expect(fetchFeedSearch).toHaveBeenCalledTimes(1);
    } finally {
      wrapper.unmount();
    }
  });

  it('supports cyclic ArrowDown / ArrowUp / Enter keyboard navigation in the recent popover and Escape to close active search', async () => {
    window.localStorage.setItem(
      'foldergram-recent-search-queries',
      JSON.stringify(['Aurora-Nova', 'Lantern Pavilion', 'Velvet Stage'])
    );

    const wrapper = mountAttached();
    try {
      await flushPromises();
      const input = wrapper.get('input[type="search"]');
      (input.element as HTMLInputElement).focus();
      await input.trigger('focus');
      await flushPromises();

      // ArrowDown cycles 0 -> 1 -> 2 -> 0
      await input.trigger('keydown', { key: 'ArrowDown' });
      expect(input.attributes('aria-activedescendant')).toBe('explore-recent-search-option-0');
      expect(wrapper.findAll('[role="option"]')[0]!.attributes('aria-selected')).toBe('true');

      await input.trigger('keydown', { key: 'ArrowDown' });
      expect(input.attributes('aria-activedescendant')).toBe('explore-recent-search-option-1');
      expect(wrapper.findAll('[role="option"]')[1]!.attributes('aria-selected')).toBe('true');

      await input.trigger('keydown', { key: 'ArrowDown' });
      expect(input.attributes('aria-activedescendant')).toBe('explore-recent-search-option-2');

      await input.trigger('keydown', { key: 'ArrowDown' });
      expect(input.attributes('aria-activedescendant')).toBe('explore-recent-search-option-0');

      // ArrowUp wraps from 0 -> 2 -> 1
      await input.trigger('keydown', { key: 'ArrowUp' });
      expect(input.attributes('aria-activedescendant')).toBe('explore-recent-search-option-2');

      await input.trigger('keydown', { key: 'ArrowUp' });
      expect(input.attributes('aria-activedescendant')).toBe('explore-recent-search-option-1');

      // Enter applies highlighted item ('Lantern Pavilion')
      await input.trigger('keydown', { key: 'Enter' });
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();

      expect((input.element as HTMLInputElement).value).toBe('Lantern Pavilion');
      expect(fetchFeedSearch).toHaveBeenLastCalledWith('Lantern Pavilion', 1, 30);
      expect(wrapper.find('[data-test="recent-searches-popover"]').exists()).toBe(false);
      expect(wrapper.find(`button[aria-label="${i18n.global.t('explore.back')}"]`).exists()).toBe(true);
      expect(wrapper.get('[data-test="results"]').text()).toBe('99');

      // Escape while hasActiveQuery runs closeSearch(), restores discovery wall, and keeps popover closed
      await input.trigger('keydown', { key: 'Escape' });
      await flushPromises();
      expect((input.element as HTMLInputElement).value).toBe('');
      expect(wrapper.get('[data-test="results"]').text()).toBe('30,20,10');
      expect(wrapper.find('[data-test="recent-searches-popover"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('matches folders by canonical creator name and alias, displays helpful context, and feeds committed queries back into the popover', async () => {
    const folders: FolderSummary[] = [
      {
        id: 1,
        canonicalCreatorId: 42,
        canonicalCreatorName: 'Aurora-Nova',
        creatorAliases: ['Starlight_Alias', '月光・影'],
        slug: 'alpha-dir',
        name: 'AlphaDir',
        description: null,
        folderPath: 'Cos/AlphaDir',
        breadcrumb: 'Cos / AlphaDir',
        contentRating: 'R15',
        imageCount: 12,
        videoCount: 0,
        latestImageMtimeMs: 1_700_000_000_000,
        avatarImageId: null,
        avatarUrl: null
      }
    ];
    vi.mocked(fetchFolders).mockResolvedValue(folders);
    routerState.route.query = { q: 'starlightalias', tab: 'folders' };

    const wrapper = mountAttached();
    try {
      await flushPromises();

      const folderButton = wrapper.get('button.explore-view__result');
      expect(folderButton.text()).toContain('AlphaDir');
      expect(folderButton.text()).toContain('Aurora-Nova');
      expect(folderButton.text()).toContain(
        i18n.global.t('explore.folderAliasContext', { alias: 'Starlight_Alias' })
      );

      // Clicking the folder commits the alias search to recent searches
      await folderButton.trigger('click');
      await flushPromises();
      expect(routerState.push).toHaveBeenCalledWith({
        name: 'canonical-creator',
        params: { creatorId: '42' }
      });
      expect(useExploreStore().recentSearchQueries).toContain('starlightalias');
    } finally {
      wrapper.unmount();
    }
  });
});

describe('explore matched-member deep link and background Esc isolation (§6.2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    setActivePinia(createPinia());
    window.localStorage.clear();
    i18n.global.locale.value = 'en';
    routerState.route.name = 'explore';
    routerState.route.fullPath = '/explore';
    routerState.route.query = {};
    routerState.replace.mockImplementation(async (value) => {
      routerState.route.name = value.name ?? 'explore';
      routerState.route.query = value.query ?? {};
    });
    routerState.push.mockImplementation(async (value) => {
      routerState.route.name = value.name;
      routerState.route.query = value.query ?? {};
    });
    vi.mocked(fetchFeed).mockResolvedValue(page([10, 20], false));
    vi.mocked(fetchFolders).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('opens matched ?media= deep link, ignores Esc while detail overlay is mounted in foreground, and preserves query and results after closing detail', async () => {
    const matchedPost: FeedItem = {
      id: 42,
      folderId: 1,
      folderSlug: 'sample',
      folderName: 'Sample',
      folderPath: 'sample',
      folderBreadcrumb: null,
      filename: '01-cover.jpg',
      width: 100,
      height: 100,
      mediaType: 'image',
      durationMs: null,
      thumbnailUrl: '/thumb/42',
      previewUrl: '/preview/42',
      sortTimestamp: 42,
      takenAt: null,
      matchedMediaId: 102,
      matchedMediaIndex: 2
    };
    vi.mocked(fetchFeedSearch).mockResolvedValue({
      items: [matchedPost],
      page: 1,
      limit: 30,
      total: 1,
      hasMore: false
    });

    routerState.route.name = 'explore';
    routerState.route.fullPath = '/explore?q=spotlight';
    routerState.route.query = { q: 'spotlight' };

    const wrapper = mount(ExploreView, {
      attachTo: document.body,
      global: {
        stubs: {
          Avatar: true,
          ResilientImage: { template: '<img data-test="resilient-image" />' },
          InfiniteLoader: { template: '<div data-test="infinite-loader" />' }
        }
      }
    });

    try {
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();

      expect(wrapper.get('[data-test="matched-media-badge"]').text()).toBe('Match #2');
      expect(fetchFeedSearch).toHaveBeenCalledTimes(1);

      // Click matched tile -> opens detail modal route with ?media=102 and preserves background path
      await wrapper.get('a.explore-grid__item').trigger('click');
      await flushPromises();

      expect(useAppStore().imageModalBackgroundPath).toBe('/explore?q=spotlight');
      expect(routerState.push).toHaveBeenCalledWith({
        name: 'image',
        params: { id: '42' },
        query: { q: 'spotlight', media: '102' }
      });
      expect(routerState.route.name).toBe('image');

      // Mount App.vue's image modal layer while ExploreView stays mounted in background
      const modalLayer = document.createElement('div');
      modalLayer.className = 'app__image-modal-layer';
      document.body.appendChild(modalLayer);

      routerState.replace.mockClear();

      // Press Escape while detail overlay is active -> background ExploreView MUST NOT clear search or hijack route
      const escWhileOverlay = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      window.dispatchEvent(escWhileOverlay);
      await flushPromises();

      expect(escWhileOverlay.defaultPrevented).toBe(false);
      expect((wrapper.get('input[type="search"]').element as HTMLInputElement).value).toBe('spotlight');
      expect(useExploreStore().searchItems.map((item) => item.id)).toEqual([42]);
      expect(routerState.replace).not.toHaveBeenCalled();

      // Close detail overlay -> return to Explore foreground -> original query & results remain intact without refetch
      modalLayer.remove();
      routerState.route.name = 'explore';
      routerState.route.query = { q: 'spotlight' };
      useAppStore().clearImageModalBackground();
      await flushPromises();

      expect((wrapper.get('input[type="search"]').element as HTMLInputElement).value).toBe('spotlight');
      expect(useExploreStore().searchItems.map((item) => item.id)).toEqual([42]);
      expect(fetchFeedSearch).toHaveBeenCalledTimes(1);

      // Now Escape in foreground ExploreView DOES close search cleanly
      const escForeground = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      window.dispatchEvent(escForeground);
      await flushPromises();

      expect(escForeground.defaultPrevented).toBe(true);
      expect((wrapper.get('input[type="search"]').element as HTMLInputElement).value).toBe('');
      expect(useExploreStore().searchItems).toEqual([]);
    } finally {
      wrapper.unmount();
    }
  });

  it('ignores Escape during IME composition, open dialogs, and already defaultPrevented events', async () => {
    vi.mocked(fetchFeedSearch).mockResolvedValue(page([77], false));
    routerState.route.name = 'explore';
    routerState.route.query = { q: 'aurora' };

    const wrapper = mount(ExploreView, {
      attachTo: document.body,
      global: {
        stubs: {
          Avatar: true,
          ExploreGrid: { props: ['items'], template: '<div data-test="results">{{ items.map(i => i.id).join(",") }}</div>' },
          InfiniteLoader: { template: '<div data-test="infinite-loader" />' }
        }
      }
    });

    try {
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();
      const input = wrapper.get('input[type="search"]');
      expect((input.element as HTMLInputElement).value).toBe('aurora');

      // 1. IME composition Escape on input and window must NOT clear search
      input.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, cancelable: true }));
      await flushPromises();
      expect((input.element as HTMLInputElement).value).toBe('aurora');
      expect(wrapper.get('[data-test="results"]').text()).toBe('77');

      // 2. Open native <dialog open> blocks Explore Esc
      const dialog = document.createElement('dialog');
      dialog.setAttribute('open', '');
      document.body.appendChild(dialog);
      const escWithDialog = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      window.dispatchEvent(escWithDialog);
      await flushPromises();
      expect(escWithDialog.defaultPrevented).toBe(false);
      expect((input.element as HTMLInputElement).value).toBe('aurora');
      dialog.remove();

      // 3. Open ARIA modal dialog blocks Explore Esc
      const ariaDialog = document.createElement('div');
      ariaDialog.setAttribute('role', 'dialog');
      ariaDialog.setAttribute('aria-modal', 'true');
      document.body.appendChild(ariaDialog);
      const escWithAriaDialog = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      window.dispatchEvent(escWithAriaDialog);
      await flushPromises();
      expect(escWithAriaDialog.defaultPrevented).toBe(false);
      expect((input.element as HTMLInputElement).value).toBe('aurora');
      ariaDialog.remove();

      // 4. Already defaultPrevented Escape is ignored
      const alreadyHandled = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      alreadyHandled.preventDefault();
      window.dispatchEvent(alreadyHandled);
      await flushPromises();
      expect((input.element as HTMLInputElement).value).toBe('aurora');

      // 5. Plain Escape in active foreground clears search
      const plainEsc = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      window.dispatchEvent(plainEsc);
      await flushPromises();
      expect(plainEsc.defaultPrevented).toBe(true);
      expect((input.element as HTMLInputElement).value).toBe('');
    } finally {
      wrapper.unmount();
    }
  });

  it('[PR52-P2-3] AdminUnlockDialog exposes role="dialog" aria-modal="true" and intercepts Escape without clearing Explore search', async () => {
    const { default: AdminUnlockDialog } = await import('../components/AdminUnlockDialog.vue');
    const { useAuthStore } = await import('../stores/auth');
    const authStore = useAuthStore();
    authStore.$patch({ unlockDialogOpen: true });

    routerState.route.query = { q: 'aurora' };
    vi.mocked(fetchFeedSearch).mockResolvedValue(page([77], false));
    const exploreWrapper = mount(ExploreView, {
      attachTo: document.body,
      global: {
        stubs: {
          Avatar: true,
          ExploreGrid: { props: ['items'], template: '<div data-test="results">{{ items.map(i => i.id).join(",") }}</div>' },
          InfiniteLoader: { template: '<div data-test="infinite-loader" />' }
        }
      }
    });
    const dialogHost = document.createElement('div');
    document.body.appendChild(dialogHost);
    const dialogWrapper = mount(AdminUnlockDialog, {
      attachTo: dialogHost,
      global: { plugins: [i18n] }
    });

    try {
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();
      const input = exploreWrapper.get('input[type="search"]');
      expect((input.element as HTMLInputElement).value).toBe('aurora');

      const dialogEl = dialogWrapper.get('[role="dialog"]');
      expect(dialogEl.attributes('aria-modal')).toBe('true');

      const escEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      window.dispatchEvent(escEvent);
      await flushPromises();

      // AdminUnlockDialog closes and consumes Escape, while Explore keeps its active search query!
      expect(escEvent.defaultPrevented).toBe(true);
      expect(authStore.unlockDialogOpen).toBe(false);
      expect((input.element as HTMLInputElement).value).toBe('aurora');
    } finally {
      dialogWrapper.unmount();
      dialogHost.remove();
      exploreWrapper.unmount();
    }
  });

  it('reloads default random Explore, active search/filters (stripping admin preference), pinned tags, and removal-invalidated Explore on same-route auth switches (§8.2)', async () => {
    const { useAuthStore } = await import('../stores/auth');
    const { useWorkTagsStore } = await import('../stores/work-tags');
    const authStore = useAuthStore();
    const workTagsStore = useWorkTagsStore();
    const creatorReadingStore = useCreatorReadingStore();

    const tagsReloadSpy = vi.spyOn(workTagsStore, 'ensureLoaded').mockResolvedValue();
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

    vi.mocked(fetchFeed)
      .mockResolvedValueOnce(page([10], false))
      .mockResolvedValueOnce(page([20], false))
      .mockResolvedValueOnce(page([30], false));

    const defaultWrapper = mountView();
    try {
      await flushPromises();
      expect(defaultWrapper.get('[data-test="results"]').text()).toBe('10');
      expect(fetchFeed).toHaveBeenCalledTimes(1);

      // 1. Default random mode: Guest -> Admin reloads Explore ONCE and refreshes workTagsStore
      tagsReloadSpy.mockClear();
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
      expect(fetchFeed).toHaveBeenCalledTimes(2);
      expect(defaultWrapper.get('[data-test="results"]').text()).toBe('20');
      expect(tagsReloadSpy).toHaveBeenCalledWith(true);

      // 2. Removal invalidation (creatorReadingStore.invalidate()) also reloads default random Explore
      creatorReadingStore.invalidate();
      await flushPromises();
      expect(fetchFeed).toHaveBeenCalledTimes(3);
      expect(defaultWrapper.get('[data-test="results"]').text()).toBe('30');
    } finally {
      defaultWrapper.unmount();
    }

    // 3. Active filter mode with admin-only preference=liked: Admin -> Guest strips ONLY preference, keeps tags=cosplay, reloads search ONCE, and exiting filters loads default Explore
    vi.mocked(fetchFeed).mockReset().mockResolvedValue(page([50], false));
    vi.mocked(fetchFeedSearch).mockReset()
      .mockResolvedValueOnce(page([41], false))
      .mockResolvedValueOnce(page([42], false));
    useExploreStore().reset();
    routerState.route.query = { tags: 'cosplay', preference: 'liked' };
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

    const filteredWrapper = mountView();
    try {
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();
      expect(fetchFeedSearch).toHaveBeenCalledTimes(1);
      expect(filteredWrapper.get('[data-test="results"]').text()).toBe('41');

      tagsReloadSpy.mockClear();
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
      await vi.advanceTimersByTimeAsync(250);
      await flushPromises();

      // preference stripped while tags=cosplay preserved; search reloaded ONCE under guest identity
      expect(routerState.route.query).toEqual({ tags: 'cosplay' });
      expect(fetchFeedSearch).toHaveBeenCalledTimes(2);
      expect(fetchFeedSearch).toHaveBeenLastCalledWith('', 1, 30, expect.objectContaining({ tags: ['cosplay'] }));
      expect(vi.mocked(fetchFeedSearch).mock.calls[1]?.[3]?.preference).toBeUndefined();
      expect(filteredWrapper.get('[data-test="results"]').text()).toBe('42');
      expect(tagsReloadSpy).toHaveBeenCalledWith(true);

      // Clearing filters after identity switch immediately loads default Explore instead of leaving it blank
      vi.mocked(fetchFeed).mockClear();
      routerState.route.query = {};
      await flushPromises();
      expect(fetchFeed).toHaveBeenCalledTimes(1);
      expect(filteredWrapper.get('[data-test="results"]').text()).toBe('50');
    } finally {
      filteredWrapper.unmount();
    }
  });

  it('reloads default and search/filter Explore when returning from a background PostView modal after removal or auth switch (P1-4)', async () => {
    const { useAuthStore } = await import('../stores/auth');
    const { useWorkTagsStore } = await import('../stores/work-tags');
    const authStore = useAuthStore();
    const workTagsStore = useWorkTagsStore();
    const creatorReadingStore = useCreatorReadingStore();
    const exploreStore = useExploreStore();
    vi.spyOn(workTagsStore, 'ensureLoaded').mockResolvedValue();

    // 1. Default random Explore mounted in background while PostView modal (route.name === 'image') deletes an item
    routerState.route.name = 'explore';
    routerState.route.query = {};
    vi.mocked(fetchFeed)
      .mockResolvedValueOnce(page([101, 102], false))
      .mockResolvedValueOnce(page([102], false));

    const defaultWrapper = mountView();
    try {
      await flushPromises();
      expect(defaultWrapper.get('[data-test="results"]').text()).toBe('101,102');

      // Open PostView modal -> Explore stays mounted in background
      routerState.route.name = 'image';
      await flushPromises();

      // Simulate refreshLibraryAfterRemoval() running inside PostView modal
      creatorReadingStore.invalidate();
      exploreStore.invalidate();
      await flushPromises();
      expect(fetchFeed).toHaveBeenCalledTimes(1);

      // Close modal -> return to /explore -> must auto-reload fresh items (never empty/blank!)
      routerState.route.name = 'explore';
      await flushPromises();
      expect(fetchFeed).toHaveBeenCalledTimes(2);
      expect(defaultWrapper.get('[data-test="results"]').text()).toBe('102');

      // Opening and closing modal without any mutation does NOT issue redundant fetches
      routerState.route.name = 'image';
      await flushPromises();
      routerState.route.name = 'explore';
      await flushPromises();
      expect(fetchFeed).toHaveBeenCalledTimes(2);
    } finally {
      defaultWrapper.unmount();
    }

    // 2. Search/filter Explore mounted in background during modal deletion -> returning to /explore reloads search (no blank page)
    exploreStore.reset();
    vi.mocked(fetchFeedSearch).mockReset()
      .mockResolvedValueOnce(page([201, 202], false))
      .mockResolvedValueOnce(page([202], false))
      .mockResolvedValueOnce(page([301], false));
    routerState.route.name = 'explore';
    routerState.route.query = { q: 'aurora' };

    const searchWrapper = mountView();
    try {
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();
      expect(searchWrapper.get('[data-test="results"]').text()).toBe('201,202');

      routerState.route.name = 'image';
      await flushPromises();
      creatorReadingStore.invalidate();
      exploreStore.invalidate();
      await flushPromises();
      expect(fetchFeedSearch).toHaveBeenCalledTimes(1);

      routerState.route.name = 'explore';
      await flushPromises();
      expect(fetchFeedSearch).toHaveBeenCalledTimes(2);
      expect(searchWrapper.get('[data-test="results"]').text()).toBe('202');

      // 3. Auth change while in background route does not deadlock Watcher 3 upon returning to /explore
      routerState.route.name = 'image';
      await flushPromises();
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
      await flushPromises();

      routerState.route.name = 'explore';
      await flushPromises();
      expect(fetchFeedSearch).toHaveBeenCalledTimes(3);
      expect(searchWrapper.get('[data-test="results"]').text()).toBe('301');
    } finally {
      routerState.route.name = 'explore';
      routerState.route.query = {};
      searchWrapper.unmount();
    }
  });

  it('Post-PR71 P2-04 + M-03: editing a caption in modal updates Explore & creatorReadingStore in-place without resetting 90-item random feed, and background tag changes do not reset default Explore', async () => {
    vi.useRealTimers();
    const { useAuthStore } = await import('../stores/auth');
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

    const ids90 = Array.from({ length: 90 }, (_, idx) => idx + 1);
    vi.mocked(fetchFeed).mockResolvedValue({
      ...page(ids90, true),
      page: 3,
      total: 300
    });
    vi.mocked(updateImageCaption).mockResolvedValue({
      id: 42,
      caption: 'Updated In-Place Caption'
    } as never);

    const exploreStore = useExploreStore();
    const creatorReadingStore = useCreatorReadingStore();
    const workTagsStore = useWorkTagsStore();

    // Pre-populate creatorReadingStore cache (both pages & libraryPages)
    creatorReadingStore.save('creator-1', {
      creator: { id: 1, name: 'SynthCreator' } as never,
      items: [{ id: 42, caption: 'Old Caption' } as never],
      total: 1,
      nextPage: 2,
      hasMore: false,
      scrollY: 640
    });
    creatorReadingStore.libraryPages['all'] = { items: [{ id: 1, name: 'SynthCreator' } as never], total: 1, scrollY: 120 };
    const initialGeneration = creatorReadingStore.generation;

    routerState.route.name = 'explore';
    routerState.route.query = {};
    const wrapper = mountView();
    try {
      await flushPromises();
      expect(fetchFeed).toHaveBeenCalledTimes(1);
      expect(exploreStore.items).toHaveLength(90);
      const originalSeed = exploreStore.randomSeed;

      // 1. Open PostView modal over /explore, save caption -> in-place update across exploreStore & creatorReadingStore,
      //    ZERO generation bump, libraryPages & scrollY intact, returning to /explore makes ZERO extra fetchFeed calls!
      routerState.route.name = 'image';
      await flushPromises();
      const editor = useImageCaptionEditor();
      await editor.saveCaption({ id: 42, filename: '42.jpg' }, 'Updated In-Place Caption');
      await flushPromises();

      expect(creatorReadingStore.generation).toBe(initialGeneration);
      expect(creatorReadingStore.pages['creator-1']?.items[0]?.caption).toBe('Updated In-Place Caption');
      expect(creatorReadingStore.pages['creator-1']?.scrollY).toBe(640);
      expect(creatorReadingStore.libraryPages['all']?.items).toHaveLength(1);
      expect(exploreStore.items.find((item) => item.id === 42)?.caption).toBe('Updated In-Place Caption');

      routerState.route.name = 'explore';
      await flushPromises();
      expect(fetchFeed).toHaveBeenCalledTimes(1);
      expect(exploreStore.items).toHaveLength(90);
      expect(exploreStore.randomSeed).toBe(originalSeed);

      // 2. M-03: Background workTagsStore.generation change while in PostView modal does NOT reset default random /explore
      routerState.route.name = 'image';
      await flushPromises();
      workTagsStore.generation += 1;
      await flushPromises();
      routerState.route.name = 'explore';
      await flushPromises();
      expect(fetchFeed).toHaveBeenCalledTimes(1);
      expect(exploreStore.items).toHaveLength(90);
      expect(exploreStore.randomSeed).toBe(originalSeed);
    } finally {
      routerState.route.name = 'explore';
      routerState.route.query = {};
      wrapper.unmount();
    }
  });

  it('Post-PR78 RSI-B [R78-11]: caption edits re-query active text search (both stale-removal and 0-hit-inclusion, modal return and remount) while keeping empty-q pure filters zero-reload', async () => {
    vi.useRealTimers();
    const { useAuthStore } = await import('../stores/auth');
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

    const exploreStore = useExploreStore();
    const editor = useImageCaptionEditor();

    // 1) Active text search ?q=hero -> open PostView modal, edit caption of item 42 so it no longer matches ->
    //    returning to /explore automatically re-queries and removes item 42!
    vi.mocked(fetchFeedSearch)
      .mockResolvedValueOnce(page([42, 43], false))
      .mockResolvedValueOnce(page([43], false));
    vi.mocked(updateImageCaption).mockResolvedValueOnce({
      id: 42,
      caption: 'Completely Different Label'
    } as never);

    routerState.route.name = 'explore';
    routerState.route.query = { q: 'hero' };
    const textWrapper = mountView();
    try {
      await vi.waitFor(() => expect(fetchFeedSearch).toHaveBeenCalledTimes(1));
      await flushPromises();
      expect(textWrapper.get('[data-test="results"]').text()).toBe('42,43');

      // Open PostView modal behind Explore
      routerState.route.name = 'image';
      await flushPromises();
      await editor.saveCaption({ id: 42, filename: '42.jpg' }, 'Completely Different Label');
      await flushPromises();
      // Still in modal: background text search has NOT fired yet
      expect(fetchFeedSearch).toHaveBeenCalledTimes(1);

      // Close modal -> return to /explore?q=hero -> MUST re-query and drop item 42
      routerState.route.name = 'explore';
      await vi.waitFor(() => expect(fetchFeedSearch).toHaveBeenCalledTimes(2));
      await flushPromises();
      expect(textWrapper.get('[data-test="results"]').text()).toBe('43');
    } finally {
      textWrapper.unmount();
    }

    // 2) Active text search ?q=aurora initially returns 0 hits -> user leaves Explore (unmounts),
    //    edits caption of item 55 to include "aurora" -> returns to /explore?q=aurora ->
    //    canReuseSearch() returns false and remounted Explore re-queries & shows item 55!
    vi.mocked(fetchFeedSearch).mockReset();
    vi.mocked(fetchFeedSearch)
      .mockResolvedValueOnce(page([], false))
      .mockResolvedValueOnce(page([55], false));
    vi.mocked(updateImageCaption).mockResolvedValueOnce({
      id: 55,
      caption: 'aurora lights'
    } as never);

    routerState.route.name = 'explore';
    routerState.route.query = { q: 'aurora' };
    const zeroFirst = mountView();
    try {
      await vi.waitFor(() => expect(fetchFeedSearch).toHaveBeenCalledTimes(1));
      await flushPromises();
      expect(exploreStore.searchItems).toEqual([]);
    } finally {
      zeroFirst.unmount();
    }

    // Edit caption while Explore is unmounted
    await editor.saveCaption({ id: 55, filename: '55.jpg' }, 'aurora lights');
    await flushPromises();

    // Remount /explore?q=aurora -> MUST NOT reuse stale 0-hit search cache!
    const zeroReturn = mountView();
    try {
      await vi.waitFor(() => expect(fetchFeedSearch).toHaveBeenCalledTimes(2));
      await flushPromises();
      expect(zeroReturn.get('[data-test="results"]').text()).toBe('55');
    } finally {
      zeroReturn.unmount();
    }

    // 3) Pure filter WITHOUT text query (?tags=cosplay, empty q): caption edits in modal OR while unmounted
    //    MUST make ZERO extra fetchFeedSearch calls!
    vi.mocked(fetchFeedSearch).mockReset();
    vi.mocked(fetchFeedSearch).mockResolvedValueOnce(page([71, 72], false));
    vi.mocked(updateImageCaption).mockResolvedValueOnce({
      id: 71,
      caption: 'Edited Caption Under Tag Filter'
    } as never);

    routerState.route.name = 'explore';
    routerState.route.query = { tags: 'cosplay' };
    const filterWrapper = mountView();
    try {
      await vi.waitFor(() => expect(fetchFeedSearch).toHaveBeenCalledTimes(1));
      await flushPromises();
      expect(filterWrapper.get('[data-test="results"]').text()).toBe('71,72');

      routerState.route.name = 'image';
      await flushPromises();
      await editor.saveCaption({ id: 71, filename: '71.jpg' }, 'Edited Caption Under Tag Filter');
      await flushPromises();
      routerState.route.name = 'explore';
      await flushPromises();
      // Zero reload on modal close!
      expect(fetchFeedSearch).toHaveBeenCalledTimes(1);
    } finally {
      filterWrapper.unmount();
    }

    // Remount same pure filter ?tags=cosplay -> canReuseSearch stays true (0 extra calls)!
    const filterRemount = mountView();
    try {
      await flushPromises();
      await new Promise((r) => setTimeout(r, 220));
      expect(fetchFeedSearch).toHaveBeenCalledTimes(1);
    } finally {
      routerState.route.name = 'explore';
      routerState.route.query = {};
      filterRemount.unmount();
    }
  });
});
