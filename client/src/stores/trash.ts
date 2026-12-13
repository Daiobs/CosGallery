import { defineStore } from 'pinia';

import { fetchTrashImages } from '../api/gallery';
import type { TrashItem } from '../types/api';
import { updateCaptionInItems } from '../utils/caption';

interface TrashState {
  items: TrashItem[];
  page: number;
  limit: number;
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  initialized: boolean;
  requestGeneration: number;
}

const MAX_LOAD_MORE_SKIP_PAGES = 10;

export const useTrashStore = defineStore('trash', {
  state: (): TrashState => ({
    items: [],
    page: 1,
    limit: 24,
    hasMore: true,
    loading: false,
    error: null,
    initialized: false,
    requestGeneration: 0
  }),
  actions: {
    removeItems(ids: number[]) {
      if (ids.length === 0) {
        return;
      }

      const idSet = new Set(ids);
      const nextItems = this.items.filter((item) => !idSet.has(item.id));
      if (nextItems.length === this.items.length) {
        return;
      }

      this.items = nextItems;
      this.page = Math.floor(this.items.length / this.limit) + 1;
    },

    reset() {
      this.requestGeneration += 1;
      this.items = [];
      this.page = 1;
      this.hasMore = true;
      this.loading = false;
      this.error = null;
      this.initialized = false;
    },

    async loadInitial(force = false) {
      if (this.loading) {
        return;
      }

      if (this.initialized && !force) {
        return;
      }

      const preserveExistingState = force && this.initialized;
      this.requestGeneration += 1;
      const generation = this.requestGeneration;

      this.page = 1;
      this.hasMore = true;

      if (!preserveExistingState) {
        this.items = [];
        this.error = null;
        this.initialized = false;
      }

      this.loading = true;
      this.error = null;

      try {
        const payload = await fetchTrashImages(this.page, this.limit);
        if (generation !== this.requestGeneration) {
          return;
        }
        this.items = payload.items;
        this.page += 1;
        this.hasMore = payload.hasMore;
        this.initialized = true;
      } catch (error) {
        if (generation !== this.requestGeneration) {
          return;
        }
        this.error = error instanceof Error ? error.message : 'Unable to load trash';
      } finally {
        if (generation === this.requestGeneration) {
          this.loading = false;
        }
      }
    },

    async loadMore() {
      if (this.loading || !this.hasMore) {
        return;
      }

      const generation = this.requestGeneration;
      this.loading = true;
      this.error = null;

      try {
        let requestPage = Math.max(1, Math.min(this.page, Math.floor(this.items.length / this.limit) + 1));
        const existingIds = new Set(this.items.map((item) => item.id));
        let payload = await fetchTrashImages(requestPage, this.limit);
        if (generation !== this.requestGeneration) {
          return;
        }
        let nextItems = payload.items.filter((item) => !existingIds.has(item.id));
        let skippedPages = 0;

        while (
          nextItems.length === 0 &&
          payload.hasMore &&
          payload.items.length > 0 &&
          skippedPages < MAX_LOAD_MORE_SKIP_PAGES
        ) {
          skippedPages += 1;
          requestPage += 1;
          payload = await fetchTrashImages(requestPage, this.limit);
          if (generation !== this.requestGeneration) {
            return;
          }
          nextItems = payload.items.filter((item) => !existingIds.has(item.id));
        }

        if (nextItems.length > 0) {
          this.items.push(...nextItems);
        }
        this.page = Math.max(requestPage + 1, Math.floor(this.items.length / this.limit) + 1);
        this.hasMore = payload.items.length > 0 ? payload.hasMore : false;
        this.initialized = true;
      } catch (error) {
        if (generation !== this.requestGeneration) {
          return;
        }
        this.error = error instanceof Error ? error.message : 'Unable to load trash';
      } finally {
        if (generation === this.requestGeneration) {
          this.loading = false;
        }
      }
    },

    updateImageCaption(id: number, caption: string | null) {
      this.items = updateCaptionInItems(this.items, id, caption);
    }
  }
});
