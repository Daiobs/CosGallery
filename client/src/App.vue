<template>
  <section
    v-if="showAuthLoading"
    class="min-h-screen px-6 py-10 flex items-center justify-center"
    style="background: radial-gradient(circle at top, rgba(var(--accent-rgb),0.1), transparent 34%), linear-gradient(180deg, color-mix(in srgb, var(--bg) 90%, #ffffff 10%) 0%, var(--bg) 100%);"
  >
    <div class="card w-full max-w-[24rem] p-8 text-center">
      <p class="m-0 text-[0.78rem] font-bold uppercase tracking-[0.08em] text-accent-strong">{{ t('app.authLoading.eyebrow') }}</p>
      <h1 class="mt-3 mb-2 text-[1.45rem] font-semibold tracking-[-0.04em]">{{ t('app.authLoading.title') }}</h1>
      <p class="m-0 text-muted">{{ t('app.authLoading.description') }}</p>
    </div>
  </section>
  <RouterView v-else-if="isPublicShareRoute" />
  <AuthGate v-else-if="authStore.requiresLogin" />
  <AppShell v-else>
    <div class="app__background-route" :inert="showReelModal || undefined" :aria-hidden="showReelModal ? 'true' : undefined">
      <div
        v-if="authStore.ready && !authStore.statusConfirmed && displayRoute?.meta.shell !== 'reels'"
        class="mb-3 flex items-center justify-between gap-3 rounded-lg border border-border bg-surface px-4 py-2 text-sm"
        role="status"
        data-test="access-status-notice"
      >
        <span>{{ t(authStore.loading ? 'app.authLoading.title' : 'app.accessUnavailable') }}</span>
        <button
          type="button"
          class="btn-ghost shrink-0"
          data-test="access-status-retry"
          :disabled="authStore.loading"
          @click="retryAccessStatus"
        >{{ t('common.retry') }}</button>
      </div>
      <RouterView :key="preserveRouteOnLibraryRecovery ? 'preserved' : libraryRecoveryVersion" :route="displayRoute" />
    </div>
    <div
      v-if="showReelModal"
      ref="reelModalElement"
      class="app__reel-modal-layer"
      role="dialog"
      aria-modal="true"
      :aria-label="t('nav.reels')"
      tabindex="-1"
      @keydown="trapReelModalFocus"
    >
      <ReelsView :key="libraryRecoveryVersion" />
    </div>
    <div v-if="showImageModal" class="app__image-modal-layer" @click.self="closeImageModal">
      <PostView :key="libraryRecoveryVersion" :id="String(route.params.id ?? '')" modal @close="closeImageModal" />
    </div>
  </AppShell>
  <AdminUnlockDialog v-if="authStore.unlockDialogOpen" />
  <RouteLoadRecoveryDialog :recovery="routeLoadRecovery" />
  <MediaLoadNotice />
</template>

<script setup lang="ts">
import { isGalleryReadingRoute, sanitizedGalleryQuery } from './utils/creator-gallery-labels';
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterView, useRoute, useRouter, type RouteLocationNormalizedLoaded } from 'vue-router';

import AppShell from './components/AppShell.vue';
import AdminUnlockDialog from './components/AdminUnlockDialog.vue';
import AuthGate from './components/AuthGate.vue';
import { canAccessRoute, routeAllowsPublicShareAccess, routeLoadRecovery } from './router';
import RouteLoadRecoveryDialog from './components/RouteLoadRecoveryDialog.vue';
import MediaLoadNotice from './components/MediaLoadNotice.vue';
import PostView from './views/PostView.vue';
import ReelsView from './views/ReelsView.vue';
import { useAppStore } from './stores/app';
import { useAuthStore } from './stores/auth';
import { useCollectionsStore } from './stores/collections';
import { useExploreStore } from './stores/explore';
import { useLikesStore } from './stores/likes';
import { useFoldersStore } from './stores/folders';
import { useCreatorReadingStore } from './stores/creator-reading';
import { clearVideoStoryboardCache } from './composables/useVideoStoryboard';
import { useFeedStore } from './stores/feed';
import { useMomentsStore } from './stores/moments';
import { usePlacesStore } from './stores/places';
import { useReelsStore } from './stores/reels';
import { useTrashStore } from './stores/trash';
import { useViewerStore } from './stores/viewer';
import { useWorkTagsStore } from './stores/work-tags';
import { useSmartCollectionsStore } from './stores/smart-collections';

type ActiveModalKind = 'reel' | 'image' | 'canonical-work' | null;

const { t } = useI18n();
const appStore = useAppStore();
const authStore = useAuthStore();
const collectionsStore = useCollectionsStore();
const exploreStore = useExploreStore();
const feedStore = useFeedStore();
const likesStore = useLikesStore();
const foldersStore = useFoldersStore();
const momentsStore = useMomentsStore();
const reelsStore = useReelsStore();
const route = useRoute();
const router = useRouter();
const trashStore = useTrashStore();
const viewerStore = useViewerStore();
let lockedScrollX = 0;
let lockedScrollY = 0;
let lockedBackgroundPath: string | null = null;
let lockedBackgroundKind: ActiveModalKind = null;
let modalScrollLocked = false;
let isUnmounted = false;
let focusRestoreFrame = 0;
let clearBackgroundFrame = 0;
const reelModalElement = ref<HTMLElement | null>(null);
let reelModalOpener: HTMLElement | null = null;
const previousBodyStyles = {
  position: '',
  top: '',
  left: '',
  right: '',
  width: '',
  overflowY: '',
  paddingRight: ''
};

function focusReelModal() {
  const dialog = reelModalElement.value;
  if (!dialog) {
    return;
  }

  (dialog.querySelector<HTMLElement>('.reels-view__close') ?? dialog).focus({ preventScroll: true });
}

function trapReelModalFocus(event: KeyboardEvent) {
  if (event.key !== 'Tab' || !reelModalElement.value) {
    return;
  }

  const focusable = Array.from(
    reelModalElement.value.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden');

  if (!focusable.length) {
    event.preventDefault();
    reelModalElement.value.focus({ preventScroll: true });
    return;
  }

  const first = focusable[0]!;
  const last = focusable[focusable.length - 1]!;
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !reelModalElement.value.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !reelModalElement.value.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}

function resolveDisplayRoute(targetPath: string): RouteLocationNormalizedLoaded | null {
  const resolved = router.resolve(targetPath);
  const resolvedName = resolved.name;
  if (resolvedName === null) {
    return null;
  }

  const { href: _href, name: _ignoredName, ...displayRoute } = resolved;
  return {
    ...displayRoute,
    name: resolvedName
  };
}

const modalBackgroundRoute = computed<RouteLocationNormalizedLoaded | null>(() => {
  if (!appStore.imageModalBackgroundPath) {
    return null;
  }

  return resolveDisplayRoute(appStore.imageModalBackgroundPath);
});
const showImageModal = computed(
  () => route.name === 'image' && modalBackgroundRoute.value !== null && modalBackgroundRoute.value.fullPath !== route.fullPath
);
const reelBackgroundRoute = computed<RouteLocationNormalizedLoaded | null>(() =>
  appStore.reelModalBackgroundPath ? resolveDisplayRoute(appStore.reelModalBackgroundPath) : null
);
const showReelModal = computed(
  () => route.name === 'reels' && route.query.from === 'home' && reelBackgroundRoute.value?.name === 'home'
);
const showCanonicalWorkModal = computed(
  () => route.name === 'canonical-work-gallery' && route.query.media !== undefined
);
const activeModalKind = computed<ActiveModalKind>(() => {
  if (showReelModal.value) {
    return 'reel';
  }
  if (showImageModal.value) {
    return 'image';
  }
  if (showCanonicalWorkModal.value) {
    return 'canonical-work';
  }
  return null;
});
const modalVisible = computed(() => activeModalKind.value !== null);
const isPublicShareRoute = computed(() => routeAllowsPublicShareAccess(route));
const displayRoute = computed<RouteLocationNormalizedLoaded | undefined>(() =>
  showReelModal.value
    ? reelBackgroundRoute.value ?? undefined
    : showImageModal.value
      ? modalBackgroundRoute.value ?? undefined
      : route
);
const showAuthLoading = computed(() => !authStore.ready && authStore.loading);

async function retryAccessStatus() {
  try {
    await authStore.initialize(true);
  } catch {
    // Keep the generic notice available without exposing the server error.
  }
}

function resolveLockedBackgroundPath(kind: ActiveModalKind): string | null {
  if (kind === 'reel') {
    return appStore.reelModalBackgroundPath;
  }
  if (kind === 'image') {
    return appStore.imageModalBackgroundPath;
  }
  if (kind === 'canonical-work') {
    return route.path;
  }
  return null;
}

function shouldRestoreLockedScroll(): boolean {
  if (lockedBackgroundPath === null) {
    return true;
  }
  if (lockedBackgroundKind === 'canonical-work') {
    return route.name === 'canonical-work-gallery' && route.path === lockedBackgroundPath;
  }
  return route.fullPath === lockedBackgroundPath;
}

function resetProtectedState() {
  clearVideoStoryboardCache();
  useCreatorReadingStore().invalidate();
  unlockModalScroll({ restoreScroll: false });
  appStore.resetProtectedState();
  feedStore.resetForRebuild();
  foldersStore.resetForRebuild();
  likesStore.resetForRebuild();
  collectionsStore.resetForRebuild();
  momentsStore.resetForRebuild();
  usePlacesStore().reset();
  reelsStore.reset();
  exploreStore.reset();
  trashStore.reset();
  viewerStore.reset();
  useWorkTagsStore().reset();
  useSmartCollectionsStore().reset();
}

async function loadProtectedState(force = false) {
  const tasks: Array<Promise<unknown>> = [appStore.ensureStatus(force), foldersStore.fetchFolders(force)];

  if (!authStore.isAdmin) {
    useSmartCollectionsStore().reset();
  }

  if (authStore.canUseSavedItems) {
    tasks.push(likesStore.initialize(force));
    tasks.push(collectionsStore.initialize(force));
  } else {
    likesStore.resetForRebuild();
    collectionsStore.resetForRebuild();
  }

  await Promise.all(tasks);
}

function lockModalScroll(kind: ActiveModalKind) {
  if (modalScrollLocked) {
    return;
  }

  lockedScrollX = window.scrollX;
  lockedScrollY = window.scrollY;
  lockedBackgroundKind = kind;
  lockedBackgroundPath = resolveLockedBackgroundPath(kind);

  previousBodyStyles.position = document.body.style.position;
  previousBodyStyles.top = document.body.style.top;
  previousBodyStyles.left = document.body.style.left;
  previousBodyStyles.right = document.body.style.right;
  previousBodyStyles.width = document.body.style.width;
  previousBodyStyles.overflowY = document.body.style.overflowY;
  previousBodyStyles.paddingRight = document.body.style.paddingRight;

  // A stable root gutter also reserves space for the fixed body. Only older
  // browsers without that gutter need the manual scrollbar compensation.
  const stableGutter = getComputedStyle(document.documentElement).scrollbarGutter?.includes('stable');
  const scrollbarWidth = stableGutter ? 0 : Math.max(0, window.innerWidth - document.documentElement.clientWidth);

  document.body.style.position = 'fixed';
  document.body.style.top = `-${lockedScrollY}px`;
  document.body.style.left = `-${lockedScrollX}px`;
  document.body.style.right = '0';
  document.body.style.width = '100%';
  document.body.style.overflowY = 'hidden';

  if (scrollbarWidth > 0) {
    document.body.style.paddingRight = `${scrollbarWidth}px`;
  }

  modalScrollLocked = true;
}

function resetLockedModalScroll(kind: ActiveModalKind) {
  if (!modalScrollLocked) {
    lockModalScroll(kind);
    return;
  }

  // Modal-to-modal transitions (e.g. Home Reel overlay -> WorkGalleryView?media=...)
  // must drop the previous route's scroll offset so Home scroll never leaks onto
  // the newly mounted background route.
  lockedScrollX = 0;
  lockedScrollY = 0;
  lockedBackgroundKind = kind;
  lockedBackgroundPath = resolveLockedBackgroundPath(kind);
  document.body.style.top = '0px';
  document.body.style.left = '0px';
}

function unlockModalScroll(options: { restoreScroll?: boolean } = {}) {
  if (!modalScrollLocked) {
    return;
  }

  const restoreScroll = (options.restoreScroll ?? true) && shouldRestoreLockedScroll();
  const scrollX = lockedScrollX;
  const scrollY = lockedScrollY;

  document.body.style.position = previousBodyStyles.position;
  document.body.style.top = previousBodyStyles.top;
  document.body.style.left = previousBodyStyles.left;
  document.body.style.right = previousBodyStyles.right;
  document.body.style.width = previousBodyStyles.width;
  document.body.style.overflowY = previousBodyStyles.overflowY;
  document.body.style.paddingRight = previousBodyStyles.paddingRight;

  lockedScrollX = 0;
  lockedScrollY = 0;
  lockedBackgroundPath = null;
  lockedBackgroundKind = null;
  modalScrollLocked = false;

  if (restoreScroll) {
    window.scrollTo(scrollX, scrollY);
  }
}

function refreshVisibleScanStatus() {
  if (authStore.accessGranted && !isPublicShareRoute.value) {
    appStore.refreshVisibleScanStatus();
  }
}

onMounted(() => {
  window.addEventListener('focus', refreshVisibleScanStatus);
  document.addEventListener('visibilitychange', refreshVisibleScanStatus);
});

onUnmounted(() => {
  isUnmounted = true;
  if (focusRestoreFrame) {
    cancelAnimationFrame(focusRestoreFrame);
    focusRestoreFrame = 0;
  }
  if (clearBackgroundFrame) {
    cancelAnimationFrame(clearBackgroundFrame);
    clearBackgroundFrame = 0;
  }
  window.removeEventListener('focus', refreshVisibleScanStatus);
  document.removeEventListener('visibilitychange', refreshVisibleScanStatus);
  unlockModalScroll({ restoreScroll: false });
  appStore.stopStatsPolling();
});

watch(
  () => authStore.defaultLocale,
  (defaultLocale) => {
    appStore.syncLocaleFromAuthStatus(defaultLocale);
  },
  {
    immediate: true
  }
);

watch(
  () => [appStore.stats?.folders, appStore.stats?.scan.lastCompletedScan?.id, appStore.isLibraryUnavailable] as const,
  async (values, previous) => {
    // Initial stats establish the baseline; the concurrently running list is
    // already fetching that baseline. Only subsequent business changes refresh.
    if (!previous || previous[0] === undefined || appStore.isLibraryUnavailable
      || values.every((value, index) => value === previous[index])) {
      return;
    }

    await foldersStore.fetchFolders(true);
  }
);

const libraryRecoveryVersion = ref(0);
const preserveRouteOnLibraryRecovery = computed(() =>
  displayRoute.value?.name === 'settings' ||
  displayRoute.value?.name === 'archive-catalog' ||
  displayRoute.value?.name === 'work-tags' ||
  Boolean(displayRoute.value?.matched.some((record) => record.name === 'creator-admission'))
);

// P2-06 + M-06: Single-point automatic recovery when library storage returns online
// (isLibraryUnavailable: true -> false AND stats.storage.available === true, ignoring
// resetProtectedState() stats=null transitions during auth switches). Pre-flush ensures
// stuck views unmount before their post-watchers run while preserving stateful admin workspaces.
watch(
  () => appStore.isLibraryUnavailable,
  (unavailable, wasUnavailable) => {
    if (
      wasUnavailable !== true ||
      unavailable !== false ||
      appStore.stats?.storage.available !== true
    ) {
      return;
    }
    clearVideoStoryboardCache();
    useCreatorReadingStore().invalidate();
    if (feedStore.error) feedStore.resetForRebuild();
    if (reelsStore.error) reelsStore.reset();
    if (exploreStore.error || exploreStore.searchError) exploreStore.reset();
    if (viewerStore.error) viewerStore.reset();
    const placesStore = usePlacesStore();
    if (placesStore.listError || placesStore.placeError) placesStore.reset();
    if (authStore.canUseSavedItems) {
      if (!likesStore.initialized || likesStore.error) {
        void likesStore.initialize(true);
      }
      if (!collectionsStore.initialized || collectionsStore.error) {
        void collectionsStore.initialize(true);
      }
    }
    libraryRecoveryVersion.value += 1;
  }
);

// E05: Clear storyboard caches when a scan completes (skipping initial stats hydration)
// so files reconciled/moved on disk fetch fresh storyboard manifests without stale 409 sheets.
watch(
  () => [Boolean(appStore.stats), appStore.stats?.scan.lastCompletedScan?.id ?? null] as const,
  ([hasStats, nextScanId], previous) => {
    if (!hasStats || !previous?.[0]) {
      return;
    }
    if (nextScanId !== null && nextScanId !== previous[1]) {
      clearVideoStoryboardCache();
    }
  }
);

watch(() => [appStore.stats?.indexedPosts, appStore.stats?.scan.lastCompletedScan?.id, authStore.role, authStore.authenticated] as const, (values, previous) => {
  if (!previous || values.every((value, index) => value === previous[index])) return;
  if (previous[0] === undefined && values[2] === previous[2] && values[3] === previous[3]) return;
  useCreatorReadingStore().invalidate();
});

watch(
  () => [authStore.accessGranted, authStore.likesMode, authStore.role, authStore.authenticated, authStore.canAccessSettings] as const,
  async ([accessGranted, likesMode, role, authenticated, adminStats], previous) => {
    const hadAccess = previous?.[0] ?? false;
    const previousLikesMode = previous?.[1] ?? null;

    if (!accessGranted) {
      resetProtectedState();
      return;
    }

    const identityChanged = hadAccess && (role !== previous?.[2] || authenticated !== previous?.[3] || adminStats !== previous?.[4]);
    if (identityChanged) resetProtectedState();
    if (!hadAccess || !appStore.stats || likesMode !== previousLikesMode || identityChanged) {
      await loadProtectedState(Boolean(hadAccess));
      if (authStore.accessGranted && !isPublicShareRoute.value) {
        appStore.startStatsPolling();
      }
    }
  },
  {
    immediate: true
  }
);

watch(isPublicShareRoute, async (publicShare) => {
  if (publicShare) {
    appStore.stopStatsPolling();
  } else {
    // Let Home start its foreground status read so a failure still offers a manual retry.
    await nextTick();
    if (!isUnmounted) refreshVisibleScanStatus();
  }
});

watch(
  () => authStore.canAccessSettings,
  () => {
    appStore.resetScanCapability();
    refreshVisibleScanStatus();
  }
);

watch(
  () =>
    [
      route.fullPath,
      authStore.ready,
      authStore.capabilities.canAccessSettings,
      authStore.capabilities.canDeleteMedia,
      authStore.capabilities.canUseSharedLikes,
      authStore.capabilities.canUseLocalFavorites,
      authStore.capabilities.canUseSharedCollections,
      authStore.capabilities.canUseLocalCollections
    ] as const,
  async () => {
    if (!authStore.ready) {
      return;
    }

    if (isGalleryReadingRoute(route.name)) {
      const query = sanitizedGalleryQuery(route.query, authStore.isAdmin);
      if (JSON.stringify(query) !== JSON.stringify(route.query)) {
        await router.replace({ path: route.path, query, hash: route.hash });
        return;
      }
    }

    if (canAccessRoute(route)) {
      return;
    }

    await router.replace({ name: 'home' });
  },
  {
    immediate: true
  }
);

watch(
  showReelModal,
  async (isVisible, wasVisible) => {
    if (isVisible) {
      reelModalOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      await nextTick();
      if (!isUnmounted && showReelModal.value) {
        focusReelModal();
      }
      return;
    }

    if (!wasVisible) {
      return;
    }

    const opener = reelModalOpener;
    reelModalOpener = null;
    await nextTick();
    if (isUnmounted) {
      return;
    }
    if (focusRestoreFrame) {
      cancelAnimationFrame(focusRestoreFrame);
    }
    focusRestoreFrame = requestAnimationFrame(() => {
      focusRestoreFrame = 0;
      if (isUnmounted || route.name !== 'home') {
        return;
      }

      const target = opener?.isConnected
        ? opener
        : document.querySelector<HTMLElement>(
            '.app__background-route .feed-card__video-shell[role="button"], .app__background-route button:not([disabled]), .sidebar a[href="/"]'
          );
      target?.focus({ preventScroll: true });
    });
  },
  { flush: 'sync' }
);

watch(
  () => route.name,
  (name) => {
    if (name !== 'home' && name !== 'reels') {
      appStore.clearReelModalBackground();
    }
  }
);

watch(
  activeModalKind,
  async (kind, previousKind) => {
    if (kind !== null) {
      if (previousKind && previousKind !== kind) {
        if (route.name !== 'home' && route.name !== 'reels') {
          appStore.clearReelModalBackground();
        }
        if (route.name !== 'image') {
          appStore.clearImageModalBackground();
        }
        resetLockedModalScroll(kind);
      } else {
        lockModalScroll(kind);
      }
      return;
    }

    if (!previousKind) {
      return;
    }

    await nextTick();
    if (isUnmounted || modalVisible.value) {
      return;
    }
    unlockModalScroll();

    if (clearBackgroundFrame) {
      cancelAnimationFrame(clearBackgroundFrame);
    }
    clearBackgroundFrame = requestAnimationFrame(() => {
      clearBackgroundFrame = 0;
      if (isUnmounted) {
        return;
      }
      if (route.name !== 'image') {
        appStore.clearImageModalBackground();
      }
      // Keep the Reel background while on Home so Forward navigation re-opens the overlay.
      if (route.name !== 'home' && route.name !== 'reels') {
        appStore.clearReelModalBackground();
      }
    });
  },
  {
    immediate: true
  }
);

// Keep each post in history for Back/Forward. Only an observed transition
// from the mounted search results establishes a multi-entry Close target.
let searchEntry: { path: string; position: number } | null = null;
watch(router.currentRoute, (to, from) => {
  const { back, current, position } = router.options.history.state;
  if (to.name !== 'image' || current !== to.fullPath || typeof position !== 'number' ||
      !Number.isSafeInteger(position) || position < 1) {
    searchEntry = null;
  } else if (from.name === 'explore' && from.fullPath === appStore.imageModalBackgroundPath &&
      back === from.fullPath && exploreStore.searchItems.length > 0) {
    searchEntry = { path: from.fullPath, position: position - 1 };
  } else if (searchEntry && (position <= searchEntry.position ||
      position - searchEntry.position >= window.history.length ||
      searchEntry.path !== appStore.imageModalBackgroundPath)) {
    // Once evicted, the list cannot be reached by going back. Forward
    // entries still count toward history.length after the user goes Back.
    searchEntry = null;
  }
});

async function closeImageModal() {
  const targetPath = appStore.imageModalBackgroundPath ?? '/';
  const fromSearch = modalBackgroundRoute.value?.name === 'explore' && exploreStore.searchItems.length > 0;
  const { back, current, position } = router.options.history.state;
  if (route.query.context === 'work' && back === targetPath) {
    router.back();
    return;
  }
  if (fromSearch && searchEntry?.path === targetPath && current === route.fullPath && typeof position === 'number') {
    const distance = position - searchEntry.position;
    if (Number.isSafeInteger(distance) && distance < window.history.length &&
        (distance > 1 || (distance === 1 && back === targetPath))) {
      router.go(-distance);
      return;
    }
  }
  await router.replace(targetPath);
}
</script>

<style scoped>
/* The wrapper has no layout box: Home retains its DOM and exact geometry
   while inert keeps its controls outside the modal's focus/navigation tree. */
.app__background-route {
  display: contents;
}

.app__reel-modal-layer {
  position: fixed;
  inset: 0;
  /* Full-viewport Home viewer: cover the mounted Home sidebar without
     unmounting Home or changing the standalone Reels page. */
  z-index: 45;
  height: 100dvh;
  overflow: hidden;
  background: var(--bg);
  container-type: size;
  overscroll-behavior: contain;
}

.app__reel-modal-layer :deep(.reels-view) {
  height: 100%;
}

.app__image-modal-layer {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
  min-height: 100dvh;
  overflow: hidden;
  background: rgba(0, 0, 0, 0.72);
  overscroll-behavior: contain;
}
</style>
