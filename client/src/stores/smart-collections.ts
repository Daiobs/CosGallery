import { defineStore } from 'pinia';
import {
  createSmartCollection,
  deleteSmartCollection,
  fetchSmartCollections,
  reorderSmartCollections,
  updateSmartCollection
} from '../api/smart-collections';
import type { SmartCollectionFilter, SmartCollectionSummary } from '../types/api';

interface SmartCollectionsState {
  items: SmartCollectionSummary[];
  loaded: boolean;
  loading: boolean;
  pendingForceReload: boolean;
  resetEpoch: number;
  error: string | null;
  generation: number;
}

export const useSmartCollectionsStore = defineStore('smart-collections', {
  state: (): SmartCollectionsState => ({
    items: [],
    loaded: false,
    loading: false,
    pendingForceReload: false,
    resetEpoch: 0,
    error: null,
    generation: 0
  }),
  getters: {
    bySlug: (state): Map<string, SmartCollectionSummary> =>
      new Map(state.items.map((item) => [item.slug, item])),
    byId: (state): Map<number, SmartCollectionSummary> =>
      new Map(state.items.map((item) => [item.id, item]))
  },
  actions: {
    reset() {
      this.resetEpoch += 1;
      this.items = [];
      this.loaded = false;
      this.loading = false;
      this.pendingForceReload = false;
      this.error = null;
      this.generation += 1;
    },

    async ensureLoaded(force = false) {
      if (this.loading) {
        if (force) {
          this.pendingForceReload = true;
        }
        return;
      }
      if (this.loaded && !force) {
        return;
      }
      const epoch = this.resetEpoch;
      this.loading = true;
      try {
        do {
          this.pendingForceReload = false;
          this.error = null;
          try {
            const payload = await fetchSmartCollections();
            if (this.resetEpoch !== epoch) {
              return;
            }
            this.items = payload.items;
            this.loaded = true;
          } catch (error) {
            if (this.resetEpoch !== epoch) {
              return;
            }
            this.error = error instanceof Error ? error.message : 'Unable to load smart collections';
          }
        } while (this.pendingForceReload && this.resetEpoch === epoch);
      } finally {
        if (this.resetEpoch === epoch) {
          this.loading = false;
        }
      }
    },

    async createCollection(payload: {
      name: string;
      description?: string | null;
      filter: SmartCollectionFilter;
      isPinned?: boolean;
      sortOrder?: number;
    }): Promise<SmartCollectionSummary> {
      const { collection } = await createSmartCollection(payload);
      this.generation += 1;
      await this.ensureLoaded(true);
      return collection;
    },

    async updateCollection(
      id: number,
      payload: {
        name?: string;
        description?: string | null;
        filter?: SmartCollectionFilter;
        isPinned?: boolean;
        sortOrder?: number;
      }
    ): Promise<SmartCollectionSummary> {
      const { collection } = await updateSmartCollection(id, payload);
      this.generation += 1;
      await this.ensureLoaded(true);
      return collection;
    },

    async deleteCollection(id: number): Promise<void> {
      await deleteSmartCollection(id);
      this.items = this.items.filter((item) => item.id !== id);
      this.generation += 1;
    },

    async reorderCollections(orderedIds: number[]): Promise<SmartCollectionSummary[]> {
      const { items } = await reorderSmartCollections(orderedIds);
      this.items = items;
      this.loaded = true;
      this.generation += 1;
      return items;
    }
  }
});
