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
import SmartCollectionEditorModal from '../components/smart-collections/SmartCollectionEditorModal.vue';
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
import { useWorkTagsStore } from '../stores/work-tags';
import InfiniteLoader from '../components/InfiniteLoader.vue';
import enLocale from '../locales/en.json';
import zhLocale from '../locales/zh.json';
import esLocale from '../locales/es.json';
import type {
  CosGalleryCreator,
  FeedItem,
  SmartCollectionPreviewResult,
  SmartCollectionSummary,
  WorkTagDefinitionSummary
} from '../types/api';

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

  it('filters out unlinked local folders from creator selector even when folder.id collides with canonicalCreatorId', async () => {
    vi.useFakeTimers();
    const router = makeRouter();
    await router.push('/smart-collections');
    await router.isReady();

    vi.mocked(fetchSmartCollections).mockResolvedValue({ items: [] });
    vi.mocked(previewSmartCollectionFilter).mockResolvedValue({
      itemCount: 2,
      emptyRule: false,
      previewImages: [],
      filter: { creatorIds: [1] }
    });
    vi.mocked(createSmartCollection).mockResolvedValue({
      collection: { ...sampleSc3, id: 10, slug: 'canonical-only', name: 'Canonical Only' }
    });

    const unlinkedCollisionFolder: CosGalleryCreator = {
      key: 'folder:1',
      identityType: 'folder',
      canonicalCreatorId: null,
      canonicalName: null,
      rosterStatus: 'unlinked',
      linkStatus: 'unlinked',
      id: 1,
      slug: 'unlinked-folder-1',
      name: 'Unlinked Folder Collision',
      folderPath: 'Unlinked Folder Collision',
      folderIds: [1],
      folderNames: ['Unlinked Folder Collision'],
      aliases: [],
      galleryLabels: [],
      workCount: 3,
      latestWorkAt: null,
      contentRating: null
    };
    const unlinkedNonCollidingFolder: CosGalleryCreator = {
      ...unlinkedCollisionFolder,
      key: 'folder:999',
      id: 999,
      slug: 'unlinked-folder-999',
      name: 'Unlinked Folder 999',
      folderPath: 'Unlinked Folder 999',
      folderIds: [999],
      folderNames: ['Unlinked Folder 999']
    };
    const canonicalCreator: CosGalleryCreator = {
      key: 'creator:1',
      identityType: 'creator',
      canonicalCreatorId: 1,
      canonicalName: 'Synth Alpha',
      rosterStatus: 'active',
      linkStatus: 'linked',
      id: 1,
      slug: 'synth-alpha',
      name: 'Synth Alpha',
      folderPath: 'Synth Alpha',
      folderIds: [10],
      folderNames: ['Synth Alpha'],
      aliases: [],
      galleryLabels: ['cosplay'],
      workCount: 5,
      latestWorkAt: 3000,
      contentRating: 'R18'
    };

    vi.mocked(fetchCosGalleryCreators).mockResolvedValue({
      items: [unlinkedCollisionFolder, canonicalCreator, unlinkedNonCollidingFolder],
      page: 1,
      limit: 20,
      total: 3,
      hasMore: false,
      summary: { all: 3, R15: 0, R18: 1, unclassified: 2, unlinked: 2, inactive: 0 }
    });

    const wrapper = mount(SmartCollectionsView, { global: { plugins: [router] } });
    await flushPromises();

    await wrapper.get('[data-test="sc-create-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="sc-editor-name"]').setValue('Canonical Only');
    await wrapper.get('[data-test="sc-editor-creator-search"]').setValue('Synth');
    await vi.advanceTimersByTimeAsync(220);
    await flushPromises();

    // Only canonical creator renders; unlinked folders (even with colliding id=1 or id=999) are excluded
    const creatorButtons = wrapper.findAll('button[data-test^="sc-editor-creator-"]');
    expect(creatorButtons).toHaveLength(1);
    expect(creatorButtons[0]!.text()).toContain('Synth Alpha');
    expect(wrapper.text()).not.toContain('Unlinked Folder Collision');
    expect(wrapper.text()).not.toContain('Unlinked Folder 999');

    await wrapper.get('[data-test="sc-editor-creator-1"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="sc-editor-submit"]').trigger('click');
    await flushPromises();

    expect(createSmartCollection).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Canonical Only',
        filter: { creatorIds: [1] }
      })
    );

    wrapper.unmount();
  });

  it('discards stale in-flight preview responses when conditions are cleared and cancels creator search timer on close', async () => {
    vi.useFakeTimers();
    const router = makeRouter();
    await router.push('/smart-collections');
    await router.isReady();

    vi.mocked(fetchSmartCollections).mockResolvedValue({ items: [] });

    let resolvePreview!: (value: SmartCollectionPreviewResult) => void;
    vi.mocked(previewSmartCollectionFilter).mockImplementation(
      () =>
        new Promise<SmartCollectionPreviewResult>((resolve) => {
          resolvePreview = resolve;
        })
    );

    const wrapper = mount(SmartCollectionsView, { global: { plugins: [router] } });
    await flushPromises();

    await wrapper.get('[data-test="sc-create-btn"]').trigger('click');
    await flushPromises();

    // Trigger in-flight preview request
    await wrapper.get('[data-test="sc-editor-video-yes"]').trigger('click');
    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    expect(previewSmartCollectionFilter).toHaveBeenCalledTimes(1);

    // Clear last condition while preview request is still in-flight
    await wrapper.get('[data-test="sc-editor-video-yes"]').trigger('click');
    await flushPromises();

    // Stale in-flight response arrives now -> must be ignored and thumbnails must NOT appear
    resolvePreview({
      itemCount: 42,
      emptyRule: false,
      previewImages: [{ postId: 301, thumbnailUrl: '/thumbnails/stale.webp', mediaType: 'image' }],
      filter: { hasVideo: true }
    });
    await flushPromises();

    expect(wrapper.find('[data-test="sc-editor-preview-count"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="sc-editor-preview-thumbs"]').exists()).toBe(false);

    // Type creator search then immediately close modal before 200ms debounce fires -> no fetch should happen
    await wrapper.get('[data-test="sc-editor-creator-search"]').setValue('PendingSearch');
    await wrapper.get('.sc-modal__close').trigger('click');
    await flushPromises();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    expect(fetchCosGalleryCreators).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it('shows inline loadError banner with working Retry on loadMore failure and post-tag-refresh failure in SmartCollectionDetailView', async () => {
    const router = makeRouter();
    await router.push('/smart-collections/starlight-video');
    await router.isReady();

    const sampleFeedItem2: FeedItem = {
      ...sampleFeedItem,
      id: 302,
      caption: 'Alpha Legacy Moon',
      thumbnailUrl: '/thumbnails/b.webp'
    };

    vi.mocked(fetchSmartCollectionPosts)
      .mockResolvedValueOnce({
        collection: sampleSc1,
        items: [sampleFeedItem],
        page: 1,
        limit: 36,
        total: 2,
        hasMore: true
      })
      .mockRejectedValueOnce(new Error('Page 2 timeout'))
      .mockResolvedValueOnce({
        collection: sampleSc1,
        items: [sampleFeedItem2],
        page: 2,
        limit: 36,
        total: 2,
        hasMore: false
      })
      .mockRejectedValueOnce(new Error('Reload failed after tag mutation'))
      .mockResolvedValueOnce({
        collection: sampleSc1,
        items: [sampleFeedItem],
        page: 1,
        limit: 36,
        total: 1,
        hasMore: false
      });

    const wrapper = mount(SmartCollectionDetailView, {
      props: { slug: 'starlight-video' },
      global: { plugins: [router] }
    });
    await flushPromises();

    expect(wrapper.find('[data-test="sc-detail-load-error"]').exists()).toBe(false);

    // 1) Trigger loadMore failure
    wrapper.findComponent(InfiniteLoader).vm.$emit('load-more');
    await flushPromises();

    expect(wrapper.find('[data-test="sc-detail-load-error"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="sc-detail-load-error"]').text()).toContain('Page 2 timeout');

    // Click Retry -> reloads page 2 and clears error
    await wrapper.get('[data-test="sc-detail-retry-btn"]').trigger('click');
    await flushPromises();

    expect(fetchSmartCollectionPosts).toHaveBeenNthCalledWith(3, 'starlight-video', 2, 36);
    expect(wrapper.find('[data-test="sc-detail-load-error"]').exists()).toBe(false);

    // 2) Trigger full reset reload failure via workTagsStore.generation bump
    const workTagsStore = useWorkTagsStore();
    workTagsStore.generation += 1;
    await flushPromises();

    expect(wrapper.find('[data-test="sc-detail-load-error"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="sc-detail-load-error"]').text()).toContain('Reload failed after tag mutation');
    // Must NOT falsely show EmptyState when loadError is active
    expect(wrapper.text()).not.toContain(enLocale.smartCollections.detailEmptyTitle);
    expect(wrapper.text()).not.toContain(zhLocale.smartCollections.detailEmptyTitle);

    // Click Retry -> reloads page 1 with reset=true and recovers
    await wrapper.get('[data-test="sc-detail-retry-btn"]').trigger('click');
    await flushPromises();

    expect(fetchSmartCollectionPosts).toHaveBeenNthCalledWith(5, 'starlight-video', 1, 36);
    expect(wrapper.find('[data-test="sc-detail-load-error"]').exists()).toBe(false);

    wrapper.unmount();
  });

  it('G16: workTagsStore.ensureLoaded awaits in-flight fetch, handles reset isolation, and ExploreView blocks silent widening on pending/failed/missing tags', async () => {
    // 1. Concurrent ensureLoaded callers await the same in-flight fetchWorkTags request
    let resolveTags!: (value: {
      items: WorkTagDefinitionSummary[];
      pinnedItems: WorkTagDefinitionSummary[];
      countsByNamespace: Record<'ip' | 'character' | 'costume' | 'theme' | 'general', number>;
    }) => void;
    const deferred = new Promise<{
      items: WorkTagDefinitionSummary[];
      pinnedItems: WorkTagDefinitionSummary[];
      countsByNamespace: Record<'ip' | 'character' | 'costume' | 'theme' | 'general', number>;
    }>((resolve) => {
      resolveTags = resolve;
    });
    vi.mocked(fetchWorkTags).mockReturnValueOnce(deferred);

    const store = useWorkTagsStore();
    let firstDone = false;
    let secondDone = false;
    const p1 = store.ensureLoaded().then(() => {
      firstDone = true;
    });
    const p2 = store.ensureLoaded().then(() => {
      secondDone = true;
    });
    await flushPromises();
    expect(fetchWorkTags).toHaveBeenCalledTimes(1);
    expect(firstDone).toBe(false);
    expect(secondDone).toBe(false);

    resolveTags({
      items: [starlightTag, draftTag],
      pinnedItems: [starlightTag],
      countsByNamespace: { ip: 0, character: 0, costume: 0, theme: 1, general: 1 }
    });
    await Promise.all([p1, p2]);
    expect(firstDone).toBe(true);
    expect(secondDone).toBe(true);
    expect(store.bySlug.get('theme:starlight')?.id).toBe(11);

    // 1b. [P3] Calling store.reset() WHILE an ensureLoaded request is still in flight drops stale data & isolates new load
    store.reset();
    let resolveStale!: typeof resolveTags;
    let resolveFresh!: typeof resolveTags;
    const staleDeferred = new Promise<Parameters<typeof resolveTags>[0]>((resolve) => {
      resolveStale = resolve;
    });
    const freshDeferred = new Promise<Parameters<typeof resolveTags>[0]>((resolve) => {
      resolveFresh = resolve;
    });
    vi.mocked(fetchWorkTags).mockReturnValueOnce(staleDeferred).mockReturnValueOnce(freshDeferred);
    const staleLoad = store.ensureLoaded();
    await flushPromises();
    store.reset();
    const freshLoad = store.ensureLoaded();
    await flushPromises();
    resolveStale({
      items: [draftTag],
      pinnedItems: [draftTag],
      countsByNamespace: { ip: 0, character: 0, costume: 0, theme: 0, general: 1 }
    });
    await staleLoad;
    expect(store.items).toEqual([]);
    expect(store.loaded).toBe(false);
    resolveFresh({
      items: [starlightTag],
      pinnedItems: [starlightTag],
      countsByNamespace: { ip: 0, character: 0, costume: 0, theme: 1, general: 0 }
    });
    await freshLoad;
    expect(store.loaded).toBe(true);
    expect(store.items.map((item) => item.slug)).toEqual(['theme:starlight']);

    // 2. ExploreView waits for in-flight dictionary fetch before opening SmartCollectionEditorModal (0 dropped include/exclude conditions)
    store.reset();
    let resolveExploreTags!: typeof resolveTags;
    const exploreDeferred = new Promise<Parameters<typeof resolveTags>[0]>((resolve) => {
      resolveExploreTags = resolve;
    });
    vi.mocked(fetchWorkTags).mockReturnValueOnce(exploreDeferred);

    const authStore = useAuthStore();
    authStore.$patch({
      ready: true,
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
    vi.mocked(previewSmartCollectionFilter).mockResolvedValue({
      itemCount: 2,
      emptyRule: false,
      previewImages: [],
      filter: { tagAll: [11], tagExclude: [12], contentRating: 'R18' }
    });

    const router = makeRouter();
    await router.push('/explore?tags=theme:starlight&tagExclude=general:draft&rating=R18');
    await router.isReady();

    const exploreWrapper = mount(ExploreView, {
      global: { plugins: [router] }
    });
    await flushPromises();

    // Click "Save as Smart Collection" while fetchWorkTags is STILL pending
    await exploreWrapper.get('[data-test="explore-save-smart-collection"]').trigger('click');
    await flushPromises();
    expect(exploreWrapper.find('[data-test="smart-collection-editor-modal"]').exists()).toBe(false);

    // Resolve dictionary -> modal opens with full tagAll + tagExclude intact
    resolveExploreTags({
      items: [starlightTag, draftTag],
      pinnedItems: [starlightTag],
      countsByNamespace: { ip: 0, character: 0, costume: 0, theme: 1, general: 1 }
    });
    await flushPromises();
    expect(exploreWrapper.find('[data-test="smart-collection-editor-modal"]').exists()).toBe(true);
    expect(exploreWrapper.get('[data-test="smart-collection-editor-modal"]').text()).toContain('Starlight');
    expect(exploreWrapper.get('[data-test="smart-collection-editor-modal"]').text()).toContain('Draft');
    exploreWrapper.unmount();

    // 3. ExploreView blocks save and shows alert when tag dictionary fetch fails
    store.reset();
    vi.mocked(fetchWorkTags).mockRejectedValue(new Error('Dictionary offline'));
    const failRouter = makeRouter();
    await failRouter.push('/explore?tags=theme:starlight&rating=R18');
    await failRouter.isReady();
    const failWrapper = mount(ExploreView, { global: { plugins: [failRouter] } });
    await flushPromises();
    await failWrapper.get('[data-test="explore-save-smart-collection"]').trigger('click');
    await flushPromises();
    expect(failWrapper.find('[data-test="smart-collection-editor-modal"]').exists()).toBe(false);
    expect(failWrapper.get('[data-test="explore-smart-collection-error"]').attributes('role')).toBe('alert');
    expect(createSmartCollection).not.toHaveBeenCalled();
    failWrapper.unmount();

    // 4. ExploreView blocks save and names missing tag slug when URL references a deleted exclude tag
    store.reset();
    vi.mocked(fetchWorkTags).mockResolvedValue({
      items: [starlightTag],
      pinnedItems: [starlightTag],
      countsByNamespace: { ip: 0, character: 0, costume: 0, theme: 1, general: 0 }
    });
    const missingRouter = makeRouter();
    await missingRouter.push('/explore?tags=theme:starlight&tagExclude=general:deleted-tag&rating=R18');
    await missingRouter.isReady();
    const missingWrapper = mount(ExploreView, { global: { plugins: [missingRouter] } });
    await flushPromises();
    await missingWrapper.get('[data-test="explore-save-smart-collection"]').trigger('click');
    await flushPromises();
    expect(missingWrapper.find('[data-test="smart-collection-editor-modal"]').exists()).toBe(false);
    expect(missingWrapper.get('[data-test="explore-smart-collection-error"]').text()).toContain('general:deleted-tag');
    expect(createSmartCollection).not.toHaveBeenCalled();
    missingWrapper.unmount();

    // 5. [P2-R2-1] Stale workTagsStore.error left after a failed force-refresh retries when network recovers instead of deadlocking
    store.reset();
    vi.mocked(fetchWorkTags).mockResolvedValueOnce({
      items: [starlightTag, draftTag],
      pinnedItems: [starlightTag],
      countsByNamespace: { ip: 0, character: 0, costume: 0, theme: 1, general: 1 }
    });
    await store.ensureLoaded();
    expect(store.loaded).toBe(true);
    vi.mocked(fetchWorkTags).mockRejectedValueOnce(new Error('Transient refresh failure'));
    await store.ensureLoaded(true);
    expect(store.loaded).toBe(true);
    expect(store.error).toContain('Transient refresh failure');

    // Network recovers on next force refresh triggered by clicking "Save as Smart Collection"
    vi.mocked(fetchWorkTags).mockResolvedValueOnce({
      items: [starlightTag, draftTag],
      pinnedItems: [starlightTag],
      countsByNamespace: { ip: 0, character: 0, costume: 0, theme: 1, general: 1 }
    });
    const recoverRouter = makeRouter();
    await recoverRouter.push('/explore?tags=theme:starlight&rating=R18');
    await recoverRouter.isReady();
    const recoverWrapper = mount(ExploreView, { global: { plugins: [recoverRouter] } });
    await flushPromises();
    await recoverWrapper.get('[data-test="explore-save-smart-collection"]').trigger('click');
    await flushPromises();
    expect(store.error).toBeNull();
    expect(recoverWrapper.find('[data-test="explore-smart-collection-error"]').exists()).toBe(false);
    expect(recoverWrapper.find('[data-test="smart-collection-editor-modal"]').exists()).toBe(true);
    recoverWrapper.unmount();
  });

  it('G16 & G17: SmartCollectionEditorModal blocks saving unresolved tag IDs, closes on target switch without overwriting B with A, and preserves same-ID refresh edits', async () => {
    vi.mocked(fetchWorkTags).mockResolvedValue({
      items: [starlightTag],
      pinnedItems: [starlightTag],
      countsByNamespace: { ip: 0, character: 0, costume: 0, theme: 1, general: 0 }
    });
    vi.mocked(previewSmartCollectionFilter).mockResolvedValue({
      itemCount: 1,
      emptyRule: false,
      previewImages: [],
      filter: { tagAll: [11] }
    });

    const scA: SmartCollectionSummary = {
      ...sampleSc1,
      id: 1,
      slug: 'alpha-set',
      name: 'Alpha Set',
      filter: { tagAll: [11], contentRating: 'R18' },
      resolvedTags: [{ id: 11, namespace: 'theme', slug: 'theme:starlight', displayName: 'Starlight' }]
    };
    const scB: SmartCollectionSummary = {
      ...sampleSc1,
      id: 2,
      slug: 'beta-set',
      name: 'Beta Set',
      filter: { hasVideo: true },
      resolvedTags: []
    };

    // 1. Direct modal: unresolved tag ID (12 missing from loaded dictionary) shows alert & disables submit
    const missingModal = mount(SmartCollectionEditorModal, {
      props: { open: true, collection: sampleSc1 }
    });
    await flushPromises();
    expect(missingModal.find('[data-test="sc-editor-unresolved-tags-error"]').exists()).toBe(true);
    expect((missingModal.get('[data-test="sc-editor-submit"]').element as HTMLButtonElement).disabled).toBe(true);
    missingModal.unmount();

    // 2. Direct modal: switching target collection A -> B while open emits close & refuses submitting A onto B
    const switchModal = mount(SmartCollectionEditorModal, {
      props: { open: true, collection: scA }
    });
    await flushPromises();
    await switchModal.get('[data-test="sc-editor-name"]').setValue('Edited Alpha');
    // Same-ID object refresh must NOT emit close or wipe user edits
    await switchModal.setProps({ collection: { ...scA } });
    await flushPromises();
    expect(switchModal.emitted('close')).toBeUndefined();
    expect((switchModal.get('[data-test="sc-editor-name"]').element as HTMLInputElement).value).toBe('Edited Alpha');

    // Switching to different collection ID emits close and blocks submit
    await switchModal.setProps({ collection: scB });
    await flushPromises();
    expect(switchModal.emitted('close')).toHaveLength(1);
    expect((switchModal.get('[data-test="sc-editor-submit"]').element as HTMLButtonElement).disabled).toBe(true);
    await switchModal.get('[data-test="sc-editor-submit"]').trigger('click');
    await flushPromises();
    expect(updateSmartCollection).not.toHaveBeenCalled();
    expect(createSmartCollection).not.toHaveBeenCalled();
    switchModal.unmount();

    // 3. SmartCollectionDetailView route reuse (alpha-set -> beta-set) closes open editor & ignores stale in-flight save
    let resolveUpdateA!: (value: { collection: SmartCollectionSummary }) => void;
    vi.mocked(updateSmartCollection).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpdateA = resolve;
        })
    );
    vi.mocked(fetchSmartCollectionPosts).mockImplementation(async (slug) => ({
      collection: slug === 'alpha-set' ? scA : scB,
      items: [sampleFeedItem],
      page: 1,
      limit: 36,
      total: 1,
      hasMore: false
    }));

    const router = makeRouter();
    await router.push('/smart-collections/alpha-set');
    await router.isReady();
    const detailWrapper = mount(SmartCollectionDetailView, {
      props: { slug: 'alpha-set' },
      global: { plugins: [router] }
    });
    await flushPromises();

    // Open editor on A
    await detailWrapper.get('[data-test="sc-detail-edit"]').trigger('click');
    await flushPromises();
    expect(detailWrapper.find('[data-test="smart-collection-editor-modal"]').exists()).toBe(true);

    // Route switches to beta-set while editor is open -> closes immediately
    await detailWrapper.setProps({ slug: 'beta-set' });
    await flushPromises();
    expect(detailWrapper.find('[data-test="smart-collection-editor-modal"]').exists()).toBe(false);
    expect(detailWrapper.text()).toContain('Beta Set');
    expect(updateSmartCollection).not.toHaveBeenCalled();

    // Switch back to alpha-set, trigger in-flight save on A, switch to beta-set and REOPEN B's editor BEFORE A resolves
    await detailWrapper.setProps({ slug: 'alpha-set' });
    await flushPromises();
    await detailWrapper.get('[data-test="sc-detail-edit"]').trigger('click');
    await flushPromises();
    await detailWrapper.get('[data-test="sc-editor-submit"]').trigger('click');
    await flushPromises();
    await detailWrapper.setProps({ slug: 'beta-set' });
    await flushPromises();
    // Reopen B's editor while A's save is STILL in flight: B's submit button MUST NOT be locked!
    await detailWrapper.get('[data-test="sc-detail-edit"]').trigger('click');
    await flushPromises();
    expect(detailWrapper.find('[data-test="smart-collection-editor-modal"]').exists()).toBe(true);
    expect((detailWrapper.get('[data-test="sc-editor-submit"]').element as HTMLButtonElement).disabled).toBe(false);
    // Late resolution of A MUST NOT close B's open editor or overwrite B's view
    resolveUpdateA({ collection: { ...scA, name: 'Saved Alpha Late' } });
    await flushPromises();
    expect(detailWrapper.find('[data-test="smart-collection-editor-modal"]').exists()).toBe(true);
    expect(detailWrapper.text()).toContain('Beta Set');
    expect(detailWrapper.text()).not.toContain('Saved Alpha Late');

    // Late rejection of A while B's editor is reopened MUST NOT leak A's error into B's editor
    let rejectUpdateA!: (err: Error) => void;
    vi.mocked(updateSmartCollection).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectUpdateA = reject;
        })
    );
    await detailWrapper.setProps({ slug: 'alpha-set' });
    await flushPromises();
    await detailWrapper.get('[data-test="sc-detail-edit"]').trigger('click');
    await flushPromises();
    await detailWrapper.get('[data-test="sc-editor-submit"]').trigger('click');
    await flushPromises();
    await detailWrapper.setProps({ slug: 'beta-set' });
    await flushPromises();
    await detailWrapper.get('[data-test="sc-detail-edit"]').trigger('click');
    await flushPromises();
    rejectUpdateA(new Error('Stale Alpha Save Error'));
    await flushPromises();
    expect(detailWrapper.find('[data-test="smart-collection-editor-modal"]').exists()).toBe(true);
    expect(detailWrapper.get('[data-test="smart-collection-editor-modal"]').text()).not.toContain('Stale Alpha Save Error');

    detailWrapper.unmount();
  });

  it('keeps en/zh/es locale keys 100% in parity', () => {
    const enKeys = collectLeafKeys(enLocale as unknown as Record<string, unknown>);
    const zhKeys = collectLeafKeys(zhLocale as unknown as Record<string, unknown>);
    const esKeys = collectLeafKeys(esLocale as unknown as Record<string, unknown>);
    expect(zhKeys).toEqual(enKeys);
    expect(esKeys).toEqual(enKeys);
  });
});
