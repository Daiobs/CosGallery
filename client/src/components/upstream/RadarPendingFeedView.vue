<template>
  <div class="space-y-3" data-test="radar-pending-feed-view">
    <div class="card space-y-2 p-3 sm:p-4" data-test="pending-feed-toolbar">
      <div class="flex flex-wrap items-center gap-2">
        <input
          v-model="searchQuery"
          type="search"
          aria-label="搜索博主、作品或编号"
          placeholder="搜索博主、作品或编号"
          class="min-w-0 flex-1 basis-40 rounded-lg border border-border bg-bg px-2.5 py-1.5 text-xs"
          data-test="feed-search-input"
        />
        <button
          type="button"
          class="btn-ghost shrink-0 px-2.5 py-1.5 text-xs"
          :aria-expanded="filtersOpen"
          data-test="feed-filter-toggle"
          @click="filtersOpen = !filtersOpen"
        >
          {{ filterCount ? `筛选 ${filterCount}` : '筛选' }}
          <span aria-hidden="true">{{ filtersOpen ? ' ▴' : ' ▾' }}</span>
        </button>
      </div>
      <div v-show="filtersOpen" class="flex flex-wrap items-center gap-x-3 gap-y-2 py-1 text-xs" data-test="feed-filters">
        <label class="inline-flex cursor-pointer items-center gap-1.5">
          <input v-model="onlyNew" type="checkbox" data-test="feed-filter-only-new" />
          仅真新更
        </label>
        <label class="inline-flex cursor-pointer items-center gap-1.5">
          <input v-model="onlyRecent7d" type="checkbox" data-test="feed-filter-recent-7d" />
          近 7 天更新
        </label>
        <label class="inline-flex cursor-pointer items-center gap-1.5">
          <input v-model="onlyWithVideo" type="checkbox" data-test="feed-filter-with-video" />
          含视频
        </label>
        <label class="inline-flex cursor-pointer items-center gap-1.5">
          <input v-model="hidePlaceholders" type="checkbox" data-test="feed-filter-hide-placeholders" />
          隐藏缺档占位
        </label>
        <label v-if="totalPeerInFlightCount > 0 || hidePeerInFlight" class="inline-flex cursor-pointer items-center gap-1.5">
          <input v-model="hidePeerInFlight" type="checkbox" data-test="feed-filter-hide-peer-inflight" />
          隐藏他站已在途（{{ totalPeerInFlightCount }}）
        </label>
      </div>
      <div v-if="feed && !stale" class="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
        <span>筛选结果 {{ visibleUniqueCreatorCount }} 位博主 · {{ visibleEntryTotal }} 条来源记录</span>
        <span v-if="selectionLimitWarning" class="order-last w-full text-amber-700 dark:text-amber-300 lg:order-none lg:ml-auto lg:w-auto" data-test="feed-selection-limit">
          全选后本批共 {{ selectionLimitWarning.projectedCreatorCount }} 位博主，上限 {{ selectionLimitWarning.limit }} 位。
          <button
            v-if="firstBatchItems.length"
            type="button"
            class="font-medium text-accent underline underline-offset-2"
            data-test="feed-select-first-batch"
            :disabled="busy"
            @click="$emit('set-cart-entries', { items: firstBatchItems, checked: true })"
          >勾选前 {{ selectionLimitWarning.limit }} 位的展开项</button>
          <template v-else>建议缩小范围或分批。</template>
        </span>
        <button
          v-if="visibleEntryTotal"
          type="button"
          class="btn-ghost px-2 py-1 text-xs font-medium"
          :disabled="busy || visibleAutoSelectableItems.length === 0"
          data-test="feed-select-all-visible-btn"
          @click="toggleSelectAllVisible"
        >
          {{ allVisibleAutoSelected ? '取消展开项' : '全选展开项' }}（{{ visibleAutoSelectableItems.length }}）
        </button>
      </div>
      <div v-if="visiblePlaceholderCount" class="text-xs text-muted">
        {{ visiblePlaceholderCount }} 条缺档占位，批量勾选自动跳过
      </div>
      <div v-if="!onlyNew && visibleDisplayedHistoricalCount > 0" class="text-xs text-amber-700 dark:text-amber-300" data-test="feed-includes-historical-hint">
        展开项含 {{ visibleDisplayedHistoricalCount }} 条历史旧账，可筛选「仅真新更」
      </div>
      <div v-if="!stale && feed?.totalEntries && inFlightBannerCount > 0" class="text-xs text-muted">另有 {{ inFlightBannerCount }} 条已在转存/解包流程中</div>
    </div>
    <div
      v-if="feed && feedError"
      class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
      role="alert"
      data-test="feed-refresh-error-banner"
    >
      <span>刷新待补新更总览失败：{{ feedError }}</span>
      <button
        type="button"
        class="btn-ghost px-2 py-0.5 text-xs font-semibold"
        :disabled="loading"
        data-test="feed-refresh-retry-btn"
        @click="$emit('refresh')"
      >
        重试加载
      </button>
    </div>

    <!-- Loading / Error / Stale / Empty States -->
    <div v-if="loading && (!feed || stale)" class="card p-8 text-center text-xs text-muted" data-test="feed-loading-state">
      正在读取本地待补列表…
    </div>

    <div
      v-else-if="!feed && feedError"
      class="card space-y-2.5 border-red-500/35 bg-red-500/5 p-6 text-center text-xs text-red-700 dark:text-red-300"
      role="alert"
      data-test="feed-error-state"
    >
      <p class="m-0 font-medium">加载待补新更总览失败：{{ feedError }}</p>
      <button
        type="button"
        class="btn-primary text-xs"
        :disabled="loading"
        data-test="feed-retry-btn"
        @click="$emit('refresh')"
      >
        重试加载
      </button>
    </div>

    <div
      v-else-if="stale"
      class="card space-y-2.5 border-amber-500/35 bg-amber-500/5 p-6 text-center text-xs text-amber-800 dark:text-amber-200"
      role="alert"
      data-test="feed-stale-source-state"
    >
      <p class="m-0 font-medium">站点数据尚未加载成功，已隐藏上一站点的过期列表以防误操作。</p>
      <button
        type="button"
        class="btn-primary text-xs"
        :disabled="loading"
        data-test="feed-stale-retry-btn"
        @click="$emit('refresh')"
      >
        重试加载当前站点
      </button>
    </div>

    <div
      v-else-if="!hasSubscriptions && !hasConfiguredDomain"
      class="card space-y-2.5 p-6 text-center text-xs text-muted"
      data-test="feed-empty-no-domain"
    >
      <p class="m-0">尚未配置上游镜像域名，请先配置后拉取追更更新。</p>
      <button type="button" class="btn-primary text-xs" @click="$emit('open-config')">配置上游网站</button>
    </div>

    <div
      v-else-if="!hasSubscriptions"
      class="card space-y-2.5 p-6 text-center text-xs text-muted"
      data-test="feed-empty-no-subs"
    >
      <p class="m-0">尚未绑定任何追更博主，请先扫描并绑定本地已收博主。</p>
      <button type="button" class="btn-primary text-xs" @click="$emit('open-cold-start')">绑定追更博主</button>
    </div>

    <div
      v-else-if="feed && feed.totalEntries === 0"
      class="card space-y-2.5 p-6 text-center text-xs text-muted"
      :data-test="inFlightBannerCount > 0 ? 'feed-all-inflight-empty' : 'feed-empty-caught-up'"
    >
      <template v-if="inFlightBannerCount > 0">
        <p class="m-0 font-medium text-foreground">
          当前范围有 {{ inFlightBannerCount }} 条已在转存/解包流程中，暂无其他待安排条目。
        </p>
        <RouterLink :to="{ name: 'upstream-staging' }" class="btn-primary inline-block text-xs no-underline">
          前往转存与解包 →
        </RouterLink>
      </template>
      <template v-else>
        <p class="m-0">当前范围暂无可安排的待补条目。</p>
      </template>
    </div>

    <div
      v-else-if="visibleGroups.length === 0"
      class="card space-y-2.5 p-6 text-center text-xs text-muted"
      data-test="feed-empty-filtered"
    >
      <p class="m-0">当前筛选条件下没有匹配的待补新图。</p>
      <button
        type="button"
        class="btn-ghost text-xs"
        data-test="feed-reset-filters-btn"
        @click="resetFilters"
      >
        清除筛选条件
      </button>
    </div>

    <!-- Creator Grouped Feed Cards (Ordered by lastModifiedGmt DESC) -->
    <div v-else class="space-y-3" data-test="feed-creator-list">
      <article
        v-for="group in visibleGroups"
        :key="group.subscriptionId"
        class="card space-y-2.5 p-3 sm:p-4"
        :data-test="
          duplicateFeedCreatorIds.has(group.creatorId)
            ? `feed-creator-card-${group.creatorId}-${group.subscriptionId}`
            : `feed-creator-card-${group.creatorId}`
        "
        :data-source="group.source"
        :data-subscription-id="group.subscriptionId"
      >
        <!-- Creator Card Header -->
        <div class="flex flex-wrap items-start justify-between gap-2 border-b border-border/70 pb-2.5">
          <div class="min-w-0 flex-1 basis-64 space-y-1 break-words">
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="m-0 text-sm font-semibold">{{ group.creatorName }}</h3>
              <span class="rounded border border-border px-1.5 py-0.5 font-mono text-[0.68rem] text-muted">{{ group.source }}</span>
              <span
                v-if="isSourceStagingUnsupported(group.source)"
                class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[0.68rem] font-medium text-amber-800 dark:text-amber-200"
                title="该来源暂未开放自动转存，请按博主查看原帖下载后前往「转存与解包」手动解包"
                :data-test="`feed-card-staging-unsupported-${group.subscriptionId}`"
              >
                仅追更 · 暂不支持自动转存
              </span>
              <span class="rounded bg-surface-hover px-1.5 py-0.5 text-[0.7rem] text-muted">
                本地 {{ group.localWorkCount }} 套
              </span>
              <span class="rounded bg-red-500/15 px-1.5 py-0.5 text-[0.7rem] font-semibold text-red-700 dark:text-red-300">
                待补 {{ group.entries.length }} 条
              </span>
              <span v-if="group.lastModifiedGmt" class="text-[0.72rem] text-muted">
                更新于 {{ formatDateShort(group.lastModifiedGmt) }}
              </span>
              <span
                v-if="group.isUnbaselined && group.totalNetMissing > 10"
                class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[0.7rem] font-semibold text-amber-800 dark:text-amber-200"
                :data-test="`feed-unbaselined-badge-${group.creatorId}`"
              >
                未设基线
              </span>
            </div>
            <p v-if="group.lastUpdateNote" class="m-0 text-[0.72rem] text-muted">
              {{ group.lastUpdateNote }}
            </p>
            <div
              v-if="group.isUnbaselined && group.totalNetMissing > 10"
              class="flex flex-wrap items-center gap-2 pt-0.5 text-[0.72rem] text-amber-800 dark:text-amber-200"
              :data-test="`feed-unbaselined-hint-${group.creatorId}`"
            >
              <span>该博主尚未匹配编号基线（共 {{ group.totalNetMissing }} 条未入库），建议先按博主核对并建立基线（全局清理工具位于顶部「更多维护 ▾」）。</span>
              <button
                type="button"
                class="font-semibold underline hover:opacity-80"
                :data-test="`feed-unbaselined-inspect-${group.creatorId}`"
                @click="$emit('inspect-creator', { creatorId: group.creatorId, source: group.source, subscriptionId: group.subscriptionId })"
              >
                按博主核对并建立基线 ▸
              </button>
            </div>
          </div>

          <div class="flex max-w-full flex-wrap items-center gap-1.5">
            <button
              type="button"
              class="btn-ghost px-2 py-1 text-xs"
              :disabled="busy || isSourceStagingUnsupported(group.source) || creatorAutoSelectableEntries(group).length === 0"
              :title="isSourceStagingUnsupported(group.source) ? '该来源暂未开放自动转存，请按博主查看原帖下载后手工解包' : undefined"
              :data-test="
                duplicateFeedCreatorIds.has(group.creatorId)
                  ? `feed-select-creator-${group.creatorId}-${group.subscriptionId}`
                  : `feed-select-creator-${group.creatorId}`
              "
              @click="toggleSelectCreator(group)"
            >
              {{ isCreatorAllAutoSelected(group) ? '取消本组勾选' : '全选本组' }}（{{ creatorAutoSelectableEntries(group).length }}）
              <span v-if="hasHiddenSelectableEntries(group)">含折叠</span>
            </button>
            <button
              type="button"
              class="btn-ghost px-2 py-1 text-xs text-muted hover:text-foreground"
              :data-test="
                duplicateFeedCreatorIds.has(group.creatorId)
                  ? `feed-inspect-creator-${group.creatorId}-${group.subscriptionId}`
                  : `feed-inspect-creator-${group.creatorId}`
              "
              @click="$emit('inspect-creator', { creatorId: group.creatorId, source: group.source, subscriptionId: group.subscriptionId })"
            >
              按博主查看 ▸
            </button>
          </div>
        </div>

        <!-- Entry Rows (Default capped at 5 newest entries per creator) -->
        <div class="space-y-1.5">
          <div
            v-for="entry in displayedEntries(group)"
            :key="entry.entryId"
            class="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-xs transition-opacity"
            :class="
              isEntryPlaceholder(entry)
                ? 'border-border/60 bg-bg/20 opacity-65'
                : 'border-border bg-bg/45'
            "
            :data-test="`feed-entry-row-${entry.entryId}`"
          >
            <label class="flex min-w-0 flex-1 cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                class="mt-0.5"
                :checked="cartEntryIds.has(entry.entryId)"
                :disabled="
                  busy ||
                  isSourceStagingUnsupported(group.source) ||
                  Boolean(entry.stagingStatus) ||
                  isEntryUnpackOccupied(entry) ||
                  isEntryUnnumbered(entry)
                "
                :title="entryCheckboxDisabledTitle(group.source, entry)"
                :data-test="`feed-entry-check-${entry.entryId}`"
                @change="handleToggleEntry(group, entry, ($event.target as HTMLInputElement).checked)"
              />
              <span class="min-w-0 flex-1">
                <span class="flex flex-wrap items-center gap-1.5">
                  <span
                    v-if="entry.sourceOrderLabel"
                    class="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-[0.7rem] font-semibold"
                  >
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
                    v-if="entry.orderCollision"
                    class="rounded bg-amber-500/20 px-1.5 py-0.5 text-[0.68rem] font-semibold text-amber-800 dark:text-amber-200"
                    title="同博主同来源存在多条相同编号条目，同一转存批次仅允许包含 1 条，批量全选会自动跳过，请单选分批加入"
                    :data-test="`entry-order-collision-badge-${entry.entryId}`"
                  >
                    同号冲突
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
                  >
                    在途：{{ stagingStatusText(entry.stagingStatus) }}
                  </span>
                  <span
                    v-if="isEntryUnpackOccupied(entry)"
                    class="rounded px-1.5 py-0.5 text-[0.68rem] font-semibold"
                    :class="
                      entry.unpackStatus === 'publish_needs_review'
                        ? 'bg-amber-500/20 text-amber-800 dark:text-amber-200'
                        : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    "
                    :data-test="`feed-entry-unpack-badge-${entry.entryId}`"
                  >
                    {{ unpackStatusText(entry.unpackStatus!) }}
                  </span>
                  <span
                    v-if="!isEntryPlaceholder(entry) && !entry.stagingStatus && !isEntryUnpackOccupied(entry) && group.reliableHighWaterMark != null && entry.isHistorical"
                    class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[0.68rem] text-amber-700 dark:text-amber-300"
                  >
                    历史旧账
                  </span>
                  <span
                    v-else-if="!isEntryPlaceholder(entry) && !entry.stagingStatus && !isEntryUnpackOccupied(entry) && group.reliableHighWaterMark != null"
                    class="rounded bg-red-500/15 px-1.5 py-0.5 text-[0.68rem] font-semibold text-red-700 dark:text-red-300"
                  >
                    真新更
                  </span>
                  <span class="font-medium text-foreground">{{ entry.cleanTitle }}</span>
                  <span v-if="formatUpstreamMediaBadge(entry)" class="text-muted">
                    [{{ formatUpstreamMediaBadge(entry) }}]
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
                    :data-test="`feed-entry-peer-badge-${entry.entryId}`"
                  >
                    {{ formatPeerMatchesBadge(entry.peerMatches, Boolean(entry.hasInFlightPeerStaging)) }}
                  </span>
                </span>
              </span>
            </label>

            <button
              type="button"
              class="btn-ghost shrink-0 px-2 py-0.5 text-[0.7rem] text-muted hover:text-foreground"
              :disabled="busy"
              :data-test="`feed-ignore-entry-${entry.entryId}`"
              @click="$emit('ignore-entry', { creatorId: group.creatorId, source: group.source, entryId: entry.entryId })"
            >
              忽略
            </button>
          </div>
        </div>

        <!-- Expand / Collapse Toggle when > 5 entries -->
        <div v-if="group.entries.length > DEFAULT_VISIBLE_LIMIT" class="pt-0.5">
          <button
            type="button"
            class="btn-ghost w-full py-1 text-xs text-muted hover:text-foreground"
            :data-test="`feed-expand-creator-${group.creatorId}`"
            @click="toggleExpandCreator(group.subscriptionId)"
          >
            {{
              expandedSubscriptions[group.subscriptionId]
                ? `收起至最新 ${DEFAULT_VISIBLE_LIMIT} 条`
                : `展开全部（共 ${group.entries.length} 条）`
            }}
          </button>
        </div>
      </article>
    </div>

    <!-- Sticky Bottom Cross-Creator Follow Cart Bar -->
    <RadarStagingCartBar
      v-if="showCartBar"
      :cart-items="cartItems"
      :open-staging-batches="openStagingBatches"
      :target-staging-batch-id="targetStagingBatchId"
      :busy="busy"
      :any-modal-open="anyModalOpen"
      :ambiguous-skip-targets="ambiguousSkipTargets"
      :unsupported-staging-sources="unsupportedStagingSources"
      @update:target-staging-batch-id="$emit('update:targetStagingBatchId', $event)"
      @clear="$emit('clear-cart')"
      @submit="$emit('submit-cart')"
      @switch-to-new-batch="$emit('switch-to-new-batch')"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, toRefs } from 'vue';
import { RouterLink } from 'vue-router';
import type {
  SkippedAmbiguousStagingTarget,
  UpstreamPeerEntryMatch,
  UpstreamPendingFeedCreatorGroup,
  UpstreamPendingFeedEntry,
  UpstreamPendingFeedResult,
  UpstreamStagingBatchView
} from '../../api/upstream-radar';
import {
  computeProjectedBatchCreatorCount,
  MAX_CART_ENTRIES,
  formatDateShort,
  formatUpstreamMediaBadge,
  isEntryUnnumbered,
  isEntryUnpackOccupied,
  isUpstreamMissingPlaceholder,
  parseTimestampMs,
  stagingStatusText,
  unpackStatusText,
  type RadarCartItem
} from '../../utils/upstream-radar-formatters';
import RadarStagingCartBar from './RadarStagingCartBar.vue';

const DEFAULT_VISIBLE_LIMIT = 5;

export interface RadarFeedControls {
  searchQuery: string;
  onlyNew: boolean;
  onlyRecent7d: boolean;
  onlyWithVideo: boolean;
  hidePlaceholders: boolean;
  hidePeerInFlight: boolean;
  filtersOpen: boolean;
  expandedSubscriptions: Record<number, boolean>;
}

const props = withDefaults(
  defineProps<{
    initialControls?: RadarFeedControls;
    feed: UpstreamPendingFeedResult | null;
    feedError?: string;
    stale?: boolean;
    loading: boolean;
    busy: boolean;
    hasConfiguredDomain: boolean;
    hasSubscriptions: boolean;
    cartEntryIds: ReadonlySet<number>;
    cartItems: readonly RadarCartItem[];
    openStagingBatches: readonly UpstreamStagingBatchView[];
    targetStagingBatchId: string;
    anyModalOpen: boolean;
    showCartBar?: boolean;
    ambiguousSkipTargets?: readonly SkippedAmbiguousStagingTarget[];
    unsupportedStagingSources?: ReadonlySet<string>;
  }>(),
  {
    feedError: '',
    stale: false,
    showCartBar: true,
    ambiguousSkipTargets: () => [],
    unsupportedStagingSources: () => new Set<string>()
  }
);

const emit = defineEmits<{
  (e: 'remember-controls', controls: RadarFeedControls): void;
  (e: 'refresh'): void;
  (e: 'open-config'): void;
  (e: 'open-cold-start'): void;
  (e: 'inspect-creator', payload: { creatorId: number; source: string; subscriptionId: number }): void;
  (e: 'ignore-entry', payload: { creatorId: number; source: string; entryId: number }): void;
  (e: 'toggle-cart-entry', payload: { item: RadarCartItem; checked: boolean }): void;
  (e: 'set-cart-entries', payload: { items: RadarCartItem[]; checked: boolean }): void;
  (e: 'update:targetStagingBatchId', batchId: string): void;
  (e: 'clear-cart'): void;
  (e: 'submit-cart'): void;
  (e: 'switch-to-new-batch'): void;
}>();

// Keep only the user's controls between views, not the rendered feed or stale API rows.
const controls = reactive<RadarFeedControls>({
  searchQuery: '', onlyNew: false, onlyRecent7d: false, onlyWithVideo: false,
  hidePlaceholders: false, hidePeerInFlight: false, filtersOpen: false,
  ...props.initialControls,
  expandedSubscriptions: { ...props.initialControls?.expandedSubscriptions }
});
const { searchQuery, onlyNew, onlyRecent7d, onlyWithVideo, hidePlaceholders, hidePeerInFlight, filtersOpen } = toRefs(controls);
const expandedSubscriptions = controls.expandedSubscriptions;
const filterCount = computed(() =>
  [onlyNew.value, onlyRecent7d.value, onlyWithVideo.value, hidePlaceholders.value, hidePeerInFlight.value].filter(Boolean).length
);
onBeforeUnmount(() => emit('remember-controls', controls));

function isSourceStagingUnsupported(source: string): boolean {
  return props.unsupportedStagingSources.has(source);
}

function entryCheckboxDisabledTitle(source: string, entry: UpstreamPendingFeedEntry): string | undefined {
  if (isSourceStagingUnsupported(source)) {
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

function isEntryPlaceholder(entry: UpstreamPendingFeedEntry): boolean {
  return isUpstreamMissingPlaceholder(entry);
}

function entryHasVideo(entry: UpstreamPendingFeedEntry): boolean {
  if (typeof entry.declaredVideos === 'number' && entry.declaredVideos > 0) return true;
  return Boolean(entry.mediaSummary && /\d+\s*V\b/i.test(entry.mediaSummary));
}

function toCartItem(group: UpstreamPendingFeedCreatorGroup, entry: UpstreamPendingFeedEntry): RadarCartItem {
  return {
    entryId: entry.entryId,
    creatorId: group.creatorId,
    creatorName: group.creatorName,
    source: group.source,
    subscriptionId: group.subscriptionId,
    sourceOrder: entry.sourceOrder,
    sourceOrderLabel: entry.sourceOrderLabel,
    cleanTitle: entry.cleanTitle
  };
}

const visiblePlaceholderCount = computed(() => {
  let count = 0;
  for (const group of visibleGroups.value) {
    for (const entry of group.entries) {
      if (isEntryPlaceholder(entry)) count += 1;
    }
  }
  return count;
});

const totalPeerInFlightCount = computed(() => {
  if (!props.feed || props.stale) return 0;
  let count = 0;
  for (const group of props.feed.creators) {
    for (const entry of group.entries) {
      if (entry.hasInFlightPeerStaging) count += 1;
    }
  }
  return count;
});

const inFlightBannerCount = computed(() => props.feed?.inFlightExcludedCount ?? 0);

const visibleGroups = computed<UpstreamPendingFeedCreatorGroup[]>(() => {
  if (!props.feed || props.stale) return [];
  const query = searchQuery.value.trim().toLowerCase();
  const sevenDaysAgoMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const result: UpstreamPendingFeedCreatorGroup[] = [];

  for (const group of props.feed.creators) {
    if (onlyRecent7d.value) {
      const ts = group.lastModifiedGmt
        ? parseTimestampMs(group.lastModifiedGmt)
        : Math.max(0, ...group.entries.map((e) => parseTimestampMs(e.firstSeenAt)));
      if (ts < sevenDaysAgoMs) continue;
    }

    const creatorMatchesQuery = query.length > 0 && group.creatorName.toLowerCase().includes(query);
    const filteredEntries = group.entries.filter((entry) => {
      if (onlyNew.value && entry.isHistorical) return false;
      if (onlyWithVideo.value && !entryHasVideo(entry)) return false;
      if (hidePlaceholders.value && isEntryPlaceholder(entry)) return false;
      if (hidePeerInFlight.value && entry.hasInFlightPeerStaging) return false;
      if (query && !creatorMatchesQuery) {
        const hay = `${entry.sourceOrderLabel ?? ''} ${entry.sourceOrder ?? ''} ${entry.cleanTitle} ${entry.mediaSummary ?? ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    if (filteredEntries.length === 0) continue;

    result.push({
      ...group,
      entries: filteredEntries
    });
  }

  return result;
});

const visibleUniqueCreatorCount = computed(() => new Set(visibleGroups.value.map((g) => g.creatorId)).size);
const duplicateFeedCreatorIds = computed<ReadonlySet<number>>(() => {
  const counts = new Map<number, number>();
  for (const g of visibleGroups.value) {
    counts.set(g.creatorId, (counts.get(g.creatorId) ?? 0) + 1);
  }
  const dup = new Set<number>();
  for (const [creatorId, cnt] of counts.entries()) {
    if (cnt > 1) dup.add(creatorId);
  }
  return dup;
});
const visibleEntryTotal = computed(() => visibleGroups.value.reduce((acc, g) => acc + g.entries.length, 0));

function displayedEntries(group: UpstreamPendingFeedCreatorGroup): UpstreamPendingFeedEntry[] {
  if (expandedSubscriptions[group.subscriptionId] || group.entries.length <= DEFAULT_VISIBLE_LIMIT) {
    return group.entries;
  }
  return group.entries.slice(0, DEFAULT_VISIBLE_LIMIT);
}

function isAutoSelectable(entry: UpstreamPendingFeedEntry): boolean {
  return (
    !entry.stagingStatus &&
    !isEntryUnpackOccupied(entry) &&
    !isEntryUnnumbered(entry) &&
    !isEntryPlaceholder(entry) &&
    !entry.orderCollision &&
    !entry.hasInFlightPeerStaging
  );
}

function hasHiddenSelectableEntries(group: UpstreamPendingFeedCreatorGroup): boolean {
  if (expandedSubscriptions[group.subscriptionId] || group.entries.length <= DEFAULT_VISIBLE_LIMIT) return false;
  if (isSourceStagingUnsupported(group.source)) return false;
  return group.entries.some((entry, index) => index >= DEFAULT_VISIBLE_LIMIT && isAutoSelectable(entry));
}

function displayedAutoSelectableEntries(group: UpstreamPendingFeedCreatorGroup): UpstreamPendingFeedEntry[] {
  if (isSourceStagingUnsupported(group.source)) return [];
  return displayedEntries(group).filter(isAutoSelectable);
}

function creatorAutoSelectableEntries(group: UpstreamPendingFeedCreatorGroup): UpstreamPendingFeedEntry[] {
  if (isSourceStagingUnsupported(group.source)) return [];
  return group.entries.filter(isAutoSelectable);
}

const visibleAutoSelectableItems = computed<RadarCartItem[]>(() => {
  const items: RadarCartItem[] = [];
  for (const group of visibleGroups.value) {
    for (const entry of displayedAutoSelectableEntries(group)) {
      items.push(toCartItem(group, entry));
    }
  }
  return items;
});

const visibleDisplayedHistoricalCount = computed(() => {
  let count = 0;
  for (const group of visibleGroups.value) {
    for (const entry of displayedAutoSelectableEntries(group)) {
      if (entry.isHistorical) count += 1;
    }
  }
  return count;
});

const allVisibleAutoSelected = computed(() => {
  const items = visibleAutoSelectableItems.value;
  return items.length > 0 && items.every((item) => props.cartEntryIds.has(item.entryId));
});

const selectionLimitWarning = computed(() => {
  if (props.stale || !visibleAutoSelectableItems.value.length || allVisibleAutoSelected.value) return null;
  const batch = props.openStagingBatches.find(item => item.id === props.targetStagingBatchId);
  const projected = computeProjectedBatchCreatorCount(batch, [...props.cartItems, ...visibleAutoSelectableItems.value]);
  return projected.exceedsLimit ? projected : null;
});

// Only offer a shortcut for an empty new batch. Keep later groups for the
// same creators in their original order, including matches on other sites.
const firstBatchItems = computed(() => {
  const limit = selectionLimitWarning.value?.limit;
  if (!limit || props.targetStagingBatchId || props.cartItems.length) return [];
  const creators = new Set<number>();
  const items = visibleAutoSelectableItems.value.filter(({ creatorId }) => {
    if (creators.size < limit) creators.add(creatorId);
    return creators.has(creatorId);
  });
  return items.length <= MAX_CART_ENTRIES ? items : [];
});

function isCreatorAllAutoSelected(group: UpstreamPendingFeedCreatorGroup): boolean {
  const eligible = creatorAutoSelectableEntries(group);
  return eligible.length > 0 && eligible.every((entry) => props.cartEntryIds.has(entry.entryId));
}

function handleToggleEntry(group: UpstreamPendingFeedCreatorGroup, entry: UpstreamPendingFeedEntry, checked: boolean) {
  emit('toggle-cart-entry', { item: toCartItem(group, entry), checked });
}

function toggleSelectCreator(group: UpstreamPendingFeedCreatorGroup) {
  const eligible = creatorAutoSelectableEntries(group);
  if (eligible.length === 0) return;
  const shouldSelect = !isCreatorAllAutoSelected(group);
  emit('set-cart-entries', {
    items: eligible.map((entry) => toCartItem(group, entry)),
    checked: shouldSelect
  });
}

function toggleSelectAllVisible() {
  const items = visibleAutoSelectableItems.value;
  if (items.length === 0) return;
  emit('set-cart-entries', {
    items,
    checked: !allVisibleAutoSelected.value
  });
}

function toggleExpandCreator(subscriptionId: number) {
  expandedSubscriptions[subscriptionId] = !expandedSubscriptions[subscriptionId];
}

function resetFilters() {
  searchQuery.value = '';
  onlyNew.value = false;
  onlyRecent7d.value = false;
  onlyWithVideo.value = false;
  hidePlaceholders.value = false;
  hidePeerInFlight.value = false;
}
</script>
