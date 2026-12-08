import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AdvertisementRulesPanel from './AdvertisementRulesPanel.vue';
import * as api from '../../api/local-admission';
import { RequestError } from '../../api/http';
import { useAuthStore } from '../../stores/auth';
import { getAdvertisementRulesMutationStamp } from '../../utils/advertisement-rules-sync';
import type { LocalAdvertisementRule } from '../../types/local-admission';

vi.mock('../../api/local-admission', () => ({
  fetchAdvertisementRules: vi.fn(),
  createAdvertisementRule: vi.fn(),
  updateAdvertisementRule: vi.fn()
}));

const builtinRule: LocalAdvertisementRule = {
  id: 1,
  filename: '492.jpg',
  normalizedFilename: '492.jpg',
  matchMode: 'filename_only',
  fileSize: null,
  sha256: null,
  isBuiltin: true,
  isEnabled: true,
  isRiskyGenericName: true,
  note: '内置默认广告图片规则',
  createdAt: '2026-12-07T00:00:00Z',
  updatedAt: '2026-12-07T00:00:00Z',
  disabledAt: null
};

const customRule: LocalAdvertisementRule = {
  id: 8,
  filename: 'promo_site_2026.jpg',
  normalizedFilename: 'promo_site_2026.jpg',
  matchMode: 'filename_size',
  fileSize: 98304,
  sha256: null,
  isBuiltin: false,
  isEnabled: true,
  isRiskyGenericName: false,
  note: '合成站点宣传图',
  createdAt: '2026-12-07T01:00:00Z',
  updatedAt: '2026-12-07T01:00:00Z',
  disabledAt: null
};

describe('AdvertisementRulesPanel', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    const authStore = useAuthStore();
    authStore.authenticated = true;
    authStore.authEnabled = true;
    authStore.accessMode = 'admin';
    vi.mocked(api.fetchAdvertisementRules).mockResolvedValue({
      rulesVersion: 'sig-initial-123456',
      items: [customRule, builtinRule]
    });
  });

  it('lists built-in and custom rules, supports status filters, and soft-disables/re-enables without physical delete', async () => {
    const disabledCustom: LocalAdvertisementRule = {
      ...customRule,
      isEnabled: false,
      disabledAt: '2026-12-07T02:00:00Z'
    };
    vi.mocked(api.updateAdvertisementRule).mockResolvedValue({
      rule: disabledCustom,
      rulesVersion: 'sig-after-disable'
    });

    const wrapper = mount(AdvertisementRulesPanel);
    await flushPromises();

    expect(wrapper.get('[data-test="ad-rule-row-1"]').text()).toContain('492.jpg');
    expect(wrapper.get('[data-test="ad-rule-row-1"]').text()).toContain('内置基线');
    expect(wrapper.get('[data-test="ad-rule-row-8"]').text()).toContain('promo_site_2026.jpg');
    expect(wrapper.get('[data-test="ad-rule-row-8"]').text()).toContain('98304 B');

    vi.mocked(api.fetchAdvertisementRules).mockResolvedValue({
      rulesVersion: 'sig-after-disable',
      items: [builtinRule, disabledCustom]
    });
    await wrapper.get('[data-test="ad-rule-toggle-8"]').trigger('click');
    await flushPromises();

    expect(api.updateAdvertisementRule).toHaveBeenCalledWith(8, { isEnabled: false });
    expect(wrapper.get('[data-test="ad-rules-notice"]').text()).toContain('已软停用');

    await wrapper.get('[data-test="ad-rules-filter-disabled"]').trigger('click');
    expect(wrapper.find('[data-test="ad-rule-row-1"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="ad-rule-row-8"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="ad-rule-toggle-8"]').text()).toContain('重新启用');
    wrapper.unmount();
  });

  it('RSI Clue E2/E3: accurately distinguishes Stage 3 auto-exclusion vs local admission review and broadcasts rule mutations', async () => {
    vi.mocked(api.updateAdvertisementRule).mockResolvedValue({
      rule: { ...customRule, isEnabled: false, disabledAt: '2026-12-08T00:00:00Z' },
      rulesVersion: 'sig-stage3-test'
    });
    const stampBefore = getAdvertisementRulesMutationStamp();
    const wrapper = mount(AdvertisementRulesPanel);
    await flushPromises();

    expect(wrapper.text()).toContain('Stage 3 压缩包入库按已启用规则自动排除匹配广告图');
    await wrapper.get('[data-test="ad-rule-toggle-8"]').trigger('click');
    await flushPromises();
    expect(getAdvertisementRulesMutationStamp()).not.toBe(stampBefore);
    wrapper.unmount();
  });

  it('defaults to filename_size and enforces explicit risk acknowledgement for numeric filename_only rules', async () => {
    vi.mocked(api.createAdvertisementRule).mockResolvedValue({
      rule: { ...customRule, id: 9, filename: '001.jpg', matchMode: 'filename_only', fileSize: null, isRiskyGenericName: true },
      rulesVersion: 'sig-created'
    });

    const wrapper = mount(AdvertisementRulesPanel);
    await flushPromises();

    await wrapper.get('[data-test="ad-rules-add-toggle"]').trigger('click');
    expect((wrapper.get('[data-test="ad-rule-mode-select"]').element as HTMLSelectElement).value).toBe('filename_size');

    await wrapper.get('[data-test="ad-rule-filename-input"]').setValue('001.jpg');
    await wrapper.get('[data-test="ad-rule-mode-select"]').setValue('filename_only');

    expect(wrapper.find('[data-test="ad-rule-numeric-risk-warning"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="ad-rule-submit"]').attributes('disabled')).toBeDefined();

    await wrapper.get('[data-test="ad-rule-numeric-risk-ack"]').setValue(true);
    expect(wrapper.get('[data-test="ad-rule-submit"]').attributes('disabled')).toBeUndefined();

    await wrapper.get('[data-test="ad-rules-add-form"]').trigger('submit');
    await flushPromises();

    expect(api.createAdvertisementRule).toHaveBeenCalledWith({
      filename: '001.jpg',
      matchMode: 'filename_only',
      note: '',
      acknowledgeNumericRisk: true
    });
    wrapper.unmount();
  });

  it('offers one-click re-enable when creating a duplicate of a soft-disabled rule', async () => {
    vi.mocked(api.createAdvertisementRule).mockRejectedValue(
      new RequestError('已存在相同的已停用规则（#12），请直接重新启用该规则。', 409, {
        code: 'DUPLICATE_ADVERTISEMENT_RULE',
        existingRuleId: 12,
        existingDisabled: true
      })
    );
    vi.mocked(api.updateAdvertisementRule).mockResolvedValue({
      rule: { ...customRule, id: 12, filename: 'banner.png', isEnabled: true },
      rulesVersion: 'sig-reenabled'
    });

    const wrapper = mount(AdvertisementRulesPanel);
    await flushPromises();

    await wrapper.get('[data-test="ad-rules-add-toggle"]').trigger('click');
    await wrapper.get('[data-test="ad-rule-filename-input"]').setValue('banner.png');
    await wrapper.get('[data-test="ad-rule-size-input"]').setValue('40960');
    await wrapper.get('[data-test="ad-rules-add-form"]').trigger('submit');
    await flushPromises();

    expect(wrapper.get('[data-test="ad-rules-error"]').text()).toContain('#12');
    await wrapper.get('[data-test="ad-rules-reenable-duplicate"]').trigger('click');
    await flushPromises();

    expect(api.updateAdvertisementRule).toHaveBeenCalledWith(12, { isEnabled: true });
    expect(wrapper.get('[data-test="ad-rules-notice"]').text()).toContain('重新启用');
    wrapper.unmount();
  });

  it('PR-C C4: protects header action buttons from medium-viewport vertical squeezing via wrap/shrink-0/whitespace-nowrap', async () => {
    const wrapper = mount(AdvertisementRulesPanel);
    await flushPromises();

    const header = wrapper.get('[data-test="ad-rules-header"]');
    expect(header.classes()).toContain('flex-wrap');
    const actions = wrapper.get('[data-test="ad-rules-header-actions"]');
    expect(actions.classes()).toContain('shrink-0');
    for (const selector of ['[data-test="ad-rules-refresh"]', '[data-test="ad-rules-add-toggle"]']) {
      const btn = wrapper.get(selector);
      expect(btn.classes()).toContain('shrink-0');
      expect(btn.classes()).toContain('whitespace-nowrap');
    }
    wrapper.unmount();
  });
});
