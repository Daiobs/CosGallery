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
    <RouterView :route="displayRoute" />
    <div v-if="showImageModal" class="app__image-modal-layer" @click.self="closeImageModal">
      <PostView :id="String(route.params.id ?? '')" modal @close="closeImageModal" />
    </div>
  </AppShell>
  <AdminUnlockDialog v-if="authStore.unlockDialogOpen" />
  <RouteLoadRecoveryDialog :recovery="routeLoadRecovery" />
  <MediaLoadNotice />
</template>

<script setup lang="ts">
import { isGalleryReadingRoute, sanitizedGalleryQuery } from './utils/creator-gallery-labels';
import { computed, nextTick, onUnmounted, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterView, useRoute, useRouter, type RouteLocationNormalizedLoaded } from 'vue-router';

import AppShell from './components/AppShell.vue';
import AdminUnlockDialog from './components/AdminUnlockDialog.vue';
import AuthGate from './components/AuthGate.vue';
import { canAccessRoute, routeAllowsPublicShareAccess, routeLoadRecovery } from './router';
import RouteLoadRecoveryDialog from './components/RouteLoadRecoveryDialog.vue';
import MediaLoadNotice from './components/MediaLoadNotice.vue';
import PostView from './views/PostView.vue';
import { useAppStore } from './stores/app';
import { useAuthStore } from './stores/auth';
import { useCollectionsStore } from './stores/collections';
import { useExploreStore } from './stores/explore';
import { useLikesStore } from './stores/likes';
import { useFoldersStore } from './stores/folders';
import { useCreatorReadingStore } from './stores/creator-reading';
import { useFeedStore } from './stores/feed';
import { useMomentsStore } from './stores/moments';
import { useReelsStore } from './stores/reels';
import { useTrashStore } from './stores/trash';
import { useViewerStore } from './stores/viewer';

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
let modalScrollLocked = false;
const previousBodyStyles = {
  position: '',
  top: '',
  left: '',
  right: '',
  width: '',
  overflowY: '',
  paddingRight: ''
};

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
const modalVisible = computed(() => showImageModal.value || (route.name === 'canonical-work-gallery' && route.query.media !== undefined));
const isPublicShareRoute = computed(() => routeAllowsPublicShareAccess(route));
const displayRoute = computed<RouteLocationNormalizedLoaded | undefined>(() =>
  showImageModal.value ? modalBackgroundRoute.value ?? undefined : route
);
const showAuthLoading = computed(() => !authStore.ready && authStore.loading);

function resetProtectedState() {
  useCreatorReadingStore().invalidate();
  unlockModalScroll();
  appStore.resetProtectedState();
  feedStore.resetForRebuild();
  foldersStore.resetForRebuild();
  likesStore.resetForRebuild();
  collectionsStore.resetForRebuild();
  momentsStore.resetForRebuild();
  reelsStore.reset();
  exploreStore.reset();
  trashStore.reset();
  viewerStore.reset();
}

async function loadProtectedState(force = false) {
  const tasks: Array<Promise<unknown>> = [appStore.ensureStatus(force), foldersStore.fetchFolders(force)];

  if (authStore.canUseSavedItems) {
    tasks.push(likesStore.initialize(force));
    tasks.push(collectionsStore.initialize(force));
  } else {
    likesStore.resetForRebuild();
    collectionsStore.resetForRebuild();
  }

  await Promise.all(tasks);
}

function lockModalScroll() {
  if (modalScrollLocked) {
    return;
  }

  lockedScrollX = window.scrollX;
  lockedScrollY = window.scrollY;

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

function unlockModalScroll() {
  if (!modalScrollLocked) {
    return;
  }

  document.body.style.position = previousBodyStyles.position;
  document.body.style.top = previousBodyStyles.top;
  document.body.style.left = previousBodyStyles.left;
  document.body.style.right = previousBodyStyles.right;
  document.body.style.width = previousBodyStyles.width;
  document.body.style.overflowY = previousBodyStyles.overflowY;
  document.body.style.paddingRight = previousBodyStyles.paddingRight;
  window.scrollTo(lockedScrollX, lockedScrollY);

  modalScrollLocked = false;
}

onUnmounted(() => {
  unlockModalScroll();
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
    }
  },
  {
    immediate: true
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
  modalVisible,
  async (isVisible, wasVisible) => {
    if (isVisible) {
      lockModalScroll();
      return;
    }

    if (!wasVisible) {
      return;
    }

    await nextTick();
    if (modalVisible.value) return;
    unlockModalScroll();

    requestAnimationFrame(() => {
      if (route.name !== 'image') {
        appStore.clearImageModalBackground();
      }
    });
  },
  {
    immediate: true
  }
);

async function closeImageModal() {
  const targetPath = appStore.imageModalBackgroundPath ?? '/';
  // The work viewer adds one history entry; its media changes only replace that entry.
  // Pop it on close instead of leaving a duplicate gallery entry behind.
  if (route.query.context === 'work' && router.options.history.state.back === targetPath) {
    router.back();
    return;
  }
  await router.replace(targetPath);
}
</script>

<style scoped>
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
