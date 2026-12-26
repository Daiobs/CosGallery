import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import { attachWorkTags, detachWorkTag, fetchWorkTags, updateWorkTag } from '../api/work-tags';
import { useWorkTagsStore } from '../stores/work-tags';
import WorkTagBar from './WorkTagBar.vue';
import { i18n } from '../locales';
import type { WorkTagChip, WorkTagDefinitionSummary } from '../types/api';

vi.mock('../api/work-tags', () => ({
  fetchWorkTags: vi.fn(),
  attachWorkTags: vi.fn(),
  detachWorkTag: vi.fn(),
  updateWorkTag: vi.fn(),
  createWorkTag: vi.fn(),
  deleteWorkTag: vi.fn()
}));

function makeDef(overrides: Partial<WorkTagDefinitionSummary> = {}): WorkTagDefinitionSummary {
  return {
    id: 1,
    namespace: 'costume',
    slug: 'costume:maid',
    displayName: 'Maid',
    normalizedName: 'maid',
    impliedTagId: null,
    impliedTagSlug: null,
    impliedTagDisplayName: null,
    isPinned: true,
    pinnedOrder: 0,
    isBuiltin: false,
    workCount: 12,
    aliases: [{ id: 10, alias: 'Meido', normalizedAlias: 'meido', matchMode: 'auto', isEnabled: true, source: 'manual' }],
    createdAt: '2026-12-15T00:00:00Z',
    updatedAt: '2026-12-15T00:00:00Z',
    ...overrides
  };
}

function makeChip(overrides: Partial<WorkTagChip> = {}): WorkTagChip {
  return {
    id: 1,
    namespace: 'costume',
    slug: 'costume:maid',
    displayName: 'Maid',
    source: 'manual',
    status: 'active',
    confidence: null,
    isPinned: true,
    ...overrides
  };
}

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'home', component: { template: '<div />' } },
      { path: '/explore', name: 'explore', component: { template: '<div />' } },
      { path: '/work-tags', name: 'work-tags', component: { template: '<div />' } }
    ]
  });
}

describe('WorkTagBar', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    i18n.global.locale.value = 'en';
    const def = makeDef();
    vi.mocked(fetchWorkTags).mockResolvedValue({
      items: [def],
      pinnedItems: [def],
      countsByNamespace: { ip: 0, character: 0, costume: 1, theme: 0, general: 0 }
    });
  });

  it('renders clickable read-only chips without editing controls for non-admin viewers', async () => {
    const router = makeRouter();
    await router.push('/');
    const wrapper = mount(WorkTagBar, {
      props: { workId: 501, tags: [makeChip()], canEdit: false },
      global: { plugins: [router] }
    });
    await flushPromises();

    expect(wrapper.findAll('[data-test="work-tag-chip"]')).toHaveLength(1);
    expect(wrapper.get('[data-test="work-tag-chip"] a').attributes('href')).toContain('/explore?tags=costume:maid');
    expect(wrapper.find('[data-test="work-tag-remove"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="work-tag-add-toggle"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="work-tag-pinned-toggle"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="work-tag-manage-link"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('supports 1-click pinned tagging, inline create-and-attach, alias search, pinning, and detaching for admins', async () => {
    const router = makeRouter();
    await router.push('/');
    const maidChip = makeChip();
    const createdChip = makeChip({ id: 2, namespace: 'theme', slug: 'theme:sunset', displayName: 'Sunset', isPinned: false });
    vi.mocked(attachWorkTags)
      .mockResolvedValueOnce({ workId: 501, attachedTagIds: [1], activeTags: [maidChip] })
      .mockResolvedValueOnce({ workId: 501, attachedTagIds: [2], activeTags: [maidChip, createdChip] });
    vi.mocked(detachWorkTag).mockResolvedValueOnce({ workId: 501, tagId: 1, action: 'deleted', activeTags: [] });
    vi.mocked(updateWorkTag).mockResolvedValueOnce({ tag: makeDef({ isPinned: false }) });

    const wrapper = mount(WorkTagBar, {
      props: { workId: 501, tags: [], canEdit: true },
      global: { plugins: [router] }
    });
    await flushPromises();

    // Admin sees quick jump link to /work-tags
    expect(wrapper.get('[data-test="work-tag-manage-link"]').attributes('href')).toBe('/work-tags');

    // Open pinned bar and 1-click attach
    await wrapper.get('[data-test="work-tag-pinned-toggle"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="work-tag-pinned-item"]').trigger('click');
    await flushPromises();
    expect(attachWorkTags).toHaveBeenCalledWith(501, { tagIds: [1] });
    expect(wrapper.emitted('updated')?.[0]).toEqual([[maidChip]]);

    // Open picker, search by alias "meido" finds Maid, pin toggle updates definition
    await wrapper.get('[data-test="work-tag-add-toggle"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="work-tag-search-input"]').setValue('meido');
    expect(wrapper.findAll('[data-test="work-tag-picker-option"]')).toHaveLength(1);
    await wrapper.get('[data-test="work-tag-pin-toggle"]').trigger('click');
    await flushPromises();
    expect(updateWorkTag).toHaveBeenCalledWith(1, { isPinned: false });

    // Inline create & attach for a brand-new tag
    await wrapper.get('[data-test="work-tag-ns-theme"]').trigger('click');
    await wrapper.get('[data-test="work-tag-search-input"]').setValue('Sunset');
    await wrapper.get('[data-test="work-tag-create-attach"]').trigger('click');
    await flushPromises();
    expect(attachWorkTags).toHaveBeenLastCalledWith(501, {
      createTag: { namespace: 'theme', displayName: 'Sunset' }
    });

    // Detach tag via × button
    await wrapper.setProps({ tags: [maidChip] });
    await wrapper.get('[data-test="work-tag-remove"]').trigger('click');
    await flushPromises();
    expect(detachWorkTag).toHaveBeenCalledWith(501, 1);
    wrapper.unmount();
  });

  it('attaches existing cross-namespace tag or alias on Enter instead of silently creating a theme duplicate (P1-4)', async () => {
    const router = makeRouter();
    await router.push('/');
    const ipDef = makeDef({
      id: 10,
      namespace: 'ip',
      slug: 'ip:stellar-world',
      displayName: 'Stellar World',
      normalizedName: 'stellar world',
      isPinned: false,
      aliases: [{ id: 20, alias: 'SW', normalizedAlias: 'sw', matchMode: 'auto', isEnabled: true, source: 'manual' }]
    });
    const maidDef = makeDef();
    vi.mocked(fetchWorkTags).mockResolvedValue({
      items: [ipDef, maidDef],
      pinnedItems: [maidDef],
      countsByNamespace: { ip: 1, character: 0, costume: 1, theme: 0, general: 0 }
    });
    const ipChip = makeChip({ id: 10, namespace: 'ip', slug: 'ip:stellar-world', displayName: 'Stellar World', isPinned: false });
    const maidChip = makeChip();
    const createdChip = makeChip({ id: 30, namespace: 'theme', slug: 'theme:brand-new', displayName: 'Brand New', isPinned: false });

    vi.mocked(attachWorkTags)
      .mockResolvedValueOnce({ workId: 501, attachedTagIds: [10], activeTags: [ipChip] })
      .mockResolvedValueOnce({ workId: 501, attachedTagIds: [1], activeTags: [ipChip, maidChip] })
      .mockResolvedValueOnce({ workId: 501, attachedTagIds: [30], activeTags: [ipChip, maidChip, createdChip] });

    const wrapper = mount(WorkTagBar, {
      props: { workId: 501, tags: [], canEdit: true },
      global: { plugins: [router] }
    });
    await flushPromises();

    // Open picker (default namespace is 'theme')
    await wrapper.get('[data-test="work-tag-add-toggle"]').trigger('click');
    await flushPromises();

    // 1. Typing existing cross-namespace tag name "Stellar World" and pressing Enter MUST attach id=10, NOT create theme:Stellar World
    const input = wrapper.get('[data-test="work-tag-search-input"]');
    await input.setValue('Stellar World');
    await input.trigger('keydown.enter');
    await flushPromises();
    expect(attachWorkTags).toHaveBeenNthCalledWith(1, 501, { tagIds: [10] });

    // 2. Typing existing alias "meido" and pressing Enter MUST attach id=1, NOT create theme:meido
    await input.setValue('meido');
    await input.trigger('keydown.enter');
    await flushPromises();
    expect(attachWorkTags).toHaveBeenNthCalledWith(2, 501, { tagIds: [1] });

    // 3. When matching tag is already attached, Enter does NOT silently create a cross-namespace duplicate
    await wrapper.setProps({ tags: [ipChip, maidChip] });
    await input.setValue('Stellar World');
    await input.trigger('keydown.enter');
    await flushPromises();
    expect(attachWorkTags).toHaveBeenCalledTimes(2);

    // 4. Typing a brand-new unmatched name and pressing Enter still creates & attaches in selectedNamespace ('theme')
    await input.setValue('Brand New');
    await input.trigger('keydown.enter');
    await flushPromises();
    expect(attachWorkTags).toHaveBeenNthCalledWith(3, 501, {
      createTag: { namespace: 'theme', displayName: 'Brand New' }
    });
    wrapper.unmount();
  });

  async function openPicker(tags: WorkTagChip[] = []) {
    const router = makeRouter();
    await router.push('/');
    const wrapper = mount(WorkTagBar, {
      props: { workId: 501, tags, canEdit: true }, attachTo: document.body, global: { plugins: [router] }
    });
    await flushPromises();
    await wrapper.get('[data-test="work-tag-add-toggle"]').trigger('click');
    await flushPromises();
    vi.mocked(attachWorkTags).mockResolvedValue({ workId: 501, attachedTagIds: [1], activeTags: [makeChip()] });
    return { wrapper, input: wrapper.get('[data-test="work-tag-search-input"]') };
  }

  it.each([true, false])('prioritizes an exact alias beyond 30 partial hits, even when already attached (%s)', async attached => {
    const near = Array.from({ length: 30 }, (_, i) => makeDef({
      id: 100 + i, displayName: 'Meido ' + i, normalizedName: 'meido ' + i,
      slug: 'costume:meido-' + i, aliases: []
    }));
    vi.mocked(fetchWorkTags).mockResolvedValue({
      items: [...near, makeDef()], pinnedItems: [],
      countsByNamespace: { ip: 0, character: 0, costume: 31, theme: 0, general: 0 }
    });
    const { input, wrapper } = await openPicker(attached ? [makeChip()] : []);
    await input.setValue('Meido');
    const rows = wrapper.findAll('[data-test="work-tag-picker-option"]');
    expect(rows).toHaveLength(30);
    expect.soft(rows[0]!.text()).toContain('Maid');
    await input.trigger('keydown.enter');
    if (attached) expect(attachWorkTags).not.toHaveBeenCalled();
    else expect(attachWorkTags).toHaveBeenCalledWith(501, { tagIds: [1] });
    wrapper.unmount();
  });

  it('does not submit blank text, a held key or the Enter used to confirm an IME candidate', async () => {
    const { input, wrapper } = await openPicker();
    await input.setValue('   ');
    await input.trigger('keydown.enter');
    await input.setValue('Maid');
    for (const detail of [{ isComposing: true }, { keyCode: 229 }]) {
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...detail });
      input.element.dispatchEvent(event);
      expect.soft(event.defaultPrevented).toBe(false);
    }
    await input.trigger('keydown.enter', { repeat: true });
    expect(attachWorkTags).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each(['slow', 'failed'])('waits for a usable dictionary and a fresh Enter after a %s read', async reason => {
    type Dictionary = Awaited<ReturnType<typeof fetchWorkTags>>;
    let resolve!: (value: Dictionary) => void;
    let reject!: (error: Error) => void;
    vi.mocked(fetchWorkTags).mockReturnValueOnce(new Promise((yes, no) => { resolve = yes; reject = no; }));
    const { input, wrapper } = await openPicker();
    if (reason === 'failed') {
      reject(new Error('Dictionary unavailable'));
      await flushPromises();
    }
    await input.setValue('Meido');
    expect.soft(wrapper.find('[data-test="work-tag-create-attach"]').exists()).toBe(false);
    await input.trigger('keydown.enter');
    expect.soft(attachWorkTags).not.toHaveBeenCalled();
    if (reason === 'failed') {
      const retry = wrapper.get('[data-test="work-tag-retry"]');
      (retry.element as HTMLButtonElement).focus();
      await retry.trigger('click');
      expect(document.activeElement).toBe(input.element);
    } else {
      resolve({ items: [makeDef()], pinnedItems: [], countsByNamespace: { ip: 0, character: 0, costume: 1, theme: 0, general: 0 } });
    }
    await flushPromises();
    expect(attachWorkTags).not.toHaveBeenCalled();
    await input.trigger('keydown.enter');
    expect(attachWorkTags).toHaveBeenCalledWith(501, { tagIds: [1] });
    wrapper.unmount();
  });

  it('queues pendingForceReload when ensureLoaded(true) is called while a load is already in flight (P2-3)', async () => {
    let resolveFirst!: (value: Awaited<ReturnType<typeof fetchWorkTags>>) => void;
    const firstPromise = new Promise<Awaited<ReturnType<typeof fetchWorkTags>>>((resolve) => {
      resolveFirst = resolve;
    });
    const staleDef = makeDef({ workCount: 1 });
    const freshDef = makeDef({ workCount: 2 });
    vi.mocked(fetchWorkTags)
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce({
        items: [freshDef],
        pinnedItems: [freshDef],
        countsByNamespace: { ip: 0, character: 0, costume: 1, theme: 0, general: 0 }
      });

    const store = useWorkTagsStore();
    const initialLoad = store.ensureLoaded(false);
    expect(store.loading).toBe(true);

    // Trigger forced reload while initial load is still pending:
    // G16 ensures the caller awaits the same in-flight promise (including the queued forced pass).
    let forcedResolved = false;
    const forcedDuringFlight = store.ensureLoaded(true).then(() => {
      forcedResolved = true;
    });
    await flushPromises();
    expect(forcedResolved).toBe(false);

    resolveFirst({
      items: [staleDef],
      pinnedItems: [staleDef],
      countsByNamespace: { ip: 0, character: 0, costume: 1, theme: 0, general: 0 }
    });
    await Promise.all([initialLoad, forcedDuringFlight]);
    await flushPromises();

    expect(forcedResolved).toBe(true);
    expect(fetchWorkTags).toHaveBeenCalledTimes(2);
    expect(store.items[0]?.workCount).toBe(2);
    expect(store.loading).toBe(false);
  });
});
