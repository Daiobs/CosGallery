<template>
  <section class="explore-grid" aria-label="Explore posts">
    <RouterLink v-for="(item, index) in items" :key="item.id" custom :to="buildPostRoute(item)" v-slot="{ href, navigate }">
      <a
        :href="href"
        class="explore-grid__item group"
        :class="getTileClass(index)"
        @click="handleImageNavigation($event, item, navigate)"
      >
        <ResilientImage :src="item.thumbnailUrl" :alt="item.filename" loading="lazy" :retry-while="appStore.isScanning" />
        <div v-if="item.mediaType === 'video'" class="absolute inset-x-0 top-0 flex items-center justify-between px-2 py-2 text-white pointer-events-none bg-[linear-gradient(180deg,rgba(10,14,24,0.72)_0%,rgba(10,14,24,0)_100%)]">
          <span class="i-fluent-play-circle-24-filled w-[1.15rem] h-[1.15rem] text-white" aria-hidden="true" />
          <span v-if="item.durationMs" class="rounded-full bg-black/55 px-[0.42rem] py-[0.12rem] text-[0.7rem] font-semibold">
            {{ formatMediaDuration(item.durationMs) }}
          </span>
        </div>
        <span
          v-if="hasMatchedMedia(item)"
          class="explore-grid__match-badge"
          data-test="matched-media-badge"
        >
          {{ t('explore.matchedMediaBadge', { index: item.matchedMediaIndex }) }}
        </span>
      </a>
    </RouterLink>
  </section>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { RouterLink, useRoute } from 'vue-router';

import { useAppStore } from '../stores/app';
import type { FeedItem } from '../types/api';
import { formatMediaDuration } from '../utils/media';
import { explorePostRoute } from '../utils/work-gallery';
import ResilientImage from './ResilientImage.vue';

defineProps<{
  items: FeedItem[];
}>();

const emit = defineEmits<{
  open: [item: FeedItem];
}>();

const FEATURE_INDEXES = new Set([2, 8, 13]);

const appStore = useAppStore();
const route = useRoute();
const { t } = useI18n();

function getTileClass(index: number): string {
  return FEATURE_INDEXES.has(index % 15) ? 'explore-grid__item--feature' : '';
}

function hasMatchedMedia(item: FeedItem): boolean {
  return (
    typeof item.matchedMediaId === 'number' &&
    Number.isSafeInteger(item.matchedMediaId) &&
    item.matchedMediaId > 0 &&
    typeof item.matchedMediaIndex === 'number' &&
    Number.isSafeInteger(item.matchedMediaIndex) &&
    item.matchedMediaIndex > 0
  );
}

function buildPostRoute(item: FeedItem) {
  return explorePostRoute(item, route.query);
}

function handleImageNavigation(event: MouseEvent, item: FeedItem, navigate: () => void) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }

  event.preventDefault();
  emit('open', item);
  appStore.setImageModalBackground(route.fullPath);
  navigate();
}
</script>

<style scoped>
.explore-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  grid-auto-flow: dense;
  gap: 0.2rem;
}

.explore-grid__item {
  position: relative;
  display: block;
  aspect-ratio: 1 / 1;
  overflow: hidden;
  background: var(--surface-alt);
}

.explore-grid__item :deep(img) {
  width: 100%;
  height: 100%;
  object-fit: cover;
  transition:
    transform 0.2s ease,
    opacity 0.2s ease;
}

.explore-grid__item:hover :deep(img) {
  transform: scale(1.02);
  opacity: 0.92;
}

.explore-grid__match-badge {
  position: absolute;
  left: 0.45rem;
  bottom: 0.45rem;
  max-width: calc(100% - 0.9rem);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  border-radius: 999px;
  background: rgba(10, 14, 24, 0.72);
  color: #fff;
  padding: 0.16rem 0.5rem;
  font-size: 0.72rem;
  font-weight: 600;
  line-height: 1.25;
  pointer-events: none;
  backdrop-filter: blur(4px);
}

@media (min-width: 1080px) {
  .explore-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }

  .explore-grid__item--feature {
    grid-column: span 2;
    grid-row: span 2;
  }
}

@media (max-width: 699px) {
  .explore-grid {
    gap: 0.15rem;
  }
}
</style>
