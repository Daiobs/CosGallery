import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as locales from '../locales';
import { DEFAULT_LOCALE, i18n } from '../locales';
import { ACCENT_COLORS, type AppStatus, type ScanRunSummary } from '../types/api';
import { scanResultIdentityKey, useAppStore } from './app';
import { useAuthStore } from './auth';

const {
  acknowledgeScanIssuesMock,
  controlScanOperationMock,
  fetchAdminScanProgressMock,
  fetchAdminStatsMock,
  fetchScanProgressMock,
  fetchStatusMock
} = vi.hoisted(() => ({
  acknowledgeScanIssuesMock: vi.fn(),
  controlScanOperationMock: vi.fn(),
  fetchAdminScanProgressMock: vi.fn(),
  fetchAdminStatsMock: vi.fn(),
  fetchScanProgressMock: vi.fn(),
  fetchStatusMock: vi.fn()
}));

vi.mock('../api/gallery', () => ({
  acknowledgeScanIssues: acknowledgeScanIssuesMock,
  controlScanOperation: controlScanOperationMock,
  fetchAdminScanProgress: fetchAdminScanProgressMock,
  fetchAdminStats: fetchAdminStatsMock,
  fetchScanProgress: fetchScanProgressMock,
  fetchStats: fetchStatusMock
}));

function setNavigatorLocales(locales: string[], language = locales[0] ?? 'en-US') {
  Object.defineProperty(window.navigator, 'languages', {
    configurable: true,
    value: locales
  });

  Object.defineProperty(window.navigator, 'language', {
    configurable: true,
    value: language
  });
}

function createAppStatus(defaultLocale: AppStatus['preferences']['defaultLocale'] = null): AppStatus {
  return {
    folders: 3,
    indexedImages: 18,
    indexedVideos: 6,
    scan: {
      isScanning: false,
      scanReason: null,
      phase: 'idle',
      startedAt: null,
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
      currentOperation: null,
      currentFile: null,
      currentPhaseMessage: null,
      currentFolder: null,
      lastCompletedScan: null
    },
    storage: {
      available: true,
      reason: null
    },
    libraryIndex: {
      rebuildRequired: false,
      reason: null,
      ignoredRootMediaCount: 0
    },
    preferences: {
      defaultLocale,
      defaultHomeFeedMode: 'random',
      defaultReelsFeedMode: 'random',
      defaultFolderImageOrder: 'newest',
      treatStoriesAsFolders: false
    },
    storiesMigration: {
      hasLegacyStoriesCandidates: false,
      decisionPending: false
    }
  };
}

describe('browser-local creator history', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
  });

  it('keeps legacy history and restores canonical creator visits in the latest order after reload', () => {
    window.localStorage.setItem('foldergram-last-opened-folder', 'legacy-a');
    window.localStorage.setItem('foldergram-recent-opened-folders', JSON.stringify(['legacy-b', 'legacy-a']));
    const store = useAppStore();
    store.initializeLastOpenedFolder();
    store.recordOpenedRoute({ name: 'canonical-creator', params: { creatorId: '42' } });
    store.recordOpenedRoute({ name: 'canonical-work-gallery', params: { creatorId: '7', postId: '900' } });
    store.recordOpenedRoute({ name: 'canonical-work-gallery', params: { creatorId: '42', postId: '901' } });
    expect(store.recentOpenedCreatorKeys).toEqual(['creator:42', 'creator:7', 'legacy-a', 'legacy-b']);
    expect(store.recentOpenedFolderSlugs).toEqual(['legacy-a', 'legacy-b']);
    expect(store.lastOpenedFolderSlug).toBe('legacy-a');
    expect(JSON.parse(window.localStorage.getItem('foldergram-recent-opened-folders')!)).toEqual(['legacy-a', 'legacy-b']);
    expect(window.localStorage.getItem('foldergram-last-opened-folder')).toBe('legacy-a');

    setActivePinia(createPinia());
    const reloaded = useAppStore();
    reloaded.initializeLastOpenedFolder();
    expect(reloaded.recentOpenedCreatorKeys).toEqual(store.recentOpenedCreatorKeys);
    expect(reloaded.recentOpenedFolderSlugs).toEqual(store.recentOpenedFolderSlugs);
  });

  it('records legacy folder and work routes while ignoring unrelated pages and malformed creator ids', () => {
    const store = useAppStore();
    store.recordOpenedRoute({ name: 'folder', params: { slug: 'legacy-a' } });
    store.recordOpenedRoute({ name: 'work-gallery', params: { slug: 'legacy-b', postId: '99' } });
    for (const creatorId of ['0', '-1', 'NaN', '12suffix', '9007199254740992', ['42']]) {
      store.recordOpenedRoute({ name: 'canonical-creator', params: { creatorId } });
    }
    store.recordOpenedRoute({ name: 'library', params: {} });
    store.recordOpenedRoute({ name: 'archive-catalog', params: { creatorId: '42' } });
    expect(store.recentOpenedFolderSlugs).toEqual(['legacy-b', 'legacy-a']);
    expect(store.recentOpenedCreatorKeys).toEqual(['legacy-b', 'legacy-a']);
    expect(JSON.parse(window.localStorage.getItem('foldergram-recent-opened-folders')!)).toEqual(['legacy-b', 'legacy-a']);
  });

  it('does not import old history again after a deliberately empty creator history is saved', () => {
    window.localStorage.setItem('foldergram-last-opened-folder', 'legacy-a');
    window.localStorage.setItem('cosgallery-recent-viewed-creators', '[]');
    const store = useAppStore();
    store.initializeLastOpenedFolder();
    expect(store.recentOpenedCreatorKeys).toEqual([]);
    expect(store.lastOpenedFolderSlug).toBe('legacy-a');
  });
});

describe('browser storage failures during startup and navigation', () => {
  const folders = 'foldergram-recent-opened-folders';
  const creators = 'cosgallery-recent-viewed-creators';
  const last = 'foldergram-last-opened-folder';

  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allows auth defaults and then keeps session choices when the localStorage getter is denied', () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Denied', 'SecurityError');
    });
    const store = useAppStore();
    store.initializeLocale();
    store.initializeVideoMuted();
    store.initializeLastOpenedFolder();
    expect(store.locale).toBe(DEFAULT_LOCALE);
    expect(store.videoMuted).toBe(true);
    store.syncLocaleFromAuthStatus('en');
    expect(store.locale).toBe('en');
    store.setLocale('es');
    store.setVideoMuted(false);
    store.syncLocaleFromStats(createAppStatus('zh'));
    store.recordOpenedRoute({ name: 'folder', params: { slug: 'session' } });
    expect(store.locale).toBe('es');
    expect(store.videoMuted).toBe(false);
    expect(store.recentOpenedCreatorKeys).toEqual(['session']);
  });

  it('keeps readable preferences and both histories when writes exceed quota', () => {
    localStorage.setItem('foldergram-locale', 'zh-TW');
    localStorage.setItem('foldergram-video-muted', 'false');
    localStorage.setItem(folders, '["legacy"]');
    localStorage.setItem(creators, '["creator:8"]');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Full', 'QuotaExceededError');
    });
    const store = useAppStore();
    store.initializeLocale();
    store.initializeVideoMuted();
    store.initializeLastOpenedFolder();
    expect(store.locale).toBe('zh');
    expect(store.videoMuted).toBe(false);
    store.setVideoMuted(true);
    expect(store.videoMuted).toBe(true);
    store.recordOpenedRoute({ name: 'folder', params: { slug: 'session' } });
    expect(store.recentOpenedFolderSlugs).toEqual(['session', 'legacy']);
    expect(store.recentOpenedCreatorKeys).toEqual(['session', 'creator:8']);
    expect(localStorage.getItem(creators)).toBe('["creator:8"]');
  });

  it('still migrates up to 24 creators if only the legacy list write fails', () => {
    const entries = Array.from({ length: 30 }, (_, i) => `folder-${i}`);
    localStorage.setItem(folders, JSON.stringify(entries));
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === folders) throw new DOMException('Full', 'QuotaExceededError');
      write.call(this, key, value);
    });
    const store = useAppStore();
    store.initializeLastOpenedFolder();
    expect(JSON.parse(localStorage.getItem(creators)!)).toEqual(entries.slice(0, 24));
    store.recordOpenedRoute({ name: 'canonical-creator', params: { creatorId: '42' } });
    expect(JSON.parse(localStorage.getItem(creators)!)).toEqual(['creator:42', ...entries.slice(0, 23)]);
  });

  it.each([last, folders, creators])('never overwrites %s or migrates an incomplete history after a denied read', (key) => {
    localStorage.setItem(last, 'previous');
    localStorage.setItem(folders, '["legacy"]');
    if (key === creators) localStorage.setItem(creators, '["creator:8"]');
    const before = localStorage.getItem(key);
    const read = Storage.prototype.getItem;
    const denied = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, name) {
      if (name === key) throw new DOMException('Denied', 'SecurityError');
      return read.call(this, name);
    });
    const store = useAppStore();
    store.initializeLastOpenedFolder();
    denied.mockRestore();
    store.recordOpenedRoute({ name: 'canonical-creator', params: { creatorId: '42' } });
    store.recordOpenedRoute({ name: 'folder', params: { slug: 'session' } });
    expect(store.recentOpenedCreatorKeys.slice(0, 2)).toEqual(['session', 'creator:42']);
    expect(localStorage.getItem(key)).toBe(before);
    if (key === creators) expect(localStorage.getItem(last)).toBe('session');
    else expect(localStorage.getItem(creators)).toBeNull();
  });

  it('preserves malformed history for recovery without blocking session visits', () => {
    localStorage.setItem(creators, '[broken');
    const store = useAppStore();
    store.initializeLastOpenedFolder();
    store.recordOpenedRoute({ name: 'canonical-creator', params: { creatorId: '42' } });
    expect(store.recentOpenedCreatorKeys).toEqual(['creator:42']);
    expect(localStorage.getItem(creators)).toBe('[broken');
  });
});

describe('useAppStore locale preferences', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
    setNavigatorLocales(['en-US']);
    document.documentElement.lang = '';
    delete document.documentElement.dataset.accent;
    i18n.global.locale.value = DEFAULT_LOCALE;
    acknowledgeScanIssuesMock.mockReset().mockResolvedValue({ ok: true, recentIssues: [] });
    controlScanOperationMock.mockReset();
    fetchAdminScanProgressMock.mockReset();
    fetchAdminStatsMock.mockReset();
    fetchScanProgressMock.mockReset();
    fetchStatusMock.mockReset();
  });

  it('ignores a late stats response after access reset and permits a new read', async () => {
    let resolve!: (value: AppStatus) => void;
    fetchAdminStatsMock.mockImplementationOnce(() => new Promise<AppStatus>(done => { resolve = done; }));
    const store = useAppStore();
    const first = store.fetchStats();
    expect(fetchAdminStatsMock).toHaveBeenCalledTimes(1);
    store.resetProtectedState();
    resolve(createAppStatus());
    await first;
    expect(store.stats).toBeNull();
    fetchAdminStatsMock.mockResolvedValueOnce(createAppStatus());
    await store.fetchStats();
    expect(store.stats).not.toBeNull();
  });

  it.each(ACCENT_COLORS)('applies public site accent %s without changing browser theme or saving a local override', async (accentColor) => {
    useAuthStore().$patch({ role: 'anonymous', authenticated: false, accessMode: 'public', capabilities: { canAccessSettings: false } });
    const status = createAppStatus(); status.preferences.accentColor = accentColor;
    fetchStatusMock.mockResolvedValueOnce(status);
    const store = useAppStore(); store.setTheme('dark');
    await store.fetchStats();
    expect(store.accentColor).toBe(accentColor);
    expect(document.documentElement.dataset.accent).toBe(accentColor);
    expect(document.documentElement.dataset.theme).toBe('dark');
    store.setTheme('light');
    expect(document.documentElement.dataset.accent).toBe(accentColor);
    expect(document.documentElement.style.colorScheme).toBe('light');
    expect(window.localStorage.length).toBe(0);
    expect(fetchAdminStatsMock).not.toHaveBeenCalled();
  });

  it('uses purple before the initial status is available without making a request or saving an override', () => {
    const store = useAppStore();
    expect(store.stats).toBeNull();
    expect(store.accentColor).toBe('purple');
    store.syncAccentFromStats();
    expect(document.documentElement.dataset.accent).toBe('purple');
    expect(fetchStatusMock).not.toHaveBeenCalled();
    expect(fetchAdminStatsMock).not.toHaveBeenCalled();
    expect(window.localStorage.length).toBe(0);
  });

  it.each([undefined, null, 'unknown', 'RED'])('uses purple for an absent or invalid public accent (%s)', async (value) => {
    const status = createAppStatus();
    status.preferences.accentColor = value as AppStatus['preferences']['accentColor'];
    fetchAdminStatsMock.mockResolvedValueOnce(status);
    await useAppStore().fetchStats();
    expect(useAppStore().accentColor).toBe('purple');
    expect(document.documentElement.dataset.accent).toBe('purple');
  });

  it('does not apply a stale admin accent response after an anonymous refresh', async () => {
    let resolveOld!: (value: AppStatus) => void;
    fetchAdminStatsMock.mockImplementationOnce(() => new Promise<AppStatus>(done => { resolveOld = done; }));
    const store = useAppStore(); const old = store.fetchStats();
    useAuthStore().$patch({ role: 'anonymous', capabilities: { canAccessSettings: false } });
    const current = createAppStatus(); current.preferences.accentColor = 'teal';
    fetchStatusMock.mockResolvedValueOnce(current); await store.fetchStats();
    const stale = createAppStatus(); stale.preferences.accentColor = 'rose'; resolveOld(stale); await old;
    expect(document.documentElement.dataset.accent).toBe('teal');
  });

  it('shares equivalent light initialization even for an administrator', async () => {
    let resolve!: (value: AppStatus) => void;
    fetchStatusMock.mockImplementationOnce(() => new Promise<AppStatus>(done => { resolve = done; }));
    const store = useAppStore();
    const first = store.ensureStatus();
    const second = store.ensureStatus();
    expect(fetchStatusMock).toHaveBeenCalledTimes(1);
    expect(fetchAdminStatsMock).not.toHaveBeenCalled();
    resolve(createAppStatus());
    await Promise.all([first, second]);
    await store.ensureStatus();
    expect(fetchStatusMock).toHaveBeenCalledTimes(1);
  });

  it('retries failed initialization and detaches old initial reads after a forced refresh', async () => {
    fetchStatusMock.mockRejectedValueOnce(new Error('offline'));
    const store = useAppStore();
    await store.ensureStatus();
    expect(store.error).toBe('offline');
    let resolveOld!: (value: AppStatus) => void;
    fetchStatusMock.mockImplementationOnce(() => new Promise<AppStatus>(done => { resolveOld = done; }))
      .mockResolvedValueOnce({ ...createAppStatus(), indexedPosts: 99 });
    const old = store.ensureStatus();
    await store.ensureStatus(true);
    resolveOld({ ...createAppStatus(), indexedPosts: 1 });
    await old;
    expect(fetchStatusMock).toHaveBeenCalledTimes(3);
    expect(store.stats?.indexedPosts).toBe(99);
    expect(store.error).toBeNull();
    expect(store.loadingStats).toBe(false);
  });

  it('does not share initial reads across permission contexts or accept old scan polling', async () => {
    const store = useAppStore();
    let resolveOld!: (value: AppStatus) => void;
    fetchStatusMock.mockImplementationOnce(() => new Promise<AppStatus>(done => { resolveOld = done; }))
      .mockResolvedValueOnce(createAppStatus('es'));
    const old = store.ensureStatus();
    useAuthStore().capabilities.canAccessSettings = false;
    await store.ensureStatus();
    resolveOld(createAppStatus('en'));
    await old;
    expect(fetchStatusMock).toHaveBeenCalledTimes(2);
    expect(store.stats?.preferences.defaultLocale).toBe('es');
    let resolveScan!: (value: AppStatus['scan']) => void;
    fetchScanProgressMock.mockImplementationOnce(() => new Promise<AppStatus['scan']>(done => { resolveScan = done; }));
    const scan = store.refreshScanProgress();
    store.resetProtectedState();
    resolveScan(createAppStatus().scan);
    await scan;
    expect(store.stats).toBeNull();
    expect(fetchStatusMock).toHaveBeenCalledTimes(2);
  });

  it('does not deduplicate a newer post-mutation stats refresh into an older read', async () => {
    let resolveOld!: (value: AppStatus) => void;
    fetchAdminStatsMock.mockImplementationOnce(() => new Promise<AppStatus>(done => { resolveOld = done; }))
      .mockResolvedValueOnce({ ...createAppStatus(), indexedPosts: 99 });
    const store = useAppStore();
    const old = store.fetchStats();
    await store.fetchStats({ background: true });
    expect(fetchAdminStatsMock).toHaveBeenCalledTimes(2);
    resolveOld({ ...createAppStatus(), indexedPosts: 1 });
    await old;
    expect(store.stats?.indexedPosts).toBe(99);
    expect(store.loadingStats).toBe(false);
  });

  it('stops a scan waiting for initialization when a forced refresh supersedes it', async () => {
    let resolveOld!: (value: AppStatus) => void;
    fetchStatusMock.mockImplementationOnce(() => new Promise<AppStatus>(done => { resolveOld = done; }))
      .mockResolvedValue({ ...createAppStatus(), indexedPosts: 99 });
    const store = useAppStore();
    const old = store.ensureStatus();
    const scan = store.refreshScanProgress();
    await store.ensureStatus(true);
    resolveOld({ ...createAppStatus(), indexedPosts: 1 });
    await Promise.all([old, scan]);
    expect(fetchStatusMock).toHaveBeenCalledTimes(2);
    expect(fetchAdminScanProgressMock).not.toHaveBeenCalled();
    expect(store.stats?.indexedPosts).toBe(99);
    expect(store.statsPollFailures).toBe(0);
  });

  it('does not wait for initialization from a different permission context when polling', async () => {
    let resolveOld!: (value: AppStatus) => void;
    fetchStatusMock.mockImplementationOnce(() => new Promise<AppStatus>(done => { resolveOld = done; }))
      .mockResolvedValueOnce(createAppStatus('es'));
    fetchScanProgressMock.mockResolvedValueOnce(createAppStatus().scan);
    const store = useAppStore();
    const old = store.ensureStatus();
    useAuthStore().capabilities.canAccessSettings = false;
    const scan = store.refreshScanProgress();
    resolveOld(createAppStatus('en'));
    await Promise.all([old, scan]);
    expect(fetchStatusMock).toHaveBeenCalledTimes(2);
    expect(store.stats?.preferences.defaultLocale).toBe('es');
    expect(fetchScanProgressMock).toHaveBeenCalledTimes(1);
    expect(fetchAdminScanProgressMock).not.toHaveBeenCalled();
  });

  it('does not reuse or accept an admin stats request after the endpoint capability changes', async () => {
    let resolveOld!: (value: AppStatus) => void;
    fetchAdminStatsMock.mockImplementationOnce(() => new Promise<AppStatus>(done => { resolveOld = done; }));
    fetchStatusMock.mockResolvedValueOnce(createAppStatus('fr'));
    const store = useAppStore();
    const old = store.fetchStats();
    useAuthStore().capabilities.canAccessSettings = false;
    await store.fetchStats();
    resolveOld(createAppStatus('en'));
    await old;
    expect(fetchStatusMock).toHaveBeenCalledTimes(1);
    expect(store.stats?.preferences.defaultLocale).toBe('fr');
  });

  it('initializes locale from localStorage before browser preferences', () => {
    window.localStorage.setItem('foldergram-locale', 'en');
    setNavigatorLocales(['fr-FR'], 'fr-FR');

    const store = useAppStore();
    store.initializeLocale();

    expect(store.locale).toBe('en');
    expect(i18n.global.locale.value).toBe('en');
    expect(document.documentElement.lang).toBe('en');
  });

  it('normalizes stored region locales on startup', () => {
    window.localStorage.setItem('foldergram-locale', 'zh-TW');

    const store = useAppStore();
    store.initializeLocale();

    expect(store.locale).toBe('zh');
    expect(i18n.global.locale.value).toBe('zh');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(window.localStorage.getItem('foldergram-locale')).toBe('zh');
  });

  it('falls back to Chinese when the stored locale is unsupported', () => {
    window.localStorage.setItem('foldergram-locale', 'fr');
    setNavigatorLocales(['de-DE'], 'de-DE');

    const store = useAppStore();
    store.initializeLocale();

    expect(store.locale).toBe(DEFAULT_LOCALE);
    expect(i18n.global.locale.value).toBe(DEFAULT_LOCALE);
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(window.localStorage.getItem('foldergram-locale')).toBeNull();
  });

  it('starts a fresh profile in Chinese even when the browser prefers Spanish', () => {
    setNavigatorLocales(['es-ES'], 'es-ES');

    const store = useAppStore();
    store.initializeLocale();

    expect(store.locale).toBe('zh');
    expect(i18n.global.locale.value).toBe('zh');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(window.localStorage.getItem('foldergram-locale')).toBeNull();
  });

  it('normalizes Chinese browser locales to zh', () => {
    setNavigatorLocales(['zh-CN'], 'zh-CN');

    const store = useAppStore();
    store.initializeLocale();

    expect(store.locale).toBe('zh');
    expect(i18n.global.locale.value).toBe('zh');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(window.localStorage.getItem('foldergram-locale')).toBeNull();
  });

  it('normalizes region locales before persisting them', () => {
    const store = useAppStore();
    store.setLocale('zh-TW');

    expect(store.locale).toBe('zh');
    expect(i18n.global.locale.value).toBe('zh');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(window.localStorage.getItem('foldergram-locale')).toBe('zh');
  });

  it('applies the saved app default locale after stats load when no local override exists', async () => {
    setNavigatorLocales(['en-US'], 'en-US');
    fetchAdminStatsMock.mockResolvedValue(createAppStatus('zh'));

    const store = useAppStore();
    store.initializeLocale();
    await store.fetchStats();

    expect(store.locale).toBe('zh');
    expect(i18n.global.locale.value).toBe('zh');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(window.localStorage.getItem('foldergram-locale')).toBeNull();
  });

  it('applies the auth-status app default locale when no local override exists', () => {
    setNavigatorLocales(['en-US'], 'en-US');

    const store = useAppStore();
    store.initializeLocale();
    store.syncLocaleFromAuthStatus('zh');

    expect(store.locale).toBe('zh');
    expect(i18n.global.locale.value).toBe('zh');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(window.localStorage.getItem('foldergram-locale')).toBeNull();
  });

  it('keeps the browser local override ahead of the saved app default locale', async () => {
    window.localStorage.setItem('foldergram-locale', 'es');
    fetchAdminStatsMock.mockResolvedValue(createAppStatus('zh'));

    const store = useAppStore();
    store.initializeLocale();
    await store.fetchStats();

    expect(store.locale).toBe('es');
    expect(i18n.global.locale.value).toBe('es');
    expect(document.documentElement.lang).toBe('es');
    expect(window.localStorage.getItem('foldergram-locale')).toBe('es');
  });

  it('honors an explicitly saved English app default without persisting a browser override', () => {
    const store = useAppStore();
    store.initializeLocale();
    expect(store.locale).toBe('zh');
    store.syncLocaleFromAuthStatus('en');
    expect(store.locale).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(window.localStorage.getItem('foldergram-locale')).toBeNull();
    store.setLocale('es');
    expect(window.localStorage.getItem('foldergram-locale')).toBe('es');
    store.syncLocaleFromAuthStatus('zh');
    expect(store.locale).toBe('es');
  });

  it('keeps the browser local override ahead of the auth-status app default locale', () => {
    window.localStorage.setItem('foldergram-locale', 'es');

    const store = useAppStore();
    store.initializeLocale();
    store.syncLocaleFromAuthStatus('zh');

    expect(store.locale).toBe('es');
    expect(i18n.global.locale.value).toBe('es');
    expect(document.documentElement.lang).toBe('es');
    expect(window.localStorage.getItem('foldergram-locale')).toBe('es');
  });

  it('swallows dynamic locale chunk load rejections in setLocale without unhandled rejection', async () => {
    const isLoadedSpy = vi.spyOn(locales, 'isLocaleLoaded').mockReturnValue(false);
    const loadSpy = vi.spyOn(locales, 'loadLocaleMessages').mockRejectedValueOnce(new Error('network offline'));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const store = useAppStore();
      store.setLocale('es', { persist: false });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(loadSpy).toHaveBeenCalledWith('es');
      expect(store.locale).toBe('es');
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      isLoadedSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });

  describe('scan issue acknowledgements', () => {
    const issue: ScanRunSummary = {
      id: 12,
      started_at: '2026-12-01T10:00:00.000Z',
      finished_at: '2026-12-01T10:00:10.000Z',
      status: 'completed_with_errors',
      scanned_files: 40,
      new_files: 2,
      updated_files: 0,
      removed_files: 0,
      error_text: 'Sample scan error',
      warning_count: 0,
      warning_text: null
    };
    const olderIssue: ScanRunSummary = {
      ...issue,
      id: 10,
      started_at: '2026-11-30T10:00:00.000Z',
      finished_at: '2026-11-30T10:00:10.000Z',
      status: 'completed',
      error_text: null,
      warning_count: 1,
      warning_text: 'Structural warning'
    };

    it('waits for server persistence before dismissing issues and ignores duplicate clicks', async () => {
      const store = useAppStore();
      const status = createAppStatus();
      store.stats = { ...status, scan: { ...status.scan, recentIssues: [issue, olderIssue] } };

      let resolveSave!: (value: { ok: boolean; recentIssues: ScanRunSummary[] }) => void;
      acknowledgeScanIssuesMock.mockReturnValueOnce(new Promise((resolve) => { resolveSave = resolve; }));

      const first = store.acknowledgeScanResults(store.unacknowledgedScanIssues);
      expect(store.scanAcknowledgementPending).toBe(true);
      expect(store.unacknowledgedScanIssues).toHaveLength(2);

      const duplicate = await store.acknowledgeScanResults(store.unacknowledgedScanIssues);
      expect(duplicate).toBe(false);
      expect(acknowledgeScanIssuesMock).toHaveBeenCalledTimes(1);

      resolveSave({ ok: true, recentIssues: [] });
      expect(await first).toBe(true);
      expect(store.scanAcknowledgementPending).toBe(false);
      expect(store.unacknowledgedScanIssues).toEqual([]);
      expect(store.isScanResultAcknowledged(issue)).toBe(true);

      // A stale poll containing the already-saved issues stays filtered out.
      store.updateScanProgress({ ...store.stats.scan, recentIssues: [issue, olderIssue] });
      expect(store.unacknowledgedScanIssues).toEqual([]);
    });

    it('keeps issues visible when saving fails and supports retry', async () => {
      acknowledgeScanIssuesMock
        .mockRejectedValueOnce(new Error('Database unavailable'))
        .mockResolvedValueOnce({ ok: true, recentIssues: [] });
      const store = useAppStore();
      const status = createAppStatus();
      store.stats = { ...status, scan: { ...status.scan, recentIssues: [issue] } };

      expect(await store.acknowledgeScanResults([issue])).toBe(false);
      expect(store.scanAcknowledgementPending).toBe(false);
      expect(store.scanAcknowledgementError).toBe(true);
      expect(store.unacknowledgedScanIssues.map(scanResultIdentityKey)).toEqual([scanResultIdentityKey(issue)]);

      expect(await store.acknowledgeScanResults([issue])).toBe(true);
      expect(store.scanAcknowledgementError).toBe(false);
      expect(store.unacknowledgedScanIssues).toEqual([]);
    });

    it('ignores late responses after access context changes and resets state on logout', async () => {
      const store = useAppStore();
      const status = createAppStatus();
      store.stats = { ...status, scan: { ...status.scan, recentIssues: [issue] } };
      let resolveSave!: (value: { ok: boolean; recentIssues: ScanRunSummary[] }) => void;
      acknowledgeScanIssuesMock.mockReturnValueOnce(new Promise((resolve) => { resolveSave = resolve; }));

      const pending = store.acknowledgeScanResults([issue]);
      useAuthStore().capabilities.canAccessSettings = false;
      resolveSave({ ok: true, recentIssues: [] });
      expect(await pending).toBe(false);
      expect(store.isScanResultAcknowledged(issue)).toBe(false);

      store.resetProtectedState();
      expect(store.acknowledgedScanResults).toEqual([]);
      expect(store.scanAcknowledgementPending).toBe(false);
      expect(store.scanAcknowledgementError).toBe(false);
      expect(store.scanStatusUnavailable).toBe(false);
      expect(store.scanControlPending).toBe(false);
      expect(store.scanControlError).toBe(false);
      expect(store.scanCompletion).toBeNull();
    });
  });

  describe('scan activity lifecycle and cancel-only control', () => {
    const completedRun: ScanRunSummary = {
      id: 30,
      started_at: '2026-12-03T08:00:00.000Z',
      finished_at: '2026-12-03T08:01:00.000Z',
      status: 'completed',
      scanned_files: 12,
      new_files: 2,
      updated_files: 0,
      removed_files: 0,
      error_text: null,
      warning_count: 0,
      warning_text: null
    };

    it('sends cancel control and surfaces scanControlError when control fails', async () => {
      const store = useAppStore();
      const status = createAppStatus();
      status.scan = {
        ...status.scan,
        isScanning: true,
        scanReason: 'manual',
        phase: 'derivatives',
        queuedDerivativeJobs: 4,
        processedDerivativeJobs: 1,
        operation: {
          id: 'a5a784a8-63e4-44a7-9647-233ed410c317',
          state: 'running',
          controls: ['cancel']
        }
      };
      store.stats = status;

      controlScanOperationMock.mockResolvedValueOnce({
        ok: true,
        operation: {
          id: 'a5a784a8-63e4-44a7-9647-233ed410c317',
          state: 'cancelling',
          controls: []
        }
      });
      fetchAdminScanProgressMock.mockResolvedValueOnce({
        ...status.scan,
        operation: {
          id: 'a5a784a8-63e4-44a7-9647-233ed410c317',
          state: 'cancelling',
          controls: []
        }
      });

      await store.sendScanControl('cancel');
      expect(controlScanOperationMock).toHaveBeenCalledWith('a5a784a8-63e4-44a7-9647-233ed410c317', 'cancel');
      expect(store.scanControlPending).toBe(false);
      expect(store.scanControlError).toBe(false);
      expect(store.stats.scan.operation?.state).toBe('cancelling');

      // Failed control sets scanControlError and refreshes progress.
      store.stats.scan.operation = {
        id: 'a5a784a8-63e4-44a7-9647-233ed410c317',
        state: 'running',
        controls: ['cancel']
      };
      controlScanOperationMock.mockRejectedValueOnce(new Error('Conflict'));
      fetchAdminScanProgressMock.mockResolvedValueOnce(status.scan);
      await store.sendScanControl('cancel');
      expect(store.scanControlError).toBe(true);
    });

    it('preserves last known stats.scan and flags scanStatusUnavailable on transient progress failures', async () => {
      const store = useAppStore();
      const status = createAppStatus();
      status.scan = {
        ...status.scan,
        isScanning: true,
        scanReason: 'manual',
        phase: 'derivatives',
        queuedDerivativeJobs: 4,
        processedDerivativeJobs: 2
      };
      store.stats = status;

      fetchAdminScanProgressMock
        .mockRejectedValueOnce(new Error('503 unavailable'))
        .mockRejectedValueOnce(new Error('503 unavailable'));
      await store.refreshScanProgress();
      expect(store.scanStatusUnavailable).toBe(false);

      await store.refreshScanProgress();
      expect(store.scanStatusUnavailable).toBe(true);
      expect(store.stats?.scan.isScanning).toBe(true);
      expect(store.stats?.scan.processedDerivativeJobs).toBe(2);

      fetchAdminScanProgressMock.mockResolvedValueOnce({
        ...status.scan,
        processedDerivativeJobs: 3
      });
      await store.refreshScanProgress();

      expect(store.scanStatusUnavailable).toBe(false);
      expect(store.stats?.scan.processedDerivativeJobs).toBe(3);
    });

    it('tracks in-place and deferred scan completion and discards superseded completions', () => {
      const store = useAppStore();
      store.stats = createAppStatus();

      store.showScanCompletion(completedRun, '/settings');
      expect(store.scanCompletion?.surface).toBe('/settings');
      store.leaveScanSurface('/settings');
      expect(store.scanCompletion).toBeNull();

      // Deferred completion (user left the originating surface before completion).
      store.showScanCompletion(completedRun, null);
      expect(store.scanCompletion?.surface).toBeNull();
      store.discardSupersededScanCompletion({ ...completedRun, id: completedRun.id + 1, status: 'cancelled' });
      expect(store.scanCompletion).toBeNull();

      store.showScanCompletion({ ...completedRun, id: completedRun.id + 2 }, null);
      expect(store.scanCompletion?.surface).toBeNull();
      store.reviewDeferredScanCompletion();
      expect(store.scanCompletion).toBeNull();
    });
  });

  describe('multi-volume offline status getters', () => {
    beforeEach(() => {
      setActivePinia(createPinia());
    });

    it('keeps SPA unlocked (isLibraryUnavailable=false) during cold-disk all-offline read-only mode', () => {
      const store = useAppStore();
      store.stats = {
        ...createAppStatus(),
        storage: { available: true, reason: null },
        volumes: [
          {
            id: 1,
            slug: 'primary',
            displayName: 'Primary Disk',
            isPrimary: true,
            isEnabled: true,
            isWritable: true,
            accessMode: 'read_write',
            state: 'offline_preserved',
            online: false,
            writable: false,
            offlinePreserved: true,
            blocked: false,
            indexedFolderCount: 10,
            indexedImageCount: 200
          }
        ],
        hasOfflineVolumes: true,
        offlineVolumeNames: ['Primary Disk'],
        hasWritableOnlineVolume: false,
        isReadOnlyOfflineMode: true
      };

      expect(store.isLibraryUnavailable).toBe(false);
      expect(store.hasOfflineVolumes).toBe(true);
      expect(store.offlineVolumeNames).toEqual(['Primary Disk']);
      expect(store.hasWritableOnlineVolume).toBe(false);
      expect(store.isReadOnlyOfflineMode).toBe(true);
      expect(store.offlineVolumes).toHaveLength(1);
    });
  });
});
