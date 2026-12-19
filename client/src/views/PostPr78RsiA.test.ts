import { defineComponent } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RadarStagingCartBar from '../components/upstream/RadarStagingCartBar.vue';
import StagingUnpackQueuePanel from '../components/upstream/StagingUnpackQueuePanel.vue';
import type {
  CreatorReconciliationResult,
  UpstreamPendingFeedResult,
  UpstreamRadarOverviewItem,
  UpstreamSourceSummary
} from '../api/upstream-radar';
import UpstreamRadarView from './UpstreamRadarView.vue';
import UpstreamStagingView from './UpstreamStagingView.vue';

const apiMocks = vi.hoisted(() => ({
  fetchUpstreamSources: vi.fn(),
  fetchUpstreamRadarSummary: vi.fn(),
  fetchUpstreamOverview: vi.fn(),
  fetchUpstreamPendingFeed: vi.fn(),
  fetchCreatorReconciliation: vi.fn(),
  updateUpstreamSource: vi.fn(),
  previewUpstreamColdStart: vi.fn(),
  commitUpstreamBindings: vi.fn(),
  deleteUpstreamSubscription: vi.fn(),
  batchDeleteUpstreamSubscriptions: vi.fn(),
  ignoreUpstreamEntries: vi.fn(),
  unignoreUpstreamEntries: vi.fn(),
  fetchUpstreamBacklogPreview: vi.fn(),
  ignoreUpstreamHistoricalBacklog: vi.fn(),
  restoreUpstreamHistoricalBacklog: vi.fn(),
  triggerUpstreamSync: vi.fn(),
  confirmLegacyLocalCoverage: vi.fn(),
  fetchUpstreamStagingBatches: vi.fn(),
  createOrAppendUpstreamStagingBatch: vi.fn(),
  cancelUpstreamStagingBatch: vi.fn(),
  retryUpstreamStagingTasks: vi.fn(),
  cancelUpstreamStagingTasks: vi.fn(),
  resolveUpstreamStagingIntentTasks: vi.fn(),
  fetchUpstreamDeliveries: vi.fn(),
  invalidateUpstreamDelivery: vi.fn(),
  fetchUpstreamUnpackSettings: vi.fn(),
  saveUpstreamUnpackSettings: vi.fn(),
  validateUpstreamUnpackEnv: vi.fn(),
  fetchUpstreamUnpackPasswords: vi.fn(),
  addUpstreamUnpackPassword: vi.fn(),
  removeUpstreamUnpackPassword: vi.fn(),
  scanUpstreamUnpackInbox: vi.fn(),
  executeUpstreamUnpackItem: vi.fn(),
  executeUpstreamUnpackBatch: vi.fn(),
  fetchUpstreamUnpackJobs: vi.fn(),
  retryUpstreamUnpackCleanup: vi.fn(),
  acknowledgeUpstreamCleanupFailure: vi.fn(),
  dismissStaleUpstreamUnpackJob: vi.fn()
}));

vi.mock('../api/upstream-radar', () => apiMocks);

const mountedWrappers: VueWrapper[] = [];

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function mountRadar() {
  const StagingStub = defineComponent({ template: '<div data-test="staging-route-stub">Staging</div>' });
  const Shell = defineComponent({
    components: { RouterView },
    template: '<div><RouterView /></div>'
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: '/creator-admission',
        name: 'creator-admission',
        component: Shell,
        children: [
          { path: 'radar', name: 'upstream-radar', component: UpstreamRadarView },
          { path: 'staging', name: 'upstream-staging', component: StagingStub }
        ]
      }
    ]
  });
  await router.push('/creator-admission/radar');
  await router.isReady();
  const wrapper = mount(RouterView, { global: { plugins: [router] } });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return { wrapper, router };
}

async function mountStaging() {
  const RadarStub = defineComponent({ template: '<div data-test="radar-stub">Radar</div>' });
  const SettingsStub = defineComponent({ template: '<div data-test="settings-stub">Settings</div>' });
  const LocalStub = defineComponent({ template: '<div data-test="local-stub">Local</div>' });
  const Shell = defineComponent({
    components: { RouterView },
    template: '<div><RouterView /></div>'
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/settings', name: 'settings', component: SettingsStub },
      {
        path: '/creator-admission',
        name: 'creator-admission',
        component: Shell,
        children: [
          { path: 'radar', name: 'upstream-radar', component: RadarStub },
          { path: 'staging', name: 'upstream-staging', component: UpstreamStagingView },
          { path: 'local', name: 'local-admission-workspace', component: LocalStub }
        ]
      }
    ]
  });
  await router.push('/creator-admission/staging');
  await router.isReady();
  const wrapper = mount(RouterView, { global: { plugins: [router] } });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return { wrapper, router };
}

function makeSource(overrides: Partial<UpstreamSourceSummary> = {}): UpstreamSourceSummary {
  return {
    source: 'ecytt',
    adapterKind: 'wordpress-zibll',
    displayName: 'Synth Ecytt',
    enabled: true,
    supportsAutomatedStaging: true,
    mirrorDomains: ['synth-ecytt.example'],
    activeDomain: 'synth-ecytt.example',
    categorySlugs: [],
    excludedCategoryIds: [],
    syncIntervalMinutes: 360,
    cursorModifiedGmt: null,
    lastSyncedAt: '2026-12-19T00:00:00.000Z',
    lastSyncStatus: 'ok',
    lastSyncError: null,
    subscriptionCount: 2,
    circuitOpenCount: 0,
    ...overrides
  };
}

function makeOverviewItem(overrides: Partial<UpstreamRadarOverviewItem> = {}): UpstreamRadarOverviewItem {
  return {
    subscriptionId: 101,
    source: 'ecytt',
    creatorId: 1,
    creatorName: 'SynthCreatorOne',
    preference: 'liked',
    localWorkCount: 10,
    trackingGroup: 'owned',
    sourceCollectionId: 'post:1001',
    wpPostId: 1001,
    collectionTitle: 'Synth Collection 1001',
    declaredWorkCount: 12,
    collectionUrl: 'https://synth-ecytt.example/1001.html',
    lastModifiedGmt: '2026-12-19T00:00:00.000Z',
    lastUpdateNote: null,
    lastSyncedAt: '2026-12-19T00:00:00.000Z',
    circuitBreakerTripped: false,
    circuitBreakerReason: null,
    counts: {
      totalActiveEntries: 12,
      confirmedSatisfied: 10,
      likelyOwnedUnaccepted: 0,
      likelyOwnedConfirmable: 0,
      likelyOwnedOtherSourceOnly: 0,
      likelyOwnedAmbiguous: 0,
      netMissing: 2,
      ignored: 0,
      totalLegacyCostuanCoMigrations: 0
    },
    ...overrides
  };
}

function makeRec(overrides: Partial<CreatorReconciliationResult> = {}): CreatorReconciliationResult {
  return {
    source: 'ecytt',
    subscriptionId: 101,
    creatorId: 1,
    creatorName: 'SynthCreatorOne',
    localWorkCount: 10,
    trackingGroup: 'owned',
    sourceCollectionId: 'post:1001',
    wpPostId: 1001,
    collectionTitle: 'Synth Collection 1001',
    declaredWorkCount: 12,
    collectionUrl: 'https://synth-ecytt.example/1001.html',
    lastModifiedGmt: '2026-12-19T00:00:00.000Z',
    lastUpdateNote: null,
    lastSyncedAt: '2026-12-19T00:00:00.000Z',
    circuitBreakerTripped: false,
    circuitBreakerReason: null,
    counts: {
      totalActiveEntries: 3,
      confirmedSatisfied: 0,
      likelyOwnedUnaccepted: 0,
      likelyOwnedConfirmable: 0,
      likelyOwnedOtherSourceOnly: 0,
      likelyOwnedAmbiguous: 0,
      netMissing: 3,
      ignored: 0,
      totalLegacyCostuanCoMigrations: 0
    },
    buckets: {
      netMissing: [],
      likelyOwnedUnaccepted: [],
      confirmedSatisfied: [],
      ignored: []
    },
    ...overrides
  };
}

describe('Post-PR78 RSI-A Client Hardening', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [] });
    apiMocks.fetchUpstreamDeliveries.mockResolvedValue({ deliveries: [] });
    apiMocks.fetchUpstreamUnpackSettings.mockResolvedValue({
      unpackInboxRoot: 'R:/inbox',
      processingRoot: 'R:/proc',
      waitingRoot: 'R:/wait',
      galleryRoot: 'R:/gallery',
      fileStableSeconds: 3,
      sevenZipPath: '7z'
    });
    apiMocks.validateUpstreamUnpackEnv.mockResolvedValue({
      valid: true,
      sameVolume: true,
      sevenZip: { valid: true, version: '24.09', error: null },
      paths: {
        unpackInboxRoot: { path: 'R:/inbox', exists: true, readable: true, writable: true, freeBytes: 1e9, volume: 'R:', error: null },
        processingRoot: { path: 'R:/proc', exists: true, readable: true, writable: true, freeBytes: 1e9, volume: 'R:', error: null },
        waitingRoot: { path: 'R:/wait', exists: true, readable: true, writable: true, freeBytes: 1e9, volume: 'R:', error: null }
      },
      passwordCountsBySource: {},
      errors: []
    });
    apiMocks.fetchUpstreamUnpackPasswords.mockResolvedValue({ items: [] });
    apiMocks.fetchUpstreamUnpackJobs.mockResolvedValue({ jobs: [] });
  });

  afterEach(() => {
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop()?.unmount();
    }
  });

  it('[Goal 1.1 · R78-01] source switch failure hides stale cards, blocks destructive actions, and allows retrying via failed pill or retry button', async () => {
    const srcEcytt = makeSource({ source: 'ecytt' });
    const srcCostuan = makeSource({ source: 'costuan', adapterKind: 'wordpress-b2', displayName: 'Synth Costuan', mirrorDomains: ['synth-costuan.example'], activeDomain: 'synth-costuan.example' });
    const feedEcytt: UpstreamPendingFeedResult = {
      creators: [
        {
          subscriptionId: 101,
          creatorId: 1,
          creatorName: 'SynthCreatorOne',
          source: 'ecytt',
          localWorkCount: 10,
          lastModifiedGmt: '2026-12-19T00:00:00.000Z',
          lastUpdateNote: null,
          reliableHighWaterMark: 10,
          isUnbaselined: false,
          totalNetMissing: 1,
          unscheduledNetMissing: 1,
          newNetMissingCount: 1,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 501,
              sourceOrder: 11,
              sourceOrderLabel: 'NO.011',
              cleanTitle: 'Ecytt Fresh Set',
              mediaSummary: '10P',
              declaredImages: 10,
              declaredVideos: 0,
              declaredBytes: 1000,
              firstSeenAt: '2026-12-19T00:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false
            }
          ]
        }
      ],
      totalCreators: 1,
      totalEntries: 1,
      totalNewEntries: 1,
      totalPlaceholderEntries: 0
    };
    const feedCostuan: UpstreamPendingFeedResult = {
      creators: [
        {
          ...feedEcytt.creators[0]!,
          subscriptionId: 202,
          source: 'costuan',
          entries: [
            {
              ...feedEcytt.creators[0]!.entries[0]!,
              entryId: 601,
              cleanTitle: 'Costuan Fresh Set'
            }
          ]
        }
      ],
      totalCreators: 1,
      totalEntries: 1,
      totalNewEntries: 1,
      totalPlaceholderEntries: 0
    };

    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [srcEcytt, srcCostuan] });
    apiMocks.fetchUpstreamOverview.mockImplementation(async (src?: string) => {
      if (src === 'costuan') throw new Error('Costuan 503 Unavailable');
      return { items: [makeOverviewItem({ subscriptionId: 101, source: 'ecytt' })] };
    });
    apiMocks.fetchUpstreamPendingFeed.mockImplementation(async (opts?: { source?: string }) => {
      if (opts?.source === 'costuan') return feedCostuan;
      return feedEcytt;
    });

    const { wrapper } = await mountRadar();
    expect(wrapper.find('[data-test="feed-entry-row-501"]').exists()).toBe(true);

    // Switch to costuan -> overview rejects -> MUST hide stale ecytt card & disable sync-now-btn!
    await wrapper.get('[data-test="radar-source-filter-costuan"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-test="radar-error"]').text()).toContain('Costuan 503 Unavailable');
    expect(wrapper.find('[data-test="radar-error-retry-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="feed-entry-row-501"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="feed-stale-source-state"]').exists()).toBe(true);
    expect((wrapper.get('[data-test="sync-now-btn"]').element as HTMLButtonElement).disabled).toBe(true);
    expect(apiMocks.triggerUpstreamSync).not.toHaveBeenCalled();

    // Recover by clicking the already-selected failed 'costuan' pill again!
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [makeOverviewItem({ subscriptionId: 202, source: 'costuan' })]
    });
    await wrapper.get('[data-test="radar-source-filter-costuan"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="feed-stale-source-state"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="feed-entry-row-601"]').exists()).toBe(true);
    expect((wrapper.get('[data-test="sync-now-btn"]').element as HTMLButtonElement).disabled).toBe(false);
  });

  it('[Goal 1.1 · R78-01] creator switch clears previous creator detail immediately and shows error + retry on failure without leaving stale destructive controls', async () => {
    localStorage.setItem('cosgallery:radar-view-mode', 'creators');
    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [makeSource()] });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        makeOverviewItem({ subscriptionId: 101, creatorId: 1, creatorName: 'SynthCreatorA' }),
        makeOverviewItem({ subscriptionId: 102, creatorId: 2, creatorName: 'SynthCreatorB' })
      ]
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [],
      totalCreators: 0,
      totalEntries: 0,
      totalNewEntries: 0,
      totalPlaceholderEntries: 0
    });

    const deferredB = createDeferred<CreatorReconciliationResult>();
    apiMocks.fetchCreatorReconciliation.mockImplementation(async (creatorId: number) => {
      if (creatorId === 1) {
        return makeRec({
          creatorId: 1,
          creatorName: 'SynthCreatorA',
          subscriptionId: 101
        });
      }
      return deferredB.promise;
    });

    const { wrapper } = await mountRadar();
    expect(wrapper.find('[data-test="creator-actions-menu-btn"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('SynthCreatorA');

    // Click Creator B -> Creator A detail MUST clear immediately while loading!
    await wrapper.get('[data-test="creator-row-2"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="detail-loading-state"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="creator-actions-menu-btn"]').exists()).toBe(false);

    // Creator B reconciliation fails -> shows detail-error-state + retry button, ZERO stale Creator A actions!
    deferredB.reject(new Error('Detail load timeout'));
    await flushPromises();
    expect(wrapper.find('[data-test="detail-error-state"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="detail-error-state"]').text()).toContain('Detail load timeout');
    expect(wrapper.find('[data-test="creator-actions-menu-btn"]').exists()).toBe(false);

    // Retry recovers Creator B cleanly
    apiMocks.fetchCreatorReconciliation.mockResolvedValue(
      makeRec({ creatorId: 2, creatorName: 'SynthCreatorB', subscriptionId: 102 })
    );
    await wrapper.get('[data-test="detail-retry-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="detail-error-state"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="creator-actions-menu-btn"]').exists()).toBe(true);
  });

  it('[Goal 1.1 · M-01] batch-remove-roster displays explicit multi-site scope in all-mode (1-arg call) and passes source scope in single-source mode', async () => {
    localStorage.setItem('cosgallery:radar-view-mode', 'creators');
    const srcEcytt = makeSource({ source: 'ecytt' });
    const srcCostuan = makeSource({ source: 'costuan', adapterKind: 'wordpress-b2', mirrorDomains: ['synth-costuan.example'], activeDomain: 'synth-costuan.example' });
    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [srcEcytt, srcCostuan] });
    apiMocks.fetchUpstreamOverview.mockImplementation(async (src?: string) => {
      const allItems = [
        makeOverviewItem({ subscriptionId: 301, source: 'ecytt', creatorId: 31, creatorName: 'RosterA', localWorkCount: 0, trackingGroup: 'roster_only' }),
        makeOverviewItem({ subscriptionId: 302, source: 'costuan', creatorId: 32, creatorName: 'RosterB', localWorkCount: 0, trackingGroup: 'roster_only' })
      ];
      return { items: src ? allItems.filter((i) => i.source === src) : allItems };
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [],
      totalCreators: 0,
      totalEntries: 0,
      totalNewEntries: 0,
      totalPlaceholderEntries: 0
    });
    apiMocks.fetchCreatorReconciliation.mockResolvedValue(
      makeRec({ creatorId: 31, creatorName: 'RosterA', subscriptionId: 301, localWorkCount: 0, trackingGroup: 'roster_only' })
    );
    apiMocks.batchDeleteUpstreamSubscriptions.mockResolvedValue({ deletedCount: 2, cleanedEmptyCollectionCount: 2 });

    const { wrapper } = await mountRadar();
    await wrapper.get('[data-test="batch-remove-roster-btn"]').trigger('click');
    const allScopeText = wrapper.get('[data-test="batch-remove-roster-scope"]').text();
    expect(allScopeText).toContain('全部站点');
    expect(allScopeText).toContain('costuan 1 个');
    expect(allScopeText).toContain('ecytt 1 个');

    // Confirm in 'all' mode -> calls batchDeleteUpstreamSubscriptions with strictly 1 argument!
    await wrapper.get('[data-test="confirm-batch-remove-roster-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.batchDeleteUpstreamSubscriptions).toHaveBeenLastCalledWith([301, 302]);

    // Now filter to single source 'costuan' -> confirmation shows single-site scope & passes { source: 'costuan' }!
    await wrapper.get('[data-test="radar-source-filter-costuan"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="batch-remove-roster-btn"]').trigger('click');
    const singleScopeText = wrapper.get('[data-test="batch-remove-roster-scope"]').text();
    expect(singleScopeText).toContain('仅移除站点「costuan」');
    await wrapper.get('[data-test="confirm-batch-remove-roster-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.batchDeleteUpstreamSubscriptions).toHaveBeenLastCalledWith([302], { source: 'costuan' });
  });

  it('[Goal 2.2 & 2.4 · R78-06 + R78-08] disables unnumbered & unpack-occupied entries in feed/detail, renders non-blank peer unpack badge, blocks cart unnumbered & skips manual auto-match', async () => {
    const srcEcytt = makeSource({ source: 'ecytt' });
    const srcCostuan = makeSource({ source: 'costuan', adapterKind: 'wordpress-b2', mirrorDomains: ['synth-costuan.example'], activeDomain: 'synth-costuan.example' });
    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [srcEcytt, srcCostuan] });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [makeOverviewItem({ subscriptionId: 101, source: 'ecytt', creatorId: 1, creatorName: 'SynthMix' })]
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [
        {
          subscriptionId: 101,
          creatorId: 1,
          creatorName: 'SynthMix',
          source: 'ecytt',
          localWorkCount: 5,
          lastModifiedGmt: '2026-12-19T00:00:00.000Z',
          lastUpdateNote: null,
          reliableHighWaterMark: null,
          isUnbaselined: false,
          totalNetMissing: 4,
          unscheduledNetMissing: 3,
          newNetMissingCount: 4,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 701,
              sourceOrder: 15,
              sourceOrderLabel: 'NO.015',
              cleanTitle: 'Normal Numbered',
              mediaSummary: '20P',
              declaredImages: 20,
              declaredVideos: 0,
              declaredBytes: 5000,
              firstSeenAt: '2026-12-19T00:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false
            },
            {
              entryId: 702,
              sourceOrder: null,
              sourceOrderLabel: null,
              cleanTitle: 'Unnumbered Bonus',
              mediaSummary: '15P',
              declaredImages: 15,
              declaredVideos: 0,
              declaredBytes: 4000,
              firstSeenAt: '2026-12-19T00:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false
            },
            {
              entryId: 703,
              sourceOrder: 16,
              sourceOrderLabel: 'NO.016',
              cleanTitle: 'Locally Unpacked Entry',
              mediaSummary: '18P',
              declaredImages: 18,
              declaredVideos: 0,
              declaredBytes: 4500,
              firstSeenAt: '2026-12-19T00:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              unpackJobId: 88,
              unpackStatus: 'unpacked',
              isUpstreamPlaceholder: false
            },
            {
              entryId: 704,
              sourceOrder: 17,
              sourceOrderLabel: 'NO.017',
              cleanTitle: 'Peer Unpack Occupied',
              mediaSummary: '22P',
              declaredImages: 22,
              declaredVideos: 0,
              declaredBytes: 6000,
              firstSeenAt: '2026-12-19T00:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false,
              hasInFlightPeerStaging: true,
              peerMatches: [
                {
                  source: 'costuan',
                  subscriptionId: 202,
                  entryId: 804,
                  sourceOrderLabel: 'NO.017',
                  cleanTitle: 'Peer Unpack Occupied',
                  stagingStatus: null,
                  stagingBatchId: null,
                  unpackJobId: 89,
                  unpackStatus: 'unpacked'
                }
              ]
            }
          ]
        }
      ],
      totalCreators: 1,
      totalEntries: 4,
      totalNewEntries: 4,
      totalPlaceholderEntries: 0
    });

    const { wrapper } = await mountRadar();
    expect((wrapper.get('[data-test="feed-entry-check-701"]').element as HTMLInputElement).disabled).toBe(false);
    expect((wrapper.get('[data-test="feed-entry-check-702"]').element as HTMLInputElement).disabled).toBe(true);
    expect(wrapper.get('[data-test="entry-unnumbered-badge-702"]').text()).toContain('无编号');
    expect((wrapper.get('[data-test="feed-entry-check-703"]').element as HTMLInputElement).disabled).toBe(true);
    expect(wrapper.get('[data-test="feed-entry-unpack-badge-703"]').text()).toContain('已解包待入库');

    // Peer badge for unpack-only peer MUST NOT render blank "已在  排批"
    const peerBadgeText = wrapper.get('[data-test="feed-entry-peer-badge-704"]').text();
    expect(peerBadgeText).toContain('costuan');
    expect(peerBadgeText).not.toContain('已在  排批');

    // Select all visible MUST select ONLY entry 701 (excludes unnumbered 702, unpack-occupied 703, peer-in-flight 704)
    expect(wrapper.get('[data-test="feed-select-all-visible-btn"]').text()).toContain('（1）');

    // Defense-in-depth in RadarStagingCartBar when an unnumbered item is passed
    const cartWrapper = mount(RadarStagingCartBar, {
      props: {
        cartItems: [
          {
            entryId: 702,
            creatorId: 1,
            creatorName: 'SynthMix',
            source: 'ecytt',
            sourceOrder: null,
            sourceOrderLabel: null,
            cleanTitle: 'Unnumbered Bonus'
          }
        ],
        openStagingBatches: [],
        targetStagingBatchId: '',
        busy: false,
        anyModalOpen: false
      }
    });
    mountedWrappers.push(cartWrapper);
    expect(cartWrapper.find('[data-test="cart-unnumbered-warning"]').exists()).toBe(true);
    expect((cartWrapper.get('[data-test="cart-submit-btn"]').element as HTMLButtonElement).disabled).toBe(true);

    // StagingUnpackQueuePanel skips auto-matching a netMissing candidate that has unpackStatus='unpacked'
    apiMocks.fetchCreatorReconciliation.mockResolvedValue(
      makeRec({
        buckets: {
          netMissing: [
            {
              entryId: 703,
              entryKey: 'ord:16',
              sourceOrder: 16,
              sourceOrderLabel: 'NO.016',
              rawTitle: 'NO.016 Locally Unpacked Entry',
              cleanTitle: 'Locally Unpacked Entry',
              mediaSummary: '18P',
              declaredImages: 18,
              declaredVideos: 0,
              declaredBytes: 4500,
              orderCollision: false,
              firstSeenAt: '2026-12-19T00:00:00.000Z',
              lastSeenAt: '2026-12-19T00:00:00.000Z',
              bucket: 'net_missing',
              subKind: null,
              canOneClickConfirm: false,
              reason: '',
              recommendedLocalWorkId: null,
              legacyCostuanCoMigrationCount: 0,
              candidates: [],
              collectionUrl: null,
              unpackJobId: 88,
              unpackStatus: 'unpacked'
            }
          ],
          likelyOwnedUnaccepted: [],
          confirmedSatisfied: [],
          ignored: []
        }
      })
    );
    const queueWrapper = mount(StagingUnpackQueuePanel, {
      props: {
        settings: {
          unpackInboxRoot: 'R:/inbox',
          processingRoot: 'R:/proc',
          waitingRoot: 'R:/wait',
          galleryRoot: 'R:/gallery',
          fileStableSeconds: 3,
          sevenZipPath: '7z'
        },
        scanResult: {
          unpackInboxRoot: 'R:/inbox',
          exists: true,
          stagingItems: [],
          manualItems: [
            {
              kind: 'manual',
              archivePath: 'R:/inbox/manual/016.7z',
              relativePath: 'manual/016.7z',
              archiveName: '016.7z',
              size: 1024,
              mtimeMs: 1700000000000,
              magicFormat: '7z',
              inferredSource: 'ecytt',
              inferredCreatorDirName: 'SynthMix',
              inferredCreatorId: 1,
              inferredCreatorName: 'SynthMix',
              alreadyProcessed: false,
              existingJobId: null,
              existingJobStatus: null
            }
          ],
          ignoredItems: []
        },
        liveStagingItems: [],
        liveManualItems: [
          {
            kind: 'manual',
            archivePath: 'R:/inbox/manual/016.7z',
            relativePath: 'manual/016.7z',
            archiveName: '016.7z',
            size: 1024,
            mtimeMs: 1700000000000,
            magicFormat: '7z',
            inferredSource: 'ecytt',
            inferredCreatorDirName: 'SynthMix',
            inferredCreatorId: 1,
            inferredCreatorName: 'SynthMix',
            alreadyProcessed: false,
            existingJobId: null,
            existingJobStatus: null,
            liveJob: null,
            liveStatus: null,
            isUnpacking: false,
            isProcessed: false,
            lastErrorCode: null,
            lastErrorDetail: null
          }
        ],
        unprocessedStagingItems: [],
        pendingScanCount: 1,
        unpackedCount: 0,
        jobs: [],
        scanning: false,
        working: false,
        creatorOptions: [{ creatorId: 1, creatorName: 'SynthMix' }],
        loadingCreatorOptions: false,
        manualCacheResetToken: 0,
        registeredSources: ['ecytt', 'costuan']
      }
    });
    mountedWrappers.push(queueWrapper);
    await flushPromises();
    const entrySelect = queueWrapper.get('[data-test="manual-entry-select"]').element as HTMLSelectElement;
    // Must remain unbound (0) because candidate 703 is already occupied by unpackStatus='unpacked'
    expect(entrySelect.value).toBe('0');
    expect(entrySelect.textContent).toContain('已解包待入库');

    // UpstreamStagingView surfaces cancelledStaleCount in retry notice
    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [srcEcytt] });
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [
        {
          id: '2026-12-19-b1',
          cloudRootPath: '我的网盘/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          localUnpackInboxRoot: 'R:/inbox',
          maxCreators: 50,
          status: 'staging',
          creatorCount: 1,
          creators: [
            {
              creatorId: 1,
              creatorName: 'SynthMix',
              source: 'ecytt',
              cloudTargetRelativeDir: '2026-12-19-b1/ecytt__SynthMix',
              totalTasks: 1,
              stagedOrBeyond: 0,
              failedTasks: 1
            }
          ],
          counts: {
            total: 1,
            pending: 0,
            claimed: 0,
            staged: 0,
            downloaded: 0,
            unpacking: 0,
            unpacked: 0,
            ingested: 0,
            failed: 1,
            cancelled: 0,
            retryableFailed: 1
          },
          createdAt: '2026-12-19T00:00:00.000Z',
          updatedAt: '2026-12-19T00:00:00.000Z'
        }
      ]
    });
    apiMocks.retryUpstreamStagingTasks.mockResolvedValue({
      retriedCount: 0,
      cancelledStaleCount: 1,
      cancelledStaleTaskIds: [901]
    });
    const { wrapper: stagingWrapper } = await mountStaging();
    await stagingWrapper.get('[data-test="retry-batch-2026-12-19-b1"]').trigger('click');
    await flushPromises();
    expect(stagingWrapper.get('[data-test="staging-drawer-notice"]').text()).toContain('已自动取消 1 条已失效或已满足的过时任务');
  });

  it('[Goal 1.1 & 2.2 & 2.4] clears stale previous-source pendingFeed when new source feed fails, and renders unnumbered/unpack-occupied/peer-unpack badges in creator detail', async () => {
    const srcEcytt = makeSource({ source: 'ecytt' });
    const srcCostuan = makeSource({ source: 'costuan', adapterKind: 'wordpress-b2', mirrorDomains: ['synth-costuan.example'], activeDomain: 'synth-costuan.example' });
    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [srcEcytt, srcCostuan] });
    apiMocks.fetchUpstreamOverview.mockImplementation(async (src?: string) => ({
      items: [makeOverviewItem({ subscriptionId: src === 'costuan' ? 202 : 101, source: src ?? 'ecytt', creatorId: 1, creatorName: 'SynthDetailMix' })]
    }));
    apiMocks.fetchUpstreamPendingFeed.mockImplementation(async (opts?: { source?: string }) => {
      if (opts?.source === 'costuan') {
        throw new Error('Costuan pending-feed 500');
      }
      return {
        creators: [
          {
            subscriptionId: 101,
            creatorId: 1,
            creatorName: 'SynthDetailMix',
            source: 'ecytt',
            localWorkCount: 5,
            lastModifiedGmt: '2026-12-19T00:00:00.000Z',
            lastUpdateNote: null,
            reliableHighWaterMark: null,
            isUnbaselined: false,
            totalNetMissing: 1,
            unscheduledNetMissing: 1,
            newNetMissingCount: 1,
            historicalNetMissingCount: 0,
            entries: [
              {
                entryId: 801,
                sourceOrder: 21,
                sourceOrderLabel: 'NO.021',
                cleanTitle: 'Old Ecytt Feed Card',
                mediaSummary: '10P',
                declaredImages: 10,
                declaredVideos: 0,
                declaredBytes: 1000,
                firstSeenAt: '2026-12-19T00:00:00.000Z',
                isHistorical: false,
                stagingStatus: null,
                stagingBatchId: null,
                isUpstreamPlaceholder: false
              }
            ]
          }
        ],
        totalCreators: 1,
        totalEntries: 1,
        totalNewEntries: 1,
        totalPlaceholderEntries: 0
      };
    });
    apiMocks.fetchCreatorReconciliation.mockResolvedValue(
      makeRec({
        source: 'costuan',
        subscriptionId: 202,
        creatorId: 1,
        creatorName: 'SynthDetailMix',
        buckets: {
          netMissing: [
            {
              entryId: 901,
              entryKey: 'unnum:bonus',
              sourceOrder: null,
              sourceOrderLabel: null,
              rawTitle: 'Detail Unnumbered Bonus',
              cleanTitle: 'Detail Unnumbered Bonus',
              mediaSummary: '12P',
              declaredImages: 12,
              declaredVideos: 0,
              declaredBytes: 2000,
              orderCollision: false,
              firstSeenAt: '2026-12-19T00:00:00.000Z',
              lastSeenAt: '2026-12-19T00:00:00.000Z',
              bucket: 'net_missing',
              subKind: null,
              canOneClickConfirm: false,
              reason: '',
              recommendedLocalWorkId: null,
              legacyCostuanCoMigrationCount: 0,
              candidates: [],
              collectionUrl: null
            },
            {
              entryId: 902,
              entryKey: 'ord:22',
              sourceOrder: 22,
              sourceOrderLabel: 'NO.022',
              rawTitle: 'NO.022 Needs Review Entry',
              cleanTitle: 'Needs Review Entry',
              mediaSummary: '15P',
              declaredImages: 15,
              declaredVideos: 0,
              declaredBytes: 3000,
              orderCollision: false,
              firstSeenAt: '2026-12-19T00:00:00.000Z',
              lastSeenAt: '2026-12-19T00:00:00.000Z',
              bucket: 'net_missing',
              subKind: null,
              canOneClickConfirm: false,
              reason: '',
              recommendedLocalWorkId: null,
              legacyCostuanCoMigrationCount: 0,
              candidates: [],
              collectionUrl: null,
              unpackJobId: 99,
              unpackStatus: 'publish_needs_review',
              hasInFlightPeerStaging: true,
              peerMatches: [
                {
                  source: 'ecytt',
                  subscriptionId: 101,
                  entryId: 802,
                  sourceOrderLabel: 'NO.022',
                  cleanTitle: 'Needs Review Entry',
                  stagingStatus: null,
                  stagingBatchId: null,
                  unpackJobId: 100,
                  unpackStatus: 'unpacking'
                }
              ]
            }
          ],
          likelyOwnedUnaccepted: [],
          confirmedSatisfied: [],
          ignored: []
        }
      })
    );

    const { wrapper } = await mountRadar();
    expect(wrapper.find('[data-test="feed-entry-row-801"]').exists()).toBe(true);

    // Switch to costuan -> overview succeeds, pending-feed fails -> old ecytt feed MUST be cleared & feed-error-state shown!
    await wrapper.get('[data-test="radar-source-filter-costuan"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="feed-entry-row-801"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="feed-error-state"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="feed-error-state"]').text()).toContain('Costuan pending-feed 500');

    // Switch to creators detail view -> check unnumbered + localized unpack status + non-blank peer badge!
    await wrapper.get('[data-test="radar-view-mode-creators"]').trigger('click');
    await flushPromises();
    expect((wrapper.get('[data-test="staging-check-901"]').element as HTMLInputElement).disabled).toBe(true);
    expect(wrapper.get('[data-test="entry-unnumbered-badge-901"]').text()).toContain('无编号');
    expect((wrapper.get('[data-test="staging-check-902"]').element as HTMLInputElement).disabled).toBe(true);
    expect(wrapper.get('[data-test="entry-unpack-badge-902"]').text()).toContain('待复核等待区发布');
    expect(wrapper.get('[data-test="entry-peer-match-badge-902"]').text()).toContain('ecytt');
    expect(wrapper.get('[data-test="entry-peer-match-badge-902"]').text()).not.toContain('已在  排批');
  });

  it('[Round 2 · P1-1, P2-1, P2-2, P2-3, P2-6] isolates creators view under sourceMismatch, recovers ecytt->costuan(fail)->ecytt, allows same-creator detail refresh retry, prevents initial-load-failure no-domain false empty, keeps NO.000 selectable, and surfaces skippedPostStagingCount', async () => {
    // --- 1. P2-2: Initial mount failure (hasLoadedOnce === false) MUST NOT show "尚未配置上游镜像域名" ---
    apiMocks.fetchUpstreamSources.mockRejectedValueOnce(new Error('Initial API 503'));
    apiMocks.fetchUpstreamOverview.mockRejectedValueOnce(new Error('Initial API 503'));
    apiMocks.fetchUpstreamPendingFeed.mockRejectedValueOnce(new Error('Initial API 503'));
    const { wrapper: initWrapper } = await mountRadar();
    expect(initWrapper.find('[data-test="feed-error-state"]').exists()).toBe(true);
    expect(initWrapper.find('[data-test="feed-empty-no-domain"]').exists()).toBe(false);
    expect(initWrapper.find('[data-test="radar-error-retry-btn"]').exists()).toBe(true);

    // Switching to creators view under initial mount failure MUST show creators-initial-error-state, NEVER empty-no-domain-card
    await initWrapper.get('[data-test="radar-view-mode-creators"]').trigger('click');
    await flushPromises();
    expect(initWrapper.find('[data-test="creators-initial-error-state"]').exists()).toBe(true);
    expect(initWrapper.find('[data-test="empty-no-domain-card"]').exists()).toBe(false);
    expect(apiMocks.fetchCreatorReconciliation).not.toHaveBeenCalled();

    // --- 2. P1-1: sourceMismatch isolates feed->creators switch, preserves error/retry across openConfigModal, and recovers ecytt->costuan(503)->ecytt ---
    const srcEcytt = makeSource({ source: 'ecytt' });
    const srcCostuan = makeSource({
      source: 'costuan',
      adapterKind: 'wordpress-b2',
      displayName: 'Synth Costuan',
      mirrorDomains: ['synth-costuan.example'],
      activeDomain: 'synth-costuan.example'
    });
    const feedEcyttWithZero: UpstreamPendingFeedResult = {
      creators: [
        {
          subscriptionId: 101,
          creatorId: 1,
          creatorName: 'SynthZeroOrder',
          source: 'ecytt',
          localWorkCount: 5,
          lastModifiedGmt: '2026-12-19T00:00:00.000Z',
          lastUpdateNote: null,
          reliableHighWaterMark: null,
          isUnbaselined: false,
          totalNetMissing: 2,
          unscheduledNetMissing: 2,
          newNetMissingCount: 2,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 9100,
              sourceOrder: 0,
              sourceOrderLabel: 'NO.000',
              cleanTitle: 'Prologue Zero Set',
              mediaSummary: '10P',
              declaredImages: 10,
              declaredVideos: 0,
              declaredBytes: 2048,
              firstSeenAt: '2026-12-19T00:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false
            },
            {
              entryId: 9101,
              sourceOrder: null,
              sourceOrderLabel: null,
              cleanTitle: 'Unnumbered Extra',
              mediaSummary: '5P',
              declaredImages: 5,
              declaredVideos: 0,
              declaredBytes: 1024,
              firstSeenAt: '2026-12-19T00:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false
            }
          ]
        }
      ],
      totalCreators: 1,
      totalEntries: 2,
      totalNewEntries: 2,
      totalPlaceholderEntries: 0
    };

    localStorage.removeItem('cosgallery:radar-view-mode');
    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [srcEcytt, srcCostuan] });
    apiMocks.fetchUpstreamOverview.mockImplementation(async (src?: string) => {
      if (src === 'costuan') throw new Error('Costuan 503 Switch Fail');
      return { items: [makeOverviewItem({ subscriptionId: 101, source: 'ecytt', creatorId: 1, creatorName: 'SynthZeroOrder' })] };
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue(feedEcyttWithZero);
    apiMocks.fetchCreatorReconciliation.mockResolvedValue(
      makeRec({ creatorId: 1, creatorName: 'SynthZeroOrder', subscriptionId: 101 })
    );
    apiMocks.createOrAppendUpstreamStagingBatch.mockResolvedValue({
      batch: { id: '2026-12-19-z0', maxCreators: 50 },
      createdCount: 1,
      creatorCount: 1,
      skippedActiveCount: 0
    });

    const { wrapper } = await mountRadar();
    // R78-06 NO.000 check: entry 9100 (sourceOrder === 0) MUST stay enabled & selectable while 9101 (null) is disabled!
    const zeroCheck = wrapper.get('[data-test="feed-entry-check-9100"]').element as HTMLInputElement;
    expect(zeroCheck.disabled).toBe(false);
    expect((wrapper.get('[data-test="feed-entry-check-9101"]').element as HTMLInputElement).disabled).toBe(true);
    await wrapper.get('[data-test="feed-entry-check-9100"]').setValue(true);
    await wrapper.get('[data-test="cart-submit-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenCalledWith(
      expect.objectContaining({ entryIds: [9100], source: 'ecytt' })
    );

    // Filter to ecytt first, then switch to costuan (503) -> sourceMismatch = true
    await wrapper.get('[data-test="radar-source-filter-ecytt"]').trigger('click');
    await flushPromises();
    apiMocks.fetchCreatorReconciliation.mockClear();
    await wrapper.get('[data-test="radar-source-filter-costuan"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="radar-error"]').text()).toContain('Costuan 503 Switch Fail');
    expect(wrapper.find('[data-test="radar-error-retry-btn"]').exists()).toBe(true);

    // P1-1: Switch feed -> creators while sourceMismatch is true:
    // MUST NOT call fetchCreatorReconciliation, MUST NOT clear radar-error / retry button, MUST hide stale sidebar/detail!
    await wrapper.get('[data-test="radar-view-mode-creators"]').trigger('click');
    await flushPromises();
    expect(apiMocks.fetchCreatorReconciliation).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="radar-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="radar-error-retry-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="creators-stale-source-state"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="creators-stale-retry-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="subscribed-creator-list"]').exists()).toBe(false);

    // P1-1: Opening config modal under sourceMismatch MUST NOT wipe radar-error / retry button!
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="toggle-config-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="radar-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="radar-error-retry-btn"]').exists()).toBe(true);

    // Recover by switching back to ecytt (ecytt -> costuan fail -> ecytt)!
    await wrapper.get('[data-test="radar-source-filter-ecytt"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="creators-stale-source-state"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="radar-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="subscribed-creator-list"]').exists()).toBe(true);
    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledTimes(1);

    // --- 3. P2-1: Same-creator detail refresh failure shows inline banner + enabled retry while locking actions ---
    apiMocks.fetchCreatorReconciliation.mockRejectedValueOnce(new Error('Same-creator refresh 502'));
    await wrapper.get('[data-test="creator-row-1"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="detail-refresh-error-banner"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="detail-refresh-error-banner"]').text()).toContain('Same-creator refresh 502');
    expect((wrapper.get('[data-test="sync-current-creator-btn"]').element as HTMLButtonElement).disabled).toBe(true);
    const detailRefreshRetryBtn = wrapper.get('[data-test="detail-refresh-retry-btn"]').element as HTMLButtonElement;
    expect(detailRefreshRetryBtn.disabled).toBe(false);

    apiMocks.fetchCreatorReconciliation.mockResolvedValueOnce(
      makeRec({ creatorId: 1, creatorName: 'SynthZeroOrder', subscriptionId: 101 })
    );
    await wrapper.get('[data-test="detail-refresh-retry-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="detail-refresh-error-banner"]').exists()).toBe(false);
    expect((wrapper.get('[data-test="sync-current-creator-btn"]').element as HTMLButtonElement).disabled).toBe(false);

    // --- 4. P2-3: UpstreamStagingView surfaces skippedPostStagingCount in retry notice ---
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [
        {
          id: '2026-12-19-ps',
          cloudRootPath: '我的网盘/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          localUnpackInboxRoot: 'R:/inbox',
          maxCreators: 50,
          status: 'staging',
          creatorCount: 1,
          creators: [
            {
              creatorId: 1,
              creatorName: 'SynthZeroOrder',
              source: 'ecytt',
              cloudTargetRelativeDir: '2026-12-19-ps/ecytt__SynthZeroOrder',
              totalTasks: 1,
              stagedOrBeyond: 0,
              failedTasks: 1
            }
          ],
          counts: {
            total: 1,
            pending: 0,
            claimed: 0,
            staged: 0,
            downloaded: 0,
            unpacking: 0,
            unpacked: 0,
            ingested: 0,
            failed: 1,
            cancelled: 0,
            retryableFailed: 1
          },
          createdAt: '2026-12-19T00:00:00.000Z',
          updatedAt: '2026-12-19T00:00:00.000Z'
        }
      ]
    });
    apiMocks.retryUpstreamStagingTasks.mockResolvedValue({
      retriedCount: 0,
      skippedPostStagingCount: 2,
      skippedPostStagingTaskIds: [951, 952]
    });
    const { wrapper: stagingWrapper } = await mountStaging();
    await stagingWrapper.get('[data-test="retry-batch-2026-12-19-ps"]').trigger('click');
    await flushPromises();
    expect(stagingWrapper.get('[data-test="staging-drawer-notice"]').text()).toContain(
      '保留 2 条已转存或待人工复核任务'
    );
  });

  it('Post-PR78 RSI-B [P3-R2-2 + §9.1b]: disables embedded sync buttons in RadarSourceConfigModal under sourceMismatch while keeping save recovery usable, and shows non-blocking truncation banner in RadarColdStartModal', async () => {
    const srcEcytt = makeSource({
      source: 'ecytt',
      displayName: 'Ecytt',
      mirrorDomains: ['synth-ecytt.example'],
      activeDomain: 'synth-ecytt.example',
      subscriptionCount: 1
    });
    const srcCostuan = makeSource({
      source: 'costuan',
      displayName: 'Costuan',
      mirrorDomains: ['synth-costuan.example'],
      activeDomain: 'synth-costuan.example',
      subscriptionCount: 1
    });

    let costuanFail = true;
    localStorage.removeItem('cosgallery:radar-view-mode');
    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [srcEcytt, srcCostuan] });
    apiMocks.fetchUpstreamOverview.mockImplementation(async (src?: string) => {
      if (src === 'costuan' && costuanFail) throw new Error('Costuan 503 Unavailable');
      return {
        items: [
          makeOverviewItem({
            subscriptionId: 101,
            source: src === 'costuan' ? 'costuan' : 'ecytt',
            creatorId: 1,
            creatorName: 'SynthP3R22'
          })
        ]
      };
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [],
      totalCreators: 0,
      totalEntries: 0,
      totalNewEntries: 0,
      totalPlaceholderEntries: 0
    });
    apiMocks.updateUpstreamSource.mockImplementation(async () => {
      costuanFail = false;
      return { source: srcCostuan };
    });
    apiMocks.previewUpstreamColdStart.mockResolvedValue({
      source: 'ecytt',
      resolvedDomain: 'synth-ecytt.example',
      pagesFetched: 15,
      totalIndexPosts: 1000,
      exactUniqueCount: 1,
      exactUniqueOwnedCount: 1,
      exactUniqueRosterOnlyCount: 0,
      ambiguousCount: 0,
      unmatchedCount: 0,
      alreadyBoundCount: 0,
      indexTruncated: true,
      categoriesTruncated: true,
      unmatchedCategorySlugs: ['missing-cat'],
      reportedIndexTotalPages: 12,
      reportedCategoryTotalPages: 7,
      items: [
        {
          wpPostId: 901,
          sourceCollectionId: 'post:901',
          title: 'SynthMatch 合集',
          primaryName: 'SynthMatch',
          aliases: [],
          declaredWorkCount: 5,
          categories: [2],
          collectionUrl: 'https://synth-ecytt.example/901.html',
          alreadyBound: false,
          boundCreatorId: null,
          boundCreatorName: null,
          confidence: 'exact_unique',
          defaultSelected: true,
          recommendedCreatorId: 1,
          recommendedLocalWorkCount: 5,
          isRosterOnly: false,
          candidates: [
            {
              creatorId: 1,
              canonicalName: 'SynthP3R22',
              preference: null,
              localWorkCount: 5,
              matchedBy: 'canonical_name',
              isRosterOnly: false
            }
          ]
        }
      ],
      unboundOwnedCreators: []
    });

    const { wrapper } = await mountRadar();

    // 1) Trigger sourceMismatch (ecytt -> costuan 503)
    await wrapper.get('[data-test="radar-source-filter-ecytt"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="radar-source-filter-costuan"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="radar-error"]').exists()).toBe(true);

    // Open RadarSourceConfigModal under sourceMismatch -> BOTH sync buttons MUST be disabled, while save button stays enabled!
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="toggle-config-btn"]').trigger('click');
    await flushPromises();

    const syncBtn = wrapper.get('[data-test="config-sync-source-btn"]').element as HTMLButtonElement;
    const fullSyncBtn = wrapper.get('[data-test="config-full-sync-source-btn"]').element as HTMLButtonElement;
    const saveBtn = wrapper.get('[data-test="save-config-btn"]').element as HTMLButtonElement;
    expect(syncBtn.disabled).toBe(true);
    expect(fullSyncBtn.disabled).toBe(true);
    expect(saveBtn.disabled).toBe(false);

    // Clicking save updates mirrors and recovers via loadAll() -> clears sourceMismatch & re-enables sync buttons!
    await wrapper.get('[data-test="save-config-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.updateUpstreamSource).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-test="radar-error"]').exists()).toBe(false);

    // Re-open config modal after recovery -> sync buttons are enabled again
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="toggle-config-btn"]').trigger('click');
    await flushPromises();
    expect((wrapper.get('[data-test="config-sync-source-btn"]').element as HTMLButtonElement).disabled).toBe(false);
    expect((wrapper.get('[data-test="config-full-sync-source-btn"]').element as HTMLButtonElement).disabled).toBe(false);
    await wrapper.get('[data-test="close-source-config-btn"]').trigger('click');
    await flushPromises();

    // 2) §9.1b: RadarColdStartModal shows non-blocking truncation banner when indexTruncated / categoriesTruncated is true
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-cold-start-btn"]').trigger('click');
    await flushPromises();

    const truncBanner = wrapper.get('[data-test="cold-start-truncation-notice"]');
    expect(truncBanner.attributes('role')).toBe('status');
    expect(truncBanner.text()).toContain('安全上限 10 页');
    expect(truncBanner.text()).toContain('missing-cat');
    expect(truncBanner.text()).toContain('12');
    expect(truncBanner.text()).toContain('7');
    // Non-blocking: commit button stays usable!
    const commitBtn = wrapper.get('[data-test="commit-cold-start-btn"]').element as HTMLButtonElement;
    expect(commitBtn.disabled).toBe(false);

    // Round 2 P2-2: Non-truncated preview (categoriesTruncated=false, indexTruncated=false) with unmatchedCategorySlugs
    // MUST still render cold-start-truncation-notice without blocking commit!
    apiMocks.previewUpstreamColdStart.mockResolvedValueOnce({
      source: 'ecytt',
      resolvedDomain: 'synth-ecytt.example',
      pagesFetched: 2,
      totalIndexPosts: 10,
      exactUniqueCount: 1,
      exactUniqueOwnedCount: 1,
      exactUniqueRosterOnlyCount: 0,
      ambiguousCount: 0,
      unmatchedCount: 0,
      alreadyBoundCount: 0,
      indexTruncated: false,
      categoriesTruncated: false,
      unmatchedCategorySlugs: ['typo-cat'],
      reportedIndexTotalPages: 1,
      reportedCategoryTotalPages: 1,
      items: [
        {
          wpPostId: 902,
          sourceCollectionId: 'post:902',
          title: 'SynthMatch2 合集',
          primaryName: 'SynthMatch2',
          aliases: [],
          declaredWorkCount: 3,
          categories: [2],
          collectionUrl: 'https://synth-ecytt.example/902.html',
          alreadyBound: false,
          boundCreatorId: null,
          boundCreatorName: null,
          confidence: 'exact_unique',
          defaultSelected: true,
          recommendedCreatorId: 1,
          recommendedLocalWorkCount: 5,
          isRosterOnly: false,
          candidates: [
            {
              creatorId: 1,
              canonicalName: 'SynthP3R22',
              preference: null,
              localWorkCount: 5,
              matchedBy: 'canonical_name',
              isRosterOnly: false
            }
          ]
        }
      ],
      unboundOwnedCreators: []
    });
    await wrapper.get('[data-test="cold-start-source-select"]').setValue('ecytt');
    await flushPromises();
    const unmatchedOnlyBanner = wrapper.get('[data-test="cold-start-truncation-notice"]');
    expect(unmatchedOnlyBanner.attributes('role')).toBe('status');
    expect(unmatchedOnlyBanner.text()).toContain('typo-cat');
    expect(unmatchedOnlyBanner.text()).not.toContain('安全上限');
    expect((wrapper.get('[data-test="commit-cold-start-btn"]').element as HTMLButtonElement).disabled).toBe(false);
  });
});
