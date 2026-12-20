import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { i18n } from '../locales';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import type { AppStatus } from '../types/api';
import AppShell from './AppShell.vue';

enableAutoUnmount(afterEach);
const storageKey = 'cosgallery.sidebar-expanded.v1';
async function setup() {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', component: { template: '<p>Home</p>' } },
    { path: '/library', component: { template: '<p>Library</p>' } },
    { path: '/archive-catalog', name: 'archive-catalog', component: { template: '<p>Catalog</p>' } },
    { path: '/creator-admission/local', meta: { admission: true }, component: { template: '<p>Local</p>' } }
  ] });
  await router.push('/');
  await router.isReady();
  const wrapper = mount(AppShell, { global: { plugins: [createPinia(), router], stubs: {
    TopNav: true,
    SidebarNav: {
      props: ['expanded'],
      emits: ['expanded-change', 'open-display-preferences'],
      template: '<div><button data-test="sidebar-intent" :aria-expanded="expanded" @click="$emit(\'expanded-change\', !expanded)">Change interaction intent</button><button data-test="open-display-prefs" class="sidebar__more" @click="$emit(\'open-display-preferences\', $event.currentTarget)">More</button></div>'
    }
  } } });
  await flushPromises();
  return { wrapper, router, toggle: () => wrapper.get('[data-test="sidebar-intent"]') };
}

describe('sidebar interaction state', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('uses wider mobile content only for the ledger and admission workspaces', async () => {
    const { wrapper, router } = await setup();
    for (const path of ['/archive-catalog', '/creator-admission/local']) {
      await router.push(path);
      expect(wrapper.get('main').classes()).toContain('px-3');
    }
    await router.push('/library');
    expect(wrapper.get('main').classes()).toContain('px-10');
  });

  it('shares expansion intent with the shell width and retains it across route rendering', async () => {
    const { wrapper, router, toggle } = await setup();
    expect(toggle().attributes('aria-expanded')).toBe('false');
    await toggle().trigger('click');
    expect(toggle().attributes('aria-expanded')).toBe('true');
    expect(wrapper.get('.app-shell').classes()).toContain('app-shell--sidebar-expanded');
    await router.push('/library');
    expect(toggle().attributes('aria-expanded')).toBe('true');
    await toggle().trigger('click');
    expect(wrapper.get('.app-shell').classes()).not.toContain('app-shell--sidebar-expanded');
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it.each(['true', 'false', 'broken-value'])('ignores old stored %s without changing or deleting it', async stored => {
    localStorage.setItem(storageKey, stored);
    const { toggle } = await setup();
    expect(toggle().attributes('aria-expanded')).toBe('false');
    await toggle().trigger('click');
    await toggle().trigger('click');
    expect(localStorage.getItem(storageKey)).toBe(stored);
  });

  it('never accesses the retired storage preference even when storage would throw', async () => {
    const get = Storage.prototype.getItem, set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function(key) { if (key === storageKey) throw new DOMException('Blocked', 'SecurityError'); return get.call(this, key); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(key, value) { if (key === storageKey) throw new DOMException('Blocked', 'SecurityError'); return set.call(this, key, value); });
    const { toggle } = await setup();
    expect(toggle().attributes('aria-expanded')).toBe('false');
    await toggle().trigger('click');
    expect(toggle().attributes('aria-expanded')).toBe('true');
    await toggle().trigger('click');
    expect(toggle().attributes('aria-expanded')).toBe('false');
    expect(vi.mocked(Storage.prototype.getItem).mock.calls.some(([key]) => key === storageKey)).toBe(false);
    expect(vi.mocked(Storage.prototype.setItem).mock.calls.some(([key]) => key === storageKey)).toBe(false);
  });

  it.each([
    ['rebuild', '正在重建图库', 'Rebuilding library'],
    ['rebuild-thumbnails', '正在重新生成缩略图', 'Regenerating thumbnails'],
    ['manual', '正在扫描图库', 'Scanning library']
  ] as const)('shows non-blocking activity panel with localized zh title for %s without sticky bottom banner', async (scanReason, expectedZh, oldEn) => {
    i18n.global.locale.value = 'zh';
    const pinia = createPinia();
    setActivePinia(pinia);
    useAuthStore(pinia).$patch({
      role: 'admin',
      authenticated: true,
      capabilities: {
        canManageLibrary: true,
        canAccessSettings: true,
        canDeleteMedia: true,
        canUseLocalFavorites: true,
        canUseSharedLikes: false,
        canUseLocalCollections: true
      }
    });
    useAppStore(pinia).$patch({
      stats: {
        scan: {
          isScanning: true,
          scanReason,
          phase: 'discovery',
          discoveredFolders: 1,
          processedFolders: 0,
          discoveredImages: 1,
          processedImages: 0,
          operation: {
            id: 'a5a784a8-63e4-44a7-9647-233ed410c317',
            state: 'running',
            controls: scanReason === 'manual' ? ['cancel'] : []
          }
        }
      } as unknown as AppStatus
    });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<p>Home</p>' } },
        { path: '/library', name: 'library', component: { template: '<p>Library</p>' } },
        { path: '/settings', name: 'settings', component: { template: '<p>Settings</p>' } }
      ]
    });
    await router.push('/');
    await router.isReady();
    const wrapper = mount(AppShell, {
      attachTo: document.body,
      global: {
        plugins: [pinia, router],
        stubs: {
          TopNav: true,
          SidebarNav: {
            props: ['expanded', 'panelOpen'],
            template: '<div><slot name="activity" /></div>'
          }
        }
      }
    });
    await flushPromises();

    // No fixed bottom sticky scan bar exists anywhere in the shell.
    expect(wrapper.find('.app-shell__scan-status').exists()).toBe(false);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // Open the opt-in activity panel via the sidebar trigger.
    const trigger = wrapper.get('[data-test="scan-activity-trigger"]');
    await trigger.trigger('click');
    await flushPromises();

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain(expectedZh);
    expect(dialog!.textContent).not.toContain(oldEn);
    // Cancel-only: never render Pause or Resume controls.
    expect(dialog!.textContent).not.toContain('暂停');
    expect(dialog!.textContent).not.toContain('Pause');
    expect(dialog!.textContent).not.toContain('Resume');
    if (scanReason === 'manual') {
      expect(dialog!.textContent).toContain('取消扫描');
    } else {
      expect(dialog!.textContent).not.toContain('取消扫描');
    }

    // Pressing Escape closes the dialog.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flushPromises();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it('hides cancel controls from non-admin viewers in the activity panel', async () => {
    i18n.global.locale.value = 'en';
    const pinia = createPinia();
    setActivePinia(pinia);
    useAuthStore(pinia).$patch({
      role: 'viewer',
      authenticated: true,
      capabilities: {
        canManageLibrary: false,
        canAccessSettings: false,
        canDeleteMedia: false,
        canUseLocalFavorites: true,
        canUseSharedLikes: false,
        canUseLocalCollections: true
      }
    });
    useAppStore(pinia).$patch({
      stats: {
        scan: {
          isScanning: true,
          scanReason: 'manual',
          phase: 'derivatives',
          queuedDerivativeJobs: 4,
          processedDerivativeJobs: 2,
          generatedThumbnails: 2,
          generatedPreviews: 0,
          operation: {
            state: 'running',
            controls: []
          }
        }
      } as unknown as AppStatus
    });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<p>Home</p>' } },
        { path: '/library', name: 'library', component: { template: '<p>Library</p>' } },
        { path: '/settings', name: 'settings', component: { template: '<p>Settings</p>' } }
      ]
    });
    await router.push('/');
    await router.isReady();
    const wrapper = mount(AppShell, {
      attachTo: document.body,
      global: {
        plugins: [pinia, router],
        stubs: {
          TopNav: true,
          SidebarNav: {
            props: ['expanded', 'panelOpen'],
            template: '<div><slot name="activity" /></div>'
          }
        }
      }
    });
    await flushPromises();

    await wrapper.get('[data-test="scan-activity-trigger"]').trigger('click');
    await flushPromises();

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('Open Library');
    expect(dialog!.textContent).not.toContain('Cancel scan');
    expect(dialog!.textContent).not.toContain('Pause');
  });

  it('opens DisplayPreferencesDialog from navigation, closes on Done, and dismisses on route change', async () => {
    const { wrapper, router } = await setup();
    expect(document.body.querySelector('dialog.display-preferences-dialog')).toBeNull();

    await wrapper.get('[data-test="open-display-prefs"]').trigger('click');
    await flushPromises();
    expect(document.body.querySelector('dialog.display-preferences-dialog')).not.toBeNull();

    const doneButton = document.body.querySelector<HTMLButtonElement>('dialog.display-preferences-dialog button.btn-primary');
    doneButton?.click();
    await flushPromises();
    expect(document.body.querySelector('dialog.display-preferences-dialog')).toBeNull();

    await wrapper.get('[data-test="open-display-prefs"]').trigger('click');
    await flushPromises();
    expect(document.body.querySelector('dialog.display-preferences-dialog')).not.toBeNull();

    await router.push('/library');
    await flushPromises();
    expect(document.body.querySelector('dialog.display-preferences-dialog')).toBeNull();
  });

  it('keeps home shell active, marks nav inert, and auto-closes DisplayPreferencesDialog and ScanActivityPanel during a Home Reel overlay', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const appStore = useAppStore(pinia);
    appStore.$patch({
      stats: {
        scan: {
          isScanning: true,
          scanReason: 'manual',
          phase: 'discovery',
          discoveredFolders: 1,
          processedFolders: 0,
          discoveredImages: 1,
          processedImages: 0,
          operation: {
            id: 'a5a784a8-63e4-44a7-9647-233ed410c317',
            state: 'running',
            controls: ['cancel']
          }
        }
      } as unknown as AppStatus
    });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'home', component: { template: '<p>Home</p>' } },
        { path: '/library', name: 'library', component: { template: '<p>Library</p>' } },
        { path: '/settings', name: 'settings', component: { template: '<p>Settings</p>' } },
        { path: '/reels/:id?', name: 'reels', meta: { shell: 'reels' }, component: { template: '<p>Reels</p>' } }
      ]
    });

    await router.push('/');
    await router.isReady();

    const wrapper = mount(AppShell, {
      attachTo: document.body,
      global: {
        plugins: [pinia, router],
        stubs: {
          SidebarNav: {
            emits: ['open-display-preferences'],
            template: '<aside data-test="sidebar"><slot name="activity" /><button data-test="open-display-prefs" @click="$emit(\'open-display-preferences\', $event.currentTarget)">More</button></aside>'
          },
          TopNav: { template: '<nav data-test="top-nav" />' }
        }
      }
    });
    await flushPromises();

    // Open DisplayPreferencesDialog on Home, then open ScanActivityPanel -> mutually exclusive.
    await wrapper.get('[data-test="open-display-prefs"]').trigger('click');
    await flushPromises();
    expect(document.body.querySelector('dialog.display-preferences-dialog')).not.toBeNull();

    await wrapper.get('[data-test="scan-activity-trigger"]').trigger('click');
    await flushPromises();
    expect(document.body.querySelector('dialog.display-preferences-dialog')).toBeNull();
    expect(document.body.querySelector('#scan-activity-details')).not.toBeNull();

    // Opening Home Reel overlay auto-closes ScanActivityPanel and marks nav inert.
    appStore.setReelModalBackground('/');
    await router.push('/reels/42?from=home');
    await flushPromises();

    expect(document.body.querySelector('#scan-activity-details')).toBeNull();
    expect(document.body.querySelector('dialog.display-preferences-dialog')).toBeNull();
    expect(wrapper.get('.app-shell').classes()).toContain('app-shell--home');
    expect(wrapper.get('.app-shell').classes()).not.toContain('app-shell--reels');
    expect(wrapper.get('[data-test="sidebar"]').attributes('inert')).toBeDefined();
    expect(wrapper.get('[data-test="sidebar"]').attributes('aria-hidden')).toBe('true');
    expect(wrapper.get('[data-test="top-nav"]').attributes('inert')).toBeDefined();
    expect(wrapper.get('[data-test="top-nav"]').attributes('aria-hidden')).toBe('true');

    // Return to Home, open DisplayPreferencesDialog, then re-open Home Reel overlay -> auto-closes DisplayPreferencesDialog too.
    await router.push('/');
    await flushPromises();
    await wrapper.get('[data-test="open-display-prefs"]').trigger('click');
    await flushPromises();
    expect(document.body.querySelector('dialog.display-preferences-dialog')).not.toBeNull();

    appStore.setReelModalBackground('/');
    await router.push('/reels/42?from=home');
    await flushPromises();
    expect(document.body.querySelector('dialog.display-preferences-dialog')).toBeNull();

    // Standalone Reels drops home shell and restores interactive nav.
    appStore.clearReelModalBackground();
    await router.push('/reels/42');
    await flushPromises();

    expect(wrapper.get('.app-shell').classes()).toContain('app-shell--reels');
    expect(wrapper.get('.app-shell').classes()).not.toContain('app-shell--home');
    expect(wrapper.get('[data-test="sidebar"]').attributes('inert')).toBeUndefined();
    expect(wrapper.get('[data-test="sidebar"]').attributes('aria-hidden')).toBeUndefined();
    expect(wrapper.get('[data-test="top-nav"]').attributes('inert')).toBeUndefined();
    expect(wrapper.get('[data-test="top-nav"]').attributes('aria-hidden')).toBeUndefined();
  });

  it('passes aria-hidden="true" and inert onto unstubbed SidebarNav and TopNav roots during a Home Reel overlay', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const pinia = createPinia();
    setActivePinia(pinia);
    const appStore = useAppStore(pinia);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'home', component: { template: '<p>Home</p>' } },
        { path: '/reels/:id?', name: 'reels', meta: { shell: 'reels' }, component: { template: '<p>Reels</p>' } },
        { path: '/explore', name: 'explore', component: { template: '<p>Explore</p>' } },
        { path: '/library', name: 'library', component: { template: '<p>Library</p>' } },
        { path: '/places', name: 'places', component: { template: '<p>Places</p>' } },
        { path: '/likes', name: 'likes', component: { template: '<p>Likes</p>' } },
        { path: '/collections', name: 'collections', component: { template: '<p>Collections</p>' } },
        { path: '/trash', name: 'trash', component: { template: '<p>Trash</p>' } },
        { path: '/settings', name: 'settings', component: { template: '<p>Settings</p>' } },
        { path: '/archive-catalog', name: 'archive-catalog', component: { template: '<p>Catalog</p>' } },
        { path: '/creator-admission', name: 'creator-admission', component: { template: '<p>Admission</p>' } }
      ]
    });
    await router.push('/');
    await router.isReady();

    const wrapper = mount(AppShell, {
      attachTo: document.body,
      global: { plugins: [pinia, router] }
    });
    await flushPromises();

    appStore.setReelModalBackground('/');
    await router.push('/reels/42?from=home');
    await flushPromises();

    const sidebarAside = wrapper.get('aside.sidebar');
    const mobileNav = wrapper.get('nav.mobile-nav');
    expect(sidebarAside.attributes('inert')).toBeDefined();
    expect(sidebarAside.attributes('aria-hidden')).toBe('true');
    expect(mobileNav.attributes('inert')).toBeDefined();
    expect(mobileNav.attributes('aria-hidden')).toBe('true');

    await router.push('/');
    await flushPromises();
    expect(sidebarAside.attributes('inert')).toBeUndefined();
    expect(sidebarAside.attributes('aria-hidden')).toBeUndefined();
    expect(mobileNav.attributes('inert')).toBeUndefined();
    expect(mobileNav.attributes('aria-hidden')).toBeUndefined();
  });
});
