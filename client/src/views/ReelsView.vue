<template>
  <section class="reels-view" :class="{ 'reels-view--home-overlay': isHomeOverlay }">
    <button
      v-if="isHomeOverlay"
      class="reels-view__close"
      type="button"
      :aria-label="t('common.close')"
      @click="closeViewer"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path
          d="M4 4L20 20M20 4L4 20"
          fill="none"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
        />
      </svg>
    </button>

    <section v-if="appStore.isLibraryUnavailable" class="reels-view__message-card">
      <p class="reels-view__eyebrow">{{ t('nav.reels') }}</p>
      <h1 class="reels-view__title">{{ t('reels.view.libraryUnavailableTitle') }}</h1>
      <p class="reels-view__message">{{ appStore.libraryUnavailableReason }}</p>
    </section>

    <section v-else-if="reelsStore.error" class="reels-view__message-card">
      <p class="reels-view__eyebrow">{{ t('nav.reels') }}</p>
      <h1 class="reels-view__title">{{ t('reels.view.loadErrorTitle') }}</h1>
      <p class="reels-view__message">{{ reelsStore.error }}</p>
      <div class="reels-view__message-actions">
        <button class="removal-button removal-neutral" type="button" :disabled="reelsStore.loading" @click="reloadReels">{{ t('reels.view.reload') }}</button>
        <button
          v-if="reelsStore.orientation !== 'all'"
          class="removal-button removal-neutral"
          type="button"
          data-test="reels-reset-orientation"
          :disabled="reelsStore.loading"
          @click="handleOrientationChange('all')"
        >
          {{ t('reels.view.showAllOrientations') }}
        </button>
      </div>
    </section>

    <template v-else>
      <div
        v-if="!isMobileViewport"
        class="reels-view__topbar"
      >
        <div
          class="reels-view__orientation-switch"
          role="group"
          :aria-label="t('reels.view.orientationLabel')"
          data-test="reels-orientation-switcher"
        >
          <button
            v-for="option in ORIENTATION_OPTIONS"
            :key="option.value"
            type="button"
            class="reels-view__orientation-btn"
            :class="{ 'reels-view__orientation-btn--active': reelsStore.orientation === option.value }"
            :aria-pressed="reelsStore.orientation === option.value"
            :data-test="`reels-orientation-${option.value}`"
            @click="handleOrientationChange(option.value)"
          >
            {{ t(option.labelKey) }}
          </button>
        </div>
      </div>

      <section v-if="reelsStore.initialized && reelsStore.items.length === 0" class="reels-view__message-card">
        <p class="reels-view__eyebrow">{{ t('nav.reels') }}</p>
        <h1 class="reels-view__title">{{ emptyTitleText }}</h1>
        <p class="reels-view__message">{{ emptyDescriptionText }}</p>
        <div v-if="reelsStore.orientation !== 'all'" class="reels-view__message-actions">
          <button
            class="removal-button removal-neutral"
            type="button"
            data-test="reels-reset-orientation"
            :disabled="reelsStore.loading"
            @click="handleOrientationChange('all')"
          >
            {{ t('reels.view.showAllOrientations') }}
          </button>
        </div>
      </section>

      <div
        v-else
        class="reels-view__layout"
        :class="{ 'reels-view__layout--landscape': desktopStageMode === 'landscape' }"
        :data-stage-mode="desktopStageMode"
      >
      <div class="reels-view__deck-shell">
        <ReelDeck
          ref="deckElement"
          :items="reelsStore.items"
          :folders="foldersStore.items"
          :active-reel-id="reelsStore.activeReelId"
          :loading="reelsStore.loading"
          @active-change="handleActiveChange"
          @prefetch="handlePrefetch"
        >
          <template #mobile-action-rail="{ item }">
            <ReelActionRail
              v-if="isMobileViewport"
              class="reels-view__action-rail reels-view__action-rail--mobile"
              :item="item"
              :info-open="isInfoSidebarOpen"
              @toggle-info="handleInfoToggle"
            >
              <template #info-panel>
                <Transition name="reels-info-popup">
                  <div v-if="isInfoSidebarOpen" data-test="info-shell" class="reels-view__info-shell">
                    <ReelInfoSidebar
                      :item="item"
                      :folder="activeFolder"
                      anchor="right"
                      :open="isInfoSidebarOpen"
                      @close="closeInfoSidebar"
                    />
                  </div>
                </Transition>
              </template>
            </ReelActionRail>
          </template>
        </ReelDeck>
      </div>

      <div v-if="!isMobileViewport" class="reels-view__right-column">
        <div class="reels-view__nav-controls" :aria-label="t('reels.view.navigationAria')">
          <button
            class="reels-view__nav-button"
            type="button"
            :aria-label="t('reels.view.previous')"
            :disabled="!canGoPrevious"
            @click="goToPrevious"
          >
            <svg class="reels-view__nav-icon" viewBox="0 0 24 24" role="presentation">
              <path
                d="m6.75 14.75 5.25-5.25 5.25 5.25"
                fill="none"
                stroke="currentColor"
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="1.9"
              />
            </svg>
          </button>
          <button
            class="reels-view__nav-button"
            type="button"
            :aria-label="t('reels.view.next')"
            :disabled="!canGoNext"
            @click="goToNext"
          >
            <svg class="reels-view__nav-icon" viewBox="0 0 24 24" role="presentation">
              <path
                d="m6.75 9.25 5.25 5.25 5.25-5.25"
                fill="none"
                stroke="currentColor"
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="1.9"
              />
            </svg>
          </button>
        </div>

        <ReelActionRail
          v-if="activeItem"
          class="reels-view__action-rail reels-view__action-rail--desktop"
          :class="desktopInfoPanelSideClass"
          :item="activeItem"
          :info-open="isInfoSidebarOpen"
          @toggle-info="handleInfoToggle"
        >
          <template #info-panel>
            <Transition name="reels-info-popup">
              <div v-if="isInfoSidebarOpen" data-test="info-shell" class="reels-view__info-shell">
                <ReelInfoSidebar
                  :item="activeItem"
                  :folder="activeFolder"
                  :anchor="desktopInfoSidebarAnchor"
                  :open="isInfoSidebarOpen"
                  @close="closeInfoSidebar"
                />
              </div>
            </Transition>
          </template>
        </ReelActionRail>
      </div>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';

import ReelActionRail from '../components/ReelActionRail.vue';
import ReelDeck from '../components/ReelDeck.vue';
import ReelInfoSidebar from '../components/ReelInfoSidebar.vue';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { useFoldersStore } from '../stores/folders';
import { useReelsStore } from '../stores/reels';
import type { ReelsOrientation } from '../types/api';
import { resolveDesktopReelStageMode } from '../utils/reels';

const ORIENTATION_OPTIONS: ReadonlyArray<{ value: ReelsOrientation; labelKey: string }> = [
  { value: 'all', labelKey: 'reels.view.orientationAll' },
  { value: 'portrait', labelKey: 'reels.view.orientationPortrait' },
  { value: 'landscape', labelKey: 'reels.view.orientationLandscape' }
];

const route = useRoute();
const router = useRouter();
const appStore = useAppStore();
const authStore = useAuthStore();
const foldersStore = useFoldersStore();
const reelsStore = useReelsStore();
const { t } = useI18n();
const deckElement = ref<InstanceType<typeof ReelDeck> | null>(null);
const isInfoSidebarOpen = ref(false);
const viewportWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 0);
const viewportHeight = ref(typeof window !== 'undefined' ? window.innerHeight : 0);
const isMobileViewport = computed(() => viewportWidth.value < 768);
const isHomeOverlay = computed(
  () => route.query.from === 'home' && Boolean(appStore.reelModalBackgroundPath)
);
const activeItem = computed(() => reelsStore.activeItem);
const desktopStageMode = computed(() =>
  resolveDesktopReelStageMode(reelsStore.orientation, activeItem.value, reelsStore.anchorReelId)
);
const desktopInfoPanelSide = computed<'left' | 'right'>(() =>
  !isMobileViewport.value &&
  desktopStageMode.value !== 'landscape' &&
  viewportWidth.value > viewportHeight.value
    ? 'right'
    : 'left'
);
const desktopInfoPanelSideClass = computed(() =>
  desktopInfoPanelSide.value === 'right'
    ? 'reels-view__action-rail--desktop-info-right'
    : 'reels-view__action-rail--desktop-info-left'
);
const desktopInfoSidebarAnchor = computed<'left' | 'right'>(() =>
  desktopInfoPanelSide.value === 'right' ? 'left' : 'right'
);
const emptyTitleText = computed(() => {
  if (reelsStore.orientation === 'portrait') return t('reels.view.emptyPortraitTitle');
  if (reelsStore.orientation === 'landscape') return t('reels.view.emptyLandscapeTitle');
  return t('reels.view.emptyTitle');
});
const emptyDescriptionText = computed(() => {
  if (reelsStore.orientation === 'portrait') return t('reels.view.emptyPortraitDescription');
  if (reelsStore.orientation === 'landscape') return t('reels.view.emptyLandscapeDescription');
  return t('reels.view.emptyDescription');
});

const activeFolder = computed(() =>
  activeItem.value ? foldersStore.items.find((folder) => folder.slug === activeItem.value?.folderSlug) ?? null : null
);
const activeIndex = computed(() => reelsStore.items.findIndex((item) => item.id === reelsStore.activeReelId));
const canGoPrevious = computed(() => activeIndex.value > 0);
const canGoNext = computed(
  () => activeIndex.value >= 0 && (activeIndex.value < reelsStore.items.length - 1 || reelsStore.hasMore)
);
let pendingDeckRouteId: string | null = null;
let latestRouteRequest = 0;
let loadingLinkedReel = false;
let hasInvalidRouteError = false;
let disposed = false;

function parsePositiveId(value: string): number | null {
  if (!/^[1-9]\d*$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function getRouteReelId(): string {
  const raw = route.params.id;
  if (typeof raw === 'string') {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw[0] ?? '';
  }
  return '';
}

function getHistoryState(): Record<string, unknown> | null {
  return typeof window !== 'undefined' && window.history.state && typeof window.history.state === 'object'
    ? (window.history.state as Record<string, unknown>)
    : null;
}

function activateHistorySession(historyState: unknown = getHistoryState()): boolean {
  const historyKey = (historyState as { reelSessionKey?: unknown } | null)?.reelSessionKey;
  const key =
    isHomeOverlay.value && typeof historyKey === 'string' && historyKey.startsWith('home:')
      ? historyKey
      : 'standalone';
  if (key === reelsStore.sessionKey) {
    return false;
  }

  // A history jump may reuse this component even when the URL is identical.
  // Invalidate work belonging to the old session before changing its queue.
  latestRouteRequest += 1;
  loadingLinkedReel = false;
  pendingDeckRouteId = null;
  hasInvalidRouteError = false;
  reelsStore.activateSession(key);
  isInfoSidebarOpen.value = false;
  return true;
}

function handleHistoryPopstate(event: PopStateEvent) {
  // Ignore exits to Home/folders: onBeforeUnmount snapshots that session.
  if (
    (window.location.pathname !== '/reels' && !window.location.pathname.startsWith('/reels/')) ||
    new URLSearchParams(window.location.search).get('from') !== 'home' ||
    !isHomeOverlay.value ||
    !activateHistorySession(event.state)
  ) {
    return;
  }

  const incomingId = window.location.pathname.match(/^\/reels\/(\d+)\/?$/)?.[1];
  // Different URLs are handled by the route watcher after Vue Router updates.
  // Same-URL jumps don't trigger that watcher, so restore the active panel now.
  if (incomingId && getRouteReelId() === incomingId) {
    void openLinkedReel(incomingId);
  } else if (!incomingId && getRouteReelId().length === 0) {
    void openReelsEntry();
  }
}

function handleActiveChange(id: number) {
  // An in-flight explicit URL navigation takes precedence over stale scroll events.
  if (loadingLinkedReel) {
    return;
  }
  latestRouteRequest += 1;
  reelsStore.invalidatePendingOpenReel();
  reelsStore.setActiveReel(id);
  const nextId = String(id);
  if (getRouteReelId() !== nextId) {
    pendingDeckRouteId = nextId;
    void router.replace({
      name: 'reels',
      params: { id: nextId },
      query: route.query,
      ...(isHomeOverlay.value ? { state: { reelSessionKey: reelsStore.sessionKey } } : {})
    });
  }
}

function closeViewer() {
  if (!isHomeOverlay.value) {
    return;
  }
  const backgroundPath = appStore.reelModalBackgroundPath;
  if (backgroundPath && getHistoryState()?.back === backgroundPath) {
    router.back();
  } else {
    void router.replace(backgroundPath ?? { name: 'home' });
  }
}

async function openLinkedReel(value: string) {
  const request = ++latestRouteRequest;
  loadingLinkedReel = true;
  reelsStore.error = null;
  const id = parsePositiveId(value);
  if (id === null) {
    reelsStore.invalidatePendingOpenReel();
    hasInvalidRouteError = true;
    reelsStore.error = t('reels.view.invalidReelId');
    loadingLinkedReel = false;
    return;
  }

  hasInvalidRouteError = false;
  try {
    const applied = await reelsStore.openReel(id);
    if (!applied || request !== latestRouteRequest || getRouteReelId() !== value) {
      return;
    }
    await nextTick();
    if (request === latestRouteRequest && getRouteReelId() === value) {
      deckElement.value?.scrollToReel(id);
    }
  } catch (error) {
    if (request === latestRouteRequest && getRouteReelId() === value) {
      hasInvalidRouteError = true;
      reelsStore.error = error instanceof Error ? error.message : t('reels.view.loadSingleError');
    }
  } finally {
    if (request === latestRouteRequest) {
      loadingLinkedReel = false;
    }
  }
}

async function openReelsEntry() {
  const request = ++latestRouteRequest;
  // A cancelled deep-link load must not keep scroll-to-URL updates disabled.
  loadingLinkedReel = false;
  reelsStore.invalidatePendingOpenReel();
  if (hasInvalidRouteError) {
    reelsStore.error = null;
    hasInvalidRouteError = false;
  }
  await reelsStore.loadInitial();
  if (request !== latestRouteRequest || getRouteReelId()) {
    return;
  }
  if (!reelsStore.error && reelsStore.activeReelId !== null) {
    const id = String(reelsStore.activeReelId);
    pendingDeckRouteId = id;
    await router.replace({
      name: 'reels',
      params: { id },
      query: route.query,
      ...(isHomeOverlay.value ? { state: { reelSessionKey: reelsStore.sessionKey } } : {})
    });
  }
}

async function reloadReels() {
  const request = ++latestRouteRequest;
  loadingLinkedReel = false;
  pendingDeckRouteId = null;
  const requestedId = getRouteReelId();
  if (requestedId) {
    const parsedId = parsePositiveId(requestedId);
    if (parsedId !== null) {
      hasInvalidRouteError = false;
      await reelsStore.loadInitial(true);
      if (request !== latestRouteRequest || getRouteReelId() !== requestedId) {
        return;
      }
      if (reelsStore.error) {
        return;
      }
      await openLinkedReel(requestedId);
      return;
    }
  }

  hasInvalidRouteError = false;
  await reelsStore.loadInitial(true);
  if (request !== latestRouteRequest || getRouteReelId() !== requestedId) {
    return;
  }
  if (!reelsStore.error && reelsStore.activeReelId !== null) {
    const id = String(reelsStore.activeReelId);
    pendingDeckRouteId = id;
    await router.replace({
      name: 'reels',
      params: { id },
      query: route.query,
      ...(isHomeOverlay.value ? { state: { reelSessionKey: reelsStore.sessionKey } } : {})
    });
  } else if (!reelsStore.error && requestedId.length > 0) {
    // Clear an invalid `:id` (e.g. /reels/abc) when the reloaded queue is empty.
    pendingDeckRouteId = '';
    await router.replace({
      name: 'reels',
      params: {},
      query: route.query,
      ...(isHomeOverlay.value ? { state: { reelSessionKey: reelsStore.sessionKey } } : {})
    });
  }
}

async function handleOrientationChange(nextOrientation: ReelsOrientation) {
  const request = ++latestRouteRequest;
  loadingLinkedReel = false;
  pendingDeckRouteId = null;
  hasInvalidRouteError = false;
  isInfoSidebarOpen.value = false;
  await reelsStore.setOrientation(nextOrientation);
  if (request !== latestRouteRequest) {
    return;
  }
  if (!reelsStore.error && reelsStore.activeReelId !== null) {
    const id = String(reelsStore.activeReelId);
    if (getRouteReelId() !== id) {
      pendingDeckRouteId = id;
      await router.replace({
        name: 'reels',
        params: { id },
        query: route.query,
        ...(isHomeOverlay.value ? { state: { reelSessionKey: reelsStore.sessionKey } } : {})
      });
    }
    await nextTick();
    if (request === latestRouteRequest && reelsStore.activeReelId !== null) {
      deckElement.value?.scrollToReel(reelsStore.activeReelId);
    }
  } else if (getRouteReelId().length > 0) {
    // Empty filtered orientation or failed load: clear stale `:id` from the URL so
    // refresh or Retry reloads the selected orientation instead of resurrecting the old reel.
    pendingDeckRouteId = '';
    await router.replace({
      name: 'reels',
      params: {},
      query: route.query,
      ...(isHomeOverlay.value ? { state: { reelSessionKey: reelsStore.sessionKey } } : {})
    });
  }
}

async function handlePrefetch(activeIndex: number) {
  await reelsStore.prefetchIfNeeded(activeIndex);
}

function goToPrevious() {
  deckElement.value?.goToPrevious();
}

function goToNext() {
  deckElement.value?.goToNext();
}

function handleInfoToggle() {
  isInfoSidebarOpen.value = !isInfoSidebarOpen.value;
}

function closeInfoSidebar() {
  isInfoSidebarOpen.value = false;
}

function updateViewportMode() {
  viewportWidth.value = window.innerWidth;
  viewportHeight.value = window.innerHeight;
}

function shouldCaptureGlobalWheel(event: WheelEvent) {
  if (event.defaultPrevented || Math.abs(event.deltaY) < 0.5) {
    return false;
  }

  const target = event.target;
  if (!(target instanceof HTMLElement)) {
    return true;
  }

  if (target.closest('.sidebar, .collection-bookmark__popover')) {
    return false;
  }

  if (target.closest('input, textarea, select, [contenteditable="true"]')) {
    return false;
  }

  return true;
}

function handleGlobalWheel(event: WheelEvent) {
  if (!deckElement.value || !shouldCaptureGlobalWheel(event)) {
    return;
  }

  event.preventDefault();
  deckElement.value?.navigateByWheel(event.deltaY);
}

watch(
  () => route.params.id,
  () => {
    if (appStore.isLibraryUnavailable || !authStore.accessGranted) {
      return;
    }
    activateHistorySession();
    const value = getRouteReelId();
    if (pendingDeckRouteId !== null && value === pendingDeckRouteId) {
      pendingDeckRouteId = null;
      return;
    }
    pendingDeckRouteId = null;
    if (value.length > 0) {
      void openLinkedReel(value);
    } else {
      void openReelsEntry();
    }
  }
);

watch(
  () => appStore.isLibraryUnavailable,
  (unavailable, wasUnavailable) => {
    if (
      disposed ||
      wasUnavailable !== true ||
      unavailable !== false ||
      appStore.stats?.storage.available !== true ||
      !authStore.accessGranted
    ) {
      return;
    }
    latestRouteRequest += 1;
    loadingLinkedReel = false;
    pendingDeckRouteId = null;
    hasInvalidRouteError = false;
    isInfoSidebarOpen.value = false;
    reelsStore.reset();
    activateHistorySession();
    const requestedId = getRouteReelId();
    if (requestedId.length > 0) {
      void openLinkedReel(requestedId);
    } else {
      void openReelsEntry();
    }
  },
  { flush: 'post' }
);

watch(
  () => [authStore.accessGranted, authStore.authenticated, authStore.role, authStore.canAccessSettings] as const,
  ([accessGranted], previous) => {
    if (disposed || !previous) {
      return;
    }
    latestRouteRequest += 1;
    loadingLinkedReel = false;
    pendingDeckRouteId = null;
    hasInvalidRouteError = false;
    isInfoSidebarOpen.value = false;
    reelsStore.reset();
    if (!accessGranted || appStore.isLibraryUnavailable) {
      return;
    }
    activateHistorySession();
    const requestedId = getRouteReelId();
    if (requestedId.length > 0) {
      void openLinkedReel(requestedId);
    } else {
      void openReelsEntry();
    }
  },
  { flush: 'post' }
);

onMounted(async () => {
  activateHistorySession();
  window.addEventListener('popstate', handleHistoryPopstate);
  updateViewportMode();
  window.addEventListener('resize', updateViewportMode);
  window.addEventListener('wheel', handleGlobalWheel, { passive: false });
  if (appStore.isLibraryUnavailable || !authStore.accessGranted) {
    return;
  }
  const requestedId = getRouteReelId();
  if (requestedId.length > 0) {
    await openLinkedReel(requestedId);
  } else {
    await openReelsEntry();
  }
});

onBeforeUnmount(() => {
  disposed = true;
  latestRouteRequest += 1;
  loadingLinkedReel = false;
  reelsStore.pauseSession();
  window.removeEventListener('popstate', handleHistoryPopstate);
  window.removeEventListener('resize', updateViewportMode);
  window.removeEventListener('wheel', handleGlobalWheel);
});

watch(activeItem, (item) => {
  if (!item) {
    isInfoSidebarOpen.value = false;
  }
});
</script>

<style scoped>
.reels-view {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 100%;
  background: var(--bg);
  color: var(--text);
}

.reels-view__topbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0.55rem 4.25rem 0.2rem;
  z-index: 5;
}

.reels-view__orientation-switch {
  display: inline-flex;
  align-items: center;
  gap: 0.16rem;
  padding: 0.18rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
}

.reels-view__orientation-btn {
  border: 0;
  border-radius: 999px;
  padding: 0.28rem 0.78rem;
  background: transparent;
  color: var(--muted);
  font-size: 0.8rem;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: color 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease;
}

.reels-view__orientation-btn:hover {
  color: var(--text);
}

.reels-view__orientation-btn--active {
  background: var(--surface);
  color: var(--text);
  box-shadow: 0 1px 3px rgb(0 0 0 / 12%);
}

.reels-view__close {
  position: absolute;
  z-index: 10;
  top: 0.75rem;
  right: clamp(1rem, 3.5vw, 2.5rem);
  display: grid;
  place-items: center;
  width: 3rem;
  height: 3rem;
  padding: 0.375rem;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text);
  cursor: pointer;
  transition: opacity 0.16s ease, background-color 0.16s ease;
}

.reels-view__close:hover {
  background: color-mix(in srgb, var(--surface-hover) 72%, transparent);
}

.reels-view__close svg {
  width: 1.85rem;
  height: 1.85rem;
}

.reels-view__close:focus-visible {
  outline: 2px solid var(--text);
  outline-offset: 2px;
}

.reels-view__layout {
  --reels-desktop-rail-width: 3.8rem;
  --reels-desktop-column-gap: 0.85rem;
  --reel-stage-block-gap: 0.75rem;
  --reel-stage-inline-gap: 1.25rem;
  --reels-desktop-stage-aspect: 9 / 16;
  --reels-desktop-stage-ratio: 0.5625;
  --reels-desktop-stage-width: 24.4rem;
  --reels-desktop-stage-height: calc(var(--reels-desktop-stage-width) * 16 / 9);
  position: relative;
  flex: 1 1 auto;
  display: grid;
  grid-template-columns: minmax(0, var(--reels-desktop-stage-width)) var(--reels-desktop-rail-width);
  column-gap: var(--reels-desktop-column-gap);
  justify-content: center;
  align-items: center;
  min-height: 0;
  width: 100%;
  padding: 0 0.75rem;
  container-type: size;
}

.reels-view__layout--landscape {
  --reels-desktop-stage-aspect: 16 / 9;
  --reels-desktop-stage-ratio: 1.7777778;
  --reels-desktop-stage-width: min(
    64rem,
    calc(100% - var(--reels-desktop-rail-width) - var(--reels-desktop-column-gap) - var(--reel-stage-inline-gap))
  );
  --reels-desktop-stage-height: calc(var(--reels-desktop-stage-width) * 9 / 16);
}

@supports (width: 1cqw) {
  .reels-view__layout {
    --reels-desktop-stage-width: min(
      calc((100cqh - var(--reel-stage-block-gap)) * 9 / 16),
      calc(100cqw - var(--reels-desktop-rail-width) - var(--reels-desktop-column-gap) - var(--reel-stage-inline-gap))
    );
    --reels-desktop-stage-height: calc(var(--reels-desktop-stage-width) * 16 / 9);
  }

  .reels-view__layout--landscape {
    --reels-desktop-stage-width: min(
      calc((100cqh - var(--reel-stage-block-gap)) * 16 / 9),
      calc(100cqw - var(--reels-desktop-rail-width) - var(--reels-desktop-column-gap) - var(--reel-stage-inline-gap))
    );
    --reels-desktop-stage-height: calc(var(--reels-desktop-stage-width) * 9 / 16);
  }
}

.reels-view__deck-shell {
  --reels-stage-inner-inline-gap: 0px;
  height: 100%;
  min-height: 0;
  min-width: 0;
}

/* ── Right column: nav arrows centered + action rail bottom-aligned ── */

.reels-view__right-column {
  width: var(--reels-desktop-rail-width);
  height: var(--reels-desktop-stage-height);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  position: relative;
  align-self: center;
}

.reels-view__action-rail--desktop {
  position: absolute;
  bottom: 1rem;
  left: 50%;
  transform: translateX(-50%);
}

.reels-view__layout--landscape .reels-view__right-column {
  justify-content: space-between;
  gap: 0.75rem;
  min-height: var(--reels-desktop-stage-height);
  height: auto;
  max-height: calc(100cqh - var(--reel-stage-block-gap));
  padding: 0.5rem 0 1rem;
  z-index: 8;
}

.reels-view__layout--landscape .reels-view__action-rail--desktop {
  position: relative;
  bottom: auto;
  left: auto;
  transform: none;
}

.reels-view__action-rail--desktop :deep(.reel-action-rail__button),
.reels-view__action-rail--desktop :deep(.collection-bookmark__button) {
  color: color-mix(in srgb, var(--text) 82%, transparent);
}

.reels-view__action-rail--desktop :deep(.reel-action-rail__button:hover:not(:disabled)),
.reels-view__action-rail--desktop :deep(.collection-bookmark__button:hover:not(:disabled)) {
  color: var(--text);
}

.reels-view__action-rail--desktop :deep(.reel-action-rail__icon) {
  width: 1.6rem;
  height: 1.6rem;
}

.reels-view__action-rail--desktop :deep(.collection-bookmark) {
  --collection-bookmark-icon-size: 1.6rem;
}

.reels-view__action-rail--desktop :deep(.reel-action-rail__info-panel) {
  bottom: 0;
}

.reels-view__action-rail--desktop-info-left :deep(.reel-action-rail__info-panel) {
  right: calc(100% + 0.9rem);
  left: auto;
}

.reels-view__action-rail--desktop-info-right :deep(.reel-action-rail__info-panel) {
  left: calc(100% + 0.9rem);
  right: auto;
}

.reels-view__action-rail--mobile {
  margin-bottom: 0;
}

.reels-view__info-shell {
  display: block;
}

.reels-view__action-rail--mobile :deep(.reel-action-rail__button),
.reels-view__action-rail--mobile :deep(.collection-bookmark__button) {
  color: rgba(255, 255, 255, 0.96);
  filter: drop-shadow(0 6px 16px rgba(0, 0, 0, 0.28));
}

.reels-view__action-rail--mobile :deep(.reel-action-rail__button:hover:not(:disabled)),
.reels-view__action-rail--mobile :deep(.collection-bookmark__button:hover:not(:disabled)) {
  color: #fff;
}

.reels-view__action-rail--mobile :deep(.reel-action-rail__info-panel) {
  right: calc(100% + 0.75rem);
  bottom: 0;
  left: auto;
}

/* ── Nav controls: centered in the right column ── */

.reels-view__nav-controls {
  display: grid;
  gap: 0.75rem;
}

.reels-view__nav-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.8rem;
  height: 2.8rem;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: color-mix(in srgb, var(--surface) 78%, var(--text) 22%);
  color: var(--text);
  cursor: pointer;
  box-shadow: 0 8px 20px rgba(15, 20, 25, 0.14);
  transition:
    transform 0.16s ease,
    opacity 0.16s ease,
    background-color 0.16s ease;
}

.reels-view__nav-button:hover:not(:disabled) {
  transform: translateY(-1px);
  background: color-mix(in srgb, var(--surface) 64%, var(--text) 36%);
}

.reels-view__nav-button:disabled {
  cursor: not-allowed;
  opacity: 0.42;
}

.reels-view__nav-icon {
  width: 1.15rem;
  height: 1.15rem;
}

.reels-view__message-card {
  display: grid;
  gap: 0.75rem;
  width: min(100%, 30rem);
  margin: auto;
  padding: 2rem 1.5rem;
  border: 1px solid var(--border);
  border-radius: 1.4rem;
  background: var(--surface);
  box-shadow: var(--shadow);
}

.reels-view__message-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
}

.reels-view__eyebrow {
  margin: 0;
  font-size: 0.73rem;
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--muted);
}

.reels-view__title {
  margin: 0;
  font-size: 1.55rem;
  font-weight: 700;
  letter-spacing: -0.04em;
  color: var(--text);
}

.reels-view__message {
  margin: 0;
  font-size: 0.96rem;
  line-height: 1.6;
  color: var(--muted);
}

@media (max-width: 767.98px) {
  .reels-view {
    display: block;
  }

  .reels-view__close {
    top: calc(0.75rem + env(safe-area-inset-top, 0px));
    right: calc(0.75rem + env(safe-area-inset-right, 0px));
    background: rgba(0, 0, 0, 0.36);
    color: #fff;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
  }

  .reels-view__close:hover {
    background: rgba(0, 0, 0, 0.52);
  }

  .reels-view__close:focus-visible {
    outline-color: #fff;
  }

  .reels-view__layout,
  .reels-view__layout--landscape {
    display: block;
    height: 100%;
    min-height: 100%;
    padding: 0;
  }

  .reels-view__deck-shell {
    height: 100%;
    min-height: 100%;
  }

  .reels-view__message-card {
    width: calc(100% - 1.5rem);
    margin: 1rem auto;
    padding: 1.55rem 1.15rem;
  }
}

.reels-info-popup-enter-active,
.reels-info-popup-leave-active {
  transition: opacity 0.18s ease;
}

.reels-info-popup-enter-from,
.reels-info-popup-leave-to {
  opacity: 0;
}
</style>
