<template>
  <section class="explore-view min-h-[calc(100vh-4rem)]">
    <div
      class="mx-auto flex min-h-[calc(100vh-4rem)] w-full max-w-[72rem] flex-col gap-6 px-4 py-5 md:px-6 md:py-7"
    >
      <header
        class="flex items-center gap-3"
        :class="hasActiveSearchOrFilter ? 'max-w-[35rem]' : 'justify-center'"
      >
        <button
          v-if="hasActiveSearchOrFilter"
          class="inline-flex h-11 w-11 items-center justify-center rounded-full border-0 bg-transparent p-0 text-muted transition-colors duration-150 hover:bg-surface-hover hover:text-text"
          type="button"
          :aria-label="t('explore.back')"
          @click="closeSearch"
        >
          <svg
            class="h-[1.3rem] w-[1.3rem]"
            viewBox="0 0 24 24"
            role="presentation"
          >
            <path
              d="m15 5-7 7 7 7"
              fill="none"
              stroke="currentColor"
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="1.9"
            />
          </svg>
        </button>

        <div
          ref="searchContainer"
          class="explore-view__search-shell relative min-w-0 flex-1"
        >
          <div
            class="explore-view__search flex items-center gap-3 rounded-full bg-surface-alt px-4 py-[0.82rem]"
          >
            <svg
              class="h-[1.15rem] w-[1.15rem] flex-shrink-0 text-muted"
              viewBox="0 0 24 24"
              role="presentation"
            >
              <circle
                cx="11"
                cy="11"
                r="7"
                fill="none"
                stroke="currentColor"
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="1.8"
              />
              <path
                d="m21 21-4.35-4.35"
                fill="none"
                stroke="currentColor"
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="1.8"
              />
            </svg>
            <input
              ref="searchInput"
              v-model="searchQuery"
              class="w-full border-0 bg-transparent p-0 text-[1rem] text-text outline-none placeholder:text-muted"
              type="search"
              role="combobox"
              aria-autocomplete="list"
              aria-haspopup="listbox"
              :aria-expanded="showRecentSearches ? 'true' : 'false'"
              :aria-controls="showRecentSearches ? recentListboxId : undefined"
              :aria-activedescendant="activeRecentOptionId"
              :aria-label="t('explore.searchLabel')"
              :placeholder="t('explore.searchPlaceholder')"
              spellcheck="false"
              @focus="activateSearch"
              @click="activateSearch"
              @keydown="handleInputKeydown"
            />
            <button
              v-if="searchQuery.length > 0"
              class="inline-flex h-6 w-6 items-center justify-center rounded-full border-0 bg-surface-hover p-0 text-muted transition-colors duration-150 hover:bg-border hover:text-text"
              type="button"
              :aria-label="t('explore.clearSearch')"
              @click="clearSearch"
            >
              <svg
                class="h-[0.85rem] w-[0.85rem]"
                viewBox="0 0 24 24"
                role="presentation"
              >
                <path
                  d="m8 8 8 8M16 8l-8 8"
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="2.1"
                />
              </svg>
            </button>
          </div>

          <div
            v-if="showRecentSearches"
            class="explore-view__recent-popover inset-x-0 z-20"
            data-test="recent-searches-popover"
          >
            <div class="explore-view__recent-header">
              <span class="text-[0.88rem] font-semibold tracking-[-0.01em] text-text">
                {{ t('explore.recentTitle') }}
              </span>
              <button
                class="explore-view__recent-clear"
                type="button"
                data-test="clear-recent-searches"
                @mousedown.prevent
                @click="clearRecentSearches"
              >
                {{ t('explore.clearAll') }}
              </button>
            </div>

            <div
              :id="recentListboxId"
              class="explore-view__recent-list"
              role="listbox"
              :aria-label="t('explore.recentListAria')"
            >
              <div
                v-for="(query, index) in recentSearchQueries"
                :id="recentOptionId(index)"
                :key="query"
                class="explore-view__recent-item"
                :class="{ 'explore-view__recent-item--active': activeRecentIndex === index }"
                role="option"
                :aria-selected="activeRecentIndex === index ? 'true' : 'false'"
                data-test="recent-search-option"
              >
                <button
                  class="explore-view__recent-query"
                  type="button"
                  tabindex="-1"
                  @mousedown.prevent
                  @mouseenter="activeRecentIndex = index"
                  @click="applyRecentSearch(query)"
                >
                  <span class="explore-view__recent-query-icon" aria-hidden="true">
                    <svg class="h-[1rem] w-[1rem]" viewBox="0 0 24 24" role="presentation">
                      <circle
                        cx="11"
                        cy="11"
                        r="7"
                        fill="none"
                        stroke="currentColor"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        stroke-width="1.8"
                      />
                      <path
                        d="m21 21-4.35-4.35"
                        fill="none"
                        stroke="currentColor"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        stroke-width="1.8"
                      />
                    </svg>
                  </span>
                  <span class="min-w-0 flex-1 truncate text-left text-[0.95rem] text-text">
                    {{ query }}
                  </span>
                </button>
                <button
                  class="explore-view__recent-remove"
                  type="button"
                  tabindex="-1"
                  data-test="remove-recent-search"
                  :aria-label="t('explore.removeRecentItem', { query })"
                  @mousedown.prevent
                  @click.stop="removeRecentSearch(query)"
                >
                  <svg
                    class="h-[0.9rem] w-[0.9rem]"
                    viewBox="0 0 24 24"
                    role="presentation"
                    aria-hidden="true"
                  >
                    <path
                      d="m8 8 8 8M16 8l-8 8"
                      fill="none"
                      stroke="currentColor"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      stroke-width="2"
                    />
                  </svg>
                </button>
              </div>
            </div>
          </div>
        </div>
      </header>

      <p
        v-if="exploreStore.recentHistory?.sessionOnly"
        class="m-0 text-sm text-muted"
        role="status"
        data-test="recent-searches-session-only"
      >
        {{ t('explore.historySessionOnly') }}
      </p>

      <ExploreFilterBar
        v-if="!appStore.isLibraryUnavailable"
        v-model="discoveryFilters"
        :is-admin="authStore.isAdmin"
        :has-text-query="hasActiveQuery"
        @clear="clearDiscoveryFilters"
        @save-smart-collection="openSaveSmartCollectionModal"
      />

      <div
        v-if="savedSmartCollectionNotice"
        class="explore-view__smart-notice"
        role="status"
        data-test="explore-smart-collection-saved-notice"
      >
        <span>
          {{ t('smartCollections.savedFromExploreNotice', { name: savedSmartCollectionNotice.name }) }}
        </span>
        <RouterLink
          class="explore-view__smart-notice-link"
          :to="{ name: 'smart-collection-detail', params: { slug: savedSmartCollectionNotice.slug } }"
          data-test="explore-smart-collection-saved-link"
        >
          {{ t('smartCollections.viewSmartCollection') }} →
        </RouterLink>
      </div>

      <div
        v-if="saveSmartCollectionError"
        class="explore-view__smart-notice explore-view__smart-notice--error"
        role="alert"
        data-test="explore-smart-collection-error"
      >
        <span>{{ saveSmartCollectionError }}</span>
      </div>

      <section
        v-if="appStore.isLibraryUnavailable"
        class="explore-view__message-card max-w-[35rem]"
      >
        <h1 class="m-0 text-[1.15rem] font-semibold text-text">
          {{ t('reels.view.libraryUnavailableTitle') }}
        </h1>
        <p class="m-0 text-muted">{{ appStore.libraryUnavailableReason }}</p>
      </section>

      <section v-else-if="hasActiveSearchOrFilter" class="grid gap-5">
        <div
          v-if="hasActiveQuery && !hasActiveFilters"
          class="explore-view__tabs flex flex-wrap gap-2"
          role="tablist"
          :aria-label="t('explore.tabsAria')"
        >
          <button
            class="explore-view__tab"
            :class="{ 'explore-view__tab--active': activeSearchTab === 'media' }"
            type="button"
            role="tab"
            :aria-selected="activeSearchTab === 'media'"
            @click="selectSearchTab('media')"
          >
            {{ t('explore.tabs.media') }}
          </button>
          <button
            class="explore-view__tab"
            :class="{ 'explore-view__tab--active': activeSearchTab === 'folders' }"
            type="button"
            role="tab"
            :aria-selected="activeSearchTab === 'folders'"
            @click="selectSearchTab('folders')"
          >
            {{ t('explore.tabs.folders') }}
          </button>
        </div>

        <template v-if="activeSearchTab === 'media'">
          <div
            v-if="showSearchLoading"
            class="explore-view__skeleton-grid"
            aria-hidden="true"
          >
            <div
              v-for="index in 15"
              :key="index"
              class="explore-view__skeleton"
              :class="index % 6 === 0 ? 'explore-view__skeleton--feature' : ''"
            />
          </div>

          <section
            v-else-if="exploreStore.searchError && exploreStore.searchItems.length === 0"
            class="explore-view__message-card mx-auto"
            role="alert"
          >
            <h1 class="m-0 text-[1.15rem] font-semibold text-text">
              {{ t('explore.errors.search') }}
            </h1>
            <p class="m-0 text-muted">{{ exploreStore.searchError }}</p>
            <button class="btn-primary" type="button" data-test="retry-search" :disabled="exploreStore.searchLoading" @click="retrySearch">{{ t('common.retry') }}</button>
          </section>

          <section
            v-else-if="
              exploreStore.searchInitialized &&
              exploreStore.searchItems.length === 0
            "
            class="explore-view__message-card mx-auto"
          >
            <h1 class="m-0 text-[1.15rem] font-semibold text-text">
              {{ t('explore.emptySearchTitle') }}
            </h1>
            <p class="m-0 text-muted">
              {{ t('explore.emptySearchDescription') }}
            </p>
          </section>

          <template v-else>
            <ExploreGrid
              :items="exploreStore.searchItems"
              :show-labels="true"
              @open="handleSearchMediaOpen"
            />
            <section v-if="exploreStore.searchError" class="explore-view__message-card mx-auto" role="alert">
              <p class="m-0 text-muted">{{ exploreStore.searchError }}</p>
              <button class="btn-primary" type="button" data-test="retry-search" :disabled="exploreStore.searchLoading" @click="retrySearch">{{ t('common.retry') }}</button>
            </section>
            <InfiniteLoader v-else
              :loading="exploreStore.searchLoading"
              :has-more="exploreStore.searchHasMore"
              :button-fallback="false"
              @load-more="loadMoreSearch"
            />
          </template>
        </template>

        <section v-else class="max-w-[35rem]">
          <div v-if="foldersStore.listError" class="explore-view__message-card" role="alert">
            <p class="m-0 text-muted">{{ foldersStore.listError }}</p>
            <button class="btn-primary" type="button" data-test="retry-directories" :disabled="foldersStore.loadingList" @click="foldersStore.fetchFolders(true)">{{ t('common.retry') }}</button>
          </div>
          <p
            v-if="foldersStore.loadingList && foldersStore.items.length === 0"
            class="m-0 text-[0.96rem] text-muted"
          >
            {{ t('explore.loadingFolders') }}
          </p>

          <div v-else class="grid gap-1">
            <button
              v-for="folder in folderSearchResults"
              :key="folder.id"
              class="explore-view__result"
              type="button"
              @click="openFolder(folder)"
            >
              <Avatar
                class="h-12 w-12 flex-shrink-0"
                :name="formatDisplayFolderTitle(folder)"
                :src="folder.avatarUrl"
              />
              <span class="min-w-0 flex-1 text-left">
                <strong
                  class="block truncate text-[0.96rem] font-semibold text-text"
                >
                  {{ formatDisplayFolderTitle(folder) }}
                </strong>
                <span class="block truncate text-[0.84rem] text-muted">
                  {{ describeFolder(folder) }}
                </span>
              </span>
            </button>

            <p
              v-if="folderSearchResults.length === 0 && !foldersStore.listError"
              class="m-0 pt-2 text-[1rem] text-muted"
            >
              {{ t('explore.noFoldersFound') }}
            </p>
          </div>
        </section>
      </section>

      <template v-else>
        <div
          v-if="showInitialLoading"
          class="explore-view__skeleton-grid"
          aria-hidden="true"
        >
          <div
            v-for="index in 15"
            :key="index"
            class="explore-view__skeleton"
            :class="index % 6 === 0 ? 'explore-view__skeleton--feature' : ''"
          />
        </div>

        <section
          v-else-if="exploreStore.error && rankedItems.length === 0"
          class="explore-view__message-card mx-auto"
          role="alert"
        >
          <h1 class="m-0 text-[1.15rem] font-semibold text-text">
            {{ t('explore.errors.load') }}
          </h1>
          <p class="m-0 text-muted">{{ exploreStore.error }}</p>
          <button class="btn-primary" type="button" data-test="retry-explore" :disabled="exploreStore.loading" @click="loadMore">{{ t('common.retry') }}</button>
        </section>

        <section
          v-else-if="rankedItems.length === 0"
          class="explore-view__message-card mx-auto"
        >
          <h1 class="m-0 text-[1.15rem] font-semibold text-text">
            {{ t('explore.emptyTitle') }}
          </h1>
          <p class="m-0 text-muted">
            {{ t('explore.emptyDescription') }}
          </p>
        </section>

        <template v-else>
          <ExploreGrid :items="rankedItems" />
          <section v-if="exploreStore.error" class="explore-view__message-card mx-auto" role="alert">
            <p class="m-0 text-muted">{{ exploreStore.error }}</p>
            <button class="btn-primary" type="button" data-test="retry-explore" :disabled="exploreStore.loading" @click="loadMore">{{ t('common.retry') }}</button>
          </section>
          <InfiniteLoader v-else
            :loading="exploreStore.loading"
            :has-more="exploreStore.hasMore"
            :button-fallback="false"
            @load-more="loadMore"
          />
        </template>
      </template>
    </div>

    <SmartCollectionEditorModal
      v-if="authStore.isAdmin"
      :open="smartCollectionModalOpen"
      :initial-filter="smartCollectionInitialFilter"
      :initial-name="smartCollectionInitialName"
      @close="smartCollectionModalOpen = false"
      @saved="handleSmartCollectionSaved"
    />
  </section>
</template>

<script setup lang="ts">
import { folderReadingRoute } from '../utils/work-gallery';
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter, RouterLink } from 'vue-router';

import Avatar from '../components/Avatar.vue';
import ExploreFilterBar from '../components/ExploreFilterBar.vue';
import ExploreGrid from '../components/ExploreGrid.vue';
import InfiniteLoader from '../components/InfiniteLoader.vue';
import SmartCollectionEditorModal from '../components/smart-collections/SmartCollectionEditorModal.vue';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { useCreatorReadingStore } from '../stores/creator-reading';
import {
  hasActiveExploreFilters,
  serializeExploreFilters,
  useExploreStore
} from '../stores/explore';
import { useFoldersStore } from '../stores/folders';
import { useLikesStore } from '../stores/likes';
import { useWorkTagsStore } from '../stores/work-tags';
import type {
  ContentRating,
  CreatorGalleryLabel,
  FolderSummary,
  SmartCollectionFilter,
  SmartCollectionSummary,
  WorkDiscoveryFilters
} from '../types/api';
import { buildSmartCollectionFilterFromExplore } from '../utils/smart-collections';
import { findMatchedFolderAlias, searchFolders, rankExploreItems } from '../utils/explore';
import { formatFolderTitle } from '../utils/folder-titles';
import { buildLikedCountByFolder } from '../utils/home-recommendations';

type SearchTab = 'media' | 'folders';

const SEARCH_DEBOUNCE_MS = 180;
const recentListboxId = 'explore-recent-searches-listbox';

const appStore = useAppStore();
const authStore = useAuthStore();
const creatorReadingStore = useCreatorReadingStore();
const exploreStore = useExploreStore();
const foldersStore = useFoldersStore();
const likesStore = useLikesStore();
const workTagsStore = useWorkTagsStore();
const route = useRoute();
const router = useRouter();
const { t, locale } = useI18n();

const searchContainer = ref<HTMLElement | null>(null);
const searchInput = ref<HTMLInputElement | null>(null);
const searchQuery = ref(readRouteQueryValue(route.query.q));
const discoveryFilters = ref<WorkDiscoveryFilters>(
  parseDiscoveryFiltersFromRoute(route.query, authStore.isAdmin)
);
const isSearchActive = ref(searchQuery.value.trim().length > 0);
const activeRecentIndex = ref(-1);
const smartCollectionModalOpen = ref(false);
const smartCollectionInitialFilter = ref<SmartCollectionFilter | null>(null);
const smartCollectionInitialName = ref('');
const savedSmartCollectionNotice = ref<{ slug: string; name: string } | null>(null);
const saveSmartCollectionError = ref<string | null>(null);
let openSmartModalSeq = 0;
const activeSearchTab = ref<SearchTab>(
  searchQuery.value.trim().length > 0 && !hasActiveExploreFilters(discoveryFilters.value)
    ? parseSearchTab(route.query.tab)
    : 'media'
);

const searchDebounceTimer = ref<number | null>(null);
let suppressRecentOnNextEmpty = false;
let disposed = false;

const likedCountByFolder = computed(() =>
  buildLikedCountByFolder(likesStore.items)
);
const trimmedSearchQuery = computed(() => searchQuery.value.trim());
const hasActiveQuery = computed(() => trimmedSearchQuery.value.length > 0);
const discoveryFilterKey = computed(() => serializeExploreFilters(discoveryFilters.value));
const hasActiveFilters = computed(() => discoveryFilterKey.value.length > 0);
const hasActiveSearchOrFilter = computed(() => hasActiveQuery.value || hasActiveFilters.value);
const completedScanId = computed(() => appStore.stats?.scan.lastCompletedScan?.id ?? null);
const authIdentityKey = computed(() =>
  `${authStore.accessGranted}:${authStore.authenticated}:${authStore.role}:${authStore.isAdmin}:${authStore.canAccessSettings}`
);
let lastAppliedAuthKey = authIdentityKey.value;
let pendingBackgroundDefaultReload = false;
let pendingBackgroundSearchReload = false;
let pendingBackgroundTextSearchReload = false;
const searchDataGeneration = computed(() =>
  `${authIdentityKey.value}:${creatorReadingStore.generation}:${completedScanId.value ?? 'none'}:${workTagsStore.generation}`
);
const recentSearchQueries = computed(() => exploreStore.recentSearchQueries);
const showRecentSearches = computed(
  () =>
    isSearchActive.value &&
    !hasActiveQuery.value &&
    !hasActiveFilters.value &&
    recentSearchQueries.value.length > 0
);
const activeRecentOptionId = computed(() =>
  showRecentSearches.value &&
  activeRecentIndex.value >= 0 &&
  activeRecentIndex.value < recentSearchQueries.value.length
    ? recentOptionId(activeRecentIndex.value)
    : undefined
);
const folderSearchResults = computed(() =>
  searchFolders(foldersStore.items, trimmedSearchQuery.value)
);
const rankedItems = computed(() =>
  rankExploreItems(
    exploreStore.items,
    foldersStore.items,
    likedCountByFolder.value,
    appStore.recentOpenedFolderSlugs,
    appStore.lastOpenedFolderSlug
  )
);
const showInitialLoading = computed(
  () =>
    exploreStore.loading &&
    exploreStore.items.length === 0 &&
    !exploreStore.error
);
const showSearchLoading = computed(
  () =>
    activeSearchTab.value === 'media' &&
    (searchDebounceTimer.value !== null ||
      (exploreStore.searchLoading && exploreStore.searchItems.length === 0 && !exploreStore.searchError))
);

function cancelSearchDebounce() {
  if (searchDebounceTimer.value === null) return;
  window.clearTimeout(searchDebounceTimer.value);
  searchDebounceTimer.value = null;
}

function formatDisplayFolderTitle(folder: FolderSummary) {
  return formatFolderTitle(folder, appStore.nestedFolderTitleFormat);
}

function isExploreRouteActive(): boolean {
  return route.name === undefined || route.name === 'explore';
}

function isComposingKeyEvent(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

function isExploreForegroundActive(): boolean {
  if (!isExploreRouteActive()) {
    return false;
  }

  if (searchContainer.value?.closest('[inert], [aria-hidden="true"]')) {
    return false;
  }

  if (
    typeof document !== 'undefined' &&
    document.querySelector(
      '.app__image-modal-layer, .app__reel-modal-layer, dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]'
    )
  ) {
    return false;
  }

  return true;
}

watch(
  () => [
    route.name,
    route.query.q,
    route.query.tab,
    route.query.tags,
    route.query.tagExclude,
    route.query.label,
    route.query.rating,
    route.query.hasVideo,
    route.query.preference,
    route.query.sort,
    authStore.isAdmin
  ] as const,
  ([_routeName, routeQuery, routeTab]) => {
    if (!isExploreRouteActive()) {
      return;
    }

    const nextQuery = readRouteQueryValue(routeQuery);
    const hasRouteQuery = nextQuery.trim().length > 0;
    const nextFilters = parseDiscoveryFiltersFromRoute(route.query, authStore.isAdmin);
    const nextFiltersActive = hasActiveExploreFilters(nextFilters);

    if (nextQuery !== searchQuery.value) {
      searchQuery.value = nextQuery;
    }

    if (serializeExploreFilters(nextFilters) !== serializeExploreFilters(discoveryFilters.value)) {
      discoveryFilters.value = nextFilters;
    }

    const nextTab = hasRouteQuery && !nextFiltersActive ? parseSearchTab(routeTab) : 'media';
    if (nextTab !== activeSearchTab.value) {
      activeSearchTab.value = nextTab;
    }

    if (hasRouteQuery) {
      isSearchActive.value = true;
    }
  },
  { immediate: true }
);

watch([trimmedSearchQuery, activeSearchTab, discoveryFilterKey, () => authStore.isAdmin], ([query, tab, filterKey]) => {
  if (!isExploreRouteActive()) {
    return;
  }

  const currentQuery = readRouteQueryValue(route.query.q).trim();
  const currentFilters = parseDiscoveryFiltersFromRoute(route.query, authStore.isAdmin);
  const currentFilterKey = serializeExploreFilters(currentFilters);
  const currentTab =
    currentQuery.length > 0 && currentFilterKey.length === 0
      ? parseSearchTab(route.query.tab)
      : 'media';
  const nextTab = query.length > 0 && filterKey.length === 0 ? tab : 'media';
  const hasStaleAdminPreference = !authStore.isAdmin && route.query.preference !== undefined;

  if (!hasStaleAdminPreference && currentQuery === query && currentTab === nextTab && currentFilterKey === filterKey) {
    return;
  }

  const nextRouteQuery: Record<string, unknown> = {
    ...route.query
  };

  if (query.length > 0) {
    nextRouteQuery.q = query;
    if (nextTab === 'folders') {
      nextRouteQuery.tab = 'folders';
    } else {
      delete nextRouteQuery.tab;
    }
  } else {
    delete nextRouteQuery.q;
    delete nextRouteQuery.tab;
  }

  const filters = discoveryFilters.value;
  if (filters.tags && filters.tags.length > 0) nextRouteQuery.tags = filters.tags.join(',');
  else delete nextRouteQuery.tags;

  if (filters.tagExclude && filters.tagExclude.length > 0) nextRouteQuery.tagExclude = filters.tagExclude.join(',');
  else delete nextRouteQuery.tagExclude;

  if (filters.label && filters.label.length > 0) nextRouteQuery.label = filters.label.join(',');
  else delete nextRouteQuery.label;

  if (filters.rating) nextRouteQuery.rating = filters.rating;
  else delete nextRouteQuery.rating;

  if (filters.hasVideo) nextRouteQuery.hasVideo = '1';
  else delete nextRouteQuery.hasVideo;

  if (authStore.isAdmin && filters.preference) nextRouteQuery.preference = filters.preference;
  else delete nextRouteQuery.preference;

  if (filters.sort && filters.sort !== 'newest' && query.length === 0) nextRouteQuery.sort = filters.sort;
  else delete nextRouteQuery.sort;

  void router.replace({
    name: 'explore',
    query: nextRouteQuery as Record<string, string>
  });
});

watch(
  [trimmedSearchQuery, activeSearchTab, discoveryFilterKey],
  ([query, tab, filterKey], previous) => {
    const previousQuery = previous?.[0] ?? '';
    const activeFilters = filterKey.length > 0 ? discoveryFilters.value : null;

    cancelSearchDebounce();

    if (authIdentityKey.value !== lastAppliedAuthKey) {
      return;
    }

    if (query.length === 0 && !activeFilters) {
      exploreStore.resetSearch();
      activeSearchTab.value = 'media';

      if (
        previous !== undefined &&
        authStore.accessGranted &&
        !appStore.isLibraryUnavailable &&
        isExploreRouteActive()
      ) {
        if (pendingBackgroundDefaultReload) {
          pendingBackgroundDefaultReload = false;
          void exploreStore.loadInitial(true);
        } else if (!exploreStore.initialized && !exploreStore.loading) {
          void exploreStore.loadInitial();
        }
      }

      if (suppressRecentOnNextEmpty) {
        suppressRecentOnNextEmpty = false;
        dismissRecentPopover();
        return;
      }

      if (previousQuery.length > 0) {
        isSearchActive.value = recentSearchQueries.value.length > 0;
      }

      return;
    }

    suppressRecentOnNextEmpty = false;
    if (query.length > 0) {
      isSearchActive.value = true;
    }

    if (activeFilters && activeSearchTab.value !== 'media') {
      activeSearchTab.value = 'media';
    }

    if (tab !== 'media' && !activeFilters) {
      return;
    }

    const reusable = activeFilters
      ? exploreStore.canReuseSearch(query, searchDataGeneration.value, activeFilters)
      : exploreStore.canReuseSearch(query, searchDataGeneration.value);
    if (reusable) {
      return;
    }

    if (!authStore.accessGranted || appStore.isLibraryUnavailable) {
      return;
    }

    // Keep the last search reusable, but don't expose its links under the new route.
    searchDebounceTimer.value = window.setTimeout(() => {
      searchDebounceTimer.value = null;
      if (activeFilters) {
        void exploreStore.loadSearch(query, true, searchDataGeneration.value, activeFilters);
      } else {
        void exploreStore.loadSearch(query, true, searchDataGeneration.value);
      }
    }, SEARCH_DEBOUNCE_MS);
  },
  { immediate: true }
);

function reloadActiveExploreSurface(options: { includeDefault?: boolean } = {}) {
  if (!authStore.accessGranted || appStore.isLibraryUnavailable) {
    return;
  }

  if (!hasActiveSearchOrFilter.value) {
    if (options.includeDefault !== false) {
      void exploreStore.loadInitial(true);
    }
    return;
  }

  if (activeSearchTab.value !== 'media') {
    return;
  }

  cancelSearchDebounce();

  if (hasActiveFilters.value) {
    void exploreStore.loadSearch(
      trimmedSearchQuery.value,
      true,
      searchDataGeneration.value,
      discoveryFilters.value
    );
  } else {
    void exploreStore.loadSearch(trimmedSearchQuery.value, true, searchDataGeneration.value);
  }
}

function applyAuthIdentityChange(nextAuthKey: string) {
  lastAppliedAuthKey = nextAuthKey;
  pendingBackgroundDefaultReload = false;
  pendingBackgroundSearchReload = false;
  pendingBackgroundTextSearchReload = false;
  openSmartModalSeq += 1;
  smartCollectionModalOpen.value = false;
  savedSmartCollectionNotice.value = null;
  saveSmartCollectionError.value = null;
  cancelSearchDebounce();
  exploreStore.reset();
  if (!authStore.accessGranted) {
    return;
  }
  void workTagsStore.ensureLoaded(true);
  reloadActiveExploreSurface({ includeDefault: true });
}

watch(
  [
    authIdentityKey,
    () => creatorReadingStore.generation,
    completedScanId,
    () => workTagsStore.generation,
    () => exploreStore.captionVersion
  ],
  (
    [nextAuthKey, nextReadingGeneration, nextScanId, nextTagGeneration, nextCaptionVersion],
    [previousAuthKey, previousReadingGeneration, previousScanId, previousTagGeneration, previousCaptionVersion]
  ) => {
    if (disposed) {
      return;
    }

    const authChanged = nextAuthKey !== previousAuthKey;
    const readingChanged = nextReadingGeneration !== previousReadingGeneration;
    const scanChanged = previousScanId !== null && nextScanId !== previousScanId;
    const tagsChanged = nextTagGeneration !== previousTagGeneration;
    const captionChanged = nextCaptionVersion !== previousCaptionVersion;
    if (!authChanged && !readingChanged && !scanChanged && !tagsChanged && !captionChanged) {
      return;
    }

    if (!isExploreRouteActive()) {
      // Explore can stay mounted behind a PostView modal; remember background invalidations
      // with separate default/search/text-search granularity so background tag/caption updates
      // never reset the user's random Explore feed (or caption edits reload empty-q filters).
      if (readingChanged || scanChanged) {
        pendingBackgroundDefaultReload = true;
        pendingBackgroundSearchReload = true;
      } else {
        if (tagsChanged) {
          pendingBackgroundSearchReload = true;
        }
        if (captionChanged) {
          pendingBackgroundTextSearchReload = true;
        }
      }
      return;
    }

    if (authChanged) {
      applyAuthIdentityChange(nextAuthKey);
      return;
    }

    if (readingChanged || scanChanged) {
      if (hasActiveSearchOrFilter.value) {
        pendingBackgroundDefaultReload = true;
        pendingBackgroundSearchReload = false;
      } else {
        pendingBackgroundDefaultReload = false;
        pendingBackgroundSearchReload = false;
      }
      pendingBackgroundTextSearchReload = false;
      reloadActiveExploreSurface({ includeDefault: true });
    } else if (tagsChanged) {
      pendingBackgroundSearchReload = false;
      pendingBackgroundTextSearchReload = false;
      reloadActiveExploreSurface({ includeDefault: false });
    } else if (captionChanged) {
      pendingBackgroundTextSearchReload = false;
      if (hasActiveQuery.value) {
        reloadActiveExploreSurface({ includeDefault: false });
      }
    }
  },
  { flush: 'post' }
);

watch(
  isExploreRouteActive,
  (active, previousActive) => {
    if (disposed || !active || previousActive === true) {
      return;
    }
    if (authIdentityKey.value !== lastAppliedAuthKey) {
      applyAuthIdentityChange(authIdentityKey.value);
      return;
    }
    if (!authStore.accessGranted || appStore.isLibraryUnavailable) {
      return;
    }
    if (hasActiveSearchOrFilter.value) {
      const hadPendingSearch = pendingBackgroundSearchReload;
      const hadPendingTextSearch = pendingBackgroundTextSearchReload;
      pendingBackgroundSearchReload = false;
      pendingBackgroundTextSearchReload = false;
      if (
        activeSearchTab.value === 'media' &&
        (hadPendingSearch ||
          (hasActiveQuery.value && hadPendingTextSearch) ||
          (!exploreStore.searchInitialized && !exploreStore.searchLoading))
      ) {
        reloadActiveExploreSurface({ includeDefault: false });
      }
      return;
    }
    const hadPendingDefault = pendingBackgroundDefaultReload;
    pendingBackgroundDefaultReload = false;
    pendingBackgroundSearchReload = false;
    pendingBackgroundTextSearchReload = false;
    if (hadPendingDefault || (!exploreStore.initialized && !exploreStore.loading)) {
      reloadActiveExploreSurface({ includeDefault: true });
    }
  },
  { flush: 'post' }
);

watch(
  () => exploreStore.recentSearchKey,
  () => {
    dismissRecentPopover();
    exploreStore.initializeRecentSearches();
  }
);

watch(showRecentSearches, (visible) => {
  if (!visible) {
    activeRecentIndex.value = -1;
  }
});

watch(
  () => recentSearchQueries.value.length,
  (length) => {
    if (length === 0) {
      activeRecentIndex.value = -1;
      return;
    }

    if (activeRecentIndex.value >= length) {
      activeRecentIndex.value = length - 1;
    }
  }
);

function recentOptionId(index: number): string {
  return `explore-recent-search-option-${index}`;
}

function dismissRecentPopover() {
  isSearchActive.value = false;
  activeRecentIndex.value = -1;
}

function activateSearch() {
  if (hasActiveQuery.value || recentSearchQueries.value.length > 0) {
    isSearchActive.value = true;
  }
}

function commitSearch(query = trimmedSearchQuery.value) {
  exploreStore.recordRecentSearch(query);
}

function flushPendingSearch() {
  // Submit an explicit choice now, without restarting an in-flight or reusable search.
  if (searchDebounceTimer.value !== null && !disposed && isExploreForegroundActive()) {
    reloadActiveExploreSurface({ includeDefault: false });
  }
}

function handleArrowDown(event: KeyboardEvent) {
  if (hasActiveSearchOrFilter.value || recentSearchQueries.value.length === 0) {
    return;
  }

  event.preventDefault();
  if (!isSearchActive.value) {
    isSearchActive.value = true;
    activeRecentIndex.value = 0;
    return;
  }

  const count = recentSearchQueries.value.length;
  activeRecentIndex.value = activeRecentIndex.value < 0 ? 0 : (activeRecentIndex.value + 1) % count;
}

function handleArrowUp(event: KeyboardEvent) {
  if (!showRecentSearches.value) {
    return;
  }

  event.preventDefault();
  const count = recentSearchQueries.value.length;
  activeRecentIndex.value = activeRecentIndex.value <= 0 ? count - 1 : activeRecentIndex.value - 1;
}

function handleEnter() {
  if (showRecentSearches.value && activeRecentIndex.value >= 0) {
    const selected = recentSearchQueries.value[activeRecentIndex.value];
    if (selected) {
      void applyRecentSearch(selected);
      return;
    }
  }

  commitSearch();
  flushPendingSearch();
}

function isEscapeKey(event: KeyboardEvent): boolean {
  return event.key === 'Escape' || event.key === 'Esc' || event.code === 'Escape';
}

function handleInputKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || isComposingKeyEvent(event)) {
    return;
  }

  if (event.key === 'ArrowDown' || event.key === 'Down') {
    handleArrowDown(event);
    return;
  }

  if (event.key === 'ArrowUp' || event.key === 'Up') {
    handleArrowUp(event);
    return;
  }

  if (event.key === 'Enter') {
    event.preventDefault();
    handleEnter();
    return;
  }

  if (isEscapeKey(event)) {
    if (!isExploreForegroundActive()) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    void handleEscape();
  }
}

async function applyRecentSearch(query: string) {
  activeRecentIndex.value = -1;
  commitSearch(query);
  activeSearchTab.value = 'media';
  isSearchActive.value = true;
  searchQuery.value = query;

  await nextTick();
  flushPendingSearch();
  searchInput.value?.focus();
  searchInput.value?.setSelectionRange(query.length, query.length);
}

async function removeRecentSearch(query: string) {
  exploreStore.removeRecentSearch(query);

  if (recentSearchQueries.value.length === 0) {
    dismissRecentPopover();
  } else if (activeRecentIndex.value >= recentSearchQueries.value.length) {
    activeRecentIndex.value = recentSearchQueries.value.length - 1;
  }

  await nextTick();
  searchInput.value?.focus();
}

async function clearRecentSearches() {
  exploreStore.clearRecentSearches();
  dismissRecentPopover();

  await nextTick();
  searchInput.value?.focus();
}

function clearDiscoveryFilters() {
  discoveryFilters.value = {};
  savedSmartCollectionNotice.value = null;
  saveSmartCollectionError.value = null;
}

watch(discoveryFilterKey, () => {
  // Clearing the last filter must not reopen history over the filter controls.
  dismissRecentPopover();
  saveSmartCollectionError.value = null;
});

async function openSaveSmartCollectionModal() {
  if (!authStore.isAdmin) return;
  const seq = ++openSmartModalSeq;
  savedSmartCollectionNotice.value = null;
  saveSmartCollectionError.value = null;

  const hasTagConditions =
    (discoveryFilters.value.tags?.length ?? 0) > 0 ||
    (discoveryFilters.value.tagExclude?.length ?? 0) > 0;

  await workTagsStore.ensureLoaded();
  if (seq !== openSmartModalSeq || !authStore.isAdmin || !isExploreRouteActive()) return;

  let built = buildSmartCollectionFilterFromExplore(
    discoveryFilters.value,
    workTagsStore.bySlug,
    authStore.isAdmin
  );
  if (
    hasTagConditions &&
    (!workTagsStore.loaded ||
      Boolean(workTagsStore.error) ||
      built.unresolvedIncludeSlugs.length > 0 ||
      built.unresolvedExcludeSlugs.length > 0)
  ) {
    await workTagsStore.ensureLoaded(true);
    if (seq !== openSmartModalSeq || !authStore.isAdmin || !isExploreRouteActive()) return;
    built = buildSmartCollectionFilterFromExplore(
      discoveryFilters.value,
      workTagsStore.bySlug,
      authStore.isAdmin
    );
  }

  if (hasTagConditions && (!workTagsStore.loaded || Boolean(workTagsStore.error))) {
    saveSmartCollectionError.value = t('smartCollections.saveBlockedDictError');
    return;
  }

  const missingSlugs = [...built.unresolvedIncludeSlugs, ...built.unresolvedExcludeSlugs];
  if (missingSlugs.length > 0) {
    saveSmartCollectionError.value = t('smartCollections.saveBlockedUnresolvedTags', {
      tags: missingSlugs.join(', ')
    });
    return;
  }

  smartCollectionInitialFilter.value = built.filter;
  smartCollectionInitialName.value = built.suggestedName;
  smartCollectionModalOpen.value = true;
}

function handleSmartCollectionSaved(saved: SmartCollectionSummary) {
  smartCollectionModalOpen.value = false;
  savedSmartCollectionNotice.value = { slug: saved.slug, name: saved.name };
}

async function closeSearch() {
  cancelSearchDebounce();

  if (trimmedSearchQuery.value.length > 0) {
    suppressRecentOnNextEmpty = true;
  }

  searchQuery.value = '';
  discoveryFilters.value = {};
  activeSearchTab.value = 'media';
  dismissRecentPopover();
  exploreStore.resetSearch();

  await nextTick();
  searchInput.value?.blur();
}

async function clearSearch() {
  // Clearing whitespace leaves a filter-only search unchanged, so its watcher won't run again.
  if (hasActiveQuery.value || !hasActiveFilters.value) {
    cancelSearchDebounce();
    exploreStore.resetSearch();
  }

  searchQuery.value = '';
  activeSearchTab.value = 'media';
  activeRecentIndex.value = -1;

  await nextTick();
  isSearchActive.value = recentSearchQueries.value.length > 0;
  searchInput.value?.focus();
}

async function handleEscape() {
  if (hasActiveSearchOrFilter.value) {
    await closeSearch();
    return;
  }

  if (showRecentSearches.value) {
    dismissRecentPopover();
    await nextTick();
    searchInput.value?.blur();
    return;
  }

  searchInput.value?.blur();
}

function selectSearchTab(tab: SearchTab) {
  activeSearchTab.value = tab;
}

async function openFolder(folder: FolderSummary) {
  commitSearch();
  await router.push(folderReadingRoute(folder.slug, folder.canonicalCreatorId));
}

function handleSearchMediaOpen() {
  commitSearch();
}

function describeFolder(folder: FolderSummary): string {
  const displayTitle = formatDisplayFolderTitle(folder).trim();
  const canonicalName = folder.canonicalCreatorName?.trim() ?? '';
  const showCanonicalName =
    canonicalName.length > 0 &&
    canonicalName.toLocaleLowerCase() !== displayTitle.toLocaleLowerCase();
  const matchedAlias = findMatchedFolderAlias(folder, trimmedSearchQuery.value, [
    displayTitle,
    canonicalName
  ]);
  const location = folder.breadcrumb ?? folder.folderPath;
  const postLabel = folder.imageCount === 1
    ? t('explore.folderPostsOne', { count: new Intl.NumberFormat(locale.value).format(folder.imageCount) })
    : t('explore.folderPostsOther', { count: new Intl.NumberFormat(locale.value).format(folder.imageCount) });

  const parts: string[] = [];
  if (showCanonicalName) {
    parts.push(canonicalName);
  }
  if (matchedAlias) {
    parts.push(t('explore.folderAliasContext', { alias: matchedAlias }));
  }
  parts.push(location, postLabel);
  return parts.join(' • ');
}

async function loadMore() {
  await exploreStore.loadMore();
}

async function loadMoreSearch() {
  if (activeSearchTab.value !== 'media' || searchDebounceTimer.value !== null) {
    return;
  }

  await exploreStore.loadMoreSearch();
}

async function retrySearch() {
  cancelSearchDebounce();
  if (hasActiveFilters.value) {
    await exploreStore.retrySearch(
      trimmedSearchQuery.value,
      searchDataGeneration.value,
      discoveryFilters.value
    );
  } else {
    await exploreStore.retrySearch(trimmedSearchQuery.value, searchDataGeneration.value);
  }
}

function isFilterPanelInputTarget(element: EventTarget | Element | null): boolean {
  if (!(element instanceof HTMLElement)) {
    return false;
  }
  const tagName = element.tagName;
  if (tagName !== 'INPUT' && tagName !== 'TEXTAREA' && tagName !== 'SELECT') {
    return false;
  }
  return Boolean(element.closest('[data-test="explore-filter-bar"]'));
}

function handleWindowKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || isComposingKeyEvent(event) || !isEscapeKey(event)) {
    return;
  }

  if (!isExploreForegroundActive()) {
    return;
  }

  if (isFilterPanelInputTarget(event.target) || isFilterPanelInputTarget(document.activeElement)) {
    return;
  }

  if (!hasActiveSearchOrFilter.value && !showRecentSearches.value) {
    return;
  }

  event.preventDefault();
  void handleEscape();
}

function handleDocumentPointerDown(event: PointerEvent) {
  if (!showRecentSearches.value) {
    return;
  }

  const target = event.target;
  if (target instanceof Node && searchContainer.value?.contains(target)) {
    return;
  }

  dismissRecentPopover();
}

onMounted(async () => {
  exploreStore.initializeRecentSearches();

  const tasks: Array<Promise<unknown>> = [];
  if (foldersStore.items.length === 0) {
    tasks.push(foldersStore.fetchFolders());
  }

  if (!hasActiveSearchOrFilter.value && !appStore.isLibraryUnavailable && authStore.accessGranted) {
    tasks.push(exploreStore.loadInitial());
  }

  window.addEventListener('keydown', handleWindowKeydown);
  document.addEventListener('pointerdown', handleDocumentPointerDown);
  await Promise.all(tasks);
});

onUnmounted(() => {
  disposed = true;
  cancelSearchDebounce();

  window.removeEventListener('keydown', handleWindowKeydown);
  document.removeEventListener('pointerdown', handleDocumentPointerDown);
});

function readRouteQueryValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value)) {
    return typeof value[0] === 'string' ? value[0] : '';
  }

  return '';
}

function parseSearchTab(value: unknown): SearchTab {
  return readRouteQueryValue(value) === 'folders' ? 'folders' : 'media';
}

function parseCommaList(value: unknown): string[] {
  const raw = readRouteQueryValue(value);
  if (!raw) return [];
  return [...new Set(raw.split(',').map((item) => item.trim()).filter(Boolean))];
}

function parseDiscoveryFiltersFromRoute(
  query: Record<string, unknown>,
  isAdmin: boolean
): WorkDiscoveryFilters {
  const next: WorkDiscoveryFilters = {};
  const tags = parseCommaList(query.tags);
  if (tags.length > 0) next.tags = tags;

  const tagExclude = parseCommaList(query.tagExclude);
  if (tagExclude.length > 0) next.tagExclude = tagExclude;

  const validLabels = new Set<CreatorGalleryLabel>(['cosplay', 'portrait', 'selfie', 'fuliji']);
  const labels = parseCommaList(query.label).filter((item): item is CreatorGalleryLabel =>
    validLabels.has(item as CreatorGalleryLabel)
  );
  if (labels.length > 0) next.label = labels;

  const rating = readRouteQueryValue(query.rating);
  if (rating === 'R15' || rating === 'R18') {
    next.rating = rating as ContentRating;
  }

  const hasVideo = readRouteQueryValue(query.hasVideo).toLowerCase();
  if (hasVideo === '1' || hasVideo === 'true') {
    next.hasVideo = true;
  }

  if (isAdmin) {
    const pref = readRouteQueryValue(query.preference);
    if (pref === 'liked' || pref === 'kept') {
      next.preference = pref;
    }
  }

  const sort = readRouteQueryValue(query.sort);
  // The default feed is random and text matches are ranked by relevance.
  if (
    (sort === 'oldest' || sort === 'media_count_desc') &&
    hasActiveExploreFilters(next) &&
    !readRouteQueryValue(query.q).trim()
  ) {
    next.sort = sort;
  }

  return next;
}
</script>

<style scoped>
.explore-view__search {
  box-shadow: inset 0 1px 0 var(--border);
}

.explore-view__tabs {
  align-items: center;
}

.explore-view__tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 2.6rem;
  padding: 0.62rem 1rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--muted);
  cursor: pointer;
  transition:
    border-color 0.15s ease,
    background-color 0.15s ease,
    color 0.15s ease,
    transform 0.15s ease;
}

.explore-view__tab:hover {
  border-color: color-mix(in srgb, var(--border) 52%, var(--accent) 48%);
  color: var(--text);
  transform: translateY(-1px);
}

.explore-view__tab--active,
.explore-view__tab--active:hover {
  border-color: transparent;
  background: var(--accent);
  color: var(--on-accent);
  box-shadow: 0 14px 28px rgba(var(--accent-rgb), 0.18);
  transition: transform 0.15s ease;
}

.explore-view__recent-popover {
  position: absolute;
  top: calc(100% + 0.5rem);
  inset-inline: 0;
  z-index: 20;
  display: grid;
  gap: 0.35rem;
  padding: 0.75rem 0.65rem 0.6rem;
  border: 1px solid var(--border);
  border-radius: 1.15rem;
  background: var(--surface);
  box-shadow: var(--shadow);
  max-height: min(28rem, calc(100dvh - 8rem));
  overflow-y: auto;
  overscroll-behavior: contain;
}

.explore-view__recent-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.1rem 0.5rem 0.35rem;
}

.explore-view__recent-clear {
  border: 0;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  padding: 0.2rem 0.35rem;
  border-radius: 0.5rem;
  font-size: 0.84rem;
  transition: color 0.15s ease, background-color 0.15s ease;
}

.explore-view__recent-clear:hover {
  background: var(--surface-hover);
  color: var(--text);
}

.explore-view__recent-list {
  display: grid;
  gap: 0.15rem;
}

.explore-view__recent-item {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  border-radius: 0.85rem;
  transition: background-color 0.15s ease;
}

.explore-view__recent-item:hover,
.explore-view__recent-item--active {
  background: var(--surface-hover);
}

.explore-view__recent-query {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  min-width: 0;
  flex: 1;
  min-height: 2.75rem;
  padding: 0.45rem 0.4rem 0.45rem 0.5rem;
  border: 0;
  border-radius: 0.85rem;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.explore-view__recent-query-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 2rem;
  height: 2rem;
  border-radius: 999px;
  background: var(--surface-alt);
  color: var(--muted);
  box-shadow: inset 0 0 0 1px var(--border);
}

.explore-view__recent-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 2.25rem;
  height: 2.25rem;
  margin-right: 0.25rem;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}

.explore-view__recent-remove:hover {
  background: var(--border);
  color: var(--text);
}

@media (max-width: 767.98px) {
  .explore-view__recent-popover {
    max-height: min(24rem, calc(100dvh - 10rem));
    overflow-y: auto;
  }

  .explore-view__recent-query {
    min-height: 2.85rem;
  }

  .explore-view__recent-remove {
    width: 2.5rem;
    height: 2.5rem;
  }
}

.explore-view__result {
  display: flex;
  align-items: center;
  gap: 0.9rem;
  width: 100%;
  padding: 0.65rem 0.3rem;
  border: 0;
  background: transparent;
  cursor: pointer;
  color: inherit;
  transition: background-color 0.15s ease;
}

.explore-view__result:hover {
  background: var(--surface-hover);
}

.explore-view__smart-notice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.65rem;
  padding: 0.7rem 1rem;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border) 55%);
  border-radius: 0.85rem;
  background: var(--accent-soft);
  color: var(--text);
  font-size: 0.86rem;
  font-weight: 600;
}

.explore-view__smart-notice--error {
  border-color: var(--status-danger-border);
  background: var(--status-danger-bg);
  color: var(--status-danger-strong);
}

.explore-view__smart-notice-link {
  color: var(--accent-strong);
  font-weight: 700;
  text-decoration: none;
}

.explore-view__smart-notice-link:hover {
  text-decoration: underline;
}

.explore-view__message-card {
  display: grid;
  gap: 0.6rem;
  padding: 1.35rem 1.45rem;
  border: 1px solid var(--border);
  border-radius: 1rem;
  background: var(--surface);
}

.explore-view__skeleton-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  grid-auto-flow: dense;
  gap: 0.2rem;
}

.explore-view__skeleton {
  aspect-ratio: 1 / 1;
  background: var(--surface-alt);
  animation: pulse 1.3s ease-in-out infinite;
}

@media (min-width: 1080px) {
  .explore-view__skeleton-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }

  .explore-view__skeleton--feature {
    grid-column: span 2;
    grid-row: span 2;
  }
}
</style>
