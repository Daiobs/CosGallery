<template>
  <section class="upstream-staging space-y-5" data-test="upstream-staging-view" @click="handleDocumentClick">
    <!-- Top Header & Action Bar -->
    <div class="card space-y-3 p-4 sm:p-5">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 class="m-0 text-lg font-semibold">转存与解包</h2>
          <p class="mt-1 mb-0 text-xs text-muted">
            转存后用网盘客户端下载原包，扫描并解包到等待区，再确认入库。
          </p>
        </div>
        <div class="ml-auto flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="btn-ghost text-xs"
            :disabled="loading || working"
            data-test="staging-refresh-btn"
            @click="() => refreshAll()"
          >
            {{ loading ? '刷新中...' : '刷新状态' }}
          </button>
          <div ref="moreMenuContainerRef" class="relative" @keydown="onMenuKeydown">
            <button
              type="button"
              class="btn-ghost text-xs"
              :aria-expanded="showMoreMenu"
              aria-haspopup="menu"
              data-test="staging-more-menu-btn"
              @click="toggleMoreMenu"
            >
              更多设置 ▾
            </button>
            <div
              v-if="showMoreMenu"
              role="menu"
              aria-label="更多设置"
              data-test="staging-more-menu"
              class="absolute right-0 z-30 mt-1.5 w-52 rounded-lg border border-border bg-surface p-1.5 text-xs shadow-lg"
            >
              <button
                v-if="!needsSetup"
                type="button"
                role="menuitem"
                tabindex="-1"
                class="flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left hover:bg-surface-hover"
                :disabled="working"
                data-test="open-staging-env-btn"
                @click="openEnvModal"
              >
                设置与密码本（{{ passwords.length }}）
              </button>
              <RouterLink
                :to="{ name: 'settings', hash: '#archive-bridge-token' }"
                role="menuitem"
                tabindex="-1"
                class="block rounded-md px-2.5 py-2 no-underline hover:bg-surface-hover"
                data-test="goto-bridge-token-settings-link"
                @click="showMoreMenu = false"
              >
                插件密钥设置 ↗
              </RouterLink>
              <button
                type="button"
                role="menuitem"
                tabindex="-1"
                class="flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left hover:bg-surface-hover"
                data-test="open-delivery-cache-btn"
                @click="openDeliveryCacheModal"
              >
                <span>网盘分享链接缓存</span>
                <span class="text-muted">{{ deliveries.length }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Persistent Top Alert Banner for Failed Source Archive Cleanup (Never buried in <details>) -->
      <div
        v-if="failedCleanupJobs.length > 0"
        class="space-y-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2.5 text-xs text-red-800 dark:text-red-200"
        role="alert"
        data-test="failed-cleanup-alert-banner"
      >
        <div class="font-semibold">
          {{ cleanupAlertLabel }}（{{ cleanupPage?.total ?? failedCleanupJobs.length }} 项）。已入库作品不受影响，可逐项重试。
        </div>
        <div
          v-for="job in failedCleanupJobs"
          :key="job.id"
          class="flex flex-wrap items-center justify-between gap-2 rounded border border-red-500/25 bg-surface/70 px-2.5 py-1.5"
        >
          <div class="min-w-0 flex-1">
            <span class="font-mono font-semibold">#{{ job.id }}</span>
            <span class="ml-1.5 font-medium">{{ job.creatorName || `#${job.creatorId}` }}</span>
            <span class="ml-1.5 font-mono text-muted">{{ job.sourceArchiveName }}</span>
            <span v-if="onlyProcessingCleanupFailed(job)" class="ml-2">原包已处理，工作目录清理失败</span>
            <span v-if="job.cleanupError" class="ml-2 text-red-700 dark:text-red-300">· {{ job.cleanupError }}</span>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              class="btn-ghost px-2 py-0.5 text-xs font-semibold text-amber-800 dark:text-amber-200"
              :disabled="working || loading || cleanupLoading"
              :data-test="`alert-retry-cleanup-job-${job.id}`"
              @click="handleRetryCleanup(job.id)"
            >
              {{ onlyProcessingCleanupFailed(job) ? '重试清理工作目录' : '重试回收原包' }}
            </button>
            <button
              type="button"
              class="btn-ghost px-2 py-0.5 text-xs text-muted hover:text-foreground"
              :disabled="working || loading || cleanupLoading"
              title="确认已手工处理或决定保留相关文件，关闭此告警（不删文件）"
              :data-test="`alert-ack-cleanup-job-${job.id}`"
              @click="handleAcknowledgeCleanup(job.id)"
            >
              确认已手工处理
            </button>
          </div>
        </div>
        <div v-if="cleanupPage?.hasMore || cleanupCursors.length" class="flex flex-wrap items-center gap-2">
          <span role="status">{{ cleanupLoading ? '读取中…' : `第 ${cleanupCursors.length + 1} 页` }}</span>
          <button
            v-if="cleanupCursors.length" type="button" class="btn-ghost text-xs"
            :disabled="working || loading || cleanupLoading" data-test="cleanup-failures-reload"
            @click="loadCleanupPage('previous')"
          >上一页</button>
          <button
            v-if="cleanupPage?.hasMore" type="button" class="btn-ghost text-xs"
            :disabled="working || loading || cleanupLoading" data-test="cleanup-failures-more"
            @click="loadCleanupPage('next')"
          >下一页</button>
          <span v-if="cleanupError">翻页失败，已保留当前页。{{ cleanupError }}</span>
        </div>
      </div>

      <!-- First-run Setup Guidance when no password configured yet -->
      <div
        v-if="needsSetup"
        class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        data-test="staging-first-run-hint"
      >
        <span>{{ settings?.unpackInboxRoot ? '如需解压加密包，可先添加常用密码。' : '首次解包前请先配置原始包目录。' }}</span>
        <button type="button" class="btn-ghost px-2 py-0.5 text-xs font-semibold" :disabled="working" data-test="open-staging-env-btn" @click="openEnvModal">
          设置与密码本 →
        </button>
      </div>

      <p v-if="refreshWarning || scanWarning || receiptWarning" role="status" class="m-0 text-xs text-amber-700 dark:text-amber-300" data-test="staging-refresh-warning">
        {{ refreshWarning || scanWarning || receiptWarning }}
      </p>

      <!-- Notice / Serial Progress / Error -->
      <div
        v-if="notice"
        class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300"
        role="status"
        data-test="staging-drawer-notice"
      >
        <span>{{ notice }}</span>
        <button
          v-if="batchUnpackProgress?.active"
          type="button"
          class="btn-ghost px-2 py-0.5 text-xs font-semibold text-amber-800 dark:text-amber-200"
          :disabled="batchUnpackProgress.stopRequested"
          data-test="stop-batch-unpack-btn"
          @click="requestStopBatchUnpack"
        >
          {{ batchUnpackProgress.stopRequested ? '当前完成后停止...' : '停止后续解包' }}
        </button>
      </div>
      <p
        v-if="error"
        class="m-0 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
        role="alert"
        data-test="staging-drawer-error"
      >
        {{ error }}
      </p>
    </div>

    <!-- Section 1: Active Batches with 4-Step Progress -->
    <div class="card p-4 sm:p-5">
      <p v-if="!initialLoaded" role="status" class="m-0 text-sm text-muted">
        {{ loading ? '正在读取转存批次…' : '批次状态尚未取得，请刷新状态。' }}
      </p>
      <StagingBatchCardList
        v-else
        :batches="batches"
        :live-staging-items="liveStagingItems"
        :working="working"
        :scanning="scanning"
        :batch-unpack-progress="batchUnpackProgress"
        @retry-batch="handleRetryBatch"
        @release-stuck-batch="handleReleaseStuckBatch"
        @cancel-batch="handleCancelBatch"
        @cancel-task="handleCancelTask"
        @resolve-intent-tasks="handleResolveIntentTasks"
        @scan-inbox="handleScanInbox"
        @unpack-all="handleUnpackAllStaging"
        @stop-batch-unpack="requestStopBatchUnpack"
      />
    </div>

    <!-- Section 2: Safe Unpack Queue, Auto-Shown Manual Drop & Collapsed History -->
    <div class="card p-4 sm:p-5">
      <StagingUnpackQueuePanel
        :settings="settings"
        :scan-result="scanResult"
        :live-staging-items="liveStagingItems"
        :live-manual-items="liveManualItems"
        :unprocessed-staging-items="unprocessedStagingItems"
        :pending-scan-count="pendingScanCount"
        :unpacked-count="unpackedCount"
        :jobs="jobs"
        :creator-options="creatorOptions"
        :loading-creator-options="loadingCreatorOptions"
        :manual-cache-reset-token="manualCacheResetToken"
        :registered-sources="registeredSources"
        :refreshing="manualReadBlocked"
        :working="working"
        :scanning="scanning"
        @scan-inbox="handleScanInbox"
        @unpack-single="handleUnpackSingleStaging"
        @unpack-manual="handleUnpackManual"
        @retry-cleanup="handleRetryCleanup"
        @ack-cleanup="handleAcknowledgeCleanup"
        @dismiss-stale="handleDismissStaleJob"
      />
    </div>

    <!-- Modals (Progressive Disclosure via UpstreamModalShell) -->
    <StagingUnpackEnvModal
      :open="showEnvModal"
      :settings="settings"
      :validation="validation"
      :passwords="passwords"
      :registered-sources="registeredSources"
      :working="working"
      :error="error"
      :notice="notice"
      @close="showEnvModal = false"
      @save-settings="handleSaveSettings"
      @validate-env="handleValidateEnv"
      @add-password="handleAddPassword"
      @remove-password="handleRemovePassword"
    />

    <StagingDeliveryCacheModal
      :open="showDeliveryCacheModal"
      :deliveries="deliveries"
      :working="working"
      :error="error"
      :notice="notice"
      @close="showDeliveryCacheModal = false"
      @invalidate="handleInvalidateDelivery"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import { useUpstreamActionMenu } from '../composables/useUpstreamActionMenu';
import { RouterLink, useRouter } from 'vue-router';

import { RequestError } from '../api/http';
import {
  acknowledgeUpstreamCleanupFailure,
  addUpstreamUnpackPassword,
  cancelUpstreamStagingBatch,
  cancelUpstreamStagingTasks,
  dismissStaleUpstreamUnpackJob,
  executeUpstreamUnpackItem,
  fetchUpstreamCleanupFailures,
  fetchUpstreamDeliveries,
  fetchUpstreamOverview,
  fetchUpstreamSources,
  fetchUpstreamStagingBatches,
  fetchUpstreamUnpackJobs,
  fetchUpstreamUnpackPasswords,
  fetchUpstreamUnpackSettings,
  invalidateUpstreamDelivery,
  removeUpstreamUnpackPassword,
  resolveUpstreamStagingIntentTasks,
  retryUpstreamStagingTasks,
  retryUpstreamUnpackCleanup,
  saveUpstreamUnpackSettings,
  scanUpstreamUnpackInbox,
  validateUpstreamUnpackEnv,
  type CancelUpstreamStagingBatchResult,
  type CleanupFailurePage,
  type RetryUpstreamStagingTasksResult,
  type ScannedManualArchiveItem,
  type ScannedStagingArchiveItem,
  type UnresolvedIntentResolution,
  type UpstreamDeliveryCacheView,
  type UpstreamPasswordEntryView,
  type UpstreamStagingAttentionTask,
  type UpstreamStagingBatchView,
  type UpstreamStagingTaskSelection,
  type UpstreamUnpackJobView,
  type UpstreamUnpackScanResult,
  type UpstreamUnpackSettingsView,
  type UpstreamUnpackValidationView
} from '../api/upstream-radar';
import StagingBatchCardList from '../components/upstream/StagingBatchCardList.vue';
import StagingDeliveryCacheModal from '../components/upstream/StagingDeliveryCacheModal.vue';
import StagingUnpackEnvModal from '../components/upstream/StagingUnpackEnvModal.vue';
import StagingUnpackQueuePanel from '../components/upstream/StagingUnpackQueuePanel.vue';
import { useAuthStore } from '../stores/auth';
import { pinia } from '../stores/pinia';
import { useAdmissionRoute } from '../utils/admission-route';
import {
  getAdmissionPipelineDirtyVersion,
  notifyAdmissionPipelineUpdated,
  sharedAdmissionPipelineState,
  UPSTREAM_RADAR_UPDATED_EVENT
} from '../utils/admission-pipeline-events';
import {
  formatJobFailureReason,
  onlyProcessingCleanupFailed,
  transferredCancellationCount,
  normalizeArchivePathKey,
  type BatchUnpackProgressState,
  type LiveManualArchiveItem,
  type LiveStagingArchiveItem
} from '../utils/upstream-radar-formatters';

// Guardrail 3: KeepAlive route scope isolation
const authStore = useAuthStore(pinia);
const { current: routeCurrent } = useAdmissionRoute('upstream-staging');
const pipelineVersion = computed(() => getAdmissionPipelineDirtyVersion('staging'));
let readVersion = pipelineVersion.value;

const loading = ref(false);
const initialLoaded = ref(false);
const refreshWarning = ref('');
const scanWarning = ref('');
const manualReadBlocked = computed(() => loading.value || Boolean(scanWarning.value));
const staleScanMessage = '原始包区扫描未更新，请重新扫描后核对。';
const receiptWarning = ref('');
let refreshSeq = 0;
let checkingReceipts = false;
const working = ref(false);
const scanning = ref(false);
const notice = ref('');
const error = ref('');

const showEnvModal = ref(false);
const showDeliveryCacheModal = ref(false);
const {
  open: showMoreMenu, container: moreMenuContainerRef, toggle: toggleMoreMenu,
  onKeydown: onMenuKeydown, onOutsideClick: handleDocumentClick
} = useUpstreamActionMenu();

const batches = ref<UpstreamStagingBatchView[]>([]);
const deliveries = ref<UpstreamDeliveryCacheView[]>([]);
const settings = ref<UpstreamUnpackSettingsView | null>(null);
const validation = ref<UpstreamUnpackValidationView | null>(null);
const passwords = ref<UpstreamPasswordEntryView[]>([]);
const needsSetup = computed(() => initialLoaded.value && (!settings.value?.unpackInboxRoot || !passwords.value.length));
const scanResult = ref<UpstreamUnpackScanResult | null>(null);
const jobs = ref<UpstreamUnpackJobView[]>([]);
const registeredSources = ref<string[]>([]);

// Lazily fetched ONLY when manual drop-in archives exist after scan
const creatorOptions = ref<Array<{ creatorId: number; creatorName: string }>>([]);
const creatorOptionsLoaded = ref(false);
const loadingCreatorOptions = ref(false);
const manualCacheResetToken = ref(0);

const batchUnpackProgress = ref<BatchUnpackProgressState | null>(null);
const activeUnpackingTaskId = ref<number | null>(null);
const activeUnpackingArchivePath = ref<string | null>(null);
let unmounted = false;

function emitRadarChanged(reason?: string) {
  notifyAdmissionPipelineUpdated({ sourceTab: 'staging', ...(reason ? { reason } : {}) });
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatBatchProgressMessage(progress: BatchUnpackProgressState): string {
  const base = `正在安全解包第 ${progress.currentIndex} / ${progress.total} 个：${progress.currentCreatorName} ${progress.currentArchiveName}（成功 ${progress.succeededCount} · 失败 ${progress.failedCount}）`;
  return progress.stopRequested ? `${base} — 将在当前文件完成后停止` : base;
}

function requestStopBatchUnpack(): void {
  if (!batchUnpackProgress.value || !batchUnpackProgress.value.active || batchUnpackProgress.value.stopRequested) {
    return;
  }
  batchUnpackProgress.value = {
    ...batchUnpackProgress.value,
    stopRequested: true
  };
  notice.value = formatBatchProgressMessage(batchUnpackProgress.value);
}

function openEnvModal() {
  showMoreMenu.value = false;
  error.value = '';
  if (!batchUnpackProgress.value?.active) {
    notice.value = '';
  }
  showEnvModal.value = true;
}

function openDeliveryCacheModal() {
  showMoreMenu.value = false;
  error.value = '';
  if (!batchUnpackProgress.value?.active) {
    notice.value = '';
  }
  showDeliveryCacheModal.value = true;
}

const cleanupPage = ref<CleanupFailurePage>();
const cleanupCursors = ref<number[]>([]);
const cleanupLoading = ref(false);
const cleanupError = ref('');
let cleanupSeq = 0;
let historySeq = 0;
const failedCleanupJobs = computed(() => cleanupPage.value?.jobs ??
  jobs.value.filter(job => job.status === 'ingested' && job.cleanupStatus === 'failed'));
const cleanupAlertLabel = computed(() =>
  cleanupPage.value?.hasMore || cleanupCursors.value.length || failedCleanupJobs.value.some(onlyProcessingCleanupFailed)
    ? '入库后清理失败' : '原压缩包回收失败'
);

function invalidateCleanupRead() {
  cleanupSeq++;
  cleanupLoading.value = false;
  cleanupError.value = '';
}

function acceptCleanupPage(page: CleanupFailurePage | undefined, cursors: number[] = []) {
  cleanupPage.value = page;
  cleanupCursors.value = cursors;
  // A second tab may have resolved a failure. Refresh badges only, never rescan the inbox on pagination.
  if (page && !working.value && routeCurrent.value && sharedAdmissionPipelineState.hasSummary &&
      sharedAdmissionPipelineState.recycleFailedCount !== page.total) {
    window.dispatchEvent(new CustomEvent(UPSTREAM_RADAR_UPDATED_EVENT));
  }
}

async function loadCleanupPage(direction: 'previous' | 'next') {
  if (cleanupLoading.value || loading.value || working.value) return;
  const last = failedCleanupJobs.value.at(-1);
  if (!last) return;
  const cursors = direction === 'next' ? [...cleanupCursors.value, last.id] : cleanupCursors.value.slice(0, -1);
  const seq = ++cleanupSeq;
  cleanupLoading.value = true;
  cleanupError.value = '';
  try {
    const next = await fetchUpstreamCleanupFailures(cursors.at(-1));
    if (unmounted || seq !== cleanupSeq) return;
    if (cursors.length && next.total && !next.jobs.length) {
      // The requested page disappeared since the previous read. Re-anchor at the newest failure.
      const first = await fetchUpstreamCleanupFailures();
      if (!unmounted && seq === cleanupSeq) acceptCleanupPage(first);
    } else {
      acceptCleanupPage(next, cursors);
    }
  } catch (err) {
    if (!unmounted && seq === cleanupSeq) cleanupError.value = formatError(err);
  } finally {
    if (!unmounted && seq === cleanupSeq) cleanupLoading.value = false;
  }
}

const latestJobByStagingTaskId = computed(() => {
  const map = new Map<number, UpstreamUnpackJobView>();
  for (const job of jobs.value) {
    if (job.stagingTaskId == null) continue;
    const prev = map.get(job.stagingTaskId);
    if (!prev || job.id > prev.id) {
      map.set(job.stagingTaskId, job);
    }
  }
  return map;
});

const latestJobByArchivePath = computed(() => {
  const map = new Map<string, UpstreamUnpackJobView>();
  for (const job of jobs.value) {
    if (!job.sourceArchivePath) continue;
    const key = normalizeArchivePathKey(job.sourceArchivePath);
    const prev = map.get(key);
    if (!prev || job.id > prev.id) {
      map.set(key, job);
    }
  }
  return map;
});

function findLatestJobForStagingItem(item: ScannedStagingArchiveItem): UpstreamUnpackJobView | null {
  const byTask = latestJobByStagingTaskId.value.get(item.stagingTaskId) ?? null;
  const byPath = latestJobByArchivePath.value.get(normalizeArchivePathKey(item.archivePath)) ?? null;
  if (byTask && byPath) return byTask.id >= byPath.id ? byTask : byPath;
  return byTask ?? byPath;
}

function findLatestJobForManualItem(item: ScannedManualArchiveItem): UpstreamUnpackJobView | null {
  return latestJobByArchivePath.value.get(normalizeArchivePathKey(item.archivePath)) ?? null;
}

const liveStagingItems = computed<LiveStagingArchiveItem[]>(() => {
  const activePathKey = activeUnpackingArchivePath.value ? normalizeArchivePathKey(activeUnpackingArchivePath.value) : null;
  return (scanResult.value?.stagingItems ?? []).map((item) => {
    const liveJob = findLatestJobForStagingItem(item);
    const liveStatus = liveJob?.status ?? item.existingJobStatus ?? null;
    const isLocallyActive =
      activeUnpackingTaskId.value === item.stagingTaskId ||
      (activePathKey !== null && activePathKey === normalizeArchivePathKey(item.archivePath));
    const isUnpacking = isLocallyActive || liveStatus === 'unpacking';
    const isProcessed =
      !isUnpacking && (liveStatus === 'unpacked' || liveStatus === 'ingested' || (!liveJob && item.alreadyProcessed));
    const lastErrorCode = !isUnpacking && !isProcessed && liveJob?.status === 'failed' ? liveJob.errorCode : null;
    const lastErrorDetail = !isUnpacking && !isProcessed && liveJob?.status === 'failed' ? liveJob.errorDetail : null;
    return {
      ...item,
      liveJob,
      liveStatus,
      isUnpacking,
      isProcessed,
      lastErrorCode,
      lastErrorDetail
    };
  });
});

const liveManualItems = computed<LiveManualArchiveItem[]>(() => {
  const activePathKey = activeUnpackingArchivePath.value ? normalizeArchivePathKey(activeUnpackingArchivePath.value) : null;
  return (scanResult.value?.manualItems ?? []).map((item) => {
    const liveJob = findLatestJobForManualItem(item);
    const liveStatus = liveJob?.status ?? item.existingJobStatus ?? null;
    const isLocallyActive = activePathKey !== null && activePathKey === normalizeArchivePathKey(item.archivePath);
    const isUnpacking = isLocallyActive || liveStatus === 'unpacking';
    const isProcessed =
      !isUnpacking && (liveStatus === 'unpacked' || liveStatus === 'ingested' || (!liveJob && item.alreadyProcessed));
    const lastErrorCode = !isUnpacking && !isProcessed && liveJob?.status === 'failed' ? liveJob.errorCode : null;
    const lastErrorDetail = !isUnpacking && !isProcessed && liveJob?.status === 'failed' ? liveJob.errorDetail : null;
    return {
      ...item,
      liveJob,
      liveStatus,
      isUnpacking,
      isProcessed,
      lastErrorCode,
      lastErrorDetail
    };
  });
});

const unprocessedStagingItems = computed(() =>
  liveStagingItems.value.filter((item) => !item.isProcessed && !item.isUnpacking)
);

const pendingScanCount = computed(
  () => unprocessedStagingItems.value.length + liveManualItems.value.filter(item => !item.isProcessed && !item.isUnpacking).length
);

const unpackedCount = computed(() => {
  const latestByKey = new Map<string, UpstreamUnpackJobView>();
  for (const job of jobs.value) {
    const key =
      job.stagingTaskId != null
        ? `task:${job.stagingTaskId}`
        : `path:${normalizeArchivePathKey(job.sourceArchivePath)}`;
    const prev = latestByKey.get(key);
    if (!prev || job.id > prev.id) {
      latestByKey.set(key, job);
    }
  }
  // Scanned receipts can outlive the 200 most recent jobs. Ingested archives are history.
  const ready = new Set<number>();
  for (const job of latestByKey.values()) if (job.status === 'unpacked') ready.add(job.id);
  for (const item of [...liveStagingItems.value, ...liveManualItems.value]) {
    if (!item.liveJob && item.liveStatus === 'unpacked' && item.existingJobId != null) ready.add(item.existingJobId);
  }
  // A full history page can omit older waiting jobs. The shared badge may lag newer local receipts.
  return jobs.value.length >= 200 && sharedAdmissionPipelineState.hasSummary
    ? Math.max(ready.size, sharedAdmissionPipelineState.unpackedReadyCount)
    : ready.size;
});

async function ensureManualCreatorOptionsLoaded() {
  if (creatorOptionsLoaded.value || loadingCreatorOptions.value) return;
  loadingCreatorOptions.value = true;
  try {
    const res = await fetchUpstreamOverview();
    if (unmounted) return;
    const seen = new Map<number, string>();
    for (const item of res.items) {
      if (!seen.has(item.creatorId)) {
        seen.set(item.creatorId, item.creatorName);
      }
    }
    creatorOptions.value = [...seen.entries()].map(([creatorId, creatorName]) => ({ creatorId, creatorName }));
    creatorOptionsLoaded.value = true;
  } catch {
    // Best-effort lazy fetch; inferred creators remain selectable via mergedCreatorOptions.
  } finally {
    if (!unmounted) {
      loadingCreatorOptions.value = false;
    }
  }
}

watch(
  () => liveManualItems.value.length,
  (count) => {
    if (count > 0 && !creatorOptionsLoaded.value) {
      void ensureManualCreatorOptionsLoaded();
    }
  }
);

let scanRequestSeq = 0;

function clearInboxResults() {
  scanResult.value = null;
  scanWarning.value = '';
  validation.value = null;
  manualCacheResetToken.value++;
}

function matchesInboxRoot(root: string) {
  if (root === settings.value?.unpackInboxRoot) return true;
  scanRequestSeq++;
  clearInboxResults();
  scanWarning.value = '原始包目录已变化，请刷新状态后重新扫描。';
  return false;
}

function acceptInboxScan(scanned: UpstreamUnpackScanResult, skipManualCandidateReset = false) {
  if (!matchesInboxRoot(scanned.unpackInboxRoot)) return false;
  scanResult.value = scanned;
  if (!skipManualCandidateReset || scanWarning.value) manualCacheResetToken.value++;
  scanWarning.value = '';
  return true;
}

async function readInboxQuietly() {
  const seq = ++scanRequestSeq;
  const scanned = await scanUpstreamUnpackInbox().catch(() => null);
  return { seq, scanned };
}

async function refreshAll(options?: { preserveMessages?: boolean; skipManualCandidateReset?: boolean }) {
  const preserveMessages = Boolean(
    options && typeof options === 'object' && 'preserveMessages' in options && options.preserveMessages
  );
  const skipManualCandidateReset = Boolean(
    options && typeof options === 'object' && 'skipManualCandidateReset' in options && options.skipManualCandidateReset
  );
  const seq = ++refreshSeq;
  // A late response cannot acknowledge changes made in another tab during this read.
  readVersion = pipelineVersion.value;
  const current = () => !unmounted && seq === refreshSeq && readVersion === pipelineVersion.value;
  const historyRequest = ++historySeq;
  invalidateCleanupRead();
  const scanAtStart = scanRequestSeq;
  const shouldRefreshScan = scanResult.value !== null;
  const settingsAtStart = settings.value;
  loading.value = true;
  if (!preserveMessages) {
    error.value = '';
  }
  try {
    const [batchRes, deliveryRes, settingsRes, passwordRes, jobsRes, sourcesRes, refreshedScan] = await Promise.all([
      fetchUpstreamStagingBatches(),
      fetchUpstreamDeliveries(),
      fetchUpstreamUnpackSettings(),
      fetchUpstreamUnpackPasswords(),
      fetchUpstreamUnpackJobs({ limit: 200, includeCleanupFailures: true }),
      typeof fetchUpstreamSources === 'function'
        ? fetchUpstreamSources().catch(() => ({ sources: [] }))
        : Promise.resolve({ sources: [] }),
      shouldRefreshScan ? readInboxQuietly() : null
    ]);
    if (!current()) return;
    refreshWarning.value = '';
    receiptWarning.value = '';
    batches.value = batchRes.batches;
    deliveries.value = deliveryRes.deliveries;
    // A settings save can finish while this refresh is waiting on the previous inbox.
    const settingsUnchanged = settings.value === settingsAtStart;
    if (settingsUnchanged) {
      if (settingsAtStart && settingsAtStart.unpackInboxRoot !== settingsRes.unpackInboxRoot) clearInboxResults();
      settings.value = settingsRes;
    }
    passwords.value = passwordRes.items;
    if (historyRequest === historySeq) {
      jobs.value = jobsRes.jobs;
      acceptCleanupPage(jobsRes.cleanupFailures);
    }
    if (sourcesRes && Array.isArray(sourcesRes.sources)) {
      registeredSources.value = sourcesRes.sources.map((s) => s.source);
    }
    initialLoaded.value = true;

    // b2 polish #1: auto-scan inbox silently when active batches have staged/downloaded packages ready
    let scan = refreshedScan;
    if (!shouldRefreshScan && settingsUnchanged && scanAtStart === scanRequestSeq) {
      const hasStagedOrDownloadedActiveBatch = batchRes.batches.some(
        (b) =>
          b.status !== 'completed' &&
          b.status !== 'cancelled' &&
          b.counts.staged + b.counts.downloaded > 0
      );
      const hasInboxRoot = Boolean(settingsRes?.unpackInboxRoot && settingsRes.unpackInboxRoot.trim().length > 0);
      if (hasStagedOrDownloadedActiveBatch && hasInboxRoot) {
        scan = await readInboxQuietly();
      }
    }
    // Compare both responses together. Another tab may have changed the inbox.
    if (scan && current() && scan.seq === scanRequestSeq) {
      if (scan.scanned) acceptInboxScan(scan.scanned, skipManualCandidateReset);
        else scanWarning.value = staleScanMessage;
    }
  } catch (err) {
    if (current()) {
      // Leave accepted receipts visible but do not submit an old binding.
      if (shouldRefreshScan && scanRequestSeq === scanAtStart + 1) scanWarning.value = staleScanMessage;
      if (preserveMessages) refreshWarning.value = '操作后的状态未更新，请刷新状态后再继续。';
      else error.value = formatError(err);
    }
  } finally {
    if (!unmounted && seq === refreshSeq) loading.value = false;
  }
}

// The extension reports to the server, outside this page. On return read just
// the batch receipts, leaving scans, manual bindings and open dialogs alone.
async function checkPluginReceipts() {
  if (checkingReceipts || unmounted || !routeCurrent.value || document.hidden ||
      loading.value || working.value || showEnvModal.value || showDeliveryCacheModal.value ||
      !batches.value.some(batch => batch.counts.pending || batch.counts.claimed)) return;
  const seq = refreshSeq;
  checkingReceipts = true;
  try {
    const { batches: next } = await fetchUpstreamStagingBatches();
    if (unmounted || !routeCurrent.value || seq !== refreshSeq || working.value || readVersion !== pipelineVersion.value) return;
    receiptWarning.value = '';
    const changed = next.length !== batches.value.length || next.some((b, i) => {
      const old = batches.value[i];
      return !old || old.id !== b.id || old.status !== b.status || old.updatedAt !== b.updatedAt || old.cancelVersion !== b.cancelVersion ||
        JSON.stringify(old.counts) !== JSON.stringify(b.counts);
    });
    if (changed) {
      batches.value = next;
      emitRadarChanged('plugin_receipts');
    }
  } catch {
    if (!unmounted && seq === refreshSeq) receiptWarning.value = '转存助手回执未更新，请刷新状态。';
  } finally {
    checkingReceipts = false;
  }
}

function formatRetryResultNotice(res: RetryUpstreamStagingTasksResult, releaseStuckClaims: boolean): string {
  const retriedCount = res.retriedCount ?? 0;
  const releasedCount = res.releasedStuckClaimCount ?? 0;
  const retriedFailedCount = res.retriedFailedCount ?? Math.max(0, retriedCount - releasedCount);
  const skippedClaimed = res.skippedClaimedCount ?? 0;
  const skippedIntent = res.skippedUnresolvedIntentCount ?? 0;
  const skippedConflict = res.skippedConflictCount ?? 0;
  const skippedPostStaging = res.skippedPostStagingCount ?? 0;
  const cancelledStale = res.cancelledStaleCount ?? 0;

  const skippedParts: string[] = [];
  if (cancelledStale > 0 && retriedCount > 0) {
    skippedParts.push(`自动取消 ${cancelledStale} 条已失效/已满足任务`);
  }
  if (skippedClaimed > 0) {
    skippedParts.push(
      releaseStuckClaims
        ? `保留 ${skippedClaimed} 条租约未过期的插件领取中任务`
        : `保留 ${skippedClaimed} 条插件领取中任务`
    );
  }
  if (skippedIntent > 0) {
    skippedParts.push(`保留 ${skippedIntent} 条含未决云端转存意图任务（未清除租约与外部转存证据）`);
  }
  if (skippedPostStaging > 0) {
    skippedParts.push(`保留 ${skippedPostStaging} 条已转存或待人工复核任务（受保护未重置）`);
  }
  if (skippedConflict > 0) {
    skippedParts.push(`跳过 ${skippedConflict} 条已有活跃任务的冲突项`);
  }

  let head: string;
  if (releaseStuckClaims) {
    if (releasedCount > 0 && retriedFailedCount > 0) {
      head = `已释放 ${releasedCount} 条已过期卡住任务并重置 ${retriedFailedCount} 条失败任务为待转存`;
    } else if (releasedCount > 0) {
      head = `已释放 ${releasedCount} 条已过期卡住任务为待转存`;
    } else if (retriedCount > 0) {
      head = `已重置 ${retriedCount} 条可重试失败任务为待转存`;
    } else if (cancelledStale > 0) {
      head = `已自动取消 ${cancelledStale} 条已失效或已满足的过时任务`;
    } else {
      head = '未释放或重置任何任务（0 条符合条件）';
    }
  } else if (retriedCount > 0) {
    head = `已重置 ${retriedCount} 条可重试失败任务为待转存`;
  } else if (cancelledStale > 0) {
    head = `已自动取消 ${cancelledStale} 条已失效或已满足的过时任务`;
  } else {
    head = '未重置任何任务（0 条可安全重试）';
  }

  if (skippedParts.length > 0) {
    return `${head}；已${skippedParts.join('，')}。`;
  }
  return `${head}。`;
}

function formatCancelBatchNotice(batchId: string, res: CancelUpstreamStagingBatchResult): string {
  const cancelledCount = res.cancelledTaskCount ?? res.cancelledCount ?? 0;
  const skippedClaimed = res.skippedClaimedCount ?? 0;
  const skippedIntent = res.skippedUnresolvedIntentCount ?? 0;
  const skippedNeedsReview = res.skippedNeedsReviewCount ?? 0;
  const skippedUnpacked = res.skippedUnpackedCount ?? 0;
  const skippedIngested = res.skippedIngestedCount ?? 0;

  const preservedParts: string[] = [];
  if (skippedClaimed > 0) {
    preservedParts.push(`保留 ${skippedClaimed} 条插件领取中任务（未清除租约）`);
  }
  if (skippedIntent > 0) {
    preservedParts.push(`保留 ${skippedIntent} 条含未决云端转存意图任务（未清除租约与证据，未撤回外部云端操作）`);
  }
  if (skippedNeedsReview > 0) {
    preservedParts.push(`保留 ${skippedNeedsReview} 条等待区发布待复核任务（需恢复复验后再处理）`);
  }
  if (skippedUnpacked > 0) {
    preservedParts.push(`保留 ${skippedUnpacked} 条已解包任务`);
  }
  if (skippedIngested > 0) {
    preservedParts.push(`保留 ${skippedIngested} 条已入库任务`);
  }

  if (preservedParts.length === 0) {
    return `已取消批次 ${batchId}（共取消 ${cancelledCount} 条未完成任务）。`;
  }

  if (skippedClaimed > 0 || skippedIntent > 0 || skippedNeedsReview > 0) {
    if (cancelledCount > 0) {
      return `已取消批次 ${batchId} 中的 ${cancelledCount} 条可取消任务；批次未整体标记为已取消，已${preservedParts.join('，')}。`;
    }
    return `批次 ${batchId} 未取消任何任务（0 条可直接取消），批次未标记为已取消：已${preservedParts.join('，')}。`;
  }

  if (res.batch?.status === 'completed') {
    return `批次 ${batchId} 已取消 ${cancelledCount} 条未完成任务，已${preservedParts.join('，')}，批次已转为已完成。`;
  }
  return `批次 ${batchId} 已取消 ${cancelledCount} 条未解包任务，已${preservedParts.join('，')}。`;
}

async function handleRetryBatch(batchId: string) {
  if (working.value) return;
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await retryUpstreamStagingTasks({ batchId });
    if (unmounted) return;
    notice.value = formatRetryResultNotice(res, false);
    await refreshAll({ preserveMessages: true });
    emitRadarChanged();
  } catch (err) {
    if (!unmounted) {
      error.value = formatError(err);
    }
  } finally {
    if (!unmounted) {
      working.value = false;
    }
  }
}

async function handleReleaseStuckBatch(batchId: string) {
  if (working.value) return;
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await retryUpstreamStagingTasks({ batchId, releaseStuckClaims: true });
    if (unmounted) return;
    notice.value = formatRetryResultNotice(res, true);
    await refreshAll({ preserveMessages: true });
    emitRadarChanged();
  } catch (err) {
    if (!unmounted) {
      error.value = formatError(err);
    }
  } finally {
    if (!unmounted) {
      working.value = false;
    }
  }
}

// Bind the decision to the rows on the clicked card, before opening a confirmation.
function taskSelection(tasks: UpstreamStagingAttentionTask[]): UpstreamStagingTaskSelection {
  const expectedTasks: UpstreamStagingTaskSelection['expectedTasks'] = {};
  for (const { taskId, status, attemptCount, intentAt, updatedAt, failureStage } of tasks) {
    expectedTasks[taskId] = { status, attemptCount, intentAt: intentAt ?? null, updatedAt, failureStage };
  }
  return { taskIds: tasks.map(task => task.taskId), expectedTasks };
}

async function handleSelectionError(err: unknown) {
  if (unmounted) return;
  error.value = formatError(err);
  if (err instanceof RequestError && (err.status === 409 || err.status === 404)) {
    await refreshAll({ preserveMessages: true });
  }
}

async function handleCancelBatch(targetBatch: UpstreamStagingBatchView) {
  if (working.value) return;
  const { id: batchId, cancelVersion } = targetBatch;
  if (!cancelVersion) {
    notice.value = '';
    error.value = '页面缺少批次核对信息，未取消任务。请刷新页面后重新核对并确认。';
    return;
  }
  const stagedOrDownloaded = transferredCancellationCount(targetBatch);
  if (stagedOrDownloaded > 0 && typeof window !== 'undefined' && typeof window.confirm === 'function') {
    const confirmed = window.confirm(
      `批次 ${batchId} 包含 ${stagedOrDownloaded} 条已暂存/已下载任务（含转存后失败项）。取消后不会删除百度网盘已转存文件或本地已下载压缩包，对应条目将重新回到追更雷达。插件领取中、转存意图未决、等待区待复核及已解包/已入库任务将保留。确认继续取消吗？`
    );
    if (!confirmed) return;
  }
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await cancelUpstreamStagingBatch(batchId, cancelVersion);
    if (unmounted) return;
    notice.value = formatCancelBatchNotice(batchId, res);
    await refreshAll({ preserveMessages: true });
    emitRadarChanged();
  } catch (err) {
    await handleSelectionError(err);
  } finally {
    if (!unmounted) {
      working.value = false;
    }
  }
}

async function handleCancelTask(task: UpstreamStagingAttentionTask) {
  if (working.value || task.status === 'claimed' || task.hasUnresolvedSaveIntent || task.failureStage === 'publish_review') return;
  const selection = taskSelection([task]);
  if (task.failureStage === 'after_transfer' &&
      !window.confirm('此项已转存。移出批次不会删除网盘或本地文件，对应条目将回到追更雷达。确认移出吗？')) return;
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await cancelUpstreamStagingTasks(selection);
    if (unmounted) return;
    notice.value = `已移出 ${res.cancelledCount} 条任务。`;
    await refreshAll({ preserveMessages: true });
    emitRadarChanged('staging-task-cancelled');
  } catch (err) {
    await handleSelectionError(err);
  } finally {
    if (!unmounted) {
      working.value = false;
    }
  }
}

async function handleResolveIntentTasks(payload: { tasks: UpstreamStagingAttentionTask[]; resolution: UnresolvedIntentResolution }) {
  if (working.value || !payload.tasks.length || payload.tasks.some(task => !task.hasUnresolvedSaveIntent)) return;
  const { resolution } = payload;
  const { taskIds, expectedTasks } = taskSelection(payload.tasks);
  const targetDesc = taskIds.length === 1 ? `任务 #${taskIds[0]}` : `这 ${taskIds.length} 条任务`;
  const confirmPrompt =
    resolution === 'mark_staged'
      ? `确认您已在百度网盘核实${targetDesc}对应的压缩包已成功转存？确认后将标为「已暂存」并保留原转存意图证据，随后可直接下载并安全解包。`
      : resolution === 'confirm_not_saved_requeue'
        ? `确认您已在百度网盘核实${targetDesc}并未成功转存？确认后将清除旧转存意图并重排为待转存，由插件重新尝试转存。`
        : `确认您已在百度网盘核实${targetDesc}并未成功转存并要移出本批？确认后将保留原意图审计记录并将任务标记为已取消，条目将返回追更雷达。`;
  if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(confirmPrompt)) {
    return;
  }
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await resolveUpstreamStagingIntentTasks({ taskIds, expectedTasks, resolution });
    if (unmounted) return;
    const countLabel = taskIds.length === 1 ? `任务 #${taskIds[0]}` : `${res.resolvedCount} 条任务`;
    const skippedConflict = res.skippedConflictCount ?? 0;
    const conflictNotice = taskIds.length > 1 && res.resolvedCount > 0 && skippedConflict > 0
      ? `另跳过 ${skippedConflict} 条冲突项（对应条目已有其他活跃任务）。`
      : '';
    if (skippedConflict > 0 && res.resolvedCount === 0) {
      notice.value = `${targetDesc}未执行处置：对应条目已在其他活跃批次存在进行中任务（跳过 ${skippedConflict} 条冲突项）。`;
    } else if (resolution === 'mark_staged') {
      notice.value = `已人工核对并将${countLabel}标为已暂存（保留原转存意图证据），随后可直接下载并安全解包。${conflictNotice}`;
    } else if (resolution === 'confirm_not_saved_requeue') {
      notice.value = `已确认未转存并将${countLabel}重排为待转存。${conflictNotice}`;
    } else {
      notice.value = `已确认未转存并将${countLabel}移出本批（保留原意图审计记录），批次状态与追更红点已同步更新。`;
    }
    await refreshAll({ preserveMessages: true });
    emitRadarChanged('staging-intent-resolved');
  } catch (err) {
    await handleSelectionError(err);
  } finally {
    if (!unmounted) {
      working.value = false;
    }
  }
}

async function handleInvalidateDelivery(subscriptionId: number) {
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    await invalidateUpstreamDelivery(subscriptionId);
    notice.value = '已将该合集的网盘分享缓存标记为失效，下次转存将回源刷新链接。';
    await refreshAll({ preserveMessages: true });
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

async function handleScanInbox() {
  if (working.value || !initialLoaded.value) return;
  const seq = ++scanRequestSeq;
  const historyRequest = historySeq;
  invalidateCleanupRead();
  working.value = true;
  scanning.value = true;
  error.value = '';
  notice.value = '';
  try {
    const [scanned, jobsRes] = await Promise.all([
      scanUpstreamUnpackInbox(),
      fetchUpstreamUnpackJobs({ limit: 200, includeCleanupFailures: true }).catch(() => null)
    ]);
    if (unmounted || seq !== scanRequestSeq) return;
    if (!acceptInboxScan(scanned)) return;
    if (historyRequest === historySeq) {
      if (jobsRes) {
        // Only a usable receipt supersedes a still-pending history read.
        historySeq++;
        jobs.value = jobsRes.jobs;
        acceptCleanupPage(jobsRes.cleanupFailures);
      } else {
        scanWarning.value = '扫描已完成，解包记录未能更新，请刷新状态后核对。';
      }
    }
    const ambiguousCount = scanned.manualItems.filter((item) => item.ambiguousTarget).length;
    notice.value =
      `扫描完成：匹配批次包 ${scanned.stagingItems.length} 个，手工放入包 ${scanned.manualItems.length} 个` +
      (ambiguousCount > 0 ? `（含 ${ambiguousCount} 个同号/同名冲突包，已阻断自动匹配）` : '') +
      '。';
  } catch (err) {
    if (!unmounted && seq === scanRequestSeq) {
      error.value = formatError(err);
      if (scanResult.value) scanWarning.value = staleScanMessage;
    }
  } finally {
    if (!unmounted) {
      scanning.value = false;
      working.value = false;
    }
  }
}

function acceptUnpackReceipt(job: UpstreamUnpackJobView) {
  // The job is the authoritative per-item receipt. Reconcile the full list only once at the end.
  if (job?.sourceArchivePath) jobs.value = [job, ...jobs.value.filter(previous => previous.id !== job.id)].slice(0, 200);
  if (job?.status === 'failed') throw new Error(formatJobFailureReason(job.errorCode, job.errorDetail));
  if (job?.status !== 'unpacked' && job?.status !== 'ingested') {
    throw new Error('未收到解包完成回执，请刷新状态并核对解包记录。');
  }
  // A batch may outlive the 200-row job history. Keep confirmed successes on the
  // current scan as well, in case the final disk refresh fails.
  if (job.stagingTaskId != null) {
    const scanned = scanResult.value?.stagingItems.find(item => item.stagingTaskId === job.stagingTaskId &&
      normalizeArchivePathKey(item.archivePath) === normalizeArchivePathKey(job.sourceArchivePath));
    if (scanned) {
      scanned.alreadyProcessed = true;
      scanned.existingJobId = job.id;
      scanned.existingJobStatus = job.status;
    }
  }
}

async function handleUnpackSingleStaging(item: LiveStagingArchiveItem) {
  if (working.value || item.isUnpacking || item.isProcessed) return;
  working.value = true;
  activeUnpackingTaskId.value = item.stagingTaskId;
  activeUnpackingArchivePath.value = item.archivePath;
  error.value = '';
  notice.value = '';
  try {
    const res = await executeUpstreamUnpackItem({
      mode: 'staging',
      stagingTaskId: item.stagingTaskId,
      archivePath: item.archivePath
    });
    if (unmounted) return;
    acceptUnpackReceipt(res.job);
    notice.value = `解包完成：已安全移入等待区 ${res.job.waitingParentName}/${res.job.waitingWorkDirName}`;
  } catch (err) {
    if (!unmounted) error.value = formatError(err);
  } finally {
    if (!unmounted) await refreshAll({ preserveMessages: true });
    if (!unmounted) emitRadarChanged('unpack_receipt');
    activeUnpackingTaskId.value = null;
    activeUnpackingArchivePath.value = null;
    working.value = false;
  }
}

async function handleUnpackAllStaging(targets: LiveStagingArchiveItem[]) {
  if (working.value || !targets.length) return;
  const counts = new Map<string, number>();
  for (const item of targets) {
    if (!item.batchId?.trim() || item.isUnpacking || item.isProcessed) return;
    counts.set(item.batchId, (counts.get(item.batchId) ?? 0) + 1);
  }
  if (counts.size > 1) {
    const scope = Array.from(counts, ([id, n]) => `${id} · ${n} 个`).join('\n');
    if (!window.confirm(`确认解包全部 ${counts.size} 批，共 ${targets.length} 个？\n${scope}\n只处理上述批次包，手工放入包需单独确认。`)) return;
  }

  working.value = true;
  error.value = '';
  notice.value = '';

  let succeededCount = 0;
  let failedCount = 0;
  let stoppedEarly = false;
  const failedDetails: string[] = [];

  batchUnpackProgress.value = {
    active: true,
    batchId: targets[0]!.batchId,
    currentIndex: 0,
    total: targets.length,
    currentCreatorName: '',
    currentArchiveName: '',
    succeededCount: 0,
    failedCount: 0,
    stopRequested: false
  };

  try {
    for (let i = 0; i < targets.length; i += 1) {
      if (batchUnpackProgress.value?.stopRequested || unmounted) {
        stoppedEarly = true;
        break;
      }
      const item = targets[i]!;
      batchUnpackProgress.value = {
        active: true,
        batchId: item.batchId,
        currentIndex: i + 1,
        total: targets.length,
        currentCreatorName: item.creatorName,
        currentArchiveName: item.archiveName,
        succeededCount,
        failedCount,
        stopRequested: batchUnpackProgress.value?.stopRequested ?? false
      };
      activeUnpackingTaskId.value = item.stagingTaskId;
      activeUnpackingArchivePath.value = item.archivePath;
      notice.value = formatBatchProgressMessage(batchUnpackProgress.value);

      try {
        const res = await executeUpstreamUnpackItem({
          mode: 'staging',
          stagingTaskId: item.stagingTaskId,
          archivePath: item.archivePath
        });
        if (unmounted) break;
        acceptUnpackReceipt(res.job);
        succeededCount += 1;
      } catch (err) {
        failedCount += 1;
        failedDetails.push(`${item.creatorName} ${item.archiveName}: ${formatError(err)}`);
      } finally {
        activeUnpackingTaskId.value = null;
        activeUnpackingArchivePath.value = null;
      }

      if (unmounted) break;

      if (batchUnpackProgress.value) {
        batchUnpackProgress.value = {
          ...batchUnpackProgress.value,
          succeededCount,
          failedCount
        };
        notice.value = formatBatchProgressMessage(batchUnpackProgress.value);
      }

      if (batchUnpackProgress.value?.stopRequested) {
        stoppedEarly = true;
        break;
      }
    }

    if (!unmounted) {
      const processed = succeededCount + failedCount;
      batchUnpackProgress.value = null;
      notice.value = stoppedEarly
        ? `已停止后续解包：已处理 ${processed} / ${targets.length} 个（成功 ${succeededCount} · 失败 ${failedCount}）。`
        : `批量解包结束：共处理 ${targets.length} 个（成功 ${succeededCount} · 失败 ${failedCount}）。`;
      if (failedDetails.length > 0) {
        const preview = failedDetails.slice(0, 3).join('；');
        error.value = `部分解包失败（${failedDetails.length} 个）：${preview}${failedDetails.length > 3 ? '…' : ''}`;
      }
      if (processed > 0) {
        await refreshAll({ preserveMessages: true, skipManualCandidateReset: true });
        if (!unmounted) emitRadarChanged('batch_unpack_finished');
      }
    }
  } finally {
    activeUnpackingTaskId.value = null;
    activeUnpackingArchivePath.value = null;
    batchUnpackProgress.value = null;
    working.value = false;
  }
}

async function handleUnpackManual(payload: {
  item: LiveManualArchiveItem;
  source: string;
  creatorId: number;
  entryId?: number;
}) {
  const { item, source, creatorId, entryId } = payload;
  if (!creatorId || working.value || manualReadBlocked.value || item.isUnpacking || item.isProcessed) return;
  working.value = true;
  activeUnpackingArchivePath.value = item.archivePath;
  error.value = '';
  notice.value = '';
  try {
    const res = await executeUpstreamUnpackItem({
      mode: 'manual',
      archivePath: item.archivePath,
      source,
      creatorId,
      ...(entryId && Number.isFinite(entryId) && entryId > 0 ? { entryId } : {})
    });
    if (unmounted) return;
    acceptUnpackReceipt(res.job);
    notice.value = `手工绑定解包完成：已移入等待区 ${res.job.waitingParentName}/${res.job.waitingWorkDirName}`;
  } catch (err) {
    if (!unmounted) error.value = formatError(err);
  } finally {
    if (!unmounted) await refreshAll({ preserveMessages: true });
    if (!unmounted) emitRadarChanged('unpack_receipt');
    activeUnpackingArchivePath.value = null;
    working.value = false;
  }
}

async function handleRetryCleanup(jobId: number) {
  if (working.value) return;
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await retryUpstreamUnpackCleanup(jobId);
    if (unmounted) return;
    if (onlyProcessingCleanupFailed(res.job)) {
      notice.value = `原包已处理，工作目录清理仍失败。${res.job.cleanupError ?? ''}`;
    } else if (res.job.cleanupOutcome === 'already_absent') {
      notice.value = `解包记录 #${jobId} 原压缩包已不存在，已归档回收记录（未触发删除）。`;
    } else if (res.job.cleanupOutcome === 'manual_acknowledged') {
      notice.value = `解包记录 #${jobId} 已标记为手工处理完成。`;
    } else if (res.job.cleanupStatus === 'recycled') {
      notice.value = `解包记录 #${jobId} 原压缩包已送入回收站。`;
    } else {
      notice.value = `原压缩包回收仍失败：${res.job.cleanupError ?? '未知错误'}`;
    }
    await refreshAll({ preserveMessages: true });
    emitRadarChanged();
  } catch (err) {
    if (!unmounted) {
      error.value = formatError(err);
    }
  } finally {
    if (!unmounted) {
      working.value = false;
    }
  }
}

async function handleAcknowledgeCleanup(jobId: number) {
  if (working.value) return;
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    await acknowledgeUpstreamCleanupFailure(jobId);
    if (unmounted) return;
    notice.value = `解包记录 #${jobId} 已确认手工处理完成，回收失败告警已关闭（未操作任何磁盘文件）。`;
    await refreshAll({ preserveMessages: true });
    emitRadarChanged('cleanup-acknowledged');
  } catch (err) {
    if (!unmounted) {
      error.value = formatError(err);
    }
  } finally {
    if (!unmounted) {
      working.value = false;
    }
  }
}

async function handleDismissStaleJob(jobId: number) {
  if (working.value) return;
  const targetJob = jobs.value.find((j) => j.id === jobId);
  const label = targetJob?.waitingWorkDirName || targetJob?.sourceArchiveName || `#${jobId}`;
  if (
    typeof window !== 'undefined' &&
    typeof window.confirm === 'function' &&
    !window.confirm(
      `确认将解包记录 #${jobId}（${label}）归档为失效记录？\n\n仅当对应等待区目录已手工移走、清理或通过纯本地入库收录时执行此操作；归档后不再自动核销追更雷达或触发原包回收（不会删除任何磁盘文件）。`
    )
  ) {
    return;
  }
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    await dismissStaleUpstreamUnpackJob(jobId);
    if (unmounted) return;
    notice.value = `已归档失效解包记录 #${jobId}，本地入库角标与批次状态已同步更新（未删除磁盘文件）。`;
    await refreshAll({ preserveMessages: true });
    emitRadarChanged('stale-unpack-dismissed');
  } catch (err) {
    if (!unmounted) {
      error.value = formatError(err);
    }
  } finally {
    if (!unmounted) {
      working.value = false;
    }
  }
}

async function validateCurrentInbox() {
  validation.value = null;
  const result = await validateUpstreamUnpackEnv();
  if (matchesInboxRoot(result.paths.unpackInboxRoot.path)) validation.value = result;
  else error.value = scanWarning.value;
}

async function handleSaveSettings(payload: { unpackInboxRoot: string; fileStableSeconds: number }) {
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const saved = await saveUpstreamUnpackSettings(payload);
    if (saved.unpackInboxRoot !== settings.value?.unpackInboxRoot) {
      scanRequestSeq++;
      clearInboxResults();
    }
    settings.value = saved;
    notice.value = '原始压缩包区配置已保存并通过四区拓扑校验。';
    await validateCurrentInbox();
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

async function handleValidateEnv() {
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    await validateCurrentInbox();
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

async function handleAddPassword(payload: { source: string; label: string; password: string }) {
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    await addUpstreamUnpackPassword(payload);
    notice.value = '解压密码已加密写入密码本（页面永不回显明文）。';
    await refreshAll({ preserveMessages: true });
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

async function handleRemovePassword(id: string) {
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    await removeUpstreamUnpackPassword(id);
    notice.value = '已移除该密码条目。';
    await refreshAll({ preserveMessages: true });
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

// Guardrail 3: KeepAlive keeps serial unpack alive across /creator-admission/* tabs;
// only warn when leaving the /creator-admission shell completely while batch unpacking is active.
// Component-level leave guards are suspended when KeepAlive switches to a sibling tab.
const removeQueueGuard = useRouter().beforeEach((to) => {
  if (!batchUnpackProgress.value?.active) return true;
  if (authStore.ready && !authStore.canAccessSettings) {
    requestStopBatchUnpack();
    return true;
  }
  if (to.matched.some((record) => record.name === 'creator-admission')) return true;
  if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
    if (!window.confirm('批量解包正在进行中，离开「博主入库」页面将在当前文件完成后停止后续解包。确认离开吗？')) return false;
    // A lazy target can take longer to load than the current archive takes to finish.
    requestStopBatchUnpack();
  }
  return true;
});

onMounted(() => {
  if (typeof document !== 'undefined') {
    window.addEventListener('focus', checkPluginReceipts);
    document.addEventListener('visibilitychange', checkPluginReceipts);
  }
  void refreshAll();
});

watch(
  [routeCurrent, pipelineVersion, loading, working, showEnvModal, showDeliveryCacheModal],
  ([active, version, ...blocked]) => {
    if (active && version !== readVersion && !blocked.some(Boolean)) void refreshAll({ preserveMessages: true });
  }
);

onActivated(() => {
  if (initialLoaded.value && readVersion === pipelineVersion.value) {
    void checkPluginReceipts();
  }
});

onDeactivated(() => {
  invalidateCleanupRead();
});

onBeforeUnmount(() => {
  removeQueueGuard();
  unmounted = true;
  if (typeof document !== 'undefined') {
    window.removeEventListener('focus', checkPluginReceipts);
    document.removeEventListener('visibilitychange', checkPluginReceipts);
  }
  if (batchUnpackProgress.value?.active) {
    batchUnpackProgress.value = {
      ...batchUnpackProgress.value,
      stopRequested: true
    };
  }
});

defineExpose({ refreshAll });
</script>
