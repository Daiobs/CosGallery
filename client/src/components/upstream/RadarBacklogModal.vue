<template>
  <UpstreamModalShell
    :open="open"
    title="清理历史旧账与批量核销"
    subtitle="仅作用于本地已收录（>0 套）追更博主：支持按已收最新期号批量忽略历史旧图（100% 可一键撤销，绝不误伤手工忽略与真新更）、一键核销精确命中旧图，以及人工核对图数+体积双吻合候选。"
    :error="error"
    :notice="notice"
    :locked="working"
    max-width-class="max-w-6xl"
    panel-test-id="global-backlog-panel"
    close-test-id="close-global-backlog-btn"
    @close="$emit('close')"
  >
    <template #header-actions>
      <select
        v-if="sources.length > 1"
        :value="selectedSource"
        class="rounded border border-border bg-bg px-2 py-1 text-xs"
        aria-label="选择要清理旧账的上游来源"
        :disabled="working"
        data-test="backlog-source-select"
        @change="$emit('change-source', ($event.target as HTMLSelectElement).value)"
      >
        <option v-for="src in sources" :key="src.source" :value="src.source">
          {{ src.displayName || src.source }}（{{ src.source }} · 订阅 {{ src.subscriptionCount }} 条）
        </option>
      </select>
      <button
        type="button"
        class="btn-ghost text-xs"
        :disabled="loading || working"
        data-test="refresh-backlog-preview-btn"
        @click="$emit('refresh')"
      >
        {{ loading ? '重新测算中...' : '刷新全库预览' }}
      </button>
    </template>

    <div
      v-if="sources.length > 1 && preview"
      class="mb-3 rounded-lg border border-border/80 bg-bg/50 px-3 py-1.5 text-[0.72rem] text-muted"
      data-test="backlog-source-scope-hint"
    >
      当前作用域：<code class="font-semibold text-foreground">{{ preview.source }}</code>（高水位线与历史旧账清理严格按单站独立测算，绝不跨站混算）。
    </div>

    <div
      v-if="progressText"
      class="mb-3 rounded-lg border border-accent/30 bg-accent/10 px-3 py-2 text-xs font-medium text-accent"
      role="status"
      data-test="backlog-progress-banner"
    >
      {{ progressText }}
    </div>

    <div v-if="loading && !preview" class="py-8 text-center text-xs text-muted">
      正在汇总全库已收博主的历史旧账、精确命中旧图与双吻合人工核对候选...
    </div>

    <div v-else-if="preview" class="space-y-4">
      <!-- 3-Tab Header -->
      <div class="flex flex-wrap items-center gap-2 border-b border-border pb-3" role="tablist">
        <button
          type="button"
          role="tab"
          :aria-selected="activeTab === 'hwm'"
          class="rounded-lg px-3 py-1.5 text-xs font-semibold"
          :class="activeTab === 'hwm' ? 'bg-accent/15 text-accent' : 'text-muted hover:bg-surface-hover'"
          data-test="backlog-tab-hwm"
          @click="activeTab = 'hwm'"
        >
          忽略历史旧图（{{ preview.hwmCleanup.totalHistoricalEntries }}）
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="activeTab === 'tier0'"
          class="rounded-lg px-3 py-1.5 text-xs font-semibold"
          :class="activeTab === 'tier0' ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300' : 'text-muted hover:bg-surface-hover'"
          data-test="backlog-tab-tier0"
          @click="activeTab = 'tier0'"
        >
          一键核销已有旧图（精确匹配）（{{ preview.tier0Confirm.totalConfirmableEntries }}）
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="activeTab === 'manual'"
          class="rounded-lg px-3 py-1.5 text-xs font-semibold"
          :class="activeTab === 'manual' ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'text-muted hover:bg-surface-hover'"
          data-test="backlog-tab-manual"
          @click="activeTab = 'manual'"
        >
          人工核对疑似已有（图数+体积吻合）（{{ preview.highConfidenceManual.totalEntries }}）
        </button>
      </div>

      <!-- Tab 1: Historical Cleanup -->
      <div v-if="activeTab === 'hwm'" class="space-y-3" data-test="backlog-panel-hwm">
        <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-bg/60 px-3 py-2.5 text-xs">
          <div class="space-y-1">
            <div>
              将忽略历史旧账 <strong>{{ selectedHwmHistoricalCount }}</strong> / {{ preview.hwmCleanup.totalHistoricalEntries }} 条（涉及 {{ selectedHwmCreatorIds.length }} / {{ preview.hwmCleanup.creatorsCount }} 位博主），
              安全保留 <strong class="text-emerald-700 dark:text-emerald-300">{{ preview.hwmCleanup.totalPreservedNewEntries }}</strong> 条真新更。
            </div>
            <div v-if="preview.hwmCleanup.hwmAlreadyIgnoredCount > 0" class="text-muted">
              当前已有 {{ preview.hwmCleanup.hwmAlreadyIgnoredCount }} 条历史旧账处于一键清理状态，可随时一键撤销（不影响您的手工忽略条目）。
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button
              v-if="preview.hwmCleanup.hwmAlreadyIgnoredCount > 0"
              type="button"
              class="btn-ghost text-xs"
              :disabled="loading || working"
              data-test="backlog-hwm-restore-btn"
              @click="$emit('restore-hwm')"
            >
              撤销全部历史清理（{{ preview.hwmCleanup.hwmAlreadyIgnoredCount }}）
            </button>
            <button
              type="button"
              class="btn-primary text-xs"
              :disabled="loading || working || selectedHwmCreatorIds.length === 0"
              data-test="backlog-hwm-execute-btn"
              @click="$emit('execute-hwm', selectedHwmCreators)"
            >
              一键清理所选历史旧账（{{ selectedHwmHistoricalCount }}）
            </button>
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <input
            v-model="backlogHwmSearch"
            type="search"
            placeholder="搜索博主名或历史样例标题..."
            class="w-60 rounded-lg border border-border bg-bg px-2.5 py-1 text-xs"
            data-test="backlog-hwm-search"
          />
          <div class="flex items-center gap-2">
            <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="working" @click="setAllHwmSelection(true)">
              全选待清博主
            </button>
            <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="working" @click="setAllHwmSelection(false)">
              全部取消
            </button>
          </div>
        </div>

        <div class="max-h-96 overflow-auto rounded-lg border border-border">
          <table class="w-full border-collapse text-left text-xs">
            <thead class="sticky top-0 bg-surface text-muted">
              <tr class="border-b border-border">
                <th class="px-3 py-2">选</th>
                <th class="px-3 py-2">博主</th>
                <th class="px-3 py-2">已收最新期号</th>
                <th class="px-3 py-2">待清历史旧账</th>
                <th class="px-3 py-2">保留真新更</th>
                <th class="px-3 py-2">历史样例（最多 3 条）</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="filteredBacklogHwmCreators.length === 0">
                <td colspan="6" class="px-3 py-6 text-center text-muted">
                  当前没有可批量清理的历史旧账博主。
                </td>
              </tr>
              <tr
                v-for="creator in filteredBacklogHwmCreators"
                :key="creator.creatorId"
                class="border-b border-border/60 last:border-b-0"
                :data-test="`backlog-hwm-row-${creator.creatorId}`"
              >
                <td class="px-3 py-2">
                  <input
                    type="checkbox"
                    :checked="Boolean(globalHwmChecked[creator.creatorId])"
                    :disabled="working || creator.historicalCount === 0"
                    :data-test="`backlog-hwm-check-${creator.creatorId}`"
                    @change="globalHwmChecked[creator.creatorId] = ($event.target as HTMLInputElement).checked"
                  />
                </td>
                <td class="whitespace-nowrap px-3 py-2">
                  <div class="font-medium">{{ creator.creatorName }}</div>
                  <div class="text-[0.68rem] text-muted">本地 {{ creator.localWorkCount }} 套</div>
                </td>
                <td class="whitespace-nowrap px-3 py-2 font-mono">
                  {{ creator.reliableHighWaterMark !== null ? `NO.${creator.reliableHighWaterMark}` : '—' }}
                </td>
                <td class="whitespace-nowrap px-3 py-2">
                  <span class="font-semibold text-amber-700 dark:text-amber-300">{{ creator.historicalCount }}</span>
                  <span v-if="(creator.hwmAlreadyIgnoredCount ?? 0) > 0" class="ml-1 text-[0.68rem] text-muted">
                    （已清 {{ creator.hwmAlreadyIgnoredCount }}）
                  </span>
                </td>
                <td class="whitespace-nowrap px-3 py-2 font-semibold text-emerald-700 dark:text-emerald-300">
                  {{ creator.preservedNewCount }}
                </td>
                <td class="px-3 py-2 text-[0.7rem] text-muted">
                  <div v-if="creator.sampleHistoricalTitles.length === 0">—</div>
                  <div v-for="(sample, sIdx) in creator.sampleHistoricalTitles" :key="sIdx" class="max-w-md truncate">
                    {{ sample }}
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Tab 2: Global Exact Confirmation -->
      <div v-else-if="activeTab === 'tier0'" class="space-y-3" data-test="backlog-panel-tier0">
        <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs">
          <div class="space-y-1">
            <div class="font-semibold text-amber-800 dark:text-amber-200">
              涉及 {{ selectedTier0Creators.length }} / {{ preview.tier0Confirm.creatorsCount }} 位博主，
              共精确命中 {{ selectedTier0TotalEntries }} / {{ preview.tier0Confirm.totalConfirmableEntries }} 条本地唯一在线作品
            </div>
            <div class="text-amber-700 dark:text-amber-300">
              按博主分批核销，并同步协同迁移 {{ selectedTier0CoMigrationCount }} 条旧来源（如 Costuan）已收记录，原有收录不回退。
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="working" @click="setAllTier0Selection(true)">
              全选
            </button>
            <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="working" @click="setAllTier0Selection(false)">
              全不选
            </button>
            <button
              type="button"
              class="btn-primary text-xs"
              :disabled="loading || working || selectedTier0Creators.length === 0"
              data-test="backlog-tier0-execute-btn"
              @click="$emit('execute-tier0', selectedTier0Creators)"
            >
              分批核销所选（{{ selectedTier0TotalEntries }}）
            </button>
          </div>
        </div>

        <div class="max-h-96 overflow-auto rounded-lg border border-border">
          <table class="w-full border-collapse text-left text-xs">
            <thead class="sticky top-0 bg-surface text-muted">
              <tr class="border-b border-border">
                <th class="px-3 py-2">选</th>
                <th class="px-3 py-2">博主</th>
                <th class="px-3 py-2">精确命中可核销</th>
                <th class="px-3 py-2">协同迁移既有来源记录</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="preview.tier0Confirm.creators.length === 0">
                <td colspan="4" class="px-3 py-6 text-center text-muted">当前没有待核销的精确命中旧图。</td>
              </tr>
              <tr
                v-for="creator in preview.tier0Confirm.creators"
                :key="creator.creatorId"
                class="border-b border-border/60 last:border-b-0"
                :data-test="`backlog-tier0-row-${creator.creatorId}`"
              >
                <td class="px-3 py-2">
                  <input
                    type="checkbox"
                    :checked="Boolean(globalTier0Checked[creator.creatorId])"
                    :disabled="working"
                    :data-test="`backlog-tier0-check-${creator.creatorId}`"
                    @change="globalTier0Checked[creator.creatorId] = ($event.target as HTMLInputElement).checked"
                  />
                </td>
                <td class="px-3 py-2 font-medium">{{ creator.creatorName }}</td>
                <td class="px-3 py-2 font-semibold text-emerald-700 dark:text-emerald-300">{{ creator.confirmableCount }} 条</td>
                <td class="px-3 py-2 text-muted">
                  {{ creator.coMigrationCount > 0 ? `${creator.coMigrationCount} 条` : '0' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Tab 3: Double-Corroborated High-Confidence Manual Review (STRICTLY unchecked by default!) -->
      <div v-else class="space-y-3" data-test="backlog-panel-manual">
        <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-bg/60 px-3 py-2.5 text-xs">
          <div class="space-y-1">
            <div class="font-semibold">
              涉及 {{ preview.highConfidenceManual.creatorsCount }} 位博主，共 {{ preview.highConfidenceManual.totalEntries }} 条图数+体积双吻合无冲突唯一候选（严格默认全不勾选，已手动勾选 {{ selectedGlobalManualCount }} 条）
            </div>
            <div v-if="selectedGlobalManualCoMigrationCount > 0" class="text-amber-700 dark:text-amber-300">
              本次已选归属将同步协同迁移 {{ selectedGlobalManualCoMigrationCount }} 条既有来源已收记录（零回退）。
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="btn-ghost px-2 py-1 text-xs"
              :disabled="working || filteredGlobalManualEntryIds.length === 0"
              data-test="backlog-manual-select-filtered-btn"
              @click="selectFilteredGlobalManual"
            >
              勾选当前筛选全部（{{ filteredGlobalManualEntryIds.length }}）
            </button>
            <button
              type="button"
              class="btn-ghost px-2 py-1 text-xs"
              :disabled="working || selectedGlobalManualCount === 0"
              data-test="backlog-manual-clear-btn"
              @click="clearGlobalManualSelection"
            >
              取消勾选
            </button>
            <button
              type="button"
              class="btn-primary text-xs"
              :disabled="loading || working || selectedGlobalManualCount === 0"
              data-test="backlog-manual-execute-btn"
              @click="$emit('execute-manual', selectedGlobalManualByCreator)"
            >
              分批确认已选（{{ selectedGlobalManualCount }}）
            </button>
          </div>
        </div>

        <div class="flex items-center gap-2">
          <input
            v-model="backlogManualSearch"
            type="search"
            placeholder="搜索博主名 / 上游标题 / 本地作品标题..."
            class="w-72 rounded-lg border border-border bg-bg px-2.5 py-1 text-xs"
            data-test="backlog-manual-search"
          />
        </div>

        <div class="max-h-96 space-y-3 overflow-auto rounded-lg border border-border p-3">
          <div v-if="filteredGlobalManualCreators.length === 0" class="py-6 text-center text-xs text-muted">
            当前筛选条件下没有图数+体积双吻合的唯一人工核对候选。
          </div>
          <div
            v-for="group in filteredGlobalManualCreators"
            :key="group.creatorId"
            class="space-y-1.5 rounded-lg border border-border/80 bg-bg/40 p-2.5"
            :data-test="`backlog-manual-group-${group.creatorId}`"
          >
            <div class="flex items-center justify-between text-xs font-semibold">
              <span>{{ group.creatorName }}</span>
              <span class="text-muted">{{ group.entries.length }} 条</span>
            </div>
            <div
              v-for="entry in group.entries"
              :key="entry.entryId"
              class="flex flex-wrap items-start justify-between gap-2 rounded border border-border/60 bg-bg/60 px-2.5 py-2 text-xs"
              :data-test="`backlog-manual-row-${entry.entryId}`"
            >
              <div class="flex min-w-0 flex-1 items-start gap-2">
                <input
                  type="checkbox"
                  class="mt-0.5"
                  :checked="Boolean(globalManualChecked[entry.entryId])"
                  :disabled="working"
                  :data-test="`backlog-manual-check-${entry.entryId}`"
                  @change="globalManualChecked[entry.entryId] = ($event.target as HTMLInputElement).checked"
                />
                <div class="min-w-0 flex-1 space-y-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span v-if="entry.sourceOrderLabel" class="rounded bg-surface-hover px-1.5 py-0.5 font-mono font-semibold">
                      {{ entry.sourceOrderLabel }}
                    </span>
                    <span class="font-medium">{{ entry.cleanTitle }}</span>
                    <span v-if="formatUpstreamMediaBadge(entry)" class="text-muted">
                      [{{ formatUpstreamMediaBadge(entry) }}]
                    </span>
                  </div>
                  <div class="flex flex-wrap items-center gap-1.5 text-[0.7rem] text-muted">
                    <span>→ 本地作品 #{{ entry.workId }}：{{ entry.workTitle }}</span>
                    <span class="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-foreground/80">
                      本地 {{ formatLocalMediaBadge(entry) }}
                    </span>
                    <span class="rounded bg-emerald-500/15 px-1.5 py-0.5 font-semibold text-emerald-700 dark:text-emerald-300">
                      媒体数+体积双吻合
                    </span>
                    <span
                      v-if="entry.legacyCostuanCoMigrationCount > 0"
                      class="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300"
                    >
                      协同迁移 {{ entry.legacyCostuanCoMigrationCount }} 条旧覆盖
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div v-else class="space-y-3 py-8 text-center text-xs text-muted" data-test="backlog-empty-state">
      <p class="m-0">
        {{ error ? '全库旧账预览加载失败，请查看上方错误提示后重试。' : '暂未加载全库旧账预览，可点击下方按钮刷新。' }}
      </p>
      <button
        type="button"
        class="btn-primary text-xs"
        :disabled="loading || working"
        data-test="backlog-retry-preview-btn"
        @click="$emit('refresh')"
      >
        重新加载预览
      </button>
    </div>
  </UpstreamModalShell>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import type {
  BacklogPreviewHwmCreator,
  BacklogPreviewTier0Creator,
  UpstreamBacklogPreviewResult,
  UpstreamSourceSummary
} from '../../api/upstream-radar';
import { formatLocalMediaBadge, formatUpstreamMediaBadge } from '../../utils/upstream-radar-formatters';
import UpstreamModalShell from './UpstreamModalShell.vue';

export interface SelectedGlobalManualGroup {
  creatorId: number;
  creatorName: string;
  entries: Array<{ entryId: number; localWorkId: number; coMigrationCount: number }>;
}

const props = withDefaults(
  defineProps<{
    open: boolean;
    sources?: UpstreamSourceSummary[];
    selectedSource?: string;
    preview: UpstreamBacklogPreviewResult | null;
    loading: boolean;
    working: boolean;
    progressText: string;
    error?: string;
    notice?: string;
  }>(),
  {
    sources: () => [],
    selectedSource: ''
  }
);

defineEmits<{
  (e: 'close'): void;
  (e: 'refresh'): void;
  (e: 'change-source', source: string): void;
  (e: 'execute-hwm', creators: BacklogPreviewHwmCreator[]): void;
  (e: 'restore-hwm'): void;
  (e: 'execute-tier0', creators: BacklogPreviewTier0Creator[]): void;
  (e: 'execute-manual', groups: SelectedGlobalManualGroup[]): void;
}>();

const activeTab = ref<'hwm' | 'tier0' | 'manual'>('hwm');
const backlogHwmSearch = ref('');
const backlogManualSearch = ref('');
const globalHwmChecked = reactive<Record<number, boolean>>({});
const globalTier0Checked = reactive<Record<number, boolean>>({});
// Guardrail: STRICTLY empty / unchecked by default for all double-corroborated manual candidates
const globalManualChecked = reactive<Record<number, boolean>>({});

watch(
  () => props.selectedSource,
  () => {
    activeTab.value = 'hwm';
    backlogHwmSearch.value = '';
    backlogManualSearch.value = '';
  }
);

watch(
  () => props.preview,
  (preview) => {
    for (const k of Object.keys(globalHwmChecked)) delete globalHwmChecked[Number(k)];
    for (const k of Object.keys(globalTier0Checked)) delete globalTier0Checked[Number(k)];
    for (const k of Object.keys(globalManualChecked)) delete globalManualChecked[Number(k)];
    if (!preview) return;
    for (const c of preview.hwmCleanup.creators) {
      if (c.historicalCount > 0) {
        globalHwmChecked[c.creatorId] = true;
      }
    }
    for (const c of preview.tier0Confirm.creators) {
      globalTier0Checked[c.creatorId] = true;
    }
  },
  { immediate: true }
);

const filteredBacklogHwmCreators = computed(() => {
  const list = props.preview?.hwmCleanup.creators ?? [];
  const query = backlogHwmSearch.value.trim().toLowerCase();
  if (!query) return list;
  return list.filter((c) => `${c.creatorName} ${c.sampleHistoricalTitles.join(' ')}`.toLowerCase().includes(query));
});

const selectedHwmCreators = computed(() =>
  (props.preview?.hwmCleanup.creators ?? []).filter((c) => c.historicalCount > 0 && Boolean(globalHwmChecked[c.creatorId]))
);
const selectedHwmCreatorIds = computed(() => selectedHwmCreators.value.map((c) => c.creatorId));
const selectedHwmHistoricalCount = computed(() =>
  selectedHwmCreators.value.reduce((acc, c) => acc + c.historicalCount, 0)
);

const selectedTier0Creators = computed(() =>
  (props.preview?.tier0Confirm.creators ?? []).filter((c) => Boolean(globalTier0Checked[c.creatorId]))
);
const selectedTier0TotalEntries = computed(() =>
  selectedTier0Creators.value.reduce((acc, c) => acc + c.confirmableCount, 0)
);
const selectedTier0CoMigrationCount = computed(() =>
  selectedTier0Creators.value.reduce((acc, c) => acc + c.coMigrationCount, 0)
);

const filteredGlobalManualCreators = computed(() => {
  const groups = props.preview?.highConfidenceManual.creators ?? [];
  const query = backlogManualSearch.value.trim().toLowerCase();
  if (!query) return groups;
  const matched: typeof groups = [];
  for (const group of groups) {
    if (group.creatorName.toLowerCase().includes(query)) {
      matched.push(group);
      continue;
    }
    const entries = group.entries.filter((e) =>
      `${e.sourceOrderLabel ?? ''} ${e.cleanTitle} ${e.workTitle}`.toLowerCase().includes(query)
    );
    if (entries.length > 0) {
      matched.push({ ...group, entries });
    }
  }
  return matched;
});

const filteredGlobalManualEntryIds = computed(() =>
  filteredGlobalManualCreators.value.flatMap((g) => g.entries.map((e) => e.entryId))
);

const selectedGlobalManualByCreator = computed<SelectedGlobalManualGroup[]>(() => {
  const groups = props.preview?.highConfidenceManual.creators ?? [];
  const result: SelectedGlobalManualGroup[] = [];
  for (const g of groups) {
    const picked = g.entries
      .filter((e) => Boolean(globalManualChecked[e.entryId]))
      .map((e) => ({
        entryId: e.entryId,
        localWorkId: e.localWorkId,
        coMigrationCount: e.legacyCostuanCoMigrationCount
      }));
    if (picked.length > 0) {
      result.push({ creatorId: g.creatorId, creatorName: g.creatorName, entries: picked });
    }
  }
  return result;
});

const selectedGlobalManualCount = computed(() =>
  selectedGlobalManualByCreator.value.reduce((acc, g) => acc + g.entries.length, 0)
);

const selectedGlobalManualCoMigrationCount = computed(() =>
  selectedGlobalManualByCreator.value.reduce(
    (acc, g) => acc + g.entries.reduce((sum, e) => sum + e.coMigrationCount, 0),
    0
  )
);

function setAllHwmSelection(checked: boolean) {
  for (const c of props.preview?.hwmCleanup.creators ?? []) {
    if (c.historicalCount > 0) {
      globalHwmChecked[c.creatorId] = checked;
    }
  }
}

function setAllTier0Selection(checked: boolean) {
  for (const c of props.preview?.tier0Confirm.creators ?? []) {
    globalTier0Checked[c.creatorId] = checked;
  }
}

function selectFilteredGlobalManual() {
  for (const entryId of filteredGlobalManualEntryIds.value) {
    globalManualChecked[entryId] = true;
  }
}

function clearGlobalManualSelection() {
  for (const k of Object.keys(globalManualChecked)) delete globalManualChecked[Number(k)];
}
</script>
