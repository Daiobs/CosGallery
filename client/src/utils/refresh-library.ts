import { useCreatorReadingStore } from '../stores/creator-reading';
import { useAppStore } from '../stores/app';
import { useCollectionsStore } from '../stores/collections';
import { useExploreStore } from '../stores/explore';
import { useFoldersStore } from '../stores/folders';
import { useFeedStore } from '../stores/feed';
import { useLikesStore } from '../stores/likes';
import { useReelsStore } from '../stores/reels';

// Counts and representative media can change independently of the number of works.
export async function refreshLibraryAfterRemoval() {
  useCreatorReadingStore().invalidate();
  useExploreStore().invalidate();
  useReelsStore().reset();
  await Promise.all([
    useFoldersStore().fetchFolders(true),
    useFeedStore().loadInitial(true),
    useLikesStore().refreshAfterLibraryMutation(),
    useCollectionsStore().refreshAfterLibraryMutation(),
    useAppStore().fetchStats({ background: true }),
  ]);
}
