import { acceptHMRUpdate, defineStore } from 'pinia';
import { i18n } from '../locales';

import {
  addImageToCollection,
  createCollection,
  deleteCollection as deleteCollectionRequest,
  fetchCollectionImages,
  fetchCollections,
  fetchImageCollections,
  removeImageFromCollection,
  saveImage,
  unsaveImage,
  updateCollection as updateCollectionRequest
} from '../api/gallery';
import { RequestError } from '../api/http';
import type {
  CollectionImagesPayload,
  CollectionMembership,
  CollectionSummary,
  FeedItem,
  ImageCollectionsPayload
} from '../types/api';
import { updateCaptionInItems } from '../utils/caption';
import { useAuthStore } from './auth';

type CollectionsMode = 'shared' | 'local';

interface LocalCollection {
  slug: string;
  name: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  items: FeedItem[];
}

interface LocalCollectionsPayload {
  collections: LocalCollection[];
}

interface CollectionsState {
  mode: CollectionsMode;
  items: CollectionSummary[];
  membershipByImageId: Record<number, ImageCollectionsPayload>;
  membershipRefreshRequired: number[];
  savedStateByImageId: Record<number, boolean>;
  bookmarkedStateByImageId: Record<number, boolean>;
  pendingImageIds: number[];
  pendingCollectionKeys: string[];
  loading: boolean;
  error: string | null;
  initialized: boolean;
  sessionGeneration: number;
  stateGeneration: number;
  initializeRequestToken: number;
  currentCollectionSlug: string | null;
  currentCollectionRequestToken: number;
  currentCollection: CollectionSummary | null;
  currentImages: FeedItem[];
  currentPage: number;
  currentLimit: number;
  currentHasMore: boolean;
  loadingCollection: boolean;
  collectionError: string | null;
  canRetryCollectionPage: boolean;
}

const LOCAL_COLLECTIONS_STORAGE_KEY = 'foldergram-local-collections-v1';
const DEFAULT_COLLECTION_SLUG = 'saved';
const DEFAULT_COLLECTION_NAME = 'Saved';
const inFlightInitializations = new WeakMap<
  object,
  { token: number; mode: CollectionsMode; promise: Promise<void> }
>();

interface CollectionsMutationRuntime {
  broadInvalidationEpoch: number;
  removedImageEpochs: Map<number, number>;
  pendingImageOwners: Map<number, symbol>;
  pendingKeyOwners: Map<string, symbol>;
}

const collectionsRuntimeByState = new WeakMap<CollectionsState, CollectionsMutationRuntime>();

function getCollectionsRuntime(state: CollectionsState): CollectionsMutationRuntime {
  let runtime = collectionsRuntimeByState.get(state);
  if (!runtime) {
    runtime = {
      broadInvalidationEpoch: 0,
      removedImageEpochs: new Map(),
      pendingImageOwners: new Map(),
      pendingKeyOwners: new Map()
    };
    collectionsRuntimeByState.set(state, runtime);
  }
  return runtime;
}

function isItemMutationValid(
  state: CollectionsState,
  expectedSessionGeneration: number,
  expectedMode: CollectionsMode,
  itemId: number,
  expectedBroadEpoch: number,
  expectedItemRemovedEpoch: number
): boolean {
  const runtime = getCollectionsRuntime(state);
  return (
    state.sessionGeneration === expectedSessionGeneration &&
    state.mode === expectedMode &&
    runtime.broadInvalidationEpoch === expectedBroadEpoch &&
    (runtime.removedImageEpochs.get(itemId) ?? 0) === expectedItemRemovedEpoch
  );
}

function nowIso() {
  return new Date().toISOString();
}

function slugifyCollectionName(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  return slug || 'collection';
}

function createUniqueSlug(name: string, existingSlugs: Set<string>): string {
  const base = slugifyCollectionName(name);
  if (!existingSlugs.has(base)) {
    return base;
  }

  let index = 2;
  while (existingSlugs.has(`${base}-${index}`)) {
    index += 1;
  }

  return `${base}-${index}`;
}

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
    (item.takenAt === null || item.takenAt === undefined || typeof item.takenAt === 'number')
  );
}

function normalizeFeedItem(item: FeedItem): FeedItem {
  return {
    ...item,
    folderBreadcrumb: item.folderBreadcrumb ?? null,
    durationMs: item.durationMs ?? null,
    isAnimated: item.isAnimated ?? false,
    takenAt: item.takenAt ?? null,
    isSaved: true
  };
}

function createDefaultLocalCollection(): LocalCollection {
  const timestamp = nowIso();
  return {
    slug: DEFAULT_COLLECTION_SLUG,
    name: DEFAULT_COLLECTION_NAME,
    isDefault: true,
    createdAt: timestamp,
    updatedAt: timestamp,
    items: []
  };
}

function readLocalCollections(): LocalCollection[] {
  if (typeof window === 'undefined') {
    return [createDefaultLocalCollection()];
  }

  const rawValue = window.localStorage.getItem(LOCAL_COLLECTIONS_STORAGE_KEY);
  if (!rawValue) {
    return [createDefaultLocalCollection()];
  }

  try {
    const parsed = JSON.parse(rawValue) as Partial<LocalCollectionsPayload>;
    if (!Array.isArray(parsed.collections)) {
      return [createDefaultLocalCollection()];
    }

    const seenSlugs = new Set<string>();
    const collections = parsed.collections.flatMap((collection): LocalCollection[] => {
      if (!collection || typeof collection !== 'object') {
        return [];
      }

      const slug = typeof collection.slug === 'string' && collection.slug.trim() ? collection.slug : null;
      const name = typeof collection.name === 'string' && collection.name.trim() ? collection.name : null;
      if (!slug || !name || seenSlugs.has(slug)) {
        return [];
      }

      seenSlugs.add(slug);
      const seenIds = new Set<number>();
      const items = Array.isArray(collection.items)
        ? collection.items.filter((entry): entry is FeedItem => {
            if (!isFeedItem(entry) || seenIds.has(entry.id)) {
              return false;
            }

            seenIds.add(entry.id);
            return true;
          }).map(normalizeFeedItem)
        : [];

      return [{
        slug,
        name,
        isDefault: collection.isDefault === true || slug === DEFAULT_COLLECTION_SLUG,
        createdAt: typeof collection.createdAt === 'string' ? collection.createdAt : nowIso(),
        updatedAt: typeof collection.updatedAt === 'string' ? collection.updatedAt : nowIso(),
        items
      }];
    });

    const defaultCollection = collections.find((collection) => collection.slug === DEFAULT_COLLECTION_SLUG);
    const normalizedDefault = defaultCollection
      ? { ...defaultCollection, name: DEFAULT_COLLECTION_NAME, isDefault: true }
      : createDefaultLocalCollection();
    const customCollections = collections
      .filter((collection) => collection.slug !== DEFAULT_COLLECTION_SLUG)
      .map((collection) => ({ ...collection, isDefault: false }));
    const seenDefaultItemIds = new Set(normalizedDefault.items.map((item) => item.id));
    const missingDefaultItems: FeedItem[] = [];
    for (const collection of customCollections) {
      for (const item of collection.items) {
        if (seenDefaultItemIds.has(item.id)) {
          continue;
        }

        seenDefaultItemIds.add(item.id);
        missingDefaultItems.push(item);
      }
    }

    return [
      missingDefaultItems.length > 0
        ? {
            ...normalizedDefault,
            updatedAt: nowIso(),
            items: [...missingDefaultItems, ...normalizedDefault.items]
          }
        : normalizedDefault,
      ...customCollections
    ];
  } catch {
    return [createDefaultLocalCollection()];
  }
}

function writeLocalCollections(collections: LocalCollection[]) {
  if (typeof window === 'undefined') {
    return;
  }

  window.localStorage.setItem(LOCAL_COLLECTIONS_STORAGE_KEY, JSON.stringify({ collections }));
}

function toCollectionSummary(collection: LocalCollection): CollectionSummary {
  return {
    id: collection.slug === DEFAULT_COLLECTION_SLUG ? 1 : Math.abs(hashSlug(collection.slug)),
    slug: collection.slug,
    name: collection.name,
    isDefault: collection.isDefault,
    itemCount: collection.items.length,
    coverImage: collection.items[0] ?? null,
    previewImages: collection.items.slice(0, 4),
    createdAt: collection.createdAt,
    updatedAt: collection.updatedAt
  };
}

function hashSlug(slug: string): number {
  let hash = 0;
  for (let index = 0; index < slug.length; index += 1) {
    hash = ((hash << 5) - hash + slug.charCodeAt(index)) | 0;
  }

  return hash;
}

function getCollectionMode(): CollectionsMode {
  const authStore = useAuthStore();
  return authStore.canUseSharedCollections ? 'shared' : 'local';
}

function isTemporaryReadFailure(error: unknown): boolean {
  if (error instanceof RequestError) {
    const { status, payload } = error;
    // Authentication can also fail closed with a 503.
    if (payload && typeof payload === 'object' && 'code' in payload && payload.code === 'AUTH_CONFIG_CORRUPT') {
      return false;
    }
    return status === 408 || status === 429 || status >= 500;
  }
  return error instanceof TypeError ||
    ((error instanceof Error || error instanceof DOMException) && error.name === 'TimeoutError');
}

type MembershipMutationStore = Pick<CollectionsState,
  'mode' | 'initialized' | 'sessionGeneration' | 'stateGeneration' | 'items' | 'error' | 'membershipByImageId' | 'membershipRefreshRequired' | 'savedStateByImageId' | 'pendingCollectionKeys'> & {
  $state: CollectionsState;
  initialize(): Promise<void>;
  fetchMembership(imageId: number): Promise<ImageCollectionsPayload>;
  setSavedState(imageId: number, saved: boolean): void;
  updateLocalCollectionMembership(slug: string, item: FeedItem, shouldAdd: boolean): void;
  refreshAfterMembershipChange(imageId: number): Promise<void>;
};

class MembershipRefreshError extends Error {}

// Both callers hold the media lock for their whole operation. In particular,
// createAndAdd must not release it between creating a collection and adding media.
async function changeCollectionMembership(store: MembershipMutationStore, collectionSlug: string, item: FeedItem, forceAdd: boolean) {
  const authStore = useAuthStore();
  const targetMode = getCollectionMode();
  const wasInitialized = store.initialized;
  const preInitSessionGeneration = store.sessionGeneration;
  const runtime = getCollectionsRuntime(store.$state);
  const initialBroadEpoch = runtime.broadInvalidationEpoch;
  const initialItemRemovedEpoch = runtime.removedImageEpochs.get(item.id) ?? 0;

  const key = `${collectionSlug}:${item.id}`;
  const keyOwner = Symbol('changeCollectionMembership');
  runtime.pendingKeyOwners.set(key, keyOwner);
  store.pendingCollectionKeys.push(key);
  let committed = false;
  let sessionGeneration = preInitSessionGeneration;
  let expectedMode: CollectionsMode = targetMode;
  let broadEpoch = initialBroadEpoch;
  let itemRemovedEpoch = initialItemRemovedEpoch;
  try {
    await store.initialize();
    if (
      (!authStore.canUseSharedCollections && !authStore.canUseLocalCollections) ||
      store.mode !== targetMode ||
      getCollectionMode() !== targetMode ||
      (wasInitialized && store.sessionGeneration !== preInitSessionGeneration) ||
      runtime.broadInvalidationEpoch !== initialBroadEpoch ||
      (runtime.removedImageEpochs.get(item.id) ?? 0) !== initialItemRemovedEpoch
    ) {
      return;
    }
    sessionGeneration = store.sessionGeneration;
    expectedMode = store.mode;
    broadEpoch = runtime.broadInvalidationEpoch;
    itemRemovedEpoch = runtime.removedImageEpochs.get(item.id) ?? 0;
    // Resolve an earlier successful write with an uncertain readback before
    // deciding whether an ordinary toggle should add or remove the item.
    const membership = await store.fetchMembership(item.id);
    if (!isItemMutationValid(store.$state, sessionGeneration, expectedMode, item.id, broadEpoch, itemRemovedEpoch)) {
      return;
    }
    const containsImage = membership.items.find(entry => entry.slug === collectionSlug)?.containsImage === true;
    const shouldAdd = forceAdd || !containsImage;
    if (store.mode === 'local') {
      store.updateLocalCollectionMembership(collectionSlug, item, shouldAdd);
      if (shouldAdd) store.setSavedState(item.id, true);
    } else {
      const result = shouldAdd
        ? await addImageToCollection(collectionSlug, item.id)
        : await removeImageFromCollection(collectionSlug, item.id);
      if (!isItemMutationValid(store.$state, sessionGeneration, expectedMode, item.id, broadEpoch, itemRemovedEpoch)) {
        return;
      }
      if (typeof result?.isSaved === 'boolean') store.setSavedState(item.id, result.isSaved);
    }

    committed = true;
    if (!isItemMutationValid(store.$state, sessionGeneration, expectedMode, item.id, broadEpoch, itemRemovedEpoch)) {
      return;
    }
    const entries = membership.items.map(entry => ({
      ...entry,
      containsImage: entry.slug === collectionSlug ? shouldAdd : entry.isDefault && shouldAdd ? true : entry.containsImage
    }));
    const summary = store.items.find(entry => entry.slug === collectionSlug);
    if (summary && !entries.some(entry => entry.slug === collectionSlug)) entries.push({ ...summary, containsImage: shouldAdd });
    store.membershipByImageId[item.id] = { ...membership, isSaved: store.savedStateByImageId[item.id] === true, items: entries };
    if (!store.membershipRefreshRequired.includes(item.id)) store.membershipRefreshRequired.push(item.id);
    await store.refreshAfterMembershipChange(item.id);
  } catch (error) {
    if (!isItemMutationValid(store.$state, sessionGeneration, expectedMode, item.id, broadEpoch, itemRemovedEpoch)) {
      return;
    }
    const mutationError = committed
      ? new MembershipRefreshError(i18n.global.t('collections.bookmark.errors.refreshAfterSave'))
      : error instanceof Error ? error : new Error(i18n.global.t('collections.detail.edit.updateError'));
    store.error = mutationError.message;
    throw mutationError;
  } finally {
    if (runtime.pendingKeyOwners.get(key) === keyOwner) {
      runtime.pendingKeyOwners.delete(key);
      store.pendingCollectionKeys = store.pendingCollectionKeys.filter(entry => entry !== key);
    }
  }
}

export const useCollectionsStore = defineStore('collections', {
  state: (): CollectionsState => ({
    mode: 'shared',
    items: [],
    membershipByImageId: {},
    membershipRefreshRequired: [],
    savedStateByImageId: {},
    bookmarkedStateByImageId: {},
    pendingImageIds: [],
    pendingCollectionKeys: [],
    loading: false,
    error: null,
    initialized: false,
    sessionGeneration: 0,
    stateGeneration: 0,
    initializeRequestToken: 0,
    currentCollectionSlug: null,
    currentCollectionRequestToken: 0,
    currentCollection: null,
    currentImages: [],
    currentPage: 1,
    currentLimit: 24,
    currentHasMore: true,
    loadingCollection: false,
    collectionError: null,
    canRetryCollectionPage: false
  }),
  getters: {
    hasCustomCollections: (state) => state.items.some((collection) => !collection.isDefault),
    defaultCollection: (state) => state.items.find((collection) => collection.isDefault) ?? null,
    isSaved: (state) => (id: number) => state.savedStateByImageId[id] === true,
    isBookmarked: (state) => (id: number) => {
      if (state.bookmarkedStateByImageId[id] !== undefined) {
        return state.bookmarkedStateByImageId[id] === true;
      }

      const membership = state.membershipByImageId[id];
      if (membership) {
        return membership.isSaved === true;
      }

      return state.savedStateByImageId[id] === true;
    },
    pendingImageIdSet: (state) => new Set(state.pendingImageIds),
    pendingCollectionKeySet: (state) => new Set(state.pendingCollectionKeys),
    isPending(): (id: number) => boolean {
      const set = this.pendingImageIdSet;
      return (id: number) => set.has(id);
    },
    isCollectionPending(): (slug: string, id: number) => boolean {
      const idSet = this.pendingImageIdSet;
      const keySet = this.pendingCollectionKeySet;
      return (slug: string, id: number) => idSet.has(id) || keySet.has(`${slug}:${id}`);
    }
  },
  actions: {
    syncSavedState(item: FeedItem) {
      const authStore = useAuthStore();
      if (!authStore.canUseSharedCollections || this.mode === 'local') {
        return;
      }

      if (this.savedStateByImageId[item.id] === undefined) {
        this.savedStateByImageId[item.id] = item.isSaved === true;
      }

      if (item.isSaved === true) {
        this.setBookmarkedState(item.id, true);
      }
    },

    setSavedState(id: number, isSaved: boolean) {
      this.savedStateByImageId[id] = isSaved;
      this.bookmarkedStateByImageId[id] = isSaved;
      if (this.currentImages.some((item) => item.id === id && item.isSaved !== isSaved)) {
        this.currentImages = this.currentImages.map((item) => (item.id === id ? { ...item, isSaved } : item));
      }
    },

    setBookmarkedState(id: number, isBookmarked: boolean) {
      this.bookmarkedStateByImageId[id] = isBookmarked;
    },

    resetForRebuild() {
      const runtime = getCollectionsRuntime(this.$state);
      inFlightInitializations.delete(this.$state);
      runtime.broadInvalidationEpoch += 1;
      runtime.removedImageEpochs.clear();
      runtime.pendingImageOwners.clear();
      runtime.pendingKeyOwners.clear();
      this.sessionGeneration += 1;
      this.stateGeneration += 1;
      this.initializeRequestToken += 1;
      this.currentCollectionRequestToken += 1;
      this.mode = getCollectionMode();
      this.items = [];
      this.membershipByImageId = {};
      this.membershipRefreshRequired = [];
      this.savedStateByImageId = {};
      this.bookmarkedStateByImageId = {};
      this.pendingImageIds = [];
      this.pendingCollectionKeys = [];
      this.loading = false;
      this.error = null;
      this.initialized = false;
      this.currentCollectionSlug = null;
      this.currentCollection = null;
      this.currentImages = [];
      this.currentPage = 1;
      this.currentHasMore = true;
      this.loadingCollection = false;
      this.collectionError = null;
      this.canRetryCollectionPage = false;
    },

    clearCurrentCollection(expectedSlug?: string) {
      if (
        expectedSlug !== undefined &&
        this.currentCollectionSlug !== expectedSlug &&
        this.currentCollection?.slug !== expectedSlug
      ) {
        return;
      }

      this.currentCollectionRequestToken += 1;
      this.currentCollectionSlug = null;
      this.currentCollection = null;
      this.currentImages = [];
      this.currentPage = 1;
      this.currentHasMore = true;
      this.loadingCollection = false;
      this.collectionError = null;
      this.canRetryCollectionPage = false;
    },

    async initialize(force = false) {
      const authStore = useAuthStore();
      if (!authStore.canUseSharedCollections && !authStore.canUseLocalCollections) {
        this.resetForRebuild();
        return;
      }

      const mode = getCollectionMode();
      if (this.initialized && this.mode === mode && !force) {
        return;
      }

      const existingInit = inFlightInitializations.get(this.$state);
      if (
        !force &&
        existingInit &&
        existingInit.mode === mode &&
        existingInit.token === this.initializeRequestToken
      ) {
        return existingInit.promise;
      }

      if (this.loading && this.mode === mode && !force) {
        return;
      }

      const initToken = this.initializeRequestToken + 1;
      const previousMode = this.mode;
      const wasInitialized = this.initialized;
      this.initializeRequestToken = initToken;
      if (previousMode !== mode) {
        // Synchronously invalidate previous-mode caches and bump generations BEFORE
        // awaiting network I/O so an error or superseding initialize(true) can never leak
        // local bookmarks into shared mode or let late responses pollute the new session.
        const runtime = getCollectionsRuntime(this.$state);
        if (wasInitialized) {
          runtime.broadInvalidationEpoch += 1;
        }
        runtime.removedImageEpochs.clear();
        this.sessionGeneration += 1;
        this.stateGeneration += 1;
        this.initialized = false;
        this.items = [];
        this.membershipByImageId = {};
        this.membershipRefreshRequired = [];
        this.savedStateByImageId = {};
        this.bookmarkedStateByImageId = {};
        this.currentCollection = null;
        this.currentImages = [];
        this.currentPage = 1;
        this.currentHasMore = true;
        this.collectionError = null;
        this.canRetryCollectionPage = false;
        if (wasInitialized) {
          runtime.pendingImageOwners.clear();
          runtime.pendingKeyOwners.clear();
          this.pendingImageIds = [];
          this.pendingCollectionKeys = [];
        }
      }
      this.mode = mode;
      const startGeneration = this.stateGeneration;
      this.loading = true;
      this.error = null;

      let settled = false;
      const initPromise = (async () => {
        try {
          if (mode === 'shared') {
            const payload = await fetchCollections();
            if (initToken !== this.initializeRequestToken || this.stateGeneration !== startGeneration || this.mode !== 'shared') {
              return;
            }
            this.items = payload.items;
          } else {
            const collections = readLocalCollections();
            if (initToken !== this.initializeRequestToken || this.stateGeneration !== startGeneration || this.mode !== 'local') {
              return;
            }
            this.items = collections.map(toCollectionSummary);
            const defaultCollection = collections.find((collection) => collection.isDefault);
            this.membershipByImageId = {};
            this.membershipRefreshRequired = [];
            this.savedStateByImageId = Object.fromEntries((defaultCollection?.items ?? []).map((item) => [item.id, true]));
            this.bookmarkedStateByImageId = { ...this.savedStateByImageId };
            writeLocalCollections(collections);
          }

          this.initialized = true;
        } catch (error) {
          if (initToken !== this.initializeRequestToken || this.stateGeneration !== startGeneration || this.mode !== mode) {
            return;
          }
          this.error = error instanceof Error ? error.message : 'Unable to load collections';
        } finally {
          settled = true;
          if (inFlightInitializations.get(this.$state)?.token === initToken) {
            inFlightInitializations.delete(this.$state);
          }
          if (initToken === this.initializeRequestToken) {
            this.loading = false;
          }
        }
      })();

      if (!settled) {
        inFlightInitializations.set(this.$state, {
          token: initToken,
          mode,
          promise: initPromise
        });
      }

      return initPromise;
    },

    async fetchMembership(imageId: number, force = false) {
      await this.initialize();
      const generation = this.stateGeneration;
      const expectedMode = this.mode;
      if (!force && !this.membershipRefreshRequired.includes(imageId) && this.membershipByImageId[imageId]) {
        return this.membershipByImageId[imageId];
      }

      if (expectedMode === 'local') {
        const collections = readLocalCollections();
        const items: CollectionMembership[] = collections.map((collection) => ({
          ...toCollectionSummary(collection),
          containsImage: collection.items.some((item) => item.id === imageId)
        }));
        const payload = {
          imageId,
          isSaved: items.some((item) => item.isDefault && item.containsImage),
          items
        };
        if (generation !== this.stateGeneration || this.mode !== expectedMode) {
          return payload;
        }
        this.membershipByImageId[imageId] = payload;
        this.membershipRefreshRequired = this.membershipRefreshRequired.filter(id => id !== imageId);
        this.setSavedState(imageId, payload.isSaved);
        return payload;
      }

      const payload = await fetchImageCollections(imageId);
      if (generation !== this.stateGeneration || this.mode !== expectedMode) {
        return payload;
      }
      this.membershipByImageId[imageId] = payload;
      this.membershipRefreshRequired = this.membershipRefreshRequired.filter(id => id !== imageId);
      this.setSavedState(imageId, payload.isSaved);
      return payload;
    },

    async toggleDefaultSave(item: FeedItem) {
      const authStore = useAuthStore();
      if ((!authStore.canUseSharedCollections && !authStore.canUseLocalCollections) || this.pendingImageIds.includes(item.id)) {
        return;
      }

      const targetMode = getCollectionMode();
      const wasInitialized = this.initialized;
      const preInitSessionGeneration = this.sessionGeneration;
      const runtime = getCollectionsRuntime(this.$state);
      const initialBroadEpoch = runtime.broadInvalidationEpoch;
      const initialItemRemovedEpoch = runtime.removedImageEpochs.get(item.id) ?? 0;
      const lockOwner = Symbol('toggleDefaultSave');
      runtime.pendingImageOwners.set(item.id, lockOwner);
      this.pendingImageIds.push(item.id);

      let wasSaved: boolean | undefined;
      let savedChangeCommitted = false;
      let sessionGeneration = preInitSessionGeneration;
      let expectedMode: CollectionsMode = targetMode;
      let broadEpoch = initialBroadEpoch;
      let itemRemovedEpoch = initialItemRemovedEpoch;

      try {
        await this.initialize();
        if (
          (!authStore.canUseSharedCollections && !authStore.canUseLocalCollections) ||
          this.mode !== targetMode ||
          getCollectionMode() !== targetMode ||
          (wasInitialized && this.sessionGeneration !== preInitSessionGeneration) ||
          runtime.broadInvalidationEpoch !== initialBroadEpoch ||
          (runtime.removedImageEpochs.get(item.id) ?? 0) !== initialItemRemovedEpoch
        ) {
          return;
        }
        sessionGeneration = this.sessionGeneration;
        expectedMode = this.mode;
        broadEpoch = runtime.broadInvalidationEpoch;
        itemRemovedEpoch = runtime.removedImageEpochs.get(item.id) ?? 0;
        this.syncSavedState(item);
        wasSaved = this.savedStateByImageId[item.id] === true;
        this.error = null;
        this.setSavedState(item.id, !wasSaved);
        if (expectedMode === 'local') {
          this.toggleLocalDefaultSave(item, wasSaved);
        } else if (wasSaved) {
          await unsaveImage(item.id);
        } else {
          await saveImage(item.id);
        }

        savedChangeCommitted = true;
        if (!isItemMutationValid(this.$state, sessionGeneration, expectedMode, item.id, broadEpoch, itemRemovedEpoch)) {
          return;
        }
        if (!this.membershipRefreshRequired.includes(item.id)) this.membershipRefreshRequired.push(item.id);
        await this.refreshAfterMembershipChange(item.id);
      } catch (error) {
        if (!isItemMutationValid(this.$state, sessionGeneration, expectedMode, item.id, broadEpoch, itemRemovedEpoch)) {
          return;
        }
        if (!savedChangeCommitted && wasSaved !== undefined) this.setSavedState(item.id, wasSaved);
        this.error = savedChangeCommitted
          ? i18n.global.t('collections.bookmark.errors.refreshAfterSave')
          : error instanceof Error ? error.message : i18n.global.t('collections.detail.edit.updateError');
        return this.error;
      } finally {
        if (runtime.pendingImageOwners.get(item.id) === lockOwner) {
          runtime.pendingImageOwners.delete(item.id);
          this.pendingImageIds = this.pendingImageIds.filter((id) => id !== item.id);
        }
      }
    },

    async createAndAdd(name: string, item: FeedItem) {
      const authStore = useAuthStore();
      if (!authStore.canUseSharedCollections && !authStore.canUseLocalCollections) {
        this.resetForRebuild();
        return;
      }
      const trimmedName = name.trim();
      if (!trimmedName) {
        throw new Error('Collection name is required.');
      }
      if (this.pendingImageIds.includes(item.id)) {
        throw new Error(i18n.global.t('collections.bookmark.errors.busy'));
      }

      const targetMode = getCollectionMode();
      const wasInitialized = this.initialized;
      const preInitSessionGeneration = this.sessionGeneration;
      const runtime = getCollectionsRuntime(this.$state);
      const initialBroadEpoch = runtime.broadInvalidationEpoch;
      const initialItemRemovedEpoch = runtime.removedImageEpochs.get(item.id) ?? 0;
      const lockOwner = Symbol('createAndAdd');
      runtime.pendingImageOwners.set(item.id, lockOwner);
      this.pendingImageIds.push(item.id);
      this.error = null;

      let created: CollectionSummary | undefined;
      let sessionGeneration = preInitSessionGeneration;
      let expectedMode: CollectionsMode = targetMode;
      let broadEpoch = initialBroadEpoch;
      let itemRemovedEpoch = initialItemRemovedEpoch;
      try {
        await this.initialize();
        if (
          (!authStore.canUseSharedCollections && !authStore.canUseLocalCollections) ||
          this.mode !== targetMode ||
          getCollectionMode() !== targetMode ||
          (wasInitialized && this.sessionGeneration !== preInitSessionGeneration) ||
          runtime.broadInvalidationEpoch !== initialBroadEpoch ||
          (runtime.removedImageEpochs.get(item.id) ?? 0) !== initialItemRemovedEpoch
        ) {
          return;
        }
        sessionGeneration = this.sessionGeneration;
        expectedMode = this.mode;
        broadEpoch = runtime.broadInvalidationEpoch;
        itemRemovedEpoch = runtime.removedImageEpochs.get(item.id) ?? 0;

        if (this.items.some(collection => collection.name.toLocaleLowerCase() === trimmedName.toLocaleLowerCase())) {
          throw new Error('Collection name already exists.');
        }

        if (expectedMode === 'local') {
          const collections = readLocalCollections();
          const timestamp = nowIso();
          const collection: LocalCollection = {
            slug: createUniqueSlug(trimmedName, new Set(collections.map(entry => entry.slug))),
            name: trimmedName, isDefault: false, createdAt: timestamp, updatedAt: timestamp, items: []
          };
          collections.push(collection);
          writeLocalCollections(collections);
          created = toCollectionSummary(collection);
        } else {
          created = (await createCollection(trimmedName)).collection;
        }

        if (this.sessionGeneration !== sessionGeneration || this.mode !== expectedMode) {
          // Session or mode changed while creating the collection — never inject old-mode collections into the new mode.
          return;
        }

        // Keep the confirmed creation visible even if adding or readback fails.
        const collection = created;
        this.items = [...this.items.filter(entry => entry.slug !== collection.slug), collection];
        if (!isItemMutationValid(this.$state, sessionGeneration, expectedMode, item.id, broadEpoch, itemRemovedEpoch)) {
          return;
        }
        const membership = this.membershipByImageId[item.id];
        if (membership && !membership.items.some(entry => entry.slug === collection.slug)) {
          this.membershipByImageId[item.id] = { ...membership, items: [...membership.items, { ...collection, containsImage: false }] };
        }
        await changeCollectionMembership(this, collection.slug, item, true);
      } catch (error) {
        if (!isItemMutationValid(this.$state, sessionGeneration, expectedMode, item.id, broadEpoch, itemRemovedEpoch)) {
          return;
        }
        const message = error instanceof Error ? error.message : i18n.global.t('collections.detail.edit.createError');
        const creationError = created && !(error instanceof MembershipRefreshError)
          ? new Error(i18n.global.t('collections.bookmark.errors.createdWithoutMedia', { name: created.name, error: message }))
          : error instanceof Error ? error : new Error(message);
        this.error = creationError.message;
        throw creationError;
      } finally {
        if (runtime.pendingImageOwners.get(item.id) === lockOwner) {
          runtime.pendingImageOwners.delete(item.id);
          this.pendingImageIds = this.pendingImageIds.filter(id => id !== item.id);
        }
      }
    },

    async updateCollectionName(collectionSlug: string, name: string) {
      const trimmedName = name.trim();
      if (!trimmedName) {
        throw new Error('Collection name is required.');
      }

      await this.initialize();
      const existingCollection = this.items.find((collection) => collection.slug === collectionSlug);
      if (!existingCollection || existingCollection.isDefault) {
        throw new Error('Collection not found.');
      }

      if (
        this.items.some(
          (collection) =>
            collection.slug !== collectionSlug &&
            collection.name.toLocaleLowerCase() === trimmedName.toLocaleLowerCase()
        )
      ) {
        throw new Error('Collection name already exists.');
      }

      const stateGeneration = this.stateGeneration;
      const updatedCollection = this.mode === 'local'
        ? this.updateLocalCollectionName(collectionSlug, trimmedName)
        : (await updateCollectionRequest(collectionSlug, trimmedName)).collection;

      if (stateGeneration !== this.stateGeneration) {
        return updatedCollection;
      }

      this.items = this.items.map((collection) =>
        collection.slug === collectionSlug ? updatedCollection : collection
      );
      if (this.currentCollection?.slug === collectionSlug) {
        this.currentCollection = updatedCollection;
      }

      this.membershipByImageId = Object.fromEntries(
        Object.entries(this.membershipByImageId).map(([imageId, payload]) => [
          imageId,
          {
            ...payload,
            items: payload.items.map((collection) =>
              collection.slug === collectionSlug
                ? { ...updatedCollection, containsImage: collection.containsImage }
                : collection
            )
          }
        ])
      );

      return updatedCollection;
    },

    async deleteCollection(collectionSlug: string) {
      await this.initialize();
      const existingCollection = this.items.find((collection) => collection.slug === collectionSlug);
      if (!existingCollection || existingCollection.isDefault) {
        throw new Error('Collection not found.');
      }

      const stateGeneration = this.stateGeneration;
      const visibleCurrentItems = this.currentCollection?.slug === collectionSlug
        ? [...this.currentImages]
        : [];
      const deletedCollection = this.mode === 'local'
        ? this.deleteLocalCollection(collectionSlug)
        : (await deleteCollectionRequest(collectionSlug)).collection;

      if (stateGeneration !== this.stateGeneration) {
        return deletedCollection;
      }

      if (this.mode === 'shared') {
        const collectionsPayload = await fetchCollections();
        if (stateGeneration !== this.stateGeneration) {
          return deletedCollection;
        }
        this.items = collectionsPayload.items;
      }

      this.membershipByImageId = {};
      this.membershipRefreshRequired = [];
      for (const item of visibleCurrentItems) {
        this.savedStateByImageId[item.id] = true;
        this.bookmarkedStateByImageId[item.id] = true;
      }

      if (this.currentCollection?.slug === collectionSlug || this.currentCollectionSlug === collectionSlug) {
        this.clearCurrentCollection();
      }

      return deletedCollection;
    },

    async toggleCollectionMembership(collectionSlug: string, item: FeedItem, forceAdd = false) {
      if (collectionSlug === DEFAULT_COLLECTION_SLUG) {
        throw new Error('Default collection membership is managed by the bookmark button.');
      }

      const authStore = useAuthStore();
      if ((!authStore.canUseSharedCollections && !authStore.canUseLocalCollections) || this.pendingImageIds.includes(item.id)) {
        return;
      }

      const runtime = getCollectionsRuntime(this.$state);
      const lockOwner = Symbol('toggleCollectionMembership');
      this.error = null;
      runtime.pendingImageOwners.set(item.id, lockOwner);
      this.pendingImageIds.push(item.id);
      try {
        await changeCollectionMembership(this, collectionSlug, item, forceAdd);
      } finally {
        if (runtime.pendingImageOwners.get(item.id) === lockOwner) {
          runtime.pendingImageOwners.delete(item.id);
          this.pendingImageIds = this.pendingImageIds.filter(id => id !== item.id);
        }
      }
    },

    async loadCollection(slug = DEFAULT_COLLECTION_SLUG, reset = true) {
      const authStore = useAuthStore();
      if (!authStore.canUseSharedCollections && !authStore.canUseLocalCollections) {
        this.resetForRebuild();
        return;
      }

      if (!reset) {
        const activeSlug = this.currentCollectionSlug ?? this.currentCollection?.slug ?? null;
        if (
          this.loadingCollection ||
          !this.currentHasMore ||
          activeSlug !== slug ||
          this.currentCollection?.slug !== slug
        ) {
          return;
        }
      }

      const requestToken = this.currentCollectionRequestToken + 1;
      this.currentCollectionRequestToken = requestToken;
      this.currentCollectionSlug = slug;

      if (reset) {
        this.currentCollection = null;
        this.currentImages = [];
        this.currentPage = 1;
        this.currentHasMore = true;
      }

      const page = this.currentPage;
      const limit = this.currentLimit;
      let generation = this.stateGeneration;
      let fetchingNextPage = false;
      this.loadingCollection = true;
      this.collectionError = null;
      this.canRetryCollectionPage = false;

      try {
        await this.initialize();
        generation = this.stateGeneration;
        if (
          requestToken !== this.currentCollectionRequestToken ||
          slug !== this.currentCollectionSlug ||
          page !== this.currentPage
        ) {
          return;
        }

        fetchingNextPage = !reset && this.mode === 'shared';
        const payload = this.mode === 'local'
          ? this.loadLocalCollection(slug, page, limit)
          : await fetchCollectionImages(slug, page, limit);
        fetchingNextPage = false;

        if (
          requestToken !== this.currentCollectionRequestToken ||
          generation !== this.stateGeneration ||
          slug !== this.currentCollectionSlug ||
          page !== this.currentPage
        ) {
          return;
        }

        if (!payload.collection || payload.collection.slug !== slug) {
          throw new Error('Unable to load collection');
        }

        this.currentCollection = payload.collection;
        this.currentImages.push(...payload.items);
        for (const item of payload.items) {
          const saved = item.isSaved === true;
          this.savedStateByImageId[item.id] = saved;
          this.bookmarkedStateByImageId[item.id] = saved;
        }
        this.currentPage = page + 1;
        this.currentHasMore = payload.hasMore;
      } catch (error) {
        if (
          requestToken !== this.currentCollectionRequestToken ||
          generation !== this.stateGeneration ||
          slug !== this.currentCollectionSlug ||
          page !== this.currentPage
        ) {
          return;
        }

        if (reset) {
          this.currentCollection = null;
        }
        this.canRetryCollectionPage = fetchingNextPage && isTemporaryReadFailure(error);
        this.collectionError = error instanceof Error && error.message ? error.message : 'Unable to load collection';
      } finally {
        if (requestToken === this.currentCollectionRequestToken) {
          this.loadingCollection = false;
        }
      }
    },

    removeImage(id: number) {
      const runtime = getCollectionsRuntime(this.$state);
      runtime.removedImageEpochs.set(id, (runtime.removedImageEpochs.get(id) ?? 0) + 1);
      this.setSavedState(id, false);
      this.setBookmarkedState(id, false);
      this.currentImages = this.currentImages.filter((item) => item.id !== id);
      this.membershipRefreshRequired = this.membershipRefreshRequired.filter((entry) => entry !== id);
      delete this.membershipByImageId[id];
    },

    async refreshAfterLibraryMutation(options: { removedPostIds?: readonly number[] } = {}) {
      const authStore = useAuthStore();
      if (!authStore.canUseSharedCollections || getCollectionMode() !== 'shared') {
        // Guest local collections live strictly in browser localStorage and are never
        // cleared or overwritten by server-side library mutations.
        return;
      }

      const runtime = getCollectionsRuntime(this.$state);
      const activeSlug = this.currentCollectionSlug;
      this.stateGeneration += 1;
      this.currentCollectionRequestToken += 1;
      this.loadingCollection = false;
      this.collectionError = null;
      this.canRetryCollectionPage = false;
      this.membershipByImageId = {};
      this.membershipRefreshRequired = [];

      if (options.removedPostIds && options.removedPostIds.length > 0) {
        const removedSet = new Set(options.removedPostIds);
        for (const id of removedSet) {
          runtime.removedImageEpochs.set(id, (runtime.removedImageEpochs.get(id) ?? 0) + 1);
          delete this.savedStateByImageId[id];
          delete this.bookmarkedStateByImageId[id];
        }
        this.currentImages = this.currentImages.filter((item) => !removedSet.has(item.id));
      } else {
        runtime.broadInvalidationEpoch += 1;
        this.savedStateByImageId = {};
        this.bookmarkedStateByImageId = {};
      }

      this.initialized = false;
      if (!activeSlug) {
        this.currentCollection = null;
        this.currentImages = [];
        this.currentPage = 1;
        this.currentHasMore = true;
      }

      const mutationGeneration = this.stateGeneration;
      await this.initialize(true);
      if (
        activeSlug &&
        this.currentCollectionSlug === activeSlug &&
        this.stateGeneration === mutationGeneration
      ) {
        await this.loadCollection(activeSlug, true);
      }
    },

    updateImageCaption(id: number, caption: string | null) {
      this.currentImages = updateCaptionInItems(this.currentImages, id, caption);
    },

    removeFolderItems(folderSlug: string) {
      this.currentImages = this.currentImages.filter((item) => item.folderSlug !== folderSlug);
      for (const [id, payload] of Object.entries(this.membershipByImageId)) {
        const numericId = Number(id);
        if (payload.items.some((collection) => collection.coverImage?.folderSlug === folderSlug)) {
          delete this.membershipByImageId[numericId];
        }
      }
    },

    toggleLocalDefaultSave(item: FeedItem, wasSaved: boolean) {
      const collections = readLocalCollections();
      const normalizedItem = normalizeFeedItem(item);
      const timestamp = nowIso();
      const defaultCollection = collections.find((collection) => collection.isDefault) ?? createDefaultLocalCollection();

      if (!collections.includes(defaultCollection)) {
        collections.unshift(defaultCollection);
      }

      if (wasSaved) {
        for (const collection of collections) {
          const nextItems = collection.items.filter((entry) => entry.id !== item.id);
          if (nextItems.length === collection.items.length) {
            continue;
          }

          collection.items = nextItems;
          collection.updatedAt = timestamp;
        }
      } else {
        defaultCollection.items = [normalizedItem, ...defaultCollection.items.filter((entry) => entry.id !== item.id)];
        defaultCollection.updatedAt = timestamp;
      }

      writeLocalCollections(collections);
    },

    updateLocalCollectionMembership(collectionSlug: string, item: FeedItem, shouldAdd: boolean) {
      const collections = readLocalCollections();
      const timestamp = nowIso();
      const normalizedItem = normalizeFeedItem(item);
      const defaultCollection = collections.find((collection) => collection.isDefault) ?? createDefaultLocalCollection();
      const targetCollection = collections.find((collection) => collection.slug === collectionSlug);

      if (!collections.includes(defaultCollection)) {
        collections.unshift(defaultCollection);
      }

      if (!targetCollection || targetCollection.isDefault) {
        throw new Error('Collection not found.');
      }

      if (shouldAdd) {
        if (!defaultCollection.items.some((entry) => entry.id === item.id)) {
          defaultCollection.items = [normalizedItem, ...defaultCollection.items];
          defaultCollection.updatedAt = timestamp;
        }
        targetCollection.items = [normalizedItem, ...targetCollection.items.filter((entry) => entry.id !== item.id)];
        targetCollection.updatedAt = timestamp;
      } else {
        targetCollection.items = targetCollection.items.filter((entry) => entry.id !== item.id);
        targetCollection.updatedAt = timestamp;
      }

      writeLocalCollections(collections);
    },

    updateLocalCollectionName(collectionSlug: string, name: string): CollectionSummary {
      const collections = readLocalCollections();
      const targetCollection = collections.find((collection) => collection.slug === collectionSlug);
      if (!targetCollection || targetCollection.isDefault) {
        throw new Error('Collection not found.');
      }

      if (
        collections.some(
          (collection) =>
            collection.slug !== collectionSlug &&
            collection.name.toLocaleLowerCase() === name.toLocaleLowerCase()
        )
      ) {
        throw new Error('Collection name already exists.');
      }

      targetCollection.name = name;
      targetCollection.updatedAt = nowIso();
      writeLocalCollections(collections);

      return toCollectionSummary(targetCollection);
    },

    deleteLocalCollection(collectionSlug: string): CollectionSummary {
      const collections = readLocalCollections();
      const targetCollection = collections.find((collection) => collection.slug === collectionSlug);
      if (!targetCollection || targetCollection.isDefault) {
        throw new Error('Collection not found.');
      }

      const deletedSummary = toCollectionSummary(targetCollection);
      const nextCollections = collections.filter((collection) => collection.slug !== collectionSlug);
      writeLocalCollections(nextCollections);
      this.items = nextCollections.map(toCollectionSummary);

      for (const item of targetCollection.items) {
        this.setSavedState(item.id, true);
        this.setBookmarkedState(item.id, true);
      }

      return deletedSummary;
    },

    loadLocalCollection(slug: string, page: number, limit: number): CollectionImagesPayload {
      const collections = readLocalCollections();
      const collection = collections.find((entry) => entry.slug === slug);
      if (!collection) {
        throw new Error('Collection not found.');
      }

      const defaultCollection = collections.find((entry) => entry.isDefault);
      const offset = (page - 1) * limit;
      const items = collection.items.slice(offset, offset + limit).map((item) => ({
        ...item,
        isSaved: defaultCollection?.items.some((entry) => entry.id === item.id) === true
      }));
      return {
        collection: toCollectionSummary(collection),
        items,
        page,
        limit,
        total: collection.items.length,
        hasMore: page * limit < collection.items.length
      };
    },

    async refreshAfterMembershipChange(imageId: number) {
      const generation = this.stateGeneration;
      const expectedMode = this.mode;
      if (expectedMode === 'local') {
        const collections = readLocalCollections();
        if (generation !== this.stateGeneration || this.mode !== expectedMode) {
          return;
        }
        this.items = collections.map(toCollectionSummary);
        writeLocalCollections(collections);
        delete this.membershipByImageId[imageId];
        await this.fetchMembership(imageId, true);
      } else {
        const collectionsPayload = await fetchCollections();
        if (generation !== this.stateGeneration || this.mode !== expectedMode) {
          return;
        }
        this.items = collectionsPayload.items;
        await this.fetchMembership(imageId, true);
      }
    }
  }
});

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useCollectionsStore, import.meta.hot));
}
