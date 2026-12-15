import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';

vi.mock('../api/smart-collections', () => ({
  fetchSmartCollections: vi.fn(),
  fetchSmartCollection: vi.fn(),
  fetchSmartCollectionPosts: vi.fn(),
  previewSmartCollectionFilter: vi.fn(),
  createSmartCollection: vi.fn(),
  updateSmartCollection: vi.fn(),
  deleteSmartCollection: vi.fn(),
  reorderSmartCollections: vi.fn()
}));

vi.mock('../api/work-tags', () => ({
  fetchWorkTags: vi.fn(),
  fetchWorkAssignedTags: vi.fn(),
  createWorkTag: vi.fn(),
  updateWorkTag: vi.fn(),
  updateWorkTagAlias: vi.fn(),
  deleteWorkTag: vi.fn(),
  mergeWorkTags: vi.fn(),
  attachWorkTags: vi.fn(),
  detachWorkTag: vi.fn(),
  fetchWorkTagAutoSettings: vi.fn(),
  updateWorkTagAutoSettings: vi.fn(),
  seedBuiltinWorkTags: vi.fn(),
  previewAutoTagWorks: vi.fn(),
  executeAutoTagWorks: vi.fn(),
  clearAutoTaggedWorks: vi.fn()
}));

vi.mock('../api/gallery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/gallery')>();
  return {
    ...actual,
    fetchCosGalleryCreators: vi.fn().mockResolvedValue({ items: [], page: 1, limit: 20, total: 0, hasMore: false }),
    fetchExplore: vi.fn().mockResolvedValue({ items: [], page: 1, limit: 36, total: 0, hasMore: false }),
    fetchFolders: vi.fn().mockResolvedValue([]),
    searchMedia: vi.fn().mockResolvedValue({ items: [], page: 1, limit: 36, total: 0, hasMore: false })
  };
});

import SmartCollectionsView from './SmartCollectionsView.vue';
import SmartCollectionDetailView from './SmartCollectionDetailView.vue';
import ExploreView from './ExploreView.vue';
import {
  createSmartCollection,
  deleteSmartCollection,
  fetchSmartCollectionPosts,
  fetchSmartCollections,
  previewSmartCollectionFilter,
  reorderSmartCollections,
  updateSmartCollection
} from '../api/smart-collections';
import { fetchWorkTags } from '../api/work-tags';
import { fetchCosGalleryCreators, fetchExplore, fetchFolders, searchMedia } from '../api/gallery';
import { useAuthStore } from '../stores/auth';
import enLocale from '../locales/en.json';
import zhLocale from '../locales/zh.json';
import esLocale from '../locales/es.json';
import type { FeedItem, SmartCollectionSummary, WorkTagDefinitionSummary } from '../types/api';

const starlightTag: WorkTagDefinitionSummary = {
  id: 11,
  namespace: 'theme',
  slug: 'theme:starlight',
  displayName: 'Starlight',
  normalizedName: 'starlight',
  impliedTagId: null,
  isPinned: true,
  pinnedOrder: 1,
  isBuiltin: false,
  workCount: 5,
  aliases: []
};

const draftTag: WorkTagDefinitionSummary = {
  id: 12,
  namespace: 'general',
  slug: 'general:draft',
  displayName: 'Draft',
  normalizedName: 'draft',
  impliedTagId: null,
  isPinned: false,
  pinnedOrder: 0,
  isBuiltin: false,
  workCount: 2,
  aliases: []
};

const sampleSc1: SmartCollectionSummary = {
  id: 1,
  slug: 'starlight-video',
  name: 'Starlight Video',
  description: 'Dynamic video filter',
  filter: { tagAll: [11], tagExclude: [12], hasVideo: true, contentRating: 'R18' },
  sortOrder: 0,
  isPinned: true,
  itemCount: 4,
  emptyRule: false,
  previewImages: [
    { postId: 301, thumbnailUrl: '/thumbnails/a.webp', mediaType: 'image' },
    { postId: 302, thumbnailUrl: '/thumbnails/b.webp', mediaType: 'image' }
  ],
  resolvedTags: [
    { id: 11, namespace: 'theme', slug: 'theme:starlight', displayName: 'Starlight' },
    { id: 12, namespace: 'general', slug: 'general:draft', displayName: 'Draft' }
  ],
  resolvedCreators: [],
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:00:00.000Z'
};

const sampleSc2: SmartCollectionSummary = {
  id: 2,
  slug: 'sc-2',
  name: '空规则合集',
  description: null,
  filter: {},
  sortOrder: 1,
  isPinned: false,
  itemCount: 0,
  emptyRule: true,
  previewImages: [],
  resolvedTags: [],
  resolvedCreators: [],
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:00:00.000Z'
};

const sampleSc3: SmartCollectionSummary = {
  ...sampleSc1,
  id: 3,
  slug: 'pinned-second',
  name: 'Pinned Second',
  filter: { tagAny: [11], creatorIds: [1] },
  sortOrder: 1,
  isPinned: true,
  itemCount: 2,
  resolvedCreators: [{ id: 1, canonicalName: 'Synth Alpha' }]
};

const sampleFeedItem: FeedItem = {
  id: 301,
  folderId: 10,
  folderSlug: 'synth-alpha',
  folderName: 'Synth Alpha',
  filename: '001.jpg',
  caption: 'Alpha Starlight Set',
  mediaType: 'image',
  postType: 'carousel',
  itemCount: 3,
  width: 800,
  height: 1200,
  thumbnailUrl: '/thumbnails/a.webp',
  previewUrl: '/previews/a.webp',
  originalUrl: '/api/originals/401',
  sortTimestamp: 3000,
  takenAt: null,
  mediaItems: []
};

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'home', component: { template: '<div />' } },
      { path: '/post/:id', name: 'image', component: { template: '<div />' } },
      { path: '/explore', name: 'explore', component: ExploreView },
      { path: '/work-tags', name: 'work-tags', component: { template: '<div />' } },
      { path: '/smart-collections', name: 'smart-collections', component: SmartCollectionsView },
      {
        path: '/smart-collections/:slug',
        name: 'smart-collection-detail',
        component: SmartCollectionDetailView,
        props: true
      }
    ]
  });
}

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
}

describe('Wave 1B PR-3: SmartCollectionsView, SmartCollectionDetailView & Explore Save-as-Smart-Collection', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      }
    );
    vi.mocked(fetchWorkTags).mockResolvedValue({
      items: [starlightTag, draftTag],
      pinnedItems: [starlightTag],
      countsByNamespace: { ip: 0, character: 0, costume: 1, theme: 1, general: 1 }
    });
    vi.mocked(fetchCosGalleryCreators).mockResolvedValue({ items: [], page: 1, limit: 20, total: 0, hasMore: false });
    vi.mocked(fetchExplore).mockResolvedValue({ items: [], page: 1, limit: 36, total: 0, hasMore: false });
    vi.mocked(fetchFolders).mockResolvedValue([]);
    vi.mocked(searchMedia).mockResolvedValue({ items: [], page: 1, limit: 36, total: 0, hasMore: false });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders list cards with mosaic, counts, rule chips, emptyRule badge, and supports create/preview/pin/reorder/delete', async () => {
    vi.useFakeTimers();
    const router = makeRouter();
    await router.push('/smart-collections');
    await router.isReady();

    vi.mocked(fetchSmartCollections).mockResolvedValue({ items: [sampleSc1, sampleSc3, sampleSc2] });
    vi.mocked(previewSmartCollectionFilter).mockResolvedValue({
      itemCount: 7,
      emptyRule: false,
      previewImages: [{ postId: 301, thumbnailUrl: '/thumbnails/a.webp', mediaType: 'image' }],
      filter: { hasVideo: true }
    });
    vi.mocked(createSmartCollection).mockResolvedValue({
      collection: { ...sampleSc1, id: 4, slug: 'new-video-set', name: 'New Video Set' }
    });
    vi.mocked(updateSmartCollection).mockResolvedValue({
      collection: { ...sampleSc1, isPinned: false }
    });
    vi.mocked(reorderSmartCollections).mockResolvedValue({
      items: [sampleSc3, sampleSc1, sampleSc2]
    });
    vi.mocked(deleteSmartCollection).mockResolvedValue({ deleted: true, id: 2 });

    const wrapper = mount(SmartCollectionsView, { global: { plugins: [router] } });
    await flushPromises();

    // Cards & emptyRule badge rendered
    expect(wrapper.find('[data-test="sc-card-starlight-video"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="sc-count-starlight-video"]').text()).toContain('4');
    expect(wrapper.find('[data-test="sc-card-sc-2"] [data-test="smart-collection-empty-rule"]').exists()).toBe(true);

    // Move pinned item down (swaps pinned items [1, 3] -> [3, 1, 2])
    await wrapper.get('[data-test="sc-move-down-starlight-video"]').trigger('click');
    await flushPromises();
    expect(reorderSmartCollections).toHaveBeenCalledWith([3, 1, 2]);

    // Toggle pin
    await wrapper.get('[data-test="sc-pin-starlight-video"]').trigger('click');
    await flushPromises();
    expect(updateSmartCollection).toHaveBeenCalledWith(1, { isPinned: false });

    // Create modal + debounced live preview
    await wrapper.get('[data-test="sc-create-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="smart-collection-editor-modal"]').exists()).toBe(true);
    await wrapper.get('[data-test="sc-editor-name"]').setValue('New Video Set');
    await wrapper.get('[data-test="sc-editor-video-yes"]').trigger('click');
    await vi.advanceTimersByTimeAsync(220);
    await flushPromises();
    expect(previewSmartCollectionFilter).toHaveBeenCalledWith({ hasVideo: true });
    expect(wrapper.get('[data-test="sc-editor-preview-count"]').text()).toContain('7');

    await wrapper.get('[data-test="sc-editor-submit"]').trigger('click');
    await flushPromises();
    expect(createSmartCollection).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'New Video Set',
        filter: { hasVideo: true }
      })
    );

    // Inline delete confirmation
    await wrapper.get('[data-test="sc-delete-sc-2"]').trigger('click');
    await wrapper.get('[data-test="sc-delete-confirm-btn"]').trigger('click');
    await flushPromises();
    expect(deleteSmartCollection).toHaveBeenCalledWith(2);

    wrapper.unmount();
  });

  it('renders SmartCollectionDetailView with paginated posts, Explore link only when compatible, and delete redirect', async () => {
    const router = makeRouter();
    await router.push('/smart-collections/starlight-video');
    await router.isReady();

    vi.mocked(fetchSmartCollectionPosts).mockResolvedValueOnce({
      collection: sampleSc1,
      items: [sampleFeedItem],
      page: 1,
      limit: 36,
      total: 1,
      hasMore: false
    });
    vi.mocked(deleteSmartCollection).mockResolvedValueOnce({ deleted: true, id: 1 });

    const wrapper = mount(SmartCollectionDetailView, {
      props: { slug: 'starlight-video' },
      global: { plugins: [router] }
    });
    await flushPromises();

    expect(wrapper.get('[data-test="sc-detail-title"]').text()).toBe('Starlight Video');
    expect(wrapper.get('[data-test="sc-detail-count"]').text()).toContain('1');
    // Explore-compatible filter -> Open in Explore button present with resolved slugs
    const exploreLink = wrapper.find('[data-test="sc-detail-open-explore"]');
    expect(exploreLink.exists()).toBe(true);
    expect(exploreLink.attributes('href')).toContain('tags=theme:starlight');
    expect(exploreLink.attributes('href')).toContain('tagExclude=general:draft');

    // Delete redirects back to /smart-collections
    await wrapper.get('[data-test="sc-detail-delete"]').trigger('click');
    await wrapper.get('[data-test="sc-detail-delete-confirm-btn"]').trigger('click');
    await flushPromises();
    expect(deleteSmartCollection).toHaveBeenCalledWith(1);
    expect(router.currentRoute.value.path).toBe('/smart-collections');

    wrapper.unmount();

    // Non-Explore-compatible filter (tagAny / creatorIds) omits Open in Explore button
    vi.mocked(fetchSmartCollectionPosts).mockResolvedValueOnce({
      collection: sampleSc3,
      items: [],
      page: 1,
      limit: 36,
      total: 0,
      hasMore: false
    });
    const wrapper2 = mount(SmartCollectionDetailView, {
      props: { slug: 'pinned-second' },
      global: { plugins: [router] }
    });
    await flushPromises();
    expect(wrapper2.find('[data-test="sc-detail-open-explore"]').exists()).toBe(false);
    wrapper2.unmount();
  });

  it('shows Save-as-Smart-Collection in Explore ONLY for admin and bridges tag slugs to tagIds', async () => {
    const router = makeRouter();
    await router.push('/explore?tags=theme:starlight&tagExclude=general:draft&rating=R18&hasVideo=1');
    await router.isReady();

    // 1. Non-admin viewer does NOT see Save as Smart Collection button
    const authStore = useAuthStore();
    authStore.$patch({
      ready: true,
      role: 'viewer',
      authenticated: true,
      capabilities: {
        canManageLibrary: false,
        canDeleteMedia: false,
        canAccessSettings: false,
        canUseSharedLikes: true,
        canUseLocalFavorites: false,
        canUseSharedCollections: true,
        canUseLocalCollections: false
      }
    });

    const viewerWrapper = mount(ExploreView, { global: { plugins: [router] } });
    await flushPromises();
    expect(viewerWrapper.find('[data-test="explore-save-smart-collection"]').exists()).toBe(false);
    viewerWrapper.unmount();

    // 2. Admin sees button, opens modal prefilled with tagIds [11] / exclude [12], saves, and gets detail link
    authStore.$patch({
      role: 'admin',
      capabilities: {
        ...authStore.capabilities,
        canManageLibrary: true,
        canAccessSettings: true
      }
    });

    vi.mocked(previewSmartCollectionFilter).mockResolvedValue({
      itemCount: 3,
      emptyRule: false,
      previewImages: [],
      filter: { tagAll: [11], tagExclude: [12], contentRating: 'R18', hasVideo: true }
    });
    vi.mocked(createSmartCollection).mockResolvedValue({
      collection: { ...sampleSc1, id: 9, slug: 'starlight-r18', name: 'Starlight · Video' }
    });
    vi.mocked(fetchSmartCollections).mockResolvedValue({ items: [sampleSc1] });

    const adminWrapper = mount(ExploreView, { global: { plugins: [router] } });
    await flushPromises();

    const saveBtn = adminWrapper.get('[data-test="explore-save-smart-collection"]');
    await saveBtn.trigger('click');
    await flushPromises();

    expect(adminWrapper.find('[data-test="smart-collection-editor-modal"]').exists()).toBe(true);
    await adminWrapper.get('[data-test="sc-editor-submit"]').trigger('click');
    await flushPromises();

    expect(createSmartCollection).toHaveBeenCalledWith(
      expect.objectContaining({
        filter: {
          tagAll: [11],
          tagExclude: [12],
          contentRating: 'R18',
          hasVideo: true
        }
      })
    );
    expect(adminWrapper.find('[data-test="explore-smart-collection-saved-notice"]').exists()).toBe(true);
    expect(adminWrapper.get('[data-test="explore-smart-collection-saved-link"]').attributes('href')).toBe(
      '/smart-collections/starlight-r18'
    );

    adminWrapper.unmount();
  });

  it('keeps en/zh/es locale keys 100% in parity', () => {
    const enKeys = collectLeafKeys(enLocale as unknown as Record<string, unknown>);
    const zhKeys = collectLeafKeys(zhLocale as unknown as Record<string, unknown>);
    const esKeys = collectLeafKeys(esLocale as unknown as Record<string, unknown>);
    expect(zhKeys).toEqual(enKeys);
    expect(esKeys).toEqual(enKeys);
  });
});
