<template>
  <section class="explore-filters" :aria-label="t('exploreFilters.panelAria')" data-test="explore-filter-bar">
    <div class="explore-filters__summary">
      <button
        type="button"
        class="explore-filters__toggle"
        :class="{ 'explore-filters__toggle--active': panelOpen || activeCount > 0 }"
        data-test="explore-filters-toggle"
        :aria-expanded="panelOpen"
        @click="togglePanel"
      >
        <span>{{ t('exploreFilters.toggle') }}</span>
        <span v-if="activeCount > 0" class="explore-filters__badge" data-test="explore-filters-count">{{ activeCount }}</span>
      </button>

      <!-- Pinned tags 1-click quick pills -->
      <button
        v-for="tag in pinnedItems"
        :key="tag.id"
        type="button"
        class="explore-filters__quick-pill"
        :class="{ 'explore-filters__quick-pill--active': includedSlugs.has(tag.slug) }"
        :aria-pressed="includedSlugs.has(tag.slug)"
        data-test="explore-pinned-tag"
        :data-tag-slug="tag.slug"
        @click="toggleIncludeTag(tag.slug)"
      >
        {{ tag.displayName }}
      </button>

      <!-- Active removable summary chips (for non-pinned tags & structured facets) -->
      <span
        v-for="slug in nonPinnedIncludedSlugs"
        :key="`inc:${slug}`"
        class="explore-filters__chip"
        data-test="explore-active-tag-chip"
      >
        {{ resolveTagDisplay(slug) }}
        <button type="button" class="explore-filters__chip-x" @click="toggleIncludeTag(slug)">×</button>
      </span>
      <span
        v-for="slug in excludedSlugList"
        :key="`exc:${slug}`"
        class="explore-filters__chip explore-filters__chip--exclude"
        data-test="explore-excluded-tag-chip"
      >
        {{ t('exploreFilters.tagExcludePrefix') }}: {{ resolveTagDisplay(slug) }}
        <button type="button" class="explore-filters__chip-x" @click="toggleExcludeTag(slug)">×</button>
      </span>
      <span
        v-for="label in modelValue.label ?? []"
        :key="`lbl:${label}`"
        class="explore-filters__chip"
      >
        {{ creatorLabelText(label) }}
        <button type="button" class="explore-filters__chip-x" @click="toggleLabel(label)">×</button>
      </span>
      <span v-if="modelValue.rating" class="explore-filters__chip">
        {{ modelValue.rating }}
        <button type="button" class="explore-filters__chip-x" @click="setRating(undefined)">×</button>
      </span>
      <span v-if="modelValue.hasVideo" class="explore-filters__chip">
        {{ t('exploreFilters.videoOnly') }}
        <button type="button" class="explore-filters__chip-x" @click="toggleHasVideo">×</button>
      </span>
      <span v-if="isAdmin && modelValue.preference" class="explore-filters__chip">
        {{ modelValue.preference === 'liked' ? t('exploreFilters.preferenceLiked') : t('exploreFilters.preferenceKept') }}
        <button type="button" class="explore-filters__chip-x" @click="setPreference(undefined)">×</button>
      </span>

      <button
        v-if="isAdmin && activeCount > 0"
        type="button"
        class="explore-filters__save-smart"
        data-test="explore-save-smart-collection"
        @click="$emit('save-smart-collection')"
      >
        {{ t('exploreFilters.saveAsSmartCollection') }}
      </button>

      <button
        v-if="activeCount > 0"
        type="button"
        class="explore-filters__clear"
        data-test="explore-filters-clear"
        @click="$emit('clear')"
      >
        {{ t('exploreFilters.clearAll') }}
      </button>
    </div>

    <div v-if="panelOpen" class="explore-filters__panel" data-test="explore-filter-panel">
      <!-- Structured facets row -->
      <div class="explore-filters__facets">
        <div class="explore-filters__group">
          <span class="explore-filters__label">{{ t('exploreFilters.categoryLabel') }}</span>
          <div class="explore-filters__pills">
            <button
              v-for="option in creatorGalleryLabelOptions"
              :key="option.value"
              type="button"
              class="explore-filters__pill"
              :class="{ 'explore-filters__pill--active': selectedLabels.has(option.value) }"
              :data-test="`explore-filter-label-${option.value}`"
              @click="toggleLabel(option.value)"
            >
              {{ option.label }}
            </button>
          </div>
        </div>

        <div class="explore-filters__group">
          <span class="explore-filters__label">{{ t('exploreFilters.ratingLabel') }}</span>
          <div class="explore-filters__pills">
            <button
              type="button"
              class="explore-filters__pill"
              :class="{ 'explore-filters__pill--active': !modelValue.rating }"
              @click="setRating(undefined)"
            >
              {{ t('exploreFilters.anyOption') }}
            </button>
            <button
              v-for="rating in RATINGS"
              :key="rating"
              type="button"
              class="explore-filters__pill"
              :class="{ 'explore-filters__pill--active': modelValue.rating === rating }"
              :data-test="`explore-filter-rating-${rating}`"
              @click="setRating(modelValue.rating === rating ? undefined : rating)"
            >
              {{ rating }}
            </button>
          </div>
        </div>

        <div class="explore-filters__group">
          <span class="explore-filters__label">{{ t('exploreFilters.videoOnly') }}</span>
          <div class="explore-filters__pills">
            <button
              type="button"
              class="explore-filters__pill"
              :class="{ 'explore-filters__pill--active': modelValue.hasVideo === true }"
              data-test="explore-filter-has-video"
              @click="toggleHasVideo"
            >
              {{ t('exploreFilters.videoOnly') }}
            </button>
          </div>
        </div>

        <div v-if="isAdmin" class="explore-filters__group" data-test="explore-filter-preference-group">
          <span class="explore-filters__label">{{ t('exploreFilters.preferenceLabel') }}</span>
          <div class="explore-filters__pills">
            <button
              type="button"
              class="explore-filters__pill"
              :class="{ 'explore-filters__pill--active': !modelValue.preference }"
              @click="setPreference(undefined)"
            >
              {{ t('exploreFilters.anyOption') }}
            </button>
            <button
              type="button"
              class="explore-filters__pill"
              :class="{ 'explore-filters__pill--active': modelValue.preference === 'liked' }"
              data-test="explore-filter-pref-liked"
              @click="setPreference(modelValue.preference === 'liked' ? undefined : 'liked')"
            >
              {{ t('exploreFilters.preferenceLiked') }}
            </button>
            <button
              type="button"
              class="explore-filters__pill"
              :class="{ 'explore-filters__pill--active': modelValue.preference === 'kept' }"
              data-test="explore-filter-pref-kept"
              @click="setPreference(modelValue.preference === 'kept' ? undefined : 'kept')"
            >
              {{ t('exploreFilters.preferenceKept') }}
            </button>
          </div>
        </div>

        <div v-if="!hasTextQuery && activeCount > 0" class="explore-filters__group">
          <span class="explore-filters__label">{{ t('exploreFilters.sortLabel') }}</span>
          <div class="explore-filters__pills">
            <button
              v-for="option in SORT_OPTIONS"
              :key="option.value"
              type="button"
              class="explore-filters__pill"
              :class="{ 'explore-filters__pill--active': (modelValue.sort ?? 'newest') === option.value }"
              :data-test="`explore-filter-sort-${option.value}`"
              @click="setSort(option.value)"
            >
              {{ t(option.labelKey) }}
            </button>
          </div>
        </div>
      </div>

      <!-- Work tag picker -->
      <div class="explore-filters__tags-section">
        <div class="explore-filters__tags-header">
          <span class="explore-filters__label">{{ t('exploreFilters.tagsLabel') }}</span>
          <div class="explore-filters__pills">
            <button
              type="button"
              class="explore-filters__pill"
              :class="{ 'explore-filters__pill--active': activeNamespace === 'all' }"
              @click="activeNamespace = 'all'"
            >
              {{ t('workTags.namespaces.all') }}
            </button>
            <button
              v-for="ns in WORK_TAG_NAMESPACES"
              :key="ns"
              type="button"
              class="explore-filters__pill"
              :class="{ 'explore-filters__pill--active': activeNamespace === ns }"
              @click="activeNamespace = ns"
            >
              {{ t(`workTags.namespaces.${ns}`) }}
            </button>
          </div>
          <input
            v-model="tagSearch"
            type="search"
            class="explore-filters__tag-input"
            data-test="explore-filter-tag-search"
            :placeholder="t('exploreFilters.tagSearchPlaceholder')"
            @keydown.escape.stop.prevent="handleTagSearchEscape"
          />
          <RouterLink
            v-if="isAdmin"
            class="explore-filters__manage-link"
            to="/work-tags"
            data-test="explore-manage-tags-link"
          >
            {{ t('workTags.manageTagsLink') }} ↗
          </RouterLink>
        </div>

        <div v-if="visibleTags.length > 0" class="explore-filters__tag-grid">
          <div
            v-for="tag in visibleTags"
            :key="tag.id"
            class="explore-filters__tag-item"
            :class="{
              'explore-filters__tag-item--included': includedSlugs.has(tag.slug),
              'explore-filters__tag-item--excluded': excludedSlugs.has(tag.slug)
            }"
          >
            <button
              type="button"
              class="explore-filters__tag-main"
              :data-test="`explore-tag-include-${tag.slug}`"
              :title="t('exploreFilters.includeAction')"
              @click="toggleIncludeTag(tag.slug)"
            >
              <span>{{ tag.displayName }}</span>
              <span class="explore-filters__tag-count">{{ tag.workCount }}</span>
            </button>
            <button
              type="button"
              class="explore-filters__tag-excl"
              :data-test="`explore-tag-exclude-${tag.slug}`"
              :aria-label="`${t('exploreFilters.excludeAction')} ${tag.displayName}`"
              :title="t('exploreFilters.excludeAction')"
              @click="toggleExcludeTag(tag.slug)"
            >
              −
            </button>
          </div>
        </div>
        <p v-else class="explore-filters__empty">
          {{ t('exploreFilters.noTagsYet') }}
        </p>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink } from 'vue-router';
import { hasActiveExploreFilters } from '../stores/explore';
import { useWorkTagsStore } from '../stores/work-tags';
import { creatorGalleryLabelOptions } from '../utils/creator-gallery-labels';
import type {
  ContentRating,
  CreatorGalleryLabel,
  WorkDiscoveryFilters,
  WorkDiscoverySort,
  WorkTagNamespace
} from '../types/api';

const WORK_TAG_NAMESPACES: readonly WorkTagNamespace[] = ['ip', 'character', 'costume', 'theme', 'general'];
const RATINGS: readonly ContentRating[] = ['R15', 'R18'];
const SORT_OPTIONS: ReadonlyArray<{ value: WorkDiscoverySort; labelKey: string }> = [
  { value: 'newest', labelKey: 'exploreFilters.sortNewest' },
  { value: 'oldest', labelKey: 'exploreFilters.sortOldest' },
  { value: 'media_count_desc', labelKey: 'exploreFilters.sortMediaCount' }
];

const props = defineProps<{
  modelValue: WorkDiscoveryFilters;
  isAdmin: boolean;
  hasTextQuery: boolean;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: WorkDiscoveryFilters];
  clear: [];
  'save-smart-collection': [];
}>();

const { t } = useI18n();
const workTagsStore = useWorkTagsStore();

const panelOpen = ref(false);
const activeNamespace = ref<WorkTagNamespace | 'all'>('all');
const tagSearch = ref('');

const pinnedItems = computed(() => workTagsStore.pinnedItems);
const pinnedSlugSet = computed(() => new Set(pinnedItems.value.map((item) => item.slug)));
const includedSlugs = computed(() => new Set(props.modelValue.tags ?? []));
const excludedSlugs = computed(() => new Set(props.modelValue.tagExclude ?? []));
const excludedSlugList = computed(() => props.modelValue.tagExclude ?? []);
const nonPinnedIncludedSlugs = computed(() =>
  (props.modelValue.tags ?? []).filter((slug) => !pinnedSlugSet.value.has(slug))
);
const selectedLabels = computed(() => new Set(props.modelValue.label ?? []));

const activeCount = computed(() => {
  let count = 0;
  count += props.modelValue.tags?.length ?? 0;
  count += props.modelValue.tagExclude?.length ?? 0;
  count += props.modelValue.label?.length ?? 0;
  if (props.modelValue.rating) count += 1;
  if (props.modelValue.hasVideo !== undefined) count += 1;
  if (props.isAdmin && props.modelValue.preference) count += 1;
  return count;
});

const visibleTags = computed(() => {
  const q = tagSearch.value.trim().toLowerCase();
  return workTagsStore.items
    .filter((item) => {
      if (activeNamespace.value !== 'all' && item.namespace !== activeNamespace.value) {
        return false;
      }
      if (!q) return true;
      return (
        item.displayName.toLowerCase().includes(q) ||
        item.normalizedName.includes(q) ||
        item.slug.toLowerCase().includes(q) ||
        item.aliases.some((alias) => alias.isEnabled !== false && (alias.alias.toLowerCase().includes(q) || alias.normalizedAlias.includes(q)))
      );
    })
    .slice(0, 60);
});

function resolveTagDisplay(slug: string): string {
  return workTagsStore.bySlug.get(slug)?.displayName ?? slug;
}

function creatorLabelText(label: CreatorGalleryLabel): string {
  return creatorGalleryLabelOptions.find((item) => item.value === label)?.label ?? label;
}

function handleTagSearchEscape(event: KeyboardEvent) {
  if (tagSearch.value.length > 0) {
    tagSearch.value = '';
    return;
  }
  (event.target as HTMLInputElement | null)?.blur();
}

function togglePanel() {
  panelOpen.value = !panelOpen.value;
  if (panelOpen.value) {
    void workTagsStore.ensureLoaded();
  }
}

function emitNext(patch: Partial<WorkDiscoveryFilters>) {
  const next: WorkDiscoveryFilters = { ...props.modelValue, ...patch };
  if (!next.tags?.length) delete next.tags;
  if (!next.tagExclude?.length) delete next.tagExclude;
  if (!next.label?.length) delete next.label;
  if (!next.rating) delete next.rating;
  if (next.hasVideo === undefined) delete next.hasVideo;
  if (!next.preference) delete next.preference;
  if (!next.sort || next.sort === 'newest' || !hasActiveExploreFilters(next)) delete next.sort;
  emit('update:modelValue', next);
}

function toggleIncludeTag(slug: string) {
  const nextIncluded = new Set(props.modelValue.tags ?? []);
  const nextExcluded = new Set(props.modelValue.tagExclude ?? []);
  if (nextIncluded.has(slug)) {
    nextIncluded.delete(slug);
  } else {
    nextIncluded.add(slug);
    nextExcluded.delete(slug);
  }
  emitNext({ tags: [...nextIncluded], tagExclude: [...nextExcluded] });
}

function toggleExcludeTag(slug: string) {
  const nextIncluded = new Set(props.modelValue.tags ?? []);
  const nextExcluded = new Set(props.modelValue.tagExclude ?? []);
  if (nextExcluded.has(slug)) {
    nextExcluded.delete(slug);
  } else {
    nextExcluded.add(slug);
    nextIncluded.delete(slug);
  }
  emitNext({ tags: [...nextIncluded], tagExclude: [...nextExcluded] });
}

function toggleLabel(label: CreatorGalleryLabel) {
  const next = new Set(props.modelValue.label ?? []);
  if (next.has(label)) next.delete(label);
  else next.add(label);
  emitNext({ label: [...next] });
}

function setRating(rating: ContentRating | undefined) {
  emitNext({ rating });
}

function toggleHasVideo() {
  emitNext({ hasVideo: props.modelValue.hasVideo ? undefined : true });
}

function setPreference(preference: 'liked' | 'kept' | undefined) {
  emitNext({ preference });
}

function setSort(sort: WorkDiscoverySort) {
  emitNext({ sort });
}

onMounted(() => {
  void workTagsStore.ensureLoaded();
});
</script>

<style scoped>
.explore-filters {
  display: grid;
  gap: 0.65rem;
}

.explore-filters__summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
}

.explore-filters__toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.34rem 0.78rem;
  background: var(--surface);
  color: var(--text);
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
}

.explore-filters__toggle--active {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.explore-filters__badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.15rem;
  height: 1.15rem;
  padding: 0 0.3rem;
  border-radius: 999px;
  background: var(--accent);
  color: var(--on-accent);
  font-size: 0.72rem;
}

.explore-filters__quick-pill {
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.3rem 0.7rem;
  background: var(--surface-alt);
  color: var(--text);
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}

.explore-filters__quick-pill--active {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--on-accent);
}

.explore-filters__chip {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  border-radius: 999px;
  padding: 0.25rem 0.6rem;
  background: var(--accent-soft);
  color: var(--text);
  font-size: 0.78rem;
  font-weight: 600;
}

.explore-filters__chip--exclude {
  background: var(--status-danger-bg);
  color: var(--status-danger-strong);
}

.explore-filters__chip-x {
  border: 0;
  background: transparent;
  color: inherit;
  padding: 0;
  cursor: pointer;
  font-size: 0.9rem;
  line-height: 1;
}

.explore-filters__save-smart {
  border: 1px solid var(--accent);
  border-radius: 999px;
  padding: 0.25rem 0.68rem;
  background: var(--accent-soft);
  color: var(--text);
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}

.explore-filters__save-smart:hover {
  background: var(--accent);
  color: var(--on-accent);
}

.explore-filters__clear {
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 0.8rem;
  font-weight: 600;
  cursor: pointer;
  padding: 0.25rem 0.4rem;
}

.explore-filters__clear:hover {
  color: var(--text);
}

.explore-filters__panel {
  display: grid;
  gap: 0.85rem;
  padding: 0.95rem 1rem;
  border: 1px solid var(--border);
  border-radius: 1rem;
  background: var(--surface);
}

.explore-filters__facets {
  display: flex;
  flex-wrap: wrap;
  gap: 0.85rem 1.4rem;
}

.explore-filters__group {
  display: grid;
  gap: 0.35rem;
}

.explore-filters__label {
  font-size: 0.74rem;
  font-weight: 700;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.explore-filters__pills {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.explore-filters__pill {
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.24rem 0.62rem;
  background: var(--surface-alt);
  color: var(--text);
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}

.explore-filters__pill--active {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--on-accent);
}

.explore-filters__tags-section {
  display: grid;
  gap: 0.6rem;
  padding-top: 0.7rem;
  border-top: 1px solid var(--border);
}

.explore-filters__tags-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.55rem;
}

.explore-filters__tag-input {
  margin-left: auto;
  min-width: 12rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.3rem 0.75rem;
  background: var(--surface-alt);
  color: var(--text);
  font-size: 0.8rem;
}

.explore-filters__manage-link {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.24rem 0.65rem;
  background: var(--surface-alt);
  color: var(--muted);
  font-size: 0.76rem;
  font-weight: 600;
  text-decoration: none;
}

.explore-filters__manage-link:hover {
  border-color: var(--accent);
  color: var(--text);
}

.explore-filters__tag-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  max-height: 11rem;
  overflow-y: auto;
}

.explore-filters__tag-item {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface-alt);
  overflow: hidden;
}

.explore-filters__tag-item--included {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.explore-filters__tag-item--excluded {
  border-color: var(--status-danger-border);
  background: var(--status-danger-bg);
}

.explore-filters__tag-main {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  border: 0;
  background: transparent;
  color: var(--text);
  padding: 0.24rem 0.45rem 0.24rem 0.62rem;
  font-size: 0.78rem;
  cursor: pointer;
}

.explore-filters__tag-count {
  color: var(--muted);
  font-size: 0.72rem;
}

.explore-filters__tag-excl {
  border: 0;
  border-left: 1px solid var(--border);
  background: transparent;
  color: var(--muted);
  padding: 0.22rem 0.45rem;
  font-size: 0.82rem;
  cursor: pointer;
}

.explore-filters__tag-excl:hover {
  color: var(--status-danger-strong);
}

.explore-filters__empty {
  margin: 0;
  color: var(--muted);
  font-size: 0.82rem;
}
</style>
