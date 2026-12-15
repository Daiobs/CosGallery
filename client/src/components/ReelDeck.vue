<template>
  <section
    ref="scrollerElement"
    class="reel-deck"
    :aria-label="t('reels.deck.feedAria')"
    @scroll="handleScroll"
  >
    <div
      v-if="items.length === 0 && loading"
      class="reel-deck__panel reel-deck__panel--skeleton"
    >
      <ReelStage :width="9" :height="16">
        <ReelSkeleton />
      </ReelStage>
    </div>

    <div
      v-for="(item, index) in items"
      :key="item.id"
      :ref="setPanelRef(item.id)"
      class="reel-deck__panel"
      :data-reel-id="item.id"
    >
      <ReelPlayerCard
        v-if="isWithinWindow(index)"
        :item="item"
        :folder="folderLookup.get(item.folderSlug) ?? null"
        :active="item.id === activeReelId"
      >
        <template v-if="item.id === activeReelId" #mobile-action-rail>
          <slot
            name="mobile-action-rail"
            :item="item"
            :folder="folderLookup.get(item.folderSlug) ?? null"
          />
        </template>
      </ReelPlayerCard>
      <div v-else class="reel-deck__placeholder" aria-hidden="true">
        <div class="reel-deck__placeholder-stage" />
      </div>
    </div>

    <div
      v-if="loading && items.length > 0"
      class="reel-deck__panel reel-deck__panel--loading-more"
      role="status"
      aria-live="polite"
      :aria-label="t('reels.deck.loadingMore')"
    >
      <ReelStage :width="lastItem?.width ?? 9" :height="lastItem?.height ?? 16">
        <ReelSkeleton :loading-more="true" />
      </ReelStage>
      <span class="sr-only">{{ t('reels.deck.loadingMore') }}</span>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type ComponentPublicInstance } from 'vue';
import { useI18n } from 'vue-i18n';

import type { ReelItem, FolderSummary } from '../types/api';
import { getActiveReelId, shouldPrefetchReels } from '../utils/reels';
import ReelPlayerCard from './ReelPlayerCard.vue';
import ReelSkeleton from './ReelSkeleton.vue';
import ReelStage from './ReelStage.vue';

const { t } = useI18n();

const props = defineProps<{
  items: ReelItem[];
  folders: FolderSummary[];
  activeReelId: number | null;
  loading?: boolean;
}>();

const emit = defineEmits<{
  activeChange: [id: number];
  prefetch: [activeIndex: number];
}>();

const scrollerElement = ref<HTMLElement | null>(null);
const panelElements = new Map<number, HTMLElement>();
const panelRefCallbacks = new Map<number, (element: Element | ComponentPublicInstance | null) => void>();
const folderLookup = computed(() => new Map(props.folders.map((folder) => [folder.slug, folder])));
const itemIndexById = computed(() => {
  const map = new Map<number, number>();
  for (let i = 0; i < props.items.length; i += 1) {
    map.set(props.items[i]!.id, i);
  }
  return map;
});
const lastItem = computed(() => props.items.at(-1) ?? null);

const REEL_WINDOW_RADIUS = 2;
const activeIndex = computed(() => {
  if (props.items.length === 0 || props.activeReelId === null) {
    return 0;
  }
  return itemIndexById.value.get(props.activeReelId) ?? 0;
});

function isWithinWindow(index: number): boolean {
  return Math.abs(index - activeIndex.value) <= REEL_WINDOW_RADIUS;
}

let resizeObserver: ResizeObserver | null = null;
let scrollFrame = 0;
let navigationLock = false;
let navigationFallbackTimer = 0;
let navigationSettleTimer = 0;
let wheelDeltaAccumulator = 0;

const WHEEL_NAVIGATION_THRESHOLD = 28;
const NAVIGATION_SETTLE_DELAY_MS = 120;
const NAVIGATION_FALLBACK_DELAY_MS = 420;

function setPanelRef(id: number) {
  let callback = panelRefCallbacks.get(id);
  if (!callback) {
    callback = (element: Element | ComponentPublicInstance | null) => {
      if (element instanceof HTMLElement) {
        panelElements.set(id, element);
        return;
      }

      panelElements.delete(id);
      panelRefCallbacks.delete(id);
    };
    panelRefCallbacks.set(id, callback);
  }
  return callback;
}

function updateActiveReel() {
  scrollFrame = 0;

  const scroller = scrollerElement.value;
  if (!scroller || props.items.length === 0) {
    return;
  }

  const activeReelId = getActiveReelId(
    props.items
      .map((item) => {
        const panel = panelElements.get(item.id);
        if (!panel) {
          return null;
        }

        return {
          id: item.id,
          offsetTop: panel.offsetTop,
          offsetHeight: panel.offsetHeight
        };
      })
      .filter((panel): panel is { id: number; offsetTop: number; offsetHeight: number } => panel !== null),
    scroller.scrollTop,
    scroller.clientHeight
  );
  if (activeReelId === null) {
    return;
  }

  if (activeReelId !== props.activeReelId) {
    emit('activeChange', activeReelId);
  }

  const nextActiveIndex = itemIndexById.value.get(activeReelId) ?? -1;
  if (shouldPrefetchReels(nextActiveIndex, props.items.length)) {
    emit('prefetch', nextActiveIndex);
  }
}

function scheduleActiveUpdate() {
  if (scrollFrame !== 0) {
    return;
  }

  scrollFrame = window.requestAnimationFrame(updateActiveReel);
}

function clearNavigationTimers() {
  if (navigationFallbackTimer !== 0) {
    window.clearTimeout(navigationFallbackTimer);
    navigationFallbackTimer = 0;
  }

  if (navigationSettleTimer !== 0) {
    window.clearTimeout(navigationSettleTimer);
    navigationSettleTimer = 0;
  }
}

function unlockNavigation() {
  clearNavigationTimers();
  navigationLock = false;
  wheelDeltaAccumulator = 0;
}

function scheduleNavigationFallbackUnlock() {
  if (navigationFallbackTimer !== 0) {
    window.clearTimeout(navigationFallbackTimer);
  }

  navigationFallbackTimer = window.setTimeout(() => {
    unlockNavigation();
  }, NAVIGATION_FALLBACK_DELAY_MS);
}

function scheduleNavigationSettleUnlock() {
  if (navigationSettleTimer !== 0) {
    window.clearTimeout(navigationSettleTimer);
  }

  navigationSettleTimer = window.setTimeout(() => {
    unlockNavigation();
  }, NAVIGATION_SETTLE_DELAY_MS);
}

function handleScroll() {
  if (navigationLock) {
    scheduleNavigationSettleUnlock();
  }

  scheduleActiveUpdate();
}

function scrollToIndex(index: number, behavior: ScrollBehavior = 'smooth') {
  const nextItem = props.items[index];
  const scroller = scrollerElement.value;
  if (!nextItem || !scroller) {
    return;
  }

  const panel = panelElements.get(nextItem.id);
  if (!panel) {
    return;
  }

  const topInset = parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0;
  const targetTop = Math.max(0, panel.offsetTop - topInset);
  if (typeof scroller.scrollTo === 'function') {
    scroller.scrollTo({
      top: targetTop,
      behavior
    });
  } else {
    scroller.scrollTop = targetTop;
  }
}

function navigateByOffset(offset: number) {
  if (navigationLock) {
    return;
  }

  const currentActiveIndex = props.activeReelId === null ? -1 : (itemIndexById.value.get(props.activeReelId) ?? -1);
  if (currentActiveIndex < 0) {
    return;
  }

  const nextIndex = Math.min(props.items.length - 1, Math.max(0, currentActiveIndex + offset));
  if (nextIndex === currentActiveIndex) {
    wheelDeltaAccumulator = 0;
    // A bounded overlap batch can add no panels. Allow a deliberate Next
    // interaction at the tail to resume fetching from its advanced cursor.
    if (offset > 0) {
      emit('prefetch', currentActiveIndex);
    }
    return;
  }

  navigationLock = true;
  wheelDeltaAccumulator = 0;
  scheduleNavigationFallbackUnlock();
  scrollToIndex(nextIndex);
}

function scrollToReel(id: number) {
  const index = props.items.findIndex((item) => item.id === id);
  if (index >= 0) {
    scrollToIndex(index, 'instant');
    scheduleActiveUpdate();
  }
}

function goToPrevious() {
  navigateByOffset(-1);
}

function goToNext() {
  navigateByOffset(1);
}

function navigateByWheel(deltaY: number) {
  if (!Number.isFinite(deltaY) || deltaY === 0 || navigationLock) {
    return;
  }

  wheelDeltaAccumulator += deltaY;
  if (Math.abs(wheelDeltaAccumulator) < WHEEL_NAVIGATION_THRESHOLD) {
    return;
  }

  navigateByOffset(wheelDeltaAccumulator > 0 ? 1 : -1);
}

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && Boolean(target.closest('input, textarea, select, button, a, [contenteditable="true"]'));
}

function handleKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isEditableTarget(event.target)) {
    return;
  }

  const activeIndex = props.items.findIndex((item) => item.id === props.activeReelId);
  if (activeIndex < 0) {
    return;
  }

  if (event.key === 'ArrowDown' || event.key === 'PageDown') {
    event.preventDefault();
    navigateByOffset(1);
    return;
  }

  if (event.key === 'ArrowUp' || event.key === 'PageUp') {
    event.preventDefault();
    navigateByOffset(-1);
  }
}

watch(
  () => props.items.map((item) => item.id),
  async () => {
    await nextTick();
    if (props.items.length === 0 && scrollerElement.value) {
      scrollerElement.value.scrollTop = 0;
    }
    scheduleActiveUpdate();

    if (resizeObserver) {
      resizeObserver.disconnect();
      const scroller = scrollerElement.value;
      if (scroller) {
        resizeObserver.observe(scroller);
      }

      for (const panel of panelElements.values()) {
        resizeObserver.observe(panel);
      }
    }
  },
  {
    immediate: true
  }
);

watch(
  () => props.activeReelId,
  () => {
    scheduleActiveUpdate();
  }
);

onMounted(async () => {
  await nextTick();
  resizeObserver = new ResizeObserver(() => {
    scheduleActiveUpdate();
  });

  const scroller = scrollerElement.value;
  if (scroller) {
    resizeObserver.observe(scroller);
  }

  for (const panel of panelElements.values()) {
    resizeObserver.observe(panel);
  }

  window.addEventListener('keydown', handleKeydown);
  if (props.activeReelId !== null) {
    scrollToReel(props.activeReelId);
  } else {
    scheduleActiveUpdate();
  }
});

onBeforeUnmount(() => {
  if (scrollFrame !== 0) {
    window.cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
  }

  unlockNavigation();
  resizeObserver?.disconnect();
  resizeObserver = null;
  window.removeEventListener('keydown', handleKeydown);
});

defineExpose({
  goToPrevious,
  goToNext,
  navigateByWheel,
  scrollToReel
});
</script>

<style scoped>
.reel-deck {
  height: 100%;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  scroll-snap-type: y mandatory;
  scroll-behavior: smooth;
  scrollbar-width: none;
}

.reel-deck::-webkit-scrollbar {
  display: none;
}

.reel-deck__panel {
  display: grid;
  place-items: center;
  min-height: 100%;
  scroll-snap-align: start;
  scroll-snap-stop: always;
}

.reel-deck__placeholder {
  display: grid;
  place-items: center;
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  padding: 0.375rem 0;
}

.reel-deck__placeholder-stage {
  width: min(100%, var(--reels-desktop-stage-width, 24.4rem));
  max-width: calc(100% - var(--reels-stage-inner-inline-gap, 1.25rem));
  max-height: 100%;
  aspect-ratio: var(--reels-desktop-stage-aspect, 9 / 16);
  border-radius: 0.6rem;
  background: #000;
}

@media (max-width: 767.98px) {
  .reel-deck__placeholder {
    padding: 0;
  }

  .reel-deck__placeholder-stage {
    width: 100%;
    height: 100%;
    max-width: none;
    max-height: none;
    aspect-ratio: auto;
    border-radius: 0;
  }
}
</style>
