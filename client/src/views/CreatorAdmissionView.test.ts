import { defineComponent, ref } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CreatorAdmissionView from './CreatorAdmissionView.vue';
import * as radarApi from '../api/upstream-radar';
import {
  notifyAdmissionPipelineUpdated,
  resetAdmissionPipelineStateForTest,
  sharedAdmissionPipelineState,
  UPSTREAM_RADAR_UPDATED_EVENT
} from '../utils/admission-pipeline-events';

vi.mock('../api/upstream-radar', () => ({
  fetchUpstreamRadarSummary: vi.fn()
}));

const baseSummary = (overrides: Partial<radarApi.UpstreamRadarSummary> = {}): radarApi.UpstreamRadarSummary => ({
  subscribedCreators: 3,
  ownedSubscribedCreators: 2,
  rosterOnlySubscribedCreators: 1,
  creatorsWithNetMissing: 2,
  ownedCreatorsWithNetMissing: 1,
  totalNetMissing: 10,
  ownedTotalNetMissing: 7,
  rosterOnlyTotalNetMissing: 3,
  actionableBadgeCount: 7,
  totalLikelyOwnedConfirmable: 0,
  totalAmbiguousLocal: 0,
  lastGlobalSyncAt: '2026-12-11T00:00:00Z',
  pipeline: {
    unscheduledOwnedNetMissing: 0,
    stagingInFlightCount: 0,
    stagingFailedCount: 0,
    recycleFailedCount: 0,
    unpackedReadyCount: 0
  },
  ...overrides
});

describe('creator admission container', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetAdmissionPipelineStateForTest();
    vi.mocked(radarApi.fetchUpstreamRadarSummary).mockResolvedValue(baseSummary());
  });

  it('keeps admission usable with a visible retry when pipeline totals cannot be refreshed', async () => {
    vi.mocked(radarApi.fetchUpstreamRadarSummary).mockRejectedValueOnce(new Error('offline'));
    const router = createRouter({ history: createMemoryHistory(), routes: [{
      path: '/creator-admission', name: 'creator-admission', component: CreatorAdmissionView,
      children: [
        { path: 'local', name: 'local-admission-workspace', component: { template: '<p>手动选择图集</p>' } },
        { path: 'radar', name: 'upstream-radar', redirect: 'local' },
        { path: 'staging', name: 'upstream-staging', redirect: 'local' }
      ]
    }] });
    await router.push('/creator-admission/local');
    const wrapper = mount(RouterView, { global: { plugins: [router] } });
    await flushPromises();
    expect(wrapper.text()).toContain('手动选择图集');
    await wrapper.get('[data-test="pipeline-refresh-warning"] button').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="pipeline-refresh-warning"]').exists()).toBe(false);
    expect(sharedAdmissionPipelineState.hasSummary).toBe(true);
    wrapper.unmount();
  });

  it.each([false, true])('retains 3-tab pipeline order, module state, and exact route when switching (lazy=%s)', async lazy => {
    const Local = defineComponent({ setup() { return { choice: ref('') }; }, template: '<section><h2>本地入库</h2><input aria-label="未提交选择" v-model="choice" /></section>' });
    const Staging = defineComponent({ setup() { return { note: ref('') }; }, template: '<section><h2>转存与解包</h2><input aria-label="解包暂存状态" v-model="note" /></section>' });
    const Radar = defineComponent({ template: '<section><h2>追更雷达</h2></section>' });
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/creator-admission', name: 'creator-admission', component: CreatorAdmissionView, children: [
      { path: 'radar', name: 'upstream-radar', component: lazy ? () => Promise.resolve(Radar) : Radar },
      { path: 'staging', name: 'upstream-staging', component: lazy ? () => Promise.resolve(Staging) : Staging },
      { path: 'local', name: 'local-admission-workspace', component: lazy ? () => Promise.resolve(Local) : Local },
      { path: 'costuan', redirect: { name: 'upstream-radar' } },
      { path: 'review', name: 'local-review', component: Local }
    ] }, { path: '/archive-catalog', name: 'archive-catalog', component: Local }] });
    await router.push('/creator-admission/local?collection=confirmed#results');
    const wrapper = mount(RouterView, { global: { plugins: [router] } });
    await flushPromises();
    const navTexts = wrapper.findAll('nav[aria-label="入库方式"] a').map(link => link.text().replace(/\s+/g, ' ').trim());
    expect(navTexts).toEqual(['追更雷达', '转存与解包', '本地入库']);
    expect(wrapper.find('[data-test="nav-tab-costuan"]').exists()).toBe(false);
    await wrapper.get('input[aria-label="未提交选择"]').setValue('人工暂缓保留');
    await wrapper.get('a[href="/creator-admission/staging"]').trigger('click');
    await flushPromises();
    await wrapper.get('input[aria-label="解包暂存状态"]').setValue('串行解包保活');
    await wrapper.get('a[href="/creator-admission/radar"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('h1').text()).toBe('博主入库');
    expect(wrapper.findAll('h1')).toHaveLength(1);
    await router.push('/creator-admission/costuan?workspace=ingest&jobId=42');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('upstream-radar');
    await wrapper.get('a[href="/creator-admission/staging"]').trigger('click');
    await flushPromises();
    expect((wrapper.get('input[aria-label="解包暂存状态"]').element as HTMLInputElement).value).toBe('串行解包保活');
    await wrapper.get('a[href="/creator-admission/local?collection=confirmed#results"]').trigger('click');
    await flushPromises();
    expect((wrapper.get('input[aria-label="未提交选择"]').element as HTMLInputElement).value).toBe('人工暂缓保留');
    expect(router.currentRoute.value.query.collection).toBe('confirmed');
    await router.push('/creator-admission/review?kind=admission&planId=p1&itemKey=k1&creatorId=17');
    await flushPromises();
    expect(wrapper.get('nav[aria-label="入库方式"] a[aria-current="page"]').text().replace(/\s+/g, ' ').trim()).toBe('本地入库');
    wrapper.unmount();
  });

  it('Phase 2: renders 3-badge pipeline token counts, shows alert dot on recycle failure, and refreshes all 3 badges without early return or double fetch', async () => {
    vi.mocked(radarApi.fetchUpstreamRadarSummary)
      .mockResolvedValueOnce(
        baseSummary({
          actionableBadgeCount: 7,
          pipeline: {
            unscheduledOwnedNetMissing: 3,
            stagingInFlightCount: 2,
            stagingFailedCount: 1,
            recycleFailedCount: 0,
            unpackedReadyCount: 4
          }
        })
      )
      .mockResolvedValueOnce(
        baseSummary({
          actionableBadgeCount: 5,
          pipeline: {
            unscheduledOwnedNetMissing: 2,
            stagingInFlightCount: 0,
            stagingFailedCount: 0,
            recycleFailedCount: 1,
            unpackedReadyCount: 5
          }
        })
      )
      .mockResolvedValueOnce(
        baseSummary({
          actionableBadgeCount: 2,
          pipeline: {
            unscheduledOwnedNetMissing: 2,
            stagingInFlightCount: 0,
            stagingFailedCount: 0,
            recycleFailedCount: 0,
            unpackedReadyCount: 0
          }
        })
      );

    const Stub = defineComponent({ template: '<section>stub</section>' });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {
          path: '/creator-admission',
          name: 'creator-admission',
          component: CreatorAdmissionView,
          children: [
            { path: 'radar', name: 'upstream-radar', component: Stub },
            { path: 'staging', name: 'upstream-staging', component: Stub },
            { path: 'local', name: 'local-admission-workspace', component: Stub }
          ]
        }
      ]
    });
    await router.push('/creator-admission/radar');
    const wrapper = mount(RouterView, { global: { plugins: [router] } });
    await flushPromises();

    // 1. Initial 3-badge token transfer state (uses pipeline.unscheduledOwnedNetMissing=3, NOT actionableBadgeCount=7)
    expect(wrapper.get('[data-test="radar-net-missing-badge"]').text()).toBe('3');
    expect(wrapper.get('[data-test="radar-unscheduled-summary"]').text()).toContain('全站去重后待安排 3 套');
    expect(wrapper.get('[data-test="radar-net-missing-badge"]').attributes('title')).toContain('3 套待安排新图');
    expect(wrapper.get('[data-test="radar-net-missing-badge"]').attributes('title')).toContain('4 套已在转存/解包中');
    expect(wrapper.get('[data-test="radar-net-missing-badge"]').attributes('title')).toContain('总未入库 7 套');
    expect(wrapper.get('[data-test="staging-in-flight-badge"]').text()).toBe('2');
    expect(wrapper.find('[data-test="staging-alert-dot"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="local-unpacked-ready-badge"]').text()).toBe('4');
    expect(sharedAdmissionPipelineState.hasSummary).toBe(true);
    expect(sharedAdmissionPipelineState.unpackedReadyCount).toBe(4);
    expect(radarApi.fetchUpstreamRadarSummary).toHaveBeenCalledTimes(1);

    // 2. Legacy radar event with numeric detail MUST NOT early-return/swallow refreshing all 3 badges!
    window.dispatchEvent(
      new CustomEvent(UPSTREAM_RADAR_UPDATED_EVENT, {
        detail: { actionableBadgeCount: 99, totalNetMissing: 99 }
      })
    );
    await flushPromises();
    expect(radarApi.fetchUpstreamRadarSummary).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[data-test="radar-net-missing-badge"]').text()).toBe('2');
    expect(wrapper.get('[data-test="radar-unscheduled-summary"]').text()).toContain('全站去重后待安排 2 套');
    expect(wrapper.find('[data-test="staging-in-flight-badge"]').exists()).toBe(false);
    // Recycle failure alone still shows alert dot on Tab 2!
    expect(wrapper.find('[data-test="staging-alert-dot"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="local-unpacked-ready-badge"]').text()).toBe('5');

    // 3. Unified pipeline event triggers ONLY ONE fetch (internal legacy echo deduplicated)
    notifyAdmissionPipelineUpdated({
      sourceTab: 'local',
      reason: 'local_collection_completed',
      legacyRadarDetail: { totalNetMissing: 2 }
    });
    await flushPromises();
    expect(radarApi.fetchUpstreamRadarSummary).toHaveBeenCalledTimes(3);
    expect(wrapper.find('[data-test="staging-alert-dot"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="local-unpacked-ready-badge"]').exists()).toBe(false);
    expect(sharedAdmissionPipelineState.unpackedReadyCount).toBe(0);
    wrapper.unmount();
  });

  it('Phase 3A: includes per-source bySource breakdown in Tab 1 radar tooltip when >= 2 sources are active', async () => {
    vi.mocked(radarApi.fetchUpstreamRadarSummary).mockResolvedValueOnce(
      baseSummary({
        actionableBadgeCount: 5,
        pipeline: {
          unscheduledOwnedNetMissing: 5,
          stagingInFlightCount: 0,
          stagingFailedCount: 0,
          recycleFailedCount: 0,
          unpackedReadyCount: 0
        },
        bySource: [
          {
            source: 'ecytt',
            displayName: 'Synth Ecytt',
            enabled: true,
            supportsAutomatedStaging: true,
            subscribedCreators: 1,
            ownedSubscribedCreators: 1,
            rosterOnlySubscribedCreators: 0,
            totalNetMissing: 4,
            ownedNetMissing: 4,
            unscheduledOwnedNetMissing: 4,
            rosterOnlyNetMissing: 0,
            creatorsWithNetMissing: 1,
            ownedCreatorsWithNetMissing: 1,
            circuitOpenCount: 0,
            lastSyncedAt: '2026-12-18T00:00:00.000Z',
            lastSyncStatus: 'ok'
          },
          {
            source: 'synth-beta',
            displayName: 'Synth Beta',
            enabled: true,
            supportsAutomatedStaging: false,
            subscribedCreators: 1,
            ownedSubscribedCreators: 1,
            rosterOnlySubscribedCreators: 0,
            totalNetMissing: 3,
            ownedNetMissing: 3,
            unscheduledOwnedNetMissing: 3,
            rosterOnlyNetMissing: 0,
            creatorsWithNetMissing: 1,
            ownedCreatorsWithNetMissing: 1,
            circuitOpenCount: 0,
            lastSyncedAt: '2026-12-18T00:00:00.000Z',
            lastSyncStatus: 'ok'
          }
        ]
      })
    );
    const Stub = defineComponent({ template: '<section>stub</section>' });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {
          path: '/creator-admission',
          name: 'creator-admission',
          component: CreatorAdmissionView,
          children: [
            { path: 'radar', name: 'upstream-radar', component: Stub },
            { path: 'staging', name: 'upstream-staging', component: Stub },
            { path: 'local', name: 'local-admission-workspace', component: Stub }
          ]
        }
      ]
    });
    await router.push('/creator-admission/radar');
    const wrapper = mount(RouterView, { global: { plugins: [router] } });
    await flushPromises();
    const radarBadge = wrapper.get('[data-test="radar-net-missing-badge"]');
    expect(radarBadge.text()).toBe('5');
    const title = radarBadge.attributes('title') ?? '';
    expect(title).toContain('ecytt');
    expect(title).toContain('synth-beta');
    expect(title).toMatch(/ecytt \d+ 条.*synth-beta \d+ 条/);
    wrapper.unmount();
  });
});
