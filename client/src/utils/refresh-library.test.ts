import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../stores/app';
import { useCollectionsStore } from '../stores/collections';
import { useCreatorReadingStore } from '../stores/creator-reading';
import { useExploreStore } from '../stores/explore';
import { useFeedStore } from '../stores/feed';
import { useFoldersStore } from '../stores/folders';
import { useLikesStore } from '../stores/likes';
import { useMomentsStore } from '../stores/moments';
import { useReelsStore } from '../stores/reels';
import { refreshLibraryAfterRemoval } from './refresh-library';

describe('refreshLibraryAfterRemoval (§8.2 & §7.3(3))', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('invalidates explore/reels/creator-reading, refreshes collections/folders/feed/likes/stats, and never prefetches moments', async () => {
    const creatorReadingStore = useCreatorReadingStore();
    const exploreStore = useExploreStore();
    const reelsStore = useReelsStore();
    const foldersStore = useFoldersStore();
    const feedStore = useFeedStore();
    const likesStore = useLikesStore();
    const collectionsStore = useCollectionsStore();
    const momentsStore = useMomentsStore();
    const appStore = useAppStore();

    const creatorSpy = vi.spyOn(creatorReadingStore, 'invalidate');
    const exploreSpy = vi.spyOn(exploreStore, 'invalidate');
    const reelsSpy = vi.spyOn(reelsStore, 'reset');
    const foldersSpy = vi.spyOn(foldersStore, 'fetchFolders').mockResolvedValue();
    const feedSpy = vi.spyOn(feedStore, 'loadInitial').mockResolvedValue();
    const likesSpy = vi.spyOn(likesStore, 'refreshAfterLibraryMutation').mockResolvedValue();
    const collectionsSpy = vi.spyOn(collectionsStore, 'refreshAfterLibraryMutation').mockResolvedValue();
    const statsSpy = vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
    const momentsSpy = vi.spyOn(momentsStore, 'fetchMoments').mockResolvedValue();

    await refreshLibraryAfterRemoval();

    expect(creatorSpy).toHaveBeenCalledTimes(1);
    expect(exploreSpy).toHaveBeenCalledTimes(1);
    expect(reelsSpy).toHaveBeenCalledTimes(1);
    expect(foldersSpy).toHaveBeenCalledWith(true);
    expect(feedSpy).toHaveBeenCalledWith(true);
    expect(likesSpy).toHaveBeenCalledTimes(1);
    expect(collectionsSpy).toHaveBeenCalledTimes(1);
    expect(statsSpy).toHaveBeenCalledWith({ background: true });
    expect(momentsSpy).not.toHaveBeenCalled();
  });
});
