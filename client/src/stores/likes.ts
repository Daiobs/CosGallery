import { defineStore } from 'pinia';

import { fetchLikes, likeImage, unlikeImage } from '../api/gallery';
import { i18n } from '../locales';
import type { FeedItem, LikesMode } from '../types/api';
import { updateCaptionInItems } from '../utils/caption';
import { useAuthStore } from './auth';

interface LikesState {
  mode: LikesMode;
  items: FeedItem[];
  likedIds: number[];
  pendingIds: number[];
  loading: boolean;
  error: string | null;
  actionErrors: Record<number, string>;
  initialized: boolean;
  stateGeneration: number;
  initializeRequestToken: number;
}

interface LikesRuntimeState {
  inFlightInit: {
    token: number;
    mode: LikesMode;
    promise: Promise<void>;
  } | null;
  pendingOwners: Map<number, symbol>;
  removedItemVersions: Map<number, number>;
  removedFolderVersions: Map<string, number>;
  itemMutationVersions: Map<number, { version: number; liked: boolean; item: FeedItem | null }>;
  mutationVersion: number;
  broadInvalidationEpoch: number;
}

const runtimeStateByStore = new WeakMap<LikesState, LikesRuntimeState>();

function getLikesRuntime(state: LikesState): LikesRuntimeState {
  let runtime = runtimeStateByStore.get(state);
  if (!runtime) {
    runtime = {
      inFlightInit: null,
      pendingOwners: new Map(),
      removedItemVersions: new Map(),
      removedFolderVersions: new Map(),
      itemMutationVersions: new Map(),
      mutationVersion: 0,
      broadInvalidationEpoch: 0
    };
    runtimeStateByStore.set(state, runtime);
  }
  return runtime;
}

const LOCAL_FAVORITES_STORAGE_KEY = 'foldergram-local-favorites';

function isFeedItem(value: unknown): value is FeedItem {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const item = value as Partial<FeedItem>;
  return (
    typeof item.id === 'number' &&
    typeof item.folderId === 'number' &&
    typeof item.folderSlug === 'string' &&
    typeof item.folderName === 'string' &&
    typeof item.folderPath === 'string' &&
    (item.folderBreadcrumb === null || item.folderBreadcrumb === undefined || typeof item.folderBreadcrumb === 'string') &&
    typeof item.filename === 'string' &&
    typeof item.width === 'number' &&
    typeof item.height === 'number' &&
    (item.mediaType === 'image' || item.mediaType === 'video') &&
    (item.durationMs === null || item.durationMs === undefined || typeof item.durationMs === 'number') &&
    (item.isAnimated === null || item.isAnimated === undefined || typeof item.isAnimated === 'boolean') &&
    typeof item.thumbnailUrl === 'string' &&
    typeof item.previewUrl === 'string' &&
    typeof item.sortTimestamp === 'number' &&
    (item.takenAt === null || item.takenAt === undefined || typeof item.takenAt === 'number') &&
    (item.isSaved === undefined || typeof item.isSaved === 'boolean')
  );
}

function readLocalFavorites(): FeedItem[] {
  if (typeof window === 'undefined') {
    return [];
  }

  const rawValue = window.localStorage.getItem(LOCAL_FAVORITES_STORAGE_KEY);
  if (!rawValue) {
    return [];
  }

  try {
    const parsed = JSON.parse(rawValue) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }

    const seenIds = new Set<number>();
    return parsed.filter((entry): entry is FeedItem => {
      if (!isFeedItem(entry) || seenIds.has(entry.id)) {
        return false;
      }

      seenIds.add(entry.id);
      return true;
    }).map((item) => ({
      ...item,
      isSaved: item.isSaved ?? false
    }));
  } catch {
    return [];
  }
}

function writeLocalFavorites(items: FeedItem[]) {
  if (typeof window === 'undefined') {
    return;
  }

  window.localStorage.setItem(LOCAL_FAVORITES_STORAGE_KEY, JSON.stringify(items));
}

export const useLikesStore = defineStore('likes', {
  state: (): LikesState => ({
    mode: 'shared',
    items: [],
    likedIds: [],
    pendingIds: [],
    loading: false,
    error: null,
    actionErrors: {},
    initialized: false,
    stateGeneration: 0,
    initializeRequestToken: 0
  }),
  getters: {
    likedIdSet: (state) => new Set(state.likedIds),
    pendingIdSet: (state) => new Set(state.pendingIds),
    isLiked(): (id: number) => boolean {
      const set = this.likedIdSet;
      return (id: number) => set.has(id);
    },
    isPending(): (id: number) => boolean {
      const set = this.pendingIdSet;
      return (id: number) => set.has(id);
    },
    itemsForFolder: (state) => (slug: string) => state.items.filter((item) => item.folderSlug === slug),
    itemsForFolders: (state) => (folderIds: readonly number[]) => {
      if (folderIds.length === 0) {
        return [];
      }
      const allowed = new Set(folderIds);
      return state.items.filter((item) => allowed.has(item.folderId));
    },
    actionError: (state) => (id: number) => state.actionErrors[id] ?? null,
    collectionLabel: (state) => {
      void i18n.global.locale.value;
      return state.mode === 'local'
        ? i18n.global.t('likes.labels.localCollection')
        : i18n.global.t('likes.labels.sharedCollection');
    },
    collectionSectionLabel: (state) => {
      void i18n.global.locale.value;
      return state.mode === 'local'
        ? i18n.global.t('likes.labels.localSection')
        : i18n.global.t('likes.labels.sharedSection');
    },
    emptyTitle: (state) => {
      void i18n.global.locale.value;
      return state.mode === 'local'
        ? i18n.global.t('likes.states.localEmptyTitle')
        : i18n.global.t('likes.states.sharedEmptyTitle');
    },
    emptyDescription: (state) => {
      void i18n.global.locale.value;
      return state.mode === 'local'
        ? i18n.global.t('likes.states.localEmptyDescription')
        : i18n.global.t('likes.states.sharedEmptyDescription');
    },
    loadingLabel: (state) => {
      void i18n.global.locale.value;
      return state.mode === 'local'
        ? i18n.global.t('likes.states.localLoadingLabel')
        : i18n.global.t('likes.states.sharedLoadingLabel');
    },
    errorTitle: (state) => {
      void i18n.global.locale.value;
      return state.mode === 'local'
        ? i18n.global.t('likes.states.localErrorTitle')
        : i18n.global.t('likes.states.sharedErrorTitle');
    },
    toggleAriaLabel: (state) => (liked: boolean) =>
      state.mode === 'local'
        ? liked
          ? i18n.global.t('likes.actions.removeFavoriteFromPost')
          : i18n.global.t('likes.actions.favoritePost')
        : liked
          ? i18n.global.t('likes.actions.unlikePost')
          : i18n.global.t('likes.actions.likePost')
  },
  actions: {
    syncFromItems(items: FeedItem[], mode: LikesMode) {
      this.mode = mode;
      this.items = items;
      this.likedIds = items.map((item) => item.id);
    },

    resetForRebuild() {
      const authStore = useAuthStore();
      const runtime = getLikesRuntime(this.$state);

      runtime.inFlightInit = null;
      runtime.pendingOwners.clear();
      runtime.removedItemVersions.clear();
      runtime.removedFolderVersions.clear();
      runtime.itemMutationVersions.clear();
      runtime.mutationVersion += 1;
      runtime.broadInvalidationEpoch += 1;
      this.stateGeneration += 1;
      this.initializeRequestToken += 1;
      this.mode = authStore.likesMode;
      this.items = [];
      this.likedIds = [];
      this.pendingIds = [];
      this.loading = false;
      this.error = null;
      this.actionErrors = {};
      this.initialized = false;
    },

    async initialize(force = false) {
      const authStore = useAuthStore();
      if (!authStore.canUseSavedItems) {
        this.resetForRebuild();
        return;
      }

      const mode = authStore.likesMode;
      if (this.initialized && this.mode === mode && !force) {
        return;
      }

      const runtime = getLikesRuntime(this.$state);
      const existingInit = runtime.inFlightInit;
      if (
        !force &&
        existingInit &&
        existingInit.mode === mode &&
        existingInit.token === this.initializeRequestToken
      ) {
        return existingInit.promise;
      }

      const initToken = this.initializeRequestToken + 1;
      const previousMode = this.mode;
      this.initializeRequestToken = initToken;
      if (previousMode !== mode) {
        // Synchronously clear previous-mode likes and bump stateGeneration BEFORE awaiting network I/O
        // so late shared responses/rollbacks can never pollute guest local favorites (or vice versa).
        runtime.inFlightInit = null;
        runtime.pendingOwners.clear();
        runtime.removedItemVersions.clear();
        runtime.removedFolderVersions.clear();
        runtime.itemMutationVersions.clear();
        runtime.mutationVersion += 1;
        runtime.broadInvalidationEpoch += 1;
        this.stateGeneration += 1;
        this.initialized = false;
        this.items = [];
        this.likedIds = [];
        this.pendingIds = [];
        this.actionErrors = {};
      }
      this.mode = mode;
      const startGeneration = this.stateGeneration;
      const startMutationVersion = runtime.mutationVersion;
      this.loading = true;
      this.error = null;

      let settled = false;
      const initPromise = (async () => {
        try {
          if (mode === 'shared') {
            const payload = await fetchLikes();
            if (
              initToken !== this.initializeRequestToken ||
              this.stateGeneration !== startGeneration ||
              this.mode !== 'shared'
            ) {
              return;
            }
            if (runtime.mutationVersion !== startMutationVersion) {
              // Merge ONLY mutations stamped strictly after startMutationVersion so:
              // 1) previously deleted items restored from trash are NOT permanently filtered out,
              // 2) both pending and fast-completed toggleLike mutations since fetchLikes() started
              //    win over the older server snapshot,
              // 3) concurrent removeImage/removeFolderItems since fetchLikes() started stay excluded.
              const currentItemById = new Map(this.items.map((entry) => [entry.id, entry]));
              const mergedItems: FeedItem[] = [];
              const seen = new Set<number>();

              for (const entry of this.items) {
                const mut = runtime.itemMutationVersions.get(entry.id);
                if (!mut || mut.version <= startMutationVersion || !mut.liked) continue;
                const folderRemovedVer = runtime.removedFolderVersions.get(entry.folderSlug) ?? 0;
                if (folderRemovedVer > mut.version) continue;
                if (!seen.has(entry.id)) {
                  mergedItems.push(entry);
                  seen.add(entry.id);
                }
              }
              for (const [itemId, mut] of runtime.itemMutationVersions.entries()) {
                if (seen.has(itemId) || mut.version <= startMutationVersion || !mut.liked || !mut.item) continue;
                const folderRemovedVer = runtime.removedFolderVersions.get(mut.item.folderSlug) ?? 0;
                if (folderRemovedVer > mut.version) continue;
                mergedItems.push(currentItemById.get(itemId) ?? mut.item);
                seen.add(itemId);
              }
              for (const entry of payload.items) {
                if (seen.has(entry.id)) continue;
                const mut = runtime.itemMutationVersions.get(entry.id);
                const folderRemovedVer = runtime.removedFolderVersions.get(entry.folderSlug) ?? 0;
                if (mut && mut.version > startMutationVersion) {
                  if (!mut.liked || folderRemovedVer > mut.version) continue;
                  mergedItems.push(currentItemById.get(entry.id) ?? mut.item ?? entry);
                  seen.add(entry.id);
                  continue;
                }
                const itemRemovedVer = runtime.removedItemVersions.get(entry.id) ?? 0;
                if (itemRemovedVer > startMutationVersion) continue;
                if (folderRemovedVer > startMutationVersion) continue;
                mergedItems.push(currentItemById.get(entry.id) ?? entry);
                seen.add(entry.id);
              }
              this.syncFromItems(mergedItems, 'shared');
            } else {
              this.syncFromItems(payload.items, 'shared');
            }
          } else {
            const localItems = readLocalFavorites();
            if (
              initToken !== this.initializeRequestToken ||
              this.stateGeneration !== startGeneration ||
              this.mode !== 'local'
            ) {
              return;
            }
            this.syncFromItems(localItems, 'local');
          }

          this.initialized = true;
        } catch (error) {
          if (
            initToken !== this.initializeRequestToken ||
            this.stateGeneration !== startGeneration ||
            this.mode !== mode
          ) {
            return;
          }
          this.error = error instanceof Error
            ? error.message
            : mode === 'local'
              ? i18n.global.t('likes.errors.loadLocal')
              : i18n.global.t('likes.errors.loadShared');
        } finally {
          settled = true;
          if (runtime.inFlightInit?.token === initToken) {
            runtime.inFlightInit = null;
          }
          if (initToken === this.initializeRequestToken) {
            this.loading = false;
          }
        }
      })();

      if (!settled) {
        runtime.inFlightInit = {
          token: initToken,
          mode,
          promise: initPromise
        };
      }

      return initPromise;
    },

    async toggleLike(item: FeedItem) {
      const authStore = useAuthStore();
      if (!authStore.canUseSavedItems) {
        return;
      }

      const runtime = getLikesRuntime(this.$state);
      const mode = authStore.likesMode;
      if (this.mode !== mode) {
        runtime.inFlightInit = null;
        runtime.pendingOwners.clear();
        runtime.removedItemVersions.clear();
        runtime.removedFolderVersions.clear();
        runtime.itemMutationVersions.clear();
        runtime.mutationVersion += 1;
        runtime.broadInvalidationEpoch += 1;
        this.stateGeneration += 1;
        this.initializeRequestToken += 1;
        this.items = [];
        this.likedIds = [];
        this.pendingIds = [];
        this.loading = false;
        this.error = null;
        this.actionErrors = {};
        this.initialized = false;
        this.mode = mode;
      }
      if (this.pendingIds.includes(item.id)) {
        return;
      }
      if (mode === 'local' && !this.initialized) {
        // Hydrate existing local favorites before mutating so an early toggle never wipes localStorage.
        this.syncFromItems(readLocalFavorites(), 'local');
        this.initialized = true;
      }

      const generation = this.stateGeneration;
      const broadInvalidationEpoch = runtime.broadInvalidationEpoch;
      const itemRemovedVersion = runtime.removedItemVersions.get(item.id) ?? 0;
      const folderRemovedVersion = runtime.removedFolderVersions.get(item.folderSlug) ?? 0;
      const lockOwner = Symbol('toggleLike');
      const wasLiked = this.likedIds.includes(item.id);
      const nextMutationVersion = ++runtime.mutationVersion;
      runtime.itemMutationVersions.set(item.id, {
        version: nextMutationVersion,
        liked: !wasLiked,
        item: wasLiked ? null : item
      });
      runtime.pendingOwners.set(item.id, lockOwner);
      this.pendingIds.push(item.id);
      delete this.actionErrors[item.id];

      if (wasLiked) {
        this.likedIds = this.likedIds.filter((id) => id !== item.id);
        this.items = this.items.filter((entry) => entry.id !== item.id);
      } else {
        this.likedIds = [item.id, ...this.likedIds.filter((id) => id !== item.id)];
        this.items = [item, ...this.items.filter((entry) => entry.id !== item.id)];
      }

      try {
        if (mode === 'local') {
          writeLocalFavorites(this.items);
          this.initialized = true;
        } else if (wasLiked) {
          await unlikeImage(item.id);
        } else {
          await likeImage(item.id);
        }
      } catch (error) {
        const currentItemRemovedVersion = runtime.removedItemVersions.get(item.id) ?? 0;
        const currentFolderRemovedVersion = runtime.removedFolderVersions.get(item.folderSlug) ?? 0;
        if (
          generation !== this.stateGeneration ||
          this.mode !== mode ||
          runtime.broadInvalidationEpoch !== broadInvalidationEpoch ||
          currentItemRemovedVersion !== itemRemovedVersion ||
          currentFolderRemovedVersion !== folderRemovedVersion
        ) {
          // Session/mode changed, library was broadly refreshed, or this item was deleted while request was in flight:
          // do NOT resurrect deleted items or pollute a different session/mode.
          return;
        }
        const rollbackMutationVersion = ++runtime.mutationVersion;
        runtime.itemMutationVersions.set(item.id, {
          version: rollbackMutationVersion,
          liked: wasLiked,
          item: wasLiked ? item : null
        });
        if (wasLiked) {
          this.likedIds = [item.id, ...this.likedIds.filter((id) => id !== item.id)];
          this.items = [item, ...this.items.filter((entry) => entry.id !== item.id)];
        } else {
          this.likedIds = this.likedIds.filter((id) => id !== item.id);
          this.items = this.items.filter((entry) => entry.id !== item.id);
        }

        this.actionErrors[item.id] = error instanceof Error
          ? error.message
          : mode === 'local'
            ? i18n.global.t('likes.errors.updateLocal')
            : i18n.global.t('likes.errors.updateShared');
      } finally {
        // A failed localStorage setItem leaves its previous value intact. Do
        // not repeat the same failing write while rolling back in-memory state.
        if (runtime.pendingOwners.get(item.id) === lockOwner) {
          runtime.pendingOwners.delete(item.id);
          this.pendingIds = this.pendingIds.filter((id) => id !== item.id);
        }
      }
    },

    removeImage(id: number) {
      const runtime = getLikesRuntime(this.$state);
      const nextVersion = ++runtime.mutationVersion;
      runtime.removedItemVersions.set(id, nextVersion);
      runtime.itemMutationVersions.set(id, { version: nextVersion, liked: false, item: null });
      runtime.pendingOwners.delete(id);
      this.likedIds = this.likedIds.filter((entry) => entry !== id);
      this.items = this.items.filter((entry) => entry.id !== id);
      this.pendingIds = this.pendingIds.filter((entry) => entry !== id);
      delete this.actionErrors[id];

      if (this.mode === 'local' && this.initialized) {
        writeLocalFavorites(this.items);
      }
    },

    removeFolderItems(folderSlug: string) {
      const runtime = getLikesRuntime(this.$state);
      const removedIds = new Set(this.items.filter((item) => item.folderSlug === folderSlug).map((item) => item.id));
      const nextVersion = ++runtime.mutationVersion;
      runtime.removedFolderVersions.set(folderSlug, nextVersion);
      for (const id of removedIds) {
        runtime.removedItemVersions.set(id, nextVersion);
        runtime.itemMutationVersions.set(id, { version: nextVersion, liked: false, item: null });
        runtime.pendingOwners.delete(id);
        delete this.actionErrors[id];
      }
      this.items = this.items.filter((item) => item.folderSlug !== folderSlug);
      this.likedIds = this.likedIds.filter((id) => !removedIds.has(id));
      this.pendingIds = this.pendingIds.filter((id) => !removedIds.has(id));

      if (this.mode === 'local' && this.initialized) {
        writeLocalFavorites(this.items);
      }
    },

    async refreshAfterLibraryMutation(options: { removedPostIds?: readonly number[] } = {}) {
      const authStore = useAuthStore();
      if (!authStore.canUseSavedItems) {
        this.resetForRebuild();
        return;
      }

      if (!authStore.canUseSharedLikes || authStore.likesMode !== 'shared') {
        if (this.mode !== authStore.likesMode) {
          await this.initialize(true);
        }
        return;
      }

      const runtime = getLikesRuntime(this.$state);
      const removedIds = Array.isArray(options.removedPostIds)
        ? Array.from(
            new Set(
              options.removedPostIds.filter((id): id is number => typeof id === 'number' && Number.isFinite(id))
            )
          )
        : [];

      if (removedIds.length > 0) {
        const removedSet = new Set(removedIds);
        const nextVersion = ++runtime.mutationVersion;
        for (const id of removedSet) {
          runtime.removedItemVersions.set(id, nextVersion);
          runtime.itemMutationVersions.set(id, { version: nextVersion, liked: false, item: null });
          runtime.pendingOwners.delete(id);
          delete this.actionErrors[id];
        }
        this.items = this.items.filter((entry) => !removedSet.has(entry.id));
        this.likedIds = this.likedIds.filter((id) => !removedSet.has(id));
        this.pendingIds = this.pendingIds.filter((id) => !removedSet.has(id));
      } else {
        // Broad library mutation (e.g. trash purge / folder removal / restore):
        // advance broadInvalidationEpoch so in-flight unlike/like 404 rollbacks cannot resurrect
        // deleted items, and clear stale per-item actionErrors from 404s that arrived just before refresh.
        runtime.broadInvalidationEpoch += 1;
        this.actionErrors = {};
      }

      await this.initialize(true);
    },

    updateImageCaption(id: number, caption: string | null) {
      this.items = updateCaptionInItems(this.items, id, caption);

      if (this.mode === 'local' && this.initialized) {
        writeLocalFavorites(this.items);
      }
    }
  }
});
