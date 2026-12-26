import { defineComponent } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import StagingBatchCardList from '../components/upstream/StagingBatchCardList.vue';
import StagingUnpackEnvModal from '../components/upstream/StagingUnpackEnvModal.vue';
import StagingUnpackQueuePanel from '../components/upstream/StagingUnpackQueuePanel.vue';
import { RequestError } from '../api/http';
import type {
  CreatorReconciliationResult,
  UpstreamPendingFeedResult,
  UpstreamRadarOverviewItem,
  UpstreamSourceSummary,
  UpstreamStagingBatchView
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
    mirrorDomains: ['upstream-wp.example'],
    activeDomain: 'upstream-wp.example',
    categorySlugs: ['cosplay-gallery'],
    excludedCategoryIds: [],
    syncIntervalMinutes: 720,
    cursorModifiedGmt: '2026-12-18T00:00:00',
    lastSyncedAt: '2026-12-18T00:00:00.000Z',
    lastSyncStatus: 'ok',
    lastSyncError: null,
    subscriptionCount: 1,
    circuitOpenCount: 0,
    ...overrides
  };
}

function makeOverviewItem(overrides: Partial<UpstreamRadarOverviewItem> = {}): UpstreamRadarOverviewItem {
  return {
    subscriptionId: 1,
    source: 'ecytt',
    creatorId: 11,
    creatorName: 'SynthDualCreator',
    preference: 'liked',
    localWorkCount: 5,
    trackingGroup: 'owned',
    sourceCollectionId: 'post:7001',
    wpPostId: 7001,
    collectionTitle: 'SynthDualCreator 合集',
    declaredWorkCount: 10,
    collectionUrl: 'https://upstream-wp.example/7001.html',
    lastModifiedGmt: '2026-12-18T00:00:00',
    lastUpdateNote: null,
    lastSyncedAt: '2026-12-18T00:00:00.000Z',
    circuitBreakerTripped: false,
    circuitBreakerReason: null,
    counts: {
      totalActiveEntries: 3,
      netMissing: 2,
      likelyOwnedUnaccepted: 0,
      likelyOwnedConfirmable: 0,
      likelyOwnedOtherSourceOnly: 0,
      likelyOwnedAmbiguous: 0,
      confirmedSatisfied: 1,
      ignored: 0,
      totalLegacyCostuanCoMigrations: 0,
      reliableHighWaterMark: null,
      netMissingNewCount: 2,
      netMissingHistoricalCount: 0,
      hwmIgnoredCount: 0
    },
    ...overrides
  };
}

function makeReconciliation(overrides: Partial<CreatorReconciliationResult> = {}): CreatorReconciliationResult {
  return {
    creatorId: 11,
    creatorName: 'SynthDualCreator',
    source: 'ecytt',
    subscriptionId: 1,
    sourceCollectionId: 'post:7001',
    wpPostId: 7001,
    collectionTitle: 'SynthDualCreator 合集',
    declaredWorkCount: 10,
    collectionUrl: 'https://upstream-wp.example/7001.html',
    lastModifiedGmt: '2026-12-18T00:00:00',
    lastUpdateNote: null,
    lastSyncedAt: '2026-12-18T00:00:00.000Z',
    circuitBreakerTripped: false,
    circuitBreakerReason: null,
    counts: {
      totalActiveEntries: 2,
      netMissing: 1,
      likelyOwnedUnaccepted: 0,
      likelyOwnedConfirmable: 0,
      likelyOwnedOtherSourceOnly: 0,
      likelyOwnedAmbiguous: 0,
      confirmedSatisfied: 1,
      ignored: 0,
      totalLegacyCostuanCoMigrations: 0,
      reliableHighWaterMark: null,
      netMissingNewCount: 1,
      netMissingHistoricalCount: 0,
      hwmIgnoredCount: 0
    },
    buckets: {
      netMissing: [
        {
          entryId: 101,
          entryKey: 'ord:12',
          sourceOrder: 12,
          sourceOrderLabel: 'NO.012',
          rawTitle: 'NO.012 碧蓝航线 柴郡',
          cleanTitle: '碧蓝航线 柴郡',
          mediaSummary: '30P 120MB',
          declaredImages: 30,
          declaredVideos: 0,
          declaredBytes: 125829120,
          orderCollision: false,
          firstSeenAt: '2026-12-18T00:00:00.000Z',
          lastSeenAt: '2026-12-18T00:00:00.000Z',
          ignoredAt: null,
          ignoredReason: null,
          bucket: 'net_missing',
          subKind: null,
          canOneClickConfirm: false,
          reason: '未找到本地作品',
          recommendedLocalWorkId: null,
          legacyCostuanCoMigrationCount: 0,
          candidates: [],
          collectionUrl: 'https://upstream-wp.example/7001.html',
          peerMatches: [
            {
              source: 'synth-beta',
              subscriptionId: 2,
              entryId: 201,
              sourceOrderLabel: 'NO.005',
              cleanTitle: '碧蓝航线 柴郡',
              stagingStatus: null,
              stagingBatchId: null
            }
          ],
          hasInFlightPeerStaging: false
        }
      ],
      likelyOwnedUnaccepted: [],
      confirmedSatisfied: [],
      ignored: []
    },
    ...overrides
  };
}

function emptyFeed(): UpstreamPendingFeedResult {
  return {
    creators: [],
    totalCreators: 0,
    totalEntries: 0,
    totalNewEntries: 0,
    totalPlaceholderEntries: 0,
    inFlightExcludedCount: 0
  };
}

describe('Phase 3A: Peer multi-source UI, deduped sidebar, mixed-source cart & Round 2 regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [] });
    apiMocks.fetchUpstreamDeliveries.mockResolvedValue({ deliveries: [] });
    apiMocks.fetchUpstreamUnpackSettings.mockResolvedValue({
      unpackInboxRoot: '/inbox',
      processingRoot: '/processing',
      waitingRoot: '/waiting',
      galleryRoot: '/gallery',
      fileStableSeconds: 3,
      sevenZipPath: '7z'
    });
    apiMocks.fetchUpstreamUnpackPasswords.mockResolvedValue({ items: [] });
    apiMocks.fetchUpstreamUnpackJobs.mockResolvedValue({ jobs: [] });
    apiMocks.validateUpstreamUnpackEnv.mockResolvedValue({
      valid: true,
      sameVolume: true,
      sevenZip: { valid: true, version: '24.09', error: null },
      paths: {
        unpackInboxRoot: { path: '/inbox', exists: true, readable: true, writable: true, freeBytes: 1e10, volume: 'G:', error: null },
        processingRoot: { path: '/processing', exists: true, readable: true, writable: true, freeBytes: 1e10, volume: 'G:', error: null },
        waitingRoot: { path: '/waiting', exists: true, readable: true, writable: true, freeBytes: 1e10, volume: 'G:', error: null }
      },
      passwordCountsBySource: {},
      errors: []
    });
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValue({
      unpackInboxRoot: '/inbox',
      exists: true,
      stagingItems: [],
      manualItems: [],
      ignoredItems: []
    });
    apiMocks.triggerUpstreamSync.mockResolvedValue({
      source: 'synth-beta',
      resolvedDomain: 'synth-beta.example',
      pagesFetched: 1,
      subscriptionsChecked: 1,
      updatedCount: 1,
      unchangedCount: 0,
      circuitOpenCount: 0,
      errorCount: 0,
      cursorModifiedGmt: '2026-12-18T00:00:00'
    });
    apiMocks.ignoreUpstreamEntries.mockResolvedValue({ ignoredCount: 1 });
    apiMocks.confirmLegacyLocalCoverage.mockResolvedValue({
      source: 'ecytt',
      creatorId: 11,
      requestKey: 'k-1',
      confirmedCount: 1,
      attachedPostCount: 0,
      coMigratedSiblingCount: 0,
      coMigratedSourceWorkIds: [],
      skippedAlreadyFulfilled: 0
    });
  });

  afterEach(() => {
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop()?.unmount();
    }
  });

  it('merges dual-source creator into 1 sidebar row, provides peer source sub-tabs, and passes active source on detail actions', async () => {
    localStorage.setItem('cosgallery:radar-view-mode', 'creators');
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        makeSource({ source: 'ecytt', displayName: 'Synth Ecytt', subscriptionCount: 1 }),
        makeSource({
          source: 'synth-beta',
          displayName: 'Synth Beta',
          mirrorDomains: ['synth-beta.example'],
          activeDomain: 'synth-beta.example',
          subscriptionCount: 1
        })
      ]
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        makeOverviewItem({ subscriptionId: 1, source: 'ecytt', creatorId: 11 }),
        makeOverviewItem({
          subscriptionId: 2,
          source: 'synth-beta',
          creatorId: 11,
          sourceCollectionId: 'post:8001',
          wpPostId: 8001,
          collectionUrl: 'https://synth-beta.example/collection/8001.html',
          counts: {
            totalActiveEntries: 4,
            netMissing: 3,
            likelyOwnedUnaccepted: 0,
            likelyOwnedConfirmable: 0,
            likelyOwnedOtherSourceOnly: 0,
            likelyOwnedAmbiguous: 0,
            confirmedSatisfied: 1,
            ignored: 0,
            totalLegacyCostuanCoMigrations: 0,
            reliableHighWaterMark: null,
            netMissingNewCount: 3,
            netMissingHistoricalCount: 0,
            hwmIgnoredCount: 0
          }
        })
      ]
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue(emptyFeed());
    apiMocks.fetchCreatorReconciliation.mockImplementation(async (_creatorId: number, source?: string) => {
      if (source === 'synth-beta') {
        return makeReconciliation({
          source: 'synth-beta',
          subscriptionId: 2,
          sourceCollectionId: 'post:8001',
          wpPostId: 8001,
          collectionUrl: 'https://synth-beta.example/collection/8001.html',
          buckets: {
            netMissing: [
              {
                ...makeReconciliation().buckets.netMissing[0]!,
                entryId: 201,
                sourceOrder: 5,
                sourceOrderLabel: 'NO.005',
                peerMatches: [
                  {
                    source: 'ecytt',
                    subscriptionId: 1,
                    entryId: 101,
                    sourceOrderLabel: 'NO.012',
                    cleanTitle: '碧蓝航线 柴郡',
                    stagingStatus: 'pending',
                    stagingBatchId: '2026-12-18-b1'
                  }
                ],
                hasInFlightPeerStaging: true
              }
            ],
            likelyOwnedUnaccepted: [],
            confirmedSatisfied: [],
            ignored: []
          }
        });
      }
      return makeReconciliation();
    });

    const { wrapper } = await mountRadar();

    expect(wrapper.find('[data-test="radar-source-filter-bar"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-test="creator-row-11"]')).toHaveLength(1);
    expect(wrapper.find('[data-test="creator-row-source-11-ecytt"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="creator-row-source-11-synth-beta"]').exists()).toBe(true);

    expect(wrapper.find('[data-test="detail-source-tabs"]').exists()).toBe(true);
    await wrapper.get('[data-test="detail-source-tab-2"]').trigger('click');
    await flushPromises();

    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenLastCalledWith(11, 'synth-beta');
    expect(wrapper.find('[data-test="entry-peer-match-badge-201"]').exists()).toBe(true);

    await wrapper.get('[data-test="sync-current-creator-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.triggerUpstreamSync).toHaveBeenCalledWith('synth-beta', {
      creatorId: 11,
      subscriptionId: 2,
      force: true
    });

    await wrapper.get('[data-test="ignore-entry-201"]').trigger('click');
    await flushPromises();
    expect(apiMocks.ignoreUpstreamEntries).toHaveBeenCalledWith(11, {
      source: 'synth-beta',
      entryIds: [201]
    });
  });

  it('[P1-1 & P1-3] handles real RequestError 409, 201 partial peer skip retention + override, retry invalidation, and whole-creator target pin', async () => {
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        makeSource({ source: 'ecytt', displayName: 'Synth Ecytt', subscriptionCount: 1 }),
        makeSource({
          source: 'synth-beta',
          displayName: 'Synth Beta',
          mirrorDomains: ['synth-beta.example'],
          activeDomain: 'synth-beta.example',
          subscriptionCount: 1
        })
      ]
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        makeOverviewItem({ subscriptionId: 1, source: 'ecytt', creatorId: 11 }),
        makeOverviewItem({ subscriptionId: 2, source: 'synth-beta', creatorId: 11 })
      ]
    });
    const feedPayload: UpstreamPendingFeedResult = {
      creators: [
        {
          subscriptionId: 1,
          creatorId: 11,
          creatorName: 'SynthDualCreator',
          source: 'ecytt',
          localWorkCount: 5,
          lastModifiedGmt: '2026-12-18T00:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: null,
          isUnbaselined: false,
          totalNetMissing: 1,
          unscheduledNetMissing: 1,
          newNetMissingCount: 1,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 101,
              sourceOrder: 12,
              sourceOrderLabel: 'NO.012',
              cleanTitle: '碧蓝航线 柴郡',
              mediaSummary: '30P 120MB',
              declaredImages: 30,
              declaredVideos: 0,
              declaredBytes: 125829120,
              firstSeenAt: '2026-12-18T00:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false,
              peerMatches: [],
              hasInFlightPeerStaging: false
            }
          ]
        },
        {
          subscriptionId: 2,
          creatorId: 11,
          creatorName: 'SynthDualCreator',
          source: 'synth-beta',
          localWorkCount: 5,
          lastModifiedGmt: '2026-12-18T00:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: null,
          isUnbaselined: false,
          totalNetMissing: 1,
          unscheduledNetMissing: 1,
          newNetMissingCount: 1,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 201,
              sourceOrder: 5,
              sourceOrderLabel: 'NO.005',
              cleanTitle: '碧蓝航线 柴郡',
              mediaSummary: '25P 90MB',
              declaredImages: 25,
              declaredVideos: 0,
              declaredBytes: 94371840,
              firstSeenAt: '2026-12-18T00:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false,
              peerMatches: [
                {
                  source: 'ecytt',
                  subscriptionId: 1,
                  entryId: 101,
                  sourceOrderLabel: 'NO.012',
                  cleanTitle: '碧蓝航线 柴郡',
                  stagingStatus: 'pending',
                  stagingBatchId: '2026-12-18-b1'
                }
              ],
              hasInFlightPeerStaging: true
            }
          ]
        }
      ],
      totalCreators: 1,
      totalEntries: 2,
      totalNewEntries: 2,
      totalPlaceholderEntries: 0,
      inFlightExcludedCount: 0
    };
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue(feedPayload);

    const skippedEntry = {
      entryId: 201,
      creatorId: 11,
      creatorName: 'SynthDualCreator',
      source: 'synth-beta',
      sourceOrder: 5,
      cleanTitle: '碧蓝航线 柴郡',
      peerMatches: [
        {
          source: 'ecytt',
          subscriptionId: 1,
          entryId: 101,
          sourceOrderLabel: 'NO.012',
          stagingStatus: 'pending',
          stagingBatchId: '2026-12-18-b9'
        }
      ]
    };

    // The target must still be appendable in both the receipt and the refreshed selector.
    const batch = {
      id: '2026-12-18-b9', status: 'open', creatorCount: 1, maxCreators: 50, creators: [],
      counts: { pending: 1, claimed: 0, staged: 0 }
    };
    // Call 1: 201 partial peer skip (101 created, 201 skipped!)
    // Call 2: Force retry ONLY skipped entry 201 into the same batchId '2026-12-18-b9'
    // Call 3: REAL RequestError 409 PEER_SOURCE_ALREADY_IN_FLIGHT on whole-creator enqueue
    // Call 4: Force retry whole-creator with pinned subscriptionId & target batchId
    apiMocks.createOrAppendUpstreamStagingBatch
      .mockResolvedValueOnce({
        batch,
        createdCount: 1,
        skippedActiveCount: 0,
        skippedPeerInFlightCount: 1,
        skippedPeerInFlightEntries: [skippedEntry],
        creatorCount: 1
      })
      .mockResolvedValueOnce({
        batch,
        createdCount: 1,
        skippedActiveCount: 0,
        skippedPeerInFlightCount: 0,
        skippedPeerInFlightEntries: [],
        creatorCount: 1
      })
      .mockRejectedValueOnce(
        new RequestError('所选条目已有同套在其他来源转存中。', 409, {
          code: 'PEER_SOURCE_ALREADY_IN_FLIGHT',
          message: '所选条目已有同套在其他来源转存中。',
          skippedPeerInFlightCount: 1,
          skippedPeerInFlightEntries: [skippedEntry]
        })
      )
      .mockResolvedValueOnce({
        batch,
        createdCount: 1,
        skippedActiveCount: 0,
        skippedPeerInFlightCount: 0,
        skippedPeerInFlightEntries: [],
        creatorCount: 1
      });

    apiMocks.fetchCreatorReconciliation.mockImplementation(async (_cid: number, source?: string) =>
      source === 'synth-beta'
        ? makeReconciliation({ source: 'synth-beta', subscriptionId: 2 })
        : makeReconciliation({ source: 'ecytt', subscriptionId: 1 })
    );

    const { wrapper } = await mountRadar();
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [batch] });

    // Multi-source cards for same creator get unique data-test attributes (P3-6)
    expect(wrapper.find('[data-test="feed-creator-card-11-1"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="feed-creator-card-11-2"]').exists()).toBe(true);

    // Filter toggle works
    await wrapper.get('[data-test="feed-filter-hide-peer-inflight"]').setValue(true);
    expect(wrapper.find('[data-test="feed-entry-row-201"]').exists()).toBe(false);
    await wrapper.get('[data-test="feed-filter-hide-peer-inflight"]').setValue(false);
    expect(wrapper.find('[data-test="feed-entry-peer-badge-201"]').exists()).toBe(true);

    // Select both 101 & 201 and submit -> hits 201 partial skip!
    expect(wrapper.get('[data-test="pending-feed-toolbar"]').text()).toContain('条来源记录');
    await wrapper.get('[data-test="feed-entry-check-101"]').setValue(true);
    expect(wrapper.find('[data-test="cart-peer-policy"]').exists()).toBe(false);
    await wrapper.get('[data-test="feed-entry-check-201"]').setValue(true);
    await flushPromises();
    expect(wrapper.find('[data-test="cart-source-breakdown"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="cart-peer-policy"]').text()).toContain('提交顺序');
    expect(wrapper.get('[data-test="cart-summary-text"]').text()).toContain('2 条来源记录');

    await wrapper.get('[data-test="cart-submit-btn"]').trigger('click');
    await flushPromises();

    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenNthCalledWith(1, {
      entryIds: [101, 201]
    });
    // [P1-1]: 201 partial skip displays peer-skip-notice & force-peer-duplicate-btn AND keeps entry 201 checked!
    expect(wrapper.find('[data-test="peer-skip-notice"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="peer-skip-notice"]').text()).toContain('跨站防重');
    expect(wrapper.find('[data-test="cart-peer-policy"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="force-peer-duplicate-btn"]').exists()).toBe(true);
    expect((wrapper.get('[data-test="feed-entry-check-201"]').element as HTMLInputElement).checked).toBe(true);
    expect((wrapper.get('[data-test="feed-entry-check-101"]').element as HTMLInputElement).checked).toBe(false);

    // Clicking force-peer-duplicate-btn retries ONLY skipped entry 201 into the same batchId!
    await wrapper.get('[data-test="force-peer-duplicate-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenNthCalledWith(2, {
      batchId: '2026-12-18-b9',
      entryIds: [201],
      source: 'synth-beta',
      allowPeerDuplicate: true
    });

    // [P1-3]: Navigate directly to synth-beta sub-tab via multi-source inspect button (P2-9)
    await wrapper.get('[data-test="feed-inspect-creator-11-2"]').trigger('click');
    await flushPromises();
    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenLastCalledWith(11, 'synth-beta');

    // Trigger whole-creator staging -> REAL RequestError 409 renders peer-skip-error-details & override button
    expect((wrapper.get('[data-test="target-staging-batch-select"]').element as HTMLSelectElement).value).toBe(batch.id);
    await wrapper.get('[data-test="enqueue-creator-staging-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenNthCalledWith(3, {
      batchId: '2026-12-18-b9', source: 'synth-beta', subscriptionIds: [2]
    });
    expect(wrapper.find('[data-test="peer-skip-error-details"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="force-peer-duplicate-btn"]').exists()).toBe(true);

    // Clicking override pins the exact original target (subscriptionId: 2, source: 'synth-beta') AND batchId!
    await wrapper.get('[data-test="force-peer-duplicate-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenNthCalledWith(4, {
      batchId: '2026-12-18-b9',
      source: 'synth-beta',
      subscriptionIds: [2],
      allowPeerDuplicate: true
    });

    // [P1-3]: Switching source filter invalidates any stale pending retry banner
    apiMocks.createOrAppendUpstreamStagingBatch.mockRejectedValueOnce(
      new RequestError('所选条目已有同套在其他来源转存中。', 409, {
        code: 'PEER_SOURCE_ALREADY_IN_FLIGHT',
        skippedPeerInFlightCount: 1,
        skippedPeerInFlightEntries: [skippedEntry]
      })
    );
    await wrapper.get('[data-test="enqueue-creator-staging-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="force-peer-duplicate-btn"]').exists()).toBe(true);
    await wrapper.get('[data-test="radar-source-filter-ecytt"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="force-peer-duplicate-btn"]').exists()).toBe(false);
  });

  it('[P1-4] preserves partial sync errors after loadAll() and shows persistent alert for lastSyncStatus=error', async () => {
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        makeSource({ source: 'ecytt', displayName: 'Synth Ecytt', subscriptionCount: 1 }),
        makeSource({
          source: 'synth-beta',
          displayName: 'Synth Beta',
          mirrorDomains: ['synth-beta.example'],
          activeDomain: 'synth-beta.example',
          subscriptionCount: 1,
          lastSyncStatus: 'error',
          lastSyncError: '镜像域名解析超时'
        })
      ]
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        makeOverviewItem({ subscriptionId: 1, source: 'ecytt', creatorId: 11 }),
        makeOverviewItem({ subscriptionId: 2, source: 'synth-beta', creatorId: 11 })
      ]
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue(emptyFeed());
    apiMocks.triggerUpstreamSync
      .mockResolvedValueOnce({
        source: 'ecytt',
        resolvedDomain: 'upstream-wp.example',
        pagesFetched: 1,
        subscriptionsChecked: 1,
        updatedCount: 1,
        unchangedCount: 0,
        circuitOpenCount: 0,
        errorCount: 0,
        cursorModifiedGmt: '2026-12-18T00:00:00'
      })
      .mockRejectedValueOnce(new Error('synth-beta 502 Bad Gateway'));

    const { wrapper } = await mountRadar();

    // Persistent alert visible for lastSyncStatus === 'error'
    expect(wrapper.find('[data-test="radar-partial-sync-alert"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="radar-partial-sync-alert"]').text()).toContain('镜像域名解析超时');

    // Trigger multi-source sync -> ecytt succeeds, synth-beta fails -> radar-error MUST remain visible after loadAll()!
    await wrapper.get('[data-test="sync-now-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="radar-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="radar-error"]').text()).toContain('synth-beta 502 Bad Gateway');
    expect(wrapper.find('[data-test="radar-notice"]').text()).toContain('成功 1/2 个站点');
  });

  it('[P1-5] discards stale out-of-order source filter responses and preserves synth-beta cart items', async () => {
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        makeSource({ source: 'ecytt', displayName: 'Synth Ecytt', subscriptionCount: 1 }),
        makeSource({
          source: 'synth-beta',
          displayName: 'Synth Beta',
          mirrorDomains: ['synth-beta.example'],
          activeDomain: 'synth-beta.example',
          subscriptionCount: 1
        })
      ]
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        makeOverviewItem({ subscriptionId: 1, source: 'ecytt', creatorId: 11 }),
        makeOverviewItem({ subscriptionId: 2, source: 'synth-beta', creatorId: 11 })
      ]
    });

    const betaFeed: UpstreamPendingFeedResult = {
      creators: [
        {
          subscriptionId: 2,
          creatorId: 11,
          creatorName: 'SynthDualCreator',
          source: 'synth-beta',
          localWorkCount: 5,
          lastModifiedGmt: '2026-12-18T00:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: null,
          isUnbaselined: false,
          totalNetMissing: 1,
          unscheduledNetMissing: 1,
          newNetMissingCount: 1,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 201,
              sourceOrder: 5,
              sourceOrderLabel: 'NO.005',
              cleanTitle: 'Beta Fresh Entry',
              mediaSummary: '20P 50MB',
              declaredImages: 20,
              declaredVideos: 0,
              declaredBytes: 52428800,
              firstSeenAt: '2026-12-18T00:00:00.000Z',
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
      totalPlaceholderEntries: 0,
      inFlightExcludedCount: 0
    };

    const slowEcyttFeed = createDeferred<UpstreamPendingFeedResult>();
    const fastBetaFeed = createDeferred<UpstreamPendingFeedResult>();
    let callCount = 0;
    apiMocks.fetchUpstreamPendingFeed.mockImplementation((opts?: { source?: string }) => {
      callCount += 1;
      if (callCount === 1) return Promise.resolve(betaFeed);
      if (opts?.source === 'ecytt') return slowEcyttFeed.promise;
      if (opts?.source === 'synth-beta') return fastBetaFeed.promise;
      return Promise.resolve(betaFeed);
    });

    const { wrapper } = await mountRadar();

    // Check synth-beta entry 201 into cart
    await wrapper.get('[data-test="feed-entry-check-201"]').setValue(true);
    await flushPromises();
    expect(wrapper.find('[data-test="radar-cart-pill"]').text()).toContain('1');

    // Click ecytt filter (slow), then immediately click synth-beta filter (fast)
    await wrapper.get('[data-test="radar-source-filter-ecytt"]').trigger('click');
    await wrapper.get('[data-test="radar-source-filter-synth-beta"]').trigger('click');

    // Resolve synth-beta first, then resolve stale ecytt late!
    fastBetaFeed.resolve(betaFeed);
    await flushPromises();
    slowEcyttFeed.resolve(emptyFeed());
    await flushPromises();

    // Active feed MUST still be synth-beta AND entry 201 MUST remain checked in cart!
    expect(wrapper.find('[data-test="feed-entry-row-201"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="radar-cart-pill"]').text()).toContain('1');
  });

  it('[P1-6] isolates same-source multi-collection subscriptions in sidebar, sub-tabs, cart pruning, and whole-creator enqueue', async () => {
    localStorage.setItem('cosgallery:radar-view-mode', 'creators');
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [makeSource({ source: 'ecytt', displayName: 'Synth Ecytt', subscriptionCount: 2 })]
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        makeOverviewItem({
          subscriptionId: 1,
          source: 'ecytt',
          creatorId: 11,
          sourceCollectionId: 'post:7001',
          collectionTitle: 'SynthDualCreator 2025合集'
        }),
        makeOverviewItem({
          subscriptionId: 2,
          source: 'ecytt',
          creatorId: 11,
          sourceCollectionId: 'post:7002',
          wpPostId: 7002,
          collectionTitle: 'SynthDualCreator 2026合集'
        })
      ]
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [
        {
          subscriptionId: 1,
          creatorId: 11,
          creatorName: 'SynthDualCreator',
          source: 'ecytt',
          localWorkCount: 5,
          lastModifiedGmt: '2026-12-18T00:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: null,
          isUnbaselined: false,
          totalNetMissing: 1,
          unscheduledNetMissing: 1,
          newNetMissingCount: 1,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 101,
              sourceOrder: 12,
              sourceOrderLabel: 'NO.012',
              cleanTitle: '碧蓝航线 柴郡',
              mediaSummary: '30P 120MB',
              declaredImages: 30,
              declaredVideos: 0,
              declaredBytes: 125829120,
              firstSeenAt: '2026-12-18T00:00:00.000Z',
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
      totalPlaceholderEntries: 0,
      inFlightExcludedCount: 0
    });
    apiMocks.fetchCreatorReconciliation.mockImplementation(
      async (_cid: number, _source?: string, subscriptionId?: number) => {
        if (subscriptionId === 2) {
          return makeReconciliation({
            subscriptionId: 2,
            sourceCollectionId: 'post:7002',
            wpPostId: 7002,
            collectionTitle: 'SynthDualCreator 2026合集',
            buckets: {
              netMissing: [
                {
                  ...makeReconciliation().buckets.netMissing[0]!,
                  entryId: 102,
                  sourceOrder: 20,
                  sourceOrderLabel: 'NO.020',
                  cleanTitle: 'Sub2 Exclusive'
                }
              ],
              likelyOwnedUnaccepted: [],
              confirmedSatisfied: [],
              ignored: []
            }
          });
        }
        return makeReconciliation({
          subscriptionId: 1,
          sourceCollectionId: 'post:7001',
          collectionTitle: 'SynthDualCreator 2025合集'
        });
      }
    );
    apiMocks.createOrAppendUpstreamStagingBatch.mockResolvedValue({
      batch: { id: '2026-12-18-b1' },
      createdCount: 1,
      skippedActiveCount: 0,
      skippedPeerInFlightCount: 0,
      skippedPeerInFlightEntries: [],
      creatorCount: 1
    });

    const { wrapper } = await mountRadar();

    // Distinct sidebar chips & sub-tabs display sourceCollectionId!
    expect(wrapper.find('[data-test="creator-row-source-11-ecytt-1"]').text()).toContain('post:7001');
    expect(wrapper.find('[data-test="creator-row-source-11-ecytt-2"]').text()).toContain('post:7002');
    expect(wrapper.find('[data-test="detail-source-tab-1"]').text()).toContain('post:7001');
    expect(wrapper.find('[data-test="detail-source-tab-2"]').text()).toContain('post:7002');

    // Check entry 101 from Sub #1, then switch to Sub #2
    await wrapper.get('[data-test="staging-check-101"]').setValue(true);
    await flushPromises();
    expect(wrapper.find('[data-test="radar-cart-pill"]').text()).toContain('1');

    await wrapper.get('[data-test="detail-source-tab-2"]').trigger('click');
    await flushPromises();
    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenLastCalledWith(11, 'ecytt', 2);

    // Switching to Sub #2 MUST NOT prune Sub #1's cart item 101 AND cart bar stays visible!
    expect(wrapper.find('[data-test="radar-cart-pill"]').text()).toContain('1');
    expect(wrapper.find('[data-test="radar-cart-bar"]').exists()).toBe(true);

    // Enqueueing whole Sub #2 MUST NOT delete Sub #1's cart item 101!
    await wrapper.get('[data-test="enqueue-creator-staging-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenCalledWith({
      source: 'ecytt',
      subscriptionIds: [2]
    });
    expect(wrapper.find('[data-test="radar-cart-pill"]').text()).toContain('1');
  });

  it('distinguishes the site check from current subscriptions, including multiple subscriptions per creator', async () => {
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        makeSource({ subscriptionCount: 2, lastSyncStatus: 'circuit_open', circuitOpenCount: 0 }),
        makeSource({ source: 'synth-beta', subscriptionCount: 3, lastSyncStatus: 'ok', circuitOpenCount: 1 })
      ]
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [makeOverviewItem({ subscriptionId: 1, creatorId: 11 }), makeOverviewItem({ subscriptionId: 2, creatorId: 11 })]
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue(emptyFeed());
    const { wrapper } = await mountRadar();
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="toggle-config-btn"]').trigger('click');
    await flushPromises();

    const tab = wrapper.get('[data-test="config-source-tab-ecytt"]');
    expect(tab.text()).toContain('订阅 2 条');
    expect(tab.text()).toMatch(/上次站点巡检.*解析熔断/);
    expect(tab.text()).toContain('当前熔断 0 条');
    const current = wrapper.get('[data-test="config-active-source-status"]');
    expect(current.text()).toContain('订阅 2 条');
    expect(current.text()).toContain('当前熔断 0 条');
    const other = wrapper.get('[data-test="config-source-tab-synth-beta"]');
    expect(other.text()).toContain('当前熔断 1 条');
    await other.trigger('click');
    expect(current.text()).toContain('订阅 3 条');
    expect(current.text()).toContain('当前熔断 1 条');
    expect(apiMocks.triggerUpstreamSync).not.toHaveBeenCalled();
  });

  it('[P2-7 & P2-9] preserves unsaved RadarSourceConfigModal edits across source sync, saves per-source config, and discards stale modal previews', async () => {
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        makeSource({ source: 'ecytt', displayName: 'Synth Ecytt', subscriptionCount: 1 }),
        makeSource({
          source: 'synth-beta',
          displayName: 'Synth Beta',
          mirrorDomains: ['synth-beta.example'],
          activeDomain: 'synth-beta.example',
          subscriptionCount: 1
        })
      ]
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [makeOverviewItem({ subscriptionId: 1, source: 'ecytt', creatorId: 11 })]
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue(emptyFeed());
    apiMocks.updateUpstreamSource.mockResolvedValue(
      makeSource({
        source: 'synth-beta',
        displayName: 'Synth Beta',
        mirrorDomains: ['edited-beta.example'],
        activeDomain: 'edited-beta.example'
      })
    );

    const { wrapper } = await mountRadar();

    // Open source config modal, switch to synth-beta, type unsaved mirror, trigger single-source sync!
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="toggle-config-btn"]').trigger('click');
    await flushPromises();

    await wrapper.get('[data-test="config-source-tab-synth-beta"]').trigger('click');
    await wrapper.get('[data-test="config-mirrors-input"]').setValue('edited-beta.example');
    await wrapper.get('[data-test="config-sync-source-btn"]').trigger('click');
    await flushPromises();

    // Unsaved textarea value MUST survive the background sources refresh!
    expect((wrapper.get('[data-test="config-mirrors-input"]').element as HTMLTextAreaElement).value).toBe(
      'edited-beta.example'
    );
    expect(apiMocks.triggerUpstreamSync).toHaveBeenCalledWith('synth-beta', { force: false });

    // Save config -> sends edited mirror to synth-beta!
    await wrapper.get('[data-test="save-config-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.updateUpstreamSource).toHaveBeenCalledWith(
      'synth-beta',
      expect.objectContaining({
        mirrorDomains: ['edited-beta.example']
      })
    );

    // Cold-start modal: out-of-order source switch discards slow ecytt response & resets search input
    const slowColdEcytt = createDeferred<Record<string, unknown>>();
    const fastColdBeta = createDeferred<Record<string, unknown>>();
    apiMocks.previewUpstreamColdStart.mockImplementation((source: string) =>
      source === 'ecytt' ? slowColdEcytt.promise : fastColdBeta.promise
    );
    apiMocks.commitUpstreamBindings.mockResolvedValue({ boundCount: 1, subscriptionIds: [2] });

    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-cold-start-btn"]').trigger('click');
    await wrapper.get('[data-test="cold-start-source-select"]').setValue('synth-beta');

    fastColdBeta.resolve({
      source: 'synth-beta',
      resolvedDomain: 'synth-beta.example',
      pagesFetched: 1,
      totalIndexPosts: 1,
      exactUniqueCount: 1,
      exactUniqueOwnedCount: 1,
      exactUniqueRosterOnlyCount: 0,
      ambiguousCount: 0,
      unmatchedCount: 0,
      alreadyBoundCount: 0,
      totalOwnedCreators: 2,
      boundOwnedCreatorsCount: 0,
      unboundOwnedCreatorsCount: 2,
      unboundOwnedWithSuggestionsCount: 1,
      items: [
        {
          wpPostId: 8801,
          sourceCollectionId: 'post:8801',
          title: 'SynthDualCreator 合集',
          primaryName: 'SynthDualCreator',
          aliases: [],
          declaredWorkCount: 5,
          modifiedGmt: '2026-12-18T00:00:00',
          categories: [42],
          alreadyBound: false,
          boundCreatorId: null,
          boundCreatorName: null,
          confidence: 'exact_unique',
          recommendedCreatorId: 11,
          recommendedLocalWorkCount: 5,
          isRosterOnly: false,
          defaultSelected: true,
          collectionUrl: 'https://synth-beta.example/8801.html',
          otherBoundSources: ['ecytt'],
          candidates: [{ creatorId: 11, canonicalName: 'SynthDualCreator', matchedBy: 'canonical_name', localWorkCount: 5 }]
        }
      ],
      unboundOwnedCreators: [
        {
          creatorId: 11,
          canonicalName: 'SynthDualCreator',
          aliases: [],
          localWorkCount: 5,
          preference: 'liked',
          otherBoundSources: ['ecytt'],
          suggestions: []
        },
        {
          creatorId: 12,
          canonicalName: 'NoUpstreamCreator',
          aliases: [],
          localWorkCount: 3,
          preference: 'kept',
          otherBoundSources: [],
          suggestions: []
        }
      ]
    });
    await flushPromises();

    // Late stale ecytt response resolves AFTER synth-beta -> MUST be discarded!
    slowColdEcytt.resolve({
      source: 'ecytt',
      resolvedDomain: 'upstream-wp.example',
      pagesFetched: 1,
      totalIndexPosts: 0,
      exactUniqueCount: 0,
      ambiguousCount: 0,
      unmatchedCount: 0,
      alreadyBoundCount: 0,
      items: [],
      unboundOwnedCreators: []
    });
    await flushPromises();

    expect(wrapper.find('[data-test="cold-start-other-sources-8801"]').text()).toContain('ecytt');
    await wrapper.get('[data-test="cold-start-tab-reverse"]').trigger('click');
    await wrapper.get('[data-test="reverse-filter-all"]').trigger('click');
    expect(wrapper.find('[data-test="reverse-other-sources-11"]').text()).toContain('ecytt');
    await wrapper.get('[data-test="reverse-filter-no-upstream"]').setValue(true);
    expect(wrapper.find('[data-test="reverse-creator-row-11"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="reverse-creator-row-12"]').exists()).toBe(true);

    await wrapper.get('[data-test="cold-start-tab-upstream"]').trigger('click');
    await wrapper.get('[data-test="commit-cold-start-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.commitUpstreamBindings).toHaveBeenCalledWith('synth-beta', expect.any(Array));

    // Backlog modal: stale out-of-order source switch discards old ecytt preview
    const slowBacklogEcytt = createDeferred<Record<string, unknown>>();
    const fastBacklogBeta = createDeferred<Record<string, unknown>>();
    apiMocks.fetchUpstreamBacklogPreview.mockImplementation((source: string) =>
      source === 'ecytt' ? slowBacklogEcytt.promise : fastBacklogBeta.promise
    );

    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-global-backlog-btn"]').trigger('click');
    await wrapper.get('[data-test="backlog-source-select"]').setValue('synth-beta');

    fastBacklogBeta.resolve({
      source: 'synth-beta',
      hwmCleanup: { totalHistoricalEntries: 2, totalPreservedNewEntries: 1, creatorsCount: 1, hwmAlreadyIgnoredCount: 0, creators: [] },
      tier0Confirm: { totalConfirmableEntries: 0, totalCoMigrationCount: 0, creatorsCount: 0, creators: [] },
      highConfidenceManual: { totalEntries: 0, totalCoMigrationCount: 0, creatorsCount: 0, creators: [] }
    });
    await flushPromises();
    slowBacklogEcytt.resolve({
      source: 'ecytt',
      hwmCleanup: { totalHistoricalEntries: 99, totalPreservedNewEntries: 0, creatorsCount: 1, hwmAlreadyIgnoredCount: 0, creators: [] },
      tier0Confirm: { totalConfirmableEntries: 0, totalCoMigrationCount: 0, creatorsCount: 0, creators: [] },
      highConfidenceManual: { totalEntries: 0, totalCoMigrationCount: 0, creatorsCount: 0, creators: [] }
    });
    await flushPromises();

    expect(wrapper.find('[data-test="backlog-source-scope-hint"]').text()).toContain('synth-beta');
    expect(wrapper.text()).not.toContain('99');
  });

  it('[P2-8] aggregates multi-source sidebar sorting, retains sibling chips under missing filter, and reports exact roster subscription count', async () => {
    localStorage.setItem('cosgallery:radar-view-mode', 'creators');
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        makeSource({ source: 'ecytt', displayName: 'Synth Ecytt', subscriptionCount: 3 }),
        makeSource({
          source: 'synth-beta',
          displayName: 'Synth Beta',
          mirrorDomains: ['synth-beta.example'],
          activeDomain: 'synth-beta.example',
          subscriptionCount: 3
        })
      ]
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        // Creator 101: ecytt 3 + synth-beta 3 = 6 total (MUST sort BEFORE Creator 102's 4!)
        makeOverviewItem({
          subscriptionId: 11,
          source: 'ecytt',
          creatorId: 101,
          creatorName: 'DualSumSix',
          counts: { ...makeOverviewItem().counts, netMissing: 3 }
        }),
        makeOverviewItem({
          subscriptionId: 12,
          source: 'synth-beta',
          creatorId: 101,
          creatorName: 'DualSumSix',
          counts: { ...makeOverviewItem().counts, netMissing: 3 }
        }),
        // Creator 102: single-source ecytt 4
        makeOverviewItem({
          subscriptionId: 13,
          source: 'ecytt',
          creatorId: 102,
          creatorName: 'SingleFour',
          counts: { ...makeOverviewItem().counts, netMissing: 4 }
        }),
        // Creator 103: ecytt 2 + synth-beta 0 -> under 'missing' filter BOTH sibling chips stay visible!
        makeOverviewItem({
          subscriptionId: 14,
          source: 'ecytt',
          creatorId: 103,
          creatorName: 'SiblingZeroBeta',
          counts: { ...makeOverviewItem().counts, netMissing: 2 }
        }),
        makeOverviewItem({
          subscriptionId: 15,
          source: 'synth-beta',
          creatorId: 103,
          creatorName: 'SiblingZeroBeta',
          counts: { ...makeOverviewItem().counts, netMissing: 0 }
        }),
        // Roster-only Creator 201 with 2 subscriptions
        makeOverviewItem({
          subscriptionId: 21,
          source: 'ecytt',
          creatorId: 201,
          creatorName: 'RosterDual',
          trackingGroup: 'roster_only',
          localWorkCount: 0,
          counts: { ...makeOverviewItem().counts, netMissing: 1 }
        }),
        makeOverviewItem({
          subscriptionId: 22,
          source: 'synth-beta',
          creatorId: 201,
          creatorName: 'RosterDual',
          trackingGroup: 'roster_only',
          localWorkCount: 0,
          counts: { ...makeOverviewItem().counts, netMissing: 1 }
        })
      ]
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue(emptyFeed());
    apiMocks.fetchCreatorReconciliation.mockResolvedValue(makeReconciliation({ creatorId: 101 }));

    const { wrapper } = await mountRadar();

    // Sort by net_missing_desc -> DualSumSix (6) comes BEFORE SingleFour (4)!
    await wrapper.get('[data-test="creator-sort-select"]').setValue('net_missing_desc');
    await flushPromises();
    const orderedIds = wrapper
      .findAll('[data-test^="creator-row-"]')
      .map((el) => el.attributes('data-test'))
      .filter((attr) => /^creator-row-\d+$/.test(attr ?? ''));
    expect(orderedIds.slice(0, 2)).toEqual(['creator-row-101', 'creator-row-102']);

    // Enable missing filter -> SiblingZeroBeta keeps BOTH ecytt AND synth-beta chips!
    await wrapper.get('[data-test="creator-filter-missing"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="creator-row-source-103-ecytt"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="creator-row-source-103-synth-beta"]').exists()).toBe(true);

    // Roster tab batch-remove shows accurate creator count (1) AND subscription count (2)
    await wrapper.get('[data-test="group-tab-roster"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="batch-remove-roster-btn"]').trigger('click');
    expect(wrapper.find('[data-test="roster-cleanup-banner"]').text()).toContain('1 位');
    expect(wrapper.find('[data-test="roster-cleanup-banner"]').text()).toContain('共 2 个 0 套订阅');
  });

  it('soft-disables automated staging controls for supportsAutomatedStaging=false sources while keeping configured manual ecytt visible', async () => {
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        makeSource({
          source: 'ecytt',
          displayName: 'Synth Ecytt',
          enabled: false,
          mirrorDomains: ['upstream-wp.example'],
          activeDomain: 'upstream-wp.example',
          subscriptionCount: 1,
          supportsAutomatedStaging: true
        }),
        makeSource({
          source: 'synth-manual',
          displayName: 'Synth Manual',
          enabled: false,
          mirrorDomains: [],
          activeDomain: null,
          subscriptionCount: 0,
          supportsAutomatedStaging: false
        })
      ]
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [makeOverviewItem({ subscriptionId: 1, source: 'ecytt', creatorId: 11 })]
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue(emptyFeed());

    const { wrapper: quietWrapper } = await mountRadar();
    expect(quietWrapper.find('[data-test="active-domain-pill"]').text()).toContain('upstream-wp.example');
    expect(quietWrapper.find('[data-test="radar-source-filter-bar"]').exists()).toBe(false);

    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        makeSource({ source: 'ecytt', supportsAutomatedStaging: true, subscriptionCount: 1 }),
        makeSource({
          source: 'synth-manual',
          displayName: 'Synth Manual',
          mirrorDomains: ['synth-manual.example'],
          activeDomain: 'synth-manual.example',
          subscriptionCount: 1,
          supportsAutomatedStaging: false
        })
      ]
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        makeOverviewItem({
          subscriptionId: 3,
          source: 'synth-manual',
          creatorId: 22,
          creatorName: 'ManualOnlyCreator'
        })
      ]
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [
        {
          subscriptionId: 3,
          creatorId: 22,
          creatorName: 'ManualOnlyCreator',
          source: 'synth-manual',
          localWorkCount: 2,
          lastModifiedGmt: '2026-12-18T00:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: null,
          isUnbaselined: false,
          totalNetMissing: 1,
          unscheduledNetMissing: 1,
          newNetMissingCount: 1,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 301,
              sourceOrder: 1,
              sourceOrderLabel: 'NO.001',
              cleanTitle: '手动解包专属',
              mediaSummary: '20P 50MB',
              declaredImages: 20,
              declaredVideos: 0,
              declaredBytes: 52428800,
              firstSeenAt: '2026-12-18T00:00:00.000Z',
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
      totalPlaceholderEntries: 0,
      inFlightExcludedCount: 0
    });
    apiMocks.fetchCreatorReconciliation.mockResolvedValue(
      makeReconciliation({
        creatorId: 22,
        creatorName: 'ManualOnlyCreator',
        source: 'synth-manual',
        subscriptionId: 3,
        buckets: {
          netMissing: [
            {
              ...makeReconciliation().buckets.netMissing[0]!,
              entryId: 301,
              peerMatches: [],
              hasInFlightPeerStaging: false
            }
          ],
          likelyOwnedUnaccepted: [],
          confirmedSatisfied: [],
          ignored: []
        }
      })
    );

    const { wrapper } = await mountRadar();
    expect(wrapper.find('[data-test="feed-card-staging-unsupported-3"]').exists()).toBe(true);
    expect((wrapper.get('[data-test="feed-entry-check-301"]').element as HTMLInputElement).disabled).toBe(true);

    await wrapper.get('[data-test="radar-view-mode-creators"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="detail-staging-unsupported-banner"]').exists()).toBe(true);
    expect((wrapper.get('[data-test="enqueue-creator-staging-btn"]').element as HTMLButtonElement).disabled).toBe(true);
    expect((wrapper.get('[data-test="ignore-entry-301"]').element as HTMLButtonElement).disabled).toBe(false);
  });

  it('[P2-9 & P3-6] derives archived batch source badges from batch.creators (no attentionTasks), normalizes inferredSource, and threads registeredSources from UpstreamStagingView', async () => {
    const activeBatch: UpstreamStagingBatchView = {
      id: '2026-12-18-b1',
      cloudRootPath: '/cos待入库总汇',
      topologyMode: 'batch_flat_source',
      localUnpackInboxRoot: '/inbox',
      maxCreators: 50,
      status: 'staging',
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
      creatorCount: 1,
      creators: [
        {
          creatorId: 11,
          creatorName: 'SynthDualCreator',
          source: 'ecytt',
          cloudTargetRelativeDir: '2026-12-18-b1/ecytt__SynthDualCreator',
          totalTasks: 1,
          stagedOrBeyond: 0,
          failedTasks: 1
        },
        {
          creatorId: 11,
          creatorName: 'SynthDualCreator',
          source: 'synth-beta',
          cloudTargetRelativeDir: '2026-12-18-b1/synth-beta__SynthDualCreator',
          totalTasks: 1,
          stagedOrBeyond: 0,
          failedTasks: 0
        }
      ],
      counts: {
        total: 2,
        pending: 1,
        claimed: 0,
        staged: 0,
        downloaded: 0,
        unpacking: 0,
        unpacked: 0,
        ingested: 0,
        failed: 1,
        cancelled: 0
      },
      attentionTasks: [
        {
          taskId: 501,
          entryId: 101,
          creatorId: 11,
          creatorName: 'SynthDualCreator',
          source: 'ecytt',
          sourceOrder: 12,
          expectedRemoteFilename: '012',
          title: 'Set A',
          status: 'failed',
          attemptCount: 1,
          lastError: 'timeout',
          updatedAt: '2026-12-18T00:00:00.000Z'
        },
        {
          taskId: 502,
          entryId: 201,
          creatorId: 11,
          creatorName: 'SynthDualCreator',
          source: 'synth-beta',
          sourceOrder: 5,
          expectedRemoteFilename: '005',
          title: 'Set B',
          status: 'pending',
          attemptCount: 0,
          lastError: null,
          updatedAt: '2026-12-18T00:00:00.000Z'
        }
      ]
    };

    // Archived completed batch intentionally omits attentionTasks -> proves badges derive from batch.creators!
    const archivedCompletedBatch: UpstreamStagingBatchView = {
      ...activeBatch,
      id: '2026-12-17-b1',
      status: 'completed',
      attentionTasks: undefined
    };

    const cardWrapper = mount(StagingBatchCardList, {
      global: {
        stubs: { RouterLink: { template: '<a><slot /></a>' } }
      },
      props: {
        batches: [activeBatch, archivedCompletedBatch],
        liveStagingItems: [],
        working: false,
        scanning: false,
        batchUnpackProgress: null
      }
    });
    mountedWrappers.push(cardWrapper);

    expect(cardWrapper.find('[data-test="batch-source-badge-2026-12-18-b1-ecytt"]').exists()).toBe(true);
    expect(cardWrapper.find('[data-test="batch-source-badge-2026-12-18-b1-synth-beta"]').exists()).toBe(true);
    expect(cardWrapper.find('[data-test="attention-task-source-501"]').text()).toContain('ecytt');
    expect(cardWrapper.find('[data-test="attention-task-source-502"]').text()).toContain('synth-beta');
    expect(cardWrapper.find('[data-test="batch-source-badge-2026-12-17-b1-synth-beta"]').exists()).toBe(true);

    // Direct StagingUnpackEnvModal & StagingUnpackQueuePanel checks (including uppercase inferredSource normalization!)
    const envModal = mount(StagingUnpackEnvModal, {
      props: {
        open: true,
        working: false,
        settings: null,
        validation: null,
        passwords: [],
        registeredSources: ['ecytt', 'synth-beta']
      }
    });
    mountedWrappers.push(envModal);
    expect(envModal.findAll('[data-test="vault-source-select"] option').map((o) => o.attributes('value'))).toEqual(
      expect.arrayContaining(['ecytt', 'costuan', 'synth-beta'])
    );

    const manualScanItem = {
      kind: 'manual' as const,
      archivePath: '/inbox/manual-001.7z',
      relativePath: 'manual-001.7z',
      archiveName: 'manual-001.7z',
      size: 1024,
      mtimeMs: 1,
      magicFormat: '7z' as const,
      inferredSource: ' SYNTH-BETA ',
      inferredCreatorDirName: null,
      inferredCreatorId: null,
      inferredCreatorName: null,
      alreadyProcessed: false,
      existingJobId: null,
      existingJobStatus: null
    };
    const queuePanel = mount(StagingUnpackQueuePanel, {
      global: {
        stubs: { RouterLink: { template: '<a><slot /></a>' } }
      },
      props: {
        settings: null,
        scanResult: {
          unpackInboxRoot: '/inbox',
          exists: true,
          stagingItems: [],
          ignoredItems: [],
          manualItems: [manualScanItem]
        },
        liveStagingItems: [],
        liveManualItems: [
          {
            ...manualScanItem,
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
        creatorOptions: [],
        loadingCreatorOptions: false,
        manualCacheResetToken: 0,
        working: false,
        scanning: false,
        registeredSources: ['ecytt', 'synth-beta']
      }
    });
    mountedWrappers.push(queuePanel);
    expect(queuePanel.findAll('[data-test="manual-source-select"] option').map((o) => o.attributes('value'))).toEqual(
      expect.arrayContaining(['ecytt', 'costuan', 'synth-beta'])
    );
    expect((queuePanel.get('[data-test="manual-source-select"]').element as HTMLSelectElement).value).toBe('synth-beta');

    // End-to-end UpstreamStagingView wiring: fetches registered sources and threads them into StagingUnpackEnvModal!
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        makeSource({ source: 'ecytt', displayName: 'Synth Ecytt' }),
        makeSource({ source: 'synth-gamma', displayName: 'Synth Gamma' })
      ]
    });
    const { wrapper: stagingWrapper } = await mountStaging();
    expect(apiMocks.fetchUpstreamSources).toHaveBeenCalled();
    await stagingWrapper.get('[data-test="open-staging-env-btn"]').trigger('click');
    await flushPromises();
    const viewEnvOptions = stagingWrapper
      .findAll('[data-test="vault-source-select"] option')
      .map((o) => o.attributes('value'));
    expect(viewEnvOptions).toEqual(expect.arrayContaining(['ecytt', 'costuan', 'synth-gamma']));
  });

  it('[P2-R2-1] resets active source filter to all and refetches when filtered source leaves visibleSources', async () => {
    localStorage.setItem('cosgallery:radar-view-mode', 'creators');
    let betaRemoved = false;
    apiMocks.fetchUpstreamSources.mockImplementation(async () => ({
      sources: [
        makeSource({ source: 'ecytt', displayName: 'Synth Ecytt', subscriptionCount: 1 }),
        makeSource({
          source: 'synth-beta',
          displayName: 'Synth Beta',
          enabled: false,
          mirrorDomains: [],
          activeDomain: null,
          subscriptionCount: betaRemoved ? 0 : 1
        })
      ]
    }));
    const ecyttItem = makeOverviewItem({ subscriptionId: 1, source: 'ecytt', creatorId: 11, creatorName: 'EcyttKeptCreator' });
    const betaItem = makeOverviewItem({
      subscriptionId: 2,
      source: 'synth-beta',
      creatorId: 22,
      creatorName: 'BetaLastCreator',
      sourceCollectionId: 'post:8002',
      wpPostId: 8002
    });
    apiMocks.fetchUpstreamOverview.mockImplementation(async (source?: string) => {
      const activeItems = betaRemoved ? [ecyttItem] : [ecyttItem, betaItem];
      return {
        items: source ? activeItems.filter((item) => item.source === source) : activeItems
      };
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue(emptyFeed());
    apiMocks.fetchCreatorReconciliation.mockImplementation(async (cid: number, source?: string) =>
      cid === 22 || source === 'synth-beta'
        ? makeReconciliation({ creatorId: 22, creatorName: 'BetaLastCreator', source: 'synth-beta', subscriptionId: 2 })
        : makeReconciliation({ creatorId: 11, creatorName: 'EcyttKeptCreator', source: 'ecytt', subscriptionId: 1 })
    );
    apiMocks.deleteUpstreamSubscription.mockImplementation(async () => {
      betaRemoved = true;
      return { deleted: true };
    });

    const { wrapper } = await mountRadar();
    expect(wrapper.find('[data-test="radar-source-filter-bar"]').exists()).toBe(true);

    // Filter to synth-beta -> shows only BetaLastCreator
    await wrapper.get('[data-test="radar-source-filter-synth-beta"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="creator-row-22"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="creator-row-11"]').exists()).toBe(false);

    // Remove synth-beta's last subscription (synth-beta stays in sources[] with subscriptionCount=0,
    // so it drops out of visibleSources and hides the filter bar).
    await wrapper.get('[data-test="creator-actions-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="remove-subscription-btn"]').trigger('click');
    await wrapper.get('[data-test="confirm-remove-subscription-btn"]').trigger('click');
    await flushPromises();

    // Filter bar is now hidden, AND loadAll() MUST have reset to 'all' and refetched ecytt!
    expect(wrapper.find('[data-test="radar-source-filter-bar"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="creator-row-11"]').exists()).toBe(true);
    expect(apiMocks.fetchUpstreamOverview).toHaveBeenLastCalledWith(undefined);
  });

  it('[P2-R2-2] clears stale peer-skip details & override button when an unrelated write action fails', async () => {
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        makeSource({ source: 'ecytt', displayName: 'Synth Ecytt', subscriptionCount: 1 }),
        makeSource({
          source: 'synth-beta',
          displayName: 'Synth Beta',
          mirrorDomains: ['synth-beta.example'],
          activeDomain: 'synth-beta.example',
          subscriptionCount: 1
        })
      ]
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        makeOverviewItem({ subscriptionId: 1, source: 'ecytt', creatorId: 11 }),
        makeOverviewItem({ subscriptionId: 2, source: 'synth-beta', creatorId: 11 })
      ]
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [
        {
          subscriptionId: 1,
          creatorId: 11,
          creatorName: 'SynthDualCreator',
          source: 'ecytt',
          localWorkCount: 5,
          lastModifiedGmt: '2026-12-18T00:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: null,
          isUnbaselined: false,
          totalNetMissing: 1,
          unscheduledNetMissing: 1,
          newNetMissingCount: 1,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 101,
              sourceOrder: 12,
              sourceOrderLabel: 'NO.012',
              cleanTitle: '碧蓝航线 柴郡',
              mediaSummary: '30P 120MB',
              declaredImages: 30,
              declaredVideos: 0,
              declaredBytes: 125829120,
              firstSeenAt: '2026-12-18T00:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false
            }
          ]
        },
        {
          subscriptionId: 2,
          creatorId: 11,
          creatorName: 'SynthDualCreator',
          source: 'synth-beta',
          localWorkCount: 5,
          lastModifiedGmt: '2026-12-18T00:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: null,
          isUnbaselined: false,
          totalNetMissing: 1,
          unscheduledNetMissing: 1,
          newNetMissingCount: 1,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 201,
              sourceOrder: 5,
              sourceOrderLabel: 'NO.005',
              cleanTitle: '碧蓝航线 柴郡',
              mediaSummary: '25P 90MB',
              declaredImages: 25,
              declaredVideos: 0,
              declaredBytes: 94371840,
              firstSeenAt: '2026-12-18T00:00:00.000Z',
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
      totalPlaceholderEntries: 0,
      inFlightExcludedCount: 0
    });
    apiMocks.createOrAppendUpstreamStagingBatch.mockResolvedValueOnce({
      batch: { id: '2026-12-18-b1' },
      createdCount: 1,
      skippedActiveCount: 0,
      skippedPeerInFlightCount: 1,
      skippedPeerInFlightEntries: [
        {
          entryId: 201,
          creatorId: 11,
          creatorName: 'SynthDualCreator',
          source: 'synth-beta',
          sourceOrder: 5,
          cleanTitle: '碧蓝航线 柴郡',
          peerMatches: [
            {
              source: 'ecytt',
              subscriptionId: 1,
              entryId: 101,
              sourceOrderLabel: 'NO.012',
              stagingStatus: 'pending',
              stagingBatchId: '2026-12-18-b1'
            }
          ]
        }
      ],
      creatorCount: 1
    });
    apiMocks.ignoreUpstreamEntries.mockRejectedValueOnce(new Error('模拟忽略接口失败'));

    const { wrapper } = await mountRadar();

    // 1. Trigger 201 partial peer skip -> populates lastPeerSkipEntries & pendingPeerDuplicateRetry
    await wrapper.get('[data-test="feed-entry-check-101"]').setValue(true);
    await wrapper.get('[data-test="feed-entry-check-201"]').setValue(true);
    await wrapper.get('[data-test="cart-submit-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="peer-skip-notice"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="force-peer-duplicate-btn"]').exists()).toBe(true);

    // 2. Click unrelated write action (ignore entry 201) which fails -> radar-error shows ONLY the ignore error,
    //    with NO stale peer-skip-error-details and NO stale force-peer-duplicate-btn!
    await wrapper.get('[data-test="feed-ignore-entry-201"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="radar-error"]').text()).toContain('模拟忽略接口失败');
    expect(wrapper.find('[data-test="peer-skip-error-details"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="force-peer-duplicate-btn"]').exists()).toBe(false);
  });

  it('Phase 3B: keeps unconfigured costuan quiet on main radar, prefills meituheji/qzhj/xrhj & manual-only badge in config modal, and never syncs unconfigured costuan', async () => {
    const ecyttSource = makeSource({
      source: 'ecytt',
      displayName: 'Synth Ecytt',
      enabled: true,
      supportsAutomatedStaging: true,
      mirrorDomains: ['upstream-wp.example'],
      activeDomain: 'upstream-wp.example',
      categorySlugs: ['cosplay-gallery', 'foreign-photos'],
      subscriptionCount: 1
    });
    const unconfiguredCostuan = makeSource({
      source: 'costuan',
      adapterKind: 'wordpress-b2',
      displayName: 'WordPress 集合上游（costuan）',
      enabled: false,
      supportsAutomatedStaging: false,
      mirrorDomains: [],
      activeDomain: null,
      categorySlugs: ['meituheji', 'qzhj', 'xrhj'],
      excludedCategoryIds: [],
      cursorModifiedGmt: null,
      lastSyncedAt: null,
      lastSyncStatus: null,
      subscriptionCount: 0
    });
    const configuredCostuan = makeSource({
      ...unconfiguredCostuan,
      mirrorDomains: ['costuan-b2.example'],
      activeDomain: 'costuan-b2.example'
    });

    let costuanConfigured = false;
    apiMocks.fetchUpstreamSources.mockImplementation(async () => ({
      sources: [ecyttSource, costuanConfigured ? configuredCostuan : unconfiguredCostuan]
    }));
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [makeOverviewItem({ subscriptionId: 1, source: 'ecytt', creatorId: 11 })]
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue(emptyFeed());
    apiMocks.updateUpstreamSource.mockImplementation(async (source: string) => {
      if (source === 'costuan') {
        costuanConfigured = true;
        return configuredCostuan;
      }
      return ecyttSource;
    });

    const { wrapper } = await mountRadar();

    // 1. Main view stays single-source quiet while costuan is unconfigured
    expect(wrapper.find('[data-test="radar-source-filter-bar"]').exists()).toBe(false);

    // 2. Clicking manual sync triggers ONLY ecytt, never unconfigured costuan
    await wrapper.get('[data-test="sync-now-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.triggerUpstreamSync).toHaveBeenCalledTimes(1);
    expect(apiMocks.triggerUpstreamSync).toHaveBeenCalledWith('ecytt', {});

    // 3. Open config modal -> costuan tab visible with manual-only badge & prefilled default categories
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="toggle-config-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="config-source-tab-ecytt"]').exists()).toBe(true);
    const costuanTab = wrapper.get('[data-test="config-source-tab-costuan"]');
    expect(costuanTab.text()).toContain('待配置');
    expect(costuanTab.text()).toContain('仅追更 + 手动解包');
    expect(wrapper.find('[data-test="config-source-staging-unsupported-costuan"]').exists()).toBe(true);

    // Default active tab is configured ecytt
    expect((wrapper.get('[data-test="config-categories-input"]').element as HTMLInputElement).value).toBe(
      'cosplay-gallery, foreign-photos'
    );

    // Switch to costuan -> categories hydrate strictly to costuan defaults (never stale ecytt defaults)
    await costuanTab.trigger('click');
    await flushPromises();
    expect((wrapper.get('[data-test="config-categories-input"]').element as HTMLInputElement).value).toBe(
      'meituheji, qzhj, xrhj'
    );
    expect((wrapper.get('[data-test="config-sync-source-btn"]').element as HTMLButtonElement).disabled).toBe(true);

    // Configure synthetic mirror for costuan and save
    await wrapper.get('[data-test="config-mirrors-input"]').setValue('costuan-b2.example');
    await wrapper.get('[data-test="save-config-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.updateUpstreamSource).toHaveBeenCalledWith('costuan', {
      enabled: false,
      mirrorDomains: ['costuan-b2.example'],
      categorySlugs: ['meituheji', 'qzhj', 'xrhj'],
      syncIntervalMinutes: 720
    });

    // After configuring costuan mirror, dual-source filter bar appears with costuan labeled '仅追更'
    expect(wrapper.find('[data-test="radar-source-filter-bar"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="radar-source-filter-costuan"]').text()).toContain('仅追更');
  });
});
