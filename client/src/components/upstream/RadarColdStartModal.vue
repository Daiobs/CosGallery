<template>
  <UpstreamModalShell
    :open="open"
    title="绑定追更博主"
    subtitle="默认仅自动勾选本地已收录（>0 套）的 1:1 唯一精确命中；0 套名单、多候选歧义及反查模糊建议均保持未勾选，须由您手动确认。"
    :error="error"
    :notice="notice"
    :locked="busy"
    max-width-class="max-w-6xl"
    panel-test-id="cold-start-panel"
    close-test-id="close-cold-start-btn"
    @close="$emit('close')"
  >
    <template #header-actions>
      <select
        v-if="sources.length > 1"
        :value="selectedSource"
        class="rounded border border-border bg-bg px-2 py-1 text-xs"
        aria-label="选择要扫描绑定的上游来源"
        :disabled="busy"
        data-test="cold-start-source-select"
        @change="$emit('change-source', ($event.target as HTMLSelectElement).value)"
      >
        <option v-for="src in sources" :key="src.source" :value="src.source">
          {{ src.displayName || src.source }}（{{ src.source }}{{ src.mirrorDomains.length > 0 ? '' : ' · 未配域名' }}）
        </option>
      </select>
      <button type="button" class="btn-ghost text-xs" :disabled="busy || scanningIndex" @click="$emit('scan')">
        {{ scanningIndex ? '拉取目录索引中...' : '重新扫描索引' }}
      </button>
    </template>

    <div v-if="scanningIndex && !preview" class="py-10 text-center text-xs text-muted">
      正在拉取上游合集目录并匹配本地规范博主...
    </div>

    <div v-else-if="preview" class="space-y-3">
      <!-- Non-blocking read-only truncation notice (§9.1b + M-07) -->
      <div
        v-if="truncationWarningText"
        class="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        role="status"
        data-test="cold-start-truncation-notice"
      >
        {{ truncationWarningText }}
      </div>

      <!-- Wizard Mode Tabs & Commit Bar -->
      <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg/60 px-3 py-2 text-xs">
        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="rounded-md px-2.5 py-1 font-semibold"
            :class="coldStartTab === 'upstream' ? 'bg-accent/15 text-accent' : 'text-muted hover:bg-surface-hover'"
            data-test="cold-start-tab-upstream"
            @click="coldStartTab = 'upstream'"
          >
            上游合集视角（{{ preview.totalIndexPosts }}）
          </button>
          <button
            type="button"
            class="rounded-md px-2.5 py-1 font-semibold"
            :class="coldStartTab === 'reverse' ? 'bg-accent/15 text-accent' : 'text-muted hover:bg-surface-hover'"
            data-test="cold-start-tab-reverse"
            @click="coldStartTab = 'reverse'"
          >
            本地已收反查（未绑 {{ preview.unboundOwnedCreatorsCount ?? unboundOwnedCreatorsList.length }} / 共 {{ preview.totalOwnedCreators ?? 0 }}）
          </button>
        </div>
        <button
          type="button"
          class="btn-primary text-xs"
          :disabled="busy || scanningIndex || selectedColdStartCount === 0"
          data-test="commit-cold-start-btn"
          @click="commitSelections"
        >
          确认绑定所选 {{ selectedColdStartCount }} 位博主
        </button>
      </div>

      <!-- Tab 1: Upstream Collection Index View -->
      <template v-if="coldStartTab === 'upstream'">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
          <span>
            共拉取 <strong>{{ preview.totalIndexPosts }}</strong> 篇（{{ preview.pagesFetched }} 次请求，域：{{ preview.resolvedDomain }}）｜
            已收精确 <strong>{{ preview.exactUniqueOwnedCount ?? preview.exactUniqueCount }}</strong> ｜
            名单0套精确 <strong>{{ preview.exactUniqueRosterOnlyCount ?? 0 }}</strong> ｜
            歧义 <strong>{{ preview.ambiguousCount }}</strong> ｜
            未命中 <strong>{{ preview.unmatchedCount }}</strong> ｜
            已绑定 <strong>{{ preview.alreadyBoundCount }}</strong>
          </span>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <input
            v-model="coldStartSearch"
            type="search"
            placeholder="搜索上游标题 / 博主名 / 编号..."
            class="w-56 rounded-lg border border-border bg-bg px-2.5 py-1 text-xs"
            data-test="cold-start-search-input"
          />
          <button
            v-for="pill in coldStartFilterPills"
            :key="pill.key"
            type="button"
            class="rounded-full border px-2.5 py-0.5 text-xs"
            :class="coldStartFilter === pill.key ? 'border-accent bg-accent/10 font-semibold text-accent' : 'border-border text-muted hover:bg-surface-hover'"
            @click="coldStartFilter = pill.key"
          >
            {{ pill.label }}（{{ pill.count }}）
          </button>
        </div>

        <div class="max-h-96 overflow-auto rounded-lg border border-border">
          <table class="w-full border-collapse text-left text-xs">
            <thead class="sticky top-0 bg-surface text-muted">
              <tr class="border-b border-border">
                <th class="px-3 py-2">选</th>
                <th class="px-3 py-2">状态</th>
                <th class="px-3 py-2">上游合集标题</th>
                <th class="px-3 py-2">提取名 / 别名</th>
                <th class="px-3 py-2">绑定目标规范博主</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="filteredColdStartItems.length === 0">
                <td colspan="5" class="px-3 py-6 text-center text-muted">当前筛选条件下没有上游合集。</td>
              </tr>
              <tr
                v-for="item in pagedColdStartItems"
                :key="item.wpPostId"
                class="border-b border-border/60 last:border-b-0"
              >
                <td class="px-3 py-2">
                  <input
                    v-if="!item.alreadyBound"
                    type="checkbox"
                    :checked="Boolean(coldStartChecked[item.wpPostId])"
                    :disabled="!coldStartCreatorSelection[item.wpPostId]"
                    @change="toggleColdStartRow(item.wpPostId, ($event.target as HTMLInputElement).checked)"
                  />
                  <span v-else class="text-muted">—</span>
                </td>
                <td class="whitespace-nowrap px-3 py-2">
                  <span
                    v-if="item.confidence === 'exact_unique' && !item.isRosterOnly"
                    class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300"
                  >
                    精确 1:1
                  </span>
                  <span
                    v-else-if="item.confidence === 'exact_unique' && item.isRosterOnly"
                    class="rounded bg-slate-500/15 px-1.5 py-0.5 text-muted"
                  >
                    仅在名单(0套)
                  </span>
                  <span v-else-if="item.confidence === 'ambiguous'" class="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                    多候选歧义
                  </span>
                  <span v-else-if="item.confidence === 'already_bound'" class="rounded bg-surface-hover px-1.5 py-0.5 text-muted">
                    已绑定
                  </span>
                  <span v-else class="rounded bg-surface-hover px-1.5 py-0.5 text-muted">未命中</span>
                </td>
                <td class="px-3 py-2">
                  <div class="font-medium">{{ item.title }}</div>
                  <div class="text-[0.7rem] text-muted">{{ item.sourceCollectionId }}</div>
                </td>
                <td class="px-3 py-2">
                  <div>{{ item.primaryName }}</div>
                  <div v-if="item.aliases.length" class="text-[0.7rem] text-muted">别名：{{ item.aliases.join(' / ') }}</div>
                </td>
                <td class="px-3 py-2">
                  <span v-if="item.alreadyBound" class="text-muted">{{ item.boundCreatorName }}</span>
                  <select
                    v-else-if="item.candidates.length > 0"
                    class="rounded border border-border bg-bg px-2 py-1 text-xs"
                    :value="coldStartCreatorSelection[item.wpPostId] ?? ''"
                    @change="selectColdStartCreator(item.wpPostId, Number(($event.target as HTMLSelectElement).value) || null)"
                  >
                    <option value="">-- 请选择博主 --</option>
                    <option v-for="cand in item.candidates" :key="cand.creatorId" :value="cand.creatorId">
                      {{ cand.canonicalName }}（本地 {{ cand.localWorkCount }} 套 · {{ cand.matchedBy === 'alias' ? '别名命中' : '主名命中' }}）
                    </option>
                  </select>
                  <span v-else class="text-muted">暂无本地匹配</span>
                  <div
                    v-if="item.otherBoundSources && item.otherBoundSources.length > 0"
                    class="mt-0.5 text-[0.68rem] text-sky-700 dark:text-sky-300"
                    :data-test="`cold-start-other-sources-${item.wpPostId}`"
                  >
                    已有其他上游：{{ item.otherBoundSources.join(' / ') }}
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div
          v-if="filteredColdStartItems.length > coldStartPageSize"
          class="flex items-center justify-between text-xs text-muted"
        >
          <span>共 {{ filteredColdStartItems.length }} 项（当前第 {{ coldStartPage }} / {{ coldStartTotalPages }} 页）</span>
          <div class="flex items-center gap-2">
            <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="coldStartPage <= 1" @click="coldStartPage -= 1">上一页</button>
            <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="coldStartPage >= coldStartTotalPages" @click="coldStartPage += 1">下一页</button>
          </div>
        </div>
      </template>

      <!-- Tab 2: Local Owned Creators Reverse Lookup + Fuzzy Suggestions -->
      <template v-else>
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-muted" data-test="reverse-lookup-summary">
          <span>
            本地已收博主共 <strong>{{ preview.totalOwnedCreators ?? 0 }}</strong> 位｜
            已绑定 <strong>{{ preview.boundOwnedCreatorsCount ?? 0 }}</strong> 位｜
            尚未绑定 <strong>{{ preview.unboundOwnedCreatorsCount ?? unboundOwnedCreatorsList.length }}</strong> 位｜
            模糊建议命中 <strong>{{ preview.unboundOwnedWithSuggestionsCount ?? 0 }}</strong> 位（绝不自动勾选，需人工核对后确认）
          </span>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <input
            v-model="reverseSearch"
            type="search"
            placeholder="搜索本地已收博主名 / 别名..."
            class="w-56 rounded-lg border border-border bg-bg px-2.5 py-1 text-xs"
            data-test="reverse-lookup-search-input"
          />
          <button
            type="button"
            class="rounded-full border px-2.5 py-0.5 text-xs"
            :class="reverseFilter === 'with_suggestions' ? 'border-accent bg-accent/10 font-semibold text-accent' : 'border-border text-muted hover:bg-surface-hover'"
            data-test="reverse-filter-suggested"
            @click="reverseFilter = 'with_suggestions'"
          >
            有模糊建议（{{ unboundOwnedWithSuggestionsList.length }}）
          </button>
          <button
            type="button"
            class="rounded-full border px-2.5 py-0.5 text-xs"
            :class="reverseFilter === 'all' ? 'border-accent bg-accent/10 font-semibold text-accent' : 'border-border text-muted hover:bg-surface-hover'"
            data-test="reverse-filter-all"
            @click="reverseFilter = 'all'"
          >
            全部未绑（{{ unboundOwnedCreatorsList.length }}）
          </button>
          <button
            type="button"
            class="rounded-full border px-2.5 py-0.5 text-xs"
            :class="reverseFilter === 'no_suggestions' ? 'border-accent bg-accent/10 font-semibold text-accent' : 'border-border text-muted hover:bg-surface-hover'"
            data-test="reverse-filter-none"
            @click="reverseFilter = 'no_suggestions'"
          >
            暂无候选（{{ unboundOwnedCreatorsList.length - unboundOwnedWithSuggestionsList.length }}）
          </button>
          <label
            v-if="reverseHasAnyOtherSourceCount > 0"
            class="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-sky-500/35 bg-sky-500/5 px-2.5 py-0.5 text-xs text-sky-800 dark:text-sky-200"
          >
            <input v-model="onlyWithoutAnyUpstream" type="checkbox" data-test="reverse-filter-no-upstream" />
            <span>仅看无任何上游（{{ reverseWithoutAnyUpstreamCount }}）</span>
          </label>
        </div>

        <div class="max-h-96 overflow-auto rounded-lg border border-border" data-test="reverse-lookup-table">
          <table class="w-full border-collapse text-left text-xs">
            <thead class="sticky top-0 bg-surface text-muted">
              <tr class="border-b border-border">
                <th class="px-3 py-2">选</th>
                <th class="px-3 py-2">本地已收规范博主</th>
                <th class="px-3 py-2">最佳模糊建议</th>
                <th class="px-3 py-2">选择要绑定的上游合集</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="filteredReverseCreators.length === 0">
                <td colspan="4" class="px-3 py-6 text-center text-muted">当前筛选条件下没有未绑定的本地已收博主。</td>
              </tr>
              <tr
                v-for="creator in filteredReverseCreators"
                :key="creator.creatorId"
                class="border-b border-border/60 last:border-b-0"
                :data-test="`reverse-creator-row-${creator.creatorId}`"
              >
                <td class="px-3 py-2">
                  <input
                    type="checkbox"
                    :checked="Boolean(reverseChecked[creator.creatorId])"
                    :disabled="!reversePostSelection[creator.creatorId]"
                    :data-test="`reverse-check-${creator.creatorId}`"
                    @change="toggleReverseRow(creator.creatorId, ($event.target as HTMLInputElement).checked)"
                  />
                </td>
                <td class="px-3 py-2">
                  <div class="flex flex-wrap items-center gap-1.5 font-medium">
                    <span>{{ creator.canonicalName }}</span>
                    <span class="rounded bg-surface-hover px-1.5 py-0.5 text-[0.68rem] text-muted">
                      本地 {{ creator.localWorkCount }} 套
                    </span>
                    <span
                      v-if="creator.otherBoundSources && creator.otherBoundSources.length > 0"
                      class="rounded bg-sky-500/15 px-1.5 py-0.5 text-[0.66rem] font-medium text-sky-700 dark:text-sky-300"
                      :data-test="`reverse-other-sources-${creator.creatorId}`"
                    >
                      已有其他上游：{{ creator.otherBoundSources.join(' / ') }}
                    </span>
                  </div>
                  <div v-if="creator.aliases.length" class="mt-0.5 text-[0.7rem] text-muted">
                    别名：{{ creator.aliases.join(' / ') }}
                  </div>
                </td>
                <td class="px-3 py-2">
                  <template v-if="creator.suggestions.length > 0">
                    <span
                      class="rounded px-1.5 py-0.5 text-[0.7rem]"
                      :class="
                        creator.suggestions[0]!.matchKind === 'exact_unique' || creator.suggestions[0]!.matchKind === 'compact_exact'
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                      "
                    >
                      {{ creator.suggestions[0]!.reason }}
                    </span>
                    <div class="mt-0.5 text-[0.7rem] text-muted">
                      {{ creator.suggestions[0]!.primaryName }}（{{ creator.suggestions[0]!.sourceCollectionId }}）
                    </div>
                  </template>
                  <span v-else class="text-muted">上游暂无相近标题</span>
                </td>
                <td class="px-3 py-2">
                  <select
                    class="max-w-xs rounded border border-border bg-bg px-2 py-1 text-xs"
                    :value="reversePostSelection[creator.creatorId] ?? ''"
                    :data-test="`reverse-select-${creator.creatorId}`"
                    @change="selectReversePost(creator.creatorId, Number(($event.target as HTMLSelectElement).value) || null)"
                  >
                    <option value="">-- 请选择上游合集 --</option>
                    <optgroup v-if="creator.suggestions.length > 0" label="模糊推荐候选">
                      <option v-for="sug in creator.suggestions" :key="`sug-${sug.wpPostId}`" :value="sug.wpPostId">
                        [{{ Math.round(sug.score * 100) }}%] {{ sug.primaryName }} · {{ sug.title }}（{{ sug.sourceCollectionId }}）
                      </option>
                    </optgroup>
                    <optgroup v-if="unboundUpstreamPostsList.length > 0" label="全部未绑定上游合集">
                      <option
                        v-for="up in unboundUpstreamPostsList"
                        :key="`all-${up.wpPostId}`"
                        :value="up.wpPostId"
                      >
                        {{ up.primaryName }} · {{ up.sourceCollectionId }}
                      </option>
                    </optgroup>
                  </select>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </div>

    <div v-else class="space-y-3 py-10 text-center text-xs text-muted" data-test="cold-start-empty-state">
      <p class="m-0">
        {{ error ? '上游合集目录索引加载失败，请根据上方错误提示检查镜像配置后重试。' : '尚未拉取上游合集目录索引，请点击下方按钮开始扫描。' }}
      </p>
      <button
        type="button"
        class="btn-primary text-xs"
        :disabled="busy"
        data-test="cold-start-retry-scan-btn"
        @click="$emit('scan')"
      >
        重新扫描索引
      </button>
    </div>
  </UpstreamModalShell>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import type {
  ColdStartBindingCandidate,
  ColdStartPreviewResult,
  UnboundOwnedCreatorItem,
  UpstreamSourceSummary
} from '../../api/upstream-radar';
import UpstreamModalShell from './UpstreamModalShell.vue';

export interface ColdStartBindingSubmission {
  wpPostId: number;
  creatorId: number;
  collectionTitle: string;
  declaredWorkCount: number | null;
  categories: number[];
}

const props = withDefaults(
  defineProps<{
    open: boolean;
    sources?: UpstreamSourceSummary[];
    selectedSource?: string;
    preview: ColdStartPreviewResult | null;
    scanningIndex: boolean;
    busy: boolean;
    error?: string;
    notice?: string;
  }>(),
  {
    sources: () => [],
    selectedSource: ''
  }
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'scan'): void;
  (e: 'change-source', source: string): void;
  (e: 'commit', bindings: ColdStartBindingSubmission[], source?: string): void;
}>();

const coldStartTab = ref<'upstream' | 'reverse'>('upstream');
const coldStartFilter = ref<'all' | 'exact_owned' | 'exact_roster' | 'ambiguous' | 'unmatched' | 'already_bound'>('all');
const coldStartSearch = ref('');
const coldStartPage = ref(1);
const coldStartPageSize = 50;
const reverseFilter = ref<'with_suggestions' | 'all' | 'no_suggestions'>('with_suggestions');
const reverseSearch = ref('');
const onlyWithoutAnyUpstream = ref(false);

const coldStartChecked = reactive<Record<number, boolean>>({});
const coldStartCreatorSelection = reactive<Record<number, number | null>>({});
const reverseChecked = reactive<Record<number, boolean>>({});
const reversePostSelection = reactive<Record<number, number | null>>({});

const truncationWarningText = computed(() => {
  const p = props.preview;
  if (!p) return '';
  const unmatchedSlugs = Array.isArray(p.unmatchedCategorySlugs)
    ? p.unmatchedCategorySlugs.filter((slug) => typeof slug === 'string' && slug.trim().length > 0)
    : [];
  if (!p.indexTruncated && !p.categoriesTruncated && unmatchedSlugs.length === 0) return '';
  const parts: string[] = [];
  if (p.indexTruncated) {
    const reported =
      typeof p.reportedIndexTotalPages === 'number' && p.reportedIndexTotalPages > 0
        ? `（上游共报告 ${p.reportedIndexTotalPages} 页）`
        : '';
    parts.push(`合集目录在安全上限 10 页（最多 1,000 篇）处截断${reported}，较早发布的合集可能未出现在本次扫描结果中`);
  }
  if (p.categoriesTruncated) {
    const reportedCats =
      typeof p.reportedCategoryTotalPages === 'number' && p.reportedCategoryTotalPages > 0
        ? `（上游共报告 ${p.reportedCategoryTotalPages} 页）`
        : '';
    const unmatched = unmatchedSlugs.length > 0 ? `，未在前 5 页命中的分类：${unmatchedSlugs.join('、')}` : '';
    parts.push(`站点分类列表在安全上限 5 页（最多 500 个分类）处截断${reportedCats}${unmatched}`);
  } else if (unmatchedSlugs.length > 0) {
    parts.push(
      `部分已配置分类 Slug 未在站点分类列表中命中（${unmatchedSlugs.join('、')}），请核对站点分类设置以免遗漏合集`
    );
  }
  return `提示：${parts.join('；')}。当前已拉取条目仍可正常确认绑定。`;
});

watch(
  () => props.selectedSource,
  () => {
    coldStartTab.value = 'upstream';
    coldStartFilter.value = 'all';
    coldStartSearch.value = '';
    coldStartPage.value = 1;
    reverseFilter.value = 'with_suggestions';
    reverseSearch.value = '';
    onlyWithoutAnyUpstream.value = false;
  }
);

watch(
  () => props.preview,
  (result) => {
    for (const key of Object.keys(coldStartChecked)) delete coldStartChecked[Number(key)];
    for (const key of Object.keys(coldStartCreatorSelection)) delete coldStartCreatorSelection[Number(key)];
    for (const key of Object.keys(reverseChecked)) delete reverseChecked[Number(key)];
    for (const key of Object.keys(reversePostSelection)) delete reversePostSelection[Number(key)];
    if (!result) return;
    for (const item of result.items) {
      if (!item.alreadyBound) {
        coldStartCreatorSelection[item.wpPostId] = item.recommendedCreatorId;
        coldStartChecked[item.wpPostId] = item.defaultSelected;
      }
    }
    for (const creator of result.unboundOwnedCreators ?? []) {
      reversePostSelection[creator.creatorId] = creator.suggestions[0]?.wpPostId ?? null;
      // Guardrail: NEVER auto-check fuzzy reverse-lookup suggestions
      reverseChecked[creator.creatorId] = false;
    }
  },
  { immediate: true }
);

const coldStartFilterPills = computed(() => {
  const items = props.preview?.items ?? [];
  return [
    { key: 'all' as const, label: '全部', count: items.length },
    {
      key: 'exact_owned' as const,
      label: '已收精确 1:1',
      count: items.filter((i) => i.confidence === 'exact_unique' && !i.isRosterOnly).length
    },
    {
      key: 'exact_roster' as const,
      label: '0套名单精确',
      count: items.filter((i) => i.confidence === 'exact_unique' && i.isRosterOnly).length
    },
    { key: 'ambiguous' as const, label: '歧义', count: items.filter((i) => i.confidence === 'ambiguous').length },
    { key: 'unmatched' as const, label: '未命中', count: items.filter((i) => i.confidence === 'unmatched').length },
    { key: 'already_bound' as const, label: '已绑定', count: items.filter((i) => i.alreadyBound).length }
  ];
});

const filteredColdStartItems = computed<ColdStartBindingCandidate[]>(() => {
  const items = props.preview?.items ?? [];
  const query = coldStartSearch.value.trim().toLowerCase();
  return items.filter((item) => {
    if (coldStartFilter.value === 'exact_owned' && !(item.confidence === 'exact_unique' && !item.isRosterOnly)) return false;
    if (coldStartFilter.value === 'exact_roster' && !(item.confidence === 'exact_unique' && item.isRosterOnly)) return false;
    if (coldStartFilter.value === 'ambiguous' && item.confidence !== 'ambiguous') return false;
    if (coldStartFilter.value === 'unmatched' && item.confidence !== 'unmatched') return false;
    if (coldStartFilter.value === 'already_bound' && !item.alreadyBound) return false;
    if (query) {
      const hay = `${item.title} ${item.primaryName} ${item.aliases.join(' ')} ${item.sourceCollectionId} ${item.boundCreatorName ?? ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
});

const coldStartTotalPages = computed(() => Math.max(1, Math.ceil(filteredColdStartItems.value.length / coldStartPageSize)));
const pagedColdStartItems = computed(() => {
  const clampedPage = Math.min(Math.max(1, coldStartPage.value), coldStartTotalPages.value);
  const start = (clampedPage - 1) * coldStartPageSize;
  return filteredColdStartItems.value.slice(start, start + coldStartPageSize);
});

const unboundOwnedCreatorsList = computed<UnboundOwnedCreatorItem[]>(() => props.preview?.unboundOwnedCreators ?? []);
const unboundOwnedWithSuggestionsList = computed(() => unboundOwnedCreatorsList.value.filter((c) => c.suggestions.length > 0));
const unboundUpstreamPostsList = computed(() => (props.preview?.items ?? []).filter((item) => !item.alreadyBound));
const reverseHasAnyOtherSourceCount = computed(
  () => unboundOwnedCreatorsList.value.filter((c) => (c.otherBoundSources?.length ?? 0) > 0).length
);
const reverseWithoutAnyUpstreamCount = computed(
  () => unboundOwnedCreatorsList.value.filter((c) => (c.otherBoundSources?.length ?? 0) === 0).length
);

const filteredReverseCreators = computed(() => {
  const base =
    reverseFilter.value === 'with_suggestions'
      ? unboundOwnedWithSuggestionsList.value
      : reverseFilter.value === 'no_suggestions'
        ? unboundOwnedCreatorsList.value.filter((c) => c.suggestions.length === 0)
        : unboundOwnedCreatorsList.value;
  const scoped = onlyWithoutAnyUpstream.value
    ? base.filter((c) => (c.otherBoundSources?.length ?? 0) === 0)
    : base;
  const query = reverseSearch.value.trim().toLowerCase();
  if (!query) return scoped;
  return scoped.filter((c) => `${c.canonicalName} ${c.aliases.join(' ')}`.toLowerCase().includes(query));
});

const mergedColdStartBindings = computed<ColdStartBindingSubmission[]>(() => {
  if (!props.preview) return [];
  const itemByPostId = new Map(props.preview.items.map((item) => [item.wpPostId, item]));
  const result: ColdStartBindingSubmission[] = [];
  const usedPostIds = new Set<number>();

  for (const item of props.preview.items) {
    if (!item.alreadyBound && coldStartChecked[item.wpPostId] && coldStartCreatorSelection[item.wpPostId]) {
      usedPostIds.add(item.wpPostId);
      result.push({
        wpPostId: item.wpPostId,
        creatorId: coldStartCreatorSelection[item.wpPostId]!,
        collectionTitle: item.title,
        declaredWorkCount: item.declaredWorkCount,
        categories: item.categories
      });
    }
  }
  for (const creator of unboundOwnedCreatorsList.value) {
    const wpPostId = reversePostSelection[creator.creatorId];
    if (reverseChecked[creator.creatorId] && wpPostId && !usedPostIds.has(wpPostId)) {
      const post = itemByPostId.get(wpPostId);
      if (post && !post.alreadyBound) {
        usedPostIds.add(wpPostId);
        result.push({
          wpPostId: post.wpPostId,
          creatorId: creator.creatorId,
          collectionTitle: post.title,
          declaredWorkCount: post.declaredWorkCount,
          categories: post.categories
        });
      }
    }
  }
  return result;
});

const selectedColdStartCount = computed(() => mergedColdStartBindings.value.length);

watch([coldStartFilter, coldStartSearch], () => {
  coldStartPage.value = 1;
});

watch(coldStartTotalPages, (total) => {
  if (coldStartPage.value > total) {
    coldStartPage.value = total;
  }
});

function toggleColdStartRow(wpPostId: number, checked: boolean) {
  coldStartChecked[wpPostId] = checked;
}

function selectColdStartCreator(wpPostId: number, creatorId: number | null) {
  coldStartCreatorSelection[wpPostId] = creatorId;
  coldStartChecked[wpPostId] = Boolean(creatorId);
}

function toggleReverseRow(creatorId: number, checked: boolean) {
  reverseChecked[creatorId] = checked;
}

function selectReversePost(creatorId: number, wpPostId: number | null) {
  reversePostSelection[creatorId] = wpPostId;
  reverseChecked[creatorId] = Boolean(wpPostId);
}

function commitSelections() {
  if (!mergedColdStartBindings.value.length) return;
  emit('commit', mergedColdStartBindings.value, props.preview?.source || props.selectedSource || undefined);
}
</script>
