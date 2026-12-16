import { defineStore } from 'pinia';
import {
  attachWorkTags,
  createWorkTag,
  deleteWorkTag,
  detachWorkTag,
  fetchWorkTags,
  mergeWorkTags,
  seedBuiltinWorkTags,
  updateWorkTag,
  updateWorkTagAlias
} from '../api/work-tags';
import type {
  SeedBuiltinDictionaryResult,
  WorkTagChip,
  WorkTagDefinitionSummary,
  WorkTagMatchMode,
  WorkTagMergeResult,
  WorkTagNamespace
} from '../types/api';

interface WorkTagsState {
  items: WorkTagDefinitionSummary[];
  pinnedItems: WorkTagDefinitionSummary[];
  countsByNamespace: Record<WorkTagNamespace, number>;
  loaded: boolean;
  loading: boolean;
  pendingForceReload: boolean;
  resetEpoch: number;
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

interface InFlightLoadEntry {
  epoch: number;
  promise: Promise<void>;
}

const inFlightLoads = new WeakMap<object, InFlightLoadEntry>();

export const useWorkTagsStore = defineStore('work-tags', {
  state: (): WorkTagsState => ({
    items: [],
    pinnedItems: [],
    countsByNamespace: emptyNamespaceCounts(),
    loaded: false,
    loading: false,
    pendingForceReload: false,
    resetEpoch: 0,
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
      inFlightLoads.delete(this);
      this.resetEpoch += 1;
      this.items = [];
      this.pinnedItems = [];
      this.countsByNamespace = emptyNamespaceCounts();
      this.loaded = false;
      this.loading = false;
      this.pendingForceReload = false;
      this.error = null;
      this.generation += 1;
    },

    async ensureLoaded(force = false) {
      const existing = inFlightLoads.get(this);
      if (existing && existing.epoch === this.resetEpoch) {
        if (force) {
          this.pendingForceReload = true;
        }
        return existing.promise;
      }
      if (this.loaded && !force) {
        return;
      }
      const epoch = this.resetEpoch;
      this.loading = true;
      let settled = false;
      const entry: InFlightLoadEntry = { epoch, promise: Promise.resolve() };
      const loadPromise = (async () => {
        try {
          do {
            this.pendingForceReload = false;
            this.error = null;
            try {
              const payload = await fetchWorkTags({ includeEmpty: true });
              if (this.resetEpoch !== epoch) {
                return;
              }
              this.items = payload.items;
              this.pinnedItems = payload.pinnedItems;
              this.countsByNamespace = payload.countsByNamespace;
              this.loaded = true;
            } catch (error) {
              if (this.resetEpoch !== epoch) {
                return;
              }
              this.error = error instanceof Error ? error.message : 'Unable to load work tags';
            }
          } while (this.pendingForceReload && this.resetEpoch === epoch);
        } finally {
          settled = true;
          if (inFlightLoads.get(this) === entry) {
            inFlightLoads.delete(this);
          }
          if (this.resetEpoch === epoch) {
            this.loading = false;
          }
        }
      })();
      entry.promise = loadPromise;
      if (!settled && this.resetEpoch === epoch) {
        inFlightLoads.set(this, entry);
      }
      return loadPromise;
    },

    async createTag(payload: {
      namespace: WorkTagNamespace;
      displayName: string;
      slug?: string;
      impliedTagId?: number | null;
      isPinned?: boolean;
      pinnedOrder?: number;
      aliases?: Array<string | { alias: string; matchMode?: WorkTagMatchMode; isEnabled?: boolean }>;
    }): Promise<WorkTagDefinitionSummary> {
      const { tag } = await createWorkTag(payload);
      this.generation += 1;
      await this.ensureLoaded(true);
      return tag;
    },

    async updateDefinition(
      tagId: number,
      payload: {
        namespace?: WorkTagNamespace;
        displayName?: string;
        impliedTagId?: number | null;
        isPinned?: boolean;
        pinnedOrder?: number;
        addAliases?: Array<string | { alias: string; matchMode?: WorkTagMatchMode; isEnabled?: boolean }>;
        removeAliasIds?: number[];
      }
    ): Promise<WorkTagDefinitionSummary> {
      const { tag } = await updateWorkTag(tagId, payload);
      this.generation += 1;
      await this.ensureLoaded(true);
      return tag;
    },

    async updateAlias(
      tagId: number,
      aliasId: number,
      payload: { isEnabled?: boolean; matchMode?: WorkTagMatchMode }
    ): Promise<WorkTagDefinitionSummary> {
      const { tag } = await updateWorkTagAlias(tagId, aliasId, payload);
      this.generation += 1;
      await this.ensureLoaded(true);
      return tag;
    },

    async mergeDefinitions(
      sourceTagId: number,
      payload: { targetTagId: number; keepSourceNameAsAlias?: boolean }
    ): Promise<WorkTagMergeResult> {
      const result = await mergeWorkTags(sourceTagId, payload);
      this.generation += 1;
      await this.ensureLoaded(true);
      return result;
    },

    async seedBuiltin(): Promise<SeedBuiltinDictionaryResult> {
      const result = await seedBuiltinWorkTags();
      this.generation += 1;
      await this.ensureLoaded(true);
      return result;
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
