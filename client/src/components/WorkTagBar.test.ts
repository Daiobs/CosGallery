import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import { attachWorkTags, detachWorkTag, fetchWorkTags, updateWorkTag } from '../api/work-tags';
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
      { path: '/explore', name: 'explore', component: { template: '<div />' } }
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
});
