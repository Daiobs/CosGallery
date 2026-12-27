import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RequestError } from '../api/http';
import { i18n } from '../locales';
import { useAppStore } from '../stores/app';
import type { CollectionSummary } from '../types/api';
import { useAuthStore } from '../stores/auth';
import { useCollectionsStore } from '../stores/collections';
import CollectionView from './CollectionView.vue';

const {
  routerPushMock,
  fetchCollectionsMock,
  fetchCollectionImagesMock,
  updateCollectionMock,
  deleteCollectionMock
} = vi.hoisted(() => ({
  routerPushMock: vi.fn(),
  fetchCollectionsMock: vi.fn(),
  fetchCollectionImagesMock: vi.fn(),
  updateCollectionMock: vi.fn(),
  deleteCollectionMock: vi.fn()
}));

vi.mock('vue-router', () => ({
  RouterLink: {
    props: { custom: Boolean, to: Object },
    template: '<slot v-if="custom" :href="\'/image/\' + to.params.id" /><a v-else><slot /></a>'
  },
  useRoute: () => ({ query: {} }),
  useRouter: () => ({
    push: routerPushMock
  })
}));

vi.mock('../api/gallery', () => ({
  addImageToCollection: vi.fn(),
  createCollection: vi.fn(),
  deleteCollection: deleteCollectionMock,
  fetchCollectionImages: fetchCollectionImagesMock,
  fetchCollections: fetchCollectionsMock,
  fetchImageCollections: vi.fn(),
  removeImageFromCollection: vi.fn(),
  saveImage: vi.fn(),
  unsaveImage: vi.fn(),
  updateCollection: updateCollectionMock
}));

function createCollection(slug: string, name: string, isDefault = false): CollectionSummary {
  return {
    id: isDefault ? 1 : Math.abs(slug.length * 17),
    slug,
    name,
    isDefault,
    itemCount: 0,
    coverImage: null,
    previewImages: [],
    createdAt: '2026-04-28T00:00:00.000Z',
    updatedAt: '2026-04-28T00:00:00.000Z'
  };
}

function createFeedItem(id: number) {
  return {
    id,
    folderId: 11,
    folderSlug: 'album',
    folderName: 'Album',
    folderPath: 'album',
    folderBreadcrumb: null,
    filename: `photo-${id}.jpg`,
    width: 1200,
    height: 1500,
    mediaType: 'image' as const,
    durationMs: null,
    isAnimated: false,
    thumbnailUrl: `/thumbnails/${id}.webp`,
    previewUrl: `/previews/${id}.webp`,
    sortTimestamp: 1_800_000_000_000 + id,
    takenAt: 1_800_000_000_000 + id,
    isSaved: true
  };
}

function useLocalCollectionsMode() {
  const authStore = useAuthStore();
  authStore.$patch({
    role: 'anonymous',
    authenticated: false,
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
}

function createViewStubs() {
  return {
    EmptyState: {
      props: ['title', 'description'],
      template: '<div data-test="empty-state"><h2>{{ title }}</h2><p>{{ description }}</p></div>'
    },
    ErrorState: {
      props: ['title', 'message'],
      template: '<div data-test="error-state"><h2>{{ title }}</h2><p>{{ message }}</p></div>'
    },
    FolderGrid: {
      props: ['items', 'columns', 'variant'],
      template: '<div data-test="folder-grid" :data-columns="columns" :data-variant="variant" :data-item-ids="items.map((entry) => entry.id).join(\',\')" />'
    },
    InfiniteLoader: {
      props: ['loading', 'hasMore'],
      emits: ['load-more'],
      template: '<button data-test="infinite-loader" :data-loading="String(loading)" :data-has-more="String(hasMore)" @click="$emit(\'load-more\')">Load more</button>'
    }
  };
}

describe('CollectionView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
    routerPushMock.mockReset();
    fetchCollectionsMock.mockReset();
    fetchCollectionImagesMock.mockReset();
    updateCollectionMock.mockReset();
    deleteCollectionMock.mockReset();
  });

  it('uses All saved as the default collection title and Collections as the back label', async () => {
    const collectionsStore = useCollectionsStore();
    collectionsStore.$patch({
      currentCollection: createCollection('saved', 'Saved', true),
      currentImages: [],
      loadingCollection: false,
      collectionError: null
    });
    vi.spyOn(collectionsStore, 'loadCollection').mockResolvedValue(undefined);

    const wrapper = mount(CollectionView, {
      props: {
        slug: 'saved'
      },
      global: {
        stubs: {
          EmptyState: {
            props: ['title', 'description'],
            template: '<div data-test="empty-state"><h2>{{ title }}</h2><p>{{ description }}</p></div>'
          },
          ErrorState: {
            template: '<div data-test="error-state" />'
          },
          FolderGrid: {
            props: ['columns', 'variant'],
            template: '<div data-test="folder-grid" :data-columns="columns" :data-variant="variant" />'
          },
          InfiniteLoader: {
            template: '<div data-test="infinite-loader" />'
          }
        }
      }
    });

    await flushPromises();

    expect(wrapper.text()).toContain('Collections');
    expect(wrapper.text()).toContain('All saved');
    expect(wrapper.text()).toContain('Use the bookmark action on any media entry to save it here.');
    expect(wrapper.find('.collection-page__menu-button').exists()).toBe(false);
  });

  it('renders collection items in a three-column portrait grid', async () => {
    const collectionsStore = useCollectionsStore();
    collectionsStore.$patch({
      currentCollection: createCollection('saved', 'Saved', true),
      currentImages: [createFeedItem(1)],
      loadingCollection: false,
      collectionError: null
    });
    vi.spyOn(collectionsStore, 'loadCollection').mockResolvedValue(undefined);

    const wrapper = mount(CollectionView, {
      props: {
        slug: 'saved'
      },
      global: {
        stubs: {
          EmptyState: {
            template: '<div data-test="empty-state" />'
          },
          ErrorState: {
            template: '<div data-test="error-state" />'
          },
          FolderGrid: {
            props: ['columns', 'variant'],
            template: '<div data-test="folder-grid" :data-columns="columns" :data-variant="variant" />'
          },
          InfiniteLoader: {
            template: '<div data-test="infinite-loader" />'
          }
        }
      }
    });

    await flushPromises();

    expect(wrapper.find('[data-test="folder-grid"]').attributes('data-columns')).toBe('three');
    expect(wrapper.find('[data-test="folder-grid"]').attributes('data-variant')).toBe('posts');
  });

  it('returns from a delete confirmation to the stable options button without deleting the collection', async () => {
    const collectionsStore = useCollectionsStore();
    collectionsStore.$patch({ currentCollection: createCollection('portraits', 'Portraits'), currentImages: [] });
    vi.spyOn(collectionsStore, 'loadCollection').mockResolvedValue(undefined);
    const remove = vi.spyOn(collectionsStore, 'deleteCollection').mockResolvedValue(undefined);
    const wrapper = mount(CollectionView, {
      attachTo: document.body,
      props: { slug: 'portraits' },
      global: { stubs: { FolderGrid: true, InfiniteLoader: true } },
    });
    await flushPromises();
    const opener = wrapper.get('.collection-page__menu-button');
    (opener.element as HTMLElement).focus();
    await opener.trigger('click'); await flushPromises();
    expect(document.activeElement).toBe(wrapper.get('.collection-action-sheet').element);
    await wrapper.get('.collection-action-sheet__item--danger').trigger('click'); await flushPromises();
    const dialog = wrapper.get('.collection-delete-dialog');
    expect(document.activeElement).toBe(dialog.element);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
    expect(document.activeElement).toBe(dialog.findAll('button')[1].element);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await flushPromises();
    expect(wrapper.find('[role=dialog]').exists()).toBe(false);
    expect(document.activeElement).toBe(opener.element);
    expect(remove).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('blocks rename/delete actions and hides mismatched collection details when store collection slug differs from route slug', async () => {
    const collectionsStore = useCollectionsStore();
    collectionsStore.$patch({
      currentCollection: createCollection('alpha', 'Alpha Collection'),
      currentImages: [createFeedItem(101)],
      loadingCollection: false,
      collectionError: null
    });
    vi.spyOn(collectionsStore, 'loadCollection').mockResolvedValue(undefined);
    const remove = vi.spyOn(collectionsStore, 'deleteCollection').mockResolvedValue(createCollection('beta', 'Beta Collection'));

    const wrapper = mount(CollectionView, {
      props: { slug: 'beta' },
      global: { stubs: { FolderGrid: true, InfiniteLoader: true } }
    });
    await flushPromises();

    expect(wrapper.find('.collection-page__title').text()).not.toContain('Alpha Collection');
    expect(wrapper.find('.collection-page__menu-button').exists()).toBe(false);
    expect(wrapper.find('[data-test="folder-grid"]').exists()).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('keeps all 24 saved cards after automatic page 2 fails and retries only that page on demand', async () => {
    i18n.global.locale.value = 'zh';
    const collection = { ...createCollection('saved', 'Saved', true), itemCount: 25 };
    const items = Array.from({ length: 25 }, (_, i) => createFeedItem(i + 1));
    const firstPage = items.slice(0, 24);
    let finishRetry!: (value: unknown) => void;
    fetchCollectionsMock.mockResolvedValue({ items: [collection] });
    fetchCollectionImagesMock
      .mockResolvedValueOnce({ collection, items: firstPage, page: 1, limit: 24, total: 25, hasMore: true })
      .mockRejectedValueOnce(new RequestError('Unavailable', 503))
      .mockImplementationOnce(() => new Promise((resolve) => { finishRetry = resolve; }));

    // Keep the real InfiniteLoader at the end of the grid, including its post-update recheck.
    let intersect!: () => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) {
        intersect = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      observe() {}
      disconnect() {}
    });
    const wrapper = mount(CollectionView, {
      props: { slug: 'saved' },
      global: { stubs: { ResilientImage: { inheritAttrs: false, props: ['alt'], template: '<img :alt="alt" />' } } }
    });
    try {
      const cards = () => wrapper.findAll('a img').map((image) => image.attributes('alt'));
      const names = firstPage.map((item) => item.filename);
      await flushPromises();
      expect(cards()).toEqual(names);
      const firstCard = wrapper.get('a img').element;
      intersect();
      await flushPromises();
      const store = useCollectionsStore();
      expect(store.currentImages).toHaveLength(24);
      expect(store.currentPage).toBe(2);
      expect(fetchCollectionImagesMock.mock.calls).toEqual([['saved', 1, 24], ['saved', 2, 24]]);
      const visible = {
        title: wrapper.element.querySelector('h1')?.textContent ?? null,
        back: wrapper.element.querySelector('.collection-page__back-link')?.textContent ?? null,
        cards: cards().length,
        retry: wrapper.element.querySelector('[role="alert"] button')?.textContent ?? null
      };
      expect(visible, JSON.stringify(visible)).toEqual({ title: '全部收藏', back: '合集', cards: 24, retry: '重试' });
      expect(cards()).toEqual(names);
      expect(wrapper.get('a img').element).toBe(firstCard);
      expect(wrapper.get('[role="alert"]').text()).toContain('加载更多失败');
      expect(wrapper.text()).not.toContain('你已经看到最新内容了');
      expect(wrapper.text()).not.toContain('全部收藏为空');
      expect(wrapper.find('.collection-page__menu-button').exists()).toBe(false);

      const retry = wrapper.get('[role="alert"] button');
      await Promise.all([retry.trigger('click'), retry.trigger('click')]);
      await flushPromises();
      expect(cards()).toEqual(names);
      expect(wrapper.text()).toContain('正在加载更多');
      expect(fetchCollectionImagesMock).toHaveBeenCalledTimes(3);
      finishRetry({ collection, items: items.slice(24), page: 2, limit: 24, total: 25, hasMore: false });
      await flushPromises();
      expect(fetchCollectionImagesMock.mock.calls).toEqual([['saved', 1, 24], ['saved', 2, 24], ['saved', 2, 24]]);
      expect(cards()).toEqual(items.map((item) => item.filename));
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
      expect(wrapper.text()).toContain('你已经看到最新内容了');
    } finally {
      wrapper.unmount();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    [401, undefined], [403, undefined], [404, undefined], [503, { code: 'AUTH_CONFIG_CORRUPT' }]
  ] as const)('does not show stale cards or retry after access or collection loss (%i)', async (status, payload) => {
    const collection = createCollection('alpha', 'Alpha');
    fetchCollectionsMock.mockResolvedValue({ items: [collection] });
    fetchCollectionImagesMock
      .mockResolvedValueOnce({ collection, items: [createFeedItem(1)], hasMore: true })
      .mockRejectedValueOnce(new RequestError('Unavailable', status, payload));
    const wrapper = mount(CollectionView, { props: { slug: 'alpha' }, global: { stubs: createViewStubs() } });
    await flushPromises();
    await wrapper.get('[data-test="infinite-loader"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="error-state"]').text()).toContain('Unavailable');
    expect(wrapper.find('[data-test="folder-grid"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Alpha');
    expect(wrapper.find('button').exists()).toBe(false);
    wrapper.unmount();
  });

  it('allows another attempt after a second failure and drops the retry when access is revoked', async () => {
    const collection = createCollection('alpha', 'Alpha');
    fetchCollectionsMock.mockResolvedValue({ items: [collection] });
    fetchCollectionImagesMock
      .mockResolvedValueOnce({ collection, items: [createFeedItem(1)], hasMore: true })
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'));
    const wrapper = mount(CollectionView, { props: { slug: 'alpha' }, global: { stubs: createViewStubs() } });
    await flushPromises();
    await wrapper.get('[data-test="infinite-loader"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="alert"] button').text()).toBe('Retry');
    await wrapper.get('[role="alert"] button').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="alert"] button').text()).toBe('Retry');
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-item-ids')).toBe('1');
    expect(fetchCollectionImagesMock.mock.calls.map(([, page]) => page)).toEqual([1, 2, 2]);
    useAuthStore().$patch({ capabilities: { canUseSharedCollections: false, canUseLocalCollections: false } });
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="folder-grid"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Alpha');
    wrapper.unmount();
  });

  it('keeps initial errors, empty collections and unavailable storage distinct from a failed next page', async () => {
    const collection = createCollection('beta', 'Beta');
    fetchCollectionsMock.mockResolvedValue({ items: [collection] });
    fetchCollectionImagesMock
      .mockRejectedValueOnce(new RequestError('Unavailable', 503))
      .mockResolvedValueOnce({ collection, items: [], hasMore: false });
    const wrapper = mount(CollectionView, { props: { slug: 'alpha' }, global: { stubs: createViewStubs() } });
    await flushPromises();
    expect(wrapper.get('[data-test="error-state"]').text()).toContain('Unavailable');
    expect(wrapper.find('[data-test="empty-state"]').exists()).toBe(false);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    await wrapper.setProps({ slug: 'beta' });
    await flushPromises();
    expect(wrapper.get('[data-test="empty-state"]').text()).toContain('Beta is empty');
    expect(wrapper.find('[data-test="error-state"]').exists()).toBe(false);
    useAppStore().$patch({ stats: { storage: { available: false, reason: 'Offline disk' } } });
    await flushPromises();
    expect(wrapper.get('[data-test="empty-state"]').text()).toContain('Offline disk');
    expect(wrapper.find('button').exists()).toBe(false);
    wrapper.unmount();
  });

  it('keeps fast collection B intact when slow collection A resolves late, and paginates only B', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const alpha = createCollection('alpha', 'Alpha Collection');
    const beta = createCollection('beta', 'Beta Collection');
    fetchCollectionsMock.mockResolvedValue({ items: [saved, alpha, beta] });

    let resolveAlpha!: (value: unknown) => void;
    fetchCollectionImagesMock.mockImplementation((slug: string, page: number) => {
      if (slug === 'alpha' && page === 1) {
        return new Promise((resolve) => {
          resolveAlpha = resolve;
        });
      }
      if (slug === 'beta' && page === 1) {
        return Promise.resolve({
          collection: beta,
          items: [createFeedItem(201)],
          page: 1,
          limit: 24,
          total: 2,
          hasMore: true
        });
      }
      if (slug === 'beta' && page === 2) {
        return Promise.resolve({
          collection: beta,
          items: [createFeedItem(202)],
          page: 2,
          limit: 24,
          total: 2,
          hasMore: false
        });
      }
      throw new Error(`Unexpected fetchCollectionImages(${slug}, ${page})`);
    });

    const wrapper = mount(CollectionView, {
      props: { slug: 'alpha' },
      global: { stubs: createViewStubs() }
    });
    await vi.waitFor(() => expect(resolveAlpha).toBeTypeOf('function'));

    await wrapper.setProps({ slug: 'beta' });
    await flushPromises();

    expect(wrapper.get('.collection-page__title').text()).toBe('Beta Collection');
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-item-ids')).toBe('201');

    // Stale A resolves late after B already finished
    resolveAlpha({
      collection: alpha,
      items: [createFeedItem(101)],
      page: 1,
      limit: 24,
      total: 2,
      hasMore: true
    });
    await flushPromises();

    expect(wrapper.get('.collection-page__title').text()).toBe('Beta Collection');
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-item-ids')).toBe('201');
    expect(wrapper.find('[data-test="error-state"]').exists()).toBe(false);

    // Load more paginates B page 2 and never merges A
    await wrapper.get('[data-test="infinite-loader"]').trigger('click');
    await flushPromises();

    expect(fetchCollectionImagesMock).toHaveBeenCalledWith('beta', 2, 24);
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-item-ids')).toBe('201,202');
    wrapper.unmount();
  });

  it('ignores slow A failure and slow A loadMore after switching to B in mounted view', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const alpha = createCollection('alpha', 'Alpha Collection');
    const beta = createCollection('beta', 'Beta Collection');
    fetchCollectionsMock.mockResolvedValue({ items: [saved, alpha, beta] });

    let resolveAlphaPage2!: (value: unknown) => void;
    let resolveBetaPage1!: (value: unknown) => void;
    fetchCollectionImagesMock.mockImplementation((slug: string, page: number) => {
      if (slug === 'alpha' && page === 1) {
        return Promise.resolve({
          collection: alpha,
          items: [createFeedItem(101)],
          page: 1,
          limit: 24,
          total: 2,
          hasMore: true
        });
      }
      if (slug === 'alpha' && page === 2) {
        return new Promise((resolve) => {
          resolveAlphaPage2 = resolve;
        });
      }
      if (slug === 'beta' && page === 1) {
        return new Promise((resolve) => {
          resolveBetaPage1 = resolve;
        });
      }
      throw new Error(`Unexpected fetchCollectionImages(${slug}, ${page})`);
    });

    const wrapper = mount(CollectionView, {
      props: { slug: 'alpha' },
      global: { stubs: createViewStubs() }
    });
    await flushPromises();

    expect(wrapper.get('.collection-page__title').text()).toBe('Alpha Collection');
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-item-ids')).toBe('101');

    // Trigger A's page 2 loadMore, then switch to slow B
    await wrapper.get('[data-test="infinite-loader"]').trigger('click');
    await vi.waitFor(() => expect(resolveAlphaPage2).toBeTypeOf('function'));

    await wrapper.setProps({ slug: 'beta' });
    await vi.waitFor(() => expect(resolveBetaPage1).toBeTypeOf('function'));

    // A's page 2 arrives while B is still loading
    resolveAlphaPage2({
      collection: alpha,
      items: [createFeedItem(102)],
      page: 2,
      limit: 24,
      total: 2,
      hasMore: false
    });
    await flushPromises();

    expect(wrapper.find('[data-test="folder-grid"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Loading collection...');

    // Now B resolves
    resolveBetaPage1({
      collection: beta,
      items: [createFeedItem(201)],
      page: 1,
      limit: 24,
      total: 1,
      hasMore: false
    });
    await flushPromises();

    expect(wrapper.get('.collection-page__title').text()).toBe('Beta Collection');
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-item-ids')).toBe('201');
    expect(wrapper.find('[data-test="error-state"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('ignores slow A rejection while B is loading so B error state is never polluted', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const alpha = createCollection('alpha', 'Alpha Collection');
    const beta = createCollection('beta', 'Beta Collection');
    fetchCollectionsMock.mockResolvedValue({ items: [saved, alpha, beta] });

    let rejectAlpha!: (reason?: unknown) => void;
    let resolveBeta!: (value: unknown) => void;
    fetchCollectionImagesMock.mockImplementation((slug: string) => {
      if (slug === 'alpha') {
        return new Promise((_resolve, reject) => {
          rejectAlpha = reject;
        });
      }
      if (slug === 'beta') {
        return new Promise((resolve) => {
          resolveBeta = resolve;
        });
      }
      throw new Error(`Unexpected slug ${slug}`);
    });

    const wrapper = mount(CollectionView, {
      props: { slug: 'alpha' },
      global: { stubs: createViewStubs() }
    });
    await vi.waitFor(() => expect(rejectAlpha).toBeTypeOf('function'));

    await wrapper.setProps({ slug: 'beta' });
    await vi.waitFor(() => expect(resolveBeta).toBeTypeOf('function'));

    rejectAlpha(new Error('Alpha load failed'));
    await flushPromises();

    expect(wrapper.find('[data-test="error-state"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Loading collection...');

    resolveBeta({
      collection: beta,
      items: [createFeedItem(205)],
      page: 1,
      limit: 24,
      total: 1,
      hasMore: false
    });
    await flushPromises();

    expect(wrapper.find('[data-test="error-state"]').exists()).toBe(false);
    expect(wrapper.get('.collection-page__title').text()).toBe('Beta Collection');
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-item-ids')).toBe('205');
    wrapper.unmount();
  });

  it('disables and blocks rename/delete during loading or mismatch, names target explicitly in dialogs, and submits exact matching slug', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const beta = createCollection('beta', 'Beta Collection');
    const renamedBeta = createCollection('beta', 'Beta Renamed');
    fetchCollectionsMock.mockResolvedValue({ items: [saved, beta] });
    fetchCollectionImagesMock.mockResolvedValue({
      collection: beta,
      items: [createFeedItem(201)],
      page: 1,
      limit: 24,
      total: 1,
      hasMore: false
    });
    updateCollectionMock.mockResolvedValue({ ok: true, collection: renamedBeta });
    deleteCollectionMock.mockResolvedValue({ ok: true, collection: renamedBeta });

    const collectionsStore = useCollectionsStore();
    const wrapper = mount(CollectionView, {
      props: { slug: 'beta' },
      global: { stubs: createViewStubs() }
    });
    await flushPromises();

    // 1. While loadingCollection is true, menu button is disabled and clicking does not open actions.
    collectionsStore.$patch({ loadingCollection: true });
    await flushPromises();
    const menuButton = wrapper.get('.collection-page__menu-button');
    expect(menuButton.attributes('disabled')).toBeDefined();
    await menuButton.trigger('click');
    await flushPromises();
    expect(wrapper.find('.collection-action-sheet').exists()).toBe(false);

    // 2. Restore ready state, open Edit dialog, verify explicit target name, then test loading & mismatch blocks.
    collectionsStore.$patch({ loadingCollection: false });
    await flushPromises();
    await menuButton.trigger('click');
    await flushPromises();
    await wrapper.findAll('.collection-action-sheet__item')[1].trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-test="edit-collection-target"]').text()).toBe('Beta Collection');
    await wrapper.get('.collection-edit-dialog__input').setValue('Beta Renamed');

    // During loading: submit button disabled and form submit refused
    collectionsStore.$patch({ loadingCollection: true });
    await flushPromises();
    expect(wrapper.get('.collection-edit-dialog__done').attributes('disabled')).toBeDefined();
    await wrapper.get('.collection-edit-dialog__form').trigger('submit');
    await flushPromises();
    expect(updateCollectionMock).not.toHaveBeenCalled();

    // During store mismatch: submit button disabled and form submit refused
    collectionsStore.$patch((state) => {
      state.loadingCollection = false;
      state.currentCollection = createCollection('alpha', 'Alpha Collection');
    });
    await flushPromises();
    expect(wrapper.get('.collection-edit-dialog__done').attributes('disabled')).toBeDefined();
    await wrapper.get('.collection-edit-dialog__form').trigger('submit');
    await flushPromises();
    expect(updateCollectionMock).not.toHaveBeenCalled();

    // Restore matched Beta and submit rename -> exact slug 'beta' sent
    collectionsStore.$patch((state) => {
      state.currentCollection = beta;
    });
    await flushPromises();
    expect(wrapper.get('.collection-edit-dialog__done').attributes('disabled')).toBeUndefined();
    await wrapper.get('.collection-edit-dialog__form').trigger('submit');
    await flushPromises();

    expect(updateCollectionMock).toHaveBeenCalledExactlyOnceWith('beta', 'Beta Renamed');
    expect(wrapper.get('.collection-page__title').text()).toBe('Beta Renamed');

    // 3. Open Delete dialog -> explicitly names 'Beta Renamed'; loading/mismatch disables & blocks confirm; matched confirm deletes exact slug 'beta'
    await wrapper.get('.collection-page__menu-button').trigger('click');
    await flushPromises();
    await wrapper.get('.collection-action-sheet__item--danger').trigger('click');
    await flushPromises();

    const deleteDialog = wrapper.get('.collection-delete-dialog');
    expect(deleteDialog.get('[data-test="delete-collection-target"]').text()).toBe('Beta Renamed');
    expect(deleteDialog.text()).toContain('Beta Renamed');

    collectionsStore.$patch({ loadingCollection: true });
    await flushPromises();
    const deleteConfirmBtn = deleteDialog.get('.collection-delete-dialog__action--danger');
    expect(deleteConfirmBtn.attributes('disabled')).toBeDefined();
    await deleteConfirmBtn.trigger('click');
    await flushPromises();
    expect(deleteCollectionMock).not.toHaveBeenCalled();

    collectionsStore.$patch((state) => {
      state.loadingCollection = false;
      state.currentCollection = createCollection('alpha', 'Alpha Collection');
    });
    await flushPromises();
    expect(deleteConfirmBtn.attributes('disabled')).toBeDefined();
    await deleteConfirmBtn.trigger('click');
    await flushPromises();
    expect(deleteCollectionMock).not.toHaveBeenCalled();

    collectionsStore.$patch((state) => {
      state.currentCollection = renamedBeta;
    });
    await flushPromises();
    fetchCollectionsMock.mockResolvedValue({ items: [saved] });
    await deleteConfirmBtn.trigger('click');
    await flushPromises();

    expect(deleteCollectionMock).toHaveBeenCalledExactlyOnceWith('beta');
    expect(routerPushMock).toHaveBeenCalledWith({ name: 'collections' });
    wrapper.unmount();
  });

  it('closes dialogs and handles auth/identity change, default saved protection, local mode, and unmount/re-enter cleanly', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const alpha = createCollection('alpha', 'Alpha Collection');
    fetchCollectionsMock.mockResolvedValue({ items: [saved, alpha] });

    let resolveAlphaShared!: (value: unknown) => void;
    fetchCollectionImagesMock.mockImplementation((slug: string) => {
      if (slug === 'alpha') {
        return new Promise((resolve) => {
          resolveAlphaShared = resolve;
        });
      }
      if (slug === 'saved') {
        return Promise.resolve({
          collection: saved,
          items: [createFeedItem(1)],
          page: 1,
          limit: 24,
          total: 1,
          hasMore: false
        });
      }
      throw new Error(`Unexpected slug ${slug}`);
    });

    const collectionsStore = useCollectionsStore();
    const authStore = useAuthStore();

    // 1. Mount on alpha -> unmount while in flight -> stale response dropped -> re-enter works cleanly
    const firstWrapper = mount(CollectionView, {
      props: { slug: 'alpha' },
      global: { stubs: createViewStubs() }
    });
    await vi.waitFor(() => expect(resolveAlphaShared).toBeTypeOf('function'));
    firstWrapper.unmount();

    resolveAlphaShared({
      collection: alpha,
      items: [createFeedItem(101)],
      page: 1,
      limit: 24,
      total: 1,
      hasMore: false
    });
    await flushPromises();
    expect(collectionsStore.currentCollection).toBeNull();
    expect(collectionsStore.currentImages).toEqual([]);

    // 2. Re-enter alpha, open delete dialog, then switch auth to local mode -> dialog closes and local collection loads
    useLocalCollectionsMode();
    await collectionsStore.initialize(true);
    await collectionsStore.createAndAdd('Alpha', createFeedItem(501));

    // Switch back to shared mode before mounting
    authStore.$patch({
      role: 'admin',
      authenticated: true,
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
    collectionsStore.resetForRebuild();
    fetchCollectionImagesMock.mockResolvedValueOnce({
      collection: alpha,
      items: [createFeedItem(101)],
      page: 1,
      limit: 24,
      total: 1,
      hasMore: false
    });

    const wrapper = mount(CollectionView, {
      props: { slug: 'alpha' },
      global: { stubs: createViewStubs() }
    });
    await flushPromises();

    expect(wrapper.get('.collection-page__title').text()).toBe('Alpha Collection');
    await wrapper.get('.collection-page__menu-button').trigger('click');
    await flushPromises();
    await wrapper.get('.collection-action-sheet__item--danger').trigger('click');
    await flushPromises();
    expect(wrapper.find('.collection-delete-dialog').exists()).toBe(true);

    // Auth switches from shared to local anonymous mode while dialog is open
    useLocalCollectionsMode();
    await flushPromises();

    expect(wrapper.find('.collection-delete-dialog').exists()).toBe(false);
    expect(wrapper.get('.collection-page__title').text()).toBe('Alpha');
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-item-ids')).toBe('501');

    // Local mode rename & delete work without hitting shared APIs
    await wrapper.get('.collection-page__menu-button').trigger('click');
    await flushPromises();
    await wrapper.findAll('.collection-action-sheet__item')[1].trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="edit-collection-target"]').text()).toBe('Alpha');
    await wrapper.get('.collection-edit-dialog__input').setValue('Alpha Local');
    await wrapper.get('.collection-edit-dialog__form').trigger('submit');
    await flushPromises();
    expect(wrapper.get('.collection-page__title').text()).toBe('Alpha Local');
    expect(updateCollectionMock).not.toHaveBeenCalled();

    // Switching to default 'saved' collection hides management controls
    await wrapper.setProps({ slug: 'saved' });
    await flushPromises();
    expect(wrapper.get('.collection-page__title').text()).toBe('All saved');
    expect(wrapper.find('.collection-page__menu-button').exists()).toBe(false);
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-item-ids')).toBe('501');

    // Revoking collection access clears active collection cleanly
    authStore.$patch({
      enabled: true,
      authenticated: false,
      accessMode: 'password',
      capabilities: {
        canManageLibrary: false,
        canDeleteMedia: false,
        canAccessSettings: false,
        canUseSharedLikes: false,
        canUseLocalFavorites: false,
        canUseSharedCollections: false,
        canUseLocalCollections: false
      }
    });
    await flushPromises();
    expect(collectionsStore.currentCollection).toBeNull();
    expect(collectionsStore.currentImages).toEqual([]);
    wrapper.unmount();
  });

  it('closes open dialogs on route switch, ignores late A loadMore failure, and does not hijack navigation when in-flight delete resolves after switching to B', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const alpha = createCollection('alpha', 'Alpha Collection');
    const beta = createCollection('beta', 'Beta Collection');
    fetchCollectionsMock.mockResolvedValue({ items: [saved, alpha, beta] });

    let rejectAlphaPage2!: (reason?: unknown) => void;
    let resolveDeleteAlpha!: (value: unknown) => void;
    fetchCollectionImagesMock.mockImplementation((slug: string, page: number) => {
      if (slug === 'alpha' && page === 1) {
        return Promise.resolve({
          collection: alpha,
          items: [createFeedItem(101)],
          page: 1,
          limit: 24,
          total: 2,
          hasMore: true
        });
      }
      if (slug === 'alpha' && page === 2) {
        return new Promise((_resolve, reject) => {
          rejectAlphaPage2 = reject;
        });
      }
      if (slug === 'beta' && page === 1) {
        return Promise.resolve({
          collection: beta,
          items: [createFeedItem(201)],
          page: 1,
          limit: 24,
          total: 1,
          hasMore: false
        });
      }
      throw new Error(`Unexpected fetchCollectionImages(${slug}, ${page})`);
    });
    deleteCollectionMock.mockImplementation(() => new Promise((resolve) => {
      resolveDeleteAlpha = resolve;
    }));

    const wrapper = mount(CollectionView, {
      props: { slug: 'alpha' },
      global: { stubs: createViewStubs() }
    });
    await flushPromises();

    // 1. Trigger A page 2 loadMore, then switch to B -> A page 2 rejects late without polluting B
    await wrapper.get('[data-test="infinite-loader"]').trigger('click');
    await vi.waitFor(() => expect(rejectAlphaPage2).toBeTypeOf('function'));
    await wrapper.setProps({ slug: 'beta' });
    await flushPromises();
    rejectAlphaPage2(new Error('Alpha page 2 failed'));
    await flushPromises();

    expect(wrapper.find('[data-test="error-state"]').exists()).toBe(false);
    expect(wrapper.get('.collection-page__title').text()).toBe('Beta Collection');
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-item-ids')).toBe('201');

    // 2. Switch back to A, open Delete dialog, switch to B before confirming -> dialog closes, nothing deleted
    await wrapper.setProps({ slug: 'alpha' });
    await flushPromises();
    await wrapper.get('.collection-page__menu-button').trigger('click');
    await flushPromises();
    await wrapper.get('.collection-action-sheet__item--danger').trigger('click');
    await flushPromises();
    expect(wrapper.find('.collection-delete-dialog').exists()).toBe(true);

    await wrapper.setProps({ slug: 'beta' });
    await flushPromises();
    expect(wrapper.find('.collection-delete-dialog').exists()).toBe(false);
    expect(deleteCollectionMock).not.toHaveBeenCalled();

    // 3. Switch back to A, confirm delete (in-flight), switch to B before delete resolves -> B stays intact and router does NOT redirect
    await wrapper.setProps({ slug: 'alpha' });
    await flushPromises();
    await wrapper.get('.collection-page__menu-button').trigger('click');
    await flushPromises();
    await wrapper.get('.collection-action-sheet__item--danger').trigger('click');
    await flushPromises();
    await wrapper.get('.collection-delete-dialog__action--danger').trigger('click');
    await vi.waitFor(() => expect(resolveDeleteAlpha).toBeTypeOf('function'));

    await wrapper.setProps({ slug: 'beta' });
    await flushPromises();

    fetchCollectionsMock.mockResolvedValue({ items: [saved, beta] });
    resolveDeleteAlpha({ ok: true, collection: alpha });
    await flushPromises();

    expect(deleteCollectionMock).toHaveBeenCalledExactlyOnceWith('alpha');
    expect(routerPushMock).not.toHaveBeenCalled();
    expect(wrapper.get('.collection-page__title').text()).toBe('Beta Collection');
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-item-ids')).toBe('201');
    wrapper.unmount();
  });
});
