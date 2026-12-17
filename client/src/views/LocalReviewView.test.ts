import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import LocalReviewView from './LocalReviewView.vue';
import * as api from '../api/local-review';
import { RequestError } from '../api/http';
import { ADMISSION_PIPELINE_UPDATED_EVENT, UPSTREAM_RADAR_UPDATED_EVENT } from '../utils/admission-pipeline-events';
import type { LocalReviewFile, LocalReviewSession } from '../api/local-review';
vi.mock('../api/local-review');
const files:LocalReviewFile[]=[
  {relativePath:'中文 空格/超限.jpg',size:123456,kind:'image',issue:'pixel_limit',allowedActions:['retain_original','quarantine'],suggestedAction:'retain_original'},
  {relativePath:'说明.pdf',size:345,kind:'attachment',issue:'attachment',allowedActions:['retain_attachment'],suggestedAction:'retain_attachment'},
  {relativePath:'明确损坏.jpg',size:0,kind:'image',issue:'damaged',allowedActions:['quarantine'],suggestedAction:'quarantine'},
  {relativePath:'可展示.webp',size:3000,kind:'image',issue:null,allowedActions:[],suggestedAction:null},
  {relativePath:'广告候选.txt',size:45,kind:'other',issue:'advertisement_candidate',allowedActions:['quarantine'],suggestedAction:null}
];
const defaultTarget = { kind: 'admission' as const, planId: 'plan-default', itemKey: 'item-default' };
const defaultEntry = '/local-review?kind=admission&planId=plan-default&itemKey=item-default&creatorId=17';
const session=(status:LocalReviewSession['status']='ready'):LocalReviewSession=>({sessionId:'review-synthetic',creatorId:17,target:defaultTarget,title:'本项中文作品',status,totalFiles:3050,issueCount:4,error:null,result:null,confirmed:!['ready','preparing'].includes(status),choices:[],phase:status,message:'仅当前项目',completedFileActions:0,fileActionCount:0});
const button=(wrapper:ReturnType<typeof mount>,text:string)=>wrapper.findAll('button').find(b=>b.text()===text)!;
async function render(query='&session=review-synthetic',entry=defaultEntry){const router=createRouter({history:createMemoryHistory(),routes:[{path:'/local-review',name:'local-review',component:LocalReviewView},{path:'/archive-catalog',component:{template:'<p>账本</p>'}},{path:'/local-admission/:creatorId',name:'local-admission',component:{template:'<p>接纳</p>'}},{path:'/creator-admission/local',name:'local-admission-workspace',component:{template:'<p>多博主接纳</p>'}}]});await router.push(`${entry}${query}`);const wrapper=mount({components:{RouterView},template:'<RouterView v-slot="{Component,route}"><KeepAlive><component :is="Component" :key="[route.name,route.query.kind,route.query.creatorId,route.query.planId,route.query.itemKey].join()" /></KeepAlive></RouterView>'},{global:{plugins:[router]}});await flushPromises();return {wrapper,router};}
describe('scoped review UI invokes original task instead of asking for JSON',()=>{
  enableAutoUnmount(afterEach);
  beforeEach(()=>{vi.resetAllMocks();localStorage.clear();vi.useRealTimers();vi.mocked(api.fetchLocalReviewTarget).mockResolvedValue({target:defaultTarget,creatorId:17,title:'本项中文作品',eligible:true,reason:'媒体审核暂停',sessionId:null});vi.mocked(api.createLocalReviewSession).mockResolvedValue({sessionId:'review-synthetic',status:'preparing'});vi.mocked(api.fetchLocalReviewSession).mockResolvedValue(session());vi.mocked(api.fetchLocalReviewFiles).mockResolvedValue({items:files,total:104,page:1,limit:50});vi.mocked(api.executeLocalReview).mockResolvedValue(session('submitted'));});
  afterEach(()=>vi.useRealTimers());
  it.each([
    ['inspecting', 'inspecting', '正在检查本项文件'],
    ['preserving_files', 'preserving_files', '正在按确认选择保留或移出文件'],
    ['resuming_original_plan', 'resuming_original_plan', '正在继续原入库计划'],
    ['future_phase', 'future_phase', '状态待核对，请查看技术详情'],
    ['completed', 'Unexpected new warning', '状态待核对，请查看技术详情']
  ])('localizes the main review message for %s and preserves raw evidence',async(phase,message,label)=>{
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session('running'),phase,message});
    const {wrapper}=await render();
    expect(wrapper.get('[data-test=review-phase-message]').text()).toBe(label);
    const technical=wrapper.findAll('details').find(detail=>detail.text().includes('原始消息'))!;
    expect(technical.text()).toContain(phase);
    expect(technical.text()).toContain(message);
    expect(api.executeLocalReview).not.toHaveBeenCalled();
  });
  it('does not present an intended file move as confirmed while preserving its raw action state',async()=>{
    vi.mocked(api.fetchLocalReviewFiles).mockResolvedValue({items:[{...files[0]!,preservedAt:'synthetic/recovery/file.jpg',actionState:'intent'}],total:1,page:1,limit:50});
    const {wrapper}=await render();
    const row=wrapper.get('tbody tr');
    expect(row.text()).toContain('已登记处置，尚未确认完成');
    expect(row.text()).not.toContain('已可恢复保留');
    expect(row.get('details').text()).toContain('intent');
  });
  it.each(['Scoped media indexing did not complete','EACCES: permission denied, open 中文目录/001.jpg'])('shows Chinese review errors and keeps the original %s only in technical details',async(raw)=>{
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session('failed'),error:raw,message:raw});
    vi.mocked(api.fetchLocalReviewFiles).mockRejectedValueOnce(new Error('EIO: unable to read 中文清单'));
    const {wrapper}=await render();
    expect(wrapper.findAll('[data-test=admission-error-message]').every(message=>!message.text().includes(raw)&&!message.text().includes('EIO'))).toBe(true);
    expect(wrapper.findAll('p').filter(paragraph=>!paragraph.element.closest('details')).every(paragraph=>!paragraph.text().includes(raw))).toBe(true);
    expect(wrapper.findAll('[data-test=admission-error-detail]').some(detail=>detail.text().includes(raw))).toBe(true);
    expect(wrapper.findAll('[data-test=admission-error-detail]').some(detail=>detail.text().includes('EIO: unable to read 中文清单'))).toBe(true);
    expect(wrapper.text()).toContain('不能据此认定没有需处理文件');
    expect(api.executeLocalReview).not.toHaveBeenCalled();expect(api.retryLocalReview).not.toHaveBeenCalled();
  });
  it('rejects retired kind=stage3 query without calling the review API and links back to local admission workspace',async()=>{
    const {wrapper}=await render('','/local-review?kind=stage3&jobId=9&creatorId=17');
    expect(wrapper.text()).toContain('请从具体未完成项的“查看并处理”进入');
    expect(wrapper.get('header a').attributes('href')).toBe('/creator-admission/local');
    expect(api.fetchLocalReviewTarget).not.toHaveBeenCalled();
    expect(api.createLocalReviewSession).not.toHaveBeenCalled();
    expect(api.executeLocalReview).not.toHaveBeenCalled();
  });
  it('returns an admission review to its original collection without confusing it with a Costuan job',async()=>{
    const target={kind:'admission' as const,planId:'original-plan',itemKey:'one'};
    vi.mocked(api.fetchLocalReviewTarget).mockResolvedValue({target,creatorId:17,title:'本地作品',eligible:true,reason:'待核对',sessionId:null});
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session(),target});
    const {wrapper}=await render('&session=review-synthetic&collection=original-collection','/local-review?kind=admission&planId=original-plan&itemKey=one&creatorId=17');
    expect(wrapper.get('header a').attributes('href')).toBe('/creator-admission/local?collection=original-collection');
    expect(wrapper.text()).toContain('本地目录接纳原计划审核');expect(api.executeLocalReview).not.toHaveBeenCalled();
  });
  it('preserves unsent review choices when visiting another route and does not consume its query',async()=>{
    const {wrapper,router}=await render();
    await wrapper.findAll('tbody tr')[0]!.get('select').setValue('retain_original');
    const reads=vi.mocked(api.fetchLocalReviewTarget).mock.calls.length;
    await router.push('/creator-admission/local?collection=other');await flushPromises();
    expect(wrapper.text()).toBe('多博主接纳');expect(api.fetchLocalReviewTarget).toHaveBeenCalledTimes(reads);
    await router.push(`${defaultEntry}&session=review-synthetic`);await flushPromises();
    expect(wrapper.findAll('tbody tr')[0]!.get('select').element.value).toBe('retain_original');
    expect(api.fetchLocalReviewTarget).toHaveBeenCalledTimes(reads);expect(api.executeLocalReview).not.toHaveBeenCalled();
  });
  it('stops review polling offscreen and restores current plan progress without repeating a write',async()=>{
    vi.useFakeTimers();vi.mocked(api.fetchLocalReviewSession).mockResolvedValue(session('running'));
    const {wrapper,router}=await render();
    await router.push('/creator-admission/local');await flushPromises();
    const reads=vi.mocked(api.fetchLocalReviewSession).mock.calls.length;
    await vi.advanceTimersByTimeAsync(8000);expect(api.fetchLocalReviewSession).toHaveBeenCalledTimes(reads);
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue(session('completed'));
    await router.push(`${defaultEntry}&session=review-synthetic`);await flushPromises();
    expect(api.fetchLocalReviewSession).toHaveBeenCalledTimes(reads+1);expect(wrapper.text()).toContain('原任务处理完成');
    expect(api.executeLocalReview).not.toHaveBeenCalled();expect(api.retryLocalReview).not.toHaveBeenCalled();
  });
  it('restores a late inspect receipt to the review URL on return without starting a second inspection',async()=>{
    let finish!:(value:{sessionId:string;status:LocalReviewSession['status']})=>void;
    vi.mocked(api.createLocalReviewSession).mockReturnValue(new Promise(resolve=>{finish=resolve;}));
    const entry=`${defaultEntry}&returnTo=%2Flibrary#review`;
    const {wrapper,router}=await render('',entry);await wrapper.get('[data-test=review-inspect]').trigger('click');
    await router.push('/creator-admission/local');await flushPromises();
    finish({sessionId:'review-synthetic',status:'ready'});await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/creator-admission/local');
    await router.push(entry);await flushPromises();
    expect(router.currentRoute.value.query.session).toBe('review-synthetic');expect(wrapper.text()).toContain('审核预览 · 未执行');
    expect(router.currentRoute.value.query.returnTo).toBe('/library');expect(router.currentRoute.value.hash).toBe('#review');
    expect(api.createLocalReviewSession).toHaveBeenCalledTimes(1);expect(api.executeLocalReview).not.toHaveBeenCalled();
  });
  it('does not retain a review execution lock after an explicit HTTP 413 rejection',async()=>{
    vi.mocked(api.executeLocalReview).mockRejectedValueOnce(new RequestError('body too large',413));const {wrapper}=await render();await wrapper.findAll('tbody tr')[0]!.get('select').setValue('retain_original');await wrapper.get('[data-test=review-confirm]').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=review-execute]').trigger('click');await flushPromises();expect(wrapper.text()).toContain('本项确认内容超过上限，服务端未接受');expect(wrapper.text()).not.toContain('提交回执未确认');expect([...Array(localStorage.length)].map((_,index)=>localStorage.key(index)).some(key=>key?.endsWith(':pending'))).toBe(false);expect(wrapper.findAll('tbody tr')[0]!.get('select').attributes('disabled')).toBeUndefined();expect(api.executeLocalReview).toHaveBeenCalledTimes(1);
  });
  it('returns an admission review to its exact saved batch so a collection child resolves back to the collection',async()=>{
    const target={kind:'admission' as const,planId:'saved plan',itemKey:'item-one'};
    vi.mocked(api.fetchLocalReviewTarget).mockResolvedValue({target,creatorId:17,title:'原目录',eligible:true,reason:null,sessionId:null});
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session(),target});
    const {wrapper}=await render('&session=review-synthetic','/local-review?kind=admission&planId=saved%20plan&itemKey=item-one&creatorId=17');
    const links=wrapper.findAll('a').filter(link=>['返回原工作区','暂缓，保留原任务'].includes(link.text()));expect(links).toHaveLength(2);
    for(const link of links)expect(link.attributes('href')).toBe('/local-admission/17?batch=saved+plan');
    expect(api.executeLocalReview).not.toHaveBeenCalled();
  });
  it('initially checks eligibility only; an explicit action starts scoped inspection, not recovery',async()=>{const {wrapper}=await render('');expect(api.fetchLocalReviewTarget).toHaveBeenCalledWith(defaultTarget,17);expect(api.createLocalReviewSession).not.toHaveBeenCalled();expect(api.executeLocalReview).not.toHaveBeenCalled();await wrapper.get('[data-test=review-inspect]').trigger('click');await flushPromises();expect(api.createLocalReviewSession).toHaveBeenCalledWith(defaultTarget,17,expect.any(String));expect(api.fetchLocalReviewFiles).toHaveBeenCalledWith('review-synthetic',1,true);expect(api.executeLocalReview).not.toHaveBeenCalled();});
  it('shows unsupported original-task conditions and offers no generic approval or inspection',async()=>{vi.mocked(api.fetchLocalReviewTarget).mockResolvedValue({target:defaultTarget,creatorId:17,title:'已完成作品',eligible:false,reason:'当前任务已经完成，不支持修改已完成文件',sessionId:null});const {wrapper}=await render('');expect(wrapper.text()).toContain('不支持修改已完成文件');expect(wrapper.find('[data-test=review-inspect]').exists()).toBe(false);expect(api.createLocalReviewSession).not.toHaveBeenCalled();});
  it('keeps every suggestion unapproved, excludes normal WebP and requires separate recovery-move approval',async()=>{const {wrapper}=await render();expect(wrapper.text()).toContain('保留原件后不作为普通图片展示');expect(wrapper.text()).toContain('附件保留，不计入图片数');const rows=wrapper.findAll('tbody tr');expect(rows[3]?.find('select').exists()).toBe(false);await rows[0]!.get('select').setValue('retain_original');await rows[1]!.get('select').setValue('retain_attachment');await rows[2]!.get('select').setValue('quarantine');await wrapper.get('[data-test=review-confirm]').trigger('click');const dialog=wrapper.get('[role=dialog]');await dialog.findAll('input')[0]!.setValue(true);expect(dialog.get('[data-test=review-execute]').attributes('disabled')).toBeDefined();await dialog.findAll('input')[1]!.setValue(true);await dialog.get('[data-test=review-execute]').trigger('click');await flushPromises();expect(api.executeLocalReview).toHaveBeenCalledTimes(1);const payload=vi.mocked(api.executeLocalReview).mock.calls[0]![1];expect(payload.choices).toEqual([{relativePath:'中文 空格/超限.jpg',action:'retain_original',reason:'pixel_limit'},{relativePath:'说明.pdf',action:'retain_attachment',reason:'attachment'},{relativePath:'明确损坏.jpg',action:'quarantine',reason:'damaged'}]);expect(payload.quarantineConfirmed).toBe(true);expect(payload.choices.some(choice=>choice.relativePath==='广告候选.txt')).toBe(false);});
  it('paginates files on demand while keeping choices from another page',async()=>{const {wrapper}=await render();await wrapper.findAll('tbody tr')[0]!.get('select').setValue('retain_original');vi.mocked(api.fetchLocalReviewFiles).mockResolvedValue({items:[{...files[2]!,relativePath:'第二页.jpg'}],total:104,page:2,limit:50});await button(wrapper,'下一页文件').trigger('click');await flushPromises();expect(api.fetchLocalReviewFiles).toHaveBeenLastCalledWith('review-synthetic',2,true);await wrapper.get('tbody select').setValue('quarantine');expect(wrapper.text()).toContain('本次已选择 2 个文件');expect(wrapper.findAll('tbody tr')).toHaveLength(1);});
  it('restores the exact immutable execution choices and request key after response loss',async()=>{vi.mocked(api.executeLocalReview).mockRejectedValueOnce(new Error('response lost'));const {wrapper}=await render();await wrapper.findAll('tbody tr')[0]!.get('select').setValue('retain_original');await wrapper.get('[data-test=review-confirm]').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=review-execute]').trigger('click');await flushPromises();const original=JSON.parse(JSON.stringify(vi.mocked(api.executeLocalReview).mock.calls[0]![1]));wrapper.unmount();const returned=await render();expect(returned.wrapper.text()).toContain('提交回执未确认');await returned.wrapper.get('[data-test=review-confirm]').trigger('click');await returned.wrapper.get('[role=dialog] input').setValue(true);await returned.wrapper.get('[data-test=review-execute]').trigger('click');await flushPromises();expect(vi.mocked(api.executeLocalReview).mock.calls[1]![1]).toEqual(original);});
  it('stops polling after completion and does not replay confirmed choices',async()=>{vi.useFakeTimers();vi.mocked(api.fetchLocalReviewSession).mockResolvedValueOnce(session('running')).mockResolvedValue(session('completed'));const {wrapper}=await render();await vi.advanceTimersByTimeAsync(2500);await flushPromises();expect(wrapper.text()).toContain('原任务处理完成');const calls=vi.mocked(api.fetchLocalReviewSession).mock.calls.length;await vi.advanceTimersByTimeAsync(15000);expect(api.fetchLocalReviewSession).toHaveBeenCalledTimes(calls);expect(api.executeLocalReview).not.toHaveBeenCalled();expect(api.retryLocalReview).not.toHaveBeenCalled();});
  it('stops active polling on unmount and refuses a session belonging to another creator',async()=>{vi.useFakeTimers();vi.mocked(api.fetchLocalReviewSession).mockResolvedValue(session('running'));const {wrapper}=await render();wrapper.unmount();await vi.advanceTimersByTimeAsync(10000);expect(api.fetchLocalReviewSession).toHaveBeenCalledTimes(1);vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session(),creatorId:88});const returned=await render();expect(returned.wrapper.text()).toContain('不属于当前博主');expect(returned.wrapper.find('[data-test=review-confirm]').exists()).toBe(false);});
  it('does not mix one task title with another same-creator task review session',async()=>{vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session(),target:{kind:'admission',planId:'other-plan',itemKey:'other-item'}});const {wrapper}=await render();expect(wrapper.text()).toContain('不属于当前选择的任务');expect(wrapper.find('[data-test=review-confirm]').exists()).toBe(false);expect(api.fetchLocalReviewFiles).not.toHaveBeenCalled();});
  it('permits ordinary supported WebP to continue without inventing an exceptional approval',async()=>{vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session(),issueCount:0});vi.mocked(api.fetchLocalReviewFiles).mockResolvedValue({items:[],total:0,page:1,limit:50});const {wrapper}=await render();expect(wrapper.get('[data-test=review-confirm]').attributes('disabled')).toBeUndefined();await wrapper.get('[data-test=review-confirm]').trigger('click');await wrapper.get('[role=dialog] input').setValue(true);await wrapper.get('[data-test=review-execute]').trigger('click');await flushPromises();expect(vi.mocked(api.executeLocalReview).mock.calls[0]![1].choices).toEqual([]);});
  it('offers explicit original-session retry if evidence inspection was interrupted before any confirmation',async()=>{vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session('interrupted'),confirmed:false});vi.mocked(api.retryLocalReview).mockResolvedValue(session('preparing'));const {wrapper}=await render();await button(wrapper,'查看并重试原处置与恢复').trigger('click');await button(wrapper,'确认重试这个原操作').trigger('click');await flushPromises();expect(api.retryLocalReview).toHaveBeenCalledWith('review-synthetic',expect.any(String));expect(api.createLocalReviewSession).not.toHaveBeenCalled();expect(api.executeLocalReview).not.toHaveBeenCalled();});
  it('shows persisted indexed-media counts separately from retained originals and attachments',async()=>{
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session('completed'),result:{completed:true,message:'原任务完成',planId:'plan-default',summary:{images:2,videos:1,retainedOriginals:1,retainedAttachments:3,quarantined:1}}});
    const {wrapper}=await render();const result=wrapper.get('[aria-label="实际媒体与保留文件结果"]');
    expect(result.text()).toContain('图库展示：2 张图片 · 1 个视频');expect(result.text()).toContain('1 个未支持原件 · 3 个附件');expect(result.text()).toContain('可恢复移出 1 个明确文件');expect(result.text()).toContain('不计入上述展示媒体');expect(api.executeLocalReview).not.toHaveBeenCalled();
  });

  it('distinguishes an unread failed file list from an empty issue filter and preserves exact choices on reread',async()=>{
    vi.mocked(api.fetchLocalReviewFiles).mockRejectedValueOnce(new Error('清单读取失败'));
    const {wrapper}=await render();
    expect(wrapper.text()).toContain('不能据此认定没有需处理文件');
    expect(wrapper.get('[data-test=review-confirm]').attributes('disabled')).toBeDefined();
    expect(wrapper.text()).not.toContain('当前筛选没有需要处理的文件');
    await button(wrapper,'重新读取文件清单').trigger('click');await flushPromises();
    await wrapper.findAll('tbody tr')[0]!.get('select').setValue('retain_original');
    vi.mocked(api.fetchLocalReviewFiles).mockResolvedValueOnce({items:[],total:0,page:1,limit:50});
    await wrapper.get('.check input').setValue(false);await flushPromises();
    expect(wrapper.text()).toContain('本项未返回文件记录');expect(wrapper.text()).toContain('本次已选择 1 个文件');
    expect(api.executeLocalReview).not.toHaveBeenCalled();
  });

  it('retains an undecodable image only after explicit selection with its actual reason, and restores that exact request',async()=>{
    const undecodable:LocalReviewFile={relativePath:'尚无法解码.jpg',size:321,kind:'image',issue:'decode_failed',allowedActions:['retain_original','quarantine'],suggestedAction:'retain_original'};
    vi.mocked(api.fetchLocalReviewFiles).mockResolvedValue({items:[undecodable,files[2]!],total:2,page:1,limit:50});
    vi.mocked(api.executeLocalReview).mockRejectedValueOnce(new Error('response lost'));
    const {wrapper}=await render();const rows=wrapper.findAll('tbody tr');
    expect(rows[0]!.get('select').element.value).toBe('');
    expect(rows[0]!.text()).toContain('无法解码不等于已经确认损坏');
    expect(rows[1]!.findAll('option').some(option=>option.attributes('value')==='retain_original')).toBe(false);
    await rows[0]!.get('select').setValue('retain_original');await wrapper.get('[data-test=review-confirm]').trigger('click');
    const dialog=wrapper.get('[role=dialog]');expect(dialog.text()).toContain('保留原文件，不作为图片展示');expect(dialog.text()).toContain('随作品永久删除');
    await dialog.get('input').setValue(true);await dialog.get('[data-test=review-execute]').trigger('click');await flushPromises();
    const original=vi.mocked(api.executeLocalReview).mock.calls[0]![1];
    expect(original.choices).toEqual([{relativePath:undecodable.relativePath,action:'retain_original',reason:'decode_failed'}]);
    expect(original.quarantineConfirmed).toBe(false);
    wrapper.unmount();const returned=await render();expect(returned.wrapper.text()).toContain('提交回执未确认');
    await returned.wrapper.get('[data-test=review-confirm]').trigger('click');await returned.wrapper.get('[role=dialog] input').setValue(true);await returned.wrapper.get('[data-test=review-execute]').trigger('click');await flushPromises();
    expect(vi.mocked(api.executeLocalReview).mock.calls[1]![1]).toEqual(original);
  });

  it('blocks an outdated preview and clears prior choices only after explicit refresh succeeds, then polls the new files',async()=>{
    vi.useFakeTimers();const {wrapper}=await render();
    await wrapper.findAll('tbody tr')[0]!.get('select').setValue('retain_original');
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session(),previewNeedsRefresh:true});
    await button(wrapper,'读取最新状态').trigger('click');await flushPromises();
    expect(wrapper.get('[data-test=review-confirm]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('tbody select').attributes('disabled')).toBeDefined();expect(api.refreshLocalReviewSession).not.toHaveBeenCalled();
    vi.mocked(api.refreshLocalReviewSession).mockResolvedValue({...session('preparing'),previewNeedsRefresh:false});
    await wrapper.get('[data-test=review-refresh]').trigger('click');await flushPromises();
    expect(api.refreshLocalReviewSession).toHaveBeenCalledWith('review-synthetic',expect.any(String));
    expect(wrapper.find('tbody').exists()).toBe(false);
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session(),previewNeedsRefresh:false});
    await vi.advanceTimersByTimeAsync(2500);await flushPromises();
    expect(wrapper.text()).toContain('本次已选择 0 个文件');expect(wrapper.get('tbody select').element.value).toBe('');
    expect(api.fetchLocalReviewFiles).toHaveBeenCalledTimes(2);expect(api.executeLocalReview).not.toHaveBeenCalled();
  });

  it('keeps choices on a rejected refresh without permitting stale submission',async()=>{
    const {wrapper}=await render();await wrapper.get('tbody select').setValue('retain_original');
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session(),previewNeedsRefresh:true});
    await button(wrapper,'读取最新状态').trigger('click');await flushPromises();
    vi.mocked(api.refreshLocalReviewSession).mockRejectedValue(new RequestError('当前原计划正在执行',409));
    await wrapper.get('[data-test=review-refresh]').trigger('click');await flushPromises();
    expect(wrapper.text()).toContain('当前原计划正在执行');expect(wrapper.text()).toContain('本次已选择 1 个文件');
    expect(wrapper.get('[data-test=review-confirm]').attributes('disabled')).toBeDefined();expect(api.executeLocalReview).not.toHaveBeenCalled();
  });

  it('reconciles an accepted refresh after its response was lost and does not reuse the old selection',async()=>{
    const {wrapper}=await render();await wrapper.get('tbody select').setValue('retain_original');
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session(),previewNeedsRefresh:true});
    await button(wrapper,'读取最新状态').trigger('click');await flushPromises();
    vi.mocked(api.refreshLocalReviewSession).mockRejectedValue(new Error('refresh response lost'));
    await wrapper.get('[data-test=review-refresh]').trigger('click');await flushPromises();
    expect(wrapper.text()).toContain('本次已选择 1 个文件');
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session(),previewNeedsRefresh:false});
    await button(wrapper,'读取最新状态').trigger('click');await flushPromises();
    expect(wrapper.text()).toContain('本次已选择 0 个文件');expect(wrapper.get('tbody select').element.value).toBe('');
    expect(api.fetchLocalReviewFiles).toHaveBeenCalledTimes(2);expect(api.refreshLocalReviewSession).toHaveBeenCalledTimes(1);expect(api.executeLocalReview).not.toHaveBeenCalled();
  });

  it('shows whole-plan continuation and exact pending counts in both the admission page and final confirmation',async()=>{
    const target={kind:'admission' as const,planId:'original-plan',itemKey:'one'};
    vi.mocked(api.fetchLocalReviewTarget).mockResolvedValue({target,creatorId:17,title:'本地作品',eligible:true,reason:null,sessionId:null});
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({...session(),target,continuation:{totalItems:19,completedItems:7,pendingItems:12}});
    const {wrapper}=await render('&session=review-synthetic','/local-review?kind=admission&planId=original-plan&itemKey=one&creatorId=17');
    expect(wrapper.get('header').text()).toContain('继续整个原计划的待完成项');
    expect(wrapper.get('[data-test=review-continuation]').text()).toContain('已完成 7 项，待继续 12 项（包含当前项）');
    await wrapper.get('[data-test=review-confirm]').trigger('click');const dialog=wrapper.get('[role=dialog]');
    expect(dialog.text()).toContain('文件处置只针对本项所选文件');expect(dialog.text()).toContain('继续整个原计划的待完成项');
    expect(dialog.text()).toContain('已完成 7 项，待继续 12 项（包含当前项）');expect(api.executeLocalReview).not.toHaveBeenCalled();
  });

  it('Phase 2: broadcasts admission pipeline and legacy radar events when review session transitions to completed', async () => {
    const pipelineSpy = vi.fn();
    const legacyRadarSpy = vi.fn();
    window.addEventListener(ADMISSION_PIPELINE_UPDATED_EVENT, pipelineSpy);
    window.addEventListener(UPSTREAM_RADAR_UPDATED_EVENT, legacyRadarSpy);
    try {
      vi.mocked(api.fetchLocalReviewSession)
        .mockResolvedValueOnce(session('running'))
        .mockResolvedValueOnce(session('completed'));
      const { wrapper } = await render();
      await button(wrapper, '读取最新状态').trigger('click');
      await flushPromises();
      expect(pipelineSpy).toHaveBeenCalledTimes(1);
      expect(legacyRadarSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(ADMISSION_PIPELINE_UPDATED_EVENT, pipelineSpy);
      window.removeEventListener(UPSTREAM_RADAR_UPDATED_EVENT, legacyRadarSpy);
    }
  });

  it('Governance Stage 1: renders missing approvedAds confirmation gate and allows refreshing zero-side-effect failed sessions', async () => {
    const admissionTarget = { kind: 'admission' as const, planId: 'plan-d01-synth', itemKey: 'item-1' };
    vi.mocked(api.fetchLocalReviewTarget).mockResolvedValue({
      target: admissionTarget,
      creatorId: 17,
      title: '本项中文作品',
      eligible: true,
      reason: null,
      sessionId: 'review-synthetic'
    });
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({
      ...session('ready'),
      target: admissionTarget,
      canRefresh: true,
      inputRootMissing: true,
      missingApprovedAds: [
        { relativePath: '492.jpg', size: 1200, kind: 'image' },
        { relativePath: 'readme-ad.txt', size: 120, kind: 'other' }
      ],
      acknowledgedMissingApprovedAds: []
    });

    const admissionRoute = '/local-review?kind=admission&planId=plan-d01-synth&itemKey=item-1&creatorId=17';
    const { wrapper } = await render('&session=review-synthetic', admissionRoute);
    const missingPanel = wrapper.get('[data-test=review-missing-approved-ads]');
    expect(missingPanel.text()).toContain('492.jpg');
    expect(missingPanel.text()).toContain('readme-ad.txt');

    await wrapper.get('[data-test=review-confirm]').trigger('click');
    const dialog = wrapper.get('[role=dialog]');
    const executeBtn = dialog.get('[data-test=review-execute]');
    // Ticking only the main checkbox leaves execute disabled until missing-approved-ads checkbox is also ticked!
    const checkboxes = dialog.findAll('input[type=checkbox]');
    expect(checkboxes.length).toBeGreaterThanOrEqual(2);
    await checkboxes[0]!.setValue(true);
    expect(executeBtn.attributes('disabled')).toBeDefined();

    await dialog.get('[data-test=review-confirm-missing-ads]').setValue(true);
    expect(executeBtn.attributes('disabled')).toBeUndefined();
    await executeBtn.trigger('click');
    await flushPromises();

    expect(api.executeLocalReview).toHaveBeenCalledWith(
      'review-synthetic',
      expect.objectContaining({
        missingApprovedAdsConfirmed: true,
        acknowledgedMissingApprovedAds: ['492.jpg', 'readme-ad.txt']
      })
    );
    wrapper.unmount();

    // Zero-side-effect failed session (canRefresh: true) offers "重新检查并重新选择" and calls refreshLocalReviewSession.
    vi.mocked(api.fetchLocalReviewSession).mockResolvedValue({
      ...session('failed'),
      target: admissionTarget,
      confirmed: true,
      canRefresh: true,
      error: '目标目录核对未通过，未移动任何文件'
    });
    vi.mocked(api.refreshLocalReviewSession).mockResolvedValue({ ...session('preparing'), target: admissionTarget });
    const failedView = await render('&session=review-synthetic', admissionRoute);
    await failedView.wrapper.get('[data-test=review-refresh-failed]').trigger('click');
    await flushPromises();
    expect(api.refreshLocalReviewSession).toHaveBeenCalledWith('review-synthetic', expect.any(String));
    failedView.wrapper.unmount();
  });

  it('P2-8: resets confirmation checkboxes and note when switching to a different review target route', async () => {
    const targetA = { kind: 'admission' as const, planId: 'plan-a', itemKey: 'item-a' };
    const targetB = { kind: 'admission' as const, planId: 'plan-b', itemKey: 'item-b' };
    vi.mocked(api.fetchLocalReviewTarget).mockImplementation(async (t) => ({
      target: t,
      creatorId: 17,
      title: t.kind === 'admission' ? t.planId : 'job',
      eligible: true,
      reason: null,
      sessionId: t.kind === 'admission' && t.planId === 'plan-a' ? 'sess-a' : 'sess-b'
    }));
    vi.mocked(api.fetchLocalReviewSession).mockImplementation(async (sid) => ({
      ...session('ready'),
      sessionId: sid,
      target: sid === 'sess-a' ? targetA : targetB,
      canRefresh: true,
      missingApprovedAds: [{ relativePath: '492.jpg', size: 1200, kind: 'image' }],
      acknowledgedMissingApprovedAds: []
    }));

    const { wrapper, router } = await render(
      '&session=sess-a',
      '/local-review?kind=admission&planId=plan-a&itemKey=item-a&creatorId=17'
    );
    await wrapper.get('textarea').setValue('target A note');
    await wrapper.get('[data-test=review-confirm]').trigger('click');
    const dialogA = wrapper.get('[role=dialog]');
    await dialogA.findAll('input[type=checkbox]')[0]!.setValue(true);
    await dialogA.get('[data-test=review-confirm-missing-ads]').setValue(true);
    expect(dialogA.get('[data-test=review-execute]').attributes('disabled')).toBeUndefined();

    // Navigate to target B -> all confirmation checkboxes and note MUST reset!
    await router.push('/local-review?kind=admission&planId=plan-b&itemKey=item-b&creatorId=17');
    await flushPromises();
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('');

    await wrapper.get('[data-test=review-confirm]').trigger('click');
    const dialogB = wrapper.get('[role=dialog]');
    expect(dialogB.get('[data-test=review-execute]').attributes('disabled')).toBeDefined();
    wrapper.unmount();
  });
});
