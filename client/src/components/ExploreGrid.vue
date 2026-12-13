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
          v-if="carouselCount(item) > 1"
          class="explore-grid__count-badge"
          :class="{ 'explore-grid__count-badge--below-video': item.mediaType === 'video' && Boolean(item.durationMs) }"
          :aria-label="t('explore.carouselCountAria', { count: carouselCount(item) })"
          data-test="carousel-count-badge"
        >
          {{ carouselCount(item) }}
        </span>
        <span
          v-if="hasMatchedMedia(item)"
          class="explore-grid__match-badge"
          :class="{ 'explore-grid__match-badge--above-label': showLabels }"
          data-test="matched-media-badge"
        >
          {{ t('explore.matchedMediaBadge', { index: item.matchedMediaIndex }) }}
        </span>
        <div
          v-if="showLabels"
          class="explore-grid__label"
          data-test="explore-tile-label"
        >
          <span class="explore-grid__label-creator">{{ item.folderName }}</span>
          <span class="explore-grid__label-title">{{ tileTitle(item) }}</span>
        </div>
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
  showLabels?: boolean;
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

function carouselCount(item: FeedItem): number {
  const count = item.itemCount ?? 1;
  return Number.isSafeInteger(count) && count > 1 ? count : 0;
}

function tileTitle(item: FeedItem): string {
  return item.carouselTitle?.trim() || item.caption?.trim() || item.filename;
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

.explore-grid__count-badge {
  position: absolute;
  right: 0.45rem;
  top: 0.45rem;
  border-radius: 999px;
  background: rgba(10, 14, 24, 0.72);
  color: #fff;
  padding: 0.14rem 0.48rem;
  font-size: 0.72rem;
  font-weight: 600;
  line-height: 1.25;
  pointer-events: none;
  backdrop-filter: blur(4px);
}

.explore-grid__count-badge--below-video {
  top: 2.05rem;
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

.explore-grid__match-badge--above-label {
  bottom: 2.5rem;
}

.explore-grid__label {
  position: absolute;
  inset-inline: 0;
  bottom: 0;
  display: grid;
  gap: 0.05rem;
  padding: 1.1rem 0.5rem 0.42rem;
  background: linear-gradient(180deg, rgba(10, 14, 24, 0) 0%, rgba(10, 14, 24, 0.82) 100%);
  color: #fff;
  pointer-events: none;
}

.explore-grid__label-creator {
  font-size: 0.68rem;
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.explore-grid__label-title {
  font-size: 0.76rem;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
