<template>
  <section class="resource-catalog" aria-label="资源目录" @keydown.esc="exportOpen = false; moreOpen = false">
    <header v-if="!payload">
      <h2>资源目录</h2>
    </header>
    <div ref="creatorPicker" class="creator-picker" aria-label="目录范围" @keydown.esc.stop.prevent="dismissCreatorSearch">
    <form class="creator-search" @submit.prevent="searchCreators">
      <label
        >规范博主名称或别名<input
          v-model="creatorQuery"
          type="search"
          enterkeyhint="search"
          placeholder="输入名称或别名，回车搜索"
          @input="dismissCreatorSearch"
          @compositionstart="creatorComposing = true"
          @compositionend="creatorComposing = false"
          @keydown.enter="creatorEnter" /></label>
      <button type="button" data-test="view-all" :aria-pressed="!creatorId && hasScope" :disabled="!creatorId && hasScope" @click="selectAll">全部博主</button>
    </form>
    <ul v-if="choices.length" class="choices" aria-label="博主搜索结果">
      <li
        v-for="choice in choices"
        :key="choice.id"
      >
        <button type="button" @click="selectCreator(choice.id)">
          {{ choice.canonicalName }}{{ choice.enabled ? '' : '（停用）' }}
          <small v-if="duplicateChoiceNames.has(choice.canonicalName)">身份 #{{ choice.id }}</small>
        </button>
      </li>
    </ul>
    <p v-if="searchNotice" role="status">{{ searchNotice }}</p>
    </div>
    <p v-if="creatorId" class="current-creator"><strong>当前博主：{{ payload?.creator?.canonicalName ?? `博主 #${creatorId}` }}</strong></p>
    <div class="catalog-toolbar">
    <template v-if="payload">
      <strong class="scope-count">完整目录 {{ payload.summary.totalWorks }} 套</strong>
      <div class="status-tags" aria-label="完整目录状态">
        <span v-for="tag in statusTags" :key="tag.value">{{ tag.label }} {{ tag.count }}</span>
        <span v-if="(payload.summary.unlinkedWorks ?? 0) > 0 || filters.source === 'unlinked'">未关联来源 {{ payload.summary.unlinkedWorks ?? '未知' }}</span>
      </div>
      <RouterLink v-if="payload.creator" :to="`/library/${payload.creator.id}`">查看图库</RouterLink>
      <div class="menu-anchor export-panel">
        <button :aria-expanded="exportOpen" aria-controls="resource-export" @click="exportOpen = !exportOpen; moreOpen = false">导出</button>
        <div v-show="exportOpen" id="resource-export" class="menu exports">
          <label>范围<select v-model="scope" data-test="export-scope" :disabled="busy">
            <option value="all">{{ payload.creator ? '当前博主完整目录' : '全库完整目录' }}（全部分页）</option>
            <option value="filtered">当前筛选结果（全部分页）</option>
          </select></label>
          <button :disabled="exportDisabled" @click="exportAll('copy')">复制目录</button>
          <button :disabled="exportDisabled" @click="exportAll('txt')">导出 TXT</button>
          <button :disabled="exportDisabled" aria-describedby="csv-export-note" @click="exportAll('csv')">导出 CSV</button>
          <p id="csv-export-note" class="hint">CSV 会附带同版本 metadata.json，请保留两份文件。</p>
        </div>
      </div>
      <div class="menu-anchor"><button :aria-expanded="moreOpen" aria-controls="resource-more" @click="moreOpen = !moreOpen; exportOpen = false">更多</button>
        <div v-show="moreOpen" id="resource-more" class="menu"><button data-test="refresh" @click="refresh">刷新目录</button><button @click="notesOpen = !notesOpen; moreOpen = false">目录说明与完整统计</button></div>
      </div>
    </template>
    </div>
    <p v-if="scopeError" role="alert" class="error">{{ scopeError }}</p>
    <p v-if="error" role="alert" class="error">
      {{ error }}
      <button v-if="retry" type="button" @click="loadPage(retry.page, retry.refreshRevision)">重试</button>
    </p>
    <p v-if="loading" role="status">正在读取资源目录…</p>
    <template v-if="payload">
      <p v-if="payload.readModel.status !== 'ready' || !payload.readModel.complete" class="hint" role="status" data-test="read-model-status">
        {{ modelStatus }} · 已初始化 {{ payload.readModel.initializedCreators }}/{{ payload.readModel.totalCreators }} 位博主
        <template v-if="!payload.readModel.complete">；当前目录尚不完整，暂不可导出。</template>
        <template v-else-if="payload.readModel.status !== 'ready'">；当前展示上一份完整版本。</template>
      </p>
      <p v-if="stale" role="status" class="stale">
        作品数据已更新，请刷新资源目录；当前保留原编排。<button @click="refresh">就地刷新</button>
      </p>
      <section v-if="notesOpen" class="catalog-notes" aria-label="目录说明与统计">
      <p class="stats">
        独立作品 {{ payload.summary.totalWorks }} · 已编目
        {{ payload.summary.numberedWorks }} · 未编排/待核对
        {{ payload.summary.unarrangedWorks }} · 多副本
        {{ payload.summary.multipleCopyWorks }} · 主副本不可用
        {{ payload.summary.unavailableWorks }}
      </p>
      <p class="hint">
        NO 按已有排序时间从早到晚编号 ·
        {{ payload.sortOrder === 'newest' ? '最新作品在前（NO 降序）' : '最早作品在前（NO 升序）' }} ·
        按已索引数据，不实时检查磁盘。目录 NO 会随编排更新，本地文件名未修改。
      </p>
      <p
        v-if="payload.summary.legacyPosts || payload.summary.sourceOnlyWorks"
        class="hint"
      >
        历史 Post 缺少可靠作品关系
        {{ payload.summary.legacyPosts }} 项；仅有来源、尚未收录
        {{ payload.summary.sourceOnlyWorks }} 项（不编本地 NO）。
      </p>
      <p v-if="payload.summary.excludedDeletedWorks" class="hint">
        已明确删除/回收的
        {{
          payload.summary.excludedDeletedWorks
        }}
        项不在当前目录内，未恢复资源。
      </p>
      <details v-if="payload.legacyGaps.length" class="hint">
        <summary>历史作品关系缺口（未编 NO，未自动补建身份）</summary>
        <ul>
          <li v-for="gap in payload.legacyGaps" :key="`${gap.creatorId ?? creatorId}:${gap.postId}`">
            <template v-if="!creatorId">{{ gap.creatorName ?? '博主' }} #{{ gap.creatorId }} · </template>Post #{{ gap.postId }} · {{ gap.title }} · {{ gap.reason }}
          </li>
        </ul>
      </details>
      </section>
      <p v-if="payload.summary.unavailableWorks || payload.summary.unarrangedWorks || payload.summary.legacyPosts" class="hint" data-test="catalog-warning">部分作品不可用或待核对，可在更多中查看目录说明。</p>
      <form class="filters" @submit.prevent="applyFilters">
        <label
          >作品搜索<input
            :value="filters.q"
            type="search"
            :placeholder="creatorId ? '作品、NO 或原目录名' : '作品、博主/别名、NO 或原目录名'"
            @input="queryInput"
            @compositionstart="composing = true"
            @compositionend="compositionEnd" /></label>
        <label>展示方向<select v-model="filters.order" @change="applyFilters"><option value="oldest">从早到晚</option><option value="newest">从晚到早</option></select></label>
        <label
          >本地状态<select v-model="filters.localState" data-test="local-state" @change="applyFilters">
            <option value="all">全部状态</option>
            <option value="exception">只看异常（并集）</option>
            <option value="indexed">已索引</option>
            <option value="unavailable">主副本不可用</option>
            <option value="unarranged">未编排/待核对</option>
          </select></label
        ><label
          >来源<select v-model="filters.source" data-test="source-filter" @change="applyFilters">
            <option value="all">全部</option>
            <option value="linked">已关联来源</option>
            <option value="unlinked">未关联来源</option>
          </select></label
        >
        <span v-if="!filterChanged" class="filtered-count">当前筛选 {{ payload.total }} 套</span>
        <button v-if="filters.q || filters.localState !== 'all' || filters.source !== 'all'" type="button" @click="clearFilters">清除筛选</button>
      </form>
      <p v-if="filters.localState !== 'all' && filters.source !== 'all'" class="hint" data-test="combined-filters">同时满足：{{ filters.localState === 'exception' ? '只看异常' : stateLabel(filters.localState) }} · {{ filters.source === 'unlinked' ? '未关联来源' : '已关联来源' }}</p>
      <p v-if="notice" role="status">{{ notice }}</p>
      <p v-if="metadataDownload"><a :href="metadataDownload.url" :download="metadataDownload.name">下载本次 CSV 的配套元信息</a>（与 CSV 一同保存）</p>
      <p v-if="filterChanged && !loading && !stale" role="status" class="hint">{{ retry ? '筛选未完成，请重试。' : '正在筛选…' }}</p>
      <div ref="tableTop" class="table-scroll" v-show="!filterChanged || stale" :inert="filterChanged || !!retry">
        <table>
          <thead>
            <tr>
              <th v-if="!creatorId">博主</th>
              <th>NO</th><th>作品 <span class="hint">· 展开详情</span></th>
              <th>排序日期</th>
              <th>内容</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="item in payload.items" :key="item.workId"
              ><tr class="catalog-row" tabindex="0" :aria-expanded="expanded === item.workId" :aria-controls="`resource-detail-${item.workId}`" :aria-label="`${item.title}，${expanded === item.workId ? '收起' : '展开'}详情`" @click="rowClick($event, item.workId)" @keydown.enter.self.prevent="toggleDetail(item.workId)" @keydown.space.self.prevent="toggleDetail(item.workId)">
                <td v-if="!creatorId" class="creator-cell"><button @click.stop="selectCreator(item.creatorId)">{{ item.creatorName }}</button></td>
                <td class="number-cell"><strong>{{ item.no ?? '未编排' }}</strong></td><td class="title-cell"><span class="detail-indicator" aria-hidden="true" :title="expanded === item.workId ? '收起详情' : '展开详情'">{{ expanded === item.workId ? '⌄' : '›' }}</span>{{ item.title }}</td>
                <td :title="date(item.sortTimestamp)">{{ shortDate(item.sortTimestamp) }} <span v-if="item.sortEstimate" class="estimate-badge" data-test="sort-estimate" title="按来源顺序估算的排序时间，详细依据见展开详情">估算</span></td>
                <td>
                  {{ content(item) }}<small v-if="item.statisticsBasis === 'last-indexed'"
                    >按最后索引记录</small
                  >
                </td>
                <td>
                  <span v-if="item.localState !== 'indexed'" class="exception-badge" :title="item.reason ?? undefined">{{ stateLabel(item.localState) }}</span>
                  <span v-if="!item.sources.length" class="hint">未关联来源</span>
                  <span v-if="item.localState === 'indexed' && item.sources.length" aria-label="无异常">—</span>
                </td>
                <td class="actions-cell">
                  <div v-if="item.primaryPostId && item.localState === 'indexed'" class="row-actions" @click.stop>
                    <RouterLink
                      :to="`/library/${item.creatorId}/works/${item.primaryPostId}`"
                      title="查看图集">查看图集</RouterLink>
                  </div>
                </td>
              </tr>
              <tr v-if="expanded === item.workId" :id="`resource-detail-${item.workId}`">
                <td :colspan="creatorId ? 6 : 7" class="detail">
                  <div class="detail-actions">
                    <button
                      class="removal-button removal-neutral"
                      :disabled="rowLocked || busy"
                      title="复制单条目录" @click="copyOne(item)"
                    >
                      复制单条
                    </button>
                    <button
                      v-if="auth.canDeleteMedia"
                      class="removal-button removal-danger-outline"
                      type="button"
                      :disabled="rowLocked || !payload.readModel.complete || payload.readModel.status !== 'ready'"
                      @click="removalTarget = item"
                    >
                      移入回收站
                    </button>
                  </div>
                  <p v-if="detailLoading">正在读取详情…</p>
                  <template v-else-if="details[item.workId]"
                    ><p>
                      稳定 Work #{{ item.workId }} · 主 Post #{{
                        item.primaryPostId ?? '未知'
                      }}
                      · 主 LocalWork #{{ item.primaryLocalWorkId ?? '未知' }}
                    </p>
                    <p>排序时间：{{ date(item.sortTimestamp) }}；{{ stateLabel(item.localState) }}<template v-if="item.reason"> · {{ item.reason }}</template></p>
                    <div v-if="details[item.workId]!.item.sortEstimate" class="sort-estimate-basis" data-test="sort-estimate-basis">
                      <p>按来源顺序估算的排序时间：{{ date(details[item.workId]!.item.sortTimestamp) }}；原值：{{ date(details[item.workId]!.item.sortEstimate!.originalTimestamp) }}。</p>
                      <p>来源 NO.{{ details[item.workId]!.item.sortEstimate!.sourceOrder }}；前参照 Work #{{ details[item.workId]!.item.sortEstimate!.lower.workId }}（来源 NO.{{ details[item.workId]!.item.sortEstimate!.lower.sourceOrder }}，{{ date(details[item.workId]!.item.sortEstimate!.lower.timestamp) }}）；后参照 Work #{{ details[item.workId]!.item.sortEstimate!.upper.workId }}（来源 NO.{{ details[item.workId]!.item.sortEstimate!.upper.sourceOrder }}，{{ date(details[item.workId]!.item.sortEstimate!.upper.timestamp) }}）。</p>
                      <p>确认后固定保存，不随浏览重新插值；不是已证实的发布日期或拍摄时间。</p>
                    </div>
                    <ul>
                      <li
                        v-for="copy in details[item.workId]!.copies"
                        :key="copy.localWorkId"
                      >
                        {{ copy.primary ? '主副本' : '其他副本' }} ·
                        {{ copy.directoryName }} · LocalWork #{{
                          copy.localWorkId
                        }}
                        / Post #{{ copy.postId ?? '未知' }} ·
                        {{
                          copy.indexedAvailable ? '已索引可用' : '索引不可用'
                        }}
                        · {{ copy.imageCount ?? '未知' }}P /
                        {{ copy.videoCount ?? '未知' }}V ·
                        {{ bytes(copy.mediaBytes) }} · 其他文件
                        {{ copy.otherFileCount ?? '未知' }} · 保留原件
                        {{ copy.retainedOriginalCount ?? '未知' }}
                        <RouterLink
                          v-if="copy.postId && copy.indexedAvailable"
                          :to="`/library/${item.creatorId}/works/${copy.postId}`"
                          >查看副本</RouterLink
                        >
                      </li>
                    </ul>
                    <ul>
                      <li
                        v-for="source in item.sources"
                        :key="source.sourceWorkId"
                      >
                        {{ source.platform }} ·
                        {{
                          source.sourceOrderLabel ??
                          source.sourceOrder ??
                          '未编号'
                        }}
                        · {{ source.title }} · 来源声明
                        {{ source.mediaSummary ?? '未知' }}
                        {{ source.active ? '' : '（来源记录已失效）' }}
                        <a
                          v-if="safeUrl(source.url)"
                          :href="safeUrl(source.url)!"
                          target="_blank"
                          rel="noopener noreferrer"
                          >查看来源</a
                        >
                      </li>
                    </ul>
                    <p>本地实测与来源声明分别保留；差异不撤销已接受版本。</p>
                    <p v-for="note in details[item.workId]!.notes" :key="note">
                      {{ note }}
                    </p></template
                  >
                </td>
              </tr></template
            >
          </tbody>
        </table>
      </div>
      <p v-if="!payload.items.length && !loading && !filterChanged">当前筛选没有作品。</p>
      <footer v-show="!filterChanged || stale">
        <button
          :disabled="rowLocked || payload.page <= 1"
          @click="goPage(payload.page - 1)"
        >
          上一页</button
        ><span
          >第 {{ payload.page }} /
          {{ Math.max(1, Math.ceil(payload.total / payload.pageSize)) }} 页 ·
          {{ payload.total }} 项 · 每页50项</span
        ><button
          :disabled="
            rowLocked || payload.page * payload.pageSize >= payload.total
          "
          @click="goPage(payload.page + 1)"
        >
          下一页
        </button>
      </footer>
    </template>
    <WorkRemovalDialog
      v-if="removalTarget && auth.canDeleteMedia"
      :work-id="removalTarget.workId"
      :creator-id="removalTarget.creatorId"
      mode="trash"
      :unavailable="stale || loading"
      :can-refresh-unavailable="stale && !loading"
      :refresh-nonce="removalRefreshNonce"
      :revision="payload?.revision"
      :revision-scope="creatorId === null ? 'all' : 'creator'"
      @close="removalTarget = null"
      @stale="stale = true"
      @refresh="refreshForRemoval"
      @changed="workRemoved"
    />
  </section>
</template>
<script setup lang="ts">
import WorkRemovalDialog from './WorkRemovalDialog.vue';
import { refreshLibraryAfterRemoval } from '../utils/refresh-library';

import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { useAuthStore } from '../stores/auth';
import { useCreatorReadingStore } from '../stores/creator-reading';
import { RequestError } from '../api/http';
import {
  exportResourceCatalog,
  fetchResourceCatalog,
  fetchResourceDetail,
  findResourceCreators,
  type ResourceCreator,
  type ResourceDetail,
  type ResourcePage,
  type ResourceRow
} from '../api/resource-catalog';
const props = withDefaults(defineProps<{ creatorId: number | null; globalScope?: boolean; scopeError?: string; permissionContext?: string }>(), { globalScope: true, scopeError: '', permissionContext: '' });
const auth = useAuthStore();
const emit = defineEmits<{ select: [id: number | null]; all: []; resolved: [id: number | null]; unavailable: []; changed: [] }>();
const hasScope = computed(() => !props.scopeError && (props.creatorId !== null || props.globalScope !== false));
const exportOpen = ref(false), moreOpen = ref(false), notesOpen = ref(false);
function selectCreator(id: number) { resetCreatorSearch(); emit('select', id); }
function selectAll() { resetCreatorSearch(); emit('all'); }
const reading = useCreatorReadingStore();
const payload = ref<ResourcePage | null>(null),
  creatorQuery = ref(''),
  choices = ref<ResourceCreator[]>([]),
  searchNotice = ref('');
const creatorPicker = ref<HTMLElement | null>(null);
const tableTop = ref<HTMLElement | null>(null);
const creatorComposing = ref(false);
const duplicateChoiceNames = computed(() => {
  const seen = new Set<string>(), duplicates = new Set<string>();
  for (const choice of choices.value) {
    if (seen.has(choice.canonicalName)) duplicates.add(choice.canonicalName);
    seen.add(choice.canonicalName);
  }
  return duplicates;
});
function dismissCreatorSearch() {
  ++searchToken;
  choices.value = [];
  searchNotice.value = '';
}
function resetCreatorSearch() { dismissCreatorSearch(); creatorQuery.value = ''; }
function outsideCreatorSearch(event: Event) {
  if (event.target instanceof Node && !creatorPicker.value?.contains(event.target)) dismissCreatorSearch();
}
function creatorEnter(event: KeyboardEvent) {
  // Enter confirms an IME composition, not a search, until composition has ended.
  if (event.isComposing || creatorComposing.value || event.keyCode === 229) { event.preventDefault(); return; }
  event.preventDefault();
  void searchCreators();
}
const loading = ref(false),
  error = ref(''),
  stale = ref(false),
  notice = ref(''),
  busy = ref(false),
  expanded = ref<number | null>(null),
  detailLoading = ref(false);
const details = ref<Record<number, ResourceDetail>>({});
const removalTarget = ref<ResourceRow | null>(null);
async function workRemoved() {
  removalTarget.value = null;
  emit('changed');
  const previous = payload.value;
  stale.value = true;
  await refreshLibraryAfterRemoval().catch(() => {});
  if (disposed || previous !== payload.value) return;
  const page = previous?.page ?? 1;
  await loadPage(previous?.items.length === 1 && page > 1 ? page - 1 : page, true);
  notice.value = '整个作品已移入回收站，可在回收站整体恢复。';
}

const metadataDownload = ref<{ url: string; name: string } | null>(null);
function clearMetadataDownload() {
  if (metadataDownload.value) URL.revokeObjectURL(metadataDownload.value.url);
  metadataDownload.value = null;
}
const filters = reactive({ q: '', localState: 'all', source: 'all', order: 'oldest' as 'oldest' | 'newest' });
const appliedFilters = ref('');
const filterChanged = computed(() => !!payload.value && appliedFilters.value !== JSON.stringify(filters));
const retry = ref<{ page: number; refreshRevision: boolean } | null>(null);
const rowLocked = computed(() => loading.value || stale.value || filterChanged.value || !!retry.value);
const statusTags = computed(() => [
  { value: 'indexed', label: '已索引', count: Math.max(0, (payload.value?.summary.totalWorks ?? 0) - (payload.value?.summary.unarrangedWorks ?? 0) - (payload.value?.summary.unavailableWorks ?? 0)) },
  { value: 'unarranged', label: '待核对/未编排', count: payload.value?.summary.unarrangedWorks ?? 0 },
  { value: 'unavailable', label: '主副本不可用', count: payload.value?.summary.unavailableWorks ?? 0 }
].filter(tag => tag.count > 0 || filters.localState === tag.value));
function clearFilters() { filters.q = ''; filters.localState = 'all'; filters.source = 'all'; applyFilters(); }
function rowClick(event: MouseEvent, workId: number) {
  if ((event.target as HTMLElement).closest('a,button,input,select') || window.getSelection()?.toString()) return;
  void toggleDetail(workId);
}
const exportDisabled = computed(() => busy.value || rowLocked.value || !payload.value?.readModel.complete || payload.value.readModel.status !== 'ready');
const modelStatus = computed(() => ({ ready: '当前完成版本', updating: '正在更新目录', uninitialized: '目录尚未初始化', failed: '目录更新失败，将自动重试' })[payload.value?.readModel.status ?? 'uninitialized']);
const scope = ref<'all' | 'filtered'>('all');
let token = 0,
  searchToken = 0,
  detailToken = 0,
  exportToken = 0,
  timer: ReturnType<typeof setTimeout> | undefined;
let composing = false;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
let polling = false;
function resetExport() {
  ++exportToken;
  busy.value = false;
  notice.value = '';
  clearMetadataDownload();
}
watch(scope, resetExport, { flush: 'sync' });
watch(filters, () => {
  removalTarget.value = null;
  // Invalidate clipboard/download work as soon as typing starts, before debounce.
  resetExport();
}, { flush: 'sync' });
function schedulePoll() {
  clearTimeout(pollTimer);
  if (disposed || stale.value || retry.value || document.visibilityState === 'hidden' || !payload.value || payload.value.readModel.status === 'ready') return;
  pollTimer = setTimeout(() => { if (!loading.value && !polling) void loadPage(payload.value?.page ?? 1, true, true); else schedulePoll(); }, 3000);
}
function visibilityChanged() { schedulePoll(); }
onMounted(() => {
  document.addEventListener('visibilitychange', visibilityChanged);
  document.addEventListener('pointerdown', outsideCreatorSearch);
  document.addEventListener('focusin', outsideCreatorSearch);
});
function failure(value: unknown) {
  if (value instanceof RequestError && value.status === 409) {
    stale.value = true;
    ++detailToken;
    ++exportToken;
    detailLoading.value = false;
    busy.value = false;
    clearMetadataDownload();
    error.value = '编排已变化，请刷新后继续；未合并不同版本的目录。';
  } else error.value = value instanceof Error ? value.message : '读取失败';
}
async function searchCreators() {
  if (creatorComposing.value) return;
  dismissCreatorSearch();
  const query = creatorQuery.value.trim();
  if (!query) return;
  const current = searchToken;
  searchNotice.value = '正在查找博主…';
  try {
    const result = await findResourceCreators(query);
    if (current !== searchToken) return;
    choices.value = result.items;
    searchNotice.value =
      result.total > result.items.length
        ? `共 ${result.total} 位，请缩小搜索范围。`
        : result.items.length
          ? ''
          : '没有符合名称或别名的博主。';
  } catch (e) {
    if (current === searchToken) searchNotice.value = e instanceof Error ? e.message : '查找失败，请重试。';
  }
}
async function loadPage(page = 1, refreshRevision = false, background = false): Promise<void> {
  if (disposed || !hasScope.value || (stale.value && !refreshRevision)) return;
  clearTimeout(pollTimer);
  const id = props.creatorId,
    current = ++token;
  if (background) polling = true;
  else {
    retry.value = null;
    resetExport();
    ++detailToken;
    expanded.value = null;
    detailLoading.value = false;
    loading.value = true;
    error.value = '';
  }
  try {
    const requestedFilters = { ...filters };
    const result = await fetchResourceCatalog(
      id,
      requestedFilters,
      page,
      refreshRevision ? undefined : payload.value?.revision
    );
    if (current !== token) return;
    if (!payload.value && page > 1 && !result.items.length) {
      const last = Math.max(1, Math.ceil(result.total / result.pageSize));
      if (last < page) return loadPage(last, true);
    }
    if (background && payload.value) {
      if (payload.value.revision === result.revision) {
        // Polling reports build progress without closing a selected detail or moving pages.
        payload.value.readModel = result.readModel;
        return;
      }
      if (payload.value.readModel.complete || payload.value.page > 1) {
        stale.value = true;
        ++detailToken;
        ++exportToken;
        clearMetadataDownload();
        busy.value = false;
        detailLoading.value = false;
        notice.value = '目录版本已变化，请刷新后查看；当前页和编号保持原版本。';
        return;
      }
    }
    if (background) {
      ++detailToken;
      expanded.value = null;
      detailLoading.value = false;
    }
    appliedFilters.value = JSON.stringify(requestedFilters);
    payload.value = result;
    emit('resolved', id);
    stale.value = false;
    details.value = {};
  } catch (e) {
    if (current === token) {
      failure(e);
      if (!background && !(e instanceof RequestError && e.status === 409)) {
        retry.value = { page, refreshRevision };
      }
      if (e instanceof RequestError && e.status === 404) emit('unavailable');
    }
  } finally {
    if (background) polling = false;
    if (current === token) { loading.value = false; schedulePoll(); }
  }
}
async function goPage(page: number) {
  const pending = loadPage(page);
  const request = token;
  await pending;
  await nextTick();
  if (request === token && payload.value?.page === page && !rowLocked.value && tableTop.value?.getClientRects().length) {
    tableTop.value.scrollIntoView({ block: 'start', behavior: 'auto' });
  }
}
function refresh() {
  clearTimeout(timer);
  void loadPage(1, true);
}
const removalRefreshNonce = ref(0);
async function refreshForRemoval() {
  clearTimeout(timer);
  const previousRevision = payload.value?.revision;
  await loadPage(payload.value?.page ?? 1, true);
  if (!stale.value && removalTarget.value && payload.value?.revision === previousRevision) {
    removalRefreshNonce.value += 1;
  }
}
function applyFilters() {
  clearTimeout(timer);
  if (!composing) void loadPage(1);
}
function queryInput(event: Event) {
  filters.q = (event.target as HTMLInputElement).value;
  clearTimeout(timer);
  if (!composing) timer = setTimeout(applyFilters, 250);
}
function compositionEnd(event: Event) {
  composing = false;
  queryInput(event);
}
async function openScope() {
  // Only the last position is remembered. Always request a fresh page, never reuse rows or dialogs.
  const saved = reading.resourcePage;
  reading.resourcePage = null;
  if (!hasScope.value) return;
  if (!saved || saved.creatorId !== props.creatorId || saved.permission !== props.permissionContext) {
    return loadPage(1, true);
  }
  Object.assign(filters, saved.filters);
  const pending = loadPage(saved.page, true);
  const request = token;
  await pending;
  await nextTick();
  if (request === token && !rowLocked.value && saved.scrollY && payload.value?.revision === saved.revision) {
    window.scrollTo(0, saved.scrollY);
  }
}
watch(
  () => [props.creatorId, props.globalScope, props.scopeError],
  () => {
    ++token;
    ++detailToken;
    ++exportToken;
    resetCreatorSearch();
    clearTimeout(timer);
    clearTimeout(pollTimer);
    clearMetadataDownload();
    removalTarget.value = null;
    retry.value = null;
    payload.value = null;
    details.value = {};
    expanded.value = null;
    stale.value = false;
    error.value = '';
    notice.value = '';
    busy.value = false;
    loading.value = false;
    detailLoading.value = false;
    polling = false;
    searchNotice.value = '';
    filters.q = '';
    filters.localState = 'all';
    filters.source = 'all';
    void openScope();
  },
  { immediate: true }
);
watch(
  () => reading.generation,
  () => {
    if (!payload.value && !loading.value) return;
    stale.value = true;
    ++token;
    ++detailToken;
    ++exportToken;
    clearMetadataDownload();
    loading.value = false;
    detailLoading.value = false;
    busy.value = false;
    if (!payload.value) {
      error.value = '作品数据已更新，请重新读取目录。';
      retry.value = { page: 1, refreshRevision: true };
    }
  },
  { flush: 'sync' }
);
async function toggleDetail(workId: number) {
  if (expanded.value === workId) {
    expanded.value = null;
    ++detailToken;
    return;
  }
  if (!payload.value || rowLocked.value) return;
  expanded.value = workId;
  const current = ++detailToken,
    id = payload.value.items.find(item => item.workId === workId)!.creatorId,
    revision = payload.value.revision;
  if (details.value[workId]) {
    detailLoading.value = false;
    return;
  }
  detailLoading.value = true;
  try {
    const result = await fetchResourceDetail(id, workId, revision, props.creatorId === null ? 'all' : undefined);
    if (current === detailToken && payload.value?.revision === revision) details.value[workId] = result;
  } catch (e) {
    if (current === detailToken) failure(e);
  } finally {
    if (current === detailToken) detailLoading.value = false;
  }
}
async function copyOne(item: ResourceRow) {
  if (!payload.value || rowLocked.value || busy.value) return;
  const current = ++exportToken,
    snapshot = payload.value;
  busy.value = true;
  notice.value = '';
  try {
    const result = await fetchResourceDetail(
      item.creatorId,
      item.workId,
      snapshot.revision,
      props.creatorId === null ? 'all' : undefined
    );
    if (current !== exportToken) return;
    await navigator.clipboard.writeText(result.item.text);
    if (current === exportToken) notice.value = '已复制单条目录。';
  } catch (e) {
    if (current === exportToken) failure(e);
  } finally {
    if (current === exportToken) busy.value = false;
  }
}
async function exportAll(action: 'copy' | 'txt' | 'csv') {
  if (!payload.value || exportDisabled.value) return;
  const snapshot = payload.value,
    current = ++exportToken;
  busy.value = true;
  notice.value = '';
  error.value = '';
  try {
    const result = await exportResourceCatalog(
      snapshot.creator?.id ?? null,
      { ...filters },
      snapshot.revision,
      scope.value,
      action === 'csv' ? 'csv' : 'txt'
    );
    if (
      current !== exportToken ||
      payload.value?.revision !== snapshot.revision
    )
      return;
    if (action === 'copy') {
      await navigator.clipboard.writeText(result.text);
      if (current !== exportToken) return;
    } else {
      const url = URL.createObjectURL(
        new Blob([result.text], {
          type:
            action === 'csv'
              ? 'text/csv;charset=utf-8'
              : 'text/plain;charset=utf-8'
        })
      );
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `CosGallery-${snapshot.creator?.id ?? 'all'}-${snapshot.revision.slice(0, 12)}.${action}`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      if (action === 'csv' && result.metadata) {
        clearMetadataDownload();
        const metadataUrl = URL.createObjectURL(new Blob([JSON.stringify(result.metadata, null, 2)], { type: 'application/json;charset=utf-8' }));
        const metadataAnchor = document.createElement('a');
        metadataAnchor.href = metadataUrl;
        metadataAnchor.download = anchor.download.replace(/\.csv$/, '.metadata.json');
        metadataDownload.value = { url: metadataUrl, name: metadataAnchor.download };
        metadataAnchor.click();
      }
    }
    notice.value =
      action === 'copy'
        ? '已复制所选范围的全部目录（不限当前页）。'
        : action === 'csv' ? '已下载 CSV 及同版本 metadata.json，请保留两份文件（浏览器可能需要允许多文件下载）。' : '已导出所选范围的全部目录（不限当前页）。';
  } catch (e) {
    if (current === exportToken) failure(e);
  } finally {
    if (current === exportToken) busy.value = false;
  }
}
const date = (value: number | null) =>
  value === null ? '未知 / 未编排' : `${new Date(value).toLocaleString()} (${timeZone})`;
const shortDate = (value: number | null) => value === null ? '未知' : new Date(value).toLocaleDateString();
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const content = (item: ResourceRow) => [item.imageCount === null ? '图片数未知' : `${item.imageCount}P`,
  item.videoCount === null ? '视频数未知' : item.videoCount > 0 ? `${item.videoCount}V` : null,
  bytes(item.mediaBytes)].filter(Boolean).join(' · ');
const bytes = (value: number | null) =>
  value === null
    ? '容量未知'
    : value >= 1024 ** 3
      ? `${(value / 1024 ** 3).toFixed(2)} GiB`
      : `${(value / 1024 ** 2).toFixed(2)} MiB`;
const stateLabel = (value: string) =>
  ({
    indexed: '已索引',
    unavailable: '主副本不可用',
    unarranged: '未编排 / 待核对'
  })[value] ?? value;
function safeUrl(value: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}
onBeforeUnmount(() => {
  if (payload.value && hasScope.value && !rowLocked.value) {
    reading.resourcePage = {
      creatorId: props.creatorId, permission: props.permissionContext, filters: { ...filters },
      page: payload.value.page, scrollY: window.scrollY, revision: payload.value.revision
    };
  }
  disposed = true;
  clearMetadataDownload();
  clearTimeout(pollTimer);
  document.removeEventListener('visibilitychange', visibilityChanged);
  document.removeEventListener('pointerdown', outsideCreatorSearch);
  document.removeEventListener('focusin', outsideCreatorSearch);
  ++token;
  ++searchToken;
  ++detailToken;
  ++exportToken;
  clearTimeout(timer);
});
</script>
<style scoped>
.resource-catalog {
  border: 1px solid var(--color-border, #ddd);
  border-radius: 1rem;
  padding: 1.25rem;
  background: var(--color-surface, #fff);
}
.catalog-toolbar { display:flex; align-items:center; flex-wrap:wrap; gap:0.65rem; margin-bottom:1rem; }
.menu-anchor { position:relative; }
.creator-picker { border-bottom:1px solid var(--color-border,#ddd); margin-bottom:1rem; }
.current-creator { align-self:center; font-size:0.9rem; overflow-wrap:anywhere; }
.creator-search button[aria-pressed="true"] { opacity:1; color:var(--color-accent,#007bcb); border-color:currentColor; }
.scope-count { font-size:0.9rem; white-space:nowrap; }
.status-tags { display:flex; flex-wrap:wrap; gap:0.4rem; flex:1; }
.status-tags span { padding:0.3rem 0.5rem; font-size:0.78rem; border-radius:0.5rem; background:var(--color-bg,#f5f6f8); color:var(--color-muted,#667085); }
.menu { position:absolute; z-index:20; top:calc(100% + 0.4rem); right:0; min-width:16rem; max-width:calc(100vw - 3rem); padding:0.85rem; border:1px solid var(--color-border,#ddd); border-radius:0.75rem; background:var(--color-surface,#fff); box-shadow:0 8px 26px #0002; }
.menu.exports { margin:0; display:grid; align-items:stretch; gap:0.6rem; }
.choices { max-height:14rem; max-width:32rem; overflow:auto; display:grid; gap:0.25rem; padding:0; margin:0 0 1rem; list-style:none; }
.choices button { width:100%; text-align:left; }
.creator-search label { flex: 1 1 16rem; max-width: 30rem; min-width: 0; }
.creator-search input { width:100%; min-width:0; }
.filters label:first-child { flex: 1 1 14rem; min-width: 0 }
.filters input, .filters select { min-width: 0; width: 100% }
.catalog-row { cursor:pointer; }
.catalog-row:hover, .catalog-row:focus-visible { background:var(--color-bg,#f5f6f8); }
.catalog-row:focus-visible { outline:2px solid var(--color-accent,#007bcb); outline-offset:-2px; }
.number-cell { white-space:nowrap; }
.title-cell { min-width:12rem; max-width:28rem; overflow-wrap:anywhere; }
.detail-indicator { display:inline-block; width:1.1em; font-size:1.2em; font-weight:600; color:var(--color-muted); }
.exception-badge { display:block; color:#a24710; font-size:0.8rem; }
.filtered-count { margin-left:auto; font-size:0.85rem; white-space:nowrap; }
h2,
h3 {
  font-weight: 650;
  margin: 0 0 0.5rem;
}
p {
  margin: 0.65rem 0;
}
.hint,
small {
  color: var(--color-muted, #667085);
  font-size: 0.8rem;
}
small,
.source-summary {
  display: block;
}
.creator-search,
.filters,
.exports,
.catalog-heading,
footer {
  display: flex;
  gap: 0.75rem;
  align-items: end;
  flex-wrap: wrap;
  margin: 1rem 0;
}
label {
  display: grid;
  gap: 0.3rem;
  font-size: 0.85rem;
}
input,
select,
button:not(.removal-button) {
  border: 1px solid var(--color-border, #ddd);
  border-radius: 0.6rem;
  padding: 0.5rem 0.7rem;
  background: var(--color-bg, #f5f6f8);
  color: inherit;
}
button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
a {
  color: var(--color-accent, #007bcb);
}
.table-scroll {
  container-type: inline-size;
  overflow: auto;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.85rem;
}
th,
td {
  text-align: left;
  padding: 0.65rem 0.55rem;
  border-bottom: 1px solid var(--color-border, #ddd);
  vertical-align: top;
}
th {
  white-space: nowrap;
}
.detail-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem 0.5rem;
  margin-bottom: .6rem;
}
.creator-cell button:not(.removal-button), .row-actions a {
  display: inline-block;
  background: transparent;
  border: 0;
  border-radius: 0;
  padding: 0;
  color: var(--accent);
  text-decoration: none;
}
.creator-cell button { max-width: 100%; text-align: left; overflow-wrap: anywhere }
.row-actions a { white-space: nowrap }
.creator-cell button:hover, .row-actions a:hover { text-decoration: underline }
.detail {
  background: var(--color-bg, #f5f6f8);
  overflow-wrap: anywhere;
}
.detail li {
  margin: 0.5rem 0;
}
.estimate-badge {
  display: inline-block;
  color: var(--color-muted, #667085);
  border: 1px solid var(--color-border, #ddd);
  border-radius: 0.3rem;
  padding: 0 0.25rem;
  font-size: 0.75rem;
  white-space: nowrap;
}
.error {
  color: #b42318;
}
.stale {
  padding: 0.7rem;
  background: #fff3cd;
  color: #755000;
}
footer {
  justify-content: center;
}
.navigation, .filter-fields {
  display: flex;
  gap: 0.75rem;
  flex-wrap: wrap;
}
.secondary-entry {
  color: var(--color-muted, #667085);
  background: transparent;
  font-size: 0.85rem;
}
summary { cursor: pointer; }
.catalog-notes { margin: 0.8rem 0; padding:0.75rem; background:var(--color-bg,#f5f6f8); border-radius:0.6rem; }
.catalog-notes summary { color: var(--color-muted, #667085); font-size: 0.85rem; }
.filter-fields { padding-top: 0.75rem; }
.stats {
  line-height: 1.8;
}
@media (max-width: 767px) {
  .catalog-toolbar { position:relative; }
  .export-panel { position:static; }
  .menu.exports { left:0; right:auto; min-width:0; width:20rem; max-width:100%; box-sizing:border-box; }
  .menu.exports label, .menu.exports select { min-width:0; max-width:100%; }
}
@media (max-width: 600px) {
  .resource-catalog {
    padding: 0.75rem;
  }
  .catalog-toolbar { gap: .4rem; margin-bottom: .55rem }
  .catalog-toolbar > .scope-count { margin-right: auto }
  .catalog-toolbar button, .creator-search button { font-size: .85rem; padding-inline: .6rem }
  .creator-picker { margin-bottom: .55rem }
  .creator-search, .filters { display: grid; gap: .5rem; margin: 0 0 .65rem }
  .creator-search { grid-template-columns: minmax(0, 1fr) auto }
  .filters { grid-template-columns: repeat(2, minmax(0, 1fr)) }
  .filters label:first-child { grid-column: 1 / -1 }
  .filters .filtered-count { align-self: center; margin: 0; justify-self: end }
  .filters label, .creator-search label { font-size: .8rem; gap: .2rem }
  .filters input, .filters select, .creator-search input { padding-inline: .45rem; min-height: 2.4rem }
  .filters button { justify-self: start }
  .status-tags {
    flex: 1 0 100%;
    order: 1;
    gap: .3rem;
  }
  .status-tags span {
    white-space: nowrap;
    font-size: .75rem;
    padding: .2rem .35rem;
  }
  footer span { flex-basis: 100%; order: -1; text-align: center }
}
@container (max-width: 48rem) {
  th, td { padding-inline: .3rem }
  .title-cell { min-width: 7rem }
  th .hint { display: none }
}
@container (max-width: 34rem) {
  table, tbody, tr, td { display: block; min-width: 0 }
  thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%) }
  tr.catalog-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: .45rem .6rem;
    align-items: baseline;
    border-top: 1px solid var(--color-border, #ddd);
    padding: .85rem 0;
  }
  .catalog-row td { padding: 0; border: 0; overflow-wrap: anywhere }
  .catalog-row .title-cell { min-width: 0; font-weight: 600 }
  .catalog-row .creator-cell, .catalog-row .actions-cell, .catalog-row td:has(.exception-badge, .hint) { grid-column: 1 / -1 }
  .catalog-row td:has([aria-label="无异常"]) { display: none }
  .actions-cell:empty { display: none }
  .creator-cell button:not(.removal-button), .row-actions a { padding-block: .4rem }
  .detail-actions .removal-button { flex: 1; text-align: center; padding-inline: .35rem }
  .detail { padding-inline: .35rem }
}
</style>
