import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import StagingUnpackEnvModal from '../components/upstream/StagingUnpackEnvModal.vue';
import StagingUnpackQueuePanel from '../components/upstream/StagingUnpackQueuePanel.vue';
import { useAuthStore } from '../stores/auth';
import CreatorAdmissionView from './CreatorAdmissionView.vue';
import { legacyCatalogDestination } from '../utils/creator-admission-navigation';

enableAutoUnmount(afterEach);

describe('Phase 2A: Costuan frontend surface retirement & preservation boundaries', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    const auth = useAuthStore();
    auth.ready = true;
    auth.capabilities.canAccessSettings = true;
    auth.capabilities.canManageLibrary = true;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('converges CreatorAdmissionView to 3 pipeline tabs without Costuan tab and redirects /creator-admission/costuan to upstream-radar', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {
          path: '/creator-admission',
          component: CreatorAdmissionView,
          children: [
            { path: '', redirect: { name: 'upstream-radar' } },
            { path: 'radar', name: 'upstream-radar', component: { template: '<div data-test="radar-page" />' } },
            { path: 'staging', name: 'upstream-staging', component: { template: '<div data-test="staging-page" />' } },
            { path: 'local', name: 'local-admission', component: { template: '<div data-test="local-page" />' } },
            { path: 'costuan', redirect: { name: 'upstream-radar' } }
          ]
        }
      ]
    });

    await router.push('/creator-admission/costuan');
    await router.isReady();
    expect(router.currentRoute.value.name).toBe('upstream-radar');

    const wrapper = mount(defineComponent({ components: { RouterView }, template: '<RouterView />' }), {
      global: { plugins: [router] }
    });
    await flushPromises();
    const tabs = wrapper.findAll('[aria-label="入库方式"] a');
    expect(tabs.map((tab) => tab.text())).toEqual(['追更雷达', '转存与解包', '本地入库']);
    expect(wrapper.find('[data-test="nav-tab-costuan"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Costuan');
  });

  it('redirects retired /archive-catalog?workspace=source|staging|ingest to upstream-radar while keeping resources Companion deep-links untouched', () => {
    for (const retired of ['source', 'staging', 'ingest']) {
      expect(legacyCatalogDestination({ query: { workspace: retired, creatorId: '42' }, hash: '' })).toEqual({
        name: 'upstream-radar',
        replace: true
      });
    }
    expect(legacyCatalogDestination({ query: { workspace: 'resources', creatorId: '42' }, hash: '' })).toBeNull();
    expect(legacyCatalogDestination({ query: { workspace: 'roster' }, hash: '' })).toBeNull();
  });

  it('preserves <option value="costuan"> in StagingUnpackEnvModal and StagingUnpackQueuePanel for manual archive unpack', async () => {
    const envModal = mount(StagingUnpackEnvModal, {
      props: {
        open: true,
        working: false,
        settings: { unpackInboxRoot: 'G:\\unpack-inbox', fileStableSeconds: 5 },
        validation: null,
        passwords: [],
        error: null,
        notice: null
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
        settings: { unpackInboxRoot: 'G:\\unpack-inbox', fileStableSeconds: 5 },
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
