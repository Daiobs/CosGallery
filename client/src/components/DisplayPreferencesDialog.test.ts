import { enableAutoUnmount, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '../locales';
import { useAppearanceStore } from '../stores/appearance';
import { useFitTallMediaPreference } from '../composables/useFitTallMediaPreference';
import { useJustifiedAlbumGridPreference } from '../composables/useJustifiedAlbumGridPreference';
import { useSuggestedFoldersPreference } from '../composables/useSuggestedFoldersPreference';
import DisplayPreferencesDialog from './DisplayPreferencesDialog.vue';

describe('DisplayPreferencesDialog', () => {
  enableAutoUnmount(afterEach);

  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
    i18n.global.locale.value = 'en';
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })));
    useSuggestedFoldersPreference().setEnabled(true);
    useFitTallMediaPreference().setEnabled(false);
    useJustifiedAlbumGridPreference().setEnabled(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders browser appearance selector and all three switches with expected defaults and persists toggles', async () => {
    const appearance = useAppearanceStore();
    appearance.apply({ theme: 'light', accent: 'purple' });

    const wrapper = mount(DisplayPreferencesDialog);
    const select = wrapper.get<HTMLSelectElement>('select');
    expect(select.element.value).toBe('instance');
    expect(select.findAll('option').map((option) => option.element.value)).toEqual([
      'instance',
      'system',
      'light',
      'dark'
    ]);

    const switches = wrapper.findAll('button[role="switch"]');
    expect(switches).toHaveLength(3);
    expect(switches[0]!.attributes('aria-checked')).toBe('true');
    expect(switches[1]!.attributes('aria-checked')).toBe('false');
    expect(switches[2]!.attributes('aria-checked')).toBe('false');

    await select.setValue('dark');
    expect(appearance.browserTheme).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(wrapper.get('[role="status"]').text()).toBe('Saved in this browser.');

    await switches[0]!.trigger('click');
    await switches[1]!.trigger('click');
    await switches[2]!.trigger('click');

    expect(switches[0]!.attributes('aria-checked')).toBe('false');
    expect(switches[1]!.attributes('aria-checked')).toBe('true');
    expect(switches[2]!.attributes('aria-checked')).toBe('true');
    expect(window.localStorage.getItem('foldergram-show-suggested-folders-on-desktop')).toBe('false');
    expect(window.localStorage.getItem('foldergram-fit-tall-media-to-screen')).toBe('true');
    expect(window.localStorage.getItem('foldergram-justified-album-grid')).toBe('true');
  });

  it('explains session-only fallback when localStorage writes fail and recovers once writable', async () => {
    const wrapper = mount(DisplayPreferencesDialog);
    const writeSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage blocked', 'SecurityError');
    });

    await wrapper.findAll('button[role="switch"]')[2]!.trigger('click');
    expect(wrapper.get('[role="alert"]').text()).toContain('Unsaved changes apply only for this session.');

    writeSpy.mockRestore();
    await wrapper.findAll('button[role="switch"]')[2]!.trigger('click');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.get('[role="status"]').text()).toBe('Saved in this browser.');
  });

  it('closes via Done button, Escape key, and backdrop click without emitting twice', async () => {
    const wrapper = mount(DisplayPreferencesDialog);
    await wrapper.get('button.btn-primary').trigger('click');
    expect(wrapper.emitted('close')).toHaveLength(1);

    const escapeWrapper = mount(DisplayPreferencesDialog);
    await escapeWrapper.get('dialog').trigger('keydown', { key: 'Escape' });
    await escapeWrapper.get('dialog').trigger('cancel');
    expect(escapeWrapper.emitted('close')).toHaveLength(1);

    const backdropWrapper = mount(DisplayPreferencesDialog);
    vi.spyOn(backdropWrapper.get('dialog').element, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      right: 500,
      top: 100,
      bottom: 400,
      width: 400,
      height: 300,
      x: 100,
      y: 100,
      toJSON: () => ({})
    });
    await backdropWrapper.get('dialog').trigger('click', { clientX: 20, clientY: 20 });
    expect(backdropWrapper.emitted('close')).toHaveLength(1);
  });
});
