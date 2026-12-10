import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import UpstreamStagingUnpackDrawer from './UpstreamStagingUnpackDrawer.vue';

const apiMocks = vi.hoisted(() => ({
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

    await wrapper.get('[data-test="manual-entry-input"]').setValue('291');
    await wrapper.get('[data-test="unpack-manual-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenLastCalledWith({
      mode: 'manual',
      archivePath: 'R:\\cos原始压缩包\\manual\\291',
      source: 'ecytt',
      creatorId: 11,
      entryId: 291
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
});
