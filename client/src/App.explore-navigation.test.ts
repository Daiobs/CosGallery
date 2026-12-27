import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { mediaItem, workDetail } from '../test/work-gallery-fixtures';
import App from './App.vue';
import { fetchFeedSearch, fetchImage } from './api/gallery';
import { router } from './router';
import { useAppStore } from './stores/app';
import { useAuthStore } from './stores/auth';
import { useCollectionsStore } from './stores/collections';
import { useExploreStore } from './stores/explore';
import { useLikesStore } from './stores/likes';
import { pinia } from './stores/pinia';

vi.mock('./views/HomeView.vue', () => ({ default: { template: '<div />' } }));
vi.mock('./views/ReelsView.vue', () => ({ default: { template: '<div />' } }));
vi.mock('./api/gallery', () => ({
  fetchFeed: vi.fn().mockResolvedValue({ items: [], hasMore: false }),
  fetchFolders: vi.fn().mockResolvedValue([]),
  fetchFeedSearch: vi.fn(),
  fetchImage: vi.fn()
}));
vi.mock('./api/work-tags', () => ({
  fetchWorkTags: vi.fn().mockResolvedValue({ items: [], pinnedItems: [], countsByNamespace: {} })
}));

enableAutoUnmount(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function settledAt(path: string) {
  await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe(path), { timeout: 3000, interval: 10 });
  await flushPromises();
  await new Promise(requestAnimationFrame);
  await flushPromises();
}

async function mountApp(path: string, filtered = false) {
  // jsdom has no layout. Model both scrollTo overloads, letting WebHistory record its own offsets.
  vi.stubGlobal('scrollY', 0);
  const scroll = vi.spyOn(window, 'scrollTo').mockImplementation((x?: number | ScrollToOptions, y?: number) => {
    vi.stubGlobal('scrollY', (typeof x === 'number' ? y : x?.top) ?? window.scrollY);
  });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected request')));
  const app = useAppStore(pinia);
  const explore = useExploreStore(pinia);
  explore.reset();
  useAuthStore(pinia).$patch({ ready: true, statusConfirmed: true });
  vi.spyOn(app, 'ensureStatus').mockResolvedValue();
  vi.spyOn(app, 'startStatsPolling').mockImplementation(() => {});
  vi.spyOn(useLikesStore(pinia), 'initialize').mockResolvedValue();
  vi.spyOn(useCollectionsStore(pinia), 'initialize').mockResolvedValue();
  const work = workDetail([mediaItem(1), mediaItem(2, 'image')]);
  vi.mocked(fetchImage).mockImplementation(async id => ({ ...work, id, nextImageId: id + 1 }));
  vi.mocked(fetchFeedSearch).mockImplementation(async (_, page = 1) => ({
    page, limit: 30, total: 90, hasMore: page < 3,
    items: Array.from({ length: 30 }, (_, index) => {
      const id = (page - 1) * 30 + index + 1;
      return { ...work, id, ...(id === 42 && !filtered ? { matchedMediaId: 702, matchedMediaIndex: 2 } : {}) };
    })
  }));

  await router.replace(path);
  const wrapper = mount(App, {
    attachTo: document.body,
    global: {
      plugins: [pinia, router],
      stubs: {
        TopNav: true, GalleryStatistics: true, MediaLoadNotice: true, Avatar: true,
        CollectionBookmark: true, ResilientImage: true, CarouselMediaStage: true,
        InfiniteLoader: { template: '<button data-more @click="$emit(\'load-more\')" />' }
      }
    }
  });
  return { wrapper, app, explore, scroll };
}

it('keeps a direct post link with a search query and matched media standalone', async () => {
  const target = '/post/42?q=sample&media=702';
  const { wrapper, app } = await mountApp(target);
  await settledAt(target);
  expect(wrapper.find('.viewer__modal-close').exists()).toBe(false);
  expect(wrapper.getComponent({ name: 'CarouselMediaStage' }).props('modelValue')).toBe(1);
  await wrapper.get('.viewer__navigation--next').trigger('click', { button: 0 });
  await settledAt('/post/43?q=sample');
  history.back();
  await settledAt(target);
  expect(app.imageModalBackgroundPath).toBeNull();
  expect(wrapper.find('.image-view--page').exists()).toBe(true);
  expect(fetchFeedSearch).not.toHaveBeenCalled();
});

const cases = [
  'first back', 'first close', 'repeat back', 'repeat close',
  'filter-only repeat back', 'filter-only repeat close', 'next post then close',
  'repeat several posts then close', 'filter-only several posts then back and close'
];
it.for(cases)('resumes the latest search position on %s', async (mode, { task }) => {
  const filtered = mode.startsWith('filter-only');
  const { wrapper, app, explore, scroll } = await mountApp('/', filtered);
  const query = filtered ? 'label=portrait' : 'q=sample';
  const results = `/explore?${query}`;
  const target = `/post/42?${query}${filtered ? '' : '&media=702'}`;
  const tiles = () => wrapper.findAll('a.explore-grid__item');
  async function search() {
    await wrapper.get('.sidebar a[href="/explore"]').trigger('click');
    await settledAt('/explore');
    if (filtered) {
      await wrapper.get('[data-test=explore-filters-toggle]').trigger('click');
      await wrapper.get('[data-test=explore-filter-label-portrait]').trigger('click');
    } else {
      const input = wrapper.get('input[type=search]');
      await input.setValue('sample');
      await input.trigger('keydown', { key: 'Enter' });
    }
    await settledAt(results);
    await vi.waitFor(() => expect(tiles()).toHaveLength(30));
    return history.state.position;
  }

  const position = await search();
  expect(position).toBeTypeOf('number');
  if (mode.includes('repeat')) {
    window.scrollTo(0, 480);
    history.back();
    await settledAt('/');
    expect(await search()).toBe(position);
  }
  await wrapper.get('[data-more]').trigger('click');
  await flushPromises();
  const links = () => tiles().map(tile => tile.attributes('href'));
  const before = links();
  expect(before).toHaveLength(60);
  expect(before.slice(40, 43)).toEqual([`/post/41?${query}`, target, `/post/43?${query}`]);
  const requests = vi.mocked(fetchFeedSearch).mock.calls.length;
  window.scrollTo(0, 3900);
  await tiles()[41]!.trigger('click', { button: 0 });
  await settledAt(target);
  expect(app.imageModalBackgroundPath).toBe(results);
  expect(document.body.style.top).toBe('-3900px');
  expect(wrapper.getComponent({ name: 'CarouselMediaStage' }).props('modelValue')).toBe(filtered ? 0 : 1);
  if (mode.includes('post')) {
    await wrapper.get('.viewer__navigation--next').trigger('click', { button: 0 });
    await settledAt(`/post/43?${query}`);
    expect(history.state.back).toBe(target);
    if (mode.includes('several')) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
      await settledAt(`/post/44?${query}`);
      history.back();
      await settledAt(`/post/43?${query}`);
      if (!mode.endsWith('back and close')) {
        history.forward();
        await settledAt(`/post/44?${query}`);
      }
      expect(document.body.style.top).toBe('-3900px');
    }
  }
  scroll.mockClear();
  if (mode.endsWith('close')) await wrapper.get('.viewer__modal-close').trigger('click');
  else history.back();
  await settledAt(results);
  expect(wrapper.find('.app__image-modal-layer').exists()).toBe(false);
  expect(document.body.style.position).not.toBe('fixed');
  expect(app.imageModalBackgroundPath).toBeNull();
  expect(wrapper.get<HTMLInputElement>('input[type=search]').element.value).toBe(filtered ? '' : 'sample');
  if (filtered) {
    expect(wrapper.get('[data-test=explore-filter-label-portrait]').classes()).toContain('explore-filters__pill--active');
    expect(explore.searchFilters).toEqual({ label: ['portrait'] });
  }
  expect(links()).toEqual(before);
  expect(fetchFeedSearch).toHaveBeenCalledTimes(requests);
  expect(explore.searchPage).toBe(3);
  expect(fetch).not.toHaveBeenCalled();
  const trace = {
    position, returned: history.state.position, saved: history.state.scroll,
    calls: scroll.mock.calls.slice(), top: window.scrollY, requests, results, target
  };
  Object.assign(task.meta, { trace });
  expect.soft(window.scrollY, JSON.stringify(trace)).toBe(3900);
  await wrapper.get('[data-more]').trigger('click');
  await flushPromises();
  if (filtered) expect(fetchFeedSearch).toHaveBeenLastCalledWith('', 3, 30, { label: ['portrait'] });
  else expect(fetchFeedSearch).toHaveBeenLastCalledWith('sample', 3, 30);
  expect(tiles()).toHaveLength(90);

  expect.soft(history.state.position, JSON.stringify(trace)).toBe(position);
  history.back();
  await settledAt('/');
});

it.for([1, 2])('closes after history eviction with %i forward entries', async forward => {
  const results = '/explore?q=sample';
  const { wrapper } = await mountApp(results);
  const first = 'a.explore-grid__item';
  await vi.waitFor(() => expect(wrapper.findAll(first)).toHaveLength(30));
  await wrapper.get(first).trigger('click', { button: 0 });
  await settledAt('/post/1?q=sample');

  // Model a browser retaining just three slots. After viewing post 3 the
  // original list is gone, even when Back makes its distance look valid.
  vi.spyOn(history, 'length', 'get').mockReturnValue(3);
  for (const id of [2, 3]) {
    await wrapper.get('.viewer__navigation--next').trigger('click', { button: 0 });
    await settledAt(`/post/${id}?q=sample`);
  }
  history.go(-forward);
  await settledAt(`/post/${3 - forward}?q=sample`);
  const position = history.state.position;
  const go = vi.spyOn(history, 'go');
  await wrapper.get('.viewer__modal-close').trigger('click');
  await settledAt(results);
  expect(go).not.toHaveBeenCalled();
  expect(history.state.position).toBe(position);
  expect(wrapper.find('.app__image-modal-layer').exists()).toBe(false);
});
