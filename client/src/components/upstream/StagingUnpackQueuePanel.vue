<template>
  <section class="space-y-4" data-test="staging-panel-unpack">
    <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg/50 px-3 py-2.5 text-xs">
      <div class="space-y-0.5">
        <div class="font-semibold" data-test="unpack-queue-summary">
          <span v-if="scanning">正在扫描原始包区…</span>
          <span v-else-if="!scanResult">原始包区尚未扫描</span>
          <span v-else-if="!scanResult.exists">原始包目录尚未创建</span>
          <span v-else-if="!liveStagingItems.length && !liveManualItems.length">已扫描，未发现可解包文件</span>
          <span v-else>待解 {{ pendingScanCount }}</span>
          <span v-if="pendingScanCount > unprocessedStagingItems.length">（含 {{ pendingScanCount - unprocessedStagingItems.length }} 个手工包，需单独处理）</span>
          <span v-if="unpackingCount"> · 解包中 {{ unpackingCount }}</span>
          <span v-if="unpackedCount"> · 已解包待入库 {{ unpackedCount }}</span>
        </div>
        <div class="text-muted">
          原始包区：<code class="break-all">{{ settings?.unpackInboxRoot || '未配置' }}</code>
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="btn-primary text-xs"
          :disabled="working || !settings"
          data-test="unpack-scan-btn"
          @click="$emit('scan-inbox')"
        >
          {{ scanning ? '扫描原始包区中...' : '扫描原始包区' }}
        </button>
        <RouterLink
          v-if="unpackedCount > 0"
          :to="{ name: 'local-admission-workspace', query: { from: 'unpack' } }"
          class="btn-ghost text-xs no-underline"
          data-test="goto-local-admission-link"
        >
          前往本地入库 ↗
        </RouterLink>
      </div>
    </div>

    <!-- Scanned Staging Archives -->
    <div v-if="scanResult" class="space-y-3">
      <div class="space-y-1.5">
        <div class="text-xs font-semibold">
          批次包（待解 {{ unprocessedStagingItems.length }} / 共 {{ liveStagingItems.length }}）
        </div>
        <div v-if="liveStagingItems.length === 0" class="rounded border border-border bg-bg/30 p-3 text-xs text-muted">
          未扫描到匹配的批次原始包。将网盘客户端批次目录下载到原始包区后点击「扫描原始包区」。
        </div>
        <div
          v-for="item in liveStagingItems"
          :key="item.archivePath"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg/40 px-3 py-2 text-xs"
          :data-test="`scan-staging-row-${item.stagingTaskId}`"
        >
          <div class="min-w-0 flex-1 space-y-0.5">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-[0.68rem]">{{ item.source }}</span>
              <span class="font-medium">{{ item.creatorName }}</span>
              <span class="font-mono text-muted">{{ item.archiveName }} ({{ item.magicFormat }})</span>
              <span class="text-muted">{{ formatArchiveBytes(item.size) }}</span>
            </div>
            <div class="truncate text-[0.72rem] text-muted">
              批次 {{ item.batchId }} · {{ item.sourceOrder != null ? `NO.${String(item.sourceOrder).padStart(3, '0')} ` : '' }}{{ item.entryTitle }}
            </div>
            <div
              v-if="item.lastErrorCode || item.lastErrorDetail"
              class="break-words text-[0.72rem] text-red-600 dark:text-red-400"
              :data-test="`scan-staging-error-${item.stagingTaskId}`"
            >
              上次失败：{{ formatJobFailureReason(item.lastErrorCode, item.lastErrorDetail) }}
            </div>
          </div>
          <div class="flex items-center gap-2">
            <span
              v-if="item.isProcessed"
              class="text-emerald-700 dark:text-emerald-300"
              :data-test="`scan-staging-status-${item.stagingTaskId}`"
            >
              已处理 ({{ item.liveStatus || 'unpacked' }})
            </span>
            <button
              v-else
              type="button"
              class="btn-primary px-2.5 py-1 text-xs"
              :disabled="working || item.isUnpacking"
              :data-test="`unpack-staging-btn-${item.stagingTaskId}`"
              @click="$emit('unpack-single', item)"
            >
              {{ item.isUnpacking ? '解包中...' : '安全解包' }}
            </button>
          </div>
        </div>
      </div>

      <!-- Manual Drop Archives: Auto-expands ONLY when manual items are present -->
      <div v-if="liveManualItems.length > 0" class="space-y-1.5" data-test="manual-archives-section">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold">
          <span>手工放入的压缩包（按需绑定博主与作品，{{ liveManualItems.length }}）</span>
          <span v-if="loadingCreatorOptions" class="font-normal text-muted">加载博主列表中...</span>
        </div>
        <div
          v-for="item in liveManualItems"
          :key="item.archivePath"
          class="space-y-2 rounded-lg border p-3 text-xs"
          :class="
            item.ambiguousTarget
              ? 'border-amber-500/45 bg-amber-500/5'
              : 'border-border bg-bg/40'
          "
          data-test="scan-manual-row"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="font-mono font-semibold">{{ item.relativePath }}</span>
              <span class="rounded bg-surface-hover px-1.5 py-0.5 text-[0.68rem]">{{ item.magicFormat }}</span>
              <span class="text-muted">{{ formatArchiveBytes(item.size) }}</span>
              <span
                v-if="item.ambiguousTarget"
                class="rounded bg-amber-500/20 px-1.5 py-0.5 text-[0.68rem] font-semibold text-amber-800 dark:text-amber-200"
                data-test="scan-manual-ambiguous-badge"
              >
                同号/同名冲突 · 已阻断自动匹配
              </span>
            </div>
            <span v-if="item.isProcessed" class="text-emerald-700 dark:text-emerald-300" data-test="scan-manual-status">
              已处理 ({{ item.liveStatus || 'unpacked' }})
            </span>
            <span v-else-if="item.isUnpacking" class="text-amber-700 dark:text-amber-300" data-test="scan-manual-unpacking">
              解包中...
            </span>
          </div>
          <div
            v-if="item.ambiguousTarget"
            class="space-y-1 rounded border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[0.72rem] text-amber-900 dark:text-amber-200"
            role="status"
            data-test="scan-manual-ambiguous-warning"
          >
            <div>
              {{
                item.ambiguousReason ||
                '同批次存在多个暂存任务共用此文件名，已禁止自动按批次匹配与核销，请先核实压缩包内容后再手工处理。'
              }}
            </div>
            <div v-if="item.ambiguousTasks && item.ambiguousTasks.length > 0" class="text-[0.68rem] opacity-90">
              冲突任务：{{
                item.ambiguousTasks
                  .map(
                    (t) =>
                      `#${t.taskId} ${t.sourceOrder != null ? `NO.${String(t.sourceOrder).padStart(3, '0')} ` : ''}${t.entryTitle} (${t.stagingStatus})`
                  )
                  .join(' / ')
              }}
            </div>
          </div>
          <div
            v-if="item.lastErrorCode || item.lastErrorDetail"
            class="break-words text-[0.72rem] text-red-600 dark:text-red-400"
            data-test="scan-manual-error"
          >
            上次失败：{{ formatJobFailureReason(item.lastErrorCode, item.lastErrorDetail) }}
          </div>
          <div v-if="!item.isProcessed" class="flex flex-wrap items-center gap-2">
            <select
              v-model="manualBinding(item).source"
              class="rounded border border-border bg-bg px-2 py-1 text-xs"
              aria-label="来源"
              :disabled="working || item.isUnpacking"
              data-test="manual-source-select"
              @change="handleManualTargetChange(item)"
            >
              <option v-for="src in availableManualSources(item)" :key="src" :value="src">{{ src }}</option>
            </select>
            <select
              v-model.number="manualBinding(item).creatorId"
              class="rounded border border-border bg-bg px-2 py-1 text-xs"
              aria-label="规范博主"
              :disabled="working || item.isUnpacking"
              data-test="manual-creator-select"
              @change="handleManualTargetChange(item)"
            >
              <option :value="0">选择规范博主...</option>
              <option v-for="c in mergedCreatorOptions" :key="c.creatorId" :value="c.creatorId">
                {{ c.creatorName }}
              </option>
            </select>
            <select
              v-model.number="manualBinding(item).entryId"
              class="min-w-[14rem] max-w-md rounded border border-border bg-bg px-2 py-1 text-xs"
              aria-label="关联雷达待补条目"
              :disabled="working || item.isUnpacking || !manualBinding(item).creatorId || manualCandidateState(item).loading"
              data-test="manual-entry-select"
              @change="manualBinding(item).explicit = true"
            >
              <option v-if="manualBinding(item).entryId === null" :value="null" disabled>请重新选择关联</option>
              <option :value="0">
                {{ manualCandidateState(item).loading ? '加载待补条目中...' : '不绑定雷达条目（仅入库）' }}
              </option>
              <option
                v-for="entry in manualCandidateState(item).entries"
                :key="entry.entryId"
                :value="entry.entryId"
                :disabled="!canBindManually(entry)"
              >
                {{ formatManualEntryOption(entry) }}
              </option>
            </select>
            <button
              type="button"
              class="btn-primary px-2.5 py-1 text-xs"
              :disabled="!canSubmitManual(item)"
              data-test="unpack-manual-btn"
              @click="submitManualUnpack(item)"
            >
              {{ item.isUnpacking ? '解包中...' : '绑定并安全解包' }}
            </button>
            <span
              v-if="manualBinding(item).entryId === null"
              role="status"
              class="text-[0.7rem] text-amber-700 dark:text-amber-300"
              data-test="manual-entry-review"
            >
              原关联已变化或未能核实，请重新选择待补条目或仅入库。
            </span>
            <span
              v-else-if="!manualBinding(item).explicit && manualBinding(item).entryId && !manualCandidateState(item).loading"
              class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[0.7rem] text-emerald-700 dark:text-emerald-300"
              data-test="manual-entry-auto-match-hint"
            >
              已按文件名编号自动匹配唯一待补条目
            </span>
            <span
              v-else-if="manualBinding(item).creatorId > 0 && !manualCandidateState(item).loading && manualCandidateState(item).loaded && manualCandidateState(item).entries.length === 0"
              class="text-[0.7rem] text-muted"
              data-test="manual-entry-empty-hint"
            >
              {{ manualCandidateState(item).error || '该博主在此来源暂无待补新图，可直接仅入库' }}
            </span>
          </div>
        </div>
      </div>

      <div
        v-if="scanResult.ignoredItems.some((item) => item.reason === 'publish_needs_review')"
        class="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        role="status"
        data-test="scan-publish-needs-review-notice"
      >
        有 {{ scanResult.ignoredItems.filter((item) => item.reason === 'publish_needs_review').length }} 个压缩包关联尚未复核收敛的等待区发布异常（<code>UNPACK_PUBLISH_NEEDS_REVIEW</code>），已自动阻断重复解包；请确认等待区卷在线后重启服务执行恢复核验，或在下方解包历史中核对详情。
      </div>
      <div v-if="scanResult.ignoredItems.length > 0" class="text-[0.72rem] text-muted">
        已自动忽略 {{ scanResult.ignoredItems.length }} 个临时下载/非归档/待复核隔离文件（含 <code>*.baiduyun*</code> 下载中文件）。
      </div>
    </div>

    <!-- Collapsible Unpack History & Independent Recycle Table -->
    <details class="rounded-lg border border-border bg-bg/30 p-3 text-xs" data-test="unpack-history-details">
      <summary class="cursor-pointer font-semibold text-muted">
        解包历史与原包回收记录（{{ jobs.length >= 200 ? '最近' : '共' }} {{ jobs.length }} 条执行记录 · 已入库 {{ ingestedCount }}）
      </summary>
      <div class="mt-2.5">
        <div v-if="jobs.length === 0" class="rounded border border-border bg-bg/30 p-3 text-xs text-muted">
          尚无解包记录。
        </div>
        <div v-else class="max-h-64 overflow-auto rounded-lg border border-border">
          <table class="w-full border-collapse text-left text-xs">
            <thead class="sticky top-0 bg-surface text-muted">
              <tr class="border-b border-border">
                <th class="px-2.5 py-1.5">ID / 来源</th>
                <th class="px-2.5 py-1.5">博主 / 等待区目录</th>
                <th class="px-2.5 py-1.5">解包状态</th>
                <th class="px-2.5 py-1.5">入库后清理</th>
                <th class="px-2.5 py-1.5 text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="job in jobs" :key="job.id" class="border-b border-border/60 last:border-b-0" :data-test="`unpack-job-row-${job.id}`">
                <td class="px-2.5 py-1.5 font-mono">
                  #{{ job.id }} · {{ job.source }}
                  <div class="text-[0.68rem] text-muted">{{ job.sourceArchiveName }}</div>
                </td>
                <td class="px-2.5 py-1.5">
                  <div class="font-medium">{{ job.creatorName || `#${job.creatorId}` }}</div>
                  <div
                    v-if="job.waitingWorkDirName && (job.status === 'unpacked' || job.status === 'ingested')"
                    class="max-w-xs truncate text-[0.7rem] text-muted"
                  >
                    {{ job.waitingParentName }}/{{ job.waitingWorkDirName }}
                  </div>
                  <div v-if="job.errorDetail" class="text-[0.7rem] text-red-600 dark:text-red-400">
                    {{ job.errorCode }}: {{ job.errorDetail }}
                  </div>
                </td>
                <td class="px-2.5 py-1.5">{{ formatUnpackJobStatus(job.status) }}</td>
                <td class="px-2.5 py-1.5">
                  <span
                    :class="
                      job.cleanupStatus === 'failed'
                        ? 'font-semibold text-red-600 dark:text-red-400'
                        : job.cleanupStatus === 'recycled'
                          ? 'text-emerald-700 dark:text-emerald-300'
                          : 'text-muted'
                    "
                  >
                    {{ formatUnpackCleanupStatus(job) }}
                  </span>
                  <div
                    v-if="job.cleanupError"
                    class="text-[0.68rem]"
                    :class="
                      job.cleanupStatus === 'failed'
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-muted'
                    "
                    :data-test="`unpack-job-cleanup-detail-${job.id}`"
                  >
                    {{ job.cleanupError }}
                  </div>
                </td>
                <td class="px-2.5 py-1.5 text-right">
                  <div class="inline-flex flex-wrap items-center justify-end gap-1">
                    <RouterLink
                      v-if="job.status === 'unpacked'"
                      :to="{ name: 'local-admission-workspace', query: { from: 'unpack' } }"
                      class="btn-ghost px-2 py-0.5 text-xs no-underline"
                      :data-test="`goto-admit-job-${job.id}`"
                    >
                      去入库 ↗
                    </RouterLink>
                    <button
                      v-if="job.status === 'unpacked'"
                      type="button"
                      class="btn-ghost px-2 py-0.5 text-xs text-muted hover:text-foreground"
                      :disabled="working"
                      title="若等待区目录已手工移走、清理或通过纯本地入库收录，可归档此失效记录以消除残留角标（不删文件）"
                      :data-test="`dismiss-stale-job-${job.id}`"
                      @click="$emit('dismiss-stale', job.id)"
                    >
                      归档失效记录
                    </button>
                    <button
                      v-if="job.status === 'ingested' && (job.cleanupStatus === 'failed' || job.cleanupStatus === 'pending')"
                      type="button"
                      class="btn-ghost px-2 py-0.5 text-xs text-amber-700 dark:text-amber-300"
                      :disabled="working"
                      :data-test="`retry-cleanup-job-${job.id}`"
                      @click="$emit('retry-cleanup', job.id)"
                    >
                      {{ onlyProcessingCleanupFailed(job) ? '重试清理工作目录' : '重试回收原包' }}
                    </button>
                    <button
                      v-if="job.status === 'ingested' && job.cleanupStatus === 'failed'"
                      type="button"
                      class="btn-ghost px-2 py-0.5 text-xs text-muted hover:text-foreground"
                      :disabled="working"
                      title="确认已手工处理或决定保留相关文件，关闭此告警（不删文件）"
                      :data-test="`ack-cleanup-job-${job.id}`"
                      @click="$emit('ack-cleanup', job.id)"
                    >
                      确认已手工处理
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </details>
  </section>
</template>

<script setup lang="ts">
import { computed, reactive, watch } from 'vue';
import { RouterLink } from 'vue-router';
import {
  fetchCreatorReconciliation,
  type ReconciledUpstreamEntry,
  type ScannedManualArchiveItem,
  type UpstreamUnpackJobView,
  type UpstreamUnpackScanResult,
  type UpstreamUnpackSettingsView
} from '../../api/upstream-radar';
import {
  extractArchiveOrderNumber,
  formatArchiveBytes,
  formatJobFailureReason,
  formatManualEntryOption,
  onlyProcessingCleanupFailed,
  isEntryUnpackOccupied,
  type LiveManualArchiveItem,
  type LiveStagingArchiveItem
} from '../../utils/upstream-radar-formatters';

interface ManualReconciliationCacheEntry {
  pending?: Promise<void>;
  loading: boolean;
  loaded: boolean;
  error: string;
  entries: ReconciledUpstreamEntry[];
}

const EMPTY_MANUAL_CANDIDATES: ManualReconciliationCacheEntry = {
  loading: false,
  loaded: false,
  error: '',
  entries: []
};

const props = withDefaults(
  defineProps<{
    settings: UpstreamUnpackSettingsView | null;
    scanResult: UpstreamUnpackScanResult | null;
    liveStagingItems: LiveStagingArchiveItem[];
    liveManualItems: LiveManualArchiveItem[];
    unprocessedStagingItems: LiveStagingArchiveItem[];
    pendingScanCount: number;
    unpackedCount: number;
    jobs: UpstreamUnpackJobView[];
    creatorOptions: Array<{ creatorId: number; creatorName: string }>;
    loadingCreatorOptions: boolean;
    manualCacheResetToken: number;
    registeredSources?: string[];
    refreshing?: boolean;
    working: boolean;
    scanning: boolean;
  }>(),
  {
    registeredSources: () => []
  }
);

const DEFAULT_MANUAL_UNPACK_SOURCES = ['ecytt', 'costuan', 'sndiary'] as const;
const ingestedCount = computed(() => props.jobs.filter(job => job.status === 'ingested').length);
const unpackingCount = computed(() =>
  props.liveStagingItems.filter(item => item.isUnpacking).length + props.liveManualItems.filter(item => item.isUnpacking).length
);

function availableManualSources(item: ScannedManualArchiveItem): string[] {
  const ordered = new Set<string>(DEFAULT_MANUAL_UNPACK_SOURCES);
  for (const src of props.registeredSources) {
    const trimmed = src.trim().toLowerCase();
    if (trimmed) ordered.add(trimmed);
  }
  if (item.inferredSource && item.inferredSource.trim()) {
    ordered.add(item.inferredSource.trim().toLowerCase());
  }
  return [...ordered];
}

const emit = defineEmits<{
  (e: 'scan-inbox'): void;
  (e: 'unpack-single', item: LiveStagingArchiveItem): void;
  (e: 'unpack-manual', payload: { item: LiveManualArchiveItem; source: string; creatorId: number; entryId?: number }): void;
  (e: 'retry-cleanup', jobId: number): void;
  (e: 'ack-cleanup', jobId: number): void;
  (e: 'dismiss-stale', jobId: number): void;
}>();

function formatUnpackJobStatus(status: UpstreamUnpackJobView['status']): string {
  switch (status) {
    case 'queued':
      return '排队中';
    case 'unpacking':
      return '解包中';
    case 'unpacked':
      return '待入库';
    case 'ingested':
      return '已入库';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已归档';
    default:
      return status;
  }
}

function formatUnpackCleanupStatus(job: UpstreamUnpackJobView): string {
  if (onlyProcessingCleanupFailed(job)) return '工作目录清理失败';
  if (job.cleanupOutcome === 'already_absent') return '原包已不存在';
  if (job.cleanupOutcome === 'manual_acknowledged') return '已手工确认';
  switch (job.cleanupStatus) {
    case 'not_ready':
      return '等待入库';
    case 'pending':
      return '待回收';
    case 'recycled':
      return '已回收';
    case 'failed':
      return '回收失败';
    default:
      return job.cleanupStatus;
  }
}

// Zero is an intentional "local only" choice when explicit. Null requires a new decision.
const manualBindings = reactive<
  Record<string, { source: string; creatorId: number; entryId: number | null; explicit: boolean }>
>({});
const manualReconciliations = reactive<Record<string, ManualReconciliationCacheEntry>>({});

const mergedCreatorOptions = computed(() => {
  const map = new Map<number, string>();
  for (const opt of props.creatorOptions) {
    map.set(opt.creatorId, opt.creatorName);
  }
  for (const item of props.liveManualItems) {
    if (item.inferredCreatorId && item.inferredCreatorName && !map.has(item.inferredCreatorId)) {
      map.set(item.inferredCreatorId, item.inferredCreatorName);
    }
  }
  return [...map.entries()].map(([creatorId, creatorName]) => ({ creatorId, creatorName }));
});

function manualBinding(item: ScannedManualArchiveItem) {
  if (!manualBindings[item.archivePath]) {
    manualBindings[item.archivePath] = {
      source: item.inferredSource?.trim().toLowerCase() || 'ecytt',
      creatorId: item.inferredCreatorId ?? 0,
      entryId: 0,
      explicit: false
    };
  }
  return manualBindings[item.archivePath]!;
}

function reconciliationCacheKey(source: string, creatorId: number): string {
  return `${source.trim().toLowerCase()}:${creatorId}`;
}

function manualCandidateState(item: ScannedManualArchiveItem): ManualReconciliationCacheEntry {
  const binding = manualBinding(item);
  if (!binding.creatorId || !binding.source) return EMPTY_MANUAL_CANDIDATES;
  return manualReconciliations[reconciliationCacheKey(binding.source, binding.creatorId)] ?? EMPTY_MANUAL_CANDIDATES;
}

function loadManualCandidates(source: string, creatorId: number) {
  const key = reconciliationCacheKey(source, creatorId);
  const existing = manualReconciliations[key];
  if (existing) return existing;
  // Every request updates its own object. A reset detaches that object, so a
  // late response can neither overwrite the new entries nor release their lock.
  const state = reactive<ManualReconciliationCacheEntry>({
    loading: true,
    loaded: false,
    error: '',
    entries: []
  });
  manualReconciliations[key] = state;
  state.pending = (async () => {
    try {
      const rec = await fetchCreatorReconciliation(creatorId, source);
      state.entries = rec.buckets?.netMissing ?? [];
    } catch {
      state.error = '未能读取待补条目，可重新扫描或选择仅入库';
    } finally {
      state.loading = false;
      state.loaded = true;
    }
  })();
  return state;
}

// A failed staging task can still allow a manual fallback. The server checks
// save intent and cloud receipts before accepting that explicit choice.
function canBindManually(entry: ReconciledUpstreamEntry): boolean {
  return (!entry.stagingStatus || entry.stagingStatus === 'failed') && !isEntryUnpackOccupied(entry);
}

async function loadManualCandidatesAndAutoSelect(item: ScannedManualArchiveItem): Promise<void> {
  if (item.alreadyProcessed) return;
  const binding = manualBinding(item);
  const targetSource = binding.source;
  const targetCreatorId = binding.creatorId;
  if (!targetCreatorId || !targetSource) return;

  const scan = props.scanResult;
  const state = loadManualCandidates(targetSource, targetCreatorId);
  await state.pending;
  if (scan !== props.scanResult || state !== manualCandidateState(item) || binding.entryId === null) return;
  const entries = state.entries;
  if (binding.explicit) {
    if (binding.entryId && !entries.some(entry => entry.entryId === binding.entryId && canBindManually(entry))) {
      binding.entryId = null;
    }
    return;
  }
  const orderNumber = extractArchiveOrderNumber(item.archiveName);
  // Count occupied siblings too. A changed suggestion needs confirmation.
  const sameOrder = item.ambiguousTarget || orderNumber === null ? [] : entries.filter(e => e.sourceOrder === orderNumber);
  const candidate = sameOrder.length === 1 ? sameOrder[0] : undefined;
  const suggested = candidate && !candidate.orderCollision && !candidate.stagingStatus && !isEntryUnpackOccupied(candidate)
    ? candidate.entryId : 0;
  binding.entryId = binding.entryId && binding.entryId !== suggested ? null : suggested;
}

function handleManualTargetChange(item: ScannedManualArchiveItem): void {
  const binding = manualBinding(item);
  binding.entryId = 0;
  binding.explicit = false;
  if (binding.creatorId > 0) {
    void loadManualCandidatesAndAutoSelect(item);
  }
}

function resetManualReconciliationCache(): void {
  for (const key of Object.keys(manualReconciliations)) {
    delete manualReconciliations[key];
  }
}

function hydrateInferredManualCandidates(result: UpstreamUnpackScanResult | null): void {
  if (!result) return;
  for (const item of result.manualItems) {
    if (item.alreadyProcessed) continue;
    const binding = manualBinding(item);
    if (binding.creatorId > 0) {
      void loadManualCandidatesAndAutoSelect(item);
    }
  }
}

watch(
  [() => props.scanResult, () => props.manualCacheResetToken],
  ([next, token], [previous, previousToken]) => {
    if (previous && previous !== next) {
      const current = new Map(next?.manualItems.map(item => [item.archivePath, item]));
      for (const old of previous.manualItems) {
        const item = current.get(old.archivePath);
        if (item && !item.alreadyProcessed && item.size === old.size && item.mtimeMs === old.mtimeMs) continue;
        delete manualBindings[old.archivePath];
        if (item && !item.alreadyProcessed) manualBinding(item).entryId = null;
      }
    }
    if (token !== previousToken) resetManualReconciliationCache();
    hydrateInferredManualCandidates(next);
  },
  { immediate: true }
);

function canSubmitManual(item: LiveManualArchiveItem): boolean {
  const binding = manualBinding(item);
  const state = manualCandidateState(item);
  if (!binding.creatorId || props.working || props.refreshing || item.isUnpacking || item.isProcessed || !state.loaded) return false;
  return binding.entryId === 0 || state.entries.some(entry => entry.entryId === binding.entryId && canBindManually(entry));
}

function submitManualUnpack(item: LiveManualArchiveItem) {
  if (!canSubmitManual(item)) return;
  const binding = manualBinding(item);
  emit('unpack-manual', {
    item,
    source: binding.source,
    creatorId: binding.creatorId,
    ...(binding.entryId && Number.isFinite(binding.entryId) && binding.entryId > 0 ? { entryId: binding.entryId } : {})
  });
}
</script>
