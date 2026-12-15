<template>
  <div class="sc-chips" data-test="smart-collection-rule-chips">
    <span v-if="collection.emptyRule" class="sc-chip sc-chip--warn" data-test="smart-collection-empty-rule">
      {{ t('smartCollections.emptyRuleBadge') }}
    </span>
    <template v-else>
      <span
        v-for="tagId in collection.filter.tagAll ?? []"
        :key="`all:${tagId}`"
        class="sc-chip sc-chip--include"
      >
        {{ resolveTagName(tagId) }}
      </span>
      <span
        v-for="tagId in collection.filter.tagAny ?? []"
        :key="`any:${tagId}`"
        class="sc-chip sc-chip--any"
      >
        {{ t('smartCollections.chipAnyPrefix') }}: {{ resolveTagName(tagId) }}
      </span>
      <span
        v-for="tagId in collection.filter.tagExclude ?? []"
        :key="`exc:${tagId}`"
        class="sc-chip sc-chip--exclude"
      >
        {{ t('smartCollections.chipExcludePrefix') }}: {{ resolveTagName(tagId) }}
      </span>
      <span
        v-for="creatorId in collection.filter.creatorIds ?? []"
        :key="`creator:${creatorId}`"
        class="sc-chip sc-chip--creator"
      >
        {{ t('smartCollections.chipCreatorPrefix') }}: {{ resolveCreatorName(creatorId) }}
      </span>
      <span
        v-for="label in collection.filter.creatorGalleryLabels ?? []"
        :key="`label:${label}`"
        class="sc-chip"
      >
        {{ creatorLabelText(label) }}
      </span>
      <span v-if="collection.filter.contentRating" class="sc-chip">
        {{ collection.filter.contentRating }}
      </span>
      <span v-if="collection.filter.hasVideo === true" class="sc-chip">
        {{ t('exploreFilters.videoOnly') }}
      </span>
      <span v-else-if="collection.filter.hasVideo === false" class="sc-chip">
        {{ t('smartCollections.videoExcludedChip') }}
      </span>
      <span v-if="collection.filter.creatorPreference" class="sc-chip">
        {{
          collection.filter.creatorPreference === 'liked'
            ? t('exploreFilters.preferenceLiked')
            : t('exploreFilters.preferenceKept')
        }}
      </span>
      <span v-if="collection.filter.sortBy && collection.filter.sortBy !== 'newest'" class="sc-chip sc-chip--muted">
        {{ sortLabel(collection.filter.sortBy) }}
      </span>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { creatorGalleryLabelOptions } from '../../utils/creator-gallery-labels';
import type { CreatorGalleryLabel, SmartCollectionSortBy, SmartCollectionSummary } from '../../types/api';

const props = defineProps<{
  collection: SmartCollectionSummary;
}>();

const { t } = useI18n();

const tagMap = computed(() => new Map(props.collection.resolvedTags.map((tag) => [tag.id, tag.displayName])));
const creatorMap = computed(() => new Map(props.collection.resolvedCreators.map((c) => [c.id, c.canonicalName])));

function resolveTagName(id: number): string {
  return tagMap.value.get(id) ?? `#${id}`;
}

function resolveCreatorName(id: number): string {
  return creatorMap.value.get(id) ?? `#${id}`;
}

function creatorLabelText(label: CreatorGalleryLabel): string {
  return creatorGalleryLabelOptions.find((item) => item.value === label)?.label ?? label;
}

function sortLabel(sortBy: SmartCollectionSortBy): string {
  if (sortBy === 'oldest') return t('exploreFilters.sortOldest');
  if (sortBy === 'media_count_desc') return t('exploreFilters.sortMediaCount');
  return t('exploreFilters.sortNewest');
}
</script>

<style scoped>
.sc-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.32rem;
}

.sc-chip {
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  padding: 0.16rem 0.56rem;
  font-size: 0.74rem;
  font-weight: 600;
  line-height: 1.35;
  background: var(--surface-alt);
  color: var(--text);
  border: 1px solid var(--border);
}

.sc-chip--include {
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--accent) 40%, var(--border) 60%);
}

.sc-chip--any {
  background: color-mix(in srgb, var(--accent-soft) 55%, var(--surface-alt) 45%);
  border-style: dashed;
  border-color: color-mix(in srgb, var(--accent) 45%, var(--border) 55%);
}

.sc-chip--exclude {
  background: var(--status-danger-bg);
  border-color: var(--status-danger-border);
  color: var(--status-danger-strong);
}

.sc-chip--creator {
  background: color-mix(in srgb, var(--surface-hover) 70%, var(--surface) 30%);
}

.sc-chip--warn {
  background: color-mix(in srgb, #f59e0b 16%, var(--surface) 84%);
  border-color: color-mix(in srgb, #f59e0b 45%, var(--border) 55%);
  color: var(--text);
}

.sc-chip--muted {
  color: var(--muted);
}
</style>
