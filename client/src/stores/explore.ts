import { defineStore } from 'pinia';

import { fetchFeed, fetchFeedSearch } from '../api/gallery';
import type { FeedItem, WorkDiscoveryFilters } from '../types/api';
import { updateCaptionInItems } from '../utils/caption';
import { resolveReadingProgressRole } from '../utils/work-reading-progress';
import { useAuthStore } from './auth';

function exploreAuthSnapshot(): string {
  const authStore = useAuthStore();
  return `${authStore.accessGranted}:${authStore.authenticated}:${authStore.role}:${authStore.isAdmin}`;
}

export function hasActiveExploreFilters(filters?: WorkDiscoveryFilters | null): boolean {
  if (!filters) {
    return false;
  }
  return Boolean(
    (filters.tags && filters.tags.length > 0) ||
      (filters.tagAny && filters.tagAny.length > 0) ||
      (filters.tagExclude && filters.tagExclude.length > 0) ||
      (filters.label && filters.label.length > 0) ||
      filters.rating !== undefined ||
      filters.hasVideo !== undefined ||
      filters.preference !== undefined
  );
}

export function serializeExploreFilters(filters?: WorkDiscoveryFilters | null): string {
  if (!hasActiveExploreFilters(filters) || !filters) {
    return '';
  }
  const normalized = {
    tags: filters.tags ? [...filters.tags].sort() : [],
    tagAny: filters.tagAny ? [...filters.tagAny].sort() : [],
    tagExclude: filters.tagExclude ? [...filters.tagExclude].sort() : [],
    label: filters.label ? [...filters.label].sort() : [],
    rating: filters.rating ?? null,
    hasVideo: filters.hasVideo ?? null,
    preference: filters.preference ?? null,
    sort: filters.sort && filters.sort !== 'newest' ? filters.sort : 'newest'
  };
  return JSON.stringify(normalized);
}

type HistoryReadFailure = 'invalid' | 'unavailable' | null;

interface ExploreState {
  items: FeedItem[];
  page: number;
  limit: number;
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  initialized: boolean;
  randomSeed: number | null;
  feedRequestToken: number;
  recentHistory: {
    key: string;
    queries: string[];
    readFailure: HistoryReadFailure;
    sessionOnly: boolean;
  } | null;
  searchQuery: string;
  searchFilters: WorkDiscoveryFilters | null;
  searchFilterKey: string;
  searchItems: FeedItem[];
  searchPage: number;
  searchLimit: number;
  searchHasMore: boolean;
  searchLoading: boolean;
  searchError: string | null;
  searchInitialized: boolean;
  searchRequestToken: number;
  searchDataGeneration: string | null;
  captionVersion: number;
  searchCaptionVersion: number;
}

const RECENT_SEARCHES_STORAGE_KEY = 'foldergram-recent-search-queries';
const RECENT_SEARCH_LIMIT = 12;
const MIN_COMMITTED_SEARCH_LENGTH = 3;
const MIN_COMMITTED_CJK_CHARACTERS = 2;
const CJK_CHARACTER_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

function createRandomSeed(): number {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject?.getRandomValues) {
    return cryptoObject.getRandomValues(new Uint32Array(1))[0] ?? Math.floor(Math.random() * 2_147_483_647);
  }

  return Math.floor(Math.random() * 2_147_483_647);
}

function formatSearchQuery(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function normalizeSearchQuery(value: string): string {
  return formatSearchQuery(value).toLocaleLowerCase();
}

function hasEnoughCommittedSearchCharacters(formattedQuery: string): boolean {
  if (Array.from(formattedQuery).length >= MIN_COMMITTED_SEARCH_LENGTH) {
    return true;
  }

  const cjkMatches = formattedQuery.match(CJK_CHARACTER_PATTERN);
  return (cjkMatches?.length ?? 0) >= MIN_COMMITTED_CJK_CHARACTERS;
}

export function parseStoredRecentSearchQueries(value: string | null): string[] | null {
  if (value === null) {
    return [];
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) {
      return null;
    }

    const seen = new Set<string>();

    return parsed
      .filter((entry): entry is string => typeof entry === 'string')
      .map(formatSearchQuery)
      .filter((entry) => {
        if (!hasEnoughCommittedSearchCharacters(entry)) {
          return false;
        }

        const normalizedEntry = normalizeSearchQuery(entry);
        if (seen.has(normalizedEntry)) {
          return false;
        }

        seen.add(normalizedEntry);
        return true;
      })
      .slice(0, RECENT_SEARCH_LIMIT);
  } catch {
    return null;
  }
}

function isPrefixVariant(previousQuery: string, nextQuery: string): boolean {
  return previousQuery.startsWith(nextQuery) || nextQuery.startsWith(previousQuery);
}

export const useExploreStore = defineStore('explore', {
  state: (): ExploreState => ({
    items: [],
    page: 1,
    limit: 30,
    hasMore: true,
    loading: false,
    error: null,
    initialized: false,
    randomSeed: null,
    feedRequestToken: 0,
    recentHistory: null,
    searchQuery: '',
    searchFilters: null,
    searchFilterKey: '',
    searchItems: [],
    searchPage: 1,
    searchLimit: 30,
    searchHasMore: false,
    searchLoading: false,
    searchError: null,
    searchInitialized: false,
    searchRequestToken: 0,
    searchDataGeneration: null,
    captionVersion: 0,
    searchCaptionVersion: 0
  }),
  getters: {
    recentSearchKey(): string | null {
      const auth = useAuthStore();
      if (!auth.ready || !auth.statusConfirmed || !auth.accessGranted) return null;
      if (auth.enabled) {
        return `${RECENT_SEARCHES_STORAGE_KEY}:v1:${resolveReadingProgressRole(auth)}`;
      }
      // Legacy history has no owner. Only a confirmed unprotected library may use it.
      return !auth.error && auth.accessMode === 'off' && auth.authenticated && auth.role === 'admin' && auth.isAdmin
        ? RECENT_SEARCHES_STORAGE_KEY
        : null;
    },
    recentSearchQueries(): string[] {
      const history = this.recentHistory;
      return history && history.key === this.recentSearchKey ? history.queries : [];
    }
  },
  actions: {
    reset() {
      this.feedRequestToken += 1;
      this.items = [];
      this.page = 1;
      this.hasMore = true;
      this.loading = false;
      this.error = null;
      this.initialized = false;
      this.randomSeed = null;
      this.resetSearch();
    },

    invalidate() {
      this.reset();
    },

    resetSearch() {
      this.searchRequestToken += 1;
      this.searchQuery = '';
      this.searchFilters = null;
      this.searchFilterKey = '';
      this.searchItems = [];
      this.searchPage = 1;
      this.searchHasMore = false;
      this.searchLoading = false;
      this.searchError = null;
      this.searchInitialized = false;
      this.searchDataGeneration = null;
    },

    initializeRecentSearches() {
      const key = this.recentSearchKey;
      if (!key) {
        this.recentHistory = null;
        return;
      }
      if (this.recentHistory?.key === key) return;

      let queries: string[] | null = null;
      let readFailure: HistoryReadFailure = null;
      try {
        queries = parseStoredRecentSearchQueries(window.localStorage.getItem(key));
        if (queries === null) readFailure = 'invalid';
      } catch {
        readFailure = 'unavailable';
      }
      this.recentHistory = { key, queries: queries ?? [], readFailure, sessionOnly: false };
    },

    persistRecentSearches(queries: string[] | null) {
      const history = this.recentHistory;
      if (!history || history.key !== this.recentSearchKey) return;
      history.queries = queries ?? [];
      // Only an explicit clear can reset malformed data. Leave unreadable storage untouched.
      if (history.readFailure === 'unavailable' || (history.readFailure === 'invalid' && queries !== null)) {
        history.sessionOnly = true;
        return;
      }
      try {
        if (queries === null) window.localStorage.removeItem(history.key);
        else window.localStorage.setItem(history.key, JSON.stringify(queries));
        history.readFailure = null;
        history.sessionOnly = false;
      } catch {
        history.sessionOnly = true;
      }
    },

    ensureRandomSeed() {
      if (this.randomSeed !== null) {
        return this.randomSeed;
      }

      this.randomSeed = createRandomSeed();
      return this.randomSeed;
    },

    recordRecentSearch(query: string) {
      const formattedQuery = formatSearchQuery(query);
      if (!hasEnoughCommittedSearchCharacters(formattedQuery)) {
        return;
      }

      this.initializeRecentSearches();

      const normalizedQuery = normalizeSearchQuery(formattedQuery);
      let nextQueries = this.recentSearchQueries.filter(
        (entry) => normalizeSearchQuery(entry) !== normalizedQuery
      );
      const mostRecentQuery = nextQueries[0];

      if (
        mostRecentQuery &&
        isPrefixVariant(normalizeSearchQuery(mostRecentQuery), normalizedQuery)
      ) {
        nextQueries = nextQueries.slice(1);
      }

      this.persistRecentSearches([formattedQuery, ...nextQueries].slice(0, RECENT_SEARCH_LIMIT));
    },

    removeRecentSearch(query: string) {
      const normalizedTarget = normalizeSearchQuery(query);
      if (normalizedTarget.length === 0) {
        return;
      }

      this.initializeRecentSearches();

      const nextQueries = this.recentSearchQueries.filter(
        (entry) => normalizeSearchQuery(entry) !== normalizedTarget
      );
      if (nextQueries.length === this.recentSearchQueries.length) {
        return;
      }

      this.persistRecentSearches(nextQueries);
    },

    clearRecentSearches() {
      this.initializeRecentSearches();
      this.persistRecentSearches(null);
    },

    updateImageCaption(id: number, caption: string | null) {
      this.items = updateCaptionInItems(this.items, id, caption);
      this.searchItems = updateCaptionInItems(this.searchItems, id, caption);
      this.captionVersion += 1;
    },

    async loadInitial(force = false) {
      if (this.loading && !force) {
        return;
      }

      if (this.initialized && !force) {
        return;
      }

      this.feedRequestToken += 1;
      this.loading = false;
      this.items = [];
      this.page = 1;
      this.hasMore = true;
      this.error = null;
      this.initialized = false;
      this.randomSeed = force ? createRandomSeed() : this.randomSeed;
      await this.loadMore();
    },

    async loadMore() {
      if (this.loading || !this.hasMore) {
        return;
      }

      const requestToken = ++this.feedRequestToken;
      const authSnapshot = exploreAuthSnapshot();
      this.loading = true;
      this.error = null;

      try {
        const payload = await fetchFeed(
          this.page,
          this.limit,
          'random',
          this.ensureRandomSeed()
        );
        if (requestToken !== this.feedRequestToken || exploreAuthSnapshot() !== authSnapshot) {
          return;
        }
        this.items.push(...payload.items);
        this.page += 1;
        this.hasMore = payload.hasMore;
        this.initialized = true;
      } catch (error) {
        if (requestToken !== this.feedRequestToken || exploreAuthSnapshot() !== authSnapshot) {
          return;
        }
        this.error =
          error instanceof Error ? error.message : 'Unable to load explore feed';
      } finally {
        if (requestToken === this.feedRequestToken) {
          this.loading = false;
        }
      }
    },

    canReuseSearch(
      query: string,
      dataGeneration: string | null = null,
      filters?: WorkDiscoveryFilters | null
    ): boolean {
      const normalizedQuery = query.trim();
      const filterKey = serializeExploreFilters(filters);
      if (normalizedQuery.length === 0 && filterKey.length === 0) {
        return false;
      }

      if (normalizedQuery.length > 0 && this.searchCaptionVersion !== this.captionVersion) {
        return false;
      }

      return (
        this.searchQuery === normalizedQuery &&
        this.searchFilterKey === filterKey &&
        (this.searchInitialized || (this.searchLoading && dataGeneration !== null)) &&
        this.searchError === null &&
        this.searchDataGeneration === dataGeneration
      );
    },

    startSearch(
      query: string,
      dataGeneration: string | null = null,
      filters?: WorkDiscoveryFilters | null
    ) {
      const normalizedQuery = query.trim();
      const activeFilters = hasActiveExploreFilters(filters) && filters ? { ...filters } : null;
      const filterKey = serializeExploreFilters(activeFilters);

      if (normalizedQuery.length === 0 && filterKey.length === 0) {
        this.resetSearch();
        return;
      }

      this.searchRequestToken += 1;
      this.searchQuery = normalizedQuery;
      this.searchFilters = activeFilters;
      this.searchFilterKey = filterKey;
      this.searchItems = [];
      this.searchPage = 1;
      this.searchHasMore = true;
      this.searchLoading = false;
      this.searchError = null;
      this.searchInitialized = false;
      this.searchDataGeneration = dataGeneration;
      this.searchCaptionVersion = this.captionVersion;
    },

    async loadSearch(
      query: string,
      force = false,
      dataGeneration: string | null = null,
      filters?: WorkDiscoveryFilters | null
    ) {
      const normalizedQuery = query.trim();
      const activeFilters = hasActiveExploreFilters(filters) && filters ? { ...filters } : null;

      if (normalizedQuery.length === 0 && !activeFilters) {
        this.resetSearch();
        return;
      }

      if (!force && this.canReuseSearch(normalizedQuery, dataGeneration, activeFilters)) {
        return;
      }

      this.startSearch(normalizedQuery, dataGeneration, activeFilters);
      await this.loadMoreSearch();
    },

    async loadMoreSearch() {
      if (
        this.searchLoading ||
        !this.searchHasMore ||
        (this.searchQuery.length === 0 && this.searchFilterKey.length === 0)
      ) {
        return;
      }

      const requestToken = this.searchRequestToken;
      const authSnapshot = exploreAuthSnapshot();
      const query = this.searchQuery;
      const filterKey = this.searchFilterKey;
      const filters = this.searchFilters;
      const page = this.searchPage;

      this.searchLoading = true;
      this.searchError = null;

      try {
        const payload = filters
          ? await fetchFeedSearch(query, page, this.searchLimit, filters)
          : await fetchFeedSearch(query, page, this.searchLimit);
        if (
          requestToken !== this.searchRequestToken ||
          exploreAuthSnapshot() !== authSnapshot ||
          query !== this.searchQuery ||
          filterKey !== this.searchFilterKey ||
          page !== this.searchPage
        ) {
          return;
        }

        this.searchItems.push(...payload.items);
        this.searchPage += 1;
        this.searchHasMore = payload.hasMore;
        this.searchInitialized = true;
      } catch (error) {
        if (
          requestToken !== this.searchRequestToken ||
          exploreAuthSnapshot() !== authSnapshot ||
          query !== this.searchQuery ||
          filterKey !== this.searchFilterKey ||
          page !== this.searchPage
        ) {
          return;
        }

        this.searchError =
          error instanceof Error ? error.message : 'Unable to search posts';
        this.searchHasMore = false;
        this.searchInitialized = true;
      } finally {
        if (requestToken === this.searchRequestToken) {
          this.searchLoading = false;
        }
      }
    },

    async retrySearch(
      query?: string,
      dataGeneration?: string | null,
      filters?: WorkDiscoveryFilters | null
    ) {
      if (this.searchLoading) return;
      const retryQuery = query ?? this.searchQuery;
      const nextFilters = filters === undefined ? this.searchFilters : filters;
      const nextFilterKey = serializeExploreFilters(nextFilters);
      const nextGeneration = dataGeneration === undefined ? this.searchDataGeneration : dataGeneration;
      if (
        retryQuery.trim() !== this.searchQuery ||
        nextFilterKey !== this.searchFilterKey ||
        nextGeneration !== this.searchDataGeneration ||
        (retryQuery.trim().length > 0 && this.searchCaptionVersion !== this.captionVersion)
      ) {
        await this.loadSearch(retryQuery, true, nextGeneration, nextFilters);
        return;
      }
      if (!this.searchError) return;
      // Resume the failed page; keep earlier results and the current query.
      this.searchHasMore = true;
      await this.loadMoreSearch();
    }
  }
});
