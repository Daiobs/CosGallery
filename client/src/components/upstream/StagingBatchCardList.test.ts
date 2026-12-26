import { defineComponent } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';

import type { UpstreamStagingBatchView } from '../../api/upstream-radar';
import StagingBatchCardList from './StagingBatchCardList.vue';

function createTestRouter() {
  const Stub = defineComponent({ template: '<div />' });
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/settings', name: 'settings', component: Stub },
      { path: '/creator-admission/radar', name: 'upstream-radar', component: Stub },
      { path: '/creator-admission/staging', name: 'upstream-staging', component: Stub },
      { path: '/creator-admission/local', name: 'local-admission-workspace', component: Stub }
    ]
  });
}

function makeBatch(overrides: Partial<UpstreamStagingBatchView> = {}): UpstreamStagingBatchView {
  return {
    id: '2026-12-12-b01',
    cloudRootPath: '/cos待入库总汇',
    topologyMode: 'batch_flat_source',
    localUnpackInboxRoot: 'R:\\cos原始压缩包',
    maxCreators: 50,
    status: 'staging',
    creatorCount: 1,
    creators: [],
    counts: {
      total: 5,
      pending: 1,
      claimed: 2,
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
      expiredClaimed: 0
    },
    attentionTasks: [
      {
        taskId: 101,
        entryId: 1001,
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
        taskId: 102,
        entryId: 1002,
        creatorId: 11,
        creatorName: 'SynthAlpha',
        source: 'ecytt',
        sourceOrder: 2,
        expectedRemoteFilename: '002',
        title: 'Post-Intent Failed Set',
        status: 'failed',
        attemptCount: 1,
        claimedBy: 'worker-1',
        intentAt: '2026-12-12T09:59:00.000Z',
        hasUnresolvedSaveIntent: true,
        lastError: 'SAVE_RESPONSE_TIMEOUT',
        updatedAt: '2026-12-12T10:00:00.000Z'
      },
      {
        taskId: 103,
        entryId: 1003,
        creatorId: 11,
        creatorName: 'SynthAlpha',
        source: 'ecytt',
        sourceOrder: 3,
        expectedRemoteFilename: '003',
        title: 'Claimed With Intent',
        status: 'claimed',
        attemptCount: 1,
        claimedBy: 'worker-1',
        intentAt: '2026-12-12T09:59:30.000Z',
        hasUnresolvedSaveIntent: true,
        claimExpired: false,
        lastError: null,
        updatedAt: '2026-12-12T10:00:00.000Z'
      }
    ],
    createdAt: '2026-12-12T09:55:00.000Z',
    updatedAt: '2026-12-12T10:00:00.000Z',
    ...overrides
  };
}

describe('StagingBatchCardList (§4.4 lease & save-intent protection)', () => {
  it('copies only the batch ID for the assistant and gives a manual fallback when clipboard access fails', async () => {
    const router = createTestRouter();
    await router.push('/creator-admission/radar');
    const batch = makeBatch();
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('blocked'));
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const wrapper = mount(StagingBatchCardList, {
      props: { batches: [batch], liveStagingItems: [], working: false, scanning: false, batchUnpackProgress: null },
      global: { plugins: [router] }
    });
    try {
      const copy = wrapper.get(`[data-test="copy-batch-${batch.id}"]`);
      await copy.trigger('click');
      await flushPromises();
      expect(writeText.mock.calls).toEqual([[batch.id]]);
      expect(wrapper.text()).toContain('已复制批次号');
      expect(wrapper.emitted('retry-batch')).toBeUndefined();
      const staged = { ...batch, counts: { ...batch.counts, pending: 0, claimed: 0, staged: 3, unresolvedIntent: 0 } };
      await wrapper.setProps({ batches: [staged] });
      expect(wrapper.find(`[data-test="batch-card-scan-btn-${batch.id}"]`).exists()).toBe(true);
      expect(wrapper.text()).not.toContain('已复制批次号');

      await wrapper.setProps({ batches: [batch] });
      await wrapper.get(`[data-test="copy-batch-${batch.id}"]`).trigger('click');
      await flushPromises();
      expect(wrapper.text()).toContain('请手动复制');
      expect(wrapper.text()).not.toContain('已复制批次号');
      await wrapper.setProps({ batches: [{ ...batch, counts: { ...batch.counts, pending: 0 } }] });
      expect(wrapper.find(`[data-test="copy-batch-${batch.id}"]`).exists()).toBe(false);
      expect(wrapper.text()).not.toContain('请手动复制');
    } finally {
      wrapper.unmount();
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('keeps transfer and unpack failures separate even when a batch also has ingested works', async () => {
    const router = createTestRouter();
    await router.push('/creator-admission/radar');
    const batch = makeBatch();
    batch.counts = { ...batch.counts, total: 3, pending: 0, claimed: 0, activeClaimed: 0,
      retryableFailed: 0, unresolvedIntent: 0, postTransferFailed: 1, publishReviewFailed: 1, ingested: 1 };
    const base = batch.attentionTasks![0]!;
    batch.attentionTasks = [
      { ...base, failureStage: 'after_transfer' },
      { ...base, taskId: 102, failureStage: 'publish_review' }
    ];
    const wrapper = mount(StagingBatchCardList, {
      props: { batches: [batch], liveStagingItems: [], working: false, scanning: false, batchUnpackProgress: null },
      global: { plugins: [router] }
    });
    expect(wrapper.text()).toContain('转存后处理失败');
    expect(wrapper.text()).toContain('等待区发布待复核');
    expect(wrapper.text()).toContain('请勿重复转存');
    expect(wrapper.text()).not.toContain('未决转存意图');
    expect(wrapper.find('[data-test="cancel-task-102"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="cancel-task-101"]').exists()).toBe(true);
    expect(wrapper.get(`[data-test="cancel-batch-${batch.id}"]`).text()).toContain('取消其余可取消项');
    expect(wrapper.find(`[data-test="retry-batch-${batch.id}"]`).exists()).toBe(false);
    wrapper.unmount();
  });

  it('shows retry count strictly for retryable failed tasks, renders protection callout & intent badges, and labels partial cancel accurately', async () => {
    const router = createTestRouter();
    await router.push('/creator-admission/radar');
    await router.isReady();

    const batch = makeBatch();
    const wrapper = mount(StagingBatchCardList, {
      props: {
        batches: [batch],
        liveStagingItems: [],
        working: false,
        scanning: false,
        batchUnpackProgress: null
      },
      global: { plugins: [router] }
    });

    // Retry button counts ONLY clean retryableFailed (1), NOT claimed + unresolved-intent failed!
    const retryBtn = wrapper.get('[data-test="retry-batch-2026-12-12-b01"]');
    expect(retryBtn.text()).toContain('重试失败项 (1)');
    expect(retryBtn.text()).not.toContain('释放卡住');

    // No expired stuck claims without intent -> explicit release button is hidden
    expect(wrapper.find('[data-test="release-stuck-batch-2026-12-12-b01"]').exists()).toBe(false);

    // Cancel button accurately indicates only non-staged tasks will be cancelled when staged=0 & downloaded=0
    const cancelBtn = wrapper.get('[data-test="cancel-batch-2026-12-12-b01"]');
    expect(cancelBtn.text()).toContain('取消未转存项');
    expect((cancelBtn.element as HTMLButtonElement).disabled).toBe(false);

    // Reconciliation protection banner explains why claimed / unresolved-intent items are preserved
    const protection = wrapper.get('[data-test="batch-inflight-protection-2026-12-12-b01"]');
    expect(protection.text()).toContain('2 条已登记云端转存意图的待核对任务');
    expect(protection.text()).toContain('当前插件领取中 2 条');
    expect(protection.text()).toContain('保留其租约与外部转存证据');
    expect(protection.text()).toContain('不会假装撤回云端操作');

    // Attention rows surface explicit unresolved-intent badges AND audited resolution buttons (plain cancel-task hidden on unresolved intent!)
    expect(wrapper.find('[data-test="attention-task-intent-badge-101"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="cancel-task-101"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="attention-task-intent-badge-102"]').text()).toContain('已登记转存意图（待核对）');
    expect(wrapper.find('[data-test="cancel-task-102"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="unresolved-intent-actions-102"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="attention-task-intent-badge-103"]').text()).toContain('已登记转存意图（待核对）');
    expect(wrapper.find('[data-test="cancel-task-103"]').exists()).toBe(false);

    await wrapper.get('[data-test="resolve-intent-staged-102"]').trigger('click');
    await wrapper.get('[data-test="resolve-intent-requeue-102"]').trigger('click');
    await wrapper.get('[data-test="resolve-intent-cancel-103"]').trigger('click');
    const [clean, failed, claimed] = batch.attentionTasks!;
    await wrapper.get('[data-test="resolve-intent-batch-staged-2026-12-12-b01"]').trigger('click');
    expect(wrapper.emitted('resolve-intent-tasks')).toEqual([
      [{ tasks: [failed], resolution: 'mark_staged' }],
      [{ tasks: [failed], resolution: 'confirm_not_saved_requeue' }],
      [{ tasks: [claimed], resolution: 'confirm_cancel' }],
      [{ tasks: [failed, claimed], resolution: 'mark_staged' }]
    ]);
    await wrapper.get('[data-test="cancel-task-101"]').trigger('click');
    expect(wrapper.emitted('cancel-task')).toEqual([[clean]]);

    await retryBtn.trigger('click');
    await cancelBtn.trigger('click');
    expect(wrapper.emitted('retry-batch')).toEqual([['2026-12-12-b01']]);
    expect(wrapper.emitted('cancel-batch')).toEqual([[batch]]);
    wrapper.unmount();
  });

  it('shows separate release-stuck action only for expired non-intent claims and disables cancel when only protected in-flight tasks remain', async () => {
    const router = createTestRouter();
    await router.push('/creator-admission/radar');
    await router.isReady();

    const batch = makeBatch({
      id: '2026-12-12-stuck',
      counts: {
        total: 2,
        pending: 0,
        claimed: 2,
        staged: 0,
        downloaded: 0,
        unpacking: 0,
        unpacked: 0,
        ingested: 0,
        failed: 0,
        cancelled: 0,
        retryableFailed: 0,
        unresolvedIntent: 1,
        activeClaimed: 0,
        expiredClaimed: 1
      },
      attentionTasks: []
    });

    const wrapper = mount(StagingBatchCardList, {
      props: {
        batches: [batch],
        liveStagingItems: [],
        working: false,
        scanning: false,
        batchUnpackProgress: null
      },
      global: { plugins: [router] }
    });

    expect(wrapper.find('[data-test="retry-batch-2026-12-12-stuck"]').exists()).toBe(false);

    const releaseBtn = wrapper.get('[data-test="release-stuck-batch-2026-12-12-stuck"]');
    expect(releaseBtn.text()).toContain('释放已过期卡住任务 (1)');
    await releaseBtn.trigger('click');
    expect(wrapper.emitted('release-stuck-batch')).toEqual([['2026-12-12-stuck']]);

    const cancelBtn = wrapper.get('[data-test="cancel-batch-2026-12-12-stuck"]');
    expect(cancelBtn.text()).toContain('转存中不可取消');
    expect((cancelBtn.element as HTMLButtonElement).disabled).toBe(true);
    await cancelBtn.trigger('click');
    expect(wrapper.emitted('cancel-batch')).toBeUndefined();
    wrapper.unmount();
  });

  it('suppresses retry CTA when all failed tasks carry unresolved save intent and blocks emissions while working=true', async () => {
    const router = createTestRouter();
    await router.push('/creator-admission/radar');
    await router.isReady();

    const unresolvedOnlyBatch = makeBatch({
      id: '2026-12-12-intent-fail',
      status: 'open',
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
        retryableFailed: 0,
        unresolvedIntent: 1,
        activeClaimed: 0,
        expiredClaimed: 0
      },
      attentionTasks: []
    });

    const wrapper = mount(StagingBatchCardList, {
      props: {
        batches: [unresolvedOnlyBatch],
        liveStagingItems: [],
        working: false,
        scanning: false,
        batchUnpackProgress: null
      },
      global: { plugins: [router] }
    });

    expect(wrapper.find('[data-test="retry-batch-2026-12-12-intent-fail"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="batch-card-retry-btn-2026-12-12-intent-fail"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="batch-next-step-2026-12-12-intent-fail"]').text()).toContain(
      '均含未决云端转存意图'
    );
    expect(wrapper.get('[data-test="batch-next-step-2026-12-12-intent-fail"]').text()).toContain('人工核对处置');
    // P2: when claimed === 0 && unresolvedIntent > 0, disabled cancel label & callout MUST NOT say "转存中" or tell user to wait for plugin!
    const intentOnlyCancelBtn = wrapper.get('[data-test="cancel-batch-2026-12-12-intent-fail"]');
    expect(intentOnlyCancelBtn.text()).toContain('含待核对意图不可取消');
    expect(intentOnlyCancelBtn.text()).not.toContain('转存中不可取消');
    expect((intentOnlyCancelBtn.element as HTMLButtonElement).disabled).toBe(true);
    const intentOnlyBanner = wrapper.get('[data-test="batch-inflight-protection-2026-12-12-intent-fail"]');
    expect(intentOnlyBanner.text()).toContain('当前无插件领取中任务');
    expect(intentOnlyBanner.text()).toContain('核对百度网盘对应目录');
    wrapper.unmount();

    // P1-5 & P2: mixed batch containing staged tasks uses '取消其余可取消项' with non-deletion warning tooltip,
    // and settled batch with unresolved failed item uses accurate failedSuffix guidance
    const stagedMixedBatch = makeBatch({
      id: '2026-12-12-staged-mix',
      status: 'staging',
      counts: {
        total: 3,
        pending: 0,
        claimed: 0,
        staged: 2,
        downloaded: 0,
        unpacking: 0,
        unpacked: 0,
        ingested: 0,
        failed: 1,
        cancelled: 0,
        retryableFailed: 0,
        unresolvedIntent: 1,
        activeClaimed: 0,
        expiredClaimed: 0
      },
      attentionTasks: []
    });
    const stagedWrapper = mount(StagingBatchCardList, {
      props: {
        batches: [stagedMixedBatch],
        liveStagingItems: [],
        working: false,
        scanning: false,
        batchUnpackProgress: null
      },
      global: { plugins: [router] }
    });
    const stagedCancelBtn = stagedWrapper.get('[data-test="cancel-batch-2026-12-12-staged-mix"]');
    expect(stagedCancelBtn.text()).toContain('取消其余可取消项');
    expect(stagedCancelBtn.attributes('title')).toContain('不会删除已转存到网盘或已下载到本地的文件');
    expect(stagedCancelBtn.attributes('title')).toContain('回到追更雷达');
    expect(stagedWrapper.get('[data-test="batch-next-step-2026-12-12-staged-mix"]').text()).toContain('人工核对处置');
    expect(stagedWrapper.get('[data-test="batch-next-step-2026-12-12-staged-mix"]').text()).not.toContain('重试或移出');
    stagedWrapper.unmount();

    // When working=true, every action button (including resolution buttons) is disabled and emits nothing
    const workingBatch = makeBatch({
      id: '2026-12-12-busy',
      counts: {
        total: 4,
        pending: 1,
        claimed: 2,
        staged: 0,
        downloaded: 0,
        unpacking: 0,
        unpacked: 0,
        ingested: 0,
        failed: 1,
        cancelled: 0,
        retryableFailed: 1,
        unresolvedIntent: 1,
        activeClaimed: 0,
        expiredClaimed: 1
      }
    });
    const busyWrapper = mount(StagingBatchCardList, {
      props: {
        batches: [workingBatch],
        liveStagingItems: [],
        working: true,
        scanning: false,
        batchUnpackProgress: null
      },
      global: { plugins: [router] }
    });

    await busyWrapper.get('[data-test="retry-batch-2026-12-12-busy"]').trigger('click');
    await busyWrapper.get('[data-test="release-stuck-batch-2026-12-12-busy"]').trigger('click');
    await busyWrapper.get('[data-test="cancel-batch-2026-12-12-busy"]').trigger('click');
    await busyWrapper.get('[data-test="resolve-intent-staged-102"]').trigger('click');
    expect(busyWrapper.emitted('retry-batch')).toBeUndefined();
    expect(busyWrapper.emitted('release-stuck-batch')).toBeUndefined();
    expect(busyWrapper.emitted('cancel-batch')).toBeUndefined();
    expect(busyWrapper.emitted('resolve-intent-tasks')).toBeUndefined();
    busyWrapper.unmount();
  });

  it('[PR50-P2-4] always pins unresolved save-intent claimed tasks in primaryAttentionTasks even when failed tasks exist and total > 5', async () => {
    const router = createTestRouter();
    await router.push('/creator-admission/staging');
    await router.isReady();

    const makeTask = (taskId: number, overrides: Partial<UpstreamStagingAttentionTask> = {}): UpstreamStagingAttentionTask => ({
      taskId,
      entryId: 500 + taskId,
      creatorId: 11,
      creatorName: 'SynthCreator',
      source: 'ecytt',
      sourceOrder: taskId,
      expectedRemoteFilename: `${taskId}`,
      title: `Set ${taskId}`,
      status: 'pending',
      attemptCount: 1,
      claimedBy: null,
      claimedAt: null,
      intentAt: null,
      hasUnresolvedSaveIntent: false,
      claimExpired: false,
      lastError: null,
      updatedAt: '2026-12-13T00:00:00.000Z',
      ...overrides
    });

    const batch = makeBatch({
      id: '2026-12-13-pin-intent',
      counts: {
        total: 7,
        pending: 4,
        claimed: 1,
        staged: 0,
        downloaded: 0,
        unpacking: 0,
        unpacked: 0,
        ingested: 0,
        failed: 2,
        cancelled: 0,
        retryableFailed: 2,
        unresolvedIntent: 1,
        activeClaimed: 1,
        expiredClaimed: 0
      },
      attentionTasks: [
        makeTask(201, { status: 'failed', lastError: 'SHARE_404' }),
        makeTask(202, { status: 'failed', lastError: 'SHARE_404' }),
        makeTask(203, {
          status: 'claimed',
          claimedBy: 'ext-w1',
          claimedAt: '2026-12-13T00:00:00.000Z',
          intentAt: '2026-12-13T00:00:05.000Z',
          hasUnresolvedSaveIntent: true
        }),
        makeTask(204, { status: 'pending' }),
        makeTask(205, { status: 'pending' }),
        makeTask(206, { status: 'pending' }),
        makeTask(207, { status: 'pending' })
      ]
    });

    const wrapper = mount(StagingBatchCardList, {
      props: {
        batches: [batch],
        liveStagingItems: [],
        working: false,
        scanning: false,
        batchUnpackProgress: null
      },
      global: { plugins: [router] }
    });

    // Task 203 (claimed WITH unresolved save intent) MUST be pinned in the visible primary list (NOT collapsed in <details>)!
    const batchCard = wrapper.get('[data-test="staging-batch-row-2026-12-13-pin-intent"]');
    const details = batchCard.find('details');
    expect(details.exists()).toBe(true);
    expect(details.find('[data-test="resolve-intent-staged-203"]').exists()).toBe(false);
    expect(batchCard.get('[data-test="resolve-intent-staged-203"]').exists()).toBe(true);
    wrapper.unmount();
  });
});
