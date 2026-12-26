import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import AdmissionItemEditor from './AdmissionItemEditor.vue';
import { admissionAction } from '../utils/admission-ui';
import type { AdmissionItem, AdmissionWork } from '../types/local-admission';

const work:AdmissionWork={workId:7,title:'Moon RED.Ver',catalogNo:'002',images:10,videos:0,thumbnailUrl:null,primaryLocalWorkId:11,localState:'indexed',originalDirectories:['Archive Moon RED.Ver'],sources:[],matchEvidence:{level:'similar',reasons:['标题有版本差异，仅作候选']}};
const item:AdmissionItem={key:'review',sourceRelativePath:'Moon',targetPath:'gallery/Moon',displayTitle:'Moon',group:'C',state:'preview',summary:{images:10,videos:0,other:0,bytes:100},candidates:[work],conflicts:[],ads:[],reviewIssues:['title_similar']};
const render=(value:AdmissionItem=item,locked=false)=>mount(AdmissionItemEditor,{props:{item:value,creatorId:1,peers:[],locked,acceptExistingVersion:true,modelValue:admissionAction(value,'defer')}});

describe('admission candidate review evidence',()=>{
  it.each(['No supported media found; nothing admitted','Failed to preview: No supported media found; nothing admitted'])('shows the historical draft conflict %s in Chinese with raw English only in technical details',raw=>{
    const wrapper=render({...item,group:'D',reviewIssues:['read_error'],conflicts:[raw,'target exists','目录身份需要核对'],summary:{images:0,videos:0,other:1,bytes:100}});
    expect(wrapper.get('[data-test=admission-error-message]').text()).toBe('目录中未找到支持入库的图片或视频，请核对文件格式');
    const detail=wrapper.get('[data-test=admission-error-detail]');
    expect(detail.text()).toContain(raw);expect(detail.attributes('open')).toBeUndefined();
    const main=wrapper.element.cloneNode(true) as HTMLElement;
    main.querySelectorAll('details').forEach(details=>details.remove());
    expect(main.textContent).toContain('目录中未找到支持入库的图片或视频，请核对文件格式');
    expect(main.textContent).not.toContain(raw);
    expect(wrapper.findAll('.warning').map(warning=>warning.text())).toEqual(['目标路径已占用，不能覆盖；请核对现有目录，不要仅靠改名消除提示。','目录身份需要核对']);
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    wrapper.unmount();
  });

  it('shows batch peers while deferred without selecting a relation, and permits independent manual handling',async()=>{
    const wrapper=render({...item,candidates:[],reviewIssues:['batch_candidate'],peerCandidates:[{sourceRelativePath:'Studio Series-123 V2',reasons:['同系列标记，仅供核对']}],peerCandidatesTruncated:true});
    expect(wrapper.text()).toContain('本批还有相关目录');
    expect(wrapper.text()).toContain('Studio Series-123 V2');
    expect(wrapper.text()).toContain('同系列标记，仅供核对');
    expect(wrapper.text()).toContain('本批候选超过展示上限');
    expect(wrapper.text()).toContain('希望保留两份');
    expect(wrapper.get('select').element.value).toBe('defer');
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    await wrapper.get('select').setValue('new');
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toMatchObject({action:'new',selectionOrigin:'manual',primary:false,acceptSourceIds:[]});
    wrapper.unmount();
  });
  it('shows similar evidence while deferred and only selects an existing Work after an explicit click',async()=>{
    const wrapper=render();
    expect(wrapper.get('select').element.value).toBe('defer');
    expect(wrapper.text()).toContain('标题有版本差异，仅作候选');
    expect(wrapper.text()).toContain('Archive Moon RED.Ver');
    expect(wrapper.text()).toContain('未比较媒体内容');
    expect(wrapper.text()).toContain('外站 NO 不作为作品身份');
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    await wrapper.get('[data-work-candidate="7"] button').trigger('click');
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toMatchObject({action:'existing',workId:7,primary:false,acceptSourceIds:[],selectionOrigin:'manual'});
    expect(wrapper.emitted('select-work')?.[0]?.[0]).toEqual(work);
    wrapper.unmount();
  });
  it('allows an explicit same-title independent work and keeps a locked decision untouched',async()=>{
    const exact={...item,group:'B' as const,candidates:[{...work,matchEvidence:{level:'exact' as const,reasons:['展示标题精确一致']}}],reviewIssues:['title_exact' as const]};
    const wrapper=render(exact);
    expect(wrapper.text()).toContain('标题精确命中，不代表内容相同');
    await wrapper.get('select').setValue('new');
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toMatchObject({action:'new',displayTitle:'Moon'});
    wrapper.unmount();
    const locked=render(exact,true);
    await locked.get('[data-work-candidate="7"] button').trigger('click');
    expect(locked.emitted('update:modelValue')).toBeUndefined();locked.unmount();
  });
  it('distinguishes multiple matches, occupied targets, structure and partial candidate lists',()=>{
    const wrapper=render({...item,group:'D',reviewIssues:['multiple_candidates','target_conflict','structure'],candidatesTruncated:true,conflicts:['target exists'],structureWarnings:['多个媒体分支']});
    for(const text of ['存在多个已有作品候选','目标路径已占用，不会覆盖','目录结构需要核对','候选超过展示上限','多个媒体分支'])expect(wrapper.text()).toContain(text);
    expect(wrapper.text()).not.toContain('target exists');wrapper.unmount();
  });
  it('does not invent match strength for old drafts or assert that no match proves a new work',()=>{
    const old=render({...item,reviewIssues:undefined,candidates:[{...work,matchEvidence:undefined}]});
    expect(old.text()).toContain('历史候选，依据需重新核对');old.unmount();
    const unmatched=render({...item,group:'A',candidates:[],reviewIssues:[]});
    expect(unmatched.text()).toContain('不等于已证明从未收录');unmatched.unmount();
  });

  it('PR-A A2/A4: renders net ad-excluded counts, candidate cover with error fallback, count delta, and structure breakdown without .warning class',async()=>{
    const candidateWithCover:AdmissionWork={...work,workId:19,catalogNo:12,images:20,videos:1,bytes:2048*1024,thumbnailUrl:'/thumbnails/sample-cover.webp?v=0123456789abcdef01234567'};
    const structuredItem:AdmissionItem={
      ...item,
      key:'pr-a-struct',
      group:'D',
      summary:{images:23,videos:1,other:1,bytes:3072*1024,netImages:20,adImages:3,adOther:1,netBytes:2900*1024},
      ads:[
        {relativePath:'ad-1.jpg',size:60*1024,automatic:true},
        {relativePath:'ad-2.jpg',size:60*1024,automatic:true},
        {relativePath:'ad-3.jpg',size:52*1024,automatic:true},
        {relativePath:'note.txt',size:100}
      ],
      candidates:[candidateWithCover],
      structureSummary:{
        layout:'multi_branch',
        root:{images:2,adImages:1,videos:0,other:0,archives:0,bytes:200*1024},
        branches:[
          {name:'Part1',images:10,adImages:1,videos:0,other:0,archives:0,bytes:1000*1024,maxDepth:1,nestedSubdirs:0},
          {name:'Part2',images:8,adImages:1,videos:0,other:0,archives:0,bytes:800*1024,maxDepth:1,nestedSubdirs:0},
          {name:'V',images:0,adImages:0,videos:1,other:0,archives:0,bytes:500*1024,maxDepth:1,nestedSubdirs:0},
          {name:'Bonus',images:0,adImages:0,videos:0,other:1,archives:0,bytes:100*1024,maxDepth:1,nestedSubdirs:0},
          {name:'Extra5',images:0,adImages:0,videos:0,other:0,archives:1,bytes:400*1024,maxDepth:1,nestedSubdirs:0}
        ],
        totalBranches:5,
        maxDepth:1,
        nestedArchiveCount:1
      }
    };
    const wrapper=render(structuredItem);
    expect(wrapper.get('[data-test=item-media-summary]').text()).toContain('20 图 · 1 视频');
    expect(wrapper.get('[data-test=item-ad-count-note]').text()).toContain('已扣除 3 张广告图（总 23 图）');
    expect(wrapper.get('[data-test=item-ads-readonly]').text()).toContain('检测到 4 个广告 / 附件候选');

    const breakdown=wrapper.get('[data-test=structure-breakdown]');
    expect(breakdown.classes()).not.toContain('warning');
    expect(breakdown.text()).toContain('多分支媒体子目录');
    expect(breakdown.text()).toContain('含 1 个未解压压缩包');
    expect(wrapper.find('[data-test=structure-branch-Part1]').exists()).toBe(true);
    expect(wrapper.find('[data-test=structure-branch-Extra5]').exists()).toBe(false);
    expect(wrapper.get('[data-test=structure-more]').text()).toContain('Extra5');
    expect(wrapper.get('[data-test=structure-more]').findAll('input')).toHaveLength(0);

    const candRow=wrapper.get('[data-work-candidate="19"]');
    expect(candRow.text()).toContain('NO.012');
    expect(candRow.get('[data-test=candidate-count-compare]').text()).toBe('与登记数量一致');
    expect(wrapper.text()).toContain('登记容量可能含附件');
    expect(wrapper.text()).toContain('与图库可见数量可能不同');
    expect(wrapper.text()).toContain('未比较媒体内容');
    const coverImg=candRow.get('img.candidate-cover');
    expect(coverImg.attributes('src')).toBe('/thumbnails/sample-cover.webp?v=0123456789abcdef01234567');
    await coverImg.trigger('error');
    expect(candRow.find('img.candidate-cover').exists()).toBe(false);
    expect(candRow.get('.candidate-cover-fallback').text()).toBe('无封面');
    wrapper.unmount();
  });

  it('uses the same net and total sizes on the item, waiting comparison and peer row without changing the decision', async () => {
    const mib = 1024 ** 2;
    const cover = { relativePath: '001.jpg', branch: null, size: 2048, url: '/preview-001.jpg' };
    const peer: AdmissionItem = {
      ...item, key: 'peer', sourceRelativePath: 'Moon alternate',
      summary: { images: 10, videos: 0, other: 1, bytes: 3 * mib, netBytes: 2 * mib, adOther: 1 },
      ads: [{ relativePath: 'promo.txt', size: mib }]
    };
    const pending: AdmissionItem = {
      ...item,
      summary: { images: 10, videos: 0, other: 1, bytes: 3 * mib },
      ads: [{ relativePath: 'readme.txt', size: 2 * mib }],
      previewSamples: { cover, rootSamples: [cover], branchSamples: {}, totalSampled: 1 },
      peerCandidates: [{ sourceRelativePath: peer.sourceRelativePath, reasons: ['同系列'] }]
    };
    const wrapper = render(pending);
    await wrapper.setProps({ peers: [{ item: peer, action: admissionAction(peer, 'defer') }] });
    const label = '扣除广告及附件候选后 1.00 MiB（总 3.00 MiB）';
    expect(wrapper.get('[data-test=item-media-summary]').text()).toContain(label);
    expect(wrapper.find('[data-test=waiting-vs-candidate-strip]').exists()).toBe(false);
    await wrapper.get('[data-test=waiting-samples-toggle]').trigger('click');
    expect(wrapper.get('[data-test=waiting-vs-candidate-strip]').text()).toContain(label);
    const comparison = wrapper.get('[data-test=peer-metrics]').text();
    expect(comparison).toContain('扣除广告及附件候选后 2.00 MiB（总 3.00 MiB）');
    expect(comparison).toContain('净媒体数一致（体积不同）');
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    expect(wrapper.emitted('select-work')).toBeUndefined();
    wrapper.unmount();
  });

  it.each([
    { bytes: 2 * 1024 ** 2, size: 800, total: '2.00 MiB', deduction: '800 B' },
    { bytes: 2 * 1024 ** 3, size: 2 * 1024 ** 2, total: '2.00 GiB', deduction: '2.00 MiB' }
  ])('shows the preview deduction when both sizes round to $total, independent of approval', async ({ bytes, size, total, deduction }) => {
    const pending: AdmissionItem = {
      ...item, summary: { images: 10, videos: 0, other: 1, bytes, netBytes: bytes - size },
      ads: [{ relativePath: 'readme.txt', size }]
    };
    const wrapper = render(pending);
    const label = `总 ${total} · 广告及附件候选 ${deduction}`;
    const metrics = wrapper.get('[data-test=item-media-summary]');
    expect(metrics.text()).toContain(label);
    const model = admissionAction(pending, 'new');
    await wrapper.setProps({ modelValue: model });
    expect(metrics.text()).toContain(label);
    await wrapper.get('.item-ad-entry input[type=checkbox]').setValue(false);
    expect(model.approvedAds).toEqual([]);
    expect(metrics.text()).toContain(label);
    expect(metrics.text().split(total)).toHaveLength(2);
    wrapper.unmount();
  });

  it('keeps a zero net size distinct from the original total', () => {
    const wrapper = render({
      ...item, summary: { images: 1, videos: 0, other: 0, bytes: 8192, adImages: 1, netImages: 0, netBytes: 0 },
      ads: [{ relativePath: 'promo.jpg', size: 8192, automatic: true }]
    });
    expect(wrapper.get('[data-test=item-media-summary]').text()).toContain('扣除广告及附件候选后 0 B（总 8192 B）');
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    wrapper.unmount();
  });

  it('PR-A A3: renders live peer metrics, emits keep-skip-peers / focus-peer, and emits change on primary/reason edits',async()=>{
    const peerItem:AdmissionItem={...item,key:'peer-2',sourceRelativePath:'002 Sample Duplicate',summary:{images:20,videos:1,other:0,bytes:200_000,netImages:20,adImages:0,netBytes:200_000},candidates:[]};
    const mainItem:AdmissionItem={...item,key:'peer-1',sourceRelativePath:'001 Sample',summary:{images:20,videos:1,other:0,bytes:200_000,netImages:20,adImages:0,netBytes:200_000},candidates:[],reviewIssues:['batch_candidate'],peerCandidates:[{sourceRelativePath:'002 Sample Duplicate',reasons:['核心标题一致']}]};
    const peerAction=admissionAction(peerItem,'new');
    const model=admissionAction(mainItem,'defer');
    const wrapper=mount(AdmissionItemEditor,{props:{item:mainItem,creatorId:1,peers:[{item:mainItem,action:model},{item:peerItem,action:peerAction}],locked:false,acceptExistingVersion:true,modelValue:model}});

    expect(wrapper.get('[data-test=peer-live-status]').text()).toBe('新独立作品');
    expect(wrapper.get('[data-test=peer-metrics]').text()).toContain('净媒体数与体积一致');
    await wrapper.get('[data-test=keep-this-skip-peers]').trigger('click');
    expect(wrapper.emitted('keep-skip-peers')?.[0]).toEqual(['peer-1']);
    await wrapper.get('[data-test=jump-peer]').trigger('click');
    expect(wrapper.emitted('focus-peer')?.[0]).toEqual(['peer-2']);

    await wrapper.get('[data-test=set-same-as-peer]').trigger('click');
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toMatchObject({action:'same-as',sameAsKey:'peer-2',selectionOrigin:'manual'});
    wrapper.unmount();

    // Verify manual edit on primary checkbox emits change
    const existingModel={...admissionAction(item,'existing'),workId:7,selectionOrigin:'automatic' as const};
    const wrapper2=mount(AdmissionItemEditor,{props:{item,creatorId:1,peers:[],locked:false,acceptExistingVersion:true,selectedWork:work,modelValue:existingModel}});
    await wrapper2.get('input[type=checkbox]').setValue(true);
    expect(wrapper2.emitted('change')).toHaveLength(1);
    expect(existingModel.selectionOrigin).toBe('manual');
    wrapper2.unmount();
  });

  it('PR-B B2: renders waiting-area cover, side-by-side comparison, strictly lazy sampled drawer, branch preview, and ad image preview',async()=>{
    const previewItem:AdmissionItem={
      ...item,
      key:'pr-b-preview',
      group:'D',
      ads:[{relativePath:'site_promo.jpg',size:12345,automatic:true},{relativePath:'readme.txt',size:200}],
      structureSummary:{
        layout:'multi_branch',
        root:{images:2,adImages:1,videos:0,other:1,archives:0,bytes:2000},
        branches:[{name:'Part1',images:5,adImages:0,videos:0,other:0,archives:0,bytes:5000,maxDepth:1,nestedSubdirs:0}],
        totalBranches:1,
        maxDepth:1,
        nestedArchiveCount:0
      },
      previewSamples:{
        cover:{relativePath:'001.jpg',branch:null,size:1000,url:'/api/admin/local-admission/batches/b1/items/pr-b-preview/preview-image?path=001.jpg&w=320'},
        rootSamples:[
          {relativePath:'001.jpg',branch:null,size:1000,url:'/api/admin/local-admission/batches/b1/items/pr-b-preview/preview-image?path=001.jpg&w=320'},
          {relativePath:'002.jpg',branch:null,size:1000,url:'/api/admin/local-admission/batches/b1/items/pr-b-preview/preview-image?path=002.jpg&w=320'}
        ],
        branchSamples:{
          Part1:[{relativePath:'Part1/01.jpg',branch:'Part1',size:1000,url:'/api/admin/local-admission/batches/b1/items/pr-b-preview/preview-image?path=Part1%2F01.jpg&w=320'}]
        },
        totalSampled:3
      }
    };
    const model=admissionAction(previewItem,'new');
    const wrapper=mount(AdmissionItemEditor,{attachTo:document.body,props:{item:previewItem,creatorId:1,batchId:'b1',peers:[],locked:false,acceptExistingVersion:true,modelValue:model}});

    // Waiting cover + side-by-side comparison bar rendered; drawer samples NOT mounted until clicked
    expect(wrapper.get('[data-test=waiting-cover]').attributes('src')).toContain('path=001.jpg');
    expect(wrapper.find('[data-test=waiting-vs-candidate-strip]').exists()).toBe(true);
    expect(wrapper.find('[data-test=waiting-samples-drawer]').exists()).toBe(false);
    expect(wrapper.find('[data-test=branch-preview-strip]').exists()).toBe(false);

    // Click toggle -> lazily mounts root & branch samples
    await wrapper.get('[data-test=waiting-samples-toggle]').trigger('click');
    expect(wrapper.find('[data-test=waiting-samples-drawer]').exists()).toBe(true);
    expect(wrapper.findAll('[data-test=waiting-samples-drawer] [data-sample-path]')).toHaveLength(3);

    // Click branch preview button -> lazily mounts branch strip
    await wrapper.get('[data-test=preview-branch-Part1]').trigger('click');
    expect(wrapper.find('[data-test=branch-preview-strip]').exists()).toBe(true);
    expect(wrapper.findAll('[data-branch-sample]')).toHaveLength(1);

    // Per-ad image preview button inside .item-ads (no extra inputs!)
    expect(wrapper.findAll('.item-ads input[type=checkbox]')).toHaveLength(2);
    expect(wrapper.findAll('[data-test=preview-ad-image]')).toHaveLength(1);
    await wrapper.get('[data-test=preview-ad-image]').trigger('click');
    expect(wrapper.get('.item-ads img.ad-preview-thumb').attributes('src')).toContain('site_promo.jpg');

    // Cover, root and branch samples, comparison strip and ad preview use native activation.
    const previews = wrapper.findAll('.preview-img-frame img');
    expect(previews).toHaveLength(7);
    const previous = JSON.stringify(model);
    for (const image of previews) {
      const button = image.element.closest('button');
      expect(button?.type).toBe('button');
      expect(button?.getAttribute('aria-haspopup')).toBe('dialog');
    }
    const trigger = wrapper.get('[data-test=waiting-cover]').element.closest('button')!;
    trigger.focus();
    trigger.click();
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[data-test=item-preview-lightbox] img').attributes('src')).toContain('w=480');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-test=item-preview-lightbox]').exists()).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(JSON.stringify(model)).toBe(previous);

    // Error fallback on waiting cover
    await wrapper.get('[data-test=waiting-cover]').trigger('error');
    expect(wrapper.find('[data-test=waiting-cover]').exists()).toBe(false);
    expect(wrapper.find('[data-test=waiting-cover-fallback]').exists()).toBe(true);
    expect(wrapper.find('.waiting-cover-frame button:enabled,button.waiting-cover-frame:enabled').exists()).toBe(false);
    wrapper.unmount();
  });

  it('PR-B R2 (P2-1): renders ad preview button only for backend-supported image extensions (.jpg/.jpeg/.png/.webp/.gif/.avif)', () => {
    const extItem: AdmissionItem = {
      ...item,
      key: 'pr-b-ext',
      ads: [
        { relativePath: 'a.jpg', size: 100, automatic: true },
        { relativePath: 'b.jpeg', size: 100, automatic: true },
        { relativePath: 'c.png', size: 100, automatic: true },
        { relativePath: 'd.webp', size: 100, automatic: true },
        { relativePath: 'e.gif', size: 100, automatic: true },
        { relativePath: 'f.avif', size: 100, automatic: true },
        { relativePath: 'unsupported.bmp', size: 100 },
        { relativePath: 'unsupported.heic', size: 100 },
        { relativePath: 'unsupported.heif', size: 100 },
        { relativePath: 'unsupported.jfif', size: 100 },
        { relativePath: 'readme.txt', size: 100 }
      ]
    };
    const model = admissionAction(extItem, 'new');
    const wrapper = mount(AdmissionItemEditor, {
      props: { item: extItem, creatorId: 1, batchId: 'b1', peers: [], locked: false, acceptExistingVersion: true, modelValue: model }
    });

    const entries = wrapper.findAll('.item-ad-entry');
    expect(entries).toHaveLength(11);
    const previewableNames = entries
      .filter((entry) => entry.find('[data-test=preview-ad-image]').exists())
      .map((entry) => entry.get('input[type=checkbox]').attributes('value'));
    expect(previewableNames).toEqual(['a.jpg', 'b.jpeg', 'c.png', 'd.webp', 'e.gif', 'f.avif']);
    wrapper.unmount();
  });

  it('PR-C C3: shows sticky waiting comparison strip for >=3 candidates, separates comparison header text, uses w=480 ad preview, and opens click-to-zoom lightbox', async () => {
    const baseCandidate = item.candidates[0]!;
    const previewItem: AdmissionItem = {
      ...item,
      key: 'pr-c-preview',
      sourceRelativePath: 'NO.088 样本目录',
      candidates: [
        baseCandidate,
        { ...baseCandidate, workId: 11, title: '候选二', catalogNo: '002' },
        { ...baseCandidate, workId: 12, title: '候选三', catalogNo: '003' }
      ],
      ads: [{ relativePath: 'promo_banner.jpg', size: 18432, automatic: true }],
      previewSamples: {
        cover: {
          relativePath: '001.jpg',
          branch: null,
          size: 2048,
          url: '/api/admin/local-admission/batches/b1/items/pr-c-preview/preview-image?path=001.jpg&w=320'
        },
        rootSamples: [],
        branchSamples: {},
        totalSampled: 1
      }
    };
    const model = admissionAction(previewItem, 'new');
    const wrapper = mount(AdmissionItemEditor, {
      props: { item: previewItem, creatorId: 1, batchId: 'b1', peers: [], locked: false, acceptExistingVersion: true, modelValue: model }
    });

    // Comparison header separates directory name and net media count with whitespace
    const vsText = wrapper.get('[data-test=waiting-vs-candidate-strip]').text();
    expect(vsText).toContain('等待区待入库：NO.088 样本目录 ');
    expect(vsText).not.toContain('样本目录10');

    // Waiting cover shows loading placeholder until @load fires
    expect(wrapper.find('[data-test=preview-loading-hint]').exists()).toBe(true);
    await wrapper.get('[data-test=waiting-cover]').trigger('load');
    expect(wrapper.find('[data-test=preview-loading-hint]').exists()).toBe(false);

    // Per-ad image preview requests w=480 and opens zoom lightbox on click
    await wrapper.get('[data-test=preview-ad-image]').trigger('click');
    const adImg = wrapper.get('.item-ads img.ad-preview-thumb');
    expect(adImg.attributes('src')).toContain('w=480');
    await adImg.trigger('click');
    expect(wrapper.find('[data-test=item-preview-lightbox]').exists()).toBe(true);
    await wrapper.get('[data-test=close-item-preview-lightbox]').trigger('click');
    expect(wrapper.find('[data-test=item-preview-lightbox]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('Phase 1 E1-Plus: omits redundant waiting-vs-candidate strip for single-candidate flat and root_images_single_video_dir items until samples expand', async () => {
    const coverSample = {
      relativePath: '001.jpg',
      branch: null,
      size: 2048,
      url: '/api/admin/local-admission/batches/b1/items/e1-plus/preview-image?path=001.jpg&w=320'
    };

    // Case 1: Single candidate + flat layout -> redundant strip hidden
    const flatSingleItem: AdmissionItem = {
      ...item,
      key: 'e1-flat',
      structureSummary: {
        layout: 'flat',
        root: { images: 10, adImages: 0, videos: 0, other: 0, archives: 0, bytes: 2048 },
        branches: [],
        totalBranches: 0,
        maxDepth: 0,
        nestedArchiveCount: 0
      },
      previewSamples: {
        cover: coverSample,
        rootSamples: [coverSample],
        branchSamples: {},
        totalSampled: 1
      }
    };
    const flatWrapper = mount(AdmissionItemEditor, {
      props: { item: flatSingleItem, creatorId: 1, batchId: 'b1', peers: [], locked: false, acceptExistingVersion: true, modelValue: admissionAction(flatSingleItem, 'defer') }
    });
    expect(flatWrapper.find('[data-test=waiting-vs-candidate-strip]').exists()).toBe(false);
    // Expanding waiting samples reveals sticky comparison strip dynamically
    await flatWrapper.get('[data-test=waiting-samples-toggle]').trigger('click');
    expect(flatWrapper.find('[data-test=waiting-vs-candidate-strip]').exists()).toBe(true);
    flatWrapper.unmount();

    // Case 2: Single candidate + common root_images_single_video_dir layout -> redundant strip still hidden
    const singleVideoDirItem: AdmissionItem = {
      ...item,
      key: 'e1-video-dir',
      structureSummary: {
        layout: 'root_images_single_video_dir',
        root: { images: 94, adImages: 1, videos: 0, other: 0, archives: 0, bytes: 500_000_000 },
        branches: [{ name: '自拍 [24P]', images: 24, adImages: 0, videos: 2, other: 0, archives: 0, bytes: 100_000_000, maxDepth: 1, nestedSubdirs: 0 }],
        totalBranches: 1,
        maxDepth: 1,
        nestedArchiveCount: 0
      },
      previewSamples: {
        cover: coverSample,
        rootSamples: [coverSample],
        branchSamples: {},
        totalSampled: 1
      }
    };
    const videoWrapper = mount(AdmissionItemEditor, {
      props: { item: singleVideoDirItem, creatorId: 1, batchId: 'b1', peers: [], locked: false, acceptExistingVersion: true, modelValue: admissionAction(singleVideoDirItem, 'defer') }
    });
    expect(videoWrapper.find('[data-test=waiting-vs-candidate-strip]').exists()).toBe(false);
    videoWrapper.unmount();
  });
});
