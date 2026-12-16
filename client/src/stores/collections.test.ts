import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CollectionSummary, FeedItem } from '../types/api';
import { useAuthStore } from './auth';
import { useCollectionsStore } from './collections';
import { i18n } from '../locales';

const {
  addImageToCollectionMock,
  createCollectionMock,
  deleteCollectionMock,
  fetchCollectionImagesMock,
  fetchCollectionsMock,
  fetchImageCollectionsMock,
  removeImageFromCollectionMock,
  saveImageMock,
  unsaveImageMock,
  updateCollectionMock
} = vi.hoisted(() => ({
  addImageToCollectionMock: vi.fn(),
  createCollectionMock: vi.fn(),
  deleteCollectionMock: vi.fn(),
  fetchCollectionImagesMock: vi.fn(),
  fetchCollectionsMock: vi.fn(),
  fetchImageCollectionsMock: vi.fn(),
  removeImageFromCollectionMock: vi.fn(),
  saveImageMock: vi.fn(),
  unsaveImageMock: vi.fn(),
  updateCollectionMock: vi.fn()
}));

vi.mock('../api/gallery', () => ({
  addImageToCollection: addImageToCollectionMock,
  createCollection: createCollectionMock,
  deleteCollection: deleteCollectionMock,
  fetchCollectionImages: fetchCollectionImagesMock,
  fetchCollections: fetchCollectionsMock,
  fetchImageCollections: fetchImageCollectionsMock,
  removeImageFromCollection: removeImageFromCollectionMock,
  saveImage: saveImageMock,
  unsaveImage: unsaveImageMock,
  updateCollection: updateCollectionMock
}));

function createFeedItem(id: number): FeedItem {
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
    mediaType: 'image',
    durationMs: null,
    isAnimated: false,
    thumbnailUrl: `/thumbnails/${id}.webp`,
    previewUrl: `/previews/${id}.webp`,
    sortTimestamp: 1_800_000_000_000 + id,
    takenAt: 1_800_000_000_000 + id,
    isSaved: false
  };
}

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

function useLocalCollectionsMode() {
  const authStore = useAuthStore();
  authStore.$patch({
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
}

describe('collections store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
    addImageToCollectionMock.mockReset();
    createCollectionMock.mockReset();
    deleteCollectionMock.mockReset();
    fetchCollectionImagesMock.mockReset();
    fetchCollectionsMock.mockReset();
    fetchImageCollectionsMock.mockReset();
    removeImageFromCollectionMock.mockReset();
    saveImageMock.mockReset();
    unsaveImageMock.mockReset();
    updateCollectionMock.mockReset();
  });

  it('adds local custom collections on top of the Saved source of truth', async () => {
    useLocalCollectionsMode();
    const collectionsStore = useCollectionsStore();
    const item = createFeedItem(42);

    await collectionsStore.initialize();
    expect(collectionsStore.items).toMatchObject([{ slug: 'saved', name: 'Saved', isDefault: true, itemCount: 0 }]);

    await collectionsStore.createAndAdd('Travel', item);

    expect(collectionsStore.items.find((collection) => collection.slug === 'travel')?.itemCount).toBe(1);
    expect(collectionsStore.defaultCollection?.itemCount).toBe(1);
    expect(collectionsStore.isSaved(item.id)).toBe(true);
    expect(collectionsStore.isBookmarked(item.id)).toBe(true);

    await collectionsStore.loadCollection('saved');
    expect(collectionsStore.currentImages.map((entry) => entry.id)).toEqual([item.id]);
  });

  it('removes local custom memberships when a post is unsaved', async () => {
    useLocalCollectionsMode();
    const collectionsStore = useCollectionsStore();
    const item = createFeedItem(43);

    await collectionsStore.initialize();
    await collectionsStore.createAndAdd('Travel', item);
    await collectionsStore.toggleDefaultSave(item);

    expect(collectionsStore.isSaved(item.id)).toBe(false);
    expect(collectionsStore.isBookmarked(item.id)).toBe(false);
    expect(collectionsStore.items.find((collection) => collection.slug === 'saved')?.itemCount).toBe(0);
    expect(collectionsStore.items.find((collection) => collection.slug === 'travel')?.itemCount).toBe(0);

    const storedValue = window.localStorage.getItem('foldergram-local-collections-v1');
    expect(storedValue).toContain('"slug":"travel"');
    expect(storedValue).not.toContain('"id":43');
  });

  it('removing a local custom membership keeps the post saved', async () => {
    useLocalCollectionsMode();
    const collectionsStore = useCollectionsStore();
    const item = createFeedItem(44);

    await collectionsStore.initialize();
    await collectionsStore.createAndAdd('Travel', item);
    await collectionsStore.toggleCollectionMembership('travel', item);

    expect(collectionsStore.isSaved(item.id)).toBe(true);
    expect(collectionsStore.isBookmarked(item.id)).toBe(true);
    expect(collectionsStore.defaultCollection?.itemCount).toBe(1);
    expect(collectionsStore.items.find((collection) => collection.slug === 'travel')?.itemCount).toBe(0);
  });

  it('repairs custom-only local storage data into the Saved collection on initialize', async () => {
    const item = createFeedItem(55);
    window.localStorage.setItem(
      'foldergram-local-collections-v1',
      JSON.stringify({
        collections: [
          {
            slug: 'saved',
            name: 'Saved',
            isDefault: true,
            createdAt: '2026-04-28T00:00:00.000Z',
            updatedAt: '2026-04-28T00:00:00.000Z',
            items: []
          },
          {
            slug: 'travel',
            name: 'Travel',
            isDefault: false,
            createdAt: '2026-04-28T00:00:00.000Z',
            updatedAt: '2026-04-28T00:00:00.000Z',
            items: [item]
          }
        ]
      })
    );

    useLocalCollectionsMode();
    const collectionsStore = useCollectionsStore();
    await collectionsStore.initialize();

    expect(collectionsStore.defaultCollection?.itemCount).toBe(1);
    expect(collectionsStore.isSaved(item.id)).toBe(true);
    expect(collectionsStore.isBookmarked(item.id)).toBe(true);

    await collectionsStore.loadCollection('saved');
    expect(collectionsStore.currentImages.map((entry) => entry.id)).toEqual([item.id]);
  });

  it('renames and deletes local custom collections while keeping their posts saved', async () => {
    useLocalCollectionsMode();
    const collectionsStore = useCollectionsStore();
    const item = createFeedItem(56);

    await collectionsStore.initialize();
    await collectionsStore.createAndAdd('Travel', item);

    await collectionsStore.updateCollectionName('travel', 'Trips');
    expect(collectionsStore.items.find((collection) => collection.slug === 'travel')?.name).toBe('Trips');

    await collectionsStore.deleteCollection('travel');
    expect(collectionsStore.items.some((collection) => collection.slug === 'travel')).toBe(false);
    expect(collectionsStore.defaultCollection?.itemCount).toBe(1);
    expect(collectionsStore.isSaved(item.id)).toBe(true);
    expect(collectionsStore.isBookmarked(item.id)).toBe(true);
  });

  it('does not call shared collection APIs in anonymous local mode', async () => {
    useLocalCollectionsMode();
    const collectionsStore = useCollectionsStore();
    const item = createFeedItem(57);

    await collectionsStore.initialize();
    await collectionsStore.createAndAdd('Travel', item);
    await collectionsStore.toggleCollectionMembership('travel', item);
    await collectionsStore.toggleDefaultSave(item);

    expect(createCollectionMock).not.toHaveBeenCalled();
    expect(addImageToCollectionMock).not.toHaveBeenCalled();
    expect(removeImageFromCollectionMock).not.toHaveBeenCalled();
    expect(saveImageMock).not.toHaveBeenCalled();
    expect(unsaveImageMock).not.toHaveBeenCalled();
  });

  it('rejects duplicate collection names before calling the shared create endpoint', async () => {
    fetchCollectionsMock.mockResolvedValue({
      items: [
        createCollection('saved', 'Saved', true),
        createCollection('travel', 'Travel')
      ]
    });

    const collectionsStore = useCollectionsStore();
    await collectionsStore.initialize();

    await expect(collectionsStore.createAndAdd(' travel ', createFeedItem(7))).rejects.toThrow('Collection name already exists.');
    expect(createCollectionMock).not.toHaveBeenCalled();
  });

  it('rolls back the optimistic saved state when a shared save fails', async () => {
    fetchCollectionsMock.mockResolvedValue({
      items: [createCollection('saved', 'Saved', true)]
    });
    saveImageMock.mockRejectedValue(new Error('Save failed'));

    const collectionsStore = useCollectionsStore();
    const item = createFeedItem(9);
    await collectionsStore.initialize();

    expect(await collectionsStore.toggleDefaultSave(item)).toBe('Save failed');

    expect(collectionsStore.isSaved(item.id)).toBe(false);
    expect(collectionsStore.isBookmarked(item.id)).toBe(false);
    expect(collectionsStore.error).toBe('Save failed');
    expect(collectionsStore.isPending(item.id)).toBe(false);
  });

  it.each(['local', 'shared'] as const)('rejects %s creation before creating an empty collection when the media is busy', async mode => {
    if (mode === 'local') useLocalCollectionsMode();
    const saved = createCollection('saved', 'Saved', true);
    const travel = createCollection('travel', 'Travel');
    fetchCollectionsMock.mockResolvedValue({ items: [saved] });
    createCollectionMock.mockResolvedValue({ collection: travel });
    const store = useCollectionsStore();
    await store.initialize();
    store.pendingImageIds = [42];
    const before = window.localStorage.getItem('foldergram-local-collections-v1');
    await expect(store.createAndAdd('Travel', createFeedItem(42))).rejects.toThrow(i18n.global.t('collections.bookmark.errors.busy'));
    expect(createCollectionMock).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('foldergram-local-collections-v1')).toBe(before);
    expect(store.pendingImageIds).toEqual([42]);
  });

  it.each(['local', 'shared'] as const)('locks the complete %s create-and-add operation from initialization through readback', async mode => {
    if (mode === 'local') useLocalCollectionsMode();
    const saved = createCollection('saved', 'Saved', true);
    const travel = createCollection('travel', 'Travel');
    fetchCollectionsMock.mockResolvedValue({ items: [saved, travel] });
    let created!: () => void;
    createCollectionMock.mockImplementation(() => new Promise(resolve => { created = () => resolve({ collection: travel }); }));
    addImageToCollectionMock.mockResolvedValue({ ok: true, isSaved: true });
    fetchImageCollectionsMock.mockResolvedValue({ imageId: 43, isSaved: false, items: [{ ...saved, containsImage: false }] });
    const store = useCollectionsStore();
    store.mode = mode; store.initialized = true; store.items = [saved];
    let initialized!: () => void;
    vi.spyOn(store, 'initialize').mockResolvedValue().mockImplementationOnce(() => new Promise(resolve => { initialized = resolve; }));
    let refreshed!: () => void;
    vi.spyOn(store, 'refreshAfterMembershipChange').mockImplementation(() => new Promise(resolve => { refreshed = resolve; }));
    const pending = store.createAndAdd('Travel', createFeedItem(43));
    expect(store.isPending(43)).toBe(true);
    await expect(store.createAndAdd('Other', createFeedItem(43))).rejects.toThrow(i18n.global.t('collections.bookmark.errors.busy'));
    await store.toggleDefaultSave(createFeedItem(43));
    await store.toggleCollectionMembership('other', createFeedItem(43));
    expect(saveImageMock).not.toHaveBeenCalled();
    expect(addImageToCollectionMock).not.toHaveBeenCalled();
    initialized();
    if (mode === 'shared') {
      await vi.waitFor(() => expect(created).toBeTypeOf('function'));
      expect(store.isPending(43)).toBe(true);
      await store.toggleDefaultSave(createFeedItem(43));
      await store.toggleCollectionMembership('other', createFeedItem(43));
      expect(saveImageMock).not.toHaveBeenCalled();
      expect(addImageToCollectionMock).not.toHaveBeenCalled();
      created();
    }
    await vi.waitFor(() => expect(refreshed).toBeTypeOf('function'));
    expect(store.isPending(43)).toBe(true);
    expect(store.membershipByImageId[43].items.find(entry => entry.slug === 'travel')?.containsImage).toBe(true);
    await store.toggleDefaultSave(createFeedItem(43));
    expect(saveImageMock).not.toHaveBeenCalled();
    refreshed(); await pending;
    expect(store.pendingImageIds).toEqual([]);
    expect(store.pendingCollectionKeys).toEqual([]);
    expect(addImageToCollectionMock).toHaveBeenCalledTimes(mode === 'shared' ? 1 : 0);
  });

  it('keeps a newly created shared collection and committed membership when the list readback fails', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const travel = createCollection('travel', 'Travel');
    const store = useCollectionsStore(); store.initialized = true; store.items = [saved];
    store.membershipByImageId[44] = { imageId: 44, isSaved: false, items: [{ ...saved, containsImage: false }] };
    createCollectionMock.mockResolvedValue({ collection: travel });
    addImageToCollectionMock.mockResolvedValue({ ok: true, isSaved: true });
    fetchCollectionsMock.mockRejectedValue(new Error('Readback unavailable'));
    await expect(store.createAndAdd('Travel', createFeedItem(44))).rejects.toThrow(i18n.global.t('collections.bookmark.errors.refreshAfterSave'));
    expect(createCollectionMock).toHaveBeenCalledOnce();
    expect(addImageToCollectionMock).toHaveBeenCalledExactlyOnceWith('travel', 44);
    expect(store.items.some(collection => collection.slug === 'travel')).toBe(true);
    expect(store.isSaved(44)).toBe(true);
    expect(store.membershipByImageId[44].items.find(entry => entry.slug === 'travel')?.containsImage).toBe(true);
    expect(store.membershipRefreshRequired).toContain(44);
    expect(store.isPending(44)).toBe(false);
  });

  it('keeps local saved state and storage after create-and-add commits but readback fails', async () => {
    useLocalCollectionsMode();
    const store = useCollectionsStore(); await store.initialize();
    vi.spyOn(store, 'refreshAfterMembershipChange').mockRejectedValue(new Error('Storage readback failed'));
    await expect(store.createAndAdd('Travel', createFeedItem(45))).rejects.toThrow(i18n.global.t('collections.bookmark.errors.refreshAfterSave'));
    expect(store.isSaved(45)).toBe(true);
    expect(store.membershipByImageId[45].items.find(entry => entry.slug === 'travel')?.containsImage).toBe(true);
    const persisted = JSON.parse(window.localStorage.getItem('foldergram-local-collections-v1')!);
    expect(persisted.collections.find((collection: {slug: string}) => collection.slug === 'travel').items[0].id).toBe(45);
    expect(store.isPending(45)).toBe(false);
    expect(createCollectionMock).not.toHaveBeenCalled();
  });

  it('retains a created collection after adding fails so its row can retry without creating a duplicate', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const travel = createCollection('travel', 'Travel');
    const store = useCollectionsStore(); store.initialized = true; store.items = [saved];
    store.membershipByImageId[46] = { imageId: 46, isSaved: false, items: [{ ...saved, containsImage: false }] };
    createCollectionMock.mockResolvedValue({ collection: travel });
    fetchCollectionsMock.mockResolvedValue({ items: [saved, travel] });
    addImageToCollectionMock.mockRejectedValueOnce(new Error('Add failed')).mockResolvedValue({ ok: true, isSaved: true });
    const expected = i18n.global.t('collections.bookmark.errors.createdWithoutMedia', { name: 'Travel', error: 'Add failed' });
    await expect(store.createAndAdd('Travel', createFeedItem(46))).rejects.toThrow(expected);
    expect(store.items.some(collection => collection.slug === 'travel')).toBe(true);
    expect(store.membershipByImageId[46].items.find(entry => entry.slug === 'travel')?.containsImage).toBe(false);
    expect(store.pendingImageIds).toEqual([]);
    fetchImageCollectionsMock.mockResolvedValue({ imageId: 46, isSaved: true,
      items: [{...saved, containsImage: true}, {...travel, containsImage: true}] });
    await store.toggleCollectionMembership('travel', createFeedItem(46));
    expect(createCollectionMock).toHaveBeenCalledOnce();
    expect(addImageToCollectionMock).toHaveBeenCalledTimes(2);
    expect(store.isSaved(46)).toBe(true);
  });

  it('releases the media lock and preserves the list when collection creation itself fails', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const store = useCollectionsStore(); store.initialized = true; store.items = [saved];
    createCollectionMock.mockRejectedValue(new Error('Create failed'));
    await expect(store.createAndAdd('Travel', createFeedItem(47))).rejects.toThrow('Create failed');
    expect(store.pendingImageIds).toEqual([]);
    expect(store.pendingCollectionKeys).toEqual([]);
    expect(store.items).toEqual([saved]);
    expect(addImageToCollectionMock).not.toHaveBeenCalled();
  });

  it('keeps a committed save when refreshing the list fails and explains the partial success', async () => {
    fetchCollectionsMock.mockResolvedValueOnce({ items: [createCollection('saved', 'Saved', true)] }).mockRejectedValueOnce(new Error('Refresh failed'));
    saveImageMock.mockResolvedValue({ ok: true });
    const store = useCollectionsStore();
    await store.initialize();
    const error = await store.toggleDefaultSave(createFeedItem(19));
    expect(store.isSaved(19)).toBe(true);
    expect(store.isPending(19)).toBe(false);
    expect(error).toBe(i18n.global.t('collections.bookmark.errors.refreshAfterSave'));
    expect(error).not.toBe('Refresh failed');
    expect(saveImageMock).toHaveBeenCalledOnce();
  });

  it('requires a successful membership readback before another toggle after a committed custom save failed to refresh', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const travel = createCollection('travel', 'Travel');
    fetchCollectionsMock.mockResolvedValueOnce({ items: [saved, travel] }).mockRejectedValueOnce(new Error('List unavailable'));
    fetchImageCollectionsMock.mockResolvedValueOnce({ imageId: 20, isSaved: false, items: [{ ...saved, containsImage: false }, { ...travel, containsImage: false }] });
    addImageToCollectionMock.mockResolvedValue({ ok: true, imageId: 20, isSaved: true });
    const store = useCollectionsStore();
    await store.initialize();
    await expect(store.toggleCollectionMembership('travel', createFeedItem(20))).rejects.toThrow(i18n.global.t('collections.bookmark.errors.refreshAfterSave'));
    expect(store.isSaved(20)).toBe(true);
    expect(store.membershipByImageId[20].items.find(entry => entry.slug === 'travel')?.containsImage).toBe(true);
    fetchImageCollectionsMock.mockRejectedValueOnce(new Error('Readback unavailable'));
    await expect(store.toggleCollectionMembership('travel', createFeedItem(20))).rejects.toThrow('Readback unavailable');
    expect(addImageToCollectionMock).toHaveBeenCalledOnce();
    expect(removeImageFromCollectionMock).not.toHaveBeenCalled();
    expect(fetchImageCollectionsMock).toHaveBeenCalledTimes(2);
    expect(store.pendingCollectionKeys).toEqual([]);
  });

  it.each(['default', 'custom'] as const)('serializes %s saves against other collection actions for the same media, from initialization through refresh', async firstAction => {
    const store = useCollectionsStore();
    const travel = createCollection('travel', 'Travel');
    store.membershipByImageId[30] = { imageId: 30, isSaved: false, items: [{ ...travel, containsImage: false }] };
    store.membershipByImageId[31] = { imageId: 31, isSaved: false, items: [{ ...travel, containsImage: false }] };
    let initialized!: () => void;
    vi.spyOn(store, 'initialize').mockResolvedValue().mockImplementationOnce(() => new Promise(resolve => { initialized = resolve; }));
    let refreshed!: () => void;
    vi.spyOn(store, 'refreshAfterMembershipChange').mockImplementation(async id => {
      if (id === 30) await new Promise<void>(resolve => { refreshed = resolve; });
    });
    saveImageMock.mockResolvedValue({ ok: true, imageId: 30, isSaved: true });
    addImageToCollectionMock.mockResolvedValue({ ok: true, imageId: 30, isSaved: true });
    const first = firstAction === 'default' ? store.toggleDefaultSave(createFeedItem(30)) : store.toggleCollectionMembership('travel', createFeedItem(30));
    expect(store.isPending(30)).toBe(true);
    expect(store.isCollectionPending('another-collection', 30)).toBe(true);
    await store.toggleDefaultSave(createFeedItem(30));
    await store.toggleCollectionMembership('another-collection', createFeedItem(30));
    expect(saveImageMock).not.toHaveBeenCalled();
    expect(addImageToCollectionMock).not.toHaveBeenCalled();
    await store.toggleCollectionMembership('travel', createFeedItem(31));
    expect(addImageToCollectionMock).toHaveBeenCalledExactlyOnceWith('travel', 31);
    initialized();
    await vi.waitFor(() => expect(refreshed).toBeTypeOf('function'));
    await store.toggleDefaultSave(createFeedItem(30));
    await store.toggleCollectionMembership('another-collection', createFeedItem(30));
    expect(saveImageMock).toHaveBeenCalledTimes(firstAction === 'default' ? 1 : 0);
    expect(addImageToCollectionMock).toHaveBeenCalledTimes(firstAction === 'custom' ? 2 : 1);
    refreshed(); await first;
    expect(store.pendingImageIds).toEqual([]);
    expect(store.pendingCollectionKeys).toEqual([]);
  });

  it('rejects shared custom membership failures so the popover can keep the inline error visible', async () => {
    const savedCollection = createCollection('saved', 'Saved', true);
    const travelCollection = createCollection('travel', 'Travel');
    const item = createFeedItem(12);

    fetchCollectionsMock.mockResolvedValue({
      items: [savedCollection, travelCollection]
    });
    fetchImageCollectionsMock.mockResolvedValue({
      imageId: item.id,
      isSaved: true,
      items: [
        { ...savedCollection, containsImage: true },
        { ...travelCollection, containsImage: false }
      ]
    });
    addImageToCollectionMock.mockRejectedValue(new Error('Add failed'));

    const collectionsStore = useCollectionsStore();
    await collectionsStore.initialize();

    await expect(collectionsStore.toggleCollectionMembership('travel', item)).rejects.toThrow('Add failed');
    expect(collectionsStore.error).toBe('Add failed');
    expect(collectionsStore.pendingCollectionKeys).toEqual([]);
  });

  it('ignores a slow collection A response that arrives after switching to fast collection B', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const alpha = createCollection('alpha', 'Alpha');
    const beta = createCollection('beta', 'Beta');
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
          total: 1,
          hasMore: false
        });
      }
      throw new Error(`Unexpected fetchCollectionImages(${slug}, ${page})`);
    });

    const store = useCollectionsStore();
    await store.initialize();

    const alphaPromise = store.loadCollection('alpha', true);
    await vi.waitFor(() => expect(resolveAlpha).toBeTypeOf('function'));

    await store.loadCollection('beta', true);

    expect(fetchCollectionImagesMock).toHaveBeenCalledWith('beta', 1, 24);
    expect(store.currentCollection?.slug).toBe('beta');
    expect(store.currentImages.map((item) => item.id)).toEqual([201]);
    expect(store.currentPage).toBe(2);
    expect(store.currentHasMore).toBe(false);
    expect(store.loadingCollection).toBe(false);

    resolveAlpha({
      collection: alpha,
      items: [{ ...createFeedItem(101), isSaved: true }],
      page: 1,
      limit: 24,
      total: 2,
      hasMore: true
    });
    await alphaPromise;

    expect(store.currentCollection?.slug).toBe('beta');
    expect(store.currentCollection?.name).toBe('Beta');
    expect(store.currentImages.map((item) => item.id)).toEqual([201]);
    expect(store.currentPage).toBe(2);
    expect(store.currentHasMore).toBe(false);
    expect(store.loadingCollection).toBe(false);
    expect(store.collectionError).toBeNull();
    expect(store.savedStateByImageId[101]).toBeUndefined();
  });

  it('keeps B loading when slow A resolves first while slow B is still pending, then commits B', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const alpha = createCollection('alpha', 'Alpha');
    const beta = createCollection('beta', 'Beta');
    fetchCollectionsMock.mockResolvedValue({ items: [saved, alpha, beta] });

    let resolveAlpha!: (value: unknown) => void;
    let resolveBeta!: (value: unknown) => void;
    fetchCollectionImagesMock.mockImplementation((slug: string) => {
      if (slug === 'alpha') {
        return new Promise((resolve) => {
          resolveAlpha = resolve;
        });
      }
      if (slug === 'beta') {
        return new Promise((resolve) => {
          resolveBeta = resolve;
        });
      }
      throw new Error(`Unexpected slug ${slug}`);
    });

    const store = useCollectionsStore();
    await store.initialize();

    const alphaPromise = store.loadCollection('alpha', true);
    await vi.waitFor(() => expect(resolveAlpha).toBeTypeOf('function'));

    const betaPromise = store.loadCollection('beta', true);
    await vi.waitFor(() => expect(resolveBeta).toBeTypeOf('function'));

    resolveAlpha({
      collection: alpha,
      items: [createFeedItem(101)],
      page: 1,
      limit: 24,
      total: 1,
      hasMore: true
    });
    await alphaPromise;

    expect(store.loadingCollection).toBe(true);
    expect(store.currentCollection).toBeNull();
    expect(store.currentImages).toEqual([]);
    expect(store.currentPage).toBe(1);
    expect(store.collectionError).toBeNull();

    resolveBeta({
      collection: beta,
      items: [createFeedItem(201), createFeedItem(202)],
      page: 1,
      limit: 24,
      total: 2,
      hasMore: false
    });
    await betaPromise;

    expect(store.loadingCollection).toBe(false);
    expect(store.currentCollection?.slug).toBe('beta');
    expect(store.currentImages.map((item) => item.id)).toEqual([201, 202]);
    expect(store.currentPage).toBe(2);
    expect(store.currentHasMore).toBe(false);
    expect(store.collectionError).toBeNull();
  });

  it('ignores a stale collection A error after switching to collection B whether B is loading or loaded', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const alpha = createCollection('alpha', 'Alpha');
    const beta = createCollection('beta', 'Beta');
    const gamma = createCollection('gamma', 'Gamma');
    fetchCollectionsMock.mockResolvedValue({ items: [saved, alpha, beta, gamma] });

    let rejectAlpha!: (reason?: unknown) => void;
    let resolveBeta!: (value: unknown) => void;
    let rejectBeta!: (reason?: unknown) => void;
    fetchCollectionImagesMock.mockImplementation((slug: string) => {
      if (slug === 'alpha') {
        return new Promise((_resolve, reject) => {
          rejectAlpha = reject;
        });
      }
      if (slug === 'beta') {
        return new Promise((resolve, reject) => {
          resolveBeta = resolve;
          rejectBeta = reject;
        });
      }
      if (slug === 'gamma') {
        return Promise.resolve({
          collection: gamma,
          items: [createFeedItem(301)],
          page: 1,
          limit: 24,
          total: 1,
          hasMore: false
        });
      }
      throw new Error(`Unexpected slug ${slug}`);
    });

    const store = useCollectionsStore();
    await store.initialize();

    // Case 1: A rejects while B is still loading
    const alphaPromise = store.loadCollection('alpha', true);
    await vi.waitFor(() => expect(rejectAlpha).toBeTypeOf('function'));

    const betaPromise = store.loadCollection('beta', true);
    await vi.waitFor(() => expect(resolveBeta).toBeTypeOf('function'));

    rejectAlpha(new Error('Alpha network failure'));
    await alphaPromise;

    expect(store.collectionError).toBeNull();
    expect(store.loadingCollection).toBe(true);

    // Case 2: switch to fast Gamma while Beta is still pending, then Beta rejects after Gamma loaded
    await store.loadCollection('gamma', true);
    expect(store.currentCollection?.slug).toBe('gamma');
    expect(store.loadingCollection).toBe(false);

    rejectBeta(new Error('Beta late failure'));
    await betaPromise;

    expect(store.currentCollection?.slug).toBe('gamma');
    expect(store.currentImages.map((item) => item.id)).toEqual([301]);
    expect(store.collectionError).toBeNull();
    expect(store.loadingCollection).toBe(false);
  });

  it('ignores stale collection A loadMore (page 2) responses and errors after switching to collection B', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const alpha = createCollection('alpha', 'Alpha');
    const beta = createCollection('beta', 'Beta');
    fetchCollectionsMock.mockResolvedValue({ items: [saved, alpha, beta] });

    let resolveAlphaPage2!: (value: unknown) => void;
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

    const store = useCollectionsStore();
    await store.initialize();

    await store.loadCollection('alpha', true);
    expect(store.currentImages.map((item) => item.id)).toEqual([101]);
    expect(store.currentPage).toBe(2);

    const alphaPage2Promise = store.loadCollection('alpha', false);
    await vi.waitFor(() => expect(resolveAlphaPage2).toBeTypeOf('function'));

    await store.loadCollection('beta', true);
    expect(store.currentCollection?.slug).toBe('beta');
    expect(store.currentImages.map((item) => item.id)).toEqual([201]);
    expect(store.currentPage).toBe(2);

    resolveAlphaPage2({
      collection: alpha,
      items: [createFeedItem(102)],
      page: 2,
      limit: 24,
      total: 2,
      hasMore: false
    });
    await alphaPage2Promise;

    expect(store.currentCollection?.slug).toBe('beta');
    expect(store.currentImages.map((item) => item.id)).toEqual([201]);
    expect(store.currentPage).toBe(2);
    expect(store.currentHasMore).toBe(true);
    expect(store.loadingCollection).toBe(false);

    // Loading page 2 of B still works cleanly and only appends B's page 2 items.
    await store.loadCollection('beta', false);
    expect(store.currentImages.map((item) => item.id)).toEqual([201, 202]);
    expect(store.currentPage).toBe(3);
    expect(store.currentHasMore).toBe(false);
  });

  it('scopes loadMore strictly to the currently loaded slug and deduplicates concurrent loadMore calls', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const beta = createCollection('beta', 'Beta');
    fetchCollectionsMock.mockResolvedValue({ items: [saved, beta] });

    let resolveBetaPage2!: (value: unknown) => void;
    fetchCollectionImagesMock.mockImplementation((slug: string, page: number) => {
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
        return new Promise((resolve) => {
          resolveBetaPage2 = resolve;
        });
      }
      throw new Error(`Unexpected fetchCollectionImages(${slug}, ${page})`);
    });

    const store = useCollectionsStore();
    await store.initialize();

    // Pagination before any collection is loaded is refused.
    await store.loadCollection('beta', false);
    expect(fetchCollectionImagesMock).not.toHaveBeenCalled();

    await store.loadCollection('beta', true);
    expect(fetchCollectionImagesMock).toHaveBeenCalledTimes(1);

    // Pagination for a mismatched slug is refused.
    await store.loadCollection('alpha', false);
    expect(fetchCollectionImagesMock).toHaveBeenCalledTimes(1);

    // Duplicate concurrent loadMore for the same slug only issues one request.
    const page2First = store.loadCollection('beta', false);
    await vi.waitFor(() => expect(resolveBetaPage2).toBeTypeOf('function'));
    await store.loadCollection('beta', false);
    expect(fetchCollectionImagesMock).toHaveBeenCalledTimes(2);

    resolveBetaPage2({
      collection: beta,
      items: [createFeedItem(202)],
      page: 2,
      limit: 24,
      total: 2,
      hasMore: false
    });
    await page2First;

    expect(store.currentImages.map((item) => item.id)).toEqual([201, 202]);
    expect(store.currentHasMore).toBe(false);
  });

  it('invalidates in-flight collection loads across resetForRebuild, clearCurrentCollection, cold initialize switch, and delete', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const alpha = createCollection('alpha', 'Alpha');
    const beta = createCollection('beta', 'Beta');

    // 1. Cold initialize switch: A waits on fetchCollections, user switches to B before init resolves -> A never fetches images.
    let resolveCollections!: (value: unknown) => void;
    fetchCollectionsMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveCollections = resolve;
    }));
    fetchCollectionImagesMock.mockImplementation((slug: string, page: number) => {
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
      throw new Error(`Unexpected fetchCollectionImages(${slug}, ${page})`);
    });

    const store = useCollectionsStore();
    const coldAlpha = store.loadCollection('alpha', true);
    const coldBeta = store.loadCollection('beta', true);
    await vi.waitFor(() => expect(resolveCollections).toBeTypeOf('function'));
    resolveCollections({ items: [saved, alpha, beta] });
    await Promise.all([coldAlpha, coldBeta]);

    expect(fetchCollectionsMock).toHaveBeenCalledTimes(1);
    expect(fetchCollectionImagesMock).toHaveBeenCalledTimes(1);
    expect(fetchCollectionImagesMock).toHaveBeenCalledWith('beta', 1, 24);
    expect(store.currentCollection?.slug).toBe('beta');

    // 2. clearCurrentCollection ignores mismatched slug, clears matching slug, and drops late responses.
    store.clearCurrentCollection('alpha');
    expect(store.currentCollection?.slug).toBe('beta');

    let resolveBetaPage2!: (value: unknown) => void;
    fetchCollectionImagesMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveBetaPage2 = resolve;
    }));
    const pendingBetaPage2 = store.loadCollection('beta', false);
    await vi.waitFor(() => expect(resolveBetaPage2).toBeTypeOf('function'));

    store.clearCurrentCollection('beta');
    expect(store.currentCollection).toBeNull();
    expect(store.currentImages).toEqual([]);
    expect(store.loadingCollection).toBe(false);

    resolveBetaPage2({
      collection: beta,
      items: [createFeedItem(202)],
      page: 2,
      limit: 24,
      total: 2,
      hasMore: false
    });
    await pendingBetaPage2;
    expect(store.currentCollection).toBeNull();
    expect(store.currentImages).toEqual([]);

    // 3. resetForRebuild (auth/identity change) drops late responses and errors.
    let resolveAfterRebuild!: (value: unknown) => void;
    fetchCollectionImagesMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveAfterRebuild = resolve;
    }));
    const pendingAlpha = store.loadCollection('alpha', true);
    await vi.waitFor(() => expect(resolveAfterRebuild).toBeTypeOf('function'));

    store.resetForRebuild();
    resolveAfterRebuild({
      collection: alpha,
      items: [createFeedItem(101)],
      page: 1,
      limit: 24,
      total: 1,
      hasMore: false
    });
    await pendingAlpha;

    expect(store.currentCollection).toBeNull();
    expect(store.currentImages).toEqual([]);
    expect(store.loadingCollection).toBe(false);
    expect(store.collectionError).toBeNull();

    // 4. Deleting the active collection invalidates its in-flight loadMore so it cannot resurrect.
    fetchCollectionsMock.mockResolvedValue({ items: [saved, alpha] });
    fetchCollectionImagesMock.mockResolvedValueOnce({
      collection: alpha,
      items: [createFeedItem(101)],
      page: 1,
      limit: 24,
      total: 2,
      hasMore: true
    });
    await store.loadCollection('alpha', true);

    let resolveDeletedPage2!: (value: unknown) => void;
    fetchCollectionImagesMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveDeletedPage2 = resolve;
    }));
    const deletedPage2 = store.loadCollection('alpha', false);
    await vi.waitFor(() => expect(resolveDeletedPage2).toBeTypeOf('function'));

    deleteCollectionMock.mockResolvedValue({ ok: true, collection: alpha });
    fetchCollectionsMock.mockResolvedValue({ items: [saved] });
    await store.deleteCollection('alpha');
    expect(store.currentCollection).toBeNull();

    resolveDeletedPage2({
      collection: alpha,
      items: [createFeedItem(102)],
      page: 2,
      limit: 24,
      total: 2,
      hasMore: false
    });
    await deletedPage2;
    expect(store.currentCollection).toBeNull();
    expect(store.currentImages).toEqual([]);
  });

  it('preserves default saved collection protection and fast switching in local mode', async () => {
    useLocalCollectionsMode();
    const store = useCollectionsStore();
    const itemA = createFeedItem(71);
    const itemB = createFeedItem(72);

    await store.initialize();
    await store.createAndAdd('Alpha', itemA);
    await store.createAndAdd('Beta', itemB);

    await expect(store.updateCollectionName('saved', 'Renamed')).rejects.toThrow('Collection not found.');
    await expect(store.deleteCollection('saved')).rejects.toThrow('Collection not found.');

    const alphaLoad = store.loadCollection('alpha', true);
    const betaLoad = store.loadCollection('beta', true);
    await Promise.all([alphaLoad, betaLoad]);

    expect(store.currentCollection?.slug).toBe('beta');
    expect(store.currentImages.map((item) => item.id)).toEqual([72]);
    expect(store.loadingCollection).toBe(false);
    expect(fetchCollectionImagesMock).not.toHaveBeenCalled();
    expect(updateCollectionMock).not.toHaveBeenCalled();
    expect(deleteCollectionMock).not.toHaveBeenCalled();
  });

  it('never seeds local saved/bookmarked state from server item.isSaved in anonymous public mode and saves on first click (§6.3c)', async () => {
    useLocalCollectionsMode();
    const store = useCollectionsStore();
    const itemWithLeakedSaved: FeedItem = {
      ...createFeedItem(88),
      isSaved: true
    };

    // Even before initialize(), syncSavedState must ignore server isSaved when canUseSharedCollections is false
    store.syncSavedState(itemWithLeakedSaved);
    expect(store.isSaved(88)).toBe(false);
    expect(store.isBookmarked(88)).toBe(false);

    await store.initialize();
    store.syncSavedState(itemWithLeakedSaved);
    expect(store.isSaved(88)).toBe(false);
    expect(store.isBookmarked(88)).toBe(false);

    // First click in fresh anonymous browser MUST save into localStorage (not attempt removing a non-existent entry)
    await store.toggleDefaultSave(itemWithLeakedSaved);
    expect(store.isSaved(88)).toBe(true);
    expect(store.isBookmarked(88)).toBe(true);
    expect(store.defaultCollection?.itemCount).toBe(1);
    expect(window.localStorage.getItem('foldergram-local-collections-v1')).toContain('"id":88');
    expect(saveImageMock).not.toHaveBeenCalled();
    expect(unsaveImageMock).not.toHaveBeenCalled();

    // Second click unsaves cleanly
    await store.toggleDefaultSave(itemWithLeakedSaved);
    expect(store.isSaved(88)).toBe(false);
    expect(store.isBookmarked(88)).toBe(false);
    expect(store.defaultCollection?.itemCount).toBe(0);
  });

  it('clears shared saved/membership cache when transitioning from authenticated shared mode to anonymous local mode on logout (§6.3c)', async () => {
    const authStore = useAuthStore();
    const savedCollection = createCollection('saved', 'Saved', true);
    fetchCollectionsMock.mockResolvedValue({ items: [savedCollection] });
    fetchImageCollectionsMock.mockResolvedValue({
      imageId: 91,
      isSaved: true,
      items: [{ ...savedCollection, containsImage: true }]
    });

    const store = useCollectionsStore();
    const item: FeedItem = { ...createFeedItem(91), isSaved: true };
    await store.initialize();
    store.syncSavedState(item);
    await store.fetchMembership(91);
    expect(store.isSaved(91)).toBe(true);
    expect(store.isBookmarked(91)).toBe(true);

    // Simulate logout to anonymous public browsing
    useLocalCollectionsMode();
    await store.initialize();
    store.syncSavedState(item);

    expect(store.mode).toBe('local');
    expect(store.isSaved(91)).toBe(false);
    expect(store.isBookmarked(91)).toBe(false);
    expect(store.membershipByImageId[91]).toBeUndefined();

    // Simulate logging back in as admin -> shared mode syncSavedState works as before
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
    await store.initialize();
    store.syncSavedState(item);
    expect(store.mode).toBe('shared');
    expect(store.isSaved(91)).toBe(true);
    expect(store.isBookmarked(91)).toBe(true);
  });

  it('[PR52-P1-1] drops late fetchMembership/refresh responses after logout AND clears local caches synchronously before shared fetchCollections even if first fetch fails', async () => {
    const authStore = useAuthStore();
    const savedCollection = createCollection('saved', 'Saved', true);
    const secretCollection = createCollection('secret-admin', 'Secret Admin Vault', false);
    fetchCollectionsMock.mockResolvedValue({ items: [savedCollection, secretCollection] });

    const store = useCollectionsStore();
    await store.initialize();

    // 1. Start in-flight admin fetchMembership(91), then logout to local mode before it resolves!
    let resolveAdminMembership!: (value: unknown) => void;
    fetchImageCollectionsMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAdminMembership = resolve;
        })
    );
    const pendingMembership = store.fetchMembership(91);
    await vi.waitFor(() => expect(resolveAdminMembership).toBeTypeOf('function'));

    // Logout -> resetForRebuild() switches to local mode
    useLocalCollectionsMode();
    store.resetForRebuild();
    await store.initialize();

    // Late admin response arrives -> MUST be discarded so anonymous session sees zero private collections!
    resolveAdminMembership({
      imageId: 91,
      isSaved: true,
      items: [
        { ...savedCollection, containsImage: true },
        { ...secretCollection, containsImage: true }
      ]
    });
    await pendingMembership;

    expect(store.mode).toBe('local');
    expect(store.isSaved(91)).toBe(false);
    expect(store.isBookmarked(91)).toBe(false);
    expect(store.membershipByImageId[91]).toBeUndefined();

    // 2. Save item 95 locally in anonymous mode, then log in as admin where FIRST fetchCollections() fails!
    await store.toggleDefaultSave(createFeedItem(95));
    expect(store.isSaved(95)).toBe(true);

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
    fetchCollectionsMock.mockRejectedValueOnce(new Error('transient-network-error'));
    await store.initialize();
    // Even though first shared fetchCollections() failed, local saved state for #95 MUST already be cleared!
    expect(store.mode).toBe('shared');
    expect(store.isSaved(95)).toBe(false);
    expect(store.isBookmarked(95)).toBe(false);

    // Retry initialize() succeeds -> local item #95 STILL never leaks into shared mode!
    fetchCollectionsMock.mockResolvedValueOnce({ items: [savedCollection] });
    await store.initialize();
    expect(store.initialized).toBe(true);
    expect(store.isSaved(95)).toBe(false);
    expect(store.isBookmarked(95)).toBe(false);
  });

  it('refreshes shared collections/covers/active detail after library removal while preserving local guest collections and sibling Home saved icons (§8.2)', async () => {
    const savedBefore = { ...createCollection('saved', 'Saved', true), itemCount: 2 };
    const savedAfter = { ...createCollection('saved', 'Saved', true), itemCount: 1 };
    const alphaBefore = { ...createCollection('alpha', 'Alpha'), itemCount: 2 };
    const alphaAfter = { ...createCollection('alpha', 'Alpha'), itemCount: 1 };

    fetchCollectionsMock.mockResolvedValueOnce({ items: [savedBefore, alphaBefore] });
    fetchCollectionImagesMock.mockResolvedValueOnce({
      collection: alphaBefore,
      items: [
        { ...createFeedItem(101), isSaved: true },
        { ...createFeedItem(102), isSaved: true }
      ],
      page: 1,
      limit: 24,
      total: 2,
      hasMore: false
    });

    const store = useCollectionsStore();
    await store.loadCollection('alpha', true);
    expect(store.isSaved(101)).toBe(true);
    expect(store.isSaved(102)).toBe(true);
    expect(store.currentImages.map((item) => item.id)).toEqual([101, 102]);

    // Case 1: scoped removal of post #101 drops #101, preserves sibling #102 saved state, and refreshes summaries & active collection
    fetchCollectionsMock.mockResolvedValueOnce({ items: [savedAfter, alphaAfter] });
    fetchCollectionImagesMock.mockResolvedValueOnce({
      collection: alphaAfter,
      items: [{ ...createFeedItem(102), isSaved: true }],
      page: 1,
      limit: 24,
      total: 1,
      hasMore: false
    });

    await store.refreshAfterLibraryMutation({ removedPostIds: [101] });
    expect(store.isSaved(101)).toBe(false);
    expect(store.isSaved(102)).toBe(true);
    expect(store.items.find((item) => item.slug === 'alpha')?.itemCount).toBe(1);
    expect(store.currentCollection?.itemCount).toBe(1);
    expect(store.currentImages.map((item) => item.id)).toEqual([102]);

    // Case 2: broad invalidation (no removedPostIds) clears membership/saved caches and drops late pre-mutation fetchCollectionImages
    let resolveLatePage!: (value: unknown) => void;
    fetchCollectionImagesMock.mockImplementationOnce(() => new Promise((resolve) => { resolveLatePage = resolve; }));
    const staleLoad = store.loadCollection('alpha', true);
    await vi.waitFor(() => expect(resolveLatePage).toBeTypeOf('function'));

    fetchCollectionsMock.mockResolvedValueOnce({ items: [savedAfter] });
    fetchCollectionImagesMock.mockResolvedValueOnce({
      collection: alphaAfter,
      items: [],
      page: 1,
      limit: 24,
      total: 0,
      hasMore: false
    });
    await store.refreshAfterLibraryMutation();
    resolveLatePage({
      collection: alphaBefore,
      items: [{ ...createFeedItem(101), isSaved: true }],
      page: 1,
      limit: 24,
      total: 2,
      hasMore: false
    });
    await staleLoad;
    expect(store.currentImages).toEqual([]);

    // Case 3: guest local mode -> refreshAfterLibraryMutation is a strict no-op and never touches localStorage
    useLocalCollectionsMode();
    store.resetForRebuild();
    await store.initialize();
    await store.toggleDefaultSave(createFeedItem(301));
    const localBefore = window.localStorage.getItem('foldergram-local-collections-v1');
    fetchCollectionsMock.mockClear();
    fetchCollectionImagesMock.mockClear();

    await store.refreshAfterLibraryMutation();
    expect(window.localStorage.getItem('foldergram-local-collections-v1')).toBe(localBefore);
    expect(store.isSaved(301)).toBe(true);
    expect(fetchCollectionsMock).not.toHaveBeenCalled();
    expect(fetchCollectionImagesMock).not.toHaveBeenCalled();
  });

  it('clears loadingCollection on refreshAfterLibraryMutation and ignores stale rejected initialize/loadCollection errors (P2-5)', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const alpha = createCollection('alpha', 'Alpha');
    fetchCollectionsMock.mockResolvedValueOnce({ items: [saved, alpha] });

    // Start an in-flight loadCollection('alpha') that will be invalidated and later reject
    let rejectInFlightImages!: (error: Error) => void;
    fetchCollectionImagesMock.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectInFlightImages = reject; })
    );

    const store = useCollectionsStore();
    const staleLoad = store.loadCollection('alpha', true);
    await vi.waitFor(() => expect(rejectInFlightImages).toBeTypeOf('function'));
    expect(store.loadingCollection).toBe(true);

    // refreshAfterLibraryMutation starts initialize(true); during that await, mode switches to local so trailing loadCollection is skipped
    let rejectRefreshInit!: (error: Error) => void;
    fetchCollectionsMock.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectRefreshInit = reject; })
    );
    const refreshPromise = store.refreshAfterLibraryMutation();
    await vi.waitFor(() => expect(rejectRefreshInit).toBeTypeOf('function'));

    // loadingCollection must already be cleared (never stuck true!)
    expect(store.loadingCollection).toBe(false);

    // Switch to local mode while stale shared requests are still pending
    useLocalCollectionsMode();
    store.resetForRebuild();
    await store.initialize();

    // Now both stale shared promises reject -> neither may pollute local mode error / collectionError or loading flags
    rejectInFlightImages(new Error('stale-collection-images-error'));
    rejectRefreshInit(new Error('stale-collections-init-error'));
    await Promise.all([staleLoad, refreshPromise]);

    expect(store.mode).toBe('local');
    expect(store.loadingCollection).toBe(false);
    expect(store.loading).toBe(false);
    expect(store.error).toBeNull();
    expect(store.collectionError).toBeNull();
  });

  it('Post-PR71 P2-03 + M-04: deleting unrelated B preserves rollback/error and post-save refresh for A, deleting A does not resurrect A, and mode switch isolates createAndAdd/changeCollectionMembership', async () => {
    const saved = createCollection('saved', 'Saved', true);
    const alpha = createCollection('alpha', 'Alpha');
    fetchCollectionsMock.mockResolvedValue({ items: [saved, alpha] });

    const store = useCollectionsStore();
    await store.initialize();

    // 1. Delete unrelated post B (202) while saveImage(A=101) is in flight -> failure MUST roll back saved/bookmarked AND return error
    let rejectSaveA!: (error: Error) => void;
    saveImageMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSaveA = reject; }));
    const failSavePromise = store.toggleDefaultSave({ ...createFeedItem(101), isSaved: false });
    await vi.waitFor(() => expect(rejectSaveA).toBeTypeOf('function'));
    expect(store.isSaved(101)).toBe(true);
    expect(store.isBookmarked(101)).toBe(true);

    await store.refreshAfterLibraryMutation({ removedPostIds: [202] });
    rejectSaveA(new Error('save-failed-during-delete-b'));
    const errorReturned = await failSavePromise;
    expect(errorReturned).toBe('save-failed-during-delete-b');
    expect(store.isSaved(101)).toBe(false);
    expect(store.isBookmarked(101)).toBe(false);

    // 2. Delete unrelated post B (202) while saveImage(A=101) succeeds -> MUST still trigger refreshAfterMembershipChange(101)
    let resolveSaveA!: () => void;
    saveImageMock.mockImplementationOnce(() => new Promise((resolve) => { resolveSaveA = () => resolve({ ok: true, id: 101, isSaved: true }); }));
    fetchImageCollectionsMock.mockResolvedValueOnce({
      imageId: 101,
      isSaved: true,
      items: [{ ...saved, containsImage: true }, { ...alpha, containsImage: false }]
    });
    const okSavePromise = store.toggleDefaultSave({ ...createFeedItem(101), isSaved: false });
    await vi.waitFor(() => expect(resolveSaveA).toBeTypeOf('function'));
    await store.refreshAfterLibraryMutation({ removedPostIds: [202] });
    fetchCollectionsMock.mockClear();
    fetchImageCollectionsMock.mockClear();
    resolveSaveA();
    await okSavePromise;
    expect(fetchCollectionsMock).toHaveBeenCalledTimes(1);
    expect(fetchImageCollectionsMock).toHaveBeenCalledWith(101);
    expect(store.isSaved(101)).toBe(true);

    // 3. Delete A (101) ITSELF while unsaveImage(101) rejects -> MUST NOT resurrect savedStateByImageId[101] or set stale error
    let rejectUnsaveA!: (error: Error) => void;
    unsaveImageMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectUnsaveA = reject; }));
    const unsavePromise = store.toggleDefaultSave({ ...createFeedItem(101), isSaved: true });
    await vi.waitFor(() => expect(rejectUnsaveA).toBeTypeOf('function'));
    await store.refreshAfterLibraryMutation({ removedPostIds: [101] });
    rejectUnsaveA(new Error('404 not found'));
    const unsaveResult = await unsavePromise;
    expect(unsaveResult).toBeUndefined();
    expect(store.isSaved(101)).toBe(false);
    expect(store.isBookmarked(101)).toBe(false);
    expect(store.error).toBeNull();

    // 4. M-04: createAndAdd in shared mode interrupted by logout/switch to local mode ->
    //    NEVER injects old shared collection into local items/localStorage or pollutes local error!
    let resolveCreateShared!: (value: { collection: CollectionSummary }) => void;
    createCollectionMock.mockImplementationOnce(() => new Promise((resolve) => { resolveCreateShared = resolve; }));
    const createPromise = store.createAndAdd('Secret Admin Set', { ...createFeedItem(105), isSaved: false });
    await vi.waitFor(() => expect(resolveCreateShared).toBeTypeOf('function'));

    useLocalCollectionsMode();
    store.resetForRebuild();
    await store.initialize();
    const localBefore = window.localStorage.getItem('foldergram-local-collections-v1');

    resolveCreateShared({ collection: createCollection('secret-admin-set', 'Secret Admin Set') });
    await createPromise;

    expect(store.mode).toBe('local');
    expect(store.items.some((c) => c.slug === 'secret-admin-set')).toBe(false);
    expect(window.localStorage.getItem('foldergram-local-collections-v1')).toBe(localBefore);
    expect(store.error).toBeNull();
    expect(addImageToCollectionMock).not.toHaveBeenCalled();

    // 5. M-04: changeCollectionMembership rejection after mode switch does NOT pollute new mode store.error
    useAuthStore().$patch({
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
    store.resetForRebuild();
    await store.initialize();
    fetchImageCollectionsMock.mockResolvedValueOnce({
      imageId: 106,
      isSaved: false,
      items: [{ ...saved, containsImage: false }, { ...alpha, containsImage: false }]
    });
    let rejectAdd!: (error: Error) => void;
    addImageToCollectionMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectAdd = reject; }));
    const toggleMemberPromise = store.toggleCollectionMembership('alpha', { ...createFeedItem(106), isSaved: false });
    await vi.waitFor(() => expect(rejectAdd).toBeTypeOf('function'));

    useLocalCollectionsMode();
    store.resetForRebuild();
    await store.initialize();

    rejectAdd(new Error('stale-shared-add-error'));
    await toggleMemberPromise;
    expect(store.mode).toBe('local');
    expect(store.error).toBeNull();
  });
});
