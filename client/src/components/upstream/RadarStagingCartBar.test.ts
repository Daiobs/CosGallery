import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import type { UpstreamStagingBatchView } from '../../api/upstream-radar';
import { stagingStatusText, type RadarCartItem } from '../../utils/upstream-radar-formatters';
import RadarStagingCartBar from './RadarStagingCartBar.vue';

function makeCartItems(count: number, creatorSpread = 1): RadarCartItem[] {
  return Array.from({ length: count }, (_, idx) => {
    const creatorId = 100 + (idx % creatorSpread);
    return {
      entryId: 10000 + idx,
      creatorId,
      creatorName: `SynthCreator${creatorId}`,
      source: 'ecytt',
      sourceOrderLabel: `NO.${String(idx + 1).padStart(3, '0')}`,
      cleanTitle: `Synth Set ${idx + 1}`
    };
  });
}

function makeBatchWithCreators(creatorCount: number): UpstreamStagingBatchView {
  return {
    id: '2026-12-12-b01',
    cloudRootPath: '/cos待入库总汇',
    topologyMode: 'batch_flat_source',
    localUnpackInboxRoot: 'R:\\cos原始压缩包',
    maxCreators: 50,
    status: 'open',
    creatorCount,
    creators: Array.from({ length: creatorCount }, (_, i) => ({
      creatorId: 5000 + i,
      creatorName: `Existing${i}`,
      source: 'ecytt',
      cloudTargetRelativeDir: `2026-12-12-b01/ecytt__Existing${i}`,
      totalTasks: 1,
      stagedOrBeyond: 0,
      failedTasks: 0
    })),
    counts: {
      total: creatorCount,
      pending: creatorCount,
      claimed: 0,
      staged: 0,
      downloaded: 0,
      unpacking: 0,
      unpacked: 0,
      ingested: 0,
      failed: 0,
      cancelled: 0
    },
    createdAt: '2026-12-12T08:00:00.000Z',
    updatedAt: '2026-12-12T08:00:00.000Z'
  };
}

describe('RadarStagingCartBar (Round 3 P2-1 & P2-2)', () => {
  it('counts source entries separately for a creator linked to two sources', () => {
    const cartItems = makeCartItems(3);
    cartItems[0] = { ...cartItems[0]!, source: 'synth-beta' };
    const wrapper = mount(RadarStagingCartBar, {
      props: { cartItems, openStagingBatches: [], targetStagingBatchId: '', busy: false, anyModalOpen: false }
    });
    expect(wrapper.get('[data-test="cart-summary-text"]').text()).toContain('已选 1 位博主 · 3 条');
    const breakdown = wrapper.get('[data-test="cart-source-breakdown"]').text();
    expect(breakdown).toContain('ecytt 2 条');
    expect(breakdown).toContain('synth-beta 1 条');
    expect(wrapper.get('[data-test="cart-submit-btn"]').text()).toContain('加入转存批次（3 条）');
    wrapper.unmount();
  });

  it('enforces exact 2,000 / 2,001 entry limit boundary with red alert and disabled submit', () => {
    const okWrapper = mount(RadarStagingCartBar, {
      props: {
        cartItems: makeCartItems(2000, 10),
        openStagingBatches: [],
        targetStagingBatchId: '',
        busy: false,
        anyModalOpen: false
      }
    });
    expect(okWrapper.find('[data-test="cart-entry-limit-warning"]').exists()).toBe(false);
    expect((okWrapper.get('[data-test="cart-submit-btn"]').element as HTMLButtonElement).disabled).toBe(false);
    okWrapper.unmount();

    const overWrapper = mount(RadarStagingCartBar, {
      props: {
        cartItems: makeCartItems(2001, 10),
        openStagingBatches: [],
        targetStagingBatchId: '',
        busy: false,
        anyModalOpen: false
      }
    });
    const alert = overWrapper.get('[data-test="cart-entry-limit-warning"]');
    expect(alert.attributes('role')).toBe('alert');
    expect(alert.text()).toContain('2001 条');
    expect(alert.text()).toContain('2000 条');
    expect((overWrapper.get('[data-test="cart-submit-btn"]').element as HTMLButtonElement).disabled).toBe(true);
    overWrapper.unmount();
  });

  it('enforces exact 50 / 51 creator limit boundary when appending to an open batch', () => {
    const batch49 = makeBatchWithCreators(49);

    // 49 existing + 1 new creator = 50 -> allowed
    const ok50 = mount(RadarStagingCartBar, {
      props: {
        cartItems: makeCartItems(3, 1),
        openStagingBatches: [batch49],
        targetStagingBatchId: batch49.id,
        busy: false,
        anyModalOpen: false
      }
    });
    expect(ok50.find('[data-test="cart-creator-limit-warning"]').exists()).toBe(false);
    expect((ok50.get('[data-test="cart-submit-btn"]').element as HTMLButtonElement).disabled).toBe(false);
    ok50.unmount();

    // 49 existing + 2 new creators = 51 -> blocked
    const over51 = mount(RadarStagingCartBar, {
      props: {
        cartItems: makeCartItems(2, 2),
        openStagingBatches: [batch49],
        targetStagingBatchId: batch49.id,
        busy: false,
        anyModalOpen: false
      }
    });
    const alert = over51.get('[data-test="cart-creator-limit-warning"]');
    expect(alert.attributes('role')).toBe('alert');
    expect(alert.text()).toContain('51 位博主');
    expect((over51.get('[data-test="cart-submit-btn"]').element as HTMLButtonElement).disabled).toBe(true);
    over51.unmount();
  });

  it('formats failed staging status consistently in Chinese (P2-2)', () => {
    expect(stagingStatusText('failed')).toBe('转存失败');
  });
});
