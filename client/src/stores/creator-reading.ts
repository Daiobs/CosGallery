import { markRaw } from 'vue';
import { defineStore } from 'pinia';
import type { CosGalleryCreator, CanonicalWorkSummary } from '../types/api';
import type { ResourceFilters } from '../api/resource-catalog';
export interface CreatorReadingState {
  creator: CosGalleryCreator; items: CanonicalWorkSummary[]; total: number; nextPage: number; hasMore: boolean; scrollY: number;
}
export interface CreatorReadingCaptionUpdate {
  id: number;
  caption: string | null;
  seq: number;
}
// Bounded navigation state; never persisted to disk.
export const useCreatorReadingStore = defineStore('creator-reading', {
  state: () => ({
    generation: 0,
    libraryResetVersion: 0,
    libraryNavigationIntent: null as 'reset' | null,
    lastCaptionUpdate: null as CreatorReadingCaptionUpdate | null,
    resourcePage: null as null | {
      creatorId: number | null; permission: string; filters: Required<ResourceFilters>;
      page: number; scrollY: number; revision: string;
    },
    pages: {} as Record<string, CreatorReadingState>,
    pageOrder: [] as string[],
    libraryPages: {} as Record<string, { items: CosGalleryCreator[]; total: number; scrollY: number }>
  }),
  actions: {
    invalidate() { this.pages = {}; this.pageOrder = []; this.libraryPages = {}; this.resourcePage = null; this.lastCaptionUpdate = null; this.generation += 1; },
    updateImageCaption(id: number, caption: string | null) {
      for (const state of Object.values(this.pages)) {
        if (state.items.some((item) => item.id === id)) {
          state.items = state.items.map((item) => (item.id === id ? markRaw({ ...item, caption }) : item));
        }
      }
      this.lastCaptionUpdate = {
        id,
        caption,
        seq: (this.lastCaptionUpdate?.seq ?? 0) + 1
      };
    },
    save(key: string, value: CreatorReadingState) {
      // Object.keys sorts numeric creator IDs by value, not by the last visit.
      this.pageOrder = this.pageOrder.filter(id => id !== key);
      this.pageOrder.push(key);
      this.pages[key] = value;
      if (this.pageOrder.length > 10) delete this.pages[this.pageOrder.shift()!];
    }
  }
});
