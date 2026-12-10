import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import UpstreamStagingUnpackDrawer from './UpstreamStagingUnpackDrawer.vue';

const apiMocks = vi.hoisted(() => ({
  fetchCreatorReconciliation: vi.fn(),
  fetchUpstreamStagingBatches: vi.fn(),
  cancelUpstreamStagingBatch: vi.fn(),
  retryUpstreamStagingTasks: vi.fn(),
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

const RouterLinkStub = {
  props: ['to'],
  template: '<a class="router-link-stub"><slot /></a>'
};

describe('UpstreamStagingUnpackDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.fetchCreatorReconciliation.mockImplementation(async (creatorId: number, source: string) => {
      if (creatorId === 11 && source === 'ecytt') {
        return {
          source: 'ecytt',
          subscriptionId: 101,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          buckets: {
            netMissing: [
              {
                entryId: 9291,
                entryKey: 'ord:291',
                sourceOrder: 291,
                sourceOrderLabel: 'NO.291',
                rawTitle: 'NO.291 Synthetic Set 291 [30P 200MB]',
                cleanTitle: 'Synthetic Set 291',
                mediaSummary: '30P 200MB',
                stagingStatus: null
              },
              {
                entryId: 9290,
                entryKey: 'ord:290',
                sourceOrder: 290,
                sourceOrderLabel: 'NO.290',
                rawTitle: 'NO.290 Synthetic Older [20P 100MB]',
                cleanTitle: 'Synthetic Older',
                mediaSummary: '20P 100MB',
                stagingStatus: 'staged'
              }
            ],
            likelyOwnedUnaccepted: [],
            confirmedSatisfied: [],
            ignored: []
          }
        };
      }
      if (creatorId === 12 && source === 'ecytt') {
        return {
          source: 'ecytt',
          subscriptionId: 102,
          creatorId: 12,
          creatorName: 'SynthBeta',
          buckets: {
            netMissing: [
              {
                entryId: 8010,
                entryKey: 'ord:10',
                sourceOrder: 10,
                sourceOrderLabel: 'NO.010',
                rawTitle: 'NO.010 Synthetic Beta Set [45P 350MB]',
                cleanTitle: 'Synthetic Beta Set',
                mediaSummary: '45P 350MB',
                stagingStatus: null
              }
            ],
            likelyOwnedUnaccepted: [],
            confirmedSatisfied: [],
            ignored: []
          }
        };
      }
      throw new Error('No subscription for creator/source');
    });
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [
        {
          id: '2026-12-10-b01',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          maxCreators: 50,
          creatorCount: 2,
          status: 'open',
          notes: null,
          createdAt: '2026-12-10T10:00:00.000Z',
          updatedAt: '2026-12-10T10:00:00.000Z',
          completedAt: null,
          counts: {
            total: 4,
            pending: 2,
            claimed: 1,
            staged: 0,
            downloaded: 0,
            unpacking: 0,
            unpacked: 0,
            ingested: 0,
            failed: 1,
            cancelled: 0
          }
        }
      ]
    });
    apiMocks.fetchUpstreamDeliveries.mockResolvedValue({
      deliveries: [
        {
          id: 1,
          subscriptionId: 101,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          provider: 'baidu',
          shareUrl: 'https://pan.baidu.com/s/1SynthToken0001',
          rootFolderName: '0001SynthAlpha',
          folderDepth: 1,
          lastFileCount: 50,
          lastVerifiedAt: '2026-12-10T09:00:00.000Z',
          status: 'active',
          invalidatedReason: null,
          updatedAt: '2026-12-10T09:00:00.000Z'
        }
      ]
    });
    apiMocks.fetchUpstreamUnpackSettings.mockResolvedValue({
      unpackInboxRoot: 'R:\\cos原始压缩包',
      fileStableSeconds: 5,
      waitingRoot: 'R:\\cos等待入库',
      processingRoot: 'R:\\cos处理中',
      galleryRoot: 'R:\\gallery'
    });
    apiMocks.fetchUpstreamUnpackPasswords.mockResolvedValue({
      items: [
        {
          id: 'pw-1',
          source: 'ecytt',
          label: 'Synthetic Default Password',
          updatedAt: '2026-12-10T08:00:00.000Z'
        }
      ]
    });
    apiMocks.fetchUpstreamUnpackJobs.mockResolvedValue({
      jobs: [
        {
          id: 501,
          stagingTaskId: 901,
          subscriptionId: 101,
          entryId: 291,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 291,
          entryTitle: 'Synthetic Set 291',
          sourceArchivePath: 'R:\\cos原始压缩包\\2026-12-10-b01\\ecytt__SynthAlpha\\291',
          sourceArchiveName: '291',
          sourceArchiveSize: 1048576,
          sourceArchiveMtime: 1700000000000,
          sourceArchiveSha256: 'abc123',
          waitingParentName: 'SynthAlpha',
          waitingWorkDirName: 'NO.291 Synthetic Set',
          status: 'ingested',
          cleanupStatus: 'failed',
          errorCode: null,
          errorDetail: null,
          cleanupError: 'Recycle Bin unavailable',
          createdAt: '2026-12-10T10:05:00.000Z',
          updatedAt: '2026-12-10T10:10:00.000Z',
          completedAt: '2026-12-10T10:10:00.000Z'
        }
      ]
    });
    apiMocks.retryUpstreamStagingTasks.mockResolvedValue({ retriedCount: 2 });
    apiMocks.cancelUpstreamStagingBatch.mockResolvedValue({ cancelledTaskCount: 3 });
    apiMocks.invalidateUpstreamDelivery.mockResolvedValue({ ok: true });
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValue({
      unpackInboxRoot: 'R:\\cos原始压缩包',
      exists: true,
      stagingItems: [
        {
          mode: 'staging',
          stagingTaskId: 902,
          batchId: '2026-12-10-b01',
          subscriptionId: 101,
          entryId: 292,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 292,
          entryTitle: 'Synthetic Set 292',
          archivePath: 'R:\\cos原始压缩包\\2026-12-10-b01\\ecytt__SynthAlpha\\292',
          archiveName: '292',
          size: 2048000,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          alreadyProcessed: false,
          existingJobStatus: null
        }
      ],
      manualItems: [
        {
          mode: 'manual',
          archivePath: 'R:\\cos原始压缩包\\manual\\291',
          relativePath: 'manual/291',
          archiveName: '291',
          size: 512000,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          inferredSource: 'ecytt',
          inferredCreatorId: 11,
          inferredCreatorName: 'SynthAlpha',
          alreadyProcessed: false,
          existingJobStatus: null
        }
      ],
      ignoredItems: [{ archivePath: 'R:\\cos原始压缩包\\manual\\291.baiduyun.p.downloading', reason: 'temporary_download_file' }]
    });
    apiMocks.executeUpstreamUnpackItem.mockResolvedValue({
      job: {
        id: 502,
        waitingParentName: 'SynthAlpha',
        waitingWorkDirName: 'NO.292 Synthetic Set',
        status: 'unpacked',
        cleanupStatus: 'not_ready'
      }
    });
    apiMocks.retryUpstreamUnpackCleanup.mockResolvedValue({
      job: { id: 501, cleanupStatus: 'recycled', cleanupError: null }
    });
    apiMocks.saveUpstreamUnpackSettings.mockResolvedValue({
      unpackInboxRoot: 'R:\\cos原始压缩包-新',
      fileStableSeconds: 10,
      waitingRoot: 'R:\\cos等待入库',
      processingRoot: 'R:\\cos处理中',
      galleryRoot: 'R:\\gallery'
    });
    apiMocks.validateUpstreamUnpackEnv.mockResolvedValue({
      valid: true,
      sameVolume: true,
      sevenZip: { valid: true, version: '7-Zip 24.08', error: null },
      errors: []
    });
    apiMocks.addUpstreamUnpackPassword.mockResolvedValue({
      entry: { id: 'pw-2', source: 'ecytt', label: 'Synthetic Alt', updatedAt: '2026-12-10T10:15:00.000Z' }
    });
    apiMocks.removeUpstreamUnpackPassword.mockResolvedValue({ ok: true });
  });

  it('manages batches & delivery cache, executes A-Slim & manual unpacks with cleanup retry, and enforces write-only password vault', async () => {
    const wrapper = mount(UpstreamStagingUnpackDrawer, {
      props: {
        creatorOptions: [{ creatorId: 11, creatorName: 'SynthAlpha' }]
      },
      global: {
        stubs: { RouterLink: RouterLinkStub }
      }
    });
    await flushPromises();

    // Tab 1: Batch retry, cancel, and delivery invalidation
    expect(wrapper.get('[data-test="staging-batch-row-2026-12-10-b01"]').text()).toContain('2026-12-10-b01');
    await wrapper.get('[data-test="retry-batch-2026-12-10-b01"]').trigger('click');
    await flushPromises();
    expect(apiMocks.retryUpstreamStagingTasks).toHaveBeenCalledWith({ batchId: '2026-12-10-b01' });

    await wrapper.get('[data-test="invalidate-delivery-101"]').trigger('click');
    await flushPromises();
    expect(apiMocks.invalidateUpstreamDelivery).toHaveBeenCalledWith(101);

    // Tab 2: Scan inbox -> A-Slim unpack, manual drop unpack, and failed cleanup retry
    await wrapper.get('[data-test="staging-tab-unpack"]').trigger('click');
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-test="scan-staging-row-902"]').text()).toContain('NO.292');
    expect(wrapper.get('[data-test="scan-manual-row"]').text()).toContain('manual/291');

    await wrapper.get('[data-test="unpack-staging-btn-902"]').trigger('click');
    await flushPromises();
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledWith({
      mode: 'staging',
      stagingTaskId: 902,
      archivePath: 'R:\\cos原始压缩包\\2026-12-10-b01\\ecytt__SynthAlpha\\292'
    });

    expect(wrapper.find('[data-test="manual-entry-input"]').exists()).toBe(false);
    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledWith(11, 'ecytt');
    const manualSelect = wrapper.get('[data-test="manual-entry-select"]');
    expect(manualSelect.text()).toContain('不绑定雷达条目（仅入库）');
    expect(manualSelect.text()).toContain('NO.291 · Synthetic Set 291 [30P 200MB]');
    expect((manualSelect.element as HTMLSelectElement).value).toBe('9291');
    expect(wrapper.get('[data-test="manual-entry-auto-match-hint"]').text()).toContain('自动匹配唯一净缺失');

    await wrapper.get('[data-test="unpack-manual-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenLastCalledWith({
      mode: 'manual',
      archivePath: 'R:\\cos原始压缩包\\manual\\291',
      source: 'ecytt',
      creatorId: 11,
      entryId: 9291
    });

    await wrapper.get('[data-test="retry-cleanup-job-501"]').trigger('click');
    await flushPromises();
    expect(apiMocks.retryUpstreamUnpackCleanup).toHaveBeenCalledWith(501);

    // Tab 3: Environment validation + write-only password vault clears plaintext input
    await wrapper.get('[data-test="staging-tab-env"]').trigger('click');
    await wrapper.get('[data-test="unpack-inbox-root-input"]').setValue('R:\\cos原始压缩包-新');
    await wrapper.get('[data-test="save-unpack-settings-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.saveUpstreamUnpackSettings).toHaveBeenCalledWith({
      unpackInboxRoot: 'R:\\cos原始压缩包-新',
      fileStableSeconds: 5
    });
    expect(wrapper.get('[data-test="unpack-validation-result"]').text()).toContain('环境自检通过');

    const secret = 'synthetic-secret-never-render-7788';
    await wrapper.get('[data-test="vault-label-input"]').setValue('Synthetic Alt');
    await wrapper.get('[data-test="vault-password-input"]').setValue(secret);
    await wrapper.get('[data-test="vault-add-btn"]').trigger('click');
    await flushPromises();

    expect(apiMocks.addUpstreamUnpackPassword).toHaveBeenCalledWith({
      source: 'ecytt',
      label: 'Synthetic Alt',
      password: secret
    });
    // Plaintext password input cleared immediately & never echoed into DOM
    expect((wrapper.get('[data-test="vault-password-input"]').element as HTMLInputElement).value).toBe('');
    expect(wrapper.text()).not.toContain(secret);
  });

  it('loads net-missing candidates when creator is selected manually, auto-preselects 010.7z, and keeps unmatched files unbound', async () => {
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValueOnce({
      unpackInboxRoot: 'R:\\cos原始压缩包',
      exists: true,
      stagingItems: [],
      manualItems: [
        {
          mode: 'manual',
          archivePath: 'R:\\cos原始压缩包\\manual\\010.7z',
          relativePath: 'manual/010.7z',
          archiveName: '010.7z',
          size: 256000,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          inferredSource: null,
          inferredCreatorId: null,
          inferredCreatorName: null,
          alreadyProcessed: false,
          existingJobStatus: null
        },
        {
          mode: 'manual',
          archivePath: 'R:\\cos原始压缩包\\manual\\unnumbered-pack.7z',
          relativePath: 'manual/unnumbered-pack.7z',
          archiveName: 'unnumbered-pack.7z',
          size: 128000,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          inferredSource: null,
          inferredCreatorId: null,
          inferredCreatorName: null,
          alreadyProcessed: false,
          existingJobStatus: null
        }
      ],
      ignoredItems: []
    });

    const wrapper = mount(UpstreamStagingUnpackDrawer, {
      props: {
        creatorOptions: [
          { creatorId: 11, creatorName: 'SynthAlpha' },
          { creatorId: 12, creatorName: 'SynthBeta' }
        ]
      },
      global: {
        stubs: { RouterLink: RouterLinkStub }
      }
    });
    await flushPromises();

    await wrapper.get('[data-test="staging-tab-unpack"]').trigger('click');
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();

    const rows = wrapper.findAll('[data-test="scan-manual-row"]');
    expect(rows).toHaveLength(2);

    // Row 0: select SynthBeta (#12) -> auto-fetches reconciliation and preselects NO.010 (entryId 8010)
    await rows[0]!.get('[data-test="manual-creator-select"]').setValue('12');
    await flushPromises();
    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledWith(12, 'ecytt');
    expect((rows[0]!.get('[data-test="manual-entry-select"]').element as HTMLSelectElement).value).toBe('8010');
    expect(rows[0]!.find('[data-test="manual-entry-auto-match-hint"]').exists()).toBe(true);

    // Row 1: select SynthBeta (#12) -> unnumbered filename stays at 0 (no auto-match) and omits entryId on unpack
    await rows[1]!.get('[data-test="manual-creator-select"]').setValue('12');
    await flushPromises();
    expect((rows[1]!.get('[data-test="manual-entry-select"]').element as HTMLSelectElement).value).toBe('0');
    expect(rows[1]!.find('[data-test="manual-entry-auto-match-hint"]').exists()).toBe(false);

    await rows[1]!.get('[data-test="unpack-manual-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledWith({
      mode: 'manual',
      archivePath: 'R:\\cos原始压缩包\\manual\\unnumbered-pack.7z',
      source: 'ecytt',
      creatorId: 12
    });
  });
});
