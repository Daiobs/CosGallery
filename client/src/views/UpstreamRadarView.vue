<template>
  <section ref="radarRoot" class="upstream-radar space-y-3" data-test="upstream-radar-view" @click="handleDocumentClick">
    <div class="card space-y-2.5 p-3 sm:p-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="m-0 shrink-0 text-base font-semibold sm:text-lg">追更雷达</h2>
        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="btn-primary px-3 py-1.5 text-xs"
            :disabled="viewActionsBlocked || !hasConfiguredDomain || overview.length === 0"
            data-test="sync-now-btn"
            title="访问上游网站，检查是否有更新"
            @click="runSync()"
          >
            {{ syncing ? '检查中…' : '检查上游' }}
          </button>
          <div ref="maintenanceMenuContainerRef" class="relative" @keydown="onMenuKeydown">
            <button
              type="button"
              class="btn-ghost px-2.5 py-1.5 text-xs"
              :disabled="busy"
              aria-haspopup="menu"
              :aria-expanded="showMaintenanceMenu"
              data-test="radar-maintenance-menu-btn"
              @click="toggleMaintenanceMenu"
            >
              更多维护 ▾
            </button>
            <div
              v-if="showMaintenanceMenu"
              role="menu"
              aria-label="更多维护"
              data-test="radar-maintenance-menu"
              class="absolute right-0 z-30 mt-1.5 w-60 max-w-[80vw] rounded-lg border border-border bg-surface p-1.5 text-xs shadow-lg"
            >
              <button
                type="button"
                role="menuitem"
                tabindex="-1"
                class="flex w-full rounded-md px-2.5 py-2 text-left hover:bg-surface-hover disabled:opacity-45"
                :disabled="busy"
                data-test="feed-refresh-btn"
                title="只读取本地记录，不访问上游网站"
                @click="showMaintenanceMenu = false; loadAll(true)"
              >
                重读本地列表
              </button>
              <button
                type="button"
                role="menuitem"
                tabindex="-1"
                class="flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left hover:bg-surface-hover disabled:opacity-45"
                :disabled="viewActionsBlocked || !hasConfiguredDomain || overview.length === 0"
                data-test="force-full-sync-btn"
                @click="runFullSyncFromMenu"
              >
                <span>全量核查全部订阅</span>
              </button>
              <button
                type="button"
                role="menuitem"
                tabindex="-1"
                class="flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left hover:bg-surface-hover disabled:opacity-45"
                :disabled="busy"
                data-test="toggle-config-btn"
                @click="openConfigModal"
              >
                <span>上游网站与巡检设置</span>
              </button>
              <button
                type="button"
                role="menuitem"
                tabindex="-1"
                class="flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left hover:bg-surface-hover disabled:opacity-45"
                :disabled="viewActionsBlocked || !hasConfiguredDomain"
                data-test="open-cold-start-btn"
                @click="openColdStartWizard"
              >
                <span>绑定追更博主</span>
              </button>
              <button
                type="button"
                role="menuitem"
                tabindex="-1"
                class="flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left hover:bg-surface-hover disabled:opacity-45"
                :disabled="viewActionsBlocked || ownedOverviewItems.length === 0"
                data-test="open-global-backlog-btn"
                @click="openGlobalBacklogModal"
              >
                <span>清理历史旧账与批量核销</span>
                <span
                  v-if="summary && !sourceMismatch && (summary.ownedLikelyOwnedConfirmable ?? 0) > 0"
                  class="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[0.68rem] font-semibold text-amber-700 dark:text-amber-300"
                >
                  {{ summary.ownedLikelyOwnedConfirmable }}
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                tabindex="-1"
                class="flex w-full rounded-md px-2.5 py-2 text-left hover:bg-surface-hover"
                data-test="radar-help-btn"
                @click="showMaintenanceMenu = false; showHelpModal = true"
              >
                追更雷达说明
              </button>
            </div>
          </div>
        </div>
      </div>

      <div
        v-if="summary && !sourceMismatch && summary.circuitOpenCount > 0"
        class="text-xs font-semibold text-amber-700 dark:text-amber-300"
        data-test="circuit-open-pill"
      >
        解析熔断涉及 {{ summary.circuitOpenCount }} 位博主，相关订阅本次未更新条目
      </div>
      <details v-if="summary && !sourceMismatch" class="text-xs text-muted" data-test="radar-stat-strip">
        <summary class="cursor-pointer leading-5">
          待补来源 <strong class="text-foreground" data-test="metric-net-missing">{{ summary.ownedNetMissing }}</strong> 条
          · {{ summary.ownedCreatorsWithNetMissing }} 位博主
          <span v-if="unparsed.lineCount" data-test="radar-unparsed-total">
            · 上次解析有 {{ unparsed.lineCount }} 行未识别（{{ unparsed.subscriptions.length }} 个订阅）
          </span>
          <span class="ml-1 text-accent">详情</span>
        </summary>
        <div class="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 leading-5">
          <span>追更 <strong data-test="metric-subscribed">{{ summary.ownedSubscribedCreators }}</strong> 位</span>
          <span v-if="summary.rosterOnlySubscribedCreators">观察名单 {{ summary.rosterOnlySubscribedCreators }} 位</span>
          <span>疑似已有 <strong data-test="metric-likely-owned">{{ summary.totalLikelyOwned }}</strong> 条
            <template v-if="summary.totalLikelyOwnedConfirmable > 0">（可核销 {{ summary.totalLikelyOwnedConfirmable }} 条）</template>
          </span>
          <span>上次检查 {{ formatTime(summary.lastSyncedAt) }}</span>
          <span
            v-for="(src, index) in headerDomainSources"
            :key="src.source"
            class="break-all"
            :data-test="index === 0 ? 'active-domain-pill' : `active-domain-pill-${src.source}`"
          >{{ src.source }} · {{ src.activeDomain || '未配置镜像域名' }}</span>
        </div>
        <div v-if="unparsed.lineCount" class="mt-2 space-y-1 leading-5" data-test="radar-unparsed-details">
          <p class="m-0">未识别的行可能是说明文字，行数不代表缺少的作品数。</p>
          <ul class="m-0 max-h-48 list-none overflow-y-auto p-0">
            <li
              v-for="sub in unparsed.subscriptions"
              :key="sub.subscriptionId"
              class="flex flex-wrap items-center gap-x-2 py-0.5"
            >
              <span class="break-all text-foreground">{{ sub.creatorName }} · {{ sub.source }} · {{ sub.sourceCollectionId }}</span>
              <span>{{ sub.lastUnparsedLineCount }} 行未识别</span>
              <span v-if="sub.circuitBreakerTripped" class="text-amber-700 dark:text-amber-300">解析熔断，本次未更新条目</span>
              <a
                v-if="sub.collectionUrl?.startsWith('https://')"
                :href="sub.collectionUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="text-accent hover:underline"
                :aria-label="`查看 ${sub.creatorName} · ${sub.source} · ${sub.sourceCollectionId} 的原帖`"
              >查看原帖 ↗</a>
            </li>
          </ul>
        </div>
      </details>

      <!-- Dual View Mode Switcher + Peer Multi-Source Filter Bar -->
      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5">
        <div class="flex flex-wrap items-center gap-2">
          <div
            class="inline-flex flex-wrap rounded-lg border border-border bg-bg/60 p-0.5 text-xs"
            role="tablist"
            aria-label="追更雷达视图切换"
            data-test="radar-view-mode-switcher"
          >
            <button
              type="button"
              role="tab"
              :aria-selected="viewMode === 'feed'"
              class="rounded-md px-3 py-1 font-medium transition-colors"
              :class="viewMode === 'feed' ? 'bg-accent text-white shadow-xs' : 'text-muted hover:text-foreground'"
              data-test="radar-view-mode-feed"
              :disabled="enqueuing"
              @click="setViewMode('feed')"
            >
              待补列表<template v-if="pendingFeed && !pendingFeedStale">（{{ pendingFeed.totalEntries }} 条）</template>
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="viewMode === 'creators'"
              class="rounded-md px-3 py-1 font-medium transition-colors"
              :class="viewMode === 'creators' ? 'bg-accent text-white shadow-xs' : 'text-muted hover:text-foreground'"
              data-test="radar-view-mode-creators"
              :disabled="enqueuing"
              @click="setViewMode('creators')"
            >
              按博主<template v-if="hasLoadedOnce && !sourceMismatch">（{{ ownedUniqueCreatorCount }} 位）</template>
            </button>
          </div>

          <!-- Peer Source Filter Strip: shown ONLY when >= 2 active/configured sources exist -->
          <div
            v-if="visibleSources.length >= 2"
            class="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-bg/50 p-0.5 text-xs"
            role="group"
            aria-label="按上游站点筛选"
            data-test="radar-source-filter-bar"
          >
            <button
              type="button"
              class="rounded-md px-2.5 py-1 font-medium transition-colors disabled:opacity-60"
              :class="selectedSourceFilter === 'all' ? 'bg-surface font-semibold text-foreground shadow-xs' : 'text-muted hover:text-foreground'"
              :disabled="syncing || confirming || enqueuing"
              data-test="radar-source-filter-all"
              @click="setSourceFilter('all')"
            >
              全部站点
            </button>
            <button
              v-for="src in visibleSources"
              :key="src.source"
              type="button"
              class="inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors disabled:opacity-60"
              :class="selectedSourceFilter === src.source ? 'bg-surface font-semibold text-foreground shadow-xs' : 'text-muted hover:text-foreground'"
              :disabled="syncing || confirming || enqueuing"
              :data-test="`radar-source-filter-${src.source}`"
              @click="setSourceFilter(src.source)"
            >
              <span class="font-mono">{{ src.source }}</span>
              <span v-if="src.supportsAutomatedStaging === false" class="text-[0.65rem] text-amber-700 dark:text-amber-300" title="暂不支持自动转存，支持追更与手动解包">
                仅追更
              </span>
            </button>
          </div>
        </div>

        <span
          v-if="cartItems.length > 0"
          class="rounded-full bg-accent/15 px-2.5 py-0.5 text-xs font-semibold text-accent"
          data-test="radar-cart-pill"
        >
          购物车已选 {{ cartCreatorCount }} 位博主 · {{ cartItems.length }} 条
        </span>
      </div>

      <div
        v-for="alertSrc in persistentPartialSyncAlertSources"
        :key="`partial-${alertSrc.source}`"
        class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        role="alert"
        data-test="radar-partial-sync-alert"
        :data-source="alertSrc.source"
      >
        <span>
          <strong v-if="visibleSources.length >= 2" class="mr-1 font-mono">[{{ alertSrc.source }}]</strong>
          {{ alertSrc.lastSyncError || '上次增量同步未完整完成，游标未前推，请执行一次全量核查以防漏检。' }}
        </span>
        <button
          type="button"
          class="btn-ghost shrink-0 border-amber-500/40 px-2.5 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-500/15 dark:text-amber-100"
          :disabled="viewActionsBlocked || alertSrc.mirrorDomains.length === 0 || overview.length === 0"
          data-test="partial-alert-full-sync-btn"
          @click="runSync({ source: alertSrc.source, force: true })"
        >
          {{ syncing ? '正在全量核查...' : visibleSources.length >= 2 ? `全量核查 ${alertSrc.source}` : '全量核查全部订阅' }}
        </button>
      </div>
      <div
        v-if="notice"
        class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300"
        role="status"
        data-test="radar-notice"
      >
        <span class="min-w-0 break-words">{{ notice }}</span>
        <button
          v-if="lastEnqueuedBatchId" type="button" class="btn-ghost text-xs" :disabled="copying"
          data-test="notice-copy-batch" @click="copyBatchId(lastEnqueuedBatchId)"
        >复制批次号</button>
        <RouterLink
          v-if="lastEnqueuedBatchId"
          :to="{ name: 'upstream-staging' }"
          class="font-semibold text-emerald-800 underline dark:text-emerald-200"
          data-test="notice-goto-staging-link"
        >
          前往转存与解包 →
        </RouterLink>
        <span v-if="lastEnqueuedBatchId && copyFeedback?.id === lastEnqueuedBatchId" class="basis-full">{{ copyFeedback.message }}</span>
      </div>
      <div
        v-if="lastPeerSkipEntries.length > 0 && !error"
        class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-100"
        role="status"
        data-test="peer-skip-notice"
      >
        <div class="space-y-0.5">
          <div>
            跨站防重跳过 <strong>{{ lastPeerSkipEntries.length }}</strong> 条来源记录。请核对已加入批次或正在解包的对应条目。
          </div>
          <div class="text-[0.72rem] text-amber-800/90 dark:text-amber-200/90">
            {{ formatPeerSkipEntriesSummary(lastPeerSkipEntries) }}
          </div>
        </div>
        <button
          v-if="pendingPeerDuplicateRetry"
          type="button"
          class="btn-ghost shrink-0 border-amber-500/40 px-2.5 py-0.5 text-xs font-semibold text-amber-900 hover:bg-amber-500/15 dark:text-amber-100"
          :disabled="peerRetryBlocked"
          data-test="force-peer-duplicate-btn"
          @click="retryPendingPeerDuplicateOverride"
        >
          对跳过项仍强制加入批次
        </button>
      </div>
      <div
        v-if="error || showSourceFailure"
        class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
        role="alert"
        data-test="radar-error"
      >
        <div class="space-y-0.5">
          <span>{{ error || sourceLoadError || '读取本地站点数据失败，请重试。' }}</span>
          <div
            v-if="lastPeerSkipEntries.length > 0"
            class="text-[0.72rem] opacity-90"
            data-test="peer-skip-error-details"
          >
            {{ formatPeerSkipEntriesSummary(lastPeerSkipEntries) }}
          </div>
          <p v-if="pendingPeerDuplicateRetry?.kind === 'whole_creator'" class="m-0">
            将重新核对 {{ pendingPeerDuplicateRetry.creatorName }} 在 {{ pendingPeerDuplicateRetry.source }} 的整个订阅，新增待补项也可能加入批次。
          </p>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <button
            v-if="showSourceFailure"
            type="button"
            class="btn-ghost shrink-0 border-red-500/40 px-2.5 py-0.5 text-xs font-semibold text-red-800 hover:bg-red-500/15 dark:text-red-200"
            :disabled="loading || enqueuing"
            data-test="radar-error-retry-btn"
            @click="loadAll(true)"
          >
            重试加载
          </button>
          <button
            v-if="pendingPeerDuplicateRetry"
            type="button"
            class="btn-ghost shrink-0 border-red-500/40 px-2.5 py-0.5 text-xs font-semibold text-red-800 hover:bg-red-500/15 dark:text-red-200"
            :disabled="peerRetryBlocked"
            data-test="force-peer-duplicate-btn"
            @click="retryPendingPeerDuplicateOverride"
          >
            {{ pendingPeerDuplicateRetry.kind === 'whole_creator' ? '仍强制加入整个订阅' : '仅强制加入跳过项' }}
          </button>
        </div>
      </div>
      <p v-if="retryBatchUnavailable" class="m-0 text-xs text-muted" role="status">
        原批次已不在可追加列表，请先核对批次状态。
      </p>
      <p v-else-if="lastPeerSkipEntries.length && !pendingPeerDuplicateRetry" class="m-0 text-xs text-muted" role="status">
        操作目标已更改，请重新提交以核对跨站占用。
      </p>
    </div>

    <!-- View A (Default): Cross-Creator Pending New Releases Feed + Shared Cart -->
    <RadarPendingFeedView
      v-if="viewMode === 'feed'"
      :initial-controls="feedControls"
      @remember-controls="feedControls = $event"
      :feed="pendingFeed"
      :feed-error="pendingFeedError"
      :stale="pendingFeedStale"
      :loading="pendingFeedLoading || loading || enqueuing"
      :busy="viewActionsBlocked"
      :has-configured-domain="hasConfiguredDomain"
      :has-subscriptions="overview.length > 0"
      :cart-entry-ids="cartEntryIdSet"
      :cart-items="cartItems"
      :open-staging-batches="openStagingBatches"
      :target-staging-batch-id="targetStagingBatchId"
      @update:target-staging-batch-id="chooseStagingBatch"
      :any-modal-open="anyModalOpen"
      :ambiguous-skip-targets="lastAmbiguousSkipTargets"
      :unsupported-staging-sources="unsupportedStagingSources"
      @refresh="loadAll(true)"
      @open-config="openConfigModal"
      @open-cold-start="openColdStartWizard"
      @inspect-creator="inspectCreatorFromFeed"
      @ignore-entry="ignoreEntryFromFeed"
      @toggle-cart-entry="handleToggleCartEntry"
      @set-cart-entries="handleSetCartEntries"
      @clear-cart="clearCartSelection"
      @submit-cart="enqueueCartToStaging"
      @switch-to-new-batch="chooseStagingBatch('')"
    />

    <!-- View B: Classic 2-Column Per-Creator Reconciliation Workspace -->
    <template v-else>
      <div
        v-if="loading && (!hasLoadedOnce || sourceMismatch)"
        class="card p-8 text-center text-xs text-muted"
        data-test="creators-loading-state"
      >
        正在读取本地追更博主列表…
      </div>

      <div
        v-else-if="!hasLoadedOnce && sourceLoadFailed"
        class="card space-y-2.5 border-red-500/35 bg-red-500/5 p-6 text-center text-xs text-red-700 dark:text-red-300"
        role="alert"
        data-test="creators-initial-error-state"
      >
        <p class="m-0 font-medium">加载追更雷达失败：{{ sourceLoadError || error || '请稍后重试' }}</p>
        <button
          type="button"
          class="btn-primary text-xs"
          :disabled="loading"
          data-test="creators-initial-retry-btn"
          @click="loadAll(true)"
        >
          重试加载
        </button>
      </div>

      <div
        v-else-if="sourceMismatch"
        class="card space-y-2.5 border-amber-500/35 bg-amber-500/5 p-6 text-center text-xs text-amber-800 dark:text-amber-200"
        role="alert"
        data-test="creators-stale-source-state"
      >
        <p class="m-0 font-medium">站点数据尚未加载成功，已隐藏上一站点的过期博主列表与详情以防误操作。</p>
        <button
          type="button"
          class="btn-primary text-xs"
          :disabled="loading || enqueuing"
          data-test="creators-stale-retry-btn"
          @click="loadAll(true)"
        >
          重试加载当前站点
        </button>
      </div>

      <div v-else class="grid gap-5 lg:grid-cols-[22rem_minmax(0,1fr)]">
        <RadarCreatorSidebar
          :overview="overview"
          :filtered-overview="filteredOverview"
          :owned-count="ownedUniqueCreatorCount"
          :roster-only-count="rosterOnlyUniqueCreatorCount"
          :roster-only-subscription-count="rosterOnlyOverviewItems.length"
          :active-source-filter="loadedSourceFilter"
          :roster-scope-breakdown="rosterScopeBreakdown"
          :selected-creator-id="selectedCreatorId"
          :has-configured-domain="hasConfiguredDomain"
          :show-source-badges="visibleSources.length >= 2"
          :loading="loading || enqueuing"
          :busy="viewActionsBlocked"
          :source-mismatch="sourceMismatch"
          v-model:active-creator-group="activeCreatorGroup"
          v-model:creator-search="creatorSearch"
          v-model:creator-sort="creatorSort"
          v-model:creator-only-with-missing="creatorOnlyWithMissing"
          v-model:creator-only-recent-7d="creatorOnlyRecent7d"
          v-model:creator-only-liked="creatorOnlyLiked"
          v-model:creator-only-confirmable="creatorOnlyConfirmable"
          v-model:confirming-batch-remove-roster="confirmingBatchRemoveRoster"
          @refresh="loadAll(true)"
          @select-creator="(id) => selectCreator(id)"
          @batch-remove-roster="batchRemoveRosterSubscriptions"
          @open-config="openConfigModal"
          @open-cold-start="openColdStartWizard"
        />

        <RadarCreatorDetailPanel
          :reconciliation="reconciliation"
          :initial-confirm-exclusions="confirmExclusions"
          @remember-confirm-exclusions="confirmExclusions = $event"
          :creator-subscriptions="selectedCreatorSubscriptions"
          :has-configured-domain="hasConfiguredDomain"
          :source-has-configured-domain="reconciliationSourceHasDomain"
          :source-supports-automated-staging="reconciliationSourceSupportsAutomatedStaging"
          :loading="detailLoading"
          :error="detailError"
          :busy="detailActionsBlocked"
          :source-mismatch="sourceMismatch"
          :open-staging-batches="openStagingBatches"
          :target-staging-batch-id="targetStagingBatchId"
          @update:target-staging-batch-id="chooseStagingBatch"
          :confirming-remove-sub-id="confirmingRemoveSubId"
          v-model:confirming-ignore-all-missing="confirmingIgnoreAllMissing"
          :cart-entry-ids="cartEntryIdSet"
          @retry-detail="retrySelectCurrentCreator"
          @toggle-cart-entry="handleToggleCartEntry"
          @set-cart-entries="handleSetCartEntries"
          @select-subscription="selectCreatorSubscription"
          @sync-creator="({ creatorId, source, subscriptionId }) => runSync({ creatorId, source, subscriptionId, force: true })"
          @request-remove-subscription="requestRemoveSubscription"
          @confirm-remove-subscription="removeCurrentSubscription"
          @cancel-remove-subscription="confirmingRemoveSubId = null"
          @enqueue-selected="(ids) => enqueueSelectedToStaging(ids)"
          @enqueue-creator="enqueueWholeCreatorToStaging"
          @ignore-before-order="ignoreBeforeOrderCutoff"
          @ignore-all-missing="ignoreAllCurrentMissing"
          @ignore-single="ignoreSingleEntry"
          @unignore-single="unignoreSingleEntry"
          @unignore-all="unignoreAllEntries"
          @confirm-legacy="confirmAllLegacyOwned"
          @confirm-manual-batch="confirmManualSelectedBatch"
          @assign-single="
            ({ entryId, localWorkId, expectedDeclarationFingerprint }) =>
              assignSingleCandidate(entryId, localWorkId, expectedDeclarationFingerprint)
          "
        />
      </div>

      <!-- Cross-Creator Shared Cart Bar stays accessible when cart holds items from other creators or other sources -->
      <RadarStagingCartBar
        v-if="!sourceMismatch && hasLoadedOnce && cartHasOtherCreators"
        :cart-items="cartItems"
        :open-staging-batches="openStagingBatches"
        :target-staging-batch-id="targetStagingBatchId"
        @update:target-staging-batch-id="chooseStagingBatch"
        :busy="viewActionsBlocked"
        :any-modal-open="anyModalOpen"
        :ambiguous-skip-targets="lastAmbiguousSkipTargets"
        :unsupported-staging-sources="unsupportedStagingSources"
        @clear="clearCartSelection"
        @submit="enqueueCartToStaging"
        @switch-to-new-batch="chooseStagingBatch('')"
      />
    </template>

    <!-- Progressive Disclosure Modals via Shared UpstreamModalShell -->
    <RadarSourceConfigModal
      :open="showConfig"
      :sources="sources"
      :initial-source="preferredModalSource"
      :busy="busy"
      :source-mismatch="sourceMismatch"
      :error="error"
      :notice="notice"
      @close="showConfig = false"
      @save="saveConfig"
      @sync-source="({ source, force }) => runSync({ source, force })"
    />

    <RadarColdStartModal
      :open="showColdStart"
      :sources="sources"
      :selected-source="coldStartSource"
      :preview="coldStartPreview"
      :scanning-index="scanningIndex"
      :busy="loading || syncing || confirming"
      :error="error"
      :notice="notice"
      @close="closeColdStartModal"
      @change-source="changeColdStartSource"
      @scan="scanColdStartIndex"
      @commit="commitColdStartSelections"
    />

    <RadarBacklogModal
      :open="showGlobalBacklog"
      :sources="backlogEligibleSources"
      :selected-source="backlogSource"
      :preview="backlogPreview"
      :loading="backlogLoading"
      :working="backlogWorking"
      :progress-text="backlogProgressText"
      :error="error"
      :notice="notice"
      @close="closeBacklogModal"
      @change-source="changeBacklogSource"
      @refresh="loadGlobalBacklogPreview"
      @execute-hwm="executeGlobalHwmCleanup"
      @restore-hwm="executeGlobalHwmRestore"
      @execute-tier0="executeGlobalTier0Confirm"
      @execute-manual="executeGlobalManualConfirm"
    />

    <UpstreamModalShell
      :open="showHelpModal"
      title="追更雷达工作原理"
      max-width-class="max-w-lg"
      panel-test-id="radar-help-modal"
      @close="showHelpModal = false"
    >
      <div class="space-y-2.5 text-xs leading-6 text-muted">
        <p class="m-0">• 只在独立更新清单中记录网站新图，绝不提前向正式图库写入未下载的空作品。</p>
        <p class="m-0">• 区分「已收录追更」与「0 套观察名单」；0 套名单不计入顶部追更红点，可随时批量移出。</p>
        <p class="m-0">• 核销本地已有旧图时，以本地已收录作品为准保留原有收录记录，确保不会误报缺失或回退。</p>
        <p class="m-0">• 勾选待补新图加入转存批次后，请前往「转存与解包」跟踪插件转存、下载与安全解包。</p>
      </div>
    </UpstreamModalShell>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue';
import { useUpstreamActionMenu } from '../composables/useUpstreamActionMenu';
import { RouterLink } from 'vue-router';

import { RequestError } from '../api/http';
import {
  batchDeleteUpstreamSubscriptions,
  commitUpstreamBindings,
  confirmLegacyLocalCoverage,
  createOrAppendUpstreamStagingBatch,
  deleteUpstreamSubscription,
  fetchCreatorReconciliation,
  fetchUpstreamBacklogPreview,
  fetchUpstreamOverview,
  fetchUpstreamPendingFeed,
  fetchUpstreamSources,
  fetchUpstreamStagingBatches,
  ignoreUpstreamEntries,
  ignoreUpstreamHistoricalBacklog,
  previewUpstreamColdStart,
  restoreUpstreamHistoricalBacklog,
  triggerUpstreamSync,
  unignoreUpstreamEntries,
  updateUpstreamSource,
  type BacklogPreviewHwmCreator,
  type BacklogPreviewTier0Creator,
  type ColdStartPreviewResult,
  type CreatorReconciliationResult,
  type SkippedAmbiguousStagingTarget,
  type SkippedPeerInFlightEntry,
  type UpstreamBacklogPreviewResult,
  type UpstreamPendingFeedResult,
  type UpstreamRadarOverviewItem,
  type UpstreamRadarSummary,
  type UpstreamSourceSummary,
  type UpstreamStagingBatchView
} from '../api/upstream-radar';
import RadarBacklogModal, { type SelectedGlobalManualGroup } from '../components/upstream/RadarBacklogModal.vue';
import RadarColdStartModal, { type ColdStartBindingSubmission } from '../components/upstream/RadarColdStartModal.vue';
import RadarCreatorDetailPanel, { type RadarConfirmExclusions } from '../components/upstream/RadarCreatorDetailPanel.vue';
import RadarCreatorSidebar, { type CreatorGroupMode, type CreatorSortMode } from '../components/upstream/RadarCreatorSidebar.vue';
import RadarPendingFeedView, { type RadarFeedControls } from '../components/upstream/RadarPendingFeedView.vue';
import RadarSourceConfigModal from '../components/upstream/RadarSourceConfigModal.vue';
import RadarStagingCartBar from '../components/upstream/RadarStagingCartBar.vue';
import UpstreamModalShell from '../components/upstream/UpstreamModalShell.vue';
import { useStagingBatchCopy } from '../composables/useStagingBatchCopy';
import { useAdmissionRoute } from '../utils/admission-route';
import {
  getAdmissionPipelineDirtyVersion,
  notifyAdmissionPipelineUpdated,
  UPSTREAM_RADAR_UPDATED_EVENT
} from '../utils/admission-pipeline-events';
import {
  findDuplicateLocalWorkIds,
  formatTime,
  isEntryUnnumbered,
  isEntryUnpackOccupied,
  isOwnedItem,
  isStagingBatchAppendable,
  isUpstreamMissingPlaceholder,
  parseTimestampMs,
  unpackStatusText,
  type RadarCartItem
} from '../utils/upstream-radar-formatters';

const MAX_CONFIRM_BATCH_SIZE = 500;
const RADAR_VIEW_MODE_STORAGE_KEY = 'cosgallery:radar-view-mode';
type RadarViewMode = 'feed' | 'creators';

function readStoredRadarViewMode(): RadarViewMode {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(RADAR_VIEW_MODE_STORAGE_KEY) : null;
    if (raw === 'creators' || raw === 'feed') return raw;
  } catch {
    // Ignore storage read errors in restricted contexts.
  }
  return 'feed';
}

// Guardrail 3: KeepAlive route scope isolation
const { current: routeCurrent } = useAdmissionRoute('upstream-radar');
const pipelineVersion = computed(() => getAdmissionPipelineDirtyVersion('radar'));
let readVersion = pipelineVersion.value;

function emitRadarUpdated(actionableBadgeCount?: number) {
  notifyAdmissionPipelineUpdated({
    sourceTab: 'radar',
    legacyRadarDetail: typeof actionableBadgeCount === 'number' ? { totalNetMissing: actionableBadgeCount } : undefined
  });
}

const viewMode = ref<RadarViewMode>(readStoredRadarViewMode());
const radarRoot = ref<HTMLElement | null>(null);
const feedControls = ref<RadarFeedControls>();
const confirmExclusions = shallowRef<RadarConfirmExclusions>();
let returnToSubscription: number | undefined;
const selectedSourceFilter = ref<string>('all');
const loadedSourceFilter = ref<string>('all');
const loadedPendingFeedSource = ref<string | null>(null);
const sourceLoadFailed = ref(false);
const sources = ref<UpstreamSourceSummary[]>([]);
const overview = ref<UpstreamRadarOverviewItem[]>([]);
// The feed is replaced as a whole. Selections and filters live outside the response.
const pendingFeed = shallowRef<UpstreamPendingFeedResult | null>(null);
const pendingFeedLoading = ref(false);
const pendingFeedError = ref('');
const hasLoadedOnce = ref(false);
const selectedCreatorId = ref<number | null>(null);
const selectedSubscriptionId = ref<number | null>(null);
const selectedDetailSource = ref<string | null>(null);
const reconciliation = ref<CreatorReconciliationResult | null>(null);
const detailLoading = ref(false);
const detailError = ref('');
let loadAllSeq = 0;
let stagingBatchesSeq = 0;
let coldStartSeq = 0;
let backlogPreviewSeq = 0;
let selectCreatorSeq = 0;
let suppressNextGroupAutoSelect = false;
const confirmingRemoveSubId = ref<number | null>(null);
const confirmingBatchRemoveRoster = ref(false);
const confirmingIgnoreAllMissing = ref(false);

// Cross-view shared staging cart (held in parent so switching feed <-> creators never loses selection)
const cartSelection = ref<Map<number, RadarCartItem>>(new Map());
const lastPeerSkipEntries = ref<SkippedPeerInFlightEntry[]>([]);
const pendingPeerDuplicateRetry = ref<
  | { kind: 'entries'; entryIds: number[]; explicitSource: string | null | undefined; batchId?: string; excludeUpstreamPlaceholders?: boolean }
  | { kind: 'whole_creator'; creatorId: number; source: string; subscriptionId: number; creatorName: string; batchId?: string }
  | null
>(null);
// Do not revive an override after navigating away and back. A reload of the
// same subscription after enqueue must still preserve its confirmed receipt.
let stagingContextVersion = 0;
watch([viewMode, selectedSubscriptionId, selectedDetailSource], () => {
  stagingContextVersion += 1;
}, { flush: 'sync' });

// Sidebar filters
const activeCreatorGroup = ref<CreatorGroupMode>('owned');
const creatorSearch = ref('');
const creatorSort = ref<CreatorSortMode>('recent_modified');
const creatorOnlyWithMissing = ref(false);
const creatorOnlyRecent7d = ref(false);
const creatorOnlyLiked = ref(false);
const creatorOnlyConfirmable = ref(false);

// Staging batch selector state
const stagingBatches = ref<UpstreamStagingBatchView[]>([]);
const targetStagingBatchId = ref('');
const lastEnqueuedBatchId = ref<string | null>(null);

// Progressive disclosure modals & menus
const {
  open: showMaintenanceMenu, container: maintenanceMenuContainerRef, toggle: toggleMaintenanceMenu,
  onKeydown: onMenuKeydown, onOutsideClick: handleDocumentClick
} = useUpstreamActionMenu();
const showHelpModal = ref(false);
const showConfig = ref(false);
const showColdStart = ref(false);
const coldStartSource = ref('');
const coldStartPreview = ref<ColdStartPreviewResult | null>(null);
const showGlobalBacklog = ref(false);
const backlogSource = ref('');
const backlogLoading = ref(false);
const backlogWorking = ref(false);
const backlogProgressText = ref('');
const backlogPreview = ref<UpstreamBacklogPreviewResult | null>(null);

const loading = ref(false);
// A nested loadAll can finish before the batch list and peer receipt settle.
const enqueuing = ref(false);
const syncing = ref(false);
const scanningIndex = ref(false);
const confirming = ref(false);
const notice = ref('');
const { copying, copyFeedback, copyBatchId } = useStagingBatchCopy();
watch(notice, () => {
  lastEnqueuedBatchId.value = null;
  copyFeedback.value = null;
}, { flush: 'sync' });
const error = ref('');
const sourceLoadError = ref('');

// Semantic red line: `enabled` is ONLY background scheduler toggle; NEVER hide a configured manual source!
// Unconfigured AND 0-subscription AND disabled sources stay quiet so they never pollute top filters.
const visibleSources = computed(() =>
  sources.value.filter((s) => s.mirrorDomains.length > 0 || s.subscriptionCount > 0 || s.enabled)
);
const configuredSources = computed(() => sources.value.filter((s) => s.mirrorDomains.length > 0));
const activeSourceFilterParam = computed<string | undefined>(() =>
  selectedSourceFilter.value !== 'all' && visibleSources.value.some((s) => s.source === selectedSourceFilter.value)
    ? selectedSourceFilter.value
    : undefined
);
const loadedSourceFilterParam = computed<string | undefined>(() =>
  loadedSourceFilter.value !== 'all' && visibleSources.value.some((s) => s.source === loadedSourceFilter.value)
    ? loadedSourceFilter.value
    : undefined
);
const sourceMismatch = computed(
  () => hasLoadedOnce.value && (selectedSourceFilter.value !== loadedSourceFilter.value || sourceLoadFailed.value)
);
// A switch must hide the previous list immediately, even before the new request settles.
const showSourceFailure = computed(() => sourceLoadFailed.value && !loading.value);
const pendingFeedStale = computed(
  () =>
    sourceMismatch.value ||
    (hasLoadedOnce.value &&
      pendingFeed.value !== null &&
      loadedPendingFeedSource.value !== (activeSourceFilterParam.value ?? 'all'))
);
const detailStale = computed(() => {
  if (sourceMismatch.value || detailLoading.value || Boolean(detailError.value)) return true;
  if (!reconciliation.value) return false;
  if (selectedCreatorId.value !== null && reconciliation.value.creatorId !== selectedCreatorId.value) return true;
  if (selectedSubscriptionId.value !== null && reconciliation.value.subscriptionId !== selectedSubscriptionId.value) return true;
  if (selectedDetailSource.value && reconciliation.value.source !== selectedDetailSource.value) return true;
  return false;
});
const headerDomainSources = computed<UpstreamSourceSummary[]>(() => {
  if (loadedSourceFilterParam.value) {
    const matched = sources.value.find((s) => s.source === loadedSourceFilterParam.value);
    return matched ? [matched] : [];
  }
  if (visibleSources.value.length > 0) return visibleSources.value;
  return sources.value.length > 0 ? [sources.value[0]!] : [];
});
const hasConfiguredDomain = computed(() => {
  if (loadedSourceFilterParam.value) {
    const matched = sources.value.find((s) => s.source === loadedSourceFilterParam.value);
    return Boolean(matched && matched.mirrorDomains.length > 0);
  }
  return configuredSources.value.length > 0;
});
const persistentPartialSyncAlertSources = computed(() => {
  const scope = loadedSourceFilterParam.value
    ? sources.value.filter((s) => s.source === loadedSourceFilterParam.value)
    : visibleSources.value.length > 0
      ? visibleSources.value
      : sources.value;
  return scope.filter(
    (src) =>
      src.lastSyncStatus === 'partial' ||
      (src.lastSyncStatus === 'circuit_open' && Boolean(src.lastSyncError)) ||
      (src.lastSyncStatus === 'error' && Boolean(src.lastSyncError))
  );
});
const preferredModalSource = computed(
  () =>
    activeSourceFilterParam.value ??
    reconciliation.value?.source ??
    configuredSources.value[0]?.source ??
    visibleSources.value[0]?.source ??
    sources.value[0]?.source ??
    ''
);
const backlogEligibleSources = computed(() => {
  const withSubs = sources.value.filter((s) => s.subscriptionCount > 0);
  return withSubs.length > 0 ? withSubs : sources.value;
});
const unsupportedStagingSources = computed<ReadonlySet<string>>(
  () => new Set(sources.value.filter((s) => s.supportsAutomatedStaging === false).map((s) => s.source))
);
const busy = computed(
  () => loading.value || enqueuing.value || syncing.value || scanningIndex.value || confirming.value || backlogLoading.value || backlogWorking.value
);
const viewActionsBlocked = computed(() => busy.value || sourceMismatch.value);
const retryBatchUnavailable = computed(() => {
  const batchId = pendingPeerDuplicateRetry.value?.batchId;
  return !!batchId && batchId !== targetStagingBatchId.value;
});
const peerRetryBlocked = computed(() => {
  const retry = pendingPeerDuplicateRetry.value;
  return viewActionsBlocked.value || retryBatchUnavailable.value || (retry?.kind === 'entries' && retry.entryIds.some(id => cartSelection.value.get(id)?.needsReview));
});
const detailActionsBlocked = computed(() => busy.value || detailStale.value);

const ownedOverviewItems = computed(() => overview.value.filter((item) => isOwnedItem(item)));
const rosterOnlyOverviewItems = computed(() => overview.value.filter((item) => !isOwnedItem(item)));
const unparsed = computed(() => {
  const subscriptions = overview.value.filter((item) => (item.lastUnparsedLineCount ?? 0) > 0);
  const lineCount = subscriptions.reduce((sum, item) => sum + (item.lastUnparsedLineCount ?? 0), 0);
  return { subscriptions, lineCount };
});
const rosterScopeBreakdown = computed(() => {
  const counts = new Map<string, number>();
  for (const item of rosterOnlyOverviewItems.value) {
    counts.set(item.source, (counts.get(item.source) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([source, count]) => ({ source, count }));
});
const ownedUniqueCreatorCount = computed(() => new Set(ownedOverviewItems.value.map((i) => i.creatorId)).size);
const rosterOnlyUniqueCreatorCount = computed(() => new Set(rosterOnlyOverviewItems.value.map((i) => i.creatorId)).size);

const selectedCreatorSubscriptions = computed(() =>
  selectedCreatorId.value !== null ? overview.value.filter((i) => i.creatorId === selectedCreatorId.value) : []
);
const reconciliationSourceSummary = computed(() =>
  reconciliation.value ? (sources.value.find((s) => s.source === reconciliation.value!.source) ?? null) : null
);
const reconciliationSourceSupportsAutomatedStaging = computed(
  () => reconciliationSourceSummary.value?.supportsAutomatedStaging !== false
);
const reconciliationSourceHasDomain = computed(() =>
  reconciliationSourceSummary.value ? reconciliationSourceSummary.value.mirrorDomains.length > 0 : hasConfiguredDomain.value
);

function hasMultipleSameSourceSubscriptions(creatorId: number, source: string): boolean {
  let count = 0;
  for (const item of overview.value) {
    if (item.creatorId === creatorId && item.source === source) {
      count += 1;
      if (count > 1) return true;
    }
  }
  return false;
}

const openStagingBatches = computed(() => stagingBatches.value.filter((b) => isStagingBatchAppendable(b)));
const anyModalOpen = computed(
  () => showConfig.value || showColdStart.value || showGlobalBacklog.value || showHelpModal.value
);
const cartItems = computed<RadarCartItem[]>(() => [...cartSelection.value.values()]);
const cartEntryIdSet = computed<ReadonlySet<number>>(() => new Set(cartSelection.value.keys()));
const cartCreatorCount = computed(() => {
  const ids = new Set<number>();
  for (const item of cartSelection.value.values()) ids.add(item.creatorId);
  return ids.size;
});
const cartHasOtherCreators = computed(
  () =>
    cartSelection.value.size > 0 &&
    [...cartSelection.value.values()].some((item) => {
      if (reconciliation.value && item.subscriptionId !== undefined) {
        return item.subscriptionId !== reconciliation.value.subscriptionId;
      }
      return (
        item.creatorId !== selectedCreatorId.value ||
        (reconciliation.value !== null && item.source !== reconciliation.value.source)
      );
    })
);

function clearPendingPeerDuplicateState() {
  pendingPeerDuplicateRetry.value = null;
  lastPeerSkipEntries.value = [];
}

async function setSourceFilter(nextSource: string) {
  const sameSource = selectedSourceFilter.value === nextSource;
  if (sameSource && !sourceLoadFailed.value && loadedSourceFilter.value === nextSource) {
    return;
  }
  clearPendingPeerDuplicateState();
  selectedSourceFilter.value = nextSource;
  await loadAll(sameSource && sourceLoadFailed.value);
}

function setViewMode(mode: RadarViewMode, options?: { skipAutoSelect?: boolean }) {
  if (viewMode.value !== mode) {
    clearPendingPeerDuplicateState();
  }
  viewMode.value = mode;
  if (mode === 'feed' && returnToSubscription !== undefined) {
    const id = returnToSubscription;
    returnToSubscription = undefined;
    void nextTick(() => {
      const trigger = radarRoot.value?.querySelector<HTMLButtonElement>(
        `[data-subscription-id="${id}"] [data-test^="feed-inspect-creator-"]`
      );
      trigger?.focus({ preventScroll: true });
      trigger?.scrollIntoView?.({ block: 'center' });
    });
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(RADAR_VIEW_MODE_STORAGE_KEY, mode);
    }
  } catch {
    // Ignore storage write failures.
  }
  if (
    mode === 'creators' &&
    !options?.skipAutoSelect &&
    !sourceMismatch.value &&
    !sourceLoadFailed.value &&
    !reconciliation.value &&
    filteredOverview.value.length > 0
  ) {
    const targetId =
      selectedCreatorId.value && filteredOverview.value.some((i) => i.creatorId === selectedCreatorId.value)
        ? selectedCreatorId.value
        : filteredOverview.value[0]!.creatorId;
    void selectCreator(targetId);
  }
}

function handleToggleCartEntry(payload: { item: RadarCartItem; checked: boolean }) {
  clearPendingPeerDuplicateState();
  const next = new Map(cartSelection.value);
  if (payload.checked) {
    next.set(payload.item.entryId, payload.item);
  } else {
    next.delete(payload.item.entryId);
  }
  cartSelection.value = next;
}

function handleSetCartEntries(payload: { items: RadarCartItem[]; checked: boolean }) {
  clearPendingPeerDuplicateState();
  const next = new Map(cartSelection.value);
  for (const item of payload.items) {
    if (payload.checked) {
      next.set(item.entryId, item);
    } else {
      next.delete(item.entryId);
    }
  }
  cartSelection.value = next;
}

const lastAmbiguousSkipTargets = ref<SkippedAmbiguousStagingTarget[]>([]);

function chooseStagingBatch(batchId: string) {
  if (enqueuing.value || batchId === targetStagingBatchId.value) return;
  // Only an explicit change cancels the override. Keep the receipt visible.
  targetStagingBatchId.value = batchId;
  pendingPeerDuplicateRetry.value = null;
}

function clearCartSelection() {
  lastAmbiguousSkipTargets.value = [];
  clearPendingPeerDuplicateState();
  if (cartSelection.value.size === 0) return;
  cartSelection.value = new Map();
}

function removeEntryIdsFromCart(entryIds: readonly number[]) {
  if (entryIds.length === 0 || cartSelection.value.size === 0) return;
  const next = new Map(cartSelection.value);
  let changed = false;
  for (const id of entryIds) {
    if (next.delete(id)) changed = true;
  }
  if (changed) {
    cartSelection.value = next;
  }
}

function reconcileCartWithPendingFeed(
  feedResult: UpstreamPendingFeedResult | null,
  latestOverview: readonly UpstreamRadarOverviewItem[],
  requestFilterSrc: string | undefined
) {
  if (cartSelection.value.size === 0) return;
  const eligibleIds = new Set<number>();
  for (const group of feedResult?.creators ?? []) {
    for (const entry of group.entries) {
      if (!entry.stagingStatus && !isEntryUnpackOccupied(entry) && !isEntryUnnumbered(entry)) {
        eligibleIds.add(entry.entryId);
      }
    }
  }
  const overviewBySubId = new Map<number, UpstreamRadarOverviewItem>();
  const overviewByKey = new Map<string, UpstreamRadarOverviewItem>();
  for (const item of latestOverview) {
    overviewBySubId.set(item.subscriptionId, item);
    overviewByKey.set(`${item.source}::${item.creatorId}`, item);
  }
  // Adjudicate strictly by latest overview & pendingFeed for the EXACT filter source of that request
  // (NEVER read live activeSourceFilterParam.value and NEVER consult stale reconciliation.value):
  // - owned creators: must exist as unstaged entry in latest pendingFeed;
  // - roster_only creators: excluded from pendingFeed by design, preserved until refreshed via selectCreator().
  const next = new Map(cartSelection.value);
  let changed = false;
  for (const [entryId, item] of next.entries()) {
    if (requestFilterSrc && item.source !== requestFilterSrc) continue;
    const ovItem =
      (item.subscriptionId !== undefined ? overviewBySubId.get(item.subscriptionId) : undefined) ??
      overviewByKey.get(`${item.source}::${item.creatorId}`);
    if (ovItem && !isOwnedItem(ovItem)) {
      continue;
    }
    // Keep unverified selections across failures. Only the matching source
    // or a successful read of the same subscription can revalidate them.
    if (!feedResult) {
      item.needsReview = true;
      continue;
    }
    if (item.needsReview) delete item.needsReview;
    if (!eligibleIds.has(entryId)) {
      next.delete(entryId);
      changed = true;
    }
  }
  if (changed) {
    cartSelection.value = next;
  }
}

function inspectCreatorFromFeed(
  payload: number | { creatorId: number; source: string; subscriptionId: number }
) {
  if (sourceMismatch.value || sourceLoadFailed.value) return;
  const creatorId = typeof payload === 'number' ? payload : payload.creatorId;
  const source = typeof payload === 'number' ? undefined : payload.source;
  const subscriptionId = typeof payload === 'number' ? undefined : payload.subscriptionId;
  // Clear conflicting sidebar search & quick filters so the target creator is guaranteed visible
  creatorSearch.value = '';
  creatorOnlyWithMissing.value = false;
  creatorOnlyRecent7d.value = false;
  creatorOnlyLiked.value = false;
  creatorOnlyConfirmable.value = false;
  selectedCreatorId.value = creatorId;
  if (source) selectedDetailSource.value = source;
  if (subscriptionId) selectedSubscriptionId.value = subscriptionId;
  if (activeCreatorGroup.value !== 'owned') {
    suppressNextGroupAutoSelect = true;
    activeCreatorGroup.value = 'owned';
  }
  returnToSubscription = subscriptionId;
  setViewMode('creators', { skipAutoSelect: true });
  void nextTick(() => radarRoot.value?.scrollIntoView?.({ block: 'start' }));
  void selectCreator(creatorId, { source, subscriptionId });
}

function selectCreatorSubscription(payload: { creatorId: number; source: string; subscriptionId: number }) {
  if (sourceMismatch.value || sourceLoadFailed.value) return;
  void selectCreator(payload.creatorId, { source: payload.source, subscriptionId: payload.subscriptionId });
}

const summary = computed<UpstreamRadarSummary | null>(() => {
  if (!hasLoadedOnce.value) return null;
  const subscribedCreatorIds = new Set<number>();
  const ownedCreatorIds = new Set<number>();
  const rosterOnlyCreatorIds = new Set<number>();
  const creatorsWithNetMissingIds = new Set<number>();
  const ownedCreatorsWithNetMissingIds = new Set<number>();
  const rosterOnlyCreatorsWithNetMissingIds = new Set<number>();
  let totalNetMissing = 0;
  let ownedNetMissing = 0;
  let rosterOnlyNetMissing = 0;
  let totalLikelyOwned = 0;
  let totalLikelyOwnedConfirmable = 0;
  let ownedLikelyOwnedConfirmable = 0;
  let totalIgnored = 0;
  const circuitOpenCreatorIds = new Set<number>();
  let lastSyncedAt: string | null = null;

  const activeSourcesScope = loadedSourceFilterParam.value
    ? sources.value.filter((s) => s.source === loadedSourceFilterParam.value)
    : sources.value;

  for (const s of activeSourcesScope) {
    if (s.lastSyncedAt && (!lastSyncedAt || s.lastSyncedAt > lastSyncedAt)) {
      lastSyncedAt = s.lastSyncedAt;
    }
  }
  for (const item of overview.value) {
    subscribedCreatorIds.add(item.creatorId);
    totalNetMissing += item.counts.netMissing;
    if (item.counts.netMissing > 0) creatorsWithNetMissingIds.add(item.creatorId);
    if (isOwnedItem(item)) {
      ownedCreatorIds.add(item.creatorId);
      ownedNetMissing += item.counts.netMissing;
      if (item.counts.netMissing > 0) ownedCreatorsWithNetMissingIds.add(item.creatorId);
      ownedLikelyOwnedConfirmable += item.counts.likelyOwnedConfirmable;
    } else {
      rosterOnlyCreatorIds.add(item.creatorId);
      rosterOnlyNetMissing += item.counts.netMissing;
      if (item.counts.netMissing > 0) rosterOnlyCreatorsWithNetMissingIds.add(item.creatorId);
    }
    totalLikelyOwned += item.counts.likelyOwnedUnaccepted;
    totalLikelyOwnedConfirmable += item.counts.likelyOwnedConfirmable;
    totalIgnored += item.counts.ignored ?? 0;
    if (item.circuitBreakerTripped) circuitOpenCreatorIds.add(item.creatorId);
  }
  return {
    enabledSources: activeSourcesScope.filter((s) => s.enabled).length,
    subscribedCreators: subscribedCreatorIds.size,
    ownedSubscribedCreators: ownedCreatorIds.size,
    rosterOnlySubscribedCreators: rosterOnlyCreatorIds.size,
    totalNetMissing,
    creatorsWithNetMissing: creatorsWithNetMissingIds.size,
    ownedNetMissing,
    ownedCreatorsWithNetMissing: ownedCreatorsWithNetMissingIds.size,
    rosterOnlyNetMissing,
    rosterOnlyCreatorsWithNetMissing: rosterOnlyCreatorsWithNetMissingIds.size,
    actionableBadgeCount: ownedNetMissing,
    totalLikelyOwned,
    totalLikelyOwnedConfirmable,
    ownedLikelyOwnedConfirmable,
    totalIgnored,
    circuitOpenCount: circuitOpenCreatorIds.size,
    lastSyncedAt
  };
});

const filteredOverview = computed(() => {
  const base =
    activeCreatorGroup.value === 'owned'
      ? ownedOverviewItems.value
      : activeCreatorGroup.value === 'roster_only'
        ? rosterOnlyOverviewItems.value
        : overview.value;
  const query = creatorSearch.value.trim().toLowerCase();
  const sevenDaysAgoMs = Date.now() - 7 * 24 * 60 * 60 * 1000;

  // Group by unique creatorId BEFORE filtering and sorting so:
  // 1) Aggregated multi-source metrics drive sorting (e.g. 3+3=6 sorts before 4);
  // 2) Matching quick filters retain ALL sibling source chips of the matched creator.
  interface CreatorAggregate {
    creatorId: number;
    creatorName: string;
    preference: string | null;
    subscriptions: UpstreamRadarOverviewItem[];
    totalNetMissing: number;
    totalConfirmable: number;
    totalLikelyOwned: number;
    latestModifiedMs: number;
  }
  const byCreator = new Map<number, CreatorAggregate>();
  for (const item of base) {
    const modMs = parseTimestampMs(item.lastModifiedGmt);
    let group = byCreator.get(item.creatorId);
    if (!group) {
      group = {
        creatorId: item.creatorId,
        creatorName: item.creatorName,
        preference: item.preference,
        subscriptions: [item],
        totalNetMissing: item.counts.netMissing,
        totalConfirmable: item.counts.likelyOwnedConfirmable,
        totalLikelyOwned: item.counts.likelyOwnedUnaccepted,
        latestModifiedMs: modMs
      };
      byCreator.set(item.creatorId, group);
      continue;
    }
    group.subscriptions.push(item);
    group.totalNetMissing += item.counts.netMissing;
    group.totalConfirmable += item.counts.likelyOwnedConfirmable;
    group.totalLikelyOwned += item.counts.likelyOwnedUnaccepted;
    if (modMs > group.latestModifiedMs) {
      group.latestModifiedMs = modMs;
    }
    if (group.preference !== 'liked' && item.preference === 'liked') {
      group.preference = 'liked';
    }
  }

  const matchedGroups = [...byCreator.values()].filter((group) => {
    if (query) {
      const hay = group.subscriptions
        .map((sub) => `${sub.creatorName} ${sub.collectionTitle} ${sub.sourceCollectionId}`)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(query)) return false;
    }
    if (creatorOnlyWithMissing.value && group.totalNetMissing === 0) return false;
    if (creatorOnlyRecent7d.value && group.latestModifiedMs < sevenDaysAgoMs) return false;
    if (creatorOnlyLiked.value && group.preference !== 'liked') return false;
    if (creatorOnlyConfirmable.value && group.totalConfirmable === 0) return false;
    return true;
  });

  matchedGroups.sort((a, b) => {
    if (creatorSort.value === 'recent_modified') {
      if (b.latestModifiedMs !== a.latestModifiedMs) return b.latestModifiedMs - a.latestModifiedMs;
      if (b.totalNetMissing !== a.totalNetMissing) return b.totalNetMissing - a.totalNetMissing;
      return a.creatorName.localeCompare(b.creatorName, 'zh-Hans-CN');
    }
    if (creatorSort.value === 'net_missing_desc') {
      if (b.totalNetMissing !== a.totalNetMissing) return b.totalNetMissing - a.totalNetMissing;
      return b.latestModifiedMs - a.latestModifiedMs;
    }
    if (creatorSort.value === 'confirmable_desc') {
      if (b.totalConfirmable !== a.totalConfirmable) return b.totalConfirmable - a.totalConfirmable;
      return b.totalLikelyOwned - a.totalLikelyOwned;
    }
    if (creatorSort.value === 'liked_first') {
      const prefRank = (p: string | null) => (p === 'liked' ? 0 : p === 'kept' ? 1 : 2);
      if (prefRank(a.preference) !== prefRank(b.preference)) return prefRank(a.preference) - prefRank(b.preference);
      return b.latestModifiedMs - a.latestModifiedMs;
    }
    return a.creatorName.localeCompare(b.creatorName, 'zh-Hans-CN');
  });

  const flattened: UpstreamRadarOverviewItem[] = [];
  for (const group of matchedGroups) {
    const subs = [...group.subscriptions].sort((a, b) => {
      if (b.counts.netMissing !== a.counts.netMissing) return b.counts.netMissing - a.counts.netMissing;
      const modDiff = parseTimestampMs(b.lastModifiedGmt) - parseTimestampMs(a.lastModifiedGmt);
      if (modDiff !== 0) return modDiff;
      return a.subscriptionId - b.subscriptionId;
    });
    flattened.push(...subs);
  }
  return flattened;
});

watch(activeCreatorGroup, () => {
  confirmingBatchRemoveRoster.value = false;
  if (suppressNextGroupAutoSelect) {
    suppressNextGroupAutoSelect = false;
    return;
  }
  if (viewMode.value !== 'creators' || sourceMismatch.value || sourceLoadFailed.value) return;
  if (filteredOverview.value.length > 0 && !filteredOverview.value.some((i) => i.creatorId === selectedCreatorId.value)) {
    void selectCreator(filteredOverview.value[0]!.creatorId);
  }
});

watch(openStagingBatches, (list) => {
  if (targetStagingBatchId.value && !list.some((b) => b.id === targetStagingBatchId.value)) {
    targetStagingBatchId.value = '';
  }
});

function selectConfirmedBatch(batch: UpstreamStagingBatchView) {
  // Keep the selector and the next enqueue in sync while the list refreshes.
  stagingBatches.value = [batch, ...stagingBatches.value.filter(item => item.id !== batch.id)];
  targetStagingBatchId.value = isStagingBatchAppendable(batch) ? batch.id : '';
}

async function loadStagingBatchesQuiet() {
  const seq = ++stagingBatchesSeq;
  const version = pipelineVersion.value;
  try {
    const res = await fetchUpstreamStagingBatches();
    // A late initial list must not clear the batch selected after enqueue.
    if (seq === stagingBatchesSeq && version === pipelineVersion.value) stagingBatches.value = res.batches;
  } catch {
    // Best-effort refresh for batch selector.
  }
}

async function fetchPendingFeedOutcome(
  filterSrc: string | undefined,
  refresh: boolean
): Promise<{ ok: true; data: UpstreamPendingFeedResult } | { ok: false; error: string }> {
  try {
    const res = await fetchUpstreamPendingFeed({
      ...(filterSrc ? { source: filterSrc } : {}),
      ...(refresh ? { refresh: true } : {}),
      excludeInFlight: true
    });
    if (res && Array.isArray(res.creators)) {
      return { ok: true, data: res };
    }
    return { ok: false, error: '本地待补列表格式无效，请重试加载。' };
  } catch (cause) {
    return {
      ok: false,
      error: cause instanceof Error && cause.message ? cause.message : '加载待补新更总览失败'
    };
  }
}

async function loadAll(refresh = false) {
  const seq = ++loadAllSeq;
  // Consume only changes known at dispatch. On failure the user can retry.
  readVersion = pipelineVersion.value;
  const current = () => seq === loadAllSeq && readVersion === pipelineVersion.value;
  // Invalidate any in-flight per-creator reconciliation request so stale failures cannot write back after loadAll starts.
  selectCreatorSeq += 1;
  detailLoading.value = false;
  loading.value = true;
  pendingFeedLoading.value = true;
  error.value = '';
  pendingFeedError.value = '';
  clearPendingPeerDuplicateState();
  confirmingRemoveSubId.value = null;
  confirmingBatchRemoveRoster.value = false;
  confirmingIgnoreAllMissing.value = false;
  const filterSrc = activeSourceFilterParam.value;
  try {
    const targetFilterKey = filterSrc ?? 'all';
    const [feedOutcome, srcRes, ovRes] = await Promise.all([
      fetchPendingFeedOutcome(filterSrc, refresh),
      fetchUpstreamSources(),
      fetchUpstreamOverview(filterSrc)
    ]);
    if (!current()) return;
    if (refresh && !feedOutcome.ok) throw new Error(feedOutcome.error);
    // A read updates the badges without marking staging or admission dirty.
    if (refresh) window.dispatchEvent(new CustomEvent(UPSTREAM_RADAR_UPDATED_EVENT));
    sources.value = srcRes.sources;
    if (
      selectedSourceFilter.value !== 'all' &&
      !visibleSources.value.some((s) => s.source === selectedSourceFilter.value)
    ) {
      selectedSourceFilter.value = 'all';
      // Filter source left visibleSources (e.g. removed last sub or cleared mirrors): re-fetch unfiltered all-source view.
      await loadAll();
      return;
    }
    overview.value = ovRes.items;
    loadedSourceFilter.value = targetFilterKey;
    sourceLoadFailed.value = false;
    sourceLoadError.value = '';
    hasLoadedOnce.value = true;

    if (feedOutcome.ok) {
      pendingFeed.value = feedOutcome.data;
      loadedPendingFeedSource.value = targetFilterKey;
      pendingFeedError.value = '';
    } else {
      pendingFeedError.value = feedOutcome.error;
      pendingFeed.value = null;
      loadedPendingFeedSource.value = null;
    }

    if (activeCreatorGroup.value === 'owned' && ownedOverviewItems.value.length === 0 && rosterOnlyOverviewItems.value.length > 0) {
      activeCreatorGroup.value = 'roster_only';
    }

    if (viewMode.value !== 'creators') {
      selectCreatorSeq += 1;
      reconciliation.value = null;
      detailError.value = '';
      detailLoading.value = false;
    }

    // Prune cart ONLY after latest ovRes.items arrives and strictly under THIS request's `filterSrc`
    reconcileCartWithPendingFeed(feedOutcome.ok ? feedOutcome.data : null, ovRes.items, filterSrc);

    const candidates = filteredOverview.value.length > 0 ? filteredOverview.value : ovRes.items;
    if (candidates.length > 0) {
      if (viewMode.value === 'creators') {
        const targetId =
          selectedCreatorId.value && candidates.some((i) => i.creatorId === selectedCreatorId.value)
            ? selectedCreatorId.value
            : candidates[0]!.creatorId;
        await selectCreator(targetId);
      }
    } else {
      selectCreatorSeq += 1;
      selectedCreatorId.value = null;
      selectedSubscriptionId.value = null;
      selectedDetailSource.value = null;
      reconciliation.value = null;
      detailError.value = '';
      detailLoading.value = false;
    }
  } catch (cause) {
    if (!current()) return;
    const msg = cause instanceof Error ? cause.message : '加载追更雷达数据失败';
    reconcileCartWithPendingFeed(null, overview.value, filterSrc);
    sourceLoadFailed.value = true;
    sourceLoadError.value = msg;
    error.value = msg;
    if (!pendingFeed.value) {
      pendingFeedError.value = msg;
    }
  } finally {
    if (seq === loadAllSeq) {
      loading.value = false;
      pendingFeedLoading.value = false;
    }
  }
}

async function selectCreator(
  creatorId: number,
  options: { source?: string; subscriptionId?: number } = {}
) {
  if (sourceMismatch.value || sourceLoadFailed.value) {
    return;
  }
  const seq = ++selectCreatorSeq;
  const version = pipelineVersion.value;
  const previousCreatorId = selectedCreatorId.value;
  selectedCreatorId.value = creatorId;
  confirmingRemoveSubId.value = null;
  confirmingIgnoreAllMissing.value = false;
  error.value = '';
  detailError.value = '';
  clearPendingPeerDuplicateState();

  const creatorSubs = overview.value.filter((item) => item.creatorId === creatorId);
  const filteredCreatorSubs = filteredOverview.value.filter((item) => item.creatorId === creatorId);
  let targetSub: UpstreamRadarOverviewItem | undefined;
  if (options.subscriptionId !== undefined) {
    targetSub = creatorSubs.find((item) => item.subscriptionId === options.subscriptionId);
  }
  if (!targetSub && options.source) {
    targetSub = creatorSubs.find((item) => item.source === options.source);
  }
  if (!targetSub && previousCreatorId === creatorId && selectedSubscriptionId.value !== null) {
    targetSub = creatorSubs.find((item) => item.subscriptionId === selectedSubscriptionId.value);
  }
  if (!targetSub && previousCreatorId === creatorId && selectedDetailSource.value) {
    targetSub = creatorSubs.find((item) => item.source === selectedDetailSource.value);
  }
  if (!targetSub) {
    targetSub = filteredCreatorSubs[0] ?? creatorSubs[0];
  }

  const targetSource =
    targetSub?.source ??
    options.source ??
    loadedSourceFilterParam.value ??
    visibleSources.value[0]?.source ??
    sources.value[0]?.source ??
    'ecytt';
  const targetSubId = targetSub?.subscriptionId ?? options.subscriptionId ?? null;
  const passSubId =
    targetSub && hasMultipleSameSourceSubscriptions(creatorId, targetSource)
      ? targetSub.subscriptionId
      : undefined;

  selectedDetailSource.value = targetSource;
  selectedSubscriptionId.value = targetSubId;

  // R78-01: Clear previous creator/site reconciliation immediately on target switch so failed or in-flight
  // switches NEVER leave stale destructive controls active for the wrong creator/subscription.
  const switchingTarget =
    !reconciliation.value ||
    reconciliation.value.creatorId !== creatorId ||
    reconciliation.value.source !== targetSource ||
    (targetSubId !== null && reconciliation.value.subscriptionId !== targetSubId);
  if (switchingTarget) {
    reconciliation.value = null;
  }
  detailLoading.value = true;

  try {
    const nextRec =
      passSubId !== undefined
        ? await fetchCreatorReconciliation(creatorId, targetSource, passSubId)
        : await fetchCreatorReconciliation(creatorId, targetSource);
    if (seq !== selectCreatorSeq || version !== pipelineVersion.value) return;
    reconciliation.value = nextRec ? { ...nextRec } : null;
    detailError.value = '';
    if (nextRec) {
      selectedDetailSource.value = nextRec.source;
      selectedSubscriptionId.value = nextRec.subscriptionId;
    }
    if (nextRec && cartSelection.value.size > 0) {
      const validIds = new Set(
        nextRec.buckets.netMissing
          .filter((entry) => !entry.stagingStatus && !isEntryUnpackOccupied(entry) && !isEntryUnnumbered(entry))
          .map((entry) => entry.entryId)
      );
      const staleIds: number[] = [];
      for (const [entryId, item] of cartSelection.value.entries()) {
        const belongsToCurrentSub =
          item.subscriptionId !== undefined
            ? item.subscriptionId === nextRec.subscriptionId
            : item.creatorId === nextRec.creatorId && item.source === nextRec.source;
        if (belongsToCurrentSub && !validIds.has(entryId)) {
          staleIds.push(entryId);
        } else if (belongsToCurrentSub && item.needsReview) {
          delete item.needsReview;
        }
      }
      if (staleIds.length > 0) {
        removeEntryIdsFromCart(staleIds);
      }
    }
  } catch (cause) {
    if (seq !== selectCreatorSeq || version !== pipelineVersion.value) return;
    const msg = cause instanceof Error ? cause.message : '读取博主对账详情失败';
    detailError.value = msg;
    error.value = msg;
  } finally {
    if (seq === selectCreatorSeq) {
      detailLoading.value = false;
    }
  }
}

function retrySelectCurrentCreator() {
  if (selectedCreatorId.value === null) return;
  void selectCreator(selectedCreatorId.value, {
    ...(selectedDetailSource.value ? { source: selectedDetailSource.value } : {}),
    ...(selectedSubscriptionId.value !== null ? { subscriptionId: selectedSubscriptionId.value } : {})
  });
}

function clearFeedbackMessages(options: { preserveSourceError?: boolean } = {}) {
  if (!options.preserveSourceError || (!sourceMismatch.value && !sourceLoadFailed.value)) {
    error.value = '';
  }
  notice.value = '';
  clearPendingPeerDuplicateState();
}

function openConfigModal() {
  showMaintenanceMenu.value = false;
  clearFeedbackMessages({ preserveSourceError: true });
  showConfig.value = true;
}

async function saveConfig(payload: {
  source: string;
  enabled: boolean;
  mirrorDomains: string[];
  categorySlugs: string[];
  syncIntervalMinutes: number;
}) {
  const targetSource = payload.source || preferredModalSource.value;
  if (!targetSource) return;
  error.value = '';
  notice.value = '';
  clearPendingPeerDuplicateState();
  loading.value = true;
  try {
    await updateUpstreamSource(targetSource, {
      enabled: payload.enabled,
      mirrorDomains: payload.mirrorDomains,
      categorySlugs: payload.categorySlugs,
      syncIntervalMinutes: payload.syncIntervalMinutes
    });
    showConfig.value = false;
    notice.value = `上游网站（${targetSource}）设置已保存。`;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '保存配置失败';
  } finally {
    loading.value = false;
  }
}

function closeColdStartModal() {
  coldStartSeq += 1;
  scanningIndex.value = false;
  showColdStart.value = false;
}

function closeBacklogModal() {
  backlogPreviewSeq += 1;
  backlogLoading.value = false;
  showGlobalBacklog.value = false;
}

async function openColdStartWizard() {
  if (sourceMismatch.value) return;
  showMaintenanceMenu.value = false;
  clearFeedbackMessages();
  const nextSource =
    loadedSourceFilterParam.value ??
    configuredSources.value[0]?.source ??
    sources.value[0]?.source ??
    'ecytt';
  if (coldStartSource.value !== nextSource) {
    coldStartSource.value = nextSource;
    coldStartPreview.value = null;
  }
  showColdStart.value = true;
  if (!coldStartPreview.value) {
    await scanColdStartIndex();
  }
}

async function changeColdStartSource(nextSource: string) {
  if (!nextSource || coldStartSource.value === nextSource) return;
  coldStartSource.value = nextSource;
  coldStartPreview.value = null;
  await scanColdStartIndex();
}

async function scanColdStartIndex() {
  const seq = ++coldStartSeq;
  const targetSource = coldStartSource.value || preferredModalSource.value || 'ecytt';
  coldStartSource.value = targetSource;
  scanningIndex.value = true;
  error.value = '';
  notice.value = '';
  clearPendingPeerDuplicateState();
  try {
    const previewRes = await previewUpstreamColdStart(targetSource);
    if (seq !== coldStartSeq) return;
    coldStartPreview.value = previewRes;
  } catch (cause) {
    if (seq !== coldStartSeq) return;
    error.value = cause instanceof Error ? cause.message : '拉取上游目录索引失败';
  } finally {
    if (seq === coldStartSeq) {
      scanningIndex.value = false;
    }
  }
}

async function commitColdStartSelections(bindings: ColdStartBindingSubmission[], explicitSource?: string) {
  if (!bindings.length) return;
  const targetSource = explicitSource || coldStartPreview.value?.source || coldStartSource.value || 'ecytt';
  loading.value = true;
  error.value = '';
  notice.value = '';
  clearPendingPeerDuplicateState();
  try {
    const res = await commitUpstreamBindings(targetSource, bindings);
    notice.value = `已成功绑定 ${res.boundCount} 位博主（${targetSource}），可点击「检查新更新」拉取最新目录清单。`;
    showColdStart.value = false;
    coldStartPreview.value = null;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '批量绑定失败';
  } finally {
    loading.value = false;
  }
}

function runFullSyncFromMenu() {
  showMaintenanceMenu.value = false;
  void runSync({ force: true });
}

async function runSync(options: { creatorId?: number; source?: string; subscriptionId?: number; force?: boolean } = {}) {
  if (sourceMismatch.value) return;
  syncing.value = true;
  error.value = '';
  notice.value = '';
  clearPendingPeerDuplicateState();
  try {
    const targetSources: string[] = [];
    if (options.source) {
      targetSources.push(options.source);
    } else if (loadedSourceFilterParam.value) {
      targetSources.push(loadedSourceFilterParam.value);
    } else {
      const configuredWithSubs = configuredSources.value.filter((s) => s.subscriptionCount > 0).map((s) => s.source);
      if (configuredWithSubs.length > 0) {
        targetSources.push(...configuredWithSubs);
      } else if (configuredSources.value.length > 0) {
        targetSources.push(configuredSources.value[0]!.source);
      } else if (sources.value.length > 0) {
        targetSources.push(sources.value[0]!.source);
      } else {
        targetSources.push('ecytt');
      }
    }

    const syncPayload = {
      ...(options.creatorId !== undefined ? { creatorId: options.creatorId } : {}),
      ...(options.subscriptionId !== undefined ? { subscriptionId: options.subscriptionId } : {}),
      ...(options.force !== undefined ? { force: options.force } : {})
    };

    let syncFailureMsg = '';
    if (targetSources.length === 1) {
      const result = await triggerUpstreamSync(targetSources[0]!, syncPayload);
      notice.value =
        `检查完成：更新 ${result.updatedCount} 篇、无变化 ${result.unchangedCount} 篇` +
        (result.circuitOpenCount > 0 ? `、熔断保护 ${result.circuitOpenCount} 篇` : '') +
        (result.errorCount > 0 ? `、失败 ${result.errorCount} 篇` : '') +
        (result.incrementalTruncated
          ? '（增量变更超单次页数上限，游标未前推，请执行全量检查以防漏检）'
          : result.isComplete === false
            ? result.isTargeted
              ? '（本次定向刷新未能完整返回目标订阅正文，请稍后重试）'
              : '（本次同步未完整返回全部订阅正文，游标未前推）'
            : '') +
        '。';
    } else {
      let succeededCount = 0;
      let totalUpdated = 0;
      let totalUnchanged = 0;
      let totalCircuitOpen = 0;
      let totalError = 0;
      const incompleteSources: string[] = [];
      const failedSourceErrors: string[] = [];
      for (const src of targetSources) {
        try {
          const result = await triggerUpstreamSync(src, syncPayload);
          succeededCount += 1;
          totalUpdated += result.updatedCount;
          totalUnchanged += result.unchangedCount;
          totalCircuitOpen += result.circuitOpenCount;
          totalError += result.errorCount;
          if (result.incrementalTruncated || result.isComplete === false) {
            incompleteSources.push(src);
          }
        } catch (cause) {
          failedSourceErrors.push(`${src}：${cause instanceof Error ? cause.message : '同步失败'}`);
        }
      }
      const siteScopeText =
        failedSourceErrors.length > 0
          ? `成功 ${succeededCount}/${targetSources.length} 个站点`
          : `${targetSources.length} 个站点`;
      notice.value =
        `多站检查完成（${siteScopeText}）：更新 ${totalUpdated} 篇、无变化 ${totalUnchanged} 篇` +
        (totalCircuitOpen > 0 ? `、熔断保护 ${totalCircuitOpen} 篇` : '') +
        (totalError > 0 ? `、失败 ${totalError} 篇` : '') +
        (incompleteSources.length > 0 ? `（${incompleteSources.join(' / ')} 未完整同步，游标未前推）` : '') +
        '。';
      if (failedSourceErrors.length > 0) {
        syncFailureMsg = `部分站点检查失败：${failedSourceErrors.join('；')}`;
      }
    }
    await loadAll();
    // Apply partial multi-source sync failure AFTER loadAll() so loadAll() never wipes the alert.
    if (syncFailureMsg) {
      error.value = syncFailureMsg;
    }
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '检查新更新失败';
  } finally {
    syncing.value = false;
  }
}

function formatAmbiguousSkipNote(
  count: number | undefined,
  targets: Array<{ expectedRemoteFilename: string }> | undefined
): string {
  if (!count || count <= 0) return '';
  const sampleNames = [...new Set((targets ?? []).map((item) => item.expectedRemoteFilename).filter(Boolean))].slice(
    0,
    3
  );
  const sampleText = sampleNames.length > 0 ? `（如 ${sampleNames.join('、')}）` : '';
  return `，已拦截同编号冲突 ${count} 条${sampleText}并保留勾选`;
}

function formatIneligibleSkipNote(count: number | undefined, automatic = false): string {
  if (!count || count <= 0) return '';
  const examples = automatic ? '上游暂缺占位、已忽略或已核销' : '已忽略或已核销';
  return `，跳过不符合条件的条目（如${examples}）共 ${count} 条`;
}

function formatPeerSkipEntriesSummary(entries: readonly SkippedPeerInFlightEntry[]): string {
  return entries
    .slice(0, 5)
    .map((item) => {
      const orderPrefix = item.sourceOrder !== null ? `NO.${String(item.sourceOrder).padStart(3, '0')} ` : '';
      const peersText = item.peerMatches
        .map((pm) => {
          if (pm.stagingBatchId) return `${pm.source} 批次 ${pm.stagingBatchId}`;
          if (pm.unpackStatus) return `${pm.source} 本地${unpackStatusText(pm.unpackStatus)}`;
          return pm.source;
        })
        .join(' / ');
      return `${item.creatorName}（${item.source}）${orderPrefix}${item.cleanTitle} → 已在 ${peersText} 处理中`;
    })
    .join('；') + (entries.length > 5 ? ` 等共 ${entries.length} 条` : '');
}

type PeerReceipt = { skippedPeerInFlightCount?: number; skippedPeerInFlightEntries?: SkippedPeerInFlightEntry[] };
type PeerTarget = Pick<RadarCartItem, 'creatorId' | 'source' | 'subscriptionId'>;

function readPeerConflict(cause: unknown) {
  if (!(cause instanceof RequestError) || cause.status !== 409) return null;
  const payload = cause.payload as (PeerReceipt & { code?: string }) | null;
  return payload?.code === 'PEER_SOURCE_ALREADY_IN_FLIGHT' ? payload : null;
}

const isPositiveId = (value: number) => Number.isSafeInteger(value) && value > 0;
const isSourceId = (value: string) => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,59}$/i.test(value);

function matchesPeerTarget(
  item: SkippedPeerInFlightEntry,
  target: PeerTarget | undefined
) {
  return target !== undefined && isPositiveId(item?.entryId) &&
    isPositiveId(item.creatorId) && item.creatorId === target.creatorId &&
    isSourceId(item.source) && item.source === target.source &&
    Array.isArray(item.peerMatches) && item.peerMatches.length > 0 &&
    item.peerMatches.every(peer =>
      isSourceId(peer?.source) && peer.source.toLowerCase() !== item.source.toLowerCase() &&
      isPositiveId(peer.entryId) && peer.entryId !== item.entryId &&
      isPositiveId(peer.subscriptionId) && peer.subscriptionId !== target.subscriptionId
    );
}

// A partial success confirms a write, but only complete, in-scope details can authorize an override.
function verifiedPeerSkips(receipt: PeerReceipt, target: (id: number) => PeerTarget | undefined) {
  const entries = receipt.skippedPeerInFlightEntries ?? [];
  if (!Array.isArray(entries) || (receipt.skippedPeerInFlightCount ?? 0) !== entries.length ||
      !entries.every(item => matchesPeerTarget(item, target(item?.entryId))) ||
      new Set(entries.map(item => item.entryId)).size !== entries.length) return null;
  return entries;
}

function beginEnqueue() {
  enqueuing.value = true;
  error.value = '';
  notice.value = '';
  clearPendingPeerDuplicateState();
  const context = stagingContextVersion;
  return (entries: SkippedPeerInFlightEntry[], retry: NonNullable<typeof pendingPeerDuplicateRetry.value>) => {
    lastPeerSkipEntries.value = entries;
    pendingPeerDuplicateRetry.value = context === stagingContextVersion ? retry : null;
  };
}

async function enqueueSelectedToStaging(
  entryIds: number[],
  explicitSource?: string | null,
  options: { allowPeerDuplicate?: boolean; batchId?: string; excludeUpstreamPlaceholders?: boolean } = {}
) {
  if (enqueuing.value || entryIds.length === 0 || sourceMismatch.value || (explicitSource === undefined && detailStale.value)) return;
  // Critical mixed-source cart fix: explicitSource === null means multi-source cart -> OMIT `source`!
  const resolvedSource = explicitSource === null ? undefined : (explicitSource ?? reconciliation.value?.source);
  const requested = new Set(entryIds);
  const targetFor = (id: number) => requested.has(id) ? cartSelection.value.get(id) : undefined;
  const effectiveBatchId = options.batchId !== undefined ? options.batchId : targetStagingBatchId.value;
  const recordPeerSkip = beginEnqueue();
  try {
    const res = await createOrAppendUpstreamStagingBatch({
      ...(effectiveBatchId ? { batchId: effectiveBatchId } : {}),
      entryIds,
      ...(resolvedSource ? { source: resolvedSource } : {}),
      ...(options.excludeUpstreamPlaceholders ? { excludeUpstreamPlaceholders: true } : {}),
      ...(options.allowPeerDuplicate ? { allowPeerDuplicate: true } : {})
    });
    // Keep entries skipped due to same-filename collision OR cross-site peer-in-flight selected in cart.
    const skippedAmbiguous = res.skippedAmbiguousTargets ?? [];
    const verified = verifiedPeerSkips(res, targetFor);
    const skippedPeers = verified ?? [];
    lastAmbiguousSkipTargets.value = skippedAmbiguous;
    const retainedIds = new Set<number>([
      ...skippedAmbiguous.map((item) => item.entryId),
      ...skippedPeers.map((item) => item.entryId)
    ]);
    if (verified) removeEntryIdsFromCart(entryIds.filter((id) => !retainedIds.has(id)));
    selectConfirmedBatch(res.batch);
    const postLoadPeerRetry =
      !options.allowPeerDuplicate && skippedPeers.length > 0
        ? {
            kind: 'entries' as const,
            entryIds: skippedPeers.map((item) => item.entryId),
            explicitSource:
              new Set(skippedPeers.map((item) => item.source)).size === 1 ? skippedPeers[0]!.source : null,
            batchId: res.batch.id
          }
        : null;
    notice.value =
      (res.createdCount ? `已将 ${res.createdCount} 条待补新图加入批次` : '本次未新增，原批次') +
      ` ${res.batch.id}（当前 ${res.creatorCount}/${res.batch.maxCreators} 位博主` +
      (res.skippedActiveCount > 0 ? `，跳过已在途 ${res.skippedActiveCount} 条` : '') +
      (res.skippedPeerInFlightCount && res.skippedPeerInFlightCount > 0
        ? `，跨站防重跳过 ${res.skippedPeerInFlightCount} 条`
        : '') +
      formatIneligibleSkipNote(res.skippedIneligibleCount, options.excludeUpstreamPlaceholders) +
      (res.skippedUnnumberedCount && res.skippedUnnumberedCount > 0
        ? `，跳过无编号条目 ${res.skippedUnnumberedCount} 条（请手动解包）`
        : '') +
      formatAmbiguousSkipNote(res.skippedAmbiguousTargetCount, res.skippedAmbiguousTargets) +
      '）。';
    if (!verified) notice.value += ' 无法核对跨站跳过明细，请先查看批次。';
    if (res.createdCount > 0) lastEnqueuedBatchId.value = res.batch.id;
    await Promise.all([loadAll(), loadStagingBatchesQuiet()]);
    if (postLoadPeerRetry) recordPeerSkip(skippedPeers, postLoadPeerRetry);
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '加入转存批次失败';
    const conflict = !options.allowPeerDuplicate && readPeerConflict(cause);
    if (conflict) {
      // Other requested entries may have been occupied or ineligible. Only retry
      // the skipped side of each reported pair, never its peer or the full cart.
      const entries = conflict.skippedPeerInFlightEntries;
      const skipped = Array.isArray(entries) ? entries.filter(item => matchesPeerTarget(item, targetFor(item?.entryId))) : [];
      if (!skipped.length) {
        error.value += ' 无法核对跨站跳过明细，请重新读取后再提交。';
        return;
      }
      const skippedIds = new Set(skipped.map(item => item.entryId));
      recordPeerSkip(skipped, {
        kind: 'entries',
        entryIds: entryIds.filter(id => skippedIds.has(id)),
        explicitSource,
        batchId: effectiveBatchId || undefined
      });
    }
  } finally {
    enqueuing.value = false;
  }
}

async function enqueueCartToStaging(options: { allowPeerDuplicate?: boolean } = {}) {
  const items = cartItems.value;
  if (viewActionsBlocked.value || !items.length || items.some(item => item.needsReview)) return;
  const uniqueSources = new Set(items.map((item) => item.source));
  // Pass `null` when mixed-source so enqueueSelectedToStaging NEVER injects reconciliation.value?.source!
  const singleSource = uniqueSources.size === 1 ? [...uniqueSources][0]! : null;
  await enqueueSelectedToStaging(
    items.map((item) => item.entryId),
    singleSource,
    options
  );
}

async function enqueueWholeCreatorToStaging(
  options: {
    allowPeerDuplicate?: boolean;
    batchId?: string;
    target?: { creatorId: number; source: string; subscriptionId: number; creatorName: string };
  } = {}
) {
  if (enqueuing.value || sourceMismatch.value) return;
  if (!options.target && detailStale.value) return;
  const resolvedTarget =
    options.target ??
    (reconciliation.value
      ? {
          creatorId: reconciliation.value.creatorId,
          source: reconciliation.value.source,
          subscriptionId: reconciliation.value.subscriptionId,
          creatorName: reconciliation.value.creatorName
        }
      : null);
  if (!resolvedTarget) return;
  const { creatorId: targetCreatorId, source: targetSource, creatorName: targetCreatorName, subscriptionId: targetSubscriptionId } =
    resolvedTarget;
  // A 201 retry switches from a subscription to explicit IDs. Only offer it for
  // items in the original detail. Manually checked placeholders stay in the cart.
  const placeholderIds: number[] = [];
  const automaticIds = new Set<number>();
  if (reconciliation.value?.subscriptionId === targetSubscriptionId) {
    for (const entry of reconciliation.value.buckets.netMissing) {
      if (isUpstreamMissingPlaceholder(entry)) placeholderIds.push(entry.entryId);
      else if (!entry.stagingStatus && !isEntryUnpackOccupied(entry) && !isEntryUnnumbered(entry)) automaticIds.add(entry.entryId);
    }
  }
  const effectiveBatchId = options.batchId !== undefined ? options.batchId : targetStagingBatchId.value;
  const recordPeerSkip = beginEnqueue();
  try {
    const res = await createOrAppendUpstreamStagingBatch({
      ...(effectiveBatchId ? { batchId: effectiveBatchId } : {}),
      subscriptionIds: [targetSubscriptionId],
      source: targetSource,
      ...(options.allowPeerDuplicate ? { allowPeerDuplicate: true } : {})
    });
    // Clear ONLY this subscription's successfully enqueued entries from cart while retaining ambiguous & peer-skipped items
    const skippedAmbiguous = res.skippedAmbiguousTargets ?? [];
    const verified = verifiedPeerSkips(res, id => automaticIds.has(id) ? resolvedTarget : undefined);
    const skippedPeers = verified ?? [];
    const retainedIds = new Set<number>([
      ...placeholderIds,
      ...skippedAmbiguous.map((item) => item.entryId),
      ...skippedPeers.map((item) => item.entryId)
    ]);
    lastAmbiguousSkipTargets.value = skippedAmbiguous;
    const creatorEntryIds = [...cartSelection.value.values()]
      .filter((item) => {
        const belongsToSub =
          item.subscriptionId !== undefined
            ? item.subscriptionId === targetSubscriptionId
            : item.creatorId === targetCreatorId && item.source === targetSource;
        return belongsToSub && !retainedIds.has(item.entryId);
      })
      .map((item) => item.entryId);
    if (verified) removeEntryIdsFromCart(creatorEntryIds);
    selectConfirmedBatch(res.batch);
    const postLoadPeerRetry =
      !options.allowPeerDuplicate && skippedPeers.length > 0
        ? {
            kind: 'entries' as const,
            entryIds: skippedPeers.map((item) => item.entryId),
            explicitSource: targetSource,
            excludeUpstreamPlaceholders: true,
            batchId: res.batch.id
          }
        : null;
    notice.value =
      (res.createdCount ? `已将 ${targetCreatorName} 的 ${res.createdCount} 条待补新图加入批次` : `${targetCreatorName} 本次未新增，原批次`) +
      ` ${res.batch.id}（当前 ${res.creatorCount}/${res.batch.maxCreators} 位博主` +
      (res.skippedActiveCount > 0 ? `，跳过已在途 ${res.skippedActiveCount} 条` : '') +
      (res.skippedPeerInFlightCount && res.skippedPeerInFlightCount > 0
        ? `，跨站防重跳过 ${res.skippedPeerInFlightCount} 条`
        : '') +
      formatIneligibleSkipNote(res.skippedIneligibleCount, true) +
      (res.skippedUnnumberedCount && res.skippedUnnumberedCount > 0
        ? `，跳过无编号条目 ${res.skippedUnnumberedCount} 条（请手动解包）`
        : '') +
      formatAmbiguousSkipNote(res.skippedAmbiguousTargetCount, res.skippedAmbiguousTargets) +
      '）。';
    if (!verified) notice.value += ' 无法核对跨站跳过明细，请先查看批次。';
    if (res.createdCount > 0) lastEnqueuedBatchId.value = res.batch.id;
    await Promise.all([loadAll(), loadStagingBatchesQuiet()]);
    if (postLoadPeerRetry) recordPeerSkip(skippedPeers, postLoadPeerRetry);
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '整位博主加入转存批次失败';
    const conflict = !options.allowPeerDuplicate && readPeerConflict(cause);
    if (conflict) {
      // A subscription retry cannot be narrowed to the trustworthy subset of a partial receipt.
      const entries = verifiedPeerSkips(conflict, () => resolvedTarget);
      if (!entries?.length) {
        error.value += ' 无法核对跨站跳过明细，请重新读取后再提交。';
        return;
      }
      recordPeerSkip(entries, {
        kind: 'whole_creator',
        creatorId: targetCreatorId,
        source: targetSource,
        subscriptionId: targetSubscriptionId,
        creatorName: targetCreatorName,
        batchId: effectiveBatchId || undefined
      });
    }
  } finally {
    enqueuing.value = false;
  }
}

async function retryPendingPeerDuplicateOverride() {
  const retry = pendingPeerDuplicateRetry.value;
  if (!retry || peerRetryBlocked.value) return;
  clearPendingPeerDuplicateState();
  if (retry.kind === 'entries') {
    await enqueueSelectedToStaging(retry.entryIds, retry.explicitSource, {
      allowPeerDuplicate: true,
      excludeUpstreamPlaceholders: retry.excludeUpstreamPlaceholders,
      batchId: retry.batchId
    });
  } else {
    await enqueueWholeCreatorToStaging({
      allowPeerDuplicate: true,
      batchId: retry.batchId,
      target: {
        creatorId: retry.creatorId,
        source: retry.source,
        subscriptionId: retry.subscriptionId,
        creatorName: retry.creatorName
      }
    });
  }
}

async function ignoreEntryFromFeed(payload: { creatorId: number; source: string; entryId: number }) {
  if (sourceMismatch.value) return;
  loading.value = true;
  clearFeedbackMessages();
  try {
    const res = await ignoreUpstreamEntries(payload.creatorId, {
      source: payload.source,
      entryIds: [payload.entryId]
    });
    removeEntryIdsFromCart([payload.entryId]);
    notice.value = `已忽略 ${res.ignoredCount} 条条目（可在「按博主浏览 → 已忽略」随时恢复）。`;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '忽略条目失败';
  } finally {
    loading.value = false;
  }
}

async function submitCoverageInChunks(
  creatorId: number,
  items: Array<{ entryId: number; localWorkId: number }>,
  options: { source: string; subscriptionId?: number; prefix: string; reason?: string; skipRefreshOnError?: boolean }
) {
  const duplicateLocalIds = findDuplicateLocalWorkIds(items);
  if (duplicateLocalIds.length > 0) {
    error.value = `提交已取消：存在 ${duplicateLocalIds.length} 个重复映射的本地副本（localWorkId: ${duplicateLocalIds.map((id) => `#${id}`).join('、')}），请取消重复勾选后再试。`;
    return null;
  }

  let confirmedCount = 0;
  let attachedPostCount = 0;
  let coMigratedSiblingCount = 0;
  let skippedAlreadyFulfilled = 0;
  let completedBatches = 0;

  try {
    for (let offset = 0; offset < items.length; offset += MAX_CONFIRM_BATCH_SIZE) {
      const chunk = items.slice(offset, offset + MAX_CONFIRM_BATCH_SIZE);
      const batchIndex = Math.floor(offset / MAX_CONFIRM_BATCH_SIZE) + 1;
      const requestKey =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${options.prefix}-${Date.now()}-${batchIndex}`;
      const receipt = await confirmLegacyLocalCoverage(creatorId, {
        source: options.source,
        ...(options.subscriptionId !== undefined ? { subscriptionId: options.subscriptionId } : {}),
        requestKey,
        ...(options.reason ? { reason: options.reason } : {}),
        items: chunk
      });
      confirmedCount += receipt.confirmedCount;
      attachedPostCount += receipt.attachedPostCount;
      coMigratedSiblingCount += receipt.coMigratedSiblingCount;
      skippedAlreadyFulfilled += receipt.skippedAlreadyFulfilled;
      completedBatches += 1;
    }
    return {
      confirmedCount,
      attachedPostCount,
      coMigratedSiblingCount,
      skippedAlreadyFulfilled,
      batchCount: completedBatches
    };
  } catch (cause) {
    if (completedBatches > 0) {
      if (!options.skipRefreshOnError) {
        await loadAll();
        emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
      }
      const detail = cause instanceof Error ? cause.message : '未知错误';
      throw new Error(`已完成前 ${completedBatches} 批（共核销 ${confirmedCount} 条），后续批次失败：${detail}`);
    }
    throw cause;
  }
}

async function openGlobalBacklogModal() {
  if (sourceMismatch.value) return;
  showMaintenanceMenu.value = false;
  clearFeedbackMessages();
  backlogProgressText.value = '';
  const nextSource =
    loadedSourceFilterParam.value ??
    reconciliation.value?.source ??
    backlogEligibleSources.value[0]?.source ??
    sources.value[0]?.source ??
    'ecytt';
  if (backlogSource.value !== nextSource) {
    backlogSource.value = nextSource;
    backlogPreview.value = null;
  }
  showGlobalBacklog.value = true;
  await loadGlobalBacklogPreview();
}

async function changeBacklogSource(nextSource: string) {
  if (!nextSource || backlogSource.value === nextSource) return;
  backlogSource.value = nextSource;
  backlogPreview.value = null;
  backlogProgressText.value = '';
  await loadGlobalBacklogPreview();
}

async function loadGlobalBacklogPreview() {
  const seq = ++backlogPreviewSeq;
  const targetSource = backlogSource.value || preferredModalSource.value || 'ecytt';
  backlogSource.value = targetSource;
  backlogLoading.value = true;
  error.value = '';
  clearPendingPeerDuplicateState();
  try {
    const res = await fetchUpstreamBacklogPreview(targetSource);
    if (seq !== backlogPreviewSeq) return;
    backlogPreview.value = res;
  } catch (cause) {
    if (seq !== backlogPreviewSeq) return;
    error.value = cause instanceof Error ? cause.message : '加载全库旧账预览失败';
  } finally {
    if (seq === backlogPreviewSeq) {
      backlogLoading.value = false;
    }
  }
}

async function executeGlobalHwmCleanup(creators: BacklogPreviewHwmCreator[]) {
  if (!creators.length) return;
  const targetSource = backlogPreview.value?.source || backlogSource.value || 'ecytt';
  backlogWorking.value = true;
  backlogProgressText.value = '';
  clearFeedbackMessages();
  try {
    const maxOrderByCreatorId: Record<string, number> = {};
    for (const c of creators) {
      if (c.reliableHighWaterMark !== null) {
        maxOrderByCreatorId[String(c.creatorId)] = c.reliableHighWaterMark;
      }
    }
    const res = await ignoreUpstreamHistoricalBacklog(targetSource, {
      creatorIds: creators.map((c) => c.creatorId),
      maxOrderByCreatorId
    });
    notice.value = `历史旧账清理完成（${targetSource}）：已忽略 ${res.affectedCreators} 位博主的 ${res.ignoredCount} 条历史旧账，保留 ${res.preservedNewCount} 条真新更（可随时一键撤销）。`;
    await loadAll();
    await loadGlobalBacklogPreview();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '清理历史旧账失败';
  } finally {
    backlogWorking.value = false;
  }
}

async function executeGlobalHwmRestore() {
  const targetSource = backlogPreview.value?.source || backlogSource.value || 'ecytt';
  backlogWorking.value = true;
  backlogProgressText.value = '';
  clearFeedbackMessages();
  try {
    const res = await restoreUpstreamHistoricalBacklog(targetSource, {});
    notice.value = `已撤销 ${res.affectedCreators} 位博主的 ${res.restoredCount} 条历史旧账清理记录（${targetSource}，手工忽略条目保持不变）。`;
    await loadAll();
    await loadGlobalBacklogPreview();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '撤销历史旧账清理失败';
  } finally {
    backlogWorking.value = false;
  }
}

async function executeGlobalTier0Confirm(creators: BacklogPreviewTier0Creator[]) {
  if (!creators.length) return;
  const targetSource = backlogPreview.value?.source || backlogSource.value || 'ecytt';
  backlogWorking.value = true;
  clearFeedbackMessages();

  const totalCreators = creators.length;
  let completedCreators = 0;
  let totalConfirmed = 0;
  let totalCoMigrated = 0;
  backlogProgressText.value = `已完成 0 / ${totalCreators} 位博主，累计签认 0 条`;

  try {
    for (const creator of creators) {
      try {
        const receipt = await submitCoverageInChunks(creator.creatorId, creator.items, {
          source: targetSource,
          prefix: `global-tier0-${creator.creatorId}`,
          skipRefreshOnError: true
        });
        if (!receipt) {
          throw new Error(error.value || '存在重复 localWorkId 冲突');
        }
        completedCreators += 1;
        totalConfirmed += receipt.confirmedCount;
        totalCoMigrated += receipt.coMigratedSiblingCount;
        backlogProgressText.value = `已完成 ${completedCreators} / ${totalCreators} 位博主，累计签认 ${totalConfirmed} 条`;
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : '未知错误';
        const failureMsg = `全库精确核销中途停止：已完成 ${completedCreators} / ${totalCreators} 位博主（累计签认 ${totalConfirmed} 条），在「${creator.creatorName}」失败：${detail}`;
        await loadAll();
        await loadGlobalBacklogPreview();
        emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
        error.value = failureMsg;
        return;
      }
    }

    notice.value =
      `全库精确核销完成（${targetSource}）：已完成 ${completedCreators} / ${totalCreators} 位博主，累计签认 ${totalConfirmed} 条` +
      (totalCoMigrated > 0 ? `，并同步协同迁移 ${totalCoMigrated} 条既有来源旧覆盖（零回退）` : '') +
      '。';
    await loadAll();
    await loadGlobalBacklogPreview();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } finally {
    backlogWorking.value = false;
  }
}

async function executeGlobalManualConfirm(groups: SelectedGlobalManualGroup[]) {
  if (!groups.length) return;
  const targetSource = backlogPreview.value?.source || backlogSource.value || 'ecytt';
  backlogWorking.value = true;
  clearFeedbackMessages();

  const totalCreators = groups.length;
  let completedCreators = 0;
  let totalConfirmed = 0;
  let totalCoMigrated = 0;
  backlogProgressText.value = `已完成 0 / ${totalCreators} 位博主，累计签认 0 条`;

  try {
    for (const group of groups) {
      try {
        const items = group.entries.map((e) => ({ entryId: e.entryId, localWorkId: e.localWorkId }));
        const receipt = await submitCoverageInChunks(group.creatorId, items, {
          source: targetSource,
          prefix: `global-manual-${group.creatorId}`,
          reason: '用户在追更雷达全库双吻合核对中批量确认本地作品归属',
          skipRefreshOnError: true
        });
        if (!receipt) {
          throw new Error(error.value || '存在重复 localWorkId 冲突');
        }
        completedCreators += 1;
        totalConfirmed += receipt.confirmedCount;
        totalCoMigrated += receipt.coMigratedSiblingCount;
        backlogProgressText.value = `已完成 ${completedCreators} / ${totalCreators} 位博主，累计签认 ${totalConfirmed} 条`;
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : '未知错误';
        const failureMsg = `全库人工核对确认中途停止：已完成 ${completedCreators} / ${totalCreators} 位博主（累计签认 ${totalConfirmed} 条），在「${group.creatorName}」失败：${detail}`;
        await loadAll();
        await loadGlobalBacklogPreview();
        emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
        error.value = failureMsg;
        return;
      }
    }

    notice.value =
      `全库双吻合人工核对确认完成（${targetSource}）：已完成 ${completedCreators} / ${totalCreators} 位博主，累计签认 ${totalConfirmed} 条` +
      (totalCoMigrated > 0 ? `，并同步协同迁移 ${totalCoMigrated} 条既有来源旧覆盖（零回退）` : '') +
      '。';
    await loadAll();
    await loadGlobalBacklogPreview();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } finally {
    backlogWorking.value = false;
  }
}

async function confirmAllLegacyOwned(confirmableItems: Array<{ entryId: number; localWorkId: number }>) {
  if (detailStale.value || !reconciliation.value || !confirmableItems.length) return;
  const rec = reconciliation.value;
  const passSubId = hasMultipleSameSourceSubscriptions(rec.creatorId, rec.source) ? rec.subscriptionId : undefined;
  confirming.value = true;
  clearFeedbackMessages();
  try {
    const receipt = await submitCoverageInChunks(rec.creatorId, confirmableItems, {
      source: rec.source,
      subscriptionId: passSubId,
      prefix: 'legacy'
    });
    if (!receipt) return;
    notice.value =
      `已核销 ${receipt.confirmedCount} 条本地已有作品` +
      (receipt.batchCount > 1 ? `（自动分 ${receipt.batchCount} 批提交）` : '') +
      (receipt.attachedPostCount > 0 ? `（补挂 ${receipt.attachedPostCount} 条在线索引）` : '') +
      (receipt.coMigratedSiblingCount > 0
        ? `，并同步协同迁移 ${receipt.coMigratedSiblingCount} 条既有来源旧覆盖（零回退）`
        : '') +
      '。';
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '批量核销失败';
  } finally {
    confirming.value = false;
  }
}

async function confirmManualSelectedBatch(manualItems: Array<{ entryId: number; localWorkId: number }>) {
  if (detailStale.value || !reconciliation.value || !manualItems.length) return;
  const rec = reconciliation.value;
  const passSubId = hasMultipleSameSourceSubscriptions(rec.creatorId, rec.source) ? rec.subscriptionId : undefined;
  confirming.value = true;
  clearFeedbackMessages();
  try {
    const receipt = await submitCoverageInChunks(rec.creatorId, manualItems, {
      source: rec.source,
      subscriptionId: passSubId,
      prefix: 'manual-batch',
      reason: '用户在追更雷达人工核对后批量确认唯一候选本地作品归属'
    });
    if (!receipt) return;
    notice.value =
      `已批量确认 ${receipt.confirmedCount} 条人工核对归属` +
      (receipt.batchCount > 1 ? `（自动分 ${receipt.batchCount} 批提交）` : '') +
      (receipt.attachedPostCount > 0 ? `（补挂 ${receipt.attachedPostCount} 条在线索引）` : '') +
      (receipt.coMigratedSiblingCount > 0
        ? `，并同步协同迁移 ${receipt.coMigratedSiblingCount} 条既有来源旧覆盖（零回退）`
        : '') +
      '。';
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '人工核对批量确认失败';
  } finally {
    confirming.value = false;
  }
}

async function assignSingleCandidate(
  entryId: number,
  localWorkId: number,
  expectedDeclarationFingerprint?: string
) {
  if (detailStale.value || !reconciliation.value) return;
  const rec = reconciliation.value;
  const passSubId = hasMultipleSameSourceSubscriptions(rec.creatorId, rec.source) ? rec.subscriptionId : undefined;
  confirming.value = true;
  clearFeedbackMessages();
  try {
    const receipt = await confirmLegacyLocalCoverage(rec.creatorId, {
      source: rec.source,
      ...(passSubId !== undefined ? { subscriptionId: passSubId } : {}),
      requestKey:
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `manual-${entryId}-${localWorkId}-${Date.now()}`,
      reason: expectedDeclarationFingerprint
        ? '用户在追更雷达复核来源声明变化后重新确认该候选本地作品归属'
        : '用户在追更雷达人工核对后确认该候选本地作品归属',
      items: [
        {
          entryId,
          localWorkId,
          ...(expectedDeclarationFingerprint ? { expectedDeclarationFingerprint } : {})
        }
      ]
    });
    notice.value =
      `已人工确认归属 ${receipt.confirmedCount} 条本地作品` +
      (receipt.coMigratedSiblingCount > 0
        ? `（同步协同迁移 ${receipt.coMigratedSiblingCount} 条既有来源旧覆盖）`
        : '') +
      '。';
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '单条确认归属失败';
  } finally {
    confirming.value = false;
  }
}

async function ignoreSingleEntry(entryId: number) {
  if (detailStale.value || !reconciliation.value) return;
  const rec = reconciliation.value;
  const passSubId = hasMultipleSameSourceSubscriptions(rec.creatorId, rec.source) ? rec.subscriptionId : undefined;
  loading.value = true;
  clearFeedbackMessages();
  try {
    const res = await ignoreUpstreamEntries(rec.creatorId, {
      source: rec.source,
      ...(passSubId !== undefined ? { subscriptionId: passSubId } : {}),
      entryIds: [entryId]
    });
    removeEntryIdsFromCart([entryId]);
    notice.value = `已忽略 ${res.ignoredCount} 条条目（可在「已忽略」标签随时恢复）。`;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '忽略条目失败';
  } finally {
    loading.value = false;
  }
}

async function ignoreBeforeOrderCutoff(cutoffOrder: number) {
  if (detailStale.value || !reconciliation.value || cutoffOrder <= 0) return;
  const rec = reconciliation.value;
  const passSubId = hasMultipleSameSourceSubscriptions(rec.creatorId, rec.source) ? rec.subscriptionId : undefined;
  loading.value = true;
  clearFeedbackMessages();
  try {
    const res = await ignoreUpstreamEntries(rec.creatorId, {
      source: rec.source,
      ...(passSubId !== undefined ? { subscriptionId: passSubId } : {}),
      ignoreBeforeOrder: cutoffOrder
    });
    notice.value = `已忽略 NO.${cutoffOrder} 及更早的 ${res.ignoredCount} 条历史旧账，保留更新条目（可在「已忽略」或清理历史旧账中一键撤销）。`;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '按编号截止忽略历史旧账失败';
  } finally {
    loading.value = false;
  }
}

async function ignoreAllCurrentMissing() {
  if (detailStale.value || !reconciliation.value) return;
  const rec = reconciliation.value;
  const passSubId = hasMultipleSameSourceSubscriptions(rec.creatorId, rec.source) ? rec.subscriptionId : undefined;
  loading.value = true;
  clearFeedbackMessages();
  try {
    const res = await ignoreUpstreamEntries(rec.creatorId, {
      source: rec.source,
      ...(passSubId !== undefined ? { subscriptionId: passSubId } : {}),
      ignoreAllCurrentNetMissing: true
    });
    confirmingIgnoreAllMissing.value = false;
    notice.value = `已将当前 ${res.ignoredCount} 条历史缺口设为忽略基线，后续上游新发布将精准提示。`;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '批量忽略历史缺口失败';
  } finally {
    loading.value = false;
  }
}

async function unignoreSingleEntry(entryId: number) {
  if (detailStale.value || !reconciliation.value) return;
  const rec = reconciliation.value;
  const passSubId = hasMultipleSameSourceSubscriptions(rec.creatorId, rec.source) ? rec.subscriptionId : undefined;
  loading.value = true;
  clearFeedbackMessages();
  try {
    const res = await unignoreUpstreamEntries(rec.creatorId, {
      source: rec.source,
      ...(passSubId !== undefined ? { subscriptionId: passSubId } : {}),
      entryIds: [entryId]
    });
    notice.value = `已恢复追踪 ${res.restoredCount} 条条目。`;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '恢复追踪失败';
  } finally {
    loading.value = false;
  }
}

async function unignoreAllEntries() {
  if (detailStale.value || !reconciliation.value) return;
  const rec = reconciliation.value;
  const passSubId = hasMultipleSameSourceSubscriptions(rec.creatorId, rec.source) ? rec.subscriptionId : undefined;
  loading.value = true;
  clearFeedbackMessages();
  try {
    const res = await unignoreUpstreamEntries(rec.creatorId, {
      source: rec.source,
      ...(passSubId !== undefined ? { subscriptionId: passSubId } : {}),
      unignoreAll: true
    });
    notice.value = `已全部恢复追踪 ${res.restoredCount} 条条目。`;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '批量恢复追踪失败';
  } finally {
    loading.value = false;
  }
}

async function batchRemoveRosterSubscriptions() {
  if (sourceMismatch.value) return;
  const ids = rosterOnlyOverviewItems.value.map((i) => i.subscriptionId);
  if (!ids.length) return;
  const scopedSource = loadedSourceFilterParam.value;
  loading.value = true;
  clearFeedbackMessages();
  try {
    const res = scopedSource
      ? await batchDeleteUpstreamSubscriptions(ids, { source: scopedSource })
      : await batchDeleteUpstreamSubscriptions(ids);
    confirmingBatchRemoveRoster.value = false;
    notice.value = `已批量移出 ${res.deletedCount} 个 0 套观察名单订阅${scopedSource ? `（站点：${scopedSource}）` : ''}（不触碰任何规范博主或本地作品）。`;
    activeCreatorGroup.value = 'owned';
    selectedCreatorId.value = null;
    reconciliation.value = null;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '批量移出 0 套名单订阅失败';
  } finally {
    loading.value = false;
  }
}

function requestRemoveSubscription() {
  if (detailStale.value || !reconciliation.value) return;
  confirmingRemoveSubId.value = reconciliation.value.subscriptionId;
}

async function removeCurrentSubscription() {
  if (detailStale.value || !reconciliation.value) return;
  if (confirmingRemoveSubId.value !== reconciliation.value.subscriptionId) {
    confirmingRemoveSubId.value = reconciliation.value.subscriptionId;
    return;
  }
  const targetSubId = reconciliation.value.subscriptionId;
  const targetCreatorName = reconciliation.value.creatorName;
  loading.value = true;
  clearFeedbackMessages();
  try {
    await deleteUpstreamSubscription(targetSubId);
    confirmingRemoveSubId.value = null;
    notice.value = `已移除 ${targetCreatorName} 的上游订阅（不触碰任何已入库权威作品）。`;
    selectedCreatorId.value = null;
    reconciliation.value = null;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '移除订阅失败';
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void Promise.all([loadAll(), loadStagingBatchesQuiet()]);
});

watch([routeCurrent, busy, pipelineVersion], ([active, blocked, version]) => {
  if (active && !blocked && version !== readVersion) {
    void Promise.all([loadAll(), loadStagingBatchesQuiet()]);
  }
});
</script>
