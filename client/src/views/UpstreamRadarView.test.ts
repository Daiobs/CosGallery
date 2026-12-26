import { defineComponent } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import UpstreamRadarView from './UpstreamRadarView.vue';
import RadarCreatorDetailPanel from '../components/upstream/RadarCreatorDetailPanel.vue';
import { RequestError } from '../api/http';
import { UPSTREAM_RADAR_UPDATED_EVENT, getAdmissionPipelineDirtyVersion, notifyAdmissionPipelineUpdated } from '../utils/admission-pipeline-events';

async function mountRadar(attachTo?: HTMLElement, keepAlive = false) {
  const StagingStub = defineComponent({ template: '<div data-test="staging-route-stub">Staging</div>' });
  const Shell = defineComponent({
    components: { RouterView },
    template: keepAlive
      ? '<div><RouterView v-slot="{ Component }"><KeepAlive><component :is="Component" /></KeepAlive></RouterView></div>'
      : '<div><RouterView /></div>'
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
  const wrapper = mount(RouterView, { attachTo, global: { plugins: [router] } });
  await flushPromises();
  return { wrapper, router };
}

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

describe('UpstreamRadarView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Preserve legacy single-creator test suite view mode; Phase 3 tests explicitly clear localStorage to test default 'feed' mode.
    localStorage.setItem('cosgallery:radar-view-mode', 'creators');
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [],
      totalCreators: 0,
      totalEntries: 0,
      totalNewEntries: 0,
      totalPlaceholderEntries: 0,
      inFlightExcludedCount: 0
    });
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        {
          source: 'ecytt',
          adapterKind: 'wordpress-zibll',
          displayName: 'WordPress 集合上游（ecytt）',
          enabled: true,
          mirrorDomains: ['upstream-wp.example', 'mirror2-wp.example'],
          activeDomain: 'upstream-wp.example',
          categorySlugs: ['cosplay-gallery', 'foreign-photos'],
          excludedCategoryIds: [10],
          syncIntervalMinutes: 720,
          cursorModifiedGmt: '2026-12-08T10:00:00',
          lastSyncedAt: '2026-12-09T08:00:00.000Z',
          lastSyncStatus: 'ok',
          lastSyncError: null,
          subscriptionCount: 1,
          circuitOpenCount: 0
        }
      ]
    });
    apiMocks.fetchUpstreamRadarSummary.mockResolvedValue({
      enabledSources: 1,
      subscribedCreators: 1,
      totalNetMissing: 2,
      creatorsWithNetMissing: 1,
      totalLikelyOwned: 1,
      totalLikelyOwnedConfirmable: 1,
      circuitOpenCount: 0,
      lastSyncedAt: '2026-12-09T08:00:00.000Z'
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        {
          subscriptionId: 1,
          source: 'ecytt',
          creatorId: 11,
          creatorName: 'SynthAlpha',
          preference: 'liked',
          sourceCollectionId: 'post:7001',
          wpPostId: 7001,
          collectionTitle: 'SynthAlpha Cosplay写真合集 3套',
          declaredWorkCount: 3,
          collectionUrl: 'https://upstream-wp.example/7001.html',
          lastModifiedGmt: '2026-12-08T10:00:00',
          lastUpdateNote: '2026-12-08 更新2期作品',
          lastSyncedAt: '2026-12-09T08:00:00.000Z',
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          counts: {
            totalActiveEntries: 3,
            confirmedSatisfied: 0,
            likelyOwnedUnaccepted: 1,
            likelyOwnedConfirmable: 1,
            likelyOwnedOtherSourceOnly: 0,
            likelyOwnedAmbiguous: 0,
            netMissing: 2,
            totalLegacyCostuanCoMigrations: 1
          }
        }
      ]
    });
    apiMocks.fetchCreatorReconciliation.mockResolvedValue({
      source: 'ecytt',
      subscriptionId: 1,
      creatorId: 11,
      creatorName: 'SynthAlpha',
      sourceCollectionId: 'post:7001',
      wpPostId: 7001,
      collectionTitle: 'SynthAlpha Cosplay写真合集 3套',
      declaredWorkCount: 3,
      collectionUrl: 'https://upstream-wp.example/7001.html',
      lastModifiedGmt: '2026-12-08T10:00:00',
      lastUpdateNote: '2026-12-08 更新2期作品',
      lastSyncedAt: '2026-12-09T08:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: {
        totalActiveEntries: 3,
        confirmedSatisfied: 0,
        likelyOwnedUnaccepted: 1,
        likelyOwnedConfirmable: 1,
        likelyOwnedOtherSourceOnly: 0,
        likelyOwnedAmbiguous: 0,
        netMissing: 2,
        totalLegacyCostuanCoMigrations: 1
      },
      buckets: {
        netMissing: [
          {
            entryId: 2,
            entryKey: 'ord:2',
            sourceOrder: 2,
            sourceOrderLabel: 'NO.002',
            rawTitle: 'NO.002 新增A [30P 200MB]',
            cleanTitle: '新增A',
            mediaSummary: '30P 200MB',
            declaredImages: 30,
            declaredVideos: null,
            declaredBytes: 209715200,
            orderCollision: false,
            firstSeenAt: '2026-12-09T08:00:00.000Z',
            lastSeenAt: '2026-12-09T08:00:00.000Z',
            bucket: 'net_missing',
            subKind: null,
            canOneClickConfirm: false,
            reason: '本地与其他来源均未收录的新增待补作品',
            recommendedLocalWorkId: null,
            legacyCostuanCoMigrationCount: 0,
            candidates: [],
            collectionUrl: 'https://upstream-wp.example/7001.html'
          }
        ],
        likelyOwnedUnaccepted: [
          {
            entryId: 1,
            entryKey: 'ord:1',
            sourceOrder: 1,
            sourceOrderLabel: 'NO.001',
            rawTitle: 'NO.001 存量旧套 [66P8V 874MB]',
            cleanTitle: '存量旧套',
            mediaSummary: '66P8V 874MB',
            declaredImages: 66,
            declaredVideos: 8,
            declaredBytes: 916455424,
            orderCollision: false,
            firstSeenAt: '2026-12-09T08:00:00.000Z',
            lastSeenAt: '2026-12-09T08:00:00.000Z',
            bucket: 'likely_owned_unaccepted',
            subKind: 'local_exact_match',
            canOneClickConfirm: true,
            reason: '精确命中本地已有作品；签认时将自动协同迁移 1 条既有来源旧覆盖（零回退）',
            recommendedLocalWorkId: 101,
            legacyCostuanCoMigrationCount: 1,
            candidates: [
              {
                workId: 10,
                workTitle: 'NO.001 存量旧套',
                localWorkId: 101,
                folderName: 'NO.001 存量旧套',
                postId: null,
                resolvablePostId: 100,
                hasLiveMedia: true,
                legacyCostuanCoMigrationCount: 1,
                hasActiveSiblingDownload: false,
                otherSourceNames: ['costuan']
              }
            ],
            collectionUrl: 'https://upstream-wp.example/7001.html'
          }
        ],
        confirmedSatisfied: []
      }
    });
    apiMocks.confirmLegacyLocalCoverage.mockResolvedValue({
      source: 'ecytt',
      creatorId: 11,
      requestKey: 'req-1',
      confirmedCount: 1,
      attachedPostCount: 1,
      coMigratedSiblingCount: 1,
      coMigratedSourceWorkIds: [501],
      skippedAlreadyFulfilled: 0
    });
    apiMocks.previewUpstreamColdStart.mockResolvedValue({
      source: 'ecytt',
      resolvedDomain: 'upstream-wp.example',
      pagesFetched: 2,
      totalIndexPosts: 2,
      exactUniqueCount: 1,
      ambiguousCount: 1,
      unmatchedCount: 0,
      alreadyBoundCount: 0,
      items: [
        {
          wpPostId: 7010,
          sourceCollectionId: 'post:7010',
          title: 'SynthBeta Cosplay写真合集 20套',
          modifiedGmt: '2026-12-08T10:00:00',
          categories: [2],
          primaryName: 'SynthBeta',
          aliases: [],
          declaredWorkCount: 20,
          collectionUrl: 'https://upstream-wp.example/7010.html',
          alreadyBound: false,
          boundCreatorId: null,
          boundCreatorName: null,
          confidence: 'exact_unique',
          defaultSelected: true,
          recommendedCreatorId: 22,
          candidates: [{ creatorId: 22, canonicalName: 'SynthBeta', localWorkCount: 15, matchedBy: 'canonical_name' }]
        },
        {
          wpPostId: 7011,
          sourceCollectionId: 'post:7011',
          title: 'Ambiguous Cosplay写真合集 10套',
          modifiedGmt: '2026-12-08T10:00:00',
          categories: [2],
          primaryName: 'Ambiguous',
          aliases: [],
          declaredWorkCount: 10,
          collectionUrl: 'https://upstream-wp.example/7011.html',
          alreadyBound: false,
          boundCreatorId: null,
          boundCreatorName: null,
          confidence: 'ambiguous',
          defaultSelected: false,
          recommendedCreatorId: null,
          candidates: [
            { creatorId: 31, canonicalName: 'CandA', localWorkCount: 5, matchedBy: 'alias' },
            { creatorId: 32, canonicalName: 'CandB', localWorkCount: 8, matchedBy: 'alias' }
          ]
        }
      ]
    });
    apiMocks.commitUpstreamBindings.mockResolvedValue({ boundCount: 1, subscriptionIds: [2] });
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [] });
    apiMocks.createOrAppendUpstreamStagingBatch.mockResolvedValue({
      batch: {
        id: '2026-12-10-b01',
        cloudRootPath: '/cos待入库总汇',
        topologyMode: 'batch_flat_source',
        maxCreators: 50,
        creatorCount: 1,
        status: 'open',
        notes: null,
        createdAt: '2026-12-10T10:00:00.000Z',
        updatedAt: '2026-12-10T10:00:00.000Z',
        completedAt: null,
        counts: { total: 1, pending: 1, claimed: 0, staged: 0, downloaded: 0, unpacking: 0, unpacked: 0, ingested: 0, failed: 0, cancelled: 0 }
      },
      createdCount: 1,
      skippedActiveCount: 0,
      creatorCount: 1
    });
    apiMocks.fetchUpstreamDeliveries.mockResolvedValue({ deliveries: [] });
    apiMocks.fetchUpstreamUnpackSettings.mockResolvedValue({
      unpackInboxRoot: 'R:\\cos原始压缩包',
      fileStableSeconds: 5,
      waitingRoot: 'R:\\cos等待入库',
      processingRoot: 'R:\\cos处理中',
      galleryRoot: 'R:\\gallery'
    });
    apiMocks.fetchUpstreamUnpackPasswords.mockResolvedValue({ items: [] });
    apiMocks.fetchUpstreamUnpackJobs.mockResolvedValue({ jobs: [] });
  });

  it('renders 3-tier reconciliation derived without duplicate summary fetch, shows Costuan co-migration disclosure, and executes 1-click legacy confirm', async () => {
    const { wrapper } = await mountRadar();

    // P1-1: UpstreamRadarView must derive top metrics from sources + overview without calling /summary!
    expect(apiMocks.fetchUpstreamRadarSummary).not.toHaveBeenCalled();
    expect(wrapper.get('[data-test="active-domain-pill"]').text()).toContain('upstream-wp.example');
    expect(wrapper.get('[data-test="metric-net-missing"]').text()).toContain('2');
    expect(wrapper.get('[data-test="radar-stat-strip"]').text()).toContain('待补来源 2 条');
    expect(wrapper.find('[data-test="radar-unparsed-total"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="radar-unparsed-details"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="open-upstream-post-link"]').attributes('href')).toBe('https://upstream-wp.example/7001.html');

    // Switch to Likely Owned tab -> verify transparent Costuan co-migration notice & execute 1-click confirm
    await wrapper.get('[data-test="tab-likely-owned"]').trigger('click');
    expect(wrapper.get('[data-test="co-migration-disclosure"]').text()).toContain('协同迁移 1 条');

    await wrapper.get('[data-test="confirm-all-legacy-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.confirmLegacyLocalCoverage).toHaveBeenCalledTimes(1);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[0]![0]).toBe(11);
    expect(wrapper.get('[data-test="radar-notice"]').text()).toContain('协同迁移 1 条');
    wrapper.unmount();
  });

  it('reports unparsed lines per subscription in the selected source without counting them as missing works', async () => {
    localStorage.removeItem('cosgallery:radar-view-mode');
    const first = (await apiMocks.fetchUpstreamSources.getMockImplementation()!()).sources[0];
    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [first, { ...first, source: 'synth-beta' }] });
    const row = (await apiMocks.fetchUpstreamOverview.getMockImplementation()!()).items[0];
    const items = [
      { ...row, lastUnparsedLineCount: 2 },
      { ...row, subscriptionId: 2, sourceCollectionId: 'post:7002', collectionUrl: null, lastUnparsedLineCount: 1 },
      {
        ...row, subscriptionId: 3, source: 'synth-beta', collectionUrl: 'javascript:void(0)',
        lastUnparsedLineCount: 6, circuitBreakerTripped: true, counts: { ...row.counts, totalActiveEntries: 0, netMissing: 0 }
      },
      { ...row, subscriptionId: 4, sourceCollectionId: 'post:7004', lastUnparsedLineCount: 0 }
    ];
    apiMocks.fetchUpstreamOverview.mockImplementation(async (source?: string) => ({
      items: items.filter((item) => !source || item.source === source)
    }));

    const { wrapper } = await mountRadar();
    const total = '[data-test="radar-unparsed-total"]';
    const details = '[data-test="radar-unparsed-details"]';
    expect(wrapper.get(total).text()).toContain('上次解析有 9 行未识别（3 个订阅）');
    expect(wrapper.get('[data-test="metric-net-missing"]').text()).toBe('6');
    expect(wrapper.get('[data-test="circuit-open-pill"]').text()).toContain('涉及 1 位博主，相关订阅本次未更新条目');
    await wrapper.get('[data-test="radar-stat-strip"] summary').trigger('click');
    const rows = wrapper.get(details).findAll('li');
    expect(rows).toHaveLength(3);
    expect(rows[0]!.text()).toContain('SynthAlpha · ecytt · post:7001');
    expect(rows[0]!.text()).toContain('2 行未识别');
    expect(rows[0]!.text()).not.toContain('熔断');
    expect(rows[1]!.text()).toContain('ecytt · post:7002');
    expect(rows[2]!.text()).toContain('synth-beta · post:7001');
    expect(rows[2]!.text()).toContain('解析熔断，本次未更新条目');
    expect(wrapper.text()).not.toContain('保留旧快照');
    expect(wrapper.get(details).findAll('a').map((link) => link.attributes('href'))).toEqual([row.collectionUrl]);
    expect(apiMocks.fetchUpstreamOverview).toHaveBeenCalledTimes(1);
    expect(apiMocks.fetchCreatorReconciliation).not.toHaveBeenCalled();
    expect(apiMocks.triggerUpstreamSync).not.toHaveBeenCalled();

    await wrapper.get('[data-test="radar-source-filter-ecytt"]').trigger('click');
    await flushPromises();
    expect(wrapper.get(total).text()).toContain('3 行未识别（2 个订阅）');
    expect(wrapper.get(details).text()).not.toContain('synth-beta');
    apiMocks.fetchUpstreamOverview.mockRejectedValueOnce(new Error('offline'));
    await wrapper.get('[data-test="radar-source-filter-synth-beta"]').trigger('click');
    await flushPromises();
    expect(wrapper.find(total).exists()).toBe(false);
    expect(wrapper.find(details).exists()).toBe(false);
    wrapper.unmount();
  });

  it('P2-3: requires explicit two-step confirmation before deleting a subscription and emits numeric badge update', async () => {
    apiMocks.deleteUpstreamSubscription.mockResolvedValue({ deleted: true, cleanedEmptyCollection: true });
    const events: Array<{ totalNetMissing?: number }> = [];
    const onUpdated = (event: Event) => {
      events.push((event as CustomEvent<{ totalNetMissing?: number }>).detail ?? {});
    };
    window.addEventListener('cosgallery:upstream-radar-updated', onUpdated);
    try {
      const { wrapper } = await mountRadar();

      // First click opens overflow menu -> remove opens inline confirmation gate without calling delete API
      await wrapper.get('[data-test="creator-actions-menu-btn"]').trigger('click');
      await wrapper.get('[data-test="remove-subscription-btn"]').trigger('click');
      expect(apiMocks.deleteUpstreamSubscription).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="confirm-remove-subscription-btn"]').exists()).toBe(true);

      // Clicking cancel dismisses confirmation without deleting
      await wrapper.get('[data-test="cancel-remove-subscription-btn"]').trigger('click');
      expect(apiMocks.deleteUpstreamSubscription).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="creator-actions-menu-btn"]').exists()).toBe(true);

      // Re-open menu and explicitly confirm removal
      await wrapper.get('[data-test="creator-actions-menu-btn"]').trigger('click');
      await wrapper.get('[data-test="remove-subscription-btn"]').trigger('click');
      apiMocks.fetchUpstreamOverview.mockResolvedValueOnce({ items: [] });
      await wrapper.get('[data-test="confirm-remove-subscription-btn"]').trigger('click');
      await flushPromises();

      expect(apiMocks.deleteUpstreamSubscription).toHaveBeenCalledTimes(1);
      expect(apiMocks.deleteUpstreamSubscription).toHaveBeenCalledWith(1);
      expect(events.at(-1)).toEqual({ totalNetMissing: 0 });
      wrapper.unmount();
    } finally {
      window.removeEventListener('cosgallery:upstream-radar-updated', onUpdated);
    }
  });

  it('runs cold-start batch binding wizard with exact 1:1 pre-checked and ambiguous unchecked', async () => {
    const { wrapper } = await mountRadar();

    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-cold-start-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.previewUpstreamColdStart).toHaveBeenCalledWith('ecytt');

    const commitBtn = wrapper.get('[data-test="commit-cold-start-btn"]');
    expect(commitBtn.text()).toContain('1 位博主');
    await commitBtn.trigger('click');
    await flushPromises();

    expect(apiMocks.commitUpstreamBindings).toHaveBeenCalledWith('ecytt', [
      {
        wpPostId: 7010,
        creatorId: 22,
        collectionTitle: 'SynthBeta Cosplay写真合集 20套',
        declaredWorkCount: 20,
        categories: [2]
      }
    ]);
    wrapper.unmount();
  });

  it('paginates large netMissing lists (45 -> 30 per page), supports ignore/restore & manual candidate assignment', async () => {
    const fortyFiveMissing = Array.from({ length: 45 }, (_, idx) => ({
      entryId: 1000 + idx,
      entryKey: `ord:${45 - idx}`,
      sourceOrder: 45 - idx,
      sourceOrderLabel: `NO.${String(45 - idx).padStart(3, '0')}`,
      rawTitle: `NO.${String(45 - idx).padStart(3, '0')} 缺失作品${idx + 1} [20P]`,
      cleanTitle: `缺失作品${idx + 1}`,
      mediaSummary: '20P',
      declaredImages: 20,
      declaredVideos: null,
      declaredBytes: null,
      orderCollision: false,
      firstSeenAt: '2026-12-09T08:00:00.000Z',
      lastSeenAt: '2026-12-09T08:00:00.000Z',
      ignoredAt: null,
      ignoredReason: null,
      bucket: 'net_missing' as const,
      subKind: null,
      canOneClickConfirm: false,
      reason: '新增待补',
      recommendedLocalWorkId: null,
      legacyCostuanCoMigrationCount: 0,
      candidates: [],
      collectionUrl: 'https://upstream-wp.example/7001.html'
    }));

    const fortyFiveRec = {
      source: 'ecytt',
      subscriptionId: 1,
      creatorId: 11,
      creatorName: 'SynthAlpha',
      localWorkCount: 10,
      trackingGroup: 'owned' as const,
      sourceCollectionId: 'post:7001',
      wpPostId: 7001,
      collectionTitle: 'SynthAlpha 合集',
      declaredWorkCount: 46,
      collectionUrl: 'https://upstream-wp.example/7001.html',
      lastModifiedGmt: '2026-12-08T10:00:00',
      lastUpdateNote: null,
      lastSyncedAt: '2026-12-09T08:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: {
        totalActiveEntries: 46,
        confirmedSatisfied: 0,
        likelyOwnedUnaccepted: 1,
        likelyOwnedConfirmable: 0,
        likelyOwnedOtherSourceOnly: 0,
        likelyOwnedAmbiguous: 1,
        netMissing: 45,
        ignored: 0,
        totalLegacyCostuanCoMigrations: 0
      },
      buckets: {
        netMissing: fortyFiveMissing,
        likelyOwnedUnaccepted: [
          {
            entryId: 2001,
            entryKey: 'ord:99',
            sourceOrder: 99,
            sourceOrderLabel: 'NO.099',
            rawTitle: 'NO.099 变体标题',
            cleanTitle: '变体标题',
            mediaSummary: '20P',
            declaredImages: 20,
            declaredVideos: null,
            declaredBytes: null,
            orderCollision: false,
            firstSeenAt: '2026-12-09T08:00:00.000Z',
            lastSeenAt: '2026-12-09T08:00:00.000Z',
            bucket: 'likely_owned_unaccepted' as const,
            subKind: 'ambiguous_local_candidate' as const,
            canOneClickConfirm: false,
            reason: '命中本地去前缀/去编号变体候选',
            recommendedLocalWorkId: null,
            legacyCostuanCoMigrationCount: 0,
            candidates: [
              {
                workId: 50,
                workTitle: 'Prefix NO.099 变体标题',
                localWorkId: 501,
                folderName: 'Prefix NO.099 变体标题',
                postId: 500,
                resolvablePostId: 500,
                hasLiveMedia: true,
                canAssignDirectly: true,
                legacyCostuanCoMigrationCount: 0,
                hasActiveSiblingDownload: false,
                otherSourceNames: []
              }
            ],
            collectionUrl: 'https://upstream-wp.example/7001.html'
          }
        ],
        confirmedSatisfied: [],
        ignored: []
      }
    };
    apiMocks.fetchCreatorReconciliation.mockResolvedValue(fortyFiveRec);

    apiMocks.ignoreUpstreamEntries.mockResolvedValue({ ignoredCount: 1 });
    const { wrapper } = await mountRadar();

    // Default page size 30 -> only 30 rows rendered on page 1 instead of flooding 45 rows
    expect(wrapper.findAll('[data-test="net-missing-row"]')).toHaveLength(30);
    expect(wrapper.get('[data-test="entry-pagination"]').text()).toContain('第 1 / 2 页');

    await wrapper.get('[data-test="entry-next-page"]').trigger('click');
    expect(wrapper.findAll('[data-test="net-missing-row"]')).toHaveLength(15);

    // Search filters across all 45 entries cleanly
    await wrapper.get('[data-test="entry-search-input"]').setValue('缺失作品42');
    expect(wrapper.findAll('[data-test="net-missing-row"]')).toHaveLength(1);

    // Ignore single entry invokes ignoreUpstreamEntries
    await wrapper.get('[data-test="ignore-entry-1041"]').trigger('click');
    await flushPromises();
    expect(apiMocks.ignoreUpstreamEntries).toHaveBeenCalledWith(11, { source: 'ecytt', entryIds: [1041] });

    // Switch to Likely Owned -> P2-2 strict assertion: manual candidate direct assignment MUST exist & submit exact pair
    await wrapper.get('[data-test="entry-search-input"]').setValue('');
    await wrapper.get('[data-test="tab-likely-owned"]').trigger('click');
    const assignBtn = wrapper.get('[data-test="assign-candidate-2001-501"]');
    await assignBtn.trigger('click');
    await flushPromises();
    expect(apiMocks.confirmLegacyLocalCoverage).toHaveBeenCalledTimes(1);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[0]![0]).toBe(11);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[0]![1]).toMatchObject({
      source: 'ecytt',
      items: [{ entryId: 2001, localWorkId: 501 }]
    });
    wrapper.unmount();
  });

  it('P2-1: clamps entryPage back to page 1 when last-page mutation shrinks total items from 31 to 30', async () => {
    const makeEntries = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        entryId: 3000 + idx,
        entryKey: `ord:${count - idx}`,
        sourceOrder: count - idx,
        sourceOrderLabel: `NO.${String(count - idx).padStart(3, '0')}`,
        rawTitle: `NO.${String(count - idx).padStart(3, '0')} 作品${idx + 1} [20P]`,
        cleanTitle: `作品${idx + 1}`,
        mediaSummary: '20P',
        declaredImages: 20,
        declaredVideos: null,
        declaredBytes: null,
        orderCollision: false,
        firstSeenAt: '2026-12-09T08:00:00.000Z',
        lastSeenAt: '2026-12-09T08:00:00.000Z',
        ignoredAt: null,
        ignoredReason: null,
        bucket: 'net_missing' as const,
        subKind: null,
        canOneClickConfirm: false,
        reason: '新增待补',
        recommendedLocalWorkId: null,
        legacyCostuanCoMigrationCount: 0,
        candidates: [],
        collectionUrl: 'https://upstream-wp.example/7001.html'
      }));

    const buildRec = (count: number) => ({
      source: 'ecytt',
      subscriptionId: 1,
      creatorId: 11,
      creatorName: 'SynthAlpha',
      localWorkCount: 10,
      trackingGroup: 'owned' as const,
      sourceCollectionId: 'post:7001',
      wpPostId: 7001,
      collectionTitle: 'SynthAlpha 合集',
      declaredWorkCount: count,
      collectionUrl: 'https://upstream-wp.example/7001.html',
      lastModifiedGmt: '2026-12-08T10:00:00',
      lastUpdateNote: null,
      lastSyncedAt: '2026-12-09T08:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: {
        totalActiveEntries: count,
        confirmedSatisfied: 0,
        likelyOwnedUnaccepted: 0,
        likelyOwnedConfirmable: 0,
        likelyOwnedOtherSourceOnly: 0,
        likelyOwnedAmbiguous: 0,
        netMissing: count,
        ignored: 0,
        totalLegacyCostuanCoMigrations: 0
      },
      buckets: {
        netMissing: makeEntries(count),
        likelyOwnedUnaccepted: [],
        confirmedSatisfied: [],
        ignored: []
      }
    });

    apiMocks.fetchCreatorReconciliation
      .mockResolvedValueOnce(buildRec(31))
      .mockResolvedValueOnce(buildRec(30));
    apiMocks.ignoreUpstreamEntries.mockResolvedValue({ ignoredCount: 1 });

    const { wrapper } = await mountRadar();

    // Navigate to page 2 (contains only the 31st entry: entryId 3030)
    expect(wrapper.get('[data-test="entry-pagination"]').text()).toContain('第 1 / 2 页');
    await wrapper.get('[data-test="entry-next-page"]').trigger('click');
    expect(wrapper.findAll('[data-test="net-missing-row"]')).toHaveLength(1);

    // Ignore the single row on page 2 -> total shrinks 31 -> 30 -> MUST clamp back to page 1 and render all 30 rows!
    await wrapper.get('[data-test="ignore-entry-3030"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="entry-pagination"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="net-missing-row"]')).toHaveLength(30);
    wrapper.unmount();
  });

  it('separates owned vs 0-work roster tabs, batch-deletes roster subscriptions, and binds from reverse-lookup fuzzy suggestions', async () => {
    apiMocks.fetchUpstreamOverview.mockResolvedValueOnce({
      items: [
        {
          subscriptionId: 1,
          source: 'ecytt',
          creatorId: 11,
          creatorName: 'SynthOwned',
          preference: 'liked',
          localWorkCount: 20,
          trackingGroup: 'owned',
          sourceCollectionId: 'post:7001',
          wpPostId: 7001,
          collectionTitle: 'SynthOwned 合集',
          declaredWorkCount: 22,
          collectionUrl: 'https://upstream-wp.example/7001.html',
          lastModifiedGmt: '2026-12-09T09:00:00',
          lastUpdateNote: null,
          lastSyncedAt: '2026-12-09T09:00:00.000Z',
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          counts: {
            totalActiveEntries: 22,
            confirmedSatisfied: 20,
            likelyOwnedUnaccepted: 0,
            likelyOwnedConfirmable: 0,
            likelyOwnedOtherSourceOnly: 0,
            likelyOwnedAmbiguous: 0,
            netMissing: 2,
            ignored: 0,
            totalLegacyCostuanCoMigrations: 0
          }
        },
        {
          subscriptionId: 2,
          source: 'ecytt',
          creatorId: 12,
          creatorName: 'SynthRosterZero',
          preference: 'kept',
          localWorkCount: 0,
          trackingGroup: 'roster_only',
          sourceCollectionId: 'post:7002',
          wpPostId: 7002,
          collectionTitle: 'SynthRosterZero 合集',
          declaredWorkCount: 400,
          collectionUrl: 'https://upstream-wp.example/7002.html',
          lastModifiedGmt: '2025-12-01T00:00:00',
          lastUpdateNote: null,
          lastSyncedAt: '2026-12-09T09:00:00.000Z',
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          counts: {
            totalActiveEntries: 400,
            confirmedSatisfied: 0,
            likelyOwnedUnaccepted: 0,
            likelyOwnedConfirmable: 0,
            likelyOwnedOtherSourceOnly: 0,
            likelyOwnedAmbiguous: 0,
            netMissing: 400,
            ignored: 0,
            totalLegacyCostuanCoMigrations: 0
          }
        }
      ]
    });
    apiMocks.batchDeleteUpstreamSubscriptions.mockResolvedValue({ deletedCount: 1, cleanedEmptyCollectionCount: 1 });
    apiMocks.previewUpstreamColdStart.mockResolvedValueOnce({
      source: 'ecytt',
      resolvedDomain: 'upstream-wp.example',
      pagesFetched: 2,
      totalIndexPosts: 1,
      exactUniqueCount: 0,
      exactUniqueOwnedCount: 0,
      exactUniqueRosterOnlyCount: 0,
      ambiguousCount: 0,
      unmatchedCount: 1,
      alreadyBoundCount: 0,
      totalOwnedCreators: 2,
      boundOwnedCreatorsCount: 1,
      unboundOwnedCreatorsCount: 1,
      unboundOwnedWithSuggestionsCount: 1,
      items: [
        {
          wpPostId: 7099,
          sourceCollectionId: 'post:7099',
          title: 'SynthFuzzyStar Cosplay写真合集 10套',
          modifiedGmt: '2026-12-08T10:00:00',
          categories: [2],
          primaryName: 'SynthFuzzyStar',
          aliases: [],
          declaredWorkCount: 10,
          collectionUrl: 'https://upstream-wp.example/7099.html',
          alreadyBound: false,
          boundCreatorId: null,
          boundCreatorName: null,
          confidence: 'unmatched',
          defaultSelected: false,
          recommendedCreatorId: null,
          recommendedLocalWorkCount: 0,
          isRosterOnly: false,
          candidates: []
        }
      ],
      unboundOwnedCreators: [
        {
          creatorId: 33,
          canonicalName: 'SynthFuzzy',
          aliases: [],
          preference: 'liked',
          localWorkCount: 12,
          suggestions: [
            {
              wpPostId: 7099,
              sourceCollectionId: 'post:7099',
              title: 'SynthFuzzyStar Cosplay写真合集 10套',
              primaryName: 'SynthFuzzyStar',
              aliases: [],
              declaredWorkCount: 10,
              categories: [2],
              collectionUrl: 'https://upstream-wp.example/7099.html',
              score: 0.88,
              matchKind: 'substring',
              reason: '名称/别名包含命中（待人工核对）'
            }
          ]
        }
      ]
    });

    const { wrapper } = await mountRadar();

    // Owned tab active by default; net-missing card excludes the 400 roster-only noise!
    expect(wrapper.get('[data-test="metric-net-missing"]').text()).toContain('2');
    expect(wrapper.find('[data-test="creator-row-11"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="creator-row-12"]').exists()).toBe(false);

    // Switch to 0-work roster tab & batch remove with 2-step confirmation
    await wrapper.get('[data-test="group-tab-roster"]').trigger('click');
    expect(wrapper.find('[data-test="creator-row-12"]').exists()).toBe(true);
    await wrapper.get('[data-test="batch-remove-roster-btn"]').trigger('click');
    await wrapper.get('[data-test="confirm-batch-remove-roster-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.batchDeleteUpstreamSubscriptions).toHaveBeenCalledWith([2]);

    // Open cold-start wizard -> switch to Local Reverse-Lookup tab -> fuzzy suggestion is UNCHECKED by default
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-cold-start-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="cold-start-tab-reverse"]').trigger('click');
    const revCheck = wrapper.get('[data-test="reverse-check-33"]');
    expect((revCheck.element as HTMLInputElement).checked).toBe(false);

    // Manually check & commit fuzzy reverse-lookup binding
    await revCheck.setValue(true);
    await wrapper.get('[data-test="commit-cold-start-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.commitUpstreamBindings).toHaveBeenCalledWith('ecytt', [
      {
        wpPostId: 7099,
        creatorId: 33,
        collectionTitle: 'SynthFuzzyStar Cosplay写真合集 10套',
        declaredWorkCount: 10,
        categories: [2]
      }
    ]);
    wrapper.unmount();
  });

  it('Matching v2 UX: displays side-by-side P/V and corroborated badge, keeps manual checkboxes unchecked by default, blocks duplicate localWorkId, and batches manual confirmation (>500 chunked)', async () => {
    const buildManualRec = (entries: Array<{ entryId: number; ord: number; title: string; localWorkId: number; workId: number; corroborated: boolean }>) => ({
      source: 'ecytt',
      subscriptionId: 1,
      creatorId: 11,
      creatorName: 'SynthAlpha',
      localWorkCount: 520,
      trackingGroup: 'owned' as const,
      sourceCollectionId: 'post:7001',
      wpPostId: 7001,
      collectionTitle: 'SynthAlpha 合集',
      declaredWorkCount: entries.length,
      collectionUrl: 'https://upstream-wp.example/7001.html',
      lastModifiedGmt: '2026-12-10T08:00:00',
      lastUpdateNote: null,
      lastSyncedAt: '2026-12-10T08:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: {
        totalActiveEntries: entries.length,
        confirmedSatisfied: 0,
        likelyOwnedUnaccepted: entries.length,
        likelyOwnedConfirmable: 0,
        likelyOwnedOtherSourceOnly: 0,
        likelyOwnedAmbiguous: entries.length,
        netMissing: 0,
        ignored: 0,
        totalLegacyCostuanCoMigrations: 0
      },
      buckets: {
        netMissing: [],
        likelyOwnedUnaccepted: entries.map((e) => ({
          entryId: e.entryId,
          entryKey: `ord:${e.ord}`,
          sourceOrder: e.ord,
          sourceOrderLabel: `NO.${String(e.ord).padStart(3, '0')}`,
          rawTitle: `NO.${String(e.ord).padStart(3, '0')} ${e.title} [119P 1V]`,
          cleanTitle: e.title,
          mediaSummary: '119P 1V',
          declaredImages: 119,
          declaredVideos: 1,
          declaredBytes: null,
          orderCollision: false,
          firstSeenAt: '2026-12-10T08:00:00.000Z',
          lastSeenAt: '2026-12-10T08:00:00.000Z',
          ignoredAt: null,
          ignoredReason: null,
          bucket: 'likely_owned_unaccepted' as const,
          subKind: 'ambiguous_local_candidate' as const,
          canOneClickConfirm: false,
          reason: '命中规范化标题变体（年月/简繁/符号/尾标归一），请人工核对后按需确认归属',
          recommendedLocalWorkId: null,
          legacyCostuanCoMigrationCount: 0,
          candidates: [
            {
              workId: e.workId,
              workTitle: e.title,
              localWorkId: e.localWorkId,
              folderName: e.title,
              postId: e.workId,
              resolvablePostId: e.workId,
              hasLiveMedia: true,
              canAssignDirectly: true,
              localImageCount: 119,
              localVideoCount: 1,
              mediaCountCorroborated: e.corroborated,
              legacyCostuanCoMigrationCount: 0,
              hasActiveSiblingDownload: false,
              otherSourceNames: []
            }
          ],
          collectionUrl: 'https://upstream-wp.example/7001.html'
        })),
        confirmedSatisfied: [],
        ignored: []
      }
    });

    // Scenario A: 3 manual entries where #4001 & #4002 point to duplicate localWorkId 9001, and #4003 points to 9002
    apiMocks.fetchCreatorReconciliation.mockResolvedValue(
      buildManualRec([
        { entryId: 4001, ord: 1, title: '主题甲', localWorkId: 9001, workId: 801, corroborated: true },
        { entryId: 4002, ord: 2, title: '主题甲重映', localWorkId: 9001, workId: 801, corroborated: true },
        { entryId: 4003, ord: 3, title: '主题乙', localWorkId: 9002, workId: 802, corroborated: false }
      ])
    );

    const { wrapper } = await mountRadar();
    await wrapper.get('[data-test="tab-likely-owned"]').trigger('click');

    // Side-by-side P/V and corroborated green badge rendered
    expect(wrapper.get('[data-test="entry-media-4001"]').text()).toContain('119P 1V');
    expect(wrapper.get('[data-test="candidate-local-media-4001-801"]').text()).toContain('本地 119P 1V');
    expect(wrapper.find('[data-test="candidate-media-corroborated-4001-801"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="candidate-media-corroborated-4003-802"]').exists()).toBe(false);

    // ALL manual checkboxes MUST be UNCHECKED by default!
    expect((wrapper.get('[data-test="manual-select-4001"]').element as HTMLInputElement).checked).toBe(false);
    expect((wrapper.get('[data-test="manual-select-4002"]').element as HTMLInputElement).checked).toBe(false);
    expect((wrapper.get('[data-test="manual-select-4003"]').element as HTMLInputElement).checked).toBe(false);
    expect((wrapper.get('[data-test="confirm-manual-batch-btn"]').element as HTMLButtonElement).disabled).toBe(true);

    // Click "勾选当前筛选中的唯一候选" -> selects all 3, immediately flags duplicate localWorkId #9001 conflict!
    await wrapper.get('[data-test="select-filtered-manual-btn"]').trigger('click');
    expect(wrapper.get('[data-test="manual-duplicate-conflict-warning"]').text()).toContain('#9001');

    // Submitting while duplicate localWorkId is selected MUST block request and show error!
    await wrapper.get('[data-test="confirm-manual-batch-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.confirmLegacyLocalCoverage).not.toHaveBeenCalled();
    expect(wrapper.get('[data-test="radar-error"]').text()).toContain('#9001');

    // Uncheck duplicate #4002 -> conflict clears -> batch submit sends exact {4001->9001, 4003->9002}!
    await wrapper.get('[data-test="manual-select-4002"]').setValue(false);
    expect(wrapper.find('[data-test="manual-duplicate-conflict-warning"]').exists()).toBe(false);
    await wrapper.get('[data-test="confirm-manual-batch-btn"]').trigger('click');
    await flushPromises();

    expect(apiMocks.confirmLegacyLocalCoverage).toHaveBeenCalledTimes(1);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[0]![0]).toBe(11);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[0]![1]).toMatchObject({
      source: 'ecytt',
      items: [
        { entryId: 4001, localWorkId: 9001 },
        { entryId: 4003, localWorkId: 9002 }
      ]
    });
    wrapper.unmount();

    // Scenario B: >500 unique manual candidates auto-chunks into 500 + 5 calls with distinct requestKeys
    vi.clearAllMocks();
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        {
          source: 'ecytt',
          adapterKind: 'wordpress-zibll',
          displayName: 'ecytt',
          enabled: true,
          mirrorDomains: ['upstream-wp.example'],
          activeDomain: 'upstream-wp.example',
          categorySlugs: ['cosplay-gallery'],
          excludedCategoryIds: [10],
          syncIntervalMinutes: 720,
          cursorModifiedGmt: null,
          lastSyncedAt: null,
          lastSyncStatus: 'ok',
          lastSyncError: null,
          subscriptionCount: 1,
          circuitOpenCount: 0
        }
      ]
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        {
          subscriptionId: 1,
          source: 'ecytt',
          creatorId: 11,
          creatorName: 'SynthAlpha',
          preference: 'liked',
          localWorkCount: 520,
          trackingGroup: 'owned',
          sourceCollectionId: 'post:7001',
          wpPostId: 7001,
          collectionTitle: 'SynthAlpha 合集',
          declaredWorkCount: 505,
          collectionUrl: 'https://upstream-wp.example/7001.html',
          lastModifiedGmt: '2026-12-10T08:00:00',
          lastUpdateNote: null,
          lastSyncedAt: '2026-12-10T08:00:00.000Z',
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          counts: {
            totalActiveEntries: 505,
            confirmedSatisfied: 0,
            likelyOwnedUnaccepted: 505,
            likelyOwnedConfirmable: 0,
            likelyOwnedOtherSourceOnly: 0,
            likelyOwnedAmbiguous: 505,
            netMissing: 0,
            ignored: 0,
            totalLegacyCostuanCoMigrations: 0
          }
        }
      ]
    });
    const bigEntries = Array.from({ length: 505 }, (_, i) => ({
      entryId: 6000 + i,
      ord: i + 1,
      title: `大批量作品${i + 1}`,
      localWorkId: 10000 + i,
      workId: 20000 + i,
      corroborated: true
    }));
    apiMocks.fetchCreatorReconciliation.mockResolvedValue(buildManualRec(bigEntries));
    apiMocks.confirmLegacyLocalCoverage.mockImplementation(async (_cid, payload) => ({
      source: 'ecytt',
      creatorId: 11,
      requestKey: payload.requestKey,
      confirmedCount: payload.items.length,
      attachedPostCount: 0,
      coMigratedSiblingCount: 0,
      coMigratedSourceWorkIds: [],
      skippedAlreadyFulfilled: 0
    }));

    const { wrapper: wrapperBig } = await mountRadar();
    await wrapperBig.get('[data-test="tab-likely-owned"]').trigger('click');
    await wrapperBig.get('[data-test="select-filtered-manual-btn"]').trigger('click');
    await wrapperBig.get('[data-test="confirm-manual-batch-btn"]').trigger('click');
    await flushPromises();

    expect(apiMocks.confirmLegacyLocalCoverage).toHaveBeenCalledTimes(2);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[0]![1].items).toHaveLength(500);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[1]![1].items).toHaveLength(5);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[0]![1].requestKey).not.toBe(
      apiMocks.confirmLegacyLocalCoverage.mock.calls[1]![1].requestKey
    );
    expect(wrapperBig.get('[data-test="radar-notice"]').text()).toContain('505 条');
    expect(wrapperBig.get('[data-test="radar-notice"]').text()).toContain('分 2 批');
    wrapperBig.unmount();
  });

  it('Matching v2.2 UX: displays formatted local bytes and upstream byte fallback alongside media badges for Tier 6 fingerprint entries', async () => {
    const MiB = 1024 * 1024;
    apiMocks.fetchCreatorReconciliation.mockResolvedValueOnce({
      source: 'ecytt',
      subscriptionId: 1,
      creatorId: 11,
      creatorName: 'SynthAlpha',
      localWorkCount: 10,
      trackingGroup: 'owned',
      sourceCollectionId: 'post:7001',
      wpPostId: 7001,
      collectionTitle: 'SynthAlpha 合集',
      declaredWorkCount: 1,
      collectionUrl: 'https://upstream-wp.example/7001.html',
      lastModifiedGmt: '2026-12-10T08:00:00',
      lastUpdateNote: null,
      lastSyncedAt: '2026-12-10T08:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: {
        totalActiveEntries: 1,
        confirmedSatisfied: 0,
        likelyOwnedUnaccepted: 1,
        likelyOwnedConfirmable: 0,
        likelyOwnedOtherSourceOnly: 0,
        likelyOwnedAmbiguous: 1,
        netMissing: 0,
        ignored: 0,
        totalLegacyCostuanCoMigrations: 0
      },
      buckets: {
        netMissing: [],
        likelyOwnedUnaccepted: [
          {
            entryId: 5001,
            entryKey: 'ord:1',
            sourceOrder: 1,
            sourceOrderLabel: 'NO.001',
            rawTitle: 'NO.001 来源未提供标题 [30P 138MB]',
            cleanTitle: '来源未提供标题',
            mediaSummary: null,
            declaredImages: 30,
            declaredVideos: null,
            declaredBytes: 138 * MiB,
            orderCollision: false,
            firstSeenAt: '2026-12-10T08:00:00.000Z',
            lastSeenAt: '2026-12-10T08:00:00.000Z',
            ignoredAt: null,
            ignoredReason: null,
            bucket: 'likely_owned_unaccepted',
            subKind: 'ambiguous_local_candidate',
            canOneClickConfirm: false,
            reason: '命中同博主精确媒体与体积指纹（跨站同包异名/无标题），请人工核对后确认归属',
            recommendedLocalWorkId: null,
            legacyCostuanCoMigrationCount: 0,
            candidates: [
              {
                workId: 901,
                workTitle: '本地原名作品',
                localWorkId: 9901,
                folderName: '本地原名作品',
                postId: 901,
                resolvablePostId: 901,
                hasLiveMedia: true,
                canAssignDirectly: true,
                localImageCount: 30,
                localVideoCount: 0,
                localTotalBytes: 138 * MiB,
                mediaCountCorroborated: true,
                mediaBytesCorroborated: true,
                legacyCostuanCoMigrationCount: 0,
                hasActiveSiblingDownload: false,
                otherSourceNames: []
              }
            ],
            collectionUrl: 'https://upstream-wp.example/7001.html'
          }
        ],
        confirmedSatisfied: [],
        ignored: []
      }
    });

    const { wrapper } = await mountRadar();
    await wrapper.get('[data-test="tab-likely-owned"]').trigger('click');

    // Upstream side falls back to P + formatted bytes when mediaSummary is null
    expect(wrapper.get('[data-test="entry-media-5001"]').text()).toContain('30P · 138MB');
    // Local candidate side renders formatted bytes alongside P count and green bytes-corroborated badge
    expect(wrapper.get('[data-test="candidate-local-media-5001-901"]').text()).toContain('本地 30P · 138MB');
    expect(wrapper.find('[data-test="candidate-media-corroborated-5001-901"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="candidate-bytes-corroborated-5001-901"]').exists()).toBe(true);
    // Tier 6 manual-review checkbox stays unchecked by default
    expect((wrapper.get('[data-test="manual-select-5001"]').element as HTMLInputElement).checked).toBe(false);
    wrapper.unmount();
  });

  it('Global backlog drawer: Tab 1 HWM preview/uncheck/cleanup/restore, Tab 2 Tier 0 progress & partial failure, Tab 3 unchecked-by-default manual batch confirm', async () => {
    const MiB = 1024 * 1024;
    const basePreview = {
      source: 'ecytt',
      hwmCleanup: {
        totalHistoricalEntries: 15,
        totalPreservedNewEntries: 4,
        creatorsCount: 2,
        hwmAlreadyIgnoredCount: 6,
        creators: [
          {
            creatorId: 11,
            creatorName: 'SynthAlpha',
            localWorkCount: 40,
            reliableHighWaterMark: 80,
            historicalCount: 10,
            preservedNewCount: 2,
            hwmAlreadyIgnoredCount: 6,
            sampleHistoricalTitles: ['NO.010 早期旧账甲', 'NO.060 中期旧账乙']
          },
          {
            creatorId: 12,
            creatorName: 'SynthBeta',
            localWorkCount: 25,
            reliableHighWaterMark: 45,
            historicalCount: 5,
            preservedNewCount: 2,
            hwmAlreadyIgnoredCount: 0,
            sampleHistoricalTitles: ['NO.009 贝塔旧账']
          }
        ]
      },
      tier0Confirm: {
        totalConfirmableEntries: 3,
        totalCoMigrationCount: 1,
        creatorsCount: 2,
        creators: [
          {
            creatorId: 11,
            creatorName: 'SynthAlpha',
            confirmableCount: 2,
            coMigrationCount: 1,
            items: [
              { entryId: 101, localWorkId: 501 },
              { entryId: 102, localWorkId: 502 }
            ]
          },
          {
            creatorId: 12,
            creatorName: 'SynthBeta',
            confirmableCount: 1,
            coMigrationCount: 0,
            items: [{ entryId: 201, localWorkId: 601 }]
          }
        ]
      },
      highConfidenceManual: {
        totalEntries: 2,
        totalCoMigrationCount: 1,
        creatorsCount: 2,
        creators: [
          {
            creatorId: 11,
            creatorName: 'SynthAlpha',
            entries: [
              {
                entryId: 301,
                sourceOrderLabel: 'NO.080',
                cleanTitle: '星穹秘境',
                mediaSummary: '40P 200MB',
                declaredImages: 40,
                declaredVideos: null,
                declaredBytes: 200 * MiB,
                localWorkId: 701,
                workId: 801,
                workTitle: '星穹秘境！',
                localImageCount: 40,
                localVideoCount: 0,
                localTotalBytes: 200 * MiB,
                legacyCostuanCoMigrationCount: 1,
                reason: '命中规范化标题变体'
              }
            ]
          },
          {
            creatorId: 12,
            creatorName: 'SynthBeta',
            entries: [
              {
                entryId: 302,
                sourceOrderLabel: 'NO.033',
                cleanTitle: '月色回廊',
                mediaSummary: '30P 150MB',
                declaredImages: 30,
                declaredVideos: null,
                declaredBytes: 150 * MiB,
                localWorkId: 702,
                workId: 802,
                workTitle: '月色回廊 精选',
                localImageCount: 30,
                localVideoCount: 0,
                localTotalBytes: 150 * MiB,
                legacyCostuanCoMigrationCount: 0,
                reason: '命中语义词元交集'
              }
            ]
          }
        ]
      }
    };

    apiMocks.fetchUpstreamBacklogPreview.mockResolvedValue(basePreview);
    apiMocks.ignoreUpstreamHistoricalBacklog.mockResolvedValue({
      affectedCreators: 1,
      ignoredCount: 10,
      preservedNewCount: 2
    });
    apiMocks.restoreUpstreamHistoricalBacklog.mockResolvedValue({
      affectedCreators: 1,
      restoredCount: 6
    });
    apiMocks.confirmLegacyLocalCoverage
      .mockResolvedValueOnce({
        source: 'ecytt',
        creatorId: 11,
        requestKey: 'k1',
        confirmedCount: 2,
        attachedPostCount: 1,
        coMigratedSiblingCount: 1,
        coMigratedSourceWorkIds: [901],
        skippedAlreadyFulfilled: 0
      })
      .mockResolvedValueOnce({
        source: 'ecytt',
        creatorId: 12,
        requestKey: 'k2',
        confirmedCount: 1,
        attachedPostCount: 0,
        coMigratedSiblingCount: 0,
        coMigratedSourceWorkIds: [],
        skippedAlreadyFulfilled: 0
      })
      .mockResolvedValueOnce({
        source: 'ecytt',
        creatorId: 11,
        requestKey: 'k3',
        confirmedCount: 1,
        attachedPostCount: 0,
        coMigratedSiblingCount: 1,
        coMigratedSourceWorkIds: [902],
        skippedAlreadyFulfilled: 0
      })
      .mockResolvedValueOnce({
        source: 'ecytt',
        creatorId: 12,
        requestKey: 'k4',
        confirmedCount: 1,
        attachedPostCount: 0,
        coMigratedSiblingCount: 0,
        coMigratedSourceWorkIds: [],
        skippedAlreadyFulfilled: 0
      });

    const { wrapper } = await mountRadar();

    // Open global backlog modal via maintenance menu -> Tab 1 HWM cleanup
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-global-backlog-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.fetchUpstreamBacklogPreview).toHaveBeenCalledWith('ecytt');
    expect(wrapper.find('[data-test="global-backlog-panel"]').exists()).toBe(true);

    // Both creators with historicalCount > 0 are checked by default; uncheck creator 12
    const chk11 = wrapper.get('[data-test="backlog-hwm-check-11"]').element as HTMLInputElement;
    const chk12 = wrapper.get('[data-test="backlog-hwm-check-12"]').element as HTMLInputElement;
    expect(chk11.checked).toBe(true);
    expect(chk12.checked).toBe(true);
    await wrapper.get('[data-test="backlog-hwm-check-12"]').setValue(false);

    // Execute HWM cleanup -> only creator 11 sent with maxOrderByCreatorId clamp
    await wrapper.get('[data-test="backlog-hwm-execute-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.ignoreUpstreamHistoricalBacklog).toHaveBeenCalledWith('ecytt', {
      creatorIds: [11],
      maxOrderByCreatorId: { '11': 80 }
    });
    expect(wrapper.get('[data-test="radar-notice"]').text()).toContain('已忽略 1 位博主的 10 条历史旧账');
    expect(wrapper.get('[data-test="global-backlog-panel"] [data-test="modal-shell-notice"]').text()).toContain(
      '已忽略 1 位博主的 10 条历史旧账'
    );

    // One-click restore button is visible (hwmAlreadyIgnoredCount > 0) and calls restore API
    await wrapper.get('[data-test="backlog-hwm-restore-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.restoreUpstreamHistoricalBacklog).toHaveBeenCalledWith('ecytt', {});
    expect(wrapper.get('[data-test="radar-notice"]').text()).toContain('已撤销 1 位博主的 6 条历史旧账清理记录');

    // Tab 2: Global Tier 0 batch confirm with sequential per-creator progress
    await wrapper.get('[data-test="backlog-tab-tier0"]').trigger('click');
    expect((wrapper.get('[data-test="backlog-tier0-check-11"]').element as HTMLInputElement).checked).toBe(true);
    expect((wrapper.get('[data-test="backlog-tier0-check-12"]').element as HTMLInputElement).checked).toBe(true);
    await wrapper.get('[data-test="backlog-tier0-execute-btn"]').trigger('click');
    await flushPromises();

    expect(apiMocks.confirmLegacyLocalCoverage).toHaveBeenCalledTimes(2);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[0]![0]).toBe(11);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[0]![1].items).toEqual([
      { entryId: 101, localWorkId: 501 },
      { entryId: 102, localWorkId: 502 }
    ]);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[1]![0]).toBe(12);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[1]![1].items).toEqual([{ entryId: 201, localWorkId: 601 }]);
    expect(wrapper.get('[data-test="backlog-progress-banner"]').text()).toContain('已完成 2 / 2 位博主，累计签认 3 条');

    // Tab 3: Double-corroborated manual review — STRICTLY unchecked by default!
    await wrapper.get('[data-test="backlog-tab-manual"]').trigger('click');
    expect((wrapper.get('[data-test="backlog-manual-check-301"]').element as HTMLInputElement).checked).toBe(false);
    expect((wrapper.get('[data-test="backlog-manual-check-302"]').element as HTMLInputElement).checked).toBe(false);
    expect((wrapper.get('[data-test="backlog-manual-execute-btn"]').element as HTMLButtonElement).disabled).toBe(true);

    // Select filtered entries -> confirm sequentially per creator
    await wrapper.get('[data-test="backlog-manual-select-filtered-btn"]').trigger('click');
    expect((wrapper.get('[data-test="backlog-manual-check-301"]').element as HTMLInputElement).checked).toBe(true);
    expect((wrapper.get('[data-test="backlog-manual-check-302"]').element as HTMLInputElement).checked).toBe(true);
    await wrapper.get('[data-test="backlog-manual-execute-btn"]').trigger('click');
    await flushPromises();

    expect(apiMocks.confirmLegacyLocalCoverage).toHaveBeenCalledTimes(4);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[2]![0]).toBe(11);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[2]![1].items).toEqual([{ entryId: 301, localWorkId: 701 }]);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[3]![0]).toBe(12);
    expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[3]![1].items).toEqual([{ entryId: 302, localWorkId: 702 }]);

    // Partial failure test on Tab 2: creator 11 succeeds, creator 12 fails -> error preserved after refresh!
    apiMocks.confirmLegacyLocalCoverage.mockReset();
    apiMocks.confirmLegacyLocalCoverage
      .mockResolvedValueOnce({
        source: 'ecytt',
        creatorId: 11,
        requestKey: 'pf1',
        confirmedCount: 2,
        attachedPostCount: 0,
        coMigratedSiblingCount: 0,
        coMigratedSourceWorkIds: [],
        skippedAlreadyFulfilled: 0
      })
      .mockRejectedValueOnce(new Error('目标存储卷暂时离线'));

    await wrapper.get('[data-test="backlog-tab-tier0"]').trigger('click');
    await wrapper.get('[data-test="backlog-tier0-execute-btn"]').trigger('click');
    await flushPromises();
    const errText = wrapper.get('[data-test="radar-error"]').text();
    expect(errText).toContain('已完成 1 / 2 位博主');
    expect(errText).toContain('SynthBeta');
    expect(errText).toContain('目标存储卷暂时离线');
    expect(wrapper.get('[data-test="global-backlog-panel"] [data-test="modal-shell-error"]').text()).toContain(
      '目标存储卷暂时离线'
    );

    wrapper.unmount();
  });

  it('Single-creator net-missing HWM badges and ignoreBeforeOrder shortcut actions', async () => {
    apiMocks.fetchCreatorReconciliation.mockResolvedValueOnce({
      source: 'ecytt',
      subscriptionId: 1,
      creatorId: 11,
      creatorName: 'SynthAlpha',
      localWorkCount: 30,
      trackingGroup: 'owned',
      sourceCollectionId: 'post:7001',
      wpPostId: 7001,
      collectionTitle: 'SynthAlpha 合集',
      declaredWorkCount: 60,
      collectionUrl: 'https://upstream-wp.example/7001.html',
      lastModifiedGmt: '2026-12-10T08:00:00',
      lastUpdateNote: null,
      lastSyncedAt: '2026-12-10T08:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: {
        totalActiveEntries: 2,
        confirmedSatisfied: 0,
        likelyOwnedUnaccepted: 0,
        likelyOwnedConfirmable: 0,
        likelyOwnedOtherSourceOnly: 0,
        likelyOwnedAmbiguous: 0,
        netMissing: 2,
        ignored: 0,
        totalLegacyCostuanCoMigrations: 0,
        reliableHighWaterMark: 50,
        netMissingHistoricalCount: 1,
        netMissingNewCount: 1,
        hwmIgnoredCount: 0
      },
      buckets: {
        netMissing: [
          {
            entryId: 6001,
            entryKey: 'ord:55',
            sourceOrder: 55,
            sourceOrderLabel: 'NO.055',
            rawTitle: 'NO.055 最新套图',
            cleanTitle: '最新套图',
            mediaSummary: '40P',
            declaredImages: 40,
            declaredVideos: null,
            declaredBytes: null,
            orderCollision: false,
            firstSeenAt: '2026-12-10T08:00:00.000Z',
            lastSeenAt: '2026-12-10T08:00:00.000Z',
            ignoredAt: null,
            ignoredReason: null,
            bucket: 'net_missing',
            subKind: null,
            canOneClickConfirm: false,
            reason: '新增待补',
            recommendedLocalWorkId: null,
            legacyCostuanCoMigrationCount: 0,
            candidates: [],
            collectionUrl: 'https://upstream-wp.example/7001.html'
          },
          {
            entryId: 6002,
            entryKey: 'ord:20',
            sourceOrder: 20,
            sourceOrderLabel: 'NO.020',
            rawTitle: 'NO.020 早期旧缺口',
            cleanTitle: '早期旧缺口',
            mediaSummary: '30P',
            declaredImages: 30,
            declaredVideos: null,
            declaredBytes: null,
            orderCollision: false,
            firstSeenAt: '2026-12-10T08:00:00.000Z',
            lastSeenAt: '2026-12-10T08:00:00.000Z',
            ignoredAt: null,
            ignoredReason: null,
            bucket: 'net_missing',
            subKind: null,
            canOneClickConfirm: false,
            reason: '新增待补',
            recommendedLocalWorkId: null,
            legacyCostuanCoMigrationCount: 0,
            candidates: [],
            collectionUrl: 'https://upstream-wp.example/7001.html'
          }
        ],
        likelyOwnedUnaccepted: [],
        confirmedSatisfied: [],
        ignored: []
      }
    });
    apiMocks.ignoreUpstreamEntries.mockResolvedValue({ ignoredCount: 1 });

    const { wrapper } = await mountRadar();

    // New vs Historical badges rendered accurately against HWM=50
    expect(wrapper.get('[data-test="entry-hwm-badge-new-6001"]').text()).toContain('真新更');
    expect(wrapper.get('[data-test="entry-hwm-badge-historical-6002"]').text()).toContain('历史旧账 (<= NO.50)');

    // Baseline bar shortcut calls ignoreBeforeOrder=50
    const hwmBtn = wrapper.get('[data-test="ignore-before-hwm-btn"]');
    expect(hwmBtn.text()).toContain('仅忽略早于 NO.50 的历史旧账 (1 条)，保留 1 条真新更');
    await hwmBtn.trigger('click');
    await flushPromises();
    expect(apiMocks.ignoreUpstreamEntries).toHaveBeenCalledWith(11, {
      source: 'ecytt',
      ignoreBeforeOrder: 50
    });

    // Re-mount cleanly to test row-level "忽略此条及更早" button
    wrapper.unmount();
    apiMocks.ignoreUpstreamEntries.mockClear();
    apiMocks.fetchCreatorReconciliation.mockResolvedValueOnce({
      source: 'ecytt',
      subscriptionId: 1,
      creatorId: 11,
      creatorName: 'SynthAlpha',
      localWorkCount: 30,
      trackingGroup: 'owned',
      sourceCollectionId: 'post:7001',
      wpPostId: 7001,
      collectionTitle: 'SynthAlpha 合集',
      declaredWorkCount: 60,
      collectionUrl: 'https://upstream-wp.example/7001.html',
      lastModifiedGmt: '2026-12-10T08:00:00',
      lastUpdateNote: null,
      lastSyncedAt: '2026-12-10T08:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: {
        totalActiveEntries: 1,
        confirmedSatisfied: 0,
        likelyOwnedUnaccepted: 0,
        likelyOwnedConfirmable: 0,
        likelyOwnedOtherSourceOnly: 0,
        likelyOwnedAmbiguous: 0,
        netMissing: 1,
        ignored: 0,
        totalLegacyCostuanCoMigrations: 0,
        reliableHighWaterMark: 50,
        netMissingHistoricalCount: 1,
        netMissingNewCount: 0,
        hwmIgnoredCount: 0
      },
      buckets: {
        netMissing: [
          {
            entryId: 6002,
            entryKey: 'ord:20',
            sourceOrder: 20,
            sourceOrderLabel: 'NO.020',
            rawTitle: 'NO.020 早期旧缺口',
            cleanTitle: '早期旧缺口',
            mediaSummary: '30P',
            declaredImages: 30,
            declaredVideos: null,
            declaredBytes: null,
            orderCollision: false,
            firstSeenAt: '2026-12-10T08:00:00.000Z',
            lastSeenAt: '2026-12-10T08:00:00.000Z',
            ignoredAt: null,
            ignoredReason: null,
            bucket: 'net_missing',
            subKind: null,
            canOneClickConfirm: false,
            reason: '新增待补',
            recommendedLocalWorkId: null,
            legacyCostuanCoMigrationCount: 0,
            candidates: [],
            collectionUrl: 'https://upstream-wp.example/7001.html'
          }
        ],
        likelyOwnedUnaccepted: [],
        confirmedSatisfied: [],
        ignored: []
      }
    });

    const { wrapper: wrapper2 } = await mountRadar();
    await wrapper2.get('[data-test="entry-more-btn-6002"]').trigger('click');
    await wrapper2.get('[data-test="ignore-before-entry-6002"]').trigger('click');
    await flushPromises();
    expect(apiMocks.ignoreUpstreamEntries).toHaveBeenCalledWith(11, {
      source: 'ecytt',
      ignoreBeforeOrder: 20
    });
    wrapper2.unmount();
  });

  it('enqueues selected net-missing entries into an A-Slim staging batch, disables in-flight rows, and opens the staging/unpack drawer', async () => {
    apiMocks.fetchCreatorReconciliation.mockResolvedValueOnce({
      source: 'ecytt',
      subscriptionId: 1,
      creatorId: 11,
      creatorName: 'SynthAlpha',
      localWorkCount: 10,
      trackingGroup: 'owned',
      sourceCollectionId: 'post:7001',
      wpPostId: 7001,
      collectionTitle: 'SynthAlpha 合集',
      declaredWorkCount: 12,
      collectionUrl: 'https://upstream-wp.example/7001.html',
      lastModifiedGmt: '2026-12-10T08:00:00',
      lastUpdateNote: null,
      lastSyncedAt: '2026-12-10T08:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: {
        totalActiveEntries: 2,
        confirmedSatisfied: 0,
        likelyOwnedUnaccepted: 0,
        likelyOwnedConfirmable: 0,
        likelyOwnedOtherSourceOnly: 0,
        likelyOwnedAmbiguous: 0,
        netMissing: 2,
        ignored: 0,
        totalLegacyCostuanCoMigrations: 0
      },
      buckets: {
        netMissing: [
          {
            entryId: 7001,
            entryKey: 'ord:291',
            sourceOrder: 291,
            sourceOrderLabel: 'NO.291',
            rawTitle: 'NO.291 新增作品',
            cleanTitle: '新增作品',
            mediaSummary: '30P',
            declaredImages: 30,
            declaredVideos: null,
            declaredBytes: null,
            orderCollision: false,
            firstSeenAt: '2026-12-10T08:00:00.000Z',
            lastSeenAt: '2026-12-10T08:00:00.000Z',
            ignoredAt: null,
            ignoredReason: null,
            bucket: 'net_missing',
            subKind: null,
            canOneClickConfirm: false,
            reason: '新增待补',
            recommendedLocalWorkId: null,
            legacyCostuanCoMigrationCount: 0,
            candidates: [],
            collectionUrl: 'https://upstream-wp.example/7001.html',
            stagingTaskId: null,
            stagingBatchId: null,
            stagingStatus: null,
            unpackJobId: null,
            unpackStatus: null
          },
          {
            entryId: 7002,
            entryKey: 'ord:292',
            sourceOrder: 292,
            sourceOrderLabel: 'NO.292',
            rawTitle: 'NO.292 已在途作品',
            cleanTitle: '已在途作品',
            mediaSummary: '25P',
            declaredImages: 25,
            declaredVideos: null,
            declaredBytes: null,
            orderCollision: false,
            firstSeenAt: '2026-12-10T08:00:00.000Z',
            lastSeenAt: '2026-12-10T08:00:00.000Z',
            ignoredAt: null,
            ignoredReason: null,
            bucket: 'net_missing',
            subKind: null,
            canOneClickConfirm: false,
            reason: '新增待补',
            recommendedLocalWorkId: null,
            legacyCostuanCoMigrationCount: 0,
            candidates: [],
            collectionUrl: 'https://upstream-wp.example/7001.html',
            stagingTaskId: 801,
            stagingBatchId: '2026-12-10-b01',
            stagingStatus: 'staged',
            unpackJobId: null,
            unpackStatus: null
          }
        ],
        likelyOwnedUnaccepted: [],
        confirmedSatisfied: [],
        ignored: []
      }
    });

    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [
        {
          id: '2026-12-11-active',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          maxCreators: 50,
          creatorCount: 2,
          status: 'staged',
          notes: null,
          createdAt: '2026-12-11T09:00:00.000Z',
          updatedAt: '2026-12-11T09:00:00.000Z',
          completedAt: null,
          counts: { total: 5, pending: 0, claimed: 0, staged: 3, downloaded: 0, unpacking: 0, unpacked: 2, ingested: 0, failed: 0, cancelled: 0 }
        },
        {
          id: '2026-12-11-fully-unpacked',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          maxCreators: 50,
          creatorCount: 2,
          status: 'staged',
          notes: null,
          createdAt: '2026-12-11T08:00:00.000Z',
          updatedAt: '2026-12-11T08:00:00.000Z',
          completedAt: null,
          counts: { total: 21, pending: 0, claimed: 0, staged: 0, downloaded: 0, unpacking: 0, unpacked: 21, ingested: 0, failed: 0, cancelled: 0 }
        }
      ]
    });

    const { wrapper, router } = await mountRadar();

    // Fully unpacked batch (pending+claimed+staged === 0) MUST be excluded from target batch selector
    const batchSelectText = wrapper.get('[data-test="target-staging-batch-select"]').text();
    expect(batchSelectText).toContain('2026-12-11-active');
    expect(batchSelectText).not.toContain('2026-12-11-fully-unpacked');
    expect(wrapper.find('[data-test="historical-backlog-banner"]').exists()).toBe(false);

    // Entry 7002 is already in-flight ('staged'), so its checkbox must be disabled
    expect((wrapper.get('[data-test="staging-check-7002"]').element as HTMLInputElement).disabled).toBe(true);
    expect((wrapper.get('[data-test="staging-check-7001"]').element as HTMLInputElement).disabled).toBe(false);

    await wrapper.get('[data-test="staging-check-7001"]').setValue(true);
    await wrapper.get('[data-test="enqueue-selected-staging-btn"]').trigger('click');
    await flushPromises();

    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenCalledWith({
      entryIds: [7001],
      source: 'ecytt'
    });

    // Keep batch handoff at the point of success, without a duplicate permanent shortcut.
    expect(wrapper.find('[data-test="staging-unpack-drawer"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="open-staging-unpack-btn"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="notice-copy-batch"]').exists()).toBe(true);
    await wrapper.get('[data-test="notice-goto-staging-link"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('upstream-staging');
    wrapper.unmount();
  });

  it('Round 1 P1-1: displays errors inside source-config and cold-start modals, clears stale feedback on open, and renders cold-start failure empty state with retry', async () => {
    apiMocks.updateUpstreamSource.mockRejectedValueOnce(new Error('镜像域名格式非法'));
    apiMocks.previewUpstreamColdStart
      .mockRejectedValueOnce(new Error('上游镜像连接超时'))
      .mockResolvedValueOnce({
        source: 'ecytt',
        resolvedDomain: 'upstream-wp.example',
        pagesFetched: 1,
        totalIndexPosts: 1,
        exactUniqueCount: 1,
        ambiguousCount: 0,
        unmatchedCount: 0,
        alreadyBoundCount: 0,
        items: [
          {
            wpPostId: 7020,
            sourceCollectionId: 'post:7020',
            title: 'SynthRecovered 合集 5套',
            modifiedGmt: '2026-12-10T10:00:00',
            categories: [2],
            primaryName: 'SynthRecovered',
            aliases: [],
            declaredWorkCount: 5,
            collectionUrl: 'https://upstream-wp.example/7020.html',
            alreadyBound: false,
            boundCreatorId: null,
            boundCreatorName: null,
            confidence: 'exact_unique',
            defaultSelected: true,
            recommendedCreatorId: 28,
            candidates: [{ creatorId: 28, canonicalName: 'SynthRecovered', localWorkCount: 5, matchedBy: 'canonical_name' }]
          }
        ]
      });

    const { wrapper } = await mountRadar();

    // Source config modal shows validation error inside modal body (role="alert")
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="toggle-config-btn"]').trigger('click');
    await wrapper.get('[data-test="save-config-btn"]').trigger('click');
    await flushPromises();

    const cfgError = wrapper.get('[data-test="source-config-panel"] [data-test="modal-shell-error"]');
    expect(cfgError.attributes('role')).toBe('alert');
    expect(cfgError.text()).toContain('镜像域名格式非法');

    // Closing config modal and opening cold-start clears stale config error first, then shows cold-start failure + retry empty state
    await wrapper.get('[data-test="close-source-config-btn"]').trigger('click');
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-cold-start-btn"]').trigger('click');
    await flushPromises();

    const coldErr = wrapper.get('[data-test="cold-start-panel"] [data-test="modal-shell-error"]');
    expect(coldErr.text()).toContain('上游镜像连接超时');
    expect(coldErr.text()).not.toContain('镜像域名格式非法');
    expect(wrapper.find('[data-test="cold-start-empty-state"]').exists()).toBe(true);

    // Clicking retry recovers the preview cleanly and clears error
    await wrapper.get('[data-test="cold-start-retry-scan-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="cold-start-empty-state"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="cold-start-panel"] [data-test="modal-shell-error"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="commit-cold-start-btn"]').text()).toContain('1 位博主');
    wrapper.unmount();
  });

  const peerSkipResult = {
    skippedPeerInFlightCount: 1,
    skippedPeerInFlightEntries: [{
      entryId: 2, source: 'ecytt', sourceOrder: 2, cleanTitle: '新增A', creatorId: 11, creatorName: 'SynthAlpha',
      peerMatches: [{ source: 'synth-beta', entryId: 90, subscriptionId: 9, stagingStatus: 'pending', stagingBatchId: 'in-flight' }]
    }]
  };
  const skipped = peerSkipResult.skippedPeerInFlightEntries[0]!;
  const peer = skipped.peerMatches[0]!;

  it.each(['detail', 'cart', 'cart-mixed', 'subscription'])('limits a 409 retry to the displayed %s scope', async mode => {
    const submit = apiMocks.createOrAppendUpstreamStagingBatch;
    const { batch } = await submit.getMockImplementation()!();
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [batch] });
    const details = mode === 'cart-mixed'
      ? [skipped, { ...skipped, entryId: 3, peerMatches: [{ ...peer, entryId: undefined }] }]
      : [skipped];
    submit.mockRejectedValueOnce(new RequestError('跨站防重', 409, {
      code: 'PEER_SOURCE_ALREADY_IN_FLIGHT', skippedPeerInFlightEntries: details, skippedPeerInFlightCount: details.length
    }));
    const rec = await apiMocks.fetchCreatorReconciliation.getMockImplementation()!();
    const first = rec.buckets.netMissing[0];
    const entries = [first, { ...first, entryId: 3, sourceOrder: 3, cleanTitle: '新增B' }];
    apiMocks.fetchCreatorReconciliation.mockResolvedValue({ ...rec, buckets: { ...rec.buckets, netMissing: entries } });
    const feed = mode === 'cart' || mode === 'cart-mixed';
    if (feed) {
      localStorage.removeItem('cosgallery:radar-view-mode');
      apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({ creators: [{ ...rec, entries }], totalCreators: 1, totalEntries: 2 });
    }
    const { wrapper } = await mountRadar();
    try {
      const get = (id: string) => wrapper.get(`[data-test="${id}"]`);
      const whole = mode === 'subscription';
      if (!whole) {
        for (const id of [2, 3]) await get(`${feed ? 'feed-entry' : 'staging'}-check-${id}`).setValue(true);
      }
      await get(feed ? 'cart-target-batch-select' : 'target-staging-batch-select').setValue(batch.id);
      await get(feed ? 'cart-submit-btn' : whole ? 'enqueue-creator-staging-btn' : 'enqueue-selected-staging-btn').trigger('click');
      await flushPromises();
      const target = { batchId: batch.id, source: 'ecytt' };
      expect(submit).toHaveBeenNthCalledWith(1, { ...target, ...(whole ? { subscriptionIds: [1] } : { entryIds: [2, 3] }) });
      expect(get('peer-skip-error-details').text()).toContain('in-flight');
      if (whole) expect(get('radar-error').text()).toMatch(/ecytt.*整个订阅.*新增.*也可能加入/);
      await get('force-peer-duplicate-btn').trigger('click');
      await flushPromises();
      // Entry 3 may have become available again. Only entry 2 was skipped by the peer guard.
      expect(submit).toHaveBeenNthCalledWith(2, {
        ...target, ...(whole ? { subscriptionIds: [1] } : { entryIds: [2] }), allowPeerDuplicate: true
      });
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    ['absent', null],
    ['foreign', { entryId: 90 }],
    ['wrong-source', { source: 'costuan' }],
    ['wrong-creator', { creatorId: 12 }],
    ['string-id', { entryId: '2' }],
    ['missing peer', { peerMatches: [] }],
    ['missing peer ID', { peerMatches: [{ ...peer, entryId: undefined }] }],
    ['same entry', { peerMatches: [{ ...peer, entryId: 2 }] }],
    ['unsafe ID', { peerMatches: [{ ...peer, entryId: Number.MAX_SAFE_INTEGER + 1 }] }],
    ['same subscription', { peerMatches: [{ ...peer, subscriptionId: 1 }] }],
    ['same source', { peerMatches: [{ ...peer, source: 'ECYTT' }] }],
    ['malformed source', { peerMatches: [{ ...peer, source: 'other source' }] }]
  ] as const)('does not authorize a 409 retry with %s skip details', async (_, invalid) => {
    const submit = apiMocks.createOrAppendUpstreamStagingBatch;
    submit.mockRejectedValueOnce(new RequestError('跨站防重', 409, {
      code: 'PEER_SOURCE_ALREADY_IN_FLIGHT',
      ...(invalid ? { skippedPeerInFlightEntries: [{ ...peerSkipResult.skippedPeerInFlightEntries[0], ...invalid }] } : {})
    }));
    const { wrapper } = await mountRadar();
    try {
      await wrapper.get('[data-test="staging-check-2"]').setValue(true);
      await wrapper.get('[data-test="enqueue-selected-staging-btn"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-test="radar-error"]').text()).toContain('跨站防重');
      expect(wrapper.find('[data-test="force-peer-duplicate-btn"]').exists()).toBe(false);
      expect((wrapper.get('[data-test="staging-check-2"]').element as HTMLInputElement).checked).toBe(true);
      expect(submit).toHaveBeenCalledTimes(1);
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    ['missing', undefined, 1],
    ['different creator', [{ ...skipped, creatorId: 12 }], 1],
    ['different source', [{ ...skipped, source: 'costuan' }], 1],
    ['inconsistent count', [skipped], 2],
    ['duplicate', [skipped, skipped], 2],
    ['mixed', [skipped, { ...skipped, entryId: 3, peerMatches: [{ ...peer, entryId: 0 }] }], 2]
  ] as const)('requires a reread for %s subscription-level 409 details', async (_, entries, count) => {
    const submit = apiMocks.createOrAppendUpstreamStagingBatch;
    submit.mockRejectedValueOnce(new RequestError('跨站防重', 409, {
      code: 'PEER_SOURCE_ALREADY_IN_FLIGHT', skippedPeerInFlightEntries: entries, skippedPeerInFlightCount: count
    }));
    const { wrapper } = await mountRadar();
    try {
      await wrapper.get('[data-test="enqueue-creator-staging-btn"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="force-peer-duplicate-btn"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="radar-error"]').text()).toContain('重新读取');
      expect(submit).toHaveBeenCalledTimes(1);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['placeholder', 'failed', 'unchanged'])('keeps a subscription 201 retry automatic after detail refresh (%s)', async state => {
    const submit = apiMocks.createOrAppendUpstreamStagingBatch;
    const receipt = await submit.getMockImplementation()!();
    const rec = await apiMocks.fetchCreatorReconciliation.getMockImplementation()!();
    const first = rec.buckets.netMissing[0];
    const second = { ...first, entryId: 3, sourceOrder: 3, cleanTitle: '新增B' };
    apiMocks.fetchCreatorReconciliation.mockResolvedValue({ ...rec, buckets: { ...rec.buckets, netMissing: [first, second] } });
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [receipt.batch] });
    submit.mockResolvedValueOnce({ ...receipt, ...peerSkipResult })
      .mockRejectedValueOnce(new RequestError('上游暂缺占位未加入。如需加入，请刷新详情并核对后手动勾选。', 400, { code: 'NO_ELIGIBLE_ENTRIES' }));
    const { wrapper } = await mountRadar();
    try {
      const get = (id: string) => wrapper.get(`[data-test="${id}"]`);
      if (state === 'failed') apiMocks.fetchCreatorReconciliation.mockRejectedValueOnce(new Error('详情读取失败'));
      if (state === 'placeholder') {
        const placeholder = {
          ...first, cleanTitle: '上游暂缺', rawTitle: '上游暂缺', mediaSummary: null,
          declaredImages: null, declaredBytes: null, isUpstreamPlaceholder: true
        };
        apiMocks.fetchCreatorReconciliation.mockResolvedValueOnce({ ...rec, buckets: { ...rec.buckets, netMissing: [placeholder] } });
      }
      await get('enqueue-creator-staging-btn').trigger('click');
      await flushPromises();
      expect(submit).toHaveBeenNthCalledWith(1, { source: 'ecytt', subscriptionIds: [1] });
      expect(get('radar-notice').text()).toContain(receipt.batch.id);
      if (state === 'failed') expect(get('radar-error').text()).toContain('详情读取失败');
      if (state === 'placeholder') expect(get('entry-placeholder-badge-2').text()).toContain('上游缺档占位');
      await get('force-peer-duplicate-btn').trigger('click');
      await flushPromises();
      expect(submit).toHaveBeenNthCalledWith(2, {
        source: 'ecytt', batchId: receipt.batch.id, entryIds: [2], allowPeerDuplicate: true, excludeUpstreamPlaceholders: true
      });
      expect(get('radar-error').text()).toContain('上游暂缺占位未加入');
      expect(wrapper.find('[data-test="force-peer-duplicate-btn"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('reports newly ineligible entries alongside a successful whole-subscription enqueue', async () => {
    const submit = apiMocks.createOrAppendUpstreamStagingBatch;
    const receipt = await submit.getMockImplementation()!();
    submit.mockResolvedValueOnce({ ...receipt, skippedIneligibleCount: 2 });
    const { wrapper } = await mountRadar();
    try {
      await wrapper.get('[data-test="enqueue-creator-staging-btn"]').trigger('click');
      await flushPromises();
      const notice = wrapper.get('[data-test="radar-notice"]').text();
      expect(notice).toContain(receipt.batch.id);
      expect(notice).toContain('1 条待补新图加入批次');
      expect(notice).toMatch(/跳过.*上游暂缺占位.*2 条/);
      expect(notice).toContain('跳过不符合条件的条目（如上游暂缺占位、已忽略或已核销）共 2 条');
    } finally {
      wrapper.unmount();
    }
  });

  it('retains a manually selected numbered placeholder when the whole subscription submits only ordinary entries', async () => {
    const rec = await apiMocks.fetchCreatorReconciliation.getMockImplementation()!();
    const normal = rec.buckets.netMissing[0];
    const placeholder = { ...normal, entryId: 3, sourceOrder: 3, cleanTitle: '暂缺', isUpstreamPlaceholder: true };
    const entries = [normal, placeholder];
    apiMocks.fetchCreatorReconciliation.mockResolvedValue({ ...rec, buckets: { ...rec.buckets, netMissing: entries } });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({ creators: [{ ...rec, entries }], totalCreators: 1, totalEntries: 2 });
    const { wrapper } = await mountRadar();
    try {
      const get = (id: string) => wrapper.get(`[data-test="${id}"]`);
      await get('staging-check-3').setValue(true);
      await get('select-all-staging-entries-btn').trigger('click');
      await get('enqueue-creator-staging-btn').trigger('click');
      await flushPromises();
      const submit = apiMocks.createOrAppendUpstreamStagingBatch;
      expect(submit).toHaveBeenCalledWith({ source: 'ecytt', subscriptionIds: [1] });
      expect((get('staging-check-2').element as HTMLInputElement).checked).toBe(false);
      expect((get('staging-check-3').element as HTMLInputElement).checked).toBe(true);
      await get('enqueue-selected-staging-btn').trigger('click');
      await flushPromises();
      expect(submit).toHaveBeenNthCalledWith(2, { source: 'ecytt', entryIds: [3] });
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['409', '409-return', '201'])('keeps only the receipt after a subscription switch during a delayed %s', async scenario => {
    const first = (await apiMocks.fetchUpstreamSources.getMockImplementation()!()).sources[0];
    const sub = (await apiMocks.fetchUpstreamOverview.getMockImplementation()!()).items[0];
    const rec = await apiMocks.fetchCreatorReconciliation.getMockImplementation()!();
    const next = { source: 'synth-beta', subscriptionId: 99 };
    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [first, { ...first, source: next.source }] });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({ items: [sub, { ...sub, ...next }] });
    const nextRec = { ...rec, ...next, buckets: { ...rec.buckets, netMissing: [{ ...rec.buckets.netMissing[0], entryId: 99 }] } };
    apiMocks.fetchCreatorReconciliation.mockImplementation(async (_, source) => source === next.source ? nextRec : rec);
    const submit = apiMocks.createOrAppendUpstreamStagingBatch;
    const partial = scenario === '201';
    const receipt = await submit.getMockImplementation()!();
    let finish!: () => void;
    submit.mockReturnValueOnce(new Promise((resolve, reject) => {
      finish = () => partial
        ? resolve({ ...receipt, ...peerSkipResult })
        : reject(new RequestError('跨站防重', 409, { code: 'PEER_SOURCE_ALREADY_IN_FLIGHT', ...peerSkipResult }));
    }));
    const { wrapper } = await mountRadar();
    try {
      await wrapper.get('[data-test="staging-check-2"]').setValue(true);
      const wholeCreator = scenario !== '409';
      await wrapper.get(wholeCreator ? '[data-test="enqueue-creator-staging-btn"]' : '[data-test="enqueue-selected-staging-btn"]').trigger('click');
      await wrapper.get('[data-test="detail-source-tab-99"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-test="detail-source-tab-99"]').attributes('aria-selected')).toBe('true');
      expect(wrapper.get('[data-test="staging-check-99"]').attributes('disabled')).toBeDefined();
      if (scenario === '409-return') {
        await wrapper.get('[data-test="detail-source-tab-1"]').trigger('click');
        await flushPromises();
      }
      finish();
      await flushPromises();
      const override = wrapper.find('[data-test="force-peer-duplicate-btn"]');
      if (override.exists()) await override.trigger('click');
      expect(submit.mock.calls).toEqual([[wholeCreator ? { source: 'ecytt', subscriptionIds: [1] } : { source: 'ecytt', entryIds: [2] }]]);
      expect(override.exists()).toBe(false);
      const target = scenario === '409-return' ? 1 : 99;
      expect(wrapper.get(`[data-test="detail-source-tab-${target}"]`).attributes('aria-selected')).toBe('true');
      expect(wrapper.get(partial ? '[data-test="peer-skip-notice"]' : '[data-test="radar-error"]').text()).toContain('in-flight');
      if (partial) {
        expect(wrapper.get('[data-test="radar-notice"]').text()).toContain(receipt.batch.id);
        await wrapper.get('[data-test="staging-check-99"]').setValue(true);
        await wrapper.get('[data-test="enqueue-selected-staging-btn"]').trigger('click');
        await flushPromises();
        expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ entryIds: [99], source: 'synth-beta' }));
      }
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['missing', 'no-longer-open', 'missing with stale cart'])('keeps a 201 receipt but will not force a second write to a %s batch', async state => {
    const submit = apiMocks.createOrAppendUpstreamStagingBatch;
    const receipt = await submit.getMockImplementation()!();
    submit.mockResolvedValueOnce({ ...receipt, ...peerSkipResult });
    if (state === 'missing with stale cart') mockOverLimitFeed();
    const { wrapper } = await mountRadar();
    try {
      if (state === 'missing with stale cart') {
        await wrapper.get('[data-test="feed-entry-check-1000"]').setValue(true);
        await wrapper.get('[data-test="radar-view-mode-creators"]').trigger('click');
        await flushPromises();
        apiMocks.fetchUpstreamPendingFeed.mockRejectedValueOnce(new Error('feed offline'));
      }
      apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
        batches: state.startsWith('missing') ? [] : [{ ...receipt.batch, status: 'downloaded' }]
      });
      await wrapper.get('[data-test="enqueue-creator-staging-btn"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-test="radar-notice"]').text()).toContain(receipt.batch.id);
      expect((wrapper.get('[data-test="target-staging-batch-select"]').element as HTMLSelectElement).value).toBe('');
      const force = wrapper.get('[data-test="force-peer-duplicate-btn"]');
      await force.trigger('click');
      expect(submit).toHaveBeenCalledTimes(1);
      expect(force.attributes('disabled')).toBeDefined();
      expect(wrapper.text()).toContain('原批次已不在可追加列表');
      if (state === 'missing with stale cart') expect(wrapper.get('[data-test="cart-review-warning"]').text()).toContain('重新读取');
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['foreign entry', 'foreign subscription', 'other creator', 'placeholder', 'absent peers', 'incomplete receipt'])('keeps the successful batch but refuses to force a 201 with %s', async issue => {
    const submit = apiMocks.createOrAppendUpstreamStagingBatch;
    const receipt = await submit.getMockImplementation()!();
    if (issue === 'placeholder') {
      const rec = await apiMocks.fetchCreatorReconciliation.getMockImplementation()!();
      const extra = { ...rec.buckets.netMissing[0], entryId: 2000, sourceOrder: 3, isUpstreamPlaceholder: true };
      apiMocks.fetchCreatorReconciliation.mockResolvedValue({
        ...rec, buckets: { ...rec.buckets, netMissing: [...rec.buckets.netMissing, extra] }
      });
    }
    const entry = issue.startsWith('foreign') || issue === 'placeholder' ? { ...skipped, entryId: 2000 }
      : issue === 'other creator' ? { ...skipped, creatorId: 999 }
      : issue === 'absent peers' ? { ...skipped, peerMatches: undefined }
      : skipped;
    submit.mockResolvedValueOnce({
      ...receipt, skippedPeerInFlightCount: issue === 'incomplete receipt' ? 2 : 1, skippedPeerInFlightEntries: [entry]
    });
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [receipt.batch] });
    const { wrapper } = await mountRadar();
    try {
      if (issue === 'foreign entry') {
        await wrapper.get('[data-test="staging-check-2"]').setValue(true);
        await wrapper.get('[data-test="enqueue-selected-staging-btn"]').trigger('click');
      } else {
        await wrapper.get('[data-test="enqueue-creator-staging-btn"]').trigger('click');
      }
      await flushPromises();
      const force = wrapper.find('[data-test="force-peer-duplicate-btn"]');
      if (force.exists()) await force.trigger('click');
      expect(submit).toHaveBeenCalledTimes(1);
      expect(force.exists()).toBe(false);
      const notice = wrapper.get('[data-test="radar-notice"]').text();
      expect(notice).toContain(receipt.batch.id);
      expect(notice).toContain('无法核对跨站跳过明细');
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['new', 'existing', 'partial'])('retires the old peer override when the user changes the batch after the %s target response', async scenario => {
    const submit = apiMocks.createOrAppendUpstreamStagingBatch;
    const receipt = await submit.getMockImplementation()!();
    const other = { ...receipt.batch, id: 'another-batch' };
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [receipt.batch, other] });
    const partial = scenario === 'partial';
    if (partial) submit.mockResolvedValueOnce({ ...receipt, ...peerSkipResult });
    else submit.mockRejectedValueOnce(new RequestError('跨站防重', 409, { code: 'PEER_SOURCE_ALREADY_IN_FLIGHT', ...peerSkipResult }));
    const { wrapper } = await mountRadar();
    try {
      const target = () => wrapper.get('[data-test="target-staging-batch-select"]');
      if (scenario === 'existing') await target().setValue(receipt.batch.id);
      if (scenario === 'new') {
        await wrapper.get('[data-test="staging-check-2"]').setValue(true);
        await wrapper.get('[data-test="enqueue-selected-staging-btn"]').trigger('click');
      } else {
        await wrapper.get('[data-test="enqueue-creator-staging-btn"]').trigger('click');
      }
      await flushPromises();
      const override = () => wrapper.find('[data-test="force-peer-duplicate-btn"]');
      expect(override().exists()).toBe(true);
      await target().setValue(other.id);
      if (override().exists()) await override().trigger('click');
      expect(submit.mock.calls.slice(1)).toEqual([]);
      expect(override().exists()).toBe(false);
      expect(wrapper.get(partial ? '[data-test="peer-skip-notice"]' : '[data-test="peer-skip-error-details"]').text()).toContain('in-flight');
      if (partial) expect(wrapper.get('[data-test="radar-notice"]').text()).toContain(receipt.batch.id);
      await wrapper.get('[data-test="enqueue-creator-staging-btn"]').trigger('click');
      await flushPromises();
      expect(submit).toHaveBeenNthCalledWith(2, { batchId: other.id, source: 'ecytt', subscriptionIds: [1] });
    } finally {
      wrapper.unmount();
    }
  });

  it('does not reuse a 409 override after deselecting and reselecting the same entry', async () => {
    const submit = apiMocks.createOrAppendUpstreamStagingBatch;
    submit.mockRejectedValueOnce(new RequestError('跨站防重', 409, { code: 'PEER_SOURCE_ALREADY_IN_FLIGHT', ...peerSkipResult }));
    const { wrapper } = await mountRadar();
    try {
      const entry = wrapper.get('[data-test="staging-check-2"]');
      const add = wrapper.get('[data-test="enqueue-selected-staging-btn"]');
      await entry.setValue(true);
      await add.trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="force-peer-duplicate-btn"]').exists()).toBe(true);
      await entry.setValue(false);
      await entry.setValue(true);
      expect(wrapper.find('[data-test="force-peer-duplicate-btn"]').exists()).toBe(false);
      await add.trigger('click');
      await flushPromises();
      expect(submit).toHaveBeenNthCalledWith(2, { entryIds: [2], source: 'ecytt' });
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['creators', 'feed'])('locks the %s staging target and tabs until a rejected enqueue settles', async mode => {
    const first = (await apiMocks.fetchUpstreamSources.getMockImplementation()!()).sources[0];
    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [first, { ...first, source: 'synth-beta' }] });
    if (mode === 'feed') mockOverLimitFeed();
    const receipt = await apiMocks.createOrAppendUpstreamStagingBatch.getMockImplementation()!();
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [receipt.batch] });
    let fail!: (reason: Error) => void;
    apiMocks.createOrAppendUpstreamStagingBatch.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const { wrapper } = await mountRadar();
    try {
      const feed = mode === 'feed';
      if (feed) await wrapper.get('[data-test="feed-entry-check-1000"]').setValue(true);
      const button = wrapper.get(feed ? '[data-test="cart-submit-btn"]' : '[data-test="enqueue-creator-staging-btn"]');
      await button.trigger('click');
      await flushPromises();
      const target = wrapper.get(feed ? '[data-test="cart-target-batch-select"]' : '[data-test="target-staging-batch-select"]');
      const tab = wrapper.get(feed ? '[data-test="radar-view-mode-creators"]' : '[data-test="radar-view-mode-feed"]');
      const source = wrapper.get('[data-test="radar-source-filter-synth-beta"]');
      const disabled = () => [button, target, tab, source].map(el => el.attributes('disabled') !== undefined);
      expect(disabled()).toEqual([true, true, true, true]);
      fail(new Error('拒绝加入'));
      await flushPromises();
      expect(disabled()).toEqual([false, false, false, false]);
      expect(wrapper.get('[data-test="radar-error"]').text()).toContain('拒绝加入');
    } finally {
      wrapper.unmount();
    }
  });

  it('prevents a second creator enqueue while the confirmed batch list is still refreshing', async () => {
    const { wrapper } = await mountRadar();
    try {
      let finish!: (value: { batches: [] }) => void;
      apiMocks.fetchUpstreamStagingBatches.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      const enqueue = () => wrapper.get('[data-test="enqueue-creator-staging-btn"]');
      await enqueue().trigger('click');
      await flushPromises();
      expect(apiMocks.fetchUpstreamStagingBatches).toHaveBeenCalledTimes(2);
      await enqueue().trigger('click');
      expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenCalledTimes(1);
      finish({ batches: [] });
      await flushPromises();
      expect(enqueue().attributes('disabled')).toBeUndefined();
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps the new append target when the initial batch list arrives after enqueue', async () => {
    let finishInitial!: (result: { batches: [] }) => void;
    const batchId = '2026-12-10-b01';
    apiMocks.fetchUpstreamStagingBatches
      .mockReturnValueOnce(new Promise(resolve => { finishInitial = resolve; }))
      .mockResolvedValueOnce({
        batches: [{ id: batchId, status: 'open', counts: { pending: 1, claimed: 0, staged: 0 } }]
      });
    const { wrapper } = await mountRadar();
    const enqueue = async () => {
      await wrapper.get('[data-test="staging-check-2"]').setValue(true);
      await wrapper.get('[data-test="enqueue-selected-staging-btn"]').trigger('click');
      await flushPromises();
    };
    await enqueue();
    const target = () => (wrapper.get('[data-test="target-staging-batch-select"]').element as HTMLSelectElement).value;
    expect(target()).toBe(batchId);
    finishInitial({ batches: [] });
    await flushPromises();
    expect(target()).toBe(batchId);
    await enqueue();
    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenLastCalledWith({
      batchId, entryIds: [2], source: 'ecytt'
    });
    expect(target()).toBe('');
    wrapper.unmount();
  });

  it('shows the confirmed append target even if the batch list refresh fails', async () => {
    const { wrapper } = await mountRadar();
    apiMocks.fetchUpstreamStagingBatches.mockRejectedValueOnce(new Error('offline'));
    await wrapper.get('[data-test="staging-check-2"]').setValue(true);
    await wrapper.get('[data-test="enqueue-selected-staging-btn"]').trigger('click');
    await flushPromises();
    const select = wrapper.get('[data-test="target-staging-batch-select"]').element as HTMLSelectElement;
    expect(select.value).toBe('2026-12-10-b01');
    await wrapper.get('[data-test="staging-check-2"]').setValue(true);
    await wrapper.get('[data-test="enqueue-selected-staging-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenLastCalledWith({
      batchId: '2026-12-10-b01', entryIds: [2], source: 'ecytt'
    });
    wrapper.unmount();
  });

  it('Round 1 P2-2: retains checked net-missing entries when enqueue fails and clears them after subsequent success refresh', async () => {
    apiMocks.createOrAppendUpstreamStagingBatch.mockRejectedValueOnce(new Error('当前批次博主数量已达上限'));

    const { wrapper } = await mountRadar();
    const chk = wrapper.get('[data-test="staging-check-2"]');
    await chk.setValue(true);
    expect((chk.element as HTMLInputElement).checked).toBe(true);

    // First attempt fails -> checkbox MUST remain checked so user can switch target batch and retry
    await wrapper.get('[data-test="enqueue-selected-staging-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="radar-error"]').text()).toContain('当前批次博主数量已达上限');
    expect((wrapper.get('[data-test="staging-check-2"]').element as HTMLInputElement).checked).toBe(true);

    // Second attempt succeeds without re-checking -> reconciliation refresh clears selection automatically
    await wrapper.get('[data-test="enqueue-selected-staging-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenCalledTimes(2);
    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenLastCalledWith({
      entryIds: [2],
      source: 'ecytt'
    });
    expect((wrapper.get('[data-test="staging-check-2"]').element as HTMLInputElement).checked).toBe(false);
    wrapper.unmount();
  });

  it('navigates enabled maintenance actions and returns focus from the menu and source dialog', async () => {
    apiMocks.fetchUpstreamOverview.mockResolvedValue({ items: [] });
    const { wrapper } = await mountRadar(document.body);
    const trigger = wrapper.get<HTMLButtonElement>('[data-test=radar-maintenance-menu-btn]');
    const press = async (key: string) => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      await flushPromises();
    };
    try {
      trigger.element.focus();
      await press('ArrowUp');
      expect(document.activeElement).toBe(wrapper.get('[data-test=radar-help-btn]').element);
      await press('ArrowDown');
      expect(document.activeElement).toBe(wrapper.get('[data-test=feed-refresh-btn]').element);
      expect(wrapper.get('[data-test=force-full-sync-btn]').attributes('disabled')).toBeDefined();
      await press('ArrowDown');
      const settings = wrapper.get<HTMLButtonElement>('[data-test=toggle-config-btn]');
      expect(document.activeElement).toBe(settings.element);
      settings.element.click();
      await flushPromises();
      expect(trigger.attributes('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(wrapper.get('[data-test=source-config-panel]').element);
      await press('Escape');
      expect(document.activeElement).toBe(trigger.element);

      await trigger.trigger('click');
      await flushPromises();
      expect(document.activeElement).toBe(wrapper.get('[data-test=feed-refresh-btn]').element);
      await press('End');
      expect(document.activeElement).toBe(wrapper.get('[data-test=radar-help-btn]').element);
      await press('Home');
      expect(document.activeElement).toBe(wrapper.get('[data-test=feed-refresh-btn]').element);
      await press('Escape');
      expect(document.activeElement).toBe(trigger.element);
      expect(apiMocks.triggerUpstreamSync).not.toHaveBeenCalled();
      expect(apiMocks.updateUpstreamSource).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it('Round 1 P2-3: dismisses maintenance and detail-panel dropdown menus on Escape/outside click and enforces mutual exclusion across detail menus', async () => {
    const { wrapper } = await mountRadar();

    // 1. Top maintenance menu: Escape closes it, outside click closes it
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    expect(wrapper.find('[data-test="radar-maintenance-menu"]').exists()).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flushPromises();
    expect(wrapper.find('[data-test="radar-maintenance-menu"]').exists()).toBe(false);

    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    expect(wrapper.find('[data-test="radar-maintenance-menu"]').exists()).toBe(true);
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flushPromises();
    expect(wrapper.find('[data-test="radar-maintenance-menu"]').exists()).toBe(false);

    // 2. Detail panel 3 menus: mutually exclusive + Escape + outside click
    await wrapper.get('[data-test="creator-actions-menu-btn"]').trigger('click');
    expect(wrapper.find('[data-test="creator-actions-menu"]').exists()).toBe(true);

    await wrapper.get('[data-test="net-missing-more-btn"]').trigger('click');
    expect(wrapper.find('[data-test="creator-actions-menu"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="net-missing-more-menu"]').exists()).toBe(true);

    await wrapper.get('[data-test="entry-more-btn-2"]').trigger('click');
    expect(wrapper.find('[data-test="net-missing-more-menu"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="entry-more-menu-2"]').exists()).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flushPromises();
    expect(wrapper.find('[data-test="entry-more-menu-2"]').exists()).toBe(false);

    await wrapper.get('[data-test="creator-actions-menu-btn"]').trigger('click');
    expect(wrapper.find('[data-test="creator-actions-menu"]').exists()).toBe(true);
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flushPromises();
    expect(wrapper.find('[data-test="creator-actions-menu"]').exists()).toBe(false);

    wrapper.unmount();
  });

  it('Phase 3 (D3-a): defaults to pending feed view, caps each creator at 5 entries with expand toggle, highlights unbaselined >10, and skips placeholders on bulk select', async () => {
    localStorage.removeItem('cosgallery:radar-view-mode');

    const creatorAEntries = Array.from({ length: 8 }, (_, idx) => ({
      entryId: 9101 + idx,
      sourceOrder: 30 - idx,
      sourceOrderLabel: `NO.${String(30 - idx).padStart(3, '0')}`,
      cleanTitle: idx === 1 ? '已删除后续补' : `合成新更套图 ${30 - idx}`,
      mediaSummary: idx === 1 ? null : '40P 300MB',
      declaredImages: idx === 1 ? null : 40,
      declaredVideos: idx === 0 ? 1 : null,
      declaredBytes: idx === 1 ? null : 314572800,
      firstSeenAt: '2026-12-11T08:00:00.000Z',
      isHistorical: idx >= 6,
      stagingStatus: null,
      stagingBatchId: null,
      isUpstreamPlaceholder: idx === 1
    }));

    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [
        {
          subscriptionId: 1,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          localWorkCount: 12,
          lastModifiedGmt: '2026-12-11T08:00:00',
          lastUpdateNote: '2026-12-11 新增',
          reliableHighWaterMark: 24,
          isUnbaselined: false,
          totalNetMissing: 8,
          unscheduledNetMissing: 8,
          newNetMissingCount: 6,
          historicalNetMissingCount: 2,
          entries: creatorAEntries
        },
        {
          subscriptionId: 2,
          creatorId: 12,
          creatorName: 'SynthUnbaselined',
          source: 'ecytt',
          localWorkCount: 5,
          lastModifiedGmt: '2026-12-10T08:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: null,
          isUnbaselined: true,
          totalNetMissing: 15,
          unscheduledNetMissing: 15,
          newNetMissingCount: 15,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 9201,
              sourceOrder: 50,
              sourceOrderLabel: 'NO.050',
              cleanTitle: '未设基线新图',
              mediaSummary: '30P 200MB',
              declaredImages: 30,
              declaredVideos: null,
              declaredBytes: 209715200,
              firstSeenAt: '2026-12-10T08:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false
            }
          ]
        }
      ],
      totalCreators: 2,
      totalEntries: 9,
      totalNewEntries: 7,
      totalPlaceholderEntries: 1,
      inFlightExcludedCount: 0
    });

    const { wrapper } = await mountRadar();

    // Default view mode is 'feed'
    expect(wrapper.find('[data-test="radar-pending-feed-view"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="radar-view-mode-feed"]').attributes('aria-selected')).toBe('true');

    // Creator 11 has 8 entries -> capped to 5 initially with expand toggle
    const creator11Card = wrapper.get('[data-test="feed-creator-card-11"]');
    expect(creator11Card.findAll('[data-test^="feed-entry-row-"]')).toHaveLength(5);
    expect(wrapper.get('[data-test="feed-expand-creator-11"]').text()).toContain('展开全部（共 8 条）');

    // P2-4 WYSIWYG: before expanding creator 11 (first 5 entries include 1 placeholder -> 4 selectable + 1 from creator 12 = 5)
    expect(wrapper.get('[data-test="feed-select-all-visible-btn"]').text()).toContain('全选展开项（5）');
    expect(wrapper.get('[data-test="feed-select-creator-11"]').text()).toContain('全选本组（7）');
    expect(wrapper.get('[data-test="feed-select-creator-11"]').text()).toContain('含折叠');
    await wrapper.get('[data-test="feed-select-all-visible-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="cart-summary-text"]').text()).toContain('已选 2 位博主 · 5 条');
    // Unselect all displayed before expanding
    await wrapper.get('[data-test="feed-select-all-visible-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="radar-cart-bar"]').exists()).toBe(false);

    // Expand creator 11 -> all 8 rows rendered, historical hint shown when onlyNew is off
    await wrapper.get('[data-test="feed-expand-creator-11"]').trigger('click');
    await flushPromises();
    expect(creator11Card.findAll('[data-test^="feed-entry-row-"]')).toHaveLength(8);
    expect(wrapper.get('[data-test="feed-expand-creator-11"]').text()).toContain('收起至最新 5 条');
    expect(wrapper.get('[data-test="feed-includes-historical-hint"]').text()).toContain('2 条历史旧账');

    // P2-5: Unbaselined creator with totalNetMissing > 10 shows gentle badge + targeted inspect link ONLY (NO global backlog button)
    expect(wrapper.find('[data-test="feed-unbaselined-badge-12"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="feed-open-backlog-12"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="feed-unbaselined-inspect-12"]').text()).toContain('按博主核对并建立基线');

    // Placeholder entry 9102 shows grey badge and is strictly skipped by Select All Expanded Visible
    expect(wrapper.get('[data-test="entry-placeholder-badge-9102"]').text()).toContain('上游缺档占位');
    expect(wrapper.get('[data-test="feed-select-all-visible-btn"]').text()).toContain('全选展开项（8）');
    expect(wrapper.get('[data-test="feed-select-creator-11"]').text()).not.toContain('含折叠');
    await wrapper.get('[data-test="feed-select-all-visible-btn"]').trigger('click');
    await flushPromises();

    // 9 total expanded entries - 1 placeholder = 8 selected across 2 creators!
    expect(wrapper.get('[data-test="cart-summary-text"]').text()).toContain('已选 2 位博主 · 8 条');
    expect(wrapper.get('[data-test="feed-select-creator-11"]').text()).toContain('取消本组勾选（7）');
    expect(wrapper.get('[data-test="cart-submit-btn"]').text()).toContain('加入转存批次（8 条）');
    expect((wrapper.get('[data-test="feed-entry-check-9102"]').element as HTMLInputElement).checked).toBe(false);
    expect((wrapper.get('[data-test="feed-entry-check-9101"]').element as HTMLInputElement).checked).toBe(true);

    // Enabling onlyNew hides historical entries and removes historical hint
    expect(wrapper.get('[data-test="feed-filter-toggle"]').attributes('aria-expanded')).toBe('false');
    await wrapper.get('[data-test="feed-filter-toggle"]').trigger('click');
    await wrapper.get('[data-test="feed-filter-only-new"]').setValue(true);
    await flushPromises();
    expect(wrapper.find('[data-test="feed-includes-historical-hint"]').exists()).toBe(false);
    await wrapper.get('[data-test="feed-filter-only-new"]').setValue(false);
    await flushPromises();

    // Placeholder hints follow the filtered groups, not the entire feed.
    await wrapper.get('[data-test="feed-search-input"]').setValue('SynthUnbaselined');
    expect(wrapper.get('[data-test="pending-feed-toolbar"]').text()).not.toContain('1 条缺档占位');
    await wrapper.get('[data-test="feed-search-input"]').setValue('');
    expect(wrapper.get('[data-test="pending-feed-toolbar"]').text()).toContain('1 条缺档占位');
    // Hide placeholder filter removes placeholder row from feed
    await wrapper.get('[data-test="feed-filter-hide-placeholders"]').setValue(true);
    await flushPromises();
    expect(wrapper.find('[data-test="feed-entry-row-9102"]').exists()).toBe(false);

    // Inspect a creator and return without losing feed context or retaining the hidden list.
    // Detail reconciliation legitimately prunes entries no longer pending. Keep this fixture in sync.
    const detail = await apiMocks.fetchCreatorReconciliation.getMockImplementation()!(11, 'ecytt');
    apiMocks.fetchCreatorReconciliation.mockResolvedValueOnce({
      ...detail,
      counts: { ...detail.counts, netMissing: creatorAEntries.length },
      buckets: { ...detail.buckets, netMissing: creatorAEntries.map(entry => ({ ...detail.buckets.netMissing[0], ...entry })) }
    });
    await wrapper.get('[data-test="feed-search-input"]').setValue('SynthAlpha');
    await wrapper.get('[data-test="feed-filter-toggle"]').trigger('click');
    expect(wrapper.get('[data-test="feed-filter-toggle"]').text()).toContain('筛选 1');
    await wrapper.get('[data-test="feed-inspect-creator-11"]').trigger('click');
    await flushPromises();
    expect(localStorage.getItem('cosgallery:radar-view-mode')).toBe('creators');
    expect(wrapper.find('[data-test="radar-pending-feed-view"]').exists()).toBe(false);
    await wrapper.get('[data-test="radar-view-mode-feed"]').trigger('click');
    await flushPromises();
    expect((wrapper.get('[data-test="feed-search-input"]').element as HTMLInputElement).value).toBe('SynthAlpha');
    expect(wrapper.get('[data-test="feed-filter-toggle"]').attributes('aria-expanded')).toBe('false');
    expect(wrapper.get('[data-test="feed-filter-toggle"]').text()).toContain('筛选 1');
    expect(wrapper.findAll('[data-test^="feed-entry-row-"]')).toHaveLength(7);
    expect(wrapper.find('[data-test="feed-entry-row-9102"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="cart-summary-text"]').text()).toContain('已选 2 位博主 · 8 条');
    expect(apiMocks.fetchUpstreamPendingFeed).toHaveBeenCalledTimes(1);

    wrapper.unmount();
  });

  it.each(['creators', 'feed'])('distinguishes a pending local source switch from a real failure and retry in %s', async mode => {
    localStorage.setItem('cosgallery:radar-view-mode', mode);
    const first = (await apiMocks.fetchUpstreamSources.getMockImplementation()!()).sources[0];
    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [first, { ...first, source: 'synth-beta' }] });
    const overview = await apiMocks.fetchUpstreamOverview.getMockImplementation()!();
    const { wrapper } = await mountRadar();
    const find = (id: string) => wrapper.find(`[data-test="${id}"]`);
    await find('radar-source-filter-ecytt').trigger('click');
    await flushPromises();
    const checkLoading = () => {
      expect(find(`${mode}-loading-state`).exists()).toBe(true);
      expect(find('radar-error').exists()).toBe(false);
      expect(find('radar-error-retry-btn').exists()).toBe(false);
      expect(find(`${mode}-stale-source-state`).exists()).toBe(false);
      expect(find('sync-now-btn').attributes('disabled')).toBeDefined();
    };
    let fail!: (error: Error) => void;
    apiMocks.fetchUpstreamOverview.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    await find('radar-source-filter-all').trigger('click');
    await flushPromises();
    checkLoading();
    fail(new Error('读取本地目录失败'));
    await flushPromises();
    expect(find('radar-error').text()).toContain('读取本地目录失败');
    expect(find(`${mode}-stale-source-state`).exists()).toBe(true);
    expect(find('sync-now-btn').attributes('disabled')).toBeDefined();
    let finish!: (data: unknown) => void;
    apiMocks.fetchUpstreamOverview.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await find('radar-error-retry-btn').trigger('click');
    await flushPromises();
    checkLoading();
    finish(overview);
    await flushPromises();
    expect(find('radar-error').exists()).toBe(false);
    expect(find(`${mode}-loading-state`).exists()).toBe(false);
    expect(find('sync-now-btn').attributes('disabled')).toBeUndefined();
    expect(apiMocks.fetchUpstreamOverview).toHaveBeenLastCalledWith(undefined);
    expect(apiMocks.triggerUpstreamSync).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each([false, true])('does not consume a staging change with an older radar read (early return: %s)', async early => {
    let finish!: (response: unknown) => void;
    apiMocks.fetchUpstreamOverview.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { wrapper, router } = await mountRadar(undefined, true);
    try {
      await router.push('/creator-admission/staging');
      notifyAdmissionPipelineUpdated({ sourceTab: 'staging' });
      notifyAdmissionPipelineUpdated({ sourceTab: 'local' });
      if (early) await router.push('/creator-admission/radar');
      await flushPromises();
      expect(apiMocks.fetchUpstreamOverview).toHaveBeenCalledTimes(1);
      finish({ items: [] });
      await flushPromises();
      if (!early) {
        expect(apiMocks.fetchUpstreamOverview).toHaveBeenCalledTimes(1);
        await router.push('/creator-admission/radar');
        await flushPromises();
      }
      expect(apiMocks.fetchUpstreamOverview).toHaveBeenCalledTimes(2);
      expect(apiMocks.fetchUpstreamPendingFeed).toHaveBeenCalledTimes(2);
      expect(apiMocks.fetchUpstreamStagingBatches).toHaveBeenCalledTimes(2);
      expect(wrapper.text()).toContain('SynthAlpha');
      expect(apiMocks.triggerUpstreamSync).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps a still-eligible selection when obsolete creator details arrive after a staging change', async () => {
    const { wrapper, router } = await mountRadar(undefined, true);
    try {
      const checkbox = '[data-test="staging-check-2"]';
      await wrapper.get(checkbox).setValue(true);
      const detail = await apiMocks.fetchCreatorReconciliation.mock.results[0]!.value;
      apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({ creators: [{ entries: detail.buckets.netMissing }] });
      let finish!: (response: unknown) => void;
      apiMocks.fetchCreatorReconciliation.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await wrapper.findAll('aside button').find(b => b.text() === '刷新')!.trigger('click');
      await flushPromises();
      await router.push('/creator-admission/staging');
      notifyAdmissionPipelineUpdated({ sourceTab: 'staging' });
      finish({ ...detail, buckets: { ...detail.buckets, netMissing: [] } });
      await flushPromises();
      await router.push('/creator-admission/radar');
      await flushPromises();
      expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledTimes(3);
      expect((wrapper.get(checkbox).element as HTMLInputElement).checked).toBe(true);
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps explicit confirmation opt-outs across pages when another tab refreshes the same subscription', async () => {
    const detail = await apiMocks.fetchCreatorReconciliation.getMockImplementation()!(11, 'ecytt');
    const entries = Array.from({ length: 31 }, (_, i) => ({
      ...detail.buckets.likelyOwnedUnaccepted[0], entryId: i + 100, sourceOrder: i + 1, recommendedLocalWorkId: i + 200
    }));
    detail.buckets.likelyOwnedUnaccepted = entries;
    detail.counts.likelyOwnedConfirmable = detail.counts.likelyOwnedUnaccepted = entries.length;
    const { wrapper } = await mountRadar();
    try {
      await wrapper.get('[data-test="tab-likely-owned"]').trigger('click');
      await wrapper.get('[data-test="confirm-select-130"]').setValue(false);
      await wrapper.get('[data-test="entry-next-page"]').trigger('click');
      await wrapper.get('[data-test="confirm-select-100"]').setValue(false);
      notifyAdmissionPipelineUpdated({ sourceTab: 'staging' });
      await flushPromises();
      expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledTimes(2);
      await wrapper.get('[data-test="confirm-all-legacy-btn"]').trigger('click');
      await flushPromises();
      expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[0]![1].items).toEqual(
        entries.slice(1, -1).map(({ entryId, recommendedLocalWorkId }) => ({ entryId, localWorkId: recommendedLocalWorkId }))
      );
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['overview', 'feed'])('keeps confirmation opt-outs after a failed %s reread unmounts the detail panel', async failure => {
    const rec = await apiMocks.fetchCreatorReconciliation.getMockImplementation()!(11, 'ecytt');
    const first = rec.buckets.likelyOwnedUnaccepted[0];
    rec.buckets.likelyOwnedUnaccepted.push({ ...first, entryId: 42, sourceOrder: 42, recommendedLocalWorkId: 142 });
    rec.counts.likelyOwnedConfirmable = rec.counts.likelyOwnedUnaccepted = 2;
    const { wrapper } = await mountRadar();
    try {
      await wrapper.get('[data-test="tab-likely-owned"]').trigger('click');
      await wrapper.get('[data-test="confirm-select-1"]').setValue(false);
      const request = failure === 'overview' ? apiMocks.fetchUpstreamOverview : apiMocks.fetchUpstreamPendingFeed;
      request.mockRejectedValueOnce(new Error('读取失败'));
      await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
      await wrapper.get('[data-test="feed-refresh-btn"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="tab-likely-owned"]').exists()).toBe(false);
      await wrapper.get('[data-test="creators-stale-retry-btn"]').trigger('click');
      await flushPromises();
      await wrapper.get('[data-test="tab-likely-owned"]').trigger('click');
      expect(wrapper.get<HTMLInputElement>('[data-test="confirm-select-1"]').element.checked).toBe(false);
      expect(wrapper.get<HTMLInputElement>('[data-test="confirm-select-42"]').element.checked).toBe(true);
      await wrapper.get('[data-test="confirm-all-legacy-btn"]').trigger('click');
      await flushPromises();
      expect(apiMocks.confirmLegacyLocalCoverage.mock.calls[0]![1].items).toEqual([{ entryId: 42, localWorkId: 142 }]);
    } finally {
      wrapper.unmount();
    }
  });

  it('waits for the first detail after a feed refresh before restoring confirmation opt-outs', async () => {
    const { wrapper } = await mountRadar();
    try {
      const checkbox = '[data-test="confirm-select-1"]';
      await wrapper.get('[data-test="tab-likely-owned"]').trigger('click');
      await wrapper.get(checkbox).setValue(false);
      await wrapper.get('[data-test="radar-view-mode-feed"]').trigger('click');
      await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
      await wrapper.get('[data-test="feed-refresh-btn"]').trigger('click');
      await flushPromises();
      await wrapper.get('[data-test="radar-view-mode-creators"]').trigger('click');
      await flushPromises();
      expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledTimes(2);
      await wrapper.get('[data-test="tab-likely-owned"]').trigger('click');
      expect(wrapper.get<HTMLInputElement>(checkbox).element.checked).toBe(false);
      expect(wrapper.get('[data-test="confirm-all-legacy-btn"]').attributes('disabled')).toBeDefined();
      expect(apiMocks.confirmLegacyLocalCoverage).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it('resets manual approvals on every reread and scopes exclusions to one creator, site and subscription', async () => {
    const rec = await apiMocks.fetchCreatorReconciliation.getMockImplementation()!(11, 'ecytt');
    const item = rec.buckets.likelyOwnedUnaccepted[0];
    rec.buckets.likelyOwnedUnaccepted.push({
      ...item, entryId: 40, canOneClickConfirm: false, recommendedLocalWorkId: null, subKind: 'ambiguous_local_candidate',
      candidates: [{ ...item.candidates[0], canAssignDirectly: true, localWorkId: 102 }]
    });
    const wrapper = mount(RadarCreatorDetailPanel, { props: {
      reconciliation: rec, hasConfiguredDomain: true, busy: false, openStagingBatches: [], targetStagingBatchId: '',
      initialConfirmExclusions: { creatorId: rec.creatorId, source: rec.source, subscriptionId: 99, entryIds: [1] },
      confirmingRemoveSubId: null, confirmingIgnoreAllMissing: false
    } });
    try {
      await wrapper.get('[data-test="tab-likely-owned"]').trigger('click');
      const exact = wrapper.get<HTMLInputElement>('[data-test="confirm-select-1"]');
      const manual = wrapper.get<HTMLInputElement>('[data-test="manual-select-40"]');
      expect(exact.element.checked).toBe(true);
      await exact.setValue(false);
      await manual.setValue(true);
      await wrapper.setProps({ reconciliation: { ...rec } });
      expect(exact.element.checked).toBe(false);
      expect(manual.element.checked).toBe(false);
      for (const change of [{ creatorId: 12 }, { source: 'costuan' }, { subscriptionId: 99 }]) {
        await wrapper.setProps({ reconciliation: { ...rec, ...change } });
        expect(exact.element.checked).toBe(true);
        await wrapper.setProps({ reconciliation: rec });
        await exact.setValue(false);
      }
    } finally {
      wrapper.unmount();
    }
  });

  it('consumes a late change once, leaving a failed refresh for explicit retry', async () => {
    const { wrapper } = await mountRadar();
    try {
      notifyAdmissionPipelineUpdated({ sourceTab: 'radar' });
      await flushPromises();
      expect(apiMocks.fetchUpstreamOverview).toHaveBeenCalledTimes(1);
      apiMocks.fetchUpstreamOverview.mockRejectedValueOnce(new Error('站点读取失败'));
      notifyAdmissionPipelineUpdated({ sourceTab: 'staging' });
      await flushPromises();
      expect(wrapper.get('[data-test="radar-error"]').text()).toContain('站点读取失败');
      expect(apiMocks.fetchUpstreamOverview).toHaveBeenCalledTimes(2);
      await wrapper.get('[data-test="radar-error-retry-btn"]').trigger('click');
      await flushPromises();
      expect(apiMocks.fetchUpstreamOverview).toHaveBeenCalledTimes(3);
      expect(wrapper.find('[data-test="radar-error"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('refreshes local data from either explicit control without syncing or dirtying the other tabs', async () => {
    const { wrapper } = await mountRadar();
    const request = apiMocks.fetchUpstreamPendingFeed;
    expect(request).toHaveBeenLastCalledWith({ excludeInFlight: true });
    const badges = vi.fn();
    const versions = () => [getAdmissionPipelineDirtyVersion('staging'), getAdmissionPipelineDirtyVersion('local')];
    const initial = versions();
    window.addEventListener(UPSTREAM_RADAR_UPDATED_EVENT, badges);
    try {
      await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
      await wrapper.get('[data-test="feed-refresh-btn"]').trigger('click');
      await flushPromises();
      expect(request).toHaveBeenLastCalledWith({ excludeInFlight: true, refresh: true });
      expect(badges).toHaveBeenCalledTimes(1);
      const refresh = wrapper.findAll('aside button').find(b => b.text() === '刷新')!;
      await refresh.trigger('click');
      await flushPromises();
      expect(request).toHaveBeenCalledTimes(3);
      expect(request).toHaveBeenLastCalledWith({ excludeInFlight: true, refresh: true });
      expect(badges).toHaveBeenCalledTimes(2);
      request.mockRejectedValueOnce(new Error('重读失败'));
      await refresh.trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-test="radar-error"]').text()).toContain('重读失败');
      expect(badges).toHaveBeenCalledTimes(2);
      request.mockResolvedValueOnce({});
      await wrapper.get('[data-test="creators-stale-retry-btn"]').trigger('click');
      await flushPromises();
      expect(request).toHaveBeenLastCalledWith({ excludeInFlight: true, refresh: true });
      expect(wrapper.get('[data-test="radar-error"]').text()).toContain('本地待补列表格式无效');
      expect(badges).toHaveBeenCalledTimes(2);
      await wrapper.get('[data-test="radar-error-retry-btn"]').trigger('click');
      await flushPromises();
      expect(request).toHaveBeenLastCalledWith({ excludeInFlight: true, refresh: true });
      expect(wrapper.find('[data-test="radar-error"]').exists()).toBe(false);
      expect(badges).toHaveBeenCalledTimes(3);
      expect(versions()).toEqual(initial);
      expect(apiMocks.triggerUpstreamSync).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(UPSTREAM_RADAR_UPDATED_EVENT, badges);
      wrapper.unmount();
    }
  });

  it('forces a retry on the failed site and refreshes the header once even if the site disappears', async () => {
    const first = (await apiMocks.fetchUpstreamSources.getMockImplementation()!()).sources[0];
    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [first, { ...first, source: 'synth-beta' }] });
    const { wrapper } = await mountRadar();
    const badges = vi.fn();
    window.addEventListener(UPSTREAM_RADAR_UPDATED_EVENT, badges);
    try {
      const site = wrapper.get('[data-test="radar-source-filter-synth-beta"]');
      const request = apiMocks.fetchUpstreamPendingFeed;
      apiMocks.fetchUpstreamOverview.mockRejectedValueOnce(new Error('offline'));
      await site.trigger('click');
      await flushPromises();
      expect(request).toHaveBeenLastCalledWith({ source: 'synth-beta', excludeInFlight: true });
      expect(badges).not.toHaveBeenCalled();
      apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [first] });
      await site.trigger('click');
      await flushPromises();
      expect(request.mock.calls.slice(-2)).toEqual([
        [{ source: 'synth-beta', excludeInFlight: true, refresh: true }],
        [{ excludeInFlight: true }]
      ]);
      expect(badges).toHaveBeenCalledTimes(1);
      expect(apiMocks.triggerUpstreamSync).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(UPSTREAM_RADAR_UPDATED_EVENT, badges);
      wrapper.unmount();
    }
  });

  it('counts only in-flight exclusions from the selected source and hides old badges on a source error', async () => {
    localStorage.removeItem('cosgallery:radar-view-mode');
    const first = (await apiMocks.fetchUpstreamSources.getMockImplementation()!()).sources[0];
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [first, { ...first, source: 'synth-beta', displayName: 'Synth Beta' }]
    });
    const row = (await apiMocks.fetchUpstreamOverview.getMockImplementation()!()).items[0];
    apiMocks.fetchUpstreamOverview.mockImplementation(async (source?: string) => ({
      items: [{ ...row, source: source ?? first.source, trackingGroup: 'owned', localWorkCount: 5, circuitBreakerTripped: true }]
    }));
    const empty = { creators: [], totalCreators: 0, totalEntries: 0, totalNewEntries: 0, totalPlaceholderEntries: 0 };
    apiMocks.fetchUpstreamPendingFeed.mockImplementation(async ({ source }: { source?: string }) => ({
      ...empty, inFlightExcludedCount: source === 'synth-beta' ? 0 : 3
    }));
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [{ id: 'A', status: 'open', counts: { pending: 3, claimed: 0, staged: 0, downloaded: 0, unpacking: 0, failed: 1 } }]
    });
    const { wrapper } = await mountRadar();
    const switchSource = async (source: string) => {
      await wrapper.get(`[data-test="radar-source-filter-${source}"]`).trigger('click');
      await flushPromises();
    };
    await switchSource('ecytt');
    expect(wrapper.get('[data-test="feed-all-inflight-empty"]').text()).toContain('3 条');
    await switchSource('synth-beta');
    expect(wrapper.find('[data-test="feed-empty-caught-up"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('已在转存/解包流程中');
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValueOnce(empty);
    await switchSource('ecytt');
    expect(wrapper.find('[data-test="feed-empty-caught-up"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('已在转存/解包流程中');
    expect(wrapper.get('[data-test="circuit-open-pill"]').text()).toContain('1 位博主');
    const menu = wrapper.get('[data-test="radar-maintenance-menu-btn"]');
    await menu.trigger('click');
    expect(wrapper.get('[data-test="open-global-backlog-btn"]').text()).toContain('1');
    await menu.trigger('click');
    apiMocks.fetchUpstreamOverview.mockRejectedValueOnce(new Error('offline'));
    await switchSource('synth-beta');
    expect(wrapper.find('[data-test="feed-stale-source-state"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="circuit-open-pill"]').exists()).toBe(false);
    await menu.trigger('click');
    expect(wrapper.get('[data-test="open-global-backlog-btn"]').text()).not.toContain('1');
    wrapper.unmount();
  });

  it('omits the hidden selection hint when only a placeholder is folded and toggles the group without unsubscribing', async () => {
    localStorage.removeItem('cosgallery:radar-view-mode');
    const entries = Array.from({ length: 6 }, (_, i) => ({
      entryId: 1000 + i, sourceOrder: i + 1, cleanTitle: '示例', isUpstreamPlaceholder: i === 5
    }));
    const group = { subscriptionId: 1, creatorId: 11, creatorName: 'Synth', source: 'ecytt', localWorkCount: 1, entries };
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({ creators: [group], totalCreators: 1, totalEntries: 6 });
    const { wrapper } = await mountRadar();
    const button = wrapper.get('[data-test="feed-select-creator-11"]');
    expect(button.text()).toBe('全选本组（5）');
    await button.trigger('click');
    expect(button.text()).toBe('取消本组勾选（5）');
    expect(wrapper.get('[data-test="cart-summary-text"]').text()).toContain('已选 1 位博主 · 5 条');
    await button.trigger('click');
    expect(wrapper.find('[data-test="radar-cart-bar"]').exists()).toBe(false);
    expect(apiMocks.deleteUpstreamSubscription).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  function mockOverLimitFeed() {
    localStorage.removeItem('cosgallery:radar-view-mode');
    const creators = Array.from({ length: 51 }, (_, i) => ({
      subscriptionId: i + 2, creatorId: i + 2, creatorName: `Synth-${i + 2}`, source: 'ecytt', localWorkCount: 1,
      entries: [{ entryId: 1000 + i, sourceOrder: 1, cleanTitle: '样例新作', declaredImages: 10 }]
    }));
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({ creators, totalCreators: 51, totalEntries: 51 });
  }

  it('blocks a peer override for an unverified skipped item after partial success until the feed is reread', async () => {
    localStorage.removeItem('cosgallery:radar-view-mode');
    const entries = [3, 2].map(entryId => ({ entryId, sourceOrder: entryId, cleanTitle: '新增' }));
    const group = { subscriptionId: 1, creatorId: 11, creatorName: 'SynthAlpha', source: 'ecytt', localWorkCount: 1, entries };
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({ creators: [group], totalCreators: 1, totalEntries: 2 });
    const submit = apiMocks.createOrAppendUpstreamStagingBatch;
    const receipt = await submit.getMockImplementation()!();
    submit.mockResolvedValueOnce({ ...receipt, ...peerSkipResult });
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [receipt.batch] });
    const { wrapper } = await mountRadar();
    try {
      const get = (id: string) => wrapper.get(`[data-test="${id}"]`);
      await get('feed-entry-check-3').setValue(true);
      await get('feed-entry-check-2').setValue(true);
      apiMocks.fetchUpstreamPendingFeed.mockRejectedValueOnce(new Error('feed offline'));
      await get('cart-submit-btn').trigger('click');
      await flushPromises();
      expect(get('radar-notice').text()).toContain(receipt.batch.id);
      expect(get('peer-skip-notice').text()).toContain('in-flight');
      expect(get('cart-review-warning').text()).toContain('重新读取');
      expect(get('cart-submit-btn').attributes('disabled')).toBeDefined();
      await get('force-peer-duplicate-btn').trigger('click');
      expect(submit).toHaveBeenCalledTimes(1);
      expect(get('force-peer-duplicate-btn').attributes('disabled')).toBeDefined();

      await get('feed-retry-btn').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="force-peer-duplicate-btn"]').exists()).toBe(false);
      expect((get('feed-entry-check-3').element as HTMLInputElement).checked).toBe(false);
      expect((get('feed-entry-check-2').element as HTMLInputElement).checked).toBe(true);
      await get('cart-submit-btn').trigger('click');
      await flushPromises();
      expect(submit).toHaveBeenNthCalledWith(2, { entryIds: [2], source: 'ecytt', batchId: receipt.batch.id });
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps a confirmed peer retry available when an unrelated cart entry needs review', async () => {
    mockOverLimitFeed();
    const submit = apiMocks.createOrAppendUpstreamStagingBatch;
    const receipt = await submit.getMockImplementation()!();
    submit.mockResolvedValueOnce({ ...receipt, ...peerSkipResult });
    // Isolate a stale cart entry from the distinct case where the batch itself is no longer available.
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [receipt.batch] });
    const { wrapper } = await mountRadar();
    try {
      const get = (id: string) => wrapper.get(`[data-test="${id}"]`);
      await get('feed-entry-check-1000').setValue(true);
      await get('radar-view-mode-creators').trigger('click');
      await flushPromises();
      apiMocks.fetchUpstreamPendingFeed.mockRejectedValueOnce(new Error('feed offline'));
      await get('enqueue-creator-staging-btn').trigger('click');
      await flushPromises();
      expect(get('cart-review-warning').text()).toContain('重新读取');
      await get('force-peer-duplicate-btn').trigger('click');
      await flushPromises();
      expect(submit).toHaveBeenNthCalledWith(2, {
        entryIds: [2], source: 'ecytt', batchId: receipt.batch.id, allowPeerDuplicate: true, excludeUpstreamPlaceholders: true
      });
    } finally {
      wrapper.unmount();
    }
  });

  it('blocks stale feed actions on a partial reread failure and retains selections through retry', async () => {
    mockOverLimitFeed();
    const { wrapper } = await mountRadar();
    try {
      const find = (id: string) => wrapper.find(`[data-test="${id}"]`);
      expect(find('feed-select-first-batch').exists()).toBe(true);
      await find('feed-entry-check-1000').setValue(true);
      await find('feed-entry-check-1001').setValue(true);
      apiMocks.fetchUpstreamPendingFeed.mockRejectedValueOnce(new Error('feed offline'));
      notifyAdmissionPipelineUpdated({ sourceTab: 'staging' });
      await flushPromises();
      expect(find('feed-select-all-visible-btn').exists()).toBe(false);
      expect(find('feed-entry-check-1001').exists()).toBe(false);
      expect(find('feed-error-state').text()).toContain('feed offline');
      expect(find('cart-submit-btn').attributes('disabled')).toBeDefined();
      await find('radar-view-mode-creators').trigger('click');
      await flushPromises();
      expect(find('cart-submit-btn').attributes('disabled')).toBeDefined();
      expect(find('cart-clear-btn').attributes('disabled')).toBeUndefined();
      expect(find('cart-review-warning').text()).toContain('重新读取');
      await find('cart-submit-btn').trigger('click');
      await find('radar-view-mode-feed').trigger('click');
      await find('feed-retry-btn').trigger('click');
      await flushPromises();
      expect((find('feed-entry-check-1000').element as HTMLInputElement).checked).toBe(true);
      expect((find('feed-entry-check-1001').element as HTMLInputElement).checked).toBe(true);
      expect(find('cart-submit-btn').attributes('disabled')).toBeUndefined();
      expect(apiMocks.createOrAppendUpstreamStagingBatch).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['offline', 'malformed'])('does not approve failed cart entries on a successful read of a different source (%s)', async failure => {
    mockOverLimitFeed();
    const first = (await apiMocks.fetchUpstreamSources.getMockImplementation()!()).sources[0];
    apiMocks.fetchUpstreamSources.mockResolvedValue({ sources: [first, { ...first, source: 'synth-beta' }] });
    const { wrapper } = await mountRadar();
    try {
      const get = (id: string) => wrapper.get(`[data-test="${id}"]`);
      await get('feed-entry-check-1001').setValue(true);
      if (failure === 'offline') apiMocks.fetchUpstreamPendingFeed.mockRejectedValueOnce(new Error('offline'));
      else apiMocks.fetchUpstreamPendingFeed.mockResolvedValueOnce({});
      notifyAdmissionPipelineUpdated({ sourceTab: 'staging' });
      await flushPromises();
      expect(get('feed-error-state').text()).toContain(failure === 'offline' ? 'offline' : '格式无效');
      apiMocks.fetchUpstreamPendingFeed.mockResolvedValueOnce({ creators: [], totalEntries: 0 });
      await get('radar-source-filter-synth-beta').trigger('click');
      await flushPromises();
      expect(get('cart-submit-btn').attributes('disabled')).toBeDefined();
      await get('radar-source-filter-all').trigger('click');
      await flushPromises();
      expect(get('cart-submit-btn').attributes('disabled')).toBeUndefined();
      expect((get('feed-entry-check-1001').element as HTMLInputElement).checked).toBe(true);
    } finally {
      wrapper.unmount();
    }
  });

  it('previews the creator cap for expanded matches before selection without truncating the cart', async () => {
    mockOverLimitFeed();
    const { wrapper } = await mountRadar();
    expect(wrapper.get('[data-test="feed-selection-limit"]').text()).toContain('51 位博主');
    expect(wrapper.get('[data-test="feed-selection-limit"]').text()).toContain('上限 50 位');
    expect(wrapper.find('[data-test="radar-cart-bar"]').exists()).toBe(false);
    await wrapper.get('[data-test="feed-select-all-visible-btn"]').trigger('click');
    expect(wrapper.get('[data-test="cart-summary-text"]').text()).toContain('已选 51 位博主');
    expect(wrapper.find('[data-test="feed-select-first-batch"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="cart-creator-limit-warning"]').text()).toContain('51 位博主');
    expect(wrapper.get('[data-test="cart-creator-limit-warning"]').text()).not.toContain('改选新建批次');
    expect(apiMocks.createOrAppendUpstreamStagingBatch).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('offers one explicit selection of the first eligible creators without dropping sources or submitting', async () => {
    localStorage.removeItem('cosgallery:radar-view-mode');
    const creators = Array.from({ length: 52 }, (_, i) => ({
      subscriptionId: i + 1, creatorId: i + 1, creatorName: `Synth-${i + 1}`, source: 'ecytt', localWorkCount: 1,
      entries: [{ entryId: 1000 + i, sourceOrder: 1, cleanTitle: '样例新作', declaredImages: 10, orderCollision: i === 0 }]
    }));
    // The second source for creator 2 comes after creator 52, with one collapsed item.
    creators.push({ ...creators[1]!, subscriptionId: 99, source: 'costuan',
      entries: Array.from({ length: 6 }, (_, i) => ({
        entryId: 2000 + i, sourceOrder: 10 + i, cleanTitle: '同博主另一来源', declaredImages: 10, orderCollision: false
      })) });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({ creators, totalCreators: 52, totalEntries: 58 });
    const { wrapper } = await mountRadar();
    try {
      await wrapper.get('[data-test="feed-select-first-batch"]').trigger('click');
      expect(wrapper.get('[data-test="cart-summary-text"]').text()).toContain('已选 50 位博主 · 55 条');
      expect(wrapper.find('[data-test="feed-select-first-batch"]').exists()).toBe(false);
      const checked = (id: number) => (wrapper.get(`[data-test="feed-entry-check-${id}"]`).element as HTMLInputElement).checked;
      expect(checked(1000)).toBe(false);
      expect(checked(1050)).toBe(true);
      expect(checked(1051)).toBe(false);
      expect(checked(2004)).toBe(true);
      expect(wrapper.get('[data-test="cart-submit-btn"]').attributes('disabled')).toBeUndefined();
      expect(apiMocks.createOrAppendUpstreamStagingBatch).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it('Phase 3: enforces 50-creator batch pre-check, shares cart across feed <-> creators, retains cart on enqueue error, and hides sticky cart bar when modals open', async () => {
    localStorage.removeItem('cosgallery:radar-view-mode');

    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        {
          subscriptionId: 1,
          source: 'ecytt',
          creatorId: 11,
          creatorName: 'SynthAlpha',
          preference: 'liked',
          localWorkCount: 5,
          trackingGroup: 'owned',
          sourceCollectionId: 'post:7001',
          wpPostId: 7001,
          collectionTitle: 'SynthAlpha 合集',
          declaredWorkCount: 2,
          collectionUrl: 'https://upstream-wp.example/7001.html',
          lastModifiedGmt: '2026-12-11T10:00:00',
          lastUpdateNote: null,
          lastSyncedAt: '2026-12-11T10:00:00.000Z',
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          counts: { totalActiveEntries: 2, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 1, totalLegacyCostuanCoMigrations: 0 }
        },
        {
          subscriptionId: 2,
          source: 'ecytt',
          creatorId: 12,
          creatorName: 'SynthBeta',
          preference: null,
          localWorkCount: 3,
          trackingGroup: 'owned',
          sourceCollectionId: 'post:7002',
          wpPostId: 7002,
          collectionTitle: 'SynthBeta 合集',
          declaredWorkCount: 2,
          collectionUrl: 'https://upstream-wp.example/7002.html',
          lastModifiedGmt: '2026-12-11T09:00:00',
          lastUpdateNote: null,
          lastSyncedAt: '2026-12-11T10:00:00.000Z',
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          counts: { totalActiveEntries: 2, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 2, totalLegacyCostuanCoMigrations: 0 }
        }
      ]
    });

    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [
        {
          subscriptionId: 1,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          localWorkCount: 5,
          lastModifiedGmt: '2026-12-11T10:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: 10,
          isUnbaselined: false,
          totalNetMissing: 1,
          unscheduledNetMissing: 1,
          newNetMissingCount: 1,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 9301,
              sourceOrder: 11,
              sourceOrderLabel: 'NO.011',
              cleanTitle: 'Alpha 新套',
              mediaSummary: '30P 200MB',
              declaredImages: 30,
              declaredVideos: null,
              declaredBytes: 209715200,
              firstSeenAt: '2026-12-11T10:00:00.000Z',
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

    apiMocks.fetchCreatorReconciliation.mockImplementation(async (creatorId: number) => ({
      source: 'ecytt',
      subscriptionId: creatorId === 12 ? 2 : 1,
      creatorId,
      creatorName: creatorId === 12 ? 'SynthBeta' : 'SynthAlpha',
      localWorkCount: 3,
      trackingGroup: 'owned',
      sourceCollectionId: creatorId === 12 ? 'post:7002' : 'post:7001',
      wpPostId: creatorId === 12 ? 7002 : 7001,
      collectionTitle: creatorId === 12 ? 'SynthBeta 合集' : 'SynthAlpha 合集',
      declaredWorkCount: 2,
      collectionUrl: 'https://upstream-wp.example/7002.html',
      lastModifiedGmt: '2026-12-11T09:00:00',
      lastUpdateNote: null,
      lastSyncedAt: '2026-12-11T10:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: { totalActiveEntries: 2, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 2, totalLegacyCostuanCoMigrations: 0 },
      buckets: {
        netMissing:
          creatorId === 12
            ? [
                {
                  entryId: 9401,
                  entryKey: 'ord:21',
                  sourceOrder: 21,
                  sourceOrderLabel: 'NO.021',
                  rawTitle: 'NO.021 Beta 新套 [25P 150MB]',
                  cleanTitle: 'Beta 新套',
                  mediaSummary: '25P 150MB',
                  declaredImages: 25,
                  declaredVideos: null,
                  declaredBytes: 157286400,
                  orderCollision: false,
                  firstSeenAt: '2026-12-11T09:00:00.000Z',
                  lastSeenAt: '2026-12-11T09:00:00.000Z',
                  bucket: 'net_missing',
                  subKind: null,
                  canOneClickConfirm: false,
                  reason: '新增待补',
                  recommendedLocalWorkId: null,
                  legacyCostuanCoMigrationCount: 0,
                  candidates: [],
                  collectionUrl: null,
                  isUpstreamPlaceholder: false
                },
                {
                  entryId: 9402,
                  entryKey: 'ord:22',
                  sourceOrder: 22,
                  sourceOrderLabel: 'NO.022',
                  rawTitle: 'NO.022 暂缺待补档',
                  cleanTitle: '暂缺待补档',
                  mediaSummary: null,
                  declaredImages: null,
                  declaredVideos: null,
                  declaredBytes: null,
                  orderCollision: false,
                  firstSeenAt: '2026-12-11T09:00:00.000Z',
                  lastSeenAt: '2026-12-11T09:00:00.000Z',
                  bucket: 'net_missing',
                  subKind: null,
                  canOneClickConfirm: false,
                  reason: '新增待补',
                  recommendedLocalWorkId: null,
                  legacyCostuanCoMigrationCount: 0,
                  candidates: [],
                  collectionUrl: null,
                  isUpstreamPlaceholder: true
                }
              ]
            : [
                {
                  entryId: 9301,
                  entryKey: 'ord:11',
                  sourceOrder: 11,
                  sourceOrderLabel: 'NO.011',
                  rawTitle: 'NO.011 Alpha 新套 [30P 200MB]',
                  cleanTitle: 'Alpha 新套',
                  mediaSummary: '30P 200MB',
                  declaredImages: 30,
                  declaredVideos: null,
                  declaredBytes: 209715200,
                  orderCollision: false,
                  firstSeenAt: '2026-12-11T10:00:00.000Z',
                  lastSeenAt: '2026-12-11T10:00:00.000Z',
                  bucket: 'net_missing',
                  subKind: null,
                  canOneClickConfirm: false,
                  reason: '新增待补',
                  recommendedLocalWorkId: null,
                  legacyCostuanCoMigrationCount: 0,
                  candidates: [],
                  collectionUrl: null,
                  isUpstreamPlaceholder: false
                }
              ],
        likelyOwnedUnaccepted: [],
        confirmedSatisfied: [],
        ignored: []
      }
    }));

    // Existing open batch already has 49 distinct creators (IDs 1001..1049) -> adding 2 new creators (11, 12) hits 51 > 50!
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [
        {
          id: '2026-12-11-nearly-full',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          localUnpackInboxRoot: 'R:\\cos原始压缩包',
          maxCreators: 50,
          creatorCount: 49,
          creators: Array.from({ length: 49 }, (_, i) => ({
            creatorId: 1001 + i,
            creatorName: `Existing${i}`,
            source: 'ecytt',
            cloudTargetRelativeDir: `2026-12-11-nearly-full/ecytt__Existing${i}`,
            totalTasks: 1,
            stagedOrBeyond: 0,
            failedTasks: 0
          })),
          status: 'open',
          counts: { total: 49, pending: 49, claimed: 0, staged: 0, downloaded: 0, unpacking: 0, unpacked: 0, ingested: 0, failed: 0, cancelled: 0 },
          createdAt: '2026-12-11T08:00:00.000Z',
          updatedAt: '2026-12-11T08:00:00.000Z'
        }
      ]
    });

    // (Removed initial mockRejectedValueOnce here; queued right before step 5 cart failure test.)

    const { wrapper } = await mountRadar();

    // 1. Check creator 11 entry 9301 in feed view
    await wrapper.get('[data-test="feed-entry-check-9301"]').setValue(true);
    await flushPromises();
    expect(wrapper.get('[data-test="cart-summary-text"]').text()).toContain('已选 1 位博主 · 1 条');

    // 2. Modal avoidance: opening Help modal hides sticky cart bar; closing restores it
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="radar-help-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="radar-cart-bar"]').exists()).toBe(false);
    await wrapper.get('[data-test="radar-help-modal"] button').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="radar-cart-bar"]').exists()).toBe(true);

    // 3. Switch to creators view -> creator 11's 9301 is ALREADY checked; switch to creator 12, verify placeholder badge & skips placeholder 9402
    await wrapper.get('[data-test="radar-view-mode-creators"]').trigger('click');
    await flushPromises();
    expect((wrapper.get('[data-test="staging-check-9301"]').element as HTMLInputElement).checked).toBe(true);
    await wrapper.get('[data-test="creator-row-12"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-test="entry-placeholder-badge-9402"]').text()).toContain('上游缺档占位');
    // P2-1: Whole-creator button restores subscriptionIds submission (backend live reconciliation + placeholder skip)
    // and clears creator 12's cart entries on success while preserving creator 11's cart entry (9301)
    await wrapper.get('[data-test="staging-check-9401"]').setValue(true);
    await flushPromises();
    expect(wrapper.get('[data-test="cart-summary-text"]').text()).toContain('已选 2 位博主 · 2 条');
    await wrapper.get('[data-test="enqueue-creator-staging-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenCalledWith({
      subscriptionIds: [2],
      source: 'ecytt'
    });
    expect((wrapper.get('[data-test="staging-check-9401"]').element as HTMLInputElement).checked).toBe(false);
    expect(wrapper.get('[data-test="cart-summary-text"]').text()).toContain('已选 1 位博主 · 1 条');
    // Re-queue mock rejection for step 5 cart failure test
    apiMocks.createOrAppendUpstreamStagingBatch.mockRejectedValueOnce(new Error('服务暂时繁忙'));

    await wrapper.get('[data-test="select-all-staging-entries-btn"]').trigger('click');
    await flushPromises();

    // 9401 is checked, placeholder 9402 is NOT auto-checked; shared cart now holds BOTH creators (9301 + 9401)!
    expect((wrapper.get('[data-test="staging-check-9401"]').element as HTMLInputElement).checked).toBe(true);
    expect((wrapper.get('[data-test="staging-check-9402"]').element as HTMLInputElement).checked).toBe(false);
    expect(wrapper.get('[data-test="cart-summary-text"]').text()).toContain('已选 2 位博主 · 2 条');

    // 4. 50-creator batch pre-check: selecting the 49-creator batch shows red alert & disables submit
    await wrapper.get('[data-test="cart-target-batch-select"]').setValue('2026-12-11-nearly-full');
    await flushPromises();
    expect(wrapper.get('[data-test="cart-creator-limit-warning"]').text()).toContain('51 位博主');
    expect((wrapper.get('[data-test="cart-submit-btn"]').element as HTMLButtonElement).disabled).toBe(true);

    // Switching back to auto-new batch re-enables submit
    await wrapper.get('[data-test="cart-target-batch-select"]').setValue('');
    await flushPromises();
    expect(wrapper.find('[data-test="cart-creator-limit-warning"]').exists()).toBe(false);
    expect((wrapper.get('[data-test="cart-submit-btn"]').element as HTMLButtonElement).disabled).toBe(false);

    // 5. Round 1 P2-2 guardrail: failed enqueue keeps BOTH entries in cart; retry submits both and clears cart
    await wrapper.get('[data-test="cart-submit-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="radar-error"]').text()).toContain('服务暂时繁忙');
    expect(wrapper.get('[data-test="cart-summary-text"]').text()).toContain('已选 2 位博主 · 2 条');

    await wrapper.get('[data-test="cart-submit-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenLastCalledWith({
      entryIds: [9301, 9401],
      source: 'ecytt'
    });
    expect(wrapper.find('[data-test="radar-cart-bar"]').exists()).toBe(false);

    wrapper.unmount();
  });

  it('Phase 3 Round 2 P1-1: inspecting non-first creator from feed issues exactly 1 reconciliation call and discards stale out-of-order responses', async () => {
    localStorage.removeItem('cosgallery:radar-view-mode');

    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        {
          subscriptionId: 1,
          source: 'ecytt',
          creatorId: 11,
          creatorName: 'SynthAlpha',
          preference: 'liked',
          localWorkCount: 5,
          trackingGroup: 'owned',
          sourceCollectionId: 'post:7001',
          wpPostId: 7001,
          collectionTitle: 'SynthAlpha 合集',
          declaredWorkCount: 2,
          collectionUrl: 'https://upstream-wp.example/7001.html',
          lastModifiedGmt: '2026-12-11T10:00:00',
          lastUpdateNote: null,
          lastSyncedAt: '2026-12-11T10:00:00.000Z',
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          counts: { totalActiveEntries: 2, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 1, totalLegacyCostuanCoMigrations: 0 }
        },
        {
          subscriptionId: 2,
          source: 'ecytt',
          creatorId: 12,
          creatorName: 'SynthBeta',
          preference: null,
          localWorkCount: 3,
          trackingGroup: 'owned',
          sourceCollectionId: 'post:7002',
          wpPostId: 7002,
          collectionTitle: 'SynthBeta 合集',
          declaredWorkCount: 2,
          collectionUrl: 'https://upstream-wp.example/7002.html',
          lastModifiedGmt: '2026-12-11T09:00:00',
          lastUpdateNote: null,
          lastSyncedAt: '2026-12-11T09:00:00.000Z',
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          counts: { totalActiveEntries: 2, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 1, totalLegacyCostuanCoMigrations: 0 }
        }
      ]
    });

    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [
        {
          subscriptionId: 1,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          localWorkCount: 5,
          lastModifiedGmt: '2026-12-11T10:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: 10,
          isUnbaselined: false,
          totalNetMissing: 1,
          unscheduledNetMissing: 1,
          newNetMissingCount: 1,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 9501,
              sourceOrder: 11,
              sourceOrderLabel: 'NO.011',
              cleanTitle: 'Alpha 新套',
              mediaSummary: '30P 200MB',
              declaredImages: 30,
              declaredVideos: null,
              declaredBytes: 209715200,
              firstSeenAt: '2026-12-11T10:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false
            }
          ]
        },
        {
          subscriptionId: 2,
          creatorId: 12,
          creatorName: 'SynthBeta',
          source: 'ecytt',
          localWorkCount: 3,
          lastModifiedGmt: '2026-12-11T09:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: 20,
          isUnbaselined: false,
          totalNetMissing: 1,
          unscheduledNetMissing: 1,
          newNetMissingCount: 1,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 9502,
              sourceOrder: 21,
              sourceOrderLabel: 'NO.021',
              cleanTitle: 'Beta 新套',
              mediaSummary: '25P 150MB',
              declaredImages: 25,
              declaredVideos: null,
              declaredBytes: 157286400,
              firstSeenAt: '2026-12-11T09:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false
            }
          ]
        }
      ],
      totalCreators: 2,
      totalEntries: 2,
      totalNewEntries: 2,
      totalPlaceholderEntries: 0,
      inFlightExcludedCount: 0
    });

    const buildRec = (creatorId: number, creatorName: string) => ({
      source: 'ecytt',
      subscriptionId: creatorId === 12 ? 2 : 1,
      creatorId,
      creatorName,
      localWorkCount: creatorId === 12 ? 3 : 5,
      trackingGroup: 'owned' as const,
      sourceCollectionId: creatorId === 12 ? 'post:7002' : 'post:7001',
      wpPostId: creatorId === 12 ? 7002 : 7001,
      collectionTitle: `${creatorName} 合集`,
      declaredWorkCount: 2,
      collectionUrl: null,
      lastModifiedGmt: '2026-12-11T09:00:00',
      lastUpdateNote: null,
      lastSyncedAt: '2026-12-11T09:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: { totalActiveEntries: 1, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 0, totalLegacyCostuanCoMigrations: 0 },
      buckets: { netMissing: [], likelyOwnedUnaccepted: [], confirmedSatisfied: [], ignored: [] }
    });

    apiMocks.fetchCreatorReconciliation.mockImplementation(async (creatorId: number) =>
      buildRec(creatorId, creatorId === 12 ? 'SynthBeta' : 'SynthAlpha')
    );

    const { wrapper } = await mountRadar();

    // Feed mode mount must NOT pre-fetch creator reconciliation
    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledTimes(0);

    // 1. Clicking '按博主查看 ▸' on non-first creator 12 must issue ONLY 1 call for creator 12 (never creator 11!)
    await wrapper.get('[data-test="feed-inspect-creator-12"]').trigger('click');
    await flushPromises();

    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledTimes(1);
    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledWith(12, 'ecytt');
    expect(wrapper.text()).toContain('SynthBeta 合集');

    // 2. Out-of-order response protection: slow response for creator 11 MUST NOT overwrite newer fast response for creator 12
    let resolveSlowCreator11!: (val: unknown) => void;
    apiMocks.fetchCreatorReconciliation
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlowCreator11 = resolve;
          })
      )
      .mockResolvedValueOnce(buildRec(12, 'SynthBeta'));

    // Click creator 11 (slow), then immediately click creator 12 (fast)
    await wrapper.get('[data-test="creator-row-11"]').trigger('click');
    await wrapper.get('[data-test="creator-row-12"]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('SynthBeta 合集');

    // Now resolve the stale slow request for creator 11 -> MUST be discarded!
    resolveSlowCreator11(buildRec(11, 'SynthAlpha'));
    await flushPromises();
    expect(wrapper.text()).toContain('SynthBeta 合集');
    expect(wrapper.text()).not.toContain('SynthAlpha 合集');

    wrapper.unmount();
  });

  it('Phase 3 Round 2 P2-1: surfaces pending-feed load error with role="alert" and retry button instead of empty filter state', async () => {
    localStorage.removeItem('cosgallery:radar-view-mode');

    apiMocks.fetchUpstreamPendingFeed
      .mockRejectedValueOnce(new Error('待补新更接口暂时不可用'))
      .mockResolvedValueOnce({
        creators: [
          {
            subscriptionId: 1,
            creatorId: 11,
            creatorName: 'SynthAlpha',
            source: 'ecytt',
            localWorkCount: 5,
            lastModifiedGmt: '2026-12-11T10:00:00',
            lastUpdateNote: null,
            reliableHighWaterMark: 10,
            isUnbaselined: false,
            totalNetMissing: 1,
            unscheduledNetMissing: 1,
            newNetMissingCount: 1,
            historicalNetMissingCount: 0,
            entries: [
              {
                entryId: 9601,
                sourceOrder: 11,
                sourceOrderLabel: 'NO.011',
                cleanTitle: '恢复后新套',
                mediaSummary: '30P 200MB',
                declaredImages: 30,
                declaredVideos: null,
                declaredBytes: 209715200,
                firstSeenAt: '2026-12-11T10:00:00.000Z',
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

    const { wrapper } = await mountRadar();

    // Must show explicit error card with role="alert" + retry button, NOT fake empty filter state!
    const errCard = wrapper.get('[data-test="feed-error-state"]');
    expect(errCard.attributes('role')).toBe('alert');
    expect(errCard.text()).toContain('待补新更接口暂时不可用');
    expect(wrapper.find('[data-test="feed-empty-filtered"]').exists()).toBe(false);

    // Clicking '重试加载' recovers the pending feed cleanly
    await wrapper.get('[data-test="feed-retry-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="feed-error-state"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="feed-creator-card-11"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('恢复后新套');

    wrapper.unmount();
  });

  it('Round 3 P1-3: prunes owned cart strictly by fresh pendingFeed (no stale reconciliation revival) while preserving two roster_only creators across view refreshes', async () => {
    localStorage.setItem('cosgallery:radar-view-mode', 'creators');

    const overviewItems = [
      {
        subscriptionId: 1,
        source: 'ecytt',
        creatorId: 11,
        creatorName: 'SynthOwned11',
        preference: 'liked',
        localWorkCount: 5,
        trackingGroup: 'owned' as const,
        sourceCollectionId: 'post:7011',
        wpPostId: 7011,
        collectionTitle: 'SynthOwned11 合集',
        declaredWorkCount: 2,
        collectionUrl: null,
        lastModifiedGmt: '2026-12-12T08:00:00',
        lastUpdateNote: null,
        lastSyncedAt: '2026-12-12T08:00:00.000Z',
        circuitBreakerTripped: false,
        circuitBreakerReason: null,
        counts: { totalActiveEntries: 1, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 1, totalLegacyCostuanCoMigrations: 0 }
      },
      {
        subscriptionId: 21,
        source: 'ecytt',
        creatorId: 21,
        creatorName: 'SynthRoster21',
        preference: null,
        localWorkCount: 0,
        trackingGroup: 'roster_only' as const,
        sourceCollectionId: 'post:7021',
        wpPostId: 7021,
        collectionTitle: 'SynthRoster21 合集',
        declaredWorkCount: 1,
        collectionUrl: null,
        lastModifiedGmt: '2026-12-12T07:00:00',
        lastUpdateNote: null,
        lastSyncedAt: '2026-12-12T07:00:00.000Z',
        circuitBreakerTripped: false,
        circuitBreakerReason: null,
        counts: { totalActiveEntries: 1, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 1, totalLegacyCostuanCoMigrations: 0 }
      },
      {
        subscriptionId: 22,
        source: 'ecytt',
        creatorId: 22,
        creatorName: 'SynthRoster22',
        preference: null,
        localWorkCount: 0,
        trackingGroup: 'roster_only' as const,
        sourceCollectionId: 'post:7022',
        wpPostId: 7022,
        collectionTitle: 'SynthRoster22 合集',
        declaredWorkCount: 1,
        collectionUrl: null,
        lastModifiedGmt: '2026-12-12T06:00:00',
        lastUpdateNote: null,
        lastSyncedAt: '2026-12-12T06:00:00.000Z',
        circuitBreakerTripped: false,
        circuitBreakerReason: null,
        counts: { totalActiveEntries: 1, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 1, totalLegacyCostuanCoMigrations: 0 }
      }
    ];
    apiMocks.fetchUpstreamOverview.mockResolvedValue({ items: overviewItems });

    let owned9701StillMissing = true;
    let roster21EntryStillMissing = true;

    apiMocks.fetchUpstreamPendingFeed.mockImplementation(async () => ({
      creators: owned9701StillMissing
        ? [
            {
              subscriptionId: 1,
              creatorId: 11,
              creatorName: 'SynthOwned11',
              source: 'ecytt',
              localWorkCount: 5,
              lastModifiedGmt: '2026-12-12T08:00:00',
              lastUpdateNote: null,
              reliableHighWaterMark: 10,
              isUnbaselined: false,
              totalNetMissing: 1,
              unscheduledNetMissing: 1,
              newNetMissingCount: 1,
              historicalNetMissingCount: 0,
              entries: [
                {
                  entryId: 9701,
                  sourceOrder: 11,
                  sourceOrderLabel: 'NO.011',
                  cleanTitle: 'Owned Set 11',
                  mediaSummary: '20P 100MB',
                  declaredImages: 20,
                  declaredVideos: null,
                  declaredBytes: 104857600,
                  firstSeenAt: '2026-12-12T08:00:00.000Z',
                  isHistorical: false,
                  stagingStatus: null,
                  stagingBatchId: null,
                  isUpstreamPlaceholder: false
                }
              ]
            }
          ]
        : [],
      totalCreators: owned9701StillMissing ? 1 : 0,
      totalEntries: owned9701StillMissing ? 1 : 0,
      totalNewEntries: owned9701StillMissing ? 1 : 0,
      totalPlaceholderEntries: 0,
      inFlightExcludedCount: 0
    }));

    const makeRec = (creatorId: number, entryId: number | null, trackingGroup: 'owned' | 'roster_only') => ({
      source: 'ecytt',
      subscriptionId: creatorId === 11 ? 1 : creatorId,
      creatorId,
      creatorName: creatorId === 11 ? 'SynthOwned11' : `SynthRoster${creatorId}`,
      localWorkCount: trackingGroup === 'owned' ? 5 : 0,
      trackingGroup,
      sourceCollectionId: `post:70${creatorId}`,
      wpPostId: 7000 + creatorId,
      collectionTitle: `Creator ${creatorId} 合集`,
      declaredWorkCount: 1,
      collectionUrl: null,
      lastModifiedGmt: '2026-12-12T08:00:00',
      lastUpdateNote: null,
      lastSyncedAt: '2026-12-12T08:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: {
        totalActiveEntries: entryId ? 1 : 0,
        confirmedSatisfied: 0,
        likelyOwnedUnaccepted: 0,
        likelyOwnedConfirmable: 0,
        likelyOwnedOtherSourceOnly: 0,
        likelyOwnedAmbiguous: 0,
        netMissing: entryId ? 1 : 0,
        totalLegacyCostuanCoMigrations: 0
      },
      buckets: {
        netMissing: entryId
          ? [
              {
                entryId,
                entryKey: `ord:${entryId}`,
                sourceOrder: entryId,
                sourceOrderLabel: `NO.${entryId}`,
                rawTitle: `NO.${entryId} Set`,
                cleanTitle: `Set ${entryId}`,
                mediaSummary: '20P',
                declaredImages: 20,
                declaredVideos: null,
                declaredBytes: null,
                orderCollision: false,
                firstSeenAt: '2026-12-12T08:00:00.000Z',
                lastSeenAt: '2026-12-12T08:00:00.000Z',
                bucket: 'net_missing',
                subKind: null,
                canOneClickConfirm: false,
                reason: '新增待补',
                recommendedLocalWorkId: null,
                legacyCostuanCoMigrationCount: 0,
                candidates: [],
                collectionUrl: null
              }
            ]
          : [],
        likelyOwnedUnaccepted: [],
        confirmedSatisfied: [],
        ignored: []
      }
    });

    apiMocks.fetchCreatorReconciliation.mockImplementation(async (creatorId: number) => {
      if (creatorId === 11) {
        // Deliberately simulate stale reconciliation still returning 9701 on initial mount before feed drops it
        return makeRec(11, owned9701StillMissing ? 9701 : null, 'owned');
      }
      if (creatorId === 21) {
        return makeRec(21, roster21EntryStillMissing ? 9801 : null, 'roster_only');
      }
      return makeRec(22, 9802, 'roster_only');
    });

    const { wrapper } = await mountRadar();

    // 1. Check owned creator 11's entry 9701
    await wrapper.get('[data-test="staging-check-9701"]').setValue(true);
    await flushPromises();
    expect(wrapper.get('[data-test="radar-cart-pill"]').text()).toContain('1 位博主 · 1 条');

    // 2. Switch to roster_only group and check entries from TWO roster_only creators (21 -> 9801, 22 -> 9802)
    await wrapper.get('[data-test="group-tab-roster"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="staging-check-9801"]').setValue(true);
    await flushPromises();
    await wrapper.get('[data-test="creator-row-22"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="staging-check-9802"]').setValue(true);
    await flushPromises();
    expect(wrapper.get('[data-test="radar-cart-pill"]').text()).toContain('3 位博主 · 3 条');

    // 3. While STILL in creators mode (reconciliation.value holds 9701), execute global HWM backlog ignore!
    // Even if subsequent creator reconciliation is still pending/stale, owned 9701 MUST be pruned immediately by fresh pendingFeed
    // while BOTH roster_only entries (9801, 9802) MUST survive!
    await wrapper.get('[data-test="group-tab-owned"]').trigger('click');
    await flushPromises();
    apiMocks.fetchUpstreamBacklogPreview.mockResolvedValue({
      source: 'ecytt',
      generatedAt: '2026-12-12T08:00:00.000Z',
      hwmCleanup: {
        totalHistoricalEntries: 1,
        totalPreservedNewEntries: 0,
        creatorsCount: 1,
        hwmAlreadyIgnoredCount: 0,
        creators: [
          {
            creatorId: 11,
            creatorName: 'SynthOwned11',
            localWorkCount: 5,
            reliableHighWaterMark: 11,
            historicalCount: 1,
            preservedNewCount: 0,
            hwmAlreadyIgnoredCount: 0,
            sampleHistoricalTitles: ['NO.011 Owned Set 11']
          }
        ]
      },
      tier0Confirm: {
        totalConfirmableEntries: 0,
        totalCoMigrationCount: 0,
        creatorsCount: 0,
        creators: []
      },
      highConfidenceManual: {
        totalEntries: 0,
        totalCoMigrationCount: 0,
        creatorsCount: 0,
        creators: []
      }
    });
    apiMocks.ignoreUpstreamHistoricalBacklog.mockImplementationOnce(async () => {
      owned9701StillMissing = false;
      return { affectedCreators: 1, ignoredCount: 1, preservedNewCount: 0 };
    });

    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-global-backlog-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="backlog-hwm-execute-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="close-global-backlog-btn"]').trigger('click');
    await flushPromises();

    // Owned 9701 was pruned immediately; BOTH roster_only entries (9801, 9802) survived!
    expect(wrapper.get('[data-test="radar-cart-pill"]').text()).toContain('2 位博主 · 2 条');

    // Cross-view refresh in feed mode ALSO keeps both roster_only entries intact
    await wrapper.get('[data-test="radar-view-mode-feed"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="feed-refresh-btn"]').exists()).toBe(false);
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="feed-refresh-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.triggerUpstreamSync).not.toHaveBeenCalled();
    expect(wrapper.get('[data-test="radar-cart-pill"]').text()).toContain('2 位博主 · 2 条');

    // 4. Switch back to creators mode -> roster 21 refreshes with 9801 gone -> ONLY 9801 is pruned, roster 22's 9802 remains!
    roster21EntryStillMissing = false;
    await wrapper.get('[data-test="radar-view-mode-creators"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="group-tab-roster"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="creator-row-21"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="radar-cart-pill"]').text()).toContain('1 位博主 · 1 条');

    wrapper.unmount();
  });

  it('Round 3 P2-3: inspecting creator from feed clears stale sidebar filters and suppresses cross-group watcher auto-select overwrite', async () => {
    localStorage.setItem('cosgallery:radar-view-mode', 'creators');

    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        {
          subscriptionId: 1,
          source: 'ecytt',
          creatorId: 11,
          creatorName: 'SynthAlpha',
          preference: 'liked',
          localWorkCount: 5,
          trackingGroup: 'owned',
          sourceCollectionId: 'post:7001',
          wpPostId: 7001,
          collectionTitle: 'SynthAlpha 合集',
          declaredWorkCount: 2,
          collectionUrl: null,
          lastModifiedGmt: '2026-12-12T10:00:00',
          lastUpdateNote: null,
          lastSyncedAt: '2026-12-12T10:00:00.000Z',
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          counts: { totalActiveEntries: 1, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 1, totalLegacyCostuanCoMigrations: 0 }
        },
        {
          subscriptionId: 2,
          source: 'ecytt',
          creatorId: 12,
          creatorName: 'SynthBetaTarget',
          preference: null,
          localWorkCount: 3,
          trackingGroup: 'owned',
          sourceCollectionId: 'post:7002',
          wpPostId: 7002,
          collectionTitle: 'SynthBetaTarget 合集',
          declaredWorkCount: 2,
          collectionUrl: null,
          lastModifiedGmt: '2026-12-12T09:00:00',
          lastUpdateNote: null,
          lastSyncedAt: '2026-12-12T09:00:00.000Z',
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          counts: { totalActiveEntries: 1, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 1, totalLegacyCostuanCoMigrations: 0 }
        },
        {
          subscriptionId: 3,
          source: 'ecytt',
          creatorId: 31,
          creatorName: 'SynthRosterOnly',
          preference: null,
          localWorkCount: 0,
          trackingGroup: 'roster_only',
          sourceCollectionId: 'post:7031',
          wpPostId: 7031,
          collectionTitle: 'SynthRosterOnly 合集',
          declaredWorkCount: 1,
          collectionUrl: null,
          lastModifiedGmt: '2026-12-12T08:00:00',
          lastUpdateNote: null,
          lastSyncedAt: '2026-12-12T08:00:00.000Z',
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          counts: { totalActiveEntries: 1, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 1, totalLegacyCostuanCoMigrations: 0 }
        }
      ]
    });

    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [
        {
          subscriptionId: 2,
          creatorId: 12,
          creatorName: 'SynthBetaTarget',
          source: 'ecytt',
          localWorkCount: 3,
          lastModifiedGmt: '2026-12-12T09:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: 10,
          isUnbaselined: false,
          totalNetMissing: 1,
          unscheduledNetMissing: 1,
          newNetMissingCount: 1,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 9912,
              sourceOrder: 12,
              sourceOrderLabel: 'NO.012',
              cleanTitle: 'Target Set',
              mediaSummary: '20P 100MB',
              declaredImages: 20,
              declaredVideos: null,
              declaredBytes: 104857600,
              firstSeenAt: '2026-12-12T09:00:00.000Z',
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

    const buildRec = (creatorId: number, creatorName: string) => ({
      source: 'ecytt',
      subscriptionId: creatorId === 12 ? 2 : creatorId === 31 ? 3 : 1,
      creatorId,
      creatorName,
      localWorkCount: creatorId === 31 ? 0 : 3,
      trackingGroup: creatorId === 31 ? ('roster_only' as const) : ('owned' as const),
      sourceCollectionId: `post:70${creatorId}`,
      wpPostId: 7000 + creatorId,
      collectionTitle: `${creatorName} 合集`,
      declaredWorkCount: 1,
      collectionUrl: null,
      lastModifiedGmt: '2026-12-12T09:00:00',
      lastUpdateNote: null,
      lastSyncedAt: '2026-12-12T09:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: { totalActiveEntries: 1, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 0, totalLegacyCostuanCoMigrations: 0 },
      buckets: { netMissing: [], likelyOwnedUnaccepted: [], confirmedSatisfied: [], ignored: [] }
    });

    apiMocks.fetchCreatorReconciliation.mockImplementation(async (creatorId: number) =>
      buildRec(creatorId, creatorId === 12 ? 'SynthBetaTarget' : creatorId === 31 ? 'SynthRosterOnly' : 'SynthAlpha')
    );

    const { wrapper } = await mountRadar();

    // Put sidebar into non-default 'roster_only' group + stale search query + 'liked' quick filter (which would hide SynthBetaTarget!)
    await wrapper.get('[data-test="group-tab-roster"]').trigger('click');
    await wrapper.get('[data-test="creator-search-input"]').setValue('SynthAlpha');
    await wrapper.get('[data-test="creator-filter-liked"]').trigger('click');
    await flushPromises();

    // Switch to feed mode, reset mock call counter, and inspect creator 12 (with delayed response + subsequent quick switch protection)
    await wrapper.get('[data-test="radar-view-mode-feed"]').trigger('click');
    await flushPromises();
    apiMocks.fetchCreatorReconciliation.mockClear();

    let resolveTarget12!: (val: unknown) => void;
    apiMocks.fetchCreatorReconciliation.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTarget12 = resolve;
        })
    );

    await wrapper.get('[data-test="feed-inspect-creator-12"]').trigger('click');
    await flushPromises();

    // Even before slow creator 12 response resolves, watch(activeCreatorGroup) MUST NOT have issued a competing call for creator 11!
    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledTimes(1);
    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledWith(12, 'ecytt');

    resolveTarget12(buildRec(12, 'SynthBetaTarget'));
    await flushPromises();

    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledTimes(1);
    expect((wrapper.get('[data-test="creator-search-input"]').element as HTMLInputElement).value).toBe('');
    expect(wrapper.get('[data-test="creator-filter-liked"]').classes()).not.toContain('border-accent');
    expect(wrapper.find('[data-test="creator-row-12"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('SynthBetaTarget 合集');

    wrapper.unmount();
  });

  it('[PR50-P2-2] retains ambiguous-target entries in cart and surfaces conflict notice after partial batch enqueue', async () => {
    localStorage.setItem('cosgallery:radar-view-mode', 'feed');
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [
        {
          subscriptionId: 1,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          localWorkCount: 5,
          lastModifiedGmt: '2026-12-13T09:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: null,
          isUnbaselined: false,
          totalNetMissing: 2,
          unscheduledNetMissing: 2,
          newNetMissingCount: 2,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 6001,
              sourceOrder: 262,
              sourceOrderLabel: 'NO.262',
              cleanTitle: '正常套图',
              mediaSummary: '30P',
              declaredImages: 30,
              declaredVideos: 0,
              declaredBytes: null,
              firstSeenAt: '2026-12-13T09:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false
            },
            {
              entryId: 6002,
              sourceOrder: 263,
              sourceOrderLabel: 'NO.263',
              cleanTitle: '撞号冲突套图',
              mediaSummary: '40P',
              declaredImages: 40,
              declaredVideos: 0,
              declaredBytes: null,
              firstSeenAt: '2026-12-13T09:00:00.000Z',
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

    const partialResult = {
      batch: {
        id: '2026-12-13-b01',
        cloudRootPath: '/cos待入库总汇/2026-12-13-b01',
        topologyMode: 'a_slim',
        localUnpackInboxRoot: 'R:\\cos原始压缩包',
        maxCreators: 50,
        status: 'open',
        createdAt: '2026-12-13T09:00:00.000Z',
        updatedAt: '2026-12-13T09:00:00.000Z',
        counts: {
          total: 1,
          pending: 1,
          claimed: 0,
          staged: 0,
          downloaded: 0,
          unpacking: 0,
          unpacked: 0,
          ingested: 0,
          failed: 0,
          cancelled: 0
        },
        creators: []
      },
      createdCount: 1,
      skippedActiveCount: 0,
      skippedIneligibleCount: 0,
      skippedAmbiguousTargetCount: 1,
      skippedAmbiguousTargets: [
        {
          entryId: 6002,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 263,
          expectedRemoteFilename: '263',
          reason: 'duplicate_in_request'
        }
      ],
      creatorCount: 1
    };
    apiMocks.createOrAppendUpstreamStagingBatch.mockResolvedValueOnce(partialResult);

    const { wrapper } = await mountRadar();
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValueOnce({ batches: [partialResult.batch] });
    await wrapper.get('[data-test="feed-entry-check-6001"]').setValue(true);
    await wrapper.get('[data-test="feed-entry-check-6002"]').setValue(true);
    await flushPromises();

    await wrapper.get('[data-test="cart-submit-btn"]').trigger('click');
    await flushPromises();

    // Copy the acknowledged ID without repeating enqueue or removing blocked selections.
    const writeText = vi.fn().mockResolvedValue(undefined);
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      await wrapper.get('[data-test="notice-copy-batch"]').trigger('click');
      await flushPromises();
      expect(writeText.mock.calls).toEqual([['2026-12-13-b01']]);
      expect(apiMocks.createOrAppendUpstreamStagingBatch).toHaveBeenCalledTimes(1);
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }

    // Notice explicitly reports the skipped conflict count & filename
    const noticeText = wrapper.get('[data-test="radar-notice"]').text();
    expect(noticeText).toContain('已拦截同编号冲突 1 条');
    expect(noticeText).toContain('263');
    // Entry 6001 was removed from cart, while conflicted entry 6002 remains checked in cart!
    expect((wrapper.get('[data-test="feed-entry-check-6001"]').element as HTMLInputElement).checked).toBe(false);
    expect((wrapper.get('[data-test="feed-entry-check-6002"]').element as HTMLInputElement).checked).toBe(true);
    // Inline collision notice inside cart bar offers 1-click switch back to automatic new batch!
    expect(wrapper.get('[data-test="cart-ambiguous-collision-notice"]').text()).toContain('263');
    expect((wrapper.get('[data-test="cart-target-batch-select"]').element as HTMLSelectElement).value).toBe(partialResult.batch.id);
    await wrapper.get('[data-test="cart-switch-new-batch-btn"]').trigger('click');
    await flushPromises();
    expect((wrapper.get('[data-test="cart-target-batch-select"]').element as HTMLSelectElement).value).toBe('');

    apiMocks.createOrAppendUpstreamStagingBatch.mockResolvedValueOnce({
      ...partialResult, createdCount: 0, skippedActiveCount: 1, skippedAmbiguousTargetCount: 0, skippedAmbiguousTargets: []
    });
    await wrapper.get('[data-test="cart-submit-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="radar-notice"]').text()).toContain('本次未新增');
    expect(wrapper.get('[data-test="radar-notice"]').text()).toContain('跳过已在途 1 条');
    expect(wrapper.find('[data-test="notice-copy-batch"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('Post-PR54 RSI PR 2: renders amber orderCollision badge in pending feed and skips colliding entries on select-all-visible', async () => {
    localStorage.removeItem('cosgallery:radar-view-mode');
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        {
          subscriptionId: 1,
          source: 'ecytt',
          creatorId: 11,
          creatorName: 'SynthAlpha',
          preference: null,
          localWorkCount: 3,
          trackingGroup: 'owned',
          sourceCollectionId: 'post:7001',
          wpPostId: 7001,
          collectionTitle: 'SynthAlpha 合集',
          declaredWorkCount: 3,
          collectionUrl: 'https://upstream-wp.example/7001.html',
          lastModifiedGmt: '2026-12-13T10:00:00',
          lastUpdateNote: null,
          lastSyncedAt: '2026-12-13T10:00:00.000Z',
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          counts: { totalActiveEntries: 3, confirmedSatisfied: 0, likelyOwnedUnaccepted: 0, likelyOwnedConfirmable: 0, likelyOwnedOtherSourceOnly: 0, likelyOwnedAmbiguous: 0, netMissing: 3, totalLegacyCostuanCoMigrations: 0 }
        }
      ]
    });
    apiMocks.fetchUpstreamPendingFeed.mockResolvedValue({
      creators: [
        {
          subscriptionId: 1,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          localWorkCount: 3,
          lastModifiedGmt: '2026-12-13T10:00:00',
          lastUpdateNote: null,
          reliableHighWaterMark: 1,
          isUnbaselined: false,
          totalNetMissing: 3,
          unscheduledNetMissing: 3,
          newNetMissingCount: 3,
          historicalNetMissingCount: 0,
          entries: [
            {
              entryId: 7101,
              sourceOrder: 20,
              sourceOrderLabel: 'NO.020',
              cleanTitle: '正常新套',
              mediaSummary: '30P',
              declaredImages: 30,
              declaredVideos: null,
              declaredBytes: 1000,
              firstSeenAt: '2026-12-13T10:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false
            },
            {
              entryId: 7102,
              sourceOrder: 21,
              sourceOrderLabel: 'NO.021',
              cleanTitle: '撞号套甲',
              mediaSummary: '30P',
              declaredImages: 30,
              declaredVideos: null,
              declaredBytes: 1000,
              firstSeenAt: '2026-12-13T10:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false,
              orderCollision: true
            },
            {
              entryId: 7103,
              sourceOrder: 21,
              sourceOrderLabel: 'NO.021',
              cleanTitle: '撞号套乙',
              mediaSummary: '35P',
              declaredImages: 35,
              declaredVideos: null,
              declaredBytes: 1200,
              firstSeenAt: '2026-12-13T10:00:00.000Z',
              isHistorical: false,
              stagingStatus: null,
              stagingBatchId: null,
              isUpstreamPlaceholder: false,
              orderCollision: true
            }
          ]
        }
      ],
      totalCreators: 1,
      totalEntries: 3,
      totalNewEntries: 3,
      totalPlaceholderEntries: 0,
      inFlightExcludedCount: 0
    });

    const { wrapper } = await mountRadar();
    expect(wrapper.get('[data-test="entry-order-collision-badge-7102"]').text()).toContain('同号冲突');
    expect(wrapper.get('[data-test="entry-order-collision-badge-7103"]').text()).toContain('同号冲突');
    expect(wrapper.get('[data-test="feed-select-all-visible-btn"]').text()).toContain('全选展开项（1）');
    await wrapper.get('[data-test="feed-select-all-visible-btn"]').trigger('click');
    await flushPromises();
    expect((wrapper.get('[data-test="feed-entry-check-7101"]').element as HTMLInputElement).checked).toBe(true);
    expect((wrapper.get('[data-test="feed-entry-check-7102"]').element as HTMLInputElement).checked).toBe(false);
    expect((wrapper.get('[data-test="feed-entry-check-7103"]').element as HTMLInputElement).checked).toBe(false);
    wrapper.unmount();
  });

  it('Governance Stage 2 §5.2 & §5.3: renders declaration drift diff, excludes drifted rows from bulk manual select, forwards expectedDeclarationFingerprint, and surfaces truncated incremental sync notice', async () => {
    localStorage.setItem('cosgallery:radar-view-mode', 'creators');
    apiMocks.fetchCreatorReconciliation.mockResolvedValue({
      source: 'ecytt',
      subscriptionId: 1,
      creatorId: 11,
      creatorName: 'SynthAlpha',
      localWorkCount: 10,
      trackingGroup: 'owned',
      sourceCollectionId: 'post:7001',
      wpPostId: 7001,
      collectionTitle: 'SynthAlpha 合集',
      declaredWorkCount: 1,
      collectionUrl: 'https://upstream-wp.example/7001.html',
      lastModifiedGmt: '2026-12-16T08:00:00',
      lastUpdateNote: null,
      lastSyncedAt: '2026-12-16T08:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: {
        totalActiveEntries: 1,
        confirmedSatisfied: 0,
        likelyOwnedUnaccepted: 1,
        likelyOwnedConfirmable: 0,
        likelyOwnedOtherSourceOnly: 0,
        likelyOwnedAmbiguous: 0,
        likelyOwnedDeclarationChanged: 1,
        netMissing: 0,
        ignored: 0,
        totalLegacyCostuanCoMigrations: 0
      },
      buckets: {
        netMissing: [],
        likelyOwnedUnaccepted: [
          {
            entryId: 8001,
            entryKey: 'ord:10',
            sourceOrder: 10,
            sourceOrderLabel: 'NO.010',
            rawTitle: 'NO.010 Spring Deluxe [65P2V-680MB]',
            cleanTitle: 'Spring Deluxe',
            mediaSummary: '65P2V-680MB',
            declaredImages: 65,
            declaredVideos: 2,
            declaredBytes: 680 * 1024 * 1024,
            orderCollision: false,
            firstSeenAt: '2026-12-10T08:00:00.000Z',
            lastSeenAt: '2026-12-16T08:00:00.000Z',
            ignoredAt: null,
            ignoredReason: null,
            bucket: 'likely_owned_unaccepted',
            subKind: 'source_declaration_changed',
            canOneClickConfirm: false,
            reason: '来源声明变化，待核对（相对已签认版本检测到：标题变化、图片数变化、视频数变化、体积变化；需人工复核并重新确认）',
            recommendedLocalWorkId: null,
            legacyCostuanCoMigrationCount: 0,
            declarationFingerprint: 'abcdef1234567890abcdef12',
            declarationChange: {
              kind: 'same_key_drift',
              previousSourceWorkId: 'ord:10',
              previousWorkId: 901,
              previous: {
                title: 'Spring Base',
                mediaSummary: '40P-200MB',
                declaredImages: 40,
                declaredVideos: null,
                declaredBytes: 200 * 1024 * 1024
              },
              current: {
                title: 'Spring Deluxe',
                mediaSummary: '65P2V-680MB',
                declaredImages: 65,
                declaredVideos: 2,
                declaredBytes: 680 * 1024 * 1024
              },
              changedFields: ['title', 'images', 'videos', 'bytes']
            },
            candidates: [
              {
                workId: 901,
                workTitle: 'Spring Base',
                localWorkId: 9901,
                folderName: 'Spring Base',
                postId: 901,
                resolvablePostId: 901,
                hasLiveMedia: true,
                canAssignDirectly: true,
                localImageCount: 40,
                localVideoCount: 0,
                localTotalBytes: 200 * 1024 * 1024,
                mediaCountCorroborated: false,
                mediaBytesCorroborated: false,
                legacyCostuanCoMigrationCount: 0,
                hasActiveSiblingDownload: false,
                otherSourceNames: []
              }
            ],
            collectionUrl: 'https://upstream-wp.example/7001.html'
          }
        ],
        confirmedSatisfied: [],
        ignored: []
      }
    });
    apiMocks.confirmLegacyLocalCoverage.mockResolvedValue({
      source: 'ecytt',
      creatorId: 11,
      requestKey: 'rk-drift',
      confirmedCount: 1,
      attachedPostCount: 0,
      coMigratedSiblingCount: 0,
      coMigratedSourceWorkIds: [],
      skippedAlreadyFulfilled: 0
    });
    apiMocks.triggerUpstreamSync.mockResolvedValue({
      source: 'ecytt',
      resolvedDomain: 'upstream-wp.example',
      pagesFetched: 5,
      subscriptionsChecked: 2,
      updatedCount: 1,
      unchangedCount: 1,
      circuitOpenCount: 0,
      errorCount: 0,
      cursorModifiedGmt: '2026-12-10T08:00:00',
      incrementalTruncated: true,
      isComplete: false,
      cursorAdvanced: false
    });

    const { wrapper } = await mountRadar();
    await wrapper.get('[data-test="tab-likely-owned"]').trigger('click');

    // Declaration-changed badge & before/after diff strip visible; excluded from bulk manual batch bar!
    expect(wrapper.get('[data-test="declaration-changed-badge-8001"]').text()).toContain('来源声明变化，待核对');
    expect(wrapper.get('[data-test="declaration-change-diff-8001"]').text()).toContain('Spring Base');
    expect(wrapper.get('[data-test="declaration-change-diff-8001"]').text()).toContain('Spring Deluxe');
    expect(wrapper.find('[data-test="manual-select-8001"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="manual-batch-bar"]').exists()).toBe(false);

    // Individual re-confirmation forwards expectedDeclarationFingerprint
    await wrapper.get('[data-test="assign-candidate-8001-9901"]').trigger('click');
    await flushPromises();
    expect(apiMocks.confirmLegacyLocalCoverage).toHaveBeenCalledWith(
      11,
      expect.objectContaining({
        source: 'ecytt',
        items: [{ entryId: 8001, localWorkId: 9901, expectedDeclarationFingerprint: 'abcdef1234567890abcdef12' }]
      })
    );

    // §5.3: Truncated incremental sync displays explicit incomplete-sync warning notice
    await wrapper.get('[data-test="sync-now-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="radar-notice"]').text()).toContain('游标未前推');

    // [P2-7] 'ambiguous' filter excludes source_declaration_changed; null mediaSummary falls back to formatUpstreamMediaBadge;
    // [P3] targeted incomplete refresh does NOT mention site cursor!
    apiMocks.fetchCreatorReconciliation.mockResolvedValueOnce({
      source: 'ecytt',
      subscriptionId: 1,
      creatorId: 11,
      creatorName: 'SynthAlpha',
      localWorkCount: 5,
      trackingGroup: 'owned',
      sourceCollectionId: 'post:7001',
      wpPostId: 7001,
      collectionTitle: 'SynthAlpha 合集',
      declaredWorkCount: 5,
      collectionUrl: 'https://upstream-wp.example/7001.html',
      lastModifiedGmt: '2026-12-16T08:00:00',
      lastUpdateNote: null,
      lastSyncedAt: '2026-12-16T08:00:00.000Z',
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
      counts: {
        totalActiveEntries: 2,
        confirmedSatisfied: 0,
        likelyOwnedUnaccepted: 2,
        likelyOwnedConfirmable: 0,
        likelyOwnedOtherSourceOnly: 0,
        likelyOwnedAmbiguous: 1,
        likelyOwnedDeclarationChanged: 1,
        netMissing: 0,
        ignored: 0,
        totalLegacyCostuanCoMigrations: 0
      },
      buckets: {
        netMissing: [],
        likelyOwnedUnaccepted: [
          {
            entryId: 8010,
            entryKey: 'ord:11',
            sourceOrder: 11,
            sourceOrderLabel: 'NO.011',
            rawTitle: 'NO.011 Numeric Only Drift',
            cleanTitle: 'Numeric Only Drift',
            mediaSummary: null,
            declaredImages: 65,
            declaredVideos: 2,
            declaredBytes: 680 * 1024 * 1024,
            orderCollision: false,
            firstSeenAt: '2026-12-10T08:00:00.000Z',
            lastSeenAt: '2026-12-16T08:00:00.000Z',
            ignoredAt: null,
            ignoredReason: null,
            bucket: 'likely_owned_unaccepted',
            subKind: 'source_declaration_changed',
            canOneClickConfirm: false,
            reason: '来源声明变化，待核对',
            recommendedLocalWorkId: null,
            legacyCostuanCoMigrationCount: 0,
            declarationFingerprint: 'fp-numeric-only-8010',
            declarationChange: {
              kind: 'same_key_drift',
              previousSourceWorkId: 'ord:11',
              previousWorkId: 911,
              previous: {
                title: 'Numeric Only Base',
                mediaSummary: null,
                declaredImages: 40,
                declaredVideos: null,
                declaredBytes: 200 * 1024 * 1024
              },
              current: {
                title: 'Numeric Only Drift',
                mediaSummary: null,
                declaredImages: 65,
                declaredVideos: 2,
                declaredBytes: 680 * 1024 * 1024
              },
              changedFields: ['images', 'videos', 'bytes']
            },
            candidates: [],
            collectionUrl: 'https://upstream-wp.example/7001.html'
          },
          {
            entryId: 8011,
            entryKey: 'ord:12',
            sourceOrder: 12,
            sourceOrderLabel: 'NO.012',
            rawTitle: 'NO.012 Ambiguous Candidate',
            cleanTitle: 'Ambiguous Candidate',
            mediaSummary: '30P',
            declaredImages: 30,
            declaredVideos: null,
            declaredBytes: null,
            orderCollision: false,
            firstSeenAt: '2026-12-10T08:00:00.000Z',
            lastSeenAt: '2026-12-16T08:00:00.000Z',
            ignoredAt: null,
            ignoredReason: null,
            bucket: 'likely_owned_unaccepted',
            subKind: 'ambiguous_local_candidate',
            canOneClickConfirm: false,
            reason: '需人工核对',
            recommendedLocalWorkId: null,
            legacyCostuanCoMigrationCount: 0,
            candidates: [],
            collectionUrl: 'https://upstream-wp.example/7001.html'
          }
        ],
        confirmedSatisfied: [],
        ignored: []
      }
    });
    apiMocks.triggerUpstreamSync.mockResolvedValueOnce({
      source: 'ecytt',
      resolvedDomain: 'upstream-wp.example',
      pagesFetched: 1,
      subscriptionsChecked: 1,
      updatedCount: 0,
      unchangedCount: 0,
      circuitOpenCount: 0,
      errorCount: 1,
      cursorModifiedGmt: '2026-12-10T08:00:00',
      isTargeted: true,
      incrementalTruncated: false,
      isComplete: false,
      cursorAdvanced: false
    });
    wrapper.unmount();

    const { wrapper: wrapper2 } = await mountRadar();
    await wrapper2.get('[data-test="tab-likely-owned"]').trigger('click');
    const diffText = wrapper2.get('[data-test="declaration-change-diff-8010"]').text();
    expect(diffText).toContain('40P · 200MB');
    expect(diffText).toContain('65P 2V · 680MB');

    // Switching likelyOwnedSubFilter to 'ambiguous' hides source_declaration_changed (8010) and keeps ambiguous (8011)
    await wrapper2.get('[data-test="likely-owned-subfilter"]').setValue('ambiguous');
    expect(wrapper2.find('[data-test="declaration-change-diff-8010"]').exists()).toBe(false);
    expect(wrapper2.text()).toContain('Ambiguous Candidate');

    // Targeted incomplete refresh notice MUST NOT say '游标未前推'
    const syncCreatorBtn = wrapper2.findAll('button').find((b) => b.text().includes('仅刷新此博主'));
    expect(syncCreatorBtn).toBeDefined();
    await syncCreatorBtn!.trigger('click');
    await flushPromises();
    const targetedNotice = wrapper2.get('[data-test="radar-notice"]').text();
    expect(targetedNotice).toContain('定向刷新');
    expect(targetedNotice).not.toContain('游标未前推');
    wrapper2.unmount();
  });

  it('Post-PR71 P2-02 + M-02: renders persistent partial-sync alert and exposes full-sync trigger in alert and maintenance menu', async () => {
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        {
          source: 'ecytt',
          adapterKind: 'wordpress-zibll',
          displayName: 'Ecytt',
          enabled: true,
          mirrorDomains: ['upstream-wp.example'],
          activeDomain: 'upstream-wp.example',
          categorySlugs: ['cosplay-gallery'],
          excludedCategoryIds: [10],
          syncIntervalMinutes: 720,
          cursorModifiedGmt: '2026-12-10T08:00:00',
          lastSyncedAt: '2026-12-16T08:00:00.000Z',
          lastSyncStatus: 'partial',
          lastSyncError: '上游增量变更超过单次安全页数上限（500 篇），本次仅完成部分同步；游标未前推，请执行全量同步以防漏检。',
          subscriptionCount: 1,
          circuitOpenCount: 0
        }
      ]
    });
    apiMocks.triggerUpstreamSync.mockResolvedValue({
      source: 'ecytt',
      resolvedDomain: 'upstream-wp.example',
      pagesFetched: 2,
      subscriptionsChecked: 1,
      updatedCount: 1,
      unchangedCount: 0,
      circuitOpenCount: 0,
      errorCount: 0,
      cursorModifiedGmt: '2026-12-16T12:00:00',
      isTargeted: false,
      incrementalTruncated: false,
      isComplete: true,
      cursorAdvanced: true
    });

    const { wrapper } = await mountRadar();
    // Persistent partial alert is visible immediately on load (even with zero transient notice)
    const alertBanner = wrapper.get('[data-test="radar-partial-sync-alert"]');
    expect(alertBanner.text()).toContain('500 篇');

    // Maintenance menu exposes site-wide full sync button
    await wrapper.get('[data-test="radar-maintenance-menu-btn"]').trigger('click');
    const menuFullBtn = wrapper.get('[data-test="force-full-sync-btn"]');
    expect(menuFullBtn.text()).toContain('全量核查全部订阅');

    // Switch next fetchUpstreamSources response to 'ok' once full sync finishes
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        {
          source: 'ecytt',
          adapterKind: 'wordpress-zibll',
          displayName: 'Ecytt',
          enabled: true,
          mirrorDomains: ['upstream-wp.example'],
          activeDomain: 'upstream-wp.example',
          categorySlugs: ['cosplay-gallery'],
          excludedCategoryIds: [10],
          syncIntervalMinutes: 720,
          cursorModifiedGmt: '2026-12-16T12:00:00',
          lastSyncedAt: '2026-12-16T12:00:00.000Z',
          lastSyncStatus: 'ok',
          lastSyncError: null,
          subscriptionCount: 1,
          circuitOpenCount: 0
        }
      ]
    });
    await menuFullBtn.trigger('click');
    await flushPromises();

    expect(apiMocks.triggerUpstreamSync).toHaveBeenCalledWith('ecytt', { force: true });
    expect(wrapper.find('[data-test="radar-maintenance-menu"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="radar-partial-sync-alert"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
