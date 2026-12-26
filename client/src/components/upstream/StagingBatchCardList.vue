<template>
  <section class="space-y-3" data-test="staging-panel-batches">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="m-0 text-sm font-semibold">
        {{ !activeBatches.length && readyItems.length ? '已扫描的批次包' : `进行中的批次（${activeBatches.length}）` }}
      </h3>
      <button
        v-if="queueAction"
        type="button"
        class="btn-ghost max-w-full break-all text-xs"
        :disabled="working"
        data-test="unpack-all-staging-btn"
        @click="!working && $emit('unpack-all', readyItems)"
      >
        {{ queueAction }}
      </button>
      <span v-if="batches.length >= 30" class="text-xs text-muted">仅显示前 30 批，进行中优先。解包范围以原始包区扫描结果为准。</span>
    </div>

    <div
      v-if="activeBatches.length === 0 && !readyItems.length && !batchUnpackProgress?.active"
      class="rounded-lg border border-dashed border-border bg-bg/40 p-4 text-center text-xs text-muted"
      data-test="staging-no-active-batches"
    >
      当前没有进行中的转存批次。可在
      <RouterLink :to="{ name: 'upstream-radar' }" class="font-medium text-accent underline">追更雷达</RouterLink>
      勾选待补新图并加入批次。
    </div>

    <div
      v-for="{ batch, next } in batchGuidance"
      :key="batch.id"
      class="space-y-3 rounded-xl border border-border bg-bg/40 p-3.5 text-xs"
      :data-test="`staging-batch-row-${batch.id}`"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <span class="select-all break-all font-mono text-sm font-semibold">{{ batch.id }}</span>
          <span class="rounded bg-surface-hover px-2 py-0.5 text-[0.7rem] font-medium">{{ batchStatusLabel(batch.status) }}</span>
          <span
            v-for="src in batchSources(batch)"
            :key="`${batch.id}-${src}`"
            class="rounded border border-accent/30 bg-accent/10 px-1.5 py-0.5 font-mono text-[0.68rem] font-medium text-accent"
            :data-test="`batch-source-badge-${batch.id}-${src}`"
          >
            {{ src }}
          </span>
          <span class="text-muted">{{ batch.creatorCount }} / {{ batch.maxCreators }} 位博主</span>
          <span class="text-muted">共 {{ activeTotal(batch) }} 套</span>
          <span class="hidden break-all text-muted sm:inline">· 云端根：<code>{{ batch.cloudRootPath }}</code></span>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button
            v-if="retryableFailedCount(batch) > 0"
            type="button"
            class="btn-ghost px-2 py-0.5 text-xs"
            :disabled="working"
            :title="
              hasProtectedInFlightTasks(batch)
                ? '仅重试可安全重排的失败任务；插件领取中或含未决转存意图的任务将原样保留以等待回执核对'
                : '重新排队失败任务等待插件转存'
            "
            :data-test="`retry-batch-${batch.id}`"
            @click="!working && $emit('retry-batch', batch.id)"
          >
            重试失败项 ({{ retryableFailedCount(batch) }})
          </button>
          <button
            v-if="expiredClaimedCount(batch) > 0"
            type="button"
            class="btn-ghost px-2 py-0.5 text-xs text-amber-700 dark:text-amber-300"
            :disabled="working"
            title="仅释放超过租约时限且未登记云端转存意图的卡住领取任务；含未决转存意图的任务仍会保留以便核对"
            :data-test="`release-stuck-batch-${batch.id}`"
            @click="!working && $emit('release-stuck-batch', batch.id)"
          >
            释放已过期卡住任务 ({{ expiredClaimedCount(batch) }})
          </button>
          <button
            v-if="canShowCancelBatch(batch)"
            type="button"
            class="btn-ghost px-2 py-0.5 text-xs"
            :class="
              cancellableBatchTaskCount(batch) === 0
                ? 'cursor-not-allowed text-muted opacity-55'
                : 'text-red-600 dark:text-red-400'
            "
            :disabled="working || cancellableBatchTaskCount(batch) === 0"
            :title="cancelBatchTooltip(batch)"
            :data-test="`cancel-batch-${batch.id}`"
            @click="!working && cancellableBatchTaskCount(batch) > 0 && $emit('cancel-batch', batch)"
          >
            {{ cancelBatchLabel(batch) }}
          </button>
        </div>
      </div>

      <!-- In-flight / Unresolved Save-Intent Reconciliation Protection Callout -->
      <div
        v-if="hasProtectedInFlightTasks(batch)"
        class="rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-[0.72rem] text-sky-900 dark:text-sky-200"
        :data-test="`batch-inflight-protection-${batch.id}`"
      >
        <template v-if="unresolvedIntentCount(batch) > 0 && batch.counts.claimed > 0">
          本批包含 {{ unresolvedIntentCount(batch) }} 条已登记云端转存意图的待核对任务（当前插件领取中 {{ batch.counts.claimed }} 条）：重试或取消批次会自动保留其租约与外部转存证据，不会假装撤回云端操作；请等待插件回执，若插件已中断可核对百度网盘实际文件后在下方明细执行人工核对处置。
        </template>
        <template v-else-if="unresolvedIntentCount(batch) > 0">
          本批包含 {{ unresolvedIntentCount(batch) }} 条含未决云端转存意图的待核对任务（当前无插件领取中任务）：系统已保留其外部转存证据，重试或取消批次不会清除；请先核对百度网盘对应目录是否已落盘，再在下方明细选择「核对已转存」「确认未转存（重排）」或「确认未转存（移出）」。
        </template>
        <template v-else>
          本批有 {{ batch.counts.claimed }} 条任务正由浏览器插件领取处理中：重试失败或取消批次会自动保留这些任务及其租约，等待插件回执完成后再更新状态。
        </template>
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
          <span class="min-w-0 break-words">{{ step.label }}</span>
        </li>
      </ol>

      <!-- Contextual Next-Step Guidance & Primary CTA -->
      <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-surface/70 px-3 py-2" :data-test="`batch-next-step-${batch.id}`">
        <div class="min-w-0 flex-1 basis-48 text-xs text-muted">
          <span class="break-words">{{ next.message }}</span>
          <p v-if="next.action === 'copy-batch' && copyFeedback?.id === batch.id" class="mt-1 mb-0 font-medium text-text" role="status">{{ copyFeedback.message }}</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button
            v-if="next.action === 'stop'"
            type="button"
            class="btn-ghost px-2.5 py-1 text-xs font-semibold text-amber-800 dark:text-amber-200"
            :disabled="Boolean(batchUnpackProgress?.stopRequested)"
            :data-test="`batch-card-stop-btn-${batch.id}`"
            @click="$emit('stop-batch-unpack')"
          >
            {{ batchUnpackProgress?.stopRequested ? '当前完成后停止...' : '停止后续解包' }}
          </button>
          <button
            v-else-if="next.action === 'copy-batch'"
            type="button"
            class="btn-primary px-2.5 py-1 text-xs"
            :disabled="copying"
            :data-test="`copy-batch-${batch.id}`"
            @click="copyBatchId(batch.id)"
          >
            复制批次号
          </button>
          <button
            v-else-if="next.action === 'release-stuck'"
            type="button"
            class="btn-primary px-2.5 py-1 text-xs"
            :disabled="working"
            :data-test="`batch-card-release-stuck-btn-${batch.id}`"
            @click="!working && $emit('release-stuck-batch', batch.id)"
          >
            释放已过期卡住任务 ({{ expiredClaimedCount(batch) }})
          </button>
          <button
            v-else-if="next.action === 'retry'"
            type="button"
            class="btn-primary px-2.5 py-1 text-xs"
            :disabled="working"
            :data-test="`batch-card-retry-btn-${batch.id}`"
            @click="!working && $emit('retry-batch', batch.id)"
          >
            {{ retryableFailedCount(batch) < batch.counts.failed ? `重试可重试失败项 (${retryableFailedCount(batch)})` : '重试全部失败项' }}
          </button>
          <button
            v-else-if="next.action === 'scan'"
            type="button"
            class="btn-primary px-2.5 py-1 text-xs"
            :disabled="working"
            :data-test="`batch-card-scan-btn-${batch.id}`"
            @click="!working && $emit('scan-inbox')"
          >
            {{ scanning ? '扫描中...' : '扫描原始包区' }}
          </button>
          <button
            v-else-if="next.action === 'unpack'"
            type="button"
            class="btn-primary px-2.5 py-1 text-xs"
            :disabled="working"
            :data-test="`batch-card-unpack-btn-${batch.id}`"
            @click="!working && $emit('unpack-all', batchReadyItems(batch.id))"
          >
            解包本批 {{ batchReadyItems(batch.id).length }} 个
          </button>
          <RouterLink
            v-else-if="next.action === 'local-admission'"
            :to="{ name: 'local-admission-workspace', query: { from: 'unpack' } }"
            class="btn-primary px-2.5 py-1 text-xs no-underline"
            :data-test="`batch-card-local-link-${batch.id}`"
          >
            前往本地入库（{{ batch.counts.unpacked }}）→
          </RouterLink>
        </div>
      </div>

      <!-- Attention Tasks (Failed / Pending / Claimed) with Per-Task Error & Single-Task Removal -->
      <div
        v-if="batchAttentionTasks(batch).length > 0"
        class="space-y-1.5 rounded-lg border px-3 py-2 text-xs"
        :class="
          batchFailedTasks(batch).length > 0
            ? 'border-red-500/35 bg-red-500/5'
            : 'border-border/80 bg-bg/50'
        "
        :data-test="`batch-attention-tasks-${batch.id}`"
      >
        <div class="flex flex-wrap items-center justify-between gap-2 text-[0.72rem]">
          <div class="flex flex-wrap items-center gap-2">
            <span
              class="font-semibold"
              :class="batch.counts.failed > 0 || batchFailedTasks(batch).length > 0 ? 'text-red-700 dark:text-red-300' : 'text-muted'"
              :data-test="`batch-attention-summary-${batch.id}`"
            >
              需关注任务明细（失败 {{ batch.counts.failed }} · 待转存/领取中 {{ batch.counts.pending + batch.counts.claimed }}）
            </span>
            <span
              v-if="isAttentionTruncated(batch)"
              class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[0.68rem] font-medium text-amber-800 dark:text-amber-200"
              :data-test="`batch-attention-truncated-${batch.id}`"
            >
              已展示前 {{ batchAttentionTasks(batch).length }} / 共 {{ trueAttentionTotal(batch) }} 条（优先展示失败项）
            </span>
          </div>
          <span class="text-muted">单条移出后会自动更新批次状态与追更红点</span>
        </div>

        <!-- Batch Unresolved-Intent Controls when > 1 unresolved tasks exist in this batch -->
        <div
          v-if="batchUnresolvedIntentTasks(batch).length > 1"
          class="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-[0.72rem] text-amber-900 dark:text-amber-200"
          :data-test="`batch-unresolved-intent-bulk-${batch.id}`"
        >
          <span>
            本批共有 {{ Math.max(unresolvedIntentCount(batch), batchUnresolvedIntentTasks(batch).length) }} 条待核对转存意图<template v-if="unresolvedIntentCount(batch) > batchUnresolvedIntentTasks(batch).length">（当前批量处理前 {{ batchUnresolvedIntentTasks(batch).length }} 条）</template>，核实百度网盘后可批量处置：
          </span>
          <div class="flex flex-wrap items-center gap-1">
            <button
              type="button"
              class="btn-ghost px-2 py-0.5 text-[0.7rem] font-semibold text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
              :disabled="working"
              :data-test="`resolve-intent-batch-staged-${batch.id}`"
              @click="!working && $emit('resolve-intent-tasks', { tasks: batchUnresolvedIntentTasks(batch), resolution: 'mark_staged' })"
            >
              全部标为已转存 ({{ batchUnresolvedIntentTasks(batch).length }})
            </button>
            <button
              type="button"
              class="btn-ghost px-2 py-0.5 text-[0.7rem] font-semibold text-amber-800 hover:bg-amber-500/10 dark:text-amber-200"
              :disabled="working"
              :data-test="`resolve-intent-batch-requeue-${batch.id}`"
              @click="!working && $emit('resolve-intent-tasks', { tasks: batchUnresolvedIntentTasks(batch), resolution: 'confirm_not_saved_requeue' })"
            >
              全部重排待转存
            </button>
            <button
              type="button"
              class="btn-ghost px-2 py-0.5 text-[0.7rem] font-semibold text-red-600 hover:bg-red-500/10 dark:text-red-400"
              :disabled="working"
              :data-test="`resolve-intent-batch-cancel-${batch.id}`"
              @click="!working && $emit('resolve-intent-tasks', { tasks: batchUnresolvedIntentTasks(batch), resolution: 'confirm_cancel' })"
            >
              全部移出本批
            </button>
          </div>
        </div>

        <!-- Always show failed tasks immediately (and up to 5 non-failed when total <= 5) -->
        <div
          v-for="task in primaryAttentionTasks(batch)"
          :key="task.taskId"
          class="flex flex-wrap items-start justify-between gap-2 rounded border px-2.5 py-1.5"
          :class="
            task.status === 'failed'
              ? 'border-red-500/30 bg-surface/80'
              : 'border-border/70 bg-surface/60'
          "
          :data-test="`attention-task-row-${task.taskId}`"
        >
          <div class="min-w-0 flex-1 space-y-0.5">
            <div class="flex flex-wrap items-center gap-1.5">
              <span
                class="rounded px-1.5 py-0.5 text-[0.66rem] font-semibold"
                :class="
                  task.status === 'failed'
                    ? 'bg-red-500/15 text-red-700 dark:text-red-300'
                    : task.status === 'claimed'
                      ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                      : 'bg-surface-hover text-muted'
                "
              >
                {{ attentionLabel(task) }}
              </span>
              <span
                v-if="task.hasUnresolvedSaveIntent"
                class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[0.66rem] font-semibold text-amber-800 dark:text-amber-200"
                :data-test="`attention-task-intent-badge-${task.taskId}`"
              >
                已登记转存意图（待核对）
              </span>
              <span
                v-if="task.source"
                class="rounded border border-border px-1.5 py-0.5 font-mono text-[0.66rem] text-muted"
                :data-test="`attention-task-source-${task.taskId}`"
              >
                {{ task.source }}
              </span>
              <span class="font-medium">{{ task.creatorName }}</span>
              <span class="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-[0.68rem]">
                {{ formatAttentionOrder(task) }}
              </span>
              <span class="truncate text-muted">{{ task.title }}</span>
            </div>
            <p
              v-if="task.hasUnresolvedSaveIntent"
              class="m-0 text-[0.68rem] text-amber-800 dark:text-amber-200"
              :data-test="`attention-task-intent-meta-${task.taskId}`"
            >
              预期云端文件：<code>{{ task.expectedRemoteFilename }}</code>
              · {{ intentDetails(task) }}
            </p>
            <p
              v-if="task.lastError"
              class="m-0 break-all font-mono text-[0.7rem] text-red-700 dark:text-red-300"
              :data-test="`attention-task-error-${task.taskId}`"
            >
              {{ task.lastError }}
            </p>
          </div>
          <div
            v-if="task.hasUnresolvedSaveIntent"
            class="flex flex-wrap items-center gap-1"
            :data-test="`unresolved-intent-actions-${task.taskId}`"
          >
            <button
              type="button"
              class="btn-ghost shrink-0 px-2 py-0.5 text-[0.7rem] text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
              :disabled="working"
              title="确认已在百度网盘看到该压缩包后，标为已暂存并保留原意图证据，随后可直接下载与安全解包"
              :data-test="`resolve-intent-staged-${task.taskId}`"
              @click="!working && $emit('resolve-intent-tasks', { tasks: [task], resolution: 'mark_staged' })"
            >
              核对已转存（标为已转存）
            </button>
            <button
              type="button"
              class="btn-ghost shrink-0 px-2 py-0.5 text-[0.7rem] text-amber-800 hover:bg-amber-500/10 dark:text-amber-200"
              :disabled="working"
              title="确认百度网盘未落盘后，清除旧意图并重排为待转存"
              :data-test="`resolve-intent-requeue-${task.taskId}`"
              @click="!working && $emit('resolve-intent-tasks', { tasks: [task], resolution: 'confirm_not_saved_requeue' })"
            >
              确认未转存（重排）
            </button>
            <button
              type="button"
              class="btn-ghost shrink-0 px-2 py-0.5 text-[0.7rem] text-red-600 hover:bg-red-500/10 dark:text-red-400"
              :disabled="working"
              title="确认百度网盘未落盘后移出本批，保留原意图审计记录并释放条目回到追更雷达"
              :data-test="`resolve-intent-cancel-${task.taskId}`"
              @click="!working && $emit('resolve-intent-tasks', { tasks: [task], resolution: 'confirm_cancel' })"
            >
              确认未转存（移出）
            </button>
          </div>
          <button
            v-else-if="task.failureStage !== 'publish_review'"
            type="button"
            class="btn-ghost shrink-0 px-2 py-0.5 text-[0.72rem]"
            :class="
              task.status === 'claimed'
                ? 'cursor-not-allowed text-muted opacity-55'
                : 'text-red-600 hover:bg-red-500/10 dark:text-red-400'
            "
            :disabled="working || task.status === 'claimed'"
            :title="
              task.status === 'claimed'
                ? '插件正在转存本组任务，已保留其领取租约，请等待本组回执完成后再操作'
                : '从当前批次移出此条任务'
            "
            :data-test="`cancel-task-${task.taskId}`"
            @click="!working && task.status !== 'claimed' && $emit('cancel-task', task)"
          >
            {{ task.status === 'claimed' ? '插件转存中' : '移出此项' }}
          </button>
        </div>

        <details
          v-if="overflowAttentionTasks(batch).length > 0"
          class="pt-0.5 text-[0.72rem]"
          :data-test="`batch-attention-overflow-${batch.id}`"
        >
          <summary class="cursor-pointer font-medium text-muted">
            展开其余 {{ overflowAttentionTasks(batch).length }} 条待转存 / 领取中任务
          </summary>
          <div class="mt-1.5 space-y-1.5">
            <div
              v-for="task in overflowAttentionTasks(batch)"
              :key="task.taskId"
              class="flex flex-wrap items-start justify-between gap-2 rounded border border-border/70 bg-surface/60 px-2.5 py-1.5"
              :data-test="`attention-task-row-${task.taskId}`"
            >
              <div class="min-w-0 flex-1 space-y-0.5">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span
                    class="rounded px-1.5 py-0.5 text-[0.66rem] font-semibold"
                    :class="task.status === 'claimed' ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300' : 'bg-surface-hover text-muted'"
                  >
                    {{ attentionLabel(task) }}
                  </span>
                  <span
                    v-if="task.hasUnresolvedSaveIntent"
                    class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[0.66rem] font-semibold text-amber-800 dark:text-amber-200"
                    :data-test="`attention-task-intent-badge-${task.taskId}`"
                  >
                    已登记转存意图（待核对）
                  </span>
                  <span
                    v-if="task.source"
                    class="rounded border border-border px-1.5 py-0.5 font-mono text-[0.66rem] text-muted"
                    :data-test="`attention-task-source-${task.taskId}`"
                  >
                    {{ task.source }}
                  </span>
                  <span class="font-medium">{{ task.creatorName }}</span>
                  <span class="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-[0.68rem]">
                    {{ formatAttentionOrder(task) }}
                  </span>
                  <span class="truncate text-muted">{{ task.title }}</span>
                </div>
                <p
                  v-if="task.hasUnresolvedSaveIntent"
                  class="m-0 text-[0.68rem] text-amber-800 dark:text-amber-200"
                  :data-test="`attention-task-intent-meta-${task.taskId}`"
                >
                  预期云端文件：<code>{{ task.expectedRemoteFilename }}</code>
                  · {{ intentDetails(task) }}
                </p>
              </div>
              <div
                v-if="task.hasUnresolvedSaveIntent"
                class="flex flex-wrap items-center gap-1"
                :data-test="`unresolved-intent-actions-${task.taskId}`"
              >
                <button
                  type="button"
                  class="btn-ghost shrink-0 px-2 py-0.5 text-[0.7rem] text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                  :disabled="working"
                  title="确认已在百度网盘看到该压缩包后，标为已暂存并保留原意图证据，随后可直接下载与安全解包"
                  :data-test="`resolve-intent-staged-${task.taskId}`"
                  @click="!working && $emit('resolve-intent-tasks', { tasks: [task], resolution: 'mark_staged' })"
                >
                  核对已转存（标为已转存）
                </button>
                <button
                  type="button"
                  class="btn-ghost shrink-0 px-2 py-0.5 text-[0.7rem] text-amber-800 hover:bg-amber-500/10 dark:text-amber-200"
                  :disabled="working"
                  title="确认百度网盘未落盘后，清除旧意图并重排为待转存"
                  :data-test="`resolve-intent-requeue-${task.taskId}`"
                  @click="!working && $emit('resolve-intent-tasks', { tasks: [task], resolution: 'confirm_not_saved_requeue' })"
                >
                  确认未转存（重排）
                </button>
                <button
                  type="button"
                  class="btn-ghost shrink-0 px-2 py-0.5 text-[0.7rem] text-red-600 hover:bg-red-500/10 dark:text-red-400"
                  :disabled="working"
                  title="确认百度网盘未落盘后移出本批，保留原意图审计记录并释放条目回到追更雷达"
                  :data-test="`resolve-intent-cancel-${task.taskId}`"
                  @click="!working && $emit('resolve-intent-tasks', { tasks: [task], resolution: 'confirm_cancel' })"
                >
                  确认未转存（移出）
                </button>
              </div>
              <button
                v-else-if="task.failureStage !== 'publish_review'"
                type="button"
                class="btn-ghost shrink-0 px-2 py-0.5 text-[0.72rem]"
                :class="
                  task.status === 'claimed'
                    ? 'cursor-not-allowed text-muted opacity-55'
                    : 'text-red-600 hover:bg-red-500/10 dark:text-red-400'
                "
                :disabled="working || task.status === 'claimed'"
                :title="
                  task.status === 'claimed'
                    ? '插件正在转存本组任务，已保留其领取租约，请等待本组回执完成后再操作'
                    : '从当前批次移出此条任务'
                "
                :data-test="`cancel-task-${task.taskId}`"
                @click="!working && task.status !== 'claimed' && $emit('cancel-task', task)"
              >
                {{ task.status === 'claimed' ? '插件转存中' : '移出此项' }}
              </button>
            </div>
          </div>
        </details>
      </div>

      <div class="flex flex-wrap gap-3 text-[0.7rem] text-muted">
        <span>待转存 {{ batch.counts.pending }}</span>
        <span>领取中 {{ batch.counts.claimed }}</span>
        <span v-if="unresolvedIntentCount(batch) > 0" class="font-semibold text-amber-700 dark:text-amber-300">
          待核对意图 {{ unresolvedIntentCount(batch) }}
        </span>
        <span v-if="expiredClaimedCount(batch) > 0" class="font-semibold text-amber-700 dark:text-amber-300">
          已过期卡住 {{ expiredClaimedCount(batch) }}
        </span>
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
            <span
              v-for="src in batchSources(batch)"
              :key="`archived-${batch.id}-${src}`"
              class="rounded border border-border px-1.5 py-0.5 font-mono text-[0.66rem] text-muted"
              :data-test="`batch-source-badge-${batch.id}-${src}`"
            >
              {{ src }}
            </span>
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
import { useStagingBatchCopy } from '../../composables/useStagingBatchCopy';
import { RouterLink } from 'vue-router';
import type {
  UnresolvedIntentResolution,
  UpstreamStagingAttentionTask,
  UpstreamStagingBatchView
} from '../../api/upstream-radar';
import {
  batchStatusLabel,
  transferredCancellationCount,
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
  (e: 'release-stuck-batch', batchId: string): void;
  (e: 'cancel-batch', batch: UpstreamStagingBatchView): void;
  (e: 'cancel-task', task: UpstreamStagingAttentionTask): void;
  (e: 'resolve-intent-tasks', payload: { tasks: UpstreamStagingAttentionTask[]; resolution: UnresolvedIntentResolution }): void;
  (e: 'scan-inbox'): void;
  (e: 'unpack-all', targets: LiveStagingArchiveItem[]): void;
  (e: 'stop-batch-unpack'): void;
}>();

const { copying, copyFeedback, copyBatchId } = useStagingBatchCopy();

const activeBatches = computed(() =>
  props.batches.filter((b) => b.status !== 'completed' && b.status !== 'cancelled')
);

const batchGuidance = computed(() => activeBatches.value.map(batch => ({ batch, next: nextStepHint(batch) })));

const readyItems = computed(() => props.liveStagingItems.filter(item => !item.isProcessed && !item.isUnpacking));
const queueAction = computed(() => {
  if (!readyItems.value.length || props.batchUnpackProgress?.active) return '';
  const ids = new Set(readyItems.value.map(item => item.batchId));
  if (ids.size > 1) return `解包全部 ${ids.size} 批，共 ${readyItems.value.length} 个`;
  // A scan can include a batch outside the first 30 cards or still awaiting other receipts.
  const id = readyItems.value[0]!.batchId;
  if (batchGuidance.value.some(({ batch, next }) => batch.id === id && next.action === 'unpack')) return '';
  return `解包 ${id} 批次 ${readyItems.value.length} 个`;
});

const archivedBatches = computed(() =>
  props.batches.filter((b) => b.status === 'completed' || b.status === 'cancelled')
);

function activeTotal(batch: UpstreamStagingBatchView): number {
  return Math.max(0, batch.counts.total - batch.counts.cancelled);
}

function batchSources(batch: UpstreamStagingBatchView): string[] {
  const set = new Set<string>();
  for (const c of batch.creators ?? []) {
    if (c.source) set.add(c.source);
  }
  for (const t of batch.attentionTasks ?? []) {
    if (t.source) set.add(t.source);
  }
  return [...set].sort();
}

function unresolvedIntentCount(batch: UpstreamStagingBatchView): number {
  if (typeof batch.counts.unresolvedIntent === 'number') {
    return batch.counts.unresolvedIntent;
  }
  return (batch.attentionTasks ?? []).filter((t) => Boolean(t.hasUnresolvedSaveIntent)).length;
}

function retryableFailedCount(batch: UpstreamStagingBatchView): number {
  if (typeof batch.counts.retryableFailed === 'number') {
    return batch.counts.retryableFailed;
  }
  const unresolvedFailed = (batch.attentionTasks ?? []).filter(
    (t) => t.status === 'failed' && Boolean(t.hasUnresolvedSaveIntent)
  ).length;
  return Math.max(0, batch.counts.failed - unresolvedFailed);
}

function expiredClaimedCount(batch: UpstreamStagingBatchView): number {
  if (typeof batch.counts.expiredClaimed === 'number') {
    return batch.counts.expiredClaimed;
  }
  return (batch.attentionTasks ?? []).filter(
    (t) => t.status === 'claimed' && Boolean(t.claimExpired) && !t.hasUnresolvedSaveIntent
  ).length;
}

function hasProtectedInFlightTasks(batch: UpstreamStagingBatchView): boolean {
  return batch.counts.claimed > 0 || unresolvedIntentCount(batch) > 0;
}

function hasStagedOrDownloadedToCancel(batch: UpstreamStagingBatchView): boolean {
  return transferredCancellationCount(batch) > 0;
}

function cancellableBatchTaskCount(batch: UpstreamStagingBatchView): number {
  return batch.counts.pending + retryableFailedCount(batch) + transferredCancellationCount(batch);
}

function canShowCancelBatch(batch: UpstreamStagingBatchView): boolean {
  if (batch.counts.unpacking > 0) return false;
  if (!['open', 'staging', 'staged', 'downloaded'].includes(batch.status)) return false;
  return cancellableBatchTaskCount(batch) > 0 || hasProtectedInFlightTasks(batch);
}

function cancelBatchLabel(batch: UpstreamStagingBatchView): string {
  if (cancellableBatchTaskCount(batch) === 0) {
    return batch.counts.claimed > 0 ? '转存中不可取消' : '含待核对意图不可取消';
  }
  if (hasStagedOrDownloadedToCancel(batch)) {
    return '取消其余可取消项';
  }
  return hasProtectedInFlightTasks(batch) ? '取消未转存项' : '取消批次';
}

function cancelBatchTooltip(batch: UpstreamStagingBatchView): string {
  if (cancellableBatchTaskCount(batch) === 0) {
    return batch.counts.claimed > 0
      ? '当前仅剩插件领取中或含未决转存意图的任务，已保留租约与证据等待回执核对，不可直接取消'
      : '当前仅剩含未决云端转存意图的待核对任务，请先核对百度网盘实际结果并在下方明细执行人工核对处置，不可直接取消';
  }
  if (hasStagedOrDownloadedToCancel(batch)) {
    return '将取消待转存、可重试失败及已暂存/已下载任务（含转存后失败项，不会删除已转存到网盘或已下载到本地的文件，对应条目将回到追更雷达）。已领取、转存意图未决、等待区待复核及已解包/已入库任务将保留';
  }
  if (hasProtectedInFlightTasks(batch)) {
    return '仅取消未转存项（待转存与可重试失败任务）；插件领取中及含未决转存意图的任务将保留租约与证据，不会假装撤回云端操作';
  }
  return '取消当前批次中尚未进入转存/解包/入库的任务';
}

function batchLiveItems(batchId: string): LiveStagingArchiveItem[] {
  return props.liveStagingItems.filter((item) => item.batchId === batchId);
}

function batchReadyItems(batchId: string): LiveStagingArchiveItem[] {
  return readyItems.value.filter(item => item.batchId === batchId);
}

function batchAttentionTasks(batch: UpstreamStagingBatchView): UpstreamStagingAttentionTask[] {
  return batch.attentionTasks ?? [];
}

function batchUnresolvedIntentTasks(batch: UpstreamStagingBatchView): UpstreamStagingAttentionTask[] {
  return batchAttentionTasks(batch).filter(t => t.hasUnresolvedSaveIntent);
}

function intentDetails(task: UpstreamStagingAttentionTask): string {
  const registered = task.intentAt ? new Date(task.intentAt) : null;
  const time = registered && Number.isFinite(registered.getTime()) ? registered.toLocaleString('zh-CN', { hour12: false }) : '未知';
  return `领取次数 ${task.attemptCount} · 意图登记时间 ${time}`;
}

function trueAttentionTotal(batch: UpstreamStagingBatchView): number {
  return batch.counts.failed + batch.counts.pending + batch.counts.claimed;
}

function isAttentionTruncated(batch: UpstreamStagingBatchView): boolean {
  return trueAttentionTotal(batch) > batchAttentionTasks(batch).length;
}

function batchFailedTasks(batch: UpstreamStagingBatchView): UpstreamStagingAttentionTask[] {
  return batchAttentionTasks(batch).filter((t) => t.status === 'failed');
}

function batchNonFailedAttentionTasks(batch: UpstreamStagingBatchView): UpstreamStagingAttentionTask[] {
  return batchAttentionTasks(batch).filter((t) => t.status !== 'failed');
}

function primaryAttentionTasks(batch: UpstreamStagingBatchView): UpstreamStagingAttentionTask[] {
  const all = batchAttentionTasks(batch);
  const unresolved = all.filter((t) => Boolean(t.hasUnresolvedSaveIntent));
  const failed = all.filter((t) => t.status === 'failed' && !t.hasUnresolvedSaveIntent);
  const others = all.filter((t) => t.status !== 'failed' && !t.hasUnresolvedSaveIntent);
  const ordered = [...unresolved, ...failed, ...others];
  if (ordered.length <= 5) {
    return ordered;
  }
  const pinned = [...unresolved, ...failed];
  if (pinned.length > 0) {
    return pinned;
  }
  return others.slice(0, 5);
}

function overflowAttentionTasks(batch: UpstreamStagingBatchView): UpstreamStagingAttentionTask[] {
  const all = batchAttentionTasks(batch);
  if (all.length <= 5) return [];
  const primaryIds = new Set(primaryAttentionTasks(batch).map((t) => t.taskId));
  return all.filter((t) => !primaryIds.has(t.taskId));
}

function attentionLabel(task: UpstreamStagingAttentionTask): string {
  if (task.failureStage === 'publish_review') return '等待区发布待复核';
  if (task.failureStage === 'after_transfer') return '转存后处理失败';
  return task.status === 'failed' ? '转存失败' : task.status === 'claimed' ? '领取中' : '待转存';
}

function formatAttentionOrder(task: UpstreamStagingAttentionTask): string {
  if (task.sourceOrder != null && Number.isFinite(task.sourceOrder)) {
    return `NO.${String(task.sourceOrder).padStart(3, '0')}`;
  }
  return task.expectedRemoteFilename;
}

function buildBatchSteps(batch: UpstreamStagingBatchView) {
  const total = activeTotal(batch);
  const stagedOrBeyond =
    batch.counts.staged + batch.counts.downloaded + batch.counts.unpacking + batch.counts.unpacked + batch.counts.ingested;
  // b2 polish #4: partial failures no longer block steps 2/3/4 once pending=0 & claimed=0 & stagedOrBeyond>0
  const transferSettled = total > 0 && batch.counts.pending === 0 && batch.counts.claimed === 0 && stagedOrBeyond > 0;
  const liveItems = batchLiveItems(batch.id);
  const localProgressCount = batch.counts.downloaded + batch.counts.unpacking + batch.counts.unpacked + batch.counts.ingested;
  const step2Done = transferSettled && (liveItems.length > 0 || localProgressCount > 0);
  const step3Count = batch.counts.unpacked + batch.counts.ingested;
  const step3Target = transferSettled ? stagedOrBeyond : total;
  const step3Done =
    transferSettled &&
    step3Target > 0 &&
    step3Count >= step3Target &&
    batch.counts.staged === 0 &&
    batch.counts.downloaded === 0 &&
    batch.counts.unpacking === 0;
  const step4Count = batch.counts.ingested;
  const step4Done = total > 0 && step4Count >= total;

  return [
    {
      key: 'stage',
      label:
        batch.counts.postTransferFailed || batch.counts.publishReviewFailed
          ? `1. 转存后待核对 ${(batch.counts.postTransferFailed ?? 0) + (batch.counts.publishReviewFailed ?? 0)}`
          : batch.counts.failed > 0 && transferSettled
            ? `1. 插件转存 ${stagedOrBeyond}/${total}（失败 ${batch.counts.failed}）`
            : `1. 插件转存 ${stagedOrBeyond}/${total}`,
      state: transferSettled ? 'done' : 'active'
    },
    {
      key: 'download',
      label: '2. 客户端下载',
      state: step2Done ? 'done' : transferSettled ? 'active' : 'pending'
    },
    {
      key: 'unpack',
      label: `3. 安全解包 ${step3Count}/${step3Target || total}`,
      state: step3Done ? 'done' : step2Done ? 'active' : 'pending'
    },
    {
      key: 'ingest',
      label: `4. 本地入库 ${step4Count}/${total}`,
      state: step4Done ? 'done' : step3Count > 0 ? 'active' : 'pending'
    }
  ] as const;
}

function failureHint(batch: UpstreamStagingBatchView): string {
  const retry = retryableFailedCount(batch);
  const protectedCount = Math.max(0, batch.counts.failed - retry);
  const transferIssues = (batch.counts.postTransferFailed ?? 0) + (batch.counts.publishReviewFailed ?? 0)
    || Math.max(0, protectedCount - unresolvedIntentCount(batch));
  const intents = Math.max(0, protectedCount - transferIssues);
  if (intents === batch.counts.failed) {
    return `本批 ${intents} 条失败任务均含未决云端转存意图，请先核对百度网盘实际结果，再在明细中执行人工核对处置。`;
  }
  const parts: string[] = [];
  if (retry) parts.push(`${retry} 条转存失败，可重试或移出。`);
  if (intents) parts.push(`${intents} 条含未决转存意图，请核对网盘回执。`);
  if (transferIssues) parts.push(`${transferIssues} 条需要核对解包记录或等待区，请勿重复转存。`);
  return parts.join(' ');
}

function nextStepHint(batch: UpstreamStagingBatchView): {
  message: string;
  action: 'stop' | 'copy-batch' | 'release-stuck' | 'retry' | 'scan' | 'unpack' | 'local-admission' | 'none';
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
  const stagedOrBeyond =
    batch.counts.staged + batch.counts.downloaded + batch.counts.unpacking + batch.counts.unpacked + batch.counts.ingested;
  const transferSettled = total > 0 && batch.counts.pending === 0 && batch.counts.claimed === 0 && stagedOrBeyond > 0;

  if (!transferSettled) {
    if (batch.counts.pending === 0 && batch.counts.claimed === 0 && batch.counts.failed > 0) {
      return {
        message: failureHint(batch),
        action: retryableFailedCount(batch) ? 'retry' : 'none'
      };
    }
    if (batch.counts.pending === 0 && expiredClaimedCount(batch) > 0 && unresolvedIntentCount(batch) === 0) {
      return {
        message: `本批有 ${expiredClaimedCount(batch)} 条插件领取已超时卡住（未登记云端转存意图），可安全释放后重新转存。`,
        action: 'release-stuck'
      };
    }
    if (batch.counts.pending === 0 && unresolvedIntentCount(batch) > 0 && retryableFailedCount(batch) === 0) {
      return {
        message: `本批有 ${unresolvedIntentCount(batch)} 条任务已登记云端转存意图等待人工核对，请核实百度网盘后在下方明细处置。`,
        action: 'none'
      };
    }
    if (batch.counts.pending === 0) {
      return {
        message: batch.counts.claimed > 0 ? '助手正在转存，请等待回执。' : '暂无待转存项，请刷新批次状态。',
        action: 'none'
      };
    }
    return {
      message: `待转存 ${batch.counts.pending} 套。复制批次号，在 Chrome「CosGallery 多源转存助手」中粘贴并选中，核对范围后启动。`,
      action: 'copy-batch'
    };
  }

  const failedSuffix = batch.counts.failed > 0 ? ' ' + failureHint(batch) : '';
  const readyToUnpack = batchReadyItems(batch.id).length;
  if (readyToUnpack > 0) {
    return {
      message: `已扫到 ${readyToUnpack} 个待解包压缩包，可直接开始串行安全解包。${failedSuffix}`,
      action: 'unpack'
    };
  }
  if (batch.counts.unpacked > 0 && batch.counts.staged === 0 && batch.counts.downloaded === 0 && batch.counts.unpacking === 0) {
    return {
      message: `已有 ${batch.counts.unpacked} 套解包完成，可前往本地入库确认落盘。${failedSuffix}`,
      action: 'local-admission'
    };
  }
  if (
    batch.counts.ingested > 0 &&
    batch.counts.staged === 0 &&
    batch.counts.downloaded === 0 &&
    batch.counts.unpacking === 0 &&
    batch.counts.unpacked === 0 &&
    batch.counts.failed > 0
  ) {
    return {
      message: `已有 ${batch.counts.ingested} 套入库。${failedSuffix}`,
      action: 'none'
    };
  }
  return {
    message: `请用网盘客户端将本批次文件夹下载至原始包区，然后点击扫描。${failedSuffix}`,
    action: 'scan'
  };
}
</script>
