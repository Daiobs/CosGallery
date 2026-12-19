<template>
  <aside class="card flex flex-col p-3 sm:p-4">
    <div class="mb-2.5 flex items-center justify-between gap-2">
      <h3 class="m-0 text-sm font-semibold">追更博主（{{ groupedCreators.length }} / {{ totalUniqueCreators }}）</h3>
      <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="loading" @click="$emit('refresh')">刷新</button>
    </div>

    <!-- Owned vs Roster-Only Segmented Switch -->
    <div class="mb-2.5 grid grid-cols-3 gap-1 rounded-lg border border-border bg-bg/60 p-1 text-[0.72rem]">
      <button
        type="button"
        class="rounded-md px-2 py-1 font-semibold transition-colors"
        :class="activeCreatorGroup === 'owned' ? 'bg-accent text-white' : 'text-muted hover:bg-surface-hover'"
        data-test="group-tab-owned"
        @click="$emit('update:activeCreatorGroup', 'owned')"
      >
        已收追更 ({{ ownedCount }})
      </button>
      <button
        type="button"
        class="rounded-md px-2 py-1 font-semibold transition-colors"
        :class="activeCreatorGroup === 'roster_only' ? 'bg-accent text-white' : 'text-muted hover:bg-surface-hover'"
        data-test="group-tab-roster"
        @click="$emit('update:activeCreatorGroup', 'roster_only')"
      >
        0套名单 ({{ rosterOnlyCount }})
      </button>
      <button
        type="button"
        class="rounded-md px-2 py-1 font-semibold transition-colors"
        :class="activeCreatorGroup === 'all' ? 'bg-accent text-white' : 'text-muted hover:bg-surface-hover'"
        data-test="group-tab-all"
        @click="$emit('update:activeCreatorGroup', 'all')"
      >
        全部 ({{ totalUniqueCreators }})
      </button>
    </div>

    <!-- Batch Cleanup Banner inside Roster-Only Group -->
    <div
      v-if="activeCreatorGroup === 'roster_only' && rosterOnlyCount > 0"
      class="mb-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[0.72rem]"
      data-test="roster-cleanup-banner"
    >
      <div class="text-amber-800 dark:text-amber-200">
        这 {{ rosterOnlyCount }} 位博主本地为 0 套，仅作观察名单（不计入顶部追更红点）。
      </div>
      <div class="mt-2 flex flex-wrap items-center gap-2">
        <template v-if="confirmingBatchRemoveRoster">
          <div
            class="w-full text-[0.7rem] font-medium text-red-700 dark:text-red-300"
            data-test="batch-remove-roster-scope"
          >
            {{ batchRemoveRosterScopeText }}
          </div>
          <button
            type="button"
            class="rounded bg-red-600 px-2 py-1 font-semibold text-white hover:bg-red-700"
            :disabled="busy"
            data-test="confirm-batch-remove-roster-btn"
            @click="$emit('batch-remove-roster')"
          >
            确认移出全部 {{
              rosterOnlySubscriptionCount && rosterOnlySubscriptionCount !== rosterOnlyCount
                ? `${rosterOnlyCount} 位博主（共 ${rosterOnlySubscriptionCount} 个 0 套订阅）`
                : `${rosterOnlyCount} 个 0 套订阅`
            }}
          </button>
          <button
            type="button"
            class="btn-ghost px-2 py-1 text-xs"
            :disabled="busy"
            @click="$emit('update:confirmingBatchRemoveRoster', false)"
          >
            取消
          </button>
        </template>
        <button
          v-else
          type="button"
          class="btn-ghost px-2 py-1 text-xs text-red-600 dark:text-red-400"
          :disabled="busy"
          data-test="batch-remove-roster-btn"
          @click="$emit('update:confirmingBatchRemoveRoster', true)"
        >
          批量移出全部 0 套名单订阅
        </button>
      </div>
    </div>

    <!-- Search, Sort & Quick Filter Controls -->
    <div class="mb-3 space-y-2">
      <div class="flex gap-1.5">
        <input
          :value="creatorSearch"
          type="search"
          placeholder="搜博主名..."
          class="min-w-0 flex-1 rounded-lg border border-border bg-bg px-2.5 py-1 text-xs"
          data-test="creator-search-input"
          @input="$emit('update:creatorSearch', ($event.target as HTMLInputElement).value)"
        />
        <select
          :value="creatorSort"
          class="rounded-lg border border-border bg-bg px-2 py-1 text-xs"
          aria-label="博主排序方式"
          data-test="creator-sort-select"
          @change="$emit('update:creatorSort', ($event.target as HTMLSelectElement).value as CreatorSortMode)"
        >
          <option value="recent_modified">最近上游更新</option>
          <option value="net_missing_desc">待补最多</option>
          <option value="confirmable_desc">待核销最多</option>
          <option value="liked_first">喜欢优先</option>
          <option value="name_asc">名称排序</option>
        </select>
      </div>
      <div class="flex flex-wrap gap-1.5 text-[0.7rem]">
        <button
          type="button"
          class="rounded-full border px-2 py-0.5"
          :class="creatorOnlyWithMissing ? 'border-red-500/50 bg-red-500/10 font-semibold text-red-700 dark:text-red-300' : 'border-border text-muted'"
          data-test="creator-filter-missing"
          @click="$emit('update:creatorOnlyWithMissing', !creatorOnlyWithMissing)"
        >
          有待补新图
        </button>
        <button
          type="button"
          class="rounded-full border px-2 py-0.5"
          :class="creatorOnlyRecent7d ? 'border-accent bg-accent/10 font-semibold text-accent' : 'border-border text-muted'"
          data-test="creator-filter-7d"
          @click="$emit('update:creatorOnlyRecent7d', !creatorOnlyRecent7d)"
        >
          近7天更新
        </button>
        <button
          type="button"
          class="rounded-full border px-2 py-0.5"
          :class="creatorOnlyLiked ? 'border-accent bg-accent/10 font-semibold text-accent' : 'border-border text-muted'"
          data-test="creator-filter-liked"
          @click="$emit('update:creatorOnlyLiked', !creatorOnlyLiked)"
        >
          喜欢
        </button>
        <button
          type="button"
          class="rounded-full border px-2 py-0.5"
          :class="creatorOnlyConfirmable ? 'border-amber-500/50 bg-amber-500/10 font-semibold text-amber-700 dark:text-amber-300' : 'border-border text-muted'"
          data-test="creator-filter-confirmable"
          @click="$emit('update:creatorOnlyConfirmable', !creatorOnlyConfirmable)"
        >
          有待核销
        </button>
      </div>
    </div>

    <div
      v-if="overview.length === 0 && !hasConfiguredDomain"
      class="space-y-2 rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted"
      data-test="empty-no-domain-card"
    >
      <p class="m-0">尚未配置上游网站域名。</p>
      <button type="button" class="btn-primary text-xs" :disabled="busy" @click="$emit('open-config')">
        配置上游网站
      </button>
    </div>
    <div
      v-else-if="overview.length === 0"
      class="space-y-2 rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted"
      data-test="empty-no-subscriptions-card"
    >
      <p class="m-0">尚未绑定任何追更博主。</p>
      <button type="button" class="btn-primary text-xs" :disabled="busy" @click="$emit('open-cold-start')">
        扫描并绑定追更博主
      </button>
    </div>
    <div v-else-if="groupedCreators.length === 0" class="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted">
      当前分组或筛选条件下暂无匹配博主。
    </div>

    <ul
      v-else
      class="m-0 max-h-[68vh] list-none space-y-2 overflow-y-auto p-0 pr-1"
      data-test="subscribed-creator-list"
    >
      <li v-for="group in groupedCreators" :key="group.creatorId">
        <button
          type="button"
          class="w-full rounded-lg border px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60"
          :class="selectedCreatorId === group.creatorId ? 'border-accent bg-accent/10' : 'border-border bg-bg/40 hover:bg-surface-hover'"
          :disabled="sourceMismatch"
          :data-test="`creator-row-${group.creatorId}`"
          @click="$emit('select-creator', group.creatorId)"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="truncate text-sm font-medium">{{ group.creatorName }}</span>
            <span
              v-if="group.totalNetMissing > 0"
              class="shrink-0 rounded-full px-2 py-0.5 text-[0.7rem] font-semibold"
              :class="group.isOwned ? 'bg-red-500 text-white' : 'bg-surface-hover text-muted'"
            >
              缺 {{ group.totalNetMissing }}
            </span>
            <span v-else class="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[0.7rem] text-emerald-700 dark:text-emerald-300">
              已齐
            </span>
          </div>
          <div
            v-if="group.subscriptions.length > 1 || showSourceBadges"
            class="mt-1 flex flex-wrap items-center gap-1"
            :data-test="`creator-row-sources-${group.creatorId}`"
          >
            <span
              v-for="sub in group.subscriptions"
              :key="sub.subscriptionId"
              class="rounded border px-1.5 py-0.5 font-mono text-[0.64rem]"
              :class="
                sub.counts.netMissing > 0
                  ? 'border-red-500/35 bg-red-500/10 text-red-700 dark:text-red-300'
                  : 'border-border/80 bg-surface-hover/70 text-muted'
              "
              :title="sub.collectionTitle"
              :data-test="
                group.duplicateSources.has(sub.source)
                  ? `creator-row-source-${group.creatorId}-${sub.source}-${sub.subscriptionId}`
                  : `creator-row-source-${group.creatorId}-${sub.source}`
              "
            >
              {{ group.duplicateSources.has(sub.source) ? `${sub.source}(${sub.sourceCollectionId})` : sub.source }}
              {{ sub.counts.netMissing > 0 ? `缺${sub.counts.netMissing}` : '已齐' }}
            </span>
          </div>
          <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.7rem] text-muted">
            <span>{{ group.isOwned ? `本地 ${group.localWorkCount ?? '?'} 套` : '0套名单' }}</span>
            <span>· 清单 {{ group.totalActiveEntries }}</span>
            <span v-if="group.totalConfirmable > 0" class="text-amber-600 dark:text-amber-400">
              待核销 {{ group.totalConfirmable }}
            </span>
            <span v-if="group.totalAmbiguous > 0" class="text-amber-600/80 dark:text-amber-300/80">
              待核对 {{ group.totalAmbiguous }}
            </span>
            <span v-if="group.totalIgnored > 0">
              忽略 {{ group.totalIgnored }}
            </span>
            <span v-if="group.hasCircuitOpen" class="font-semibold text-amber-700 dark:text-amber-300">
              熔断保护
            </span>
          </div>
          <div v-if="group.latestUpdateNote || group.latestModifiedGmt" class="mt-1 truncate text-[0.68rem] text-muted">
            {{ group.latestUpdateNote || `上游更新：${formatDateShort(group.latestModifiedGmt)}` }}
          </div>
        </button>
      </li>
    </ul>
  </aside>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { UpstreamRadarOverviewItem } from '../../api/upstream-radar';
import { formatDateShort, isOwnedItem, parseTimestampMs } from '../../utils/upstream-radar-formatters';

export type CreatorGroupMode = 'owned' | 'roster_only' | 'all';
export type CreatorSortMode = 'recent_modified' | 'net_missing_desc' | 'confirmable_desc' | 'liked_first' | 'name_asc';

interface SidebarCreatorGroup {
  creatorId: number;
  creatorName: string;
  isOwned: boolean;
  localWorkCount: number | undefined;
  subscriptions: UpstreamRadarOverviewItem[];
  duplicateSources: Set<string>;
  totalNetMissing: number;
  totalActiveEntries: number;
  totalConfirmable: number;
  totalAmbiguous: number;
  totalIgnored: number;
  hasCircuitOpen: boolean;
  latestModifiedGmt: string | null;
  latestUpdateNote: string | null;
}

const props = withDefaults(
  defineProps<{
    overview: UpstreamRadarOverviewItem[];
    filteredOverview: UpstreamRadarOverviewItem[];
    ownedCount: number;
    rosterOnlyCount: number;
    rosterOnlySubscriptionCount?: number;
    selectedCreatorId: number | null;
    hasConfiguredDomain: boolean;
    loading: boolean;
    busy: boolean;
    sourceMismatch?: boolean;
    activeCreatorGroup: CreatorGroupMode;
    creatorSearch: string;
    creatorSort: CreatorSortMode;
    creatorOnlyWithMissing: boolean;
    creatorOnlyRecent7d: boolean;
    creatorOnlyLiked: boolean;
    creatorOnlyConfirmable: boolean;
    confirmingBatchRemoveRoster: boolean;
    showSourceBadges?: boolean;
    activeSourceFilter?: string;
    rosterScopeBreakdown?: Array<{ source: string; count: number }>;
  }>(),
  {
    showSourceBadges: false,
    sourceMismatch: false,
    activeSourceFilter: 'all',
    rosterScopeBreakdown: () => []
  }
);

const batchRemoveRosterScopeText = computed(() => {
  const totalSubs = props.rosterOnlySubscriptionCount ?? props.rosterOnlyCount;
  if (props.activeSourceFilter && props.activeSourceFilter !== 'all') {
    return `操作范围：仅移除站点「${props.activeSourceFilter}」下的 ${totalSubs} 个 0 套订阅（不影响其他站点与本地作品）。`;
  }
  if (props.rosterScopeBreakdown.length >= 2) {
    const breakdownText = props.rosterScopeBreakdown.map((item) => `${item.source} ${item.count} 个`).join(' + ');
    return `操作范围：当前处于「全部站点」模式，将同时移除 ${breakdownText}（共 ${totalSubs} 个 0 套订阅）；如仅需清理单个站点请先在顶部切换对应站点。`;
  }
  if (props.rosterScopeBreakdown.length === 1) {
    const sole = props.rosterScopeBreakdown[0]!;
    return `操作范围：站点「${sole.source}」下的 ${sole.count} 个 0 套订阅（不触碰任何规范博主或本地作品）。`;
  }
  return `操作范围：当前视图下的 ${totalSubs} 个 0 套订阅（不触碰任何规范博主或本地作品）。`;
});

const totalUniqueCreators = computed(() => new Set(props.overview.map((item) => item.creatorId)).size);

const groupedCreators = computed<SidebarCreatorGroup[]>(() => {
  const byCreator = new Map<number, SidebarCreatorGroup>();
  for (const item of props.filteredOverview) {
    let group = byCreator.get(item.creatorId);
    if (!group) {
      group = {
        creatorId: item.creatorId,
        creatorName: item.creatorName,
        isOwned: isOwnedItem(item),
        localWorkCount: item.localWorkCount,
        subscriptions: [item],
        duplicateSources: new Set<string>(),
        totalNetMissing: item.counts.netMissing,
        totalActiveEntries: item.counts.totalActiveEntries,
        totalConfirmable: item.counts.likelyOwnedConfirmable,
        totalAmbiguous: item.counts.likelyOwnedAmbiguous,
        totalIgnored: item.counts.ignored ?? 0,
        hasCircuitOpen: item.circuitBreakerTripped,
        latestModifiedGmt: item.lastModifiedGmt,
        latestUpdateNote: item.lastUpdateNote
      };
      byCreator.set(item.creatorId, group);
      continue;
    }
    group.subscriptions.push(item);
    if (group.subscriptions.some((existing) => existing !== item && existing.source === item.source)) {
      group.duplicateSources.add(item.source);
    }
    group.isOwned = group.isOwned || isOwnedItem(item);
    if ((item.localWorkCount ?? 0) > (group.localWorkCount ?? 0)) {
      group.localWorkCount = item.localWorkCount;
    }
    group.totalNetMissing += item.counts.netMissing;
    group.totalActiveEntries += item.counts.totalActiveEntries;
    group.totalConfirmable += item.counts.likelyOwnedConfirmable;
    group.totalAmbiguous += item.counts.likelyOwnedAmbiguous;
    group.totalIgnored += item.counts.ignored ?? 0;
    group.hasCircuitOpen = group.hasCircuitOpen || item.circuitBreakerTripped;
    if (parseTimestampMs(item.lastModifiedGmt) > parseTimestampMs(group.latestModifiedGmt)) {
      group.latestModifiedGmt = item.lastModifiedGmt;
      if (item.lastUpdateNote) {
        group.latestUpdateNote = item.lastUpdateNote;
      }
    } else if (!group.latestUpdateNote && item.lastUpdateNote) {
      group.latestUpdateNote = item.lastUpdateNote;
    }
  }
  return [...byCreator.values()];
});

defineEmits<{
  (e: 'refresh'): void;
  (e: 'select-creator', creatorId: number): void;
  (e: 'batch-remove-roster'): void;
  (e: 'open-config'): void;
  (e: 'open-cold-start'): void;
  (e: 'update:activeCreatorGroup', value: CreatorGroupMode): void;
  (e: 'update:creatorSearch', value: string): void;
  (e: 'update:creatorSort', value: CreatorSortMode): void;
  (e: 'update:creatorOnlyWithMissing', value: boolean): void;
  (e: 'update:creatorOnlyRecent7d', value: boolean): void;
  (e: 'update:creatorOnlyLiked', value: boolean): void;
  (e: 'update:creatorOnlyConfirmable', value: boolean): void;
  (e: 'update:confirmingBatchRemoveRoster', value: boolean): void;
}>();
</script>
