import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useTrashStore } from './trash';

const { fetchTrashImagesMock } = vi.hoisted(() => ({
  fetchTrashImagesMock: vi.fn()
}));

vi.mock('../api/gallery', () => ({
  fetchTrashImages: fetchTrashImagesMock
}));

function createDeferred<T>() {
  let resolve: ((value: T) => void) | null = null;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });

  return {
    promise,
    resolve(value: T) {
      resolve?.(value);
    }
  };
}

describe('trash store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    fetchTrashImagesMock.mockReset();
  });

  it('keeps initialized empty state visible during a forced refresh', async () => {
    const trashStore = useTrashStore();
    const deferred = createDeferred<{
      items: [];
      page: number;
      limit: number;
      total: number;
      hasMore: boolean;
    }>();

    trashStore.$patch({
      items: [],
      page: 2,
      hasMore: false,
      loading: false,
      error: null,
      initialized: true
    });

    fetchTrashImagesMock.mockReturnValue(deferred.promise);

    const refreshPromise = trashStore.loadInitial(true);

    expect(trashStore.loading).toBe(true);
    expect(trashStore.initialized).toBe(true);
    expect(trashStore.items).toEqual([]);

    deferred.resolve({
      items: [],
      page: 1,
      limit: trashStore.limit,
      total: 0,
      hasMore: false
    });

    await refreshPromise;

    expect(trashStore.loading).toBe(false);
    expect(trashStore.initialized).toBe(true);
    expect(trashStore.items).toEqual([]);
    expect(trashStore.hasMore).toBe(false);
    expect(trashStore.page).toBe(2);
  });

  it('does not skip the 25th item after deleting 1 item on page 1 (limit 24)', async () => {
    const trashStore = useTrashStore();
    const serverItems = Array.from({ length: 25 }, (_, index) => ({
      id: index + 1,
      folderId: 1,
      folderSlug: 'trip',
      folderName: 'Trip',
      folderPath: 'trip',
      folderBreadcrumb: null,
      filename: `photo-${index + 1}.jpg`,
      width: 1200,
      height: 800,
      mediaType: 'image' as const,
      durationMs: null,
      isAnimated: false,
      thumbnailUrl: `/thumbs/${index + 1}.webp`,
      previewUrl: `/previews/${index + 1}.webp`,
      sortTimestamp: 1_777_000_000_000 + index + 1,
      takenAt: null,
      caption: null,
      trashedAt: '2026-04-04T12:00:00.000Z'
    }));

    fetchTrashImagesMock.mockImplementation(async (page: number, limit: number) => {
      const offset = (page - 1) * limit;
      const slice = serverItems.slice(offset, offset + limit);
      return {
        items: slice,
        page,
        limit,
        total: serverItems.length,
        hasMore: offset + slice.length < serverItems.length
      };
    });

    await trashStore.loadInitial();
    expect(trashStore.items.map((item) => item.id)).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
    expect(trashStore.hasMore).toBe(true);

    // User deletes item #1 on page 1 -> item #25 shifts into position 24 (index 23) on server
    serverItems.splice(0, 1);
    trashStore.removeItems([1]);
    expect(trashStore.items).toHaveLength(23);
    expect(trashStore.page).toBe(1);

    await trashStore.loadMore();

    expect(trashStore.items.map((item) => item.id)).toEqual(Array.from({ length: 24 }, (_, i) => i + 2));
    expect(trashStore.items.at(-1)?.id).toBe(25);
    expect(trashStore.hasMore).toBe(false);
  });

  it('loads all remaining items without gaps or duplicates across multi-page deletions and advances past duplicate overlap', async () => {
    const trashStore = useTrashStore();
    const makeItem = (id: number) => ({
      id,
      folderId: 1,
      folderSlug: 'trip',
      folderName: 'Trip',
      folderPath: 'trip',
      folderBreadcrumb: null,
      filename: `photo-${id}.jpg`,
      width: 1200,
      height: 800,
      mediaType: 'image' as const,
      durationMs: null,
      isAnimated: false,
      thumbnailUrl: `/thumbs/${id}.webp`,
      previewUrl: `/previews/${id}.webp`,
      sortTimestamp: 1_777_000_000_000 + id,
      takenAt: null,
      caption: null,
      trashedAt: '2026-04-04T12:00:00.000Z'
    });
    const serverItems = Array.from({ length: 50 }, (_, index) => makeItem(index + 1));

    fetchTrashImagesMock.mockImplementation(async (page: number, limit: number) => {
      const offset = (page - 1) * limit;
      const slice = serverItems.slice(offset, offset + limit);
      return {
        items: slice,
        page,
        limit,
        total: serverItems.length,
        hasMore: offset + slice.length < serverItems.length
      };
    });

    await trashStore.loadInitial();
    expect(trashStore.items).toHaveLength(24);

    // Remove 2 items from page 1
    for (const removedId of [1, 10]) {
      const idx = serverItems.findIndex((item) => item.id === removedId);
      serverItems.splice(idx, 1);
    }
    trashStore.removeItems([1, 10]);

    // Exhaust all remaining pages via loadMore()
    let guard = 0;
    while (trashStore.hasMore && guard < 10) {
      await trashStore.loadMore();
      guard += 1;
    }

    const loadedIds = trashStore.items.map((item) => item.id);
    const expectedIds = serverItems.map((item) => item.id);
    expect(loadedIds).toEqual(expectedIds);
    expect(new Set(loadedIds).size).toBe(48);
    expect(trashStore.hasMore).toBe(false);
  });

  it('[PR52-P2-1] terminates loadMore cleanly on empty pages with hasMore=true (orphan count) and ignores in-flight loadMore after reset()', async () => {
    const trashStore = useTrashStore();
    const makeItem = (id: number) => ({
      id,
      folderId: 1,
      folderSlug: 'trip',
      folderName: 'Trip',
      folderPath: 'trip',
      folderBreadcrumb: null,
      filename: `photo-${id}.jpg`,
      width: 1200,
      height: 800,
      mediaType: 'image' as const,
      durationMs: null,
      isAnimated: false,
      thumbnailUrl: `/thumbs/${id}.webp`,
      previewUrl: `/previews/${id}.webp`,
      sortTimestamp: 1_777_000_000_000 + id,
      takenAt: null,
      caption: null,
      trashedAt: '2026-04-04T12:00:00.000Z'
    });

    // 1. Orphaned server count causes page 2 to return items=[] while hasMore=true -> MUST break immediately (no infinite loop!)
    trashStore.$patch({
      items: [makeItem(1)],
      page: 2,
      hasMore: true,
      initialized: true,
      loading: false
    });
    fetchTrashImagesMock.mockResolvedValue({
      items: [],
      page: 2,
      limit: 24,
      total: 99,
      hasMore: true
    });
    await trashStore.loadMore();
    expect(fetchTrashImagesMock).toHaveBeenCalledTimes(1);
    expect(trashStore.hasMore).toBe(false);

    // 2. In-flight loadMore() interrupted by reset() (logout) MUST NOT resurrect admin trash items!
    fetchTrashImagesMock.mockReset();
    trashStore.$patch({
      items: [makeItem(1)],
      page: 2,
      hasMore: true,
      initialized: true,
      loading: false
    });
    const deferred = createDeferred<{
      items: ReturnType<typeof makeItem>[];
      page: number;
      limit: number;
      total: number;
      hasMore: boolean;
    }>();
    fetchTrashImagesMock.mockReturnValueOnce(deferred.promise);
    const pendingLoadMore = trashStore.loadMore();
    trashStore.reset();
    deferred.resolve({
      items: [makeItem(2)],
      page: 2,
      limit: 24,
      total: 2,
      hasMore: false
    });
    await pendingLoadMore;
    expect(trashStore.items).toEqual([]);
    expect(trashStore.initialized).toBe(false);
    expect(trashStore.loading).toBe(false);
  });
});
