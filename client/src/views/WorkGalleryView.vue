<template>
  <section class="work-gallery" :aria-busy="loading">
    <RouterLink class="work-gallery__back" :to="backRoute">
      {{ t('workGallery.backToCreator', { name: creatorName }) }}
    </RouterLink>
    <div v-if="appStore.isLibraryUnavailable" class="card work-gallery__state" role="alert">
      <h1>{{ t('workGallery.storageUnavailable') }}</h1>
      <p>{{ appStore.libraryUnavailableReason }}</p>
    </div>
    <div v-else-if="loading" class="card work-gallery__state" role="status">{{ t('workGallery.loading') }}</div>
    <div v-else-if="error" class="card work-gallery__state" role="alert">
      <h1>{{ t('workGallery.loadFailed') }}</h1>
      <p>{{ error }}</p>
      <button type="button" class="btn" @click="loadWork">{{ t('workGallery.retry') }}</button>
    </div>
    <template v-else-if="work">
      <header class="work-gallery__header">
        <div class="work-gallery__header-row">
          <div class="min-w-0 flex-1">
            <p class="work-gallery__creator">{{ creatorName }}</p>
            <h1>{{ workTitle(work) }}</h1>
            <p class="work-gallery__counts">{{ t('workGallery.counts', { images: imageCount, videos: videoCount, total: mediaItems.length }) }}</p>
            <WorkTagBar
              :work-id="resolvedWorkId"
              :tags="work.workTags ?? []"
              :can-edit="authStore.canManageLibrary"
              @updated="handleWorkTagsUpdated"
            />
          </div>
          <div class="work-gallery__header-controls">
            <div
              class="work-gallery__view-switch"
              role="group"
              :aria-label="t('workGallery.viewModeLabel')"
              data-test="work-view-mode-switcher"
            >
              <button
                type="button"
                class="work-gallery__view-btn"
                :class="{ 'work-gallery__view-btn--active': viewMode === 'grid' }"
                :aria-pressed="viewMode === 'grid'"
                data-test="work-view-mode-grid"
                @click="setViewMode('grid')"
              >
                {{ t('workGallery.viewModeGrid') }}
              </button>
              <button
                type="button"
                class="work-gallery__view-btn"
                :class="{ 'work-gallery__view-btn--active': viewMode === 'reader' }"
                :aria-pressed="viewMode === 'reader'"
                data-test="work-view-mode-reader"
                @click="setViewMode('reader')"
              >
                {{ t('workGallery.viewModeReader') }}
              </button>
            </div>
            <div
              v-if="authStore.canUseSavedItems || canTrashCanonicalWork"
              class="work-gallery__actions"
              data-test="work-gallery-actions"
            >
            <button
              v-if="authStore.canUseSavedItems"
              class="work-gallery__action-btn"
              :class="{ 'work-gallery__action-btn--liked': likesStore.isLiked(work.id) }"
              type="button"
              data-test="work-gallery-like"
              :aria-label="likesStore.toggleAriaLabel(likesStore.isLiked(work.id))"
              :aria-pressed="likesStore.isLiked(work.id)"
              :title="likesStore.toggleAriaLabel(likesStore.isLiked(work.id))"
              :disabled="likesStore.isPending(work.id)"
              @click="toggleWorkLike"
            >
              <span
                :class="[likesStore.isLiked(work.id) ? 'i-fluent-heart-20-filled text-[#ff3040]' : 'i-fluent-heart-20-regular', 'h-5 w-5']"
                aria-hidden="true"
              />
            </button>
            <CollectionBookmark
              v-if="authStore.canUseSavedItems"
              :item="work"
              placement="viewer"
            />
            <div v-if="canTrashCanonicalWork" ref="moreMenuRef" class="relative">
              <button
                class="work-gallery__action-btn"
                type="button"
                data-test="work-gallery-more"
                aria-haspopup="menu"
                :aria-expanded="moreMenuOpen"
                :aria-label="t('workGallery.moreActions')"
                :title="t('workGallery.moreActions')"
                @click="moreMenuOpen = !moreMenuOpen"
              >
                <span aria-hidden="true">···</span>
              </button>
              <div
                v-if="moreMenuOpen"
                role="menu"
                class="work-gallery__menu"
                data-test="work-gallery-menu"
              >
                <button
                  type="button"
                  role="menuitem"
                  class="work-gallery__menu-item work-gallery__menu-item--danger"
                  data-test="work-gallery-trash-work"
                  @click="openWorkRemoval"
                >
                  {{ t('workRemoval.trash.confirm') }}
                </button>
              </div>
            </div>
          </div>
          </div>
        </div>
        <div
          v-if="viewMode === 'reader' && mediaItems.length > 0"
          class="work-gallery__reader-bar"
          role="toolbar"
          :aria-label="t('workGallery.readerControlsLabel')"
          data-test="reader-header-controls"
        >
          <div class="work-gallery__reader-group" role="group" :aria-label="t('workGallery.readerWidthLabel')">
            <button
              v-for="option in READER_WIDTH_OPTIONS"
              :key="option.value"
              type="button"
              class="work-gallery__reader-btn"
              :class="{ 'work-gallery__reader-btn--active': readerWidth === option.value }"
              :aria-pressed="readerWidth === option.value"
              :data-test="`reader-width-${option.value}`"
              @click="handleSelectReaderWidth(option.value)"
            >
              {{ t(option.labelKey) }}
            </button>
          </div>
          <button
            v-if="canToggleOriginal"
            type="button"
            class="work-gallery__reader-btn"
            :class="{ 'work-gallery__reader-btn--active': readerOriginalQuality }"
            :aria-pressed="readerOriginalQuality"
            :title="t('workGallery.readerOriginalTitle')"
            data-test="reader-original-toggle"
            @click="toggleReaderOriginal"
          >
            {{ t('workGallery.readerOriginal') }}
          </button>
        </div>
        <p
          v-if="likesStore.actionError(work.id)"
          role="alert"
          data-test="work-gallery-like-error"
          class="mt-2 mb-0 text-sm text-[#b42318]"
        >
          {{ likesStore.actionError(work.id) }}
        </p>
      </header>
      <div v-if="mediaItems.length === 0" class="card work-gallery__state" role="alert">
        {{ t('workGallery.empty') }}
      </div>
      <WorkReaderStream
        v-else-if="viewMode === 'reader'"
        ref="readerStreamRef"
        :post-id="work.id"
        :items="mediaItems"
        :background-path="backgroundPath"
        :creator-id="canonicalId"
        :volume-online="volumeOnline"
        :original-quality="readerOriginalQuality"
        :can-toggle-original="canToggleOriginal"
        :modal-open="readerModalOpen"
        :reading-role="readingProgressRole"
        @toggle-original="toggleReaderOriginal"
      />
      <div
        v-else
        ref="gridElement"
        class="work-gallery__grid"
        :class="{ 'work-gallery__grid--justified': isJustified }"
        :style="virtualGridStyle"
        :aria-label="t('workGallery.mediaList')"
      >
        <WorkMediaCard
          v-for="entry in visibleMediaEntries"
          :key="entry.item.imageId"
          :item="entry.item"
          :ordinal="entry.index + 1"
          :post-id="work.id"
          :background-path="backgroundPath"
          :creator-id="canonicalId"
          :justified="isJustified"
          :style="isJustified ? justifiedTileStyles[entry.index] : undefined"
        />
      </div>
    </template>
    <div v-if="showMedia" class="work-gallery__viewer" @click.self="closeMedia">
      <PostView v-if="work && !loading && !error" :id="postId" :authorized-work="work" modal @close="closeMedia" @updated-work="work = $event" @removed-work="loadWork" />
      <div v-else class="card work-gallery__state" role="alert">
        <p>{{ error || t('workGallery.loading') }}</p>
        <button type="button" class="btn" @click="closeMedia">{{ t('workGallery.backToGallery') }}</button>
      </div>
    </div>
    <WorkRemovalDialog
      v-if="removalOpen && canTrashCanonicalWork && work && canonicalId !== null && typeof work.canonicalWorkId === 'number'"
      :work-id="work.canonicalWorkId"
      :creator-id="canonicalId"
      mode="trash"
      @close="handleWorkRemovalDialogClose"
      @changed="handleCanonicalWorkRemoved"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, isReactive, markRaw, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink, useRoute, useRouter } from 'vue-router';

import { fetchCanonicalCreator, fetchCanonicalCreatorWork, fetchImage, fetchFolder } from '../api/gallery';
import type { WorkRemovalResult } from '../api/work-removal';
import { RequestError } from '../api/http';
import { useJustifiedAlbumGridPreference } from '../composables/useJustifiedAlbumGridPreference';
import { useWorkViewModePreference, type WorkReaderWidth } from '../composables/useWorkViewModePreference';
import CollectionBookmark from '../components/CollectionBookmark.vue';
import WorkMediaCard from '../components/WorkMediaCard.vue';
import WorkReaderStream from '../components/WorkReaderStream.vue';
import WorkRemovalDialog from '../components/WorkRemovalDialog.vue';
import WorkTagBar from '../components/WorkTagBar.vue';
import PostView from './PostView.vue';
import { useAuthStore } from '../stores/auth';
import { useAppStore } from '../stores/app';
import { useFoldersStore } from '../stores/folders';
import { useLikesStore } from '../stores/likes';
import { useCreatorReadingStore } from '../stores/creator-reading';
import type { ImageDetail, WorkTagChip } from '../types/api';
import { justifiedRowLayout } from '../utils/justified-grid';
import { refreshLibraryAfterRemoval } from '../utils/refresh-library';
import { READER_WIDTH_OPTIONS } from '../utils/work-reader-layout';
import { resolveReadingProgressRole } from '../utils/work-reading-progress';
import { canonicalCreatorRoute, canonicalWorkGalleryRoute, libraryReadingQuery, orderedMediaItems, parsePositiveId, workTitle } from '../utils/work-gallery';

const props = defineProps<{ slug?: string; creatorId?: string; postId: string }>();
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const appStore = useAppStore();
const foldersStore = useFoldersStore();
const authStore = useAuthStore();
const likesStore = useLikesStore();
const reading = useCreatorReadingStore();
// Independent page state keeps the background DOM and thumbnails alive while PostView uses the viewer store.
const work = shallowRef<ImageDetail | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
const canonicalCreatorName = ref<string | null>(null);
const moreMenuOpen = ref(false);
const moreMenuRef = ref<HTMLElement | null>(null);
const removalOpen = ref(false);
const pendingRemovalRefresh = ref(false);
let navigatingAfterRemoval = false;
let unmounted = false;
let loadToken = 0;
let nameToken = 0;
const VIRTUALIZE_ITEM_THRESHOLD = 60;
const VIRTUALIZE_OVERSCAN_PX = 900;

function resolveFixedGridColumns(viewportWidth: number): number {
  if (viewportWidth >= 1600) return 6;
  if (viewportWidth >= 1280) return 5;
  if (viewportWidth >= 1024) return 4;
  if (viewportWidth >= 640) return 3;
  return 2;
}

const mediaItems = computed(() => orderedMediaItems(work.value?.mediaItems));
const { enabled: justifiedEnabled } = useJustifiedAlbumGridPreference();
const { viewMode, readerWidth, setViewMode, setReaderWidth } = useWorkViewModePreference();
const readingProgressRole = computed(() => resolveReadingProgressRole(authStore));
const readerStreamRef = ref<InstanceType<typeof WorkReaderStream> | null>(null);
const readerOriginalQuality = ref(false);
const volumeOnline = computed(() => work.value?.volume?.online !== false);
const hasAvailableOriginalImage = computed(() =>
  mediaItems.value.some(
    (item) =>
      item.mediaType === 'image' &&
      typeof item.originalUrl === 'string' &&
      item.originalUrl.trim().length > 0
  )
);
const canToggleOriginal = computed(() => volumeOnline.value && hasAvailableOriginalImage.value);

function handleSelectReaderWidth(preset: WorkReaderWidth) {
  if (readerStreamRef.value) {
    readerStreamRef.value.selectWidth(preset);
    return;
  }
  setReaderWidth(preset);
}

function toggleReaderOriginal() {
  if (!canToggleOriginal.value) return;
  readerOriginalQuality.value = !readerOriginalQuality.value;
}
const gridElement = ref<HTMLElement | null>(null);
const measuredGridWidth = ref<number | null>(null);
const gridWidth = computed(() => measuredGridWidth.value ?? 0);
const gridTop = ref(0);
const windowWidth = ref(typeof window === 'undefined' ? 0 : window.innerWidth);
const viewportHeight = ref(typeof window === 'undefined' ? 800 : window.innerHeight);
const scrollY = ref(typeof window === 'undefined' ? 0 : window.scrollY);
const isJustified = computed(() => justifiedEnabled.value && gridWidth.value > 0);
const isVirtualized = computed(() => gridWidth.value > 0 && mediaItems.value.length > VIRTUALIZE_ITEM_THRESHOLD);
const justifiedLayout = computed(() => {
  if (!isJustified.value) return { tiles: [], rows: [], totalHeight: 0 };
  const target = Math.max(112, Math.min(220, gridWidth.value / 3.5));
  return justifiedRowLayout(mediaItems.value, gridWidth.value, target, 4);
});
const justifiedTileStyles = computed(() =>
  justifiedLayout.value.tiles.map((tile) => ({ width: `${tile.width}px`, height: `${tile.height}px` }))
);

const virtualWindow = computed(() => {
  const total = mediaItems.value.length;
  if (!isVirtualized.value || total === 0) {
    return { startIndex: 0, endIndex: total, paddingTop: 0, paddingBottom: 0 };
  }

  const relTop = scrollY.value - gridTop.value;
  const viewTop = relTop - VIRTUALIZE_OVERSCAN_PX;
  const viewBottom = relTop + viewportHeight.value + VIRTUALIZE_OVERSCAN_PX;

  if (isJustified.value) {
    const { rows, totalHeight } = justifiedLayout.value;
    if (rows.length === 0) {
      return { startIndex: 0, endIndex: total, paddingTop: 0, paddingBottom: 0 };
    }

    let low = 0;
    let high = rows.length - 1;
    let startRow = rows.length;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const row = rows[mid]!;
      if (row.top + row.height >= viewTop) {
        startRow = mid;
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }
    if (startRow >= rows.length) startRow = rows.length - 1;

    let endRow = startRow;
    while (endRow < rows.length && rows[endRow]!.top <= viewBottom) {
      endRow += 1;
    }
    if (endRow <= startRow) endRow = Math.min(rows.length, startRow + 1);

    const firstRow = rows[startRow]!;
    const lastRow = rows[endRow - 1]!;
    return {
      startIndex: firstRow.start,
      endIndex: lastRow.end,
      paddingTop: Math.max(0, firstRow.top),
      paddingBottom: Math.max(0, totalHeight - (lastRow.top + lastRow.height))
    };
  }

  const cols = resolveFixedGridColumns(windowWidth.value || gridWidth.value);
  const gap = 1;
  const colWidth = Math.max(1, (gridWidth.value - (cols - 1) * gap) / cols);
  const rowHeight = colWidth * 1.5;
  const rowStride = rowHeight + gap;
  const totalRows = Math.ceil(total / cols);
  const startRow = Math.max(0, Math.min(totalRows - 1, Math.floor(viewTop / rowStride)));
  const endRow = Math.max(startRow + 1, Math.min(totalRows, Math.ceil(viewBottom / rowStride)));

  return {
    startIndex: startRow * cols,
    endIndex: Math.min(total, endRow * cols),
    paddingTop: startRow * rowStride,
    paddingBottom: Math.max(0, (totalRows - endRow) * rowStride)
  };
});

const visibleMediaEntries = computed(() => {
  const items = mediaItems.value;
  // Measure the container before mounting a large album. Retain the full grid fallback for zero-width layouts.
  if (items.length > VIRTUALIZE_ITEM_THRESHOLD && measuredGridWidth.value === null) return [];
  const { startIndex, endIndex } = virtualWindow.value;
  const entries: Array<{ item: (typeof items)[number]; index: number }> = [];
  for (let i = startIndex; i < endIndex; i += 1) {
    entries.push({ item: items[i]!, index: i });
  }
  return entries;
});

const virtualGridStyle = computed(() => {
  if (!isVirtualized.value) return undefined;
  const { paddingTop, paddingBottom } = virtualWindow.value;
  return {
    paddingTop: `${paddingTop}px`,
    paddingBottom: `${paddingBottom}px`
  };
});

let scrollFrame = 0;

function measureGrid() {
  const element = gridElement.value;
  measuredGridWidth.value = element?.clientWidth ?? null;
  if (typeof window !== 'undefined') {
    windowWidth.value = window.innerWidth;
    viewportHeight.value = window.innerHeight;
    scrollY.value = window.scrollY;
    if (element && gridWidth.value > 0) {
      gridTop.value = element.getBoundingClientRect().top + window.scrollY;
    }
  }
}

function scheduleScrollMeasure() {
  if (scrollFrame !== 0) return;
  scrollFrame = window.requestAnimationFrame(() => {
    scrollFrame = 0;
    // App pins the body at the current offset while the Viewer is open. Window scrollY then reads zero.
    if (document.body.style.position !== 'fixed') scrollY.value = window.scrollY;
  });
}

watch(
  gridElement,
  (element, _previous, onCleanup) => {
    if (!element) {
      measuredGridWidth.value = null;
      return;
    }
    measureGrid();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measureGrid);
      observer.observe(element);
    }
    window.addEventListener('resize', measureGrid);
    window.addEventListener('scroll', scheduleScrollMeasure, { passive: true });
    onCleanup(() => {
      observer?.disconnect();
      window.removeEventListener('resize', measureGrid);
      window.removeEventListener('scroll', scheduleScrollMeasure);
      if (scrollFrame !== 0) {
        window.cancelAnimationFrame(scrollFrame);
        scrollFrame = 0;
      }
    });
  },
  { immediate: true, flush: 'post' }
);
const imageCount = computed(() => {
  let count = 0;
  for (const item of mediaItems.value) {
    if (item.mediaType === 'image') count += 1;
  }
  return count;
});
const videoCount = computed(() => mediaItems.value.length - imageCount.value);
const canonicalId = computed(() => props.creatorId ? parsePositiveId(props.creatorId) : null);
const resolvedWorkId = computed(() => {
  const candidate = work.value?.resolvedWorkId ?? work.value?.canonicalWorkId ?? null;
  return typeof candidate === 'number' && candidate > 0 ? candidate : null;
});
const canTrashCanonicalWork = computed(() =>
  Boolean(
    authStore.canDeleteMedia &&
    canonicalId.value !== null &&
    (work.value?.canonicalWorkRemovable ??
      (typeof work.value?.canonicalWorkId === 'number' && work.value.canonicalWorkId > 0))
  )
);
function handleWorkTagsUpdated(nextTags: WorkTagChip[]) {
  if (!work.value) return;
  work.value = {
    ...work.value,
    workTags: nextTags
  };
}
function toggleWorkLike() {
  if (!work.value || !authStore.canUseSavedItems) return;
  void likesStore.toggleLike(work.value);
}
function openWorkRemoval() {
  moreMenuOpen.value = false;
  pendingRemovalRefresh.value = false;
  removalOpen.value = true;
}
function handleWorkRemovalDialogClose() {
  removalOpen.value = false;
  if (pendingRemovalRefresh.value) {
    pendingRemovalRefresh.value = false;
    void loadWork();
  }
}
async function handleCanonicalWorkRemoved(result?: WorkRemovalResult) {
  if (!result || result.state === 'completed') {
    navigatingAfterRemoval = true;
    removalOpen.value = false;
    pendingRemovalRefresh.value = false;
    await refreshLibraryAfterRemoval().catch(() => {});
    if (!unmounted) {
      await router.replace(backRoute.value);
    }
    return;
  }
  // Keep the dialog open for non-completed states (recovery_pending / cleanup_pending / committed / failed)
  // so the user can inspect the exact status and operationId before dismissing.
  pendingRemovalRefresh.value = true;
  void refreshLibraryAfterRemoval().catch(() => {});
}
function onOutsideMoreMenu(event: Event) {
  if (!moreMenuOpen.value) return;
  const target = event.target instanceof Node ? event.target : null;
  if (target && moreMenuRef.value?.contains(target)) return;
  moreMenuOpen.value = false;
}
const creatorName = computed(() => canonicalCreatorName.value || work.value?.folderName || (props.slug ? foldersStore.folderBySlug.get(props.slug)?.name : undefined) || props.slug || '');
const backgroundPath = computed(() => route.name !== 'canonical-work-gallery' ? route.fullPath
  : router.resolve({ path: route.path, query: libraryReadingQuery(route.fullPath) }).fullPath);
const showMedia = computed(() => route.name === 'canonical-work-gallery' && route.query.media !== undefined);
const viewerOpen = computed(() =>
  showMedia.value || (route.name === 'image' && Boolean(appStore.imageModalBackgroundPath))
);
const readerModalOpen = computed(() => viewerOpen.value || removalOpen.value || authStore.unlockDialogOpen);
let closingMedia = false;
async function closeMedia() {
  if (closingMedia || !showMedia.value) return;
  closingMedia = true;
  const target = backgroundPath.value;
  const back = router.options.history.state.back;
  const previous = typeof back === 'string' && back.startsWith('/') && !back.startsWith('//') && !back.includes('\\') ? router.resolve(back) : null;
  const verifiedBackground = previous?.name === 'canonical-work-gallery' && previous.path === route.path
    && previous.query.media === undefined
    && JSON.stringify(libraryReadingQuery(previous.fullPath)) === JSON.stringify(libraryReadingQuery(target));
  if (verifiedBackground) router.back();
  else await router.replace(target);
}
watch(() => route.fullPath, () => { closingMedia = false; });
function onEscape(event: KeyboardEvent) {
  const target = event.target instanceof Element ? event.target : null;
  if (event.defaultPrevented || target?.closest('input, textarea, [contenteditable="true"], [role="dialog"]')) return;
  if (moreMenuOpen.value && event.key === 'Escape') {
    event.preventDefault();
    moreMenuOpen.value = false;
    return;
  }
  if (showMedia.value && event.key === 'Escape') { event.preventDefault(); void closeMedia(); }
}
onMounted(() => {
  window.addEventListener('keydown', onEscape);
  document.addEventListener('pointerdown', onOutsideMoreMenu);
});
const backRoute = computed(() => {
  if (canonicalId.value !== null) {
    const candidate = Array.isArray(route.query.returnTo) ? route.query.returnTo[0] : route.query.returnTo;
    if (typeof candidate === 'string' && new RegExp(`^/(?:library|creators)/${canonicalId.value}(?:\\?|$)`, 'u').test(candidate) && !candidate.includes('\\')) {
      return canonicalCreatorRoute(canonicalId.value, candidate);
    }
    return canonicalCreatorRoute(canonicalId.value, route.fullPath);
  }
  return { name: 'folder', params: { slug: props.slug ?? '' } };
});

// Display data is not ownership evidence. The selected-work endpoint remains authoritative.
async function loadCreatorName(creatorId: number, token: number) {
  const requestToken = ++nameToken;
  const generation = reading.generation;
  canonicalCreatorName.value = null;
  const cached = reading.pages[String(creatorId)]?.creator;
  if (cached?.identityType === 'creator' && cached.id === creatorId && cached.canonicalCreatorId === creatorId) {
    canonicalCreatorName.value = cached.name;
    return;
  }
  const isCurrent = () => token === loadToken && requestToken === nameToken && generation === reading.generation;
  try {
    const { creator } = await fetchCanonicalCreator(creatorId);
    if (!isCurrent()) return;
    if (creator.id !== creatorId || creator.identityType !== 'creator' || creator.canonicalCreatorId !== creatorId) {
      throw new RequestError(t('workGallery.notFound'), 404);
    }
    canonicalCreatorName.value = creator.name;
  } catch (cause) {
    if (!isCurrent()) return;
    // Never downgrade authoritative access/not-found/storage failures into a name fallback.
    if (cause instanceof RequestError && [401, 403, 404, 503].includes(cause.status)) {
      work.value = null;
      error.value = cause.message;
      loading.value = false;
    }
    // An ordinary auxiliary network failure leaves the independently authorized detail usable.
  }
}

async function loadWork() {
  const token = ++loadToken;
  nameToken += 1;
  moreMenuOpen.value = false;
  removalOpen.value = false;
  pendingRemovalRefresh.value = false;
  canonicalCreatorName.value = null;
  work.value = null;
  error.value = null;
  const postId = parsePositiveId(props.postId);
  if (postId === null || (props.creatorId !== undefined && canonicalId.value === null)) {
    error.value = t('workGallery.notFound');
    loading.value = false;
    return;
  }
  if (appStore.isLibraryUnavailable) {
    loading.value = false;
    return;
  }
  loading.value = true;
  try {
    const canonicalCreatorId = canonicalId.value;
    // Start the detail first; a slow display-name request must not gate the media grid/Viewer.
    const detailRequest = canonicalCreatorId === null
      ? fetchImage(postId)
      : fetchCanonicalCreatorWork(canonicalCreatorId, postId);
    if (canonicalCreatorId !== null) void loadCreatorName(canonicalCreatorId, token);
    const detail = await detailRequest;
    if (token !== loadToken || error.value) return;
    // Both legacy Folder routes and canonical creator routes verify ownership.
    if (detail.id !== postId || (canonicalCreatorId === null && detail.folderSlug !== props.slug)) {
      error.value = t('workGallery.notFound');
      return;
    }
    if (!props.creatorId && props.slug && route.query.physical !== '1') {
      const folder = await fetchFolder(props.slug);
      if (token !== loadToken) return;
      if (folder.canonicalCreatorId) {
        await router.replace(canonicalWorkGalleryRoute(folder.canonicalCreatorId, postId));
        return;
      }
    }
    if (detail.mediaItems && !isReactive(detail.mediaItems)) {
      markRaw(detail.mediaItems);
    }
    work.value = detail;
  } catch (cause) {
    if (token === loadToken) error.value = cause instanceof Error ? cause.message : t('workGallery.loadFailed');
  } finally {
    if (token === loadToken) loading.value = false;
  }
}

watch(canToggleOriginal, (available) => {
  if (!available) {
    readerOriginalQuality.value = false;
  }
});
watch(
  () => work.value?.id,
  (nextId, prevId) => {
    if (nextId !== prevId) {
      readerOriginalQuality.value = false;
    }
  }
);
watch(
  [work, canonicalCreatorName, canToggleOriginal, () => likesStore.actionError(work.value?.id ?? 0)],
  () => {
    void nextTick(() => {
      measureGrid();
      readerStreamRef.value?.measureContainer();
    });
  }
);
// Both viewer routes can resize the grid while App pins the background at a negative offset.
watch(viewerOpen, (open) => {
  if (!open) {
    void nextTick(() => measureGrid());
  }
});
watch(
  () => [props.slug, props.creatorId, props.postId] as const,
  () => {
    navigatingAfterRemoval = false;
    void loadWork();
  },
  { immediate: true }
);
watch(() => reading.generation, () => {
  if (navigatingAfterRemoval || removalOpen.value) return;
  if (canonicalId.value !== null && !appStore.isLibraryUnavailable) void loadCreatorName(canonicalId.value, loadToken);
});
watch(() => [authStore.authenticated, authStore.role, appStore.stats?.indexedPosts, appStore.stats?.scan.lastCompletedScan?.id, appStore.isLibraryUnavailable] as const,
  (values, previous) => {
    if (navigatingAfterRemoval) return;
    if (values.every((value, index) => value === previous[index])) return;
    const onlyStatsChanged = values[0] === previous[0] && values[1] === previous[1] && values[4] === previous[4];
    if (previous[2] === undefined && onlyStatsChanged) return;
    if (removalOpen.value && onlyStatsChanged) {
      // Keep the removal dialog open while stats refresh; reload work only after the user closes the dialog.
      pendingRemovalRefresh.value = true;
      return;
    }
    void loadWork();
  });
onBeforeUnmount(() => {
  unmounted = true;
  loadToken += 1;
  nameToken += 1;
  window.removeEventListener('keydown', onEscape);
  document.removeEventListener('pointerdown', onOutsideMoreMenu);
});
</script>

<style scoped>
.work-gallery { width: min(100%, 90rem); margin: 0 auto; padding: 0 0.5rem 2rem; min-width: 0; }
.work-gallery__back { display: inline-flex; margin-bottom: 1.15rem; color: var(--text); font-weight: 600; text-decoration: none; }
.work-gallery__back:hover { color: var(--accent); }
.work-gallery__header { margin-bottom: 1.25rem; overflow-wrap: anywhere; }
.work-gallery__header-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
.work-gallery__header-controls { display: inline-flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; flex-shrink: 0; }
.work-gallery__view-switch { display: inline-flex; align-items: center; gap: 0.15rem; padding: 0.18rem; border-radius: 999px; border: 1px solid var(--border); background: var(--surface-alt); }
.work-gallery__view-btn { border: 0; border-radius: 999px; padding: 0.3rem 0.72rem; background: transparent; color: var(--muted); font-size: 0.82rem; font-weight: 600; cursor: pointer; white-space: nowrap; }
.work-gallery__view-btn:hover { color: var(--text); }
.work-gallery__view-btn--active { background: var(--surface); color: var(--text); box-shadow: 0 1px 3px rgb(0 0 0 / 12%); }
.work-gallery__reader-bar { display: flex; align-items: center; justify-content: flex-end; gap: 0.45rem; flex-wrap: wrap; margin-top: 0.75rem; }
.work-gallery__reader-group { display: inline-flex; align-items: center; gap: 0.15rem; padding: 0.14rem; border-radius: 999px; border: 1px solid var(--border); background: var(--surface-alt); }
.work-gallery__reader-btn { border: 1px solid transparent; border-radius: 999px; padding: 0.26rem 0.68rem; background: transparent; color: var(--muted); font-size: 0.8rem; font-weight: 600; white-space: nowrap; cursor: pointer; }
.work-gallery__reader-btn:hover { color: var(--text); background: var(--surface-hover); }
.work-gallery__reader-bar > .work-gallery__reader-btn { border-color: var(--border); background: var(--surface); color: var(--text); }
.work-gallery__reader-btn--active,
.work-gallery__reader-bar > .work-gallery__reader-btn--active { border-color: var(--accent); background: var(--accent); color: #fff; }
.work-gallery__reader-btn--active:hover,
.work-gallery__reader-bar > .work-gallery__reader-btn--active:hover { background: var(--accent); color: #fff; opacity: 0.92; }
@media (max-width: 639.98px) { .work-gallery__reader-bar { justify-content: flex-start; } }
.work-gallery__actions { display: inline-flex; align-items: center; gap: 0.45rem; flex-shrink: 0; }
.work-gallery__action-btn { display: inline-flex; align-items: center; justify-content: center; width: 2.25rem; height: 2.25rem; border-radius: 999px; border: 1px solid var(--border); background: var(--surface); color: var(--text); cursor: pointer; }
.work-gallery__action-btn:hover:not(:disabled) { background: var(--surface-hover); }
.work-gallery__action-btn:disabled { opacity: 0.45; cursor: wait; }
.work-gallery__menu { position: absolute; right: 0; top: calc(100% + 0.35rem); z-index: 30; min-width: 11rem; padding: 0.3rem; border-radius: 0.75rem; border: 1px solid var(--border); background: var(--surface); box-shadow: 0 10px 28px rgb(0 0 0 / 16%); }
.work-gallery__menu-item { display: block; width: 100%; border: 0; border-radius: 0.5rem; background: transparent; padding: 0.5rem 0.7rem; text-align: left; font-size: 0.86rem; cursor: pointer; color: var(--text); }
.work-gallery__menu-item:hover { background: var(--surface-hover); }
.work-gallery__menu-item--danger { color: #b42318; font-weight: 600; }
.work-gallery__header h1 { margin: 0.4rem 0 0.7rem; font-size: clamp(1.15rem, 2vw, 1.75rem); line-height: 1.4; }
.work-gallery__creator, .work-gallery__counts { margin: 0; color: var(--muted); font-size: 0.9rem; }
.work-gallery__state { padding: 2rem; text-align: center; overflow-wrap: anywhere; }
.work-gallery__state h1 { font-size: 1.2rem; }
.work-gallery__grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1px; }
.work-gallery__viewer { position: fixed; inset: 0; z-index: 40; display: flex; align-items: center; justify-content: center; padding: 0; height: 100dvh; overflow: hidden; background: rgb(0 0 0 / 72%); overscroll-behavior: contain; }
@media (min-width: 640px) { .work-gallery__grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
@media (min-width: 1024px) { .work-gallery__grid { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
@media (min-width: 1280px) { .work-gallery__grid { grid-template-columns: repeat(5, minmax(0, 1fr)); } }
@media (min-width: 1600px) { .work-gallery__grid { grid-template-columns: repeat(6, minmax(0, 1fr)); } }
.work-gallery__grid.work-gallery__grid--justified { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 4px; min-width: 0; }
</style>
