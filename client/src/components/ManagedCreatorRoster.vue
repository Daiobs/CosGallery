<template>
  <section class="roster" aria-label="博主库">
    <header class="roster-heading">
      <h2>博主库</h2>
      <p v-if="summary" class="roster-total">
        <span>全库 {{ formatCount(summary.creators) }} 位</span>
        <span>启用 {{ formatCount(summary.activeCreators) }}</span>
        <span>停用 {{ formatCount(summary.inactiveCreators) }}</span>
      </p>
      <button v-if="summary" type="button" class="overview-link" aria-haspopup="dialog"
        @click="overviewDialog?.showModal()">全库概览</button>
      <button type="button" class="primary" :disabled="!auth.capabilities.canManageLibrary" @click="openNew">新增博主</button>
    </header>
    <dialog v-if="summary" ref="overviewDialog" class="roster-summary" aria-label="账本概览"
      @click.self="overviewDialog?.close()">
      <div class="summary-content">
        <header>
          <h3>全库概览</h3>
          <button type="button" aria-label="关闭全库概览" @click="overviewDialog?.close()">
            <span class="i-fluent-dismiss-20-regular" aria-hidden="true" />
          </button>
        </header>
        <p>全部 {{ formatCount(summary.creators) }} 位博主 · 不受筛选影响</p>
        <div class="summary-grid">
          <section v-for="group in overviewGroups" :key="group.title">
            <h4>{{ group.title }}</h4>
            <p v-for="(value, label) in group.stats" :key="label">{{ label }} <strong>{{ typeof value === 'number' ? value.toLocaleString('zh-CN') : value }}</strong></p>
          </section>
        </div>
      </div>
    </dialog>
    <div class="roster-layout"><div class="roster-list-column">
    <form class="roster-filters" @submit.prevent="search" @change="onFilterChange">
      <label class="search">搜索博主<input :value="filters.query" type="search" placeholder="输入名称或别名" @input="onQueryInput" @compositionstart="startComposition" @compositionend="endComposition" @keydown.enter="onEnter" /></label>
      <label>偏好<select v-model="filters.preference"><option value="">全部偏好</option><option value="liked">喜欢</option><option value="kept">保留</option><option value="unset">未设置</option></select></label>
      <label>分级<select v-model="filters.rating"><option value="">全部分级</option><option>R15</option><option>R18</option><option value="unclassified">待分类</option></select></label>
      <label>状态<select v-model="filters.active"><option value="active">启用</option><option value="inactive">停用</option><option value="all">全部状态</option></select></label>
      <button type="button" aria-controls="roster-advanced" :aria-expanded="advancedOpen" @click="advancedOpen = !advancedOpen">
        {{ advancedOpen ? '收起筛选' : '更多筛选' }}{{ advancedCount ? ' · ' + advancedCount : '' }}
      </button>
      <button v-if="hasFilters" type="button" @click="resetFilters">重置筛选</button>
      <div id="roster-advanced" v-show="advancedOpen" class="advanced-filters">
      <label>本地作品<select v-model="filters.hasLocal"><option value="">全部</option><option value="yes">有本地作品</option><option value="no">无本地作品</option></select></label>
      <label>来源记录<select v-model="filters.hasSource"><option value="">全部</option><option value="yes">有来源记录</option><option value="no">无来源记录</option></select></label>
      <label>作品对账<select v-model="filters.state"><option value="">全部</option><option value="missing">有缺失作品</option><option value="no-local">有平台作品、尚未入库</option><option value="complete">暂无已知待收录</option><option value="no-source">无平台作品</option><option value="unresolved">待核查</option></select></label>
      </div>
    </form>
    <p v-if="error" role="alert" class="error">{{ error }} <button type="button" @click="load()">重试</button></p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="loading || filtering" role="status" class="roster-counts">正在读取博主库…</p>
    <p v-else-if="payload" role="status" class="roster-counts">筛选结果 {{ formatCount(payload.total) }} 位 · 第 {{ formatCount(page) }} / {{ formatCount(Math.max(1, Math.ceil(payload.total / payload.limit))) }} 页</p>
    <div ref="listTop" class="creator-cards" aria-label="博主账本列表" :inert="loading || filtering">
      <article v-for="creator in payload?.items" :key="creator.id" class="creator-card">
        <div class="card-identity">
          <div class="card-name">
            <button type="button" class="creator-name" title="管理资料"
              :aria-label="`管理 ${creator.name}`"
              aria-haspopup="dialog" @click="openCreator(creator.id)">
              {{ creator.name }}
            </button>
            <span class="badge" :class="creator.preference">{{ preferenceLabel(creator.preference) }}</span>
            <span class="badge rating" :class="creator.rating">{{ creator.rating ?? '待分类' }}</span>
            <small v-if="!creator.isActive">已停用</small>
          </div>
          <p>#{{ creator.id }} · {{ creator.sourceCollections }} 个资源合集 · {{ ledgerStatus(creator) }}
            <span v-if="creator.missingWorks" class="missing"> · 待收录 {{ creator.missingWorks }}</span>
          </p>
        </div>
        <div class="card-metric"><small>平台作品</small><strong>{{ creator.remoteWorks }}</strong></div>
        <div class="card-metric"><small>本地副本</small><strong>{{ creator.localWorks }}</strong></div>
        <div class="card-metric"><small>已关联</small><strong>{{ creator.matchedWorks }}</strong></div>
        <div class="card-actions">
          <button type="button" class="catalog-entry" :aria-label="`查看 ${creator.name} 的资源目录`"
            @click="emit('resource-catalog', creator.id)">资源目录<span class="i-fluent-chevron-right-16-regular" aria-hidden="true" /></button>
          <RouterLink v-if="creator.isActive && auth.canManageLibrary" class="admit"
            :aria-label="`为 ${creator.name} 入库`" title="为该博主入库"
            :to="`/creator-admission/local/${creator.id}`">去入库</RouterLink>
        </div>
      </article>
    </div>
    <p v-if="payload && !payload.items.length && !loading && !filtering">没有符合条件的博主。</p>
    <footer class="roster-paging">
      <button :disabled="!payload || page <= 1 || loading" @click="goPage(page - 1)">上一页</button>
      <span v-if="payload && !loading && !filtering">第 {{ formatCount(page) }} 页 · 筛选结果 {{ formatCount(payload.total) }} 位 · 每页 50 位</span>
      <button :disabled="!payload?.hasMore || loading" @click="goPage(page + 1)">下一页</button>
    </footer>

    </div><CreatorManagementPanel v-if="panelSelection" :key="panelSelection" ref="panel" :creator-id="panelSelection === 'new' ? null : Number(panelSelection)" :tab="panelTab" @close="closePanel" @tab="changePanelTab" @changed="changed" @created="created" @deleted="deleted" @catalog="id=>emit('resource-catalog',id)" /></div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter, type LocationQueryRaw } from 'vue-router';
import CreatorManagementPanel, { type CreatorPanelTab } from './CreatorManagementPanel.vue';
import { fetchArchiveCatalog } from '../api/gallery';
import { useAuthStore } from '../stores/auth';
import { pinia } from '../stores/pinia';
import type { ArchiveCatalogCreatorsPayload, ArchiveCatalogPreference, ArchiveCatalogState, ContentRating } from '../types/api';
const emit = defineEmits<{ changed: []; 'resource-catalog': [creatorId: number] }>();
const route=useRoute(),router=useRouter(),auth=useAuthStore(pinia);
const payload=ref<ArchiveCatalogCreatorsPayload|null>(null),listTop=ref<HTMLElement|null>(null);
const defaults={ query:'', preference:'' as ''|'liked'|'kept'|'unset', rating:'' as ''|ContentRating|'unclassified', active:'active' as 'active'|'inactive'|'all', hasLocal:'' as ''|'yes'|'no', hasSource:'' as ''|'yes'|'no', state:'' as ''|ArchiveCatalogState };
const filters=reactive({...defaults});
const hasFilters=computed(()=>filterKeys.some(key=>filters[key]!==defaults[key]));
const advancedOpen=ref(false);
const advancedCount=computed(()=>[filters.hasLocal, filters.hasSource, filters.state].filter(Boolean).length);
const summary=computed(()=>payload.value?.summary);
const overviewDialog = ref<HTMLDialogElement | null>(null);
const formatCount = (value: number) => value.toLocaleString('zh-CN');
const overviewGroups = computed(() => {
  const s = summary.value;
  if (!s) return [];
  return [
    { title: '博主偏好', stats: { 喜欢: s.liked, 保留: s.kept, 未设置: s.unsetPreference } },
    { title: '内容分级', stats: { R15: s.r15, R18: s.r18, 待分类: s.unclassified } },
    { title: '本地图库', stats: {
      有本地作品: `${formatCount(s.creatorsWithLocalWorks)} 位`, 无本地作品: `${formatCount(s.creatorsWithoutLocalWorks)} 位`,
      未关联目录: s.unlinkedLocalFolders, 本地副本: s.localWorks, 待核查副本: s.unresolvedLocalWorks
    } },
    { title: '来源与对账', stats: {
      有来源合集: `${formatCount(s.creatorsWithSources)} 位`, 来源合集: s.sourceCollections, 平台作品: s.remoteWorks,
      已关联作品: s.matchedWorks, 待收录: s.missingWorks
    } }
  ];
});
const page=ref(1),loading=ref(false),error=ref(''),notice=ref('');
const panel=ref<InstanceType<typeof CreatorManagementPanel>|null>(null), panelSelection=ref(''),panelTab=ref<CreatorPanelTab>('overview');
const appliedFilterKey=ref<string|null>(null);
const filtering=computed(()=>!!payload.value && appliedFilterKey.value !== JSON.stringify(filters));
let loadGeneration=0,queryTimer:ReturnType<typeof setTimeout>|undefined,composing=false,disposed=false,requestKey:string|null=null;
const preferenceLabel=(value:ArchiveCatalogPreference|null)=>value==='liked'?'喜欢':value==='kept'?'保留':'未设置';
function ledgerStatus(creator: ArchiveCatalogCreatorsPayload['items'][number]) {
  if (creator.unresolvedLocalWorks > 0) return `${creator.unresolvedLocalWorks} 份副本待核查`;
  if (creator.remoteWorks === 0) return creator.localWorks > 0 ? '已入库，暂无平台作品' : '暂无本地或平台作品';
  if (creator.localWorks === 0) return '尚未入库';
  return creator.missingWorks > 0 ? '有本地作品' : '暂无已知待收录';
}
function showError(reason:unknown){error.value=reason instanceof Error?reason.message:'读取失败';}
async function load(force = true): Promise<number | undefined> {
  if (disposed) return;
  const filterKey = JSON.stringify(filters);
  const params = {page:page.value,limit:50,query:filters.query,active:filters.active,
    preference:filters.preference||undefined,rating:filters.rating||undefined,hasLocal:filters.hasLocal||undefined,hasSource:filters.hasSource||undefined,state:filters.state||undefined};
  const key = JSON.stringify(params);
  if (!force && requestKey === key) return;
  requestKey = key;
  const generation = ++loadGeneration;
  error.value = '';
  loading.value = true;
  try {
    const result = await fetchArchiveCatalog(params);
    if (generation !== loadGeneration) return;
    // A save or removal can leave the last page empty under the current filters.
    const lastPage = Math.max(1, Math.ceil(result.total / params.limit));
    if (!result.items.length && params.page > lastPage) {
      page.value = lastPage;
      syncFilters();
      return await load(false);
    }
    payload.value = result;
    appliedFilterKey.value = filterKey;
    return generation;
  } catch (reason) { if (generation === loadGeneration) { requestKey = null; payload.value = null; showError(reason); } }
  finally { if (generation === loadGeneration) { loading.value = false; } }
}
function clearQueryTimer() { clearTimeout(queryTimer); queryTimer = undefined; }
function onFilterChange(event: Event) {
  if (event.target instanceof HTMLSelectElement) void search();
}
function invalidateLoad() { ++loadGeneration; requestKey = null; loading.value = false; }
async function search() {
  clearQueryTimer();
  if (composing) return;
  page.value = 1; error.value = ''; syncFilters(); await load(false);
}
function scheduleQuery() {
  clearQueryTimer();
  invalidateLoad();
  if (composing) return;
  if (!filters.query) { void search(); return; }
  queryTimer = setTimeout(() => { void search(); }, 300);
}
function onQueryInput(event: Event) {
  const value = (event.target as HTMLInputElement).value;
  if (value === filters.query) return;
  filters.query = value;
  scheduleQuery();
}
function startComposition() { composing = true; clearQueryTimer(); invalidateLoad(); }
function endComposition(event: CompositionEvent) {
  composing = false;
  filters.query = (event.target as HTMLInputElement).value;
  scheduleQuery();
}
function onEnter(event: KeyboardEvent) {
  event.preventDefault();
  if (!event.isComposing && !composing) void search();
}
function resetFilters() {
  composing = false;
  Object.assign(filters, defaults);
  void search();
}
async function goPage(value:number) {
  if (JSON.stringify(filters) !== appliedFilterKey.value) { await search(); return; }
  clearQueryTimer(); page.value = value; syncFilters();
  const generation = await load(false);
  await nextTick();
  if (!disposed && generation !== undefined && generation === loadGeneration && listTop.value?.getClientRects().length) {
    listTop.value.scrollIntoView({ block: 'start', behavior: 'auto' });
  }
}

const validSelection=(value:unknown)=>value==='new'?'new':typeof value==='string'&&/^[1-9]\d*$/.test(value)&&Number.isSafeInteger(Number(value))?value:'';
const validTab=(value:unknown):CreatorPanelTab=>['overview','profile','directories','sources'].includes(value as string)?value as CreatorPanelTab:'overview';
const filterKeys=Object.keys(defaults) as Array<keyof typeof defaults>;
function syncFilters(){if(!router||!route||route.path!=='/archive-catalog')return;const query:LocationQueryRaw={...route.query};for(const key of filterKeys)query['roster'+key[0]!.toUpperCase()+key.slice(1)]=filters[key]===defaults[key]?undefined:filters[key];query.rosterPage=page.value===1?undefined:String(page.value);void router.replace({query,hash:route.hash});}
watch(()=>route?.query,query=>{
 if(!route||route.path!=='/archive-catalog')return;
 if (overviewDialog.value?.open && (query?.workspace === 'resources' || query?.manageCreator)) overviewDialog.value.close();
 panelSelection.value=(query?.workspace??'roster')==='roster'?validSelection(query?.manageCreator):'';
 panelTab.value=panelSelection.value==='new'?'profile':validTab(query?.manageTab);
 const next={...defaults};
 const options:Record<string,string[]>={preference:['','liked','kept','unset'],rating:['','R15','R18','unclassified'],active:['active','inactive','all'],hasLocal:['','yes','no'],hasSource:['','yes','no'],state:['','missing','no-local','complete','no-source','unresolved']};
 for(const key of filterKeys){const value=query?.['roster'+key[0]!.toUpperCase()+key.slice(1)];if(typeof value==='string'&&(key==='query'||options[key]?.includes(value)))(next as Record<string,string>)[key]=value;}
 const pageValue=typeof query?.rosterPage==='string'&&/^[1-9]\d*$/.test(query.rosterPage)?Number(query.rosterPage):1;
 const different=JSON.stringify(filters)!==JSON.stringify(next)||page.value!==pageValue;
 // A delayed input must not rewrite the destination URL after leaving the roster.
 if (different || query?.workspace === 'resources' || panelSelection.value) {
   clearQueryTimer();
   composing = false;
 }
 Object.assign(filters,next);page.value=Number.isSafeInteger(pageValue)?pageValue:1;
 if(different) {
   if (advancedCount.value) advancedOpen.value = true;
   if (!loading.value && payload.value?.page === page.value && !filtering.value) return;
   void load(false);
 }
},{immediate:true});
const removeGuard=router?.beforeEach(async(to,from)=>{
 if(from.path!=='/archive-catalog'||!panelSelection.value)return true;
 const target=to.path==='/archive-catalog'&&(to.query.workspace??'roster')==='roster'?validSelection(to.query.manageCreator):'';
 if(target===panelSelection.value)return true;
 return await panel.value?.requestLeave()??true;
});
async function selectPanel(value:string,tab:CreatorPanelTab='overview',replace=false){if(router&&route){const navigate=replace?router.replace.bind(router):router.push.bind(router);await navigate({query:{...route.query,manageCreator:value||undefined,manageTab:value?tab:undefined},hash:route.hash});}else{if(panelSelection.value!==value&&panel.value&&!await panel.value.requestLeave())return;panelSelection.value=value;panelTab.value=tab;}}
function openNew(){void selectPanel('new','profile');}
function openCreator(id:number){void selectPanel(String(id));}
function closePanel(){void selectPanel('');}
function changePanelTab(tab:CreatorPanelTab){void selectPanel(panelSelection.value,tab);}
function created(id:number){void selectPanel(String(id),'overview',true);}
async function changed(){await load();emit('changed');}
// The panel also emits changed on successful deletion, which owns the single refresh.
async function deleted(){await selectPanel('','overview',true);notice.value='已删除博主及预览范围内的资料；未删除本地文件。';}
// On Back from “去入库”, the router tries to scroll before the async cards exist.
// Reuse that history entry only for its first read and only if the link still exists.
watch(payload, () => {
  if (loadGeneration !== 1 || route?.path !== '/archive-catalog' || route.query.workspace === 'resources'
      || panelSelection.value || document.activeElement !== document.body) return;
  const position = route.meta.rosterReturn as { path: string; top: number } | undefined;
  // Forward to a fresh catalog can have a saved position too, without this departure link.
  if (!position || router.options.history.state.forward !== position.path) return;
  const href = router.resolve(position.path).href;
  const link = Array.from(listTop.value?.querySelectorAll<HTMLAnchorElement>('a.admit') ?? [])
    .find(anchor => anchor.getAttribute('href') === href);
  if (!link) return;
  window.scrollTo(0, position.top);
  link.focus();
}, { flush: 'post', once: true });

defineExpose({refresh:()=>load()});
onMounted(()=>{void load(false);});
onBeforeUnmount(()=>{disposed=true;clearQueryTimer();invalidateLoad();removeGuard?.();});
</script>
<style scoped>
.roster {
  margin-bottom: 1.5rem;
  padding: 1.25rem;
  border: 1px solid var(--border);
  border-radius: 1rem;
  background: var(--surface);
  container-type: inline-size;
}
h2, p { margin: 0 }
h2 { font-size: 1.2rem; font-weight: 650 }
p { line-height: 1.6 }
.roster-heading, .roster-filters, .advanced-filters, .roster-paging, .card-name, .card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: .6rem;
}
.roster-heading, .roster-filters { margin-bottom: 1rem }
.roster-heading .primary { margin-left: auto }
.roster-total, .roster-counts, .card-identity p, small { color: var(--muted); font-size: .8rem }
.roster-total { display: flex; flex-wrap: wrap; column-gap: .8rem; font-variant-numeric: tabular-nums }
.roster-total span { white-space: nowrap }
.roster-total span:first-child { color: var(--text); font-weight: 600 }
@container (width > 34rem) {
  .roster-total { border-inline-start: 1px solid var(--border); margin-inline-start: .25rem; padding-inline-start: .85rem }
}
.overview-link { color: var(--accent); background: transparent; border: 0; padding-inline: .25rem; font-size: .82rem }
.overview-link:hover { text-decoration: underline; text-underline-offset: .2rem }
.roster-summary {
  margin: auto; padding: 0; width: 38rem; max-width: calc(100% - 1.5rem); max-height: 90dvh;
  border: 1px solid var(--border); border-radius: 1rem; background: var(--surface); color: var(--text);
  box-shadow: 0 1rem 4rem rgb(0 0 0 / .18); overscroll-behavior: contain;
}
.roster-summary::backdrop { background: rgb(15 23 42 / .45) }
.summary-content { padding: 1.25rem }
.summary-content header, .summary-grid p { display: flex; align-items: center; justify-content: space-between }
.summary-content h3 { margin: 0; font-size: 1.2rem; font-weight: 650 }
.summary-content header button { border: 0; display: grid; place-items: center; width: 2.25rem; height: 2.25rem; padding: 0 }
.summary-content header button:hover { background: var(--surface-hover) }
.summary-content header button span { width: 1.25rem; height: 1.25rem }
.summary-content p { color: var(--muted); font-size: .85rem }
.summary-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .75rem; margin-top: 1rem }
.summary-grid section { background: var(--bg); border-radius: .75rem; padding: 1rem }
.summary-grid h4 { font-size: .92rem; font-weight: 650; margin: 0 0 .65rem }
.summary-grid p + p { margin-top: .35rem }
.summary-grid strong { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap }
.roster-filters, .advanced-filters { align-items: end }
.advanced-filters { flex-basis: 100% }
label { display: grid; min-width: 0; gap: .3rem; font-size: .8rem }
input, select, button { font: inherit; color: var(--text); border: 1px solid var(--border); border-radius: .5rem }
input, select { min-width: 0; width: 100%; padding: .6rem; background: var(--bg) }
.search { flex: 1 1 13rem }
button { background: var(--surface); padding: .55rem .75rem; cursor: pointer; white-space: nowrap; font-size: .875rem }
button.primary { background: var(--accent-fill, var(--accent)); color: white; border-color: var(--accent) }
button:disabled { opacity: .5; cursor: not-allowed }
button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px }
button:hover:not(:disabled), .admit, button[aria-pressed=true], button[aria-expanded=true] { border-color: var(--accent) }
.admit, button[aria-pressed=true], button[aria-expanded=true] { color: var(--accent) }
.roster-paging { justify-content: center; margin-top: 1rem; font-size: .8rem }
.error { background: #fee2e2; color: #991b1b; padding: .7rem; border-radius: .5rem; margin: .7rem 0; overflow-wrap: anywhere }
.roster-list-column { min-width: 0 }
.creator-cards { margin-top: .5rem }
.creator-cards[inert] { opacity: .55 }
.creator-card {
  display: grid;
  grid-template-columns: minmax(0, 2.5fr) repeat(3, minmax(4rem, .65fr)) auto;
  align-items: center;
  gap: .8rem;
  padding: .9rem .25rem;
  border-top: 1px solid var(--border);
}
.card-identity { min-width: 0; overflow-wrap: anywhere }
.card-name, .card-actions { gap: .45rem }
.card-identity p { margin: .3rem 0 0 }
.badge { border-radius: 1rem; background: var(--bg); padding: .2rem .5rem; font-size: .7rem; font-weight: 700 }
.badge.liked { background: #fee2e2; color: #b91c1c }
.badge.kept { background: #fef3c7; color: #92400e }
.badge.rating { background: #6b7280; color: white }
.badge.R15 { background: #467082 }
.badge.R18 { background: #b72d45 }
.card-metric small, .card-metric strong { display: block }
.card-metric strong { font-variant-numeric: tabular-nums; overflow-wrap: anywhere }
.missing { color: #b45309; font-weight: 600 }
.creator-name, .catalog-entry {
  display: inline-flex;
  align-items: center;
  gap: .25rem;
  border: 0;
  background: transparent;
  padding: .25rem 0;
}
.creator-name { max-width: 100%; font-size: 1rem; font-weight: 650; white-space: normal; text-align: left; overflow-wrap: anywhere }
.catalog-entry span { width: .9rem; height: .9rem; flex-shrink: 0; color: var(--muted) }
.creator-name:hover, .catalog-entry:hover { color: var(--accent); text-decoration: underline }
.catalog-entry { min-height: 2.5rem; padding-inline: .4rem }
.admit { padding: .55rem .8rem; border-radius: .55rem; font-size: .875rem; background: var(--bg); text-decoration: none }
.admit:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px }
.admit:hover { background: var(--surface-hover) }
@container (max-width: 52rem) {
  .creator-card { grid-template-columns: repeat(3, minmax(0, 1fr)) auto }
  .card-identity { grid-column: 1 / -1 }
  .card-actions { justify-content: flex-end }
}
@container (max-width: 34rem) {
  .roster-total { order: 1; flex-basis: 100% }
  .roster-filters label { flex: 1 1 5rem }
  .roster-filters .search { flex-basis: 100% }
  .advanced-filters label { flex-basis: 8rem }
  .creator-card { gap: .5rem; grid-template-columns: repeat(3, minmax(0, 1fr)) }
  .card-actions { grid-column: 1 / -1; justify-content: space-between }
  .catalog-entry { padding-inline-start: 0 }
  .card-metric small { font-size: .75rem }
  .roster-paging span { order: -1; flex-basis: 100%; text-align: center }
}
@media (max-width: 640px) {
  .roster { padding: .8rem }
  .summary-content { padding: 1rem }
  .summary-grid { gap: .55rem }
  .summary-grid section { padding: .75rem }
  .summary-grid p { font-size: .78rem; gap: .25rem }
}
@media (max-width: 380px) {
  .summary-content { padding: .7rem }
  .summary-grid section { padding: .65rem .5rem }
  .summary-grid p { font-size: .75rem; gap: .125rem }
}
</style>
