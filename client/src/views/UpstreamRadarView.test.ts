import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import UpstreamRadarView from './UpstreamRadarView.vue';

const apiMocks = vi.hoisted(() => ({
  fetchUpstreamSources: vi.fn(),
  fetchUpstreamRadarSummary: vi.fn(),
  fetchUpstreamOverview: vi.fn(),
  fetchCreatorReconciliation: vi.fn(),
  updateUpstreamSource: vi.fn(),
  previewUpstreamColdStart: vi.fn(),
  commitUpstreamBindings: vi.fn(),
  deleteUpstreamSubscription: vi.fn(),
  triggerUpstreamSync: vi.fn(),
  confirmLegacyLocalCoverage: vi.fn()
}));

vi.mock('../api/upstream-radar', () => apiMocks);

describe('UpstreamRadarView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
  });

  it('renders 3-tier reconciliation derived without duplicate summary fetch, shows Costuan co-migration disclosure, and executes 1-click legacy confirm', async () => {
    const wrapper = mount(UpstreamRadarView);
    await flushPromises();

    // P1-1: UpstreamRadarView must derive top metrics from sources + overview without calling /summary!
    expect(apiMocks.fetchUpstreamRadarSummary).not.toHaveBeenCalled();
    expect(wrapper.get('[data-test="active-domain-pill"]').text()).toContain('upstream-wp.example');
    expect(wrapper.get('[data-test="metric-net-missing"]').text()).toContain('2');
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

  it('P2-3: requires explicit two-step confirmation before deleting a subscription and emits numeric badge update', async () => {
    apiMocks.deleteUpstreamSubscription.mockResolvedValue({ deleted: true, cleanedEmptyCollection: true });
    const events: Array<{ totalNetMissing?: number }> = [];
    const onUpdated = (event: Event) => {
      events.push((event as CustomEvent<{ totalNetMissing?: number }>).detail ?? {});
    };
    window.addEventListener('cosgallery:upstream-radar-updated', onUpdated);
    try {
      const wrapper = mount(UpstreamRadarView);
      await flushPromises();

      // First click opens inline confirmation gate without calling delete API
      await wrapper.get('[data-test="remove-subscription-btn"]').trigger('click');
      expect(apiMocks.deleteUpstreamSubscription).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="confirm-remove-subscription-btn"]').exists()).toBe(true);

      // Clicking cancel dismisses confirmation without deleting
      await wrapper.get('[data-test="cancel-remove-subscription-btn"]').trigger('click');
      expect(apiMocks.deleteUpstreamSubscription).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="remove-subscription-btn"]').exists()).toBe(true);

      // Re-open and explicitly confirm removal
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
    const wrapper = mount(UpstreamRadarView);
    await flushPromises();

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
});
