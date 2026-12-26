import { enableAutoUnmount,flushPromises,mount } from '@vue/test-utils';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { createMemoryHistory,createRouter,RouterView } from 'vue-router';
import LocalAdmissionWorkspace from './LocalAdmissionWorkspace.vue';
import * as api from '../api/local-admission';
import * as storageVolumesApi from '../api/storage-volumes';
import * as upstreamRadarApi from '../api/upstream-radar';
import { RequestError } from '../api/http';
import { rememberAdmissionCollection, saveAdmissionDraft } from '../utils/admission-navigation';
import {
  ADMISSION_PIPELINE_UPDATED_EVENT,
  notifyAdmissionPipelineUpdated,
  resetAdmissionPipelineStateForTest,
  UPSTREAM_RADAR_UPDATED_EVENT,
  updateSharedAdmissionPipelineState
} from '../utils/admission-pipeline-events';
import { notifyAdvertisementRulesMutated } from '../utils/advertisement-rules-sync';
import { admissionScopeReviewReason } from '../utils/admission-ui';
import type { AdmissionBatch,AdmissionCollection,AdmissionCurrentDisposition,AdmissionItem,AdmissionVolumeOption,AdmissionWorkspace } from '../types/local-admission';
vi.mock('../api/local-admission');
vi.mock('../api/storage-volumes',()=>({updateStorageVolume:vi.fn()}));
vi.mock('../api/source-evidence',()=>({fetchSourceEvidence:vi.fn()}));
vi.mock('../api/upstream-radar',()=>({dismissStaleUpstreamUnpackJob:vi.fn()}));
const workspace:AdmissionWorkspace={waitingRoot:'R:/待入库',galleryRoot:'R:/图库',archiveInboxRoot:'R:/压缩包',items:[
  {name:'甲别名',selectable:true,matches:[{creatorId:17,creatorName:'博主甲',matchedName:'甲别名',matchKind:'alias'}]},
  {name:'博主乙',selectable:true,matches:[{creatorId:88,creatorName:'博主乙',matchedName:'博主乙',matchKind:'canonical'}]},
  {name:'未明确身份',selectable:true,matches:[]}
]};
const batch=(id='a',creatorId=17):AdmissionBatch&{parent:string}=>({id,planId:id,collectionId:'collection-one',creatorId,creatorName:creatorId===17?'博主甲':'博主乙',parent:creatorId===17?'甲别名':'博主乙',inputRoot:'R:/待入库',state:'draft',createdAt:'2026-09-21T01:00:00Z',updatedAt:'2026-09-21T01:00:00Z',totals:{total:2,selected:0,completed:0,skipped:0,deferred:2}});
const collection=(state:AdmissionCollection['state']='draft'):AdmissionCollection=>({id:'collection-one',state,createdAt:'2026-09-21T01:00:00Z',updatedAt:'2026-09-21T01:00:00Z',error:null,totals:{creators:2,total:4,selected:0,completed:0,skipped:0,deferred:4,failedCreators:0},batches:[batch(),batch('b',88)]});
const item=(key:string,group:AdmissionItem['group']='A'):AdmissionItem=>({key,displayTitle:key,sourceRelativePath:key,targetPath:`R:/图库/${key}`,group,state:'planned',summary:{images:2,videos:0,other:1,bytes:3000},candidates:[],conflicts:[],ads:[{relativePath:'附件/推广.txt',size:20},{relativePath:'492.jpg',size:20,automatic:true}]});
const completedLater:AdmissionCurrentDisposition={status:'completed_later',batchId:'later-batch',collectionId:'later-collection',planId:'later-batch',itemKey:'later-item',workId:201,localWorkId:301,postId:401,completedAt:'2026-09-22T08:35:00Z',completionTimeBasis:'batch_completed',evidence:'exact_directory_scope'};
const button=(wrapper:ReturnType<typeof mount>,text:string)=>wrapper.findAll('button').find(button=>button.text()===text)!;
async function render(query='',showAll=true){const router=createRouter({history:createMemoryHistory(),routes:[{path:'/local-admission/:creatorId',name:'local-admission',component:{template:'<p>单博主入库</p>'}},{path:'/library/:creatorId',name:'canonical-creator',component:{template:'<p>博主图库</p>'}},{path:'/local-admission',name:'local-admission-workspace',component:LocalAdmissionWorkspace},{path:'/archive-catalog',component:{template:'<p>账本</p>'}},{path:'/library/:creatorId/works/:postId',name:'canonical-work-gallery',component:{template:'<p>图集</p>'}},{path:'/local-review',name:'local-review',component:{template:'<p>审核</p>'}}]});await router.push(`/local-admission${query}`);const wrapper=mount(LocalAdmissionWorkspace,{global:{plugins:[router]}});await flushPromises();if(showAll)await showAllReview(wrapper);return {wrapper,router};}
async function closeReviewDialog(wrapper:ReturnType<typeof mount>){const dialog=wrapper.find('[data-test=admission-history-dialog], [data-test=review-ads-dialog], [data-test=review-help-dialog], [data-test=collection-details-dialog]');if(dialog.exists())await dialog.get('.heading button').trigger('click');}
async function showAllReview(wrapper:ReturnType<typeof mount>){if(wrapper.find('[data-test=review-status-all]').exists()){await wrapper.get('[data-test=review-status-all]').trigger('click');await wrapper.get('[data-test=review-creator]').setValue('a');}}
async function editItem(wrapper:ReturnType<typeof mount>,key:string){const selector=`[data-test="admission-item-${key}"]`;if(wrapper.find(selector).exists())return wrapper.get(selector);await closeReviewDialog(wrapper);if(!wrapper.find(selector).exists()){await wrapper.get('[data-test=review-status-all]').trigger('click');await wrapper.get('[data-test=review-creator]').setValue('all');}if(!wrapper.find(selector).exists())await wrapper.get('input[aria-label="搜索本批作品或博主"]').setValue(key);return wrapper.get(selector);}
async function savedStateButton(wrapper:ReturnType<typeof mount>){await closeReviewDialog(wrapper);await wrapper.get('[data-test=collection-details-open]').trigger('click');return button(wrapper,'读取已保存状态');}
async function openAds(wrapper:ReturnType<typeof mount>){await closeReviewDialog(wrapper);await wrapper.get('[data-test=review-ads-open]').trigger('click');return wrapper.get('[data-test=review-ads-dialog]');}
async function renderKept(query=''){
  const router=createRouter({history:createMemoryHistory(),routes:[
    {path:'/creator-admission/local',name:'local-admission-workspace',component:LocalAdmissionWorkspace},
    {path:'/creator-admission/costuan',name:'costuan-admission',component:{template:'<p>Costuan当前模块</p>'}},
    {path:'/archive-catalog',component:{template:'<p>账本</p>'}}
  ]});
  await router.push(`/creator-admission/local${query}`);
  const wrapper=mount({components:{RouterView},template:'<RouterView v-slot="{Component,route}"><KeepAlive><component :is="Component" :key="route.name" /></KeepAlive></RouterView>'},{global:{plugins:[router]}});
  await flushPromises();return {wrapper,router};
}
describe('independent multi-creator admission workspace',()=>{
  enableAutoUnmount(afterEach);
  beforeEach(()=>{vi.resetAllMocks();vi.useRealTimers();localStorage.clear();sessionStorage.clear();resetAdmissionPipelineStateForTest();vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValue(workspace);vi.mocked(api.fetchAdmissionCollections).mockResolvedValue({items:[],page:1,pageSize:20,total:0});vi.mocked(api.fetchAdmissionDirectories).mockImplementation(async(creatorId,parent)=>({creator:{id:creatorId,name:creatorId===17?'博主甲':'博主乙'},root:'R:/待入库',parent:parent??null,items:[{name:'第一套',selectable:true,matchedCreatorIds:[],matchesSelectedCreator:false},{name:'第二套',selectable:true,matchedCreatorIds:[],matchesSelectedCreator:false}]}));vi.mocked(api.previewAdmissionCollection).mockResolvedValue(collection());vi.mocked(api.fetchAdmissionCollection).mockResolvedValue(collection());vi.mocked(api.fetchAdmissionItems).mockImplementation(async(id)=>({items:id==='a'?[item('a-first'),item('a-candidate','B')]:[item('b-first'),{...item('b-complex','D'),structureWarnings:['多个含媒体子目录'],needsBoundaryReview:true}],total:2,page:1,pageSize:100}));vi.mocked(api.executeAdmissionCollection).mockResolvedValue(collection('queued'));vi.mocked(api.resumeAdmissionCollection).mockResolvedValue(collection('running'));vi.mocked(api.searchAdmissionCreators).mockResolvedValue({items:[{id:92,name:'博主丙',aliases:['未明确身份']}],page:1,pageSize:20,total:1});});
  afterEach(()=>vi.useRealTimers());
  it('shows separate results after all unrelated executable albums finish without marking review or dependency items done',async()=>{
    const totals={total:5,selected:4,completed:2,skipped:0,deferred:1,review:1,dependency:1,unstarted:0};
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection('partial'),totals:{...totals,creators:1,failedCreators:1},batches:[{...batch(),state:'needs_review',totals,error:'Scoped media indexing did not complete'}]});
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[
      {...item('done-first'),state:'completed'},
      {...item('review'),state:'files_verified',lastError:'Scoped media indexing did not complete',nextAction:'review_files',executionIssue:{kind:'review',code:'MEDIA_INDEX_INCOMPLETE',message:'图集索引未完成，请核对异常文件'}},
      {...item('copy'),state:'not_started',executionIssue:{kind:'dependency',code:'DEPENDENCY_NOT_READY',message:'同套目标尚未完成，等待其审核结果',blockedByItemKey:'review'}},
      {...item('done-after'),state:'completed'},
      {...item('manual'),state:'defer'}
    ],total:5,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one',false);
    expect(wrapper.get('[data-test=admission-queue-notice]').text()).toBe('可执行项目已处理，剩余项目待审核或等待依赖');
    expect(wrapper.get('[data-test=admission-batch-execution-totals]').text()).toBe('2 已完成 · 1 待审核 · 1 等待依赖 · 0 尚未执行 · 1 人工暂缓 · 0 跳过');
    expect(wrapper.findAll('.result li').map(row=>row.get('strong').text())).toEqual(['review','copy','manual']);
    expect(wrapper.findAll('[data-test=admission-error-message]').every(notice=>!notice.text().includes('Scoped media'))).toBe(true);
    expect(wrapper.findAll('[data-test=admission-error-detail]').some(detail=>detail.text().includes('Scoped media indexing did not complete'))).toBe(true);
    await button(wrapper,'核对后重试原计划').trigger('click');
    expect(wrapper.get('[role=dialog]').text()).toContain('人工暂缓保持');expect(wrapper.get('[role=dialog]').text()).toContain('待审核、等待依赖及尚未完成');
    expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('reports a system pause instead of saying all executable items have finished',async()=>{
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection('partial'),batches:[{...batch(),state:'needs_review'}]});
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...item('system'),lastError:'EACCES: permission denied',executionIssue:{kind:'system',code:'EACCES',message:'目录无法读取，请核对权限'}}],total:1,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one',false);
    expect(wrapper.get('[data-test=admission-queue-notice]').text()).toBe('队列因异常暂停：目录无法读取，请核对权限');
    expect(wrapper.text()).not.toContain('可执行项目已处理，剩余项目待审核或等待依赖');
    expect(wrapper.findAll('.error').every(error=>!error.text().includes('EACCES'))).toBe(true);
    expect(wrapper.get('[data-test=admission-error-detail]').text()).toContain('EACCES: permission denied');
    expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });
  it.each(['SQLITE_BUSY: database is locked','Scoped media indexing did not complete'])('retains a historical review entry but reports the unknown %s pause with unstarted siblings',async(lastError)=>{
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection('partial'),batches:[{...batch(),state:'needs_review',error:lastError,totals:{total:2,selected:2,completed:0,skipped:0,deferred:0,review:0,dependency:0,unstarted:1}}]});
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[
      {...item('historical'),state:'files_verified',lastError,nextAction:'review_files'},
      {...item('unstarted'),state:'not_started',nextAction:'resume_plan'}
    ],total:2,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one',false);
    expect(wrapper.get('[data-test=admission-queue-notice]').text()).toContain('队列因异常暂停');
    expect(wrapper.text()).not.toContain('可执行项目已处理，剩余项目待审核或等待依赖');
    expect(wrapper.get('[data-test=admission-batch-execution-totals]').text()).toBe('0 已完成 · 0 待审核 · 0 等待依赖 · 1 尚未执行 · 0 人工暂缓 · 0 跳过');
    expect(wrapper.findAll('a').filter(link=>link.text()==='核对文件处置')).toHaveLength(1);
    expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });
  it.each([null,'owner-collection'])('opens an owning %s batch beside the child error without executing or resuming',async(collectionId)=>{
    const blocked={...collection('partial'),batches:[{...batch(),state:'needs_review' as const,error:'请先继续原批次',blockingBatch:{batchId:'owner-batch',collectionId}}]};
    vi.mocked(api.fetchAdmissionCollection).mockImplementation(async id=>id==='collection-one'?blocked:{...collection('partial'),id});
    const {wrapper,router}=await render('?collection=collection-one');
    const link=wrapper.get('.result [data-test=admission-blocking-batch]');
    expect(link.text()).toBe('查看所属批次');
    expect(link.attributes('href')).toBe(collectionId?'/local-admission?collection=owner-collection':'/local-admission/17?batch=owner-batch');
    await link.trigger('click');await flushPromises();
    expect(router.currentRoute.value.query).toEqual(collectionId?{collection:collectionId}:{batch:'owner-batch'});
    if(collectionId)expect(api.fetchAdmissionCollection).toHaveBeenCalledWith(collectionId);
    expect(api.resumeAdmission).not.toHaveBeenCalled();expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
    expect(api.executeAdmission).not.toHaveBeenCalled();expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('keeps unsubmitted creator and directory choices when changing admission modules without rereading or creating a draft',async()=>{
    const {wrapper,router}=await renderKept();
    const first=wrapper.findAll('.folder')[0]!;
    await first.get('.check input').setValue(true);await flushPromises();
    await first.findAll('.directory-grid input')[0]!.setValue(false);
    const reads=vi.mocked(api.fetchAdmissionDirectories).mock.calls.length;
    await router.push('/creator-admission/costuan?workspace=source&collection=unrelated');await flushPromises();
    expect(wrapper.text()).toBe('Costuan当前模块');
    await router.push('/creator-admission/local');await flushPromises();
    expect(wrapper.findAll('.folder')[0]!.get('.check input').element.checked).toBe(true);
    expect(wrapper.findAll('.folder')[0]!.findAll('.directory-grid input').map(input=>input.element.checked)).toEqual([false,true]);
    expect(api.fetchAdmissionDirectories).toHaveBeenCalledTimes(reads);expect(api.fetchAdmissionWorkspace).toHaveBeenCalledTimes(1);
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('preserves entry query and hash when loading a saved collection, but drops stale record identity on a different collection',async()=>{
    vi.mocked(api.fetchAdmissionCollection).mockImplementation(async id=>({...collection(),id,nextCollectionIds:id==='collection-one'?['collection-next']:[]}));
    const {wrapper,router}=await renderKept('?collection=collection-one&sourceEvidenceId=72&returnTo=%2Flibrary&session=old-session&jobId=99#review');
    expect(router.currentRoute.value.query).toEqual({collection:'collection-one',sourceEvidenceId:'72',returnTo:'/library'});
    expect(router.currentRoute.value.hash).toBe('#review');
    await button(wrapper,'查看后续预览 · collecti').trigger('click');await flushPromises();
    expect(router.currentRoute.value.query).toEqual({collection:'collection-next',sourceEvidenceId:'72',returnTo:'/library'});
    expect(router.currentRoute.value.hash).toBe('');expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('keeps manual deferral and draft filters across Costuan and ignores its unrelated batch query',async()=>{
    const {wrapper,router}=await renderKept('?collection=collection-one');await showAllReview(wrapper);
    await (await editItem(wrapper,'a-first')).get('select').setValue('defer');
    await wrapper.get('input[aria-label="搜索本批作品或博主"]').setValue('a-first');
    const reads=vi.mocked(api.fetchAdmissionCollection).mock.calls.length;
    await router.push('/creator-admission/costuan?workspace=ingest&collection=unrelated');await flushPromises();
    expect(api.fetchAdmissionCollection).toHaveBeenCalledTimes(reads);
    await router.push('/creator-admission/local?collection=collection-one');await flushPromises();
    expect((await editItem(wrapper,'a-first')).get('select').element.value).toBe('defer');
    expect(wrapper.get('input[aria-label="搜索本批作品或博主"]').element.value).toBe('a-first');
    expect(api.fetchAdmissionCollection).toHaveBeenCalledTimes(reads);expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('stops hidden result polling and reads current progress on activation without resuming execution',async()=>{
    vi.useFakeTimers();vi.mocked(api.fetchAdmissionCollection).mockResolvedValue(collection('running'));
    const {wrapper,router}=await renderKept('?collection=collection-one');
    await router.push('/creator-admission/costuan?workspace=staging');await flushPromises();
    const reads=vi.mocked(api.fetchAdmissionCollection).mock.calls.length;
    await vi.advanceTimersByTimeAsync(8000);expect(api.fetchAdmissionCollection).toHaveBeenCalledTimes(reads);
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue(collection('completed'));
    await router.push('/creator-admission/local?collection=collection-one');await flushPromises();
    expect(api.fetchAdmissionCollection).toHaveBeenCalledTimes(reads+1);expect(wrapper.text()).toContain('本批执行已结束');
    expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('does not let a late local collection response redirect the visible Costuan module',async()=>{
    let finish!:(value:AdmissionCollection)=>void;
    vi.mocked(api.fetchAdmissionCollection).mockReturnValue(new Promise(resolve=>{finish=resolve;}));
    const {wrapper,router}=await renderKept('?collection=collection-one');
    await router.push('/creator-admission/costuan?workspace=source');await flushPromises();
    finish(collection('running'));await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/creator-admission/costuan?workspace=source');
    expect(wrapper.text()).toBe('Costuan当前模块');expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('publishes a late preview receipt into its local tab URL only on return, without creating it again',async()=>{
    let finish!:(value:AdmissionCollection)=>void;
    vi.mocked(api.previewAdmissionCollection).mockReturnValue(new Promise(resolve=>{finish=resolve;}));
    const entry='/creator-admission/local?sourceEvidenceId=72&returnTo=%2Flibrary#scope';
    const {wrapper,router}=await renderKept('?sourceEvidenceId=72&returnTo=%2Flibrary#scope');
    await wrapper.findAll('.folder')[0]!.get('.check input').setValue(true);await flushPromises();
    await wrapper.get('[data-test=collection-preview]').trigger('click');
    await router.push('/creator-admission/costuan?workspace=source');await flushPromises();
    finish(collection());await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/creator-admission/costuan?workspace=source');
    await router.push(entry);await flushPromises();
    expect(router.currentRoute.value.query.collection).toBe('collection-one');
    expect(router.currentRoute.value.query.sourceEvidenceId).toBe('72');expect(router.currentRoute.value.query.returnTo).toBe('/library');expect(router.currentRoute.value.hash).toBe('#scope');
    expect(wrapper.text()).toContain('预览草稿');expect(api.previewAdmissionCollection).toHaveBeenCalledTimes(1);
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it.each(['fresh','previous automatic'] as const)('keeps an unresolved old A directory pending (%s), then preserves an explicit user choice',async mode=>{
    const record={...item('unknown-old'),currentDisposition:{status:'unresolved' as const},reviewFingerprint:'same'};
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection(),currentTotals:{completedLater:0,pending:1,unresolved:1},batches:[batch()]});vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[record],total:1,page:1,pageSize:100});
    if(mode==='previous automatic')saveAdmissionDraft('collection-one',[{batchId:'a',creatorId:17,item:record,action:{key:record.key,action:'new',selectionOrigin:'automatic',approvedAds:[],acceptSourceIds:[]}}]);
    const {wrapper}=await render('?collection=collection-one',false);expect((await editItem(wrapper,'unknown-old')).get('select').element.value).toBe('defer');expect(wrapper.get('[data-test=review-creator]').text()).toContain('1 待处理');expect(wrapper.get('.stage-actions strong').text()).toContain('0 接纳');
    await (await editItem(wrapper,'unknown-old')).get('select').setValue('new');await showAllReview(wrapper);expect((await editItem(wrapper,'unknown-old')).get('select').element.value).toBe('new');
    await (await savedStateButton(wrapper)).trigger('click');await flushPromises();expect((await editItem(wrapper,'unknown-old')).get('select').element.value).toBe('new');wrapper.unmount();
    const reopened=await render('?collection=collection-one');expect((await editItem(reopened.wrapper,'unknown-old')).get('select').element.value).toBe('new');expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('shows all 77 later-completed draft scopes without counting or editing them or replaying the old plan',async()=>{
    const records=Array.from({length:77},(_,index):AdmissionItem=>({...item(`old-${index}`),currentDisposition:completedLater,suggestedAction:{key:`old-${index}`,action:'new',approvedAds:['492.jpg']}}));
    const currentTotals={completedLater:77,pending:0,unresolved:0};
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection(),currentTotals,batches:[{...batch(),currentTotals}]});vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:records,total:77,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one',false);
    expect(wrapper.get('.overview').text()).toContain('预览草稿 · 未执行');expect(wrapper.get('.overview').text()).toContain('后续已完成 77 项 · 当前仍需核对 0 项');expect(wrapper.get('[data-test=review-creator]').text()).toContain('0 待处理');
    expect(wrapper.text()).toContain('0 接纳 · 0 跳过 · 0 暂缓');expect(wrapper.get('[data-test=collection-confirm]').attributes('disabled')).toBeDefined();expect(wrapper.find('[data-ad-filename]').exists()).toBe(false);
    await wrapper.get('[data-test=review-issue-filter]').setValue('read_error');
    await wrapper.get('[data-test=view-later-completed]').trigger('click');expect(wrapper.findAll('.review-row')).toHaveLength(20);await editItem(wrapper,'old-0');expect(wrapper.find('.item-card fieldset').exists()).toBe(false);
    const evidence=wrapper.get('[data-test=completed-later]');expect(evidence.text()).toContain('Work #201 · LocalWork #301');expect(evidence.text()).toContain('后续批次完成时间');expect(evidence.findAll('a').map(link=>link.attributes('href'))).toEqual(['/local-admission?collection=later-collection','/library/17/works/401']);
    await closeReviewDialog(wrapper);await wrapper.get('[data-test=collection-confirm]').trigger('click');expect(api.executeAdmissionCollection).not.toHaveBeenCalled();expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();expect(api.refreshAdmissionCollectionDirectories).not.toHaveBeenCalled();
  });
  it('separates partial later coverage from unresolved historical containers and keeps the failure history',async()=>{
    const currentTotals={completedLater:1,pending:1,unresolved:1};
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection('partial'),currentTotals,remainingCount:1,error:'历史锁错误',batches:[{...batch(),state:'needs_review',currentTotals,error:'历史锁错误'}]});
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...item('old-completed'),currentDisposition:completedLater,nextAction:'resume_plan',lastError:'旧项失败'},{...item('old-container','D'),currentDisposition:{status:'unresolved'},nextAction:'prepare_preview'}],total:2,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one');expect(wrapper.text()).toContain('后续部分覆盖');expect(wrapper.text()).toContain('历史锁错误');expect(wrapper.text()).toContain('旧项失败');expect(wrapper.get('[data-test=completion-unresolved]').text()).toContain('不按历史容器条数推算剩余作品');expect(wrapper.find('[data-test=completed-later]').exists()).toBe(true);
    expect(wrapper.findAll('button').some(button=>button.text()==='核对后重试原计划'||button.text()==='核对后继续原批次')).toBe(false);expect(wrapper.get('[data-test=collection-remaining]').text()).toContain('剩余 1 项');expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('does not claim unknown container coverage is complete or invent a completion timestamp',async()=>{
    const currentTotals={completedLater:1,pending:3,unresolved:3};
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection('partial'),currentTotals,batches:[{...batch(),state:'needs_review',currentTotals}]});
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...item('known'),currentDisposition:{...completedLater,status:'completed_later',completedAt:null,completionTimeBasis:'unavailable'}},...['container-1','container-2','container-3'].map(key=>({...item(key,'D'),currentDisposition:{status:'unresolved' as const}}))],total:4,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one');expect(wrapper.get('[data-test=completed-later]').text()).toContain('完成时间未单独记录');expect(wrapper.findAll('[data-test=completion-unresolved]')).toHaveLength(3);expect(wrapper.text()).not.toContain('后续批次完成时间');expect(wrapper.text()).toContain('不代表这些历史目录各自仍是一套待入库作品');
  });
  it('lets an already deferred scope item explicitly stay manual-deferred before the bulk scope confirmation',async()=>{
    const rows=['one','two'].map(key=>({...item(key),scopeReviewRequired:true as const,suggestedAction:{key,action:'defer' as const,reason:admissionScopeReviewReason}}));
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection(),batches:[batch()]});
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:rows,total:2,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one',false);
    expect((await editItem(wrapper,'one')).get('select').element.value).toBe('defer');
    await (await editItem(wrapper,'one')).get('[data-test=scope-review-keep-deferred]').trigger('click');
    expect(wrapper.get('[data-test=scope-review]').text()).toContain('有 1 个目录需要确认属于本批');
    await wrapper.get('[data-test=scope-review-confirm]').trigger('click');await showAllReview(wrapper);
    expect((await editItem(wrapper,'one')).get('select').element.value).toBe('defer');
    expect((await editItem(wrapper,'two')).get('select').element.value).toBe('new');
    await (await savedStateButton(wrapper)).trigger('click');await flushPromises();
    expect((await editItem(wrapper,'one')).get('select').element.value).toBe('defer');expect(wrapper.find('[data-test=scope-review]').exists()).toBe(false);
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('separately confirms 77 legacy safe scopes without overwriting manual choices or executing, and retains the result after refresh and reread',async()=>{
    let fresh=false;
    const records=Array.from({length:80},(_,index):AdmissionItem=>({...item(`scope-${index}`,index===77?'D':'A'),sourceRelativePath:`目录-${index}`,reviewFingerprint:'same',scopeReviewRequired:true,suggestedAction:{key:`scope-${index}`,action:'defer',reason:admissionScopeReviewReason},...(index===77?{needsBoundaryReview:true,structureWarnings:['作品边界仍待核对']}:{})}));
    const saved=records.filter((_,index)=>index!==77).map(record=>{const index=Number(record.key.slice(6));return {batchId:index<40?'a':'b',creatorId:index<40?17:88,item:{...record,scopeReviewRequired:undefined},action:{key:record.key,action:index===79?'skip' as const:'defer' as const,selectionOrigin:'manual' as const,approvedAds:[],acceptSourceIds:[],...(index===0?{cancelledAds:record.ads.map(ad=>ad.relativePath)}:{}),reason:index===78?'用户明确暂缓':index===79?'用户明确跳过':admissionScopeReviewReason}};});
    saveAdmissionDraft('collection-one',saved);
    vi.mocked(api.fetchAdmissionCollection).mockImplementation(async id=>({...collection(),id,batches:[batch(fresh?'new-a':'a'),batch(fresh?'new-b':'b',88)]}));
    vi.mocked(api.fetchAdmissionItems).mockImplementation(async id=>{const rows=records.slice(id.endsWith('a')?0:40,id.endsWith('a')?40:80).map(record=>({...record,key:fresh?`fresh-${record.key}`:record.key,reviewFingerprint:fresh?'changed':'same',suggestedAction:{...record.suggestedAction!,key:fresh?`fresh-${record.key}`:record.key}}));return {items:rows,total:rows.length,page:1,pageSize:100};});
    vi.mocked(api.refreshAdmissionCollectionDirectories).mockImplementation(async()=>{fresh=true;return {...collection(),id:'reread'};});
    const {wrapper}=await render('?collection=collection-one',false);
    const scope=wrapper.get('[data-test=scope-review]');expect(scope.element.tagName).toBe('SECTION');
    expect(scope.text()).toContain('范围待确认，不代表文件冲突');expect(scope.text()).toContain('77 个未发现候选的目录可预选 · 1 个仍需判断');
    expect(scope.findAll('section')).toHaveLength(2);expect(scope.text()).toContain('甲别名 / 目录-0');
    expect(wrapper.text()).toContain('0 接纳 · 1 跳过 · 79 暂缓');
    expect(api.refreshAdmissionCollectionDirectories).not.toHaveBeenCalled();expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
    await wrapper.get('[data-test=scope-review-confirm]').trigger('click');await flushPromises();
    expect(wrapper.find('[data-test=scope-review]').exists()).toBe(false);expect(wrapper.text()).toContain('77 接纳 · 1 跳过 · 2 暂缓');
    const current=JSON.parse(sessionStorage.getItem('cosgallery:admission:tab-drafts')!).find((draft:{id:string})=>draft.id==='collection-one');
    expect(current.entries.find((entry:{key:string})=>entry.key==='scope-0').action).toMatchObject({scopeConfirmed:true,selectionOrigin:'automatic',approvedAds:[]});
    expect(current.entries.find((entry:{key:string})=>entry.key==='scope-77').action).toMatchObject({action:'defer',scopeConfirmed:true});
    expect(current.entries.find((entry:{key:string})=>entry.key==='scope-78').action).toMatchObject({action:'defer',selectionOrigin:'manual',reason:'用户明确暂缓'});
    await (await savedStateButton(wrapper)).trigger('click');await flushPromises();expect(wrapper.find('[data-test=scope-review]').exists()).toBe(false);
    wrapper.unmount();const returned=await render('?collection=collection-one',false);
    expect(returned.wrapper.find('[data-test=scope-review]').exists()).toBe(false);expect(returned.wrapper.text()).toContain('77 接纳 · 1 跳过 · 2 暂缓');
    await returned.wrapper.get('[data-test=collection-repreview]').trigger('click');await flushPromises();
    expect(returned.router.currentRoute.value.query.collection).toBe('reread');expect(returned.wrapper.find('[data-test=scope-review]').exists()).toBe(false);
    expect(returned.wrapper.text()).toContain('77 接纳 · 1 跳过 · 2 暂缓');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('opens remaining deferred work directly as a linked draft, keeping boundary review and manual deferral',async()=>{
    const done={...collection('completed'),remainingCount:1,totals:{...collection().totals,completed:3,deferred:1}};
    const next={...collection(),id:'remaining-draft',remainingCount:0,previousCollectionId:done.id,batches:[batch('remaining')]};
    vi.mocked(api.fetchAdmissionCollection).mockImplementation(async id=>id===done.id?done:next);
    vi.mocked(api.previewRemainingAdmissionCollection).mockResolvedValue(next);
    vi.mocked(api.fetchAdmissionItems).mockImplementation(async id=>({items:id==='remaining'?[{...item('complex','D'),needsBoundaryReview:true,structureWarnings:['两个含媒体分支'],suggestedAction:{key:'complex',action:'defer',reason:'用户暂缓'}}]:[{...item('done'),state:'completed'}],total:1,page:1,pageSize:100}));
    const {wrapper,router}=await render('?collection=collection-one',false);
    expect(wrapper.text()).toContain('3 已完成');expect(wrapper.text()).toContain('尚未执行的暂缓目录 1 项');
    expect(wrapper.text()).not.toContain('本批处理完成');
    await wrapper.get('[data-test=collection-remaining]').trigger('click');await flushPromises();
    expect(api.previewRemainingAdmissionCollection).toHaveBeenCalledExactlyOnceWith(done.id);
    expect(router.currentRoute.value.query.collection).toBe(next.id);
    expect(wrapper.text()).toContain('核对本批图集');expect(wrapper.text()).toContain('两个含媒体分支');
    expect(wrapper.get('.review-row').element.tagName).toBe('ARTICLE');
    expect((await editItem(wrapper,'complex')).get('select').element.value).toBe('defer');
    expect(button(wrapper,'查看上次预览')).toBeTruthy();
    expect(api.fetchAdmissionWorkspace).not.toHaveBeenCalled();expect(api.executeAdmissionCollection).not.toHaveBeenCalled();expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('retains original results on a rejected continuation and never falls back to replay',async()=>{
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection('partial'),remainingCount:1});
    vi.mocked(api.previewRemainingAdmissionCollection).mockRejectedValue(new RequestError('仍有活动任务，请稍后再核对',409));
    const {wrapper,router}=await render('?collection=collection-one',false);
    await wrapper.get('[data-test=collection-remaining]').trigger('click');await flushPromises();
    expect(router.currentRoute.value.query.collection).toBe('collection-one');expect(wrapper.text()).toContain('仍有活动任务');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('cleans only after an explicit result action and renders returned parent outcomes',async()=>{
    const result={...collection('completed'),remainingCount:0,batches:[{...batch(),parentCleanup:{status:'not_empty' as const,message:'非空父目录保持'}},{...batch('b',88),parentCleanup:{status:'recycled' as const,message:'空父目录已送入Windows回收站'}}]};
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue(result);vi.mocked(api.cleanupAdmissionCollectionParents).mockResolvedValue(result);
    const {wrapper}=await render('?collection=collection-one',false);
    expect(wrapper.find('[data-test=collection-remaining]').exists()).toBe(false);
    await button(wrapper,'更新进度').trigger('click');await flushPromises();expect(api.cleanupAdmissionCollectionParents).not.toHaveBeenCalled();
    await wrapper.get('[data-test=collection-cleanup-parents]').trigger('click');await flushPromises();
    expect(api.cleanupAdmissionCollectionParents).toHaveBeenCalledExactlyOnceWith('collection-one');
    expect(wrapper.text()).toContain('博主甲：非空父目录保持');expect(wrapper.text()).toContain('博主乙：空父目录已送入Windows回收站');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it.each(['draft','queued','running'] as const)('does not offer remaining or cleanup writes for %s collections',async state=>{
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection(state),remainingCount:2});
    const {wrapper}=await render('?collection=collection-one',false);
    expect(wrapper.find('[data-test=collection-remaining]').exists()).toBe(false);expect(wrapper.find('[data-test=collection-cleanup-parents]').exists()).toBe(false);
    expect(api.previewRemainingAdmissionCollection).not.toHaveBeenCalled();expect(api.cleanupAdmissionCollectionParents).not.toHaveBeenCalled();
  });
  it('clears a stale draft progress alert when execution immediately returns a completed collection',async()=>{
    const {wrapper}=await render('?collection=collection-one');
    vi.mocked(api.fetchAdmissionCollection).mockRejectedValueOnce(new Error('temporary draft error'));
    await (await savedStateButton(wrapper)).trigger('click');await flushPromises();await closeReviewDialog(wrapper);
    expect(wrapper.get('[data-test=collection-sync-error]').text()).toContain('temporary draft error');
    vi.mocked(api.executeAdmissionCollection).mockResolvedValue(collection('completed'));
    await wrapper.get('[data-test=collection-confirm]').trigger('click');
    for(const input of wrapper.get('[role=dialog]').findAll('input'))await input.setValue(true);
    await wrapper.get('[data-test=collection-execute]').trigger('click');await flushPromises();
    expect(api.executeAdmissionCollection).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-test=collection-sync-error]').exists()).toBe(false);
  });
  it('reconciles changed saved ad evidence on status refresh while keeping cancellation and request authority',async()=>{
    const original={...item('a-first'),reviewFingerprint:'same-manifest'};
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection(),batches:[batch()]});
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[original],total:1,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one');await (await openAds(wrapper)).get('[data-test=ads-clear-all]').trigger('click');
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...original,ads:[...original.ads,{relativePath:'新增广告.url',size:20}]}],total:1,page:1,pageSize:100});
    await (await savedStateButton(wrapper)).trigger('click');await flushPromises();
    await openAds(wrapper);expect(wrapper.get('[data-ad-filename="492.jpg"] input').element.checked).toBe(false);
    expect(wrapper.get('[data-ad-filename="新增广告.url"] input').element.checked).toBe(true);
    expect(api.repreviewAdmissionCollection).not.toHaveBeenCalled();expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('starts with pending items across creators and shows their boundary and action controls inline',async()=>{
    const {wrapper}=await render('?collection=collection-one',false);
    expect(wrapper.findAll('.review-row').map(card=>card.attributes('data-item-key'))).toEqual(['a-candidate','b-complex']);
    expect(wrapper.find('[data-test=collection-select-safe]').exists()).toBe(false);
    expect(wrapper.get('[data-test=collection-repreview]').text()).toBe('重新读取并核对');
    expect(wrapper.get('[data-item-key="b-complex"]').text()).toContain('目录边界提示');
    expect(wrapper.get('[data-item-key="b-complex"]').text()).toContain('多个含媒体子目录');
    expect(wrapper.findAll('.review-row .item-card select')).toHaveLength(2);
    expect(wrapper.find('[data-test=review-item-open]').exists()).toBe(false);
    expect(wrapper.find('[data-test=review-item-dialog]').exists()).toBe(false);
    await wrapper.get('input[aria-label="搜索本批作品或博主"]').setValue('博主乙');
    expect(wrapper.findAll('.review-row')).toHaveLength(1);
    await wrapper.get('input[aria-label="搜索本批作品或博主"]').setValue('');
    await wrapper.get('[data-test=review-status-selected]').trigger('click');
    expect(wrapper.findAll('.review-row')).toHaveLength(2);
    expect(wrapper.findAll('.review-row').every(row=>!row.element.hasAttribute('open'))).toBe(true);
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('immediately moves an admitted row out of pending and keeps it editable under selected',async()=>{
    const {wrapper,router}=await render('?collection=collection-one',false);
    await wrapper.get('[data-test=admission-item-a-candidate] select').setValue('new');
    expect(wrapper.find('[data-item-key="a-candidate"]').exists()).toBe(false);
    expect(wrapper.findAll('.review-row')).toHaveLength(1);
    expect(wrapper.get('[data-test=review-status-pending]').text()).toContain('1');
    await wrapper.get('[data-test=review-status-selected]').trigger('click');
    expect(wrapper.find('[data-item-key="a-candidate"]').exists()).toBe(true);
    await wrapper.get('[data-test=admission-item-a-candidate] input[maxlength="500"]').setValue('本次确认名称');
    expect(wrapper.get('[data-test=admission-item-a-candidate] input[maxlength="500"]').element.value).toBe('本次确认名称');
    await wrapper.get('[data-test=review-status-pending]').trigger('click');
    expect(wrapper.find('[data-item-key="a-candidate"]').exists()).toBe(false);
    await router.push('/local-admission?collection=another');await flushPromises();
    expect(wrapper.find('[data-test=review-item-dialog]').exists()).toBe(false);
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('keeps an incomplete existing-work choice pending until its target is explicitly selected',async()=>{
    const work={workId:91,title:'已有关联作品',catalogNo:1,images:2,videos:0,thumbnailUrl:null,primaryLocalWorkId:19,localState:'available',originalDirectories:['原目录'],sources:[]};
    vi.mocked(api.fetchAdmissionItems).mockImplementation(async id=>({items:id==='a'?[item('a-first'),{...item('a-candidate','B'),candidates:[work]}]:[item('b-complex','D')],total:id==='a'?2:1,page:1,pageSize:100}));
    const {wrapper}=await render('?collection=collection-one',false);
    await wrapper.get('[data-test=admission-item-a-candidate] select').setValue('existing');
    expect(wrapper.find('[data-item-key="a-candidate"]').exists()).toBe(true);
    const editor=wrapper.get('[data-test=admission-item-a-candidate]');
    await editor.findAll('button').find(entry=>entry.text()==='选择此已有作品')!.trigger('click');
    expect(wrapper.find('[data-item-key="a-candidate"]').exists()).toBe(false);
    expect(wrapper.get('[data-test=review-status-pending]').text()).toContain('1');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('keeps a same-work choice pending until its peer is selected, without admitting on a step switch',async()=>{
    const {wrapper}=await render('?collection=collection-one',false);
    await wrapper.get('[data-test=admission-item-a-candidate] select').setValue('same-as');
    expect(wrapper.find('[data-item-key="a-candidate"]').exists()).toBe(true);
    await wrapper.get('[data-test=admission-item-a-candidate]').findAll('select')[1]!.setValue('a-first');
    expect(wrapper.find('[data-item-key="a-candidate"]').exists()).toBe(false);
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it.each(['queued','running','completed'] as const)('does not reopen the committed scope from the %s result step',async state=>{
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue(collection(state));
    const {wrapper}=await render('?collection=collection-one',false);
    expect(wrapper.get('[data-test=admission-step-select]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test=admission-step-review]').attributes('disabled')).toBeDefined();
    expect(api.fetchAdmissionCollectionScope).not.toHaveBeenCalled();
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('opens accessible help, ads and batch details without a write and restores focus on Escape',async()=>{
    const {wrapper}=await render('?collection=collection-one',false),host=wrapper.element;document.body.appendChild(host);
    expect(wrapper.get('.step-tools').findAll('button').map(entry=>entry.text())).toEqual(['入库记录','批次详情','核对说明']);
    for(const [open,dialog] of [['admission-history-open','admission-history-dialog'],['review-help-open','review-help-dialog'],['review-ads-open','review-ads-dialog'],['collection-details-open','collection-details-dialog']]){
      const trigger=wrapper.get(`[data-test=${open}]`);(trigger.element as HTMLElement).focus();await trigger.trigger('click');await flushPromises();
      expect(wrapper.get(`[data-test=${dialog}]`).attributes('aria-modal')).toBe('true');
      expect(wrapper.get(`[data-test=${dialog}]`).find('details').exists()).toBe(false);
      document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await flushPromises();
      expect(wrapper.find(`[data-test=${dialog}]`).exists()).toBe(false);expect(document.activeElement).toBe(trigger.element);
    }
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();expect(api.refreshAdmissionCollectionDirectories).not.toHaveBeenCalled();
    wrapper.unmount();host.remove();
  });
  it('replaces the inline editors when a reread publishes a new draft without carrying old component identity',async()=>{
    const next={...collection(),id:'fresh-draft',batches:[batch('fresh')]};
    vi.mocked(api.refreshAdmissionCollectionDirectories).mockResolvedValue(next);
    vi.mocked(api.fetchAdmissionCollection).mockImplementation(async id=>id==='fresh-draft'?next:collection());
    const {wrapper,router}=await render('?collection=collection-one',false);
    await editItem(wrapper,'a-candidate');
    await wrapper.get('[data-test=collection-repreview]').trigger('click');await flushPromises();
    expect(router.currentRoute.value.query.collection).toBe('fresh-draft');
    expect(wrapper.find('[data-test=review-item-dialog]').exists()).toBe(false);
    expect(wrapper.find('[data-item-key="a-candidate"]').exists()).toBe(false);
    expect(api.refreshAdmissionCollectionDirectories).toHaveBeenCalledExactlyOnceWith('collection-one');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('bulk-selects filtered known identities without replacing manual directory choices or unknown identities',async()=>{
    const {wrapper}=await render();
    await wrapper.get('[data-folder="甲别名"] input[type=checkbox]').setValue(true);await flushPromises();
    await wrapper.get('[data-folder="甲别名"] .directory-grid input').setValue(false);
    await wrapper.get('input[aria-label="筛选等待区博主"]').setValue('博主乙');
    await wrapper.get('[data-test=select-matched-creators]').trigger('click');await flushPromises();
    await wrapper.get('input[aria-label="筛选等待区博主"]').setValue('');
    expect(wrapper.get('[data-folder="未明确身份"] input[type=checkbox]').element.checked).toBe(false);
    expect(wrapper.get('[data-folder="甲别名"] .directory-grid input').element.checked).toBe(false);
    expect(wrapper.get('[data-folder="博主乙"] input[type=checkbox]').element.checked).toBe(true);
    expect(api.fetchAdmissionDirectories).toHaveBeenCalledTimes(2);
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
  });
  it('does not bulk-select two parent directories matching the same canonical creator',async()=>{
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValue({...workspace,items:[...workspace.items,{...workspace.items[0]!,name:'另一个甲目录'}]});
    const {wrapper}=await render();await wrapper.get('[data-test=select-matched-creators]').trigger('click');await flushPromises();
    expect(api.fetchAdmissionDirectories).toHaveBeenCalledExactlyOnceWith(88,'博主乙');
    expect(wrapper.get('[data-folder="甲别名"] input[type=checkbox]').element.checked).toBe(false);
  });
  it('shows creator names and links between previews without automatically executing either version',async()=>{
    const current={...collection(),previousCollectionId:'previous',nextCollectionIds:['newer']};
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue(current);
    vi.mocked(api.fetchAdmissionCollections).mockResolvedValue({items:[current],page:1,pageSize:20,total:1});
    const {wrapper,router}=await render('?collection=collection-one',false);
    const historyToggle=wrapper.get('[data-test=admission-history-open]');
    expect(historyToggle.attributes('aria-haspopup')).toBe('dialog');
    expect(wrapper.find('.history').exists()).toBe(false);
    await historyToggle.trigger('click');
    expect(wrapper.get('.history').attributes('role')).toBe('dialog');
    expect(wrapper.get('.history').text()).toContain('博主甲、博主乙');
    expect(wrapper.get('.history').text()).toContain('已有 1 份后续预览');
    await closeReviewDialog(wrapper);
    expect(wrapper.find('.history').exists()).toBe(false);
    await button(wrapper,'查看后续预览 · newer').trigger('click');await flushPromises();
    expect(router.currentRoute.value.query.collection).toBe('newer');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('closes history when opening a saved batch or leaving the module without executing a task',async()=>{
    vi.mocked(api.fetchAdmissionCollections).mockResolvedValue({items:[{...collection(),id:'history-batch'}],page:1,pageSize:20,total:1});
    vi.mocked(api.fetchAdmissionCollection).mockImplementation(async id=>({...collection(),id}));
    const {wrapper,router}=await renderKept('?collection=collection-one');
    await wrapper.get('[data-test=admission-history-open]').trigger('click');
    await wrapper.get('[data-test=admission-history-dialog] li button').trigger('click');await flushPromises();
    expect(router.currentRoute.value.query.collection).toBe('history-batch');
    expect(wrapper.find('[data-test=admission-history-dialog]').exists()).toBe(false);
    await wrapper.get('[data-test=admission-history-open]').trigger('click');
    await router.push('/creator-admission/costuan');await flushPromises();
    await router.push('/creator-admission/local?collection=history-batch');await flushPromises();
    expect(wrapper.find('[data-test=admission-history-dialog]').exists()).toBe(false);
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('keeps exact confirmation scope collapsed under per-creator summaries and omits UI provenance from execution',async()=>{
    const {wrapper}=await render('?collection=collection-one',false);
    await closeReviewDialog(wrapper);await wrapper.get('[data-test=collection-confirm]').trigger('click');
    const dialog=wrapper.get('[role=dialog]');
    expect(dialog.findAll('.confirmation-list>details').every(row=>!row.element.hasAttribute('open'))).toBe(true);
    expect(dialog.text()).toContain('1 接纳 · 0 跳过 · 1 暂缓');
    expect(dialog.text()).toContain('R:/图库/a-first');expect(dialog.text()).toContain('附件/推广.txt');
    for(const check of dialog.findAll('input'))await check.setValue(true);
    await dialog.get('[data-test=collection-execute]').trigger('click');await flushPromises();
    const payload=JSON.stringify(vi.mocked(api.executeAdmissionCollection).mock.calls[0]![1]);
    expect(payload).not.toContain('selectionOrigin');expect(payload).not.toContain('cancelledAds');
  });
  it('offers only checkpoint-supported recovery links even when every item contains an error',async()=>{
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection('partial'),batches:[{...batch(),state:'needs_review'}]});
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[
      {...item('unstarted'),state:'not_started',lastError:'failed',nextAction:'none',nextActionReason:'尚未建立执行记录'},
      {...item('moved'),state:'files_verified',lastError:'failed',nextAction:'review_files'},
      {...item('indexed'),state:'indexed',lastError:'failed',nextAction:'resume_plan'}
    ],total:3,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one',false);
    const links=wrapper.findAll('a').filter(link=>link.text()==='核对文件处置');
    expect(links).toHaveLength(1);expect(links[0]!.attributes('href')).toContain('itemKey=moved');
    expect(wrapper.text()).toContain('尚未执行');expect(wrapper.text()).toContain('尚未建立执行记录');
    expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
    await button(wrapper,'核对后重试原计划').trigger('click');
    await button(wrapper,'确认重试原计划').trigger('click');await flushPromises();
    expect(api.resumeAdmissionCollection).toHaveBeenCalledTimes(1);
    expect(wrapper.findAll('a').some(link=>link.text()==='核对文件处置')).toBe(false);
  });
  it('returns to scope editing with original selections and only includes explicitly selected new directories',async()=>{
    vi.mocked(api.fetchAdmissionCollectionScope).mockResolvedValue({scopes:[{creatorId:17,parent:'甲别名',directories:['第一套'],acceptExistingVersion:true}]});
    const {wrapper}=await render('?collection=collection-one');
    expect(wrapper.find('[data-test=collection-edit-scope]').exists()).toBe(false);
    await wrapper.get('[data-test=admission-step-select]').trigger('click');await flushPromises();
    expect(wrapper.text()).toContain('调整本批导入范围');
    const directories=wrapper.findAll('[data-folder="甲别名"] .directory-grid input');
    expect(directories.map(input=>(input.element as HTMLInputElement).checked)).toEqual([true,false]);
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
    await directories[1].setValue(true);
    vi.mocked(api.repreviewAdmissionCollection).mockResolvedValue({...collection(),id:'replacement'});
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection(),id:'replacement'});
    await wrapper.get('[data-test=collection-preview]').trigger('click');await flushPromises();
    expect(api.repreviewAdmissionCollection).toHaveBeenCalledWith('collection-one',[{creatorId:17,parent:'甲别名',directories:['第一套','第二套'],acceptExistingVersion:true}]);
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
  });
  it.each([['第二套'],['已移走'],['']] as const)('keeps the exact previous selection "%s" across an unreadable restored parent and inline retry',async original=>{
    const directories=original?[original]:[];
    vi.mocked(api.fetchAdmissionCollectionScope).mockResolvedValue({scopes:[{creatorId:17,parent:'甲别名',directories,acceptExistingVersion:true}]});
    vi.mocked(api.fetchAdmissionDirectories).mockRejectedValueOnce(new Error('暂时无法读取目录'));
    const {wrapper}=await render('?collection=collection-one',false);
    await wrapper.get('[data-test=admission-step-select]').trigger('click');await flushPromises();
    const folder=wrapper.get('[data-folder="甲别名"]');
    expect(folder.text()).toContain('暂时无法读取目录');
    expect(folder.text()).not.toContain('原目录已不存在');
    expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeDefined();
    await folder.get('[data-test=folder-retry-dirs]').trigger('click');await flushPromises();
    expect(api.fetchAdmissionDirectories).toHaveBeenCalledTimes(2);
    expect(folder.find('[data-test=folder-retry-dirs]').exists()).toBe(false);
    const selected=folder.findAll('.directory-grid input').map(input=>input.element as HTMLInputElement).filter(input=>input.checked);
    expect(selected.map(input=>input.value)).toEqual(directories);
    expect(folder.text().includes('原目录已不存在')).toBe(original==='已移走');
    expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')===undefined).toBe(original==='第二套');
    expect(api.repreviewAdmissionCollection).not.toHaveBeenCalled();
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('lets users deselect a renamed/missing directory instead of silently dropping or selecting replacements',async()=>{
    vi.mocked(api.fetchAdmissionCollectionScope).mockResolvedValue({scopes:[{creatorId:17,parent:'甲别名',directories:['原目录'],acceptExistingVersion:true}]});
    const {wrapper}=await render('?collection=collection-one');await wrapper.get('[data-test=admission-step-select]').trigger('click');await flushPromises();
    expect(wrapper.text()).toContain('原目录已不存在');expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeDefined();
    const directories=wrapper.findAll('[data-folder="甲别名"] .directory-grid input');
    expect(directories.map(input=>(input.element as HTMLInputElement).checked)).toEqual([false,false,true]);
    expect(directories[2].attributes('disabled')).toBeUndefined();await directories[2].setValue(false);await directories[0].setValue(true);
    expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeUndefined();
    await wrapper.get('[data-test=admission-step-review]').trigger('click');expect(wrapper.text()).toContain('核对本批图集');expect(api.repreviewAdmissionCollection).not.toHaveBeenCalled();expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('rechecks and updates automatic safe choices while retaining an explicit skip',async()=>{
    let fresh=false;
    vi.mocked(api.fetchAdmissionCollection).mockImplementation(async id=>({...collection(),id,batches:[{...batch(fresh?'a2':'a'),totals:{total:2,selected:0,completed:0,skipped:0,deferred:2}}]}));
    vi.mocked(api.fetchAdmissionItems).mockImplementation(async()=>({items:['one','two'].map(name=>({...item(fresh?`new-${name}`:name),sourceRelativePath:name,reviewFingerprint:fresh&&name==='two'?'changed':'same'})),total:2,page:1,pageSize:100}));
    vi.mocked(api.refreshAdmissionCollectionDirectories).mockImplementation(async()=>{fresh=true;return {...collection(),id:'fresh'};});
    const {wrapper,router}=await render('?collection=collection-one');await (await editItem(wrapper,'one')).get('select').setValue('skip');
    await wrapper.get('[data-test=collection-repreview]').trigger('click');await flushPromises();await showAllReview(wrapper);
    expect(router.currentRoute.value.query.collection).toBe('fresh');expect(api.refreshAdmissionCollectionDirectories).toHaveBeenCalledWith('collection-one');expect(api.repreviewAdmissionCollection).not.toHaveBeenCalled();
    expect((await editItem(wrapper,'new-one')).get('select').element.value).toBe('skip');
    expect((await editItem(wrapper,'new-two')).get('select').element.value).toBe('new');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('keeps the original draft and choices when a concurrent confirmation rejects repreview',async()=>{
    vi.mocked(api.refreshAdmissionCollectionDirectories).mockRejectedValue(new RequestError('原批已确认',409));
    const {wrapper,router}=await render('?collection=collection-one');await (await editItem(wrapper,'a-first')).get('select').setValue('skip');
    await wrapper.get('[data-test=collection-repreview]').trigger('click');await flushPromises();
    expect(router.currentRoute.value.query.collection).toBe('collection-one');expect(wrapper.text()).toContain('原批已确认');expect((await editItem(wrapper,'a-first')).get('select').element.value).toBe('skip');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('discovers split directories in review, reports persistent scope changes, and does not inherit the old bundle identity',async()=>{
    let fresh=false;
    const changes={added:['拆分甲','拆分乙','历史范围待核对'].map(name=>({creatorId:17,parent:'甲别名',name})),removed:[{creatorId:17,parent:'甲别名',name:'原合集'}],warnings:['历史草稿没有记录完整范围，新发现目录请核对。']};
    const work={workId:91,title:'原合集对应作品',catalogNo:1,images:2,videos:0,thumbnailUrl:null,primaryLocalWorkId:19,localState:'available',originalDirectories:['原合集'],sources:[]};
    vi.mocked(api.fetchAdmissionCollection).mockImplementation(async id=>({...collection(),id,batches:[batch(fresh?'a2':'a')],...(fresh?{directoryRefresh:changes,previousCollectionId:'collection-one'}:{})}));
    vi.mocked(api.fetchAdmissionItems).mockImplementation(async()=>({items:fresh?[
      {...item('stable-new'),sourceRelativePath:'保留人工判断',reviewFingerprint:'same'},
      {...item('child-a'),sourceRelativePath:'拆分甲'},
      {...item('child-b'),sourceRelativePath:'拆分乙'},
      {...item('legacy-new'),sourceRelativePath:'历史范围待核对',suggestedAction:{key:'legacy-new',action:'defer',reason:'历史范围待核对'}},
    ]:[{...item('stable'),sourceRelativePath:'保留人工判断',reviewFingerprint:'same'},{...item('bundle','D'),sourceRelativePath:'原合集',candidates:[work],suggestedAction:{key:'bundle',action:'existing',workId:91,approvedAds:['原合集广告.txt']}}],total:fresh?4:2,page:1,pageSize:100}));
    vi.mocked(api.refreshAdmissionCollectionDirectories).mockImplementation(async()=>{fresh=true;return {...collection(),id:'fresh',directoryRefresh:changes};});
    const {wrapper,router}=await render('?collection=collection-one');
    await (await editItem(wrapper,'stable')).get('select').setValue('defer');
    await wrapper.get('[data-test=collection-repreview]').trigger('click');await flushPromises();await showAllReview(wrapper);
    expect(api.refreshAdmissionCollectionDirectories).toHaveBeenCalledExactlyOnceWith('collection-one');
    expect(api.fetchAdmissionWorkspace).not.toHaveBeenCalled();expect(api.fetchAdmissionDirectories).not.toHaveBeenCalled();
    expect(router.currentRoute.value.query.collection).toBe('fresh');
    expect(wrapper.text()).toContain('新增目录 3 个、移出目录 1 个');
    expect(wrapper.get('[data-test=directory-refresh]').text()).toContain('移出：甲别名 / 原合集');
    expect(wrapper.get('[data-test=directory-refresh]').text()).toContain('新增：甲别名 / 拆分甲');
    expect(wrapper.get('[data-test=directory-refresh]').text()).toContain(changes.warnings[0]);
    expect((await editItem(wrapper,'stable-new')).get('select').element.value).toBe('defer');
    expect((await editItem(wrapper,'legacy-new')).get('select').element.value).toBe('defer');
    expect((await editItem(wrapper,'child-a')).get('select').element.value).toBe('new');
    expect((await editItem(wrapper,'child-a')).text()).not.toContain(work.title);
    expect((await editItem(wrapper,'child-a')).text()).not.toContain('原合集广告.txt');
    expect(wrapper.find('[data-test=admission-item-bundle]').exists()).toBe(false);
    wrapper.unmount();const returned=await render('?collection=fresh');
    expect(returned.wrapper.get('[data-test=directory-refresh]').text()).toContain('新增 3 个 · 移出 1 个');
    expect(api.refreshAdmissionCollectionDirectories).toHaveBeenCalledTimes(1);
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('preselects safe items once, preserves manual defer on refresh/return, and only reselects on explicit request',async()=>{
    const {wrapper}=await render('?collection=collection-one');
    expect((await editItem(wrapper,'a-first')).get('select').element.value).toBe('new');
    expect((await editItem(wrapper,'a-candidate')).get('select').element.value).toBe('defer');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
    await (await editItem(wrapper,'a-first')).get('select').setValue('defer');
    await (await savedStateButton(wrapper)).trigger('click');await flushPromises();
    expect((await editItem(wrapper,'a-first')).get('select').element.value).toBe('defer');
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
    wrapper.unmount();const returned=await render();
    expect(returned.router.currentRoute.value.query.collection).toBe('collection-one');
    expect((await editItem(returned.wrapper,'a-first')).get('select').element.value).toBe('defer');
    await (await editItem(returned.wrapper,'a-first')).get('select').setValue('new');
    expect((await editItem(returned.wrapper,'a-first')).get('select').element.value).toBe('new');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('returns from an album to the same result via the bare workspace entry without replaying',async()=>{
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue(collection('completed'));
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...item('done'),postId:123,state:'completed'}],total:1,page:1,pageSize:100});
    const {wrapper,router}=await render('?collection=collection-one');
    await button(wrapper,'查看已完成与跳过项目').trigger('click');
    await wrapper.findAll('a').find(link=>link.text()==='查看图集')!.trigger('click');await flushPromises();
    expect(router.currentRoute.value.name).toBe('canonical-work-gallery');wrapper.unmount();
    const returned=await render();expect(returned.router.currentRoute.value.query.collection).toBe('collection-one');
    expect(returned.wrapper.text()).toContain('本批执行已结束');expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
    const reads=vi.mocked(api.fetchAdmissionWorkspace).mock.calls.length;
    await button(returned.wrapper,'新建批次').trigger('click');await flushPromises();
    expect(api.fetchAdmissionWorkspace).toHaveBeenCalledTimes(reads+1);
    expect(returned.router.currentRoute.value.query.collection).toBeUndefined();expect(returned.wrapper.text()).toContain('选择这次要入库的图集');
    returned.wrapper.unmount();const fresh=await render();expect(fresh.router.currentRoute.value.query.collection).toBeUndefined();
  });
  it('discards an unavailable remembered batch without falling back to cached results or looping',async()=>{
    sessionStorage.setItem('cosgallery:admission:last-collection','missing');
    vi.mocked(api.fetchAdmissionCollection).mockRejectedValue(new RequestError('批次不存在',404));
    const {wrapper}=await render();expect(wrapper.text()).toContain('批次不存在');expect(wrapper.text()).toContain('选择这次要入库的图集');
    expect(api.fetchAdmissionCollection).toHaveBeenCalledTimes(1);expect(sessionStorage.getItem('cosgallery:admission:last-collection')).toBeNull();
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('preserves manual choices across two drafts and leaving during a refresh',async()=>{
    vi.mocked(api.fetchAdmissionCollection).mockImplementation(async id=>({...collection(),id}));
    const {wrapper,router}=await render('?collection=first');
    await (await editItem(wrapper,'a-first')).get('select').setValue('skip');
    await router.push('/local-admission?collection=second');await flushPromises();
    await router.push('/local-admission?collection=first');await flushPromises();await showAllReview(wrapper);
    expect((await editItem(wrapper,'a-first')).get('select').element.value).toBe('skip');
    await (await editItem(wrapper,'a-first')).get('select').setValue('defer');
    let release!:(value:Awaited<ReturnType<typeof api.fetchAdmissionItems>>)=>void;
    vi.mocked(api.fetchAdmissionItems).mockReturnValueOnce(new Promise(done=>release=done));
    await (await savedStateButton(wrapper)).trigger('click');await flushPromises();wrapper.unmount();
    const returned=await render('?collection=first');expect((await editItem(returned.wrapper,'a-first')).get('select').element.value).toBe('defer');
    release({items:[item('late')],total:1,page:1,pageSize:100});await flushPromises();
    expect(returned.wrapper.find('[data-test=admission-item-late]').exists()).toBe(false);
  });
  it.each(['new','skip'] as const)('keeps the collection work target aligned with the %s action after editing and draft restoration',async kind=>{
    const work={workId:91,title:'上次作品',catalogNo:1,images:2,videos:0,thumbnailUrl:'/test-first.webp',primaryLocalWorkId:19,
      localState:'available',originalDirectories:['原目录'],sources:[{sourceWorkId:71,title:'上次来源',sourceOrder:'001',mediaSummary:'2P',taskIds:[]}]};
    const candidate:AdmissionItem={...item('a-first','B'),ads:[],candidates:[work],
      suggestedAction:{key:'a-first',action:'existing',workId:91,acceptSourceIds:[71]}};
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[candidate],total:1,page:1,pageSize:100});
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection(),batches:[batch()]});
    const {wrapper}=await render('?collection=collection-one');
    const row=await editItem(wrapper,'a-first');
    expect(row.get('.work-selection').text()).toContain(work.title);
    expect(row.text()).toContain('上次来源');
    await row.get('select').setValue(kind);
    await wrapper.get('[data-test=collection-confirm]').trigger('click');
    expect.soft(wrapper.get('.confirmation-list').text()).not.toContain(work.title);
    await button(wrapper,'返回核对').trigger('click');
    await row.get('select').setValue('existing');
    expect.soft(row.find('.work-selection').exists()).toBe(false);
    expect.soft(row.text()).not.toContain('上次来源');
    await wrapper.get('[data-test=collection-confirm]').trigger('click');
    await wrapper.get('[role=dialog] input').setValue(true);
    expect(wrapper.get<HTMLButtonElement>('[data-test=collection-execute]').element.disabled).toBe(true);
    wrapper.unmount();
    saveAdmissionDraft('collection-one',[{batchId:'a',creatorId:17,item:candidate,
      action:{key:candidate.key,action:kind,displayTitle:candidate.displayTitle,selectionOrigin:'manual',acceptSourceIds:[],approvedAds:[]}}]);
    const {wrapper:reopened}=await render('?collection=collection-one');
    const restored=await editItem(reopened,'a-first');
    expect(restored.get<HTMLSelectElement>('select').element.value).toBe(kind);
    await reopened.get('[data-test=collection-confirm]').trigger('click');
    expect.soft(reopened.get('.confirmation-list').text()).not.toContain(work.title);
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('shows the actual pending Work id rather than an older cached draft Work on retry',async()=>{
    const work={workId:91,title:'旧展示作品',catalogNo:1,images:2,videos:0,thumbnailUrl:null,primaryLocalWorkId:19,localState:'available',originalDirectories:['原目录'],sources:[]};
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...item('a-first','B'),candidates:[work]}],total:1,page:1,pageSize:100});
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection(),batches:[batch()]});
    const {wrapper}=await render('?collection=collection-one');await (await editItem(wrapper,'a-first')).get('select').setValue('existing');await button(wrapper,'选择此已有作品').trigger('click');wrapper.unmount();
    const original={requestKey:'old-receipt',confirmed:true,batches:[{batchId:'a',acceptExistingVersion:false,actions:[{key:'a-first',action:'existing',workId:92,approvedAds:[],acceptSourceIds:[]}]}]};
    localStorage.setItem('cosgallery:admission:collection:collection-one',JSON.stringify(original));
    const returned=await render('?collection=collection-one');await editItem(returned.wrapper,'a-first');expect(returned.wrapper.text()).toContain('对应作品 #92');expect(returned.wrapper.text()).not.toContain('对应：旧展示作品');
    await closeReviewDialog(returned.wrapper);await returned.wrapper.get('[data-test=collection-confirm]').trigger('click');expect(returned.wrapper.get('[role=dialog]').text()).toContain('作品 #92');expect(returned.wrapper.get('[role=dialog]').text()).not.toContain('旧展示作品');
    await returned.wrapper.get('[role=dialog] input').setValue(true);await returned.wrapper.get('[data-test=collection-execute]').trigger('click');await flushPromises();expect(vi.mocked(api.executeAdmissionCollection).mock.calls[0]![1]).toEqual(original);
  });
  it('also saves edits made while refresh status is in flight before loading the item pages',async()=>{
    const {wrapper}=await render('?collection=collection-one');
    let status!:(value:AdmissionCollection)=>void,items!:(value:Awaited<ReturnType<typeof api.fetchAdmissionItems>>)=>void;
    vi.mocked(api.fetchAdmissionCollection).mockReturnValueOnce(new Promise(done=>status=done));
    vi.mocked(api.fetchAdmissionItems).mockReturnValueOnce(new Promise(done=>items=done));
    await (await savedStateButton(wrapper)).trigger('click');
    await (await editItem(wrapper,'a-first')).get('select').setValue('defer');
    status(collection());await flushPromises();wrapper.unmount();
    const returned=await render('?collection=collection-one');expect((await editItem(returned.wrapper,'a-first')).get('select').element.value).toBe('defer');
    items({items:[],total:0,page:1,pageSize:100});await flushPromises();
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('does not default-select suspicious A metadata or overwrite original pending actions',async()=>{
    const records=[{...item('boundary'),needsBoundaryReview:true},{...item('conflict'),conflicts:['目标存在']},{...item('suggested'),suggestedAction:{key:'suggested',action:'defer' as const,approvedAds:[],acceptSourceIds:[]}},item('safe')];
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection(),batches:[batch()]});vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:records,total:4,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one');
    const kinds=[];for(const key of ['boundary','conflict','suggested','safe'])kinds.push((await editItem(wrapper,key)).get('select').element.value);expect(kinds).toEqual(['defer','defer','defer','new']);
    await closeReviewDialog(wrapper);expect(wrapper.find('[role=dialog]').exists()).toBe(false);
  });
  it('fills only undecided safe A items without overwriting manual identities, skips, titles, primary choices or ads',async()=>{
    const work={workId:91,title:'已选作品',catalogNo:1,images:2,videos:0,thumbnailUrl:null,primaryLocalWorkId:19,localState:'available',originalDirectories:['原目录'],sources:[]};
    const records=[{...item('existing'),candidates:[work]},item('skip'),{...item('edited'),suggestedAction:{key:'edited',action:'new' as const,displayTitle:'上次名称',primary:true,approvedAds:['492.jpg']}},item('copy'),item('undecided'),item('candidate','B'),item('complex','D')];
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection(),batches:[batch()]});vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:records,total:records.length,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one');await (await editItem(wrapper,'existing')).get('select').setValue('existing');await button(wrapper,'选择此已有作品').trigger('click');await (await editItem(wrapper,'skip')).get('select').setValue('skip');
    const edited=(await editItem(wrapper,'edited'));await edited.get('input:not([type=checkbox])').setValue('用户修改的标题');await edited.get('.item-ads input[value="492.jpg"]').setValue(false);await edited.get('.item-ads input[value="附件/推广.txt"]').setValue(true);
    await (await editItem(wrapper,'copy')).get('select').setValue('same-as');await (await editItem(wrapper,'copy')).findAll('select')[1]!.setValue('edited');

    expect((await editItem(wrapper,'candidate')).get('select').element.value).toBe('defer');expect((await editItem(wrapper,'complex')).get('select').element.value).toBe('defer');
    await closeReviewDialog(wrapper);await wrapper.get('[data-test=collection-confirm]').trigger('click');for(const input of wrapper.get('[role=dialog]').findAll('input'))await input.setValue(true);await wrapper.get('[data-test=collection-execute]').trigger('click');await flushPromises();
    const actions=vi.mocked(api.executeAdmissionCollection).mock.calls[0]![1].batches[0]!.actions;
    expect(actions[0]).toMatchObject({action:'existing',workId:91});expect(actions[1]).toMatchObject({action:'skip',approvedAds:[]});expect(actions[2]).toMatchObject({action:'new',displayTitle:'用户修改的标题',primary:true,approvedAds:['附件/推广.txt']});expect(actions[3]).toMatchObject({action:'same-as',sameAsKey:'edited'});expect(actions[4]).toMatchObject({action:'new'});expect(actions.slice(5).map(action=>action.action)).toEqual(['defer','defer']);
  });
  it('releases a conclusively rejected oversized collection payload instead of locking it as an uncertain receipt',async()=>{
    vi.mocked(api.executeAdmissionCollection).mockRejectedValueOnce(new RequestError('Request failed with status 413',413));
    const {wrapper}=await render('?collection=collection-one');await (await openAds(wrapper)).get('[data-test=ads-clear-all]').trigger('click');await closeReviewDialog(wrapper);await wrapper.get('[data-test=collection-confirm]').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=collection-execute]').trigger('click');await flushPromises();
    expect(wrapper.text()).toContain('本批确认内容超过上限，请分小批');expect(wrapper.text()).not.toContain('执行回执尚未确认');expect(localStorage.getItem('cosgallery:admission:collection:collection-one')).toBeNull();expect(wrapper.get('[data-test=collection-repreview]').attributes('disabled')).toBeUndefined();expect(api.executeAdmissionCollection).toHaveBeenCalledTimes(1);
  });
  it('previews two creator scopes once without individual execute calls or automatically creating identities',async()=>{
    const {wrapper}=await render();expect(wrapper.get('[data-folder="未明确身份"] input[type=checkbox]').attributes('disabled')).toBeDefined();
    await wrapper.get('[data-folder="甲别名"] input[type=checkbox]').setValue(true);await wrapper.get('[data-folder="博主乙"] input[type=checkbox]').setValue(true);await flushPromises();
    expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeUndefined();expect(wrapper.find('.stage-actions input[type=checkbox]').exists()).toBe(false);await wrapper.get('[data-test=collection-preview]').trigger('click');await flushPromises();
    expect(api.previewAdmissionCollection).toHaveBeenCalledExactlyOnceWith([{creatorId:17,parent:'甲别名',directories:['第一套','第二套'],acceptExistingVersion:true},{creatorId:88,parent:'博主乙',directories:['第一套','第二套'],acceptExistingVersion:true}]);expect(api.executeAdmissionCollection).not.toHaveBeenCalled();expect(api.executeAdmission).not.toHaveBeenCalled();expect(wrapper.text()).toContain('预览草稿 · 未执行');
  });
  it('confirms all creators centrally, leaves candidates and complex boundaries deferred, and asks separately for ads',async()=>{
    const {wrapper}=await render('?collection=collection-one');
    expect(wrapper.find('[data-test=admission-accept-version]').exists()).toBe(false);await wrapper.get('[data-test=review-help-open]').trigger('click');expect(wrapper.get('[data-test=review-help-dialog]').text()).toContain('已入库的同一作品不重复获取');await closeReviewDialog(wrapper);
    expect((await editItem(wrapper,'a-first')).get('select').element.value).toBe('new');expect((await editItem(wrapper,'a-candidate')).get('select').element.value).toBe('defer');
    await openAds(wrapper);expect(wrapper.get('[data-ad-filename="推广.txt"]').text()).toContain('2 个接纳目录 / 2 个文件 · 已选 2');await closeReviewDialog(wrapper);await wrapper.get('[data-test=collection-confirm]').trigger('click');
    const dialog=wrapper.get('[role=dialog]');expect(dialog.text()).toContain('博主甲');expect(dialog.text()).toContain('博主乙');expect(dialog.text()).toContain('b-complex');await dialog.findAll('input')[0]!.setValue(true);expect(dialog.get('[data-test=collection-execute]').attributes('disabled')).toBeDefined();await dialog.findAll('input')[1]!.setValue(true);await dialog.get('[data-test=collection-execute]').trigger('click');await flushPromises();
    expect(api.executeAdmissionCollection).toHaveBeenCalledTimes(1);const input=vi.mocked(api.executeAdmissionCollection).mock.calls[0]![1];expect(input.batches.map(batch=>batch.batchId)).toEqual(['a','b']);expect(input.batches.map(batch=>batch.actions.map(action=>action.action))).toEqual([['new','defer'],['new','defer']]);expect(input.batches.every(batch=>batch.adsConfirmed===true)).toBe(true);expect(input.batches[1]!.actions[0]!.approvedAds).toEqual(['附件/推广.txt','492.jpg']);expect(api.executeAdmission).not.toHaveBeenCalled();
    expect(vi.mocked(api.executeAdmissionCollection).mock.calls[0]![1].batches.every(batch=>batch.acceptExistingVersion===true)).toBe(true);
  });
  it('preserves cleared advertisement defaults across saved-status refresh, page return and unchanged repreview',async()=>{
    vi.mocked(api.fetchAdmissionCollection).mockImplementation(async id=>({...collection(),id,batches:[batch()]}));
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...item('first'),reviewFingerprint:'same-files'}],total:1,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one');
    expect(wrapper.text()).toContain('广告附件 · 已选 2 项');
    await (await openAds(wrapper)).get('[data-test=ads-clear-all]').trigger('click');
    await (await savedStateButton(wrapper)).trigger('click');await flushPromises();
    expect(wrapper.text()).toContain('广告附件 · 已选 0 项');
    wrapper.unmount();const returned=await render('?collection=collection-one');
    expect(returned.wrapper.text()).toContain('广告附件 · 已选 0 项');
    vi.mocked(api.refreshAdmissionCollectionDirectories).mockResolvedValue({...collection(),id:'fresh'});
    await returned.wrapper.get('[data-test=collection-repreview]').trigger('click');await flushPromises();
    expect(returned.router.currentRoute.value.query.collection).toBe('fresh');
    await showAllReview(returned.wrapper);expect((await editItem(returned.wrapper,'first')).get('select').element.value).toBe('new');
    expect(returned.wrapper.text()).toContain('广告附件 · 已选 0 项');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('limits same-work choices to the active creator and displays boundary notes instead of silently splitting',async()=>{
    const {wrapper}=await render('?collection=collection-one');await (await editItem(wrapper,'a-candidate')).get('select').setValue('same-as');
    const peerSelect=(await editItem(wrapper,'a-candidate')).findAll('select')[1]!;expect(peerSelect.text()).toContain('a-first');expect(peerSelect.text()).not.toContain('b-first');await closeReviewDialog(wrapper);await wrapper.get('[data-test=review-creator]').setValue('b');await editItem(wrapper,'b-complex');expect(wrapper.text()).toContain('目录边界提示');expect(wrapper.text()).toContain('多个含媒体子目录');expect((await editItem(wrapper,'b-complex')).get('select').element.value).toBe('defer');expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('keeps cross-page advertisement choices scoped to all selected creators, preserving skipped and deferred files',async()=>{
    vi.mocked(api.fetchAdmissionItems).mockImplementation(async(id)=>({items:id==='a'?Array.from({length:21},(_,index)=>item(`a-${index}`)):[item('b-first'),item('b-skip')],total:id==='a'?21:2,page:1,pageSize:100}));
    const {wrapper}=await render('?collection=collection-one');await closeReviewDialog(wrapper);await wrapper.get('[data-test=review-creator]').setValue('b');await (await editItem(wrapper,'b-skip')).get('select').setValue('skip');await openAds(wrapper);await wrapper.get('[data-ad-filename="推广.txt"] input').setValue(true);
    expect(wrapper.get('[data-ad-filename="推广.txt"]').text()).toContain('22 个接纳目录 / 22 个文件 · 已选 22');await closeReviewDialog(wrapper);await wrapper.get('[data-test=review-creator]').setValue('a');expect(wrapper.findAll('.review-row')).toHaveLength(20);await button(wrapper,'下一页目录').trigger('click');expect((await editItem(wrapper,'a-20')).get('.item-ads').findAll('input').map(input=>(input.element as HTMLInputElement).checked)).toEqual([true,true]);
  });
  it('restores the exact whole-collection receipt after lost response and a fresh page without replaying child batches',async()=>{
    vi.mocked(api.executeAdmissionCollection).mockRejectedValueOnce(new Error('receipt lost'));const {wrapper}=await render('?collection=collection-one');await (await openAds(wrapper)).get('[data-test=ads-clear-all]').trigger('click');await closeReviewDialog(wrapper);await wrapper.get('[data-test=collection-confirm]').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=collection-execute]').trigger('click');await flushPromises();
    const original=JSON.parse(JSON.stringify(vi.mocked(api.executeAdmissionCollection).mock.calls[0]![1]));wrapper.unmount();const returned=await render('?collection=collection-one');expect(returned.wrapper.text()).toContain('回执尚未确认');expect(returned.wrapper.get('[data-test=collection-repreview]').attributes('disabled')).toBeDefined();await closeReviewDialog(returned.wrapper);await returned.wrapper.get('[data-test=collection-confirm]').trigger('click');await returned.wrapper.get('[role=dialog] input').setValue(true);await returned.wrapper.get('[data-test=collection-execute]').trigger('click');await flushPromises();expect(vi.mocked(api.executeAdmissionCollection).mock.calls[1]![1]).toEqual(original);expect(api.executeAdmission).not.toHaveBeenCalled();
  });
  it('keeps a 500 submission frozen until the identical explicit retry is rejected, then shows a persistent empty reread',async()=>{
    const removed=[{creatorId:17,parent:'甲别名',name:'a-first'},{creatorId:17,parent:'甲别名',name:'a-candidate'},{creatorId:88,parent:'博主乙',name:'b-first'},{creatorId:88,parent:'博主乙',name:'b-complex'}];
    const empty:AdmissionCollection={...collection(),id:'empty-draft',previousCollectionId:'collection-one',directoryRefresh:{added:[],removed,warnings:[]},totals:{...collection().totals,total:0,selected:0,deferred:0},batches:collection().batches.map(child=>({...child,id:`empty-${child.id}`,collectionId:'empty-draft',totals:{...child.totals,total:0,deferred:0}}))};
    vi.mocked(api.fetchAdmissionCollection).mockImplementation(async id=>id==='empty-draft'?empty:collection());
    const originalItems=vi.mocked(api.fetchAdmissionItems).getMockImplementation()!;
    vi.mocked(api.fetchAdmissionItems).mockImplementation(async(...args)=>String(args[0]).startsWith('empty-')?{items:[],total:0,page:1,pageSize:100}:originalItems(...args));
    vi.mocked(api.refreshAdmissionCollectionDirectories).mockResolvedValue(empty);
    vi.mocked(api.executeAdmissionCollection).mockRejectedValueOnce(new RequestError('服务端发生异常',500)).mockRejectedValueOnce(new RequestError('等待目录已不存在，请重新读取并核对',409));
    const {wrapper}=await render('?collection=collection-one');
    await (await openAds(wrapper)).get('[data-test=ads-clear-all]').trigger('click');await closeReviewDialog(wrapper);
    await wrapper.get('[data-test=collection-confirm]').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=collection-execute]').trigger('click');await flushPromises();
    const original=structuredClone(vi.mocked(api.executeAdmissionCollection).mock.calls[0]![1]);
    expect(wrapper.text()).toContain('执行回执尚未确认');expect(localStorage.getItem('cosgallery:admission:collection:collection-one')).not.toBeNull();
    await button(wrapper,'返回核对').trigger('click');
    await (await savedStateButton(wrapper)).trigger('click');await flushPromises();await closeReviewDialog(wrapper);
    expect(wrapper.text()).toContain('执行回执尚未确认');expect(wrapper.get('[data-test=collection-repreview]').attributes('disabled')).toBeDefined();expect(api.executeAdmissionCollection).toHaveBeenCalledTimes(1);
    wrapper.unmount();const returned=await render('?collection=collection-one');
    expect(returned.wrapper.text()).toContain('执行回执尚未确认');
    await returned.wrapper.get('[data-test=collection-confirm]').trigger('click');await returned.wrapper.get('[role=dialog] input').setValue(true);await returned.wrapper.get('[data-test=collection-execute]').trigger('click');await flushPromises();
    expect(vi.mocked(api.executeAdmissionCollection).mock.calls[1]![1]).toEqual(original);expect(returned.wrapper.text()).not.toContain('执行回执尚未确认');expect(localStorage.getItem('cosgallery:admission:collection:collection-one')).toBeNull();
    await button(returned.wrapper,'返回核对').trigger('click');expect(returned.wrapper.get('[data-test=collection-repreview]').attributes('disabled')).toBeUndefined();
    await returned.wrapper.get('[data-test=collection-repreview]').trigger('click');await flushPromises();
    expect(returned.router.currentRoute.value.query.collection).toBe('empty-draft');expect(returned.wrapper.get('[data-test=collection-empty]').text()).toContain('已无待入库目录');
    expect(returned.wrapper.get('[data-test=directory-refresh]').text()).toContain('移出 4 个');
    expect(returned.wrapper.find('[data-test=collection-confirm]').exists()).toBe(false);expect(returned.wrapper.find('[data-test=review-status-all]').exists()).toBe(false);expect(returned.wrapper.find('[aria-label="多博主后台结果"]').exists()).toBe(false);
    expect(returned.wrapper.get('[data-test=admission-step-select]').attributes('disabled')).toBeUndefined();expect(returned.wrapper.get('[data-test=collection-repreview]').attributes('disabled')).toBeUndefined();expect(button(returned.wrapper,'查看上次预览')).toBeDefined();
    returned.wrapper.unmount();const reopened=await render('?collection=empty-draft');expect(reopened.wrapper.get('[data-test=collection-empty]').exists()).toBe(true);expect(reopened.wrapper.get('[data-test=directory-refresh]').text()).toContain('移出 4 个');expect(api.executeAdmissionCollection).toHaveBeenCalledTimes(2);expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });
  it.each(['completed','partial'] as const)('reloads current details when replaying an acknowledged resume returns %s',async state=>{
    const initial={...collection('partial'),batches:[{...batch(),state:'needs_review' as const}]};
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue(initial);
    vi.mocked(api.fetchAdmissionItems)
      .mockResolvedValueOnce({items:[{...item('stale-item'),lastError:'旧审核错误',nextAction:'review_files'}],page:1,pageSize:100,total:1})
      .mockResolvedValue({items:[{...item('fresh-item'),state:state==='completed'?'completed':'files_verified',nextAction:state==='completed'?'none':'review_files'}],page:1,pageSize:100,total:1});
    vi.mocked(api.resumeAdmissionCollection)
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValue({...collection(state),batches:[{...batch(),state:state==='completed'?'completed':'needs_review'}]});
    const {wrapper}=await render('?collection=collection-one',false);
    expect(wrapper.text()).toContain('stale-item');
    await button(wrapper,'核对后重试原计划').trigger('click');
    await button(wrapper,'确认重试原计划').trigger('click');await flushPromises();
    await button(wrapper,'确认重试原计划').trigger('click');await flushPromises();
    const calls=vi.mocked(api.resumeAdmissionCollection).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(api.fetchAdmissionItems).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).not.toContain('stale-item');
    expect(wrapper.text()).not.toContain('旧审核错误');
    if(state==='completed')await button(wrapper,'查看已完成与跳过项目').trigger('click');
    expect(wrapper.text()).toContain('fresh-item');
    const links=wrapper.findAll('a').filter(link=>link.text()==='核对文件处置');
    expect(links).toHaveLength(state==='completed'?0:1);
    if(state==='partial')expect(links[0]!.attributes('href')).toContain('itemKey=fresh-item');
    expect(localStorage.getItem('cosgallery:admission:collection:collection-one:resume')).toBeNull();
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });

  it('keeps progress live while history is slow and recovers a lost first detail after a successful receipt',async()=>{
    vi.useFakeTimers();
    const {wrapper}=await render('?collection=collection-one',false);
    let resolveHistory!:(page:Awaited<ReturnType<typeof api.fetchAdmissionCollections>>)=>void;
    vi.mocked(api.fetchAdmissionCollections).mockReturnValueOnce(new Promise(resolve=>{resolveHistory=resolve;}));
    vi.mocked(api.fetchAdmissionItems).mockRejectedValueOnce(new Error('detail temporarily unavailable'));
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce({
      ...collection('completed'),batches:[{...batch(),state:'completed'},{...batch('b',88),state:'completed'}]
    });
    await wrapper.get('[data-test=collection-confirm]').trigger('click');
    for(const check of wrapper.get('[role=dialog]').findAll('input'))await check.setValue(true);
    await wrapper.get('[data-test=collection-execute]').trigger('click');await flushPromises();
    expect(wrapper.get('[data-test=collection-sync-error]').text()).toContain('明细未同步');
    expect(wrapper.text()).not.toContain('执行回执尚未确认');
    expect(localStorage.getItem('cosgallery:admission:collection:collection-one')).toBeNull();
    await vi.advanceTimersByTimeAsync(2500);await flushPromises();
    expect(wrapper.text()).toContain('本批执行已结束');
    expect(wrapper.find('[data-test=collection-sync-error]').exists()).toBe(false);
    resolveHistory({items:[],total:0,page:1,pageSize:20});await flushPromises();
    expect(api.executeAdmissionCollection).toHaveBeenCalledTimes(1);
    expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });

  it('retries only the affected creator after a terminal detail page fails and never replays a write',async()=>{
    vi.useFakeTimers();
    const other={...batch('b',88),state:'completed' as const};
    const running={...collection('running'),batches:[{...batch(),state:'running' as const},other]};
    const finished={...collection('partial'),batches:[{...batch(),state:'needs_review' as const},other]};
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce(running).mockResolvedValue(finished);
    let reads=0;
    vi.mocked(api.fetchAdmissionItems).mockImplementation(async(id,page=1)=>{
      if(id==='b')return {items:[{...item('unaffected'),state:'completed'}],total:1,page,pageSize:100};
      if(++reads===1)return {items:[{...item('old'),nextAction:'review_files'}],total:1,page,pageSize:100};
      if(reads===3)throw new Error('page unavailable');
      return {items:[{...item(page===1?'current':'review-only'),nextAction:page===1?'none':'review_files'}],total:2,page,pageSize:1};
    });
    const {wrapper}=await render('?collection=collection-one',false);
    await vi.advanceTimersByTimeAsync(2500);await flushPromises();
    expect(wrapper.get('[data-test=collection-sync-error]').text()).toContain('博主甲的目录明细未同步');
    expect(wrapper.text()).not.toContain('核对文件处置');
    expect(wrapper.text()).not.toContain('核对后重试原计划');
    await vi.advanceTimersByTimeAsync(2500);await flushPromises();
    expect(wrapper.find('[data-test=collection-sync-error]').exists()).toBe(false);
    const recovery=wrapper.findAll('a').filter(link=>link.text()==='核对文件处置');
    expect(recovery).toHaveLength(1);
    expect(recovery[0]!.attributes('href')).toContain('itemKey=review-only');
    expect(vi.mocked(api.fetchAdmissionItems).mock.calls.map(call=>call[0])).toEqual(['a','b','a','a','a','a']);
    await vi.advanceTimersByTimeAsync(10000);
    expect(api.fetchAdmissionCollection).toHaveBeenCalledTimes(3);
    expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });

  it.each(['recycled','failed'] as const)('waits for the last cleanup outcome %s even with identical timestamps and counts',async outcome=>{
    vi.useFakeTimers();
    const child={...batch(),state:'completed' as const,totals:{total:1,selected:1,completed:1,skipped:0,deferred:0}};
    const finished={...collection('completed'),batches:[child]};
    vi.mocked(api.fetchAdmissionCollection)
      .mockResolvedValueOnce({...finished,finalizing:true,batches:[{...child,finalizing:true}]})
      .mockResolvedValue({...finished,batches:[{...child,parentCleanup:{status:'recycled',message:'收尾记录已同步'}}]});
    const record={...item('last'),state:'completed',upstreamOrigin:{unpackJobId:11,source:'ecytt',entryId:501}};
    vi.mocked(api.fetchAdmissionItems)
      .mockResolvedValueOnce({items:[{...record,upstreamOutcome:{fulfilled:true,recycled:false,jobStatus:'ingested',cleanupStatus:'pending'}}],total:1,page:1,pageSize:100})
      .mockResolvedValue({items:[{...record,upstreamOutcome:{fulfilled:true,recycled:outcome==='recycled',jobStatus:'ingested',cleanupStatus:outcome,cleanupOutcome:outcome}}],total:1,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one',false);
    expect(wrapper.get('[data-test=collection-finalizing]').text()).toContain('图集已入库');
    expect(wrapper.find('[data-test=collection-cleanup-parents]').exists()).toBe(false);
    const updated=vi.fn();
    window.addEventListener(ADMISSION_PIPELINE_UPDATED_EVENT,updated);
    try{
      await vi.advanceTimersByTimeAsync(2500);await flushPromises();
      expect(wrapper.find('[data-test=collection-finalizing]').exists()).toBe(false);
      expect(wrapper.text()).toContain('收尾记录已同步');
      expect(wrapper.get('[data-test=upstream-fulfillment-receipt]').text()).toContain(outcome==='recycled'?'原压缩包已转入回收站':'原压缩包回收失败');
      expect(updated).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10000);
      expect(api.fetchAdmissionCollection).toHaveBeenCalledTimes(2);
      expect(api.fetchAdmissionItems).toHaveBeenCalledTimes(2);
      expect(api.cleanupAdmissionCollectionParents).not.toHaveBeenCalled();
      expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
    }finally{window.removeEventListener(ADMISSION_PIPELINE_UPDATED_EVENT,updated);}
  });

  it('reports a remaining processing directory separately from the already handled source archive', async () => {
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce({
      ...collection('completed'), batches: [{ ...batch('a', 17), state: 'completed' }]
    });
    vi.mocked(api.fetchAdmissionItems).mockResolvedValueOnce({
      items: [{ ...item('finished'), state: 'completed', upstreamOrigin: { unpackJobId: 91, source: 'ecytt', entryId: 1 },
        upstreamOutcome: { fulfilled: true, recycled: false, jobStatus: 'ingested', cleanupStatus: 'failed',
          cleanupOutcome: 'failed', cleanupTargets: { sourceArchive: 'already_absent', processingDir: 'failed' } }
      }], total: 1, page: 1, pageSize: 100
    });
    const { wrapper } = await render('?collection=collection-one', false);
    const receipt = wrapper.get('[data-test=upstream-fulfillment-receipt]').text();
    expect(receipt).toContain('工作目录清理失败');
    expect(receipt).toContain('已自动核销 1 条');
    expect(receipt).not.toContain('原压缩包回收失败');
    wrapper.unmount();
  });

  it('bounds bulk reads, exposes hidden choices and mounts large directory grids only while open',async()=>{
    const folders=Array.from({length:4},(_,i)=>({
      name:'Creator-'+i,selectable:true,matches:[{creatorId:10+i,creatorName:'Creator-'+i,matchedName:'Creator-'+i,matchKind:'canonical' as const}]
    }));
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValue({...workspace,items:folders});
    const pending:Array<()=>void>=[];
    let inFlight=0,peak=0;
    vi.mocked(api.fetchAdmissionDirectories).mockImplementation(async(id,parent)=>{
      peak=Math.max(++inFlight,peak);
      await new Promise<void>(resolve=>pending.push(resolve));
      inFlight--;
      return {creator:{id,name:parent!},root:'R:/待入库',parent:parent!,items:Array.from({length:50},(_,i)=>({
        name:'Album-'+i,selectable:true,matchedCreatorIds:[],matchesSelectedCreator:false
      }))};
    });
    const {wrapper}=await render('',false);
    await wrapper.get('[data-test=select-matched-creators]').trigger('click');
    expect(inFlight).toBe(2);
    pending.shift()!();await flushPromises();
    expect(wrapper.get('[data-test=folder-batch-progress]').text()).toContain('1 / 4');
    expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeDefined();
    for(let i=0;i<3;i++){pending.shift()!();await flushPromises();}
    expect(peak).toBe(2);
    expect(wrapper.text()).toContain('4 位博主 · 200 个目录');
    expect(wrapper.findAll('.directory-grid input')).toHaveLength(0);
    const first=wrapper.get('[data-folder="Creator-0"]');
    await first.get('[data-test=folder-scope-summary]').trigger('click');
    expect(first.findAll('.directory-grid input')).toHaveLength(50);
    await first.get('.directory-grid input').setValue(false);
    await first.get('[data-test=folder-scope-summary]').trigger('click');
    expect(first.find('.directory-grid').exists()).toBe(false);
    await wrapper.get('input[aria-label="筛选等待区博主"]').setValue('Creator-3');
    expect(wrapper.get('[data-test=show-selected-folders]').text()).toContain('3 位已选博主');
    await wrapper.get('[data-test=show-selected-folders]').trigger('click');
    expect(wrapper.findAll('.folder')).toHaveLength(4);
    await wrapper.get('[data-test=collection-preview]').trigger('click');await flushPromises();
    const scopes=vi.mocked(api.previewAdmissionCollection).mock.calls[0]![0];
    expect(scopes.map(scope=>scope.creatorId)).toEqual([10,11,12,13]);
    expect(scopes[0]!.directories).toHaveLength(49);
    expect(scopes[0]!.directories).not.toContain('Album-0');
    expect(api.fetchAdmissionCollection).not.toHaveBeenCalled();
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });

  it('forgets a prior manual subset on deselect before a fresh read fails and retries',async()=>{
    const {wrapper}=await render('',false);
    const folder=wrapper.get('[data-folder="甲别名"] .folder-name input');
    await folder.setValue(true);await flushPromises();
    await wrapper.get('[data-folder="甲别名"] .directory-grid input').setValue(false);
    await folder.setValue(false);
    vi.mocked(api.fetchAdmissionDirectories).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      creator:{id:17,name:'博主甲'},root:'R:/待入库',parent:'甲别名',
      items:['第一套','刚解包'].map(name=>({name,selectable:true,matchedCreatorIds:[],matchesSelectedCreator:false}))
    });
    await folder.setValue(true);await flushPromises();
    await wrapper.get('[data-test=folder-retry-dirs]').trigger('click');await flushPromises();
    expect(wrapper.findAll('[data-folder="甲别名"] .directory-grid input').map(input=>(input.element as HTMLInputElement).checked)).toEqual([true,true]);
    expect(wrapper.text()).not.toContain('原目录已不存在');
  });

  it('locks the optional source while refreshing the selected waiting scope',async()=>{
    const {wrapper}=await render('',false);
    await wrapper.get('[data-folder="甲别名"] .folder-name input').setValue(true);await flushPromises();
    const picker=()=>wrapper.get('[data-folder="甲别名"] details select');
    expect(picker().attributes('disabled')).toBeUndefined();
    let finish!:(value:AdmissionWorkspace)=>void;
    vi.mocked(api.fetchAdmissionWorkspace).mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}));
    await button(wrapper,'重新读取等待区').trigger('click');await flushPromises();
    expect(picker().attributes('disabled')).toBeDefined();
    finish(workspace);await flushPromises();
    expect(picker().attributes('disabled')).toBeUndefined();
  });

  it('blocks a waiting-root refresh and stale-job dismissal while a selected directory is still loading',async()=>{
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValue({...workspace,unpackedReadySummary:{
      targetVolumeId:1,onOtherVolume:false,pendingJobCount:1,creatorCount:0,dirCount:0,staleJobCount:1,staleJobIds:[77],groups:[]
    }});
    let release!:()=>void;
    const original=vi.mocked(api.fetchAdmissionDirectories).getMockImplementation()!;
    vi.mocked(api.fetchAdmissionDirectories).mockImplementationOnce(async(...args)=>{
      await new Promise<void>(done=>{release=done;});
      return original(...args);
    });
    const {wrapper}=await render('',false);
    await wrapper.get('[data-folder="甲别名"] .folder-name input').setValue(true);await flushPromises();
    for(const control of [button(wrapper,'重新读取等待区'),wrapper.get('[data-test=dismiss-stale-unpacked-btn]')]){
      expect(control.attributes('disabled')).toBeDefined();
      await control.trigger('click');
    }
    expect(upstreamRadarApi.dismissStaleUpstreamUnpackJob).not.toHaveBeenCalled();
    expect(api.fetchAdmissionWorkspace).toHaveBeenCalledTimes(1);
    release();await flushPromises();
    expect(button(wrapper,'重新读取等待区').attributes('disabled')).toBeUndefined();
    expect(wrapper.get('[data-test=dismiss-stale-unpacked-btn]').attributes('disabled')).toBeUndefined();
    expect(wrapper.findAll('[data-folder="甲别名"] .directory-grid input:checked')).toHaveLength(2);
  });

  it.each(['refresh','handoff'])('restores default selection after first enumeration failure but keeps a deliberate empty selection on %s',async mode=>{
    const {wrapper,router}=await renderKept();
    vi.mocked(api.fetchAdmissionDirectories).mockRejectedValueOnce(new Error('offline'));
    await wrapper.get('[data-folder="甲别名"] .folder-name input').setValue(true);await flushPromises();
    expect(wrapper.find('[data-test=folder-retry-dirs]').exists()).toBe(true);
    await wrapper.get('[data-folder="博主乙"] .folder-name input').setValue(true);await flushPromises();
    for(const input of wrapper.findAll('[data-folder="博主乙"] .directory-grid input'))await input.setValue(false);
    if(mode==='refresh')await button(wrapper,'重新读取等待区').trigger('click');
    else{
      await router.push('/creator-admission/costuan');
      await router.push('/creator-admission/local?from=unpack');
    }
    await flushPromises();
    expect(wrapper.findAll('[data-folder="博主乙"] .directory-grid input:checked')).toHaveLength(0);
    expect(wrapper.findAll('[data-folder="甲别名"] .directory-grid input:checked')).toHaveLength(2);
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
  });

  it('does not let an unreadable remembered batch replace manual selections during an unpack handoff',async()=>{
    rememberAdmissionCollection('col-old');
    vi.mocked(api.fetchAdmissionCollection).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({...collection('completed'),id:'col-old'});
    const {wrapper,router}=await renderKept();
    await wrapper.get('[data-folder="甲别名"] .folder-name input').setValue(true);await flushPromises();
    await wrapper.get('[data-folder="甲别名"] .directory-grid input').setValue(false);
    await router.push('/creator-admission/costuan');
    await router.push('/creator-admission/local?from=unpack');await flushPromises();
    expect(api.fetchAdmissionCollection).toHaveBeenCalledExactlyOnceWith('col-old');
    expect(router.currentRoute.value.query).toEqual({});
    expect(wrapper.findAll('[data-folder="甲别名"] .directory-grid input').map(input=>(input.element as HTMLInputElement).checked)).toEqual([false,true]);
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
  });

  it('preserves an unsubmitted selection on the explicit staging hand-off without selecting newly unpacked folders',async()=>{
    const {wrapper,router}=await renderKept();
    await wrapper.get('[data-folder="甲别名"] .check input').setValue(true);await flushPromises();
    await wrapper.get('[data-folder="甲别名"] .directory-grid input').setValue(false);
    await router.push('/creator-admission/costuan');
    vi.mocked(api.fetchAdmissionDirectories).mockResolvedValueOnce({
      creator:{id:17,name:'博主甲'},root:'R:/待入库',parent:'甲别名',
      items:['第一套','第二套','刚解包'].map(name=>({name,selectable:true,matchedCreatorIds:[],matchesSelectedCreator:false}))
    });
    await router.push('/creator-admission/local?from=unpack');await flushPromises();
    expect(router.currentRoute.value.query.from).toBeUndefined();
    expect(wrapper.findAll('[data-folder="甲别名"] .directory-grid input').map(input=>(input.element as HTMLInputElement).checked)).toEqual([false,true,false]);
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });

  it('mounts only the opened creator details on a large confirmation and keeps every approval in scope',async()=>{
    vi.mocked(api.fetchAdmissionItems).mockImplementation(async id=>({
      items:Array.from({length:12},(_,idx)=>item(id+'-'+idx)),total:12,page:1,pageSize:100
    }));
    const {wrapper}=await render('?collection=collection-one',false);
    await wrapper.get('[data-test=collection-confirm]').trigger('click');
    const dialog=wrapper.get('[role=dialog]');
    expect(dialog.findAll('.confirmation-list li')).toHaveLength(0);
    expect(dialog.findAll('.confirmation-list details')).toHaveLength(2);
    expect(dialog.text()).toContain('24 个接纳目录');
    expect(dialog.get('[data-test=collection-execute]').attributes('disabled')).toBeDefined();
    const first=dialog.get('.confirmation-list details');
    (first.element as HTMLDetailsElement).open=true;await first.trigger('toggle');
    expect(dialog.findAll('.confirmation-list li')).toHaveLength(12);
    expect(first.text()).toContain('R:/图库/a-0');
    expect(first.text()).toContain('492.jpg');
    expect(first.text()).toContain('附件/推广.txt');
    (first.element as HTMLDetailsElement).open=false;await first.trigger('toggle');
    expect(dialog.findAll('.confirmation-list li')).toHaveLength(0);
    expect(dialog.text()).toContain('48 个明确广告文件');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });

  it('polls only lightweight collection state, stops after completion, and never automatically resumes',async()=>{
    vi.useFakeTimers();vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce(collection('running')).mockResolvedValue(collection('completed'));const {wrapper}=await render('?collection=collection-one');await vi.advanceTimersByTimeAsync(2500);await flushPromises();expect(wrapper.text()).toContain('本批执行已结束');const calls=vi.mocked(api.fetchAdmissionCollection).mock.calls.length;await vi.advanceTimersByTimeAsync(15000);expect(api.fetchAdmissionCollection).toHaveBeenCalledTimes(calls);expect(api.executeAdmission).not.toHaveBeenCalled();expect(api.executeAdmissionCollection).not.toHaveBeenCalled();expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('retries mixed historical creator policies unchanged, then uses the default only for a new confirmation',async()=>{
    const original={requestKey:'mixed-original',confirmed:true,batches:[{batchId:'a',acceptExistingVersion:false,actions:[{key:'a-first',action:'new',approvedAds:[]},{key:'a-candidate',action:'defer'}]},{batchId:'b',acceptExistingVersion:true,actions:[{key:'b-first',action:'new',approvedAds:[]},{key:'b-complex',action:'defer'}]}]};
    localStorage.setItem('cosgallery:admission:collection:collection-one',JSON.stringify(original));
    const {wrapper,router}=await render('?collection=collection-one');await wrapper.get('[data-test=review-help-open]').trigger('click');expect(wrapper.text()).toContain('本次重试保留原请求的策略和选择');expect(wrapper.find('[data-test=admission-accept-version]').exists()).toBe(false);
    await closeReviewDialog(wrapper);await wrapper.get('[data-test=collection-confirm]').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=collection-execute]').trigger('click');await flushPromises();
    expect(vi.mocked(api.executeAdmissionCollection).mock.calls[0]![1]).toEqual(original);
    await router.push('/local-admission?collection=new-draft');await flushPromises();
    await (await openAds(wrapper)).get('[data-test=ads-clear-all]').trigger('click');await closeReviewDialog(wrapper);await wrapper.get('[data-test=collection-confirm]').trigger('click');expect(wrapper.get('[role=dialog]').text()).toContain('已入库的同一作品不重复获取');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=collection-execute]').trigger('click');await flushPromises();
    expect(vi.mocked(api.executeAdmissionCollection).mock.calls[1]![1].batches.every(entry=>entry.acceptExistingVersion)).toBe(true);
  });
  it('requires explicit canonical selection when the waiting-directory name is unresolved',async()=>{
    const {wrapper}=await render();const folder=wrapper.get('[data-folder="未明确身份"]');await folder.get('input[aria-label="搜索规范博主"]').setValue('未明确');await folder.get('form').trigger('submit');await flushPromises();await folder.get('.creator-picker .choices button').trigger('click');expect(folder.text()).toContain('博主丙');await folder.get('input[type=checkbox]').setValue(true);await flushPromises();expect(api.fetchAdmissionDirectories).toHaveBeenLastCalledWith(92,'未明确身份');expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
  });
  it('explains changed unstarted files versus moved checkpoints without replaying or modifying the confirmed plan',async()=>{
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection('partial'),error:'源文件已变化'});const {wrapper}=await render('?collection=collection-one');
    expect(wrapper.text()).toContain('尚未移动但源文件已变化的目录');expect(wrapper.text()).toContain('新建批次');expect(wrapper.text()).toContain('不能修改或重放原确认计划');expect(wrapper.text()).toContain('已经移动的项目按原检查点处理');
    expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();expect(api.previewAdmissionCollection).not.toHaveBeenCalled();expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('does not silently omit a checked creator after every work directory is deselected',async()=>{
    const {wrapper}=await render();await wrapper.get('[data-folder="甲别名"] input[type=checkbox]').setValue(true);await wrapper.get('[data-folder="博主乙"] input[type=checkbox]').setValue(true);await flushPromises();
    const folder=wrapper.get('[data-folder="博主乙"]');await folder.findAll('input[type=checkbox]')[1]!.setValue(false);
    expect(wrapper.text()).toContain('“博主乙”没有选择作品目录');expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeDefined();expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
  });

  it('separates unread, failed and truly empty waiting/history state without showing empty action tools',async()=>{
    let finish!:(value:AdmissionWorkspace)=>void;
    vi.mocked(api.fetchAdmissionWorkspace).mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}));
    vi.mocked(api.fetchAdmissionCollections).mockRejectedValueOnce(new Error('记录暂不可读'));
    const {wrapper}=await render('',false);
    expect(wrapper.text()).toContain('读取等待区…');await wrapper.get('[data-test=admission-history-open]').trigger('click');expect(wrapper.text()).toContain('记录暂不可读');
    expect(wrapper.text()).not.toContain('尚无多博主批次');expect(wrapper.text()).not.toContain('等待区目前没有');
    await closeReviewDialog(wrapper);
    finish({...workspace,items:[]});await flushPromises();
    expect(wrapper.text()).toContain('等待区目前没有');expect(wrapper.find('[data-test=collection-preview]').exists()).toBe(false);
    expect(wrapper.find('[data-test=select-matched-creators]').exists()).toBe(false);
    vi.mocked(api.fetchAdmissionWorkspace).mockRejectedValueOnce(new Error('无法访问等待区'));
    await button(wrapper,'重新读取等待区').trigger('click');await flushPromises();
    expect(wrapper.text()).toContain('读取失败');expect(wrapper.text()).not.toContain('等待区目前没有');
    expect((wrapper.get('.settings input').element as HTMLInputElement).value).toBe('R:/待入库');expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
  });
  it('explains disabled selection inline and does not let an unselected unknown identity block a valid range',async()=>{
    const {wrapper}=await render('',false);
    expect(wrapper.get('#collection-preview-reason').text()).toContain('尚未选择');
    expect(wrapper.findAll('[aria-current=step]').map(step=>step.text())).toEqual(['1 选择图集']);
    await wrapper.get('[data-folder="甲别名"] input[type=checkbox]').setValue(true);await flushPromises();
    expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeUndefined();
    expect(wrapper.get('[data-folder="未明确身份"]').text()).toContain('选择博主后才能加入本批');
    expect(api.fetchAdmissionDirectories).toHaveBeenCalledTimes(1);
    await wrapper.get('[data-test=collection-preview]').trigger('click');await flushPromises();
    expect(api.previewAdmissionCollection).toHaveBeenCalledTimes(1);expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('prioritizes incomplete results while retaining completed-item errors, later evidence and separate cleanup failure',async()=>{
    const original=collection('partial');
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...original,currentTotals:{pending:1,unresolved:1,completedLater:1},batches:[{...batch(),state:'needs_review',totals:{...batch().totals,completed:2},parentCleanup:{status:'failed',message:'父目录被占用'}}]});
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[
      {...item('ordinary-complete'),state:'completed',postId:101,nextAction:'none'},
      {...item('cleanup-error'),state:'completed',lastError:'广告回收失败',nextAction:'review_files'},
      {...item('later-complete'),currentDisposition:completedLater},
      {...item('unknown-container'),currentDisposition:{status:'unresolved'}}
    ],total:4,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one',false);
    expect(wrapper.findAll('.result li').map(row=>row.get('strong').text())).toEqual(['cleanup-error','later-complete','unknown-container']);
    expect(wrapper.text()).toContain('广告回收失败');expect(wrapper.text()).toContain('父目录被占用');expect(wrapper.text()).toContain('清理失败不表示已入库作品需要重跑');
    expect(wrapper.findAll('a').find(link=>link.text()==='查看本博主图库')!.attributes('href')).toBe('/library/17');
    await button(wrapper,'查看已完成与跳过项目').trigger('click');
    expect(wrapper.findAll('.result li')).toHaveLength(4);
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();expect(api.cleanupAdmissionCollectionParents).not.toHaveBeenCalled();
  });

  it('saves secondary waitingRootPath via PATCH, disables offline/read-only secondary save, and keeps primary selectedVolumeId on primary save',async()=>{
    const makeVols=(vol2Overrides:Partial<AdmissionVolumeOption>={}):AdmissionVolumeOption[]=>([
      {id:1,displayName:'Primary A',isPrimary:true,isEnabled:true,isWritable:true,isDefaultIngestTarget:false,accessMode:'read_write',state:'online_verified',online:true,writable:true,localAdmissionReady:true,stage3ArchiveReady:true,stagingConfigured:true,canDirectWebIngest:true,webIngestDisabledReason:null},
      {id:2,displayName:'Secondary B',isPrimary:false,isEnabled:true,isWritable:true,isDefaultIngestTarget:true,accessMode:'read_write',state:'online_verified',online:true,writable:true,localAdmissionReady:false,stage3ArchiveReady:false,stagingConfigured:false,canDirectWebIngest:false,webIngestDisabledReason:'当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）',...vol2Overrides},
      {id:3,displayName:'ReadOnly C',isPrimary:false,isEnabled:true,isWritable:false,isDefaultIngestTarget:false,accessMode:'read_only_archive',state:'online_verified',online:true,writable:false,localAdmissionReady:false,stage3ArchiveReady:false,stagingConfigured:false,canDirectWebIngest:false,webIngestDisabledReason:'只读归档卷禁止写入与直连入库。'}
    ]);
    let vol2Configured=false;
    vi.mocked(api.fetchAdmissionWorkspace).mockImplementation(async(volId?:number)=>{
      const active=volId??2;
      const vols=makeVols(vol2Configured?{localAdmissionReady:true,canDirectWebIngest:true,webIngestDisabledReason:null}:{});
      return {waitingRoot:active===1?'G:\\WaitingA':active===2&&vol2Configured?'Z:\\WaitingB':'',galleryRoot:active===1?'G:\\LibraryA':'Z:\\LibraryB',archiveInboxRoot:'G:\\Inbox',defaultIngestVolumeId:2,activeVolumeId:active,volumes:vols,items:[]};
    });
    vi.mocked(storageVolumesApi.updateStorageVolume).mockImplementation(async()=>{vol2Configured=true;return {ok:true,volume:{} as storageVolumesApi.AdminStorageVolumeItem};});
    vi.mocked(api.saveAdmissionSettings).mockResolvedValue({waitingRoot:'G:\\NewWaitingA',galleryRoot:'G:\\LibraryA',archiveInboxRoot:'G:\\Inbox',defaultIngestVolumeId:2,volumes:makeVols()});

    const {wrapper}=await render('',false);
    // Initial default volume is Vol 2 (online, writable, unconfigured) -> waiting root save MUST be enabled!
    expect(wrapper.get('[data-test=admission-save-waiting-root]').attributes('disabled')).toBeUndefined();
    await wrapper.get('[data-test=admission-waiting-root-input]').setValue('Z:\\WaitingB');
    await wrapper.get('.settings form').trigger('submit');await flushPromises();
    expect(storageVolumesApi.updateStorageVolume).toHaveBeenCalledWith(2,{waitingRootPath:'Z:\\WaitingB'});
    expect(api.saveAdmissionSettings).not.toHaveBeenCalled();
    expect(api.fetchAdmissionWorkspace).toHaveBeenLastCalledWith(2);

    // Switch to read-only Vol 3 -> save waiting root must be disabled with reason
    await wrapper.get('[data-test=admission-target-volume-select]').setValue('3');await flushPromises();
    expect(wrapper.get('[data-test=admission-save-waiting-root]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test=admission-waiting-save-disabled]').text()).toContain('只读归档');

    // Switch to primary Vol 1 (while Vol 2 is default ingest target) -> save calls PUT /settings and reloads Vol 1 (does NOT jump back to Vol 2)
    await wrapper.get('[data-test=admission-target-volume-select]').setValue('1');await flushPromises();
    await wrapper.get('[data-test=admission-waiting-root-input]').setValue('G:\\NewWaitingA');
    await wrapper.get('.settings form').trigger('submit');await flushPromises();
    expect(api.saveAdmissionSettings).toHaveBeenCalledWith('G:\\NewWaitingA');
    expect(api.fetchAdmissionWorkspace).toHaveBeenLastCalledWith(1);
  });

  it('preserves owningVolume on candidate click, shows picker volume, blocks cross-volume creators, and skips them in selectMatchedCreators',async()=>{
    const vols:AdmissionVolumeOption[]=[
      {id:1,displayName:'Primary A',isPrimary:true,isEnabled:true,isWritable:true,isDefaultIngestTarget:true,accessMode:'read_write',state:'online_verified',online:true,writable:true,localAdmissionReady:true,stage3ArchiveReady:true,stagingConfigured:true,canDirectWebIngest:true,webIngestDisabledReason:null},
      {id:2,displayName:'Archive Disk B',isPrimary:false,isEnabled:true,isWritable:true,isDefaultIngestTarget:false,accessMode:'read_write',state:'online_verified',online:true,writable:true,localAdmissionReady:true,stage3ArchiveReady:true,stagingConfigured:true,canDirectWebIngest:true,webIngestDisabledReason:null}
    ];
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValue({
      waitingRoot:'G:\\WaitingA',galleryRoot:'G:\\LibraryA',archiveInboxRoot:'G:\\Inbox',defaultIngestVolumeId:1,activeVolumeId:1,volumes:vols,
      items:[
        {name:'同卷博主',selectable:true,matches:[{creatorId:17,creatorName:'博主甲',matchedName:'同卷博主',matchKind:'canonical',owningVolumeId:1,owningVolumeName:'Primary A',owningVolumeCanDirectWebIngest:true,owningVolumeDisabledReason:null}]},
        {name:'跨卷博主',selectable:true,matches:[{creatorId:88,creatorName:'博主乙',matchedName:'跨卷博主',matchKind:'canonical',owningVolumeId:2,owningVolumeName:'Archive Disk B',owningVolumeCanDirectWebIngest:true,owningVolumeDisabledReason:null}]},
        {name:'多候选目录',selectable:true,matches:[
          {creatorId:91,creatorName:'候选跨卷',matchedName:'多候选目录',matchKind:'alias',owningVolumeId:2,owningVolumeName:'Archive Disk B',owningVolumeCanDirectWebIngest:false,owningVolumeDisabledReason:'暂不支持网页直连入库'},
          {creatorId:92,creatorName:'候选同卷',matchedName:'多候选目录',matchKind:'canonical',owningVolumeId:1,owningVolumeName:'Primary A',owningVolumeCanDirectWebIngest:true,owningVolumeDisabledReason:null}
        ]}
      ]
    });
    vi.mocked(api.searchAdmissionCreators).mockResolvedValue({
      items:[{id:95,name:'搜索博主',aliases:['别名'],owningVolumeId:2,owningVolumeName:'Archive Disk B',owningVolumeCanDirectWebIngest:true,owningVolumeDisabledReason:null}],
      page:1,pageSize:20,total:1
    });

    const {wrapper}=await render('',false);
    // Cross-volume creator card shows explicit warning & disables unselected checkbox
    const crossCard=wrapper.get('[data-folder="跨卷博主"]');
    expect(crossCard.get('[data-test=admission-creator-cross-volume-hint]').text()).toBe('该博主已归属「Archive Disk B」，请切换目标存储卷后再入库');
    expect(crossCard.get('input[type=checkbox]').attributes('disabled')).toBeDefined();

    // selectMatchedCreators skips cross-volume creator and selects only same-volume creator
    await wrapper.get('[data-test=select-matched-creators]').trigger('click');await flushPromises();
    expect((wrapper.get('[data-folder="同卷博主"] input[type=checkbox]').element as HTMLInputElement).checked).toBe(true);
    expect((crossCard.get('input[type=checkbox]').element as HTMLInputElement).checked).toBe(false);

    // Clicking a candidate match button preserves full owningVolume metadata (no silent drop!)
    const multiCard=wrapper.get('[data-folder="多候选目录"]');
    const crossCandidateBtn=multiCard.findAll('.toolbar button').find(btn=>btn.text().includes('候选跨卷'))!;
    await crossCandidateBtn.trigger('click');
    expect(multiCard.get('.identity').text()).toContain('Archive Disk B');
    expect(multiCard.get('[data-test=admission-creator-cross-volume-hint]').text()).toBe('该博主已归属「Archive Disk B」，请切换目标存储卷后再入库');
    expect(multiCard.get('[data-test=admission-creator-volume-disabled]').text()).toContain('暂不支持网页直连入库');
    expect(multiCard.get('input[type=checkbox]').attributes('disabled')).toBeDefined();

    // AdmissionCreatorPicker displays owningVolumeName on searched results
    await multiCard.get('.creator-picker form').trigger('submit');await flushPromises();
    expect(multiCard.get('[data-test=picker-creator-volume]').text()).toContain('Archive Disk B');
  });

  it('blocks preview upfront when a single creator exceeds 500 selected directories and keeps targetVolumeId across restoreScope',async()=>{
    const vols:AdmissionVolumeOption[]=[
      {id:1,displayName:'Primary A',isPrimary:true,isEnabled:true,isWritable:true,isDefaultIngestTarget:true,accessMode:'read_write',state:'online_verified',online:true,writable:true,localAdmissionReady:true,stage3ArchiveReady:true,stagingConfigured:true,canDirectWebIngest:true,webIngestDisabledReason:null},
      {id:2,displayName:'Archive Disk B',isPrimary:false,isEnabled:true,isWritable:true,isDefaultIngestTarget:false,accessMode:'read_write',state:'online_verified',online:true,writable:true,localAdmissionReady:true,stage3ArchiveReady:true,stagingConfigured:true,canDirectWebIngest:true,webIngestDisabledReason:null}
    ];
    vi.mocked(api.fetchAdmissionWorkspace).mockImplementation(async(volId?:number)=>({
      waitingRoot:volId===2?'Z:\\WaitingB':'G:\\WaitingA',galleryRoot:volId===2?'Z:\\LibraryB':'G:\\LibraryA',archiveInboxRoot:'G:\\Inbox',defaultIngestVolumeId:1,activeVolumeId:volId??1,volumes:vols,
      items:[{name:'大目录博主',selectable:true,matches:[{creatorId:17,creatorName:'博主甲',matchedName:'大目录博主',matchKind:'canonical',owningVolumeId:volId??1,owningVolumeName:(volId??1)===2?'Archive Disk B':'Primary A',owningVolumeCanDirectWebIngest:true,owningVolumeDisabledReason:null}]}]
    }));
    const manyDirs=Array.from({length:501},(_,idx)=>({name:`Set-${String(idx+1).padStart(3,'0')}`,selectable:true,matchedCreatorIds:[],matchesSelectedCreator:false}));
    vi.mocked(api.fetchAdmissionDirectories).mockResolvedValue({creator:{id:17,name:'博主甲'},root:'Z:\\WaitingB',parent:'大目录博主',targetVolumeId:2,items:manyDirs});
    vi.mocked(api.fetchAdmissionCollectionScope).mockResolvedValue({scopes:[{creatorId:17,parent:'大目录博主',directories:['Set-001'],acceptExistingVersion:true,targetVolumeId:2}]});

    const {wrapper}=await render('',false);
    // Switch to secondary Vol 2, select creator with 501 directories -> over-limit message blocks preview upfront
    await wrapper.get('[data-test=admission-target-volume-select]').setValue('2');await flushPromises();
    await wrapper.get('[data-folder="大目录博主"] input[type=checkbox]').setValue(true);await flushPromises();
    expect(wrapper.get('#collection-preview-reason').text()).toContain('501');
    expect(wrapper.get('#collection-preview-reason').text()).toContain('500');
    expect(wrapper.get('[data-test=admission-folder-over-limit]').text()).toContain('500');
    expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeDefined();

    // Refresh waiting area ("重新读取等待区") preserves secondary Vol 2 instead of jumping back to Vol 1
    await button(wrapper,'重新读取等待区').trigger('click');await flushPromises();
    expect(api.fetchAdmissionWorkspace).toHaveBeenLastCalledWith(2);

    // Edit scope ("1 选择图集") on a draft collection with targetVolumeId=2 restores Vol 2
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce({
      ...collection('draft'),
      totals: { creators: 1, total: 1, selected: 0, completed: 0, skipped: 0, deferred: 1, failedCreators: 0 },
      batches: [{ ...batch('a', 17), parent: '大目录博主', inputRoot: 'Z:\\WaitingB\\大目录博主' }]
    });
    const draftRender=await render('?collection=collection-one',false);
    await draftRender.wrapper.get('[data-test=admission-step-select]').trigger('click');await flushPromises();
    expect(api.fetchAdmissionWorkspace).toHaveBeenLastCalledWith(2);
    expect((draftRender.wrapper.get('[data-test=admission-target-volume-select]').element as HTMLSelectElement).value).toBe('2');
  });

  it('R28-02: clears stale items immediately on volume switch and drops out-of-order workspace responses', async () => {
    const vols: AdmissionVolumeOption[] = [
      { id: 1, displayName: 'Primary A', isPrimary: true, isEnabled: true, isWritable: true, isDefaultIngestTarget: true, accessMode: 'read_write', state: 'online_verified', online: true, writable: true, localAdmissionReady: true, stage3ArchiveReady: true, stagingConfigured: true, canDirectWebIngest: true, webIngestDisabledReason: null },
      { id: 2, displayName: 'Archive Disk B', isPrimary: false, isEnabled: true, isWritable: true, isDefaultIngestTarget: false, accessMode: 'read_write', state: 'online_verified', online: true, writable: true, localAdmissionReady: true, stage3ArchiveReady: true, stagingConfigured: true, canDirectWebIngest: true, webIngestDisabledReason: null }
    ];
    let resolveVol2!: (value: AdmissionWorkspace) => void;
    let resolveVol1Slow!: (value: AdmissionWorkspace) => void;
    vi.mocked(api.fetchAdmissionWorkspace)
      .mockResolvedValueOnce({
        waitingRoot: 'G:\\WaitingA', galleryRoot: 'G:\\LibraryA', archiveInboxRoot: 'G:\\Inbox', defaultIngestVolumeId: 1, activeVolumeId: 1, volumes: vols,
        items: [{ name: '卷A旧目录', selectable: true, matches: [] }]
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveVol2 = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveVol1Slow = resolve; }));

    const { wrapper } = await render('', false);
    expect(wrapper.text()).toContain('卷A旧目录');

    // Switch to Vol 2 -> Vol A stale directory disappears immediately while Vol 2 is loading
    await wrapper.get('[data-test=admission-target-volume-select]').setValue('2');
    expect(wrapper.text()).not.toContain('卷A旧目录');
    expect(wrapper.find('[data-test=admission-target-volume-select]').exists()).toBe(true);

    // Rapidly switch back to Vol 1 before Vol 2 resolves -> then resolve Vol 2 FIRST (out of order!)
    await wrapper.get('[data-test=admission-target-volume-select]').setValue('1');
    resolveVol2({
      waitingRoot: 'Z:\\WaitingB', galleryRoot: 'Z:\\LibraryB', archiveInboxRoot: 'G:\\Inbox', defaultIngestVolumeId: 1, activeVolumeId: 2, volumes: vols,
      items: [{ name: '过期卷B目录', selectable: true, matches: [] }]
    });
    await flushPromises();
    expect(wrapper.text()).not.toContain('过期卷B目录');

    // Latest Vol 1 response resolves -> rendered cleanly
    resolveVol1Slow({
      waitingRoot: 'G:\\WaitingA', galleryRoot: 'G:\\LibraryA', archiveInboxRoot: 'G:\\Inbox', defaultIngestVolumeId: 1, activeVolumeId: 1, volumes: vols,
      items: [{ name: '最新卷A目录', selectable: true, matches: [] }]
    });
    await flushPromises();
    expect(wrapper.text()).toContain('最新卷A目录');
    expect(wrapper.text()).not.toContain('过期卷B目录');
  });

  it('PR-A A1: supports Step 1 gallery pre-awareness, creator filter pills, incremental new-only selection, and subdir filters', async () => {
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValue({
      waitingRoot: 'R:/待入库',
      galleryRoot: 'R:/图库',
      archiveInboxRoot: 'R:/压缩包',
      items: [
        {
          name: '样本甲目录',
          selectable: true,
          subdirCount: 3,
          gallerySummary: { totalSubdirs: 3, likelyNewCount: 1, existingDirCount: 1, titleMatchCount: 1 },
          matches: [{ creatorId: 17, creatorName: '博主甲', matchedName: '样本甲目录', matchKind: 'canonical' }]
        },
        {
          name: '样本乙全旧目录',
          selectable: true,
          subdirCount: 2,
          gallerySummary: { totalSubdirs: 2, likelyNewCount: 0, existingDirCount: 2, titleMatchCount: 0 },
          matches: [{ creatorId: 88, creatorName: '博主乙', matchedName: '样本乙全旧目录', matchKind: 'canonical' }]
        },
        { name: '未匹配目录', selectable: true, subdirCount: 1, matches: [] }
      ]
    });
    vi.mocked(api.fetchAdmissionDirectories).mockImplementation(async (creatorId, parent) => ({
      creator: { id: creatorId, name: creatorId === 17 ? '博主甲' : '博主乙' },
      root: 'R:/待入库',
      parent: parent ?? null,
      galleryCounts: { total: 3, selectable: 3, newCount: 1, inGalleryCount: 1, titleExactCount: 1, titleSimilarCount: 0 },
      items: [
        { name: '001 已在图库', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'in_gallery_disk', galleryHint: '正式图库已存在同名目录' },
        { name: '002 标题命中旧作', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'title_exact', galleryHint: '命中已有作品标题' },
        { name: '003 全新新作', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'new' }
      ]
    }));

    const { wrapper } = await render('', false);
    expect(wrapper.get('[data-folder="样本甲目录"] [data-test=folder-gallery-summary]').text()).toContain('未见约 1');
    expect(wrapper.get('[data-folder="样本甲目录"] [data-test=folder-gallery-summary]').text()).toContain('图库已有 1');

    // Filter to creators with likely new dirs
    await wrapper.get('[data-test=creator-filter-has_new]').trigger('click');
    expect(wrapper.find('[data-folder="样本甲目录"]').exists()).toBe(true);
    expect(wrapper.find('[data-folder="样本乙全旧目录"]').exists()).toBe(false);
    expect(wrapper.find('[data-folder="未匹配目录"]').exists()).toBe(false);

    // Incremental selection leaves title matches visible for review.
    await wrapper.get('[data-test=select-new-only-creators]').trigger('click');
    await flushPromises();
    expect(api.fetchAdmissionDirectories).toHaveBeenCalledExactlyOnceWith(17, '样本甲目录');
    const folderA = wrapper.get('[data-folder="样本甲目录"]');
    expect((folderA.get('input[type=checkbox]').element as HTMLInputElement).checked).toBe(true);
    expect(folderA.find('[data-test=folder-gallery-summary]').exists()).toBe(false);
    expect(folderA.get('[data-test=folder-scope-bar]').text()).toContain('标题待核对 1');
    expect(folderA.text()).toContain('1 / 3 个目录已选');
    expect(folderA.get('.directory-grid input:checked').attributes('value')).toBe('003 全新新作');
    // PR-C C2: defaults to 'attention' view hiding 'in_gallery_disk' when both exist
    expect(folderA.get('[data-test=dir-filter-attention]').attributes('aria-pressed')).toBe('true');
    expect(folderA.find('[data-test=dir-status-in_gallery_disk]').exists()).toBe(false);
    expect(folderA.find('[data-test=dir-status-new]').text()).toBe('未见');
    // Switching to 'in_gallery_disk' reveals the gallery-existing badge cleanly
    await folderA.get('[data-test=dir-filter-in_gallery_disk]').trigger('click');
    expect(folderA.find('[data-test=dir-status-in_gallery_disk]').text()).toBe('图库已有目录');
    await folderA.get('[data-test=dir-filter-all]').trigger('click');

    await folderA.get('[data-test=select-not-in-gallery]').trigger('click');
    expect(folderA.text()).toContain('2 / 3 个目录已选');
    // Click strict-new button inside folder -> keeps only '003 全新新作'
    await folderA.get('[data-test=select-strict-new]').trigger('click');
    expect(folderA.text()).toContain('1 / 3 个目录已选');

    // Subdir filter pill narrows displayed checkboxes without dropping selection
    await folderA.get('[data-test=dir-filter-new]').trigger('click');
    expect(folderA.findAll('.directory-grid label')).toHaveLength(1);
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
  });

  it('does not undo a later manual choice or discard undo for the same item key in another batch',async()=>{
    const conflict={...item('same','D'),conflicts:['target exists'],reviewIssues:['target_conflict' as const]};
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[conflict],total:1,page:1,pageSize:100});
    const {wrapper}=await render('?collection=collection-one',false);
    await wrapper.get('[data-test=batch-skip-conflicts]').trigger('click');
    await wrapper.get('[data-test=review-status-all]').trigger('click');
    const choice=()=>wrapper.get<HTMLSelectElement>('[data-test=admission-item-same] select');
    await wrapper.get('[data-test=review-creator]').setValue('a');
    expect(choice().element.value).toBe('skip');
    await choice().setValue('defer');
    await wrapper.get('[data-test=undo-batch-op]').trigger('click');
    expect(wrapper.find('[data-test=batch-skip-conflicts]').exists()).toBe(false);
    await wrapper.get('[data-test=review-creator]').setValue('b');
    expect(choice().element.value).toBe('defer');
    await wrapper.get('[data-test=batch-skip-conflicts]').trigger('click');
    await wrapper.get('[data-test=review-creator]').setValue('a');
    expect(choice().element.value).toBe('defer');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });

  it('PR-A A3: triage-sorts conflicts to bottom, runs guarded batch draft ops + undo, and jumps to duplicate peer', async () => {
    const workCand = { workId: 401, title: 'Exact Title', catalogNo: 1, images: 10, videos: 0, thumbnailUrl: null, primaryLocalWorkId: 9, localState: 'available', originalDirectories: ['001 Exact Title'], sources: [], matchEvidence: { level: 'exact' as const, reasons: ['标题精确一致'] } };
    const rowsA: AdmissionItem[] = [
      { ...item('conflict-1', 'D'), conflicts: ['target exists'], reviewIssues: ['target_conflict'] },
      { ...item('exact-1', 'B'), candidates: [workCand], reviewIssues: ['title_exact'] },
      { ...item('dup-b', 'C'), sourceRelativePath: '002 Same Set', reviewIssues: ['batch_candidate'], peerClusterId: 'cl-1', mediaManifestSignature: 'sig-same-set', peerCandidates: [{ sourceRelativePath: '001 Same Set', reasons: ['同系列'], matchKind: 'exact' }], summary: { images: 10, videos: 0, other: 0, bytes: 1000, netImages: 10, adImages: 0, netBytes: 1000 } },
      { ...item('dup-a', 'C'), sourceRelativePath: '001 Same Set', reviewIssues: ['batch_candidate'], peerClusterId: 'cl-1', mediaManifestSignature: 'sig-same-set', peerCandidates: [{ sourceRelativePath: '002 Same Set', reasons: ['同系列'], matchKind: 'exact' }], summary: { images: 10, videos: 0, other: 0, bytes: 1000, netImages: 10, adImages: 0, netBytes: 1000 } },
      { ...item('struct-clean', 'D'), structureWarnings: ['多分支子目录'], needsBoundaryReview: true, reviewIssues: ['structure'] }
    ];
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({ ...collection(), batches: [batch('a', 17)], totals: { creators: 1, total: 5, selected: 0, completed: 0, skipped: 0, deferred: 5, failedCreators: 0 } });
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({ items: rowsA, total: rowsA.length, page: 1, pageSize: 100 });

    const { wrapper } = await render('?collection=collection-one', false);
    // Triage default order: candidate -> duplicate pair -> clean structure -> target conflict at bottom!
    expect(wrapper.findAll('.review-row').map((el) => el.attributes('data-item-key'))).toEqual([
      'exact-1',
      'dup-b',
      'dup-a',
      'struct-clean',
      'conflict-1'
    ]);

    // Guarded batch bar shows exact eligible counts
    expect(wrapper.get('[data-test=batch-skip-conflicts]').text()).toContain('(1)');
    expect(wrapper.get('[data-test=batch-skip-exact]').text()).toContain('(1)');
    expect(wrapper.get('[data-test=batch-resolve-duplicates]').text()).toContain('(1 组)');
    expect(wrapper.get('[data-test=batch-accept-structure]').text()).toContain('(1)');

    // Batch skip target conflicts -> moves out of pending, undo restores it
    await wrapper.get('[data-test=batch-skip-conflicts]').trigger('click');
    expect(wrapper.find('[data-item-key="conflict-1"]').exists()).toBe(false);
    expect(wrapper.get('[data-test=review-status-skip]').text()).toContain('1');
    await wrapper.get('[data-test=undo-batch-op]').trigger('click');
    expect(wrapper.find('[data-item-key="conflict-1"]').exists()).toBe(true);

    // Resolve clean identical-manifest duplicate cluster -> opens preview confirmation modal first!
    await wrapper.get('[data-test=batch-resolve-duplicates]').trigger('click');
    const dupDialog = wrapper.get('[data-test=duplicate-batch-confirm-dialog]');
    expect(dupDialog.text()).toContain('保留：001 Same Set');
    expect(dupDialog.text()).toContain('跳过：002 Same Set');
    // Cancelling leaves draft untouched
    expect(wrapper.get('[data-test=review-status-selected]').text()).toContain('0');
    await dupDialog.get('[data-test=duplicate-batch-cancel]').trigger('click');
    expect(wrapper.find('[data-test=duplicate-batch-confirm-dialog]').exists()).toBe(false);
    expect(wrapper.get('[data-test=review-status-selected]').text()).toContain('0');
    // Re-open and confirm -> dup-a kept new, dup-b skipped
    await wrapper.get('[data-test=batch-resolve-duplicates]').trigger('click');
    await wrapper.get('[data-test=duplicate-batch-confirm]').trigger('click');
    expect(wrapper.get('[data-test=review-status-selected]').text()).toContain('1');
    expect(wrapper.get('[data-test=review-status-skip]').text()).toContain('1');

    // Accept pure structural item
    await wrapper.get('[data-test=batch-accept-structure]').trigger('click');
    expect(wrapper.get('[data-test=review-status-selected]').text()).toContain('2');

    // Jump to peer across tabs via focus-peer
    await wrapper.get('[data-test=review-status-selected]').trigger('click');
    await wrapper.get('[data-item-key="dup-a"] [data-test=jump-peer]').trigger('click');
    expect(wrapper.get('[data-item-key="dup-b"]').classes()).toContain('focused-peer');

    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });

  it('RSI-A3: keeps focus-peer landing on page 2+ after watcher flush when switching tabs', async () => {
    const filler = Array.from({ length: 22 }, (_, i) => ({
      ...item(`fill-${String(i).padStart(2, '0')}`, 'A'),
      sourceRelativePath: `fill-${String(i).padStart(2, '0')}`
    }));
    const dupA: AdmissionItem = {
      ...item('dup-p1', 'C'),
      sourceRelativePath: '001 Dup First',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'cl-page',
      peerCandidates: [{ sourceRelativePath: '002 Dup Second', reasons: ['同系列'] }]
    };
    const dupB: AdmissionItem = {
      ...item('dup-p2', 'C'),
      sourceRelativePath: '002 Dup Second',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'cl-page',
      peerCandidates: [{ sourceRelativePath: '001 Dup First', reasons: ['同系列'] }]
    };
    // 22 Group-A items (priority 0) precede dupA & dupB (priority 2), so in 'all' tab dupB sits on Page 2!
    const allItems = [...filler, dupA, dupB];
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({
      ...collection(),
      batches: [batch('a', 17)],
      totals: { creators: 1, total: allItems.length, selected: 0, completed: 0, skipped: 0, deferred: allItems.length, failedCreators: 0 }
    });
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({ items: allItems, total: allItems.length, page: 1, pageSize: 100 });

    const { wrapper } = await render('?collection=collection-one', false);
    // Mark dup-p1 new so it moves out of 'pending' (where dup-p2 stays on Page 1),
    // and in the 'all' tab dup-p1 sits at index 22 -> Page 2!
    await wrapper.get('[data-test=admission-item-dup-p1] select').setValue('new');
    const host = wrapper.element;
    document.body.appendChild(host);
    try {
      // Jump from Page 1 of 'pending' tab to dup-p1 (Page 2 of 'all' tab)
      await wrapper.get('[data-item-key="dup-p2"] [data-test=jump-peer]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-item-key="dup-p1"]').exists()).toBe(true);
      expect(wrapper.get('[data-item-key="dup-p1"]').classes()).toContain('focused-peer');
      expect(wrapper.get('.pagination').text()).toContain('第 2 / 2 页');
      expect(document.activeElement).toBe(wrapper.get('[data-item-key="dup-p1"]').element);
      expect(vi.mocked(api.executeAdmissionCollection)).not.toHaveBeenCalled();
    } finally {
      host.remove();
    }
  });

  it('PR-B B1 + RSI #2: discovers suspected ads in-flow, adds rule, refreshes draft without rescan, preserves manual choices on unchanged items, and resets ads-only item to defer', async () => {
    const manualItem: AdmissionItem = {
      ...item('manual-keep', 'C'),
      sourceRelativePath: '001 手工保留作品',
      summary: { images: 5, videos: 0, other: 0, bytes: 5000, netImages: 5, adImages: 0, netBytes: 5000 },
      ads: []
    };
    const adsOnlyTurnedItem: AdmissionItem = {
      ...item('turns-ads-only', 'A'),
      sourceRelativePath: '002 变成纯广告目录',
      summary: { images: 1, videos: 0, other: 0, bytes: 1000, netImages: 1, adImages: 0, netBytes: 1000 },
      ads: []
    };
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({
      ...collection(),
      batches: [batch('a', 17)],
      totals: { creators: 1, total: 2, selected: 0, completed: 0, skipped: 0, deferred: 2, failedCreators: 0 }
    });
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({
      items: [manualItem, adsOnlyTurnedItem],
      total: 2,
      page: 1,
      pageSize: 100
    });
    vi.mocked(api.fetchCollectionSuspectedAds).mockResolvedValue({
      rulesVersion: 'sig-1',
      scannedDirectories: 2,
      items: [
        {
          filename: 'site_banner_new.jpg',
          normalizedFilename: 'site_banner_new.jpg',
          fileSize: 1000,
          directoryCount: 2,
          fileCount: 2,
          isRiskyGenericName: false,
          existingDisabledRuleId: null,
          sample: {
            batchId: 'a',
            itemKey: 'manual-keep',
            sourceRelativePath: '001 手工保留作品',
            relativePath: 'site_banner_new.jpg',
            previewUrl: '/api/admin/local-admission/batches/a/items/manual-keep/preview-image?path=site_banner_new.jpg&w=240'
          }
        }
      ]
    });
    vi.mocked(api.createAdvertisementRule).mockResolvedValue({
      rule: {
        id: 21,
        filename: 'site_banner_new.jpg',
        normalizedFilename: 'site_banner_new.jpg',
        matchMode: 'filename_size',
        fileSize: 1000,
        sha256: null,
        isBuiltin: false,
        isEnabled: true,
        isRiskyGenericName: false,
        note: '入库核对现场发现（高频重复）',
        createdAt: '2026-12-07T00:00:00Z',
        updatedAt: '2026-12-07T00:00:00Z',
        disabledAt: null
      },
      rulesVersion: 'sig-2'
    });

    const { wrapper } = await render('?collection=collection-one', true);
    // User manually selects manual-keep as 'new'
    await wrapper.get('[data-test=admission-item-manual-keep] select').setValue('new');
    // adsOnlyTurnedItem was auto-selected as 'new'
    expect((wrapper.get('[data-test=admission-item-turns-ads-only] select').element as HTMLSelectElement).value).toBe('new');

    // Prepare refreshed backend items after rule creation:
    // manual-keep only gains the new ad (group/warnings unchanged), whereas turns-ads-only becomes group D + ads_only warning!
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({
      items: [
        {
          ...manualItem,
          summary: { images: 5, videos: 0, other: 0, bytes: 5000, netImages: 4, adImages: 1, netBytes: 4000 },
          ads: [{ relativePath: 'site_banner_new.jpg', size: 1000, automatic: true }]
        },
        {
          ...adsOnlyTurnedItem,
          group: 'D',
          summary: { images: 1, videos: 0, other: 0, bytes: 1000, netImages: 0, adImages: 1, netBytes: 0 },
          ads: [{ relativePath: 'site_banner_new.jpg', size: 1000, automatic: true }],
          structureWarnings: ['目录中移除常见广告图后没有剩余正片'],
          needsBoundaryReview: true,
          reviewIssues: ['structure']
        }
      ],
      total: 2,
      page: 1,
      pageSize: 100
    });
    vi.mocked(api.fetchCollectionSuspectedAds).mockResolvedValueOnce({
      rulesVersion: 'sig-1',
      scannedDirectories: 2,
      items: [
        {
          filename: 'site_banner_new.jpg',
          normalizedFilename: 'site_banner_new.jpg',
          fileSize: 1000,
          directoryCount: 2,
          fileCount: 2,
          isRiskyGenericName: false,
          existingDisabledRuleId: null,
          sample: {
            batchId: 'a',
            itemKey: 'manual-keep',
            sourceRelativePath: '001 手工保留作品',
            relativePath: 'site_banner_new.jpg',
            previewUrl: '/api/admin/local-admission/batches/a/items/manual-keep/preview-image?path=site_banner_new.jpg&w=240'
          }
        }
      ]
    }).mockResolvedValueOnce({ rulesVersion: 'sig-2', scannedDirectories: 2, items: [] });

    const adsDialog = await openAds(wrapper);
    await flushPromises();
    expect(adsDialog.get('[data-suspected-ad="site_banner_new.jpg"]').text()).toContain('2 套作品目录');
    await adsDialog.get('[data-test=add-suspected-ad-rule]').trigger('click');
    await flushPromises();

    expect(api.createAdvertisementRule).toHaveBeenCalledWith({
      filename: 'site_banner_new.jpg',
      matchMode: 'filename_size',
      fileSize: 1000,
      note: '入库核对现场发现（高频重复）'
    });
    // Refreshed without re-scanning disk!
    expect(api.repreviewAdmissionCollection).not.toHaveBeenCalled();
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
    // Newly recognized ad is automatically checked on manual-keep
    expect((adsDialog.get('[data-ad-filename="site_banner_new.jpg"] input').element as HTMLInputElement).checked).toBe(true);

    await closeReviewDialog(wrapper);
    // RSI #2 check: manual-keep STILL keeps user's manual 'new', while turns-ads-only safely reset to 'defer'!
    expect((wrapper.get('[data-test=admission-item-manual-keep] select').element as HTMLSelectElement).value).toBe('new');
    expect((wrapper.get('[data-test=admission-item-turns-ads-only] select').element as HTMLSelectElement).value).toBe('defer');
  });

  it.each([{waitingRoot:'R:/另一等待区'},{activeVolumeId:2}])('does not restore relative selections after a workspace change %o',async change=>{
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValueOnce(workspace).mockResolvedValueOnce({...workspace,...change});
    const {wrapper}=await render('',false);
    const parent=()=>wrapper.get<HTMLInputElement>('[data-folder="甲别名"] .folder-name input');
    await parent().setValue(true);await flushPromises();
    await wrapper.get('[data-folder="甲别名"] .directory-grid input').setValue(false);
    expect(wrapper.text()).toContain('1 / 2 个目录已选');
    await button(wrapper,'重新读取等待区').trigger('click');await flushPromises();
    expect(parent().element.checked).toBe(false);
    expect(wrapper.text()).toContain('等待区或目标卷已变化');
    expect(api.fetchAdmissionDirectories).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeDefined();
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
  });

  it.each([{root:'R:/其他等待区'},{parent:'另一父目录'},{creator:{id:88,name:'博主乙'}},{targetVolumeId:2}])('rejects mismatched folder response %o',async change=>{
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValue({...workspace,activeVolumeId:1});
    vi.mocked(api.fetchAdmissionDirectories).mockResolvedValue({
      creator:{id:17,name:'博主甲'},root:workspace.waitingRoot,parent:'甲别名',targetVolumeId:1,
      items:[{name:'第一套',selectable:true,matchedCreatorIds:[],matchesSelectedCreator:false}],...change
    });
    const {wrapper}=await render('',false);
    await wrapper.get('[data-folder="甲别名"] .folder-name input').setValue(true);await flushPromises();
    expect(wrapper.text()).toContain('与当前等待区或博主不符');
    expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeDefined();
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
  });

  it('leaves vanished selections visible to uncheck without counting them as new or selectable', async () => {
    const base = { selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false };
    const existing = { ...base, name: '旧目录', galleryStatus: 'in_gallery_disk' as const };
    const result = { creator: { id: 17, name: '博主甲' }, root: workspace.waitingRoot, parent: '甲别名' };
    vi.mocked(api.fetchAdmissionDirectories)
      .mockResolvedValueOnce({ ...result, items: [existing, { ...base, name: '已移走', galleryStatus: 'new' }] })
      .mockResolvedValueOnce({ ...result, items: [existing] });
    const { wrapper } = await render('', false);
    await wrapper.get('[data-folder="甲别名"] .folder-name input').setValue(true);
    await flushPromises();
    await button(wrapper, '重新读取等待区').trigger('click');
    await flushPromises();
    const card = wrapper.get('[data-folder="甲别名"]');
    expect(card.get('[data-test=folder-scope-bar]').text()).toContain('未见 0');
    expect(card.get('[data-test=dir-filter-new]').text()).toContain('(0)');
    expect(card.find('[data-test=quick-select-non-gallery]').exists()).toBe(false);
    expect(card.text()).toContain('原目录已不存在');
    expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeDefined();
    await card.get('.directory-grid input:checked').setValue(false);
    expect(card.text()).toContain('0 / 2 个目录已选');
    expect(card.get('[data-test=folder-all-in-gallery-notice]').text()).toContain('可选的 1 个目录');
  });

  it('shows the sole review candidate only after the parent is selected, without automatic previews', async () => {
    const base = { selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false };
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValue({ ...workspace, items: [{
      ...workspace.items[0]!, gallerySummary: { totalSubdirs:77, existingDirCount:76, titleMatchCount:1, likelyNewCount:0 }
    }] });
    vi.mocked(api.fetchAdmissionDirectories).mockResolvedValue({
      creator: { id: 17, name: '博主甲' }, root: workspace.waitingRoot, parent: '甲别名',
      items: [
        ...Array.from({ length: 76 }, (_, n) => ({ ...base, name: '已有' + n, galleryStatus: 'in_gallery_disk' as const })),
        { ...base, name: '先核对', galleryStatus: 'title_exact' }
      ]
    });
    const {wrapper}=await render('',false);
    expect(wrapper.find('[data-test=select-matched-creators]').exists()).toBe(false);
    expect(wrapper.find('.creator-filter-pills').exists()).toBe(false);
    expect(api.fetchAdmissionDirectories).not.toHaveBeenCalled();
    await wrapper.get('.folder-name input').setValue(true);
    await flushPromises();
    expect(api.fetchAdmissionDirectories).toHaveBeenCalledTimes(1);
    expect(wrapper.get('.scope-details').attributes('open')).toBeDefined();
    expect(wrapper.findAll('.directory-grid input')).toHaveLength(1);
    expect(wrapper.find('.directory-grid input:checked').exists()).toBe(false);
    expect(wrapper.find('[data-test=quick-select-non-gallery]').exists()).toBe(false);
    expect(wrapper.find('[data-test=select-not-in-gallery]').exists()).toBe(false);
    expect(wrapper.find('[data-test=select-strict-new]').exists()).toBe(false);
    expect(wrapper.get('[data-test=folder-select-all]').text()).toContain('含隐藏 76');
    expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeDefined();
    await wrapper.get('.directory-grid input').setValue(true);
    await wrapper.get('[data-test=dir-filter-all]').trigger('click');
    expect(wrapper.findAll('.directory-grid input')).toHaveLength(77);
    expect(wrapper.findAll('.directory-grid input:checked')).toHaveLength(1);
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
  });

  it('keeps title matches out of the default preview and preserves a manual choice after refresh', async () => {
    const base = { selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false };
    vi.mocked(api.fetchAdmissionDirectories).mockResolvedValue({
      creator: { id: 17, name: '博主甲' }, root: workspace.waitingRoot, parent: '甲别名',
      items: [
        ...Array.from({ length: 76 }, (_, n) => ({ ...base, name: '已收录' + n, galleryStatus: 'in_gallery_disk' as const })),
        { ...base, name: '待核对', galleryStatus: 'title_exact' }
      ]
    });
    const { wrapper } = await render('', false);
    const folder = () => wrapper.get('[data-folder="甲别名"]');
    await folder().get('.folder-name input').setValue(true);
    await flushPromises();
    expect(folder().text()).toContain('0 / 77 个目录已选');
    expect(folder().text()).toContain('标题待核对 1');
    expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeDefined();
    await folder().get('[data-test=folder-scope-summary]').trigger('click');
    expect(folder().findAll('.directory-grid input')).toHaveLength(1);
    await folder().get('.directory-grid input').setValue(true);
    await button(wrapper, '重新读取等待区').trigger('click');
    await flushPromises();
    expect(folder().text()).toContain('1 / 77 个目录已选');
    await wrapper.get('[data-test=collection-preview]').trigger('click');
    expect(api.previewAdmissionCollection).toHaveBeenCalledWith([
      expect.objectContaining({ creatorId: 17, directories: ['待核对'] })
    ]);
  });

  it('PR-C C1/C2: shows clean loading feedback without 0/0, selects unseen items in the attention view, handles all-in-gallery gracefully, and preserves editScope/refreshScope choices', async () => {
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValue({
      waitingRoot: 'R:/待入库',
      galleryRoot: 'R:/图库',
      archiveInboxRoot: 'R:/压缩包',
      items: [
        {
          name: '混合增量目录',
          selectable: true,
          subdirCount: 4,
          gallerySummary: { totalSubdirs: 4, likelyNewCount: 1, existingDirCount: 2, titleMatchCount: 1 },
          matches: [{ creatorId: 17, creatorName: '博主甲', matchedName: '混合增量目录', matchKind: 'canonical' }]
        },
        {
          name: '全部已在图库目录',
          selectable: true,
          subdirCount: 2,
          gallerySummary: { totalSubdirs: 2, likelyNewCount: 0, existingDirCount: 2, titleMatchCount: 0 },
          matches: [{ creatorId: 88, creatorName: '博主乙', matchedName: '全部已在图库目录', matchKind: 'canonical' }]
        }
      ]
    });

    let resolveMixedDirs!: (val: Awaited<ReturnType<typeof api.fetchAdmissionDirectories>>) => void;
    vi.mocked(api.fetchAdmissionDirectories).mockImplementation((creatorId, parent) => {
      if (parent === '混合增量目录') {
        return new Promise((resolve) => {
          resolveMixedDirs = resolve;
        });
      }
      return Promise.resolve({
        creator: { id: creatorId, name: '博主乙' },
        root: 'R:/待入库',
        parent: parent ?? null,
        galleryCounts: { total: 2, selectable: 2, newCount: 0, inGalleryCount: 2, titleExactCount: 0, titleSimilarCount: 0 },
        items: [
          { name: '001 已收录A', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'in_gallery_disk', galleryHint: '正式图库已有同名目录' },
          { name: '002 已收录B', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'in_gallery_disk', galleryHint: '正式图库已有同名目录' }
        ]
      });
    });

    const { wrapper } = await render('', false);
    const mixedCard = wrapper.get('[data-folder="混合增量目录"]');

    // 1. C1 loading state: checking creator shows dedicated loading box and NEVER shows misleading 0 / 0!
    await mixedCard.get('input[type=checkbox]').setValue(true);
    expect(mixedCard.find('[data-test=folder-dirs-loading]').exists()).toBe(true);
    expect(mixedCard.find('[data-test=folder-scope-bar]').exists()).toBe(false);
    expect(mixedCard.text()).not.toContain('0 / 0');
    expect(wrapper.get('[data-test=stage-loading-folders]').text()).toContain('正在读取 1 位博主');

    // Resolve mixed creator dirs
    resolveMixedDirs({
      creator: { id: 17, name: '博主甲' },
      root: 'R:/待入库',
      parent: '混合增量目录',
      galleryCounts: { total: 4, selectable: 4, newCount: 1, inGalleryCount: 2, titleExactCount: 1, titleSimilarCount: 0 },
      items: [
        { name: '001 旧套A', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'in_gallery_disk', galleryHint: '正式图库已有同名目录' },
        { name: '002 旧套B', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'in_gallery_disk', galleryHint: '正式图库已有同名目录' },
        { name: '003 标题命中', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'title_exact', galleryHint: '命中已有作品标题（待核对）' },
        { name: '004 新发布', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'new' }
      ]
    });
    await flushPromises();

    // 2. Only the unseen item is selected. Both it and the title match remain visible.
    expect(mixedCard.find('[data-test=folder-dirs-loading]').exists()).toBe(false);
    expect(mixedCard.get('[data-test=folder-scope-bar]').text()).toContain('1 / 4 个目录已选');
    expect(mixedCard.get('[data-test=quick-select-non-gallery]').attributes('aria-pressed')).toBe('false');
    expect(mixedCard.get('[data-test=dir-filter-attention]').attributes('aria-pressed')).toBe('true');
    expect(mixedCard.findAll('[data-test=folder-directory-grid] label')).toHaveLength(2);
    expect(mixedCard.find('.dir-hint').exists()).toBe(false);

    // Explicitly opt into the full scope or the unseen and title candidates without expanding.
    expect(mixedCard.get('[data-test=folder-scope-summary]').text()).toBe('展开调整作品目录');
    await mixedCard.get('[data-test=quick-select-all]').trigger('click');
    expect(mixedCard.get('[data-test=folder-scope-bar]').text()).toContain('4 / 4 个目录已选');
    await mixedCard.get('[data-test=quick-select-non-gallery]').trigger('click');
    expect(mixedCard.get('[data-test=folder-scope-bar]').text()).toContain('2 / 4 个目录已选');

    // Expand/collapse summary label switches accurately with open state
    await mixedCard.get('[data-test=folder-scope-summary]').trigger('click');
    expect(mixedCard.get('[data-test=folder-scope-summary]').text()).toBe('收起作品目录列表');
    expect(mixedCard.find('[data-test=quick-select-all]').exists()).toBe(false);
    await mixedCard.get('[data-test=dir-filter-in_gallery_disk]').trigger('click');
    expect(mixedCard.get('[data-test=folder-select-all]').text()).toContain('含隐藏 2');
    await mixedCard.get('[data-test=folder-select-visible]').trigger('click');
    expect(mixedCard.text()).toContain('4 / 4 个目录已选');
    expect(mixedCard.text()).toContain('含隐藏已选 2 个');
    await mixedCard.get('[data-test=dir-filter-attention]').trigger('click');
    await mixedCard.get('[data-test=folder-scope-summary]').trigger('click');
    expect(mixedCard.get('[data-test=folder-scope-summary]').text()).toBe('展开调整作品目录');

    // 3. C2 all-in-gallery creator: selects 0 dirs, defaults filter to 'all' (not blank), shows friendly notice with 1-click force-select & uncheck
    const oldCard = wrapper.get('[data-folder="全部已在图库目录"]');
    await oldCard.get('input[type=checkbox]').setValue(true);
    await flushPromises();
    expect(oldCard.get('[data-test=folder-all-in-gallery-notice]').text()).toContain('均已在正式图库存在同名目录');
    expect(oldCard.get('[data-test=dir-filter-all]').attributes('aria-pressed')).toBe('true');
    expect(oldCard.findAll('[data-test=folder-directory-grid] label')).toHaveLength(2);
    expect(wrapper.get('[data-test=collection-preview]').attributes('disabled')).toBeDefined();

    await oldCard.get('[data-test=folder-uncheck-creator]').trigger('click');
    expect((oldCard.get('input[type=checkbox]').element as HTMLInputElement).checked).toBe(false);

    // Re-check all-in-gallery creator and click force-select-all -> selects 2/2 and dismisses notice
    await oldCard.get('input[type=checkbox]').setValue(true);
    await flushPromises();
    await oldCard.get('[data-test=folder-force-select-all]').trigger('click');
    expect(oldCard.get('[data-test=folder-scope-bar]').text()).toContain('2 / 2 个目录已选');
    expect(oldCard.find('[data-test=folder-all-in-gallery-notice]').exists()).toBe(false);
    await oldCard.get('input[type=checkbox]').setValue(false);

    // 4. C2 refreshScope preserves explicit user choice including an in_gallery_disk directory!
    await mixedCard.get('[data-test=quick-select-all]').trigger('click');
    vi.mocked(api.fetchAdmissionDirectories).mockResolvedValue({
      creator: { id: 17, name: '博主甲' },
      root: 'R:/待入库',
      parent: '混合增量目录',
      galleryCounts: { total: 4, selectable: 4, newCount: 1, inGalleryCount: 2, titleExactCount: 1, titleSimilarCount: 0 },
      items: [
        { name: '001 旧套A', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'in_gallery_disk' },
        { name: '002 旧套B', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'in_gallery_disk' },
        { name: '003 标题命中', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'title_exact' },
        { name: '004 新发布', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'new' }
      ]
    });
    await button(wrapper, '重新读取等待区').trigger('click');
    await flushPromises();
    const refreshedCard = wrapper.get('[data-folder="混合增量目录"]');
    expect(refreshedCard.get('[data-test=folder-scope-bar]').text()).toContain('4 / 4 个目录已选');
    expect(refreshedCard.get('[data-test=dir-filter-all]').attributes('aria-pressed')).toBe('true');

    // 5. C1 previewing state shown while preview request is in flight
    let resolvePreview!: (val: AdmissionCollection) => void;
    vi.mocked(api.previewAdmissionCollection).mockReturnValueOnce(new Promise((resolve) => { resolvePreview = resolve; }));
    await wrapper.get('[data-test=collection-preview]').trigger('click');
    expect(wrapper.find('[data-test=stage-previewing-hint]').exists()).toBe(true);
    resolvePreview(collection());
    await flushPromises();
    expect(wrapper.find('[data-test=stage-previewing-hint]').exists()).toBe(false);

    // 6. C2 editScope preserves explicit selection (including in_gallery_disk) and sets filter to 'all'
    vi.mocked(api.fetchAdmissionCollectionScope).mockResolvedValue({
      scopes: [{ creatorId: 17, parent: '混合增量目录', directories: ['001 旧套A', '004 新发布'], acceptExistingVersion: true }]
    });
    const draft = await render('?collection=collection-one', false);
    await draft.wrapper.get('[data-test=admission-step-select]').trigger('click');
    await flushPromises();
    const editedCard = draft.wrapper.get('[data-folder="混合增量目录"]');
    expect(editedCard.get('[data-test=folder-scope-bar]').text()).toContain('2 / 4 个目录已选');
    expect(editedCard.get('[data-test=dir-filter-all]').attributes('aria-pressed')).toBe('true');
    const checkedValues = editedCard
      .findAll('[data-test=folder-directory-grid] input[type=checkbox]')
      .filter((el) => (el.element as HTMLInputElement).checked)
      .map((el) => (el.element as HTMLInputElement).value);
    expect(checkedValues).toEqual(['001 旧套A', '004 新发布']);
  });

  it('RSI Clue E3: refreshes unlocked kept-alive draft on activation after global ad-rule mutation while preserving manual choices', async () => {
    const baseItem: AdmissionItem = {
      ...item('a-first', 'A'),
      reviewFingerprint: 'fp-1',
      summary: { images: 10, videos: 0, other: 0, bytes: 10_000, netImages: 10, adImages: 0, netBytes: 10_000 },
      ads: []
    };
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({ ...collection(), batches: [batch('a', 17)] });
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({ items: [baseItem], total: 1, page: 1, pageSize: 100 });

    const { wrapper, router } = await renderKept('?collection=collection-one');
    await showAllReview(wrapper);
    await (await editItem(wrapper, 'a-first')).get('select').setValue('defer');
    const readsBefore = vi.mocked(api.fetchAdmissionCollection).mock.calls.length;

    // Navigate away, mutate global ad rules (as Settings panel does), and return
    await router.push('/creator-admission/costuan');
    await flushPromises();
    notifyAdvertisementRulesMutated('sig-settings-updated');
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({
      items: [
        {
          ...baseItem,
          summary: { images: 10, videos: 0, other: 0, bytes: 10_000, netImages: 9, adImages: 1, netBytes: 9_000 },
          ads: [{ relativePath: 'new_promo.jpg', size: 1000, automatic: true }]
        }
      ],
      total: 1,
      page: 1,
      pageSize: 100
    });

    await router.push('/creator-admission/local?collection=collection-one');
    await flushPromises();

    // Draft automatically refreshed on activation, preserving manual deferral and loading the new ad
    expect(api.fetchAdmissionCollection).toHaveBeenCalledTimes(readsBefore + 1);
    expect((await editItem(wrapper, 'a-first')).get('select').element.value).toBe('defer');
    expect(wrapper.text()).toContain('已扣除 1 张广告图');
    // Selecting 'new' exposes the newly recognized ad candidate filename immediately
    await (await editItem(wrapper, 'a-first')).get('select').setValue('new');
    expect(wrapper.text()).toContain('new_promo.jpg');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();

    // Red-Team P1-2: cross-tab storage event refreshes an ALREADY-OPEN draft tab even without deactivation
    const readsAfterActivation = vi.mocked(api.fetchAdmissionCollection).mock.calls.length;
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({
      items: [{ ...baseItem, ads: [] }],
      total: 1,
      page: 1,
      pageSize: 100
    });
    localStorage.setItem('cosgallery:admission:ad-rules-mutation', `${Date.now()}:99:sig-other-tab`);
    window.dispatchEvent(new StorageEvent('storage', { key: 'cosgallery:admission:ad-rules-mutation' }));
    await flushPromises();
    expect(api.fetchAdmissionCollection).toHaveBeenCalledTimes(readsAfterActivation + 1);
    expect(wrapper.text()).not.toContain('new_promo.jpg');
  });

  it('Phase 2: collapses configured waiting root into summary details, auto-opens on empty/error, and removes outdated Costuan copy', async () => {
    const { wrapper } = await render();
    expect((wrapper.get('[data-test=waiting-root-details]').element as HTMLDetailsElement).open).toBe(false);
    expect(wrapper.get('[data-test=waiting-root-summary]').text()).toContain('R:/待入库');
    expect(wrapper.text()).toContain('转存与解包');
    expect(wrapper.text()).not.toContain('Costuan入库');

    // Empty waiting root auto-expands details
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValueOnce({ ...workspace, waitingRoot: '' });
    const empty = await render();
    expect((empty.wrapper.get('[data-test=waiting-root-details]').element as HTMLDetailsElement).open).toBe(true);
  });

  it.each([
    ['queued','?from=unpack'],['running','?from=unpack'],['finalizing','?from=unpack'],
    ['queued',''],['running',''],['finalizing','']
  ] as const)('keeps a remembered and a live %s collection polling on return via "%s"',async(phase,query)=>{
    vi.useFakeTimers();
    updateSharedAdmissionPipelineState({
      unscheduledOwnedNetMissing:0,stagingInFlightCount:0,stagingFailedCount:0,recycleFailedCount:0,unpackedReadyCount:2
    });
    const activeCollection=phase==='finalizing'?{...collection('completed'),finalizing:true}:collection(phase);
    rememberAdmissionCollection(activeCollection.id);
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue(activeCollection);
    const {wrapper,router}=await renderKept(query);
    expect(router.currentRoute.value.query).toEqual({collection:activeCollection.id});
    expect(wrapper.find('[aria-label="多博主后台结果"]').exists()).toBe(true);
    expect(wrapper.find('[data-test=step3-start-new-unpacked-btn]').exists()).toBe(false);
    const initialCalls=vi.mocked(api.fetchAdmissionCollection).mock.calls.length;
    await vi.advanceTimersByTimeAsync(2500);await flushPromises();
    expect(api.fetchAdmissionCollection).toHaveBeenCalledTimes(initialCalls+1);
    await router.push('/creator-admission/costuan');await flushPromises();
    await router.push('/creator-admission/local'+query);await flushPromises();
    expect(router.currentRoute.value.query).toEqual({collection:activeCollection.id});
    expect(wrapper.find('[aria-label="多博主后台结果"]').exists()).toBe(true);
    expect(wrapper.find('[data-test=step3-start-new-unpacked-btn]').exists()).toBe(false);
    const onReturn=vi.mocked(api.fetchAdmissionCollection).mock.calls.length;
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue(collection('completed'));
    await vi.advanceTimersByTimeAsync(2500);await flushPromises();
    expect(api.fetchAdmissionCollection).toHaveBeenCalledTimes(onReturn+1);
    expect(wrapper.find('[data-test=step3-start-new-unpacked-btn]').exists()).toBe(true);
    expect(api.fetchAdmissionWorkspace).not.toHaveBeenCalled();
    // An explicit history link continues to outrank the unpacked badge.
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue({...collection('completed'),id:'explicit-history'});
    await router.push('/creator-admission/local?collection=explicit-history');await flushPromises();
    expect(router.currentRoute.value.query.collection).toBe('explicit-history');
    expect(api.fetchAdmissionCollection).toHaveBeenLastCalledWith('explicit-history');
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
    expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });

  it('Phase 2: handles ?from=unpack with draft protection, auto-startNew on terminal, URL stripping, and KeepAlive routeCurrent guard', async () => {
    // 1. Active kept-alive draft: ?from=unpack strips query, preserves draft & opens 2-choice guard dialog
    const { wrapper, router } = await renderKept('?collection=collection-one');
    await showAllReview(wrapper);
    await (await editItem(wrapper, 'a-first')).get('select').setValue('defer');

    // Unrelated module carrying ?from=unpack must NOT trigger local watcher
    await router.push('/creator-admission/costuan?from=unpack&collection=unrelated');
    await flushPromises();
    expect(wrapper.text()).toBe('Costuan当前模块');

    // Return via Staging link (?from=unpack) -> strips from, protects active draft
    await router.push('/creator-admission/local?from=unpack');
    await flushPromises();
    expect(router.currentRoute.value.query.from).toBeUndefined();
    expect(router.currentRoute.value.query.collection).toBe('collection-one');
    expect(wrapper.find('[data-test=from-unpack-draft-guard-dialog]').exists()).toBe(true);

    // Choose "keep draft" -> modal closes and manual deferral remains intact
    await wrapper.get('[data-test=from-unpack-keep-draft]').trigger('click');
    expect(wrapper.find('[data-test=from-unpack-draft-guard-dialog]').exists()).toBe(false);
    expect((await editItem(wrapper, 'a-first')).get('select').element.value).toBe('defer');

    // Trigger ?from=unpack again and choose "save draft & start new" -> lands in fresh Step 1
    await router.push('/creator-admission/costuan');
    await flushPromises();
    await router.push('/creator-admission/local?from=unpack');
    await flushPromises();
    await wrapper.get('[data-test=from-unpack-start-new]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.query.from).toBeUndefined();
    expect(router.currentRoute.value.query.collection).toBeUndefined();
    expect(wrapper.text()).toContain('选择这次要入库的图集');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();

    // 2. Remembered terminal (completed) collection + ?from=unpack -> auto-clears memory and lands in Step 1
    rememberAdmissionCollection('collection-done');
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce({ ...collection('completed'), id: 'collection-done' });
    const term = await render('?from=unpack', false);
    expect(api.fetchAdmissionCollection).toHaveBeenCalledWith('collection-done');
    expect(term.router.currentRoute.value.query.from).toBeUndefined();
    expect(term.router.currentRoute.value.query.collection).toBeUndefined();
    expect(term.wrapper.text()).toContain('选择这次要入库的图集');
    expect(term.wrapper.find('[data-test=from-unpack-draft-guard-dialog]').exists()).toBe(false);

    // 3. Remembered draft collection + ?from=unpack -> opens draft and protects it with 2-choice guard dialog
    rememberAdmissionCollection('collection-draft-mem');
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce({ ...collection('draft'), id: 'collection-draft-mem' });
    const draftMem = await render('?from=unpack', false);
    expect(draftMem.router.currentRoute.value.query.from).toBeUndefined();
    expect(draftMem.router.currentRoute.value.query.collection).toBe('collection-draft-mem');
    expect(draftMem.wrapper.find('[data-test=from-unpack-draft-guard-dialog]').exists()).toBe(true);
  });

  it.each(['initial','refresh'])('rechecks a late workspace read once on return, locking old rows (%s)',async kind=>{
    let first!:(value:AdmissionWorkspace)=>void,second!:(value:AdmissionWorkspace)=>void;
    if(kind==='refresh')vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValueOnce(workspace);
    vi.mocked(api.fetchAdmissionWorkspace)
      .mockReturnValueOnce(new Promise(resolve=>{first=resolve;}))
      .mockReturnValueOnce(new Promise(resolve=>{second=resolve;}));
    const {wrapper,router}=await renderKept();
    if(kind==='refresh')await button(wrapper,'重新读取等待区').trigger('click');
    const starts=kind==='initial'?1:2;
    await router.push('/creator-admission/costuan');
    notifyAdmissionPipelineUpdated({sourceTab:'staging'});
    notifyAdmissionPipelineUpdated({sourceTab:'staging'});
    await router.push('/creator-admission/local');await flushPromises();
    expect(api.fetchAdmissionWorkspace).toHaveBeenCalledTimes(starts);
    first(workspace);await flushPromises();
    expect(api.fetchAdmissionWorkspace).toHaveBeenCalledTimes(starts+1);
    expect(wrapper.get('[data-folder="甲别名"] .folder-name input').attributes('disabled')).toBeDefined();
    second({...workspace,items:workspace.items.slice(1)});await flushPromises();
    expect(wrapper.find('[data-folder="甲别名"]').exists()).toBe(false);
    expect(api.fetchAdmissionWorkspace).toHaveBeenCalledTimes(starts+1);
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });

  it.each(['path','selected','creator'])('leaves edited waiting-room input intact on a dirty return (%s)',async kind=>{
    const {wrapper,router}=await renderKept();
    const root='[data-test=admission-waiting-root-input]';
    const selected='[data-folder="甲别名"] .folder-name input';
    if(kind==='path')await wrapper.get(root).setValue('R:/尚未保存');
    else if(kind==='selected')await wrapper.get(selected).setValue(true);
    else {
      const folder=wrapper.get('[data-folder="未明确身份"]');
      await folder.get('input[aria-label="搜索规范博主"]').setValue('未明确');
      await folder.get('form').trigger('submit');await flushPromises();
      await folder.get('.creator-picker .choices button').trigger('click');
    }
    await flushPromises();
    await router.push('/creator-admission/costuan');
    notifyAdmissionPipelineUpdated({sourceTab:'staging'});
    await router.push('/creator-admission/local');await flushPromises();
    expect(api.fetchAdmissionWorkspace).toHaveBeenCalledTimes(1);
    if(kind!=='selected'){
      await router.push('/creator-admission/costuan');
      await router.push('/creator-admission/local?from=unpack');await flushPromises();
      expect(router.currentRoute.value.query.from).toBeUndefined();
      expect(api.fetchAdmissionWorkspace).toHaveBeenCalledTimes(1);
    }
    if(kind==='path')expect((wrapper.get(root).element as HTMLInputElement).value).toBe('R:/尚未保存');
    if(kind==='selected')expect((wrapper.get(selected).element as HTMLInputElement).checked).toBe(true);
    if(kind==='creator')expect(wrapper.get('[data-folder="未明确身份"]').text()).toContain('博主丙');
    expect(wrapper.get('[data-test=workspace-outdated]').text()).toContain('重新读取等待区');
    if(kind!=='selected')expect(wrapper.get('[data-test=workspace-outdated]').text()).toContain('重新读取会覆盖未保存的路径和未勾选目录的手动博主选择');
    expect(api.saveAdmissionSettings).not.toHaveBeenCalled();
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
  });

  it('never offers the previous waiting rows while starting a new batch or after a failed read',async()=>{
    const {wrapper,router}=await renderKept();
    expect(wrapper.find('[data-folder="甲别名"]').exists()).toBe(true);
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce(collection('completed'));
    await router.push('/creator-admission/local?collection=collection-one');await flushPromises();
    let fail!:(error:Error)=>void;
    vi.mocked(api.fetchAdmissionWorkspace).mockReturnValueOnce(new Promise((_resolve,reject)=>{fail=reject;}));
    await button(wrapper,'新建批次').trigger('click');await flushPromises();
    expect(wrapper.find('[data-folder]').exists()).toBe(false);
    fail(new Error('等待区离线'));await flushPromises();
    expect(wrapper.text()).toContain('等待区读取失败');
    expect(wrapper.find('[data-folder]').exists()).toBe(false);
    expect(api.fetchAdmissionDirectories).not.toHaveBeenCalled();
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
    await button(wrapper,'重新读取等待区').trigger('click');await flushPromises();
    expect(wrapper.find('[data-folder="甲别名"]').exists()).toBe(true);
    expect(api.fetchAdmissionWorkspace).toHaveBeenCalledTimes(3);
  });

  it('does not create a new draft from an outdated unpacked scope',async()=>{
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValueOnce({...workspace,unpackedReadySummary:{
      targetVolumeId:1,onOtherVolume:false,pendingJobCount:0,creatorCount:0,dirCount:0,staleJobCount:0,groups:[]
    }});
    const {wrapper,router}=await renderKept();
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce(collection('completed'));
    await router.push('/creator-admission/local?collection=collection-one');await flushPromises();
    notifyAdmissionPipelineUpdated({sourceTab:'staging'});
    updateSharedAdmissionPipelineState({
      unscheduledOwnedNetMissing:0,stagingInFlightCount:0,stagingFailedCount:0,recycleFailedCount:0,unpackedReadyCount:1
    });
    let finish!:(value:AdmissionWorkspace)=>void;
    vi.mocked(api.fetchAdmissionWorkspace).mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}));
    await flushPromises();
    await wrapper.get('[data-test=step3-start-new-unpacked-btn]').trigger('click');await flushPromises();
    notifyAdmissionPipelineUpdated({sourceTab:'staging'});
    finish({...workspace,unpackedReadySummary:{
      targetVolumeId:1,onOtherVolume:false,pendingJobCount:1,creatorCount:1,dirCount:1,staleJobCount:0,
      groups:[{creatorId:17,creatorName:'博主甲',parent:'甲别名',directories:['已变化'],sources:['ecytt']}]
    }});
    await flushPromises();
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test=unpacked-ready-preview-btn]').exists()).toBe(false);
  });

  it('uses a freshly read unpacked scope for the next draft and skips blocked or duplicate parents',async()=>{
    updateSharedAdmissionPipelineState({
      unscheduledOwnedNetMissing:0,stagingInFlightCount:0,stagingFailedCount:0,recycleFailedCount:0,unpackedReadyCount:30
    });
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce(collection('completed'));
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValueOnce({...workspace,unpackedReadySummary:{
      targetVolumeId:1,onOtherVolume:false,pendingJobCount:3,creatorCount:2,dirCount:3,staleJobCount:0,
      groups:[
        {creatorId:17,creatorName:'博主甲',parent:'甲别名',directories:['最新解包'],sources:['ecytt']},
        {creatorId:17,creatorName:'博主甲',parent:'另一目录',directories:['分批核对'],sources:['ecytt']},
        {creatorId:88,creatorName:'博主乙',parent:'博主乙',directories:['跨卷'],sources:['ecytt'],crossVolumeBlocked:true}
      ]
    }});
    vi.mocked(api.previewAdmissionCollection).mockResolvedValueOnce({...collection(),id:'next-draft',batches:[batch()]});
    const {wrapper,router}=await render('?collection=collection-one',false);
    expect(api.previewAdmissionCollection).not.toHaveBeenCalled();
    await wrapper.get('[data-test=step3-start-new-unpacked-btn]').trigger('click');await flushPromises();
    expect(api.fetchAdmissionWorkspace).toHaveBeenCalledTimes(1);
    expect(api.previewAdmissionCollection).toHaveBeenCalledExactlyOnceWith([
      {creatorId:17,parent:'甲别名',directories:['最新解包'],acceptExistingVersion:true}
    ]);
    expect(router.currentRoute.value.query.collection).toBe('next-draft');
    expect(wrapper.text()).toContain('已跳过 1 个同博主重复父目录');
    expect(wrapper.text()).toContain('已跳过 1 位跨卷博主');
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
    expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
  });

  it('Phase 2: renders Step 1 unpacked-ready primary banner (excluding cross-volume, capping limits, never auto-executing) and secondary volume switch banner', async () => {
    const vols: AdmissionVolumeOption[] = [
      { id: 1, displayName: '主盘A', isPrimary: true, isEnabled: true, isWritable: true, isDefaultIngestTarget: true, accessMode: 'read_write', state: 'online_verified', online: true, writable: true, localAdmissionReady: true, stage3ArchiveReady: true, stagingConfigured: true, canDirectWebIngest: true, webIngestDisabledReason: null },
      { id: 2, displayName: '副盘B', isPrimary: false, isEnabled: true, isWritable: true, isDefaultIngestTarget: false, accessMode: 'read_write', state: 'online_verified', online: true, writable: true, localAdmissionReady: true, stage3ArchiveReady: true, stagingConfigured: true, canDirectWebIngest: true, webIngestDisabledReason: null }
    ];
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValueOnce({
      ...workspace,
      activeVolumeId: 1,
      defaultIngestVolumeId: 1,
      volumes: vols,
      unpackedReadySummary: {
        targetVolumeId: 1,
        onOtherVolume: false,
        pendingJobCount: 4,
        creatorCount: 2,
        dirCount: 3,
        staleJobCount: 1,
        groups: [
          { creatorId: 17, creatorName: '博主甲', parent: '甲别名', directories: ['新套01', '新套02'], sources: ['ecytt'] },
          { creatorId: 88, creatorName: '博主乙', parent: '博主乙', directories: ['跨卷套01'], sources: ['ecytt'], crossVolumeBlocked: true, owningVolumeId: 2, owningVolumeName: '副盘B' }
        ]
      }
    });

    const { wrapper } = await render('', false);
    expect(wrapper.get('[data-test=unpacked-ready-banner]').text()).toContain('2 位博主 · 3 套新图集');
    expect(wrapper.get('[data-test=unpacked-ready-cross-volume-note]').text()).toContain('博主乙→副盘B');
    expect(wrapper.get('[data-test=unpacked-ready-stale-note]').text()).toContain('1 条历史解包记录');
    expect(wrapper.get('[data-test=unpacked-ready-preview-btn]').text()).toContain('一键选中并进入核对 (2 套)');

    await wrapper.get('[data-test=unpacked-ready-preview-btn]').trigger('click');
    await flushPromises();
    expect(api.previewAdmissionCollection).toHaveBeenCalledWith([
      { creatorId: 17, parent: '甲别名', directories: ['新套01', '新套02'], acceptExistingVersion: true, targetVolumeId: 1 }
    ]);
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('已跳过 1 位跨卷博主');

    // Secondary volume banner switches back to primary volume
    localStorage.clear();
    sessionStorage.clear();
    vi.mocked(api.fetchAdmissionWorkspace)
      .mockResolvedValueOnce({
        ...workspace,
        waitingRoot: 'Z:/WaitingB',
        activeVolumeId: 2,
        defaultIngestVolumeId: 2,
        volumes: vols,
        unpackedReadySummary: {
          targetVolumeId: 1,
          onOtherVolume: true,
          pendingJobCount: 3,
          creatorCount: 2,
          dirCount: 0,
          staleJobCount: 0,
          groups: []
        }
      })
      .mockResolvedValueOnce({
        ...workspace,
        activeVolumeId: 1,
        defaultIngestVolumeId: 2,
        volumes: vols
      });
    const sec = await render('', false);
    expect(sec.wrapper.get('[data-test=unpacked-ready-other-volume-banner]').text()).toContain('主存储卷上有 2 位博主 · 3 套刚解包完成');
    await sec.wrapper.get('[data-test=unpacked-ready-switch-primary-btn]').trigger('click');
    await flushPromises();
    expect(api.fetchAdmissionWorkspace).toHaveBeenLastCalledWith(1);
  });

  it('releases the next unpacked batch shortcut when history supersedes a slow waiting-area read', async () => {
    updateSharedAdmissionPipelineState({
      unscheduledOwnedNetMissing: 0, stagingInFlightCount: 0, stagingFailedCount: 0, recycleFailedCount: 0, unpackedReadyCount: 1
    });
    let finishFirst!: (value: AdmissionWorkspace) => void;
    let finishNext!: (value: AdmissionWorkspace) => void;
    vi.mocked(api.fetchAdmissionWorkspace)
      .mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { finishNext = resolve; }));
    const completed = collection('completed');
    vi.mocked(api.fetchAdmissionCollections).mockResolvedValueOnce({ items: [completed], page: 1, pageSize: 20, total: 1 });
    let finishHistory!: (value: AdmissionCollection) => void;
    vi.mocked(api.fetchAdmissionCollection).mockReturnValueOnce(new Promise(resolve => { finishHistory = resolve; }));
    const { wrapper } = await render('', false);
    expect(wrapper.text()).toContain('读取等待区…');
    await wrapper.get('[data-test=admission-history-open]').trigger('click');
    await wrapper.get('[data-test=admission-history-dialog] li button').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test=admission-save-waiting-root]').attributes('disabled')).toBeDefined();
    finishHistory(completed);
    await flushPromises();
    const next = wrapper.get('[data-test=step3-start-new-unpacked-btn]');
    expect(next.attributes('disabled')).toBeUndefined();
    await next.trigger('click');
    await flushPromises();
    expect(api.fetchAdmissionWorkspace).toHaveBeenCalledTimes(2);
    finishFirst({ ...workspace, items: [] });
    await flushPromises();
    expect(wrapper.find('[data-test=workspace-loading]').exists()).toBe(true);
    finishNext(workspace);
    await flushPromises();
    expect(wrapper.find('[data-folder="甲别名"]').exists()).toBe(true);
    expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });

  it('Phase 2: shows Step 3 upstream fulfillment receipt & unpacked shortcut, broadcasts pipeline events on completion, and refreshes KeepAlive Step 1 only when dirty', async () => {
    const pipelineSpy = vi.fn();
    const legacyRadarSpy = vi.fn();
    window.addEventListener(ADMISSION_PIPELINE_UPDATED_EVENT, pipelineSpy);
    window.addEventListener(UPSTREAM_RADAR_UPDATED_EVENT, legacyRadarSpy);
    try {
      // 1. Step 3 receipt & shortcut
      updateSharedAdmissionPipelineState({
        unscheduledOwnedNetMissing: 0,
        stagingInFlightCount: 0,
        stagingFailedCount: 0,
        recycleFailedCount: 0,
        unpackedReadyCount: 2
      });
      vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce({
        ...collection('completed'),
        totals: { creators: 1, total: 2, selected: 2, completed: 2, skipped: 0, deferred: 0, failedCreators: 0 },
        batches: [{ ...batch('a', 17), state: 'completed', totals: { total: 2, selected: 2, completed: 2, skipped: 0, deferred: 0 } }]
      });
      vi.mocked(api.fetchAdmissionItems).mockResolvedValueOnce({
        items: [
          { ...item('u1'), state: 'completed', upstreamOrigin: { unpackJobId: 11, source: 'ecytt', entryId: 501, sourceOrder: 10 } },
          { ...item('u2'), state: 'completed', upstreamOrigin: { unpackJobId: 12, source: 'ecytt', entryId: null } }
        ],
        total: 2,
        page: 1,
        pageSize: 100
      });
      const step3 = await render('?collection=collection-one', false);
      expect(step3.wrapper.get('[data-test=upstream-fulfillment-receipt]').text()).toContain('已完成 2 套来自「ecytt」');
      expect(step3.wrapper.get('[data-test=upstream-fulfillment-receipt]').text()).toContain('已自动核销 1 条追更雷达缺口');
      expect(step3.wrapper.get('[data-test=step3-unpacked-ready-shortcut]').text()).toContain('2');
      await step3.wrapper.get('[data-test=step3-start-new-unpacked-btn]').trigger('click');
      await flushPromises();
      expect(step3.wrapper.text()).toContain('选择这次要入库的图集');

      // 2. Polling transition running -> completed broadcasts BOTH pipeline and legacy radar events
      vi.useFakeTimers();
      vi.mocked(api.fetchAdmissionCollection)
        .mockResolvedValueOnce({ ...collection('running'), totals: { creators: 1, total: 1, selected: 1, completed: 0, skipped: 0, deferred: 0, failedCreators: 0 }, batches: [{ ...batch('a', 17), state: 'running' }] })
        .mockResolvedValueOnce({ ...collection('completed'), totals: { creators: 1, total: 1, selected: 1, completed: 1, skipped: 0, deferred: 0, failedCreators: 0 }, batches: [{ ...batch('a', 17), state: 'completed' }] });
      const live = await render('?collection=collection-one', false);
      await vi.advanceTimersByTimeAsync(2500);
      await flushPromises();
      expect(pipelineSpy).toHaveBeenCalledTimes(1);
      expect(legacyRadarSpy).toHaveBeenCalledTimes(1);
      live.wrapper.unmount();
      vi.useRealTimers();

      // 3. KeepAlive Step 1 dirty refresh: clean return does NOT refetch; dirty return DOES refetch
      localStorage.clear();
      sessionStorage.clear();
      const kept = await renderKept();
      const initialCalls = vi.mocked(api.fetchAdmissionWorkspace).mock.calls.length;
      await kept.router.push('/creator-admission/costuan');
      await flushPromises();
      await kept.router.push('/creator-admission/local');
      await flushPromises();
      expect(api.fetchAdmissionWorkspace).toHaveBeenCalledTimes(initialCalls);

      await kept.router.push('/creator-admission/costuan');
      await flushPromises();
      notifyAdmissionPipelineUpdated({ sourceTab: 'staging', reason: 'unpack_completed' });
      await kept.router.push('/creator-admission/local');
      await flushPromises();
      expect(api.fetchAdmissionWorkspace).toHaveBeenCalledTimes(initialCalls + 1);
    } finally {
      window.removeEventListener(ADMISSION_PIPELINE_UPDATED_EVENT, pipelineSpy);
      window.removeEventListener(UPSTREAM_RADAR_UPDATED_EVENT, legacyRadarSpy);
    }
  });

  it('Post-PR54 RSI PR 2: dismisses stale unpacked jobs in Step 1, surfaces upstreamOriginNotice + auto-selects ready items in Step 2, renders truthful upstreamOutcome in Step 3, and escapes completed remembered batch when new unpacked dirs exist', async () => {
    vi.mocked(upstreamRadarApi.dismissStaleUpstreamUnpackJob).mockResolvedValue({
      job: { id: 77, status: 'cancelled' } as never
    });
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValue({
      ...workspace,
      unpackedReadySummary: {
        targetVolumeId: 1,
        onOtherVolume: false,
        pendingJobCount: 2,
        creatorCount: 0,
        dirCount: 0,
        staleJobCount: 2,
        staleJobIds: [77, 78],
        groups: []
      }
    });

    // 1. Step 1: stale-only banner exposes 1-click dismiss button
    const step1 = await render('', false);
    expect(step1.wrapper.get('[data-test=dismiss-stale-unpacked-btn]').text()).toContain('2');
    await step1.wrapper.get('[data-test=dismiss-stale-unpacked-btn]').trigger('click');
    await flushPromises();
    expect(upstreamRadarApi.dismissStaleUpstreamUnpackJob).toHaveBeenCalledWith(77);
    expect(upstreamRadarApi.dismissStaleUpstreamUnpackJob).toHaveBeenCalledWith(78);
    step1.wrapper.unmount();

    // 2. Step 2: when all items are safe (0 pending, >0 selected), auto-switches filter to 'selected' & shows upstreamOriginNotice
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce({
      ...collection('draft'),
      totals: { creators: 1, total: 1, selected: 0, completed: 0, skipped: 0, deferred: 1, failedCreators: 0 },
      batches: [{ ...batch('a', 17), state: 'draft', totals: { total: 1, selected: 0, completed: 0, skipped: 0, deferred: 1 } }]
    });
    vi.mocked(api.fetchAdmissionItems).mockResolvedValueOnce({
      items: [{ ...item('safe-only', 'A'), upstreamOriginNotice: '落盘证明不匹配，已按纯本地目录收录。' }],
      total: 1,
      page: 1,
      pageSize: 100
    });
    const step2 = await render('?collection=collection-one', false);
    expect(step2.wrapper.get('[data-test=review-status-selected]').attributes('aria-pressed')).toBe('true');
    expect(step2.wrapper.get('[data-test=admission-upstream-origin-notice]').text()).toContain('落盘证明不匹配');
    step2.wrapper.unmount();

    // 3. Step 3: truthful upstreamOutcome reflects mixed cleanup failure, missing/null job status (never falsely saying recycled!), & stripped origin
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce({
      ...collection('completed'),
      totals: { creators: 1, total: 3, selected: 3, completed: 3, skipped: 0, deferred: 0, failedCreators: 0 },
      batches: [{ ...batch('a', 17), state: 'completed', totals: { total: 3, selected: 3, completed: 3, skipped: 0, deferred: 0 } }]
    });
    vi.mocked(api.fetchAdmissionItems).mockResolvedValueOnce({
      items: [
        {
          ...item('u-fail-cleanup'),
          state: 'completed',
          upstreamOrigin: { unpackJobId: 88, source: 'ecytt', entryId: 901, sourceOrder: 1 },
          upstreamOutcome: { fulfilled: true, recycled: false, jobStatus: 'ingested', cleanupStatus: 'failed', cleanupOutcome: 'failed' }
        },
        {
          ...item('u-null-outcome'),
          state: 'completed',
          upstreamOrigin: { unpackJobId: 89, source: 'ecytt', entryId: 902, sourceOrder: 2 },
          upstreamOutcome: { fulfilled: false, recycled: false, jobStatus: null, cleanupStatus: null, cleanupOutcome: null }
        },
        {
          ...item('u-stripped'),
          state: 'completed',
          upstreamOriginNotice: '目录落盘证明不匹配，按纯本地收录。'
        }
      ],
      total: 3,
      page: 1,
      pageSize: 100
    });
    const step3 = await render('?collection=collection-one', false);
    const receiptText = step3.wrapper.get('[data-test=upstream-fulfillment-receipt]').text();
    expect(receiptText).toContain('已自动核销 1 条追更雷达缺口');
    expect(receiptText).toContain('另有 1 套暂未自动核销雷达');
    expect(receiptText).toContain('有 1 个原压缩包回收失败');
    expect(receiptText).toContain('1 个原压缩包保留在原始包区供核对');
    expect(receiptText).not.toContain('已转入回收站');
    expect(receiptText).toContain('另有 1 套因目录落盘证明不匹配');
    step3.wrapper.unmount();

    // 4. Tab 3 re-entry with completed remembered collection + unpackedReadyCount > 0 lands on Step 1 instead of trapping on Step 3
    rememberAdmissionCollection('old-done-col');
    updateSharedAdmissionPipelineState({
      unscheduledOwnedNetMissing: 0,
      stagingInFlightCount: 0,
      stagingFailedCount: 0,
      recycleFailedCount: 0,
      unpackedReadyCount: 3
    });
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValueOnce({
      ...collection('completed'),
      id: 'old-done-col'
    });
    const landing = await render('', false);
    expect(landing.wrapper.text()).toContain('选择这次要入库的图集');
    landing.wrapper.unmount();
  });

  it('P1-1a: allows editScope on a volume-2 draft after selecting a volume-1 creator on Step 1', async () => {
    const vols: AdmissionVolumeOption[] = [
      { id: 1, key: 'primary', displayName: '主卷', online: true, isDefaultIngestTarget: true, canDirectWebIngest: true, localAdmissionReady: true },
      { id: 2, key: 'vol2', displayName: '副卷二', online: true, isDefaultIngestTarget: false, canDirectWebIngest: true, localAdmissionReady: true }
    ];
    const vol1Ws: AdmissionWorkspace = {
      waitingRoot: 'R:/卷1待入库',
      galleryRoot: 'R:/卷1图库',
      archiveInboxRoot: 'R:/压缩包',
      activeVolumeId: 1,
      volumes: vols,
      items: [
        { name: '甲别名', selectable: true, matches: [{ creatorId: 17, creatorName: '博主甲', matchedName: '甲别名', matchKind: 'alias', owningVolumeId: 1, owningVolumeName: '主卷', owningVolumeCanDirectWebIngest: true }] }
      ]
    };
    const vol2Ws: AdmissionWorkspace = {
      waitingRoot: 'S:/卷2待入库',
      galleryRoot: 'S:/卷2图库',
      archiveInboxRoot: 'S:/压缩包',
      activeVolumeId: 2,
      volumes: vols,
      items: [
        { name: '博主乙', selectable: true, matches: [{ creatorId: 88, creatorName: '博主乙', matchedName: '博主乙', matchKind: 'canonical', owningVolumeId: 2, owningVolumeName: '副卷二', owningVolumeCanDirectWebIngest: true }] }
      ]
    };
    const vol2Batch: AdmissionBatch & { parent: string } = {
      ...batch('vol2-b', 88),
      collectionId: 'vol2-collection',
      parent: '博主乙',
      inputRoot: 'S:/卷2待入库/博主乙'
    };
    const vol2Draft: AdmissionCollection = {
      ...collection('draft'),
      id: 'vol2-collection',
      totals: { creators: 1, total: 1, selected: 0, completed: 0, skipped: 0, deferred: 1, failedCreators: 0 },
      batches: [vol2Batch]
    };

    vi.mocked(api.fetchAdmissionWorkspace).mockImplementation(async (volumeId) => (volumeId === 2 ? vol2Ws : vol1Ws));
    vi.mocked(api.fetchAdmissionCollections).mockResolvedValue({ items: [vol2Draft], page: 1, pageSize: 20, total: 1 });
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue(vol2Draft);
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({ items: [item('v2-item')], total: 1, page: 1, pageSize: 100 });
    vi.mocked(api.fetchAdmissionCollectionScope).mockResolvedValue({
      scopes: [{ creatorId: 88, parent: '博主乙', directories: ['卷2套图'], acceptExistingVersion: true, targetVolumeId: 2 }]
    });
    vi.mocked(api.fetchAdmissionDirectories).mockImplementation(async (creatorId, parent) => {
      if (creatorId === 88) {
        return {
          creator: { id: 88, name: '博主乙' },
          root: 'S:/卷2待入库',
          parent: parent ?? '博主乙',
          targetVolumeId: 2,
          items: [
            { name: '卷2套图', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false },
            { name: '卷2其他', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false }
          ]
        };
      }
      return {
        creator: { id: 17, name: '博主甲' },
        root: 'R:/卷1待入库',
        parent: parent ?? '甲别名',
        targetVolumeId: 1,
        items: [{ name: '卷1套图', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false }]
      };
    });

    const { wrapper } = await render('', false);
    // Select creator on Volume 1 Step 1 first
    await wrapper.get('[data-folder="甲别名"] .folder-name input').setValue(true);
    await flushPromises();
    expect(wrapper.text()).toContain('1 / 1 个目录已选');

    // Open Volume 2 draft from history, then click editScope ("1 选择图集")
    await wrapper.get('[data-test=admission-history-open]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test=admission-history-dialog] li button').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test=collection-confirm]').exists()).toBe(true);

    await wrapper.get('[data-test=admission-step-select]').trigger('click');
    await flushPromises();

    expect(api.fetchAdmissionWorkspace).toHaveBeenLastCalledWith(2);
    expect(wrapper.text()).not.toContain('等待区或目标卷已变化');
    expect(wrapper.text()).toContain('调整本批导入范围');
    expect(wrapper.find('[data-folder="甲别名"]').exists()).toBe(false);
    const vol2Card = wrapper.get('[data-folder="博主乙"]');
    expect((vol2Card.get('.folder-name input').element as HTMLInputElement).checked).toBe(true);
    expect(vol2Card.findAll('.directory-grid input').map((el) => (el.element as HTMLInputElement).checked)).toEqual([true, false]);
  });

  it.each([
    { label: 'changed root', batchInputRoot: 'R:/旧待入库/甲别名', liveWaitingRoot: 'R:/新待入库' },
    { label: 'prefix collision', batchInputRoot: 'R:/待入库2/甲别名', liveWaitingRoot: 'R:/待入库' }
  ])('P1-1b: rejects editScope on direct draft link when waiting root differs ($label) and stays on draft review', async ({ batchInputRoot, liveWaitingRoot }) => {
    const draftWithOrigin: AdmissionCollection = {
      ...collection('draft'),
      totals: { creators: 1, total: 1, selected: 0, completed: 0, skipped: 0, deferred: 1, failedCreators: 0 },
      batches: [{ ...batch('a', 17), inputRoot: batchInputRoot }]
    };
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue(draftWithOrigin);
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({ items: [item('a-first')], total: 1, page: 1, pageSize: 100 });
    vi.mocked(api.fetchAdmissionCollectionScope).mockResolvedValue({
      scopes: [{ creatorId: 17, parent: '甲别名', directories: ['第一套'], acceptExistingVersion: true, targetVolumeId: 1 }]
    });
    vi.mocked(api.fetchAdmissionWorkspace).mockResolvedValue({
      ...workspace,
      activeVolumeId: 1,
      waitingRoot: liveWaitingRoot
    });

    const { wrapper } = await render('?collection=collection-one', false);
    expect(wrapper.find('[data-test=collection-confirm]').exists()).toBe(true);

    await wrapper.get('[data-test=admission-step-select]').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('等待区或目标卷已变化');
    expect(wrapper.text()).toContain('停留在原草稿核对页');
    expect(api.fetchAdmissionDirectories).not.toHaveBeenCalled();
    expect(wrapper.text()).not.toContain('调整本批导入范围');
    expect(wrapper.find('[data-test=collection-confirm]').exists()).toBe(true);
  });

  it('P2-1: forgets batch undo snapshots for items edited via AdmissionAdsPicker so undo preserves manual ad cancellations', async () => {
    const structWithAd: AdmissionItem = {
      ...item('struct-with-ad', 'D'),
      structureWarnings: ['包含需要确认的子目录边界'],
      needsBoundaryReview: true,
      reviewIssues: ['structure'],
      ads: [{ relativePath: '附件/推广.txt', size: 20 }]
    };
    const structNoAd: AdmissionItem = {
      ...item('struct-no-ad', 'D'),
      structureWarnings: ['包含需要确认的子目录边界'],
      needsBoundaryReview: true,
      reviewIssues: ['structure'],
      ads: []
    };
    const singleCreatorDraft: AdmissionCollection = {
      ...collection('draft'),
      totals: { creators: 1, total: 2, selected: 0, completed: 0, skipped: 0, deferred: 2, failedCreators: 0 },
      batches: [batch('a', 17)]
    };
    vi.mocked(api.fetchAdmissionCollection).mockResolvedValue(singleCreatorDraft);
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({ items: [structWithAd, structNoAd], total: 2, page: 1, pageSize: 100 });

    const { wrapper } = await render('?collection=collection-one', true);
    await wrapper.get('[data-test=batch-accept-structure]').trigger('click');
    expect(wrapper.find('[data-test=undo-batch-op]').exists()).toBe(true);
    expect((wrapper.get('[data-test=admission-item-struct-with-ad] select').element as HTMLSelectElement).value).toBe('new');
    expect((wrapper.get('[data-test=admission-item-struct-no-ad] select').element as HTMLSelectElement).value).toBe('new');

    // Manually uncheck 推广.txt via AdmissionAdsPicker dialog
    const adsDialog = await openAds(wrapper);
    await adsDialog.get('[data-ad-filename="推广.txt"] input').setValue(false);
    await closeReviewDialog(wrapper);

    // Undo the batch structure acceptance: struct-no-ad reverts to defer, struct-with-ad keeps 'new' & cancelled ad!
    await wrapper.get('[data-test=undo-batch-op]').trigger('click');
    expect((wrapper.get('[data-test=admission-item-struct-no-ad] select').element as HTMLSelectElement).value).toBe('defer');
    expect((wrapper.get('[data-test=admission-item-struct-with-ad] select').element as HTMLSelectElement).value).toBe('new');
    expect((wrapper.get('[data-test=admission-item-struct-with-ad] .item-ads input[value="附件/推广.txt"]').element as HTMLInputElement).checked).toBe(false);
  });
});
