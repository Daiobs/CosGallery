import { flushPromises, mount, enableAutoUnmount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRouter, createMemoryHistory, RouterView } from 'vue-router';
import LocalAdmissionView from './LocalAdmissionView.vue';
import * as api from '../api/local-admission';
import * as storageVolumesApi from '../api/storage-volumes';
import { RequestError } from '../api/http';
import * as evidence from '../api/source-evidence';
import { notifyAdvertisementRulesMutated } from '../utils/advertisement-rules-sync';
import { ADMISSION_PIPELINE_UPDATED_EVENT, UPSTREAM_RADAR_UPDATED_EVENT } from '../utils/admission-pipeline-events';
import type { AdmissionBatch, AdmissionCurrentDisposition, AdmissionDirectories, AdmissionItem, AdmissionVolumeOption, AdmissionWork } from '../types/local-admission';
vi.mock('../api/local-admission');
vi.mock('../api/storage-volumes',()=>({updateStorageVolume:vi.fn()}));
vi.mock('../api/source-evidence',()=>({fetchSourceEvidence:vi.fn()}));
const dir=(parent:string|null=null):AdmissionDirectories=>({root:'R:/等待区',parent,creator:{id:17,name:'测试博主'},items:parent?[{name:'001 中文 & 空格',selectable:true,matchedCreatorIds:[],matchesSelectedCreator:false},{name:'002 第二套',selectable:true,matchedCreatorIds:[],matchesSelectedCreator:false},{name:'bad-link',selectable:false,reason:'目录链接不可用',matchedCreatorIds:[],matchesSelectedCreator:false}]:[{name:'别名目录',selectable:true,matchedCreatorIds:[17],matchesSelectedCreator:true}]});
const item=(key='first',group:AdmissionItem['group']='A'):AdmissionItem=>({key,sourceRelativePath:key==='first'?'001 中文 & 空格':key,targetPath:`R:/正式/测试博主/${key}`,displayTitle:key,group,summary:{images:12,videos:1,other:1,bytes:12345},candidates:[],conflicts:[],ads:[],state:'planned'});
const batch=(state:AdmissionBatch['state']='draft'):AdmissionBatch=>({id:'batch-synthetic',planId:state==='draft'?null:'original-plan',creatorId:17,creatorName:'测试博主',state,createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z',inputRoot:'R:/等待区/别名目录',totals:{total:3,selected:0,completed:0,skipped:0,deferred:3}});
const work:AdmissionWork={workId:91,title:'已有具体作品',catalogNo:23,images:24,videos:0,thumbnailUrl:null,primaryLocalWorkId:122,localState:'available',originalDirectories:['原始目录'],sources:[{sourceWorkId:71,title:'来源声明',sourceOrder:'030',mediaSummary:'23P',taskIds:[63]}]};
const completedLater:AdmissionCurrentDisposition={status:'completed_later',batchId:'later-batch',collectionId:null,planId:'later-batch',itemKey:'later-item',workId:201,localWorkId:301,postId:401,completedAt:null,completionTimeBasis:'unavailable',evidence:'exact_directory_scope'};
const button=(wrapper:Pick<ReturnType<typeof mount>,'findAll'>,text:string)=>wrapper.findAll('button').find(b=>b.text()===text)!;
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>resolve=done);return {promise,resolve};}
async function render(query=''){const router=createRouter({history:createMemoryHistory(),routes:[{path:'/library/:creatorId',name:'canonical-creator',component:{template:'<p>博主图库</p>'}},{path:'/local-admission/:creatorId',name:'local-admission',component:LocalAdmissionView},{path:'/local-admission',name:'local-admission-workspace',component:{template:'<p>全部博主入库</p>'}},{path:'/archive-catalog',component:{template:'<p>库</p>'}},{path:'/local-review',name:'local-review',component:{template:'<p>审核</p>'}},{path:'/library/:creatorId/works/:postId',name:'canonical-work-gallery',component:{template:'<p>图集</p>'}}]});await router.push(`/local-admission/17${query}`);const wrapper=mount({components:{RouterView},template:'<RouterView v-slot="{Component,route}"><KeepAlive><component :is="Component" :key="`${route.name}:${route.params.creatorId}`" /></KeepAlive></RouterView>'},{global:{plugins:[router]}});await flushPromises();return {wrapper,router};}
describe('web local admission without CLI or raw identity inputs',()=>{
  enableAutoUnmount(afterEach);
  beforeEach(()=>{vi.resetAllMocks();localStorage.clear();vi.useRealTimers();vi.mocked(api.fetchAdmissionSettings).mockResolvedValue({waitingRoot:'R:/等待区',galleryRoot:'R:/正式',archiveInboxRoot:'R:/压缩包'});vi.mocked(api.fetchAdmissionDirectories).mockImplementation(async(_id,parent)=>dir(parent??null));vi.mocked(api.fetchAdmissionBatches).mockResolvedValue({items:[],total:0,page:1,pageSize:20});vi.mocked(api.fetchAdmissionBatch).mockResolvedValue(batch());vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[item(),item('skip'),item('defer')],total:3,page:1,pageSize:100});vi.mocked(api.createAdmissionPreview).mockResolvedValue(batch());vi.mocked(api.executeAdmission).mockResolvedValue(batch('queued'));vi.mocked(api.fetchAdmissionWorks).mockResolvedValue({items:[work],total:1,page:1,pageSize:20});vi.mocked(evidence.fetchSourceEvidence).mockResolvedValue({items:[],total:0,page:1,limit:20});});
  afterEach(()=>{vi.useRealTimers();});
  it('shows retained review and dependency items while the same creator continues, with Chinese notices and raw details',async()=>{
    const running={...batch('running'),totals:{total:5,selected:4,completed:1,skipped:0,deferred:1,review:1,dependency:1,unstarted:1}};
    const records:AdmissionItem[]=[
      {...item('done'),state:'completed'},
      {...item('review'),state:'files_verified',lastError:'Scoped media indexing did not complete',executionIssue:{kind:'review',code:'MEDIA_INDEX_INCOMPLETE',message:'图集索引未完成，请核对异常文件'}},
      {...item('copy'),state:'not_started',executionIssue:{kind:'dependency',code:'DEPENDENCY_NOT_READY',message:'同套目标尚未完成，等待其审核结果',blockedByItemKey:'review'}},
      {...item('unstarted'),state:'not_started'},
      {...item('manual'),state:'defer'}
    ];
    vi.mocked(api.fetchAdmissionBatch).mockResolvedValue(running);vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:records,total:5,page:1,pageSize:100});
    const {wrapper}=await render('?batch=batch-synthetic');
    expect(wrapper.get('[data-test=admission-execution-totals]').text()).toBe('1 已完成 · 1 待审核 · 1 等待依赖 · 1 尚未执行 · 1 人工暂缓 · 0 跳过');
    expect(wrapper.get('[data-test=admission-queue-notice]').text()).toBe('异常项已保留，其余可执行图集继续处理');
    expect(wrapper.findAll('[data-test=admission-error-message]').map(notice=>notice.text())).toEqual(['图集索引未完成，请核对异常文件','同套目标尚未完成，等待其审核结果']);
    expect(wrapper.get('[data-test=admission-error-detail]').text()).toContain('Scoped media indexing did not complete');
    expect(wrapper.findAll('[aria-label=执行结果] tbody tr').map(row=>row.findAll('td')[1]!.text())).toEqual(['待审核','等待依赖','尚未执行','人工暂缓，等待区保留']);
    expect(api.resumeAdmission).not.toHaveBeenCalled();expect(api.executeAdmission).not.toHaveBeenCalled();
  });
  it('shows a Chinese system pause reason and preserves unknown technical errors',async()=>{
    vi.mocked(api.fetchAdmissionBatch).mockResolvedValue({...batch('needs_review'),error:'SQLITE_BUSY: database is locked'});
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...item('system'),lastError:'SQLITE_BUSY: database is locked',executionIssue:{kind:'system',code:'SQLITE_BUSY',message:'数据库暂时不可用，请核对后重试'}}],total:1,page:1,pageSize:100});
    const {wrapper}=await render('?batch=batch-synthetic');
    expect(wrapper.get('[data-test=admission-queue-notice]').text()).toBe('队列因异常暂停：数据库暂时不可用，请核对后重试');
    expect(wrapper.findAll('.error').every(error=>!error.text().includes('SQLITE_BUSY'))).toBe(true);
    expect(wrapper.findAll('[data-test=admission-error-detail]').some(detail=>detail.text().includes('SQLITE_BUSY: database is locked'))).toBe(true);
    await button(wrapper,'核对后重试原计划').trigger('click');
    expect(wrapper.get('[role=dialog]').text()).toContain('人工暂缓保持');expect(wrapper.get('[role=dialog]').text()).toContain('待审核、等待依赖及尚未完成');
    expect(api.resumeAdmission).not.toHaveBeenCalled();
  });
  it.each([null,'owner-collection'])('opens the owning %s batch from an error without resuming it',async(collectionId)=>{
    vi.mocked(api.fetchAdmissionBatch).mockImplementation(async id=>id==='owner-batch'?{...batch('needs_review'),id}:{...batch('needs_review'),error:'请先继续原批次',blockingBatch:{batchId:'owner-batch',collectionId}});
    const {wrapper,router}=await render('?batch=batch-synthetic');
    const link=wrapper.get('[data-test=admission-blocking-batch]');
    expect(link.text()).toBe('查看所属批次');
    expect(link.attributes('href')).toBe(collectionId?'/local-admission?collection=owner-collection':'/local-admission/17?batch=owner-batch');
    await link.trigger('click');await flushPromises();
    expect(router.currentRoute.value.query).toEqual(collectionId?{collection:collectionId}:{batch:'owner-batch'});
    if(!collectionId)expect(api.fetchAdmissionBatch).toHaveBeenCalledWith('owner-batch');
    expect(api.resumeAdmission).not.toHaveBeenCalled();expect(api.resumeAdmissionCollection).not.toHaveBeenCalled();
    expect(api.executeAdmission).not.toHaveBeenCalled();expect(api.executeAdmissionCollection).not.toHaveBeenCalled();
  });
  it('keeps source and return context plus hash on saved-batch loading and removes the prior scope on explicit new selection',async()=>{
    const {wrapper,router}=await render('?batch=batch-synthetic&sourceEvidenceId=72&returnTo=%2Flibrary&session=old-session&planId=old-plan#review');
    expect(router.currentRoute.value.query).toEqual({batch:'batch-synthetic',sourceEvidenceId:'72',returnTo:'/library'});expect(router.currentRoute.value.hash).toBe('#review');
    await button(wrapper,'选择新一批目录').trigger('click');await flushPromises();
    expect(router.currentRoute.value.query).toEqual({sourceEvidenceId:'72',returnTo:'/library'});expect(router.currentRoute.value.hash).toBe('');
    expect(api.createAdmissionPreview).not.toHaveBeenCalled();expect(api.executeAdmission).not.toHaveBeenCalled();
  });
  it('carries supported query and hash from a single-creator batch link to its multi-creator collection',async()=>{
    vi.mocked(api.fetchAdmissionBatch).mockResolvedValue({...batch(),collectionId:'collection-parent'});
    const {router}=await render('?batch=batch-synthetic&sourceEvidenceId=72&returnTo=%2Flibrary&session=old-session#results');
    expect(router.currentRoute.value.name).toBe('local-admission-workspace');
    expect(router.currentRoute.value.query).toEqual({collection:'collection-parent',sourceEvidenceId:'72',returnTo:'/library'});expect(router.currentRoute.value.hash).toBe('#results');
  });
  it('does not bulk-select an unresolved historical A item while retaining its explicit manual choice',async()=>{
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...item('unknown'),currentDisposition:{status:'unresolved'}},item('ordinary')],total:2,page:1,pageSize:100});
    const {wrapper}=await render('?batch=batch-synthetic');await button(wrapper,'选择未发现候选的作品').trigger('click');expect(wrapper.get('[data-test=admission-item-unknown] select').element.value).toBe('defer');expect(wrapper.get('[data-test=admission-item-ordinary] select').element.value).toBe('new');
    await wrapper.get('[data-test=admission-item-unknown] select').setValue('new');await wrapper.get('[data-test=admission-item-unknown] input[maxlength="500"]').setValue('用户确认保留整套');await button(wrapper,'选择未发现候选的作品').trigger('click');expect(wrapper.get('[data-test=admission-item-unknown] input[maxlength="500"]').element.value).toBe('用户确认保留整套');expect(api.executeAdmission).not.toHaveBeenCalled();
  });
  it('keeps original failure history but prevents completed-later items from resume or repreview',async()=>{
    vi.mocked(api.fetchAdmissionBatch).mockResolvedValue({...batch('needs_review'),error:'原锁错误',currentTotals:{completedLater:1,pending:1,unresolved:1}});
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...item(),currentDisposition:completedLater,nextAction:'prepare_preview',lastError:'原文件阶段错误'},{...item('unknown','D'),currentDisposition:{status:'unresolved'},nextAction:'prepare_preview'}],total:2,page:1,pageSize:100});
    const {wrapper}=await render('?batch=batch-synthetic');expect(wrapper.get('[aria-label=批次状态]').text()).toContain('待审核');expect(wrapper.text()).toContain('原锁错误');expect(wrapper.text()).toContain('原文件阶段错误');expect(wrapper.text()).toContain('后续部分覆盖');
    expect(wrapper.get('[data-test=completed-later]').findAll('a').map(link=>link.attributes('href'))).toEqual(['/local-admission/17?batch=later-batch','/library/17/works/401']);expect(wrapper.text()).toContain('完成时间未单独记录');
    const rows=wrapper.findAll('[aria-label=执行结果] tbody tr');expect(rows[0]!.find('input').exists()).toBe(false);expect(rows[1]!.get('input').attributes('value')).toBe('unknown');expect(wrapper.findAll('button').some(button=>button.text()==='核对后重试原计划')).toBe(false);
    expect(api.resumeAdmission).not.toHaveBeenCalled();expect(api.repreviewAdmission).not.toHaveBeenCalled();
  });
  it('locks completed-later single-creator draft choices and excludes their previous ad selections',async()=>{
    vi.mocked(api.fetchAdmissionBatch).mockResolvedValue({...batch(),currentTotals:{completedLater:1,pending:0,unresolved:0}});
    const record={...item(),currentDisposition:completedLater,ads:[{relativePath:'广告.txt',size:8}],suggestedAction:{key:'first',action:'new' as const,approvedAds:['广告.txt']}};
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[record],total:1,page:1,pageSize:100});const {wrapper}=await render('?batch=batch-synthetic');
    expect(wrapper.text()).toContain('预览草稿 · 未执行');expect(wrapper.text()).toContain('0 接纳 · 0 跳过 · 0 暂缓');expect(wrapper.get('[data-test=admission-item-first]').find('fieldset').exists()).toBe(false);
    await button(wrapper,'选择未发现候选的作品').trigger('click');expect(wrapper.find('[data-ad-filename]').exists()).toBe(false);expect(button(wrapper,'查看入库确认').attributes('disabled')).toBeDefined();expect(api.executeAdmission).not.toHaveBeenCalled();expect(record.suggestedAction.approvedAds).toEqual(['广告.txt']);
  });
  it('keeps manual deferrals when a bulk choice spans a filtered single-creator draft and allows undo',async()=>{
    const records=[item('hold'), item('auto'), item('candidate','B')];
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:records,total:3,page:1,pageSize:100});
    const {wrapper}=await render('?batch=batch-synthetic');
    const choice=(key:string)=>wrapper.get<HTMLSelectElement>(`[data-test="admission-item-${key}"] select`);
    await choice('hold').setValue('new');
    await choice('hold').setValue('defer');
    const filter=wrapper.get('[data-test=single-issue-filter]');
    await filter.setValue('read_error');
    expect(wrapper.findAll('.review-row')).toHaveLength(0);
    const before=wrapper.text();
    await button(wrapper,'选择未发现候选的作品').trigger('click');
    await filter.setValue('all');
    expect(choice('hold').element.value).toBe('defer');
    expect(before).toContain('筛选外 1');
    expect(choice('auto').element.value).toBe('new');
    expect(choice('candidate').element.value).toBe('defer');
    await wrapper.get('[data-test=single-undo-batch-op]').trigger('click');
    expect(choice('auto').element.value).toBe('defer');
    expect(api.executeAdmission).not.toHaveBeenCalled();
  });
  it('undo preserves a subsequent explicit deferral, including on a second bulk selection',async()=>{
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[item('hold'),item('automatic')],total:2,page:1,pageSize:100});
    const {wrapper}=await render('?batch=batch-synthetic');
    const choice=(key:string)=>wrapper.get<HTMLSelectElement>(`[data-test="admission-item-${key}"] select`);
    await button(wrapper,'选择未发现候选的作品').trigger('click');
    await choice('hold').setValue('defer');
    await wrapper.get('[data-test=single-undo-batch-op]').trigger('click');
    expect(choice('automatic').element.value).toBe('defer');
    await button(wrapper,'选择未发现候选的作品').trigger('click');
    expect(choice('hold').element.value).toBe('defer');
    expect(choice('automatic').element.value).toBe('new');
    await choice('automatic').setValue('skip');
    expect(wrapper.find('[data-test=single-undo-batch-op]').exists()).toBe(false);
    expect(api.executeAdmission).not.toHaveBeenCalled();
  });

  it('does not skip another explicitly deferred item when keeping a peer',async()=>{
    const records=[
      {...item('keeper','C'),peerCandidates:[{sourceRelativePath:'peer',reasons:['待核对']}]},
      {...item('peer','C'),peerCandidates:[{sourceRelativePath:'keeper',reasons:['待核对']}]}
    ];
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:records,total:2,page:1,pageSize:100});
    const {wrapper}=await render('?batch=batch-synthetic');
    const peer=wrapper.get<HTMLSelectElement>('[data-test=admission-item-peer] select');
    await peer.setValue('new');
    await peer.setValue('defer');
    await wrapper.get('[data-test=admission-item-keeper] [data-test=keep-this-skip-peers]').trigger('click');
    expect(peer.element.value).toBe('defer');
    expect(wrapper.get<HTMLSelectElement>('[data-test=admission-item-keeper] select').element.value).toBe('defer');
    expect(wrapper.text()).toContain('本次未改动草稿');
    expect(api.executeAdmission).not.toHaveBeenCalled();
  });
  it('bulk-selects only undecided A items and preserves manual choices and edited new-work fields',async()=>{
    const records=[{...item('existing'),candidates:[work]},item('skip'),{...item('edited'),ads:[{relativePath:'492.jpg',size:12,automatic:true},{relativePath:'指定广告.txt',size:8}],suggestedAction:{key:'edited',action:'new' as const,displayTitle:'上次名称',primary:true,approvedAds:['492.jpg']}},item('copy'),item('undecided'),item('candidate','B'),item('complex','D')];
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:records,total:records.length,page:1,pageSize:100});const {wrapper}=await render('?batch=batch-synthetic');
    await wrapper.get('[data-test=admission-item-existing] select').setValue('existing');await button(wrapper,'选择此已有作品').trigger('click');await wrapper.get('[data-test=admission-item-skip] select').setValue('skip');
    const edited=wrapper.get('[data-test=admission-item-edited]');await edited.get('input:not([type=checkbox])').setValue('用户修改的标题');await edited.get('.item-ads input[value="492.jpg"]').setValue(false);await edited.get('.item-ads input[value="指定广告.txt"]').setValue(true);
    await wrapper.get('[data-test=admission-item-copy] select').setValue('same-as');await wrapper.get('[data-test=admission-item-copy]').findAll('select')[1]!.setValue('edited');
    await button(wrapper,'选择未发现候选的作品').trigger('click');await button(wrapper,'选择未发现候选的作品').trigger('click');
    expect(wrapper.get('[data-test=admission-item-candidate] select').element.value).toBe('defer');expect(wrapper.get('[data-test=admission-item-complex] select').element.value).toBe('defer');
    await button(wrapper,'查看入库确认').trigger('click');for(const input of wrapper.get('[role=dialog]').findAll('input'))await input.setValue(true);await wrapper.get('[data-test=admission-execute]').trigger('click');await flushPromises();
    const actions=vi.mocked(api.executeAdmission).mock.calls[0]![1].actions;expect(actions[0]).toMatchObject({action:'existing',workId:91});expect(actions[1]).toMatchObject({action:'skip',approvedAds:[]});expect(actions[2]).toMatchObject({action:'new',displayTitle:'用户修改的标题',primary:true,approvedAds:['指定广告.txt']});expect(actions[3]).toMatchObject({action:'same-as',sameAsKey:'edited'});expect(actions[4]).toMatchObject({action:'new'});expect(actions.slice(5).map(action=>action.action)).toEqual(['defer','defer']);
  });
  it('clears an oversized single-creator request after HTTP 413 so a smaller scope can be prepared',async()=>{
    vi.mocked(api.executeAdmission).mockRejectedValueOnce(new RequestError('body too large',413));const {wrapper}=await render('?batch=batch-synthetic');await wrapper.get('[data-test=admission-item-first] select').setValue('new');await button(wrapper,'查看入库确认').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=admission-execute]').trigger('click');await flushPromises();expect(wrapper.text()).toContain('本批确认内容超过上限，请分小批');expect(wrapper.text()).not.toContain('上次执行回执尚未确认');expect(localStorage.getItem('cosgallery:admission:pending:batch-synthetic')).toBeNull();expect(wrapper.get('[data-test=admission-item-first] fieldset').attributes('disabled')).toBeUndefined();
  });
  it('redirects a collection child deep link to the central collection without allowing a separate execution',async()=>{
    vi.mocked(api.fetchAdmissionBatch).mockResolvedValue({...batch(),collectionId:'collection-one'});const {router}=await render('?batch=batch-synthetic');expect(router.currentRoute.value.name).toBe('local-admission-workspace');expect(router.currentRoute.value.query.collection).toBe('collection-one');expect(api.executeAdmission).not.toHaveBeenCalled();expect(api.fetchAdmissionItems).not.toHaveBeenCalled();
  });
  it('lists one level, uses directory choices and creates only a preview without a redundant preliminary checkbox',async()=>{const {wrapper}=await render();expect(api.fetchAdmissionDirectories).toHaveBeenCalledExactlyOnceWith(17,undefined);expect(api.createAdmissionPreview).not.toHaveBeenCalled();await wrapper.get('.directory-list button').trigger('click');await flushPromises();expect(api.fetchAdmissionDirectories).toHaveBeenLastCalledWith(17,'别名目录');await button(wrapper,'全选当前可接纳目录').trigger('click');expect(wrapper.text()).toContain('已选 2 / 3');expect(wrapper.get('[data-test=admission-preview]').attributes('disabled')).toBeUndefined();await wrapper.get('[data-test=admission-preview]').trigger('click');await flushPromises();expect(api.createAdmissionPreview).toHaveBeenCalledWith({creatorId:17,parent:'别名目录',directories:['001 中文 & 空格','002 第二套'],acceptExistingVersion:true});expect(api.executeAdmission).not.toHaveBeenCalled();expect(wrapper.text()).toContain('预览草稿 · 未执行');});
  it('keeps candidate relations unconfirmed, submits new/skip/defer and requires a distinct advertisement confirmation',async()=>{const first={...item(),ads:[{relativePath:'明确广告.txt',size:8}]};vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[first,item('skip'),item('defer')],total:3,page:1,pageSize:100});const {wrapper}=await render('?batch=batch-synthetic');expect(wrapper.get('[data-test=admission-item-first] select').element.value).toBe('defer');await wrapper.get('[data-test=admission-item-first] select').setValue('new');await wrapper.get('[data-test=admission-item-skip] select').setValue('skip');await wrapper.get('[data-test=admission-item-first] .item-ads input').setValue(true);await button(wrapper,'查看入库确认').trigger('click');const dialog=wrapper.get('[role=dialog]');await dialog.findAll('input')[0]!.setValue(true);expect(dialog.get('[data-test=admission-execute]').attributes('disabled')).toBeDefined();await dialog.findAll('input')[1]!.setValue(true);await dialog.get('[data-test=admission-execute]').trigger('click');await flushPromises();expect(api.executeAdmission).toHaveBeenCalledTimes(1);const payload=vi.mocked(api.executeAdmission).mock.calls[0]![1];expect(payload.confirmed).toBe(true);expect(payload.adsConfirmed).toBe(true);expect(payload.actions.map(action=>action.action)).toEqual(['new','skip','defer']);expect(payload.actions[0]?.approvedAds).toEqual(['明确广告.txt']);expect(payload.actions[1]?.approvedAds).toEqual([]);expect(payload.actions[0]?.reason).toContain('网页确认页');expect(payload.actions[0]?.reason).not.toContain('逐字节');});
  it('selects an existing work by name and accepts only explicitly selected mapped sources',async()=>{const {wrapper}=await render('?batch=batch-synthetic');await wrapper.get('[data-test=admission-item-first] select').setValue('existing');await button(wrapper,'查找已有作品').trigger('click');await flushPromises();await wrapper.get('.work-option').trigger('click');expect(wrapper.find('[data-test=admission-accept-version]').exists()).toBe(false);await wrapper.get('[data-test=admission-item-first]').findAll('label.check').find(label=>label.text().includes('来源声明'))!.get('input').setValue(true);await button(wrapper,'查看入库确认').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=admission-execute]').trigger('click');await flushPromises();const payload=vi.mocked(api.executeAdmission).mock.calls[0]![1];expect(payload.actions[0]).toMatchObject({action:'existing',workId:91,primary:false,acceptSourceIds:[71]});expect(payload.acceptExistingVersion).toBe(true);expect(wrapper.find('input[type=number]').exists()).toBe(false);});
  it('opens a manually collapsed peer and moves the keyboard and viewport to its summary', async () => {
    const source = { ...item('origin', 'C'), peerCandidates: [{ sourceRelativePath: 'other', reasons: ['本批相似目录'] }] };
    const target = item('other', 'C');
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({ items: [source, target], page: 1, pageSize: 100, total: 2 });
    const { wrapper } = await render('?batch=batch-synthetic');
    const host = wrapper.element;
    document.body.appendChild(host);
    try {
      const other = wrapper.get('[data-test=admission-item-other]').element.closest('details')!;
      const scroll = vi.fn();
      other.scrollIntoView = scroll;
      other.open = false;
      await wrapper.get('[data-test=admission-item-origin] [data-test=jump-peer]').trigger('click');
      await flushPromises();
      expect.soft(other.open).toBe(true);
      expect.soft(document.activeElement).toBe(other.querySelector('summary'));
      expect.soft(scroll).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.executeAdmission)).not.toHaveBeenCalled();
    } finally {
      host.remove();
      wrapper.unmount();
    }
  });

  it.each(['new','skip'])('clears the displayed work target on %s without reselecting it on return',async kind=>{
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[
      {...item('first','B'),candidates:[work]},
      {...item('conflict','D'),conflicts:['target exists'],reviewIssues:['target_conflict']}
    ],total:2,page:1,pageSize:100});
    const {wrapper}=await render('?batch=batch-synthetic');
    const row=wrapper.get('[data-test=admission-item-first]');
    await row.get('[data-work-candidate="91"] button').trigger('click');
    const source=()=>row.findAll('label.check').find(label=>label.text().includes('来源声明'))!.get<HTMLInputElement>('input');
    await source().setValue(true);
    await wrapper.get('[data-test=single-batch-skip-conflicts]').trigger('click');
    await wrapper.get('[data-test=single-undo-batch-op]').trigger('click');
    expect(row.get('.work-selection').text()).toContain(work.title);
    expect(source().element.checked).toBe(true);
    await row.get('select').setValue(kind);
    await button(wrapper,'查看入库确认').trigger('click');
    expect.soft(wrapper.get('.confirmation-list').text()).not.toContain(work.title);
    await button(wrapper,'返回修改').trigger('click');
    await row.get('select').setValue('existing');
    expect.soft(row.find('.work-selection').exists()).toBe(false);
    expect.soft(row.text()).not.toContain('来源声明');
    await button(wrapper,'查看入库确认').trigger('click');
    expect.soft(wrapper.get('.confirmation-list').text()).not.toContain(work.title);
    await wrapper.get('[role=dialog] input').setValue(true);
    expect(wrapper.get<HTMLButtonElement>('[data-test=admission-execute]').element.disabled).toBe(true);
    await button(wrapper,'返回修改').trigger('click');
    await row.get('[data-work-candidate="91"] button').trigger('click');
    expect(source().element.checked).toBe(false);
    expect(api.executeAdmission).not.toHaveBeenCalled();
  });

  it.each([[true,72],[false,72],[false,73]] as const)('restores the pending work and source choices (target in preview: %s, source: %s)',async (inPreview,sourceId)=>{
    const suggested={...work,thumbnailUrl:'/test-first.webp'};
    const chosen={...work,workId:92,title:'改选作品',thumbnailUrl:'/test-second.webp',
      sources:[{...work.sources[0]!,sourceWorkId:sourceId,title:'改选来源'}]};
    const entry:AdmissionItem={...item('first','B'),candidates:inPreview?[suggested,chosen]:[suggested],
      suggestedAction:{key:'first',action:'existing',workId:91,acceptSourceIds:[71]}};
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[entry],total:1,page:1,pageSize:100});
    vi.mocked(api.fetchAdmissionWorks).mockResolvedValue({items:[chosen],total:1,page:1,pageSize:20});
    vi.mocked(api.executeAdmission).mockRejectedValueOnce(new Error('回执未确认'));
    const {wrapper}=await render('?batch=batch-synthetic');
    expect(wrapper.get('.work-selection').text()).toContain(suggested.title);
    await button(wrapper,'改选已有作品').trigger('click');await flushPromises();
    await wrapper.get('.work-option').trigger('click');
    expect(wrapper.get('.work-selection img').attributes('src')).toBe(chosen.thumbnailUrl);
    await wrapper.findAll('label.check').find(label=>label.text().includes('改选来源'))!.get('input').setValue(true);
    await button(wrapper,'查看入库确认').trigger('click');
    await wrapper.get('[role=dialog] input').setValue(true);
    await wrapper.get('[data-test=admission-execute]').trigger('click');await flushPromises();
    const original=vi.mocked(api.executeAdmission).mock.calls[0]![1];
    expect(original.actions[0]).toMatchObject({action:'existing',workId:92,acceptSourceIds:[sourceId]});
    wrapper.unmount();
    const {wrapper:reopened}=await render('?batch=batch-synthetic');
    const row=reopened.get('[data-test=admission-item-first]');
    expect.soft(row.text()).not.toContain('对应：已有具体作品');
    expect.soft(row.text()).not.toContain('来源声明');
    if(inPreview){
      expect.soft(row.find('.work-selection img').attributes('src')).toBe(chosen.thumbnailUrl);
      expect.soft(row.findAll('label.check').filter(label=>label.text().includes('改选来源')).map(label=>label.get<HTMLInputElement>('input').element.checked)).toEqual([true]);
    }else{
      expect.soft(row.find('.work-selection').exists()).toBe(false);
      expect.soft(row.text()).toContain('对应作品 #92');
      expect.soft(row.text()).toContain('#'+sourceId);
    }
    await button(reopened,'查看并重试原提交').trigger('click');
    const confirmation=reopened.get('.confirmation-list').text();
    expect.soft(confirmation).not.toContain(suggested.title);
    expect.soft(confirmation).toContain(inPreview?chosen.title:'作品 #92');
    expect.soft(confirmation).toContain('#'+sourceId);
    expect.soft(confirmation).not.toContain('#71');
    if(inPreview)expect.soft(confirmation).toContain('改选来源');
    if(!inPreview)expect.soft(confirmation).toContain('已选来源 1 项');
    await reopened.get('[role=dialog] input').setValue(true);
    await reopened.get('[data-test=admission-execute]').trigger('click');await flushPromises();
    expect(vi.mocked(api.executeAdmission).mock.calls.map(call=>call[1])).toEqual([original,original]);
  });

  it('defaults a new confirmation to future reuse without automatically selecting any existing source',async()=>{
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...item(),candidates:[work]}],total:1,page:1,pageSize:100});
    const {wrapper}=await render('?batch=batch-synthetic');await wrapper.get('[data-test=admission-item-first] select').setValue('existing');await button(wrapper,'选择此已有作品').trigger('click');
    expect(wrapper.find('[data-test=admission-accept-version]').exists()).toBe(false);
    const source=wrapper.get('[data-test=admission-item-first]').findAll('label.check').find(label=>label.text().includes('来源声明'))!;expect((source.get('input').element as HTMLInputElement).checked).toBe(false);
    await button(wrapper,'查看入库确认').trigger('click');expect(wrapper.get('[role=dialog]').text()).toContain('已入库的同一作品不重复获取');expect(wrapper.get('[role=dialog]').text()).toContain('不代表文件完整');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=admission-execute]').trigger('click');await flushPromises();
    const input=vi.mocked(api.executeAdmission).mock.calls[0]![1];expect(input.acceptExistingVersion).toBe(true);expect(input.actions[0]).toMatchObject({action:'existing',workId:91,acceptSourceIds:[]});
  });
  it('preserves an uncertain submitted payload across a new page and retries exactly the same request',async()=>{vi.mocked(api.executeAdmission).mockRejectedValueOnce(new Error('response lost'));const {wrapper}=await render('?batch=batch-synthetic');await wrapper.get('[data-test=admission-item-first] select').setValue('new');await button(wrapper,'查看入库确认').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=admission-execute]').trigger('click');await flushPromises();const original=JSON.parse(JSON.stringify(vi.mocked(api.executeAdmission).mock.calls[0]![1]));expect(wrapper.text()).toContain('回执尚未确认');wrapper.unmount();const returned=await render('?batch=batch-synthetic');await button(returned.wrapper,'查看并重试原提交').trigger('click');await returned.wrapper.get('[role=dialog] input').setValue(true);await returned.wrapper.get('[data-test=admission-execute]').trigger('click');await flushPromises();expect(vi.mocked(api.executeAdmission).mock.calls[1]![1]).toEqual(original);expect(localStorage.getItem('cosgallery:admission:pending:batch-synthetic')).toBeNull();});
  it('clears a stale draft progress alert when execution immediately returns a completed batch',async()=>{
    const {wrapper}=await render('?batch=batch-synthetic');
    vi.mocked(api.fetchAdmissionBatch).mockRejectedValueOnce(new Error('temporary draft error'));
    await button(wrapper,'读取最新状态').trigger('click');await flushPromises();
    expect(wrapper.get('[data-test=batch-sync-error]').text()).toContain('temporary draft error');
    vi.mocked(api.executeAdmission).mockResolvedValue(batch('completed'));
    await wrapper.get('[data-test=admission-item-first] select').setValue('new');
    await button(wrapper,'查看入库确认').trigger('click');
    await wrapper.get('[role=dialog] input').setValue(true);
    await wrapper.get('[data-test=admission-execute]').trigger('click');await flushPromises();
    expect(api.executeAdmission).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-test=batch-sync-error]').exists()).toBe(false);
  });
  it('does not send two execution requests when the user double clicks while the receipt is pending',async()=>{const receipt=deferred<AdmissionBatch>();vi.mocked(api.executeAdmission).mockReturnValue(receipt.promise);const {wrapper}=await render('?batch=batch-synthetic');await wrapper.get('[data-test=admission-item-first] select').setValue('new');await button(wrapper,'查看入库确认').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=admission-execute]').trigger('click');await wrapper.get('[data-test=admission-execute]').trigger('click');expect(api.executeAdmission).toHaveBeenCalledTimes(1);receipt.resolve(batch('queued'));await flushPromises();});
  it('retries missing terminal details three times at most and allows a read-only manual recovery',async()=>{
    vi.useFakeTimers();
    vi.mocked(api.fetchAdmissionBatch).mockResolvedValueOnce(batch('running')).mockResolvedValue(batch('needs_review'));
    vi.mocked(api.fetchAdmissionItems)
      .mockResolvedValueOnce({items:[{...item('stale'),nextAction:'review_files'}],total:1,page:1,pageSize:100})
      .mockRejectedValue(new Error('page unavailable'));
    const {wrapper}=await render('?batch=batch-synthetic');
    await vi.advanceTimersByTimeAsync(12000);await flushPromises();
    expect(api.fetchAdmissionItems).toHaveBeenCalledTimes(4);
    expect(wrapper.get('[data-test=batch-sync-error]').text()).toContain('自动更新已暂停');
    expect(wrapper.text()).not.toContain('核对文件处置');
    expect(wrapper.text()).not.toContain('核对后重试原计划');
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...item('latest'),nextAction:'review_files'}],total:1,page:1,pageSize:100});
    await wrapper.get('[data-test=batch-sync-error] button').trigger('click');await flushPromises();
    expect(wrapper.find('[data-test=batch-sync-error]').exists()).toBe(false);
    expect(wrapper.findAll('a').find(link=>link.text()==='核对文件处置')?.attributes('href')).toContain('itemKey=latest');
    await vi.advanceTimersByTimeAsync(10000);
    expect(api.fetchAdmissionItems).toHaveBeenCalledTimes(5);
    expect(api.executeAdmission).not.toHaveBeenCalled();
    expect(api.resumeAdmission).not.toHaveBeenCalled();
  });
  it('keeps polling an admitted batch until its separate parent cleanup is recorded',async()=>{
    vi.useFakeTimers();
    vi.mocked(api.fetchAdmissionBatch)
      .mockResolvedValueOnce({...batch('completed'),finalizing:true})
      .mockResolvedValue({...batch('completed'),parentCleanup:{status:'failed',message:'空目录回收未完成'}});
    const {wrapper}=await render('?batch=batch-synthetic');
    expect(wrapper.get('[data-test=batch-finalizing]').text()).toContain('图集已入库');
    expect(button(wrapper,'选择新一批目录').attributes('disabled')).toBeDefined();
    await vi.advanceTimersByTimeAsync(2500);await flushPromises();
    expect(wrapper.find('[data-test=batch-finalizing]').exists()).toBe(false);
    expect(wrapper.get('[data-test=batch-parent-cleanup]').text()).toContain('空目录回收未完成');
    expect(button(wrapper,'选择新一批目录').attributes('disabled')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10000);
    expect(api.fetchAdmissionBatch).toHaveBeenCalledTimes(2);
    expect(api.fetchAdmissionItems).toHaveBeenCalledTimes(2);
    expect(api.executeAdmission).not.toHaveBeenCalled();
    expect(api.resumeAdmission).not.toHaveBeenCalled();
  });
  it('restores an active server batch, stops polling on completion, and never starts a historical batch on page load',async()=>{vi.useFakeTimers();vi.mocked(api.fetchAdmissionBatch).mockResolvedValueOnce(batch('running')).mockResolvedValue(batch('completed'));const {wrapper}=await render('?batch=batch-synthetic');expect(api.executeAdmission).not.toHaveBeenCalled();expect(api.resumeAdmission).not.toHaveBeenCalled();await vi.advanceTimersByTimeAsync(2500);await flushPromises();expect(wrapper.text()).toContain('已完成');const calls=vi.mocked(api.fetchAdmissionBatch).mock.calls.length;await vi.advanceTimersByTimeAsync(15000);expect(api.fetchAdmissionBatch).toHaveBeenCalledTimes(calls);});
  it('leaving the page stops active status requests',async()=>{vi.useFakeTimers();vi.mocked(api.fetchAdmissionBatch).mockResolvedValue(batch('running'));const {wrapper}=await render('?batch=batch-synthetic');wrapper.unmount();await vi.advanceTimersByTimeAsync(15000);expect(api.fetchAdmissionBatch).toHaveBeenCalledTimes(1);});
  it('can continue local-first selection if optional source evidence is unavailable',async()=>{vi.mocked(evidence.fetchSourceEvidence).mockRejectedValue(new Error('temporary failure'));const {wrapper}=await render();expect(wrapper.text()).toContain('可先本地接纳');expect(wrapper.text()).toContain('别名目录');expect(api.createAdmissionPreview).not.toHaveBeenCalled();});
  it.each(['completed','needs_review'] as const)('refreshes single-creator details when a lost resume receipt is replayed as %s',async state=>{
    vi.mocked(api.fetchAdmissionBatch).mockResolvedValue(batch('needs_review'));
    vi.mocked(api.fetchAdmissionItems)
      .mockResolvedValueOnce({items:[{...item('stale-item'),lastError:'旧审核错误',nextAction:'review_files'}],page:1,pageSize:100,total:1})
      .mockResolvedValue({items:[{...item('fresh-item'),state:state==='completed'?'completed':'files_verified',nextAction:state==='completed'?'none':'review_files'}],page:1,pageSize:100,total:1});
    vi.mocked(api.resumeAdmission).mockRejectedValueOnce(new Error('response lost')).mockResolvedValue(batch(state));
    const {wrapper}=await render('?batch=batch-synthetic');
    expect(wrapper.text()).toContain('stale-item');
    await button(wrapper,'核对后重试原计划').trigger('click');
    await button(wrapper,'确认重试原计划').trigger('click');await flushPromises();
    await button(wrapper,'确认重试原计划').trigger('click');await flushPromises();
    const calls=vi.mocked(api.resumeAdmission).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(api.fetchAdmissionItems).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).not.toContain('stale-item');
    expect(wrapper.text()).not.toContain('旧审核错误');
    if(state==='completed')await button(wrapper,'查看已完成与跳过项目').trigger('click');
    expect(wrapper.text()).toContain('fresh-item');
    const links=wrapper.findAll('a').filter(link=>link.text()==='核对文件处置');
    expect(links).toHaveLength(state==='completed'?0:1);
    if(state==='needs_review')expect(links[0]!.attributes('href')).toContain('itemKey=fresh-item');
    expect(localStorage.getItem('cosgallery:admission:pending:batch-synthetic:resume')).toBeNull();
    expect(api.executeAdmission).not.toHaveBeenCalled();
  });
  it('uses a new resume request only after a previous resume was acknowledged and failed again',async()=>{
    vi.mocked(api.fetchAdmissionBatch).mockResolvedValue(batch('needs_review'));
    vi.mocked(api.resumeAdmission).mockResolvedValue(batch('needs_review'));
    const {wrapper}=await render('?batch=batch-synthetic');
    await button(wrapper,'核对后重试原计划').trigger('click');await button(wrapper,'确认重试原计划').trigger('click');await flushPromises();
    const first=vi.mocked(api.resumeAdmission).mock.calls[0]![1].requestKey;
    await button(wrapper,'核对后重试原计划').trigger('click');await button(wrapper,'确认重试原计划').trigger('click');await flushPromises();
    expect(vi.mocked(api.resumeAdmission).mock.calls[1]![1].requestKey).not.toBe(first);
  });
  it('reuses the exact resume request after an uncertain response and a new browser view',async()=>{
    vi.mocked(api.fetchAdmissionBatch).mockResolvedValue(batch('needs_review'));
    vi.mocked(api.resumeAdmission).mockRejectedValueOnce(new Error('response lost')).mockResolvedValue(batch('running'));
    const {wrapper}=await render('?batch=batch-synthetic');await button(wrapper,'核对后重试原计划').trigger('click');await button(wrapper,'确认重试原计划').trigger('click');await flushPromises();
    const first=vi.mocked(api.resumeAdmission).mock.calls[0]![1];wrapper.unmount();
    const returned=await render('?batch=batch-synthetic');await button(returned.wrapper,'核对后重试原计划').trigger('click');await button(returned.wrapper,'确认重试原计划').trigger('click');await flushPromises();
    expect(vi.mocked(api.resumeAdmission).mock.calls[1]![1]).toEqual(first);
  });
  it('does not allow a late execution receipt to change the newly selected creator page',async()=>{
    const receipt=deferred<AdmissionBatch>();vi.mocked(api.executeAdmission).mockReturnValue(receipt.promise);
    const {wrapper,router}=await render('?batch=batch-synthetic');await wrapper.get('[data-test=admission-item-first] select').setValue('new');await button(wrapper,'查看入库确认').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=admission-execute]').trigger('click');
    vi.mocked(api.fetchAdmissionDirectories).mockResolvedValue({...dir(),creator:{id:88,name:'另一个博主'}});
    await router.push('/local-admission/88');await flushPromises();receipt.resolve(batch('queued'));await flushPromises();
    expect(wrapper.text()).toContain('另一个博主 · 本地导入');expect(wrapper.find('[aria-label="批次状态"]').exists()).toBe(false);expect(router.currentRoute.value.params.creatorId).toBe('88');
  });
  it('clears the previous creator directory selection immediately, before the next creator read returns',async()=>{
    const {wrapper,router}=await render();await wrapper.get('.directory-list button').trigger('click');await flushPromises();await button(wrapper,'全选当前可接纳目录').trigger('click');
    const next=deferred<AdmissionDirectories>();vi.mocked(api.fetchAdmissionDirectories).mockReturnValue(next.promise);
    await router.push('/local-admission/88');await flushPromises();
    expect(wrapper.text()).not.toContain('001 中文 & 空格');expect(wrapper.find('[data-test=admission-preview]').exists()).toBe(false);expect(wrapper.text()).toContain('正在读取');
    next.resolve({...dir(),creator:{id:88,name:'另一个博主'}});await flushPromises();expect(wrapper.text()).toContain('另一个博主');expect(api.createAdmissionPreview).not.toHaveBeenCalled();
  });
  it('restores only server-validated unchanged selections in a new unconfirmed preview',async()=>{
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[
      {...item(),suggestedAction:{key:'first',action:'new',displayTitle:'原确认名称',approvedAds:[]}},
      {...item('copy'),suggestedAction:{key:'copy',action:'same-as',sameAsKey:'first',primary:true}},
      {...item('existing','B'),candidates:[work],suggestedAction:{key:'existing',action:'existing',workId:91,acceptSourceIds:[71]}},
      item('changed')
    ],total:4,page:1,pageSize:100});
    const {wrapper}=await render('?batch=batch-synthetic');
    expect(wrapper.text()).toContain('已保留未变化项目的上次选择，仍需本次确认');
    expect(wrapper.get('[data-test=admission-item-first] select').element.value).toBe('new');
    expect(wrapper.get('[data-test=admission-item-copy] select').element.value).toBe('same-as');
    expect(wrapper.get('[data-test=admission-item-existing]').text()).toContain('对应：已有具体作品');
    expect(wrapper.get('[data-test=admission-item-changed] select').element.value).toBe('defer');
    expect(api.executeAdmission).not.toHaveBeenCalled();expect(wrapper.find('[role=dialog]').exists()).toBe(false);
  });
  it('selects same-name advertisements across directory pages and filters without touching skipped or deferred items',async()=>{
    const records=Array.from({length:23},(_,index)=>({...item(`set-${index}`),ads:[{relativePath:'附件/指定广告.txt',size:8},{relativePath:'链接.url',size:9}]}));
    vi.mocked(api.fetchAdmissionItems).mockImplementation(async(_id,page=1)=>({items:records.slice((page-1)*20,page*20),total:23,page,pageSize:20}));
    const {wrapper}=await render('?batch=batch-synthetic');
    expect(api.fetchAdmissionItems).toHaveBeenCalledTimes(2);
    await button(wrapper,'选择未发现候选的作品').trigger('click');
    await wrapper.get('[data-test=admission-item-set-0] select').setValue('skip');
    await wrapper.get('[data-test=admission-item-set-1] select').setValue('defer');
    const group=wrapper.findAll('label').find(label=>label.text().startsWith('分组'))!.get('select');
    await group.setValue('D');
    expect(wrapper.find('.item-card').exists()).toBe(false);
    const row=wrapper.get('[data-ad-filename="指定广告.txt"]');
    expect(row.text()).toContain('21 个接纳目录 / 21 个文件 · 已选 21');
    expect(wrapper.get('[data-ad-filename="链接.url"]').text()).toContain('已选 21');
    await wrapper.get('[data-test=ads-clear-all]').trigger('click');
    expect(row.text()).toContain('已选 0');
    await row.get('input[type=checkbox]').setValue(true);
    expect(row.text()).toContain('已选 21');
    expect(wrapper.get('[data-ad-filename="链接.url"]').text()).toContain('已选 0');
    await group.setValue('all');await button(wrapper,'下一页目录').trigger('click');
    expect(wrapper.get('[data-test=admission-item-set-22] details input').element).toMatchObject({checked:true});
    await button(wrapper,'查看入库确认').trigger('click');
    const dialog=wrapper.get('[role=dialog]');await dialog.findAll('input')[0]!.setValue(true);await dialog.findAll('input')[1]!.setValue(true);
    await dialog.get('[data-test=admission-execute]').trigger('click');await flushPromises();
    const actions=vi.mocked(api.executeAdmission).mock.calls[0]![1].actions;
    expect(actions[0]).toMatchObject({action:'skip',approvedAds:[]});expect(actions[1]).toMatchObject({action:'defer',approvedAds:[]});
    expect(actions.slice(2).every(action=>JSON.stringify(action.approvedAds)===JSON.stringify(['附件/指定广告.txt']))).toBe(true);
  });
  it('selects and clears concrete candidate paths without changing identity, primary, source or version selections',async()=>{
    const records=[{...item(),candidates:[work],ads:[{relativePath:'广告.txt',size:8},{relativePath:'内层/广告.txt',size:9}]},{...item('copy'),ads:[{relativePath:'链接.url',size:8}]},item('defer')];
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:records,total:3,page:1,pageSize:100});
    const {wrapper}=await render('?batch=batch-synthetic');
    await wrapper.get('[data-test=admission-item-first] select').setValue('existing');
    await button(wrapper,'选择此已有作品').trigger('click');
    await wrapper.get('[data-test=admission-item-first] input[type=checkbox]').setValue(true);
    expect(wrapper.find('[data-test=admission-accept-version]').exists()).toBe(false);
    await wrapper.get('[data-test=admission-item-first]').findAll('label.check').find(label=>label.text().includes('来源声明'))!.get('input').setValue(true);
    await wrapper.get('[data-test=admission-item-copy] select').setValue('same-as');
    await wrapper.get('[data-test=admission-item-copy]').findAll('select')[1]!.setValue('first');
    await wrapper.get('[data-test=admission-item-copy] input:not([type=checkbox])').setValue('用户确认同套');
    await wrapper.get('[data-test=ads-select-all]').trigger('click');
    expect(wrapper.get('[data-ad-filename="广告.txt"]').text()).toContain('1 个接纳目录 / 2 个文件 · 已选 2');
    await wrapper.get('[data-ad-filename="广告.txt"] input[type=checkbox]').setValue(false);
    expect(wrapper.get('[data-ad-filename="广告.txt"]').text()).toContain('已选 0');
    expect(wrapper.get('[data-ad-filename="链接.url"]').text()).toContain('已选 1');
    await wrapper.get('[data-test=ads-select-all]').trigger('click');
    await wrapper.get('[data-test=ads-clear-all]').trigger('click');
    expect(wrapper.text()).toContain('已勾选 0 个具体文件');
    await button(wrapper,'查看入库确认').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=admission-execute]').trigger('click');await flushPromises();
    const payload=vi.mocked(api.executeAdmission).mock.calls[0]![1];
    expect(payload.actions[0]).toMatchObject({action:'existing',workId:91,primary:true,acceptSourceIds:[71],approvedAds:[]});
    expect(payload.actions[1]).toMatchObject({action:'same-as',sameAsKey:'first',reason:'用户确认同套',approvedAds:[]});
    expect(payload.actions[2]).toMatchObject({action:'defer',approvedAds:[]});expect(payload.acceptExistingVersion).toBe(true);expect(payload.adsConfirmed).toBeUndefined();
  });
  it('preselects all listed advertisement candidates on new admission choices and retains cancellations and old choices',async()=>{
    const ads=[{relativePath:'广告.txt',size:8},{relativePath:'492.jpg',size:12,automatic:true},{relativePath:'内层/009-01.jpg',size:13,automatic:true},{relativePath:'内层/链接.url',size:9}];
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...item(),ads,candidates:[work]}, {...item('old'),ads,suggestedAction:{key:'old',action:'new',approvedAds:[]}}],total:2,page:1,pageSize:100});
    const {wrapper}=await render('?batch=batch-synthetic');
    expect(wrapper.get('[data-test=admission-item-old] details').findAll('input').every(input=>!(input.element as HTMLInputElement).checked)).toBe(true);
    await wrapper.get('[data-test=admission-item-first] select').setValue('new');
    let checks=wrapper.get('[data-test=admission-item-first] .item-ads').findAll('input');
    expect(checks.map(input=>(input.element as HTMLInputElement).checked)).toEqual([true,true,true,true]);
    await checks[0]!.setValue(false);
    await checks[1]!.setValue(false);
    await wrapper.get('[data-test=admission-item-first] select').setValue('existing');
    await button(wrapper,'选择此已有作品').trigger('click');
    checks=wrapper.get('[data-test=admission-item-first] .item-ads').findAll('input');
    expect(checks.map(input=>(input.element as HTMLInputElement).checked)).toEqual([false,false,true,true]);
    await button(wrapper,'查看入库确认').trigger('click');const dialog=wrapper.get('[role=dialog]');
    expect(dialog.text()).toContain('广告送入Windows回收站：内层/009-01.jpg');expect(dialog.text()).toContain('广告送入Windows回收站：内层/链接.url');expect(dialog.text()).not.toContain('广告送入Windows回收站：492.jpg');expect(dialog.text()).not.toContain('广告送入Windows回收站：广告.txt');
    await dialog.findAll('input')[0]!.setValue(true);expect(dialog.get('[data-test=admission-execute]').attributes('disabled')).toBeDefined();
    await dialog.findAll('input')[1]!.setValue(true);await dialog.get('[data-test=admission-execute]').trigger('click');await flushPromises();
    const payload=vi.mocked(api.executeAdmission).mock.calls[0]![1];expect(payload.actions[0]?.approvedAds).toEqual(['内层/009-01.jpg','内层/链接.url']);expect(payload.actions[1]?.approvedAds).toEqual([]);
  });
  it('locks bulk advertisements while the original execution receipt is unresolved and does not add new defaults',async()=>{
    const original={requestKey:'unchanged-request',confirmed:true as const,acceptExistingVersion:false,actions:[{key:'first',action:'new' as const,approvedAds:[]}]};
    localStorage.setItem('cosgallery:admission:pending:batch-synthetic',JSON.stringify(original));
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({items:[{...item(),ads:[{relativePath:'492.jpg',size:8,automatic:true},{relativePath:'广告.txt',size:9},{relativePath:'链接.url',size:10}]}],total:1,page:1,pageSize:100});
    const {wrapper}=await render('?batch=batch-synthetic');
    expect(wrapper.get('[aria-label="本批附件集中选择"] fieldset').attributes('disabled')).toBeDefined();
    await wrapper.get('[data-test=ads-select-all]').trigger('click');
    expect(wrapper.text()).toContain('已勾选 0 个具体文件');expect(localStorage.getItem('cosgallery:admission:pending:batch-synthetic')).toBe(JSON.stringify(original));
    await button(wrapper,'查看并重试原提交').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=admission-execute]').trigger('click');await flushPromises();
    expect(vi.mocked(api.executeAdmission).mock.calls[0]![1]).toEqual(original);
  });
  it('waits for the complete saved item list before enabling admission or batch advertisement choices',async()=>{
    const delayed=deferred<Awaited<ReturnType<typeof api.fetchAdmissionItems>>>();
    vi.mocked(api.fetchAdmissionItems).mockReturnValue(delayed.promise);
    const {wrapper}=await render('?batch=batch-synthetic');
    expect(wrapper.text()).toContain('正在读取预览摘要');
    expect(button(wrapper,'选择未发现候选的作品').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[aria-label="本批附件集中选择"]').exists()).toBe(false);
    expect(wrapper.find('[data-test=ads-select-all]').exists()).toBe(false);expect(api.executeAdmission).not.toHaveBeenCalled();
    delayed.resolve({items:[{...item(),ads:[{relativePath:'广告.txt',size:8}]}],total:1,page:1,pageSize:100});await flushPromises();
    expect(wrapper.find('[aria-label="本批附件集中选择"]').exists()).toBe(false);
    await button(wrapper,'选择未发现候选的作品').trigger('click');
    expect(wrapper.get('[aria-label="本批附件集中选择"] fieldset').attributes('disabled')).toBeUndefined();
    expect(wrapper.get('[data-ad-filename="广告.txt"]').text()).toContain('已选 1');
  });

  it('does not present directory or history read failures as empty data',async()=>{
    vi.mocked(api.fetchAdmissionBatches).mockRejectedValueOnce(new Error('历史读取失败'));
    vi.mocked(api.fetchAdmissionDirectories).mockRejectedValueOnce(new Error('目录不可读'));
    const {wrapper}=await render();
    expect(wrapper.text()).toContain('历史读取失败');expect(wrapper.text()).not.toContain('还没有导入批次');
    expect(wrapper.text()).toContain('目录不可读');expect(wrapper.text()).not.toContain('当前层级没有目录');
    expect(wrapper.find('[data-test=admission-preview]').exists()).toBe(false);expect(api.createAdmissionPreview).not.toHaveBeenCalled();
  });
  it('keeps the exact confirmation behind explicit choices and displays its disabled reason',async()=>{
    const {wrapper}=await render('?batch=batch-synthetic');
    await wrapper.get('[data-test=admission-item-first] select').setValue('new');
    await button(wrapper,'查看入库确认').trigger('click');
    const dialog=wrapper.get('[role=dialog]');
    expect(dialog.text()).toContain('请核对并确认目录范围及作品选择');
    expect(dialog.get('[data-test=admission-execute]').text()).toBe('确认入库 1 个目录');
    expect(dialog.get('[data-test=admission-execute]').attributes('disabled')).toBeDefined();
    expect(api.executeAdmission).not.toHaveBeenCalled();
    await button(wrapper,'返回修改').trigger('click');
    expect(wrapper.get('[data-test=admission-item-first] select').element.value).toBe('new');
  });

  it('saves secondary waitingRootPath via PATCH without showing primary waitingRoot and disables save for offline/read-only volumes',async()=>{
    let vol2Ready=false;
    const makeVolumes=():AdmissionVolumeOption[]=>([
      {id:1,displayName:'Primary A',isPrimary:true,isEnabled:true,isWritable:true,isDefaultIngestTarget:true,accessMode:'read_write',state:'online_verified',online:true,writable:true,localAdmissionReady:true,stage3ArchiveReady:true,stagingConfigured:true,canDirectWebIngest:true,webIngestDisabledReason:null},
      {id:2,displayName:'Secondary B',isPrimary:false,isEnabled:true,isWritable:true,isDefaultIngestTarget:false,accessMode:'read_write',state:'online_verified',online:true,writable:true,localAdmissionReady:vol2Ready,stage3ArchiveReady:false,stagingConfigured:false,canDirectWebIngest:vol2Ready,webIngestDisabledReason:vol2Ready?null:'当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）'},
      {id:3,displayName:'Offline C',isPrimary:false,isEnabled:true,isWritable:true,isDefaultIngestTarget:false,accessMode:'read_write',state:'offline_preserved',online:false,writable:false,localAdmissionReady:false,stage3ArchiveReady:false,stagingConfigured:false,canDirectWebIngest:false,webIngestDisabledReason:'目标存储卷当前离线，暂不支持入库。'}
    ]);
    vi.mocked(api.fetchAdmissionSettings).mockImplementation(async()=>({waitingRoot:'G:\\PrimaryWaiting',galleryRoot:'G:\\PrimaryLib',archiveInboxRoot:'G:\\Inbox',defaultIngestVolumeId:1,volumes:makeVolumes()}));
    vi.mocked(api.fetchAdmissionDirectories).mockImplementation(async(_id,parent,volumeId)=>{
      if(volumeId===2){
        if(!vol2Ready)throw new Error('当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）');
        return {root:'Z:\\SecondaryWaiting',parent:parent??null,creator:{id:17,name:'测试博主'},targetVolumeId:2,items:[{name:'Vol2Folder',selectable:true,matchedCreatorIds:[17],matchesSelectedCreator:true}]};
      }
      if(volumeId===3)throw new Error('目标存储卷当前离线，暂不支持入库。');
      return {root:'G:\\PrimaryWaiting',parent:parent??null,creator:{id:17,name:'测试博主'},targetVolumeId:1,items:[{name:'Vol1Folder',selectable:true,matchedCreatorIds:[17],matchesSelectedCreator:true}]};
    });
    vi.mocked(storageVolumesApi.updateStorageVolume).mockImplementation(async()=>{vol2Ready=true;return {ok:true,volume:{} as storageVolumesApi.AdminStorageVolumeItem};});

    const {wrapper}=await render();
    expect(wrapper.get('[data-test=admission-waiting-location]').text()).toContain('G:\\PrimaryWaiting');

    // Switch to secondary Vol 2 (unconfigured) -> does NOT misdisplay primary G:\PrimaryWaiting
    await wrapper.get('[data-test=admission-target-volume-select]').setValue('2');await flushPromises();
    expect(wrapper.get('[data-test=admission-waiting-location]').text()).not.toContain('G:\\PrimaryWaiting');
    expect(wrapper.get('[data-test=admission-save-waiting-root]').attributes('disabled')).toBeUndefined();

    // Save secondary waiting root -> PATCH /api/admin/storage/volumes/2, reloads settings & browses Vol 2
    await wrapper.get('[data-test=admission-waiting-root-input]').setValue('Z:\\SecondaryWaiting');
    await wrapper.get('details form').trigger('submit');await flushPromises();
    expect(storageVolumesApi.updateStorageVolume).toHaveBeenCalledWith(2,{waitingRootPath:'Z:\\SecondaryWaiting'});
    expect(api.saveAdmissionSettings).not.toHaveBeenCalled();
    expect(api.fetchAdmissionDirectories).toHaveBeenLastCalledWith(17,undefined,2);
    expect(wrapper.get('[data-test=admission-waiting-location]').text()).toContain('Z:\\SecondaryWaiting');

    // Switch to offline Vol 3 -> save button disabled with explicit reason
    await wrapper.get('[data-test=admission-target-volume-select]').setValue('3');await flushPromises();
    expect(wrapper.get('[data-test=admission-save-waiting-root]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test=admission-waiting-save-disabled]').text()).toContain('离线');
  });

  it('blocks single-creator preview upfront when more than 500 directories are selected',async()=>{
    const manyItems=Array.from({length:501},(_,idx)=>({name:`Album-${String(idx+1).padStart(3,'0')}`,selectable:true,matchedCreatorIds:[],matchesSelectedCreator:false}));
    vi.mocked(api.fetchAdmissionDirectories).mockImplementation(async(_id,parent)=>({
      root:'R:/等待区',parent:parent??null,creator:{id:17,name:'测试博主'},
      items:parent?manyItems:[{name:'大博主目录',selectable:true,matchedCreatorIds:[17],matchesSelectedCreator:true}]
    }));
    const {wrapper}=await render();
    await wrapper.get('.directory-list button').trigger('click');await flushPromises();
    await button(wrapper,'全选当前可接纳目录').trigger('click');
    expect(wrapper.get('#single-preview-reason').text()).toContain('501');
    expect(wrapper.get('#single-preview-reason').text()).toContain('500');
    expect(wrapper.get('[data-test=admission-preview]').attributes('disabled')).toBeDefined();
    expect(api.createAdmissionPreview).not.toHaveBeenCalled();
  });

  it('R28-02: discovers creator owningVolumeId on Volume B when Volume A is default, avoiding initial 409 and locking to Volume B even when unready', async () => {
    const vols: AdmissionVolumeOption[] = [
      { id: 1, displayName: 'Primary A', isPrimary: true, isEnabled: true, isWritable: true, isDefaultIngestTarget: true, accessMode: 'read_write', state: 'online_verified', online: true, writable: true, localAdmissionReady: true, stage3ArchiveReady: true, stagingConfigured: true, canDirectWebIngest: true, webIngestDisabledReason: null },
      { id: 2, displayName: 'Archive Disk B', isPrimary: false, isEnabled: true, isWritable: true, isDefaultIngestTarget: false, accessMode: 'read_write', state: 'online_verified', online: true, writable: true, localAdmissionReady: true, stage3ArchiveReady: true, stagingConfigured: true, canDirectWebIngest: true, webIngestDisabledReason: null }
    ];
    vi.mocked(api.fetchAdmissionSettings).mockResolvedValue({
      waitingRoot: 'G:\\PrimaryWaiting',
      galleryRoot: 'G:\\PrimaryLib',
      archiveInboxRoot: 'G:\\Inbox',
      defaultIngestVolumeId: 1,
      volumes: vols,
      creator: {
        id: 17,
        name: '测试博主',
        owningVolumeId: 2,
        owningVolumeName: 'Archive Disk B',
        owningVolumeCanDirectWebIngest: true,
        owningVolumeDisabledReason: null
      }
    });
    vi.mocked(api.fetchAdmissionDirectories).mockImplementation(async (_id, parent, volumeId) => {
      if (volumeId === 1) {
        throw new RequestError('该博主已归属存储卷 #2，不能向其他存储卷入库。', 409);
      }
      return {
        root: 'Z:\\SecondaryWaiting',
        parent: parent ?? null,
        creator: {
          id: 17,
          name: '测试博主',
          owningVolumeId: 2,
          owningVolumeName: 'Archive Disk B',
          owningVolumeCanDirectWebIngest: true,
          owningVolumeDisabledReason: null
        },
        targetVolumeId: 2,
        items: [{ name: '测试博主', selectable: true, matchedCreatorIds: [17], matchesSelectedCreator: true }]
      };
    });

    const { wrapper } = await render();
    // MUST NOT have passed default volumeId=1 and triggered 409!
    expect(wrapper.text()).not.toContain('不能向其他存储卷入库');
    expect(wrapper.get('[data-test=admission-locked-volume]').text()).toContain('Archive Disk B');
    expect(wrapper.get('[data-test=admission-waiting-location]').text()).toContain('Z:\\SecondaryWaiting');
  });

  it('R28-02: locks immediately to unready owning Volume B without triggering 409 browse and opens waiting-root setup', async () => {
    const vols: AdmissionVolumeOption[] = [
      { id: 1, displayName: 'Primary A', isPrimary: true, isEnabled: true, isWritable: true, isDefaultIngestTarget: true, accessMode: 'read_write', state: 'online_verified', online: true, writable: true, localAdmissionReady: true, stage3ArchiveReady: true, stagingConfigured: true, canDirectWebIngest: true, webIngestDisabledReason: null },
      { id: 2, displayName: 'Archive Disk B', isPrimary: false, isEnabled: true, isWritable: true, isDefaultIngestTarget: false, accessMode: 'read_write', state: 'online_verified', online: true, writable: true, localAdmissionReady: false, stage3ArchiveReady: false, stagingConfigured: false, canDirectWebIngest: false, webIngestDisabledReason: '存储卷尚未配置同盘等待区目录' }
    ];
    vi.mocked(api.fetchAdmissionSettings).mockResolvedValue({
      waitingRoot: 'G:\\PrimaryWaiting',
      galleryRoot: 'G:\\PrimaryLib',
      archiveInboxRoot: 'G:\\Inbox',
      defaultIngestVolumeId: 1,
      volumes: vols,
      creator: {
        id: 17,
        name: '副卷未就绪博主',
        owningVolumeId: 2,
        owningVolumeName: 'Archive Disk B',
        owningVolumeCanDirectWebIngest: false,
        owningVolumeDisabledReason: '存储卷尚未配置同盘等待区目录'
      }
    });

    const { wrapper } = await render();
    expect(api.fetchAdmissionSettings).toHaveBeenCalledWith(17);
    expect(api.fetchAdmissionDirectories).not.toHaveBeenCalled();
    expect(wrapper.get('[data-test=admission-locked-volume]').text()).toContain('Archive Disk B');
    expect(wrapper.get('[data-test=admission-volume-disabled-hint]').text()).toContain('存储卷尚未配置同盘等待区目录');
    expect(wrapper.get('[data-test=admission-save-waiting-root]').attributes('disabled')).toBeUndefined();
    expect(wrapper.text()).not.toContain('不能向其他存储卷入库');
  });

  it('R28-02: stays backward-compatible with backends omitting settings.creator by omitting volumeId on initial browse', async () => {
    const vols: AdmissionVolumeOption[] = [
      { id: 1, displayName: 'Primary A', isPrimary: true, isEnabled: true, isWritable: true, isDefaultIngestTarget: true, accessMode: 'read_write', state: 'online_verified', online: true, writable: true, localAdmissionReady: true, stage3ArchiveReady: true, stagingConfigured: true, canDirectWebIngest: true, webIngestDisabledReason: null },
      { id: 2, displayName: 'Archive Disk B', isPrimary: false, isEnabled: true, isWritable: true, isDefaultIngestTarget: false, accessMode: 'read_write', state: 'online_verified', online: true, writable: true, localAdmissionReady: true, stage3ArchiveReady: true, stagingConfigured: true, canDirectWebIngest: true, webIngestDisabledReason: null }
    ];
    vi.mocked(api.fetchAdmissionSettings).mockResolvedValue({
      waitingRoot: 'G:\\PrimaryWaiting',
      galleryRoot: 'G:\\PrimaryLib',
      archiveInboxRoot: 'G:\\Inbox',
      defaultIngestVolumeId: 1,
      volumes: vols
    });
    vi.mocked(api.fetchAdmissionDirectories).mockImplementation(async (_id, parent, volumeId) => {
      if (volumeId === 1) throw new RequestError('该博主已归属存储卷 #2，不能向其他存储卷入库。', 409);
      return {
        root: 'Z:\\SecondaryWaiting',
        parent: parent ?? null,
        creator: { id: 17, name: '旧后端副卷博主', owningVolumeId: 2, owningVolumeName: 'Archive Disk B', owningVolumeCanDirectWebIngest: true, owningVolumeDisabledReason: null },
        targetVolumeId: 2,
        items: [{ name: '旧后端副卷博主', selectable: true, matchedCreatorIds: [17], matchesSelectedCreator: true }]
      };
    });

    const { wrapper } = await render();
    expect(api.fetchAdmissionDirectories).toHaveBeenCalledExactlyOnceWith(17, undefined);
    expect(wrapper.get('[data-test=admission-locked-volume]').text()).toContain('Archive Disk B');
    expect(wrapper.get('[data-test=admission-waiting-location]').text()).toContain('Z:\\SecondaryWaiting');
  });

  it('PR-A A1/A3: single-creator view supports gallery status quick selection, triage sorting, and guarded batch skip with undo', async () => {
    vi.mocked(api.fetchAdmissionDirectories).mockImplementation(async (_id, parent) => ({
      root: 'R:/等待区',
      parent: parent ?? null,
      creator: { id: 17, name: '测试博主' },
      ...(parent
        ? {
            galleryCounts: { total: 3, selectable: 3, newCount: 1, inGalleryCount: 1, titleExactCount: 1, titleSimilarCount: 0 },
            items: [
              { name: '001 已在图库', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'in_gallery_disk' as const, galleryHint: '正式图库已存在同名目录' },
              { name: '002 标题命中', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'title_exact' as const, galleryHint: '命中已有作品标题' },
              { name: '003 全新套图', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'new' as const }
            ]
          }
        : { items: [{ name: '别名目录', selectable: true, matchedCreatorIds: [17], matchesSelectedCreator: true }] })
    }));

    const { wrapper } = await render();
    await wrapper.get('.directory-list button').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test=single-gallery-counts]').text()).toContain('未见 1');
    await wrapper.get('[data-test=single-select-not-in-gallery]').trigger('click');
    expect(wrapper.text()).toContain('已选 2 / 3 个目录');
    await wrapper.get('[data-test=single-select-strict-new]').trigger('click');
    expect(wrapper.text()).toContain('已选 1 / 3 个目录');

    // Step 2: triage sorting pushes conflict to bottom + batch skip conflict + undo
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({
      items: [
        { ...item('conflict-set', 'D'), conflicts: ['target exists'], reviewIssues: ['target_conflict'] },
        { ...item('candidate-set', 'B'), candidates: [work], reviewIssues: ['title_exact'] },
        item('clean-set', 'A')
      ],
      total: 3,
      page: 1,
      pageSize: 100
    });
    const { wrapper: draftWrapper } = await render('?batch=batch-synthetic');
    expect(draftWrapper.findAll('.review-row summary strong').map((el) => el.text())).toEqual([
      'clean-set',
      'candidate-set',
      'conflict-set'
    ]);
    await draftWrapper.get('[data-test=single-batch-skip-conflicts]').trigger('click');
    expect(draftWrapper.get('[data-test=admission-item-conflict-set] select').element.value).toBe('skip');
    await draftWrapper.get('[data-test=single-undo-batch-op]').trigger('click');
    expect(draftWrapper.get('[data-test=admission-item-conflict-set] select').element.value).toBe('defer');
    expect(api.executeAdmission).not.toHaveBeenCalled();
  });

  it('PR-B polish #2 & B1 inline suspected ads: clusters peerClusterId adjacent in triage sort and auto-selects newly added ad rules on selected items', async () => {
    const peerA1: AdmissionItem = {
      ...item('peer-a1', 'C'),
      sourceRelativePath: 'A1',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'cluster-alpha',
      peerCandidates: [{ sourceRelativePath: 'A2', reasons: ['标题相近'] }]
    };
    const peerB1: AdmissionItem = {
      ...item('peer-b1', 'C'),
      sourceRelativePath: 'B1',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'cluster-beta',
      peerCandidates: [{ sourceRelativePath: 'B2', reasons: ['标题相近'] }]
    };
    const peerA2: AdmissionItem = {
      ...item('peer-a2', 'C'),
      sourceRelativePath: 'A2',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'cluster-alpha',
      peerCandidates: [{ sourceRelativePath: 'A1', reasons: ['标题相近'] }]
    };
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({
      items: [peerB1, peerA1, peerA2],
      total: 3,
      page: 1,
      pageSize: 100
    });
    vi.mocked(api.fetchBatchSuspectedAds)
      .mockResolvedValueOnce({
        rulesVersion: 'sig-1',
        scannedDirectories: 3,
        items: [
          {
            filename: 'promo_single.jpg',
            normalizedFilename: 'promo_single.jpg',
            fileSize: 2048,
            directoryCount: 3,
            fileCount: 3,
            isRiskyGenericName: false,
            existingDisabledRuleId: 19,
            sample: {
              batchId: 'batch-synthetic',
              itemKey: 'peer-a1',
              sourceRelativePath: 'A1',
              relativePath: 'promo_single.jpg',
              previewUrl: '/api/admin/local-admission/batches/batch-synthetic/items/peer-a1/preview-image?path=promo_single.jpg&w=240'
            }
          }
        ]
      })
      .mockResolvedValueOnce({ rulesVersion: 'sig-2', scannedDirectories: 3, items: [] });
    vi.mocked(api.updateAdvertisementRule).mockResolvedValue({
      rule: {
        id: 19,
        filename: 'promo_single.jpg',
        normalizedFilename: 'promo_single.jpg',
        matchMode: 'filename_size',
        fileSize: 2048,
        sha256: null,
        isBuiltin: false,
        isEnabled: true,
        isRiskyGenericName: false,
        note: '',
        createdAt: '2026-12-07T00:00:00Z',
        updatedAt: '2026-12-07T00:00:00Z',
        disabledAt: null
      },
      rulesVersion: 'sig-2'
    });

    const { wrapper } = await render('?batch=batch-synthetic');
    // Polish #2: cluster-alpha (A1, A2) sorted adjacent before cluster-beta (B1)
    expect(wrapper.findAll('.review-row summary strong').map((el) => el.text())).toEqual(['A1', 'A2', 'B1']);

    // Select A1 as 'new', then scan & re-enable disabled ad rule -> auto-checks promo_single.jpg on A1!
    await wrapper.get('[data-test=admission-item-peer-a1] select').setValue('new');
    await wrapper.get('[data-test=scan-suspected-ads]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-suspected-ad="promo_single.jpg"]').text()).toContain('重新启用规则并刷新草稿');

    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({
      items: [
        { ...peerB1, ads: [{ relativePath: 'promo_single.jpg', size: 2048, automatic: true }] },
        { ...peerA1, ads: [{ relativePath: 'promo_single.jpg', size: 2048, automatic: true }] },
        { ...peerA2, ads: [{ relativePath: 'promo_single.jpg', size: 2048, automatic: true }] }
      ],
      total: 3,
      page: 1,
      pageSize: 100
    });
    await wrapper.get('[data-test=add-suspected-ad-rule]').trigger('click');
    await flushPromises();

    expect(api.updateAdvertisementRule).toHaveBeenCalledWith(19, { isEnabled: true });
    expect((wrapper.get('[data-ad-filename="promo_single.jpg"] input').element as HTMLInputElement).checked).toBe(true);
    expect(api.executeAdmission).not.toHaveBeenCalled();
  });

  it('PR-B R2 (P1-2): downgrades selected items turning ads_only or gaining warnings/losing peers on dynamic ad-rule refresh while keeping unaffected new items and cancelledAds', async () => {
    const keepNew: AdmissionItem = {
      ...item('keep-new', 'A'),
      ads: [{ relativePath: 'old_keep.txt', size: 120 }],
      summary: { images: 10, videos: 0, other: 1, bytes: 10000, netImages: 10, adImages: 0, netBytes: 9880 },
      structureSummary: {
        layout: 'flat',
        root: { images: 10, adImages: 0, videos: 0, other: 1, archives: 0, bytes: 10000 },
        branches: [],
        totalBranches: 0,
        maxDepth: 1,
        nestedArchiveCount: 0
      }
    };
    const turnsAdsOnly: AdmissionItem = {
      ...item('turns-ads-only', 'A'),
      summary: { images: 1, videos: 0, other: 0, bytes: 2048, netImages: 1, adImages: 0, netBytes: 2048 },
      structureSummary: {
        layout: 'flat',
        root: { images: 1, adImages: 0, videos: 0, other: 0, archives: 0, bytes: 2048 },
        branches: [],
        totalBranches: 0,
        maxDepth: 1,
        nestedArchiveCount: 0
      }
    };
    const existingWarn: AdmissionItem = {
      ...item('existing-warn', 'B'),
      candidates: [work],
      summary: { images: 8, videos: 0, other: 0, bytes: 8000, netImages: 8, adImages: 0, netBytes: 8000 }
    };
    const sameAsVictim: AdmissionItem = {
      ...item('same-as-victim', 'A'),
      summary: { images: 4, videos: 0, other: 0, bytes: 4000, netImages: 4, adImages: 0, netBytes: 4000 }
    };

    vi.mocked(api.fetchAdmissionItems).mockResolvedValueOnce({
      items: [keepNew, turnsAdsOnly, existingWarn, sameAsVictim],
      total: 4,
      page: 1,
      pageSize: 100
    });
    vi.mocked(api.fetchBatchSuspectedAds)
      .mockResolvedValueOnce({
        rulesVersion: 'sig-r2-1',
        scannedDirectories: 4,
        items: [
          {
            filename: 'site_banner_r2.jpg',
            normalizedFilename: 'site_banner_r2.jpg',
            fileSize: 2048,
            directoryCount: 2,
            fileCount: 2,
            isRiskyGenericName: false,
            existingDisabledRuleId: null,
            sample: {
              batchId: 'batch-synthetic',
              itemKey: 'keep-new',
              sourceRelativePath: 'keep-new',
              relativePath: 'site_banner_r2.jpg',
              previewUrl: '/api/admin/local-admission/batches/batch-synthetic/items/keep-new/preview-image?path=site_banner_r2.jpg&w=240'
            }
          }
        ]
      })
      .mockResolvedValueOnce({ rulesVersion: 'sig-r2-2', scannedDirectories: 4, items: [] });
    vi.mocked(api.createAdvertisementRule).mockResolvedValue({
      rule: {
        id: 27,
        filename: 'site_banner_r2.jpg',
        normalizedFilename: 'site_banner_r2.jpg',
        matchMode: 'filename_size',
        fileSize: 2048,
        sha256: null,
        isBuiltin: false,
        isEnabled: true,
        isRiskyGenericName: false,
        note: '入库核对现场发现（高频重复）',
        createdAt: '2026-12-07T00:00:00Z',
        updatedAt: '2026-12-07T00:00:00Z',
        disabledAt: null
      },
      rulesVersion: 'sig-r2-2'
    });

    const { wrapper } = await render('?batch=batch-synthetic');

    // Select safe A items as 'new', cancel old_keep.txt on keep-new, map existing-warn to existing work, and set same-as-victim -> turns-ads-only
    await button(wrapper, '选择未发现候选的作品').trigger('click');
    await wrapper.get('[data-test=admission-item-keep-new] .item-ads input[value="old_keep.txt"]').setValue(false);
    await wrapper.get('[data-test=admission-item-existing-warn] select').setValue('existing');
    await wrapper.get('[data-test=admission-item-existing-warn]').findAll('button').find((b) => b.text() === '选择此已有作品')!.trigger('click');
    await wrapper.get('[data-test=admission-item-same-as-victim] select').setValue('same-as');
    await wrapper.get('[data-test=admission-item-same-as-victim]').findAll('select')[1]!.setValue('turns-ads-only');

    expect(wrapper.get('[data-test=admission-item-keep-new] select').element.value).toBe('new');
    expect(wrapper.get('[data-test=admission-item-turns-ads-only] select').element.value).toBe('new');
    expect(wrapper.get('[data-test=admission-item-existing-warn] select').element.value).toBe('existing');
    expect(wrapper.get('[data-test=admission-item-existing-warn]').text()).toContain('对应：已有具体作品');
    expect(wrapper.get('[data-test=admission-item-same-as-victim] select').element.value).toBe('same-as');

    // Trigger suspected ad scan and add new rule; refreshed batch degrades turns-ads-only to ads_only/D and adds warning to existing-warn
    await wrapper.get('[data-test=scan-suspected-ads]').trigger('click');
    await flushPromises();

    vi.mocked(api.fetchAdmissionItems).mockResolvedValueOnce({
      items: [
        {
          ...keepNew,
          ads: [
            { relativePath: 'old_keep.txt', size: 120 },
            { relativePath: 'site_banner_r2.jpg', size: 2048, automatic: true }
          ],
          summary: { images: 10, videos: 0, other: 1, bytes: 10000, netImages: 9, adImages: 1, netBytes: 7832 },
          structureSummary: {
            layout: 'flat',
            root: { images: 9, adImages: 1, videos: 0, other: 1, archives: 0, bytes: 10000 },
            branches: [],
            totalBranches: 0,
            maxDepth: 1,
            nestedArchiveCount: 0
          }
        },
        {
          ...turnsAdsOnly,
          group: 'D',
          ads: [{ relativePath: 'site_banner_r2.jpg', size: 2048, automatic: true }],
          summary: { images: 1, videos: 0, other: 0, bytes: 2048, netImages: 0, adImages: 1, netBytes: 0 },
          structureWarnings: ['移出广告后没有可展示媒体，请暂缓此目录'],
          needsBoundaryReview: true,
          reviewIssues: ['structure'],
          structureSummary: {
            layout: 'ads_only',
            root: { images: 0, adImages: 1, videos: 0, other: 0, archives: 0, bytes: 2048 },
            branches: [],
            totalBranches: 0,
            maxDepth: 1,
            nestedArchiveCount: 0
          }
        },
        {
          ...existingWarn,
          ads: [{ relativePath: 'site_banner_r2.jpg', size: 2048, automatic: true }],
          structureWarnings: ['移出广告后发现需要人工确认的子目录边界'],
          needsBoundaryReview: true,
          reviewIssues: ['structure']
        },
        sameAsVictim
      ],
      total: 4,
      page: 1,
      pageSize: 100
    });

    await wrapper.get('[data-test=add-suspected-ad-rule]').trigger('click');
    await flushPromises();

    // 1. Unaffected keep-new stays 'new', auto-checks new ad, and still respects cancelled old_keep.txt!
    expect(wrapper.get('[data-test=admission-item-keep-new] select').element.value).toBe('new');
    expect((wrapper.get('[data-test=admission-item-keep-new] .item-ads input[value="site_banner_r2.jpg"]').element as HTMLInputElement).checked).toBe(true);
    expect((wrapper.get('[data-test=admission-item-keep-new] .item-ads input[value="old_keep.txt"]').element as HTMLInputElement).checked).toBe(false);

    // 2. turns-ads-only degraded to ads_only -> safely downgraded to 'defer'
    expect(wrapper.get('[data-test=admission-item-turns-ads-only] select').element.value).toBe('defer');

    // 3. existing-warn gained new structure warning -> safely downgraded to 'defer' and cleared selected work
    expect(wrapper.get('[data-test=admission-item-existing-warn] select').element.value).toBe('defer');
    expect(wrapper.get('[data-test=admission-item-existing-warn]').text()).not.toContain('对应：已有具体作品');

    // 4. same-as-victim whose peer degraded -> safely downgraded to 'defer'
    expect(wrapper.get('[data-test=admission-item-same-as-victim] select').element.value).toBe('defer');

    expect(wrapper.get('.selection-summary').text()).toContain('1 个选择入库 · 3 个本次暂缓');
    expect(api.executeAdmission).not.toHaveBeenCalled();
  });

  it('preserves same-folder choices including an empty choice, blocks vanished items and leaves arrivals unchecked',async()=>{
    const single=dir('别名目录');
    const base={selectable:true,matchedCreatorIds:[],matchesSelectedCreator:false};
    const existing={...base,name:'已有目录',galleryStatus:'in_gallery_disk' as const};
    const match={...base,name:'待核对',galleryStatus:'title_exact' as const};
    const added={...base,name:'新到',galleryStatus:'new' as const};
    const visible=()=>wrapper.get('[data-test=single-directory-list]');
    const refresh=async()=>{await button(wrapper,'刷新当前目录').trigger('click');await flushPromises();};
    vi.mocked(api.fetchAdmissionDirectories).mockResolvedValueOnce(dir()).mockResolvedValueOnce({...single,items:[existing,match]});
    const {wrapper}=await render();
    expect(wrapper.text()).not.toContain('返回等待区');
    expect(wrapper.find('[data-test=admission-preview]').exists()).toBe(false);
    await wrapper.get('.directory-list button').trigger('click');await flushPromises();
    expect(wrapper.text()).toContain('返回等待区');
    await visible().get('input').setValue(true);
    vi.mocked(api.fetchAdmissionDirectories).mockResolvedValue({...single,items:[existing,match,added]});
    await refresh();
    expect(visible().findAll('input:checked').map(d=>d.attributes('value'))).toEqual(['待核对']);
    await visible().get('input:checked').setValue(false);
    await refresh();
    expect(visible().findAll('input:checked')).toHaveLength(0);
    await visible().get('input[value=待核对]').setValue(true);
    vi.mocked(api.fetchAdmissionDirectories).mockResolvedValue({...single,items:[existing,added]});
    await refresh();
    expect(visible().text()).toContain('原目录已不存在');
    expect(wrapper.get('[data-test=admission-preview]').attributes('disabled')).toBeDefined();
    await visible().get('input:checked').setValue(false);
    expect(visible().get('input[value=待核对]').attributes('disabled')).toBeDefined();
    await visible().get('input[value=新到]').setValue(true);
    await wrapper.get('[data-test=admission-preview]').trigger('click');
    expect(api.createAdmissionPreview).toHaveBeenCalledWith(expect.objectContaining({directories:['新到']}));
    expect(api.executeAdmission).not.toHaveBeenCalled();
  });

  it('rejects cross-root refresh, allows a fresh selection only after returning to the waiting root',async()=>{
    const {wrapper}=await render();
    await wrapper.get('.directory-list button').trigger('click');await flushPromises();
    vi.mocked(api.fetchAdmissionDirectories).mockResolvedValueOnce({...dir('别名目录'),root:'X:/其他等待区'});
    await button(wrapper,'刷新当前目录').trigger('click');await flushPromises();
    expect(wrapper.text()).toContain('等待区、卷或博主已变化');
    expect(wrapper.get('[data-test=admission-preview]').attributes('disabled')).toBeDefined();
    expect(api.createAdmissionPreview).not.toHaveBeenCalled();
    await button(wrapper,'返回等待区').trigger('click');await flushPromises();
    await wrapper.get('.directory-list button').trigger('click');await flushPromises();
    expect(wrapper.get('[data-test=admission-preview]').attributes('disabled')).toBeUndefined();
  });

  it('PR-C C1/C2: single-creator view selects only unseen items, shows title matches and handles loading and all-in-gallery folders', async () => {
    const delayedSubdirs = deferred<AdmissionDirectories>();
    vi.mocked(api.fetchAdmissionDirectories).mockImplementation((_id, parent) => {
      if (!parent) {
        return Promise.resolve({
          root: 'R:/等待区',
          parent: null,
          creator: { id: 17, name: '测试博主' },
          items: [
            { name: '混合目录', selectable: true, matchedCreatorIds: [17], matchesSelectedCreator: true },
            { name: '全旧目录', selectable: true, matchedCreatorIds: [17], matchesSelectedCreator: true }
          ]
        });
      }
      if (parent === '混合目录') return delayedSubdirs.promise;
      return Promise.resolve({
        root: 'R:/等待区',
        parent,
        creator: { id: 17, name: '测试博主' },
        galleryCounts: { total: 2, selectable: 2, newCount: 0, inGalleryCount: 2, titleExactCount: 0, titleSimilarCount: 0 },
        items: [
          { name: '001 已收录', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'in_gallery_disk' },
          { name: '002 已收录', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'in_gallery_disk' }
        ]
      });
    });

    const { wrapper } = await render();
    // Click 混合目录 -> immediate loading banner, stale buttons hidden
    await wrapper.findAll('.directory-list button')[0]!.trigger('click');
    expect(wrapper.find('[data-test=single-dirs-loading]').exists()).toBe(true);
    expect(wrapper.find('[data-test=admission-preview]').exists()).toBe(false);

    delayedSubdirs.resolve({
      root: 'R:/等待区',
      parent: '混合目录',
      creator: { id: 17, name: '测试博主' },
      galleryCounts: { total: 4, selectable: 4, newCount: 1, inGalleryCount: 1, titleExactCount: 1, titleSimilarCount: 1 },
      items: [
        { name: '001 图库已有', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'in_gallery_disk', galleryHint: '正式图库已有同名目录' },
        { name: '002 标题命中', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'title_exact', galleryHint: '命中已有作品标题' },
        { name: '002 标题相近', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'title_similar' },
        { name: '003 全新新作', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false, galleryStatus: 'new' }
      ]
    });
    await flushPromises();

    expect(wrapper.text()).toContain('已选 1 / 4 个目录');
    expect(wrapper.get('[data-test=single-directory-list] input:checked').attributes('value')).toBe('003 全新新作');
    expect(wrapper.get('[data-test=single-dir-filter-attention]').attributes('aria-pressed')).toBe('true');
    expect(wrapper.findAll('[data-test=single-directory-list] label')).toHaveLength(3);
    expect(wrapper.get('[data-test=single-select-all]').text()).toContain('含隐藏 1 个');
    await wrapper.get('[data-test=single-dir-filter-title_match]').trigger('click');
    await wrapper.get('[data-test=single-select-visible]').trigger('click');
    expect(wrapper.text()).toContain('已选 3 / 4 个目录');
    expect(wrapper.text()).toContain('含隐藏已选 1 个');
    await wrapper.get('[data-test=single-dir-filter-all]').trigger('click');
    expect(wrapper.findAll('[data-test=single-directory-list] input:checked')).toHaveLength(3);
    await wrapper.get('[data-test=single-select-all]').trigger('click');
    expect(wrapper.text()).toContain('已选 4 / 4 个目录');
    await wrapper.get('[data-test=single-select-not-in-gallery]').trigger('click');
    expect(wrapper.text()).toContain('已选 3 / 4 个目录');
    await wrapper.get('[data-test=single-select-strict-new]').trigger('click');
    expect(wrapper.text()).toContain('已选 2 / 4 个目录');
    expect(wrapper.find('.dir-hint').exists()).toBe(false);

    // Navigate back and enter 全旧目录 -> friendly notice + 1-click force select all
    await button(wrapper, '返回等待区').trigger('click');
    await flushPromises();
    await wrapper.findAll('.directory-list button')[1]!.trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-test=single-all-in-gallery-notice]').text()).toContain('均已在正式图库存在同名目录');
    expect(wrapper.text()).toContain('已选 0 / 2 个目录');
    expect(wrapper.get('[data-test=single-dir-filter-all]').attributes('aria-pressed')).toBe('true');
    await wrapper.get('[data-test=single-force-select-all]').trigger('click');
    expect(wrapper.text()).toContain('已选 2 / 2 个目录');
    expect(wrapper.find('[data-test=single-all-in-gallery-notice]').exists()).toBe(false);
  });

  it('orders mobile sticky stage-actions bottom offset after the base bottom:0 rule', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sfc = fs.readFileSync(path.resolve(__dirname, 'LocalAdmissionView.vue'), 'utf8');
    const baseRuleIndex = sfc.indexOf('.stage-actions{position:sticky;bottom:0;');
    const mobileOffsetIndex = sfc.indexOf('@media(max-width:767.98px){.stage-actions{bottom:var(--mobile-bottom-nav-height,3.55rem)}}');

    expect(baseRuleIndex).toBeGreaterThan(-1);
    expect(mobileOffsetIndex).toBeGreaterThan(baseRuleIndex);
  });

  it('RSI Clue B + E3: requires preview confirmation before batch duplicate resolution and refreshes kept-alive single-creator draft after ad-rule mutation', async () => {
    const dupA: AdmissionItem = {
      ...item('dup-a', 'C'),
      sourceRelativePath: '001 Mirror Set',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'cl-single',
      mediaManifestSignature: 'sig-single-mirror',
      peerCandidates: [{ sourceRelativePath: '002 Mirror Set', reasons: ['核心标题一致'], matchKind: 'exact' }],
      summary: { images: 10, videos: 0, other: 0, bytes: 10_000, netImages: 10, adImages: 0, netBytes: 10_000 },
      ads: []
    };
    const dupB: AdmissionItem = {
      ...item('dup-b', 'C'),
      sourceRelativePath: '002 Mirror Set',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'cl-single',
      mediaManifestSignature: 'sig-single-mirror',
      peerCandidates: [{ sourceRelativePath: '001 Mirror Set', reasons: ['核心标题一致'], matchKind: 'exact' }],
      summary: { images: 10, videos: 0, other: 0, bytes: 10_000, netImages: 10, adImages: 0, netBytes: 10_000 },
      ads: []
    };
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({ items: [dupA, dupB], total: 2, page: 1, pageSize: 100 });

    const { wrapper, router } = await render('?batch=batch-synthetic');
    await wrapper.get('[data-test=single-batch-resolve-duplicates]').trigger('click');
    const dialog = wrapper.get('[data-test=duplicate-batch-confirm-dialog]');
    expect(dialog.text()).toContain('保留：001 Mirror Set');
    expect(dialog.text()).toContain('跳过：002 Mirror Set');
    await dialog.get('[data-test=duplicate-batch-cancel]').trigger('click');
    expect(wrapper.get('[data-test=admission-item-dup-a] select').element.value).toBe('defer');

    await wrapper.get('[data-test=single-batch-resolve-duplicates]').trigger('click');
    await wrapper.get('[data-test=duplicate-batch-confirm]').trigger('click');
    expect(wrapper.get('[data-test=admission-item-dup-a] select').element.value).toBe('new');
    expect(wrapper.get('[data-test=admission-item-dup-b] select').element.value).toBe('skip');

    // Leave kept-alive view, mutate global ad rules, return -> auto-refreshes draft while preserving selections
    const readsBefore = vi.mocked(api.fetchAdmissionBatch).mock.calls.length;
    await router.push('/local-admission');
    await flushPromises();
    notifyAdvertisementRulesMutated('sig-single-updated');
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({
      items: [
        { ...dupA, summary: { ...dupA.summary, netImages: 9, adImages: 1, netBytes: 9_000 }, ads: [{ relativePath: 'promo_new.jpg', size: 1000, automatic: true }] },
        dupB
      ],
      total: 2,
      page: 1,
      pageSize: 100
    });
    await router.push('/local-admission/17?batch=batch-synthetic');
    await flushPromises();

    expect(api.fetchAdmissionBatch).toHaveBeenCalledTimes(readsBefore + 1);
    expect(wrapper.get('[data-test=admission-item-dup-a] select').element.value).toBe('new');
    expect(wrapper.text()).toContain('promo_new.jpg');
    expect(api.executeAdmission).not.toHaveBeenCalled();
  });

  it('Phase 2: broadcasts admission pipeline and legacy radar events when single-creator batch finishes', async () => {
    vi.useFakeTimers();
    const pipelineSpy = vi.fn();
    const legacyRadarSpy = vi.fn();
    window.addEventListener(ADMISSION_PIPELINE_UPDATED_EVENT, pipelineSpy);
    window.addEventListener(UPSTREAM_RADAR_UPDATED_EVENT, legacyRadarSpy);
    try {
      vi.mocked(api.fetchAdmissionBatch)
        .mockResolvedValueOnce({ ...batch('running'), totals: { total: 1, selected: 1, completed: 0, skipped: 0, deferred: 0 } })
        .mockResolvedValueOnce({ ...batch('completed'), totals: { total: 1, selected: 1, completed: 1, skipped: 0, deferred: 0 } });
      vi.mocked(api.fetchAdmissionItems).mockResolvedValue({ items: [{ ...item('one'), state: 'completed' }], total: 1, page: 1, pageSize: 100 });

      const { wrapper } = await render('?batch=batch-synthetic');
      await vi.advanceTimersByTimeAsync(2500);
      await flushPromises();

      expect(pipelineSpy).toHaveBeenCalledTimes(1);
      expect(legacyRadarSpy).toHaveBeenCalledTimes(1);
      wrapper.unmount();
    } finally {
      window.removeEventListener(ADMISSION_PIPELINE_UPDATED_EVENT, pipelineSpy);
      window.removeEventListener(UPSTREAM_RADAR_UPDATED_EVENT, legacyRadarSpy);
      vi.useRealTimers();
    }
  });

  it('P2-1: forgets single-creator undo snapshots and resets confirmChecked when ads are edited via AdmissionAdsPicker', async () => {
    const structAd: AdmissionItem = {
      ...item('struct-ad', 'D'),
      structureWarnings: ['包含需要确认的子目录边界'],
      needsBoundaryReview: true,
      reviewIssues: ['structure'],
      ads: [{ relativePath: '广告.txt', size: 12 }]
    };
    const structPlain: AdmissionItem = {
      ...item('struct-plain', 'D'),
      structureWarnings: ['包含需要确认的子目录边界'],
      needsBoundaryReview: true,
      reviewIssues: ['structure'],
      ads: []
    };
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({ items: [structAd, structPlain], total: 2, page: 1, pageSize: 100 });

    const { wrapper } = await render('?batch=batch-synthetic');
    await wrapper.get('[data-test=single-batch-accept-structure]').trigger('click');
    expect(wrapper.find('[data-test=single-undo-batch-op]').exists()).toBe(true);

    // Check confirmation checkbox in modal, then return and uncheck ad in AdmissionAdsPicker
    await button(wrapper, '查看入库确认').trigger('click');
    const confirmInput = () => wrapper.get('[aria-label="确认本批接纳"] input[type=checkbox]');
    await confirmInput().setValue(true);
    expect((confirmInput().element as HTMLInputElement).checked).toBe(true);
    await button(wrapper, '返回修改').trigger('click');

    await wrapper.get('[data-ad-filename="广告.txt"] input').setValue(false);

    // Re-open confirmation dialog -> confirmChecked must have been reset to false
    await button(wrapper, '查看入库确认').trigger('click');
    expect((confirmInput().element as HTMLInputElement).checked).toBe(false);
    await button(wrapper, '返回修改').trigger('click');

    // Undo batch op -> struct-plain reverts to defer, struct-ad keeps 'new' & manual ad cancellation!
    await wrapper.get('[data-test=single-undo-batch-op]').trigger('click');
    expect((wrapper.get('[data-test=admission-item-struct-plain] select').element as HTMLSelectElement).value).toBe('defer');
    expect((wrapper.get('[data-test=admission-item-struct-ad] select').element as HTMLSelectElement).value).toBe('new');
    expect((wrapper.get('[data-test=admission-item-struct-ad] .item-ads input[value="广告.txt"]').element as HTMLInputElement).checked).toBe(false);

    // Clearing all ads when only ad-bearing items are in undo stack clears the undo button cleanly
    wrapper.unmount();
    vi.mocked(api.fetchAdmissionItems).mockResolvedValue({ items: [structAd], total: 1, page: 1, pageSize: 100 });
    const second = await render('?batch=batch-synthetic');
    await second.wrapper.get('[data-test=single-batch-accept-structure]').trigger('click');
    expect(second.wrapper.find('[data-test=single-undo-batch-op]').exists()).toBe(true);
    await second.wrapper.get('[data-test=ads-clear-all]').trigger('click');
    expect(second.wrapper.find('[data-test=single-undo-batch-op]').exists()).toBe(false);
    expect((second.wrapper.get('[data-test=admission-item-struct-ad] .item-ads input[value="广告.txt"]').element as HTMLInputElement).checked).toBe(false);
  });
});
