import { defineComponent, ref } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import CreatorAdmissionView from './CreatorAdmissionView.vue';

describe('creator admission container', () => {
  it.each([false, true])('retains 4-tab pipeline order, module state, and exact route when switching (lazy=%s)', async lazy => {
    const Local = defineComponent({ setup() { return { choice: ref('') }; }, template: '<section><h2>本地入库</h2><input aria-label="未提交选择" v-model="choice" /></section>' });
    const Staging = defineComponent({ setup() { return { note: ref('') }; }, template: '<section><h2>转存与解包</h2><input aria-label="解包暂存状态" v-model="note" /></section>' });
    const Costuan = defineComponent({ template: '<section><h2>Costuan入库</h2></section>' });
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/creator-admission', name: 'creator-admission', component: CreatorAdmissionView, children: [
      { path: 'radar', name: 'upstream-radar', component: lazy ? () => Promise.resolve(Costuan) : Costuan },
      { path: 'staging', name: 'upstream-staging', component: lazy ? () => Promise.resolve(Staging) : Staging },
      { path: 'local', name: 'local-admission-workspace', component: lazy ? () => Promise.resolve(Local) : Local },
      { path: 'costuan', name: 'costuan-admission', component: lazy ? () => Promise.resolve(Costuan) : Costuan },
      { path: 'review', name: 'local-review', component: Costuan }
    ] }, { path: '/archive-catalog', name: 'archive-catalog', component: Local }] });
    await router.push('/creator-admission/local?collection=confirmed#results');
    const wrapper = mount(RouterView, { global: { plugins: [router] } });
    await flushPromises();
    const navTexts = wrapper.findAll('nav[aria-label="入库方式"] a').map(link => link.text().replace(/\s+/g, ' ').trim());
    expect(navTexts).toEqual(['追更雷达', '转存与解包', '本地入库', 'Costuan (旧版)']);
    await wrapper.get('input[aria-label="未提交选择"]').setValue('人工暂缓保留');
    await wrapper.get('a[href="/creator-admission/staging"]').trigger('click');
    await flushPromises();
    await wrapper.get('input[aria-label="解包暂存状态"]').setValue('串行解包保活');
    await wrapper.get('a[href="/creator-admission/costuan?workspace=source"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('h1').text()).toBe('博主入库');
    expect(wrapper.findAll('h1')).toHaveLength(1);
    await router.push('/creator-admission/costuan?workspace=ingest&jobId=42');
    await flushPromises();
    await wrapper.get('a[href="/creator-admission/staging"]').trigger('click');
    await flushPromises();
    expect((wrapper.get('input[aria-label="解包暂存状态"]').element as HTMLInputElement).value).toBe('串行解包保活');
    await wrapper.get('a[href="/creator-admission/local?collection=confirmed#results"]').trigger('click');
    await flushPromises();
    expect((wrapper.get('input[aria-label="未提交选择"]').element as HTMLInputElement).value).toBe('人工暂缓保留');
    expect(router.currentRoute.value.query.collection).toBe('confirmed');
    expect(wrapper.get('a[href="/creator-admission/costuan?workspace=ingest&jobId=42"]').exists()).toBe(true);
    await router.push('/creator-admission/review?kind=stage3&jobId=42');
    await flushPromises();
    expect(wrapper.get('nav[aria-label="入库方式"] a[aria-current="page"]').text().replace(/\s+/g, ' ').trim()).toBe('Costuan (旧版)');
    wrapper.unmount();
  });
});
