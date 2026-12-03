import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as galleryApi from '../api/gallery';
import { i18n } from '../locales';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import type { AppStatus, ScanRunSummary } from '../types/api';
import ScanActivityContent from './ScanActivityContent.vue';

enableAutoUnmount(afterEach);

function createBaseStatus(): AppStatus {
  return {
    folders: 2,
    indexedImages: 10,
    indexedVideos: 1,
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
      lastCompletedScan: null,
      recentIssues: []
    },
    storage: { available: true, reason: null },
    libraryIndex: { rebuildRequired: false, reason: null, ignoredRootMediaCount: 0 },
    preferences: {
      defaultLocale: 'en',
      defaultHomeFeedMode: 'random',
      defaultReelsFeedMode: 'random',
      defaultFolderImageOrder: 'newest',
      treatStoriesAsFolders: false
    },
    storiesMigration: { hasLegacyStoriesCandidates: false, decisionPending: false }
  };
}

async function mountActivityContent(props: Record<string, unknown> = {}) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'home', component: { template: '<div />' } },
      { path: '/settings', name: 'settings', component: { template: '<div />' } }
    ]
  });
  await router.push('/');
  await router.isReady();
  return mount(ScanActivityContent, {
    props,
    global: {
      plugins: [router]
    }
  });
}

describe('ScanActivityContent', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    i18n.global.locale.value = 'en';
    useAuthStore().$patch({
      role: 'admin',
      authenticated: true,
      capabilities: {
        canManageLibrary: true,
        canAccessSettings: true,
        canDeleteMedia: true,
        canUseLocalFavorites: true,
        canUseSharedLikes: false,
        canUseLocalCollections: true
      }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders cancel-only controls (never pause/resume) for an active controllable scan', async () => {
    const appStore = useAppStore();
    const status = createBaseStatus();
    status.scan = {
      ...status.scan,
      isScanning: true,
      scanReason: 'manual',
      phase: 'derivatives',
      queuedDerivativeJobs: 4,
      processedDerivativeJobs: 2,
      generatedThumbnails: 2,
      operation: {
        id: 'a5a784a8-63e4-44a7-9647-233ed410c317',
        state: 'running',
        controls: ['cancel']
      }
    };
    appStore.$patch({ stats: status });

    const controlSpy = vi.spyOn(galleryApi, 'controlScanOperation').mockResolvedValueOnce({
      ok: true,
      operation: {
        id: 'a5a784a8-63e4-44a7-9647-233ed410c317',
        state: 'cancelling',
        controls: []
      }
    });
    vi.spyOn(galleryApi, 'fetchAdminScanProgress').mockResolvedValueOnce({
      ...status.scan,
      operation: {
        id: 'a5a784a8-63e4-44a7-9647-233ed410c317',
        state: 'cancelling',
        controls: []
      }
    });

    const wrapper = await mountActivityContent();
    expect(wrapper.text()).toContain('2/4 jobs complete');
    expect(wrapper.text()).toContain('Cancel scan');
    expect(wrapper.text()).toContain('Completed work will be kept.');
    expect(wrapper.text()).not.toContain('Pause');
    expect(wrapper.text()).not.toContain('Resume');

    await wrapper.get('[data-test="scan-cancel-button"]').trigger('click');
    await flushPromises();
    expect(controlSpy).toHaveBeenCalledWith('a5a784a8-63e4-44a7-9647-233ed410c317', 'cancel');
    expect(wrapper.text()).toContain('Cancelling scan…');
  });

  it('groups duplicate SQLite-backed scan issues and persists acknowledgement via API', async () => {
    const completed: ScanRunSummary = {
      id: 10,
      started_at: '2026-12-03T08:00:00.000Z',
      finished_at: '2026-12-03T08:01:00.000Z',
      status: 'completed',
      scanned_files: 12,
      new_files: 1,
      updated_files: 0,
      removed_files: 0,
      error_text: null,
      warning_count: 0,
      warning_text: null
    };
    const interrupted1: ScanRunSummary = {
      ...completed,
      id: 8,
      status: 'failed',
      error_text: 'Scan interrupted by server restart. Run a scan to continue.'
    };
    const interrupted2: ScanRunSummary = {
      ...interrupted1,
      id: 7,
      started_at: '2026-12-02T08:00:00.000Z',
      finished_at: '2026-12-02T08:01:00.000Z'
    };

    const appStore = useAppStore();
    const status = createBaseStatus();
    status.scan.lastCompletedScan = completed;
    status.scan.recentIssues = [interrupted1, interrupted2];
    appStore.$patch({ stats: status });

    const ackSpy = vi.spyOn(galleryApi, 'acknowledgeScanIssues').mockResolvedValueOnce({
      ok: true,
      recentIssues: []
    });

    const wrapper = await mountActivityContent();
    expect(wrapper.text()).toContain('Scan completed.');
    expect(wrapper.text()).toContain('Earlier scan needs attention');
    expect(wrapper.text()).toContain('2 scans reported this issue.');

    const ackButton = wrapper.findAll('button').find((btn) => btn.text() === 'Acknowledge 2 results')!;
    expect(ackButton).toBeDefined();
    await ackButton.trigger('click');
    await flushPromises();

    expect(ackSpy).toHaveBeenCalledTimes(1);
    expect(ackSpy).toHaveBeenCalledWith([interrupted1, interrupted2]);
    expect(wrapper.text()).not.toContain('Earlier scan needs attention');
  });

  it('hides issues when showIssues is false and retries status when unavailable', async () => {
    const appStore = useAppStore();
    const status = createBaseStatus();
    status.scan.recentIssues = [{
      id: 5,
      started_at: '2026-12-02T08:00:00.000Z',
      finished_at: '2026-12-02T08:01:00.000Z',
      status: 'failed',
      scanned_files: 0,
      new_files: 0,
      updated_files: 0,
      removed_files: 0,
      error_text: 'Restarted',
      warning_count: 0,
      warning_text: null
    }];
    appStore.$patch({ stats: status, scanStatusUnavailable: true });

    const refreshSpy = vi.spyOn(appStore, 'refreshScanProgress').mockResolvedValue();
    const wrapper = await mountActivityContent({ showIssues: false });
    expect(wrapper.text()).toContain('Status unavailable');
    expect(wrapper.text()).not.toContain('Acknowledge');

    const retryButton = wrapper.findAll('button').find((btn) => btn.text() === 'Retry')!;
    await retryButton.trigger('click');
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });
});
