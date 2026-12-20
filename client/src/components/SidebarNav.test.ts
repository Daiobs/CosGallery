import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import SidebarNav from './SidebarNav.vue';
import TopNav from './TopNav.vue';
import { usePlacesStore } from '../stores/places';
import { useFoldersStore } from '../stores/folders';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import type { AppStatus, FolderSummary, PlaceDetail, ScanProgress } from '../types/api';
import { i18n } from '../locales';
import * as galleryApi from '../api/gallery';
import { admissionDefaultDestination } from '../utils/creator-admission-navigation';
import { readSidebarInteraction, saveSidebarPreference, SIDEBAR_INTERACTION_KEY, SIDEBAR_CLICK_EXPANDED_KEY } from '../utils/sidebar-preferences';

function createIdleScanProgress(): ScanProgress {
  return {
    isScanning: false,
    scanReason: null,
    phase: 'idle',
    startedAt: null,
    runId: null,
    migrationTotalRows: 0,
    processedMigrationRows: 0,
    migratedDerivativeFiles: 0,
    missingDerivativeFiles: 0,
    repairedDerivativeFiles: 0,
    backfilledAssetKeys: 0,
    discoveredFolders: 0,
    processedFolders: 0,
    discoveredImages: 0,
    processedImages: 0,
    queuedDerivativeJobs: 0,
    processedDerivativeJobs: 0,
    generatedThumbnails: 0,
    generatedPreviews: 0,
    currentOperation: null,
    currentFile: null,
    currentPhaseMessage: null,
    currentFolder: null,
    lastCompletedScan: null
  };
}

enableAutoUnmount(afterEach);

async function setup(folders: FolderSummary[] = [], recentHistory: string[] = []) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useFoldersStore().items = folders;
  useAppStore().recentOpenedCreatorKeys = recentHistory;
  vi.spyOn(usePlacesStore(), 'fetchPlaces').mockResolvedValue(undefined);
  const component = { template: '<p>Fixture</p>' };
  const router = createRouter({ history: createMemoryHistory(), routes: [
    ...['home', 'library', 'reels', 'explore', 'places', 'likes', 'collections', 'trash', 'archive-catalog', 'work-tags', 'smart-collections', 'settings', 'folder']
      .map(name => ({ name, path: name === 'home' ? '/' : `/${name}`, component })),
    { name: 'canonical-creator', path: '/library/:creatorId', component },
    {
      name: 'creator-admission', path: '/creator-admission', component,
      redirect: admissionDefaultDestination, meta: { admission: true },
      children: [
        { name: 'upstream-radar', path: 'radar', component },
        { name: 'upstream-staging', path: 'staging', component },
        { name: 'local-admission-workspace', path: 'local', component },
        { name: 'local-admission', path: 'local/:creatorId', component }
      ]
    }
  ] });
  await router.push('/library');
  await router.isReady();
  const wrapper = mount({ components: { SidebarNav }, data: () => ({ expanded: false }),
    template: '<SidebarNav :expanded="expanded" @expanded-change="expanded = $event" />'
  }, { attachTo: document.body, global: { plugins: [pinia, router] } });
  await nextTick();
  const sidebar = wrapper.getComponent(SidebarNav);
  vi.spyOn(sidebar.element, 'getBoundingClientRect').mockImplementation(() => {
    const width = sidebar.classes().includes('sidebar--expanded') ? 240 : 77.6;
    return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 900, width, height: 900, toJSON: () => ({}) };
  });
  return { wrapper, sidebar, router };
}

async function movePointerOutside(type = 'mouse') {
  const event = new MouseEvent('pointermove', { bubbles: true, clientX: 600, clientY: 12 });
  Object.defineProperty(event, 'pointerType', { value: type });
  document.dispatchEvent(event);
  await nextTick();
}

async function pointerClick(element: Element) {
  element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
  await nextTick();
}

describe('sidebar hover intent', () => {
  beforeEach(() => {
    localStorage.setItem(SIDEBAR_INTERACTION_KEY, 'hover');
    readSidebarInteraction(true);
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(min-width: 48rem)', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('requires 100 ms dwell, delays exit by 120 ms and cancels pending collapse on reentry', async () => {
    const { sidebar } = await setup();
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(99);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
    await vi.advanceTimersByTimeAsync(1);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    await sidebar.trigger('pointerleave', { pointerType: 'mouse' });
    await vi.advanceTimersByTimeAsync(119);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(500);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    await sidebar.trigger('pointerleave', { pointerType: 'mouse' });
    await vi.advanceTimersByTimeAsync(119);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    await vi.advanceTimersByTimeAsync(1);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
  });

  it('cancels a brief pass and starts a fresh dwell when the pointer returns', async () => {
    const { sidebar } = await setup();
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(45);
    await sidebar.trigger('pointerleave', { pointerType: 'mouse' });
    await vi.advanceTimersByTimeAsync(500);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(99);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
    await vi.advanceTimersByTimeAsync(1);
    expect(sidebar.classes()).toContain('sidebar--expanded');
  });

  it('collapses after display preferences menu removal when the next pointer move is outside and no sidebar pointerleave arrives', async () => {
    const { sidebar } = await setup();
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(100);
    const more = sidebar.get('button[aria-haspopup="menu"]');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await more.trigger('click');
      expect(more.attributes('aria-expanded')).toBe('true');
      const displayPreferences = sidebar.get('button[aria-haspopup="dialog"]');
      expect(displayPreferences.find('.i-fluent-desktop-20-regular').exists()).toBe(true);
      await displayPreferences.trigger('pointermove', { pointerType: 'mouse', clientX: 144, clientY: 700 });
      await displayPreferences.trigger('click');
      expect(sidebar.emitted('openDisplayPreferences')).toHaveLength(attempt + 1);
      expect(sidebar.emitted('openDisplayPreferences')?.[attempt]?.[0]).toBe(more.element);
      expect(more.attributes('aria-expanded')).toBe('false');
    }
    await vi.advanceTimersByTimeAsync(500);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    // Removing the menu/backdrop can omit a leave event from the aside. The
    // real browser's subsequent main-content pointermove must correct the state.
    await movePointerOutside();
    await vi.advanceTimersByTimeAsync(119);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    await vi.advanceTimersByTimeAsync(1);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
  });

  it('keeps keyboard focus as an expansion hold when document pointer coordinates move outside', async () => {
    const { sidebar } = await setup();
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(100);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    const link = sidebar.get<HTMLAnchorElement>('a[href="/library"]');
    link.element.focus(); await nextTick();
    await movePointerOutside();
    await vi.advanceTimersByTimeAsync(500);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    link.element.blur(); await nextTick();
    await vi.advanceTimersByTimeAsync(119);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    await vi.advanceTimersByTimeAsync(1);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
  });

  it('does not treat a descendant menu enter outside the physical rail as hover after menu removal', async () => {
    const { sidebar } = await setup();
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(100);
    await sidebar.get('button[aria-haspopup="menu"]').trigger('click');
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 280, clientY: 700 });
    await vi.advanceTimersByTimeAsync(200);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await nextTick();
    await vi.advanceTimersByTimeAsync(120);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
  });

  it('preserves the explicit coarse-pointer toggle and ignores hover coordinates', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const { sidebar } = await setup();
    await sidebar.trigger('pointerenter', { pointerType: 'touch', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(200);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
    await sidebar.get('[data-test="sidebar-expand"]').trigger('click');
    await movePointerOutside('touch'); await movePointerOutside('mouse');
    await vi.advanceTimersByTimeAsync(500);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    await sidebar.get('[data-test="sidebar-collapse"]').trigger('click');
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
  });

  it.each(['cosplay', 'portrait', 'selfie', 'fuliji'])('collapses after leaving %s while preserving its open list and selected route', async label => {
    const { sidebar, router } = await setup();
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(100);
    const toggle = sidebar.get('button[aria-label="展开图库分类"]');
    await toggle.trigger('click');
    await sidebar.get(`.library-nav__menu a[href="/library?label=${label}"]`).trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.query).toEqual({ label });
    await sidebar.trigger('pointerleave', { pointerType: 'mouse' });
    await vi.advanceTimersByTimeAsync(119);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    await vi.advanceTimersByTimeAsync(1);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
    expect(toggle.attributes('aria-expanded')).toBe('true');
    expect(toggle.attributes('disabled')).toBeDefined();
    expect(sidebar.find('.library-nav__menu').exists()).toBe(false);
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(100);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    expect(sidebar.get(`.library-nav__menu a[href="/library?label=${label}"]`).attributes('aria-current')).toBe('page');
    expect(sidebar.findAll('.library-nav__menu a')).toHaveLength(4);
    await sidebar.trigger('pointerleave', { pointerType: 'mouse' });
    await vi.advanceTimersByTimeAsync(60);
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(500);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    expect(router.currentRoute.value.query).toEqual({ label });
  });
});

describe('personal sidebar interaction', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.removeItem(SIDEBAR_INTERACTION_KEY);
    localStorage.removeItem(SIDEBAR_CLICK_EXPANDED_KEY);
    readSidebarInteraction(true);
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(min-width: 48rem)', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('defaults to click mode and ignores pointer and keyboard focus expansion', async () => {
    const { sidebar } = await setup();
    expect(sidebar.find('[data-test="sidebar-expand"]').exists()).toBe(true);
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    sidebar.get<HTMLAnchorElement>('a[href="/library"]').element.focus();
    await vi.advanceTimersByTimeAsync(400);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
    await sidebar.get('[data-test="sidebar-expand"]').trigger('click');
    await movePointerOutside();
    await vi.advanceTimersByTimeAsync(400);
    expect(sidebar.classes()).toContain('sidebar--expanded');
  });

  it('remembers both expanded and collapsed choices across remounts', async () => {
    const first = await setup();
    await first.sidebar.get('[data-test="sidebar-expand"]').trigger('click');
    expect(localStorage.getItem(SIDEBAR_CLICK_EXPANDED_KEY)).toBe('true');
    first.wrapper.unmount();
    const second = await setup();
    expect(second.sidebar.classes()).toContain('sidebar--expanded');
    await second.sidebar.get('[data-test="sidebar-collapse"]').trigger('click');
    expect(localStorage.getItem(SIDEBAR_CLICK_EXPANDED_KEY)).toBe('false');
    second.wrapper.unmount();
    const third = await setup();
    expect(third.sidebar.classes()).not.toContain('sidebar--expanded');
  });

  it('switches modes without stale hover timers overwriting the remembered click choice', async () => {
    localStorage.setItem(SIDEBAR_INTERACTION_KEY, 'hover');
    const { sidebar } = await setup();
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(45);
    saveSidebarPreference(SIDEBAR_INTERACTION_KEY, 'click');
    await vi.advanceTimersByTimeAsync(400);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
    expect(localStorage.getItem(SIDEBAR_INTERACTION_KEY)).toBe('click');
    await pointerClick(sidebar.get('[data-test="sidebar-expand"]').element);
    const settingsControl = document.createElement('select'); document.body.append(settingsControl); settingsControl.focus();
    saveSidebarPreference(SIDEBAR_INTERACTION_KEY, 'hover');
    expect(document.activeElement).toBe(settingsControl);
    await movePointerOutside();
    await vi.advanceTimersByTimeAsync(120);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
    expect(sidebar.find('[data-test="sidebar-expand"]').exists()).toBe(true);
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(100);
    saveSidebarPreference(SIDEBAR_INTERACTION_KEY, 'click'); await nextTick();
    expect(sidebar.classes()).toContain('sidebar--expanded');
    settingsControl.remove();
  });

  it('keeps category choice independent from click mode collapse', async () => {
    const { sidebar, router } = await setup();
    await sidebar.get('[data-test="sidebar-expand"]').trigger('click');
    await sidebar.get('button[aria-label="展开图库分类"]').trigger('click');
    await sidebar.get('.library-nav__menu a[href="/library?label=selfie"]').trigger('click');
    await flushPromises();
    await sidebar.get('[data-test="sidebar-collapse"]').trigger('pointerdown');
    await sidebar.get('[data-test="sidebar-collapse"]').trigger('click');
    expect(sidebar.find('.library-nav__menu').exists()).toBe(false);
    await sidebar.get('[data-test="sidebar-expand"]').trigger('pointerdown');
    await sidebar.get('[data-test="sidebar-expand"]').trigger('click');
    expect(router.currentRoute.value.query.label).toBe('selfie');
    expect(sidebar.get('.library-nav__menu a[href="/library?label=selfie"]').attributes('aria-current')).toBe('page');
  });

  it('falls back to click mode for an invalid stored mode and remains usable if storage fails', async () => {
    localStorage.setItem(SIDEBAR_INTERACTION_KEY, 'invalid');
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    const { sidebar } = await setup();
    await pointerClick(sidebar.get('[data-test="sidebar-expand"]').element);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    saveSidebarPreference(SIDEBAR_INTERACTION_KEY, 'hover');
    await vi.advanceTimersByTimeAsync(120);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
  });

  it('preserves keyboard focus expansion when another tab switches to hover without stealing focus', async () => {
    const { sidebar } = await setup();
    await sidebar.get('[data-test="sidebar-expand"]').trigger('click');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    const link = sidebar.get<HTMLAnchorElement>('a[href="/library"]');
    link.element.focus();
    await nextTick();
    localStorage.setItem(SIDEBAR_INTERACTION_KEY, 'hover');
    window.dispatchEvent(new StorageEvent('storage', { key: SIDEBAR_INTERACTION_KEY }));
    await vi.advanceTimersByTimeAsync(450);
    expect(sidebar.classes()).toContain('sidebar--expanded');
    expect(document.activeElement).toBe(link.element);
    link.element.blur();
    await nextTick();
    await vi.advanceTimersByTimeAsync(120);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
  });

  it('synchronizes sidebar preference events without touching unrelated storage', async () => {
    const { sidebar } = await setup();
    localStorage.setItem('retained-preference', 'unchanged');
    localStorage.setItem(SIDEBAR_CLICK_EXPANDED_KEY, 'true');
    window.dispatchEvent(new StorageEvent('storage', { key: SIDEBAR_CLICK_EXPANDED_KEY }));
    await nextTick();
    expect(sidebar.classes()).toContain('sidebar--expanded');
    localStorage.setItem(SIDEBAR_INTERACTION_KEY, 'hover');
    window.dispatchEvent(new StorageEvent('storage', { key: SIDEBAR_INTERACTION_KEY }));
    await vi.advanceTimersByTimeAsync(120);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
    expect(localStorage.getItem('retained-preference')).toBe('unchanged');
  });

  it('opens at the brand without navigation, collapses at the header and restores keyboard focus', async () => {
    const { sidebar, router } = await setup();
    const brand = sidebar.get<HTMLButtonElement>('[data-test="sidebar-expand"]');
    brand.element.focus();
    await brand.trigger('click');
    await nextTick();
    expect(router.currentRoute.value.path).toBe('/library');
    const collapse = sidebar.get<HTMLButtonElement>('[data-test="sidebar-collapse"]');
    expect(document.activeElement).toBe(collapse.element);
    await collapse.trigger('click'); await nextTick();
    expect(document.activeElement).toBe(sidebar.get('[data-test="sidebar-expand"]').element);
    expect(sidebar.find('[data-test="sidebar-collapse"]').exists()).toBe(false);
    expect(sidebar.find('[data-test="sidebar-toggle"]').exists()).toBe(false);
    await sidebar.get('a[href="/"]').trigger('click'); await flushPromises();
    expect(router.currentRoute.value.path).toBe('/');
  });

  it('keeps a manual hover collapse closed until the pointer leaves and returns', async () => {
    localStorage.setItem(SIDEBAR_INTERACTION_KEY, 'hover');
    const { sidebar } = await setup();
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(100);
    await sidebar.get('[data-test="sidebar-collapse"]').trigger('click'); await nextTick();
    await vi.advanceTimersByTimeAsync(500);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
    expect(document.activeElement).toBe(sidebar.get('[data-test="sidebar-expand"]').element);
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(500);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
    await movePointerOutside();
    await sidebar.trigger('pointerenter', { pointerType: 'mouse', clientX: 18, clientY: 220 });
    await vi.advanceTimersByTimeAsync(99);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
    await vi.advanceTimersByTimeAsync(1);
    expect(sidebar.classes()).toContain('sidebar--expanded');
  });

  it('can reopen hover mode explicitly or by a fresh keyboard move after manual collapse', async () => {
    localStorage.setItem(SIDEBAR_INTERACTION_KEY, 'hover');
    const { sidebar } = await setup();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    sidebar.get<HTMLButtonElement>('[data-test="sidebar-expand"]').element.focus();
    await sidebar.get('[data-test="sidebar-expand"]').trigger('click');
    await nextTick();
    expect(sidebar.classes()).toContain('sidebar--expanded');
    await sidebar.get('[data-test="sidebar-collapse"]').trigger('click'); await nextTick();
    await vi.advanceTimersByTimeAsync(500);
    expect(sidebar.classes()).not.toContain('sidebar--expanded');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    sidebar.get<HTMLAnchorElement>('a[href="/"]').element.focus(); await nextTick();
    expect(sidebar.classes()).toContain('sidebar--expanded');
  });

  it('does not expose the mode setting or admin settings link to anonymous visitors', async () => {
    const { sidebar } = await setup();
    useAuthStore().$patch({ enabled: true, role: 'anonymous', capabilities: { canAccessSettings: false } });
    await sidebar.get('button[aria-haspopup="menu"]').trigger('click');
    expect(sidebar.find('[data-test="sidebar-interaction"]').exists()).toBe(false);
    expect(sidebar.find('a[href="/settings"]').exists()).toBe(false);
    expect(sidebar.find('[data-test="sidebar-expand"]').exists()).toBe(true);
  });
});

describe('gallery statistics placement', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('replaces recent creators without changing stored browsing history', async () => {
    i18n.global.locale.value = 'zh';
    const { sidebar, wrapper } = await setup([], ['creator:42']);
    expect(sidebar.text()).toContain('图库统计');
    expect(sidebar.text()).not.toContain('最近浏览');
    expect(sidebar.find('.sidebar__folder').exists()).toBe(false);
    expect(sidebar.get('.sidebar__statistics').attributes('aria-hidden')).toBe('true');
    await wrapper.setData({ expanded: true });
    expect(sidebar.get('.sidebar__statistics').attributes('aria-hidden')).toBe('false');
    expect(useAppStore().recentOpenedCreatorKeys).toEqual(['creator:42']);
  });

  it('keeps Home active instead of Reels while a Home Reel overlay is open, and activates Reels on standalone routes', async () => {
    const { sidebar, router } = await setup();
    const appStore = useAppStore();
    appStore.setReelModalBackground('/');
    await router.push({ name: 'reels', query: { from: 'home' } });
    await flushPromises();

    const homeLink = sidebar.get('a[href="/"]');
    const reelsLink = sidebar.get('a[href="/reels"]');
    expect(homeLink.classes()).toContain('router-link-active');
    expect(homeLink.find('.i-fluent-home-16-filled').exists()).toBe(true);
    expect(reelsLink.classes()).not.toContain('router-link-active');
    expect(reelsLink.find('.i-fluent-play-circle-24-regular').exists()).toBe(true);

    appStore.clearReelModalBackground();
    await router.push({ name: 'reels' });
    await flushPromises();

    expect(homeLink.classes()).not.toContain('router-link-active');
    expect(reelsLink.classes()).toContain('router-link-active');
    expect(reelsLink.find('.i-fluent-play-circle-24-filled').exists()).toBe(true);
  });

  it('hides visible version text above the brand logo while preserving the build identity tooltip and theme-aware likes badge', async () => {
    const { sidebar } = await setup();
    useAuthStore().$patch({
      role: 'admin',
      authenticated: true,
      capabilities: {
        canUseLocalFavorites: true,
        canUseSharedLikes: false
      }
    });
    await flushPromises();

    const brand = sidebar.get('.sidebar__brand');
    expect(brand.text().trim()).toBe('');
    expect(brand.attributes('title')).toContain(__APP_VERSION__);

    const badge = sidebar.get('.sidebar__badge');
    expect(badge.classes()).toContain('text-text');
    expect(badge.classes()).not.toContain('bg-white/12');
    expect(badge.classes()).not.toContain('text-white/86');
  });

  it('hides all catalog and admission links without settings access on desktop and mobile', async () => {
    const { sidebar, router } = await setup();
    useAuthStore().$patch({ capabilities: { canAccessSettings: false } });
    const topNav = mount(TopNav, { global: { plugins: [router] } });
    for (const menu of [sidebar, topNav]) {
      await menu.get('button[aria-haspopup="menu"]').trigger('click');
      expect(menu.find('a[href^="/archive-catalog"],a[href^="/creator-admission"]').exists()).toBe(false);
    }
  });

  it('opens each workflow directly, keeping only the active destination marked on both menus', async () => {
    const { sidebar, router } = await setup();
    useAuthStore().$patch({ capabilities: { canAccessSettings: true } });
    const topNav = mount(TopNav, { global: { plugins: [router] } });
    const paths = [
      '/archive-catalog', '/archive-catalog?workspace=resources',
      '/creator-admission', '/creator-admission/staging', '/creator-admission/local'
    ];
    for (const menu of [sidebar, topNav]) {
      const button = menu.get('button[aria-haspopup="menu"]');
      for (const path of paths) {
        await router.push('/library?creatorId=7&collection=prior&workspace=resources&rosterPage=2#prior');
        await button.trigger('click');
        await menu.get(`a[href="${path}"]`).trigger('click');
        await flushPromises();
        expect(router.currentRoute.value.fullPath).toBe(path === '/creator-admission' ? '/creator-admission/radar' : path);
        expect(button.attributes('aria-expanded')).toBe('false');
        await button.trigger('click');
        const current = menu.findAll('a[aria-current="page"][href^="/archive-catalog"],a[aria-current="page"][href^="/creator-admission"]');
        expect(current.map(link => link.attributes('href'))).toEqual([path]);
        await button.trigger('click');
      }
      await router.push('/creator-admission/local/17?batch=example');
      await button.trigger('click');
      expect(menu.get('a[href="/creator-admission/local"]').attributes('aria-current')).toBe('page');
    }
  });

  it('keeps the catalog scope, filters, page and hash when switching workspaces from More', async () => {
    const { sidebar, router } = await setup();
    useAuthStore().$patch({ capabilities: { canAccessSettings: true } });
    const topNav = mount(TopNav, { global: { plugins: [router] } });
    for (const menu of [sidebar, topNav]) {
      for (const scope of [{ creatorId: '17' }, { scope: 'all' }]) {
        const context = { ...scope, rosterQuery: 'Example', rosterPage: '3', rosterHasLocal: 'yes' };
        await router.push({
          name: 'archive-catalog', hash: '#results',
          query: { ...context, workspace: 'roster', manageCreator: '17', manageTab: 'profile' }
        });
        for (const [link, workspace] of [['shortcut', 'resources'], ['main', 'roster']]) {
          await menu.get('button[aria-haspopup="menu"]').trigger('click');
          await menu.get(`a.workflow-${link}[href^="/archive-catalog"]`).trigger('click');
          await flushPromises();
          expect(router.currentRoute.value.query).toEqual({ ...context, workspace });
          expect(router.currentRoute.value.hash).toBe('#results');
        }
      }
    }
  });

  it('leaves modified shortcut clicks to the browser without changing the current page', async () => {
    const { sidebar, router } = await setup();
    useAuthStore().$patch({ capabilities: { canAccessSettings: true } });
    const topNav = mount(TopNav, { global: { plugins: [router] } });
    for (const menu of [sidebar, topNav]) {
      await menu.get('button[aria-haspopup="menu"]').trigger('click');
      const shortcut = menu.get('a[href="/archive-catalog?workspace=resources"]');
      let handled: boolean | undefined;
      shortcut.element.addEventListener('click', event => {
        handled = event.defaultPrevented;
        event.preventDefault(); // no actual browser navigation in jsdom
      });
      await shortcut.trigger('click', { ctrlKey: true });
      await flushPromises();
      expect(handled).toBe(false);
      expect(router.currentRoute.value.fullPath).toBe('/library');
    }
  });

  it('uses localized nav.creatorAdmission label across zh/en/es in both SidebarNav and TopNav', async () => {
    const { sidebar, router } = await setup();
    useAuthStore().$patch({
      role: 'admin',
      authenticated: true,
      enabled: true,
      capabilities: { canAccessSettings: true }
    });
    const topNav = mount(TopNav, { global: { plugins: [router] } });
    await flushPromises();

    await sidebar.get('button[aria-haspopup="menu"]').trigger('click');
    await topNav.get('button[aria-haspopup="menu"]').trigger('click');

    const expectedByLocale = [
      ['zh', '博主入库', '作品标签', '智能合集', '资源目录', '转存与解包', '本地入库'],
      ['en', 'Creator admission', 'Work tags', 'Smart collections', 'Resources', 'Save & unpack', 'Local import'],
      ['es', 'Admisión de creadores', 'Etiquetas de obra', 'Colecciones inteligentes', 'Recursos', 'Guardar y extraer', 'Importar localmente']
    ] as const;

    for (const [locale, expectedLabel, expectedWorkTagsLabel, expectedSmartCollectionsLabel, resources, staging, local] of expectedByLocale) {
      i18n.global.locale.value = locale;
      await nextTick();
      expect(sidebar.get('a[href="/creator-admission"]').text()).toBe(expectedLabel);
      expect(topNav.get('a[href="/creator-admission"]').text()).toBe(expectedLabel);
      for (const menu of [sidebar, topNav]) {
        expect(menu.get('a[href="/archive-catalog?workspace=resources"]').text()).toBe(resources);
        expect(menu.get('a[href="/creator-admission/staging"]').text()).toBe(staging);
        expect(menu.get('a[href="/creator-admission/local"]').text()).toBe(local);
      }
      expect(sidebar.get('[data-test="sidebar-work-tags-link"]').text()).toBe(expectedWorkTagsLabel);
      expect(topNav.get('[data-test="mobile-work-tags-link"]').text()).toBe(expectedWorkTagsLabel);
      expect(sidebar.get('[data-test="sidebar-smart-collections-link"]').text()).toBe(expectedSmartCollectionsLabel);
      expect(topNav.get('[data-test="mobile-smart-collections-link"]').text()).toBe(expectedSmartCollectionsLabel);
    }

    i18n.global.locale.value = 'zh';
    topNav.unmount();
  });

  it('does not issue empty startup fetchPlaces() requests on mount and gates Places nav on stats.hasPlaces / loaded places', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const placesStore = usePlacesStore();
    const fetchSpy = vi.spyOn(placesStore, 'fetchPlaces').mockResolvedValue(undefined);
    const appStore = useAppStore();
    appStore.$patch({
      stats: {
        folders: 1,
        indexedImages: 1,
        indexedPosts: 1,
        indexedMediaAssets: 1,
        indexedCarousels: 0,
        indexedVideos: 0,
        hasPlaces: false,
        scan: createIdleScanProgress(),
        storage: { available: true, reason: null }
      }
    });

    const router = createRouter({
      history: createMemoryHistory(),
      routes: ['home', 'library', 'reels', 'explore', 'places', 'likes', 'collections', 'trash', 'archive-catalog', 'creator-admission', 'work-tags', 'smart-collections', 'settings', 'folder']
        .map((name) => ({ name, path: name === 'home' ? '/' : `/${name}`, component: { template: '<p>Fixture</p>' } }))
    });
    await router.push('/library');
    await router.isReady();

    const sidebarWrapper = mount(SidebarNav, { global: { plugins: [pinia, router] } });
    const topNavWrapper = mount(TopNav, { global: { plugins: [pinia, router] } });
    await flushPromises();

    // Zero startup /api/places requests!
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sidebarWrapper.find('a[href="/places"]').exists()).toBe(false);
    expect(topNavWrapper.find('a[href="/places"]').exists()).toBe(false);

    // When backend status signals places exist, both navs expose /places without eager fetchPlaces().
    appStore.$patch({ stats: { ...appStore.stats!, hasPlaces: true } });
    await nextTick();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sidebarWrapper.find('a[href="/places"]').exists()).toBe(true);
    expect(topNavWrapper.find('a[href="/places"]').exists()).toBe(true);

    // Once placesStore actually loads an empty list (e.g. after rebuild cleared places), hide nav cleanly.
    placesStore.$patch({ hasLoadedList: true, items: [], listError: null });
    await nextTick();
    expect(sidebarWrapper.find('a[href="/places"]').exists()).toBe(false);
    expect(topNavWrapper.find('a[href="/places"]').exists()).toBe(false);

    // 0 -> 1 live transition: after user previously visited /places (hasLoadedList=true, items=[]),
    // when appStore.fetchStats() receives hasPlaces: true, nav reappears AND placesStore invalidates
    // hasLoadedList so the next /places visit fetches the newly indexed places.
    fetchSpy.mockRestore();
    const baseStats: AppStatus = {
      folders: 1,
      indexedImages: 1,
      indexedPosts: 1,
      indexedMediaAssets: 1,
      indexedCarousels: 0,
      indexedVideos: 0,
      hasPlaces: true,
      scan: createIdleScanProgress(),
      storage: { available: true, reason: null },
      libraryIndex: { rebuildRequired: false, reason: null, ignoredRootMediaCount: 0 },
      preferences: {
        accentColor: 'purple',
        defaultLocale: 'zh',
        defaultHomeFeedMode: 'random',
        defaultReelsFeedMode: 'random',
        defaultFolderImageOrder: 'newest',
        nestedFolderTitleFormat: 'folder',
        treatStoriesAsFolders: false,
        treatCarouselsAsFolders: false
      },
      storiesMigration: {
        hasLegacyStoriesCandidates: false,
        decisionPending: false
      },
      carouselsMigration: {
        hasLegacyCarouselsCandidates: false,
        decisionPending: false
      }
    };
    const tokyoPlace: PlaceDetail = {
      id: 1,
      slug: 'tokyo',
      name: 'Tokyo',
      kind: 'city',
      isApproximate: false,
      latitude: 35.6762,
      longitude: 139.6503,
      cityName: 'Tokyo',
      admin1Name: 'Tokyo',
      countryName: 'Japan',
      countryCode: 'JP',
      description: null,
      postCount: 2
    };
    const fetchStatsSpy = vi.spyOn(galleryApi, 'fetchStats').mockResolvedValue(baseStats);
    const apiFetchPlacesSpy = vi.spyOn(galleryApi, 'fetchPlaces').mockResolvedValue({
      items: [tokyoPlace]
    });

    await appStore.fetchStats({ lightweight: true });
    await nextTick();
    expect(placesStore.hasLoadedList).toBe(false);
    expect(sidebarWrapper.find('a[href="/places"]').exists()).toBe(true);
    expect(topNavWrapper.find('a[href="/places"]').exists()).toBe(true);
    // Still zero eager /api/places request until /places actually asks for the list.
    expect(apiFetchPlacesSpy).not.toHaveBeenCalled();

    // Navigating to /places now fetches the newly indexed place instead of short-circuiting on stale cache.
    await placesStore.fetchPlaces();
    expect(apiFetchPlacesSpy).toHaveBeenCalledTimes(1);
    expect(placesStore.hasLoadedList).toBe(true);
    expect(placesStore.items).toHaveLength(1);

    // P1-4: A transient placesStore.listError must NOT permanently lock /places hidden once
    // a subsequent healthy appStore.fetchStats() reports hasPlaces: true!
    placesStore.$patch({ hasLoadedList: false, items: [], listError: 'Temporary 503 failure' });
    await nextTick();
    expect(sidebarWrapper.find('a[href="/places"]').exists()).toBe(false);
    expect(topNavWrapper.find('a[href="/places"]').exists()).toBe(false);

    fetchStatsSpy.mockResolvedValue({ ...baseStats, hasPlaces: true });
    await appStore.fetchStats({ lightweight: true });
    await nextTick();
    expect(placesStore.listError).toBeNull();
    expect(sidebarWrapper.find('a[href="/places"]').exists()).toBe(true);
    expect(topNavWrapper.find('a[href="/places"]').exists()).toBe(true);

    // 1 -> 0 live transition: when stats refresh reports hasPlaces: false, stale cached places clear and nav hides.
    await placesStore.fetchPlaces();
    expect(placesStore.items).toHaveLength(1);
    fetchStatsSpy.mockResolvedValue({ ...baseStats, hasPlaces: false });
    await appStore.fetchStats({ lightweight: true });
    await nextTick();
    expect(placesStore.hasLoadedList).toBe(false);
    expect(placesStore.items).toEqual([]);
    expect(sidebarWrapper.find('a[href="/places"]').exists()).toBe(false);
    expect(topNavWrapper.find('a[href="/places"]').exists()).toBe(false);

    // P2-1: Slow in-flight fetchPlaces() returning stale list must NOT overwrite reset() or leave loadingList stuck.
    let resolveSlowPlaces!: (payload: { items: PlaceDetail[] }) => void;
    apiFetchPlacesSpy.mockImplementationOnce(
      () => new Promise((resolve) => { resolveSlowPlaces = resolve; })
    );
    const pendingFetch = placesStore.fetchPlaces(true);
    placesStore.reset();
    expect(placesStore.loadingList).toBe(false);
    resolveSlowPlaces({ items: [tokyoPlace] });
    await pendingFetch;
    expect(placesStore.loadingList).toBe(false);
    expect(placesStore.hasLoadedList).toBe(false);
    expect(placesStore.items).toEqual([]);

    // syncAvailabilityFromStats(false) superseding an in-flight fetchPlaces() also clears loadingList cleanly.
    let resolveToFalsePlaces!: (payload: { items: PlaceDetail[] }) => void;
    apiFetchPlacesSpy.mockImplementationOnce(
      () => new Promise((resolve) => { resolveToFalsePlaces = resolve; })
    );
    const pendingToFalse = placesStore.fetchPlaces(true);
    expect(placesStore.loadingList).toBe(true);
    placesStore.syncAvailabilityFromStats(false);
    expect(placesStore.loadingList).toBe(false);
    resolveToFalsePlaces({ items: [tokyoPlace] });
    await pendingToFalse;
    expect(placesStore.loadingList).toBe(false);
    expect(placesStore.hasLoadedList).toBe(false);
    expect(placesStore.items).toEqual([]);

    // R2-P1: In-flight fetchPlaces(true) while hasLoadedList=true & items=[] superseded by
    // appStore.fetchStats() -> syncAvailabilityFromStats(true) must clear loadingList=false
    // so subsequent fetchPlaces() calls do NOT permanently deadlock (both resolve & reject paths).
    for (const outcome of ['resolve', 'reject'] as const) {
      placesStore.$patch({ hasLoadedList: true, items: [], loadingList: false, listError: null });
      let settleInFlight!: (mode: 'resolve' | 'reject') => void;
      apiFetchPlacesSpy.mockImplementationOnce(
        () => new Promise((resolve, reject) => {
          settleInFlight = (mode) => {
            if (mode === 'resolve') {
              resolve({ items: [] });
            } else {
              reject(new Error('Stale in-flight failure'));
            }
          };
        })
      );
      const inFlightRebuildFetch = placesStore.fetchPlaces(true);
      expect(placesStore.loadingList).toBe(true);

      fetchStatsSpy.mockResolvedValue({ ...baseStats, hasPlaces: true });
      await appStore.fetchStats({ lightweight: true });
      expect(placesStore.hasLoadedList).toBe(false);
      expect(placesStore.loadingList).toBe(false);

      settleInFlight(outcome);
      await inFlightRebuildFetch;
      expect(placesStore.loadingList).toBe(false);
      expect(placesStore.hasLoadedList).toBe(false);
      expect(placesStore.listError).toBeNull();

      // Next /places visit must NOT deadlock on loadingList and must successfully load places.
      const callsBeforeRecovery = apiFetchPlacesSpy.mock.calls.length;
      apiFetchPlacesSpy.mockResolvedValueOnce({ items: [tokyoPlace] });
      await placesStore.fetchPlaces();
      expect(apiFetchPlacesSpy).toHaveBeenCalledTimes(callsBeforeRecovery + 1);
      expect(placesStore.loadingList).toBe(false);
      expect(placesStore.hasLoadedList).toBe(true);
      expect(placesStore.items).toEqual([tokyoPlace]);
    }

    sidebarWrapper.unmount();
    topNavWrapper.unmount();
  });
});
