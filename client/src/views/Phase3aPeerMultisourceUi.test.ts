import { defineComponent } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import StagingBatchCardList from '../components/upstream/StagingBatchCardList.vue';
import StagingUnpackEnvModal from '../components/upstream/StagingUnpackEnvModal.vue';
import StagingUnpackQueuePanel from '../components/upstream/StagingUnpackQueuePanel.vue';
import type {
  CreatorReconciliationResult,
  UpstreamPendingFeedResponse,
  UpstreamRadarOverviewItem,
  UpstreamSourceSummaryView,
  UpstreamStagingBatchView
} from '../api/upstream-radar';
import UpstreamRadarView from './UpstreamRadarView.vue';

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
  retryUpstreamUnpackCleanup: vi.fn()
}));

vi.mock('../api/upstream-radar', () => apiMocks);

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
  await flushPromises();
  return { wrapper, router };
}

function makeSource(overrides: Partial<UpstreamSourceSummaryView>): UpstreamSourceSummaryView {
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

function makeOverviewItem(overrides: Partial<UpstreamRadarOverviewItem>): UpstreamRadarOverviewItem {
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

function makeReconciliation(overrides: Partial<CreatorReconciliationResult>): CreatorReconciliationResult {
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
    lastSyncedAt: '2026-12-18T00:00:00.000Z',
    circuitBreakerTripped: false,
    circuitBreakerReason: null,
    counts: {
      totalActiveEntries: 2,
      netMissing: 1,
      likelyOwnedUnaccepted: 0,
      likelyOwnedConfirmable: 0,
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

describe('Phase 3A: Peer multi-source UI, deduped sidebar, mixed-source cart & capability soft-gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [] });
    apiMocks.triggerUpstreamSync.mockResolvedValue({
      source: 'synth-beta',
      resolvedDomain: 'synth-beta.example',
      pagesFetched: 1,
      subscriptionsChecked: 1,
      updatedCount: 1,
      unchangedCount: 0,
      circuitOpenCount: 0,
      errorCount: 0,
      cursorModifiedGmt: '2026-12-18T00:00:00',
      outcomes: []
    });
    apiMocks.ignoreUpstreamEntries.mockResolvedValue({ ignoredCount: 1 });
    apiMocks.confirmLegacyLocalCoverage.mockResolvedValue({ confirmedCount: 1, alreadySatisfiedCount: 0 });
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
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [],
      totalCreators: 0,
      totalEntries: 0,
      totalNewEntries: 0,
      totalPlaceholderEntries: 0,
      inFlightExcludedCount: 0
    });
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
                ...makeReconciliation({}).buckets.netMissing[0]!,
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
      return makeReconciliation({});
    });

    const { wrapper } = await mountRadar();

    // 1. Source filter bar visible when >= 2 visible sources; creator rendered ONCE in sidebar with both source chips
    expect(wrapper.find('[data-test="radar-source-filter-bar"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-test="creator-row-11"]')).toHaveLength(1);
    expect(wrapper.find('[data-test="creator-row-source-11-ecytt"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="creator-row-source-11-synth-beta"]').exists()).toBe(true);

    // 2. Peer source sub-tabs rendered in detail panel; switch to synth-beta
    expect(wrapper.find('[data-test="detail-source-tabs"]').exists()).toBe(true);
    await wrapper.get('[data-test="detail-source-tab-2"]').trigger('click');
    await flushPromises();

    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenLastCalledWith(11, 'synth-beta');
    expect(wrapper.find('[data-test="entry-peer-match-badge-201"]').exists()).toBe(true);

    // 3. Detail sync & ignore actions strictly pass 'synth-beta' (NOT hardcoded 'ecytt')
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

  it('submits mixed-source cart without source lock-in and surfaces allowPeerDuplicate override on 409 PEER_SOURCE_ALREADY_IN_FLIGHT', async () => {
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
    const feedPayload: UpstreamPendingFeedResponse = {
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
              cleanTitle: '甘雨 独享',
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

    const peerConflictError = Object.assign(new Error('所选条目已有同套在其他来源转存中。'), {
      code: 'PEER_SOURCE_ALREADY_IN_FLIGHT',
      status: 409
    });
    apiMocks.createOrAppendUpstreamStagingBatch
      .mockRejectedValueOnce(peerConflictError)
      .mockResolvedValueOnce({
        batch: { id: '2026-12-18-b2' },
        createdCount: 2,
        skippedActiveCount: 0,
        skippedPeerInFlightCount: 0,
        skippedPeerInFlightEntries: [],
        creatorCount: 1
      });

    const { wrapper } = await mountRadar();

    // Toggle hide-peer-inflight filter hides entry 201, untoggling restores it
    await wrapper.get('[data-test="feed-filter-hide-peer-inflight"]').setValue(true);
    expect(wrapper.find('[data-test="feed-entry-row-201"]').exists()).toBe(false);
    await wrapper.get('[data-test="feed-filter-hide-peer-inflight"]').setValue(false);
    expect(wrapper.find('[data-test="feed-entry-row-201"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="feed-entry-peer-badge-201"]').exists()).toBe(true);

    // Select both ecytt#101 and synth-beta#201 into the shared cart
    await wrapper.get('[data-test="feed-entry-check-101"]').setValue(true);
    await wrapper.get('[data-test="feed-entry-check-201"]').setValue(true);
    await flushPromises();

    // Cart bar shows multi-source breakdown
    expect(wrapper.find('[data-test="cart-source-breakdown"]').exists()).toBe(true);

    // First submit omits `source` (mixed-source!) and hits 409 PEER_SOURCE_ALREADY_IN_FLIGHT
    await wrapper.get('[data-test="cart-submit-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenNthCalledWith(1, {
      entryIds: [101, 201]
    });
    expect(wrapper.find('[data-test="force-peer-duplicate-btn"]').exists()).toBe(true);

    // Clicking explicit override retries with allowPeerDuplicate: true
    await wrapper.get('[data-test="force-peer-duplicate-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenNthCalledWith(2, {
      entryIds: [101, 201],
      allowPeerDuplicate: true
    });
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
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [],
      totalCreators: 0,
      totalEntries: 0,
      totalNewEntries: 0,
      totalPlaceholderEntries: 0,
      inFlightExcludedCount: 0
    });

    // 1. Configured manual ecytt (enabled=false, mirrorDomains non-empty) stays visible,
    //    while unconfigured synth-manual (0 subs, 0 domains, enabled=false) stays quiet -> no filter bar!
    const { wrapper: quietWrapper } = await mountRadar();
    expect(quietWrapper.find('[data-test="active-domain-pill"]').text()).toContain('upstream-wp.example');
    expect(quietWrapper.find('[data-test="radar-source-filter-bar"]').exists()).toBe(false);
    quietWrapper.unmount();

    // 2. When synth-manual IS active/configured, feed card & detail panel soft-disable automated staging!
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
              ...makeReconciliation({}).buckets.netMissing[0]!,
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

    // Switch to creators view -> detail panel shows banner & disables staging while keeping ignore button enabled
    await wrapper.get('[data-test="radar-view-mode-creators"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="detail-staging-unsupported-banner"]').exists()).toBe(true);
    expect((wrapper.get('[data-test="enqueue-creator-staging-btn"]').element as HTMLButtonElement).disabled).toBe(true);
    expect((wrapper.get('[data-test="ignore-entry-301"]').element as HTMLButtonElement).disabled).toBe(false);
  });

  it('switches sources in cold-start & backlog modals and renders otherBoundSources badges', async () => {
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
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [],
      totalCreators: 0,
      totalEntries: 0,
      totalNewEntries: 0,
      totalPlaceholderEntries: 0,
      inFlightExcludedCount: 0
    });
    apiMocks.previewUpstreamColdStart.mockImplementation(async (source: string) => ({
      source,
      resolvedDomain: `${source}.example`,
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
          collectionUrl: `https://${source}.example/8801.html`,
          otherBoundSources: source === 'synth-beta' ? ['ecytt'] : [],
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
          otherBoundSources: source === 'synth-beta' ? ['ecytt'] : [],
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
    }));
    apiMocks.commitUpstreamBindings.mockResolvedValue({ createdCount: 1, skippedCount: 0, items: [] });
    apiMocks.fetchUpstreamBacklogPreview.mockImplementation(async (source: string) => ({
      source,
      hwmCleanup: {
        totalHistoricalEntries: 2,
        totalPreservedNewEntries: 1,
        creatorsCount: 1,
        hwmAlreadyIgnoredCount: 0,
        creators: [
          {
            creatorId: 11,
            creatorName: 'SynthDualCreator',
            localWorkCount: 5,
            reliableHighWaterMark: 10,
            historicalCount: 2,
            preservedNewCount: 1,
            hwmAlreadyIgnoredCount: 0,
            sampleHistoricalTitles: ['NO.001 Old']
          }
        ]
      },
      tier0Confirm: { totalConfirmableEntries: 0, totalCoMigrationCount: 0, creators: [] },
      highConfidenceManual: { totalEntries: 0, creatorsCount: 0, creators: [] },
      unbaselined: { creatorsCount: 0, totalNetMissing: 0, creators: [] }
    }));

    const { wrapper } = await mountRadar();

    // Open cold-start modal from maintenance menu & switch to synth-beta
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-cold-start-btn"]').trigger('click');
    await flushPromises();

    await wrapper.get('[data-test="cold-start-source-select"]').setValue('synth-beta');
    await flushPromises();
    expect(apiMocks.previewUpstreamColdStart).toHaveBeenLastCalledWith('synth-beta');
    expect(wrapper.find('[data-test="cold-start-other-sources-8801"]').text()).toContain('ecytt');

    // Switch to reverse tab, show all unbound creators, and toggle '仅看无任何上游'
    await wrapper.get('[data-test="cold-start-tab-reverse"]').trigger('click');
    await wrapper.get('[data-test="reverse-filter-all"]').trigger('click');
    expect(wrapper.find('[data-test="reverse-other-sources-11"]').text()).toContain('ecytt');
    await wrapper.get('[data-test="reverse-filter-no-upstream"]').setValue(true);
    expect(wrapper.find('[data-test="reverse-creator-row-11"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="reverse-creator-row-12"]').exists()).toBe(true);

    // Switch back and commit -> strictly commits to synth-beta!
    await wrapper.get('[data-test="cold-start-tab-upstream"]').trigger('click');
    await wrapper.get('[data-test="commit-cold-start-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.commitUpstreamBindings).toHaveBeenCalledWith('synth-beta', expect.any(Array));

    // Close cold-start modal, open backlog modal and switch to synth-beta
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-global-backlog-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="backlog-source-scope-hint"]').exists()).toBe(true);
    await wrapper.get('[data-test="backlog-source-select"]').setValue('synth-beta');
    await flushPromises();
    expect(apiMocks.fetchUpstreamBacklogPreview).toHaveBeenLastCalledWith('synth-beta');
  });

  it('renders explicit source badges on StagingBatchCardList and dynamically lists registered sources in unpack modals', () => {
    const batch: UpstreamStagingBatchView = {
      id: '2026-12-18-b1',
      cloudRootPath: '/cos待入库总汇',
      topologyMode: 'batch_flat_source',
      localUnpackInboxRoot: '/inbox',
      maxCreators: 50,
      status: 'staging',
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
      sources: ['ecytt', 'synth-beta'],
      creatorCount: 2,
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
      ],
      attentionTasksTotal: 2
    };

    const cardWrapper = mount(StagingBatchCardList, {
      global: {
        stubs: {
          RouterLink: { template: '<a><slot /></a>' }
        }
      },
      props: {
        batches: [batch, { ...batch, id: '2026-12-17-b1', status: 'completed' }],
        liveStagingItems: [],
        working: false,
        scanning: false,
        batchUnpackProgress: null
      }
    });

    expect(cardWrapper.find('[data-test="batch-source-badge-2026-12-18-b1-ecytt"]').exists()).toBe(true);
    expect(cardWrapper.find('[data-test="batch-source-badge-2026-12-18-b1-synth-beta"]').exists()).toBe(true);
    expect(cardWrapper.find('[data-test="attention-task-source-501"]').text()).toContain('ecytt');
    expect(cardWrapper.find('[data-test="attention-task-source-502"]').text()).toContain('synth-beta');
    expect(cardWrapper.find('[data-test="batch-source-badge-2026-12-17-b1-synth-beta"]').exists()).toBe(true);
    cardWrapper.unmount();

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
    const envOptions = envModal.findAll('[data-test="vault-source-select"] option').map((opt) => opt.attributes('value'));
    expect(envOptions).toEqual(expect.arrayContaining(['ecytt', 'costuan', 'synth-beta']));
    envModal.unmount();

    const queuePanel = mount(StagingUnpackQueuePanel, {
      global: {
        stubs: {
          RouterLink: { template: '<a><slot /></a>' }
        }
      },
      props: {
        settings: null,
        scanResult: {
          inboxRoot: '/inbox',
          stagingItems: [],
          ignoredItems: [],
          manualItems: [
            {
              archivePath: '/inbox/manual-001.7z',
              archiveName: 'manual-001.7z',
              fileSize: 1024,
              mtimeMs: 1,
              mode: 'manual',
              inferredSource: 'synth-beta',
              inferredCreatorName: null,
              inferredCreatorId: null,
              batchId: null,
              stagingTaskId: null,
              entryId: null,
              existingJobId: null,
              existingJobStatus: null
            }
          ]
        },
        liveStagingItems: [],
        liveManualItems: [
          {
            archivePath: '/inbox/manual-001.7z',
            archiveName: 'manual-001.7z',
            fileSize: 1024,
            mtimeMs: 1,
            mode: 'manual',
            inferredSource: 'synth-beta',
            inferredCreatorName: null,
            inferredCreatorId: null,
            batchId: null,
            stagingTaskId: null,
            entryId: null,
            existingJobId: null,
            existingJobStatus: null,
            liveJob: null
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
    const manualOptions = queuePanel
      .findAll('[data-test="manual-source-select"] option')
      .map((opt) => opt.attributes('value'));
    expect(manualOptions).toEqual(expect.arrayContaining(['ecytt', 'costuan', 'synth-beta']));
    queuePanel.unmount();
  });
});
