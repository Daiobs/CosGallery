import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '../locales';
import type { FeedItem } from '../types/api';
import { useLikesStore } from './likes';
import { useAuthStore } from './auth';
import * as galleryApi from '../api/gallery';

function createFeedItem(id: number): FeedItem {
  return {
    id,
    folderId: 1,
    folderSlug: 'animal-planet',
    folderName: 'Animal Planet',
    folderPath: 'animal-planet',
    folderBreadcrumb: null,
    filename: `post-${id}.jpg`,
    width: 1080,
    height: 1350,
    mediaType: 'image',
    durationMs: null,
    isAnimated: false,
    thumbnailUrl: `/thumbs/${id}.webp`,
    previewUrl: `/previews/${id}.webp`,
    sortTimestamp: 1_777_000_000_000 + id,
    takenAt: 1_777_000_000_000 + id
  };
}

describe('useLikesStore localization', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    i18n.global.locale.value = 'en';
  });

  it('reacts to locale changes for shared and local saved-item labels', () => {
    const store = useLikesStore();

    store.syncFromItems([createFeedItem(1)], 'shared');

    expect(store.collectionLabel).toBe('Likes');
    expect(store.collectionSectionLabel).toBe('Liked content');

    i18n.global.locale.value = 'zh';

    expect(store.collectionLabel).toBe('赞过');
    expect(store.collectionSectionLabel).toBe('已赞内容');
    expect(store.toggleAriaLabel(false)).toBe('点赞此内容');

    store.syncFromItems([createFeedItem(2)], 'local');

    expect(store.collectionLabel).toBe('收藏');
    expect(store.collectionSectionLabel).toBe('收藏内容');
    expect(store.toggleAriaLabel(true)).toBe('取消收藏此内容');
  });

  it('filters liked items by folder slug and folder id lists while preserving order', () => {
    const store = useLikesStore();
    const first = createFeedItem(1);
    const second = { ...createFeedItem(2), folderSlug: 'other-folder', folderId: 2 };
    const third = createFeedItem(3);
    const fourth = { ...createFeedItem(4), folderSlug: 'creator-alt', folderId: 2290 };

    store.syncFromItems([first, second, third, fourth], 'shared');

    expect(store.itemsForFolder('animal-planet').map((item) => item.id)).toEqual([1, 3]);
    expect(store.itemsForFolders([1, 2290]).map((item) => item.id)).toEqual([1, 3, 4]);
    expect(store.itemsForFolders([]).map((item) => item.id)).toEqual([]);

    store.items = store.items.filter((item) => item.id !== 1);
    expect(store.itemsForFolder('animal-planet').map((item) => item.id)).toEqual([3]);
    expect(store.itemsForFolders([1, 2290]).map((item) => item.id)).toEqual([3, 4]);
  });
});

describe('like action recovery', () => {
  beforeEach(() => { setActivePinia(createPinia()); window.localStorage.clear(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('rolls back failed add/remove requests, keeps errors per item and clears an error on retry', async () => {
    useAuthStore().$patch({ likesMode: 'shared', capabilities: { canUseSharedLikes: true } });
    const store = useLikesStore();
    const like = vi.spyOn(galleryApi, 'likeImage').mockRejectedValueOnce(new Error('Add failed')).mockResolvedValue({ id: 1, liked: true, ok: true });
    const unlike = vi.spyOn(galleryApi, 'unlikeImage').mockRejectedValueOnce(new Error('Remove failed'));
    await store.toggleLike(createFeedItem(1));
    expect(store.isLiked(1)).toBe(false);
    expect(store.actionError(1)).toBe('Add failed');
    expect(store.actionError(2)).toBeNull();
    expect(store.error).toBeNull();
    await store.toggleLike(createFeedItem(2));
    expect(store.actionError(1)).toBe('Add failed');
    await store.toggleLike(createFeedItem(1));
    expect(store.isLiked(1)).toBe(true);
    expect(store.actionError(1)).toBeNull();
    await store.toggleLike(createFeedItem(1));
    expect(unlike).toHaveBeenCalledOnce();
    expect(like).toHaveBeenCalledTimes(3);
    expect(store.isLiked(1)).toBe(true);
    expect(store.actionError(1)).toBe('Remove failed');
    expect(store.pendingIds).toEqual([]);
  });

  it('does not repeat a failed localStorage write or leave the favorite button pending', async () => {
    useAuthStore().$patch({ likesMode: 'local', capabilities: { canUseSharedLikes: false, canUseLocalFavorites: true } });
    const store = useLikesStore();
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('Storage full'); });
    await expect(store.toggleLike(createFeedItem(1))).resolves.toBeUndefined();
    expect(write).toHaveBeenCalledOnce();
    expect(store.isLiked(1)).toBe(false);
    expect(store.isPending(1)).toBe(false);
    expect(store.actionError(1)).toBe('Storage full');
    await store.toggleLike(createFeedItem(1));
    expect(store.isLiked(1)).toBe(true);
    expect(store.actionError(1)).toBeNull();
    expect(JSON.parse(window.localStorage.getItem('foldergram-local-favorites')!)[0].id).toBe(1);
  });

  it('Post-PR71 M-04: prevents deleted-item resurrection on unlike 404, isolates logout/mode-switch, preserves localStorage on uninitialized local toggle, and supersedes in-flight initialize(true)', async () => {
    const authStore = useAuthStore();
    authStore.$patch({ likesMode: 'shared', capabilities: { canUseSharedLikes: true, canUseLocalFavorites: false } });
    const store = useLikesStore();
    const itemA = createFeedItem(10);
    const itemB = createFeedItem(20);
    store.syncFromItems([itemA, itemB], 'shared');
    store.initialized = true;

    // 1. Delete itemA while unlikeImage(10) is in flight and rejects 404 -> MUST NOT resurrect itemA!
    let rejectUnlike!: (error: Error) => void;
    vi.spyOn(galleryApi, 'unlikeImage').mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectUnlike = reject; })
    );
    const unlikePromise = store.toggleLike(itemA);
    await vi.waitFor(() => expect(rejectUnlike).toBeTypeOf('function'));
    store.removeImage(10);
    rejectUnlike(new Error('404 Not Found'));
    await unlikePromise;
    expect(store.isLiked(10)).toBe(false);
    expect(store.items.some((entry) => entry.id === 10)).toBe(false);
    expect(store.actionError(10)).toBeNull();

    // 2. Logout / mode switch to local while shared fetchLikes() & unlikeImage(20) are in flight ->
    //    late shared resolution/rejection MUST NOT pollute guest local mode or localStorage!
    window.localStorage.setItem('foldergram-local-favorites', JSON.stringify([createFeedItem(99)]));
    let resolveSharedFetch!: (payload: { items: FeedItem[] }) => void;
    vi.spyOn(galleryApi, 'fetchLikes').mockImplementationOnce(
      () => new Promise((resolve) => { resolveSharedFetch = resolve as never; })
    );
    let rejectSharedUnlike!: (error: Error) => void;
    vi.spyOn(galleryApi, 'unlikeImage').mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectSharedUnlike = reject; })
    );

    const staleInitPromise = store.initialize(true);
    const staleUnlikePromise = store.toggleLike(itemB);
    await vi.waitFor(() => expect(resolveSharedFetch).toBeTypeOf('function'));
    await vi.waitFor(() => expect(rejectSharedUnlike).toBeTypeOf('function'));

    // Switch to guest local mode (superseding in-flight shared init even though loading === true!)
    authStore.$patch({ likesMode: 'local', capabilities: { canUseSharedLikes: false, canUseLocalFavorites: true } });
    await store.initialize();
    expect(store.mode).toBe('local');
    expect(store.likedIds).toEqual([99]);

    // Now stale shared responses arrive -> guest local mode stays 100% untouched!
    resolveSharedFetch({ items: [itemA, itemB] });
    rejectSharedUnlike(new Error('401 Unauthorized'));
    await Promise.all([staleInitPromise, staleUnlikePromise]);
    expect(store.mode).toBe('local');
    expect(store.likedIds).toEqual([99]);
    expect(store.actionError(20)).toBeNull();
    expect(JSON.parse(window.localStorage.getItem('foldergram-local-favorites')!).map((i: FeedItem) => i.id)).toEqual([99]);

    // 3. Uninitialized local toggleLike hydrates existing localStorage instead of wiping it!
    store.resetForRebuild();
    expect(store.initialized).toBe(false);
    await store.toggleLike(createFeedItem(100));
    expect(store.likedIds).toEqual([100, 99]);
    expect(JSON.parse(window.localStorage.getItem('foldergram-local-favorites')!).map((i: FeedItem) => i.id)).toEqual([100, 99]);
  });

  it('Post-PR71 P2-4 & P2-5: preserves restored trash items & fast-completed toggles across slow fetchLikes merge, and clears loading/old pendingIds on toggleLike mode switch', async () => {
    const authStore = useAuthStore();
    authStore.$patch({ likesMode: 'shared', capabilities: { canUseSharedLikes: true, canUseLocalFavorites: false } });
    const store = useLikesStore();
    const item10 = createFeedItem(10);
    const item20 = createFeedItem(20);
    const item30 = createFeedItem(30);
    const item40 = createFeedItem(40);
    store.syncFromItems([item10, item20, item30], 'shared');
    store.initialized = true;

    // P2-4: Delete item 10 earlier in the session, then restore it from trash.
    // During a later slow fetchLikes(), fast-completed toggles on item 40 (like) and item 30 (unlike) finish BEFORE fetchLikes() resolves.
    store.removeImage(10);
    expect(store.isLiked(10)).toBe(false);

    let resolveSlowFetch!: (payload: { items: FeedItem[] }) => void;
    vi.spyOn(galleryApi, 'fetchLikes').mockImplementationOnce(
      () => new Promise((resolve) => { resolveSlowFetch = resolve as never; })
    );
    vi.spyOn(galleryApi, 'likeImage').mockResolvedValueOnce({ imageId: 40, liked: true });
    vi.spyOn(galleryApi, 'unlikeImage').mockResolvedValueOnce({ imageId: 30, liked: false });

    const slowInit = store.initialize(true);
    await vi.waitFor(() => expect(resolveSlowFetch).toBeTypeOf('function'));

    // Both toggles complete fast and leave pendingIds before fetchLikes resolves
    await store.toggleLike(item40);
    await store.toggleLike(item30);
    expect(store.pendingIds).toEqual([]);
    expect(store.isLiked(40)).toBe(true);
    expect(store.isLiked(30)).toBe(false);

    // Server snapshot contains restored item10, item20, and stale item30 (without new item40)
    resolveSlowFetch({ items: [item10, item20, item30] });
    await slowInit;

    // Restored item10 is NOT swallowed, fast-completed like item40 is preserved, fast-completed unlike item30 is NOT resurrected!
    expect(store.isLiked(10)).toBe(true);
    expect(store.isLiked(20)).toBe(true);
    expect(store.isLiked(40)).toBe(true);
    expect(store.isLiked(30)).toBe(false);

    // P2-5: In-flight shared initialize() + pending shared toggleLike(10), then auth switches to local and user clicks toggleLike(10) immediately
    let resolveStaleInit!: (payload: { items: FeedItem[] }) => void;
    vi.spyOn(galleryApi, 'fetchLikes').mockImplementationOnce(
      () => new Promise((resolve) => { resolveStaleInit = resolve as never; })
    );
    let rejectStaleUnlike!: (error: Error) => void;
    vi.spyOn(galleryApi, 'unlikeImage').mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectStaleUnlike = reject; })
    );

    const staleInit = store.initialize(true);
    const staleToggle = store.toggleLike(item10);
    await vi.waitFor(() => expect(resolveStaleInit).toBeTypeOf('function'));
    await vi.waitFor(() => expect(rejectStaleUnlike).toBeTypeOf('function'));
    expect(store.loading).toBe(true);
    expect(store.isPending(10)).toBe(true);

    // Switch to guest local mode and click item10 directly via toggleLike()
    window.localStorage.clear();
    authStore.$patch({ likesMode: 'local', capabilities: { canUseSharedLikes: false, canUseLocalFavorites: true } });
    await store.toggleLike(item10);

    // Old shared pendingIds must NOT block local toggle, and loading must be cleared (NOT permanently stuck true)!
    expect(store.mode).toBe('local');
    expect(store.loading).toBe(false);
    expect(store.isLiked(10)).toBe(true);

    // Stale shared promises settle afterward without touching local state or loading
    resolveStaleInit({ items: [item20] });
    rejectStaleUnlike(new Error('401'));
    await Promise.all([staleInit, staleToggle]);
    expect(store.mode).toBe('local');
    expect(store.loading).toBe(false);
    expect(store.likedIds).toEqual([10]);
  });

  it('Post-PR78 RSI-B [R78-10]: refreshAfterLibraryMutation prevents unlikeImage 404 resurrection across all timings, clears stale 404 errors, keeps normal/targeted rollback & local no-op', async () => {
    const authStore = useAuthStore();
    authStore.$patch({ likesMode: 'shared', capabilities: { canUseSharedLikes: true, canUseLocalFavorites: false } });
    const store = useLikesStore();
    const item10 = createFeedItem(10);
    const item20 = createFeedItem(20);
    const item30 = createFeedItem(30);

    // 1) Sub-case A: unlikeImage(10) rejects 404 AFTER broad refreshAfterLibraryMutation() completes
    store.syncFromItems([item10], 'shared');
    store.initialized = true;
    let rejectUnlikeAfter!: (err: Error) => void;
    vi.spyOn(galleryApi, 'unlikeImage').mockImplementationOnce(
      () => new Promise((_res, rej) => { rejectUnlikeAfter = rej; })
    );
    vi.spyOn(galleryApi, 'fetchLikes').mockResolvedValueOnce({ items: [] });

    const unlikeAfterPromise = store.toggleLike(item10);
    await vi.waitFor(() => expect(rejectUnlikeAfter).toBeTypeOf('function'));
    await store.refreshAfterLibraryMutation();
    expect(store.items).toEqual([]);
    expect(store.likedIds).toEqual([]);

    rejectUnlikeAfter(new Error('404 Not Found'));
    await unlikeAfterPromise;
    expect(store.items).toEqual([]);
    expect(store.likedIds).toEqual([]);
    expect(store.pendingIds).toEqual([]);
    expect(store.actionErrors).toEqual({});

    // 2) Sub-case B1: unlikeImage(10) rejects 404 WHILE refreshAfterLibraryMutation()'s fetchLikes() is still in-flight
    store.syncFromItems([item10], 'shared');
    let rejectUnlikeDuring!: (err: Error) => void;
    vi.spyOn(galleryApi, 'unlikeImage').mockImplementationOnce(
      () => new Promise((_res, rej) => { rejectUnlikeDuring = rej; })
    );
    let resolveFetchDuring!: (payload: { items: FeedItem[] }) => void;
    vi.spyOn(galleryApi, 'fetchLikes').mockImplementationOnce(
      () => new Promise((res) => { resolveFetchDuring = res as never; })
    );

    const unlikeDuringPromise = store.toggleLike(item10);
    await vi.waitFor(() => expect(rejectUnlikeDuring).toBeTypeOf('function'));
    const refreshDuringPromise = store.refreshAfterLibraryMutation();
    await vi.waitFor(() => expect(resolveFetchDuring).toBeTypeOf('function'));

    rejectUnlikeDuring(new Error('404 Not Found'));
    await unlikeDuringPromise;
    resolveFetchDuring({ items: [] });
    await refreshDuringPromise;
    expect(store.items).toEqual([]);
    expect(store.likedIds).toEqual([]);
    expect(store.pendingIds).toEqual([]);
    expect(store.actionErrors).toEqual({});

    // 3) Sub-case B2: unlikeImage(10) rejects 404 RIGHT BEFORE refreshAfterLibraryMutation() (rollback + actionError already set)
    store.syncFromItems([item10], 'shared');
    vi.spyOn(galleryApi, 'unlikeImage').mockRejectedValueOnce(new Error('404 Not Found'));
    vi.spyOn(galleryApi, 'fetchLikes').mockResolvedValueOnce({ items: [] });

    await store.toggleLike(item10);
    expect(store.isLiked(10)).toBe(true);
    expect(store.actionError(10)).toBe('404 Not Found');

    await store.refreshAfterLibraryMutation();
    expect(store.items).toEqual([]);
    expect(store.likedIds).toEqual([]);
    expect(store.actionErrors).toEqual({});

    // 4) Genuine network error (500) WITHOUT refresh STILL rolls back and sets actionError
    store.syncFromItems([item10], 'shared');
    vi.spyOn(galleryApi, 'unlikeImage').mockRejectedValueOnce(new Error('500 Server Error'));
    await store.toggleLike(item10);
    expect(store.isLiked(10)).toBe(true);
    expect(store.actionError(10)).toBe('500 Server Error');

    // 5) Targeted refreshAfterLibraryMutation({ removedPostIds: [20] }) does NOT break unrelated item 10 rollback!
    store.syncFromItems([item10, item20], 'shared');
    let rejectSurviving!: (err: Error) => void;
    vi.spyOn(galleryApi, 'unlikeImage').mockImplementationOnce(
      () => new Promise((_res, rej) => { rejectSurviving = rej; })
    );
    vi.spyOn(galleryApi, 'fetchLikes').mockResolvedValueOnce({ items: [item10] });

    const survivingPromise = store.toggleLike(item10);
    await vi.waitFor(() => expect(rejectSurviving).toBeTypeOf('function'));
    await store.refreshAfterLibraryMutation({ removedPostIds: [20] });
    expect(store.isLiked(20)).toBe(false);

    rejectSurviving(new Error('503 Transient'));
    await survivingPromise;
    expect(store.isLiked(10)).toBe(true);
    expect(store.isLiked(20)).toBe(false);
    expect(store.actionError(10)).toBe('503 Transient');

    // 6) Restore from trash via broad refresh restores server items cleanly
    vi.spyOn(galleryApi, 'fetchLikes').mockResolvedValueOnce({ items: [item10, item30] });
    await store.refreshAfterLibraryMutation();
    expect(store.likedIds).toEqual([10, 30]);
    expect(store.actionErrors).toEqual({});

    // 7) Local mode: refreshAfterLibraryMutation is a strict no-op (0 fetchLikes calls, local favorites preserved)
    window.localStorage.setItem('foldergram-local-favorites', JSON.stringify([item30]));
    authStore.$patch({ likesMode: 'local', capabilities: { canUseSharedLikes: false, canUseLocalFavorites: true } });
    await store.initialize(true);
    const fetchSpy = vi.spyOn(galleryApi, 'fetchLikes');
    fetchSpy.mockClear();
    await store.refreshAfterLibraryMutation();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(store.likedIds).toEqual([30]);

    // 8) Unauthorized (canUseSavedItems = false) resets store cleanly
    authStore.$patch({
      capabilities: {
        canUseSharedLikes: false,
        canUseLocalFavorites: false,
        canUseSharedCollections: false,
        canUseLocalCollections: false
      }
    });
    await store.refreshAfterLibraryMutation();
    expect(store.likedIds).toEqual([]);
    expect(store.initialized).toBe(false);
  });
});
