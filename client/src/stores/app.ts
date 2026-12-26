import { defineStore } from 'pinia';
import type { RouteLocationNormalized } from 'vue-router';

import {
  acknowledgeScanIssues,
  controlScanOperation,
  fetchAdminScanProgress,
  fetchAdminStats,
  fetchScanProgress,
  fetchStats as fetchStatus
} from '../api/gallery';
import {
  DEFAULT_LOCALE,
  i18n,
  isLocaleLoaded,
  loadLocaleMessages,
  resolvePreferredLocale,
  resolveSupportedLocale,
  syncDocumentLanguage,
  type SupportedLocale
} from '../locales';
import {
  ACCENT_COLORS,
  type AccentColor,
  type AppStatus,
  type AppStatusVolumeItem,
  type FeedMode,
  type FolderImageOrder,
  type ReelsFeedMode,
  type ScanControl,
  type ScanProgress,
  type ScanRunSummary
} from '../types/api';
import { clearCachedGalleryStatistics, clearCachedModeCovers } from '../utils/home-feed-cache';
import { useAuthStore } from './auth';
import { usePlacesStore } from './places';

interface AppState {
  stats: AppStatus | null;
  statsGeneration: number;
  statsContext: string | null;
  loadingStats: boolean;
  error: string | null;
  theme: 'light' | 'dark';
  locale: SupportedLocale;
  hasLocalLocaleOverride: boolean;
  videoMuted: boolean;
  lastOpenedFolderSlug: string | null;
  recentOpenedFolderSlugs: string[];
  // Creator identities for recent navigation, with legacy slugs supported during migration.
  recentOpenedCreatorKeys: string[];
  canPersistOpenedFolders: boolean;
  canPersistRecentCreators: boolean;
  imageModalBackgroundPath: string | null;
  reelModalBackgroundPath: string | null;
  statsPollFailures: number;
  statsPollTimer: number | null;
  scanStatusUnavailable: boolean;
  scanControlPending: boolean;
  scanControlError: boolean;
  acknowledgedScanResults: string[];
  scanAcknowledgementPending: boolean;
  scanAcknowledgementError: boolean;
  scanCompletion: { result: ScanRunSummary; surface: string | null } | null;
}

const LOCALE_STORAGE_KEY = 'foldergram-locale';
const VIDEO_MUTED_STORAGE_KEY = 'foldergram-video-muted';
const LAST_OPENED_FOLDER_STORAGE_KEY = 'foldergram-last-opened-folder';
const RECENT_OPENED_FOLDERS_STORAGE_KEY = 'foldergram-recent-opened-folders';
const RECENT_CREATORS_STORAGE_KEY = 'cosgallery-recent-viewed-creators';
const RECENT_OPENED_FOLDERS_LIMIT = 24;
const SCAN_PROGRESS_POLL_INTERVAL_MS = 1000;
const IDLE_SCAN_POLL_INTERVAL_MS = 5000;
const SCAN_COMPLETION_DURATION_MS = 6000;

interface ScanStoreRuntime {
  inFlightScanRequest: Promise<void> | null;
  scanSnapshotRevision: number;
  scanCapabilityGeneration: number;
  completionTimer: number | undefined;
  discoverScanUntil: number;
}

const scanRuntimes = new WeakMap<object, ScanStoreRuntime>();
function getScanRuntime(store: object): ScanStoreRuntime {
  let runtime = scanRuntimes.get(store);
  if (!runtime) {
    runtime = {
      inFlightScanRequest: null,
      scanSnapshotRevision: 0,
      scanCapabilityGeneration: 0,
      completionTimer: undefined,
      discoverScanUntil: 0
    };
    scanRuntimes.set(store, runtime);
  }
  return runtime;
}

// Only equivalent initialization reads share a promise. Explicit refreshes remain
// new generations, including refreshes following mutations in another view.
const initialStatusRequests = new WeakMap<object, { key: string; promise: Promise<void> }>();
function accessContextKey() {
  const auth = useAuthStore();
  return JSON.stringify([auth.role, auth.authenticated, auth.enabled, auth.accessMode, auth.capabilities]);
}

export function scanResultIdentityKey(result: Pick<ScanRunSummary, 'id' | 'started_at' | 'finished_at'>): string {
  return `${result.id}/${result.started_at}/${result.finished_at ?? ''}`;
}

// A missing key (null) may be initialized. A denied read (undefined) must
// never authorize overwriting history, even on later route changes.
function readPreference(key: string): string | null | undefined {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return undefined;
  }
}

function writePreference(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Browser storage is optional. The current session still uses Pinia.
  }
}

function parseStoredRecentFolderSlugs(value: string | null | undefined): string[] | undefined {
  if (value === null) return [];
  if (value === undefined) return undefined;

  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) {
      return undefined;
    }

    return parsed
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter((entry, index, items) => entry.length > 0 && items.indexOf(entry) === index)
      .slice(0, RECENT_OPENED_FOLDERS_LIMIT);
  } catch {
    return undefined;
  }
}

function getStoredLocalePreference(): SupportedLocale | null {
  return resolveSupportedLocale(readPreference(LOCALE_STORAGE_KEY));
}

function resolveSavedDefaultLocale(locale: string | null | undefined): SupportedLocale | null {
  return resolveSupportedLocale(locale);
}

function resolveAccentColor(value: unknown): AccentColor {
  return ACCENT_COLORS.includes(value as AccentColor) ? value as AccentColor : 'purple';
}

export const useAppStore = defineStore('app', {
  state: (): AppState => ({
    stats: null,
    statsGeneration: 0,
    statsContext: null,
    loadingStats: false,
    error: null,
    theme: 'light',
    locale: DEFAULT_LOCALE,
    hasLocalLocaleOverride: false,
    videoMuted: true,
    lastOpenedFolderSlug: null,
    recentOpenedFolderSlugs: [],
    recentOpenedCreatorKeys: [],
    canPersistOpenedFolders: true,
    canPersistRecentCreators: true,
    imageModalBackgroundPath: null,
    reelModalBackgroundPath: null,
    statsPollFailures: 0,
    statsPollTimer: null,
    scanStatusUnavailable: false,
    scanControlPending: false,
    scanControlError: false,
    acknowledgedScanResults: [],
    scanAcknowledgementPending: false,
    scanAcknowledgementError: false,
    scanCompletion: null
  }),
  getters: {
    isLibraryUnavailable: (state) => state.stats?.storage.available === false,
    libraryUnavailableReason: (state) => state.stats?.storage.reason ?? 'Configured library storage is unavailable.',
    storageVolumes: (state): AppStatusVolumeItem[] => state.stats?.volumes ?? [],
    offlineVolumes: (state): AppStatusVolumeItem[] =>
      (state.stats?.volumes ?? []).filter((volume) => volume.offlinePreserved || volume.state === 'disabled'),
    hasOfflineVolumes: (state): boolean =>
      state.stats?.hasOfflineVolumes === true ||
      (state.stats?.volumes ?? []).some((volume) => volume.offlinePreserved || volume.state === 'disabled'),
    offlineVolumeNames: (state): string[] =>
      state.stats?.offlineVolumeNames ??
      (state.stats?.volumes ?? [])
        .filter((volume) => volume.offlinePreserved || volume.state === 'disabled')
        .map((volume) => volume.displayName),
    hasWritableOnlineVolume: (state): boolean =>
      state.stats?.hasWritableOnlineVolume ?? state.stats?.storage.available !== false,
    isReadOnlyOfflineMode: (state): boolean => state.stats?.isReadOnlyOfflineMode === true,
    isLibraryRebuildRequired: (state) => state.stats?.libraryIndex.rebuildRequired === true,
    isScanning: (state) => state.stats?.scan.isScanning === true,
    isRebuilding: (state) => state.stats?.scan.isScanning === true && state.stats?.scan.scanReason === 'rebuild',
    hasCompletedScan: (state) => Boolean(state.stats?.scan.lastCompletedScan),
    isInitialScan: (state) => state.stats?.scan.isScanning === true && state.stats?.scan.lastCompletedScan === null,
    defaultHomeFeedMode: (state): FeedMode => state.stats?.preferences.defaultHomeFeedMode ?? 'random',
    accentColor: (state): AccentColor => resolveAccentColor(state.stats?.preferences.accentColor),
    savedDefaultLocale: (state): SupportedLocale | null => resolveSupportedLocale(state.stats?.preferences.defaultLocale ?? null),
    defaultReelsFeedMode: (state): ReelsFeedMode => state.stats?.preferences.defaultReelsFeedMode ?? 'random',
    defaultFolderImageOrder: (state): FolderImageOrder => state.stats?.preferences.defaultFolderImageOrder ?? 'newest',
    nestedFolderTitleFormat: (state) => state.stats?.preferences.nestedFolderTitleFormat ?? 'folder',
    treatStoriesAsFolders: (state) => state.stats?.preferences.treatStoriesAsFolders === true,
    treatCarouselsAsFolders: (state) => state.stats?.preferences.treatCarouselsAsFolders === true,
    isCarouselsReconciliationPending: (state) => state.stats?.carouselsMigration?.reconciliationPending === true,
    unacknowledgedScanIssues: (state): ScanRunSummary[] => {
      const issues = state.stats?.scan.recentIssues ?? [];
      if (state.acknowledgedScanResults.length === 0) {
        return issues;
      }
      const acknowledged = new Set(state.acknowledgedScanResults);
      return issues.filter((result) => !acknowledged.has(scanResultIdentityKey(result)));
    }
  },
  actions: {
    persistOpenedFolderState() {
      if (!this.canPersistOpenedFolders) return;
      writePreference(LAST_OPENED_FOLDER_STORAGE_KEY, this.lastOpenedFolderSlug);
      writePreference(
        RECENT_OPENED_FOLDERS_STORAGE_KEY,
        JSON.stringify(this.recentOpenedFolderSlugs.slice(0, RECENT_OPENED_FOLDERS_LIMIT))
      );
    },

    initializeLocale() {
      const rawStoredLocale = readPreference(LOCALE_STORAGE_KEY);
      const storedLocale = resolveSupportedLocale(rawStoredLocale);
      this.hasLocalLocaleOverride = !!storedLocale;

      if (rawStoredLocale && rawStoredLocale !== storedLocale) {
        writePreference(LOCALE_STORAGE_KEY, storedLocale);
      }

      // A fresh profile starts in Chinese, matching the initial HTML. Explicit
      // local preferences and the saved application default still take priority.
      this.setLocale(storedLocale ?? DEFAULT_LOCALE, { persist: false });
    },

    initializeLastOpenedFolder() {
      const savedSlug = readPreference(LAST_OPENED_FOLDER_STORAGE_KEY);
      const savedRecentSlugs = parseStoredRecentFolderSlugs(readPreference(RECENT_OPENED_FOLDERS_STORAGE_KEY));
      this.canPersistOpenedFolders = savedSlug !== undefined && savedRecentSlugs !== undefined;
      this.lastOpenedFolderSlug = savedSlug || null;
      const recent = savedRecentSlugs ?? [];
      this.recentOpenedFolderSlugs = this.lastOpenedFolderSlug
        ? [this.lastOpenedFolderSlug, ...recent.filter((slug) => slug !== this.lastOpenedFolderSlug)].slice(0, RECENT_OPENED_FOLDERS_LIMIT)
        : recent;

      this.persistOpenedFolderState();
      const savedCreators = readPreference(RECENT_CREATORS_STORAGE_KEY);
      const creatorKeys = parseStoredRecentFolderSlugs(savedCreators);
      // Only migrate a complete legacy history into an absent creator key.
      this.canPersistRecentCreators = savedCreators === null ? this.canPersistOpenedFolders : creatorKeys !== undefined;
      this.recentOpenedCreatorKeys = savedCreators === null ? [...this.recentOpenedFolderSlugs] : creatorKeys ?? [];
      this.persistRecentCreators();
    },

    setTheme(theme: 'light' | 'dark') {
      this.theme = theme;
      if (document.documentElement.dataset.theme !== theme) {
        document.documentElement.dataset.theme = theme;
      }
      if (document.documentElement.style.colorScheme !== theme) {
        document.documentElement.style.colorScheme = theme;
      }
    },

    setAccentColor(accentColor: AccentColor) {
      const resolved = resolveAccentColor(accentColor);
      if (document.documentElement.dataset.accent !== resolved) {
        document.documentElement.dataset.accent = resolved;
      }
      if (this.stats && this.stats.preferences.accentColor !== resolved) {
        this.stats.preferences.accentColor = resolved;
      }
    },

    setLocale(locale: string | SupportedLocale, options: { persist?: boolean } = {}) {
      const resolvedLocale = resolvePreferredLocale(locale);

      this.locale = resolvedLocale;
      if (!isLocaleLoaded(resolvedLocale)) {
        void loadLocaleMessages(resolvedLocale).catch(() => {
          // Keep fallback locale active if dynamic locale chunk fails to load.
        });
      }
      i18n.global.locale.value = resolvedLocale;
      syncDocumentLanguage(resolvedLocale);

      if (options.persist ?? true) {
        this.hasLocalLocaleOverride = true;
        writePreference(LOCALE_STORAGE_KEY, resolvedLocale);
      }
    },

    syncLocaleFromSavedDefault(defaultLocale: string | null | undefined) {
      if (this.hasLocalLocaleOverride || getStoredLocalePreference()) {
        return;
      }

      const resolvedLocale = resolveSavedDefaultLocale(defaultLocale);
      if (!resolvedLocale) {
        return;
      }

      this.setLocale(resolvedLocale, { persist: false });
    },

    syncLocaleFromStats(stats?: AppStatus | null) {
      this.syncLocaleFromSavedDefault((stats ?? this.stats)?.preferences.defaultLocale ?? null);
    },

    syncAccentFromStats(stats?: AppStatus | null) {
      document.documentElement.dataset.accent = resolveAccentColor((stats ?? this.stats)?.preferences.accentColor);
    },

    syncLocaleFromAuthStatus(defaultLocale: string | null | undefined) {
      this.syncLocaleFromSavedDefault(defaultLocale);
    },

    initializeVideoMuted() {
      this.videoMuted = readPreference(VIDEO_MUTED_STORAGE_KEY) !== 'false';
    },

    setVideoMuted(videoMuted: boolean) {
      this.videoMuted = videoMuted;
      writePreference(VIDEO_MUTED_STORAGE_KEY, String(videoMuted));
    },

    recordOpenedFolder(slug: string) {
      this.lastOpenedFolderSlug = slug;
      this.recentOpenedFolderSlugs = [slug, ...this.recentOpenedFolderSlugs.filter((entry) => entry !== slug)].slice(
        0,
        RECENT_OPENED_FOLDERS_LIMIT
      );
      this.persistOpenedFolderState();
      this.recordRecentCreator(slug);
    },

    persistRecentCreators() {
      if (!this.canPersistRecentCreators) return;
      writePreference(RECENT_CREATORS_STORAGE_KEY, JSON.stringify(this.recentOpenedCreatorKeys));
    },

    recordRecentCreator(key: string) {
      this.recentOpenedCreatorKeys = [key, ...this.recentOpenedCreatorKeys.filter((entry) => entry !== key)]
        .slice(0, RECENT_OPENED_FOLDERS_LIMIT);
      this.persistRecentCreators();
    },

    recordOpenedRoute(route: Pick<RouteLocationNormalized, 'name' | 'params'>) {
      if (route.name === 'canonical-creator' || route.name === 'canonical-work-gallery') {
        const rawId = route.params.creatorId;
        if (typeof rawId !== 'string' || !/^[1-9]\d*$/.test(rawId)) return;
        const creatorId = Number(rawId);
        if (!Number.isSafeInteger(creatorId)) return;
        this.recordRecentCreator(`creator:${creatorId}`);
      } else if ((route.name === 'folder' || route.name === 'work-gallery') && typeof route.params.slug === 'string') {
        const slug = route.params.slug.trim();
        if (slug) this.recordOpenedFolder(slug);
      }
    },

    setImageModalBackground(path: string) {
      this.imageModalBackgroundPath = path;
    },

    clearImageModalBackground() {
      this.imageModalBackgroundPath = null;
    },

    setReelModalBackground(path: string) {
      this.reelModalBackgroundPath = path;
    },

    clearReelModalBackground() {
      this.reelModalBackgroundPath = null;
    },

    isScanResultAcknowledged(result: Pick<ScanRunSummary, 'id' | 'started_at' | 'finished_at'>): boolean {
      return this.acknowledgedScanResults.includes(scanResultIdentityKey(result));
    },

    async acknowledgeScanResults(results: readonly ScanRunSummary[]): Promise<boolean> {
      const terminalResults = results.filter((result): result is ScanRunSummary & { finished_at: string } =>
        Boolean(result && typeof result.finished_at === 'string' && result.finished_at.length > 0)
      );
      if (terminalResults.length === 0 || !this.shouldUseAdminScanProgress() || this.scanAcknowledgementPending) {
        return false;
      }

      const keys = terminalResults.map(scanResultIdentityKey);
      if (keys.every((key) => this.acknowledgedScanResults.includes(key))) {
        return true;
      }

      const contextKey = accessContextKey();
      this.scanAcknowledgementPending = true;
      this.scanAcknowledgementError = false;
      try {
        const response = await acknowledgeScanIssues(terminalResults);
        if (accessContextKey() !== contextKey) {
          return false;
        }
        // Keep an older in-flight poll from restoring issues already saved as acknowledged.
        this.acknowledgedScanResults = [...new Set([...this.acknowledgedScanResults, ...keys])].slice(-50);
        if (this.stats?.scan) {
          const nextIssues = response.recentIssues ?? (this.stats.scan.recentIssues ?? []).filter(
            (entry) => !this.acknowledgedScanResults.includes(scanResultIdentityKey(entry))
          );
          this.stats.scan = {
            ...this.stats.scan,
            recentIssues: nextIssues
          };
        }
        return true;
      } catch {
        if (accessContextKey() === contextKey) {
          this.scanAcknowledgementError = true;
        }
        return false;
      } finally {
        if (accessContextKey() === contextKey) {
          this.scanAcknowledgementPending = false;
        }
      }
    },

    markLibraryRebuildStarted() {
      if (!this.stats) {
        return;
      }

      this.error = null;
      this.stats = {
        ...this.stats,
        folders: 0,
        indexedImages: 0,
        indexedVideos: 0,
        scan: {
          ...this.stats.scan,
          isScanning: true,
          scanReason: 'rebuild',
          phase: 'discovery',
          startedAt: new Date().toISOString(),
          runId: null,
          migrationTotalRows: 0,
          processedMigrationRows: 0,
          migratedDerivativeFiles: 0,
          missingDerivativeFiles: 0,
          repairedDerivativeFiles: 0,
          backfilledAssetKeys: 0,
          discoveredFolders: 0,
          processedFolders: 0,
          discoveredImages: 0,
          processedImages: 0,
          queuedDerivativeJobs: 0,
          processedDerivativeJobs: 0,
          generatedThumbnails: 0,
          generatedPreviews: 0,
          currentOperation: 'discovering_media',
          currentFile: null,
          currentPhaseMessage: 'Discovering folders and media for the current gallery root.',
          currentFolder: null
        }
      };
      this.startStatsPolling();
    },

    showScanCompletion(result: ScanRunSummary | null, surface: string | null) {
      if (
        !result
        || !this.shouldUseAdminScanProgress()
        || (this.stats?.scan.lastCompletedScan?.id ?? 0) > result.id
        || (this.scanCompletion?.result.id ?? 0) > result.id
      ) {
        return;
      }

      const runtime = getScanRuntime(this);
      window.clearTimeout(runtime.completionTimer);
      this.scanCompletion = {
        result: { ...result, error_text: null, warning_text: null },
        surface
      };
      if (surface !== null) {
        runtime.completionTimer = window.setTimeout(() => {
          if (this.scanCompletion?.surface === surface) {
            this.scanCompletion = null;
          }
        }, SCAN_COMPLETION_DURATION_MS);
      }
    },

    reviewDeferredScanCompletion() {
      if (this.scanCompletion?.surface === null) {
        this.scanCompletion = null;
      }
    },

    discardSupersededScanCompletion(latest: ScanRunSummary | null) {
      if (!latest || !this.scanCompletion || latest.id <= this.scanCompletion.result.id) {
        return;
      }

      const runtime = getScanRuntime(this);
      window.clearTimeout(runtime.completionTimer);
      this.scanCompletion = null;
    },

    leaveScanSurface(fullPath: string) {
      if (this.scanCompletion?.surface === fullPath) {
        const runtime = getScanRuntime(this);
        window.clearTimeout(runtime.completionTimer);
        this.scanCompletion = null;
      }
    },

    scanStatusPending() {
      const runtime = getScanRuntime(this);
      runtime.discoverScanUntil = Date.now() + 3000;
      this.refreshVisibleScanStatus();
    },

    startStatsPolling() {
      if (this.statsPollTimer !== null || document.visibilityState === 'hidden') {
        return;
      }

      const runtime = getScanRuntime(this);
      const delay = this.stats?.scan.isScanning || Date.now() < runtime.discoverScanUntil
        ? SCAN_PROGRESS_POLL_INTERVAL_MS
        : IDLE_SCAN_POLL_INTERVAL_MS;

      this.statsPollTimer = window.setTimeout(() => {
        if (document.visibilityState === 'hidden') {
          this.statsPollTimer = null;
          return;
        }

        const timer = this.statsPollTimer;
        void this.refreshScanProgress().finally(() => {
          if (this.statsPollTimer !== timer) {
            return;
          }
          this.statsPollTimer = null;
          this.startStatsPolling();
        });
      }, delay);
    },

    stopStatsPolling() {
      if (this.statsPollTimer === null) {
        return;
      }

      window.clearTimeout(this.statsPollTimer);
      this.statsPollTimer = null;
    },

    refreshVisibleScanStatus() {
      this.stopStatsPolling();
      if (document.visibilityState === 'hidden') {
        return;
      }

      void this.refreshScanProgress();
      this.startStatsPolling();
    },

    resetScanCapability() {
      const runtime = getScanRuntime(this);
      runtime.scanCapabilityGeneration += 1;
      runtime.inFlightScanRequest = null;
      window.clearTimeout(runtime.completionTimer);
      this.scanCompletion = null;
      this.scanControlPending = false;
      this.scanControlError = false;
      if (this.stats && !this.shouldUseAdminScanProgress()) {
        const { lastCompletedScan, operation } = this.stats.scan;
        this.updateScanProgress({
          ...this.stats.scan,
          currentFile: null,
          currentFolder: null,
          recentIssues: [],
          operation: operation && { state: operation.state, controls: [] },
          lastCompletedScan: lastCompletedScan && { ...lastCompletedScan, error_text: null, warning_text: null }
        });
      }
    },

    resetProtectedState() {
      const runtime = getScanRuntime(this);
      this.statsGeneration += 1;
      initialStatusRequests.delete(this);
      this.statsContext = null;
      this.stopStatsPolling();
      this.resetScanCapability();
      runtime.discoverScanUntil = 0;
      this.stats = null;
      this.statsPollFailures = 0;
      this.scanStatusUnavailable = false;
      this.loadingStats = false;
      this.error = null;
      this.imageModalBackgroundPath = null;
      this.reelModalBackgroundPath = null;
      this.acknowledgedScanResults = [];
      this.scanAcknowledgementPending = false;
      this.scanAcknowledgementError = false;
      clearCachedGalleryStatistics();
      clearCachedModeCovers();
    },

    shouldUseAdminScanProgress() {
      return useAuthStore().canAccessSettings;
    },

    updateScanProgress(progress: ScanProgress) {
      if (!this.stats) {
        return;
      }

      const runtime = getScanRuntime(this);
      runtime.scanSnapshotRevision += 1;
      this.discardSupersededScanCompletion(progress.lastCompletedScan);
      if (JSON.stringify(this.stats.scan) === JSON.stringify(progress)) {
        return;
      }
      this.stats = {
        ...this.stats,
        scan: progress
      };
    },

    removeIndexedImage(removedFolderCount = 0, mediaType: 'image' | 'video' = 'image') {
      if (!this.stats) {
        return;
      }

      this.stats.folders = Math.max(0, this.stats.folders - removedFolderCount);
      this.stats.indexedImages = Math.max(0, this.stats.indexedImages - 1);
      if (mediaType === 'video') {
        this.stats.indexedVideos = Math.max(0, this.stats.indexedVideos - 1);
      }
    },

    removeFolder(deletedImageCount: number) {
      if (!this.stats) {
        return;
      }

      this.stats.folders = Math.max(0, this.stats.folders - 1);
      this.stats.indexedImages = Math.max(0, this.stats.indexedImages - deletedImageCount);
    },

    ensureStatus(force = false): Promise<void> {
      const key = () => `${this.statsGeneration}:${accessContextKey()}`;
      const pending = initialStatusRequests.get(this);
      if (!force && pending?.key === key()) return pending.promise;
      if (!force && this.stats && this.statsContext === accessContextKey()) return Promise.resolve();
      const promise = this.fetchStats({ lightweight: true, background: force });
      const entry = { key: key(), promise };
      initialStatusRequests.set(this, entry);
      void promise.finally(() => {
        if (initialStatusRequests.get(this) === entry) initialStatusRequests.delete(this);
      });
      return promise;
    },

    async fetchStats(options: { background?: boolean; lightweight?: boolean } = {}) {
      // Stats calls also follow mutations: do not share an older read with a
      // newer refresh. Only the latest request in this access context may win.
      this.statsGeneration += 1;
      const runtime = getScanRuntime(this);
      const requestRevision = runtime.scanSnapshotRevision;
      const admin = !options.lightweight && this.shouldUseAdminScanProgress();
      const contextKey = () => `${this.statsGeneration}:${accessContextKey()}`;
      const key = contextKey();
      const current = () => contextKey() === key;
      if (!options.background) {
        this.loadingStats = true;
        this.error = null;
      }
      try {
        const stats = admin ? await fetchAdminStats() : await fetchStatus();
        if (!current()) return;
        const previous = this.stats?.scan;
        const sameProgress =
          !admin
          && previous
          && previous.isScanning === stats.scan.isScanning
          && previous.runId === stats.scan.runId
          && previous.lastCompletedScan?.id === stats.scan.lastCompletedScan?.id;
        const scan =
          previous && (requestRevision !== runtime.scanSnapshotRevision || sameProgress)
            ? previous
            : !admin && previous?.recentIssues && stats.scan.recentIssues === undefined
              ? { ...stats.scan, recentIssues: previous.recentIssues }
              : stats.scan;
        this.discardSupersededScanCompletion(scan.lastCompletedScan);
        this.stats = { ...stats, scan };
        this.statsContext = accessContextKey();
        usePlacesStore().syncAvailabilityFromStats(this.stats.hasPlaces);
        this.syncLocaleFromStats(this.stats);
        this.syncAccentFromStats(this.stats);
        if (options.background && this.error) this.error = null;
      } catch (error) {
        if (!current()) return;
        const message = error instanceof Error ? error.message : 'Unable to load app stats';
        if (!options.background) {
          this.error = message;
        }
      } finally {
        if (current()) this.loadingStats = false;
      }
    },

    async sendScanControl(action: ScanControl) {
      const operation = this.stats?.scan.operation;
      if (
        !useAuthStore().canManageLibrary
        || !operation?.id
        || !operation.controls.includes(action)
        || this.scanControlPending
        || this.scanStatusUnavailable
      ) {
        return;
      }

      const runtime = getScanRuntime(this);
      const requestGeneration = runtime.scanCapabilityGeneration;
      this.scanControlPending = true;
      this.scanControlError = false;
      try {
        const { operation: updated } = await controlScanOperation(operation.id, action);
        const scan = this.stats?.scan;
        if (
          requestGeneration === runtime.scanCapabilityGeneration
          && this.shouldUseAdminScanProgress()
          && scan?.operation?.id === updated.id
          && scan?.isScanning
        ) {
          this.updateScanProgress({ ...scan, operation: updated });
        }
      } catch {
        if (requestGeneration === runtime.scanCapabilityGeneration) {
          this.scanControlError = true;
        }
      } finally {
        if (requestGeneration === runtime.scanCapabilityGeneration) {
          // Wait out an older read before requesting a fresh post-mutation snapshot.
          await runtime.inFlightScanRequest;
          if (requestGeneration === runtime.scanCapabilityGeneration) {
            this.scanControlPending = false;
            this.refreshVisibleScanStatus();
          }
        }
      }
    },

    async refreshScanProgress() {
      const runtime = getScanRuntime(this);
      if (runtime.inFlightScanRequest) {
        return runtime.inFlightScanRequest;
      }

      const requestCapabilityGeneration = runtime.scanCapabilityGeneration;
      const initialStatsGeneration = this.statsGeneration;
      const initialContext = accessContextKey();
      const admin = this.shouldUseAdminScanProgress();
      const isStillCurrent = () =>
        requestCapabilityGeneration === runtime.scanCapabilityGeneration
        && initialContext === accessContextKey()
        && admin === this.shouldUseAdminScanProgress();

      const request = (async () => {
        try {
          if (!this.stats) {
            await this.fetchStats({ background: true, lightweight: true });
            if (!this.stats) {
              throw new Error('Status unavailable');
            }
          } else if (this.statsGeneration !== initialStatsGeneration) {
            return;
          }
          if (!isStillCurrent()) {
            return;
          }

          const generationAfterStatus = this.statsGeneration;
          const progress = admin ? await fetchAdminScanProgress() : await fetchScanProgress();
          if (!isStillCurrent() || this.statsGeneration !== generationAfterStatus) {
            return;
          }

          const previous = this.stats?.scan;
          if (previous?.operation?.id !== progress.operation?.id) {
            this.scanControlError = false;
          }
          this.updateScanProgress(progress);
          this.statsPollFailures = 0;
          this.scanStatusUnavailable = false;

          if (this.error) {
            this.error = null;
          }

          if (
            (previous?.isScanning && !progress.isScanning)
            || previous?.lastCompletedScan?.id !== progress.lastCompletedScan?.id
          ) {
            await this.fetchStats({ background: true, lightweight: true });
          }
        } catch {
          if (!isStillCurrent()) {
            return;
          }

          this.statsPollFailures += 1;
          if (this.statsPollFailures >= 2) {
            this.scanStatusUnavailable = true;
          }
        }
      })();

      runtime.inFlightScanRequest = request;
      try {
        await request;
      } finally {
        if (runtime.inFlightScanRequest === request) {
          runtime.inFlightScanRequest = null;
        }
      }
    }
  }
});
