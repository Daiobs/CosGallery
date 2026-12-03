import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useAppearanceStore } from './appearance';

const mocks = vi.hoisted(() => ({
  fetchAppearance: vi.fn(),
  updateAppearance: vi.fn(),
  setTheme: vi.fn(),
  setAccentColor: vi.fn(),
  admin: true
}));

vi.mock('../api/gallery', () => ({
  fetchAppearance: mocks.fetchAppearance,
  updateAppearance: mocks.updateAppearance
}));
vi.mock('./app', () => ({
  useAppStore: () => ({
    setTheme: mocks.setTheme,
    setAccentColor: mocks.setAccentColor
  })
}));
vi.mock('./auth', () => ({
  useAuthStore: () => ({
    canAccessSettings: mocks.admin
  })
}));

describe('appearance store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    mocks.admin = true;
    localStorage.clear();
    delete document.documentElement.dataset.accent;
    document.documentElement.style.removeProperty('--accent');
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps a legacy browser preference while applying CosGallery accent via data-accent without inline --accent hex', async () => {
    localStorage.setItem('foldergram-theme', 'dark');
    mocks.fetchAppearance.mockResolvedValue({ theme: 'light', accent: 'teal' });
    const store = useAppearanceStore();
    store.initialize();
    expect(mocks.setTheme).toHaveBeenLastCalledWith('dark');
    expect(document.documentElement.dataset.accent).toBe('purple');

    await store.load();
    expect(store.theme).toBe('light');
    expect(store.accent).toBe('teal');
    expect(mocks.setTheme).toHaveBeenLastCalledWith('dark');
    expect(mocks.setAccentColor).toHaveBeenLastCalledWith('teal');
    expect(document.documentElement.dataset.accent).toBe('teal');
    expect(document.documentElement.style.getPropertyValue('--accent')).toBe('');
  });

  it('follows the system only when the effective preference is System', () => {
    const store = useAppearanceStore();
    store.apply({ theme: 'system', accent: 'rose' });
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    store.render();
    expect(mocks.setTheme).toHaveBeenLastCalledWith('dark');

    store.apply({ theme: 'light', accent: 'rose' });
    expect(mocks.setTheme).toHaveBeenLastCalledWith('light');

    store.setBrowserTheme('system');
    expect(mocks.setTheme).toHaveBeenLastCalledWith('dark');

    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })));
    store.render();
    expect(mocks.setTheme).toHaveBeenLastCalledWith('light');
  });

  it.each([false, true])('persists personal themes and clears them for App default (admin: %s)', (isAdmin) => {
    mocks.admin = isAdmin;
    const store = useAppearanceStore();
    store.apply({ theme: 'dark', accent: 'amber' });

    expect(store.setBrowserTheme('light')).toBe(true);
    expect(localStorage.getItem('foldergram-theme')).toBe('light');
    expect(mocks.setTheme).toHaveBeenLastCalledWith('light');

    expect(store.setBrowserTheme('instance')).toBe(true);
    expect(localStorage.getItem('foldergram-theme')).toBeNull();
    expect(mocks.setTheme).toHaveBeenLastCalledWith('dark');
    expect(store.accent).toBe('amber');
    expect(mocks.updateAppearance).not.toHaveBeenCalled();
  });

  it('tracks browserSaveFailed when storage writes or removal fail and clears it on recovery', () => {
    const store = useAppearanceStore();
    store.apply({ theme: 'dark', accent: 'blue' });

    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Storage blocked');
    });
    expect(store.setBrowserTheme('light')).toBe(false);
    expect(store.browserSaveFailed).toBe(true);
    expect(mocks.setTheme).toHaveBeenLastCalledWith('light');
    write.mockRestore();

    expect(store.setBrowserTheme('dark')).toBe(true);
    expect(store.browserSaveFailed).toBe(false);

    const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('Storage blocked');
    });
    expect(store.setBrowserTheme('instance')).toBe(false);
    expect(store.browserTheme).toBe('instance');
    expect(store.browserSaveFailed).toBe(true);
    remove.mockRestore();

    expect(store.setBrowserTheme('instance')).toBe(true);
    expect(store.browserSaveFailed).toBe(false);
    expect(localStorage.getItem('foldergram-theme')).toBeNull();
  });

  it('bounds a stalled read, skips duplicate reads, and retries cleanly', async () => {
    vi.useFakeTimers();
    mocks.fetchAppearance.mockImplementationOnce(({ signal }: RequestInit) => new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason));
    }));
    const store = useAppearanceStore();
    const pending = store.load();
    await store.load();
    expect(mocks.fetchAppearance).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5000);
    await pending;
    expect(store.ready).toBe(false);

    mocks.fetchAppearance.mockResolvedValueOnce({ theme: 'dark', accent: 'slate' });
    await store.load();
    expect(store.ready).toBe(true);
    expect(store.accent).toBe('slate');
  });

  it('preserves saved appearance on failure, blocks viewer writes, and preserves admin browser override on save', async () => {
    const store = useAppearanceStore();
    store.apply({ theme: 'light', accent: 'blue' });
    store.setBrowserTheme('dark');

    mocks.updateAppearance.mockRejectedValueOnce(new Error('offline'));
    expect(await store.save({ theme: 'system', accent: 'teal' })).toBe(false);
    expect(store.theme).toBe('light');
    expect(store.error).toBe('appearance.saveError');

    mocks.updateAppearance.mockResolvedValueOnce({ theme: 'system', accent: 'teal' });
    expect(await store.save({ theme: 'system', accent: 'teal' })).toBe(true);
    expect(store.theme).toBe('system');
    expect(store.accent).toBe('teal');
    expect(store.browserTheme).toBe('dark');
    expect(mocks.setTheme).toHaveBeenLastCalledWith('dark');

    mocks.admin = false;
    mocks.updateAppearance.mockClear();
    expect(await store.save({ theme: 'light', accent: 'rose' })).toBe(false);
    expect(mocks.updateAppearance).not.toHaveBeenCalled();
  });

  it('does not let an older read overwrite a successful save', async () => {
    const store = useAppearanceStore();
    store.apply({ theme: 'light', accent: 'blue' });
    let finish!: (value: unknown) => void;
    mocks.fetchAppearance.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = store.load();
    mocks.updateAppearance.mockResolvedValueOnce({ theme: 'dark', accent: 'teal' });
    await store.save({ theme: 'dark', accent: 'teal' });
    finish({ theme: 'light', accent: 'blue' });
    await pending;
    expect(store.theme).toBe('dark');
    expect(store.accent).toBe('teal');
  });
});
