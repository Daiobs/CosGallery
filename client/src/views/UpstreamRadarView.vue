<template>
  <section class="upstream-radar space-y-5" data-test="upstream-radar-view" @click="handleDocumentClick">
    <!-- Top Compact Summary & Toolbar -->
    <div class="card space-y-3 p-4 sm:p-5">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="min-w-0 flex-1 space-y-1.5">
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="m-0 text-lg font-semibold">追更雷达</h2>
            <span
              v-if="activeSource"
              class="rounded-full border border-border px-2.5 py-0.5 text-xs text-muted"
              data-test="active-domain-pill"
            >
              {{ activeSource.activeDomain ? `镜像：${activeSource.activeDomain}` : '未配置镜像域名' }}
            </span>
            <span
              v-if="summary && summary.circuitOpenCount > 0"
              class="rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-300"
              data-test="circuit-open-pill"
            >
              熔断告警：{{ summary.circuitOpenCount }} 位博主已保留旧快照
            </span>
            <button
              type="button"
              class="inline-flex h-5 w-5 items-center justify-center rounded-full border border-border text-[0.7rem] text-muted hover:bg-surface-hover"
              title="查看追更雷达工作原理说明"
              aria-label="查看追更雷达说明"
              data-test="radar-help-btn"
              @click="showHelpModal = true"
            >
              ?
            </button>
          </div>

          <!-- 1-Row Lightweight Stat Strip -->
          <div v-if="summary" class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted" data-test="radar-stat-strip">
            <span>
              追更
              <strong class="text-foreground" data-test="metric-subscribed">{{ summary.ownedSubscribedCreators }}</strong> 位
              <template v-if="(summary.rosterOnlySubscribedCreators ?? 0) > 0">
                （另 0 套名单 {{ summary.rosterOnlySubscribedCreators }} 位）
              </template>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              待补新图
              <strong class="text-red-600 dark:text-red-400" data-test="metric-net-missing">{{ summary.ownedNetMissing }}</strong> 套
              （{{ summary.ownedCreatorsWithNetMissing }} 位博主）
            </span>
            <span aria-hidden="true">·</span>
            <span>
              疑似已有
              <strong class="text-amber-600 dark:text-amber-400" data-test="metric-likely-owned">{{ summary.totalLikelyOwned }}</strong> 套
              <template v-if="summary.totalLikelyOwnedConfirmable > 0">
                （可一键核销 {{ summary.totalLikelyOwnedConfirmable }}）
              </template>
            </span>
            <span aria-hidden="true">·</span>
            <span>上次检查 {{ formatTime(summary.lastSyncedAt) }}</span>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="btn-primary text-xs"
            :disabled="busy || !hasConfiguredDomain || overview.length === 0"
            data-test="sync-now-btn"
            @click="runSync()"
          >
            {{ syncing ? '正在检查更新...' : '检查新更新' }}
          </button>
          <RouterLink
            :to="{ name: 'upstream-staging' }"
            class="btn-ghost text-xs no-underline"
            data-test="open-staging-unpack-btn"
          >
            转存与解包 →
          </RouterLink>
          <div ref="maintenanceMenuContainerRef" class="relative">
            <button
              type="button"
              class="btn-ghost text-xs"
              :disabled="busy"
              aria-haspopup="menu"
              :aria-expanded="showMaintenanceMenu"
              data-test="radar-maintenance-menu-btn"
              @click="showMaintenanceMenu = !showMaintenanceMenu"
            >
              更多维护 ▾
            </button>
            <div
              v-if="showMaintenanceMenu"
              role="menu"
              data-test="radar-maintenance-menu"
              class="absolute right-0 z-30 mt-1.5 w-60 rounded-lg border border-border bg-surface p-1.5 text-xs shadow-lg"
            >
              <button
                type="button"
                role="menuitem"
                class="flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left hover:bg-surface-hover disabled:opacity-45"
                :disabled="busy || !hasConfiguredDomain || overview.length === 0"
                data-test="force-full-sync-btn"
                @click="runFullSyncFromMenu"
              >
                <span>全量核查全部订阅</span>
              </button>
              <button
                type="button"
                role="menuitem"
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
                class="flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left hover:bg-surface-hover disabled:opacity-45"
                :disabled="busy || !hasConfiguredDomain"
                data-test="open-cold-start-btn"
                @click="openColdStartWizard"
              >
                <span>绑定追更博主</span>
              </button>
              <button
                type="button"
                role="menuitem"
                class="flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left hover:bg-surface-hover disabled:opacity-45"
                :disabled="busy || ownedOverviewItems.length === 0"
                data-test="open-global-backlog-btn"
                @click="openGlobalBacklogModal"
              >
                <span>清理历史旧账与批量核销</span>
                <span
                  v-if="summary && (summary.ownedLikelyOwnedConfirmable ?? 0) > 0"
                  class="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[0.68rem] font-semibold text-amber-700 dark:text-amber-300"
                >
                  {{ summary.ownedLikelyOwnedConfirmable }}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Dual View Mode Switcher (Default: Pending Feed per D3-a) -->
      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
        <div
          class="inline-flex rounded-lg border border-border bg-bg/60 p-0.5 text-xs"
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
            @click="setViewMode('feed')"
          >
            待补新更总览<template v-if="pendingFeed">（{{ pendingFeed.totalEntries }}）</template>
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="viewMode === 'creators'"
            class="rounded-md px-3 py-1 font-medium transition-colors"
            :class="viewMode === 'creators' ? 'bg-accent text-white shadow-xs' : 'text-muted hover:text-foreground'"
            data-test="radar-view-mode-creators"
            @click="setViewMode('creators')"
          >
            按博主浏览（{{ ownedOverviewItems.length }}）
          </button>
        </div>

        <span
          v-if="cartItems.length > 0"
          class="rounded-full bg-accent/15 px-2.5 py-0.5 text-xs font-semibold text-accent"
          data-test="radar-cart-pill"
        >
          购物车已选 {{ cartCreatorCount }} 位博主 · {{ cartItems.length }} 套
        </span>
      </div>

      <div
        v-if="hasPersistentPartialSyncAlert"
        class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        role="alert"
        data-test="radar-partial-sync-alert"
      >
        <span>
          {{ activeSource?.lastSyncError || '上次增量同步未完整完成，游标未前推，请执行一次全量核查以防漏检。' }}
        </span>
        <button
          type="button"
          class="btn-ghost shrink-0 border-amber-500/40 px-2.5 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-500/15 dark:text-amber-100"
          :disabled="busy || !hasConfiguredDomain || overview.length === 0"
          data-test="partial-alert-full-sync-btn"
          @click="runSync({ force: true })"
        >
          {{ syncing ? '正在全量核查...' : '全量核查全部订阅' }}
        </button>
      </div>
      <div
        v-if="notice"
        class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300"
        role="status"
        data-test="radar-notice"
      >
        <span>{{ notice }}</span>
        <RouterLink
          v-if="lastEnqueuedBatchId"
          :to="{ name: 'upstream-staging' }"
          class="font-semibold text-emerald-800 underline dark:text-emerald-200"
          data-test="notice-goto-staging-link"
        >
          前往转存与解包 →
        </RouterLink>
      </div>
      <p
        v-if="error"
        class="m-0 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
        role="alert"
        data-test="radar-error"
      >
        {{ error }}
      </p>
    </div>

    <!-- View A (Default): Cross-Creator Pending New Releases Feed + Shared Cart -->
    <RadarPendingFeedView
      v-if="viewMode === 'feed'"
      :feed="pendingFeed"
      :feed-error="pendingFeedError"
      :loading="pendingFeedLoading || loading"
      :busy="busy"
      :has-configured-domain="hasConfiguredDomain"
      :has-subscriptions="overview.length > 0"
      :in-flight-count="activeStagingInFlightCount"
      :cart-entry-ids="cartEntryIdSet"
      :cart-items="cartItems"
      :open-staging-batches="openStagingBatches"
      v-model:target-staging-batch-id="targetStagingBatchId"
      :any-modal-open="anyModalOpen"
      :ambiguous-skip-targets="lastAmbiguousSkipTargets"
      @refresh="loadAll"
      @open-config="openConfigModal"
      @open-cold-start="openColdStartWizard"
      @inspect-creator="inspectCreatorFromFeed"
      @ignore-entry="ignoreEntryFromFeed"
      @toggle-cart-entry="handleToggleCartEntry"
      @set-cart-entries="handleSetCartEntries"
      @clear-cart="clearCartSelection"
      @submit-cart="enqueueCartToStaging"
      @switch-to-new-batch="switchCartToNewBatch"
    />

    <!-- View B: Classic 2-Column Per-Creator Reconciliation Workspace -->
    <template v-else>
      <div class="grid gap-5 lg:grid-cols-[22rem_minmax(0,1fr)]">
        <RadarCreatorSidebar
          :overview="overview"
          :filtered-overview="filteredOverview"
          :owned-count="ownedOverviewItems.length"
          :roster-only-count="rosterOnlyOverviewItems.length"
          :selected-creator-id="selectedCreatorId"
          :has-configured-domain="hasConfiguredDomain"
          :loading="loading"
          :busy="busy"
          v-model:active-creator-group="activeCreatorGroup"
          v-model:creator-search="creatorSearch"
          v-model:creator-sort="creatorSort"
          v-model:creator-only-with-missing="creatorOnlyWithMissing"
          v-model:creator-only-recent-7d="creatorOnlyRecent7d"
          v-model:creator-only-liked="creatorOnlyLiked"
          v-model:creator-only-confirmable="creatorOnlyConfirmable"
          v-model:confirming-batch-remove-roster="confirmingBatchRemoveRoster"
          @refresh="loadAll"
          @select-creator="selectCreator"
          @batch-remove-roster="batchRemoveRosterSubscriptions"
          @open-config="openConfigModal"
          @open-cold-start="openColdStartWizard"
        />

        <RadarCreatorDetailPanel
          :reconciliation="reconciliation"
          :has-configured-domain="hasConfiguredDomain"
          :busy="busy"
          :open-staging-batches="openStagingBatches"
          v-model:target-staging-batch-id="targetStagingBatchId"
          :confirming-remove-sub-id="confirmingRemoveSubId"
          v-model:confirming-ignore-all-missing="confirmingIgnoreAllMissing"
          :cart-entry-ids="cartEntryIdSet"
          @toggle-cart-entry="handleToggleCartEntry"
          @set-cart-entries="handleSetCartEntries"
          @sync-creator="(creatorId) => runSync({ creatorId, force: true })"
          @request-remove-subscription="requestRemoveSubscription"
          @confirm-remove-subscription="removeCurrentSubscription"
          @cancel-remove-subscription="confirmingRemoveSubId = null"
          @enqueue-selected="enqueueSelectedToStaging"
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

      <!-- Cross-Creator Shared Cart Bar stays accessible when cart holds items from other creators -->
      <RadarStagingCartBar
        v-if="cartHasOtherCreators"
        :cart-items="cartItems"
        :open-staging-batches="openStagingBatches"
        v-model:target-staging-batch-id="targetStagingBatchId"
        :busy="busy"
        :any-modal-open="anyModalOpen"
        :ambiguous-skip-targets="lastAmbiguousSkipTargets"
        @clear="clearCartSelection"
        @submit="enqueueCartToStaging"
        @switch-to-new-batch="switchCartToNewBatch"
      />
    </template>

    <!-- Progressive Disclosure Modals via Shared UpstreamModalShell -->
    <RadarSourceConfigModal
      :open="showConfig"
      :selected-source="selectedSource"
      :active-source="activeSource"
      :busy="busy"
      :error="error"
      :notice="notice"
      @close="showConfig = false"
      @save="saveConfig"
    />

    <RadarColdStartModal
      :open="showColdStart"
      :preview="coldStartPreview"
      :scanning-index="scanningIndex"
      :busy="busy"
      :error="error"
      :notice="notice"
      @close="showColdStart = false"
      @scan="scanColdStartIndex"
      @commit="commitColdStartSelections"
    />

    <RadarBacklogModal
      :open="showGlobalBacklog"
      :preview="backlogPreview"
      :loading="backlogLoading"
      :working="backlogWorking"
      :progress-text="backlogProgressText"
      :error="error"
      :notice="notice"
      @close="showGlobalBacklog = false"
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
        <p class="m-0">• 核销本地已有旧图时，会同步协同迁移旧来源（如 Costuan）已收记录，确保原有收录不回退。</p>
        <p class="m-0">• 勾选待补新图加入转存批次后，请前往「转存与解包」跟踪插件转存、下载与安全解包。</p>
      </div>
    </UpstreamModalShell>
  </section>
</template>

<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';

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
  type UpstreamBacklogPreviewResult,
  type UpstreamPendingFeedResult,
  type UpstreamRadarOverviewItem,
  type UpstreamRadarSummary,
  type UpstreamSourceSummary,
  type UpstreamStagingBatchView
} from '../api/upstream-radar';
import RadarBacklogModal, { type SelectedGlobalManualGroup } from '../components/upstream/RadarBacklogModal.vue';
import RadarColdStartModal, { type ColdStartBindingSubmission } from '../components/upstream/RadarColdStartModal.vue';
import RadarCreatorDetailPanel from '../components/upstream/RadarCreatorDetailPanel.vue';
import RadarCreatorSidebar, { type CreatorGroupMode, type CreatorSortMode } from '../components/upstream/RadarCreatorSidebar.vue';
import RadarPendingFeedView from '../components/upstream/RadarPendingFeedView.vue';
import RadarSourceConfigModal from '../components/upstream/RadarSourceConfigModal.vue';
import RadarStagingCartBar from '../components/upstream/RadarStagingCartBar.vue';
import UpstreamModalShell from '../components/upstream/UpstreamModalShell.vue';
import { useAdmissionRoute } from '../utils/admission-route';
import {
  getAdmissionPipelineDirtyVersion,
  notifyAdmissionPipelineUpdated
} from '../utils/admission-pipeline-events';
import {
  findDuplicateLocalWorkIds,
  formatTime,
  isOwnedItem,
  isStagingBatchAppendable,
  parseTimestampMs,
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
useAdmissionRoute('upstream-radar');
let seenPipelineDirtyVersion = getAdmissionPipelineDirtyVersion('radar');

function emitRadarUpdated(actionableBadgeCount?: number) {
  notifyAdmissionPipelineUpdated({
    sourceTab: 'radar',
    legacyRadarDetail: typeof actionableBadgeCount === 'number' ? { totalNetMissing: actionableBadgeCount } : undefined
  });
}

const viewMode = ref<RadarViewMode>(readStoredRadarViewMode());
const selectedSource = ref('ecytt');
const sources = ref<UpstreamSourceSummary[]>([]);
const overview = ref<UpstreamRadarOverviewItem[]>([]);
const pendingFeed = ref<UpstreamPendingFeedResult | null>(null);
const pendingFeedLoading = ref(false);
const pendingFeedError = ref('');
const hasLoadedOnce = ref(false);
const selectedCreatorId = ref<number | null>(null);
const reconciliation = ref<CreatorReconciliationResult | null>(null);
let selectCreatorSeq = 0;
let suppressNextGroupAutoSelect = false;
const confirmingRemoveSubId = ref<number | null>(null);
const confirmingBatchRemoveRoster = ref(false);
const confirmingIgnoreAllMissing = ref(false);

// Cross-view shared staging cart (held in parent so switching feed <-> creators never loses selection)
const cartSelection = ref<Map<number, RadarCartItem>>(new Map());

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
const showMaintenanceMenu = ref(false);
const maintenanceMenuContainerRef = ref<HTMLElement | null>(null);
const showHelpModal = ref(false);
const showConfig = ref(false);
const showColdStart = ref(false);
const coldStartPreview = ref<ColdStartPreviewResult | null>(null);
const showGlobalBacklog = ref(false);
const backlogLoading = ref(false);
const backlogWorking = ref(false);
const backlogProgressText = ref('');
const backlogPreview = ref<UpstreamBacklogPreviewResult | null>(null);

const loading = ref(false);
const syncing = ref(false);
const scanningIndex = ref(false);
const confirming = ref(false);
const notice = ref('');
const error = ref('');

const activeSource = computed(() => sources.value.find((s) => s.source === selectedSource.value) ?? sources.value[0] ?? null);
const hasConfiguredDomain = computed(() => Boolean(activeSource.value && activeSource.value.mirrorDomains.length > 0));
const hasPersistentPartialSyncAlert = computed(() => {
  const src = activeSource.value;
  if (!src) return false;
  return src.lastSyncStatus === 'partial' || (src.lastSyncStatus === 'circuit_open' && Boolean(src.lastSyncError));
});
const busy = computed(
  () => loading.value || syncing.value || scanningIndex.value || confirming.value || backlogLoading.value || backlogWorking.value
);

const ownedOverviewItems = computed(() => overview.value.filter((item) => isOwnedItem(item)));
const rosterOnlyOverviewItems = computed(() => overview.value.filter((item) => !isOwnedItem(item)));

const openStagingBatches = computed(() => stagingBatches.value.filter((b) => isStagingBatchAppendable(b)));
const activeStagingInFlightCount = computed(() =>
  stagingBatches.value.reduce((acc, b) => {
    if (b.status === 'cancelled' || b.status === 'completed') return acc;
    return acc + b.counts.pending + b.counts.claimed + b.counts.staged + b.counts.downloaded + b.counts.unpacking + b.counts.failed;
  }, 0)
);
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
    [...cartSelection.value.values()].some((item) => item.creatorId !== selectedCreatorId.value)
);

function setViewMode(mode: RadarViewMode, options?: { skipAutoSelect?: boolean }) {
  viewMode.value = mode;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(RADAR_VIEW_MODE_STORAGE_KEY, mode);
    }
  } catch {
    // Ignore storage write failures.
  }
  if (mode === 'creators' && !options?.skipAutoSelect && !reconciliation.value && filteredOverview.value.length > 0) {
    const targetId =
      selectedCreatorId.value && filteredOverview.value.some((i) => i.creatorId === selectedCreatorId.value)
        ? selectedCreatorId.value
        : filteredOverview.value[0]!.creatorId;
    void selectCreator(targetId);
  }
}

function handleToggleCartEntry(payload: { item: RadarCartItem; checked: boolean }) {
  const next = new Map(cartSelection.value);
  if (payload.checked) {
    next.set(payload.item.entryId, payload.item);
  } else {
    next.delete(payload.item.entryId);
  }
  cartSelection.value = next;
}

function handleSetCartEntries(payload: { items: RadarCartItem[]; checked: boolean }) {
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

function switchCartToNewBatch() {
  targetStagingBatchId.value = '';
}

function clearCartSelection() {
  lastAmbiguousSkipTargets.value = [];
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

function pruneCartAgainstPendingFeed(
  feedResult: UpstreamPendingFeedResult | null,
  latestOverview: readonly UpstreamRadarOverviewItem[]
) {
  if (!feedResult || cartSelection.value.size === 0) return;
  const eligibleIds = new Set<number>();
  for (const group of feedResult.creators) {
    for (const entry of group.entries) {
      if (!entry.stagingStatus) {
        eligibleIds.add(entry.entryId);
      }
    }
  }
  const overviewByKey = new Map<string, UpstreamRadarOverviewItem>();
  for (const item of latestOverview) {
    overviewByKey.set(`${item.source}::${item.creatorId}`, item);
  }
  // Adjudicate strictly by latest overview & pendingFeed (NEVER consult stale reconciliation.value):
  // - owned creators: must exist as unstaged entry in latest pendingFeed;
  // - roster_only creators: excluded from pendingFeed by design, preserved until refreshed via selectCreator().
  const next = new Map(cartSelection.value);
  let changed = false;
  for (const [entryId, item] of next.entries()) {
    if (item.source !== selectedSource.value) continue;
    const ovItem = overviewByKey.get(`${item.source}::${item.creatorId}`);
    if (ovItem && !isOwnedItem(ovItem)) {
      continue;
    }
    if (!eligibleIds.has(entryId)) {
      next.delete(entryId);
      changed = true;
    }
  }
  if (changed) {
    cartSelection.value = next;
  }
}

function inspectCreatorFromFeed(creatorId: number) {
  // Clear conflicting sidebar search & quick filters so the target creator is guaranteed visible
  creatorSearch.value = '';
  creatorOnlyWithMissing.value = false;
  creatorOnlyRecent7d.value = false;
  creatorOnlyLiked.value = false;
  creatorOnlyConfirmable.value = false;
  selectedCreatorId.value = creatorId;
  if (activeCreatorGroup.value !== 'owned') {
    suppressNextGroupAutoSelect = true;
    activeCreatorGroup.value = 'owned';
  }
  setViewMode('creators', { skipAutoSelect: true });
  void selectCreator(creatorId);
}

const summary = computed<UpstreamRadarSummary | null>(() => {
  if (!hasLoadedOnce.value) return null;
  let ownedSubscribedCreators = 0;
  let rosterOnlySubscribedCreators = 0;
  let totalNetMissing = 0;
  let creatorsWithNetMissing = 0;
  let ownedNetMissing = 0;
  let ownedCreatorsWithNetMissing = 0;
  let rosterOnlyNetMissing = 0;
  let rosterOnlyCreatorsWithNetMissing = 0;
  let totalLikelyOwned = 0;
  let totalLikelyOwnedConfirmable = 0;
  let ownedLikelyOwnedConfirmable = 0;
  let totalIgnored = 0;
  let circuitOpenCount = 0;
  let lastSyncedAt: string | null = null;

  for (const s of sources.value) {
    if (s.lastSyncedAt && (!lastSyncedAt || s.lastSyncedAt > lastSyncedAt)) {
      lastSyncedAt = s.lastSyncedAt;
    }
  }
  for (const item of overview.value) {
    totalNetMissing += item.counts.netMissing;
    if (item.counts.netMissing > 0) creatorsWithNetMissing += 1;
    if (isOwnedItem(item)) {
      ownedSubscribedCreators += 1;
      ownedNetMissing += item.counts.netMissing;
      if (item.counts.netMissing > 0) ownedCreatorsWithNetMissing += 1;
      ownedLikelyOwnedConfirmable += item.counts.likelyOwnedConfirmable;
    } else {
      rosterOnlySubscribedCreators += 1;
      rosterOnlyNetMissing += item.counts.netMissing;
      if (item.counts.netMissing > 0) rosterOnlyCreatorsWithNetMissing += 1;
    }
    totalLikelyOwned += item.counts.likelyOwnedUnaccepted;
    totalLikelyOwnedConfirmable += item.counts.likelyOwnedConfirmable;
    totalIgnored += item.counts.ignored ?? 0;
    if (item.circuitBreakerTripped) circuitOpenCount += 1;
  }
  return {
    enabledSources: sources.value.filter((s) => s.enabled).length,
    subscribedCreators: overview.value.length,
    ownedSubscribedCreators,
    rosterOnlySubscribedCreators,
    totalNetMissing,
    creatorsWithNetMissing,
    ownedNetMissing,
    ownedCreatorsWithNetMissing,
    rosterOnlyNetMissing,
    rosterOnlyCreatorsWithNetMissing,
    actionableBadgeCount: ownedNetMissing,
    totalLikelyOwned,
    totalLikelyOwnedConfirmable,
    ownedLikelyOwnedConfirmable,
    totalIgnored,
    circuitOpenCount,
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

  const list = base.filter((item) => {
    if (query) {
      const hay = `${item.creatorName} ${item.collectionTitle} ${item.sourceCollectionId}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    if (creatorOnlyWithMissing.value && item.counts.netMissing === 0) return false;
    if (creatorOnlyRecent7d.value && parseTimestampMs(item.lastModifiedGmt) < sevenDaysAgoMs) return false;
    if (creatorOnlyLiked.value && item.preference !== 'liked') return false;
    if (creatorOnlyConfirmable.value && item.counts.likelyOwnedConfirmable === 0) return false;
    return true;
  });

  const sorted = [...list];
  sorted.sort((a, b) => {
    if (creatorSort.value === 'recent_modified') {
      const diff = parseTimestampMs(b.lastModifiedGmt) - parseTimestampMs(a.lastModifiedGmt);
      if (diff !== 0) return diff;
      if (b.counts.netMissing !== a.counts.netMissing) return b.counts.netMissing - a.counts.netMissing;
      return a.creatorName.localeCompare(b.creatorName, 'zh-Hans-CN');
    }
    if (creatorSort.value === 'net_missing_desc') {
      if (b.counts.netMissing !== a.counts.netMissing) return b.counts.netMissing - a.counts.netMissing;
      return parseTimestampMs(b.lastModifiedGmt) - parseTimestampMs(a.lastModifiedGmt);
    }
    if (creatorSort.value === 'confirmable_desc') {
      if (b.counts.likelyOwnedConfirmable !== a.counts.likelyOwnedConfirmable) {
        return b.counts.likelyOwnedConfirmable - a.counts.likelyOwnedConfirmable;
      }
      return b.counts.likelyOwnedUnaccepted - a.counts.likelyOwnedUnaccepted;
    }
    if (creatorSort.value === 'liked_first') {
      const prefRank = (p: string | null) => (p === 'liked' ? 0 : p === 'kept' ? 1 : 2);
      if (prefRank(a.preference) !== prefRank(b.preference)) return prefRank(a.preference) - prefRank(b.preference);
      return parseTimestampMs(b.lastModifiedGmt) - parseTimestampMs(a.lastModifiedGmt);
    }
    return a.creatorName.localeCompare(b.creatorName, 'zh-Hans-CN');
  });
  return sorted;
});

watch(activeCreatorGroup, () => {
  confirmingBatchRemoveRoster.value = false;
  if (suppressNextGroupAutoSelect) {
    suppressNextGroupAutoSelect = false;
    return;
  }
  if (viewMode.value !== 'creators') return;
  if (filteredOverview.value.length > 0 && !filteredOverview.value.some((i) => i.creatorId === selectedCreatorId.value)) {
    void selectCreator(filteredOverview.value[0]!.creatorId);
  }
});

watch(openStagingBatches, (list) => {
  if (targetStagingBatchId.value && !list.some((b) => b.id === targetStagingBatchId.value)) {
    targetStagingBatchId.value = '';
  }
});

async function loadStagingBatchesQuiet() {
  try {
    const res = await fetchUpstreamStagingBatches();
    stagingBatches.value = res.batches;
  } catch {
    // Best-effort refresh for batch selector.
  }
}

async function loadPendingFeedQuiet(): Promise<UpstreamPendingFeedResult | null> {
  pendingFeedLoading.value = true;
  pendingFeedError.value = '';
  try {
    const res = await fetchUpstreamPendingFeed({
      source: selectedSource.value,
      excludeInFlight: true
    });
    if (res && Array.isArray(res.creators)) {
      pendingFeed.value = res;
      pendingFeedError.value = '';
      return res;
    }
    return null;
  } catch (cause) {
    pendingFeedError.value = cause instanceof Error ? cause.message : '加载待补新更总览失败';
    return null;
  } finally {
    pendingFeedLoading.value = false;
  }
}

async function loadAll() {
  loading.value = true;
  error.value = '';
  confirmingRemoveSubId.value = null;
  confirmingBatchRemoveRoster.value = false;
  confirmingIgnoreAllMissing.value = false;
  try {
    const [feedRes, srcRes, ovRes] = await Promise.all([
      loadPendingFeedQuiet(),
      fetchUpstreamSources(),
      fetchUpstreamOverview(selectedSource.value)
    ]);
    sources.value = srcRes.sources;
    overview.value = ovRes.items;
    hasLoadedOnce.value = true;
    seenPipelineDirtyVersion = getAdmissionPipelineDirtyVersion('radar');

    if (activeCreatorGroup.value === 'owned' && ownedOverviewItems.value.length === 0 && rosterOnlyOverviewItems.value.length > 0) {
      activeCreatorGroup.value = 'roster_only';
    }

    if (viewMode.value !== 'creators') {
      selectCreatorSeq += 1;
      reconciliation.value = null;
    }

    // Prune cart ONLY after latest ovRes.items arrives (and after clearing stale reconciliation in feed mode)
    pruneCartAgainstPendingFeed(feedRes, ovRes.items);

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
      reconciliation.value = null;
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '加载追更雷达数据失败';
  } finally {
    loading.value = false;
  }
}

async function selectCreator(creatorId: number) {
  const seq = ++selectCreatorSeq;
  selectedCreatorId.value = creatorId;
  confirmingRemoveSubId.value = null;
  confirmingIgnoreAllMissing.value = false;
  error.value = '';
  try {
    const nextRec = await fetchCreatorReconciliation(creatorId, selectedSource.value);
    if (seq !== selectCreatorSeq) return;
    reconciliation.value = nextRec ? { ...nextRec } : null;
    if (nextRec && cartSelection.value.size > 0) {
      const validIds = new Set(
        nextRec.buckets.netMissing.filter((entry) => !entry.stagingStatus).map((entry) => entry.entryId)
      );
      const staleIds: number[] = [];
      for (const [entryId, item] of cartSelection.value.entries()) {
        if (item.creatorId === nextRec.creatorId && item.source === nextRec.source && !validIds.has(entryId)) {
          staleIds.push(entryId);
        }
      }
      if (staleIds.length > 0) {
        removeEntryIdsFromCart(staleIds);
      }
    }
  } catch (cause) {
    if (seq !== selectCreatorSeq) return;
    error.value = cause instanceof Error ? cause.message : '读取博主对账详情失败';
  }
}

function handleDocumentClick(event: MouseEvent) {
  if (!showMaintenanceMenu.value) return;
  const target = event.target;
  if (!(target instanceof Node) || !maintenanceMenuContainerRef.value?.contains(target)) {
    showMaintenanceMenu.value = false;
  }
}

function handleDocumentKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && showMaintenanceMenu.value) {
    showMaintenanceMenu.value = false;
  }
}

function clearFeedbackMessages() {
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
}

function openConfigModal() {
  showMaintenanceMenu.value = false;
  clearFeedbackMessages();
  showConfig.value = true;
}

async function saveConfig(payload: {
  enabled: boolean;
  mirrorDomains: string[];
  categorySlugs: string[];
  syncIntervalMinutes: number;
}) {
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  loading.value = true;
  try {
    await updateUpstreamSource(selectedSource.value, payload);
    showConfig.value = false;
    notice.value = '上游网站与巡检设置已保存。';
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '保存配置失败';
  } finally {
    loading.value = false;
  }
}

async function openColdStartWizard() {
  showMaintenanceMenu.value = false;
  clearFeedbackMessages();
  showColdStart.value = true;
  if (!coldStartPreview.value) {
    await scanColdStartIndex();
  }
}

async function scanColdStartIndex() {
  scanningIndex.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    coldStartPreview.value = await previewUpstreamColdStart(selectedSource.value);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '拉取上游目录索引失败';
  } finally {
    scanningIndex.value = false;
  }
}

async function commitColdStartSelections(bindings: ColdStartBindingSubmission[]) {
  if (!bindings.length) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const res = await commitUpstreamBindings(selectedSource.value, bindings);
    notice.value = `已成功绑定 ${res.boundCount} 位博主，可点击「检查新更新」拉取最新目录清单。`;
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

async function runSync(options: { creatorId?: number; force?: boolean } = {}) {
  syncing.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const result = await triggerUpstreamSync(selectedSource.value, options);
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
    await loadAll();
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

async function enqueueSelectedToStaging(entryIds: number[], explicitSource?: string) {
  if (entryIds.length === 0) return;
  const resolvedSource = explicitSource ?? reconciliation.value?.source;
  loading.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const res = await createOrAppendUpstreamStagingBatch({
      ...(targetStagingBatchId.value ? { batchId: targetStagingBatchId.value } : {}),
      entryIds,
      ...(resolvedSource ? { source: resolvedSource } : {})
    });
    // Keep entries that were skipped due to same-order/same-filename collision selected in cart so the user sees them.
    const skippedAmbiguous = res.skippedAmbiguousTargets ?? [];
    lastAmbiguousSkipTargets.value = skippedAmbiguous;
    const ambiguousIds = new Set(skippedAmbiguous.map((item) => item.entryId));
    removeEntryIdsFromCart(entryIds.filter((id) => !ambiguousIds.has(id)));
    targetStagingBatchId.value = res.batch.id;
    lastEnqueuedBatchId.value = res.batch.id;
    notice.value =
      `已将 ${res.createdCount} 条待补新图加入批次 ${res.batch.id}（当前 ${res.creatorCount}/${res.batch.maxCreators} 位博主` +
      (res.skippedActiveCount > 0 ? `，跳过已在途 ${res.skippedActiveCount} 条` : '') +
      (res.skippedIneligibleCount && res.skippedIneligibleCount > 0
        ? `，跳过已忽略/已核销 ${res.skippedIneligibleCount} 条`
        : '') +
      formatAmbiguousSkipNote(res.skippedAmbiguousTargetCount, res.skippedAmbiguousTargets) +
      '）。';
    await Promise.all([loadAll(), loadStagingBatchesQuiet()]);
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '加入转存批次失败';
  } finally {
    loading.value = false;
  }
}

async function enqueueCartToStaging() {
  const items = cartItems.value;
  if (items.length === 0) return;
  const uniqueSources = new Set(items.map((item) => item.source));
  const singleSource = uniqueSources.size === 1 ? [...uniqueSources][0] : undefined;
  await enqueueSelectedToStaging(
    items.map((item) => item.entryId),
    singleSource
  );
}

async function enqueueWholeCreatorToStaging() {
  if (!reconciliation.value) return;
  const targetCreatorId = reconciliation.value.creatorId;
  const targetSource = reconciliation.value.source;
  const targetCreatorName = reconciliation.value.creatorName;
  const targetSubscriptionId = reconciliation.value.subscriptionId;
  loading.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const res = await createOrAppendUpstreamStagingBatch({
      ...(targetStagingBatchId.value ? { batchId: targetStagingBatchId.value } : {}),
      subscriptionIds: [targetSubscriptionId],
      source: targetSource
    });
    // Clear this creator's successfully enqueued entries from cart while retaining ambiguous collisions
    const ambiguousIds = new Set((res.skippedAmbiguousTargets ?? []).map((item) => item.entryId));
    lastAmbiguousSkipTargets.value = res.skippedAmbiguousTargets ?? [];
    const creatorEntryIds = [...cartSelection.value.values()]
      .filter(
        (item) =>
          item.creatorId === targetCreatorId && item.source === targetSource && !ambiguousIds.has(item.entryId)
      )
      .map((item) => item.entryId);
    removeEntryIdsFromCart(creatorEntryIds);
    targetStagingBatchId.value = res.batch.id;
    lastEnqueuedBatchId.value = res.batch.id;
    notice.value =
      `已将 ${targetCreatorName} 的 ${res.createdCount} 条待补新图加入批次 ${res.batch.id}（当前 ${res.creatorCount}/${res.batch.maxCreators} 位博主` +
      (res.skippedActiveCount > 0 ? `，跳过已在途 ${res.skippedActiveCount} 条` : '') +
      formatAmbiguousSkipNote(res.skippedAmbiguousTargetCount, res.skippedAmbiguousTargets) +
      '）。';
    await Promise.all([loadAll(), loadStagingBatchesQuiet()]);
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '整位博主加入转存批次失败';
  } finally {
    loading.value = false;
  }
}

async function ignoreEntryFromFeed(payload: { creatorId: number; source: string; entryId: number }) {
  loading.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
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
  options: { prefix: string; reason?: string; skipRefreshOnError?: boolean }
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
        source: selectedSource.value,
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
  showMaintenanceMenu.value = false;
  clearFeedbackMessages();
  backlogProgressText.value = '';
  showGlobalBacklog.value = true;
  await loadGlobalBacklogPreview();
}

async function loadGlobalBacklogPreview() {
  backlogLoading.value = true;
  error.value = '';
  try {
    backlogPreview.value = await fetchUpstreamBacklogPreview(selectedSource.value);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '加载全库旧账预览失败';
  } finally {
    backlogLoading.value = false;
  }
}

async function executeGlobalHwmCleanup(creators: BacklogPreviewHwmCreator[]) {
  if (!creators.length) return;
  backlogWorking.value = true;
  backlogProgressText.value = '';
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const maxOrderByCreatorId: Record<string, number> = {};
    for (const c of creators) {
      if (c.reliableHighWaterMark !== null) {
        maxOrderByCreatorId[String(c.creatorId)] = c.reliableHighWaterMark;
      }
    }
    const res = await ignoreUpstreamHistoricalBacklog(selectedSource.value, {
      creatorIds: creators.map((c) => c.creatorId),
      maxOrderByCreatorId
    });
    notice.value = `历史旧账清理完成：已忽略 ${res.affectedCreators} 位博主的 ${res.ignoredCount} 条历史旧账，保留 ${res.preservedNewCount} 条真新更（可随时一键撤销）。`;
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
  backlogWorking.value = true;
  backlogProgressText.value = '';
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const res = await restoreUpstreamHistoricalBacklog(selectedSource.value, {});
    notice.value = `已撤销 ${res.affectedCreators} 位博主的 ${res.restoredCount} 条历史旧账清理记录（手工忽略条目保持不变）。`;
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
  backlogWorking.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;

  const totalCreators = creators.length;
  let completedCreators = 0;
  let totalConfirmed = 0;
  let totalCoMigrated = 0;
  backlogProgressText.value = `已完成 0 / ${totalCreators} 位博主，累计签认 0 条`;

  try {
    for (const creator of creators) {
      try {
        const receipt = await submitCoverageInChunks(creator.creatorId, creator.items, {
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
      `全库精确核销完成：已完成 ${completedCreators} / ${totalCreators} 位博主，累计签认 ${totalConfirmed} 条` +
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
  backlogWorking.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;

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
      `全库双吻合人工核对确认完成：已完成 ${completedCreators} / ${totalCreators} 位博主，累计签认 ${totalConfirmed} 条` +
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
  if (!reconciliation.value || !confirmableItems.length) return;
  confirming.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const receipt = await submitCoverageInChunks(reconciliation.value.creatorId, confirmableItems, {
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
  if (!reconciliation.value || !manualItems.length) return;
  confirming.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const receipt = await submitCoverageInChunks(reconciliation.value.creatorId, manualItems, {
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
  if (!reconciliation.value) return;
  confirming.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const receipt = await confirmLegacyLocalCoverage(reconciliation.value.creatorId, {
      source: selectedSource.value,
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
  if (!reconciliation.value) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const res = await ignoreUpstreamEntries(reconciliation.value.creatorId, {
      source: selectedSource.value,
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
  if (!reconciliation.value || cutoffOrder <= 0) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const res = await ignoreUpstreamEntries(reconciliation.value.creatorId, {
      source: selectedSource.value,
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
  if (!reconciliation.value) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const res = await ignoreUpstreamEntries(reconciliation.value.creatorId, {
      source: selectedSource.value,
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
  if (!reconciliation.value) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const res = await unignoreUpstreamEntries(reconciliation.value.creatorId, {
      source: selectedSource.value,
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
  if (!reconciliation.value) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const res = await unignoreUpstreamEntries(reconciliation.value.creatorId, {
      source: selectedSource.value,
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
  const ids = rosterOnlyOverviewItems.value.map((i) => i.subscriptionId);
  if (!ids.length) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
  try {
    const res = await batchDeleteUpstreamSubscriptions(ids);
    confirmingBatchRemoveRoster.value = false;
    notice.value = `已批量移出 ${res.deletedCount} 个 0 套观察名单订阅（不触碰任何规范博主或本地作品）。`;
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
  if (!reconciliation.value) return;
  confirmingRemoveSubId.value = reconciliation.value.subscriptionId;
}

async function removeCurrentSubscription() {
  if (!reconciliation.value) return;
  if (confirmingRemoveSubId.value !== reconciliation.value.subscriptionId) {
    confirmingRemoveSubId.value = reconciliation.value.subscriptionId;
    return;
  }
  const targetSubId = reconciliation.value.subscriptionId;
  const targetCreatorName = reconciliation.value.creatorName;
  loading.value = true;
  error.value = '';
  notice.value = '';
  lastEnqueuedBatchId.value = null;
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
  if (typeof document !== 'undefined') {
    document.addEventListener('click', handleDocumentClick);
    document.addEventListener('keydown', handleDocumentKeydown);
  }
  void Promise.all([loadAll(), loadStagingBatchesQuiet()]);
});

onActivated(() => {
  const nextDirty = getAdmissionPipelineDirtyVersion('radar');
  if (nextDirty !== seenPipelineDirtyVersion && !busy.value) {
    seenPipelineDirtyVersion = nextDirty;
    void Promise.all([loadAll(), loadStagingBatchesQuiet()]);
  }
});

onDeactivated(() => {
  showMaintenanceMenu.value = false;
});

onBeforeUnmount(() => {
  if (typeof document !== 'undefined') {
    document.removeEventListener('click', handleDocumentClick);
    document.removeEventListener('keydown', handleDocumentKeydown);
  }
});
</script>
