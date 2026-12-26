import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as galleryApi from '../api/gallery';
import type { AdminDiagnosticsResponse, AppStats, AppStatus, HealthResponseV1, PlacesStatus, ScanSafetyGuardReport } from '../types/api';
import { useAppStore } from '../stores/app';
import { useAppearanceStore } from '../stores/appearance';
import { useAuthStore } from '../stores/auth';
import SettingsView from './SettingsView.vue';
import { useFeedStore } from '../stores/feed';
import { useFoldersStore } from '../stores/folders';
import { useLikesStore } from '../stores/likes';
import { useMomentsStore } from '../stores/moments';
import { useViewerStore } from '../stores/viewer';
import { RequestError } from '../api/http';
import { readSidebarInteraction, SIDEBAR_CLICK_EXPANDED_KEY, SIDEBAR_INTERACTION_KEY, SIDEBAR_PREFERENCE_EVENT } from '../utils/sidebar-preferences';


vi.mock('vue-router', () => ({
  RouterLink: {
    props: ['to'],
    template: '<a><slot /></a>'
  },
  useRoute: () => ({
    query: {},
    hash: '',
    fullPath: '/settings'
  })
}));

const scrollIntoViewSpy = vi.fn();

function createAppStatus(
  defaultHomeFeedMode: AppStatus['preferences']['defaultHomeFeedMode'] = 'rediscover',
  defaultReelsFeedMode: AppStatus['preferences']['defaultReelsFeedMode'] = 'random',
  defaultFolderImageOrder: NonNullable<AppStatus['preferences']['defaultFolderImageOrder']> = 'newest',
  defaultLocale: AppStatus['preferences']['defaultLocale'] = 'en'
): AppStatus {
  return {
    folders: 3,
    indexedImages: 18,
    indexedPosts: 18,
    indexedMediaAssets: 21,
    indexedCarousels: 3,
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
      discoveredFolders: 0,
      processedFolders: 0,
      discoveredImages: 0,
      processedImages: 0,
      queuedDerivativeJobs: 0,
      processedDerivativeJobs: 0,
      generatedThumbnails: 0,
      generatedPreviews: 0,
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
      defaultHomeFeedMode,
      defaultReelsFeedMode,
      defaultFolderImageOrder,
      nestedFolderTitleFormat: 'folder',
      treatStoriesAsFolders: false,
      treatCarouselsAsFolders: false
    },
    storiesMigration: {
      hasLegacyStoriesCandidates: false,
      decisionPending: false
    },
    carouselsMigration: {
      hasLegacyCarouselsCandidates: false,
      decisionPending: false,
      reconciliationPending: false
    }
  };
}

function createAppStats(): AppStats {
  return {
    ...createAppStatus(),
    deletedImages: 0,
    thumbnailCount: 18,
    previewCount: 6,
    excludedFolders: {
      envExcludedFolders: [],
      customExcludedFolders: [],
      effectiveExcludedFolders: []
    },
    storage: {
      available: true,
      reason: null,
      usingInMemoryDatabase: false
    },
    libraryIndex: {
      rebuildRequired: false,
      reason: null,
      currentGalleryRoot: '/gallery',
      previousGalleryRoot: null,
      lastSuccessfulGalleryRoot: '/gallery',
      legacyDerivativeMigrationPending: false,
      pendingDerivativeMigrationRows: 0,
      ignoredRootMediaCount: 0
    },
    lastScan: null
  };
}

function createHealthResponse(overrides: Partial<HealthResponseV1> = {}): HealthResponseV1 {
  return {
    contractVersion: 1,
    ok: true,
    timestamp: '2026-12-02T00:00:00.000Z',
    build: {
      product: 'CosGallery',
      version: '1.2.2',
      commit: '96f7622a7212c334b52b691fecf3f13df1133821',
      dirty: false
    },
    readiness: 'ready',
    authState: 'uninitialized',
    storage: {
      available: true,
      reason: null,
      usingInMemoryDatabase: false,
      persistenceMode: 'persistent',
      libraryIdentityState: 'verified'
    },
    capabilities: {
      databaseWritable: true,
      libraryReadable: true,
      libraryMutationsAllowed: true,
      draining: false
    },
    ...overrides
  };
}

function createAdminDiagnosticsResponse(
  overrides: Partial<AdminDiagnosticsResponse> = {}
): AdminDiagnosticsResponse {
  return {
    generatedAt: '2026-12-02T00:00:00.000Z',
    readiness: 'ready',
    draining: false,
    persistence: {
      mode: 'persistent',
      writable: true,
      usingInMemoryDatabase: false,
      errorCode: null,
      databaseSizeBytes: 256 * 1024 * 1024
    },
    library: {
      available: true,
      identityState: 'verified',
      rebuildRequired: false,
      topologyValid: true,
      topologyIssueCount: 0,
      sanitizedReason: null
    },
    auth: {
      state: 'uninitialized',
      enabled: false,
      corrupt: false
    },
    runtime: {
      nodeVersion: 'v24.21.0',
      buildNodeVersion: 'v24.21.0',
      majorAligned: true,
      appVersion: '1.2.2',
      commit: '96f7622a7212c334b52b691fecf3f13df1133821',
      dirty: false,
      builtAt: '2026-12-02T00:00:00.000Z'
    },
    catalog: {
      updaterRunning: true,
      updaterStopping: false,
      restartScheduled: false,
      publication: 14,
      totalCreators: 20,
      pendingCreators: 0,
      failedCreators: 0,
      latestGeneratedAt: '2026-12-02T00:00:00.000Z',
      lastPublishedAt: '2026-12-02T00:00:00.000Z',
      lastFailureAt: null
    },
    operations: {
      scanRunning: false,
      activeLocalIngestJobs: 0,
      activeLocalAdmissionBatches: 0,
      activeLocalReviewSessions: 0,
      pendingRemovalOperations: 0,
      activeMediaTrashCount: 0,
      activeWorkRemovalTrashCount: 0
    },
    recoveryPoints: {
      autoEnabled: true,
      totalCount: 3,
      dailyCount: 3,
      nonDailyCount: 0,
      latestCreatedAt: '2026-12-02T00:00:00.000Z'
    },
    volumes: [
      { role: 'gallery', available: true, freeBytes: 120 * 1024 * 1024 * 1024, totalBytes: 500 * 1024 * 1024 * 1024, lowSpaceWarning: false },
      { role: 'database', available: true, freeBytes: 80 * 1024 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 * 1024, lowSpaceWarning: false },
      { role: 'thumbnails', available: true, freeBytes: 80 * 1024 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 * 1024, lowSpaceWarning: false },
      { role: 'previews', available: true, freeBytes: 80 * 1024 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 * 1024, lowSpaceWarning: false },
      { role: 'backup', available: true, freeBytes: 80 * 1024 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 * 1024, lowSpaceWarning: false }
    ],
    ...overrides
  };
}

function createPlacesStatus(prepared = false): PlacesStatus {
  return {
    prepared,
    databasePath: '/data/geodata/geonames-cities500.sqlite',
    metadata: prepared
      ? {
          source: 'GeoNames cities500',
          sourceUrl: 'https://download.geonames.org/export/dump/cities500.zip',
          importedAt: '2026-04-24T00:00:00.000Z',
          rowCount: 210_000
        }
      : null
  };
}

function mountSettingsView(onError?: (error: unknown) => void) {
  return mount(SettingsView, {
    global: {
      config: onError ? { errorHandler: onError } : {},
      stubs: {
        ConfirmDialog: true,
        ApplicationRecoveryPanel: true,
        StorageVolumesPanel: true,
        AdvertisementRulesPanel: true
      }
    }
  });
}

async function openGeneralSettingsSidebarTab(wrapper: ReturnType<typeof mountSettingsView>) {
  const generalSettingsButton = wrapper
    .findAll('button')
    .find((button) =>
      ['General Settings', 'Ajustes generales', '通用设置'].some((label) => button.text().includes(label))
    );

  expect(generalSettingsButton).toBeDefined();

  await generalSettingsButton!.trigger('click');
  await flushPromises();
}

describe('SettingsView', () => {
  // These tests mount the settings view without App, which normally stops polling on unmount.
  afterEach(() => {
    useAppStore().stopStatsPolling();
  });

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.restoreAllMocks();
    window.localStorage.clear();
    readSidebarInteraction(true);
    document.documentElement.dataset.accent = 'purple';
    // These fixtures model an existing English app preference, not a fresh profile.
    useAppStore().setLocale('en', { persist: false });
    scrollIntoViewSpy.mockReset();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoViewSpy
    });
    vi.spyOn(galleryApi, 'fetchAdminStats').mockResolvedValue(createAppStats());
    vi.spyOn(galleryApi, 'fetchHealth').mockResolvedValue(createHealthResponse());
    vi.spyOn(galleryApi, 'fetchAdminDiagnostics').mockResolvedValue(createAdminDiagnosticsResponse());
  });

  it('opens settings when browser storage access is denied', async () => {
    useAppStore().$patch({ stats: createAppStatus() });
    vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
    const denied = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage unavailable', 'SecurityError');
    });
    try {
      const wrapper = mountSettingsView();
      await flushPromises();
      expect(wrapper.find('application-recovery-panel-stub').exists()).toBe(true);
      expect(wrapper.find('button[aria-label="Dismiss places announcement"]').exists()).toBe(true);
      await openGeneralSettingsSidebarTab(wrapper);
      expect(wrapper.find('[data-test="sidebar-interaction"]').exists()).toBe(true);
      wrapper.unmount();
    } finally {
      denied.mockRestore();
    }
  });

  it.each([false, true])('dismisses notices for this page when browser storage is full (legacy stories: %s)', async legacy => {
    const stats = createAppStats();
    stats.libraryIndex.ignoredRootMediaCount = 2;
    stats.storiesMigration = { hasLegacyStoriesCandidates: legacy, decisionPending: true };
    stats.carouselsMigration = { hasLegacyCarouselsCandidates: false, decisionPending: true };
    useAppStore().$patch({ stats });
    vi.spyOn(galleryApi, 'fetchAdminStats').mockResolvedValue(stats);
    vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
    const onError = vi.fn();
    const wrapper = mountSettingsView(onError);
    await flushPromises();
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    const dismiss = async (label: string) => {
      const selector = `button[aria-label="Dismiss ${label}"]`;
      await wrapper.get(selector).trigger('click');
      expect(wrapper.find(selector).exists()).toBe(false);
    };
    await dismiss('gallery root warning');
    await dismiss('places announcement');
    await openGeneralSettingsSidebarTab(wrapper);
    await dismiss(legacy ? 'stories migration notice' : 'stories announcement');
    await dismiss('carousel posts announcement');
    expect(writes).toHaveBeenCalledTimes(4);
    expect(onError).not.toHaveBeenCalled();
    wrapper.unmount();
    writes.mockRestore();
    const reopened = mountSettingsView();
    await flushPromises();
    expect(reopened.find('button[aria-label="Dismiss places announcement"]').exists()).toBe(true);
    reopened.unmount();
  });

  it('places recovery points and storage volumes in the default library controls rather than access settings', async () => {
    useAppStore().$patch({ stats: createAppStatus() });
    const wrapper = mountSettingsView();
    await flushPromises();
    expect(wrapper.find('application-recovery-panel-stub').exists()).toBe(true);
    expect(wrapper.find('storage-volumes-panel-stub').exists()).toBe(true);
    await openGeneralSettingsSidebarTab(wrapper);
    expect(wrapper.find('application-recovery-panel-stub').exists()).toBe(false);
    expect(wrapper.find('storage-volumes-panel-stub').exists()).toBe(false);
    wrapper.unmount();
  });

  it('saves sidebar interaction immediately as a browser preference without making a server request', async () => {
    useAppStore().$patch({ stats: createAppStatus() });
    vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
    const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected server request'));
    const wrapper = mountSettingsView();
    await flushPromises();
    expect(wrapper.find('[data-test="sidebar-browser-preferences"]').exists()).toBe(false);
    await openGeneralSettingsSidebarTab(wrapper);

    const card = wrapper.get('[data-test="sidebar-browser-preferences"]');
    const select = card.get<HTMLSelectElement>('[data-test="sidebar-interaction"]');
    expect(select.element.value).toBe('click');
    expect(card.findAll('button')).toHaveLength(0);
    const savedButton = wrapper.findAll('button').find(button => button.text() === 'Saved')!;
    expect(savedButton.attributes('disabled')).toBeDefined();

    await select.setValue('hover');
    expect(select.element.value).toBe('hover');
    expect(window.localStorage.getItem(SIDEBAR_INTERACTION_KEY)).toBe('hover');
    expect(savedButton.text()).toBe('Saved');
    expect(savedButton.attributes('disabled')).toBeDefined();
    expect(request).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each(['click', 'hover'] as const)('restores the saved %s sidebar preference without replacing the expanded state', async (interaction) => {
    useAppStore().$patch({ stats: createAppStatus() });
    vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
    window.localStorage.setItem(SIDEBAR_INTERACTION_KEY, interaction);
    window.localStorage.setItem(SIDEBAR_CLICK_EXPANDED_KEY, 'true');
    const wrapper = mountSettingsView();
    await openGeneralSettingsSidebarTab(wrapper);

    expect(wrapper.get<HTMLSelectElement>('[data-test="sidebar-interaction"]').element.value).toBe(interaction);
    expect(window.localStorage.getItem(SIDEBAR_INTERACTION_KEY)).toBe(interaction);
    expect(window.localStorage.getItem(SIDEBAR_CLICK_EXPANDED_KEY)).toBe('true');
    wrapper.unmount();
  });

  it('keeps the sidebar selection in sync with same-page and other-tab preference changes', async () => {
    useAppStore().$patch({ stats: createAppStatus() });
    vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
    const wrapper = mountSettingsView();
    await openGeneralSettingsSidebarTab(wrapper);
    const select = wrapper.get<HTMLSelectElement>('[data-test="sidebar-interaction"]');

    // Same-page notifications carry the active value even if storage is unavailable.
    window.dispatchEvent(new CustomEvent(SIDEBAR_PREFERENCE_EVENT, {
      detail: { key: SIDEBAR_INTERACTION_KEY, value: 'hover' }
    }));
    await flushPromises();
    expect(select.element.value).toBe('hover');
    expect(window.localStorage.getItem(SIDEBAR_INTERACTION_KEY)).toBeNull();

    window.dispatchEvent(new CustomEvent(SIDEBAR_PREFERENCE_EVENT, {
      detail: { key: SIDEBAR_INTERACTION_KEY, value: 'invalid' }
    }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated-preference' }));
    await flushPromises();
    expect(select.element.value).toBe('hover');

    window.localStorage.setItem(SIDEBAR_INTERACTION_KEY, 'click');
    window.dispatchEvent(new StorageEvent('storage', { key: SIDEBAR_INTERACTION_KEY }));
    await flushPromises();
    expect(select.element.value).toBe('click');

    window.localStorage.setItem(SIDEBAR_INTERACTION_KEY, 'hover');
    window.dispatchEvent(new StorageEvent('storage', { key: SIDEBAR_INTERACTION_KEY }));
    await flushPromises();
    expect(select.element.value).toBe('hover');
    window.localStorage.removeItem(SIDEBAR_INTERACTION_KEY);
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    await flushPromises();
    expect(select.element.value).toBe('click');
    wrapper.unmount();
  });

  it('retains a mode that failed to save across remounts until another tab changes it', async () => {
    useAppStore().$patch({ stats: createAppStatus() });
    vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
    window.localStorage.setItem(SIDEBAR_INTERACTION_KEY, 'click');
    const failedWrite = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Storage quota exceeded');
    });
    const first = mountSettingsView();
    await openGeneralSettingsSidebarTab(first);
    await first.get('[data-test="sidebar-interaction"]').setValue('hover');
    expect(window.localStorage.getItem(SIDEBAR_INTERACTION_KEY)).toBe('click');
    first.unmount();

    const reopened = mountSettingsView();
    await openGeneralSettingsSidebarTab(reopened);
    expect(reopened.get<HTMLSelectElement>('[data-test="sidebar-interaction"]').element.value).toBe('hover');

    failedWrite.mockRestore();
    // Model a later change from another tab after storage becomes writable again.
    window.localStorage.setItem(SIDEBAR_INTERACTION_KEY, 'hover');
    window.localStorage.setItem(SIDEBAR_INTERACTION_KEY, 'click');
    window.dispatchEvent(new StorageEvent('storage', {
      key: SIDEBAR_INTERACTION_KEY, oldValue: 'hover', newValue: 'click'
    }));
    await flushPromises();
    expect(reopened.get<HTMLSelectElement>('[data-test="sidebar-interaction"]').element.value).toBe('click');
    expect(readSidebarInteraction()).toBe('click');
    reopened.unmount();
  });

  it('hides browser preferences when the current session cannot access settings', async () => {
    useAppStore().$patch({ stats: createAppStatus() });
    vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
    const authStore = useAuthStore();
    authStore.$patch({ capabilities: { canAccessSettings: false } });
    const wrapper = mountSettingsView();
    await openGeneralSettingsSidebarTab(wrapper);
    expect(wrapper.find('[data-test="sidebar-browser-preferences"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="sidebar-interaction"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('hydrates six native radio choices, preserves an unsaved accent across refreshes, and applies it only after saving', async () => {
    const appStore = useAppStore();
    const initial = createAppStatus(); initial.preferences.accentColor = 'blue';
    appStore.$patch({ stats: initial }); appStore.syncAccentFromStats();
    vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
    const update = vi.spyOn(galleryApi, 'updateAccentColor').mockResolvedValue({ accentColor: 'rose' });
    const wrapper = mountSettingsView(); await flushPromises(); await openGeneralSettingsSidebarTab(wrapper);
    const radios = wrapper.findAll<HTMLInputElement>('input[name="site-accent-color"]');
    expect(radios).toHaveLength(6);
    expect(wrapper.get<HTMLInputElement>('input[value="blue"]').element.checked).toBe(true);
    const refreshed = createAppStatus(); refreshed.preferences.accentColor = 'teal';
    appStore.$patch({ stats: refreshed }); appStore.syncAccentFromStats(); await flushPromises();
    expect(wrapper.get<HTMLInputElement>('input[value="teal"]').element.checked).toBe(true);
    await wrapper.get('input[value="rose"]').setValue();
    appStore.$patch({ stats: { ...refreshed, preferences: { ...refreshed.preferences } } });
    await flushPromises();
    expect(wrapper.get<HTMLInputElement>('input[value="rose"]').element.checked).toBe(true);
    expect(document.documentElement.dataset.accent).toBe('teal');
    expect(update).not.toHaveBeenCalled();
    await wrapper.findAll('button').find(button => button.text() === 'Save changes')!.trigger('click');
    await flushPromises();
    expect(update).toHaveBeenCalledExactlyOnceWith('rose');
    expect(document.documentElement.dataset.accent).toBe('rose');
    expect(appStore.accentColor).toBe('rose');
    expect(wrapper.text()).toContain('Site accent color saved.');
    expect(wrapper.findAll('button').find(button => button.text() === 'Saved')!.attributes('disabled')).toBeDefined();
    wrapper.unmount();
  });

  it('keeps the prior site color and editable selection when saving an accent fails', async () => {
    const appStore = useAppStore(); appStore.$patch({ stats: createAppStatus() });
    vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
    vi.spyOn(galleryApi, 'updateAccentColor').mockRejectedValue(new Error('Accent save failed'));
    const wrapper = mountSettingsView(); await flushPromises(); await openGeneralSettingsSidebarTab(wrapper);
    expect(wrapper.get<HTMLInputElement>('input[value="purple"]').element.checked).toBe(true);
    await wrapper.get('input[value="slate"]').setValue();
    await wrapper.findAll('button').find(button => button.text() === 'Save changes')!.trigger('click');
    await flushPromises();
    expect(document.documentElement.dataset.accent).toBe('purple');
    expect(appStore.accentColor).toBe('purple');
    expect(wrapper.get<HTMLInputElement>('input[value="slate"]').element.checked).toBe(true);
    expect(wrapper.text()).toContain('Accent save failed');
    expect(wrapper.findAll('button').find(button => button.text() === 'Save changes')!.attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });

  it('retains the accent draft after an earlier setting succeeds and retries only the failed accent', async () => {
    const appStore = useAppStore(); appStore.$patch({ stats: createAppStatus() });
    vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
    const nested = vi.spyOn(galleryApi, 'updateNestedFolderTitleFormat').mockResolvedValue({ titleFormat: 'parent-plus-folder' });
    const accent = vi.spyOn(galleryApi, 'updateAccentColor').mockRejectedValueOnce(new Error('Try again'))
      .mockResolvedValueOnce({ accentColor: 'amber' });
    const wrapper = mountSettingsView(); await flushPromises(); await openGeneralSettingsSidebarTab(wrapper);
    await wrapper.get('input[value="amber"]').setValue();
    await wrapper.findAll('button[aria-expanded]')[3]!.trigger('click');
    await wrapper.findAll('button').find(button => button.text().includes('Parent + folder name'))!.trigger('click');
    await wrapper.findAll('button').find(button => button.text() === 'Save changes')!.trigger('click');
    await flushPromises();
    expect(accent).toHaveBeenCalledWith('amber');
    expect(wrapper.text()).toContain('Some settings were saved (nested folder titles)');
    expect(wrapper.get<HTMLInputElement>('input[value="amber"]').element.checked).toBe(true);
    expect(document.documentElement.dataset.accent).toBe('purple');
    await wrapper.findAll('button').find(button => button.text() === 'Save changes')!.trigger('click');
    await flushPromises();
    expect(nested).toHaveBeenCalledTimes(1);
    expect(accent).toHaveBeenCalledTimes(2);
    expect(document.documentElement.dataset.accent).toBe('amber');
    wrapper.unmount();
  });

  it('hydrates and saves the instance default theme alongside accent color via appearance API', async () => {
    const appStore = useAppStore();
    const appearanceStore = useAppearanceStore();
    appStore.$patch({ stats: createAppStatus() });
    appearanceStore.apply({ theme: 'light', accent: 'purple' });
    vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
    const updateAppearanceSpy = vi.spyOn(galleryApi, 'updateAppearance').mockResolvedValue({
      theme: 'dark',
      accent: 'teal'
    });

    const wrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    const select = wrapper.get<HTMLSelectElement>('[data-testid="default-theme-settings"] select');
    expect(select.element.value).toBe('light');
    expect(select.element.disabled).toBe(false);

    await select.setValue('dark');
    await wrapper.get('input[value="teal"]').setValue();
    await wrapper.findAll('button').find((button) => button.text() === 'Save changes')!.trigger('click');
    await flushPromises();

    expect(updateAppearanceSpy).toHaveBeenCalledExactlyOnceWith({ theme: 'dark', accent: 'teal' });
    expect(appearanceStore.theme).toBe('dark');
    expect(appearanceStore.accent).toBe('teal');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.dataset.accent).toBe('teal');
    wrapper.unmount();
  });

  it('renders the combined feed defaults card with separate home and reels groups', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus()
    });

    const wrapper = mountSettingsView();

    await flushPromises();

    expect(wrapper.text()).toContain('Scan & Library');
    expect(wrapper.text()).toContain('General Settings');
    expect(wrapper.text()).not.toContain('Home feed sort order');

    await openGeneralSettingsSidebarTab(wrapper);

    expect(wrapper.text()).toContain('Home feed sort order');
    expect(wrapper.text()).toContain('Reels feed sort order');
    expect(wrapper.text()).toContain('App folder photo order');
    expect(wrapper.text()).toContain('Excluded source folders');
    expect(wrapper.text().indexOf('Home feed sort order')).toBeLessThan(wrapper.text().indexOf('Reels feed sort order'));
    expect(wrapper.text().indexOf('Reels feed sort order')).toBeLessThan(wrapper.text().indexOf('App folder photo order'));
    expect(wrapper.text().indexOf('App folder photo order')).toBeLessThan(
      wrapper.text().indexOf('Treat stories folders as normal app folders')
    );

    const [homeButton, reelsButton, folderButton] = wrapper.findAll('button[aria-expanded]');
    expect(homeButton?.text()).toContain('Rediscover');
    expect(reelsButton?.text()).toContain('Random');
    expect(folderButton?.text()).toContain('Newest First');

    const saveButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'Saved');

    expect(saveButton).toBeDefined();
    expect(saveButton!.attributes('disabled')).toBeDefined();
  });

  it('hydrates the saved feed defaults correctly when app status finishes loading after mount', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: null,
      loadingStats: true
    });

    const wrapper = mountSettingsView();

    await flushPromises();

    await openGeneralSettingsSidebarTab(wrapper);

    appStore.$patch({
      loadingStats: false,
      stats: createAppStatus('recent', 'random', 'oldest')
    });

    await flushPromises();

    const [homeButton, reelsButton, folderButton] = wrapper.findAll('button[aria-expanded]');
    expect(homeButton?.text()).toContain('Recent');
    expect(reelsButton?.text()).toContain('Random');
    expect(folderButton?.text()).toContain('Oldest First');

    const saveButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'Saved');

    expect(saveButton).toBeDefined();
    expect(saveButton!.attributes('disabled')).toBeDefined();
  });

  it('switches the client locale from the General Settings language selector', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus()
    });

    const wrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    const languageSelect = wrapper.get('#settings-language-select');
    expect((languageSelect.element as HTMLSelectElement).value).toBe('en');

    await languageSelect.setValue('es');
    await flushPromises();

    expect(appStore.locale).toBe('es');
    expect(window.localStorage.getItem('foldergram-locale')).toBe('es');
    expect(wrapper.text()).toContain('Idioma de la aplicación');
    expect(wrapper.text()).toContain('Controles de la biblioteca');
  });

  it('saves the selected app language as the app-wide default from General Settings', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus()
    });

    vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
    const updateAppLocaleSpy = vi.spyOn(galleryApi, 'updateAppLocale').mockResolvedValue({
      defaultLocale: 'zh'
    });

    const wrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    await wrapper.get('#settings-language-select').setValue('zh');
    await flushPromises();

    const saveButton = wrapper
      .findAll('button')
      .find((button) => ['Save changes', 'Guardar cambios', '保存更改'].includes(button.text()));

    expect(saveButton).toBeDefined();

    await saveButton!.trigger('click');
    await flushPromises();

    expect(updateAppLocaleSpy).toHaveBeenCalledWith('zh');
    expect(appStore.stats?.preferences.defaultLocale).toBe('zh');
    expect(wrapper.text()).toContain('应用语言默认值已保存为中文。');
  });

  it('lets admins save an existing browser-local language as the app default without changing the selector again', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus('rediscover', 'random', 'newest', 'zh')
    });
    appStore.setLocale('es');

    vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
    const updateAppLocaleSpy = vi.spyOn(galleryApi, 'updateAppLocale').mockResolvedValue({
      defaultLocale: 'es'
    });

    const wrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    const localeOverrideNotice = wrapper.get('[data-testid="locale-override-notice"]');
    expect(localeOverrideNotice.attributes('role')).toBe('status');
    expect(localeOverrideNotice.attributes('class')).toContain('bg-[rgba(var(--accent-rgb),0.08)]');
    expect(localeOverrideNotice.text()).toContain('El valor predeterminado de la app es Chino.');
    expect(localeOverrideNotice.text()).toContain('Este navegador está usando temporalmente Español');
    expect(localeOverrideNotice.text()).toContain('configuración solo de este navegador');

    const saveButton = wrapper
      .findAll('button')
      .find((button) => ['Save changes', 'Guardar cambios', '保存更改'].includes(button.text()));

    expect(saveButton).toBeDefined();
    expect(saveButton!.attributes('disabled')).toBeUndefined();

    await saveButton!.trigger('click');
    await flushPromises();

    expect(updateAppLocaleSpy).toHaveBeenCalledWith('es');
    expect(appStore.stats?.preferences.defaultLocale).toBe('es');
    expect(wrapper.text()).toContain('El idioma predeterminado de la app se guardó como Español.');
  });

  it('shows the pending legacy derivative migration warning next to the scan action', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus()
    });

    const pendingStats = createAppStats();
    pendingStats.libraryIndex.legacyDerivativeMigrationPending = true;
    pendingStats.libraryIndex.pendingDerivativeMigrationRows = 24;
    vi.spyOn(galleryApi, 'fetchAdminStats').mockResolvedValue(pendingStats);

    const wrapper = mountSettingsView();
    await flushPromises();

    expect(wrapper.text()).toContain('Legacy derivative migration pending');
    expect(wrapper.text()).toContain('24 indexed media records still use the old mirrored thumbnail and preview paths.');
    expect(wrapper.text()).toContain('Run a scan to move legacy mirrored thumbnails and previews into the asset-key storage layout.');
    expect(wrapper.text()).toContain('This keeps the current thumbnail paths and does not migrate legacy mirrored derivatives.');
  });

  it('shows localized scan guidance while carousel folder reconciliation is pending', async () => {
    const appStore = useAppStore();
    const status = createAppStatus();
    status.carouselsMigration = {
      hasLegacyCarouselsCandidates: false,
      decisionPending: false,
      reconciliationPending: true
    };
    appStore.$patch({ stats: status });

    const wrapper = mountSettingsView();
    await flushPromises();

    expect(wrapper.text()).toContain('Carousel folder update pending');
    expect(wrapper.text()).toContain(
      'The saved Carousel folder mode has not been applied to the index. Run a scan to update folders and posts.'
    );
    expect(wrapper.text()).toContain(
      'Run a scan to apply the saved Carousel folder mode to indexed folders and posts.'
    );
    expect(wrapper.text()).not.toContain('settings.library.carouselReconciliation');
    expect(wrapper.text()).not.toContain('settings.library.scanActionNote.carouselReconciliation');
  });

  it('shows the Places onboarding banner and opens the Places tab from its setup action', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus()
    });
    vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus(false));

    const wrapper = mountSettingsView();
    await flushPromises();

    expect(wrapper.text()).toContain('Places from photo GPS data');

    const setupButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'Set up Places');

    expect(setupButton).toBeDefined();

    await setupButton!.trigger('click');
    await flushPromises();

    expect(wrapper.text()).not.toContain('Places from photo GPS data');
    expect(wrapper.text()).toContain('Offline places');
    expect(wrapper.text()).toContain('Prepare GeoNames city data');
  });

  it('persists Places onboarding dismissal and hides the banner', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus()
    });
    vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus(false));

    const wrapper = mountSettingsView();
    await flushPromises();

    const dismissButton = wrapper.get('button[aria-label="Dismiss places announcement"]');
    await dismissButton.trigger('click');
    await flushPromises();

    expect(wrapper.text()).not.toContain('Places from photo GPS data');
    expect(window.localStorage.getItem('foldergram:places-onboarding-dismissed:v1')).toBe('1');
  });

  it('does not show the Places onboarding banner after geodata is prepared', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus()
    });
    vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus(true));

    const wrapper = mountSettingsView();
    await flushPromises();

    expect(wrapper.text()).not.toContain('Places from photo GPS data');
  });

  it('saves the reels default from the general settings card', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus()
    });

    vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
    const updateReelsFeedDefaultSpy = vi.spyOn(galleryApi, 'updateReelsFeedDefault').mockResolvedValue({
      defaultMode: 'recommended'
    });

    const wrapper = mountSettingsView();

    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    const [, reelsButton] = wrapper.findAll('button[aria-expanded]');
    expect(reelsButton).toBeDefined();

    await reelsButton!.trigger('click');
    await flushPromises();
    const recommendedOption = wrapper.findAll('button').find((button) => button.text().includes('Recommended'));
    expect(recommendedOption).toBeDefined();
    await recommendedOption!.trigger('click');
    await flushPromises();

    const updateHomeFeedDefaultSpy = vi.spyOn(galleryApi, 'updateHomeFeedDefault');
    const updateExcludedFoldersSpy = vi.spyOn(galleryApi, 'updateExcludedFolders');
    const saveButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'Save changes');

    expect(saveButton).toBeDefined();

    await saveButton!.trigger('click');
    await flushPromises();

    expect(updateReelsFeedDefaultSpy).toHaveBeenCalledWith('recommended');
    expect(updateHomeFeedDefaultSpy).not.toHaveBeenCalled();
    expect(updateExcludedFoldersSpy).not.toHaveBeenCalled();
    expect(appStore.stats?.preferences.defaultReelsFeedMode).toBe('recommended');
    expect(wrapper.text()).toContain('Reels now opens with Recommended.');
  });

  it('saves the app folder photo order from the general settings card', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus()
    });

    vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
    const updateFolderImageOrderDefaultSpy = vi.spyOn(galleryApi, 'updateFolderImageOrderDefault').mockResolvedValue({
      defaultOrder: 'oldest'
    });

    const wrapper = mountSettingsView();

    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    const [, , folderButton] = wrapper.findAll('button[aria-expanded]');
    expect(folderButton).toBeDefined();

    await folderButton!.trigger('click');
    await flushPromises();
    const oldestOption = wrapper.findAll('button').find((button) => button.text().includes('Oldest First'));
    expect(oldestOption).toBeDefined();
    await oldestOption!.trigger('click');
    await flushPromises();

    const updateHomeFeedDefaultSpy = vi.spyOn(galleryApi, 'updateHomeFeedDefault');
    const updateReelsFeedDefaultSpy = vi.spyOn(galleryApi, 'updateReelsFeedDefault');
    const updateExcludedFoldersSpy = vi.spyOn(galleryApi, 'updateExcludedFolders');
    const saveButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'Save changes');

    expect(saveButton).toBeDefined();

    await saveButton!.trigger('click');
    await flushPromises();

    expect(updateFolderImageOrderDefaultSpy).toHaveBeenCalledWith('oldest');
    expect(updateHomeFeedDefaultSpy).not.toHaveBeenCalled();
    expect(updateReelsFeedDefaultSpy).not.toHaveBeenCalled();
    expect(updateExcludedFoldersSpy).not.toHaveBeenCalled();
    expect(appStore.stats?.preferences.defaultFolderImageOrder).toBe('oldest');
    expect(wrapper.text()).toContain('App folders now open with Oldest First.');
  });

  it('saves the nested folder title format from the general settings card', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus()
    });

    vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
    const updateNestedFolderTitleFormatSpy = vi
      .spyOn(galleryApi, 'updateNestedFolderTitleFormat')
      .mockResolvedValue({
        titleFormat: 'parent-plus-folder'
      });

    const wrapper = mountSettingsView();

    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    const [, , , nestedTitleButton] = wrapper.findAll('button[aria-expanded]');
    expect(nestedTitleButton).toBeDefined();

    await nestedTitleButton!.trigger('click');
    await flushPromises();
    const parentPlusFolderOption = wrapper.findAll('button').find((button) => button.text().includes('Parent + folder name'));
    expect(parentPlusFolderOption).toBeDefined();
    await parentPlusFolderOption!.trigger('click');
    await flushPromises();

    const saveButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'Save changes');

    expect(saveButton).toBeDefined();

    await saveButton!.trigger('click');
    await flushPromises();

    expect(updateNestedFolderTitleFormatSpy).toHaveBeenCalledWith('parent-plus-folder');
    expect(appStore.stats?.preferences.nestedFolderTitleFormat).toBe('parent-plus-folder');
    expect(wrapper.text()).toContain('Nested app folders now use Parent + folder name.');
  });

  it('saves custom excluded folder rules from the settings textarea', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus()
    });

    vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
    const updateExcludedFoldersSpy = vi.spyOn(galleryApi, 'updateExcludedFolders').mockResolvedValue({
      envExcludedFolders: ['@eaDir'],
      customExcludedFolders: ['Archive/cache', 'thumbnails'],
      effectiveExcludedFolders: ['@eaDir', 'Archive/cache', 'thumbnails'],
      requiresScan: true
    });

    const wrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    await wrapper.get('textarea').setValue('Archive/cache\nthumbnails');
    await flushPromises();

    const saveButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'Save changes');

    expect(saveButton).toBeDefined();

    await saveButton!.trigger('click');
    await flushPromises();

    expect(updateExcludedFoldersSpy).toHaveBeenCalledWith(['Archive/cache', 'thumbnails']);
    expect(wrapper.text()).toContain('Excluded folders were saved. Run a library scan to apply them.');
  });

  it('keeps partial-save feedback localized after the language is switched', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus('rediscover', 'random', 'newest', 'es')
    });
    appStore.setLocale('es');

    vi.spyOn(appStore, 'fetchStats').mockRejectedValue(new Error('Network down'));
    vi.spyOn(galleryApi, 'updateExcludedFolders').mockResolvedValue({
      envExcludedFolders: ['@eaDir'],
      customExcludedFolders: ['Archive/cache'],
      effectiveExcludedFolders: ['@eaDir', 'Archive/cache'],
      requiresScan: true
    });

    const wrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    await wrapper.get('textarea').setValue('Archive/cache');
    await flushPromises();

    const saveButton = wrapper
      .findAll('button')
      .find((button) => button.text().includes('Guardar'));

    expect(saveButton).toBeDefined();

    await saveButton!.trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain(
      'Se guardaron algunos ajustes (carpetas excluidas), pero la actualización no terminó: Network down'
    );
    expect(wrapper.text()).not.toContain('excluded folders');
  });

  it('dismisses the stories migration notice and scrolls to save when choosing Use Stories Feature', async () => {
    const appStore = useAppStore();
    const status = createAppStatus();
    status.storiesMigration = {
      hasLegacyStoriesCandidates: true,
      decisionPending: true
    };
    appStore.$patch({
      stats: status
    });

    const wrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    expect(wrapper.text()).toContain('This library may already use folders named stories');

    const useStoriesFeatureButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'Use Stories Feature');

    expect(useStoriesFeatureButton).toBeDefined();

    await useStoriesFeatureButton!.trigger('click');
    await flushPromises();

    expect(wrapper.text()).not.toContain('This library may already use folders named stories');
    expect(wrapper.get('button[role="switch"]').attributes('aria-checked')).toBe('false');
    expect(wrapper.text()).toContain(
      'Save this change, then run a library scan before expecting stories folders, avatar stories, or highlights to update.'
    );
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
  });

  it('dismisses the stories migration notice and flips the stories mode when keeping legacy behavior', async () => {
    const appStore = useAppStore();
    const status = createAppStatus();
    status.storiesMigration = {
      hasLegacyStoriesCandidates: true,
      decisionPending: true
    };
    appStore.$patch({
      stats: status
    });

    const wrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    const keepLegacyBehaviorButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'Keep Legacy Behavior');

    expect(keepLegacyBehaviorButton).toBeDefined();

    await keepLegacyBehaviorButton!.trigger('click');
    await flushPromises();

    expect(wrapper.text()).not.toContain('This library may already use folders named stories');
    expect(wrapper.get('button[role="switch"]').attributes('aria-checked')).toBe('true');
    expect(wrapper.text()).toContain('Legacy mode is enabled. stories folders remain ordinary app folders everywhere.');
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
  });

  it('dismisses the stories migration notice and scrolls to save when the stories toggle is changed directly', async () => {
    const appStore = useAppStore();
    const status = createAppStatus();
    status.storiesMigration = {
      hasLegacyStoriesCandidates: true,
      decisionPending: true
    };
    appStore.$patch({
      stats: status
    });

    const wrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    await wrapper.get('button[role="switch"]').trigger('click');
    await flushPromises();

    expect(wrapper.text()).not.toContain('This library may already use folders named stories');
    expect(wrapper.get('button[role="switch"]').attributes('aria-checked')).toBe('true');
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
  });

  it('shows, expands, and permanently dismisses the carousel posts announcement', async () => {
    const appStore = useAppStore();
    const status = createAppStatus();
    status.carouselsMigration = {
      hasLegacyCarouselsCandidates: false,
      decisionPending: true
    };
    appStore.$patch({ stats: status });

    const wrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    expect(wrapper.text()).toContain('Carousel Posts');
    expect(wrapper.text()).toContain('Reserved carousels/ folders can combine media into one post');
    expect(wrapper.text()).not.toContain('This library may already use folders named carousels');

    const structureButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'See carousel directory structure');
    expect(structureButton).toBeDefined();
    await structureButton!.trigger('click');

    expect(wrapper.text()).toContain('carousels/');
    expect(wrapper.text()).toContain('02-lions.mp4');
    expect(wrapper.text()).toContain('detail.jpg');
    expect(wrapper.text()).not.toContain('02-detail.jpg');

    const dismissButton = wrapper.get('button[aria-label="Dismiss carousel posts announcement"]');
    await dismissButton.trigger('click');
    await flushPromises();

    expect(wrapper.text()).not.toContain('Reserved carousels/ folders can combine media into one post');
    expect(window.localStorage.getItem('foldergram-carousels-announcement-dismissed:v1')).toBe('1');

    wrapper.unmount();
    const remountedWrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(remountedWrapper);

    expect(remountedWrapper.text()).not.toContain('Reserved carousels/ folders can combine media into one post');
  });

  it('shows the carousel migration decision instead of the announcement when indexed folders conflict', async () => {
    const appStore = useAppStore();
    const status = createAppStatus();
    status.carouselsMigration = {
      hasLegacyCarouselsCandidates: true,
      decisionPending: true
    };
    appStore.$patch({ stats: status });

    const wrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    expect(wrapper.text()).toContain('This library may already use folders named carousels');
    expect(wrapper.text()).not.toContain('Reserved carousels/ folders can combine media into one post');
  });

  it('keeps the Carousel reconciliation reminder visible after settings reload until a scan completes', async () => {
    const appStore = useAppStore();
    const status = createAppStatus();
    status.carouselsMigration = {
      hasLegacyCarouselsCandidates: true,
      decisionPending: false,
      reconciliationPending: true
    };
    appStore.$patch({ stats: status });

    const wrapper = mountSettingsView();
    await flushPromises();

    expect(wrapper.text()).toContain('Carousel folder update pending');
    expect(wrapper.text()).toContain('Run a scan to update folders and posts.');
    const scanButton = wrapper.findAll('button').find((button) => button.text() === 'Scan for changes');
    expect(scanButton?.attributes('disabled')).toBeUndefined();

    await openGeneralSettingsSidebarTab(wrapper);

    expect(wrapper.text()).toContain(
      'Run a library scan to apply the saved Carousel folder mode to indexed folders and posts.'
    );
    const saveButton = wrapper.findAll('button').find((button) => button.text() === 'Saved');
    expect(saveButton?.attributes('disabled')).toBeDefined();
  });

  it('directs pending Carousel reconciliation to the enabled rebuild action when a rebuild is required', async () => {
    const appStore = useAppStore();
    const status = createAppStatus();
    status.libraryIndex.rebuildRequired = true;
    status.libraryIndex.reason = 'gallery_root_changed';
    status.carouselsMigration = {
      hasLegacyCarouselsCandidates: true,
      decisionPending: false,
      reconciliationPending: true
    };
    appStore.$patch({ stats: status });

    const wrapper = mountSettingsView();
    await flushPromises();

    expect(wrapper.text()).toContain('Rebuild Library Index below to apply it to the current gallery location.');
    const scanButton = wrapper.findAll('button').find((button) => button.text() === 'Scan for changes');
    const rebuildButton = wrapper.findAll('button').find((button) => button.text() === 'Rebuild Library Index');
    expect(scanButton?.attributes('disabled')).toBeDefined();
    expect(rebuildButton?.attributes('disabled')).toBeUndefined();

    await openGeneralSettingsSidebarTab(wrapper);
    expect(wrapper.text()).toContain(
      'Rebuild the library index to apply the saved Carousel folder mode to the current gallery location.'
    );
  });

  it('directs a saved Carousel mode to rebuild when the gallery location requires a new index', async () => {
    const appStore = useAppStore();
    const status = createAppStatus();
    status.libraryIndex.rebuildRequired = true;
    status.libraryIndex.reason = 'gallery_root_changed';
    appStore.$patch({ stats: status });
    vi.spyOn(appStore, 'fetchStats').mockResolvedValue();

    const responseStatus = createAppStatus();
    responseStatus.libraryIndex.rebuildRequired = true;
    responseStatus.libraryIndex.reason = 'gallery_root_changed';
    responseStatus.preferences.treatCarouselsAsFolders = true;
    responseStatus.carouselsMigration.reconciliationPending = true;
    vi.spyOn(galleryApi, 'updateCarouselsMode').mockResolvedValue(responseStatus);

    const wrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    const switches = wrapper.findAll('button[role="switch"]');
    await switches[1]!.trigger('click');
    const saveButton = wrapper.findAll('button').find((button) => button.text() === 'Save changes');
    await saveButton!.trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain(
      'Folder behavior was saved. Rebuild the library index to apply it to the current gallery location.'
    );
  });

  it('displays accurate localized success message when only carousel setting is changed', async () => {
    const appStore = useAppStore();
    appStore.$patch({
      stats: createAppStatus()
    });

    vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
    const updateCarouselsSpy = vi.spyOn(galleryApi, 'updateCarouselsMode').mockResolvedValue(createAppStatus());

    const wrapper = mountSettingsView();
    await flushPromises();
    await openGeneralSettingsSidebarTab(wrapper);

    const switches = wrapper.findAll('button[role="switch"]');
    const carouselSwitch = switches[1]; // Second switch is carousels
    expect(carouselSwitch).toBeDefined();

    await carouselSwitch!.trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain(
      'Save this change, then run a library scan before expecting carousel posts or carousels folders to update.'
    );

    const saveButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'Save changes');

    expect(saveButton).toBeDefined();
    await saveButton!.trigger('click');
    await flushPromises();

    expect(updateCarouselsSpy).toHaveBeenCalledWith(true);
    expect(wrapper.text()).toContain('Carousel folder behavior was saved. Run a library scan to apply it.');
    expect(wrapper.text()).not.toContain('Stories folder behavior was saved');
  });
  it.each([false, true])('preserves cached views until rebuild succeeds (accepted=%s)', async (accepted) => {
    vi.useFakeTimers();
    const app = useAppStore();
    app.$patch({ stats: createAppStatus() });
    vi.spyOn(app, 'fetchStats').mockResolvedValue();
    const markStarted = vi.spyOn(app, 'markLibraryRebuildStarted');
    const resets = [
      vi.spyOn(useFeedStore(), 'resetForRebuild').mockImplementation(() => {}),
      vi.spyOn(useFoldersStore(), 'resetForRebuild').mockImplementation(() => {}),
      vi.spyOn(useLikesStore(), 'resetForRebuild').mockImplementation(() => {}),
      vi.spyOn(useMomentsStore(), 'resetForRebuild').mockImplementation(() => {}),
      vi.spyOn(useViewerStore(), 'reset').mockImplementation(() => {})
    ];
    const refreshes = [
      vi.spyOn(useFoldersStore(), 'fetchFolders').mockResolvedValue(),
      vi.spyOn(useFeedStore(), 'loadInitial').mockResolvedValue(),
      vi.spyOn(useLikesStore(), 'initialize').mockResolvedValue()
    ];
    const fetchMomentsSpy = vi.spyOn(useMomentsStore(), 'fetchMoments').mockResolvedValue();
    let resolve!: (value: { ok: boolean; lastScan: null }) => void;
    let reject!: (reason: Error) => void;
    const rebuild = vi.spyOn(galleryApi, 'triggerLibraryRebuild').mockReturnValue(new Promise((a, b) => { resolve = a; reject = b; }));
    const wrapper = mountSettingsView();
    try {
      await flushPromises();
      const button = wrapper.findAll('button').find(button => button.text() === 'Rebuild Library Index');
      expect(button).toBeDefined();
      await button!.trigger('click');
      wrapper.getComponent({ name: 'ConfirmDialog' }).vm.$emit('confirm');
      await flushPromises();
      expect(rebuild).toHaveBeenCalledTimes(1);
      resets.forEach(reset => expect(reset).not.toHaveBeenCalled());
      expect(markStarted).not.toHaveBeenCalled();
      expect(app.stats?.indexedImages).toBe(18);
      if (accepted) resolve({ ok: true, lastScan: null });
      else reject(new RequestError('Retained identities prevent rebuilding', 409, { code: 'LIBRARY_REBUILD_RETAINED_IDENTITIES' }));
      await flushPromises();
      resets.forEach(reset => expect(reset).toHaveBeenCalledTimes(accepted ? 1 : 0));
      refreshes.forEach(refresh => expect(refresh).toHaveBeenCalledTimes(accepted ? 1 : 0));
      expect(fetchMomentsSpy).not.toHaveBeenCalled();
      if (!accepted) {
        expect(wrapper.text()).toContain('Retained identities prevent rebuilding');
        expect(app.stats?.indexedImages).toBe(18);
      }
    } finally {
      wrapper.unmount();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('refreshes folders, feed, and likes after thumbnail rebuild without prefetching moments (§7.3(3))', async () => {
    vi.useFakeTimers();
    const app = useAppStore();
    app.$patch({ stats: createAppStatus() });
    vi.spyOn(app, 'fetchStats').mockResolvedValue();
    const fetchFoldersSpy = vi.spyOn(useFoldersStore(), 'fetchFolders').mockResolvedValue();
    const loadFeedSpy = vi.spyOn(useFeedStore(), 'loadInitial').mockResolvedValue();
    const initLikesSpy = vi.spyOn(useLikesStore(), 'initialize').mockResolvedValue();
    const fetchMomentsSpy = vi.spyOn(useMomentsStore(), 'fetchMoments').mockResolvedValue();
    const thumbRebuild = vi.spyOn(galleryApi, 'triggerThumbnailRebuild').mockResolvedValue({ ok: true, lastScan: null });
    const wrapper = mountSettingsView();
    try {
      await flushPromises();
      const button = wrapper.findAll('button').find((entry) => entry.text() === 'Regenerate Thumbnails');
      expect(button).toBeDefined();
      await button!.trigger('click');
      wrapper.getComponent({ name: 'ConfirmDialog' }).vm.$emit('confirm');
      await flushPromises();
      expect(thumbRebuild).toHaveBeenCalledTimes(1);
      expect(fetchFoldersSpy).toHaveBeenCalledWith(true);
      expect(loadFeedSpy).toHaveBeenCalledWith(true);
      expect(initLikesSpy).toHaveBeenCalledWith(true);
      expect(fetchMomentsSpy).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  describe('W1-UX1 fault visibility, health contract & safety gate UX', () => {
    async function openStatusSidebarTab(wrapper: ReturnType<typeof mountSettingsView>) {
      const statusButton = wrapper
        .findAll('button')
        .find((button) => ['Status', '状态', 'Estado'].some((label) => button.text().includes(label)));
      expect(statusButton).toBeDefined();
      await statusButton!.trigger('click');
      await flushPromises();
    }

    it('binds indexedPosts accurately, renders canonical galleryStatistics, and shows live health state in Status tab', async () => {
      const status = createAppStatus();
      status.indexedImages = 999;
      status.indexedPosts = 42;
      status.indexedMediaAssets = 310;
      status.galleryStatistics = { creators: 12, works: 42, photos: 285 };
      const adminStats = createAppStats();
      adminStats.galleryStatistics = { creators: 12, works: 42, photos: 285 };

      useAppStore().$patch({ stats: status });
      vi.spyOn(galleryApi, 'fetchAdminStats').mockResolvedValue(adminStats);
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());

      const wrapper = mountSettingsView();
      await flushPromises();
      await openStatusSidebarTab(wrapper);

      expect(wrapper.find('[data-test="settings-health-banner"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="status-indexed-posts"]').text()).toBe('42');
      expect(wrapper.get('[data-test="status-indexed-media-assets"]').text()).toBe('310');
      expect(wrapper.get('[data-test="status-canonical-creators"]').text()).toBe('12');
      expect(wrapper.get('[data-test="status-canonical-works"]').text()).toBe('42');
      expect(wrapper.get('[data-test="status-canonical-photos"]').text()).toBe('285');
      expect(wrapper.get('[data-test="status-health-readiness"]').text()).toContain('Ready');
      expect(wrapper.get('[data-test="status-health-persistence"]').text()).toContain('Persistent SQLite');
      expect(wrapper.get('[data-test="status-health-identity"]').text()).toContain('Verified match');
      expect(wrapper.get('[data-test="status-health-build"]').text()).toContain('96f7622');
      wrapper.unmount();
    });

    it('displays prominent health degradation banner with recovery steps for empty_mismatch, memory DB, and corrupt auth', async () => {
      useAppStore().$patch({ stats: createAppStatus() });
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      const fetchHealthSpy = vi.spyOn(galleryApi, 'fetchHealth').mockResolvedValue(
        createHealthResponse({
          ok: false,
          readiness: 'degraded',
          authState: 'corrupt',
          storage: {
            available: false,
            reason: 'Empty gallery directory mounted where indexed library is expected.',
            usingInMemoryDatabase: true,
            persistenceMode: 'explicit_memory',
            libraryIdentityState: 'empty_mismatch'
          },
          capabilities: {
            databaseWritable: false,
            libraryReadable: false,
            libraryMutationsAllowed: false,
            draining: false
          }
        })
      );

      const wrapper = mountSettingsView();
      await flushPromises();

      const banner = wrapper.get('[data-test="settings-health-banner"]');
      expect(banner.text()).toContain('Empty gallery directory mounted');
      expect(wrapper.find('[data-test="health-issue-memory_database"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="health-issue-auth_corrupt"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="health-issue-empty_mismatch"]').exists()).toBe(true);

      // Re-check health clears the banner once storage recovers.
      fetchHealthSpy.mockResolvedValueOnce(createHealthResponse());
      vi.spyOn(useAppStore(), 'fetchStats').mockResolvedValue();
      await wrapper.get('[data-test="health-banner-recheck"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="settings-health-banner"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('surfaces admin stats and health load failures via TechnicalErrorNotice with working retry instead of swallowing errors', async () => {
      useAppStore().$patch({ stats: createAppStatus() });
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      const adminSpy = vi.spyOn(galleryApi, 'fetchAdminStats').mockRejectedValueOnce(
        new RequestError('Database locked during stats read', 503, {
          code: 'DATABASE_BUSY',
          message: 'Database busy',
          requestId: 'req-admin-503'
        })
      );
      const healthSpy = vi.spyOn(galleryApi, 'fetchHealth').mockRejectedValueOnce(
        new RequestError('Health endpoint unreachable', 503, {
          code: 'HEALTH_UNAVAILABLE',
          requestId: 'req-health-503'
        })
      );

      const wrapper = mountSettingsView();
      await flushPromises();

      const adminNotice = wrapper.get('[data-test="settings-admin-stats-error"]');
      expect(adminNotice.text()).toContain('Database busy');
      expect(adminNotice.get('[data-test="technical-error-details"]').text()).toContain('DATABASE_BUSY');
      expect(adminNotice.get('[data-test="technical-error-details"]').text()).toContain('req-admin-503');

      const healthNotice = wrapper.get('[data-test="settings-health-error"]');
      expect(healthNotice.text()).toContain('Health endpoint unreachable');
      expect(healthNotice.get('[data-test="technical-error-details"]').text()).toContain('HEALTH_UNAVAILABLE');

      adminSpy.mockResolvedValueOnce(createAppStats());
      healthSpy.mockResolvedValueOnce(createHealthResponse());
      await wrapper.get('[data-test="retry-admin-stats-button"]').trigger('click');
      await wrapper.get('[data-test="retry-health-button"]').trigger('click');
      await flushPromises();

      expect(wrapper.find('[data-test="settings-admin-stats-error"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="settings-health-error"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('shows non-confirmable safety gate notice with partial-write note and hides confirm button on I/O or identity blocks', async () => {
      const appStore = useAppStore();
      appStore.$patch({ stats: createAppStatus() });
      vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      const guard: ScanSafetyGuardReport = {
        blocked: true,
        code: 'DISCOVERY_IO_ERROR',
        rule: 'R5',
        message: 'Scan encountered 2 I/O errors; absences withheld.',
        identityState: 'verified',
        canConfirm: false,
        missingDigest: null,
        missingDigestExpiresAt: null,
        partialWriteWithoutAbsenceCommit: true,
        metrics: {
          indexedActiveCreators: 5,
          discoveredActiveCreators: 3,
          unexplainedMissingCreators: 2,
          indexedActiveWorks: 15,
          unexplainedMissingWorks: 6,
          wipedCreators: [],
          ioErrorCount: 2
        }
      };
      vi.spyOn(galleryApi, 'triggerManualScan').mockRejectedValueOnce(
        new RequestError(guard.message, 409, {
          ok: false,
          code: guard.code,
          message: guard.message,
          safetyGuard: guard
        })
      );

      const wrapper = mountSettingsView();
      await flushPromises();

      const scanButton = wrapper.findAll('button').find((button) => button.text() === 'Scan for changes');
      expect(scanButton).toBeDefined();
      await scanButton!.trigger('click');
      await flushPromises();

      const gate = wrapper.get('[data-test="scan-safety-gate-notice"]');
      expect(gate.text()).toContain('R5');
      expect(gate.get('[data-test="safety-gate-metrics"]').text()).toContain('2');
      expect(gate.find('[data-test="safety-gate-partial-write"]').exists()).toBe(true);
      expect(gate.find('[data-test="safety-gate-not-confirmable"]').exists()).toBe(true);
      expect(gate.find('[data-test="safety-gate-confirm-button"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('supports two-step confirmation with missingDigest when safety gate allows verified mass-deletion confirmation', async () => {
      const appStore = useAppStore();
      appStore.$patch({ stats: createAppStatus() });
      vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      vi.spyOn(useFoldersStore(), 'fetchFolders').mockResolvedValue();
      vi.spyOn(useFeedStore(), 'loadInitial').mockResolvedValue();

      const digest = 'f'.repeat(64);
      const guard: ScanSafetyGuardReport = {
        blocked: true,
        code: 'SINGLE_CREATOR_WIPED',
        rule: 'R4',
        message: 'Creator BigCreator dropped to 0 works.',
        identityState: 'verified',
        canConfirm: true,
        missingDigest: digest,
        missingDigestExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        partialWriteWithoutAbsenceCommit: false,
        metrics: {
          indexedActiveCreators: 5,
          discoveredActiveCreators: 4,
          unexplainedMissingCreators: 1,
          indexedActiveWorks: 10,
          unexplainedMissingWorks: 5,
          wipedCreators: ['BigCreator'],
          ioErrorCount: 0
        }
      };

      const scanSpy = vi
        .spyOn(galleryApi, 'triggerManualScan')
        .mockRejectedValueOnce(
          new RequestError(guard.message, 409, {
            ok: false,
            code: guard.code,
            message: guard.message,
            safetyGuard: guard
          })
        )
        .mockResolvedValueOnce({
          ok: true,
          lastScan: null,
          archiveCatalog: {
            refreshedAt: '2026-12-02T00:05:00.000Z',
            local: {
              rootPath: '/gallery',
              creatorFolders: 4,
              matchedCreatorFolders: 4,
              unmatchedCreatorFolders: [],
              ambiguousCreatorFolders: [],
              localWorks: 5,
              matchedWorks: 5,
              unmatchedWorks: 0,
              ambiguousWorks: 0
            },
            report: {
              creators: 4,
              remoteWorks: 5,
              localWorks: 5,
              matchedWorks: 5,
              missingWorks: 0,
              unresolvedCreatorFolders: 0,
              unresolvedLocalWorks: 0
            },
            reportPath: '/report.json'
          }
        });

      const wrapper = mountSettingsView();
      await flushPromises();

      const scanButton = wrapper.findAll('button').find((button) => button.text() === 'Scan for changes');
      await scanButton!.trigger('click');
      await flushPromises();

      const confirmButton = wrapper.get('[data-test="safety-gate-confirm-button"]');
      await confirmButton.trigger('click');
      await flushPromises();

      const dialog = wrapper.getComponent({ name: 'ConfirmDialog' });
      dialog.vm.$emit('confirm');
      await flushPromises();

      expect(scanSpy).toHaveBeenCalledTimes(2);
      expect(scanSpy).toHaveBeenNthCalledWith(1, { repairDerivatives: false });
      expect(scanSpy).toHaveBeenNthCalledWith(2, { repairDerivatives: false, confirmMissingDigest: digest });
      expect(wrapper.find('[data-test="scan-safety-gate-notice"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('renders structured TechnicalErrorNotice when thumbnail rebuild is blocked by safety gate', async () => {
      const appStore = useAppStore();
      appStore.$patch({ stats: createAppStatus() });
      vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      vi.spyOn(galleryApi, 'triggerThumbnailRebuild').mockRejectedValueOnce(
        new RequestError('Library root has 0 directories.', 409, {
          ok: false,
          code: 'EMPTY_LIBRARY_ROOT',
          message: 'Library root has 0 directories.'
        })
      );

      const wrapper = mountSettingsView();
      await flushPromises();

      const thumbBtn = wrapper.findAll('button').find((button) => button.text() === 'Regenerate Thumbnails');
      await thumbBtn!.trigger('click');
      wrapper.getComponent({ name: 'ConfirmDialog' }).vm.$emit('confirm');
      await flushPromises();

      const notice = wrapper.get('[data-test="thumbnail-rebuild-error-notice"]');
      expect(notice.text()).toContain('Library root has 0 directories.');
      expect(notice.get('[data-test="technical-error-details"]').text()).toContain('EMPTY_LIBRARY_ROOT');
      expect(notice.get('[data-test="technical-error-details"]').text()).toContain('HTTP 409');
      wrapper.unmount();
    });

    it('disables scan, thumbnail rebuild, and library rebuild on identity_mismatch, while keeping library rebuild enabled for relocation_required', async () => {
      const appStore = useAppStore();
      appStore.$patch({ stats: createAppStatus() });
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      const healthSpy = vi.spyOn(galleryApi, 'fetchHealth').mockResolvedValue(
        createHealthResponse({
          ok: false,
          readiness: 'degraded',
          storage: {
            available: false,
            reason: 'Wrong disk mounted.',
            usingInMemoryDatabase: false,
            persistenceMode: 'persistent',
            libraryIdentityState: 'identity_mismatch'
          },
          capabilities: {
            databaseWritable: true,
            libraryReadable: false,
            libraryMutationsAllowed: false,
            draining: false
          }
        })
      );

      const wrapper = mountSettingsView();
      await flushPromises();

      const scanBtn = wrapper.findAll('button').find((b) => b.text() === 'Scan for changes')!;
      const repairBtn = wrapper.findAll('button').find((b) => b.text() === 'Scan and repair derivatives')!;
      const thumbBtn = wrapper.findAll('button').find((b) => b.text() === 'Regenerate Thumbnails')!;
      const rebuildBtn = wrapper.findAll('button').find((b) => b.text() === 'Rebuild Library Index')!;
      expect(scanBtn.attributes('disabled')).toBeDefined();
      expect(repairBtn.attributes('disabled')).toBeDefined();
      expect(thumbBtn.attributes('disabled')).toBeDefined();
      expect(rebuildBtn.attributes('disabled')).toBeDefined();

      // Switching to relocation_required keeps Scan/Thumbnails disabled but ALLOWS Rebuild Library Index!
      healthSpy.mockResolvedValueOnce(
        createHealthResponse({
          ok: false,
          readiness: 'degraded',
          storage: {
            available: false,
            reason: 'Gallery root changed.',
            usingInMemoryDatabase: false,
            persistenceMode: 'persistent',
            libraryIdentityState: 'relocation_required'
          },
          capabilities: {
            databaseWritable: true,
            libraryReadable: false,
            libraryMutationsAllowed: false,
            draining: false
          }
        })
      );
      vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
      await wrapper.get('[data-test="health-banner-recheck"]').trigger('click');
      await flushPromises();

      expect(scanBtn.attributes('disabled')).toBeDefined();
      expect(thumbBtn.attributes('disabled')).toBeDefined();
      expect(rebuildBtn.attributes('disabled')).toBeUndefined();
      wrapper.unmount();
    });

    it('refreshes safetyGuard when server returns CONFIRMATION_MISMATCH and disables expired digests client-side', async () => {
      const appStore = useAppStore();
      appStore.$patch({ stats: createAppStatus() });
      vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      vi.spyOn(useFoldersStore(), 'fetchFolders').mockResolvedValue();
      vi.spyOn(useFeedStore(), 'loadInitial').mockResolvedValue();

      const futureIso = new Date(Date.now() + 10 * 60_000).toISOString();
      const digest1 = '1'.repeat(64);
      const digest2 = '2'.repeat(64);
      const baseMetrics = {
        indexedActiveCreators: 5,
        discoveredActiveCreators: 3,
        unexplainedMissingCreators: 2,
        indexedActiveWorks: 10,
        unexplainedMissingWorks: 4,
        wipedCreators: [],
        ioErrorCount: 0
      };

      const scanSpy = vi
        .spyOn(galleryApi, 'triggerManualScan')
        .mockRejectedValueOnce(
          new RequestError('2 creators missing', 409, {
            ok: false,
            code: 'MASS_CREATOR_DISAPPEARANCE',
            safetyGuard: {
              blocked: true,
              code: 'MASS_CREATOR_DISAPPEARANCE',
              rule: 'R3',
              message: '2 creators missing',
              identityState: 'verified',
              canConfirm: true,
              missingDigest: digest1,
              missingDigestExpiresAt: futureIso,
              partialWriteWithoutAbsenceCommit: false,
              metrics: baseMetrics
            }
          })
        )
        .mockRejectedValueOnce(
          new RequestError('Contents changed', 409, {
            ok: false,
            code: 'CONFIRMATION_MISMATCH',
            safetyGuard: {
              blocked: true,
              code: 'CONFIRMATION_MISMATCH',
              rule: 'CONFIRMATION',
              message: 'Contents changed since preview',
              identityState: 'verified',
              canConfirm: true,
              missingDigest: digest2,
              missingDigestExpiresAt: futureIso,
              partialWriteWithoutAbsenceCommit: false,
              metrics: baseMetrics
            }
          })
        )
        .mockResolvedValueOnce({ ok: true, lastScan: null, archiveCatalog: null });

      const wrapper = mountSettingsView();
      await flushPromises();

      const scanButton = wrapper.findAll('button').find((button) => button.text() === 'Scan for changes')!;
      await scanButton.trigger('click');
      await flushPromises();

      // Confirm with digest1 -> server responds with CONFIRMATION_MISMATCH + refreshed digest2.
      await wrapper.get('[data-test="safety-gate-confirm-button"]').trigger('click');
      wrapper.getComponent({ name: 'ConfirmDialog' }).vm.$emit('confirm');
      await flushPromises();

      expect(scanSpy).toHaveBeenNthCalledWith(2, { repairDerivatives: false, confirmMissingDigest: digest1 });
      expect(wrapper.get('[data-test="scan-safety-gate-notice"]').text()).toContain('CONFIRMATION');

      // Confirm again -> submits refreshed digest2 and succeeds!
      await wrapper.get('[data-test="safety-gate-confirm-button"]').trigger('click');
      wrapper.getComponent({ name: 'ConfirmDialog' }).vm.$emit('confirm');
      await flushPromises();

      expect(scanSpy).toHaveBeenNthCalledWith(3, { repairDerivatives: false, confirmMissingDigest: digest2 });
      expect(wrapper.find('[data-test="scan-safety-gate-notice"]').exists()).toBe(false);

      // Expired digest is blocked client-side before re-triggering a full scan.
      scanSpy.mockRejectedValueOnce(
        new RequestError('2 creators missing', 409, {
          ok: false,
          code: 'MASS_CREATOR_DISAPPEARANCE',
          safetyGuard: {
            blocked: true,
            code: 'MASS_CREATOR_DISAPPEARANCE',
            rule: 'R3',
            message: '2 creators missing',
            identityState: 'verified',
            canConfirm: true,
            missingDigest: '3'.repeat(64),
            missingDigestExpiresAt: new Date(Date.now() - 60_000).toISOString(),
            partialWriteWithoutAbsenceCommit: false,
            metrics: baseMetrics
          }
        })
      );
      await scanButton.trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="safety-gate-digest-expired"]').exists()).toBe(true);
      expect(wrapper.get('[data-test="safety-gate-confirm-button"]').attributes('disabled')).toBeDefined();
      wrapper.unmount();
    });

    it('prevents stale out-of-order health failure from overwriting a newer healthy result and marks stale card on refresh failure', async () => {
      const appStore = useAppStore();
      appStore.$patch({ stats: createAppStatus() });
      vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      vi.spyOn(useFoldersStore(), 'fetchFolders').mockResolvedValue();
      vi.spyOn(useFeedStore(), 'loadInitial').mockResolvedValue();
      vi.spyOn(galleryApi, 'triggerManualScan').mockResolvedValueOnce({ ok: true, lastScan: null, archiveCatalog: null });

      let rejectFirst!: (err: Error) => void;
      let resolveSecond!: (value: HealthResponseV1) => void;
      const healthSpy = vi
        .spyOn(galleryApi, 'fetchHealth')
        .mockReturnValueOnce(new Promise((_res, rej) => { rejectFirst = rej; }))
        .mockReturnValueOnce(new Promise((res) => { resolveSecond = res; }))
        .mockRejectedValueOnce(new RequestError('Temporary disconnect', 503));

      const wrapper = mountSettingsView();
      await flushPromises();

      // Trigger a manual scan while initial mount health check #1 is still in flight -> starts health check #2.
      const scanButton = wrapper.findAll('button').find((button) => button.text() === 'Scan for changes')!;
      await scanButton.trigger('click');
      await flushPromises();

      resolveSecond(createHealthResponse());
      await flushPromises();

      // Now reject the older first request -> MUST be ignored by monotonic generation guard!
      rejectFirst(new RequestError('Stale old failure', 503));
      await flushPromises();

      await openStatusSidebarTab(wrapper);
      expect(wrapper.find('[data-test="settings-health-error"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="status-health-readiness"]').text()).toContain('Ready');

      // Now fail a fresh re-check -> shows stale notice inside Status health card!
      const refreshBtn = wrapper.get('[data-test="status-health-refresh"]');
      await refreshBtn.trigger('click');
      await flushPromises();
      expect(healthSpy).toHaveBeenCalledTimes(3);
      expect(wrapper.find('[data-test="status-health-stale"]').exists()).toBe(true);
      wrapper.unmount();
    });
  });

  describe('W2-UX3A admin stats deduplication and lightweight scan warm-up', () => {
    it('fetches /api/admin/stats only once on cold mount when appStore.stats is empty and hydrates appStore from it', async () => {
      const appStore = useAppStore();
      appStore.$patch({ stats: null, loadingStats: false });
      const hydratedStats = createAppStats();
      hydratedStats.indexedPosts = 77;
      hydratedStats.preferences.defaultHomeFeedMode = 'recent';
      hydratedStats.preferences.accentColor = 'teal';
      hydratedStats.excludedFolders.customExcludedFolders = ['Archive/raw'];

      const fetchAdminStatsSpy = vi.spyOn(galleryApi, 'fetchAdminStats').mockResolvedValue(hydratedStats);
      const fetchStatusSpy = vi.spyOn(galleryApi, 'fetchStats').mockResolvedValue(createAppStatus());
      const appStoreFetchSpy = vi.spyOn(appStore, 'fetchStats');
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());

      const wrapper = mountSettingsView();
      await flushPromises();

      expect(fetchAdminStatsSpy).toHaveBeenCalledTimes(1);
      expect(fetchStatusSpy).not.toHaveBeenCalled();
      expect(appStoreFetchSpy).not.toHaveBeenCalled();
      expect(appStore.stats?.indexedPosts).toBe(77);
      expect(appStore.accentColor).toBe('teal');
      expect(document.documentElement.dataset.accent).toBe('teal');

      await openGeneralSettingsSidebarTab(wrapper);
      expect(wrapper.get<HTMLTextAreaElement>('textarea').element.value).toBe('Archive/raw');
      wrapper.unmount();
    });

    it('polls lightweight /api/admin/scan-progress via scanStatusPending instead of firing /api/admin/stats', async () => {
      vi.useFakeTimers();
      const appStore = useAppStore();
      appStore.$patch({ stats: createAppStatus() });
      const fetchAdminStatsSpy = vi.spyOn(galleryApi, 'fetchAdminStats').mockResolvedValue(createAppStats());
      const fetchStatusSpy = vi.spyOn(galleryApi, 'fetchStats').mockResolvedValue(createAppStatus());
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      vi.spyOn(useFoldersStore(), 'fetchFolders').mockResolvedValue();
      vi.spyOn(useFeedStore(), 'loadInitial').mockResolvedValue();

      const idleProgress = createAppStatus().scan;
      const activeProgress = {
        ...idleProgress,
        isScanning: true,
        scanReason: 'manual' as const,
        phase: 'discovery' as const
      };
      const scanProgressSpy = vi
        .spyOn(galleryApi, 'fetchAdminScanProgress')
        .mockResolvedValueOnce(idleProgress)
        .mockResolvedValueOnce(activeProgress)
        .mockResolvedValue(idleProgress);

      let resolveScan!: (value: { ok: boolean; lastScan: null; archiveCatalog: null }) => void;
      vi.spyOn(galleryApi, 'triggerManualScan').mockReturnValue(
        new Promise((resolve) => {
          resolveScan = resolve;
        })
      );

      const wrapper = mountSettingsView();
      try {
        await flushPromises();
        expect(fetchAdminStatsSpy).toHaveBeenCalledTimes(1);

        const scanButton = wrapper.findAll('button').find((button) => button.text() === 'Scan for changes')!;
        await scanButton.trigger('click');
        await flushPromises();

        // scanStatusPending() fires an immediate lightweight scan-progress poll (NOT /api/admin/stats).
        expect(scanProgressSpy).toHaveBeenCalledTimes(1);
        expect(fetchAdminStatsSpy).toHaveBeenCalledTimes(1);

        // Next active poll at 1000ms picks up active scanning state in appStore without firing /api/admin/stats.
        await vi.advanceTimersByTimeAsync(1000);
        await flushPromises();
        expect(scanProgressSpy).toHaveBeenCalledTimes(2);
        expect(appStore.stats?.scan.isScanning).toBe(true);
        expect(fetchAdminStatsSpy).toHaveBeenCalledTimes(1);

        // Finishing the scan refreshes /api/admin/stats once and lightweight /api/status (never firing /api/admin/stats during polling).
        resolveScan({ ok: true, lastScan: null, archiveCatalog: null });
        await flushPromises();
        expect(fetchAdminStatsSpy).toHaveBeenCalledTimes(2);
        expect(fetchStatusSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
      } finally {
        appStore.stopStatsPolling();
        wrapper.unmount();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    });

    it('supports dual scan modes, preserves repair mode through safety-gate confirmation, and suppresses catalog notice on cancel', async () => {
      const appStore = useAppStore();
      appStore.$patch({ stats: createAppStatus() });
      vi.spyOn(appStore, 'fetchStats').mockResolvedValue();
      vi.spyOn(appStore, 'refreshScanProgress').mockResolvedValue();
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      vi.spyOn(galleryApi, 'fetchAdminStats').mockResolvedValue(createAppStats());
      vi.spyOn(useFoldersStore(), 'fetchFolders').mockResolvedValue();
      vi.spyOn(useFeedStore(), 'loadInitial').mockResolvedValue();
      const postMessageSpy = vi.spyOn(window, 'postMessage');

      const digest = 'c'.repeat(64);
      const guard: ScanSafetyGuardReport = {
        blocked: true,
        code: 'SINGLE_CREATOR_WIPED',
        rule: 'R4',
        message: 'Creator vanished.',
        identityState: 'verified',
        canConfirm: true,
        missingDigest: digest,
        missingDigestExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        partialWriteWithoutAbsenceCommit: false,
        metrics: {
          indexedActiveCreators: 3,
          discoveredActiveCreators: 2,
          unexplainedMissingCreators: 1,
          indexedActiveWorks: 6,
          unexplainedMissingWorks: 2,
          wipedCreators: ['CreatorA'],
          ioErrorCount: 0
        }
      };

      const cancelledRun = {
        id: 41,
        started_at: '2026-12-03T09:00:00.000Z',
        finished_at: '2026-12-03T09:00:05.000Z',
        status: 'cancelled' as const,
        scanned_files: 4,
        new_files: 0,
        updated_files: 0,
        removed_files: 0,
        error_text: null,
        warning_count: 0,
        warning_text: null
      };

      const scanSpy = vi
        .spyOn(galleryApi, 'triggerManualScan')
        .mockRejectedValueOnce(
          new RequestError(guard.message, 409, {
            ok: false,
            code: guard.code,
            message: guard.message,
            safetyGuard: guard
          })
        )
        .mockResolvedValueOnce({
          ok: true,
          cancelled: true,
          lastScan: cancelledRun,
          archiveCatalog: null
        });

      const wrapper = mountSettingsView();
      await flushPromises();

      // Click "Scan and repair derivatives" -> triggers repairDerivatives: true.
      await wrapper.get('[data-test="scan-repair-button"]').trigger('click');
      await flushPromises();
      expect(scanSpy).toHaveBeenNthCalledWith(1, { repairDerivatives: true });

      // Confirm safety gate -> MUST preserve repairDerivatives: true!
      await wrapper.get('[data-test="safety-gate-confirm-button"]').trigger('click');
      wrapper.getComponent({ name: 'ConfirmDialog' }).vm.$emit('confirm');
      await flushPromises();
      expect(scanSpy).toHaveBeenNthCalledWith(2, {
        repairDerivatives: true,
        confirmMissingDigest: digest
      });

      // Cancelled response shows completion status inline and does NOT emit archive-tasks-updated.
      expect(wrapper.text()).toContain('Scan cancelled. Completed work has been kept.');
      expect(postMessageSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'cosgallery:archive-tasks-updated' }),
        expect.anything()
      );
      wrapper.unmount();
    });
  });

  describe('W2-UX1 collapsible runtime & storage diagnostics panel and localized API errors', () => {
    async function openStatusTab(wrapper: ReturnType<typeof mountSettingsView>) {
      const statusButton = wrapper
        .findAll('button')
        .find((button) => ['Status', '状态', 'Estado'].some((label) => button.text().includes(label)));
      expect(statusButton).toBeDefined();
      await statusButton!.trigger('click');
      await flushPromises();
    }

    it('loads /api/admin/diagnostics lazily in Status tab, collapses by default, and renders alerts, recovery reminder, volume low-space badge, and Node mismatch', async () => {
      useAppStore().$patch({ stats: createAppStatus() });
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      const diagSpy = vi.spyOn(galleryApi, 'fetchAdminDiagnostics').mockResolvedValue(
        createAdminDiagnosticsResponse({
          runtime: {
            nodeVersion: 'v24.21.0',
            buildNodeVersion: 'v22.16.0',
            majorAligned: false,
            appVersion: '1.2.2',
            commit: 'abcdef1234567890abcdef1234567890abcdef12',
            dirty: false,
            builtAt: '2026-12-02T00:00:00.000Z'
          },
          catalog: {
            updaterRunning: true,
            updaterStopping: false,
            restartScheduled: false,
            publication: 42,
            totalCreators: 10,
            pendingCreators: 2,
            failedCreators: 1,
            latestGeneratedAt: '2026-12-02T00:00:00.000Z',
            lastPublishedAt: '2026-12-02T00:00:00.000Z',
            lastFailureAt: null
          },
          operations: {
            scanRunning: false,
            activeLocalIngestJobs: 1,
            activeLocalAdmissionBatches: 2,
            activeLocalReviewSessions: 1,
            pendingRemovalOperations: 1,
            activeMediaTrashCount: 4,
            activeWorkRemovalTrashCount: 2
          },
          recoveryPoints: {
            autoEnabled: true,
            totalCount: 5,
            dailyCount: 3,
            nonDailyCount: 2,
            latestCreatedAt: '2026-12-02T00:00:00.000Z'
          },
          volumes: [
            { role: 'gallery', available: true, freeBytes: 2 * 1024 * 1024 * 1024, totalBytes: 500 * 1024 * 1024 * 1024, lowSpaceWarning: true },
            { role: 'database', available: true, freeBytes: 50 * 1024 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 * 1024, lowSpaceWarning: false },
            { role: 'thumbnails', available: true, freeBytes: 50 * 1024 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 * 1024, lowSpaceWarning: false },
            { role: 'previews', available: true, freeBytes: 50 * 1024 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 * 1024, lowSpaceWarning: false },
            { role: 'backup', available: false, freeBytes: null, totalBytes: null, lowSpaceWarning: false }
          ]
        })
      );

      const wrapper = mountSettingsView();
      await flushPromises();

      // Does not fire diagnostics fetch while on the default Library tab.
      expect(diagSpy).not.toHaveBeenCalled();

      await openStatusTab(wrapper);
      expect(diagSpy).toHaveBeenCalledTimes(1);

      // Collapsed by default, but critical summary badges are visible immediately.
      expect(wrapper.find('[data-test="status-diagnostics-card"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="status-diagnostics-body"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="diagnostics-badge-runtime"]').text()).toContain('Node major mismatch');
      expect(wrapper.get('[data-test="diagnostics-badge-low-space"]').text()).toContain('1 low-space volume');
      expect(wrapper.get('[data-test="diagnostics-badge-nondaily"]').text()).toContain('2 non-daily recovery point');
      expect(wrapper.get('[data-test="diagnostics-badge-active-ops"]').text()).toContain('4 active task');

      // Expand details and inspect all diagnostic panels.
      await wrapper.get('[data-test="status-diagnostics-toggle"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="status-diagnostics-body"]').exists()).toBe(true);
      expect(wrapper.get('[data-test="diagnostics-runtime"]').text()).toContain('v24.21.0');
      expect(wrapper.get('[data-test="diagnostics-runtime"]').text()).toContain('v22.16.0');
      expect(wrapper.get('[data-test="diagnostics-catalog"]').text()).toContain('256 MiB');
      expect(wrapper.get('[data-test="diagnostics-catalog"]').text()).toContain('#42');
      expect(wrapper.get('[data-test="diagnostics-operations"]').text()).toContain('4');
      expect(wrapper.get('[data-test="diagnostics-nondaily-reminder"]').text()).toContain('2 non-daily recovery point');
      expect(wrapper.get('[data-test="diagnostics-volume-gallery"]').find('[data-test="diagnostics-volume-low-space"]').exists()).toBe(true);
      expect(wrapper.get('[data-test="diagnostics-volume-backup"]').text()).toContain('Unavailable');
      wrapper.unmount();
    });

    it('renders localized user-facing API error summaries in zh/en with technical details and retry on diagnostics failure', async () => {
      const appStore = useAppStore();
      appStore.setLocale('zh', { persist: false });
      appStore.$patch({ stats: createAppStatus() });
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      const diagSpy = vi
        .spyOn(galleryApi, 'fetchAdminDiagnostics')
        .mockRejectedValueOnce(
          new RequestError('Server shutting down', 503, {
            code: 'SERVICE_SHUTTING_DOWN',
            message: 'Draining active hooks',
            requestId: 'req-diag-503'
          })
        )
        .mockResolvedValueOnce(createAdminDiagnosticsResponse());

      const wrapper = mountSettingsView();
      await flushPromises();
      await openStatusTab(wrapper);

      const errorNotice = wrapper.get('[data-test="settings-diagnostics-error"]');
      expect(errorNotice.get('[data-test="technical-error-summary"]').text()).toContain('安全排空');
      expect(errorNotice.get('[data-test="technical-error-details"]').text()).toContain('SERVICE_SHUTTING_DOWN');
      expect(errorNotice.get('[data-test="technical-error-details"]').text()).toContain('req-diag-503');

      await wrapper.get('[data-test="retry-diagnostics-button"]').trigger('click');
      await flushPromises();
      expect(diagSpy).toHaveBeenCalledTimes(2);
      expect(wrapper.find('[data-test="settings-diagnostics-error"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('shows a persistent deletion recovery warning banner and diagnostics badge when recovery fails', async () => {
      useAppStore().$patch({ stats: createAppStatus() });
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      const failure = {
        journalName: 'operation-1.json',
        operationId: 'operation-1',
        postId: 6070,
        folderSlug: 'photos',
        createdAt: '2026-08-29T15:14:55.472Z',
        message: 'Unable to restore 1 quarantined deletion target(s)'
      };
      const stats = createAppStats();
      stats.deletionRecovery = { failedCount: 1, failures: [failure] };
      vi.spyOn(galleryApi, 'fetchAdminStats').mockResolvedValue(stats);
      vi.spyOn(galleryApi, 'fetchAdminDiagnostics').mockResolvedValue(
        createAdminDiagnosticsResponse({
          deletionRecovery: { failedCount: 1, failures: [failure] }
        })
      );

      const wrapper = mountSettingsView();
      await flushPromises();

      const warning = wrapper.get('[data-test="deletion-recovery-warning"]');
      expect(warning.text()).toContain('1 permanent deletion needs attention');
      expect(warning.text()).toContain('Post 6070');
      expect(warning.text()).toContain('The server and library remain available.');

      await openStatusTab(wrapper);
      expect(wrapper.get('[data-test="diagnostics-badge-deletion-recovery"]').text()).toContain('1 deletion recovery warning');
      wrapper.unmount();
    });

    it.each([false, true])('persists scan warning acknowledgements to the server, retries failures, and surfaces new warnings (browser storage cleanup denied: %s)', async denied => {
      const warningScan = {
        id: 21,
        started_at: '2026-12-01T10:00:00.000Z',
        finished_at: '2026-12-01T10:00:12.000Z',
        status: 'completed' as const,
        scanned_files: 50,
        new_files: 3,
        updated_files: 0,
        removed_files: 0,
        error_text: null,
        warning_count: 1,
        warning_text: 'Ignored oversized carousel directory.'
      };
      const earlierFailure = {
        ...warningScan,
        id: 19,
        started_at: '2026-11-30T10:00:00.000Z',
        finished_at: '2026-11-30T10:00:12.000Z',
        status: 'failed' as const,
        error_text: 'Scan interrupted by server restart.',
        warning_count: 0,
        warning_text: null
      };

      const stats = createAppStats();
      stats.lastScan = warningScan;
      stats.scan.lastCompletedScan = warningScan;
      stats.scan.recentIssues = [warningScan, earlierFailure];
      useAppStore().$patch({ stats });
      vi.spyOn(galleryApi, 'fetchPlacesStatus').mockResolvedValue(createPlacesStatus());
      vi.spyOn(galleryApi, 'fetchAdminStats').mockResolvedValue(stats);
      const acknowledgeSpy = vi
        .spyOn(galleryApi, 'acknowledgeScanIssues')
        .mockRejectedValueOnce(new Error('Database busy'))
        .mockResolvedValueOnce({ ok: true, recentIssues: [earlierFailure] })
        .mockResolvedValueOnce({ ok: true, recentIssues: [] });

      const onError = vi.fn();
      const wrapper = mountSettingsView(onError);
      await flushPromises();

      expect(wrapper.find('[data-test="scan-warning-banner"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="earlier-scan-issues-notice"]').exists()).toBe(true);
      const cleanup = vi.spyOn(Storage.prototype, 'removeItem');
      if (denied) cleanup.mockImplementation(() => { throw new DOMException('Storage unavailable', 'SecurityError'); });

      // Failed save keeps the warning visible and shows an inline alert.
      await wrapper.get('[data-test="dismiss-scan-warning-button"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-test="scan-acknowledgement-error"]').text()).toContain('Could not save the acknowledgement');
      expect(wrapper.find('[data-test="scan-warning-banner"]').exists()).toBe(true);
      expect(cleanup).not.toHaveBeenCalledWith('foldergram-scan-error-notice-dismissal');

      // Retry succeeds and hides the warning banner while leaving the earlier issue visible.
      await wrapper.get('[data-test="dismiss-scan-warning-button"]').trigger('click');
      await flushPromises();
      expect(acknowledgeSpy).toHaveBeenCalledTimes(2);
      expect(cleanup).toHaveBeenCalledWith('foldergram-scan-error-notice-dismissal');
      expect(wrapper.find('[data-test="scan-acknowledgement-error"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="scan-warning-banner"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="earlier-scan-issues-notice"]').exists()).toBe(true);

      // Acknowledge the earlier issue too.
      await wrapper.get('[data-test="acknowledge-earlier-scan-issues-button"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="earlier-scan-issues-notice"]').exists()).toBe(false);
      expect(acknowledgeSpy).toHaveBeenCalledTimes(3);
      expect(onError).not.toHaveBeenCalled();
      wrapper.unmount();
    });
  });

  it('renders ArchiveBridgeTokenPanel alongside CompanionGrantPanel in the access section', async () => {
    useAppStore().$patch({ stats: createAppStatus() });
    const bridgeStatusSpy = vi.spyOn(galleryApi, 'fetchArchiveBridgeStatus').mockResolvedValue({ configured: true });
    const wrapper = mount(SettingsView, {
      global: {
        stubs: {
          ConfirmDialog: true,
          ApplicationRecoveryPanel: true,
          StorageVolumesPanel: true,
          AdvertisementRulesPanel: true,
          CompanionGrantPanel: true
        }
      }
    });
    await flushPromises();

    expect(wrapper.find('[data-test="archive-bridge-token-panel"]').exists()).toBe(false);

    const accessButton = wrapper
      .findAll('button')
      .find((button) => ['Access', '安全与访问', 'Security & Access', 'Acceso'].some((label) => button.text().includes(label)));
    expect(accessButton).toBeDefined();
    await accessButton!.trigger('click');
    await flushPromises();

    expect(wrapper.find('companion-grant-panel-stub').exists()).toBe(true);
    expect(wrapper.find('[data-test="archive-bridge-token-panel"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="archive-bridge-token-panel"]').text()).toContain('转存助手桥接密钥（Archive Bridge）');
    expect(bridgeStatusSpy).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

});
