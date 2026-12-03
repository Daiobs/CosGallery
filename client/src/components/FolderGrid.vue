<template>
  <section
    ref="gridElement"
    class="min-w-0"
    :class="isJustified ? 'flex flex-wrap items-start gap-[4px]' : ['grid gap-[1px]', columns === 'three' ? 'grid-cols-3' : 'grid-cols-3 md:grid-cols-4']"
  >
    <RouterLink v-for="(item, index) in items" :key="item.id" custom :to="buildItemRoute(item)" v-slot="{ href, navigate }">
      <a
        :href="href"
        class="group relative overflow-hidden bg-surface-alt"
        :class="isJustified ? 'shrink-0' : variant === 'reels' ? 'aspect-[9/14]' : variant === 'works' ? 'aspect-[2/3]' : variant === 'posts' ? 'aspect-[3/4]' : 'aspect-square'"
        :style="isJustified ? tileStyles[index] : undefined"
        @click="handleImageNavigation($event, navigate)"
        :aria-label="navigationMode !== 'post' && !sharedSlug ? t('workGallery.openWork', { title: item.caption || item.carouselTitle || item.filename }) : item.postType === 'carousel' ? t('post.carousel.open', { count: item.itemCount ?? item.mediaItems?.length ?? 0 }) : undefined"
      >
        <ResilientImage
          :src="workCardCover(item)?.thumbnailUrl ?? item.thumbnailUrl"
          :alt="workCardCover(item)?.filename ?? item.filename"
          loading="lazy"
          :retry-while="appStore.isScanning"
          class="h-full w-full group-hover:opacity-90"
          :class="isJustified ? 'object-contain' : 'object-cover group-hover:scale-[1.03]'"
          style="transition: transform 0.22s ease, opacity 0.22s ease;"
        />
        <div v-if="item.mediaType === 'video'" class="absolute inset-x-0 top-0 flex items-center justify-between px-2 py-2 text-white pointer-events-none bg-[linear-gradient(180deg,rgba(10,14,24,0.72)_0%,rgba(10,14,24,0)_100%)]">
          <span class="i-fluent-play-circle-24-filled w-[1.15rem] h-[1.15rem] text-white" aria-hidden="true" />
          <span v-if="item.durationMs" class="rounded-full bg-black/55 px-[0.42rem] py-[0.12rem] text-[0.7rem] font-semibold">
            {{ formatMediaDuration(item.durationMs) }}
          </span>
        </div>
        <div
          v-if="'postType' in item && item.postType === 'carousel'"
          class="absolute top-2 right-2 flex items-center justify-center gap-[0.22rem] rounded-[0.4rem] bg-black/45 px-[0.42rem] py-[0.2rem] text-white pointer-events-none shadow-[0_1px_4px_rgba(0,0,0,0.2)] backdrop-blur-[2px]"
          aria-hidden="true"
        >
          <span class="i-fluent-square-multiple-24-filled w-[0.9rem] h-[0.9rem] text-white" />
          <span class="text-[0.65rem] font-semibold leading-none tabular-nums">{{ item.itemCount ?? item.mediaItems?.length }}</span>
        </div>
        <div
          v-if="showWorkLabels && formatCosGalleryWorkLabel(item)"
          class="pointer-events-none absolute inset-x-0 bottom-0 bg-[linear-gradient(180deg,rgba(9,11,16,0)_0%,rgba(9,11,16,0.82)_78%)] px-2 pb-2 pt-8 text-center text-white"
        >
          <span class="line-clamp-2 text-[0.76rem] font-semibold leading-[1.25] drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
            {{ formatCosGalleryWorkLabel(item) }}
          </span>
        </div>
      </a>
    </RouterLink>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { useI18n } from 'vue-i18n';

import { useJustifiedAlbumGridPreference } from '../composables/useJustifiedAlbumGridPreference';
import { useAppStore } from '../stores/app';
import type { CanonicalWorkSummary, FeedItem, SharedFeedItem } from '../types/api';
import { formatCosGalleryWorkLabel } from '../utils/cos-gallery-titles';
import { justifiedTiles } from '../utils/justified-grid';
import { formatMediaDuration } from '../utils/media';
import { canonicalWorkGalleryRoute, workGalleryRoute } from '../utils/work-gallery';
import ResilientImage from './ResilientImage.vue';

const props = withDefaults(
  defineProps<{
    items: Array<CanonicalWorkSummary | FeedItem | SharedFeedItem>;
    variant?: 'square' | 'posts' | 'works' | 'reels';
    columns?: 'adaptive' | 'three';
    sharedSlug?: string | null;
    albumGrid?: boolean;
    showWorkLabels?: boolean;
    navigationMode?: 'post' | 'work-gallery' | 'canonical-work-gallery';
    canonicalCreatorId?: number | null;
  }>(),
  {
    variant: 'square',
    columns: 'adaptive',
    sharedSlug: null,
    albumGrid: false,
    showWorkLabels: false,
    navigationMode: 'post',
    canonicalCreatorId: null
  }
);

const appStore = useAppStore();
const route = useRoute();
const { t } = useI18n();
const { enabled: justifiedEnabled } = useJustifiedAlbumGridPreference();
const gridElement = ref<HTMLElement | null>(null);
const gridWidth = ref(0);
const isJustified = computed(
  () => props.albumGrid && props.variant === 'posts' && justifiedEnabled.value && gridWidth.value > 0
);
const tileStyles = computed(() => {
  if (!isJustified.value) return [];
  const target = Math.max(112, Math.min(220, gridWidth.value / 3.5));
  return justifiedTiles(props.items, gridWidth.value, target, 4)
    .map((tile) => ({ width: `${tile.width}px`, height: `${tile.height}px` }));
});

function measureGrid() {
  gridWidth.value = gridElement.value?.clientWidth ?? 0;
}

watch(
  [gridElement, () => props.albumGrid],
  ([element, albumGrid], _previous, onCleanup) => {
    if (!albumGrid || !element) {
      gridWidth.value = 0;
      return;
    }

    measureGrid();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measureGrid);
      observer.observe(element);
    }
    window.addEventListener('resize', measureGrid);

    onCleanup(() => {
      observer?.disconnect();
      window.removeEventListener('resize', measureGrid);
    });
  },
  { immediate: true, flush: 'post' }
);

function workCardCover(item: CanonicalWorkSummary | FeedItem | SharedFeedItem) {
  if (props.variant !== 'works' || props.sharedSlug || !('representation' in item) || item.representation !== 'summary') return undefined;
  return item.cardCover;
}

function buildItemRoute(item: CanonicalWorkSummary | FeedItem | SharedFeedItem) {
  if (props.sharedSlug) {
    return {
      name: 'shared-post',
      params: {
        slug: props.sharedSlug,
        id: String(item.id)
      },
      query: route.query
    };
  }

  if (props.navigationMode === 'work-gallery') {
    return workGalleryRoute(item.folderSlug, item.id);
  }

  if (props.navigationMode === 'canonical-work-gallery' && props.canonicalCreatorId) {
    return canonicalWorkGalleryRoute(props.canonicalCreatorId, item.id, route.fullPath);
  }

  return {
    name: 'image',
    params: { id: String(item.id) },
    query: route.query
  };
}

function handleImageNavigation(event: MouseEvent, navigate: () => void) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }

  event.preventDefault();
  if (props.sharedSlug || props.navigationMode !== 'post') {
    navigate();
    return;
  }

  appStore.setImageModalBackground(route.fullPath);
  navigate();
}
</script>
