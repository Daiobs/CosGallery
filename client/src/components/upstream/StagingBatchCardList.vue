<template>
  <section class="space-y-3" data-test="staging-panel-batches">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="m-0 text-sm font-semibold">进行中的批次（{{ activeBatches.length }}）</h3>
      <span class="text-xs text-muted">每批最多 50 位博主</span>
    </div>

    <div
      v-if="activeBatches.length === 0"
      class="rounded-lg border border-dashed border-border bg-bg/40 p-4 text-center text-xs text-muted"
      data-test="staging-no-active-batches"
    >
      当前没有进行中的转存批次。可在
      <RouterLink :to="{ name: 'upstream-radar' }" class="font-medium text-accent underline">追更雷达</RouterLink>
      勾选待补新图并加入批次。
    </div>

    <div
      v-for="batch in activeBatches"
      :key="batch.id"
      class="space-y-3 rounded-xl border border-border bg-bg/40 p-3.5 text-xs"
      :data-test="`staging-batch-row-${batch.id}`"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <span class="font-mono text-sm font-semibold">{{ batch.id }}</span>
          <span class="rounded bg-surface-hover px-2 py-0.5 text-[0.7rem] font-medium">{{ batchStatusLabel(batch.status) }}</span>
          <span class="text-muted">{{ batch.creatorCount }} / {{ batch.maxCreators }} 位博主</span>
          <span class="text-muted">共 {{ activeTotal(batch) }} 套</span>
          <span class="hidden text-muted sm:inline">· 云端根：<code>{{ batch.cloudRootPath }}</code></span>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button
            v-if="batch.counts.failed > 0 || batch.counts.claimed > 0"
            type="button"
            class="btn-ghost px-2 py-0.5 text-xs"
            :disabled="working"
            :data-test="`retry-batch-${batch.id}`"
            @click="$emit('retry-batch', batch.id)"
          >
            重试失败/释放卡住 ({{ batch.counts.failed + batch.counts.claimed }})
          </button>
          <button
            v-if="canCancelBatch(batch)"
            type="button"
            class="btn-ghost px-2 py-0.5 text-xs text-red-600 dark:text-red-400"
            :disabled="working"
            :data-test="`cancel-batch-${batch.id}`"
            @click="$emit('cancel-batch', batch.id)"
          >
            取消批次
          </button>
        </div>
      </div>

      <!-- 4-Step Progress Strip driven by batch.counts + liveStagingItems -->
      <ol
        class="m-0 grid list-none grid-cols-2 gap-2 p-0 sm:grid-cols-4"
        :data-test="`batch-progress-${batch.id}`"
        aria-label="批次处理进度"
      >
        <li
          v-for="step in buildBatchSteps(batch)"
          :key="step.key"
          class="flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[0.72rem]"
          :class="
            step.state === 'done'
              ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
              : step.state === 'active'
                ? 'border-accent/50 bg-accent/10 font-semibold text-accent'
                : 'border-border/70 bg-bg/40 text-muted'
          "
        >
          <span class="shrink-0 font-bold" aria-hidden="true">{{ step.state === 'done' ? '✓' : step.state === 'active' ? '●' : '○' }}</span>
          <span class="truncate">{{ step.label }}</span>
        </li>
      </ol>

      <!-- Contextual Next-Step Guidance & Primary CTA -->
      <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-surface/70 px-3 py-2">
        <span class="text-xs text-muted">{{ nextStepHint(batch).message }}</span>
        <div class="flex flex-wrap items-center gap-2">
          <button
            v-if="nextStepHint(batch).action === 'stop'"
            type="button"
            class="btn-ghost px-2.5 py-1 text-xs font-semibold text-amber-800 dark:text-amber-200"
            :disabled="Boolean(batchUnpackProgress?.stopRequested)"
            :data-test="`batch-card-stop-btn-${batch.id}`"
            @click="$emit('stop-batch-unpack')"
          >
            {{ batchUnpackProgress?.stopRequested ? '当前完成后停止...' : '停止后续解包' }}
          </button>
          <RouterLink
            v-else-if="nextStepHint(batch).action === 'bridge-settings'"
            :to="{ name: 'settings', hash: '#archive-bridge-token' }"
            class="btn-ghost px-2.5 py-1 text-xs no-underline"
          >
            插件密钥设置 ↗
          </RouterLink>
          <button
            v-else-if="nextStepHint(batch).action === 'scan'"
            type="button"
            class="btn-primary px-2.5 py-1 text-xs"
            :disabled="working"
            :data-test="`batch-card-scan-btn-${batch.id}`"
            @click="$emit('scan-inbox')"
          >
            {{ scanning ? '扫描中...' : '扫描原始包区' }}
          </button>
          <button
            v-else-if="nextStepHint(batch).action === 'unpack'"
            type="button"
            class="btn-primary px-2.5 py-1 text-xs"
            :disabled="working"
            :data-test="`batch-card-unpack-btn-${batch.id}`"
            @click="$emit('unpack-all', batch.id)"
          >
            一键解包本批全部（{{ batchUnprocessedCount(batch.id) }}）
          </button>
          <RouterLink
            v-else-if="nextStepHint(batch).action === 'local-admission'"
            :to="{ name: 'local-admission-workspace', query: { from: 'unpack' } }"
            class="btn-primary px-2.5 py-1 text-xs no-underline"
            :data-test="`batch-card-local-link-${batch.id}`"
          >
            前往本地入库（{{ batch.counts.unpacked }}）→
          </RouterLink>
        </div>
      </div>

      <div class="flex flex-wrap gap-3 text-[0.7rem] text-muted">
        <span>待转存 {{ batch.counts.pending }}</span>
        <span>领取中 {{ batch.counts.claimed }}</span>
        <span class="text-emerald-700 dark:text-emerald-300">已暂存 {{ batch.counts.staged }}</span>
        <span>已解包 {{ batch.counts.unpacked }}</span>
        <span class="text-emerald-700 dark:text-emerald-300">已入库 {{ batch.counts.ingested }}</span>
        <span v-if="batch.counts.failed > 0" class="font-semibold text-red-600 dark:text-red-400">失败 {{ batch.counts.failed }}</span>
      </div>
    </div>

    <details
      v-if="archivedBatches.length > 0"
      class="rounded-lg border border-border bg-bg/30 p-3 text-xs"
      data-test="completed-batches-details"
    >
      <summary class="cursor-pointer font-semibold text-muted">
        近期已完成 / 已取消批次（{{ archivedBatches.length }}）
      </summary>
      <div class="mt-2.5 space-y-2">
        <div
          v-for="batch in archivedBatches"
          :key="batch.id"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-bg/50 px-3 py-2"
          :data-test="`staging-batch-row-${batch.id}`"
        >
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-mono font-semibold">{{ batch.id }}</span>
            <span class="rounded bg-surface-hover px-1.5 py-0.5 text-[0.68rem]">{{ batchStatusLabel(batch.status) }}</span>
            <span class="text-muted">{{ batch.creatorCount }} 位博主 · 已入库 {{ batch.counts.ingested }} / {{ batch.counts.total }}</span>
          </div>
          <span class="text-[0.7rem] text-muted">取消 {{ batch.counts.cancelled }} · 失败 {{ batch.counts.failed }}</span>
        </div>
      </div>
    </details>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import type { UpstreamStagingBatchView } from '../../api/upstream-radar';
import {
  batchStatusLabel,
  type BatchUnpackProgressState,
  type LiveStagingArchiveItem
} from '../../utils/upstream-radar-formatters';

const props = defineProps<{
  batches: UpstreamStagingBatchView[];
  liveStagingItems: LiveStagingArchiveItem[];
  working: boolean;
  scanning: boolean;
  batchUnpackProgress: BatchUnpackProgressState | null;
}>();

defineEmits<{
  (e: 'retry-batch', batchId: string): void;
  (e: 'cancel-batch', batchId: string): void;
  (e: 'scan-inbox'): void;
  (e: 'unpack-all', batchId: string): void;
  (e: 'stop-batch-unpack'): void;
}>();

const activeBatches = computed(() =>
  props.batches.filter((b) => b.status !== 'completed' && b.status !== 'cancelled')
);

const archivedBatches = computed(() =>
  props.batches.filter((b) => b.status === 'completed' || b.status === 'cancelled')
);

function activeTotal(batch: UpstreamStagingBatchView): number {
  return Math.max(0, batch.counts.total - batch.counts.cancelled);
}

function canCancelBatch(batch: UpstreamStagingBatchView): boolean {
  if (batch.counts.unpacking > 0) return false;
  return (
    ['open', 'staging', 'staged', 'downloaded'].includes(batch.status) &&
    batch.counts.pending + batch.counts.claimed + batch.counts.staged + batch.counts.downloaded + batch.counts.failed > 0
  );
}

function batchLiveItems(batchId: string): LiveStagingArchiveItem[] {
  return props.liveStagingItems.filter((item) => item.batchId === batchId);
}

function batchUnprocessedCount(batchId: string): number {
  return batchLiveItems(batchId).filter((item) => !item.isProcessed && !item.isUnpacking).length;
}

function buildBatchSteps(batch: UpstreamStagingBatchView) {
  const total = activeTotal(batch);
  const stagedOrBeyond =
    batch.counts.staged + batch.counts.downloaded + batch.counts.unpacking + batch.counts.unpacked + batch.counts.ingested;
  const step1Done = total > 0 && batch.counts.pending === 0 && batch.counts.claimed === 0 && batch.counts.failed === 0;
  const liveItems = batchLiveItems(batch.id);
  const localProgressCount = batch.counts.downloaded + batch.counts.unpacking + batch.counts.unpacked + batch.counts.ingested;
  const step2Done = step1Done && (liveItems.length > 0 || localProgressCount > 0);
  const step3Count = batch.counts.unpacked + batch.counts.ingested;
  const step3Done = total > 0 && step3Count >= total;
  const step4Count = batch.counts.ingested;
  const step4Done = total > 0 && step4Count >= total;

  return [
    {
      key: 'stage',
      label: `1. 插件转存 ${stagedOrBeyond}/${total}`,
      state: step1Done ? 'done' : 'active'
    },
    {
      key: 'download',
      label: '2. 客户端下载',
      state: step2Done ? 'done' : step1Done ? 'active' : 'pending'
    },
    {
      key: 'unpack',
      label: `3. 安全解包 ${step3Count}/${total}`,
      state: step3Done ? 'done' : step2Done ? 'active' : 'pending'
    },
    {
      key: 'ingest',
      label: `4. 本地入库 ${step4Count}/${total}`,
      state: step4Done ? 'done' : step3Count > 0 ? 'active' : 'pending'
    }
  ] as const;
}

function nextStepHint(batch: UpstreamStagingBatchView): {
  message: string;
  action: 'stop' | 'bridge-settings' | 'scan' | 'unpack' | 'local-admission';
} {
  const isBatchActiveUnpacking =
    Boolean(props.batchUnpackProgress?.active) &&
    (props.batchUnpackProgress?.batchId == null || props.batchUnpackProgress.batchId === batch.id);
  if (isBatchActiveUnpacking && props.batchUnpackProgress) {
    return {
      message: `正在解包第 ${props.batchUnpackProgress.currentIndex} / ${props.batchUnpackProgress.total} 个：${props.batchUnpackProgress.currentCreatorName} ${props.batchUnpackProgress.currentArchiveName}`,
      action: 'stop'
    };
  }
  const total = activeTotal(batch);
  const step1Done = total > 0 && batch.counts.pending === 0 && batch.counts.claimed === 0 && batch.counts.failed === 0;
  if (!step1Done) {
    return {
      message: '请打开 Chrome「CosGallery 多源转存助手」自动转存本批新图。',
      action: 'bridge-settings'
    };
  }
  const readyToUnpack = batchUnprocessedCount(batch.id);
  if (readyToUnpack > 0) {
    return {
      message: `已扫到 ${readyToUnpack} 个待解包压缩包，可直接开始串行安全解包。`,
      action: 'unpack'
    };
  }
  if (batch.counts.unpacked > 0 && batch.counts.staged === 0 && batch.counts.downloaded === 0 && batch.counts.unpacking === 0) {
    return {
      message: `已有 ${batch.counts.unpacked} 套解包完成，可前往本地入库确认落盘。`,
      action: 'local-admission'
    };
  }
  return {
    message: '请用网盘客户端将本批次文件夹下载至原始包区，然后点击扫描。',
    action: 'scan'
  };
}
</script>
