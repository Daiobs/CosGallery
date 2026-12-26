import { mount } from '@vue/test-utils';
import { reactive, ref } from 'vue';
import { describe,expect,it } from 'vitest';
import AdmissionAdsPicker from './AdmissionAdsPicker.vue';
import { vAdmissionDialog } from '../utils/admission-dialog';
import type { AdmissionEntry } from '../utils/admission-ui';
const entry=(key:string,action:'new'|'defer',approved:boolean):AdmissionEntry=>({item:{key,displayTitle:key,sourceRelativePath:key,targetPath:key,group:'A',state:'preview',summary:{images:1,videos:0,other:1,bytes:100},candidates:[],conflicts:[],ads:[{relativePath:'广告.txt',size:1}]},action:{key,action,approvedAds:approved?['广告.txt']:[],acceptSourceIds:[]}});
describe('grouped advertisement selection',()=>{
  it('represents partial selection and toggles exact selected-directory files without touching deferred items',async()=>{
    const entries=reactive([entry('a','new',true),entry('b','new',false),entry('c','defer',false)]);
    const wrapper=mount(AdmissionAdsPicker,{props:{entries,locked:false}}),check=wrapper.get('input');
    expect(check.element.indeterminate).toBe(true);
    await check.setValue(true);expect(entries.map(row=>row.action.approvedAds)).toEqual([['广告.txt'],['广告.txt'],[]]);
    expect(check.element.indeterminate).toBe(false);
    await check.setValue(false);expect(entries.every(row=>row.action.approvedAds?.length===0)).toBe(true);
    expect(entries[0]!.action.cancelledAds).toEqual(['广告.txt']);expect(wrapper.emitted('change')).toHaveLength(2);
    wrapper.unmount();
  });
  it('does not mutate a locked original receipt',async()=>{
    const entries=[entry('a','new',true)],wrapper=mount(AdmissionAdsPicker,{props:{entries,locked:true}});
    await wrapper.get('input').setValue(false);
    expect(entries[0]!.action.approvedAds).toEqual(['广告.txt']);expect(wrapper.emitted('change')).toBeUndefined();wrapper.unmount();
  });
  it('PR-C C3: supports lazy read-only image preview with loading placeholder & Escape-isolated lightbox only for image ads',async()=>{
    const imgEntries:AdmissionEntry[]=[{
      batchId:'batch-1',
      item:{
        key:'k1',displayTitle:'Set 1',sourceRelativePath:'Set 1',targetPath:'gallery/Set 1',group:'A',state:'preview',
        summary:{images:3,videos:0,other:1,bytes:5000},candidates:[],conflicts:[],
        ads:[
          {relativePath:'宣传横幅.jpg',size:24576,automatic:true},
          {relativePath:'说明.txt',size:128}
        ]
      },
      action:{key:'k1',action:'new',approvedAds:['宣传横幅.jpg','说明.txt'],acceptSourceIds:[]}
    }];
    const wrapper=mount(AdmissionAdsPicker,{props:{entries:imgEntries,locked:false,expanded:true}});
    // Only image ad row shows '看图', text ad row does NOT
    expect(wrapper.get('[data-ad-filename="宣传横幅.jpg"]').find('[data-test=batch-ad-preview-toggle]').exists()).toBe(true);
    expect(wrapper.get('[data-ad-filename="说明.txt"]').find('[data-test=batch-ad-preview-toggle]').exists()).toBe(false);
    expect(wrapper.find('[data-test=batch-ad-preview-box]').exists()).toBe(false);

    // Expand preview -> lazy read-only preview-image URL (w=480) + loading placeholder until load
    await wrapper.get('[data-ad-filename="宣传横幅.jpg"] [data-test=batch-ad-preview-toggle]').trigger('click');
    const previewImg=wrapper.get('[data-test=batch-ad-preview-img]');
    expect(previewImg.attributes('src')).toContain('/api/admin/local-admission/batches/batch-1/items/k1/preview-image');
    expect(previewImg.attributes('src')).toContain('w=480');
    expect(wrapper.find('[data-test=preview-loading-hint]').exists()).toBe(true);
    await previewImg.trigger('load');
    expect(wrapper.find('[data-test=preview-loading-hint]').exists()).toBe(false);

    // Click image -> opens nested v-admission-dialog lightbox; Escape closes ONLY lightbox while parent v-admission-dialog stays open!
    const parentOpen = ref(true);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const parentWrapper = mount({
      components: { AdmissionAdsPicker },
      directives: { admissionDialog: vAdmissionDialog },
      setup() {
        return { parentOpen, imgEntries, closeParent: () => { parentOpen.value = false; } };
      },
      template: `<section v-if="parentOpen" data-test="parent-dialog" v-admission-dialog="{ close: closeParent, locked: false }"><AdmissionAdsPicker expanded :entries="imgEntries" :locked="false" /></section>`
    }, { attachTo: host });
    await parentWrapper.get('[data-ad-filename="宣传横幅.jpg"] [data-test=batch-ad-preview-toggle]').trigger('click');
    const thumbnail = parentWrapper.get('[data-test=batch-ad-preview-img]').element.closest('button');
    expect(thumbnail?.type).toBe('button');
    expect(thumbnail?.getAttribute('aria-haspopup')).toBe('dialog');
    thumbnail!.focus();
    await parentWrapper.get('[data-test=batch-ad-preview-img]').trigger('click');
    expect(parentWrapper.find('[data-test=ad-preview-lightbox]').exists()).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await parentWrapper.vm.$nextTick();
    expect(parentWrapper.find('[data-test=ad-preview-lightbox]').exists()).toBe(false);
    expect(document.activeElement).toBe(thumbnail);
    expect(imgEntries[0]!.action.approvedAds).toEqual(['宣传横幅.jpg','说明.txt']);
    expect(parentOpen.value).toBe(true);
    expect(parentWrapper.find('[data-test=parent-dialog]').exists()).toBe(true);
    // Second Escape closes the parent dialog cleanly
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await parentWrapper.vm.$nextTick();
    expect(parentOpen.value).toBe(false);
    parentWrapper.unmount();
    host.remove();

    // Collapse preview on standalone wrapper
    await wrapper.get('[data-ad-filename="宣传横幅.jpg"] [data-test=batch-ad-preview-toggle]').trigger('click');
    expect(wrapper.find('[data-test=batch-ad-preview-box]').exists()).toBe(false);
    wrapper.unmount();
  });
});
