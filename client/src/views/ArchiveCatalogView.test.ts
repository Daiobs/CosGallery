const { fetchArchiveCatalogMock } = vi.hoisted(() => ({
  fetchArchiveCatalogMock: vi.fn()
}));

vi.mock('../api/gallery', () => ({
  fetchArchiveCatalog: fetchArchiveCatalogMock
}));

vi.mock('../components/ManagedCreatorRoster.vue', () => ({
  default: { name: 'ManagedCreatorRoster', template: '<div data-test="managed-roster-slot" />' }
}));

import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../stores/auth';
import ArchiveCatalogView from './ArchiveCatalogView.vue';

enableAutoUnmount(afterEach);

const emptyCatalogResponse = {
  summary: {
    creators: 0,
    liked: 0,
    kept: 0,
    unsetPreference: 0,
    r15: 0,
    r18: 0,
    unclassified: 0,
    creatorsWithSources: 0,
    sourceCollections: 0,
    remoteWorks: 0,
    localWorks: 0,
    matchedWorks: 0,
    creatorsWithLocalWorks: 0,
    creatorsWithoutLocalWorks: 0,
    unlinkedLocalFolders: 0,
    missingWorks: 0,
    unresolvedLocalWorks: 0
  },
  items: [],
  total: 0,
  page: 1,
  limit: 1
};

describe('ArchiveCatalogView', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  afterEach(() => {
    fetchSpy.mockRestore();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });

  beforeEach(() => {
    fetchArchiveCatalogMock.mockReset();
    fetchArchiveCatalogMock.mockResolvedValue(emptyCatalogResponse);
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    sessionStorage.clear();
    setActivePinia(createPinia());
  });

  it('keeps the ledger limited to its roster and resource workspaces without legacy Costuan controls', async () => {
    const wrapper = mount(ArchiveCatalogView);
    await flushPromises();
    expect(wrapper.find('[aria-label="账本工作区"] a[href="/local-admission"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="catalog-creator"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="managed-roster-slot"]')).toHaveLength(1);
    for (const name of ['source', 'staging', 'ingest']) {
      expect(wrapper.find('[data-test="workspace-' + name + '"]').exists()).toBe(false);
    }
    expect(wrapper.find('[data-test="ingest-settings"]').exists()).toBe(false);
  });

  it('shares resource entry with durable query navigation and keeps the roster instance on return', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/archive-catalog', component: ArchiveCatalogView }]
    });
    await router.push('/archive-catalog');
    await router.isReady();
    const wrapper = mount(ArchiveCatalogView, {
      global: {
        plugins: [router],
        stubs: {
          ResourceCatalog: {
            props: ['creatorId'],
            template: '<section data-test="resource-stub">{{ creatorId }}</section>'
          }
        }
      }
    });
    await flushPromises();
    expect(wrapper.find('[data-test="resource-stub"]').exists()).toBe(false);
    const roster = wrapper.findComponent({ name: 'ManagedCreatorRoster' });
    const rosterElement = wrapper.get('[data-test="managed-roster-slot"]').element;
    // The existing roster remains mounted; its internal filter/page state is not discarded.
    const instance = roster.exists()
      ? roster
      : wrapper.findAllComponents({}).find(c => c.find('[data-test="managed-roster-slot"]').exists())!;
    instance.vm.$emit('resource-catalog', 35);
    await flushPromises();
    expect(router.currentRoute.value.query).toMatchObject({ workspace: 'resources', creatorId: '35' });
    expect(wrapper.get('[data-test="resource-stub"]').text()).toBe('35');
    await wrapper.get('[data-test="workspace-roster"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="managed-roster-slot"]').element).toBe(rosterElement);
    expect(wrapper.find('[data-test="resource-stub"]').exists()).toBe(false);
    router.back();
    await new Promise(resolve => setTimeout(resolve, 10));
    await flushPromises();
    expect(wrapper.get('[data-test="resource-stub"]').text()).toBe('35');
    wrapper.unmount();
    const refreshed = mount(ArchiveCatalogView, {
      global: {
        plugins: [router],
        stubs: {
          ResourceCatalog: {
            props: ['creatorId'],
            template: '<section data-test="resource-stub">{{ creatorId }}</section>'
          }
        }
      }
    });
    await flushPromises();
    expect(refreshed.get('[data-test="resource-stub"]').text()).toBe('35');
  });

  it('defaults to all scope but never turns invalid explicit creator links into global scope', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/archive-catalog', component: ArchiveCatalogView }]
    });
    await router.push('/archive-catalog?workspace=resources');
    await router.isReady();
    const wrapper = mount(ArchiveCatalogView, {
      global: {
        plugins: [router],
        stubs: {
          ResourceCatalog: {
            name: 'ResourceCatalogTestStub',
            props: ['creatorId', 'globalScope'],
            template: '<section data-test="resource-stub" :data-global="globalScope">{{ creatorId }}</section>'
          }
        }
      }
    });
    await flushPromises();
    expect(wrapper.get('[data-test="resource-stub"]').attributes('data-global')).toBe('true');
    expect(fetchArchiveCatalogMock).not.toHaveBeenCalled();
    await router.push('/archive-catalog?workspace=resources&scope=all');
    await flushPromises();
    expect(wrapper.get('[data-test="resource-stub"]').attributes('data-global')).toBe('true');
    for (const invalid of ['invalid', '0', '-2', '1.5', '']) {
      await router.push(`/archive-catalog?workspace=resources&scope=all&creatorId=${invalid}`);
      await flushPromises();
      expect(wrapper.get('[data-test="resource-stub"]').attributes('data-global')).toBe('false');
      expect(wrapper.get('[data-test="resource-stub"]').text()).toBe('');
    }
    await router.push('/archive-catalog?workspace=resources&creatorId=35');
    await flushPromises();
    const catalog = wrapper.findComponent({ name: 'ResourceCatalogTestStub' });
    catalog.vm.$emit('all');
    await flushPromises();
    expect(router.currentRoute.value.query).toEqual({ workspace: 'resources', scope: 'all' });
    catalog.vm.$emit('select', null);
    await flushPromises();
    expect(router.currentRoute.value.query).toEqual({ workspace: 'resources' });
  });

  it('reads the latest remembered scope only on entering resources and drops a missing remembered creator', async () => {
    const auth = useAuthStore();
    const key = `cosgallery-resource-scope:${JSON.stringify([auth.enabled, auth.authenticated, auth.role, auth.accessMode, auth.canManageLibrary])}`;
    sessionStorage.setItem(key, '34');
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/archive-catalog', component: ArchiveCatalogView }]
    });
    await router.push('/archive-catalog');
    await router.isReady();
    const wrapper = mount(ArchiveCatalogView, { global: { plugins: [router], stubs: {
      ResourceCatalog: { name: 'ScopeStub', props: ['creatorId', 'globalScope'], template: '<section />' }
    } } });
    await flushPromises();
    expect(wrapper.findComponent({ name: 'ScopeStub' }).exists()).toBe(false);
    sessionStorage.setItem(key, '35');
    await wrapper.get('[data-test=workspace-resources]').trigger('click');
    await flushPromises();
    const catalog = wrapper.getComponent({ name: 'ScopeStub' });
    expect(catalog.props()).toMatchObject({ creatorId: 35, globalScope: false });
    await router.replace('/archive-catalog?workspace=resources&rosterQuery=Alpha');
    await flushPromises();
    catalog.vm.$emit('unavailable');
    await flushPromises();
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(catalog.props()).toMatchObject({ creatorId: null, globalScope: true });

    await router.push('/archive-catalog?workspace=resources&creatorId=35');
    await flushPromises();
    catalog.vm.$emit('unavailable');
    await flushPromises();
    expect(catalog.props()).toMatchObject({ creatorId: 35, globalScope: false });
  });

  it('restores only a valid permission-context scope and lets explicit URL override it', async () => {
    const auth = useAuthStore();
    const key = `cosgallery-resource-scope:${JSON.stringify([auth.enabled, auth.authenticated, auth.role, auth.accessMode, auth.canManageLibrary])}`;
    sessionStorage.setItem(key, '35');
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/archive-catalog', component: ArchiveCatalogView }]
    });
    await router.push('/archive-catalog?workspace=resources');
    await router.isReady();
    const wrapper = mount(ArchiveCatalogView, {
      global: {
        plugins: [router],
        stubs: {
          ResourceCatalog: {
            name: 'ScopeStub',
            props: ['creatorId', 'globalScope', 'scopeError'],
            template: '<section>{{ creatorId }} {{ globalScope }} {{ scopeError }}</section>'
          }
        }
      }
    });
    await flushPromises();
    let catalog = wrapper.findComponent({ name: 'ScopeStub' });
    expect(catalog.props('creatorId')).toBe(35);
    catalog.vm.$emit('unavailable');
    await flushPromises();
    expect(catalog.props('globalScope')).toBe(true);
    expect(sessionStorage.getItem(key)).toBeNull();
    await router.push('/archive-catalog?workspace=resources&creatorId=36&manageCreator=12&manageTab=profile');
    await flushPromises();
    expect(catalog.props('creatorId')).toBe(36);
    catalog.vm.$emit('unavailable');
    await flushPromises();
    expect(catalog.props('creatorId')).toBe(36);
    expect(catalog.props('globalScope')).toBe(false);
    catalog.vm.$emit('resolved', 36);
    await flushPromises();
    expect(sessionStorage.getItem(key)).toBe('36');
    catalog.vm.$emit('all');
    await flushPromises();
    expect(router.currentRoute.value.query).toMatchObject({ scope: 'all' });
    expect(router.currentRoute.value.query.manageCreator).toBeUndefined();
    expect(router.currentRoute.value.query.manageTab).toBeUndefined();
    await router.push('/archive-catalog?workspace=resources');
    await flushPromises();
    auth.role = 'viewer';
    auth.capabilities.canManageLibrary = false;
    await flushPromises();
    catalog = wrapper.findComponent({ name: 'ScopeStub' });
    expect(catalog.props('creatorId')).toBeNull();
  });

  it('keeps ArchiveCatalogView scoped to roster and resources across workspace toggles without calling retired Costuan APIs', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/archive-catalog', name: 'archive-catalog', component: ArchiveCatalogView },
        { path: '/creator-admission/radar', name: 'upstream-radar', component: { template: '<div data-test="radar" />' } }
      ]
    });
    await router.push('/archive-catalog');
    await router.isReady();
    const root = mount(defineComponent({ template: '<RouterView />' }), {
      global: {
        plugins: [router],
        stubs: {
          ResourceCatalog: {
            props: ['creatorId', 'globalScope'],
            template: '<section data-test="resource-stub">{{ creatorId ?? "all" }}</section>'
          }
        }
      }
    });
    await flushPromises();
    expect(root.findAll('[aria-label="账本工作区"] button').map(btn => btn.text())).toEqual(['博主库', '资源目录']);
    expect(root.findComponent({ name: 'ManagedCreatorRoster' }).exists()).toBe(true);
    await root.get('[data-test="workspace-resources"]').trigger('click');
    await flushPromises();
    expect(root.get('[data-test="workspace-resources"]').attributes('aria-pressed')).toBe('true');
    expect(root.find('[data-test="resource-stub"]').exists()).toBe(true);
    await root.get('[data-test="workspace-roster"]').trigger('click');
    await flushPromises();
    expect(root.get('[data-test="workspace-roster"]').attributes('aria-pressed')).toBe('true');
    expect(router.currentRoute.value.path).toBe('/archive-catalog');
    // The roster is stubbed here. No independent limit=1 summary request may bypass it.
    expect(fetchArchiveCatalogMock).not.toHaveBeenCalled();
    const rawFetchUrls = fetchSpy.mock.calls.map(([input]) => String(input));
    expect(rawFetchUrls).toEqual([]);
    expect(rawFetchUrls.some(url => /\/(?:local-ingest|download-tasks|metadata-tasks|creator-sync|source-reuse)\b/.test(url))).toBe(false);
  });

  it('P2-2: avoids polluting rosterScrollY when opening resources directly and guards scrollTo after unmount', async () => {
    let currentScrollY = 480;
    const originalScrollY = Object.getOwnPropertyDescriptor(window, 'scrollY');
    Object.defineProperty(window, 'scrollY', {
      configurable: true,
      get: () => currentScrollY
    });
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(((_x: number, y?: number) => {
      if (typeof y === 'number') currentScrollY = y;
    }) as typeof window.scrollTo);

    try {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/archive-catalog', name: 'archive-catalog', component: ArchiveCatalogView }]
      });
      await router.push('/archive-catalog?workspace=resources');
      await router.isReady();
      const wrapper = mount(ArchiveCatalogView, {
        global: {
          plugins: [router],
          stubs: {
            ResourceCatalog: {
              props: ['creatorId', 'globalScope'],
              template: '<section data-test="resource-stub">res</section>'
            }
          }
        }
      });
      await flushPromises();

      // Direct arrival on ?workspace=resources must NOT trigger scrollTo or capture prior route scrollY as rosterScrollY
      expect(scrollToSpy).not.toHaveBeenCalled();

      // Switching to roster for the first time scrolls cleanly to top (0), NOT 480
      await wrapper.get('[data-test="workspace-roster"]').trigger('click');
      await flushPromises();
      expect(scrollToSpy).toHaveBeenCalledWith(0, 0);

      // Scrolling on roster then leaving and returning restores rosterScrollY (320)
      scrollToSpy.mockClear();
      currentScrollY = 320;
      await wrapper.get('[data-test="workspace-resources"]').trigger('click');
      await flushPromises();
      expect(scrollToSpy).toHaveBeenCalledWith(0, 0);

      scrollToSpy.mockClear();
      await wrapper.get('[data-test="workspace-roster"]').trigger('click');
      await flushPromises();
      expect(scrollToSpy).toHaveBeenCalledWith(0, 320);
      wrapper.unmount();

      // Unmounting while watch(workspace) is suspended at await nextTick() skips deferred window.scrollTo
      scrollToSpy.mockClear();
      currentScrollY = 210;
      const standalone = mount(ArchiveCatalogView, {
        global: {
          stubs: {
            ResourceCatalog: {
              props: ['creatorId', 'globalScope'],
              template: '<section data-test="resource-stub">res</section>'
            }
          }
        }
      });
      await flushPromises();
      standalone.get('[data-test="workspace-resources"]').element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      standalone.unmount();
      await flushPromises();
      expect(scrollToSpy).not.toHaveBeenCalled();
    } finally {
      scrollToSpy.mockRestore();
      if (originalScrollY) Object.defineProperty(window, 'scrollY', originalScrollY);
      else delete (window as { scrollY?: number }).scrollY;
    }
  });
});
