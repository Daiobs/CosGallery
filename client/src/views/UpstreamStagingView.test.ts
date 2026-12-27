import { defineComponent } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { RequestError } from '../api/http';
import { useAuthStore } from '../stores/auth';
import { pinia } from '../stores/pinia';
import { notifyAdmissionPipelineUpdated, resetAdmissionPipelineStateForTest, sharedAdmissionPipelineState } from '../utils/admission-pipeline-events';
import UpstreamStagingView from './UpstreamStagingView.vue';

const apiMocks = vi.hoisted(() => ({
  fetchCreatorReconciliation: vi.fn(),
  fetchUpstreamOverview: vi.fn(),
  fetchUpstreamSources: vi.fn(),
  fetchUpstreamStagingBatches: vi.fn(),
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
  fetchUpstreamCleanupFailures: vi.fn(),
  retryUpstreamUnpackCleanup: vi.fn(),
  dismissStaleUpstreamUnpackJob: vi.fn(),
  acknowledgeUpstreamCleanupFailure: vi.fn()
}));

vi.mock('../api/upstream-radar', () => apiMocks);

function validationFor(path: string) {
  return {
    valid: true,
    sameVolume: true,
    sevenZip: { valid: true, version: '7-Zip 24.08', error: null },
    paths: { unpackInboxRoot: { path } },
    errors: []
  };
}

function scanBatch(size: number) {
  return {
    unpackInboxRoot: 'R:\\cos原始压缩包', exists: true, manualItems: [], ignoredItems: [],
    stagingItems: Array.from({ length: size }, (_, i) => ({
      stagingTaskId: i + 1, creatorId: 1, creatorName: 'Synth', archivePath: `R:/test/${i}.7z`,
      archiveName: `${i}.7z`, relativePath: `${i}.7z`, batchId: '2026-12-10-b01', source: 'ecytt',
      size: 1000, magicFormat: '7z', alreadyProcessed: false, existingJobStatus: null
    }))
  };
}

async function mountStagingView(keepAlive = false, attachTo?: HTMLElement) {
  const StubView = defineComponent({ template: '<div data-test="other-view">Other</div>' });
  const ShellView = defineComponent({
    components: { RouterView },
    template: keepAlive
      ? '<div><RouterView v-slot="{ Component }"><KeepAlive><component :is="Component" /></KeepAlive></RouterView></div>'
      : '<div><RouterView /></div>'
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/home', name: 'home', component: StubView },
      { path: '/settings', name: 'settings', component: StubView },
      {
        path: '/creator-admission',
        name: 'creator-admission',
        component: ShellView,
        children: [
          { path: 'radar', name: 'upstream-radar', component: StubView },
          { path: 'staging', name: 'upstream-staging', component: UpstreamStagingView },
          { path: 'local', name: 'local-admission-workspace', component: StubView },
          { path: 'local/:creatorId', name: 'local-admission', component: StubView }
        ]
      }
    ]
  });
  await router.push('/creator-admission/staging');
  await router.isReady();
  const wrapper = mount(RouterView, {
    attachTo,
    global: { plugins: [router] }
  });
  await flushPromises();
  return { wrapper, router };
}

describe('UpstreamStagingView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore(pinia).$reset();
    useAuthStore(pinia).ready = true;
    apiMocks.fetchUpstreamSources.mockResolvedValue({
      sources: [
        {
          source: 'ecytt',
          adapterKind: 'wordpress-zibll',
          displayName: 'WordPress 集合上游（ecytt）',
          enabled: true,
          supportsAutomatedStaging: true,
          mirrorDomains: ['upstream-wp.example'],
          activeDomain: 'upstream-wp.example',
          categorySlugs: ['cosplay-gallery'],
          excludedCategoryIds: [],
          syncIntervalMinutes: 720,
          cursorModifiedGmt: null,
          lastSyncedAt: null,
          lastSyncStatus: null,
          lastSyncError: null,
          subscriptionCount: 1,
          circuitOpenCount: 0
        }
      ]
    });
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        { creatorId: 11, creatorName: 'SynthAlpha' },
        { creatorId: 12, creatorName: 'SynthBeta' }
      ]
    });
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
    apiMocks.cancelUpstreamStagingTasks.mockResolvedValue({ cancelledCount: 1, batchIds: ['2026-12-10-b01'] });
    apiMocks.resolveUpstreamStagingIntentTasks.mockResolvedValue({
      resolution: 'mark_staged',
      resolvedCount: 1,
      resolvedTaskIds: [9102],
      skippedConflictCount: 0,
      skippedConflictTaskIds: [],
      batchIds: ['2026-12-12-mixed']
    });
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
    apiMocks.validateUpstreamUnpackEnv.mockResolvedValue(validationFor('R:\\cos原始压缩包'));
    apiMocks.addUpstreamUnpackPassword.mockResolvedValue({
      entry: { id: 'pw-2', source: 'ecytt', label: 'Synthetic Alt', updatedAt: '2026-12-10T10:15:00.000Z' }
    });
    apiMocks.removeUpstreamUnpackPassword.mockResolvedValue({ ok: true });
  });

  it.each([false, true])('does not consume a new batch with an older staging read (early return: %s)', async early => {
    let finish!: (response: unknown) => void;
    apiMocks.fetchUpstreamStagingBatches.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { wrapper, router } = await mountStagingView(true);
    onTestFinished(() => wrapper.unmount());
    await router.push('/creator-admission/radar');
    notifyAdmissionPipelineUpdated({ sourceTab: 'radar' });
    notifyAdmissionPipelineUpdated({ sourceTab: 'radar' });
    if (early) await router.push('/creator-admission/staging');
    await flushPromises();
    expect(apiMocks.fetchUpstreamStagingBatches).toHaveBeenCalledTimes(1);
    finish({ batches: [] });
    await flushPromises();
    if (!early) {
      expect(apiMocks.fetchUpstreamStagingBatches).toHaveBeenCalledTimes(1);
      await router.push('/creator-admission/staging');
      await flushPromises();
    }
    expect(apiMocks.fetchUpstreamStagingBatches).toHaveBeenCalledTimes(2);
    expect(apiMocks.fetchUpstreamUnpackJobs).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-test="staging-batch-row-2026-12-10-b01"]').exists()).toBe(true);
    expect(apiMocks.scanUpstreamUnpackInbox).not.toHaveBeenCalled();
  });

  it('does not re-fetch for its own notifications or loop after a failed staging refresh', async () => {
    const { wrapper } = await mountStagingView();
    onTestFinished(() => wrapper.unmount());
    notifyAdmissionPipelineUpdated({ sourceTab: 'staging' });
    await flushPromises();
    expect(apiMocks.fetchUpstreamUnpackJobs).toHaveBeenCalledTimes(1);
    apiMocks.fetchUpstreamUnpackJobs.mockRejectedValueOnce(new Error('状态读取失败'));
    notifyAdmissionPipelineUpdated({ sourceTab: 'local' });
    await flushPromises();
    expect(wrapper.find('[data-test="staging-refresh-warning"]').exists()).toBe(true);
    expect(apiMocks.fetchUpstreamUnpackJobs).toHaveBeenCalledTimes(2);
    await wrapper.get('[data-test="staging-refresh-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.fetchUpstreamUnpackJobs).toHaveBeenCalledTimes(3);
    expect(wrapper.find('[data-test="staging-refresh-warning"]').exists()).toBe(false);
  });

  it('retires old inbox actions and validation when a saved root changes during refresh', async () => {
    const { wrapper } = await mountStagingView();
    const get = (id: string) => wrapper.get('[data-test="' + id + '"]');
    await get('unpack-scan-btn').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="unpack-staging-btn-902"]').exists()).toBe(true);
    let finishRefresh!: (value: ReturnType<typeof scanBatch>) => void;
    apiMocks.scanUpstreamUnpackInbox.mockReturnValueOnce(new Promise(resolve => { finishRefresh = resolve; }));
    await get('staging-refresh-btn').trigger('click');
    const scans = apiMocks.scanUpstreamUnpackInbox.mock.calls.length;

    await get('staging-more-menu-btn').trigger('click');
    await get('open-staging-env-btn').trigger('click');
    await get('validate-unpack-env-btn').trigger('click');
    await flushPromises();
    expect(get('unpack-validation-result').text()).toContain('环境自检通过');
    apiMocks.validateUpstreamUnpackEnv.mockRejectedValueOnce(new Error('offline'));
    await get('unpack-inbox-root-input').setValue('R:\\cos原始压缩包-新');
    await get('save-unpack-settings-btn').trigger('click');
    await flushPromises();
    expect(get('unpack-queue-summary').text()).toContain('尚未扫描');
    expect(wrapper.find('[data-test="unpack-validation-result"]').exists()).toBe(false);

    finishRefresh(scanBatch(2));
    await flushPromises();
    expect((get('unpack-inbox-root-input').element as HTMLInputElement).value).toBe('R:\\cos原始压缩包-新');
    expect(get('unpack-queue-summary').text()).toContain('尚未扫描');
    expect(wrapper.find('[data-test="unpack-staging-btn-902"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="unpack-manual-btn"]').exists()).toBe(false);
    expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(scans);
    expect(apiMocks.executeUpstreamUnpackItem).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each(['failed', 'matched', 'manual'])('keeps package actions tied to the configured root across tabs (%s)', async (mode) => {
    const { wrapper } = await mountStagingView();
    onTestFinished(() => wrapper.unmount());
    const get = (id: string) => wrapper.get('[data-test="' + id + '"]');
    await get('unpack-scan-btn').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="unpack-staging-btn-902"]').exists()).toBe(true);
    await get('staging-more-menu-btn').trigger('click');
    await get('open-staging-env-btn').trigger('click');
    await get('validate-unpack-env-btn').trigger('click');
    await flushPromises();
    expect(get('unpack-validation-result').text()).toContain('环境自检通过');
    await get('close-staging-env-btn').trigger('click');

    const unpackInboxRoot = 'R:\\new-inbox';
    if (mode !== 'manual') apiMocks.fetchUpstreamUnpackSettings.mockResolvedValueOnce({ unpackInboxRoot, fileStableSeconds: 5 });
    if (mode === 'failed') apiMocks.scanUpstreamUnpackInbox.mockRejectedValueOnce(new Error('offline'));
    else apiMocks.scanUpstreamUnpackInbox.mockResolvedValueOnce({ ...scanBatch(1), unpackInboxRoot });
    await get(mode === 'manual' ? 'unpack-scan-btn' : 'staging-refresh-btn').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="unpack-staging-btn-902"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="unpack-staging-btn-1"]').exists()).toBe(mode === 'matched');
    if (mode !== 'matched') {
      expect(get('unpack-queue-summary').text()).toContain('尚未扫描');
      expect(get('staging-refresh-warning').text()).toContain(mode === 'failed' ? '重新扫描' : '刷新状态');
    }
    await get('staging-more-menu-btn').trigger('click');
    await get('open-staging-env-btn').trigger('click');
    expect(wrapper.find('[data-test="unpack-validation-result"]').exists()).toBe(false);
    expect(apiMocks.executeUpstreamUnpackItem).not.toHaveBeenCalled();
  });

  it('rejects a successful environment check for a different inbox', async () => {
    const { wrapper } = await mountStagingView();
    onTestFinished(() => wrapper.unmount());
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();
    let finishScan!: (value: ReturnType<typeof scanBatch>) => void;
    apiMocks.scanUpstreamUnpackInbox.mockReturnValueOnce(new Promise(resolve => { finishScan = resolve; }));
    await wrapper.get('[data-test="staging-refresh-btn"]').trigger('click');
    apiMocks.validateUpstreamUnpackEnv.mockResolvedValueOnce(validationFor('R:\\new-inbox'));
    await wrapper.get('[data-test="staging-more-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-staging-env-btn"]').trigger('click');
    await wrapper.get('[data-test="validate-unpack-env-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="unpack-validation-result"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('刷新状态后');
    finishScan(scanBatch(1));
    await flushPromises();
    expect(wrapper.get('[data-test="unpack-queue-summary"]').text()).toContain('尚未扫描');
    expect(wrapper.find('[data-test="unpack-staging-btn-1"]').exists()).toBe(false);
  });

  it('preserves the scanned inbox on rejected settings or a stability-only change', async () => {
    const { wrapper } = await mountStagingView();
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="staging-more-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-staging-env-btn"]').trigger('click');
    const save = wrapper.get('[data-test="save-unpack-settings-btn"]');
    apiMocks.saveUpstreamUnpackSettings.mockRejectedValueOnce(new Error('invalid'));
    await save.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="unpack-staging-btn-902"]').exists()).toBe(true);
    apiMocks.saveUpstreamUnpackSettings.mockResolvedValueOnce({ unpackInboxRoot: 'R:\\cos原始压缩包', fileStableSeconds: 10 });
    await wrapper.get('input[type="number"]').setValue(10);
    await save.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="unpack-staging-btn-902"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('distinguishes unscanned, empty, awaiting admission and ingested history without auto-starting work', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [] });
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValue(scanBatch(0));
    const history = { id: 8, status: 'ingested', cleanupStatus: 'recycled', sourceArchivePath: 'R:/old.7z' };
    apiMocks.fetchUpstreamUnpackJobs.mockResolvedValue({ jobs: [history] });
    const { wrapper } = await mountStagingView();
    const queue = () => wrapper.get('[data-test="unpack-queue-summary"]').text();
    expect(queue()).toContain('尚未扫描');
    expect(queue()).not.toContain('待解 0');
    expect(wrapper.get('[data-test="unpack-history-details"] summary').text()).toContain('已入库 1');
    expect(wrapper.find('[data-test="goto-local-admission-link"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="goto-bridge-token-settings-link"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="open-staging-env-btn"]').exists()).toBe(false);
    expect(apiMocks.scanUpstreamUnpackInbox).not.toHaveBeenCalled();
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();
    expect(queue()).toContain('已扫描，未发现可解包文件');
    apiMocks.fetchUpstreamUnpackJobs.mockResolvedValue({ jobs: [history, {
      id: 9, status: 'unpacked', cleanupStatus: 'not_ready', sourceArchivePath: 'R:/ready.7z'
    }] });
    await wrapper.get('[data-test="staging-refresh-btn"]').trigger('click');
    await flushPromises();
    expect(queue()).toContain('已解包待入库 1');
    expect(wrapper.get('[data-test="goto-local-admission-link"]').attributes('href')).toBe('/creator-admission/local?from=unpack');
    expect(apiMocks.executeUpstreamUnpackItem).not.toHaveBeenCalled();
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValueOnce(scanBatch(2));
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="staging-no-active-batches"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="unpack-all-staging-btn"]').text()).toBe('解包 2026-12-10-b01 批次 2 个');
    wrapper.unmount();
  });

  it('preserves the admission handoff for unpacked jobs older than the latest 200 without scanning', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [] });
    const jobs = Array.from({ length: 200 }, (_, id) => ({
      id: id + 2, status: 'ingested', cleanupStatus: 'recycled', sourceArchivePath: `R:/history/${id}.7z`
    }));
    apiMocks.fetchUpstreamUnpackJobs.mockResolvedValue({ jobs });
    const { wrapper } = await mountStagingView();
    try {
      Object.assign(sharedAdmissionPipelineState, { hasSummary: true, unpackedReadyCount: 1 });
      await flushPromises();
      expect(wrapper.get('[data-test="unpack-queue-summary"]').text()).toContain('已解包待入库 1');
      expect(wrapper.get('[data-test="goto-local-admission-link"]').attributes('href')).toBe('/creator-admission/local?from=unpack');
      expect(wrapper.get('[data-test="unpack-history-details"] summary').text()).toContain('最近 200 条执行记录 · 已入库 200');
      sharedAdmissionPipelineState.unpackedReadyCount = 0;
      await flushPromises();
      expect(wrapper.find('[data-test="goto-local-admission-link"]').exists()).toBe(false);
      expect(apiMocks.fetchUpstreamUnpackJobs).toHaveBeenCalledTimes(1);
      expect(apiMocks.scanUpstreamUnpackInbox).not.toHaveBeenCalled();
      expect(apiMocks.executeUpstreamUnpackItem).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
      resetAdmissionPipelineStateForTest();
    }
  });

  it('keeps the first cleanup receipt when the inbox settings are still loading', async () => {
    let finish!: (value: { batches: [] }) => void;
    apiMocks.fetchUpstreamStagingBatches.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { wrapper } = await mountStagingView();
    onTestFinished(() => wrapper.unmount());
    const scan = wrapper.get('[data-test="unpack-scan-btn"]');
    await scan.trigger('click');
    await flushPromises();
    finish({ batches: [] });
    await flushPromises();
    expect(wrapper.find('[data-test="alert-retry-cleanup-job-501"]').exists()).toBe(true);
    expect(apiMocks.scanUpstreamUnpackInbox).not.toHaveBeenCalled();
    expect(scan.attributes('disabled')).toBeUndefined();
  });

  it('does not discard a valid history read when a newer manual scan cannot fetch jobs', async () => {
    const { wrapper } = await mountStagingView();
    onTestFinished(() => wrapper.unmount());
    let finish!: (value: unknown) => void;
    apiMocks.fetchUpstreamStagingBatches.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    apiMocks.fetchUpstreamUnpackJobs
      .mockResolvedValueOnce({ jobs: [{
        id: 99, status: 'ingested', cleanupStatus: 'failed', sourceArchiveName: 'test.7z',
        sourceArchivePath: 'R:/originals/test.7z', creatorId: 1, source: 'ecytt'
      }] })
      .mockRejectedValueOnce(new Error('read failed'));
    await wrapper.get('[data-test="staging-refresh-btn"]').trigger('click');
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="staging-refresh-warning"]').text()).toContain('解包记录');
    expect(wrapper.find('[data-test="alert-retry-cleanup-job-501"]').exists()).toBe(true);
    finish({ batches: [{
      id: 'b', status: 'staged', creators: [], counts: { total: 1, staged: 1, downloaded: 0 }
    }] });
    await flushPromises();
    expect(wrapper.find('[data-test="alert-retry-cleanup-job-99"]').exists()).toBe(true);
    expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(1);
    expect(apiMocks.executeUpstreamUnpackItem).not.toHaveBeenCalled();
  });

  it.each(['recycled', 'already_absent'])('names the remaining working directory after the archive is %s', async sourceArchive => {
    const job = {
      id: 39, status: 'ingested', cleanupStatus: 'failed', creatorId: 1, source: 'ecytt',
      sourceArchiveName: 'test.7z', sourceArchivePath: 'R:/originals/test.7z',
      cleanupTargets: { sourceArchive, processingDir: 'failed' }
    };
    apiMocks.fetchUpstreamUnpackJobs.mockResolvedValue({ jobs: [job], cleanupFailures: { jobs: [job], total: 1, hasMore: false } });
    apiMocks.retryUpstreamUnpackCleanup.mockResolvedValueOnce({ job });
    const { wrapper } = await mountStagingView();
    onTestFinished(() => wrapper.unmount());
    const banner = wrapper.get('[data-test="failed-cleanup-alert-banner"]');
    expect(banner.text()).not.toContain('原压缩包回收失败');
    expect(banner.text()).toContain('工作目录');
    expect(wrapper.get('[data-test="retry-cleanup-job-39"]').text()).toContain('工作目录');
    expect(wrapper.get('[data-test="unpack-job-row-39"]').text()).toContain('工作目录清理失败');
    await wrapper.get('[data-test="alert-retry-cleanup-job-39"]').trigger('click');
    await flushPromises();
    expect(apiMocks.retryUpstreamUnpackCleanup).toHaveBeenCalledWith(39);
    expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toContain('工作目录清理仍失败');
    expect(apiMocks.acknowledgeUpstreamCleanupFailure).not.toHaveBeenCalled();
  });

  it('pages older failed cleanups independently, retains the page on error, and drops stale responses', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [] });
    const jobs = Array.from({ length: 200 }, (_, i) => ({
      id: 500 - i, status: 'ingested', cleanupStatus: 'recycled', sourceArchivePath: `R:/old/${i}.7z`
    }));
    const failed = (id: number) => ({
      id, status: 'ingested', cleanupStatus: 'failed', sourceArchiveName: `failed-${id}.7z`, creatorId: 1
    });
    const first = { jobs: Array.from({ length: 20 }, (_, i) => failed(21 - i)), total: 21, hasMore: true };
    apiMocks.fetchUpstreamUnpackJobs.mockResolvedValue({ jobs, cleanupFailures: first });
    const { wrapper } = await mountStagingView();
    const find = (name: string) => wrapper.find(`[data-test="${name}"]`);
    try {
      expect(find('alert-retry-cleanup-job-21').exists()).toBe(true);
      expect(find('failed-cleanup-alert-banner').text()).toContain('21 项');
      expect(apiMocks.fetchUpstreamUnpackJobs).toHaveBeenCalledWith({ limit: 200, includeCleanupFailures: true });
      apiMocks.fetchUpstreamCleanupFailures.mockRejectedValueOnce(new Error('禁止访问'));
      await find('cleanup-failures-more').trigger('click');
      await flushPromises();
      expect(find('failed-cleanup-alert-banner').text()).toContain('禁止访问');
      expect(find('alert-ack-cleanup-job-21').exists()).toBe(true);

      apiMocks.fetchUpstreamCleanupFailures.mockResolvedValueOnce({ jobs: [failed(1)], total: 20, hasMore: false });
      await find('cleanup-failures-more').trigger('click');
      await flushPromises();
      expect(apiMocks.fetchUpstreamCleanupFailures).toHaveBeenLastCalledWith(2);
      expect(find('alert-retry-cleanup-job-1').exists()).toBe(true);
      expect(find('alert-retry-cleanup-job-21').exists()).toBe(false);
      expect(find('cleanup-failures-more').exists()).toBe(false);
      expect(find('unpack-history-details').text()).toContain('最近 200 条执行记录 · 已入库 200');
      expect(apiMocks.fetchUpstreamUnpackJobs).toHaveBeenCalledTimes(1);
      expect(apiMocks.fetchUpstreamStagingBatches).toHaveBeenCalledTimes(1);

      let late!: () => void;
      apiMocks.fetchUpstreamCleanupFailures.mockImplementationOnce(() => new Promise(resolve => {
        late = () => resolve(first);
      }));
      await find('cleanup-failures-reload').trigger('click');
      apiMocks.fetchUpstreamUnpackJobs.mockResolvedValueOnce({ jobs, cleanupFailures: { jobs: [], total: 0, hasMore: false } });
      await find('staging-refresh-btn').trigger('click');
      await flushPromises();
      late();
      await flushPromises();
      expect(find('failed-cleanup-alert-banner').exists()).toBe(false);
      expect(apiMocks.scanUpstreamUnpackInbox).not.toHaveBeenCalled();
      expect(apiMocks.retryUpstreamUnpackCleanup).not.toHaveBeenCalled();
      expect(apiMocks.acknowledgeUpstreamCleanupFailure).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it('reanchors at the latest cleanup failures when another tab resolves the last page', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [] });
    const jobs = Array.from({ length: 21 }, (_, i) => ({
      id: 21 - i, status: 'ingested', cleanupStatus: 'failed',
      sourceArchiveName: `failed-${i}.7z`, sourceArchivePath: `R:/failed-${i}.7z`
    }));
    apiMocks.fetchUpstreamUnpackJobs.mockResolvedValue({
      jobs, cleanupFailures: { jobs: jobs.slice(0, 20), total: 21, hasMore: true }
    });
    const { wrapper } = await mountStagingView();
    try {
      apiMocks.fetchUpstreamCleanupFailures
        .mockResolvedValueOnce({ jobs: [], total: 1, hasMore: false })
        .mockResolvedValueOnce({ jobs: [jobs[0]], total: 1, hasMore: false });
      await wrapper.get('[data-test="cleanup-failures-more"]').trigger('click');
      await flushPromises();
      expect(apiMocks.fetchUpstreamCleanupFailures.mock.calls).toEqual([[2], []]);
      expect(wrapper.get('[data-test="failed-cleanup-alert-banner"]').text()).toContain('1 项');
      expect(wrapper.find('[data-test="cleanup-failures-more"]').exists()).toBe(false);
      expect(apiMocks.scanUpstreamUnpackInbox).not.toHaveBeenCalled();
      expect(apiMocks.fetchUpstreamUnpackJobs).toHaveBeenCalledTimes(1);
    } finally {
      wrapper.unmount();
    }
  });

  it('requires an explicit cross-batch confirmation and never expands to manual or processed files', async () => {
    const batches = ['A', 'B'].map((id, i) => ({
      id, status: 'staged', creatorCount: 1, maxCreators: 50, creators: [],
      counts: { total: i + 2, staged: i + 2, pending: 0, claimed: 0, downloaded: 0, unpacking: 0, unpacked: 0, ingested: 0, cancelled: 0, failed: 0 }
    }));
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches });
    const scanned = scanBatch(6);
    scanned.stagingItems.forEach((item, index) => { item.batchId = index < 2 ? 'A' : 'B'; });
    scanned.stagingItems[5]!.alreadyProcessed = true;
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValue({
      ...scanned, manualItems: [{ archiveName: 'manual.7z', relativePath: 'manual.7z', archivePath: 'R:/manual.7z', size: 1 }]
    });
    apiMocks.executeUpstreamUnpackItem.mockImplementation(async ({ stagingTaskId }) => ({ job: { id: stagingTaskId, status: 'unpacked' } }));
    const { wrapper } = await mountStagingView();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    try {
      const all = wrapper.get('[data-test="unpack-all-staging-btn"]');
      expect(all.text()).toBe('解包全部 2 批，共 5 个');
      expect(wrapper.get('[data-test="unpack-queue-summary"]').text()).toContain('含 1 个手工包，需单独处理');
      expect(wrapper.get('[data-test="batch-card-unpack-btn-A"]').text()).toBe('解包本批 2 个');
      expect(wrapper.get('[data-test="batch-card-unpack-btn-B"]').text()).toBe('解包本批 3 个');
      await all.trigger('click');
      expect(confirm.mock.calls[0]?.[0]).toMatch(/2 批.*5 个[\s\S]*A.*2 个[\s\S]*B.*3 个/);
      expect(apiMocks.executeUpstreamUnpackItem).not.toHaveBeenCalled();
      await all.trigger('click');
      await flushPromises();
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(apiMocks.executeUpstreamUnpackItem.mock.calls.map(([item]) => item.stagingTaskId)).toEqual([1, 2, 3, 4, 5]);
    } finally {
      confirm.mockRestore();
      wrapper.unmount();
    }
  });

  it('manages batches & delivery cache modal, surfaces persistent failed-cleanup banner, executes staging & manual unpacks, and enforces write-only password modal', async () => {
    const { wrapper } = await mountStagingView();

    // Lazy creatorOptions guardrail: fetchUpstreamOverview MUST NOT run on mount when no manual items scanned
    expect(apiMocks.fetchUpstreamOverview).not.toHaveBeenCalled();

    // Persistent top alert banner for failed cleanup (never buried inside <details>)
    const alertBanner = wrapper.get('[data-test="failed-cleanup-alert-banner"]');
    expect(alertBanner.text()).toContain('原压缩包回收失败（1 项）');
    expect(alertBanner.text()).toContain('Recycle Bin unavailable');

    // Batch 4-step progress card & retry
    expect(wrapper.get('[data-test="staging-batch-row-2026-12-10-b01"]').text()).toContain('2026-12-10-b01');
    expect(wrapper.get('[data-test="batch-progress-2026-12-10-b01"]').text()).toContain('1. 插件转存');
    await wrapper.get('[data-test="retry-batch-2026-12-10-b01"]').trigger('click');
    await flushPromises();
    expect(apiMocks.retryUpstreamStagingTasks).toHaveBeenCalledWith({ batchId: '2026-12-10-b01' });

    // Delivery cache modal via "更多 ▾"
    await wrapper.get('[data-test="staging-more-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-delivery-cache-btn"]').trigger('click');
    await wrapper.get('[data-test="invalidate-delivery-101"]').trigger('click');
    await flushPromises();
    expect(apiMocks.invalidateUpstreamDelivery).toHaveBeenCalledWith(101);
    await wrapper.get('[data-test="close-delivery-cache-btn"]').trigger('click');

    // Scan inbox -> triggers lazy creatorOptions load (because manualItems.length > 0)
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.fetchUpstreamOverview).toHaveBeenCalledTimes(1);

    expect(wrapper.get('[data-test="scan-staging-row-902"]').text()).toContain('NO.292');
    expect(wrapper.get('[data-test="scan-manual-row"]').text()).toContain('manual/291');

    await wrapper.get('[data-test="unpack-staging-btn-902"]').trigger('click');
    await flushPromises();
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledWith({
      mode: 'staging',
      stagingTaskId: 902,
      archivePath: 'R:\\cos原始压缩包\\2026-12-10-b01\\ecytt__SynthAlpha\\292'
    });

    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledWith(11, 'ecytt');
    const manualSelect = wrapper.get('[data-test="manual-entry-select"]');
    expect(manualSelect.text()).toContain('不绑定雷达条目（仅入库）');
    expect(manualSelect.text()).toContain('NO.291 · Synthetic Set 291 [30P 200MB]');
    expect((manualSelect.element as HTMLSelectElement).value).toBe('9291');
    expect(wrapper.get('[data-test="manual-entry-auto-match-hint"]').text()).toContain('自动匹配唯一待补');

    await wrapper.get('[data-test="unpack-manual-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenLastCalledWith({
      mode: 'manual',
      archivePath: 'R:\\cos原始压缩包\\manual\\291',
      source: 'ecytt',
      creatorId: 11,
      entryId: 9291
    });

    // Retry cleanup directly from top alert banner
    await wrapper.get('[data-test="alert-retry-cleanup-job-501"]').trigger('click');
    await flushPromises();
    expect(apiMocks.retryUpstreamUnpackCleanup).toHaveBeenCalledWith(501);

    // Environment & write-only password vault modal
    apiMocks.validateUpstreamUnpackEnv.mockResolvedValueOnce(validationFor('R:\\cos原始压缩包-新'));
    await wrapper.get('[data-test="staging-more-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-staging-env-btn"]').trigger('click');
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
    expect((wrapper.get('[data-test="vault-password-input"]').element as HTMLInputElement).value).toBe('');
    expect(wrapper.text()).not.toContain(secret);
    wrapper.unmount();
  });

  async function manualDrop() {
    const { wrapper } = await mountStagingView();
    onTestFinished(() => wrapper.unmount());
    const get = (id: string) => wrapper.get(`[data-test="${id}"]`);
    const scan = async () => {
      await get('unpack-scan-btn').trigger('click');
      await flushPromises();
    };
    await scan();
    return { get, scan, select: () => get('manual-entry-select'), submit: () => get('unpack-manual-btn') };
  }

  it('revalidates manual matches after a failed scan even if a staging batch completes next', async () => {
    const { get, scan, select, submit } = await manualDrop();
    expect((select().element as HTMLSelectElement).value).toBe('9291');
    apiMocks.scanUpstreamUnpackInbox.mockRejectedValueOnce(new Error('offline'));
    await scan();
    expect(submit().attributes('disabled')).toBeDefined();
    apiMocks.fetchCreatorReconciliation.mockResolvedValue({ buckets: { netMissing: [] } });
    await get('unpack-all-staging-btn').trigger('click');
    await flushPromises();
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledTimes(1);
    expect(submit().attributes('disabled')).toBeDefined();
    expect(get('manual-entry-review').text()).toContain('重新选择');
  });

  it('manual binding keeps an explicit unbound choice after a rescan', async () => {
    const { select, scan, submit } = await manualDrop();
    expect((select().element as HTMLSelectElement).value).toBe('9291');
    await select().setValue('0');
    await scan();
    expect((select().element as HTMLSelectElement).value).toBe('0');
    await submit().trigger('click');
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledTimes(1);
    expect(apiMocks.executeUpstreamUnpackItem.mock.calls[0]![0]).not.toHaveProperty('entryId');
  });

  it.each(['quiet', 'refresh', 'manual'])('holds the old manual binding until a successful rescan after a failed %s read', async mode => {
    const { get, select, scan, submit } = await manualDrop();
    expect((select().element as HTMLSelectElement).value).toBe('9291');
    if (mode === 'refresh') apiMocks.fetchUpstreamStagingBatches.mockRejectedValueOnce(new Error('offline'));
    else apiMocks.scanUpstreamUnpackInbox.mockRejectedValueOnce(new Error('offline'));
    if (mode === 'manual') await scan();
    else await get('staging-refresh-btn').trigger('click');
    await flushPromises();
    expect(submit().attributes('disabled')).toBeDefined();
    expect(get('staging-refresh-warning').text()).toContain('重新扫描');
    await submit().trigger('click');
    expect(apiMocks.executeUpstreamUnpackItem).not.toHaveBeenCalled();
    await scan();
    expect(submit().attributes('disabled')).toBeUndefined();
    expect((select().element as HTMLSelectElement).value).toBe('9291');
  });

  it.each(['size', 'mtimeMs'])('requires a new choice after a same-path manual package changes %s', async field => {
    const { get, select, submit, scan } = await manualDrop();
    const first = await apiMocks.scanUpstreamUnpackInbox.mock.results[0]!.value;
    const original = first.manualItems[0];
    await select().setValue('9291');
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValueOnce({
      ...first, manualItems: [{ ...original, [field]: original[field] + 1 }]
    });
    await scan();
    expect(get('manual-entry-review').text()).toContain('重新选择');
    expect(submit().attributes('disabled')).toBeDefined();
    expect(apiMocks.executeUpstreamUnpackItem).not.toHaveBeenCalled();
  });

  it.each(['ambiguous', 'same-order', 'occupied', 'collision'])('manual binding asks again when the automatic match becomes %s', async reason => {
    const { get, select, scan, submit } = await manualDrop();
    expect((select().element as HTMLSelectElement).value).toBe('9291');
    const initial = await apiMocks.scanUpstreamUnpackInbox.mock.results[0]!.value;
    const entry = { entryId: 9291, sourceOrder: 291, cleanTitle: 'Same', orderCollision: reason === 'collision',
      unpackStatus: reason === 'occupied' ? 'unpacked' : null };
    const entries = reason === 'same-order' ? [entry, { ...entry, entryId: 9380 }] : [entry];
    apiMocks.fetchCreatorReconciliation.mockResolvedValueOnce({ buckets: { netMissing: entries } });
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValueOnce({
      ...initial, manualItems: [{ ...initial.manualItems[0], ambiguousTarget: reason === 'ambiguous' }]
    });
    await scan();
    expect(submit().attributes('disabled')).toBeDefined();
    expect(get('manual-entry-review').text()).toContain('重新选择');
    await submit().trigger('click');
    expect(apiMocks.executeUpstreamUnpackItem).not.toHaveBeenCalled();
    await select().setValue('0');
    expect(submit().attributes('disabled')).toBeUndefined();
  });

  it('manual binding preserves an explicit valid entry but blocks an obsolete choice', async () => {
    const { get, select, scan, submit } = await manualDrop();
    await select().setValue('0');
    await select().setValue('9291');
    const explicit = { entryId: 9291, sourceOrder: 291, cleanTitle: 'Same', orderCollision: true };
    apiMocks.fetchCreatorReconciliation.mockResolvedValueOnce({ buckets: { netMissing: [explicit] } });
    await scan();
    expect((select().element as HTMLSelectElement).value).toBe('9291');
    expect(submit().attributes('disabled')).toBeUndefined();
    apiMocks.fetchCreatorReconciliation.mockResolvedValueOnce({ buckets: { netMissing: [] } });
    await scan();
    expect(submit().attributes('disabled')).toBeDefined();
    expect(get('manual-entry-review').text()).toContain('重新选择');
    await submit().trigger('click');
    expect(apiMocks.executeUpstreamUnpackItem).not.toHaveBeenCalled();
  });

  it('manual binding keeps the current request pending when an older response arrives first', async () => {
    let old!: (data: unknown) => void;
    let fresh!: (data: unknown) => void;
    apiMocks.fetchCreatorReconciliation
      .mockReturnValueOnce(new Promise(resolve => { old = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { fresh = resolve; }));
    const { select, scan, submit } = await manualDrop();
    await scan();
    old({ buckets: { netMissing: [{ entryId: 10, sourceOrder: 291, cleanTitle: 'Stale' }] } });
    await flushPromises();
    expect(select().text()).not.toContain('Stale');
    expect(submit().attributes('disabled')).toBeDefined();
    fresh({ buckets: { netMissing: [{ entryId: 11, sourceOrder: 291, cleanTitle: 'New' }] } });
    await flushPromises();
    expect((select().element as HTMLSelectElement).value).toBe('11');
  });

  it('manual binding allows an explicit failed-task fallback but never auto-selects it', async () => {
    const task = { entryId: 41, sourceOrder: 291, cleanTitle: 'Fallback', stagingStatus: 'failed' };
    apiMocks.fetchCreatorReconciliation.mockResolvedValue({ buckets: { netMissing: [task] } });
    const { select, scan, submit } = await manualDrop();
    expect((select().element as HTMLSelectElement).value).toBe('0');
    await select().setValue('41');
    await scan();
    expect(submit().attributes('disabled')).toBeUndefined();
    await submit().trigger('click');
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledWith(expect.objectContaining({ entryId: 41 }));
  });

  it('manual binding blocks the old target during a background rescan while keeping manual scan available', async () => {
    const { get, submit } = await manualDrop();
    let release!: (data: unknown) => void;
    apiMocks.scanUpstreamUnpackInbox.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    await get('staging-refresh-btn').trigger('click');
    expect(get('unpack-scan-btn').attributes('disabled')).toBeUndefined();
    expect(submit().attributes('disabled')).toBeDefined();
    await submit().trigger('click');
    expect(apiMocks.executeUpstreamUnpackItem).not.toHaveBeenCalled();
    release(await apiMocks.scanUpstreamUnpackInbox.mock.results[0]!.value);
    await flushPromises();
    expect(submit().attributes('disabled')).toBeUndefined();
  });

  it('manual binding blocks submission during reread and ignores a superseded response', async () => {
    const { select, scan, submit } = await manualDrop();
    let finish!: (data: unknown) => void;
    apiMocks.fetchCreatorReconciliation.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await scan();
    expect(submit().attributes('disabled')).toBeDefined();
    await submit().trigger('click');
    expect(apiMocks.executeUpstreamUnpackItem).not.toHaveBeenCalled();
    await scan();
    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledTimes(3);
    finish({ buckets: { netMissing: [] } });
    await flushPromises();
    expect((select().element as HTMLSelectElement).value).toBe('9291');
    expect(submit().attributes('disabled')).toBeUndefined();
    await submit().trigger('click');
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledWith(expect.objectContaining({ entryId: 9291 }));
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

    const { wrapper } = await mountStagingView();
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();

    const rows = wrapper.findAll('[data-test="scan-manual-row"]');
    expect(rows).toHaveLength(2);

    await rows[0]!.get('[data-test="manual-creator-select"]').setValue('12');
    await flushPromises();
    expect(apiMocks.fetchCreatorReconciliation).toHaveBeenCalledWith(12, 'ecytt');
    expect((rows[0]!.get('[data-test="manual-entry-select"]').element as HTMLSelectElement).value).toBe('8010');
    expect(rows[0]!.find('[data-test="manual-entry-auto-match-hint"]').exists()).toBe(true);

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
    wrapper.unmount();
  });

  it('keeps the Bridge link in More and refreshes scanInbox silently on refreshAll only after a scan', async () => {
    const { wrapper } = await mountStagingView();

    await wrapper.get('[data-test="staging-more-menu-btn"]').trigger('click');
    const bridgeLink = wrapper.get('[data-test="goto-bridge-token-settings-link"]');
    expect(bridgeLink.text()).toContain('插件密钥设置');
    expect(bridgeLink.attributes('href')).toBe('/settings#archive-bridge-token');

    // Before first scan: refreshAll does NOT trigger scanUpstreamUnpackInbox
    await wrapper.get('[data-test="staging-refresh-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.scanUpstreamUnpackInbox).not.toHaveBeenCalled();

    // After scan: refreshAll silently refreshes scanUpstreamUnpackInbox as well
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(1);

    await wrapper.get('[data-test="staging-refresh-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it('merges live jobs state onto scanned rows, hides empty manual section, and never calls fetchUpstreamOverview when manualItems is empty', async () => {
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

    const { wrapper } = await mountStagingView();

    expect(wrapper.get('[data-test="unpack-queue-summary"]').text()).toContain('尚未扫描');
    expect(wrapper.get('[data-test="unpack-queue-summary"]').text()).toContain('已解包待入库 1');
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();

    // No manual items -> section hidden AND overview never fetched
    expect(wrapper.find('[data-test="manual-archives-section"]').exists()).toBe(false);
    expect(apiMocks.fetchUpstreamOverview).not.toHaveBeenCalled();

    expect(wrapper.get('[data-test="unpack-queue-summary"]').text()).toContain('待解 1 · 解包中 1 · 已解包待入库 1');
    expect(wrapper.text()).toContain('共 4 条执行记录');
    expect(wrapper.get('[data-test="unpack-all-staging-btn"]').text()).toContain('解包 2026-12-11-b01 批次 1 个');

    const unpackingBtn = wrapper.get('[data-test="unpack-staging-btn-910"]');
    expect(unpackingBtn.text()).toContain('解包中...');
    expect(unpackingBtn.attributes('disabled')).toBeDefined();

    expect(wrapper.get('[data-test="scan-staging-status-911"]').text()).toContain('已处理 (unpacked)');
    expect(wrapper.find('[data-test="unpack-staging-btn-911"]').exists()).toBe(false);

    const inlineError = wrapper.get('[data-test="scan-staging-error-912"]');
    expect(inlineError.text()).toContain('ARCHIVE_BOMB_DETECTED');
    expect(inlineError.text()).toContain('Retry still exceeded limit');
    expect(wrapper.get('[data-test="unpack-staging-btn-912"]').attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });

  it('executes batch unpack sequentially with live progress, stop request, and Guardrail 3 beforeRouteLeave protection when leaving /creator-admission', async () => {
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

    const { wrapper, router } = await mountStagingView();
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();

    const beforeRefreshes = apiMocks.fetchUpstreamStagingBatches.mock.calls.length;
    const beforeScans = apiMocks.scanUpstreamUnpackInbox.mock.calls.length;
    const broadcast = vi.fn();
    window.addEventListener('cosgallery:admission-pipeline-updated', broadcast);
    const batchClickPromise = wrapper.get('[data-test="unpack-all-staging-btn"]').trigger('click');
    await flushPromises();

    expect(apiMocks.executeUpstreamUnpackBatch).not.toHaveBeenCalled();
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toContain(
      '正在安全解包第 1 / 3 个：SynthAlpha 321（成功 0 · 失败 0）'
    );
    expect(wrapper.find('[data-test="stop-batch-unpack-btn"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="unpack-staging-btn-921"]').text()).toContain('解包中...');

    // Guardrail 3: Leaving /creator-admission/* during active unpack prompts confirm and blocks leave when cancelled
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await router.push('/home');
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.name).toBe('upstream-staging');
    confirmSpy.mockRestore();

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

    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledTimes(3);
    window.removeEventListener('cosgallery:admission-pipeline-updated', broadcast);
    expect(apiMocks.fetchUpstreamStagingBatches).toHaveBeenCalledTimes(beforeRefreshes + 1);
    expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(beforeScans + 1);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toContain('共处理 3 个（成功 2 · 失败 1）');
    expect(wrapper.get('[data-test="staging-drawer-error"]').text()).toContain('部分解包失败（1 个）');
    expect(wrapper.get('[data-test="scan-staging-error-922"]').text()).toContain('PASSWORD_INVALID');
    expect(wrapper.get('[data-test="unpack-queue-summary"]').text()).toContain('待解 1 · 已解包待入库 2');

    // Case 2: Stop request stops cleanly after item 1 completes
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
    expect(wrapper.get('[data-test="unpack-all-staging-btn"]').text()).toContain('解包 2026-12-11-b02 批次 3 个');

    const stopRunPromise = wrapper.get('[data-test="unpack-all-staging-btn"]').trigger('click');
    await flushPromises();

    await wrapper.get('[data-test="stop-batch-unpack-btn"]').trigger('click');
    expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toContain('将在当前文件完成后停止');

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
    expect(wrapper.get('[data-test="unpack-queue-summary"]').text()).toContain('待解 2 · 已解包待入库 1');
    wrapper.unmount();
  });

  it('moves between settings, link and cache by keyboard without starting a scan or saving changes', async () => {
    const { wrapper } = await mountStagingView(false, document.body);
    const scans = apiMocks.scanUpstreamUnpackInbox.mock.calls.length;
    const get = (id: string) => wrapper.get<HTMLElement>(`[data-test="${id}"]`);
    const trigger = get('staging-more-menu-btn');
    try {
      trigger.element.focus();
      await trigger.trigger('keydown', { key: 'ArrowDown' });
      await flushPromises();
      expect(document.activeElement).toBe(get('open-staging-env-btn').element);
      await get('open-staging-env-btn').trigger('keydown', { key: 'ArrowDown' });
      expect(document.activeElement).toBe(get('goto-bridge-token-settings-link').element);
      await get('goto-bridge-token-settings-link').trigger('keydown', { key: 'ArrowDown' });
      expect(document.activeElement).toBe(get('open-delivery-cache-btn').element);
      await get('open-delivery-cache-btn').trigger('click');
      await flushPromises();
      expect(document.activeElement).toBe(get('staging-panel-deliveries').element);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flushPromises();
      expect(document.activeElement).toBe(trigger.element);
      await trigger.trigger('click');
      await flushPromises();
      await get('open-staging-env-btn').trigger('keydown', { key: 'Tab' });
      expect(trigger.attributes('aria-expanded')).toBe('false');
      expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(scans);
      expect(apiMocks.saveUpstreamUnpackSettings).not.toHaveBeenCalled();
      expect(apiMocks.invalidateUpstreamDelivery).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it('Round 1 P1-1 & P2-3: shows modal errors/notices inside env and delivery-cache modals, clears stale feedback on open, and closes more-menu on Escape/outside click', async () => {
    apiMocks.saveUpstreamUnpackSettings.mockRejectedValueOnce(new Error('原始包目录不能与图库根目录重叠'));
    apiMocks.invalidateUpstreamDelivery.mockRejectedValueOnce(new Error('分享缓存标记失效失败'));

    const { wrapper } = await mountStagingView();

    // P2-3: "更多 ▾" menu closes on Escape and outside click
    await wrapper.get('[data-test="staging-more-menu-btn"]').trigger('click');
    expect(wrapper.find('[data-test="staging-more-menu"]').exists()).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flushPromises();
    expect(wrapper.find('[data-test="staging-more-menu"]').exists()).toBe(false);

    await wrapper.get('[data-test="staging-more-menu-btn"]').trigger('click');
    expect(wrapper.find('[data-test="staging-more-menu"]').exists()).toBe(true);
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flushPromises();
    expect(wrapper.find('[data-test="staging-more-menu"]').exists()).toBe(false);

    // P1-1: Env modal shows error on save failure and notice on password add
    await wrapper.get('[data-test="staging-more-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-staging-env-btn"]').trigger('click');
    await wrapper.get('[data-test="save-unpack-settings-btn"]').trigger('click');
    await flushPromises();
    const envError = wrapper.get('[data-test="staging-panel-env"] [data-test="modal-shell-error"]');
    expect(envError.attributes('role')).toBe('alert');
    expect(envError.text()).toContain('原始包目录不能与图库根目录重叠');

    await wrapper.get('[data-test="vault-label-input"]').setValue('Synth Modal Pw');
    await wrapper.get('[data-test="vault-password-input"]').setValue('synthetic-pw-999');
    await wrapper.get('[data-test="vault-add-btn"]').trigger('click');
    await flushPromises();
    const envNotice = wrapper.get('[data-test="staging-panel-env"] [data-test="modal-shell-notice"]');
    expect(envNotice.attributes('role')).toBe('status');
    expect(envNotice.text()).toContain('解压密码已加密写入密码本');
    await wrapper.get('[data-test="close-staging-env-btn"]').trigger('click');

    // Opening delivery cache modal clears stale env notice first, then shows delivery invalidate error inside modal
    await wrapper.get('[data-test="staging-more-menu-btn"]').trigger('click');
    await wrapper.get('[data-test="open-delivery-cache-btn"]').trigger('click');
    expect(wrapper.find('[data-test="staging-panel-deliveries"] [data-test="modal-shell-notice"]').exists()).toBe(false);

    await wrapper.get('[data-test="invalidate-delivery-101"]').trigger('click');
    await flushPromises();
    const deliveryErr = wrapper.get('[data-test="staging-panel-deliveries"] [data-test="modal-shell-error"]');
    expect(deliveryErr.attributes('role')).toBe('alert');
    expect(deliveryErr.text()).toContain('分享缓存标记失效失败');
    wrapper.unmount();
  });

  it('Round 1 P2-1: unpacks only the targeted batch from a batch card and scopes live progress/stop controls to that batch card alone', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [
        {
          id: '2026-12-11-bA',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          maxCreators: 50,
          creatorCount: 1,
          status: 'staged',
          notes: null,
          createdAt: '2026-12-11T10:00:00.000Z',
          updatedAt: '2026-12-11T10:00:00.000Z',
          completedAt: null,
          counts: { total: 2, pending: 0, claimed: 0, staged: 2, downloaded: 0, unpacking: 0, unpacked: 0, ingested: 0, failed: 0, cancelled: 0 }
        },
        {
          id: '2026-12-11-bB',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          maxCreators: 50,
          creatorCount: 1,
          status: 'staged',
          notes: null,
          createdAt: '2026-12-11T11:00:00.000Z',
          updatedAt: '2026-12-11T11:00:00.000Z',
          completedAt: null,
          counts: { total: 1, pending: 0, claimed: 0, staged: 1, downloaded: 0, unpacking: 0, unpacked: 0, ingested: 0, failed: 0, cancelled: 0 }
        }
      ]
    });

    const multiBatchScan = {
      unpackInboxRoot: 'R:\\cos原始压缩包',
      exists: true,
      stagingItems: [
        {
          kind: 'staging',
          stagingTaskId: 941,
          batchId: '2026-12-11-bA',
          subscriptionId: 101,
          entryId: 401,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 401,
          entryTitle: 'Batch A Set 1',
          archivePath: 'R:\\cos原始压缩包\\2026-12-11-bA\\ecytt__SynthAlpha\\401',
          relativePath: '2026-12-11-bA/ecytt__SynthAlpha/401',
          archiveName: '401',
          size: 1024,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null
        },
        {
          kind: 'staging',
          stagingTaskId: 942,
          batchId: '2026-12-11-bA',
          subscriptionId: 101,
          entryId: 402,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 402,
          entryTitle: 'Batch A Set 2',
          archivePath: 'R:\\cos原始压缩包\\2026-12-11-bA\\ecytt__SynthAlpha\\402',
          relativePath: '2026-12-11-bA/ecytt__SynthAlpha/402',
          archiveName: '402',
          size: 2048,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null
        },
        {
          kind: 'staging',
          stagingTaskId: 951,
          batchId: '2026-12-11-bB',
          subscriptionId: 102,
          entryId: 501,
          creatorId: 12,
          creatorName: 'SynthBeta',
          source: 'ecytt',
          sourceOrder: 501,
          entryTitle: 'Batch B Set 1',
          archivePath: 'R:\\cos原始压缩包\\2026-12-11-bB\\ecytt__SynthBeta\\501',
          relativePath: '2026-12-11-bB/ecytt__SynthBeta/501',
          archiveName: '501',
          size: 3072,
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
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValue(multiBatchScan);
    apiMocks.fetchUpstreamUnpackJobs.mockImplementation(async () => ({ jobs: [...liveJobs] }));

    let resolveA1!: (v: unknown) => void;
    apiMocks.executeUpstreamUnpackItem
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveA1 = resolve;
          })
      )
      .mockImplementationOnce(async () => {
        liveJobs.unshift({
          id: 802,
          stagingTaskId: 942,
          creatorId: 11,
          source: 'ecytt',
          sourceArchivePath: 'R:\\cos原始压缩包\\2026-12-11-bA\\ecytt__SynthAlpha\\402',
          sourceArchiveName: '402',
          status: 'unpacked',
          cleanupStatus: 'not_ready',
          errorCode: null,
          errorDetail: null
        });
        return { job: { id: 802, status: 'unpacked', waitingParentName: 'SynthAlpha', waitingWorkDirName: 'NO.402' } };
      })
      .mockImplementationOnce(async () => {
        liveJobs.unshift({
          id: 803,
          stagingTaskId: 951,
          creatorId: 12,
          source: 'ecytt',
          sourceArchivePath: 'R:\\cos原始压缩包\\2026-12-11-bB\\ecytt__SynthBeta\\501',
          sourceArchiveName: '501',
          status: 'unpacked',
          cleanupStatus: 'not_ready',
          errorCode: null,
          errorDetail: null
        });
        return { job: { id: 803, status: 'unpacked', waitingParentName: 'SynthBeta', waitingWorkDirName: 'NO.501' } };
      });

    const { wrapper } = await mountStagingView();
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();

    // Queue top button counts all 3; batch A card counts 2; batch B card counts 1
    expect(wrapper.get('[data-test="unpack-all-staging-btn"]').text()).toBe('解包全部 2 批，共 3 个');
    expect(wrapper.get('[data-test="batch-card-unpack-btn-2026-12-11-bA"]').text()).toBe('解包本批 2 个');
    expect(wrapper.get('[data-test="batch-card-unpack-btn-2026-12-11-bB"]').text()).toBe('解包本批 1 个');

    // Trigger unpack specifically from batch A card
    const runBatchA = wrapper.get('[data-test="batch-card-unpack-btn-2026-12-11-bA"]').trigger('click');
    await flushPromises();

    // Only batch A card shows progress + stop button; batch B card stays scoped to batch B
    expect(wrapper.find('[data-test="batch-card-stop-btn-2026-12-11-bA"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="batch-card-stop-btn-2026-12-11-bB"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="batch-card-unpack-btn-2026-12-11-bB"]').attributes('disabled')).toBeDefined();

    liveJobs.unshift({
      id: 801,
      stagingTaskId: 941,
      creatorId: 11,
      source: 'ecytt',
      sourceArchivePath: 'R:\\cos原始压缩包\\2026-12-11-bA\\ecytt__SynthAlpha\\401',
      sourceArchiveName: '401',
      status: 'unpacked',
      cleanupStatus: 'not_ready',
      errorCode: null,
      errorDetail: null
    });
    resolveA1({ job: { id: 801, status: 'unpacked', waitingParentName: 'SynthAlpha', waitingWorkDirName: 'NO.401' } });
    await runBatchA;
    await flushPromises();

    // Only batch A's 2 items were unpacked; batch B's task 951 was untouched!
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledTimes(2);
    expect(apiMocks.executeUpstreamUnpackItem.mock.calls.map((c) => c[0].stagingTaskId)).toEqual([941, 942]);
    expect(wrapper.get('[data-test="unpack-queue-summary"]').text()).toContain('待解 1 · 已解包待入库 2');

    // Only the scoped B card is needed for the one remaining batch.
    expect(wrapper.find('[data-test="unpack-all-staging-btn"]').exists()).toBe(false);
    await wrapper.get('[data-test="batch-card-unpack-btn-2026-12-11-bB"]').trigger('click');
    await flushPromises();
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledTimes(3);
    expect(apiMocks.executeUpstreamUnpackItem.mock.calls[2]![0].stagingTaskId).toBe(951);
    expect(wrapper.get('[data-test="unpack-queue-summary"]').text()).toContain('待解 0 · 已解包待入库 3');
    wrapper.unmount();
  });

  it('Phase 2: links local admission CTAs with ?from=unpack and dispatches pipeline events on unpack', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValueOnce({
      batches: [
        {
          id: '2026-12-11-ready',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          maxCreators: 50,
          creatorCount: 1,
          status: 'downloaded',
          notes: null,
          createdAt: '2026-12-11T10:00:00.000Z',
          updatedAt: '2026-12-11T10:00:00.000Z',
          completedAt: null,
          counts: {
            total: 1,
            pending: 0,
            claimed: 0,
            staged: 0,
            downloaded: 0,
            unpacking: 0,
            unpacked: 1,
            ingested: 0,
            failed: 0,
            cancelled: 0
          }
        }
      ]
    });

    const pipelineSpy = vi.fn();
    window.addEventListener('cosgallery:admission-pipeline-updated', pipelineSpy);
    try {
      const { wrapper } = await mountStagingView();
      expect(wrapper.find('[data-test="goto-local-admission-link"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="batch-card-local-link-2026-12-11-ready"]').attributes('href')).toBe('/creator-admission/local?from=unpack');

      await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
      await flushPromises();
      await wrapper.get('[data-test="unpack-staging-btn-902"]').trigger('click');
      await flushPromises();
      expect(pipelineSpy).toHaveBeenCalled();
      wrapper.unmount();
    } finally {
      window.removeEventListener('cosgallery:admission-pipeline-updated', pipelineSpy);
    }
  });

  it('keeps the leave guard when a sibling tab is active and stops after the current unpack', async () => {
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValueOnce(scanBatch(2));
    let complete!: (value: unknown) => void;
    apiMocks.executeUpstreamUnpackItem.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const { wrapper, router } = await mountStagingView(true);
    let finishLoading!: () => void;
    const delayed = new Promise<void>(resolve => { finishLoading = resolve; });
    router.addRoute({ path: '/lazy-home', name: 'lazy-home', component: async () => {
      await delayed;
      return defineComponent({ template: '<p>Home</p>' });
    } });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    try {
      await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
      await flushPromises();
      await wrapper.get('[data-test="unpack-all-staging-btn"]').trigger('click');
      await router.push('/creator-admission/local');
      await flushPromises();
      expect(confirm).not.toHaveBeenCalled();
      await router.push('/home');
      expect(router.currentRoute.value.name).toBe('local-admission-workspace');
      const leave = router.push('/lazy-home');
      await flushPromises();
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(router.currentRoute.value.name).toBe('local-admission-workspace');
      complete({ job: { id: 1, status: 'unpacked' } });
      await flushPromises();
      finishLoading();
      await leave;
      expect(router.currentRoute.value.name).toBe('lazy-home');
      expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledTimes(1);
    } finally {
      confirm.mockRestore();
      wrapper.unmount();
    }
  });

  it('allows a forced redirect after losing admin access and stops the queue before the page unwinds', async () => {
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValueOnce(scanBatch(2));
    let complete!: (value: unknown) => void;
    apiMocks.executeUpstreamUnpackItem.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const auth = useAuthStore(pinia);
    auth.$patch({ enabled: true, accessMode: 'public' });
    const { wrapper, router } = await mountStagingView(true);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    let finishLoading!: () => void;
    const delayed = new Promise<void>(resolve => { finishLoading = resolve; });
    router.beforeResolve(() => delayed);
    try {
      await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
      await flushPromises();
      await wrapper.get('[data-test="unpack-all-staging-btn"]').trigger('click');
      auth.handleUnauthorized();
      expect(auth.canAccessSettings).toBe(false);
      expect(auth.accessGranted).toBe(true);
      const leave = router.replace({ name: 'home' });
      await flushPromises();
      expect(confirm).not.toHaveBeenCalled();
      complete({ job: { id: 1, status: 'unpacked' } });
      await flushPromises();
      expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledTimes(1);
      finishLoading();
      await leave;
      expect(router.currentRoute.value.name).toBe('home');
    } finally {
      finishLoading();
      confirm.mockRestore();
      wrapper.unmount();
    }
  });

  it('keeps all confirmed rows beyond the 200-job history if the closing scan fails', async () => {
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValueOnce(scanBatch(201)).mockRejectedValueOnce(new Error('offline'));
    const jobs: unknown[] = [];
    apiMocks.fetchUpstreamUnpackJobs.mockImplementation(async () => ({ jobs: jobs.slice(0, 200) }));
    apiMocks.executeUpstreamUnpackItem.mockImplementation(async ({ stagingTaskId, archivePath }) => {
      const job = { id: stagingTaskId, stagingTaskId, sourceArchivePath: archivePath, status: 'unpacked', source: 'ecytt' };
      jobs.unshift(job);
      return { job };
    });
    const { wrapper } = await mountStagingView();
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="unpack-all-staging-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledTimes(201);
    expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[data-test="staging-refresh-warning"]').text()).toContain('扫描未更新');
    expect(wrapper.get('[data-test="unpack-queue-summary"]').text()).toContain('待解 0 · 已解包待入库 201');
    expect(wrapper.get('[data-test="scan-staging-status-1"]').text()).toContain('已处理');
    expect(wrapper.find('[data-test="unpack-all-staging-btn"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it.each([
    {
      button: 'staged', resolution: 'mark_staged', resolvedCount: 2, skippedConflictCount: 1,
      notice: '已人工核对并将2 条任务标为已暂存（保留原转存意图证据），随后可直接下载并安全解包。另跳过 1 条冲突项（对应条目已有其他活跃任务）。'
    },
    {
      button: 'requeue', resolution: 'confirm_not_saved_requeue', resolvedCount: 1, skippedConflictCount: 2,
      notice: '已确认未转存并将1 条任务重排为待转存。另跳过 2 条冲突项（对应条目已有其他活跃任务）。'
    },
    {
      button: 'requeue', resolution: 'confirm_not_saved_requeue', resolvedCount: 3, skippedConflictCount: 0,
      notice: '已确认未转存并将3 条任务重排为待转存。'
    },
    {
      button: 'staged', resolution: 'mark_staged', resolvedCount: 0, skippedConflictCount: 3,
      notice: '这 3 条任务未执行处置：对应条目已在其他活跃批次存在进行中任务（跳过 3 条冲突项）。'
    },
    {
      button: 'cancel', resolution: 'confirm_cancel', resolvedCount: 3, skippedConflictCount: 0,
      notice: '已确认未转存并将3 条任务移出本批（保留原意图审计记录），批次状态与追更红点已同步更新。'
    }
  ])('shows the bulk $button result after refresh ($resolvedCount resolved, $skippedConflictCount skipped)', async ({
    button, resolution, resolvedCount, skippedConflictCount, notice
  }) => {
    const taskIds = [31, 32, 33];
    const intentAt = '2026-12-27T09:10:00.000Z';
    const selection = { status: 'failed', attemptCount: 1, intentAt, updatedAt: intentAt };
    const batch = (ids: number[]) => ({
      id: 'bulk', status: 'staging', maxCreators: 50, creatorCount: 1, creators: [],
      counts: { total: ids.length, pending: 0, claimed: 0, staged: 0, downloaded: 0, unpacking: 0, unpacked: 0,
        ingested: 0, failed: ids.length, cancelled: 0, unresolvedIntent: ids.length },
      attentionTasks: ids.map(taskId => ({
        ...selection, taskId, hasUnresolvedSaveIntent: true, expectedRemoteFilename: String(taskId), title: `合成任务 ${taskId}`
      }))
    });
    // A new intent appears on refresh, so the number still visible is not the number skipped.
    apiMocks.fetchUpstreamStagingBatches
      .mockResolvedValueOnce({ batches: [batch(taskIds)] })
      .mockResolvedValue({ batches: [batch([...taskIds.slice(resolvedCount), 34])] });
    apiMocks.resolveUpstreamStagingIntentTasks.mockResolvedValueOnce({ resolution, resolvedCount, skippedConflictCount });
    const { wrapper } = await mountStagingView();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const broadcast = vi.fn();
    window.addEventListener('cosgallery:admission-pipeline-updated', broadcast);
    try {
      await wrapper.get(`[data-test="resolve-intent-batch-${button}-bulk"]`).trigger('click');
      await flushPromises();
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(apiMocks.resolveUpstreamStagingIntentTasks).toHaveBeenCalledTimes(1);
      expect(apiMocks.resolveUpstreamStagingIntentTasks).toHaveBeenCalledWith({
        taskIds, expectedTasks: { 31: selection, 32: selection, 33: selection }, resolution
      });
      expect(apiMocks.fetchUpstreamStagingBatches).toHaveBeenCalledTimes(2);
      expect(wrapper.find('[data-test="attention-task-intent-meta-34"]').exists()).toBe(true);
      expect(broadcast).toHaveBeenCalledTimes(1);
      expect(broadcast.mock.calls[0]![0].detail).toMatchObject({
        sourceTab: 'staging', dirtyTabs: expect.arrayContaining(['radar']), reason: 'staging-intent-resolved'
      });
      expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toBe(notice);
    } finally {
      window.removeEventListener('cosgallery:admission-pipeline-updated', broadcast);
      confirm.mockRestore();
      wrapper.unmount();
    }
  });

  it('W16-B: reloads a changed intention without replaying the old decision or announcing success', async () => {
    const batch = (attemptCount: number, intentAt: string) => ({
      id: 'w16', cancelVersion: `batch-${attemptCount}`, status: 'staging', maxCreators: 50, creatorCount: 1, creators: [],
      counts: { total: 1, pending: 0, claimed: 1, staged: 0, downloaded: 0, unpacking: 0, unpacked: 0, ingested: 0,
        failed: 0, cancelled: 0, unresolvedIntent: 1 },
      attentionTasks: [{ taskId: 21, status: 'claimed', attemptCount, intentAt, updatedAt: intentAt, hasUnresolvedSaveIntent: true,
        expectedRemoteFilename: '021', claimedBy: 'worker', title: '合成任务' }]
    });
    const timeA = '2026-12-26T09:10:00.000Z';
    const timeB = '2026-12-26T09:12:00.000Z';
    apiMocks.fetchUpstreamStagingBatches
      .mockResolvedValueOnce({ batches: [batch(1, timeA)] })
      .mockResolvedValue({ batches: [batch(2, timeB)] });
    apiMocks.resolveUpstreamStagingIntentTasks.mockRejectedValueOnce(
      new RequestError('转存意图已变化，请刷新页面后重新核对并确认。', 409, { code: 'STAGING_SELECTION_CHANGED' })
    );
    const { wrapper } = await mountStagingView();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const click = () => wrapper.get('[data-test="resolve-intent-staged-21"]').trigger('click');
      await click();
      await flushPromises();
      expect(apiMocks.resolveUpstreamStagingIntentTasks).toHaveBeenCalledTimes(1);
      expect(apiMocks.resolveUpstreamStagingIntentTasks).toHaveBeenCalledWith({
        taskIds: [21], expectedTasks: { 21: { status: 'claimed', attemptCount: 1, intentAt: timeA, updatedAt: timeA } },
        resolution: 'mark_staged'
      });
      expect(wrapper.get('[data-test="staging-drawer-error"]').text()).toContain('重新核对并确认');
      expect(wrapper.find('[data-test="staging-drawer-notice"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="attention-task-intent-meta-21"]').text()).toContain('领取次数 2');
      confirm.mockReturnValueOnce(false);
      await click();
      expect(apiMocks.resolveUpstreamStagingIntentTasks).toHaveBeenCalledTimes(1);
      await click();
      await flushPromises();
      expect(confirm).toHaveBeenCalledTimes(3);
      expect(apiMocks.resolveUpstreamStagingIntentTasks).toHaveBeenLastCalledWith({
        taskIds: [21], expectedTasks: { 21: { status: 'claimed', attemptCount: 2, intentAt: timeB, updatedAt: timeB } },
        resolution: 'mark_staged'
      });
    } finally {
      confirm.mockRestore();
      wrapper.unmount();
    }
  });

  it('W16-B: keeps both the conflict and a failed re-read visible without replaying cancellation', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValueOnce({ batches: [{
      id: 'delayed', status: 'open', creatorCount: 1, creators: [],
      counts: { total: 1, pending: 1, claimed: 0, staged: 0, downloaded: 0, unpacking: 0, unpacked: 0, ingested: 0,
        failed: 0, cancelled: 0 },
      attentionTasks: [{ taskId: 32, status: 'pending', attemptCount: 0, updatedAt: '2026-12-26T09:15:00.000Z' }]
    }] }).mockRejectedValueOnce(new Error('offline'));
    apiMocks.cancelUpstreamStagingTasks.mockRejectedValueOnce(new RequestError('请重新核对并确认。', 409));
    const { wrapper } = await mountStagingView();
    try {
      await wrapper.get('[data-test="cancel-task-32"]').trigger('click');
      await flushPromises();
      expect(apiMocks.cancelUpstreamStagingTasks).toHaveBeenCalledTimes(1);
      expect(apiMocks.fetchUpstreamStagingBatches).toHaveBeenCalledTimes(2);
      expect(wrapper.get('[data-test="staging-drawer-error"]').text()).toContain('重新核对并确认');
      expect(wrapper.get('[data-test="staging-refresh-warning"]').text()).toContain('请刷新状态');
      expect(wrapper.find('[data-test="staging-drawer-notice"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('W16-B: refreshes stale item and batch cancellations, then requires the transfer warning', async () => {
    const batch = {
      id: 'late', cancelVersion: 'pending', status: 'open', maxCreators: 50, creatorCount: 1, creators: [],
      counts: { total: 1, pending: 1, claimed: 0, staged: 0, downloaded: 0, unpacking: 0, unpacked: 0, ingested: 0,
        failed: 0, cancelled: 0 },
      attentionTasks: [{ taskId: 31, status: 'pending', attemptCount: 0, updatedAt: '2026-12-26T09:16:00.000Z' }]
    };
    const staged = { ...batch, cancelVersion: 'staged', status: 'staged', attentionTasks: [],
      counts: { ...batch.counts, pending: 0, staged: 1 } };
    apiMocks.fetchUpstreamStagingBatches
      .mockResolvedValueOnce({ batches: [batch] })
      .mockResolvedValueOnce({ batches: [{ ...batch, cancelVersion: 'retried' }] })
      .mockResolvedValue({ batches: [staged] });
    const conflict = new RequestError('任务已变化，请刷新页面后重新核对并确认。', 409);
    apiMocks.cancelUpstreamStagingTasks.mockRejectedValueOnce(conflict);
    apiMocks.cancelUpstreamStagingBatch.mockRejectedValueOnce(conflict);
    const { wrapper } = await mountStagingView();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      await wrapper.get('[data-test="cancel-task-31"]').trigger('click');
      await flushPromises();
      expect(apiMocks.cancelUpstreamStagingTasks).toHaveBeenCalledTimes(1);
      await wrapper.get('[data-test="cancel-batch-late"]').trigger('click');
      await flushPromises();
      expect(apiMocks.cancelUpstreamStagingBatch).toHaveBeenCalledWith('late', 'retried');
      expect(wrapper.find('[data-test="cancel-task-31"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="staging-drawer-error"]').text()).toContain('重新核对并确认');
      await wrapper.get('[data-test="cancel-batch-late"]').trigger('click');
      expect(confirm.mock.calls[0]?.[0]).toContain('包含 1 条');
      expect(apiMocks.cancelUpstreamStagingBatch).toHaveBeenCalledTimes(1);
    } finally {
      confirm.mockRestore();
      wrapper.unmount();
    }
  });

  it('warns before removing an already transferred failure, even with pending and claimed peers', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({ batches: [{
      id: 'mixed', cancelVersion: 'mixed-1', status: 'open', maxCreators: 50, creatorCount: 1, creators: [],
      counts: { total: 4, pending: 1, claimed: 1, staged: 0, downloaded: 0, unpacking: 0, unpacked: 0, ingested: 0,
        failed: 2, cancelled: 0, retryableFailed: 0, postTransferFailed: 1, publishReviewFailed: 1 },
      attentionTasks: [{ taskId: 1, status: 'failed', attemptCount: 1, updatedAt: '2026-12-26T09:17:00.000Z', failureStage: 'after_transfer' },
        { taskId: 2, status: 'failed', failureStage: 'publish_review' }]
    }] });
    const { wrapper } = await mountStagingView();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const cancel = wrapper.get('[data-test="cancel-batch-mixed"]');
      expect(cancel.text()).toContain('取消其余可取消项');
      await cancel.trigger('click');
      expect(confirm.mock.calls[0]?.[0]).toContain('包含 1 条');
      await wrapper.get('[data-test="cancel-task-1"]').trigger('click');
      expect(confirm.mock.calls[1]?.[0]).toContain('此项已转存');
      expect(wrapper.find('[data-test="cancel-task-2"]').exists()).toBe(false);
      expect(apiMocks.cancelUpstreamStagingBatch).not.toHaveBeenCalled();
      expect(apiMocks.cancelUpstreamStagingTasks).not.toHaveBeenCalled();
      confirm.mockReturnValueOnce(true);
      await wrapper.get('[data-test="cancel-task-1"]').trigger('click');
      await flushPromises();
      expect(apiMocks.cancelUpstreamStagingTasks).toHaveBeenCalledWith({
        taskIds: [1],
        expectedTasks: { 1: {
          status: 'failed', attemptCount: 1, intentAt: null, updatedAt: '2026-12-26T09:17:00.000Z', failureStage: 'after_transfer'
        } }
      });
    } finally {
      confirm.mockRestore();
      wrapper.unmount();
    }
  });

  it('publishes a pipeline update after an unpack rejection that persisted a review state', async () => {
    const { wrapper } = await mountStagingView();
    const broadcast = vi.fn();
    window.addEventListener('cosgallery:admission-pipeline-updated', broadcast);
    try {
      await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
      await flushPromises();
      apiMocks.executeUpstreamUnpackItem.mockRejectedValueOnce(new Error('409 UNPACK_PUBLISH_NEEDS_REVIEW'));
      await wrapper.get('[data-test="unpack-staging-btn-902"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-test="staging-drawer-error"]').text()).toContain('UNPACK_PUBLISH_NEEDS_REVIEW');
      expect(broadcast).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('cosgallery:admission-pipeline-updated', broadcast);
      wrapper.unmount();
    }
  });

  it('refreshes plugin receipts on return without rescanning or accepting an older in-flight result', async () => {
    const { wrapper } = await mountStagingView();
    const copy = '[data-test="copy-batch-2026-12-10-b01"]';
    expect(wrapper.find(copy).exists()).toBe(true);
    let complete!: (v: unknown) => void;
    apiMocks.fetchUpstreamStagingBatches.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
    expect(apiMocks.fetchUpstreamStagingBatches).toHaveBeenCalledTimes(2);
    await wrapper.get('[data-test="staging-refresh-btn"]').trigger('click');
    await flushPromises();
    complete({ batches: [] });
    await flushPromises();
    expect(wrapper.find(copy).exists()).toBe(true);
    apiMocks.fetchUpstreamStagingBatches.mockRejectedValueOnce(new Error('offline'));
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(wrapper.get('[data-test="staging-refresh-warning"]').text()).toContain('回执未更新');
    expect(wrapper.find(copy).exists()).toBe(true);
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValueOnce({ batches: [] });
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(wrapper.find('[data-test="staging-refresh-warning"]').exists()).toBe(false);
    expect(wrapper.find(copy).exists()).toBe(false);
    expect(apiMocks.fetchUpstreamUnpackSettings).toHaveBeenCalledTimes(2);
    expect(apiMocks.scanUpstreamUnpackInbox).not.toHaveBeenCalled();
    expect(apiMocks.executeUpstreamUnpackItem).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('does not claim success when an unpack receipt failed or the post-action refresh could not be verified', async () => {
    const { wrapper } = await mountStagingView();
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();
    apiMocks.executeUpstreamUnpackItem.mockResolvedValueOnce({ job: { id: 502, status: 'failed', errorCode: 'PASSWORD_INVALID' } });
    apiMocks.fetchUpstreamStagingBatches.mockRejectedValueOnce(new Error('connection interrupted'));
    await wrapper.get('[data-test="unpack-staging-btn-902"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="staging-drawer-error"]').text()).toContain('PASSWORD_INVALID');
    expect(wrapper.get('[data-test="staging-refresh-warning"]').text()).toContain('请刷新状态');
    expect(wrapper.text()).not.toContain('已安全移入等待区');
    await wrapper.get('[data-test="staging-refresh-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="staging-refresh-warning"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('Phase 3 (b2 #1): auto-scans inbox silently on mount when active batch has staged/downloaded packages and degrades gracefully on silent scan error', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [
        {
          id: '2026-12-11-auto-scan',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          localUnpackInboxRoot: 'R:\\cos原始压缩包',
          maxCreators: 50,
          creatorCount: 1,
          creators: [],
          status: 'staged',
          counts: { total: 2, pending: 0, claimed: 0, staged: 2, downloaded: 0, unpacking: 0, unpacked: 0, ingested: 0, failed: 0, cancelled: 0 },
          attentionTasks: [],
          createdAt: '2026-12-11T10:00:00.000Z',
          updatedAt: '2026-12-11T10:00:00.000Z'
        }
      ]
    });

    const { wrapper } = await mountStagingView();
    // Auto silent scan fired automatically without clicking the manual scan button
    expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-test="staging-drawer-error"]').exists()).toBe(false);
    wrapper.unmount();

    // Silent scan failure MUST NOT block the page or surface a blocking error alert
    apiMocks.scanUpstreamUnpackInbox.mockRejectedValueOnce(new Error('Disk temporarily busy'));
    const { wrapper: wrapperErr } = await mountStagingView();
    expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(2);
    expect(wrapperErr.find('[data-test="staging-batch-row-2026-12-11-auto-scan"]').exists()).toBe(true);
    expect(wrapperErr.find('[data-test="staging-drawer-error"]').exists()).toBe(false);
    wrapperErr.unmount();
  });

  it('Phase 3 (b2 #3 & #4): shows per-task failure details with single-task removal and keeps next-step guidance unblocked on partial failures', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [
        {
          id: '2026-12-11-b2',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          localUnpackInboxRoot: 'R:\\cos原始压缩包',
          maxCreators: 50,
          creatorCount: 1,
          creators: [],
          status: 'staging',
          counts: { total: 6, pending: 0, claimed: 0, staged: 5, downloaded: 0, unpacking: 0, unpacked: 0, ingested: 0, failed: 1, cancelled: 0 },
          attentionTasks: [
            {
              taskId: 991,
              entryId: 5124,
              creatorId: 11,
              creatorName: 'SynthAlpha',
              source: 'ecytt',
              sourceOrder: 124,
              expectedRemoteFilename: '124',
              title: '已删除后续补',
              status: 'failed',
              attemptCount: 2,
              lastError: 'REMOTE_FILE_NOT_FOUND: 124',
              updatedAt: '2026-12-11T10:15:00.000Z'
            }
          ],
          createdAt: '2026-12-11T10:00:00.000Z',
          updatedAt: '2026-12-11T10:15:00.000Z'
        }
      ]
    });

    apiMocks.scanUpstreamUnpackInbox.mockResolvedValue({
      unpackInboxRoot: 'R:\\cos原始压缩包',
      exists: true,
      stagingItems: [
        {
          kind: 'staging',
          stagingTaskId: 992,
          batchId: '2026-12-11-b2',
          subscriptionId: 101,
          entryId: 5125,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 125,
          entryTitle: 'Synth Set 125',
          archivePath: 'R:\\cos原始压缩包\\2026-12-11-b2\\ecytt__SynthAlpha\\125',
          relativePath: '2026-12-11-b2/ecytt__SynthAlpha/125',
          archiveName: '125',
          size: 2048,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          creatorDirName: 'ecytt__SynthAlpha',
          stagingStatus: 'staged',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null
        }
      ],
      manualItems: [],
      ignoredItems: []
    });

    const pipelineSpy = vi.fn();
    window.addEventListener('cosgallery:admission-pipeline-updated', pipelineSpy);
    try {
      const { wrapper } = await mountStagingView();

      // 1. Attention task displays creator, order NO.124, and exact lastError
      const attentionBox = wrapper.get('[data-test="batch-attention-tasks-2026-12-11-b2"]');
      expect(attentionBox.text()).toContain('SynthAlpha');
      expect(attentionBox.text()).toContain('NO.124');
      expect(wrapper.get('[data-test="attention-task-error-991"]').text()).toContain('REMOTE_FILE_NOT_FOUND: 124');

      // 2. Partial failure (pending=0, claimed=0, staged=5, failed=1) MUST NOT block next-step CTA or tell user to open Chrome extension!
      const nextStepText = wrapper.get('[data-test="batch-next-step-2026-12-11-b2"]').text();
      expect(nextStepText).not.toContain('请打开 Chrome');
      expect(wrapper.find('[data-test="batch-card-unpack-btn-2026-12-11-b2"]').exists()).toBe(true);

      // 3. Clicking '移出此项' calls cancelUpstreamStagingTasks and emits pipeline event
      await wrapper.get('[data-test="cancel-task-991"]').trigger('click');
      await flushPromises();
      expect(apiMocks.cancelUpstreamStagingTasks).toHaveBeenCalledWith({
        taskIds: [991], expectedTasks: { 991: { status: 'failed', attemptCount: 2, intentAt: null, updatedAt: '2026-12-11T10:15:00.000Z' } }
      });
      expect(pipelineSpy).toHaveBeenCalled();

      wrapper.unmount();
    } finally {
      window.removeEventListener('cosgallery:admission-pipeline-updated', pipelineSpy);
    }
  });

  it('Round 3 P1-1 & P3-1: disables single-task cancel on claimed rows with tooltip, shows true attention totals, and renders 50-item truncation notice', async () => {
    const attentionTasks = [
      {
        taskId: 8001,
        entryId: 1001,
        creatorId: 11,
        creatorName: 'SynthAlpha',
        source: 'ecytt',
        sourceOrder: 1,
        expectedRemoteFilename: '001',
        title: 'Failed Set 1',
        status: 'failed' as const,
        attemptCount: 2,
        lastError: 'REMOTE_FILE_NOT_FOUND: 001',
        updatedAt: '2026-12-12T08:00:00.000Z'
      },
      {
        taskId: 8002,
        entryId: 1002,
        creatorId: 11,
        creatorName: 'SynthAlpha',
        source: 'ecytt',
        sourceOrder: 2,
        expectedRemoteFilename: '002',
        title: 'Claimed Set 2',
        status: 'claimed' as const,
        attemptCount: 1,
        lastError: null,
        updatedAt: '2026-12-12T08:00:00.000Z'
      },
      ...Array.from({ length: 48 }, (_, idx) => ({
        taskId: 8003 + idx,
        entryId: 1003 + idx,
        creatorId: 11,
        creatorName: 'SynthAlpha',
        source: 'ecytt',
        sourceOrder: 3 + idx,
        expectedRemoteFilename: String(3 + idx).padStart(3, '0'),
        title: `Pending Set ${3 + idx}`,
        status: 'pending' as const,
        attemptCount: 0,
        lastError: null,
        updatedAt: '2026-12-12T08:00:00.000Z'
      }))
    ];

    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [
        {
          id: '2026-12-12-trunc',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          localUnpackInboxRoot: 'R:\\cos原始压缩包',
          maxCreators: 50,
          creatorCount: 1,
          creators: [],
          status: 'staging',
          counts: {
            total: 65,
            pending: 52,
            claimed: 5,
            staged: 5,
            downloaded: 0,
            unpacking: 0,
            unpacked: 0,
            ingested: 0,
            failed: 3,
            cancelled: 0
          },
          attentionTasks,
          createdAt: '2026-12-12T08:00:00.000Z',
          updatedAt: '2026-12-12T08:00:00.000Z'
        }
      ]
    });

    const { wrapper } = await mountStagingView();

    // P3-1: Header displays TRUE totals from batch.counts (3 failed + 57 pending/claimed = 60), NOT 50
    expect(wrapper.get('[data-test="batch-attention-summary-2026-12-12-trunc"]').text()).toContain(
      '失败 3 · 待转存/领取中 57'
    );
    expect(wrapper.get('[data-test="batch-attention-truncated-2026-12-12-trunc"]').text()).toContain(
      '已展示前 50 / 共 60 条（优先展示失败项）'
    );

    // P1-1: claimed row button MUST be disabled with hover explanation and must NOT emit cancelUpstreamStagingTasks
    const claimedCancelBtn = wrapper.get('[data-test="cancel-task-8002"]');
    expect((claimedCancelBtn.element as HTMLButtonElement).disabled).toBe(true);
    expect(claimedCancelBtn.attributes('title')).toContain('插件正在转存');
    await claimedCancelBtn.trigger('click');
    await flushPromises();
    expect(apiMocks.cancelUpstreamStagingTasks).not.toHaveBeenCalled();

    // failed & pending rows remain cancellable
    const failedCancelBtn = wrapper.get('[data-test="cancel-task-8001"]');
    expect((failedCancelBtn.element as HTMLButtonElement).disabled).toBe(false);
    await failedCancelBtn.trigger('click');
    await flushPromises();
    expect(apiMocks.cancelUpstreamStagingTasks).toHaveBeenCalledWith({
      taskIds: [8001], expectedTasks: { 8001: { status: 'failed', attemptCount: 2, intentAt: null, updatedAt: attentionTasks[0]!.updatedAt } }
    });

    const pendingCancelBtn = wrapper.get('[data-test="cancel-task-8003"]');
    expect((pendingCancelBtn.element as HTMLButtonElement).disabled).toBe(false);
    await pendingCancelBtn.trigger('click');
    await flushPromises();
    expect(apiMocks.cancelUpstreamStagingTasks).toHaveBeenLastCalledWith({
      taskIds: [8003], expectedTasks: { 8003: { status: 'pending', attemptCount: 0, intentAt: null, updatedAt: attentionTasks[2]!.updatedAt } }
    });

    wrapper.unmount();
  });

  it('Round 3 P2-6: shares monotonic scanRequestSeq between quiet auto-scan and manual scan so stale quiet response never rolls back newer manual scan', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [
        {
          id: '2026-12-12-scan-race',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          localUnpackInboxRoot: 'R:\\cos原始压缩包',
          maxCreators: 50,
          creatorCount: 1,
          creators: [],
          status: 'staged',
          counts: { total: 1, pending: 0, claimed: 0, staged: 1, downloaded: 0, unpacking: 0, unpacked: 0, ingested: 0, failed: 0, cancelled: 0 },
          attentionTasks: [],
          createdAt: '2026-12-12T08:00:00.000Z',
          updatedAt: '2026-12-12T08:00:00.000Z'
        }
      ]
    });

    let resolveSlowQuietScan!: (val: unknown) => void;
    apiMocks.scanUpstreamUnpackInbox
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlowQuietScan = resolve;
          })
      )
      .mockResolvedValueOnce({
        unpackInboxRoot: 'R:\\cos原始压缩包',
        exists: true,
        stagingItems: [
          {
            kind: 'staging',
            stagingTaskId: 999,
            batchId: '2026-12-12-scan-race',
            subscriptionId: 101,
            entryId: 5999,
            creatorId: 11,
            creatorName: 'SynthAlpha',
            source: 'ecytt',
            sourceOrder: 999,
            entryTitle: 'Fresh Manual Result 999',
            archivePath: 'R:\\cos原始压缩包\\2026-12-12-scan-race\\ecytt__SynthAlpha\\999',
            relativePath: '2026-12-12-scan-race/ecytt__SynthAlpha/999',
            archiveName: '999',
            size: 4096,
            mtimeMs: 1700000000000,
            magicFormat: '7z',
            creatorDirName: 'ecytt__SynthAlpha',
            stagingStatus: 'staged',
            alreadyProcessed: false,
            existingJobId: null,
            existingJobStatus: null
          }
        ],
        manualItems: [],
        ignoredItems: []
      });

    // Mount starts refreshAll() -> fires slow quiet auto-scan (seq=1)
    const { wrapper } = await mountStagingView();
    expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(1);

    // User triggers manual scan (seq=2), which returns FIRST with fresh task 999!
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-test="scan-staging-row-999"]').exists()).toBe(true);

    // Now resolve the slower quiet scan (seq=1) with stale task 901 -> MUST be ignored (no rollback)!
    resolveSlowQuietScan({
      unpackInboxRoot: 'R:\\cos原始压缩包',
      exists: true,
      stagingItems: [
        {
          kind: 'staging',
          stagingTaskId: 901,
          batchId: '2026-12-12-scan-race',
          subscriptionId: 101,
          entryId: 5901,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 901,
          entryTitle: 'Stale Quiet Result 901',
          archivePath: 'R:\\cos原始压缩包\\2026-12-12-scan-race\\ecytt__SynthAlpha\\901',
          relativePath: '2026-12-12-scan-race/ecytt__SynthAlpha/901',
          archiveName: '901',
          size: 1024,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          creatorDirName: 'ecytt__SynthAlpha',
          stagingStatus: 'staged',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null
        }
      ],
      manualItems: [],
      ignoredItems: []
    });
    await flushPromises();

    expect(wrapper.find('[data-test="scan-staging-row-999"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="scan-staging-row-901"]').exists()).toBe(false);

    wrapper.unmount();
  });

  it('§4.4: renders accurate processed & skipped feedback for retry, stuck-claim release, and partial batch cancel, and prevents duplicate in-flight clicks', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [
        {
          id: '2026-12-12-mixed',
          cancelVersion: 'mixed-2',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          localUnpackInboxRoot: 'R:\\cos原始压缩包',
          maxCreators: 50,
          creatorCount: 1,
          creators: [],
          status: 'staging',
          counts: {
            total: 6,
            pending: 1,
            claimed: 3,
            staged: 0,
            downloaded: 0,
            unpacking: 0,
            unpacked: 0,
            ingested: 0,
            failed: 2,
            cancelled: 0,
            retryableFailed: 1,
            unresolvedIntent: 2,
            activeClaimed: 1,
            expiredClaimed: 1
          },
          attentionTasks: [
            {
              taskId: 9101,
              entryId: 7101,
              creatorId: 11,
              creatorName: 'SynthAlpha',
              source: 'ecytt',
              sourceOrder: 1,
              expectedRemoteFilename: '001',
              title: 'Clean Failed Set',
              status: 'failed',
              attemptCount: 1,
              hasUnresolvedSaveIntent: false,
              lastError: 'SHARE_LINK_EXPIRED',
              updatedAt: '2026-12-12T10:00:00.000Z'
            },
            {
              taskId: 9102,
              entryId: 7102,
              creatorId: 11,
              creatorName: 'SynthAlpha',
              source: 'ecytt',
              sourceOrder: 2,
              expectedRemoteFilename: '002',
              title: 'Unresolved Intent Claimed Set',
              status: 'claimed',
              attemptCount: 1,
              claimedBy: 'worker-1',
              intentAt: '2026-12-12T09:58:00.000Z',
              hasUnresolvedSaveIntent: true,
              claimExpired: false,
              lastError: null,
              updatedAt: '2026-12-12T10:00:00.000Z'
            }
          ],
          createdAt: '2026-12-12T09:30:00.000Z',
          updatedAt: '2026-12-12T10:00:00.000Z'
        }
      ]
    });

    // 1. In-flight duplicate-click protection on retry + accurate partial-skipped feedback
    let resolveRetry!: (v: unknown) => void;
    apiMocks.retryUpstreamStagingTasks.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRetry = resolve;
        })
    );

    const { wrapper } = await mountStagingView();

    const retryBtn = wrapper.get('[data-test="retry-batch-2026-12-12-mixed"]');
    expect(retryBtn.text()).toContain('重试失败项 (1)');
    expect(wrapper.get('[data-test="batch-inflight-protection-2026-12-12-mixed"]').text()).toContain(
      '保留其租约与外部转存证据'
    );

    const firstClick = retryBtn.trigger('click');
    const duplicateClick = retryBtn.trigger('click');
    await flushPromises();
    expect(apiMocks.retryUpstreamStagingTasks).toHaveBeenCalledTimes(1);
    expect(apiMocks.retryUpstreamStagingTasks).toHaveBeenCalledWith({ batchId: '2026-12-12-mixed' });

    resolveRetry({
      retriedCount: 1,
      retriedFailedCount: 1,
      releasedStuckClaimCount: 0,
      skippedClaimedCount: 1,
      skippedUnresolvedIntentCount: 2,
      skippedConflictCount: 0,
      batchIds: ['2026-12-12-mixed']
    });
    await firstClick;
    await duplicateClick;
    await flushPromises();

    const retryNotice = wrapper.get('[data-test="staging-drawer-notice"]').text();
    expect(retryNotice).toContain('已重置 1 条可重试失败任务为待转存');
    expect(retryNotice).toContain('保留 1 条插件领取中任务');
    expect(retryNotice).toContain('保留 2 条含未决云端转存意图任务（未清除租约与外部转存证据）');

    // 2. Explicit release-stuck action sends releaseStuckClaims=true and reports both released & preserved items
    apiMocks.retryUpstreamStagingTasks.mockResolvedValueOnce({
      retriedCount: 1,
      retriedFailedCount: 0,
      releasedStuckClaimCount: 1,
      skippedClaimedCount: 1,
      skippedUnresolvedIntentCount: 2,
      skippedConflictCount: 0,
      batchIds: ['2026-12-12-mixed']
    });
    await wrapper.get('[data-test="release-stuck-batch-2026-12-12-mixed"]').trigger('click');
    await flushPromises();
    expect(apiMocks.retryUpstreamStagingTasks).toHaveBeenLastCalledWith({
      batchId: '2026-12-12-mixed',
      releaseStuckClaims: true
    });
    const releaseNotice = wrapper.get('[data-test="staging-drawer-notice"]').text();
    expect(releaseNotice).toContain('已释放 1 条已过期卡住任务为待转存');
    expect(releaseNotice).toContain('保留 1 条租约未过期的插件领取中任务');
    expect(releaseNotice).toContain('保留 2 条含未决云端转存意图任务');

    // 3. Partial batch cancel prevents duplicate clicks and never pretends external actions were undone or whole batch cancelled
    let resolveCancel!: (v: unknown) => void;
    apiMocks.cancelUpstreamStagingBatch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCancel = resolve;
        })
    );
    const cancelBtn = wrapper.get('[data-test="cancel-batch-2026-12-12-mixed"]');
    expect(cancelBtn.text()).toContain('取消未转存项');

    const cancelClick1 = cancelBtn.trigger('click');
    const cancelClick2 = cancelBtn.trigger('click');
    await flushPromises();
    expect(apiMocks.cancelUpstreamStagingBatch).toHaveBeenCalledTimes(1);
    expect(apiMocks.cancelUpstreamStagingBatch).toHaveBeenCalledWith('2026-12-12-mixed', 'mixed-2');

    resolveCancel({
      batch: { status: 'staging' },
      cancelledTaskCount: 2,
      cancelledCount: 2,
      skippedInFlightCount: 3,
      skippedClaimedCount: 1,
      skippedUnresolvedIntentCount: 2,
      skippedUnpackedCount: 0,
      skippedIngestedCount: 0
    });
    await cancelClick1;
    await cancelClick2;
    await flushPromises();

    const cancelNotice = wrapper.get('[data-test="staging-drawer-notice"]').text();
    expect(cancelNotice).toContain('已取消批次 2026-12-12-mixed 中的 2 条可取消任务');
    expect(cancelNotice).toContain('批次未整体标记为已取消');
    expect(cancelNotice).toContain('保留 1 条插件领取中任务');
    expect(cancelNotice).toContain('保留 2 条含未决云端转存意图任务（未清除租约与证据，未撤回外部云端操作）');

    // 4. Audited unresolved-intent resolution requires explicit confirmation, aborts when declined, and executes all 3 actions cleanly
    const expectedTasks = { 9102: {
      status: 'claimed', attemptCount: 1, intentAt: '2026-12-12T09:58:00.000Z', updatedAt: '2026-12-12T10:00:00.000Z'
    } };
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    try {
      await wrapper.get('[data-test="resolve-intent-staged-9102"]').trigger('click');
      await flushPromises();
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(apiMocks.resolveUpstreamStagingIntentTasks).not.toHaveBeenCalled();

      confirmSpy.mockReturnValue(true);
      await wrapper.get('[data-test="resolve-intent-staged-9102"]').trigger('click');
      await flushPromises();
      expect(apiMocks.resolveUpstreamStagingIntentTasks).toHaveBeenLastCalledWith({
        taskIds: [9102],
        expectedTasks,
        resolution: 'mark_staged'
      });
      expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toContain('标为已暂存');

      apiMocks.resolveUpstreamStagingIntentTasks.mockResolvedValueOnce({
        resolution: 'confirm_not_saved_requeue',
        resolvedCount: 1,
        resolvedTaskIds: [9102],
        skippedConflictCount: 0,
        batchIds: ['2026-12-12-mixed']
      });
      await wrapper.get('[data-test="resolve-intent-requeue-9102"]').trigger('click');
      await flushPromises();
      expect(apiMocks.resolveUpstreamStagingIntentTasks).toHaveBeenLastCalledWith({
        taskIds: [9102],
        expectedTasks,
        resolution: 'confirm_not_saved_requeue'
      });
      expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toContain('重排为待转存');

      apiMocks.resolveUpstreamStagingIntentTasks.mockResolvedValueOnce({
        resolution: 'confirm_cancel',
        resolvedCount: 1,
        resolvedTaskIds: [9102],
        skippedConflictCount: 0,
        batchIds: ['2026-12-12-mixed']
      });
      await wrapper.get('[data-test="resolve-intent-cancel-9102"]').trigger('click');
      await flushPromises();
      expect(apiMocks.resolveUpstreamStagingIntentTasks).toHaveBeenLastCalledWith({
        taskIds: [9102],
        expectedTasks,
        resolution: 'confirm_cancel'
      });
      expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toContain('保留原意图审计记录');
    } finally {
      confirmSpy.mockRestore();
    }

    wrapper.unmount();
  });

  it('§4.4 P1-5 & P2: prompts explicit non-deletion warning before cancelling a batch with staged/downloaded items and blocks duplicate scan clicks while working', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [
        {
          id: '2026-12-12-staged-warn',
          cancelVersion: 'staged-1',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          localUnpackInboxRoot: 'R:\\cos原始压缩包',
          maxCreators: 50,
          creatorCount: 1,
          creators: [],
          status: 'staged',
          counts: {
            total: 2,
            pending: 0,
            claimed: 0,
            staged: 2,
            downloaded: 0,
            unpacking: 0,
            unpacked: 0,
            ingested: 0,
            failed: 0,
            cancelled: 0
          },
          attentionTasks: [],
          createdAt: '2026-12-12T09:30:00.000Z',
          updatedAt: '2026-12-12T10:00:00.000Z'
        }
      ]
    });

    // Clear auto-scan count after mount
    const { wrapper } = await mountStagingView();
    apiMocks.scanUpstreamUnpackInbox.mockClear();

    // 1. Cancel batch with staged items shows '取消其余可取消项' and prompts confirm warning
    const cancelBtn = wrapper.get('[data-test="cancel-batch-2026-12-12-staged-warn"]');
    expect(cancelBtn.text()).toContain('取消其余可取消项');
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    try {
      await cancelBtn.trigger('click');
      await flushPromises();
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(confirmSpy.mock.calls[0]?.[0]).toContain('不会删除百度网盘已转存文件或本地已下载压缩包');
      expect(apiMocks.cancelUpstreamStagingBatch).not.toHaveBeenCalled();

      confirmSpy.mockReturnValueOnce(true);
      await cancelBtn.trigger('click');
      await flushPromises();
      expect(apiMocks.cancelUpstreamStagingBatch).toHaveBeenCalledWith('2026-12-12-staged-warn', 'staged-1');
    } finally {
      confirmSpy.mockRestore();
    }

    // 2. Duplicate manual scan clicks while scan is in-flight only issue 1 scan request
    apiMocks.scanUpstreamUnpackInbox.mockClear();
    let resolveScan!: (v: unknown) => void;
    apiMocks.scanUpstreamUnpackInbox.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveScan = resolve;
        })
    );
    const scanBtn = wrapper.get('[data-test="unpack-scan-btn"]');
    const scan1 = scanBtn.trigger('click');
    const scan2 = scanBtn.trigger('click');
    await flushPromises();
    expect(apiMocks.scanUpstreamUnpackInbox).toHaveBeenCalledTimes(1);
    resolveScan({ unpackInboxRoot: 'R:\\cos原始压缩包', exists: true, stagingItems: [], manualItems: [], ignoredItems: [] });
    await scan1;
    await scan2;
    await flushPromises();

    wrapper.unmount();
  });

  it('§4.3: surfaces ambiguous same-order scan items with warning badge, disables manual auto-selection, and excludes them from unpack-all', async () => {
    apiMocks.fetchCreatorReconciliation.mockResolvedValue({
      source: 'ecytt',
      subscriptionId: 101,
      creatorId: 11,
      creatorName: 'SynthAlpha',
      buckets: {
        netMissing: [
          {
            entryId: 9263,
            entryKey: 'ord:263#c:11111111',
            sourceOrder: 263,
            sourceOrderLabel: 'NO.263',
            rawTitle: 'NO.263 黑丝旗袍 [45P 310MB]',
            cleanTitle: '黑丝旗袍',
            mediaSummary: '45P 310MB',
            stagingStatus: null
          }
        ],
        likelyOwnedUnaccepted: [],
        confirmedSatisfied: [],
        ignored: []
      }
    });
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValue({
      unpackInboxRoot: 'R:\\cos原始压缩包',
      exists: true,
      stagingItems: [
        {
          kind: 'staging',
          stagingTaskId: 904,
          batchId: '2026-12-10-b01',
          subscriptionId: 101,
          entryId: 264,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          creatorDirName: 'SynthAlpha',
          source: 'ecytt',
          sourceOrder: 264,
          entryTitle: 'Synthetic Set 264',
          archivePath: 'R:\\cos原始压缩包\\2026-12-10-b01\\ecytt__SynthAlpha\\264',
          relativePath: '2026-12-10-b01/ecytt__SynthAlpha/264',
          archiveName: '264',
          size: 2048000,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          stagingStatus: 'staged',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null
        }
      ],
      manualItems: [
        {
          kind: 'manual',
          archivePath: 'R:\\cos原始压缩包\\2026-12-10-b01\\ecytt__SynthAlpha\\263',
          relativePath: '2026-12-10-b01/ecytt__SynthAlpha/263',
          archiveName: '263',
          size: 1024000,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          inferredSource: 'ecytt',
          inferredCreatorDirName: 'SynthAlpha',
          inferredCreatorId: 11,
          inferredCreatorName: 'SynthAlpha',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null,
          ambiguousTarget: true,
          ambiguousBatchId: '2026-12-10-b01',
          ambiguousTaskIds: [901, 902],
          ambiguousEntryIds: [9263, 9264],
          ambiguousTasks: [
            { taskId: 901, entryId: 9263, sourceOrder: 263, entryTitle: '黑丝旗袍', stagingStatus: 'staged' },
            { taskId: 902, entryId: 9264, sourceOrder: 263, entryTitle: '白丝女仆', stagingStatus: 'staged' }
          ],
          ambiguousReason: '批次 2026-12-10-b01 中存在 2 条非取消暂存任务（#901、#902）共用目标文件名「263」，已禁止自动按批次匹配与核销。'
        }
      ],
      ignoredItems: []
    });

    const { wrapper } = await mountStagingView();
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();

    // Top notice surfaces the ambiguous conflict count
    expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toContain('含 1 个同号/同名冲突包');

    // Ambiguous badge & warning detail render cleanly with colliding task IDs & titles
    expect(wrapper.get('[data-test="scan-manual-ambiguous-badge"]').text()).toContain('同号/同名冲突');
    const warning = wrapper.get('[data-test="scan-manual-ambiguous-warning"]').text();
    expect(warning).toContain('#901');
    expect(warning).toContain('#902');
    expect(warning).toContain('黑丝旗袍');
    expect(warning).toContain('白丝女仆');

    // Even when reconciliation returns only 1 unscheduled entry for NO.263, manual entry select MUST stay at 0 (no auto-match!)
    const entrySelect = wrapper.get('[data-test="manual-entry-select"]').element as HTMLSelectElement;
    expect(entrySelect.value).toBe('0');
    expect(wrapper.find('[data-test="manual-entry-auto-match-hint"]').exists()).toBe(false);

    // Unpack-all processes ONLY the unambiguous staging item (264), NEVER the ambiguous 263 archive
    await wrapper.get('[data-test="unpack-all-staging-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledTimes(1);
    expect(apiMocks.executeUpstreamUnpackItem).toHaveBeenCalledWith({
      mode: 'staging',
      stagingTaskId: 904,
      archivePath: 'R:\\cos原始压缩包\\2026-12-10-b01\\ecytt__SynthAlpha\\264'
    });

    wrapper.unmount();
  });

  it('[PR50-P2-3] refuses manual drop auto-selection when orderCollision is true or another entry shares the same sourceOrder', async () => {
    apiMocks.fetchUpstreamOverview.mockResolvedValue({
      items: [
        {
          subscriptionId: 101,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          localWorkCount: 5,
          trackingGroup: 'owned',
          counts: { totalActiveEntries: 2, netMissing: 2 }
        }
      ]
    });

    // Case A: 2 entries share sourceOrder=263 (1 already staged, 1 unscheduled) -> MUST NOT collapse and auto-select!
    apiMocks.fetchCreatorReconciliation.mockResolvedValueOnce({
      source: 'ecytt',
      subscriptionId: 101,
      creatorId: 11,
      creatorName: 'SynthAlpha',
      buckets: {
        netMissing: [
          {
            entryId: 9263,
            sourceOrder: 263,
            sourceOrderLabel: 'NO.263',
            cleanTitle: '黑丝旗袍',
            mediaSummary: '30P',
            orderCollision: false,
            stagingStatus: 'staged'
          },
          {
            entryId: 9264,
            sourceOrder: 263,
            sourceOrderLabel: 'NO.263',
            cleanTitle: '白丝女仆',
            mediaSummary: '40P',
            orderCollision: false,
            stagingStatus: null
          }
        ],
        likelyOwnedUnaccepted: [],
        confirmedSatisfied: [],
        ignored: []
      }
    });

    apiMocks.scanUpstreamUnpackInbox.mockResolvedValueOnce({
      unpackInboxRoot: 'R:\\cos原始压缩包',
      stagingItems: [],
      manualItems: [
        {
          kind: 'manual',
          archivePath: 'R:\\cos原始压缩包\\manual\\263.7z',
          relativePath: 'manual/263.7z',
          archiveName: '263.7z',
          size: 1024000,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          inferredSource: 'ecytt',
          inferredCreatorDirName: 'SynthAlpha',
          inferredCreatorId: 11,
          inferredCreatorName: 'SynthAlpha',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null
        }
      ],
      ignoredItems: []
    });

    const { wrapper } = await mountStagingView();
    await wrapper.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();
    expect((wrapper.get('[data-test="manual-entry-select"]').element as HTMLSelectElement).value).toBe('0');
    wrapper.unmount();

    // Case B: single unscheduled netMissing entry with orderCollision: true -> MUST NOT auto-select!
    apiMocks.fetchCreatorReconciliation.mockResolvedValueOnce({
      source: 'ecytt',
      subscriptionId: 101,
      creatorId: 11,
      creatorName: 'SynthAlpha',
      buckets: {
        netMissing: [
          {
            entryId: 9265,
            sourceOrder: 265,
            sourceOrderLabel: 'NO.265',
            cleanTitle: '撞号套图',
            mediaSummary: '35P',
            orderCollision: true,
            stagingStatus: null
          }
        ],
        likelyOwnedUnaccepted: [],
        confirmedSatisfied: [],
        ignored: []
      }
    });
    apiMocks.scanUpstreamUnpackInbox.mockResolvedValueOnce({
      unpackInboxRoot: 'R:\\cos原始压缩包',
      stagingItems: [],
      manualItems: [
        {
          kind: 'manual',
          archivePath: 'R:\\cos原始压缩包\\manual\\265.7z',
          relativePath: 'manual/265.7z',
          archiveName: '265.7z',
          size: 1024000,
          mtimeMs: 1700000000000,
          magicFormat: '7z',
          inferredSource: 'ecytt',
          inferredCreatorDirName: 'SynthAlpha',
          inferredCreatorId: 11,
          inferredCreatorName: 'SynthAlpha',
          alreadyProcessed: false,
          existingJobId: null,
          existingJobStatus: null
        }
      ],
      ignoredItems: []
    });

    const { wrapper: wrapper2 } = await mountStagingView();
    await wrapper2.get('[data-test="unpack-scan-btn"]').trigger('click');
    await flushPromises();
    expect((wrapper2.get('[data-test="manual-entry-select"]').element as HTMLSelectElement).value).toBe('0');
    wrapper2.unmount();
  });

  it('Post-PR54 RSI PR 2: supports manual cleanup acknowledgment, stale unpack dismissal, already_absent toast, localized labels, and batch unresolved-intent controls', async () => {
    apiMocks.fetchUpstreamStagingBatches.mockResolvedValue({
      batches: [
        {
          id: '2026-12-13-intent-bulk',
          cloudRootPath: '/cos待入库总汇',
          topologyMode: 'batch_flat_source',
          localUnpackInboxRoot: 'R:\\cos原始压缩包',
          maxCreators: 50,
          creatorCount: 1,
          creators: [],
          status: 'staging',
          counts: {
            total: 2,
            pending: 0,
            claimed: 0,
            staged: 0,
            downloaded: 0,
            unpacking: 0,
            unpacked: 0,
            ingested: 0,
            failed: 2,
            cancelled: 0,
            unresolvedIntent: 2,
            retryableFailed: 0
          },
          attentionTasks: [
            {
              taskId: 8801,
              entryId: 901,
              creatorId: 11,
              creatorName: 'SynthAlpha',
              source: 'ecytt',
              sourceOrder: 10,
              expectedRemoteFilename: '010',
              title: '未决意图甲',
              status: 'failed',
              attemptCount: 1,
              intentAt: '2026-12-13T09:00:00.000Z',
              hasUnresolvedSaveIntent: true,
              lastError: 'timeout',
              updatedAt: '2026-12-13T09:05:00.000Z'
            },
            {
              taskId: 8802,
              entryId: 902,
              creatorId: 11,
              creatorName: 'SynthAlpha',
              source: 'ecytt',
              sourceOrder: 11,
              expectedRemoteFilename: '011',
              title: '未决意图乙',
              status: 'failed',
              attemptCount: 1,
              intentAt: '2026-12-13T09:01:00.000Z',
              hasUnresolvedSaveIntent: true,
              lastError: 'timeout',
              updatedAt: '2026-12-13T09:05:00.000Z'
            }
          ],
          createdAt: '2026-12-13T08:00:00.000Z',
          updatedAt: '2026-12-13T09:05:00.000Z'
        }
      ]
    });
    apiMocks.fetchUpstreamUnpackJobs.mockResolvedValue({
      jobs: [
        {
          id: 501,
          stagingTaskId: null,
          subscriptionId: null,
          entryId: null,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceArchivePath: 'R:\\inbox\\501.7z',
          sourceArchiveName: '501.7z',
          sourceArchiveSize: 1000,
          sourceArchiveMtime: 1700000000000,
          sourceArchiveSha256: 'sha501',
          waitingParentName: 'SynthAlpha',
          waitingWorkDirName: 'NO.501 失效',
          status: 'unpacked',
          cleanupStatus: 'not_ready',
          cleanupOutcome: 'not_ready',
          errorCode: null,
          errorDetail: null,
          cleanupError: null,
          createdAt: '2026-12-13T08:00:00.000Z',
          updatedAt: '2026-12-13T08:00:00.000Z',
          completedAt: null
        },
        {
          id: 502,
          stagingTaskId: null,
          subscriptionId: null,
          entryId: null,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceArchivePath: 'R:\\inbox\\502.7z',
          sourceArchiveName: '502.7z',
          sourceArchiveSize: 2000,
          sourceArchiveMtime: 1700000000000,
          sourceArchiveSha256: 'sha502',
          waitingParentName: 'SynthAlpha',
          waitingWorkDirName: 'NO.502 回收失败',
          status: 'ingested',
          cleanupStatus: 'failed',
          cleanupOutcome: 'failed',
          errorCode: null,
          errorDetail: null,
          cleanupError: 'EBUSY: file locked',
          createdAt: '2026-12-13T08:00:00.000Z',
          updatedAt: '2026-12-13T08:10:00.000Z',
          completedAt: '2026-12-13T08:10:00.000Z'
        },
        {
          id: 503,
          stagingTaskId: null,
          subscriptionId: null,
          entryId: null,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceArchivePath: 'R:\\inbox\\503.7z',
          sourceArchiveName: '503.7z',
          sourceArchiveSize: 3000,
          sourceArchiveMtime: 1700000000000,
          sourceArchiveSha256: 'sha503',
          waitingParentName: 'SynthAlpha',
          waitingWorkDirName: 'NO.503 已不存在',
          status: 'ingested',
          cleanupStatus: 'recycled',
          cleanupOutcome: 'already_absent',
          errorCode: null,
          errorDetail: null,
          cleanupError: 'SOURCE_ARCHIVE_ALREADY_ABSENT: 原包在清理前已不存在',
          createdAt: '2026-12-13T08:00:00.000Z',
          updatedAt: '2026-12-13T08:15:00.000Z',
          completedAt: '2026-12-13T08:15:00.000Z'
        }
      ]
    });
    apiMocks.acknowledgeUpstreamCleanupFailure.mockResolvedValue({
      job: { id: 502, status: 'ingested', cleanupStatus: 'recycled', cleanupOutcome: 'manual_acknowledged' }
    });
    apiMocks.dismissStaleUpstreamUnpackJob.mockResolvedValue({
      job: { id: 501, status: 'cancelled', errorCode: 'STALE_UNPACK_DISMISSED' }
    });
    apiMocks.retryUpstreamUnpackCleanup.mockResolvedValue({
      job: { id: 502, status: 'ingested', cleanupStatus: 'recycled', cleanupOutcome: 'already_absent' }
    });
    apiMocks.resolveUpstreamStagingIntentTasks.mockResolvedValue({
      resolution: 'mark_staged',
      resolvedCount: 2,
      resolvedTaskIds: [8801, 8802],
      skippedConflictCount: 0,
      batchIds: ['2026-12-13-intent-bulk']
    });

    const { wrapper } = await mountStagingView();

    // Unresolved intent metadata & bulk buttons render
    expect(wrapper.get('[data-test="attention-task-intent-meta-8801"]').text()).toContain('010');
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      await wrapper.get('[data-test="resolve-intent-batch-staged-2026-12-13-intent-bulk"]').trigger('click');
      await flushPromises();
      expect(apiMocks.resolveUpstreamStagingIntentTasks).toHaveBeenCalledWith({
        taskIds: [8801, 8802],
        expectedTasks: {
          8801: { status: 'failed', attemptCount: 1, intentAt: '2026-12-13T09:00:00.000Z', updatedAt: '2026-12-13T09:05:00.000Z' },
          8802: { status: 'failed', attemptCount: 1, intentAt: '2026-12-13T09:01:00.000Z', updatedAt: '2026-12-13T09:05:00.000Z' }
        },
        resolution: 'mark_staged'
      });
    } finally {
      confirmSpy.mockRestore();
    }

    // Retry cleanup returning already_absent reports accurate non-deletion toast
    await wrapper.get('[data-test="alert-retry-cleanup-job-502"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="staging-drawer-notice"]').text()).toContain('原压缩包已不存在，已归档回收记录');

    // Acknowledge manual cleanup from top alert banner
    await wrapper.get('[data-test="alert-ack-cleanup-job-502"]').trigger('click');
    await flushPromises();
    expect(apiMocks.acknowledgeUpstreamCleanupFailure).toHaveBeenCalledWith(502);

    // Localized Chinese labels & muted styling for already_absent row (not red!)
    const row503 = wrapper.get('[data-test="unpack-job-row-503"]');
    expect(row503.text()).toContain('已入库');
    expect(row503.text()).toContain('原包已不存在');
    expect(wrapper.get('[data-test="unpack-job-cleanup-detail-503"]').classes()).toContain('text-muted');

    // Dismiss stale unpacked job requires confirmation (cancel blocks call, confirm proceeds)
    const cancelConfirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      await wrapper.get('[data-test="dismiss-stale-job-501"]').trigger('click');
      await flushPromises();
      expect(apiMocks.dismissStaleUpstreamUnpackJob).not.toHaveBeenCalled();
    } finally {
      cancelConfirmSpy.mockRestore();
    }
    const okConfirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      await wrapper.get('[data-test="dismiss-stale-job-501"]').trigger('click');
      await flushPromises();
      expect(apiMocks.dismissStaleUpstreamUnpackJob).toHaveBeenCalledWith(501);
    } finally {
      okConfirmSpy.mockRestore();
    }

    wrapper.unmount();
  });

  it('Governance Stage 1: surfaces 409 admission-not-completed guidance on retry-cleanup and hides waitingWorkDirName for non-unpacked/ingested rows', async () => {
    apiMocks.fetchUpstreamUnpackJobs.mockResolvedValue({
      jobs: [
        {
          id: 610,
          stagingTaskId: null,
          subscriptionId: null,
          entryId: null,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceArchivePath: 'R:\\inbox\\610.7z',
          sourceArchiveName: '610.7z',
          sourceArchiveSize: 1024,
          sourceArchiveMtime: 1700000000000,
          sourceArchiveSha256: 'sha610',
          waitingParentName: 'SynthAlpha',
          waitingWorkDirName: 'NO.610 待完成',
          status: 'ingested',
          cleanupStatus: 'failed',
          cleanupOutcome: 'failed',
          errorCode: null,
          errorDetail: null,
          cleanupError: '原包待入库完成后再回收',
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:01:00.000Z',
          completedAt: '2026-12-16T00:01:00.000Z'
        },
        {
          id: 611,
          stagingTaskId: null,
          subscriptionId: null,
          entryId: null,
          creatorId: 11,
          creatorName: 'SynthAlpha',
          source: 'ecytt',
          sourceArchivePath: 'R:\\inbox\\611.7z',
          sourceArchiveName: '611.7z',
          sourceArchiveSize: 1024,
          sourceArchiveMtime: 1700000000000,
          sourceArchiveSha256: 'sha611',
          waitingParentName: 'SynthAlpha',
          waitingWorkDirName: 'SHOULD-NOT-SHOW-WHILE-UNPACKING',
          status: 'unpacking',
          cleanupStatus: 'not_ready',
          errorCode: null,
          errorDetail: null,
          cleanupError: null,
          createdAt: '2026-12-16T00:02:00.000Z',
          updatedAt: '2026-12-16T00:02:00.000Z',
          completedAt: null
        }
      ]
    });
    apiMocks.retryUpstreamUnpackCleanup.mockRejectedValue(
      new Error('关联本地入库项尚未最终完成（当前状态 indexed），暂禁止回收原压缩包')
    );

    const { wrapper } = await mountStagingView();

    // Defense-in-depth: unpacking row MUST NOT display waitingWorkDirName as a ready waiting path.
    expect(wrapper.get('[data-test="unpack-job-row-611"]').text()).not.toContain('SHOULD-NOT-SHOW-WHILE-UNPACKING');

    // Top banner retry-cleanup surfaces 409 error guidance clearly.
    await wrapper.get('[data-test="alert-retry-cleanup-job-610"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="staging-drawer-error"]').text()).toContain('尚未最终完成');

    // Queue table retry-cleanup button also surfaces 409 error guidance clearly.
    await wrapper.get('[data-test="retry-cleanup-job-610"]').trigger('click');
    await flushPromises();
    expect(apiMocks.retryUpstreamUnpackCleanup).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[data-test="staging-drawer-error"]').text()).toContain('暂禁止回收原压缩包');

    wrapper.unmount();
  });
});
