import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ArchiveBridgeTokenPanel from './ArchiveBridgeTokenPanel.vue';
import { fetchArchiveBridgeStatus, rotateArchiveBridgeToken } from '../api/gallery';
import { useAuthStore } from '../stores/auth';

vi.mock('../api/gallery', () => ({
  fetchArchiveBridgeStatus: vi.fn(),
  rotateArchiveBridgeToken: vi.fn()
}));

const wrappers: Array<ReturnType<typeof mount>> = [];
const renderPanel = () => {
  const wrapper = mount(ArchiveBridgeTokenPanel);
  wrappers.push(wrapper);
  return wrapper;
};

describe('ArchiveBridgeTokenPanel', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    vi.mocked(fetchArchiveBridgeStatus).mockResolvedValue({ configured: false });
    vi.mocked(rotateArchiveBridgeToken).mockResolvedValue({ token: 'synthetic-bridge-token-001' });
  });

  afterEach(() => {
    wrappers.splice(0).forEach((w) => w.unmount());
    vi.restoreAllMocks();
  });

  it('loads bridge status read-only and clearly distinguishes Companion from CosGalleryUpstreamStager', async () => {
    const wrapper = renderPanel();
    await flushPromises();

    expect(fetchArchiveBridgeStatus).toHaveBeenCalledTimes(1);
    expect(rotateArchiveBridgeToken).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('转存助手桥接密钥（Archive Bridge）');
    expect(wrapper.text()).toContain('只读浏览助手（Companion）');
    expect(wrapper.text()).toContain('多源转存助手（CosGalleryUpstreamStager）');
    expect(wrapper.text()).not.toContain('Costuan');
    expect(wrapper.get('[data-test="archive-bridge-status-badge"]').text()).toContain('尚未生成密钥');
    expect(wrapper.get('[data-test="archive-bridge-rotate-btn"]').text()).toContain('生成桥接密钥');
  });

  it('generates and rotates token, supports one-click copy without browser storage persistence, and clears on refresh or dismiss', async () => {
    const storageSpy = vi.spyOn(Storage.prototype, 'setItem');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });

    const wrapper = renderPanel();
    await flushPromises();

    await wrapper.get('[data-test="archive-bridge-rotate-btn"]').trigger('click');
    await flushPromises();

    expect(rotateArchiveBridgeToken).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-test="archive-bridge-status-badge"]').text()).toContain('已配置密钥');
    expect(wrapper.get('[data-test="archive-bridge-rotate-btn"]').text()).toContain('重新生成并轮换密钥');
    expect((wrapper.get('[data-test="archive-bridge-issued-token"]').element as HTMLInputElement).value).toBe(
      'synthetic-bridge-token-001'
    );
    expect(storageSpy).not.toHaveBeenCalled();

    await wrapper.get('[data-test="archive-bridge-copy-btn"]').trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith('synthetic-bridge-token-001');
    expect(wrapper.get('[data-test="archive-bridge-copy-notice"]').text()).toContain('已复制到剪贴板');

    // Refresh clears the one-time token from view
    vi.mocked(fetchArchiveBridgeStatus).mockResolvedValueOnce({ configured: true });
    await wrapper.get('[data-test="archive-bridge-refresh-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="archive-bridge-issued-token"]').exists()).toBe(false);

    // Rotate again when already configured and dismiss explicitly
    vi.mocked(rotateArchiveBridgeToken).mockResolvedValueOnce({ token: 'synthetic-bridge-token-002' });
    await wrapper.get('[data-test="archive-bridge-rotate-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="archive-bridge-notice"]').text()).toContain('旧密钥立即失效');

    await wrapper.get('[data-test="archive-bridge-clear-btn"]').trigger('click');
    expect(wrapper.find('[data-test="archive-bridge-issued-token"]').exists()).toBe(false);
  });

  it('does not fetch for viewers without settings access and drops late token responses after access loss', async () => {
    const auth = useAuthStore();
    auth.capabilities.canAccessSettings = false;
    const wrapper = renderPanel();
    await flushPromises();

    expect(fetchArchiveBridgeStatus).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="archive-bridge-token-panel"]').exists()).toBe(false);

    auth.capabilities.canAccessSettings = true;
    await flushPromises();
    expect(fetchArchiveBridgeStatus).toHaveBeenCalledTimes(1);

    let resolveRotate!: (val: { token: string }) => void;
    vi.mocked(rotateArchiveBridgeToken).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRotate = resolve;
      })
    );
    await wrapper.get('[data-test="archive-bridge-rotate-btn"]').trigger('click');

    auth.capabilities.canAccessSettings = false;
    await flushPromises();
    resolveRotate({ token: 'late-secret-token' });
    await flushPromises();

    expect(wrapper.find('[data-test="archive-bridge-issued-token"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('late-secret-token');
  });
});
