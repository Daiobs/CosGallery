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

  it('provides direct header link to Archive Bridge token settings and refreshes scanInbox silently on refreshAll only after a scan', async () => {
    const wrapper = mount(UpstreamStagingUnpackDrawer, {
      props: {
        creatorOptions: [{ creatorId: 11, creatorName: 'SynthAlpha' }]
      },
      global: {
        stubs: { RouterLink: RouterLinkStub }
      }
    });
    await flushPromises();

    // Header direct link to settings#archive-bridge-token
    const bridgeLink = wrapper.get('[data-test="goto-bridge-token-settings-link"]');
    expect(bridgeLink.text()).toContain('插件密钥设置');
    const routerLinks = wrapper.findAllComponents(RouterLinkStub);
    const settingsLinkComponent = routerLinks.find((c) => c.attributes('data-test') === 'goto-bridge-token-settings-link');
    expect(settingsLinkComponent?.props('to')).toEqual({ name: 'settings', hash: '#archive-bridge-token' });

    // Before first scan: refreshAll does NOT trigger scanUpstreamUnpackInbox
    await wrapper.get('[data-test="staging-refresh-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.scanUpstreamUnpackInbox).not.toHaveBeenCalled();

    // After scan: refreshAll silently refreshes scanUpstreamUnpackInbox as well
    await wrapper.get('[data-test="staging-tab-unpack"]').trigger('click');
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(1);

    await wrapper.get('[data-test="staging-refresh-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(2);
  });

  it('merges live jobs state onto scanned rows: disables unpacking row, deducts unpacked/ingested from pending count, and renders inline red failure details', async () => {
    const baseScan = {
      unpackInboxRoot: 'R:\\cos原始压缩包',
      exists: true,
      stagingItems: [
        {
          kind: 'staging',
          stagingTaskId: 910,
          batchId: '2026-12-11-b01',
          subscriptionId: 101,
          entryId: 310,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 310,
          entryTitle: 'Set 310 Unpacking',
          archivePath: 'R:\\cos原始压缩包\\2026-12-11-b01\\ecytt__SynthAlpha\\310',
          relativePath: '2026-12-11-b01/ecytt__SynthAlpha/310',
          archiveName: '310',
          size: 1024,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null
        },
        {
          kind: 'staging',
          stagingTaskId: 911,
          batchId: '2026-12-11-b01',
          subscriptionId: 101,
          entryId: 311,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 311,
          entryTitle: 'Set 311 Unpacked',
          archivePath: 'R:\\cos原始压缩包\\2026-12-11-b01\\ecytt__SynthAlpha\\311',
          relativePath: '2026-12-11-b01/ecytt__SynthAlpha/311',
          archiveName: '311',
          size: 2048,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null
        },
        {
          kind: 'staging',
          stagingTaskId: 912,
          batchId: '2026-12-11-b01',
          subscriptionId: 101,
          entryId: 312,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 312,
          entryTitle: 'Set 312 Failed',
          archivePath: 'R:\\cos原始压缩包\\2026-12-11-b01\\ecytt__SynthAlpha\\312',
          relativePath: '2026-12-11-b01/ecytt__SynthAlpha/312',
          archiveName: '312',
          size: 4096,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null
        }
      ],
      manualItems: [],
      ignoredItems: []
    };

    // Even if scanInbox still reports alreadyProcessed: false, live jobs immediately synchronize UI & counts!
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValue(baseScan);
    apiMocks.fetchUpstreamUnpackJobs.mockResolvedValue({
      jobs: [
        {
          id: 601,
          stagingTaskId: 910,
          subscriptionId: 101,
          entryId: 310,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceArchivePath: 'R:\\cos原始压缩包\\2026-12-11-b01\\ecytt__SynthAlpha\\310',
          sourceArchiveName: '310',
          sourceArchiveSize: 1024,
          sourceArchiveMtime: 1700000000000,
          sourceArchiveSha256: 'a',
          waitingParentName: null,
          waitingWorkDirName: null,
          status: 'unpacking',
          cleanupStatus: 'not_ready',
          errorCode: null,
          errorDetail: null,
          cleanupError: null,
          createdAt: '2026-12-11T00:00:00Z',
          updatedAt: '2026-12-11T00:00:00Z',
          completedAt: null
        },
        {
          id: 602,
          stagingTaskId: 911,
          subscriptionId: 101,
          entryId: 311,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceArchivePath: 'R:\\cos原始压缩包\\2026-12-11-b01\\ecytt__SynthAlpha\\311',
          sourceArchiveName: '311',
          sourceArchiveSize: 2048,
          sourceArchiveMtime: 1700000000000,
          sourceArchiveSha256: 'b',
          waitingParentName: 'SynthAlpha',
          waitingWorkDirName: 'NO.311 Set',
          status: 'unpacked',
          cleanupStatus: 'not_ready',
          errorCode: null,
          errorDetail: null,
          cleanupError: null,
          createdAt: '2026-12-11T00:00:00Z',
          updatedAt: '2026-12-11T00:00:00Z',
          completedAt: null
        },
        {
          id: 603,
          stagingTaskId: 912,
          subscriptionId: 101,
          entryId: 312,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceArchivePath: 'R:\\cos原始压缩包\\2026-12-11-b01\\ecytt__SynthAlpha\\312',
          sourceArchiveName: '312',
          sourceArchiveSize: 4096,
          sourceArchiveMtime: 1700000000000,
          sourceArchiveSha256: 'c',
          waitingParentName: null,
          waitingWorkDirName: null,
          status: 'failed',
          cleanupStatus: 'not_ready',
          errorCode: 'ARCHIVE_BOMB_DETECTED',
          errorDetail: 'Archive entry exceeds maximum single-entry size',
          cleanupError: null,
          createdAt: '2026-12-11T00:00:00Z',
          updatedAt: '2026-12-11T00:00:00Z',
          completedAt: null
        },
        {
          id: 604,
          stagingTaskId: 912,
          subscriptionId: 101,
          entryId: 312,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceArchivePath: 'R:\\cos原始压缩包\\2026-12-11-b01\\ecytt__SynthAlpha\\312',
          sourceArchiveName: '312',
          sourceArchiveSize: 4096,
          sourceArchiveMtime: 1700000000000,
          sourceArchiveSha256: 'c',
          waitingParentName: null,
          waitingWorkDirName: null,
          status: 'failed',
          cleanupStatus: 'not_ready',
          errorCode: 'ARCHIVE_BOMB_DETECTED',
          errorDetail: 'Retry still exceeded limit',
          cleanupError: null,
          createdAt: '2026-12-11T00:01:00Z',
          updatedAt: '2026-12-11T00:01:00Z',
          completedAt: null
        }
      ]
    });

    const wrapper = mount(UpstreamStagingUnpackDrawer, {
      props: { creatorOptions: [{ creatorId: 11, creatorName: 'SynthAlpha' }] },
      global: { stubs: { RouterLink: RouterLinkStub } }
    });
    await flushPromises();

    // Before scan: deduplicated unpacked/ingested count is 1 (failed retries do not inflate the primary tab badge)
    expect(wrapper.get('[data-test="staging-tab-unpack"]').text()).toContain('待解 0 · 已解 1');

    await wrapper.get('[data-test="staging-tab-unpack"]').trigger('click');
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();

    // 311 (unpacked) immediately deducted -> 待解 2 · 已解 1 (310 unpacking + 312 failed; total 3 packages, never inflated by 4 history rows)
    expect(wrapper.get('[data-test="staging-tab-unpack"]').text()).toContain('待解 2 · 已解 1');
    expect(wrapper.text()).toContain('共 4 条执行记录');
    // Batch unpack button excludes both unpacked (311) AND currently unpacking (310) -> only 1 runnable (312)
    expect(wrapper.get('[data-test="unpack-all-staging-btn"]').text()).toContain('一键解包本批全部（1）');

    // 310 shows '解包中...' and disabled button
    const unpackingBtn = wrapper.get('[data-test="unpack-staging-btn-910"]');
    expect(unpackingBtn.text()).toContain('解包中...');
    expect(unpackingBtn.attributes('disabled')).toBeDefined();

    // 311 shows processed status instead of action button
    expect(wrapper.get('[data-test="scan-staging-status-911"]').text()).toContain('已处理 (unpacked)');
    expect(wrapper.find('[data-test="unpack-staging-btn-911"]').exists()).toBe(false);

    // 312 shows latest inline red error (from job #604) directly inside its row and remains retryable
    const inlineError = wrapper.get('[data-test="scan-staging-error-912"]');
    expect(inlineError.text()).toContain('ARCHIVE_BOMB_DETECTED');
    expect(inlineError.text()).toContain('Retry still exceeded limit');
    expect(wrapper.get('[data-test="unpack-staging-btn-912"]').attributes('disabled')).toBeUndefined();
  });

  it('executes batch unpack sequentially via executeUpstreamUnpackItem with live progress, continues past single failures, and stops after current item on stop request', async () => {
    const threeItemsScan = {
      unpackInboxRoot: 'R:\\cos原始压缩包',
      exists: true,
      stagingItems: [
        {
          kind: 'staging',
          stagingTaskId: 921,
          batchId: '2026-12-11-b02',
          subscriptionId: 101,
          entryId: 321,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 321,
          entryTitle: 'Set 321',
          archivePath: 'R:\\cos原始压缩包\\2026-12-11-b02\\ecytt__SynthAlpha\\321',
          relativePath: '2026-12-11-b02/ecytt__SynthAlpha/321',
          archiveName: '321',
          size: 1000,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null
        },
        {
          kind: 'staging',
          stagingTaskId: 922,
          batchId: '2026-12-11-b02',
          subscriptionId: 101,
          entryId: 322,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 322,
          entryTitle: 'Set 322',
          archivePath: 'R:\\cos原始压缩包\\2026-12-11-b02\\ecytt__SynthAlpha\\322',
          relativePath: '2026-12-11-b02/ecytt__SynthAlpha/322',
          archiveName: '322',
          size: 2000,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null
        },
        {
          kind: 'staging',
          stagingTaskId: 923,
          batchId: '2026-12-11-b02',
          subscriptionId: 101,
          entryId: 323,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 323,
          entryTitle: 'Set 323',
          archivePath: 'R:\\cos原始压缩包\\2026-12-11-b02\\ecytt__SynthAlpha\\323',
          relativePath: '2026-12-11-b02/ecytt__SynthAlpha/323',
          archiveName: '323',
          size: 3000,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null
        }
      ],
      manualItems: [],
      ignoredItems: []
    };

    const liveJobs: Array<Record<string, unknown>> = [];
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValue(threeItemsScan);
    apiMocks.fetchUpstreamUnpackJobs.mockImplementation(async () => ({ jobs: [...liveJobs] }));

    // Case 1: Full run with item 2 failing -> continues to item 3, refreshes after each item, never calls executeUpstreamUnpackBatch
    let resolveFirst!: (v: unknown) => void;
    apiMocks.executeUpstreamUnpackItem
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(async () => {
        liveJobs.unshift({
          id: 702,
          stagingTaskId: 922,
          creatorId: 11,
          source: 'ecytt',
          sourceArchivePath: 'R:\\cos原始压缩包\\2026-12-11-b02\\ecytt__SynthAlpha\\322',
          sourceArchiveName: '322',
          status: 'failed',
          cleanupStatus: 'not_ready',
          errorCode: 'PASSWORD_INVALID',
          errorDetail: '密码校验失败'
        });
        throw new Error('密码校验失败');
      })
      .mockImplementationOnce(async () => {
        liveJobs.unshift({
          id: 703,
          stagingTaskId: 923,
          creatorId: 11,
          source: 'ecytt',
          sourceArchivePath: 'R:\\cos原始压缩包\\2026-12-11-b02\\ecytt__SynthAlpha\\323',
          sourceArchiveName: '323',
          status: 'unpacked',
          cleanupStatus: 'not_ready',
          errorCode: null,
          errorDetail: null
        });
        return { job: { id: 703, status: 'unpacked', waitingParentName: 'SynthAlpha', waitingWorkDirName: 'NO.323' } };
      });

    const wrapper = mount(UpstreamStagingUnpackDrawer, {
      props: { creatorOptions: [{ creatorId: 11, creatorName: 'SynthAlpha' }] },
      global: { stubs: { RouterLink: RouterLinkStub } }
    });
    await flushPromises();
    await wrapper.get('[data-test="staging-tab-unpack"]').trigger('click');
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();

    // Start batch unpack; while item 1 is in flight, verify live progress text + stop button + active row '解包中...'
    const batchClickPromise = wrapper.get('[data-test="unpack-all-staging-btn"]').trigger('click');
    await flushPromises();

    expect(apiMocks.executeUpstreamUnpackBatch).not.toHaveBeenCalled();
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toContain(
      '正在安全解包第 1 / 3 个：SynthAlpha 321（成功 0 · 失败 0）'
    );
    expect(wrapper.find('[data-test="stop-batch-unpack-btn"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="unpack-staging-btn-921"]').text()).toContain('解包中...');

    liveJobs.unshift({
      id: 701,
      stagingTaskId: 921,
      creatorId: 11,
      source: 'ecytt',
      sourceArchivePath: 'R:\\cos原始压缩包\\2026-12-11-b02\\ecytt__SynthAlpha\\321',
      sourceArchiveName: '321',
      status: 'unpacked',
      cleanupStatus: 'not_ready',
      errorCode: null,
      errorDetail: null
    });
    resolveFirst({ job: { id: 701, status: 'unpacked', waitingParentName: 'SynthAlpha', waitingWorkDirName: 'NO.321' } });
    await batchClickPromise;
    await flushPromises();

    // All 3 items ran sequentially (1 succeeded, 2 failed, 3 succeeded)
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledTimes(3);
    expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toContain('共处理 3 个（成功 2 · 失败 1）');
    expect(wrapper.get('[data-test="staging-drawer-error"]').text()).toContain('部分解包失败（1 个）');
    expect(wrapper.get('[data-test="scan-staging-error-922"]').text()).toContain('PASSWORD_INVALID');
    expect(wrapper.get('[data-test="staging-tab-unpack"]').text()).toContain('待解 1 · 已解 2');

    // Case 2: Reset liveJobs and test "停止后续解包" stops cleanly after item 1 completes without calling item 2 or 3
    liveJobs.length = 0;
    apiMocks.executeUpstreamUnpackItem.mockReset();
    let resolveStopItem1!: (v: unknown) => void;
    apiMocks.executeUpstreamUnpackItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStopItem1 = resolve;
        })
    );
    await wrapper.get('[data-test="staging-refresh-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="unpack-all-staging-btn"]').text()).toContain('一键解包本批全部（3）');

    const stopRunPromise = wrapper.get('[data-test="unpack-all-staging-btn"]').trigger('click');
    await flushPromises();

    // User clicks "停止后续解包" while item 1 is still unpacking
    await wrapper.get('[data-test="stop-batch-unpack-btn"]').trigger('click');
    expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toContain('将在当前文件完成后停止');

    // Finish item 1 -> loop stops immediately without starting item 2
    liveJobs.unshift({
      id: 711,
      stagingTaskId: 921,
      creatorId: 11,
      source: 'ecytt',
      sourceArchivePath: 'R:\\cos原始压缩包\\2026-12-11-b02\\ecytt__SynthAlpha\\321',
      sourceArchiveName: '321',
      status: 'unpacked',
      cleanupStatus: 'not_ready',
      errorCode: null,
      errorDetail: null
    });
    resolveStopItem1({ job: { id: 711, status: 'unpacked', waitingParentName: 'SynthAlpha', waitingWorkDirName: 'NO.321' } });
    await stopRunPromise;
    await flushPromises();

    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toContain('已停止后续解包：已处理 1 / 3 个（成功 1 · 失败 0）');
    expect(wrapper.get('[data-test="staging-tab-unpack"]').text()).toContain('待解 2 · 已解 1');
  });
});
