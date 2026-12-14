<template>
  <div
    class="relative h-full w-full min-h-0 min-w-0 overflow-hidden bg-surface-alt outline-none select-none"
    :style="{ aspectRatio: fitContainer ? 'auto' : aspectRatio, touchAction: 'pan-y pinch-zoom' }"
    role="group"
    aria-roledescription="carousel"
    :aria-label="t('post.carousel.label', { count: effectiveCount })"
    tabindex="0"
    @keydown.left="handleKeyLeft"
    @keydown.right="handleKeyRight"
    @pointerenter="markInteracted"
    @focusin="markInteracted"
    @pointercancel.stop="cancelPointer"
    @pointerdown.stop="startPointer"
    @pointermove.stop="movePointer"
    @pointerup.stop="finishPointer"
    @lostpointercapture="cancelPointer"
    @click.capture="handleClick"
  >
    <VideoMediaPlayer
      v-if="activeItem && activeItem.mediaType === 'video'"
      :key="activeItem.imageId"
      class="h-full w-full object-contain bg-black"
      :src="activeItem.previewUrl"
      :hls-url="activeItem.hlsUrl"
      :media-id="nativeVideoPlayback ? activeItem.imageId : undefined"
      :duration-ms="activeItem.durationMs ?? undefined"
      :original-url="activeItem.originalUrl"
      :playback-strategy="activeItem.playbackStrategy"
      :width="activeItem.width"
      :height="activeItem.height"
      :poster="activeItem.thumbnailUrl"
      :alt="activeItem.filename"
      :muted="appStore.videoMuted"
      :autoplay="autoplay"
      :load="autoplay ? (loading === 'eager' ? 'eager' : 'visible') : (nativeVideoPlayback ? (loading === 'eager' ? 'eager' : 'visible') : 'play')"
      :preload="nativeVideoPlayback ? undefined : (autoplay ? 'metadata' : 'auto')"
      :disable-storyboard="disableStoryboard"
      variant="viewer"
      @mute-change="appStore.setVideoMuted"
    />
    <ResilientImage
      v-else-if="activeItem"
      :key="activeItem.imageId"
      class="h-full w-full object-contain"
      :src="activeItem.isAnimated ? activeItem.previewUrl : (preferPreview ? activeItem.previewUrl : activeItem.thumbnailUrl)"
      :fallback-src="activeItem.originalUrl"
      :alt="activeItem.filename"
      :width="activeItem.width"
      :height="activeItem.height"
      :loading="loading"
      :fetchpriority="loading === 'eager' ? 'high' : undefined"
      :retry-while="retryWhile"
      draggable="false"
    />

    <button
      v-if="activeIndex > 0"
      class="absolute left-3 top-1/2 z-2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full border-0 bg-black/55 text-white shadow-lg cursor-pointer"
      type="button"
      :aria-label="t('post.carousel.previousItem')"
      data-swipe-ignore="true"
      @click.stop="previous"
    >
      <span class="i-fluent-chevron-left-20-filled h-5 w-5" aria-hidden="true" />
    </button>
    <button
      v-if="activeIndex < effectiveCount - 1"
      class="absolute right-3 top-1/2 z-2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full border-0 bg-black/55 text-white shadow-lg cursor-pointer"
      type="button"
      :aria-label="t('post.carousel.nextItem')"
      data-swipe-ignore="true"
      @click.stop="next"
    >
      <span class="i-fluent-chevron-right-20-filled h-5 w-5" aria-hidden="true" />
    </button>

    <div
      v-if="pendingIndex !== null"
      class="absolute inset-0 z-3 flex items-center justify-center bg-black/35 pointer-events-none"
      role="status"
      aria-live="polite"
      data-swipe-ignore="true"
      data-test="carousel-loading-more"
    >
      <span class="h-7 w-7 rounded-full border-2 border-white/85 border-r-transparent animate-spin" aria-hidden="true" />
      <span class="sr-only">{{ t('common.loading') }}</span>
    </div>

    <div
      class="absolute right-3 top-3 z-2 rounded-full bg-black/60 px-2.5 py-1 text-xs font-semibold text-white"
      aria-live="polite"
      data-swipe-ignore="true"
    >
      {{ t('post.carousel.position', { current: activeIndex + 1, count: effectiveCount }) }}
    </div>
    <div
      v-if="effectiveCount <= 10"
      class="absolute inset-x-0 bottom-3 z-2 flex justify-center gap-1.5 pointer-events-none"
      aria-hidden="true"
    >
      <span
        v-for="dotIndex in effectiveCount"
        :key="dotIndex"
        class="h-1.5 w-1.5 rounded-full shadow"
        :class="dotIndex - 1 === activeIndex ? 'bg-white' : 'bg-white/45'"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';

import type { PostMediaItem } from '../types/api';
import { useAppStore } from '../stores/app';
import { getMediaItemsSignature } from '../utils/work-gallery';
import ResilientImage from './ResilientImage.vue';
import VideoMediaPlayer from './VideoMediaPlayer.vue';

const props = withDefaults(
  defineProps<{
    items: PostMediaItem[];
    totalCount?: number;
    loadingMore?: boolean;
    modelValue?: number;
    preferPreview?: boolean;
    followActiveAspectRatio?: boolean;
    retryWhile?: boolean;
    loading?: 'eager' | 'lazy';
    muted?: boolean;
    autoplay?: boolean;
    nativeVideoPlayback?: boolean;
    fitContainer?: boolean;
    disableStoryboard?: boolean;
  }>(),
  {
    totalCount: undefined,
    loadingMore: false,
    modelValue: 0,
    preferPreview: false,
    followActiveAspectRatio: false,
    retryWhile: false,
    loading: 'lazy',
    muted: true,
    autoplay: false,
    nativeVideoPlayback: false,
    fitContainer: false,
    disableStoryboard: false
  }
);

const emit = defineEmits<{
  'update:modelValue': [index: number];
  'request-more': [];
}>();

const { t } = useI18n();
const appStore = useAppStore();
const pointerId = ref<number | null>(null);
const pointerStartX = ref(0);
const pointerStartY = ref(0);
const pendingIndex = ref<number | null>(null);
const hasInteracted = ref(false);
let swiping = false;

function markInteracted() {
  hasInteracted.value = true;
}
let suppressPointerClick = false;
let pointerTarget: HTMLElement | null = null;

const effectiveCount = computed(() => Math.max(props.totalCount ?? props.items.length, props.items.length));
const hasTruncatedItems = computed(() => props.items.length < effectiveCount.value);
const activeIndex = computed(() => {
  const numeric = Number.isFinite(props.modelValue) ? Math.trunc(props.modelValue) : 0;
  return Math.min(Math.max(numeric, 0), Math.max(props.items.length - 1, 0));
});
const activeItem = computed(() => props.items[activeIndex.value] ?? null);
// Work viewers follow the selected media; feed/share callers retain their stable first-item frame.
const frameItem = computed(() => props.followActiveAspectRatio
  ? activeItem.value ?? props.items[0]
  : props.items[0]);
const aspectRatio = computed(() =>
  frameItem.value
    ? `${Math.max(frameItem.value.width, 1)} / ${Math.max(frameItem.value.height, 1)}`
    : '1 / 1'
);

function isGestureIgnored(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest('[data-swipe-ignore="true"]') ||
    target.closest('button, input, select, textarea, a, media-play-button, media-mute-button, media-fullscreen-button, media-time-slider')
  );
}

function setIndex(index: number) {
  markInteracted();
  const maxIndex = Math.max(effectiveCount.value - 1, 0);
  const nextIndex = Math.min(Math.max(index, 0), maxIndex);

  if (hasTruncatedItems.value && (nextIndex >= 1 || nextIndex >= props.items.length - 1)) {
    emit('request-more');
  }

  if (nextIndex >= props.items.length) {
    pendingIndex.value = nextIndex;
    return;
  }

  pendingIndex.value = null;
  if (nextIndex !== activeIndex.value) emit('update:modelValue', nextIndex);
}

function previous() {
  setIndex(activeIndex.value - 1);
}

function next() {
  setIndex(activeIndex.value + 1);
}

function handleKeyLeft(event: KeyboardEvent) {
  if (isGestureIgnored(event.target)) {
    event.stopPropagation();
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  previous();
}

function handleKeyRight(event: KeyboardEvent) {
  if (isGestureIgnored(event.target)) {
    event.stopPropagation();
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  next();
}

function startPointer(event: PointerEvent) {
  if (pointerId.value !== null || event.isPrimary === false) return;
  suppressPointerClick = false;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  if (isGestureIgnored(event.target)) return;
  pointerId.value = event.pointerId;
  pointerStartX.value = event.clientX;
  pointerStartY.value = event.clientY;
  swiping = false;
  pointerTarget = event.currentTarget as HTMLElement;
  // Uncaptured taps can end outside the stage before any horizontal move.
  window.addEventListener('pointerup', cancelPointer);
  window.addEventListener('pointercancel', cancelPointer);
}

function movePointer(event: PointerEvent) {
  if (pointerId.value !== event.pointerId || swiping) return;
  const distanceX = Math.abs(event.clientX - pointerStartX.value);
  const distanceY = Math.abs(event.clientY - pointerStartY.value);
  if (Math.max(distanceX, distanceY) < 10) return;
  if (distanceY >= distanceX) {
    // Once scrolling starts, this pointer must not become a carousel swipe.
    cancelPointer(event);
    return;
  }
  swiping = true;
  suppressPointerClick = true;
  // A tap must retain the media surface as its click target.
  (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
}

function finishPointer(event: PointerEvent) {
  if (pointerId.value !== event.pointerId) return;
  const distance = event.clientX - pointerStartX.value;
  if (swiping && Math.abs(distance) >= 48) distance > 0 ? previous() : next();
  cancelPointer(event);
}

function cancelPointer(event: PointerEvent) {
  if (pointerId.value !== event.pointerId) return;
  clearPointer();
}

function clearPointer() {
  const id = pointerId.value;
  const target = pointerTarget;
  pointerId.value = null;
  pointerTarget = null;
  swiping = false;
  window.removeEventListener('pointerup', cancelPointer);
  window.removeEventListener('pointercancel', cancelPointer);
  if (id !== null && target?.hasPointerCapture?.(id)) target.releasePointerCapture(id);
}

onBeforeUnmount(clearPointer);

function handleClick(event: MouseEvent) {
  // Keyboard activation has no pointer sequence and must remain available.
  if (!suppressPointerClick || event.detail === 0) return;
  suppressPointerClick = false;
  event.preventDefault();
  event.stopPropagation();
}

watch(
  () => props.items.length,
  (length) => {
    if (pendingIndex.value !== null && pendingIndex.value < length) {
      const target = pendingIndex.value;
      pendingIndex.value = null;
      emit('update:modelValue', target);
    }
  }
);

watch(
  () => props.loadingMore,
  (loading, previous) => {
    if (previous && !loading && pendingIndex.value !== null && pendingIndex.value >= props.items.length) {
      pendingIndex.value = null;
    }
  }
);

const prefetchedSlideUrls = new Set<string>();
function prefetchSlide(item: PostMediaItem | undefined) {
  if (!item || item.mediaType !== 'image' || typeof Image === 'undefined') return;
  const url = item.isAnimated ? item.previewUrl : (props.preferPreview ? item.previewUrl : item.thumbnailUrl);
  if (!url || prefetchedSlideUrls.has(url)) return;
  if (prefetchedSlideUrls.size >= 64) {
    prefetchedSlideUrls.clear();
  }
  prefetchedSlideUrls.add(url);
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
}

watch(
  [activeIndex, () => props.items.length, () => props.preferPreview, () => props.loading, hasInteracted],
  ([index]) => {
    if (!props.preferPreview) return;
    if (props.loading !== 'eager' && !hasInteracted.value && index === 0) return;
    prefetchSlide(props.items[index + 1]);
    prefetchSlide(props.items[index - 1]);
  },
  { immediate: true }
);

watch(
  () => getMediaItemsSignature(props.items),
  () => {
    if (pendingIndex.value !== null && pendingIndex.value < props.items.length) {
      const target = pendingIndex.value;
      pendingIndex.value = null;
      emit('update:modelValue', target);
      return;
    }
    if (activeIndex.value >= props.items.length) emit('update:modelValue', 0);
  }
);
</script>
