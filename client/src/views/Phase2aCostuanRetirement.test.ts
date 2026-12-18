import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api/gallery', () => ({
  fetchArchiveCatalog: vi.fn()
}));

vi.mock('../api/local-review', () => ({
  fetchLocalReviewTarget: vi.fn(),
  createLocalReviewSession: vi.fn(),
  fetchLocalReviewSession: vi.fn(),
  fetchLocalReviewFiles: vi.fn(),
  executeLocalReview: vi.fn(),
  refreshLocalReviewSession: vi.fn(),
  retryLocalReview: vi.fn()
}));

vi.mock('../api/upstream-radar', () => ({
  fetchUpstreamRadarSummary: vi.fn()
}));

import { fetchArchiveCatalog } from '../api/gallery';
import * as localReviewApi from '../api/local-review';
import { fetchUpstreamRadarSummary } from '../api/upstream-radar';
import StagingUnpackEnvModal from '../components/upstream/StagingUnpackEnvModal.vue';
import StagingUnpackQueuePanel from '../components/upstream/StagingUnpackQueuePanel.vue';
import { useAuthStore } from '../stores/auth';
import { pinia } from '../stores/pinia';
import { router as appRouter } from '../router';
import {
  admissionDefaultDestination,
  legacyCatalogDestination
} from '../utils/creator-admission-navigation';
import ArchiveCatalogView from './ArchiveCatalogView.vue';
import CreatorAdmissionView from './CreatorAdmissionView.vue';
import LocalReviewView from './LocalReviewView.vue';

enableAutoUnmount(afterEach);

describe('Phase 2A: Costuan frontend surface retirement & preservation boundaries', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    const auth = useAuthStore();
    auth.ready = true;
    auth.capabilities.canAccessSettings = true;
    auth.capabilities.canManageLibrary = true;
    vi.mocked(fetchUpstreamRadarSummary).mockResolvedValue({
      enabledSources: 1,
      subscribedCreators: 1,
      ownedSubscribedCreators: 1,
      rosterOnlySubscribedCreators: 0,
      totalNetMissing: 0,
      creatorsWithNetMissing: 0,
      ownedNetMissing: 0,
      ownedCreatorsWithNetMissing: 0,
      rosterOnlyNetMissing: 0,
      rosterOnlyCreatorsWithNetMissing: 0,
      actionableBadgeCount: 0,
      totalLikelyOwned: 0,
      totalLikelyOwnedConfirmable: 0,
      ownedLikelyOwnedConfirmable: 0,
      totalIgnored: 0,
      circuitOpenCount: 0,
      lastSyncedAt: null,
      pipeline: {
        unscheduledOwnedNetMissing: 0,
        stagingInFlightCount: 0,
        stagingFailedCount: 0,
        recycleFailedCount: 0,
        unpackedReadyCount: 0
      }
    });
    vi.mocked(fetchArchiveCatalog).mockResolvedValue({
      summary: {
        creators: 1,
        activeCreators: 1,
        inactiveCreators: 0,
        unsetPreference: 0,
        unclassified: 0,
        creatorsWithoutLocalWorks: 0,
        unlinkedLocalFolders: 0,
        liked: 1,
        kept: 0,
        r15: 1,
        r18: 0,
        creatorsWithSources: 1,
        creatorsWithLocalWorks: 1,
        sourceCollections: 1,
        remoteWorks: 1,
        localWorks: 1,
        matchedWorks: 1,
        missingWorks: 0,
        unresolvedCreatorFolders: 0,
        unresolvedLocalWorks: 0
      },
      items: [],
      page: 1,
      limit: 1,
      total: 1,
      hasMore: false
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('converges CreatorAdmissionView to 3 pipeline tabs and redirects retired Costuan/stage3 bookmarks via the real app router', async () => {
    const appAuth = useAuthStore(pinia);
    appAuth.$patch({
      ready: true,
      capabilities: { ...appAuth.capabilities, canAccessSettings: true, canManageLibrary: true }
    });

    for (const retiredUrl of [
      '/creator-admission/costuan?workspace=ingest&jobId=9#jobs',
      '/creator-admission?kind=stage3&jobId=42&creatorId=17',
      '/creator-admission?kind=admission&kind=stage3&planId=p1&creatorId=17#frag',
      '/creator-admission?workspace=ingest&workspace=other&creatorId=17',
      '/local-review?kind=stage3&jobId=42&creatorId=17#top',
      '/local-review?kind=admission&kind=stage3&planId=p1&itemKey=k1&creatorId=17#frag'
    ]) {
      await appRouter.push(retiredUrl);
      expect(appRouter.currentRoute.value.name, retiredUrl).toBe('upstream-radar');
      expect(appRouter.currentRoute.value.path, retiredUrl).toBe('/creator-admission/radar');
      expect(appRouter.currentRoute.value.query, retiredUrl).toEqual({});
      expect(appRouter.currentRoute.value.hash, retiredUrl).toBe('');
    }

    const shellRouter = createRouter({
      history: createMemoryHistory(),
      routes: [
        {
          path: '/creator-admission',
          name: 'creator-admission',
          component: CreatorAdmissionView,
          redirect: admissionDefaultDestination,
          children: [
            { path: 'radar', name: 'upstream-radar', component: { template: '<div data-test="radar-page" />' } },
            { path: 'staging', name: 'upstream-staging', component: { template: '<div data-test="staging-page" />' } },
            { path: 'local', name: 'local-admission-workspace', component: { template: '<div data-test="local-page" />' } },
            { path: 'local/:creatorId', name: 'local-admission', component: { template: '<div data-test="local-creator-page" />' } },
            { path: 'review', name: 'local-review', component: LocalReviewView }
          ]
        }
      ]
    });

    await shellRouter.push('/creator-admission/radar');
    await shellRouter.isReady();

    const wrapper = mount(defineComponent({ components: { RouterView }, template: '<RouterView />' }), {
      global: { plugins: [shellRouter] }
    });
    await flushPromises();
    const tabs = wrapper.findAll('[aria-label="入库方式"] a');
    expect(tabs.map((tab) => tab.text())).toEqual(['追更雷达', '转存与解包', '本地入库']);
    expect(wrapper.find('[data-test="nav-tab-costuan"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Costuan');
  });

  it('preserves ArchiveCatalogView roster + resources dual workspaces and Companion resources deep-link while redirecting retired workspace=source|staging|ingest', async () => {
    for (const retired of ['source', 'staging', 'ingest']) {
      expect(legacyCatalogDestination({ query: { workspace: retired, creatorId: '42' }, hash: '' })).toEqual({
        name: 'upstream-radar',
        query: {},
        hash: '',
        replace: true
      });
    }
    expect(legacyCatalogDestination({ query: { workspace: 'resources', creatorId: '42' }, hash: '' })).toBeNull();
    expect(legacyCatalogDestination({ query: { workspace: 'roster' }, hash: '' })).toBeNull();

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/archive-catalog', name: 'archive-catalog', component: ArchiveCatalogView },
        { path: '/creator-admission/radar', name: 'upstream-radar', component: { template: '<div />' } }
      ]
    });
    await router.push('/archive-catalog?workspace=resources&creatorId=42');
    await router.isReady();

    const wrapper = mount(defineComponent({ components: { RouterView }, template: '<RouterView />' }), {
      global: {
        plugins: [router],
        stubs: {
          ManagedCreatorRoster: { template: '<div data-test="stub-roster" />' },
          ResourceCatalog: {
            props: ['creatorId', 'globalScope'],
            template: '<div data-test="stub-resources" :data-creator-id="creatorId" :data-global="globalScope" />'
          }
        }
      }
    });
    await flushPromises();
    expect(wrapper.get('[data-test="workspace-roster"]').attributes('aria-pressed')).toBe('false');
    expect(wrapper.get('[data-test="workspace-resources"]').attributes('aria-pressed')).toBe('true');
    expect(wrapper.get('[data-test="stub-resources"]').attributes('data-creator-id')).toBe('42');

    await wrapper.get('[data-test="workspace-roster"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="workspace-roster"]').attributes('aria-pressed')).toBe('true');
    expect(wrapper.find('[data-test="stub-roster"]').exists()).toBe(true);
  });

  it('rejects retired kind=stage3 in LocalReviewView with zero API calls while preserving kind=admission', async () => {
    vi.mocked(localReviewApi.fetchLocalReviewTarget).mockResolvedValue({
      target: { kind: 'admission', planId: 'plan-42', itemKey: 'item-1' },
      creatorId: 17,
      title: 'Admission Work',
      eligible: true,
      reason: null,
      sessionId: null
    });

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {
          path: '/creator-admission',
          name: 'creator-admission',
          component: CreatorAdmissionView,
          redirect: admissionDefaultDestination,
          children: [
            { path: 'radar', name: 'upstream-radar', component: { template: '<div />' } },
            { path: 'staging', name: 'upstream-staging', component: { template: '<div />' } },
            { path: 'local', name: 'local-admission-workspace', component: { template: '<div />' } },
            { path: 'local/:creatorId', name: 'local-admission', component: { template: '<div />' } },
            { path: 'review', name: 'local-review', component: LocalReviewView }
          ]
        }
      ]
    });

    await router.push('/creator-admission/review?kind=stage3&jobId=9&creatorId=17');
    await router.isReady();
    const wrapper = mount(defineComponent({ components: { RouterView }, template: '<RouterView />' }), {
      global: { plugins: [router] }
    });
    await flushPromises();
    expect(localReviewApi.fetchLocalReviewTarget).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('请从具体未完成项的“查看并处理”进入');
    expect(wrapper.get('.review-page header a').attributes('href')).toBe('/creator-admission/local');
    // Visiting retired /creator-admission/review?kind=stage3 (or duplicate kind array) must NOT poison the 本地入库 tab location
    expect(wrapper.get('[data-test="nav-tab-local"]').attributes('href')).toBe('/creator-admission/local');

    await router.push('/creator-admission/review?kind=admission&kind=stage3&planId=plan-42&itemKey=item-1&creatorId=17');
    await flushPromises();
    expect(localReviewApi.fetchLocalReviewTarget).not.toHaveBeenCalled();
    expect(wrapper.get('[data-test="nav-tab-local"]').attributes('href')).toBe('/creator-admission/local');

    await router.push('/creator-admission/review?kind=admission&planId=plan-42&itemKey=item-1&creatorId=17');
    await flushPromises();
    expect(localReviewApi.fetchLocalReviewTarget).toHaveBeenCalledWith(
      { kind: 'admission', planId: 'plan-42', itemKey: 'item-1' },
      17
    );
    expect(wrapper.text()).toContain('Admission Work');
    expect(wrapper.get('.review-page header a').attributes('href')).toBe('/creator-admission/local/17?batch=plan-42');
    expect(wrapper.get('[data-test="nav-tab-local"]').attributes('href')).toBe(
      '/creator-admission/review?kind=admission&planId=plan-42&itemKey=item-1&creatorId=17'
    );
  });

  it('preserves <option value="costuan"> in StagingUnpackEnvModal and StagingUnpackQueuePanel for manual archive unpack', async () => {
    const unpackSettings = {
      unpackInboxRoot: 'G:\\unpack-inbox',
      processingRoot: 'G:\\unpack-processing',
      waitingRoot: 'G:\\unpack-waiting',
      galleryRoot: 'G:\\gallery',
      sevenZipPath: 'C:\\Program Files\\7-Zip\\7z.exe',
      fileStableSeconds: 5
    };
    const envModal = mount(StagingUnpackEnvModal, {
      props: {
        open: true,
        working: false,
        settings: unpackSettings,
        validation: null,
        passwords: [],
        error: '',
        notice: ''
      }
    });
    const vaultOptions = envModal
      .get('[data-test="vault-source-select"]')
      .findAll('option')
      .map((opt) => opt.attributes('value'));
    expect(vaultOptions).toContain('costuan');
    expect(vaultOptions).toContain('ecytt');

    const manualItem = {
      archivePath: 'G:\\unpack-inbox\\sample.7z',
      archiveName: 'sample.7z',
      size: 1024,
      mtimeMs: 1000,
      magicFormat: '7z',
      isProcessed: false,
      isUnpacking: false,
      liveStatus: null,
      lastErrorCode: null,
      lastErrorDetail: null,
      ambiguousTasks: []
    } as any;

    const queuePanel = mount(StagingUnpackQueuePanel, {
      props: {
        working: false,
        scanning: false,
        settings: unpackSettings,
        scanResult: {
          inboxRoot: 'G:\\unpack-inbox',
          exists: true,
          stagingItems: [],
          manualItems: [manualItem],
          ignoredItems: []
        } as any,
        liveStagingItems: [],
        liveManualItems: [manualItem],
        unprocessedStagingItems: [],
        pendingScanCount: 1,
        unpackedCount: 0,
        jobs: [],
        creatorOptions: [],
        loadingCreatorOptions: false,
        manualCacheResetToken: 0
      }
    });
    const manualOptions = queuePanel
      .get('[data-test="manual-source-select"]')
      .findAll('option')
      .map((opt) => opt.attributes('value'));
    expect(manualOptions).toContain('costuan');
    expect(manualOptions).toContain('ecytt');
  });
});
