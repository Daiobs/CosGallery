<template>
  <div ref="outerRef" class="work-reader" data-test="work-reader-stream">
    <div
      v-if="resumeBanner"
      class="work-reader__resume-banner"
      role="status"
      data-test="reader-resume-banner"
    >
      <span class="work-reader__resume-text">
        {{ t('workGallery.readerResumeNotice', { position: resumeBanner.position, total: items.length }) }}
      </span>
      <div class="work-reader__resume-actions">
        <button
          type="button"
          class="work-reader__resume-btn work-reader__resume-btn--primary"
          data-test="reader-resume-continue"
          @click="continueFromSaved"
        >
          {{ t('workGallery.readerResumeContinue') }}
        </button>
        <button
          type="button"
          class="work-reader__resume-btn"
          data-test="reader-resume-restart"
          @click="restartFromTop"
        >
          {{ t('workGallery.readerResumeRestart') }}
        </button>
      </div>
    </div>

    <p
      v-if="hadOriginalFallback"
      class="work-reader__fallback-notice"
      role="status"
      data-test="reader-original-fallback-notice"
    >
      {{ t('workGallery.readerOriginalFallbackNotice') }}
    </p>

    <div
      ref="streamRef"
      class="work-reader__column"
      :class="`work-reader__column--${readerWidth}`"
      :style="virtualListStyle"
      role="list"
      :aria-label="t('workGallery.readerList')"
    >
      <WorkReaderItem
        v-for="entry in visibleEntries"
        :key="entry.item.imageId"
        role="listitem"
        :item="entry.item"
        :ordinal="entry.index + 1"
        :total="items.length"
        :post-id="postId"
        :background-path="backgroundPath"
        :creator-id="creatorId"
        :slot-height="entry.height"
        :slot-width="entry.width"
        :original-quality="effectiveOriginalQuality"
        :volume-online="volumeOnline"
        :video-active="activeVideoImageId === entry.item.imageId"
        @activate-video="activateVideo"
        @original-fallback="handleOriginalFallback"
        @open-lightbox="handleOpenLightbox(entry.item, entry.index)"
      />
    </div>

    <div
      ref="dockRef"
      class="work-reader__dock"
      :class="{ 'work-reader__dock--expanded': dockExpanded }"
      data-test="reader-floating-dock"
      @pointerenter="onDockPointerEnter"
      @pointerleave="onDockPointerLeave"
      @focusout="onDockFocusOut"
    >
      <div
        v-if="dockExpanded"
        class="work-reader__dock-panel"
        role="toolbar"
        :aria-label="t('workGallery.readerControlsLabel')"
        data-test="reader-dock-panel"
      >
        <form v-if="items.length > 1" class="work-reader__jump" data-test="reader-jump-form" @submit.prevent="jumpTo(jumpIndex)">
          <input
            ref="jumpInput"
            v-model.trim="jumpNumber"
            class="work-reader__jump-input"
            type="text"
            inputmode="numeric"
            enterkeyhint="go"
            autocomplete="off"
            data-test="reader-jump-input"
            :placeholder="`1–${items.length}`"
            :aria-label="t('workGallery.readerJumpInput', { total: items.length })"
            :aria-invalid="Boolean(jumpNumber && jumpIndex === null)"
            @focus="dockPinned = true"
          />
          <button type="submit" class="work-reader__tool-btn" data-test="reader-jump-submit" :disabled="jumpIndex === null">
            {{ t('workGallery.readerJump') }}
          </button>
          <button
            v-if="nextVideoIndex !== undefined"
            type="button"
            class="work-reader__tool-btn"
            data-test="reader-jump-video"
            @click="jumpTo(nextVideoIndex)"
          >
            {{ t(nextVideoIndex === videoIndexes[0] ? 'workGallery.readerFirstVideo' : 'workGallery.readerNextVideo', { position: nextVideoIndex + 1 }) }}
          </button>
          <span v-if="jumpNumber && jumpIndex === null" class="work-reader__jump-error" role="alert">
            {{ t('workGallery.readerJumpInvalid', { total: items.length }) }}
          </span>
        </form>
        <div class="work-reader__width-group" role="group" :aria-label="t('workGallery.readerWidthLabel')">
          <button
            v-for="option in READER_WIDTH_OPTIONS"
            :key="option.value"
            type="button"
            class="work-reader__tool-btn"
            :class="{ 'work-reader__tool-btn--active': readerWidth === option.value }"
            :aria-pressed="readerWidth === option.value"
            :data-test="`reader-dock-width-${option.value}`"
            @click="selectWidth(option.value)"
          >
            {{ t(option.labelKey) }}
          </button>
        </div>

        <button
          v-if="effectiveCanToggleOriginal"
          type="button"
          class="work-reader__tool-btn"
          :class="{ 'work-reader__tool-btn--active': effectiveOriginalQuality }"
          :aria-pressed="effectiveOriginalQuality"
          :title="t('workGallery.readerOriginalTitle')"
          data-test="reader-dock-original-toggle"
          @click="toggleOriginalQuality"
        >
          {{ t('workGallery.readerOriginal') }}
        </button>
      </div>

      <div class="work-reader__dock-pill">
        <button
          ref="dockTrigger"
          type="button"
          class="work-reader__dock-trigger"
          data-test="reader-dock-toggle"
          :aria-expanded="dockExpanded"
          :aria-label="`${dockLabel} · ${currentIndex + 1} / ${items.length}`"
          :title="dockLabel"
          @click="toggleDockPinned"
        >
          <span class="work-reader__counter" data-test="reader-progress-counter">
            {{ currentIndex + 1 }} / {{ items.length }}
          </span>
          <span v-if="items.length > 1">{{ t('workGallery.readerLocate') }}</span>
          <span
            class="work-reader__dock-chevron"
            :class="{ 'work-reader__dock-chevron--open': dockExpanded }"
            aria-hidden="true"
          >
            ▾
          </span>
        </button>

        <button
          v-if="jumpOrigin"
          type="button"
          class="work-reader__dock-top-btn"
          data-test="reader-jump-back"
          :aria-label="t('workGallery.readerReturnPosition', { position: jumpOrigin.anchor.index + 1 })"
          :title="t('workGallery.readerReturnPosition', { position: jumpOrigin.anchor.index + 1 })"
          @click="returnFromJump"
        >
          {{ t('workGallery.readerJumpBack') }}
        </button>
        <button
          type="button"
          class="work-reader__dock-top-btn"
          data-test="reader-scroll-top"
          :aria-label="t('workGallery.readerBackToTop')"
          :title="t('workGallery.readerBackToTop')"
          @click="scrollToTop"
        >
          <span aria-hidden="true">↑</span>
          <span>{{ t('workGallery.readerBackToTop') }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { getActivePinia } from 'pinia';
import { useI18n } from 'vue-i18n';

import {
  useWorkViewModePreference,
  type WorkReaderWidth
} from '../composables/useWorkViewModePreference';
import { useAuthStore } from '../stores/auth';
import type { PostMediaItem } from '../types/api';
import {
  buildReaderLayout,
  captureReaderScrollAnchor,
  findReaderWindow,
  findTopVisibleItemIndex,
  READER_ITEM_GAP_PX,
  READER_WIDTH_OPTIONS,
  resolveAnchoredScrollTop,
  resolveReaderColumnWidth,
  type ReaderScrollAnchor
} from '../utils/work-reader-layout';
import {
  getWorkReadingProgress,
  removeWorkReadingProgress,
  resolveReadingProgressRole,
  resolveResumeTargetIndex,
  saveWorkReadingProgress,
  type ReadingProgressRole
} from '../utils/work-reading-progress';
import WorkReaderItem from './WorkReaderItem.vue';

const PROGRESS_SAVE_DEBOUNCE_MS = 400;
const PROGRAMMATIC_SCROLL_GUARD_MS = 250;
const RESIZE_ANCHOR_SETTLE_MS = 260;
const PRELOAD_DEBOUNCE_MS = 120;
const DOCK_HOVER_LEAVE_DELAY_MS = 150;
const PRELOAD_COUNT_PREVIEW = 2;
const PRELOAD_COUNT_ORIGINAL = 1;
const MAX_PRELOADED_URLS = 64;
const READER_KEYBOARD_SCROLL_KEYS = new Set([
  ' ',
  'Spacebar',
  'PageDown',
  'PageUp',
  'ArrowDown',
  'ArrowUp',
  'Home',
  'End'
]);

const props = withDefaults(defineProps<{
  postId: number;
  items: readonly PostMediaItem[];
  backgroundPath: string;
  creatorId?: number | null;
  volumeOnline: boolean;
  originalQuality?: boolean;
  canToggleOriginal?: boolean;
  modalOpen: boolean;
  readingRole: ReadingProgressRole;
}>(), {
  originalQuality: false,
  canToggleOriginal: undefined
});

const emit = defineEmits<{
  'toggle-original': [];
}>();

const { t } = useI18n();
const { readerWidth, setReaderWidth } = useWorkViewModePreference();

const outerRef = ref<HTMLElement | null>(null);
const streamRef = ref<HTMLElement | null>(null);
const dockRef = ref<HTMLElement | null>(null);
const dockTrigger = ref<HTMLButtonElement | null>(null);
const jumpInput = ref<HTMLInputElement | null>(null);
const jumpNumber = ref('');
const jumpOrigin = ref<{ anchor: ReaderScrollAnchor; correction: number; pinned: boolean } | null>(null);
const pinnedIndex = ref<number | null>(null);
const containerWidth = ref(0);
const containerTop = ref(0);
const windowWidth = ref(typeof window === 'undefined' ? 1024 : window.innerWidth);
const viewportHeight = ref(typeof window === 'undefined' ? 800 : window.innerHeight);
const scrollY = ref(typeof window === 'undefined' ? 0 : window.scrollY);

const hadOriginalFallback = ref(false);
const activeVideoImageId = ref<number | null>(null);
const resumeBanner = ref<{ position: number; targetIndex: number } | null>(null);
const dockPinned = ref(false);
const dockHovered = ref(false);

const preloadedUrls = new Set<string>();
let unmounted = false;
let scrollFrame = 0;
let inputSincePin = false;
let progressSaveTimer: ReturnType<typeof setTimeout> | null = null;
let resizeAnchorTimer: ReturnType<typeof setTimeout> | null = null;
let preloadTimer: ReturnType<typeof setTimeout> | null = null;
let dockHoverLeaveTimer: ReturnType<typeof setTimeout> | null = null;
let programmaticScrollUntil = 0;
let pendingJumpTargetIndex: number | null = null;
let pendingJumpTop: number | null = null;
let pendingJumpExpiresAt = 0;
let activeResizeAnchor: ReaderScrollAnchor | null = null;
let resizeRestoreGeneration = 0;
let preModalAnchor: ReaderScrollAnchor | null = null;
let preModalMetrics: {
  containerWidth: number;
  windowWidth: number;
  viewportHeight: number;
  containerTop: number;
} | null = null;
let isRestoringAnchor = false;
let hasPendingProgressSave = false;
let lastStableProgress: {
  role: ReadingProgressRole;
  postId: number;
  imageId: number;
  position: number;
} | null = null;

function clearPendingJump() {
  pendingJumpTargetIndex = null;
  pendingJumpTop = null;
  pendingJumpExpiresAt = 0;
}

function hasActivePendingJump(): boolean {
  if (pendingJumpTop === null) return false;
  if (Date.now() < pendingJumpExpiresAt) return true;
  clearPendingJump();
  return false;
}

function clearResizeAnchor() {
  resizeRestoreGeneration += 1;
  if (resizeAnchorTimer !== null) {
    clearTimeout(resizeAnchorTimer);
    resizeAnchorTimer = null;
  }
  activeResizeAnchor = null;
}

function handleUserInteractionStart() {
  inputSincePin = pinnedIndex.value !== null;
  clearPendingJump();
  clearResizeAnchor();
  programmaticScrollUntil = 0;
}

// A failed status read can leave the shell's provisional admin defaults in place.
// Keep reading available, but never use a bookmark until its owner is confirmed.
const auth = getActivePinia() ? useAuthStore() : null;
const progressRole = computed(() => {
  if (!auth) return props.readingRole;
  if (!auth.ready || !auth.statusConfirmed || !auth.accessGranted) return null;
  return props.readingRole === resolveReadingProgressRole(auth) ? props.readingRole : null;
});

function discardPendingProgressSave() {
  clearProgressTimer();
  hasPendingProgressSave = false;
  lastStableProgress = null;
}

function recordPendingProgress(index: number, itemOverride?: PostMediaItem): boolean {
  const role = progressRole.value;
  if (!role || props.items.length <= 1) return false;
  if (resumeBanner.value !== null && index === 0) return false;
  const item = itemOverride ?? props.items[index];
  if (!item) return false;
  lastStableProgress = {
    role,
    postId: props.postId,
    imageId: item.imageId,
    position: index + 1
  };
  hasPendingProgressSave = true;
  return true;
}

function flushPendingProgressSave() {
  clearProgressTimer();
  if (!hasPendingProgressSave || !lastStableProgress) return;
  const pending = lastStableProgress;
  hasPendingProgressSave = false;
  // Never resurrect authenticated progress after explicit sign-out or role transition.
  if (pending.role !== progressRole.value) {
    lastStableProgress = null;
    return;
  }
  saveWorkReadingProgress(pending.role, pending.postId, {
    imageId: pending.imageId,
    position: pending.position
  });
}

function syncPendingScrollFrameForFlush() {
  if (
    !isModalScrollLocked() &&
    !isRestoringAnchor &&
    activeResizeAnchor === null &&
    !hasActivePendingJump() &&
    scrollFrame !== 0 &&
    typeof window !== 'undefined' &&
    (pinnedIndex.value === null || Math.abs(window.scrollY - scrollY.value) > 1)
  ) {
    const latestIdx = findTopVisibleItemIndex(layout.value, window.scrollY - containerTop.value);
    recordPendingProgress(latestIdx);
  }
}

function onPageHide() {
  syncPendingScrollFrameForFlush();
  flushPendingProgressSave();
}

function onVisibilityChange() {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    syncPendingScrollFrameForFlush();
    flushPendingProgressSave();
  }
}

function clearDockHoverTimer() {
  if (dockHoverLeaveTimer !== null) {
    clearTimeout(dockHoverLeaveTimer);
    dockHoverLeaveTimer = null;
  }
}

function closeDock() {
  clearDockHoverTimer();
  dockPinned.value = false;
  dockHovered.value = false;
  jumpNumber.value = '';
}

function toggleDockPinned(event: MouseEvent) {
  clearDockHoverTimer();
  if (dockPinned.value) return closeDock();
  dockPinned.value = true;
  // Avoid opening the software keyboard when tapping the video/width controls.
  if (event.detail === 0) void nextTick(() => jumpInput.value?.focus({ preventScroll: true }));
}

function onDockFocusOut(event: FocusEvent) {
  if (event.relatedTarget instanceof Node && !dockRef.value?.contains(event.relatedTarget)) closeDock();
}

function onDockPointerEnter(event: PointerEvent) {
  if (event.pointerType === 'touch' || isModalScrollLocked()) return;
  clearDockHoverTimer();
  dockHovered.value = true;
}

function onDockPointerLeave(event: PointerEvent) {
  if (event.pointerType === 'touch') return;
  clearDockHoverTimer();
  dockHoverLeaveTimer = setTimeout(() => {
    dockHoverLeaveTimer = null;
    dockHovered.value = false;
  }, DOCK_HOVER_LEAVE_DELAY_MS);
}

function onOutsideDockPointerDown(event: Event) {
  if (!dockPinned.value && !dockHovered.value) return;
  const target = event.target instanceof Node ? event.target : null;
  if (target && dockRef.value?.contains(target)) return;
  closeDock();
}

function isModalScrollLocked(): boolean {
  return (
    props.modalOpen ||
    (typeof document !== 'undefined' && document.body?.style?.position === 'fixed')
  );
}

const effectiveCanToggleOriginal = computed(() => {
  if (props.canToggleOriginal !== undefined) {
    return props.canToggleOriginal;
  }
  return (
    props.volumeOnline &&
    props.items.some(
      (item) =>
        item.mediaType === 'image' &&
        typeof item.originalUrl === 'string' &&
        item.originalUrl.trim().length > 0
    )
  );
});

const effectiveOriginalQuality = computed(
  () => Boolean(props.originalQuality) && effectiveCanToggleOriginal.value
);

const dockExpanded = computed(() => !props.modalOpen && (dockPinned.value || dockHovered.value));
const dockLabel = computed(() => t(props.items.length > 1 ? 'workGallery.readerQuickControls' : 'workGallery.readerControlsLabel'));

const effectiveColumnWidth = computed(() =>
  resolveReaderColumnWidth(containerWidth.value || windowWidth.value || 1120, readerWidth.value)
);

const layout = computed(() =>
  buildReaderLayout(
    props.items,
    effectiveColumnWidth.value,
    viewportHeight.value,
    READER_ITEM_GAP_PX,
    readerWidth.value
  )
);

const relTop = computed(() => scrollY.value - containerTop.value);

const virtualWindow = computed(() =>
  findReaderWindow(layout.value, relTop.value, viewportHeight.value)
);

// Short items at the end can share the same physical scroll position. Keep the
// chosen ordinal until the reader actually moves, without offsetting the virtual window.
const currentIndex = computed(() => pinnedIndex.value ?? findTopVisibleItemIndex(layout.value, relTop.value));
const jumpIndex = computed(() => {
  const ordinal = Number(jumpNumber.value);
  return /^\d+$/.test(jumpNumber.value) && ordinal >= 1 && ordinal <= props.items.length ? ordinal - 1 : null;
});
const videoIndexes = computed(() => {
  const positions: number[] = [];
  props.items.forEach((item, index) => {
    if (item.mediaType === 'video') positions.push(index);
  });
  return positions;
});
const nextVideoIndex = computed(() =>
  videoIndexes.value.find(index => index > currentIndex.value) ?? videoIndexes.value[0]
);

const visibleEntries = computed(() => {
  const { startIndex, endIndex } = virtualWindow.value;
  const entries: Array<{ item: PostMediaItem; index: number; height: number; width: number }> = [];
  for (let i = startIndex; i < endIndex; i += 1) {
    const item = props.items[i];
    if (!item) continue;
    entries.push({
      item,
      index: i,
      height: layout.value.heights[i] ?? 240,
      width: layout.value.widths[i] ?? effectiveColumnWidth.value
    });
  }
  return entries;
});

const virtualListStyle = computed(() => ({
  paddingTop: `${virtualWindow.value.paddingTop}px`,
  paddingBottom: `${virtualWindow.value.paddingBottom}px`
}));

function clearProgressTimer() {
  if (progressSaveTimer !== null) {
    clearTimeout(progressSaveTimer);
    progressSaveTimer = null;
  }
}

function clearPreloadTimer() {
  if (preloadTimer !== null) {
    clearTimeout(preloadTimer);
    preloadTimer = null;
  }
}

function readScrollPosition() {
  if (pinnedIndex.value !== null) {
    if (Math.abs(window.scrollY - scrollY.value) <= 1) return;
    pinnedIndex.value = null;
  }
  scrollY.value = window.scrollY;
}

function jumpClampedAtEnd(top: number) {
  return window.scrollY < top &&
    window.scrollY + viewportHeight.value >= containerTop.value + layout.value.totalHeight - 1;
}

function measureContainer() {
  // Freeze background scroll/position measurements while App.vue holds position:fixed modal lock.
  if (isModalScrollLocked()) return;
  const outer = outerRef.value;
  const stream = streamRef.value;
  if (outer) {
    containerWidth.value = outer.clientWidth;
  }
  if (typeof window !== 'undefined') {
    windowWidth.value = window.innerWidth;
    viewportHeight.value = window.innerHeight;
    readScrollPosition();
    if (stream && (outer?.clientWidth ?? 0) > 0) {
      containerTop.value = stream.getBoundingClientRect().top + window.scrollY;
    }
  }
}

function captureAnchorBeforeLayoutChange(): ReaderScrollAnchor | null {
  if (activeResizeAnchor !== null) {
    return activeResizeAnchor;
  }
  const target = pinnedIndex.value ?? (Date.now() < pendingJumpExpiresAt ? pendingJumpTargetIndex : null);
  if (target !== null) {
    const jumpedItem = props.items[target];
    if (jumpedItem) {
      return {
        imageId: jumpedItem.imageId,
        index: target,
        intraItemRatio: 0,
        atTop: target === 0 && scrollY.value <= containerTop.value
      };
    }
  }
  const effectiveScrollY =
    hasActivePendingJump() || isModalScrollLocked() || typeof window === 'undefined'
      ? scrollY.value
      : window.scrollY;
  return captureReaderScrollAnchor(props.items, layout.value, effectiveScrollY - containerTop.value);
}

function scheduleResizeAnchorSettle() {
  if (resizeAnchorTimer !== null) {
    clearTimeout(resizeAnchorTimer);
  }
  resizeAnchorTimer = setTimeout(() => {
    resizeAnchorTimer = null;
    activeResizeAnchor = null;
    if (hasPendingProgressSave && !isModalScrollLocked()) {
      scheduleProgressSave({ bypassProgrammaticGuard: true });
    }
  }, RESIZE_ANCHOR_SETTLE_MS);
}

function applyScrollForAnchor(restoredTop: number) {
  inputSincePin = false;
  isRestoringAnchor = true;
  try {
    pendingJumpTargetIndex = null;
    pendingJumpTop = restoredTop;
    pendingJumpExpiresAt = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
    programmaticScrollUntil = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
    try {
      window.scrollTo({ top: restoredTop, behavior: 'auto' });
    } catch {
      // Ignore unimplemented window.scrollTo in non-browser environments.
    }
    scrollY.value = pinnedIndex.value !== null && jumpClampedAtEnd(restoredTop) ? window.scrollY : restoredTop;
  } finally {
    isRestoringAnchor = false;
  }
}

function restoreAnchorAfterLayoutChange(anchor: ReaderScrollAnchor | null) {
  if (typeof window === 'undefined' || !anchor || anchor.atTop || isModalScrollLocked()) return;
  clearProgressTimer();
  const restoreSeq = ++resizeRestoreGeneration;
  const restoredTop = resolveAnchoredScrollTop(props.items, layout.value, containerTop.value, anchor);
  if (restoredTop === null) return;
  // Update scrollY immediately so Vue renders the target virtual window during this nextTick,
  // and issue an immediate scrollTo for shrink transitions.
  applyScrollForAnchor(restoredTop);

  // Re-align after DOM flush:
  // 1) expanding layouts (e.g. fit -> wide/full, taller viewport, rotation) may have had their
  //    pre-flush window.scrollTo clamped to the old document height;
  // 2) header wrapping can shift containerTop after width changes.
  void nextTick(() => {
    if (
      unmounted ||
      restoreSeq !== resizeRestoreGeneration ||
      isModalScrollLocked() ||
      activeResizeAnchor !== anchor
    ) {
      return;
    }
    const outer = outerRef.value;
    const stream = streamRef.value;
    if (stream && (outer?.clientWidth ?? 0) > 0) {
      const nextContainerTop = stream.getBoundingClientRect().top + window.scrollY;
      if (Math.abs(nextContainerTop - containerTop.value) > 1) {
        containerTop.value = nextContainerTop;
      }
    }
    const alignedTop = resolveAnchoredScrollTop(props.items, layout.value, containerTop.value, anchor);
    if (alignedTop !== null && (Math.abs(window.scrollY - alignedTop) > 1 || Math.abs(scrollY.value - alignedTop) > 1)) {
      applyScrollForAnchor(alignedTop);
    }
  });
}

function handleLayoutResize() {
  if (isModalScrollLocked()) return;
  const outer = outerRef.value;
  const stream = streamRef.value;
  const nextContainerWidth = outer ? outer.clientWidth : containerWidth.value;
  const nextWindowWidth = typeof window === 'undefined' ? windowWidth.value : window.innerWidth;
  const nextViewportHeight = typeof window === 'undefined' ? viewportHeight.value : window.innerHeight;
  const dimensionsChanged =
    nextContainerWidth !== containerWidth.value ||
    nextWindowWidth !== windowWidth.value ||
    nextViewportHeight !== viewportHeight.value;

  if (!dimensionsChanged) {
    if (typeof window !== 'undefined' && stream && nextContainerWidth > 0) {
      const nextContainerTop = stream.getBoundingClientRect().top + window.scrollY;
      const containerMoved = Math.abs(nextContainerTop - containerTop.value) > 1;
      containerTop.value = nextContainerTop;
      if (containerMoved && activeResizeAnchor && !activeResizeAnchor.atTop) {
        scheduleResizeAnchorSettle();
        restoreAnchorAfterLayoutChange(activeResizeAnchor);
      }
    }
    return;
  }

  // The browser may scroll before it delivers either the scroll event or our frame.
  // A resize alone can also move the page, especially when clamped at the document bottom.
  if (inputSincePin && pinnedIndex.value !== null && activeResizeAnchor === null && !hasActivePendingJump()) {
    const root = document.scrollingElement ?? document.documentElement;
    if (window.scrollY + root.clientHeight < root.scrollHeight - 1) {
      const previous = pinnedIndex.value;
      readScrollPosition();
      if (currentIndex.value !== previous) recordPendingProgress(currentIndex.value);
    }
  }

  const anchor = captureAnchorBeforeLayoutChange();
  activeResizeAnchor = anchor;
  scheduleResizeAnchorSettle();

  if (outer) {
    containerWidth.value = nextContainerWidth;
  }
  if (typeof window !== 'undefined') {
    windowWidth.value = nextWindowWidth;
    viewportHeight.value = nextViewportHeight;
    if (stream && nextContainerWidth > 0) {
      containerTop.value = stream.getBoundingClientRect().top + window.scrollY;
    }
  }

  if (anchor && !anchor.atTop) {
    restoreAnchorAfterLayoutChange(anchor);
  }
}

function cancelScrollMeasure() {
  if (scrollFrame === 0) return;
  window.cancelAnimationFrame(scrollFrame);
  scrollFrame = 0;
}

function scheduleScrollMeasure() {
  if (isModalScrollLocked() || isRestoringAnchor || scrollFrame !== 0) return;
  scrollFrame = window.requestAnimationFrame(() => {
    scrollFrame = 0;
    if (isModalScrollLocked() || isRestoringAnchor) return;
    if (hasActivePendingJump()) {
      if (pendingJumpTop !== null && (
        Math.abs(window.scrollY - pendingJumpTop) <= 8 ||
        (pinnedIndex.value !== null && jumpClampedAtEnd(pendingJumpTop))
      )) {
        clearPendingJump();
        scrollY.value = window.scrollY;
      }
      // Ignore stale pre-landing async scroll frames so J/K rapid presses and resize anchoring never bounce back.
      return;
    }
    readScrollPosition();
  });
}

function scheduleProgressSave(options?: { bypassProgrammaticGuard?: boolean }) {
  clearProgressTimer();
  if (
    isModalScrollLocked() ||
    isRestoringAnchor ||
    activeResizeAnchor !== null ||
    props.items.length <= 1
  ) {
    return;
  }
  if (!options?.bypassProgrammaticGuard && Date.now() < programmaticScrollUntil) return;
  // Do not overwrite an existing saved bookmark at scroll top before the user interacts.
  if (resumeBanner.value !== null && currentIndex.value === 0) return;

  if (!recordPendingProgress(currentIndex.value)) return;

  progressSaveTimer = setTimeout(() => {
    progressSaveTimer = null;
    if (isModalScrollLocked() || isRestoringAnchor || activeResizeAnchor !== null) return;
    if (resumeBanner.value !== null && currentIndex.value === 0) {
      discardPendingProgressSave();
      return;
    }
    recordPendingProgress(currentIndex.value);
    flushPendingProgressSave();
  }, PROGRESS_SAVE_DEBOUNCE_MS);
}

function runNextImagePreload() {
  if (isModalScrollLocked() || typeof Image === 'undefined') return;
  const isOrig = effectiveOriginalQuality.value;
  if (isOrig && (!props.volumeOnline || hadOriginalFallback.value)) {
    return;
  }
  const budget = isOrig ? PRELOAD_COUNT_ORIGINAL : PRELOAD_COUNT_PREVIEW;
  let queued = 0;

  for (let i = currentIndex.value + 1; i < props.items.length && queued < budget; i += 1) {
    const candidate = props.items[i]!;
    // Strictly skip videos to uphold PR #57 zero-passive-video gate.
    if (candidate.mediaType !== 'image') continue;
    const url = isOrig
      ? candidate.originalUrl
      : candidate.previewUrl || candidate.thumbnailUrl;
    if (!url) continue;
    queued += 1;
    if (preloadedUrls.has(url)) continue;
    if (preloadedUrls.size >= MAX_PRELOADED_URLS) {
      const oldest = preloadedUrls.values().next().value;
      if (oldest !== undefined) preloadedUrls.delete(oldest);
    }
    preloadedUrls.add(url);
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
  }
}

function schedulePreload() {
  clearPreloadTimer();
  if (isModalScrollLocked()) return;
  preloadTimer = setTimeout(() => {
    preloadTimer = null;
    runNextImagePreload();
  }, PRELOAD_DEBOUNCE_MS);
}

function hydrateResumeBanner() {
  resumeBanner.value = null;
  const role = progressRole.value;
  if (!role || props.items.length <= 1) return;
  const saved = getWorkReadingProgress(role, props.postId);
  if (!saved || saved.position <= 1) return;
  const targetIndex = resolveResumeTargetIndex(props.items, saved);
  if (targetIndex > 0) {
    resumeBanner.value = {
      position: targetIndex + 1,
      targetIndex
    };
  }
}

function scrollToItemIndex(
  index: number,
  behavior: ScrollBehavior = 'auto',
  suppressProgressSave = false
) {
  if (typeof window === 'undefined' || props.items.length === 0) return;
  const clamped = Math.max(0, Math.min(props.items.length - 1, index));
  const targetOffset = layout.value.offsets[clamped] ?? 0;
  const top = Math.max(0, Math.round(containerTop.value + targetOffset));
  pendingJumpTargetIndex = clamped;
  pendingJumpTop = top;
  pendingJumpExpiresAt = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
  if (suppressProgressSave) {
    programmaticScrollUntil = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
  } else {
    programmaticScrollUntil = 0;
  }
  try {
    window.scrollTo({ top, behavior });
  } catch {
    // Ignore unimplemented window.scrollTo in non-browser environments.
  }
  // A resumed item can share the bottom scroll position with earlier items.
  const atEnd = jumpClampedAtEnd(top);
  inputSincePin = false;
  pinnedIndex.value = atEnd || jumpOrigin.value !== null ? clamped : null;
  scrollY.value = atEnd ? window.scrollY : top;
}

function finishJump() {
  clearResizeAnchor();
  flushPendingProgressSave();
  activeVideoImageId.value = null;
  closeDock();
  dockTrigger.value?.focus({ preventScroll: true });
}

function jumpAnchorTop(anchor: ReaderScrollAnchor) {
  return resolveAnchoredScrollTop(props.items, layout.value, containerTop.value, anchor) ?? 0;
}

function jumpTo(index: number | undefined | null) {
  if (index == null || !props.items[index] || isModalScrollLocked()) return;
  // A sequence of jumps has one way back. Never replace a saved bookmark merely
  // because the user wanted to inspect a video or look up an ordinal.
  if (!jumpOrigin.value) {
    if (pinnedIndex.value !== null && !hasActivePendingJump()) readScrollPosition();
    const anchor = captureAnchorBeforeLayoutChange();
    if (!anchor) return;
    // Preserve exact header/lookahead gaps, but let the new viewport clamp a pinned item afresh.
    const pinned = pinnedIndex.value !== null;
    const top = hasActivePendingJump() ? scrollY.value : window.scrollY;
    syncPendingScrollFrameForFlush();
    jumpOrigin.value = { anchor, correction: pinned ? 0 : top - jumpAnchorTop(anchor), pinned };
  }
  finishJump();
  scrollToItemIndex(index, 'auto', true);
}

function returnFromJump() {
  if (!jumpOrigin.value || isModalScrollLocked()) return;
  const { anchor, correction, pinned } = jumpOrigin.value;
  jumpOrigin.value = null;
  pinnedIndex.value = pinned ? anchor.index : null;
  finishJump();
  applyScrollForAnchor(Math.max(0, jumpAnchorTop(anchor) + correction));
}

async function continueFromSaved() {
  const role = progressRole.value;
  if (!role) return;
  jumpOrigin.value = null;
  const banner = resumeBanner.value;
  resumeBanner.value = null;
  clearResizeAnchor();
  discardPendingProgressSave();
  if (!banner) return;
  const expectedPostId = props.postId;
  // Wait for the resume banner to unmount before re-measuring containerTop so the jump lands cleanly.
  await nextTick();
  if (unmounted || props.postId !== expectedPostId || role !== progressRole.value || isModalScrollLocked()) return;
  measureContainer();
  scrollToItemIndex(banner.targetIndex, 'auto', true);
  const targetItem = props.items[banner.targetIndex];
  if (targetItem && role === progressRole.value) {
    saveWorkReadingProgress(role, props.postId, {
      imageId: targetItem.imageId,
      position: banner.targetIndex + 1
    });
  }
}

async function restartFromTop() {
  const role = progressRole.value;
  if (!role) return;
  jumpOrigin.value = null;
  clearResizeAnchor();
  discardPendingProgressSave();
  removeWorkReadingProgress(role, props.postId);
  resumeBanner.value = null;
  const expectedPostId = props.postId;
  await nextTick();
  if (unmounted || props.postId !== expectedPostId || role !== progressRole.value || isModalScrollLocked()) return;
  measureContainer();
  scrollToItemIndex(0, 'auto', true);
}

function scrollToTop() {
  jumpOrigin.value = null;
  clearResizeAnchor();
  scrollToItemIndex(0, 'auto');
}

function selectWidth(preset: WorkReaderWidth) {
  if (preset === readerWidth.value) return;
  const anchor = captureAnchorBeforeLayoutChange();
  activeResizeAnchor = anchor;
  scheduleResizeAnchorSettle();
  setReaderWidth(preset);
  if (!isModalScrollLocked()) {
    const outer = outerRef.value;
    const stream = streamRef.value;
    if (outer) {
      containerWidth.value = outer.clientWidth;
    }
    if (typeof window !== 'undefined') {
      windowWidth.value = window.innerWidth;
      viewportHeight.value = window.innerHeight;
      if (stream && (outer?.clientWidth ?? 0) > 0) {
        containerTop.value = stream.getBoundingClientRect().top + window.scrollY;
      }
    }
    if (anchor && !anchor.atTop) {
      restoreAnchorAfterLayoutChange(anchor);
    }
  }
}

function toggleOriginalQuality() {
  if (!effectiveCanToggleOriginal.value) return;
  emit('toggle-original');
}

function activateVideo(imageId: number) {
  activeVideoImageId.value = imageId;
}

function handleOriginalFallback() {
  hadOriginalFallback.value = true;
}

function handleOpenLightbox(item: PostMediaItem, index: number) {
  activeVideoImageId.value = null;
  if (index > 0 && resumeBanner.value !== null) {
    resumeBanner.value = null;
  }
  if (props.items.length > 1 && !(resumeBanner.value !== null && index === 0)) {
    recordPendingProgress(index, item);
  }
  flushPendingProgressSave();
}

async function onReaderKeydown(event: KeyboardEvent) {
  if (
    isModalScrollLocked() ||
    event.defaultPrevented ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey
  ) {
    return;
  }
  if (event.key === 'Escape' && dockExpanded.value) {
    event.preventDefault();
    if (dockRef.value?.contains(document.activeElement)) dockTrigger.value?.focus({ preventScroll: true });
    closeDock();
    return;
  }
  const target = event.target instanceof Element ? event.target : null;
  // Yield cleanly to inline VideoMediaPlayer ('k' toggles playback without stopPropagation),
  // form inputs, and open dialogs.
  if (
    target?.closest(
      'input, textarea, select, [contenteditable="true"], [role="dialog"], .video-media-player, media-player'
    )
  ) {
    return;
  }
  if (READER_KEYBOARD_SCROLL_KEYS.has(event.key)) {
    handleUserInteractionStart();
    return;
  }
  const key = event.key.toLowerCase();
  if (key !== 'j' && key !== 'k') return;
  event.preventDefault();
  clearResizeAnchor();
  programmaticScrollUntil = 0;
  const baseIndex =
    pendingJumpTargetIndex !== null && Date.now() < pendingJumpExpiresAt
      ? pendingJumpTargetIndex
      : currentIndex.value;
  const nextIndex = key === 'j' ? Math.min(props.items.length - 1, baseIndex + 1) : Math.max(0, baseIndex - 1);
  if (resumeBanner.value && nextIndex > 0) {
    // Keep rapid J/K presses relative to the pending item while the banner leaves the layout.
    const expectedPostId = props.postId;
    pendingJumpTargetIndex = nextIndex;
    pendingJumpExpiresAt = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
    resumeBanner.value = null;
    await nextTick();
    if (unmounted || props.postId !== expectedPostId || isModalScrollLocked() || pendingJumpTargetIndex === null) return;
    measureContainer();
    scrollToItemIndex(pendingJumpTargetIndex);
    return;
  }
  scrollToItemIndex(nextIndex);
}

// Keep at most one active inline video and auto-unmount it if scrolled outside the virtual window.
watch(
  () => [virtualWindow.value.startIndex, virtualWindow.value.endIndex] as const,
  ([start, end]) => {
    const activeId = activeVideoImageId.value;
    if (activeId === null) return;
    let stillVisible = false;
    for (let i = start; i < end; i += 1) {
      if (props.items[i]?.imageId === activeId) {
        stillVisible = true;
        break;
      }
    }
    if (!stillVisible) {
      activeVideoImageId.value = null;
    }
  }
);

watch(
  () => props.modalOpen,
  (open) => {
    if (open) {
      preModalAnchor = captureAnchorBeforeLayoutChange();
      preModalMetrics = {
        containerWidth: containerWidth.value,
        windowWidth: windowWidth.value,
        viewportHeight: viewportHeight.value,
        containerTop: containerTop.value
      };
      flushPendingProgressSave();
      activeVideoImageId.value = null;
      closeDock();
      clearResizeAnchor();
      clearPendingJump();
      clearProgressTimer();
      clearPreloadTimer();
      return;
    }
    const savedAnchor = preModalAnchor;
    const savedMetrics = preModalMetrics;
    preModalAnchor = null;
    preModalMetrics = null;
    const restoreAfterModalClose = () => {
      if (unmounted || isModalScrollLocked()) return;
      const outer = outerRef.value;
      const stream = streamRef.value;
      const nextContainerWidth = outer ? outer.clientWidth : containerWidth.value;
      const nextWindowWidth = typeof window === 'undefined' ? windowWidth.value : window.innerWidth;
      const nextViewportHeight = typeof window === 'undefined' ? viewportHeight.value : window.innerHeight;
      const dimensionsChanged =
        savedMetrics !== null &&
        (nextContainerWidth !== savedMetrics.containerWidth ||
          nextWindowWidth !== savedMetrics.windowWidth ||
          nextViewportHeight !== savedMetrics.viewportHeight);
      if (dimensionsChanged && savedAnchor && !savedAnchor.atTop) {
        activeResizeAnchor = savedAnchor;
        scheduleResizeAnchorSettle();
        if (outer) {
          containerWidth.value = nextContainerWidth;
        }
        if (typeof window !== 'undefined') {
          windowWidth.value = nextWindowWidth;
          viewportHeight.value = nextViewportHeight;
          if (stream && nextContainerWidth > 0) {
            containerTop.value = stream.getBoundingClientRect().top + window.scrollY;
          }
        }
        restoreAnchorAfterLayoutChange(savedAnchor);
        return;
      }
      measureContainer();
    };
    void nextTick(() => {
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(restoreAfterModalClose);
      } else {
        restoreAfterModalClose();
      }
    });
  }
);

watch(
  () => props.originalQuality,
  () => {
    hadOriginalFallback.value = false;
    preloadedUrls.clear();
    schedulePreload();
  }
);

watch(effectiveCanToggleOriginal, (available) => {
  if (!available) {
    hadOriginalFallback.value = false;
    preloadedUrls.clear();
  }
});

watch(
  () => [props.postId, progressRole.value, props.items.length, props.items] as const,
  ([nextPostId, nextRole, nextLength], previous) => {
    // Unpinning can change the visible ordinal without a scroll by the new reader.
    if (pinnedIndex.value !== null) programmaticScrollUntil = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
    pinnedIndex.value = null;
    jumpOrigin.value = null;
    closeDock();
    const identityChanged = !previous || nextPostId !== previous[0] || nextRole !== previous[1];
    const initialHydration = previous !== undefined && previous[2] === 0 && nextLength > 0;
    if (previous && nextPostId !== previous[0] && nextRole === previous[1]) {
      flushPendingProgressSave();
    }
    if (identityChanged) {
      cancelScrollMeasure();
      activeVideoImageId.value = null;
      hadOriginalFallback.value = false;
      preModalAnchor = null;
      preModalMetrics = null;
      clearResizeAnchor();
      clearPendingJump();
      preloadedUrls.clear();
      discardPendingProgressSave();
    }
    if (identityChanged || initialHydration) {
      hydrateResumeBanner();
    }
    void nextTick(() => {
      measureContainer();
      schedulePreload();
    });
  },
  { immediate: true }
);

watch(currentIndex, (idx) => {
  if (isRestoringAnchor || activeResizeAnchor !== null) {
    schedulePreload();
    return;
  }
  if (idx > 0 && resumeBanner.value !== null && (!jumpOrigin.value || Date.now() >= programmaticScrollUntil)) {
    resumeBanner.value = null;
  }
  scheduleProgressSave();
  schedulePreload();
});

watch(
  outerRef,
  (element, _previous, onCleanup) => {
    if (!element) {
      containerWidth.value = 0;
      return;
    }
    measureContainer();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(handleLayoutResize);
      observer.observe(element);
    }
    window.addEventListener('resize', handleLayoutResize);
    window.addEventListener('scroll', scheduleScrollMeasure, { passive: true });
    onCleanup(() => {
      observer?.disconnect();
      window.removeEventListener('resize', handleLayoutResize);
      window.removeEventListener('scroll', scheduleScrollMeasure);
      cancelScrollMeasure();
    });
  },
  { immediate: true, flush: 'post' }
);

onMounted(() => {
  window.addEventListener('keydown', onReaderKeydown);
  window.addEventListener('wheel', handleUserInteractionStart, { passive: true });
  window.addEventListener('touchstart', handleUserInteractionStart, { passive: true });
  window.addEventListener('pointerdown', handleUserInteractionStart, { passive: true });
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVisibilityChange);
  document.addEventListener('pointerdown', onOutsideDockPointerDown);
});

onBeforeUnmount(() => {
  syncPendingScrollFrameForFlush();
  flushPendingProgressSave();
  unmounted = true;
  preModalAnchor = null;
  preModalMetrics = null;
  activeVideoImageId.value = null;
  closeDock();
  clearResizeAnchor();
  clearPendingJump();
  discardPendingProgressSave();
  clearPreloadTimer();
  cancelScrollMeasure();
  window.removeEventListener('keydown', onReaderKeydown);
  window.removeEventListener('wheel', handleUserInteractionStart);
  window.removeEventListener('touchstart', handleUserInteractionStart);
  window.removeEventListener('pointerdown', handleUserInteractionStart);
  window.removeEventListener('pagehide', onPageHide);
  document.removeEventListener('visibilitychange', onVisibilityChange);
  document.removeEventListener('pointerdown', onOutsideDockPointerDown);
});

defineExpose({
  selectWidth,
  measureContainer
});
</script>

<style scoped>
.work-reader {
  position: relative;
  width: 100%;
  padding-bottom: 2.5rem;
}
.work-reader__resume-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  flex-wrap: wrap;
  max-width: 860px;
  margin: 0 auto 1rem;
  padding: 0.65rem 0.9rem;
  border-radius: 0.75rem;
  border: 1px solid var(--border);
  background: var(--surface);
  font-size: 0.88rem;
}
.work-reader__resume-text {
  color: var(--text);
  font-weight: 500;
}
.work-reader__resume-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
}
.work-reader__resume-btn {
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  padding: 0.32rem 0.7rem;
  background: var(--surface-alt);
  color: var(--text);
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
}
.work-reader__resume-btn:hover {
  background: var(--surface-hover);
}
.work-reader__resume-btn--primary {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
}
.work-reader__resume-btn--primary:hover {
  opacity: 0.92;
  background: var(--accent);
}
.work-reader__fallback-notice {
  max-width: 860px;
  margin: 0 auto 0.85rem;
  padding: 0.5rem 0.85rem;
  border-radius: 0.6rem;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--muted);
  font-size: 0.82rem;
}
.work-reader__column {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  margin: 0 auto;
  width: 100%;
  overflow-anchor: none;
}
.work-reader__column--fit {
  max-width: 1120px;
}
.work-reader__column--wide {
  max-width: 1200px;
}
.work-reader__column--full {
  max-width: 100%;
}
.work-reader__dock {
  position: fixed;
  right: 1rem;
  bottom: 1rem;
  z-index: 20;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 0.45rem;
  max-width: calc(100vw - 1.5rem);
}
.work-reader__dock-panel {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  max-width: min(100%, 19rem);
  gap: 0.4rem;
  padding: 0.5rem;
  border-radius: 1rem;
  border: 1px solid var(--border);
  background: color-mix(in srgb, var(--surface) 94%, transparent);
  backdrop-filter: blur(10px);
  box-shadow: 0 8px 26px rgb(0 0 0 / 18%);
}
.work-reader__jump {
  display: flex;
  flex: 0 0 100%;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 0.2rem;
}
.work-reader__jump-input {
  flex: 1 1 5rem;
  min-width: 0;
  padding: 0.25rem 0.4rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: var(--surface);
  color: var(--text);
  font-size: 1rem;
  font-variant-numeric: tabular-nums;
  text-align: center;
}
.work-reader__jump-input[aria-invalid='true'] {
  border-color: var(--status-danger-text);
}
.work-reader__jump-error {
  flex-basis: 100%;
  color: var(--status-danger-text);
  font-size: 0.8rem;
}
.work-reader__dock-pill {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 0.25rem;
  padding: 0.3rem 0.45rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: color-mix(in srgb, var(--surface) 84%, transparent);
  backdrop-filter: blur(10px);
  box-shadow: 0 6px 20px rgb(0 0 0 / 14%);
  opacity: 0.72;
  transition: opacity 0.16s ease, box-shadow 0.16s ease, background-color 0.16s ease;
}
.work-reader__dock:hover .work-reader__dock-pill,
.work-reader__dock:focus-within .work-reader__dock-pill,
.work-reader__dock--expanded .work-reader__dock-pill {
  opacity: 1;
  background: color-mix(in srgb, var(--surface) 94%, transparent);
  box-shadow: 0 8px 24px rgb(0 0 0 / 18%);
}
.work-reader__dock-trigger,
.work-reader__dock-top-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  border: 0;
  border-radius: 999px;
  padding: 0.24rem 0.5rem;
  background: transparent;
  color: var(--text);
  font-size: 0.78rem;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}
.work-reader__dock-trigger:hover,
.work-reader__dock-top-btn:hover {
  background: var(--surface-hover);
}
.work-reader__dock-chevron {
  font-size: 0.68rem;
  color: var(--muted);
  transition: transform 0.15s ease;
}
.work-reader__dock-chevron--open {
  transform: rotate(180deg);
}
.work-reader__counter {
  color: var(--text);
  font-size: 0.8rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.work-reader__width-group {
  display: inline-flex;
  align-items: center;
  gap: 0.15rem;
  padding: 0.12rem;
  border-radius: 999px;
  background: var(--surface-alt);
}
.work-reader__tool-btn {
  border: 1px solid transparent;
  border-radius: 999px;
  padding: 0.28rem 0.6rem;
  background: transparent;
  color: var(--text);
  font-size: 0.78rem;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}
.work-reader__tool-btn:hover:not(:disabled) {
  background: var(--surface-hover);
}
.work-reader__tool-btn--active {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
}
.work-reader__tool-btn--active:hover:not(:disabled) {
  background: var(--accent);
  opacity: 0.92;
}
.work-reader__tool-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
@media (max-width: 767.98px) {
  .work-reader__dock {
    right: 0.75rem;
    bottom: calc(0.75rem + var(--mobile-bottom-nav-height, 3.55rem));
  }
}
</style>
