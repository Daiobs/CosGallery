import { defineStore } from 'pinia';
import {
  attachWorkTags,
  createWorkTag,
  deleteWorkTag,
  detachWorkTag,
  fetchWorkTags,
  updateWorkTag
} from '../api/work-tags';
import type {
  WorkTagChip,
  WorkTagDefinitionSummary,
  WorkTagNamespace
} from '../types/api';

interface WorkTagsState {
  items: WorkTagDefinitionSummary[];
  pinnedItems: WorkTagDefinitionSummary[];
  countsByNamespace: Record<WorkTagNamespace, number>;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  generation: number;
}

function emptyNamespaceCounts(): Record<WorkTagNamespace, number> {
  return {
    ip: 0,
    character: 0,
    costume: 0,
    theme: 0,
    general: 0
  };
}

export const useWorkTagsStore = defineStore('work-tags', {
  state: (): WorkTagsState => ({
    items: [],
    pinnedItems: [],
    countsByNamespace: emptyNamespaceCounts(),
    loaded: false,
    loading: false,
    error: null,
    generation: 0
  }),
  getters: {
    bySlug: (state): Map<string, WorkTagDefinitionSummary> =>
      new Map(state.items.map((item) => [item.slug, item])),
    byId: (state): Map<number, WorkTagDefinitionSummary> =>
      new Map(state.items.map((item) => [item.id, item]))
  },
  actions: {
    reset() {
      this.items = [];
      this.pinnedItems = [];
      this.countsByNamespace = emptyNamespaceCounts();
      this.loaded = false;
      this.loading = false;
      this.error = null;
      this.generation += 1;
    },

    async ensureLoaded(force = false) {
      if (this.loading) {
        return;
      }
      if (this.loaded && !force) {
        return;
      }
      this.loading = true;
      this.error = null;
      try {
        const payload = await fetchWorkTags({ includeEmpty: true });
        this.items = payload.items;
        this.pinnedItems = payload.pinnedItems;
        this.countsByNamespace = payload.countsByNamespace;
        this.loaded = true;
      } catch (error) {
        this.error = error instanceof Error ? error.message : 'Unable to load work tags';
      } finally {
        this.loading = false;
      }
    },

    async createTag(payload: {
      namespace: WorkTagNamespace;
      displayName: string;
      isPinned?: boolean;
    }): Promise<WorkTagDefinitionSummary> {
      const { tag } = await createWorkTag(payload);
      this.generation += 1;
      await this.ensureLoaded(true);
      return tag;
    },

    async togglePinned(tag: WorkTagDefinitionSummary): Promise<WorkTagDefinitionSummary> {
      const { tag: updated } = await updateWorkTag(tag.id, { isPinned: !tag.isPinned });
      this.generation += 1;
      await this.ensureLoaded(true);
      return updated;
    },

    async removeDefinition(tagId: number, force = false): Promise<void> {
      await deleteWorkTag(tagId, force);
      this.generation += 1;
      await this.ensureLoaded(true);
    },

    async attachTags(
      workId: number,
      payload: {
        tagIds?: number[];
        createTag?: { namespace: WorkTagNamespace; displayName: string; isPinned?: boolean };
      }
    ): Promise<WorkTagChip[]> {
      const result = await attachWorkTags(workId, payload);
      this.generation += 1;
      void this.ensureLoaded(true);
      return result.activeTags;
    },

    async detachTag(workId: number, tagId: number): Promise<WorkTagChip[]> {
      const result = await detachWorkTag(workId, tagId);
      this.generation += 1;
      void this.ensureLoaded(true);
      return result.activeTags;
    }
  }
});
