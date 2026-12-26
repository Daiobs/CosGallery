<template>
  <div class="card p-4 sm:p-5" @click="handleDocumentClick">
    <div v-if="!reconciliation && loading" class="py-10 text-center text-sm text-muted" data-test="detail-loading-state">
      正在加载博主对账详情...
    </div>

    <div
      v-else-if="!reconciliation && error"
      class="space-y-2.5 rounded-lg border border-red-500/35 bg-red-500/5 p-6 text-center text-xs text-red-700 dark:text-red-300"
      role="alert"
      data-test="detail-error-state"
    >
      <p class="m-0 font-medium">读取博主对账详情失败：{{ error }}</p>
      <button
        type="button"
        class="btn-primary text-xs"
        :disabled="loading"
        data-test="detail-retry-btn"
        @click="$emit('retry-detail')"
      >
        重试加载
      </button>
    </div>

    <div v-else-if="!reconciliation" class="py-10 text-center text-sm text-muted">
      请选择左侧追更博主查看更新清单与本地收录对照。
    </div>

    <template v-else>
      <!-- Same-creator refresh error banner: keeps retry unlocked even when detailActionsBlocked locks mutations -->
      <div
        v-if="error"
        class="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
        role="alert"
        data-test="detail-refresh-error-banner"
      >
        <span>刷新博主对账详情失败：{{ error }}（当前显示为上次加载快照，操作按钮已暂时锁定）</span>
        <button
          type="button"
          class="btn-ghost shrink-0 border-red-500/40 px-2.5 py-0.5 text-xs font-semibold text-red-800 hover:bg-red-500/15 dark:text-red-200"
          :disabled="loading"
          data-test="detail-refresh-retry-btn"
          @click="$emit('retry-detail')"
        >
          重试加载
        </button>
      </div>

      <!-- Creator Header -->
      <div class="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <h3 class="m-0 text-base font-semibold">{{ reconciliation.creatorName }}</h3>
            <span
              class="rounded border border-accent/35 bg-accent/10 px-2 py-0.5 font-mono text-xs font-semibold text-accent"
              data-test="detail-source-badge"
            >
              {{ reconciliation.source }}
            </span>
            <span class="rounded border border-border px-2 py-0.5 text-xs text-muted">{{ reconciliation.sourceCollectionId }}</span>
            <span
              class="rounded px-2 py-0.5 text-xs"
              :class="isOwnedCreator ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-surface-hover text-muted'"
            >
              {{ isOwnedCreator ? `已收录追更（本地 ${reconciliation.localWorkCount ?? 0} 套）` : '仅在名单（本地 0 套）' }}
            </span>
          </div>
          <p class="mt-1 mb-0 text-xs text-muted">
            {{ reconciliation.collectionTitle }}
            <span v-if="reconciliation.lastUpdateNote"> · {{ reconciliation.lastUpdateNote }}</span>
          </p>
          <!-- Peer Source Sub-Tabs when this creator is subscribed on >1 source/collection -->
          <div
            v-if="creatorSubscriptions.length > 1"
            class="mt-2.5 flex flex-wrap items-center gap-1.5"
            role="tablist"
            aria-label="当前博主已绑定的上游站点"
            data-test="detail-source-tabs"
          >
            <button
              v-for="sub in creatorSubscriptions"
              :key="sub.subscriptionId"
              type="button"
              role="tab"
              :aria-selected="sub.subscriptionId === reconciliation.subscriptionId"
              class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors"
              :class="
                sub.subscriptionId === reconciliation.subscriptionId
                  ? 'border-accent bg-accent/15 text-accent'
                  : 'border-border bg-bg/50 text-muted hover:bg-surface-hover hover:text-foreground'
              "
              :data-test="`detail-source-tab-${sub.subscriptionId}`"
              :data-source="sub.source"
              :title="sub.collectionTitle"
              :disabled="sourceMismatch"
              @click="$emit('select-subscription', { creatorId: sub.creatorId, source: sub.source, subscriptionId: sub.subscriptionId })"
            >
              <span class="font-mono">
                {{ duplicateSubscriptionSources.has(sub.source) ? `${sub.source} · ${sub.sourceCollectionId}` : sub.source }}
              </span>
              <span
                class="rounded-full px-1.5 py-0.5 text-[0.65rem] font-semibold leading-none"
                :class="
                  sub.counts.netMissing > 0
                    ? 'bg-red-500/15 text-red-700 dark:text-red-300'
                    : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                "
              >
                {{ sub.counts.netMissing > 0 ? `缺 ${sub.counts.netMissing}` : '已齐' }}
              </span>
            </button>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <a
            v-if="reconciliation.collectionUrl"
            :href="reconciliation.collectionUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="btn-ghost text-xs no-underline"
            data-test="open-upstream-post-link"
          >
            查看原帖 ↗
          </a>
          <button
            type="button"
            class="btn-ghost text-xs"
            :disabled="busy || !effectiveSourceHasDomain"
            data-test="sync-current-creator-btn"
            @click="$emit('sync-creator', { creatorId: reconciliation.creatorId, source: reconciliation.source, subscriptionId: reconciliation.subscriptionId })"
          >
            仅刷新此博主
          </button>

          <!-- Two-step Remove Subscription Gate (triggered from overflow menu) -->
          <template v-if="confirmingRemoveSubId === reconciliation.subscriptionId">
            <span class="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1 text-xs">
              <span class="text-red-700 dark:text-red-300">确认移除此订阅与快照？</span>
              <button
                type="button"
                class="rounded bg-red-600 px-2 py-0.5 font-semibold text-white hover:bg-red-700"
                :disabled="busy"
                data-test="confirm-remove-subscription-btn"
                @click="$emit('confirm-remove-subscription')"
              >
                确认移除
              </button>
              <button
                type="button"
                class="btn-ghost px-1.5 py-0.5 text-xs"
                :disabled="busy"
                data-test="cancel-remove-subscription-btn"
                @click="$emit('cancel-remove-subscription')"
              >
                取消
              </button>
            </span>
          </template>
          <div v-else ref="creatorActionsMenuRef" class="relative">
            <button
              type="button"
              class="btn-ghost px-2 py-1 text-xs"
              aria-label="更多博主操作"
              aria-haspopup="menu"
              :aria-expanded="showCreatorActionsMenu"
              :disabled="busy"
              data-test="creator-actions-menu-btn"
              @click="toggleCreatorActionsMenu"
            >
              ···
            </button>
            <div
              v-if="showCreatorActionsMenu"
              role="menu"
              data-test="creator-actions-menu"
              class="absolute right-0 z-20 mt-1 w-36 rounded-lg border border-border bg-surface p-1 text-xs shadow-lg"
            >
              <button
                type="button"
                role="menuitem"
                class="w-full rounded-md px-2.5 py-1.5 text-left text-red-600 hover:bg-red-500/10 dark:text-red-400"
                :disabled="busy"
                data-test="remove-subscription-btn"
                @click="handleRequestRemoveSubscription"
              >
                移除订阅
              </button>
            </div>
          </div>
        </div>
      </div>

      <div
        v-if="reconciliation.circuitBreakerTripped"
        class="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        role="alert"
        data-test="creator-circuit-warning"
      >
        {{ reconciliation.circuitBreakerReason }}
      </div>

      <!-- 4-Bucket Tabs (De-jargonized) -->
      <div class="mt-4 flex flex-wrap gap-2 border-b border-border pb-3" role="tablist">
        <button
          type="button"
          role="tab"
          :aria-selected="activeBucketTab === 'netMissing'"
          class="rounded-lg px-3 py-1.5 text-xs font-semibold"
          :class="activeBucketTab === 'netMissing' ? 'bg-red-500/15 text-red-700 dark:text-red-300' : 'text-muted hover:bg-surface-hover'"
          data-test="tab-net-missing"
          @click="activeBucketTab = 'netMissing'"
        >
          待补新图（{{ reconciliation.counts.netMissing }}）
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="activeBucketTab === 'likelyOwned'"
          class="rounded-lg px-3 py-1.5 text-xs font-semibold"
          :class="activeBucketTab === 'likelyOwned' ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300' : 'text-muted hover:bg-surface-hover'"
          data-test="tab-likely-owned"
          @click="activeBucketTab = 'likelyOwned'"
        >
          疑似已有（{{ reconciliation.counts.likelyOwnedUnaccepted }}）
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="activeBucketTab === 'confirmed'"
          class="rounded-lg px-3 py-1.5 text-xs font-semibold"
          :class="activeBucketTab === 'confirmed' ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'text-muted hover:bg-surface-hover'"
          data-test="tab-confirmed"
          @click="activeBucketTab = 'confirmed'"
        >
          已收录（{{ reconciliation.counts.confirmedSatisfied }}）
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="activeBucketTab === 'ignored'"
          class="rounded-lg px-3 py-1.5 text-xs font-semibold"
          :class="activeBucketTab === 'ignored' ? 'bg-surface-hover text-foreground' : 'text-muted hover:bg-surface-hover'"
          data-test="tab-ignored"
          @click="activeBucketTab = 'ignored'"
        >
          已忽略（{{ reconciliation.counts.ignored ?? (reconciliation.buckets.ignored?.length ?? 0) }}）
        </button>
      </div>

      <!-- Shared Entry Search, Sort, Filter & Page Size Toolbar -->
      <div class="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-bg/40 px-3 py-2 text-xs">
        <div class="flex flex-wrap items-center gap-2">
          <input
            v-model="entrySearch"
            type="search"
            placeholder="筛选标题 / 编号 NO.xxx..."
            class="w-44 rounded border border-border bg-bg px-2.5 py-1 text-xs"
            data-test="entry-search-input"
          />
          <select
            v-model="entrySort"
            class="rounded border border-border bg-bg px-2 py-1 text-xs"
            aria-label="条目排序"
            data-test="entry-sort-select"
          >
            <option value="order_desc">最新编号优先 (NO.↓)</option>
            <option value="order_asc">最早编号优先 (NO.↑)</option>
            <option value="first_seen_desc">最近新发现优先</option>
          </select>
          <select
            v-if="activeBucketTab === 'likelyOwned'"
            v-model="likelyOwnedSubFilter"
            class="rounded border border-border bg-bg px-2 py-1 text-xs"
            aria-label="疑似已有细分筛选"
            data-test="likely-owned-subfilter"
          >
            <option value="all">全部疑似已有</option>
            <option value="confirmable">仅可一键核销</option>
            <option value="ambiguous">仅需人工核对</option>
            <option value="declaration_changed">仅来源声明变化</option>
            <option value="other_source">仅他源已登记</option>
          </select>
          <label class="inline-flex items-center gap-1 text-muted">
            <input v-model="entryOnlyWithVideo" type="checkbox" />
            含视频
          </label>
          <label v-if="activeBucketTab === 'likelyOwned'" class="inline-flex items-center gap-1 text-muted">
            <input v-model="entryOnlyMediaCorroborated" type="checkbox" data-test="entry-filter-media-corroborated" />
            媒体数吻合
          </label>
        </div>
        <div class="flex items-center gap-2 text-muted">
          <span>显示 {{ pagedBucketEntries.length }} / {{ filteredBucketEntries.length }} 条</span>
          <select
            v-model.number="entryPageSize"
            class="rounded border border-border bg-bg px-1.5 py-1 text-xs"
            aria-label="每页条数"
            data-test="entry-page-size-select"
          >
            <option :value="30">每页 30</option>
            <option :value="60">每页 60</option>
            <option :value="100">每页 100</option>
            <option :value="0">全部展开</option>
          </select>
        </div>
      </div>

      <!-- Bucket 1: Net Missing -->
      <div v-if="activeBucketTab === 'netMissing'" class="mt-4 space-y-2.5" data-test="bucket-net-missing">
        <div
          v-if="!sourceSupportsAutomatedStaging"
          class="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200"
          role="status"
          data-test="detail-staging-unsupported-banner"
        >
          来源 <code>{{ reconciliation.source }}</code> 当前仅开放追更发现与手工解包入库，暂未开放自动转存；请点击上方「查看原帖 ↗」手动下载压缩包后，前往「转存与解包」手动解包入库。
        </div>
        <div
          v-if="reconciliation.buckets.netMissing.length > 0"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent/30 bg-accent/5 px-3 py-2 text-xs"
          data-test="net-missing-staging-bar"
        >
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-semibold">
              加入转存批次（已选 {{ selectedStagingEntryIds.length }} / 可选 {{ eligibleNetMissingEntries.length }} 条）
            </span>
            <select
              :value="targetStagingBatchId"
              class="rounded border border-border bg-bg px-2 py-0.5 text-xs"
              aria-label="选择目标转存批次"
              :disabled="busy || !sourceSupportsAutomatedStaging"
              data-test="target-staging-batch-select"
              @change="$emit('update:targetStagingBatchId', ($event.target as HTMLSelectElement).value)"
            >
              <option value="">今日新批次（最多 50 位博主）</option>
              <option v-for="b in openStagingBatches" :key="b.id" :value="b.id">
                追加到 {{ b.id }}（{{ b.creatorCount }}/{{ b.maxCreators }} 博主）
              </option>
            </select>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="btn-ghost px-2 py-0.5 text-xs"
              :disabled="busy || !sourceSupportsAutomatedStaging || autoSelectableNetMissingEntries.length === 0"
              :title="sourceSupportsAutomatedStaging ? undefined : '该来源暂未开放自动转存，请查看原帖下载后手工解包'"
              data-test="select-all-staging-entries-btn"
              @click="toggleAllStagingEntries"
            >
              {{ isAllAutoStagingSelected ? '取消全选' : '全选未在途待补' }}
            </button>
            <button
              type="button"
              class="btn-primary px-2.5 py-1 text-xs"
              :disabled="busy || !sourceSupportsAutomatedStaging || selectedStagingEntryIds.length === 0"
              :title="sourceSupportsAutomatedStaging ? undefined : '该来源暂未开放自动转存，请查看原帖下载后手工解包'"
              data-test="enqueue-selected-staging-btn"
              @click="submitSelectedStaging"
            >
              加入转存批次（{{ selectedStagingEntryIds.length }}）
            </button>
            <button
              type="button"
              class="btn-ghost px-2 py-0.5 text-xs"
              :disabled="busy || !sourceSupportsAutomatedStaging || autoSelectableNetMissingEntries.length === 0"
              :title="sourceSupportsAutomatedStaging ? undefined : '该来源暂未开放自动转存，请查看原帖下载后手工解包'"
              data-test="enqueue-creator-staging-btn"
              @click="submitWholeCreatorStaging"
            >
              整位博主加入批次
            </button>

            <!-- Secondary overflow menu for Ignore All (with explicit 2-step confirmation) -->
            <template v-if="confirmingIgnoreAllMissing">
              <button
                type="button"
                class="rounded bg-amber-600 px-2.5 py-1 font-semibold text-white hover:bg-amber-700"
                :disabled="busy"
                data-test="confirm-ignore-all-missing-btn"
                @click="$emit('ignore-all-missing')"
              >
                确认忽略全部 {{ reconciliation.buckets.netMissing.length }} 条
              </button>
              <button
                type="button"
                class="btn-ghost px-2 py-1 text-xs"
                :disabled="busy"
                @click="$emit('update:confirmingIgnoreAllMissing', false)"
              >
                取消
              </button>
            </template>
            <div v-else ref="netMissingMoreMenuRef" class="relative">
              <button
                type="button"
                class="btn-ghost px-2 py-0.5 text-xs"
                aria-label="更多待补操作"
                aria-haspopup="menu"
                :aria-expanded="showNetMissingMoreMenu"
                :disabled="busy"
                data-test="net-missing-more-btn"
                @click="toggleNetMissingMoreMenu"
              >
                ···
              </button>
              <div
                v-if="showNetMissingMoreMenu"
                role="menu"
                data-test="net-missing-more-menu"
                class="absolute right-0 z-20 mt-1 w-48 rounded-lg border border-border bg-surface p-1 text-xs shadow-lg"
              >
                <button
                  type="button"
                  role="menuitem"
                  class="w-full rounded-md px-2.5 py-1.5 text-left text-amber-800 hover:bg-amber-500/10 dark:text-amber-200"
                  :disabled="busy"
                  data-test="ignore-all-missing-btn"
                  @click="handleRequestIgnoreAll"
                >
                  忽略当前全部缺口（设基线）
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Historical Backlog Shortcut Bar: ONLY shown when historical backlog exists -->
        <div
          v-if="hasHistoricalBacklogShortcut"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs"
          data-test="historical-backlog-banner"
        >
          <span class="text-amber-900 dark:text-amber-200">
            检测到早于已收最新期号（NO.{{ reconciliation.counts.reliableHighWaterMark }}）的历史旧账，可一键清理并保留真新更（随时可撤销）。
          </span>
          <button
            type="button"
            class="rounded border border-amber-500/40 bg-surface px-2.5 py-1 text-xs font-semibold text-amber-800 hover:bg-amber-500/20 dark:text-amber-200"
            :disabled="busy"
            data-test="ignore-before-hwm-btn"
            @click="$emit('ignore-before-order', reconciliation.counts.reliableHighWaterMark!)"
          >
            仅忽略早于 NO.{{ reconciliation.counts.reliableHighWaterMark }} 的历史旧账 ({{ reconciliation.counts.netMissingHistoricalCount }} 条)，保留 {{ reconciliation.counts.netMissingNewCount ?? 0 }} 条真新更
          </button>
        </div>

        <p v-if="filteredBucketEntries.length === 0" class="py-6 text-center text-xs text-muted">
          {{ reconciliation.buckets.netMissing.length === 0 ? '该博主当前没有待补新图。' : '当前筛选条件下没有匹配的待补条目。' }}
        </p>

        <div
          v-for="entry in pagedBucketEntries"
          :key="entry.entryId"
          :title="entry.entryKey"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-xs"
          :class="isEntryPlaceholder(entry) ? 'border-border/60 bg-bg/20 opacity-65' : 'border-border bg-bg/40'"
          data-test="net-missing-row"
        >
          <div class="flex min-w-0 flex-1 items-start gap-2">
            <input
              type="checkbox"
              class="mt-0.5"
              :checked="isEntryStagingChecked(entry.entryId)"
              :disabled="
                busy ||
                !sourceSupportsAutomatedStaging ||
                Boolean(entry.stagingStatus) ||
                isEntryUnpackOccupied(entry) ||
                isEntryUnnumbered(entry)
              "
              :title="entryCheckboxDisabledTitle(entry)"
              :data-test="`staging-check-${entry.entryId}`"
              @change="handleToggleSingleStaging(entry, ($event.target as HTMLInputElement).checked)"
            />
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span v-if="entry.sourceOrderLabel" class="rounded bg-surface-hover px-1.5 py-0.5 font-mono font-semibold">
                  {{ entry.sourceOrderLabel }}
                </span>
                <span
                  v-else-if="isEntryUnnumbered(entry)"
                  class="rounded bg-slate-500/15 px-1.5 py-0.5 text-[0.68rem] font-medium text-muted"
                  title="无编号条目暂不支持自动转存匹配，请下载后在「转存与解包」手动绑定解包"
                  :data-test="`entry-unnumbered-badge-${entry.entryId}`"
                >
                  无编号 · 需手动解包
                </span>
                <span
                  v-if="isEntryPlaceholder(entry)"
                  class="rounded bg-slate-500/15 px-1.5 py-0.5 text-[0.68rem] font-medium text-muted"
                  :data-test="`entry-placeholder-badge-${entry.entryId}`"
                >
                  上游缺档占位
                </span>
                <span
                  v-if="entry.stagingStatus"
                  class="rounded bg-sky-500/15 px-1.5 py-0.5 text-[0.68rem] font-semibold text-sky-700 dark:text-sky-300"
                  :data-test="`entry-staging-badge-${entry.entryId}`"
                >
                  在途：{{ stagingStatusText(entry.stagingStatus) }}<template v-if="entry.stagingBatchId"> ({{ entry.stagingBatchId }})</template>
                </span>
                <span
                  v-if="isEntryUnpackOccupied(entry)"
                  class="rounded px-1.5 py-0.5 text-[0.68rem] font-semibold"
                  :class="
                    entry.unpackStatus === 'publish_needs_review'
                      ? 'bg-amber-500/20 text-amber-800 dark:text-amber-200'
                      : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  "
                  :data-test="`entry-unpack-badge-${entry.entryId}`"
                >
                  解包：{{ unpackStatusText(entry.unpackStatus!) }}
                </span>
                <span
                  v-if="reconciliation.counts.reliableHighWaterMark != null && isHistoricalNetMissingEntry(entry, reconciliation.counts.reliableHighWaterMark)"
                  class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[0.68rem] text-amber-700 dark:text-amber-300"
                  :data-test="`entry-hwm-badge-historical-${entry.entryId}`"
                >
                  历史旧账 (&lt;= NO.{{ reconciliation.counts.reliableHighWaterMark }})
                </span>
                <span
                  v-else-if="reconciliation.counts.reliableHighWaterMark != null"
                  class="rounded bg-red-500/15 px-1.5 py-0.5 text-[0.68rem] font-semibold text-red-700 dark:text-red-300"
                  :data-test="`entry-hwm-badge-new-${entry.entryId}`"
                >
                  真新更
                </span>
                <span class="font-medium">{{ entry.cleanTitle }}</span>
                <span v-if="formatUpstreamMediaBadge(entry)" class="text-muted">[{{ formatUpstreamMediaBadge(entry) }}]</span>
                <span v-if="entry.orderCollision" class="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                  同号双作碰撞
                </span>
                <span
                  v-if="entry.peerMatches && entry.peerMatches.length > 0"
                  class="rounded px-1.5 py-0.5 text-[0.68rem] font-medium"
                  :class="
                    entry.hasInFlightPeerStaging
                      ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                      : 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                  "
                  :title="formatPeerMatchesTooltip(entry.peerMatches)"
                  :data-test="`entry-peer-match-badge-${entry.entryId}`"
                >
                  {{ formatPeerMatchesBadge(entry.peerMatches, Boolean(entry.hasInFlightPeerStaging)) }}
                </span>
              </div>
            </div>
          </div>

          <div class="flex shrink-0 items-center gap-1">
            <button
              type="button"
              class="btn-ghost px-2 py-0.5 text-[0.72rem] text-muted hover:text-foreground"
              :disabled="busy"
              :data-test="`ignore-entry-${entry.entryId}`"
              @click="$emit('ignore-single', entry.entryId)"
            >
              忽略
            </button>
            <div
              v-if="entry.sourceOrder !== null && entry.sourceOrder > 0"
              class="relative"
              :data-entry-menu-id="entry.entryId"
            >
              <button
                type="button"
                class="btn-ghost px-1.5 py-0.5 text-[0.72rem] text-muted hover:text-foreground"
                aria-label="更多忽略选项"
                aria-haspopup="menu"
                :aria-expanded="openEntryMenuId === entry.entryId"
                :disabled="busy"
                :data-test="`entry-more-btn-${entry.entryId}`"
                @click="toggleEntryMenu(entry.entryId)"
              >
                ▾
              </button>
              <div
                v-if="openEntryMenuId === entry.entryId"
                role="menu"
                :data-test="`entry-more-menu-${entry.entryId}`"
                class="absolute right-0 z-20 mt-1 w-36 rounded-lg border border-border bg-surface p-1 text-xs shadow-lg"
              >
                <button
                  type="button"
                  role="menuitem"
                  class="w-full rounded-md px-2 py-1.5 text-left text-muted hover:bg-surface-hover hover:text-foreground"
                  :disabled="busy"
                  :data-test="`ignore-before-entry-${entry.entryId}`"
                  @click="handleIgnoreBeforeEntry(entry.sourceOrder!)"
                >
                  忽略此条及更早
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Bucket 2: Likely Owned Unaccepted -->
      <div v-else-if="activeBucketTab === 'likelyOwned'" class="mt-4 space-y-3" data-test="bucket-likely-owned">
        <div
          v-if="reconciliation.counts.likelyOwnedConfirmable > 0"
          class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs"
        >
          <div>
            <div class="font-semibold text-amber-800 dark:text-amber-200">
              有 {{ reconciliation.counts.likelyOwnedConfirmable }} 条精确命中本地唯一在线作品（已选 {{ selectedConfirmableItems.length }} 条）
            </div>
            <div v-if="reconciliation.counts.totalLegacyCostuanCoMigrations > 0" class="mt-0.5 text-amber-700 dark:text-amber-300" data-test="co-migration-disclosure">
              透明保护：本次核销将同步协同迁移 {{ reconciliation.counts.totalLegacyCostuanCoMigrations }} 条既有来源（如 Costuan）已收记录，确保原有收录与下载缺口零回退。
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="busy" @click="toggleAllConfirmableSelection">
              {{ selectedConfirmableItems.length === reconciliation.counts.likelyOwnedConfirmable ? '取消全选' : '全选可核销' }}
            </button>
            <button
              type="button"
              class="btn-primary shrink-0 text-xs"
              :disabled="busy || selectedConfirmableItems.length === 0"
              data-test="confirm-all-legacy-btn"
              @click="$emit('confirm-legacy', selectedConfirmableItems)"
            >
              确认所选本地已有可满足（{{ selectedConfirmableItems.length }}）
            </button>
          </div>
        </div>

        <div
          v-if="allUniqueManualEntries.length > 0"
          class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-bg/60 px-3 py-2.5 text-xs"
          data-test="manual-batch-bar"
        >
          <div class="space-y-1">
            <div class="font-semibold">
              人工核对批量归属：当前共 {{ allUniqueManualEntries.length }} 条仅命中 1 个可直接归属本地作品（默认全不勾选，已手动勾选 {{ selectedManualItems.length }} 条）
            </div>
            <div v-if="selectedManualCoMigrationCount > 0" class="text-amber-700 dark:text-amber-300" data-test="manual-co-migration-disclosure">
              透明保护：已选人工核对归属将同步协同迁移 {{ selectedManualCoMigrationCount }} 条既有来源已收记录（零回退）。
            </div>
            <div
              v-if="manualDuplicateLocalWorkConflicts.length > 0"
              class="font-medium text-red-600 dark:text-red-400"
              role="alert"
              data-test="manual-duplicate-conflict-warning"
            >
              冲突提示：{{ manualDuplicateLocalWorkConflicts.length }} 个本地副本被多条上游条目重复勾选（{{ manualDuplicateLocalWorkConflicts.map((c) => `#${c.localWorkId}`).join('、') }}），请取消重复勾选后再提交。
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="btn-ghost px-2 py-1 text-xs"
              :disabled="busy || filteredUniqueManualEntries.length === 0"
              data-test="select-filtered-manual-btn"
              @click="selectFilteredUniqueManualEntries"
            >
              勾选当前筛选中的唯一候选 ({{ filteredUniqueManualEntries.length }})
            </button>
            <button
              type="button"
              class="btn-ghost px-2 py-1 text-xs"
              :disabled="busy || selectedManualItems.length === 0"
              data-test="clear-manual-selection-btn"
              @click="clearManualSelection"
            >
              取消勾选
            </button>
            <button
              type="button"
              class="btn-primary shrink-0 text-xs"
              :disabled="busy || selectedManualItems.length === 0"
              data-test="confirm-manual-batch-btn"
              @click="$emit('confirm-manual-batch', selectedManualItems)"
            >
              批量确认已选人工核对归属 ({{ selectedManualItems.length }})
            </button>
          </div>
        </div>

        <p v-if="filteredBucketEntries.length === 0" class="py-6 text-center text-xs text-muted">
          {{ reconciliation.buckets.likelyOwnedUnaccepted.length === 0 ? '当前没有待核对的疑似已有条目。' : '当前筛选条件下没有匹配的疑似已有条目。' }}
        </p>

        <div
          v-for="entry in pagedBucketEntries"
          :key="entry.entryId"
          class="rounded-lg border border-border bg-bg/40 px-3 py-2.5 text-xs"
          data-test="likely-owned-row"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <input
                v-if="entry.canOneClickConfirm"
                type="checkbox"
                :checked="Boolean(confirmSelectedIds[entry.entryId])"
                :data-test="`confirm-select-${entry.entryId}`"
                @change="confirmSelectedIds[entry.entryId] = ($event.target as HTMLInputElement).checked"
              />
              <input
                v-else-if="getUniqueManualLocalWorkId(entry) !== null"
                type="checkbox"
                :checked="Boolean(manualSelectedIds[entry.entryId])"
                :data-test="`manual-select-${entry.entryId}`"
                @change="manualSelectedIds[entry.entryId] = ($event.target as HTMLInputElement).checked"
              />
              <span v-if="entry.sourceOrderLabel" class="rounded bg-surface-hover px-1.5 py-0.5 font-mono font-semibold">
                {{ entry.sourceOrderLabel }}
              </span>
              <span class="font-medium">{{ entry.cleanTitle }}</span>
              <span v-if="formatUpstreamMediaBadge(entry)" class="text-muted" :data-test="`entry-media-${entry.entryId}`">
                [{{ formatUpstreamMediaBadge(entry) }}]
              </span>
            </div>
            <div class="flex items-center gap-2">
              <span
                v-if="entry.canOneClickConfirm"
                class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300"
              >
                可一键核销
              </span>
              <span
                v-else-if="entry.subKind === 'source_declaration_changed'"
                class="rounded bg-amber-500/20 px-1.5 py-0.5 font-semibold text-amber-800 dark:text-amber-200"
                :data-test="`declaration-changed-badge-${entry.entryId}`"
              >
                来源声明变化，待核对
              </span>
              <span
                v-else-if="entry.subKind === 'other_source_only_match'"
                class="rounded bg-blue-500/15 px-1.5 py-0.5 text-blue-700 dark:text-blue-300"
              >
                其他来源已登记未下载
              </span>
              <span v-else class="rounded bg-surface-hover px-1.5 py-0.5 text-muted">需人工核对</span>
            </div>
          </div>
          <div class="mt-1 text-[0.72rem] text-muted">{{ entry.reason }}</div>
          <div
            v-if="entry.declarationChange"
            class="mt-1.5 rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[0.7rem] text-amber-900 dark:text-amber-200"
            :data-test="`declaration-change-diff-${entry.entryId}`"
          >
            <div>
              原已签认（{{ entry.declarationChange.previousSourceWorkId }}）：{{ entry.declarationChange.previous.title }}
              <template v-if="formatUpstreamMediaBadge(entry.declarationChange.previous)">
                [{{ formatUpstreamMediaBadge(entry.declarationChange.previous) }}]
              </template>
            </div>
            <div>
              最新声明（{{ entry.entryKey }}）：{{ entry.declarationChange.current.title }}
              <template v-if="formatUpstreamMediaBadge(entry.declarationChange.current)">
                [{{ formatUpstreamMediaBadge(entry.declarationChange.current) }}]
              </template>
            </div>
          </div>
          <div v-if="entry.candidates.length" class="mt-2 flex flex-wrap gap-2 text-[0.7rem] text-muted">
            <div
              v-for="cand in entry.candidates"
              :key="cand.workId"
              class="inline-flex flex-wrap items-center gap-2 rounded border border-border px-2 py-1"
            >
              <span>
                本地作品 #{{ cand.workId }}：{{ cand.workTitle }}
                <template v-if="cand.folderName && cand.folderName !== cand.workTitle">（目录：{{ cand.folderName }}）</template>
                <template v-if="cand.legacyCostuanCoMigrationCount > 0"> · 协同迁移 {{ cand.legacyCostuanCoMigrationCount }} 条旧覆盖</template>
              </span>
              <span
                v-if="cand.localImageCount != null || cand.localVideoCount != null || (cand.localTotalBytes ?? 0) > 0"
                class="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-[0.68rem] text-foreground/80"
                :data-test="`candidate-local-media-${entry.entryId}-${cand.workId}`"
              >
                本地 {{ formatLocalMediaBadge(cand) }}
              </span>
              <span
                v-if="cand.mediaCountCorroborated"
                class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[0.68rem] font-semibold text-emerald-700 dark:text-emerald-300"
                :data-test="`candidate-media-corroborated-${entry.entryId}-${cand.workId}`"
              >
                媒体数吻合
              </span>
              <span
                v-if="cand.mediaBytesCorroborated"
                class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[0.68rem] font-semibold text-emerald-700 dark:text-emerald-300"
                :data-test="`candidate-bytes-corroborated-${entry.entryId}-${cand.workId}`"
              >
                体积吻合
              </span>
              <button
                v-if="!entry.canOneClickConfirm && cand.canAssignDirectly && cand.localWorkId !== null"
                type="button"
                class="rounded bg-emerald-600/15 px-2 py-0.5 font-semibold text-emerald-700 hover:bg-emerald-600/25 dark:text-emerald-300"
                :disabled="busy"
                :data-test="`assign-candidate-${entry.entryId}-${cand.localWorkId}`"
                @click="
                  $emit('assign-single', {
                    entryId: entry.entryId,
                    localWorkId: cand.localWorkId,
                    ...(entry.declarationFingerprint ? { expectedDeclarationFingerprint: entry.declarationFingerprint } : {})
                  })
                "
              >
                {{ entry.subKind === 'source_declaration_changed' ? '复核并确认归属此本地作品' : '确认归属此本地作品' }}
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Bucket 3: Confirmed Satisfied -->
      <div v-else-if="activeBucketTab === 'confirmed'" class="mt-4 space-y-2" data-test="bucket-confirmed">
        <p v-if="filteredBucketEntries.length === 0" class="py-6 text-center text-xs text-muted">
          暂无已收录的条目。
        </p>
        <div
          v-for="entry in pagedBucketEntries"
          :key="entry.entryId"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-bg/30 px-3 py-2 text-xs text-muted"
        >
          <div>
            <span v-if="entry.sourceOrderLabel" class="mr-2 font-mono">{{ entry.sourceOrderLabel }}</span>
            <span>{{ entry.cleanTitle }}</span>
          </div>
          <span>{{ entry.reason }}</span>
        </div>
      </div>

      <!-- Bucket 4: Ignored Entries -->
      <div v-else class="mt-4 space-y-2" data-test="bucket-ignored">
        <div
          v-if="(reconciliation.buckets.ignored?.length ?? 0) > 0"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg/60 px-3 py-2 text-xs"
        >
          <span class="text-muted">已忽略的条目不计入待补新图和顶部红点，随时可恢复追踪。</span>
          <button
            type="button"
            class="btn-ghost text-xs"
            :disabled="busy"
            data-test="unignore-all-btn"
            @click="$emit('unignore-all')"
          >
            全部恢复追踪（{{ reconciliation.buckets.ignored?.length ?? 0 }}）
          </button>
        </div>
        <p v-if="filteredBucketEntries.length === 0" class="py-6 text-center text-xs text-muted">
          当前没有已忽略的条目。
        </p>
        <div
          v-for="entry in pagedBucketEntries"
          :key="entry.entryId"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-bg/30 px-3 py-2 text-xs text-muted"
          data-test="ignored-entry-row"
        >
          <div>
            <span v-if="entry.sourceOrderLabel" class="mr-2 font-mono">{{ entry.sourceOrderLabel }}</span>
            <span class="font-medium text-foreground">{{ entry.cleanTitle }}</span>
            <span v-if="entry.ignoredReason" class="ml-2 text-[0.7rem]">· {{ entry.ignoredReason }}</span>
          </div>
          <button
            type="button"
            class="btn-ghost px-2 py-0.5 text-xs"
            :disabled="busy"
            :data-test="`unignore-entry-${entry.entryId}`"
            @click="$emit('unignore-single', entry.entryId)"
          >
            恢复追踪
          </button>
        </div>
      </div>

      <!-- Pagination Footer -->
      <div
        v-if="entryPageSize > 0 && filteredBucketEntries.length > entryPageSize"
        class="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted"
        data-test="entry-pagination"
      >
        <span>第 {{ entryPage }} / {{ entryTotalPages }} 页（共 {{ filteredBucketEntries.length }} 条）</span>
        <div class="flex items-center gap-2">
          <button type="button" class="btn-ghost px-2.5 py-1 text-xs" :disabled="entryPage <= 1" @click="entryPage = 1">首页</button>
          <button type="button" class="btn-ghost px-2.5 py-1 text-xs" :disabled="entryPage <= 1" data-test="entry-prev-page" @click="entryPage -= 1">上一页</button>
          <button type="button" class="btn-ghost px-2.5 py-1 text-xs" :disabled="entryPage >= entryTotalPages" data-test="entry-next-page" @click="entryPage += 1">下一页</button>
          <button type="button" class="btn-ghost px-2.5 py-1 text-xs" :disabled="entryPage >= entryTotalPages" @click="entryPage = entryTotalPages">末页</button>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import type {
  CreatorReconciliationResult,
  ReconciledUpstreamEntry,
  UpstreamPeerEntryMatch,
  UpstreamRadarOverviewItem,
  UpstreamStagingBatchView
} from '../../api/upstream-radar';
import {
  formatLocalMediaBadge,
  formatUpstreamMediaBadge,
  getUniqueManualLocalWorkId,
  isEntryUnnumbered,
  isEntryUnpackOccupied,
  isHistoricalNetMissingEntry,
  isUpstreamMissingPlaceholder,
  parseTimestampMs,
  stagingStatusText,
  unpackStatusText,
  type RadarCartItem
} from '../../utils/upstream-radar-formatters';

export type RadarConfirmExclusions = Pick<CreatorReconciliationResult, 'creatorId' | 'source' | 'subscriptionId'> & {
  entryIds: number[];
};

const props = withDefaults(
  defineProps<{
    reconciliation: CreatorReconciliationResult | null;
    initialConfirmExclusions?: RadarConfirmExclusions;
    creatorSubscriptions?: UpstreamRadarOverviewItem[];
    hasConfiguredDomain: boolean;
    sourceHasConfiguredDomain?: boolean;
    sourceSupportsAutomatedStaging?: boolean;
    loading?: boolean;
    error?: string;
    busy: boolean;
    sourceMismatch?: boolean;
    openStagingBatches: UpstreamStagingBatchView[];
    targetStagingBatchId: string;
    confirmingRemoveSubId: number | null;
    confirmingIgnoreAllMissing: boolean;
    cartEntryIds?: ReadonlySet<number>;
  }>(),
  {
    creatorSubscriptions: () => [],
    sourceSupportsAutomatedStaging: true,
    loading: false,
    error: '',
    sourceMismatch: false
  }
);

const effectiveSourceHasDomain = computed(() =>
  props.sourceHasConfiguredDomain !== undefined ? props.sourceHasConfiguredDomain : props.hasConfiguredDomain
);

const emit = defineEmits<{
  (e: 'remember-confirm-exclusions', value: RadarConfirmExclusions | undefined): void;
  (e: 'retry-detail'): void;
  (e: 'sync-creator', payload: { creatorId: number; source: string; subscriptionId: number }): void;
  (e: 'select-subscription', payload: { creatorId: number; source: string; subscriptionId: number }): void;
  (e: 'request-remove-subscription'): void;
  (e: 'confirm-remove-subscription'): void;
  (e: 'cancel-remove-subscription'): void;
  (e: 'update:targetStagingBatchId', batchId: string): void;
  (e: 'update:confirmingIgnoreAllMissing', value: boolean): void;
  (e: 'toggle-cart-entry', payload: { item: RadarCartItem; checked: boolean }): void;
  (e: 'set-cart-entries', payload: { items: RadarCartItem[]; checked: boolean }): void;
  (e: 'enqueue-selected', entryIds: number[]): void;
  (e: 'enqueue-creator'): void;
  (e: 'ignore-before-order', cutoffOrder: number): void;
  (e: 'ignore-all-missing'): void;
  (e: 'ignore-single', entryId: number): void;
  (e: 'unignore-single', entryId: number): void;
  (e: 'unignore-all'): void;
  (e: 'confirm-legacy', items: Array<{ entryId: number; localWorkId: number }>): void;
  (e: 'confirm-manual-batch', items: Array<{ entryId: number; localWorkId: number }>): void;
  (e: 'assign-single', payload: { entryId: number; localWorkId: number; expectedDeclarationFingerprint?: string }): void;
}>();

const activeBucketTab = ref<'netMissing' | 'likelyOwned' | 'confirmed' | 'ignored'>('netMissing');
const entrySearch = ref('');
const entrySort = ref<'order_desc' | 'order_asc' | 'first_seen_desc'>('order_desc');
const entryOnlyWithVideo = ref(false);
const entryOnlyMediaCorroborated = ref(false);
const likelyOwnedSubFilter = ref<'all' | 'confirmable' | 'ambiguous' | 'declaration_changed' | 'other_source'>('all');
const entryPageSize = ref(30);
const entryPage = ref(1);

const showCreatorActionsMenu = ref(false);
const showNetMissingMoreMenu = ref(false);
const openEntryMenuId = ref<number | null>(null);
const creatorActionsMenuRef = ref<HTMLElement | null>(null);
const netMissingMoreMenuRef = ref<HTMLElement | null>(null);

const confirmSelectedIds = reactive<Record<number, boolean>>({});
// The panel can mount before its first successful detail read.
let pendingExclusions = props.initialConfirmExclusions;
// Guardrail: ALWAYS empty / unchecked by default for manual review candidates
const manualSelectedIds = reactive<Record<number, boolean>>({});
const stagingSelectedIds = reactive<Record<number, boolean>>({});

const isOwnedCreator = computed(() => {
  const rec = props.reconciliation;
  if (!rec) return false;
  return (rec.trackingGroup ?? ((rec.localWorkCount ?? 1) > 0 ? 'owned' : 'roster_only')) === 'owned';
});

const hasHistoricalBacklogShortcut = computed(() => {
  const rec = props.reconciliation;
  if (!rec) return false;
  return (
    rec.counts.reliableHighWaterMark != null &&
    rec.counts.reliableHighWaterMark > 0 &&
    (rec.counts.netMissingHistoricalCount ?? 0) > 0
  );
});

function isEntryPlaceholder(entry: ReconciledUpstreamEntry): boolean {
  return isUpstreamMissingPlaceholder(entry);
}

const duplicateSubscriptionSources = computed<ReadonlySet<string>>(() => {
  const counts = new Map<string, number>();
  for (const sub of props.creatorSubscriptions) {
    counts.set(sub.source, (counts.get(sub.source) ?? 0) + 1);
  }
  const dup = new Set<string>();
  for (const [src, cnt] of counts.entries()) {
    if (cnt > 1) dup.add(src);
  }
  return dup;
});

function toCartItem(entry: ReconciledUpstreamEntry): RadarCartItem {
  const rec = props.reconciliation!;
  return {
    entryId: entry.entryId,
    creatorId: rec.creatorId,
    creatorName: rec.creatorName,
    source: rec.source,
    subscriptionId: rec.subscriptionId,
    sourceOrder: entry.sourceOrder,
    sourceOrderLabel: entry.sourceOrderLabel,
    cleanTitle: entry.cleanTitle
  };
}

function entryCheckboxDisabledTitle(entry: ReconciledUpstreamEntry): string | undefined {
  if (!props.sourceSupportsAutomatedStaging) {
    return '该来源暂未开放自动转存，请查看原帖下载后手工解包';
  }
  if (isEntryUnnumbered(entry)) {
    return '无编号条目暂不支持自动转存匹配，请下载后在「转存与解包」手动绑定解包';
  }
  if (isEntryUnpackOccupied(entry)) {
    return `该条目当前已在本地解包流程中（${unpackStatusText(entry.unpackStatus!)}）`;
  }
  return undefined;
}

function isEntryStagingChecked(entryId: number): boolean {
  if (props.cartEntryIds) return props.cartEntryIds.has(entryId);
  return Boolean(stagingSelectedIds[entryId]);
}

function formatPeerMatchesBadge(
  peerMatches: readonly UpstreamPeerEntryMatch[],
  hasInFlight: boolean
): string {
  if (hasInFlight) {
    const stagingSources = [...new Set(peerMatches.filter((m) => Boolean(m.stagingStatus)).map((m) => m.source))];
    const unpackOnlySources = [
      ...new Set(peerMatches.filter((m) => !m.stagingStatus && isEntryUnpackOccupied(m)).map((m) => m.source))
    ];
    if (stagingSources.length > 0 && unpackOnlySources.length === 0) {
      return `已在 ${stagingSources.join(' / ')} 排批`;
    }
    if (unpackOnlySources.length > 0 && stagingSources.length === 0) {
      return `已在 ${unpackOnlySources.join(' / ')} 本地解包中`;
    }
    const combined = [...new Set([...stagingSources, ...unpackOnlySources])];
    if (combined.length > 0) {
      return `已在 ${combined.join(' / ')} 处理中`;
    }
  }
  const peerSources = [...new Set(peerMatches.map((m) => m.source))];
  return `${peerSources.join(' / ')} 同有缺口`;
}

function formatPeerMatchesTooltip(peerMatches: readonly UpstreamPeerEntryMatch[]): string {
  return peerMatches
    .map((m) => {
      const stateParts: string[] = [];
      if (m.stagingStatus) {
        stateParts.push(`已在途：${stagingStatusText(m.stagingStatus)}${m.stagingBatchId ? ` · ${m.stagingBatchId}` : ''}`);
      }
      if (isEntryUnpackOccupied(m)) {
        stateParts.push(`本地：${unpackStatusText(m.unpackStatus!)}`);
      }
      return (
        `${m.source} ${m.sourceOrderLabel ?? ''} ${m.cleanTitle}` +
        (stateParts.length > 0 ? `（${stateParts.join(' / ')}）` : '（只读重叠线索，仅作防重提示）')
      );
    })
    .join('\n');
}

const eligibleNetMissingEntries = computed(() =>
  props.sourceSupportsAutomatedStaging
    ? (props.reconciliation?.buckets.netMissing ?? []).filter(
        (entry) => !entry.stagingStatus && !isEntryUnpackOccupied(entry) && !isEntryUnnumbered(entry)
      )
    : []
);
const autoSelectableNetMissingEntries = computed(() =>
  eligibleNetMissingEntries.value.filter(
    (entry) => !isEntryPlaceholder(entry) && !entry.orderCollision && !entry.hasInFlightPeerStaging
  )
);
const selectedStagingEntryIds = computed(() =>
  eligibleNetMissingEntries.value.filter((entry) => isEntryStagingChecked(entry.entryId)).map((e) => e.entryId)
);
const isAllAutoStagingSelected = computed(
  () =>
    autoSelectableNetMissingEntries.value.length > 0 &&
    autoSelectableNetMissingEntries.value.every((entry) => isEntryStagingChecked(entry.entryId))
);

const rawActiveBucketEntries = computed<ReconciledUpstreamEntry[]>(() => {
  if (!props.reconciliation) return [];
  if (activeBucketTab.value === 'netMissing') return props.reconciliation.buckets.netMissing;
  if (activeBucketTab.value === 'likelyOwned') return props.reconciliation.buckets.likelyOwnedUnaccepted;
  if (activeBucketTab.value === 'confirmed') return props.reconciliation.buckets.confirmedSatisfied;
  return props.reconciliation.buckets.ignored ?? [];
});

const filteredBucketEntries = computed<ReconciledUpstreamEntry[]>(() => {
  const query = entrySearch.value.trim().toLowerCase();
  const list = rawActiveBucketEntries.value.filter((entry) => {
    if (query) {
      const hay = `${entry.sourceOrderLabel ?? ''} ${entry.cleanTitle} ${entry.entryKey} ${entry.mediaSummary ?? ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    if (entryOnlyWithVideo.value && !(entry.declaredVideos && entry.declaredVideos > 0)) return false;
    if (activeBucketTab.value === 'likelyOwned') {
      if (likelyOwnedSubFilter.value === 'confirmable' && !entry.canOneClickConfirm) return false;
      if (
        likelyOwnedSubFilter.value === 'ambiguous' &&
        (entry.canOneClickConfirm ||
          entry.subKind === 'other_source_only_match' ||
          entry.subKind === 'source_declaration_changed')
      ) {
        return false;
      }
      if (likelyOwnedSubFilter.value === 'declaration_changed' && entry.subKind !== 'source_declaration_changed') return false;
      if (likelyOwnedSubFilter.value === 'other_source' && entry.subKind !== 'other_source_only_match') return false;
      if (entryOnlyMediaCorroborated.value && !entry.candidates.some((c) => Boolean(c.mediaCountCorroborated))) return false;
    }
    return true;
  });

  const sorted = [...list];
  sorted.sort((a, b) => {
    if (entrySort.value === 'order_asc') {
      const oa = a.sourceOrder ?? Number.MAX_SAFE_INTEGER;
      const ob = b.sourceOrder ?? Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return a.entryId - b.entryId;
    }
    if (entrySort.value === 'first_seen_desc') {
      const diff = parseTimestampMs(b.firstSeenAt) - parseTimestampMs(a.firstSeenAt);
      if (diff !== 0) return diff;
    }
    const oa = a.sourceOrder ?? -1;
    const ob = b.sourceOrder ?? -1;
    if (oa !== ob) return ob - oa;
    return b.entryId - a.entryId;
  });
  return sorted;
});

const entryTotalPages = computed(() => {
  if (entryPageSize.value <= 0) return 1;
  return Math.max(1, Math.ceil(filteredBucketEntries.value.length / entryPageSize.value));
});

const pagedBucketEntries = computed(() => {
  if (entryPageSize.value <= 0) return filteredBucketEntries.value;
  const clampedPage = Math.min(Math.max(1, entryPage.value), entryTotalPages.value);
  const start = (clampedPage - 1) * entryPageSize.value;
  return filteredBucketEntries.value.slice(start, start + entryPageSize.value);
});

const selectedConfirmableItems = computed(() => {
  if (!props.reconciliation) return [];
  return props.reconciliation.buckets.likelyOwnedUnaccepted
    .filter((item) => item.canOneClickConfirm && item.recommendedLocalWorkId !== null && confirmSelectedIds[item.entryId])
    .map((item) => ({ entryId: item.entryId, localWorkId: item.recommendedLocalWorkId! }));
});

const allUniqueManualEntries = computed(() => {
  if (!props.reconciliation) return [];
  return props.reconciliation.buckets.likelyOwnedUnaccepted.filter((item) => getUniqueManualLocalWorkId(item) !== null);
});

const filteredUniqueManualEntries = computed(() =>
  filteredBucketEntries.value.filter((item) => getUniqueManualLocalWorkId(item) !== null)
);

const selectedManualEntries = computed(() =>
  allUniqueManualEntries.value.filter((item) => Boolean(manualSelectedIds[item.entryId]))
);

const selectedManualItems = computed(() =>
  selectedManualEntries.value.map((item) => ({
    entryId: item.entryId,
    localWorkId: getUniqueManualLocalWorkId(item)!
  }))
);

const selectedManualCoMigrationCount = computed(() =>
  selectedManualEntries.value.reduce((acc, item) => acc + (item.candidates[0]?.legacyCostuanCoMigrationCount ?? 0), 0)
);

const manualDuplicateLocalWorkConflicts = computed(() => {
  const byLocalId = new Map<number, ReconciledUpstreamEntry[]>();
  for (const item of selectedManualEntries.value) {
    const localId = getUniqueManualLocalWorkId(item);
    if (localId === null) continue;
    let list = byLocalId.get(localId);
    if (!list) {
      list = [];
      byLocalId.set(localId, list);
    }
    list.push(item);
  }
  const conflicts: Array<{ localWorkId: number; entries: ReconciledUpstreamEntry[] }> = [];
  for (const [localWorkId, entries] of byLocalId.entries()) {
    if (entries.length >= 2) {
      conflicts.push({ localWorkId, entries });
    }
  }
  return conflicts;
});

watch(
  () => props.reconciliation,
  (rec, previous) => {
    showCreatorActionsMenu.value = false;
    showNetMissingMoreMenu.value = false;
    openEntryMenuId.value = null;
    // A background reread must not reselect a row the user excluded on another page.
    const prior = previous ?? pendingExclusions;
    if (!rec || !prior || rec.creatorId !== prior.creatorId ||
        rec.source !== prior.source || rec.subscriptionId !== prior.subscriptionId) {
      for (const k of Object.keys(confirmSelectedIds)) delete confirmSelectedIds[Number(k)];
    } else if (pendingExclusions) {
      for (const id of pendingExclusions.entryIds) confirmSelectedIds[id] = false;
    }
    for (const k of Object.keys(manualSelectedIds)) delete manualSelectedIds[Number(k)];
    for (const k of Object.keys(stagingSelectedIds)) delete stagingSelectedIds[Number(k)];
    if (!rec) return;
    pendingExclusions = undefined;
    for (const item of rec.buckets.likelyOwnedUnaccepted) {
      if (item.canOneClickConfirm && item.recommendedLocalWorkId !== null) {
        confirmSelectedIds[item.entryId] ??= true;
      }
    }
  },
  { immediate: true }
);

watch(
  [
    () => props.reconciliation?.creatorId,
    () => props.reconciliation?.source,
    () => props.reconciliation?.subscriptionId,
    activeBucketTab,
    entrySearch,
    entrySort,
    entryOnlyWithVideo,
    entryOnlyMediaCorroborated,
    likelyOwnedSubFilter,
    entryPageSize
  ],
  () => {
    entryPage.value = 1;
    closeAllMenus();
  }
);

watch(entryTotalPages, (total) => {
  if (entryPage.value > total) {
    entryPage.value = total;
  }
});

function closeAllMenus() {
  showCreatorActionsMenu.value = false;
  showNetMissingMoreMenu.value = false;
  openEntryMenuId.value = null;
}

function toggleCreatorActionsMenu() {
  const next = !showCreatorActionsMenu.value;
  closeAllMenus();
  showCreatorActionsMenu.value = next;
}

function toggleNetMissingMoreMenu() {
  const next = !showNetMissingMoreMenu.value;
  closeAllMenus();
  showNetMissingMoreMenu.value = next;
}

function handleDocumentClick(event: MouseEvent) {
  if (!showCreatorActionsMenu.value && !showNetMissingMoreMenu.value && openEntryMenuId.value === null) {
    return;
  }
  const target = event.target;
  if (!(target instanceof Node)) {
    closeAllMenus();
    return;
  }
  if (showCreatorActionsMenu.value && !creatorActionsMenuRef.value?.contains(target)) {
    showCreatorActionsMenu.value = false;
  }
  if (showNetMissingMoreMenu.value && !netMissingMoreMenuRef.value?.contains(target)) {
    showNetMissingMoreMenu.value = false;
  }
  if (openEntryMenuId.value !== null) {
    const targetEl = target instanceof Element ? target : target.parentElement;
    if (!targetEl?.closest(`[data-entry-menu-id="${openEntryMenuId.value}"]`)) {
      openEntryMenuId.value = null;
    }
  }
}

function handleDocumentKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && (showCreatorActionsMenu.value || showNetMissingMoreMenu.value || openEntryMenuId.value !== null)) {
    closeAllMenus();
  }
}

onMounted(() => {
  if (typeof document !== 'undefined') {
    document.addEventListener('click', handleDocumentClick);
    document.addEventListener('keydown', handleDocumentKeydown);
  }
});

onBeforeUnmount(() => {
  // A failed site read or view change removes the panel. Never carry over approvals.
  const rec = props.reconciliation;
  const entryIds = Object.keys(confirmSelectedIds).map(Number).filter(id => confirmSelectedIds[id] === false);
  emit('remember-confirm-exclusions', rec && entryIds.length
    ? { creatorId: rec.creatorId, source: rec.source, subscriptionId: rec.subscriptionId, entryIds }
    : pendingExclusions);
  if (typeof document !== 'undefined') {
    document.removeEventListener('click', handleDocumentClick);
    document.removeEventListener('keydown', handleDocumentKeydown);
  }
});

function handleRequestRemoveSubscription() {
  showCreatorActionsMenu.value = false;
  emit('request-remove-subscription');
}

function handleRequestIgnoreAll() {
  showNetMissingMoreMenu.value = false;
  emit('update:confirmingIgnoreAllMissing', true);
}

function toggleEntryMenu(entryId: number) {
  const next = openEntryMenuId.value === entryId ? null : entryId;
  closeAllMenus();
  openEntryMenuId.value = next;
}

function handleIgnoreBeforeEntry(cutoffOrder: number) {
  openEntryMenuId.value = null;
  emit('ignore-before-order', cutoffOrder);
}

function handleToggleSingleStaging(entry: ReconciledUpstreamEntry, checked: boolean) {
  if (!props.reconciliation) return;
  if (props.cartEntryIds) {
    emit('toggle-cart-entry', { item: toCartItem(entry), checked });
  } else {
    stagingSelectedIds[entry.entryId] = checked;
  }
}

function toggleAllStagingEntries() {
  if (!props.reconciliation) return;
  const eligible = autoSelectableNetMissingEntries.value;
  if (eligible.length === 0) return;
  const nextChecked = !isAllAutoStagingSelected.value;
  if (props.cartEntryIds) {
    emit('set-cart-entries', {
      items: eligible.map((entry) => toCartItem(entry)),
      checked: nextChecked
    });
  } else {
    for (const entry of eligible) {
      stagingSelectedIds[entry.entryId] = nextChecked;
    }
  }
}

function submitSelectedStaging() {
  const ids = [...selectedStagingEntryIds.value];
  if (ids.length === 0) return;
  emit('enqueue-selected', ids);
}

function submitWholeCreatorStaging() {
  if (autoSelectableNetMissingEntries.value.length === 0) return;
  emit('enqueue-creator');
}

function selectFilteredUniqueManualEntries() {
  for (const item of filteredUniqueManualEntries.value) {
    manualSelectedIds[item.entryId] = true;
  }
}

function clearManualSelection() {
  for (const k of Object.keys(manualSelectedIds)) delete manualSelectedIds[Number(k)];
}

function toggleAllConfirmableSelection() {
  if (!props.reconciliation) return;
  const confirmable = props.reconciliation.buckets.likelyOwnedUnaccepted.filter(
    (item) => item.canOneClickConfirm && item.recommendedLocalWorkId !== null
  );
  const selectAll = selectedConfirmableItems.value.length !== confirmable.length;
  for (const item of confirmable) {
    confirmSelectedIds[item.entryId] = selectAll;
  }
}
</script>
