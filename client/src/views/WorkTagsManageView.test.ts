import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import {
  clearAutoTaggedWorks,
  createWorkTag,
  deleteWorkTag,
  executeAutoTagWorks,
  fetchWorkTagAutoSettings,
  fetchWorkTags,
  mergeWorkTags,
  previewAutoTagWorks,
  seedBuiltinWorkTags,
  updateWorkTag,
  updateWorkTagAlias,
  updateWorkTagAutoSettings
} from '../api/work-tags';
import { i18n } from '../locales';
import type { AutoTagPreviewResult, WorkTagDefinitionSummary } from '../types/api';
import WorkTagsManageView from './WorkTagsManageView.vue';

vi.mock('../api/work-tags', () => ({
  fetchWorkTags: vi.fn(),
  createWorkTag: vi.fn(),
  updateWorkTag: vi.fn(),
  updateWorkTagAlias: vi.fn(),
  mergeWorkTags: vi.fn(),
  deleteWorkTag: vi.fn(),
  attachWorkTags: vi.fn(),
  detachWorkTag: vi.fn(),
  fetchWorkTagAutoSettings: vi.fn(),
  updateWorkTagAutoSettings: vi.fn(),
  seedBuiltinWorkTags: vi.fn(),
  previewAutoTagWorks: vi.fn(),
  executeAutoTagWorks: vi.fn(),
  clearAutoTaggedWorks: vi.fn()
}));

function makeTag(overrides: Partial<WorkTagDefinitionSummary> = {}): WorkTagDefinitionSummary {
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
    pinnedOrder: 10,
    isBuiltin: true,
    workCount: 8,
    aliases: [
      { id: 101, alias: 'Meido', normalizedAlias: 'meido', matchMode: 'auto', isEnabled: true, source: 'builtin' }
    ],
    createdAt: '2026-12-15T00:00:00Z',
    updatedAt: '2026-12-15T00:00:00Z',
    ...overrides
  };
}

function makePreview(overrides: Partial<AutoTagPreviewResult> = {}): AutoTagPreviewResult {
  return {
    ruleVersion: 'rule_title:2026-12-v1',
    dictionaryVersion: '2026-12-v1',
    scannedWorks: 100,
    matchedWorks: 24,
    worksWithNewTags: 20,
    totalNewAssignments: 28,
    skippedAlreadyActive: 4,
    skippedRejected: 2,
    unmatchedWorks: 76,
    countsByNamespace: { ip: 6, character: 8, costume: 10, theme: 4, general: 0 },
    tagBreakdown: [
      {
        tagId: 1,
        namespace: 'costume',
        slug: 'costume:maid',
        displayName: 'Maid',
        newWorkCount: 10,
        totalMatchedCount: 12,
        sampleWorks: [
          {
            workId: 501,
            creatorId: 1,
            creatorName: 'Synth Creator',
            displayTitle: 'Synth Maid Set',
            matchedTerm: 'Maid',
            derivedFromSlug: null
          }
        ]
      }
    ],
    workSamples: [
      {
        workId: 501,
        creatorId: 1,
        creatorName: 'Synth Creator',
        displayTitle: 'Synth Maid Set',
        cleanedTitle: 'maid set',
        newTags: [
          {
            tagId: 1,
            namespace: 'costume',
            slug: 'costume:maid',
            displayName: 'Maid',
            confidence: 0.85,
            matchedTerm: 'Maid',
            derivedFromSlug: null
          }
        ]
      }
    ],
    elapsedMs: 12.5,
    ...overrides
  };
}

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/work-tags', name: 'work-tags', component: { template: '<div />' } },
      { path: '/explore', name: 'explore', component: { template: '<div />' } }
    ]
  });
}

describe('WorkTagsManageView', () => {
  const maidTag = makeTag();
  const duplicateTag = makeTag({
    id: 2,
    slug: 'costume:maid-alt',
    displayName: 'Maid Alt',
    normalizedName: 'maid alt',
    isPinned: false,
    isBuiltin: false,
    workCount: 3,
    aliases: []
  });

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    i18n.global.locale.value = 'en';

    vi.mocked(fetchWorkTags).mockResolvedValue({
      items: [maidTag, duplicateTag],
      pinnedItems: [maidTag],
      countsByNamespace: { ip: 0, character: 0, costume: 2, theme: 0, general: 0 }
    });
    vi.mocked(fetchWorkTagAutoSettings).mockResolvedValue({
      autoTagOnIngest: true,
      dictionaryVersion: '2026-12-v1',
      ruleVersion: 'rule_title:2026-12-v1',
      builtinSeedCount: 150
    });
  });

  it('supports dictionary seeding, ingest toggle, tag creation, alias tuning, merge, and 409 force-delete fallback', async () => {
    const router = makeRouter();
    await router.push('/work-tags');

    vi.mocked(seedBuiltinWorkTags).mockResolvedValueOnce({
      dictionaryVersion: '2026-12-v1',
      createdTags: 10,
      existingTags: 2,
      createdAliases: 25,
      skippedAliases: 3,
      linkedImplications: 5,
      totalBuiltinTags: 150
    });
    vi.mocked(updateWorkTagAutoSettings).mockResolvedValueOnce({
      autoTagOnIngest: false,
      dictionaryVersion: '2026-12-v1',
      ruleVersion: 'rule_title:2026-12-v1',
      builtinSeedCount: 150
    });
    vi.mocked(createWorkTag).mockResolvedValueOnce({
      tag: makeTag({ id: 3, namespace: 'theme', slug: 'theme:sunset', displayName: 'Sunset', normalizedName: 'sunset', aliases: [] })
    });
    vi.mocked(updateWorkTagAlias).mockResolvedValue({ tag: maidTag });
    vi.mocked(mergeWorkTags).mockResolvedValueOnce({
      merged: true,
      sourceTagId: 2,
      targetTagId: 1,
      migratedWorks: 3,
      migratedAliases: 1,
      updatedSmartCollections: 0,
      targetTag: maidTag
    });
    vi.mocked(deleteWorkTag)
      .mockRejectedValueOnce(
        Object.assign(new Error('In use by smart collection'), {
          payload: {
            code: 'WORK_TAG_IN_USE',
            smartCollections: [{ id: 9, slug: 'my-sc', name: 'My Smart Collection' }]
          }
        })
      )
      .mockResolvedValueOnce({ deleted: true, tagId: 1 });
    vi.mocked(updateWorkTag).mockResolvedValue({ tag: maidTag });

    const wrapper = mount(WorkTagsManageView, {
      global: { plugins: [router] }
    });
    await flushPromises();

    // Seed built-in dictionary
    await wrapper.get('[data-test="work-tags-seed-btn"]').trigger('click');
    await flushPromises();
    expect(seedBuiltinWorkTags).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-test="work-tags-notice"]').text()).toContain('10');

    // Toggle auto-tag on ingest
    const ingestToggle = wrapper.get('[data-test="work-tags-auto-ingest-toggle"]');
    await ingestToggle.setValue(false);
    await flushPromises();
    expect(updateWorkTagAutoSettings).toHaveBeenCalledWith({ autoTagOnIngest: false });

    // Create new tag
    await wrapper.get('[data-test="dict-create-toggle"]').trigger('click');
    await wrapper.get('[data-test="create-tag-namespace"]').setValue('theme');
    await wrapper.get('[data-test="create-tag-name"]').setValue('Sunset');
    await wrapper.get('[data-test="create-tag-aliases"]').setValue('Dusk, 晚霞');
    await wrapper.get('[data-test="dict-create-form"]').trigger('submit');
    await flushPromises();
    expect(createWorkTag).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: 'theme',
        displayName: 'Sunset',
        aliases: ['Dusk', '晚霞']
      })
    );

    // Toggle primary displayName rule & matchMode on tag 1 (P1-4)
    const card1 = wrapper.get('[data-test="tag-card-1"]');
    await card1.get('[data-test="primary-rule-toggle"]').trigger('click');
    await flushPromises();
    expect(updateWorkTag).toHaveBeenCalledWith(1, {
      addAliases: [{ alias: 'Maid', matchMode: 'auto', isEnabled: false }]
    });

    await card1.get('[data-test="primary-rule-mode"]').setValue('requires_ip');
    await flushPromises();
    expect(updateWorkTag).toHaveBeenCalledWith(1, {
      addAliases: [{ alias: 'Maid', matchMode: 'requires_ip', isEnabled: true }]
    });

    // Toggle alias enabled & matchMode on tag 1
    await card1.get('[data-test="alias-toggle-btn"]').trigger('click');
    await flushPromises();
    expect(updateWorkTagAlias).toHaveBeenCalledWith(1, 101, { isEnabled: false });

    await card1.get('[data-test="alias-mode-select"]').setValue('search_only');
    await flushPromises();
    expect(updateWorkTagAlias).toHaveBeenCalledWith(1, 101, { matchMode: 'search_only' });

    // Merge tag 2 -> tag 1: first hits 409 smart-collection conflict (P2-2), then succeeds on retry
    vi.mocked(mergeWorkTags)
      .mockReset()
      .mockRejectedValueOnce(
        Object.assign(new Error('Merge smart collection conflict'), {
          payload: {
            code: 'WORK_TAG_MERGE_SMART_COLLECTION_CONFLICT',
            smartCollections: [{ id: 12, slug: 'conflict-sc', name: 'Conflicting Smart Collection' }]
          }
        })
      )
      .mockResolvedValueOnce({
        merged: true,
        sourceTagId: 2,
        targetTagId: 1,
        migratedWorks: 3,
        migratedAliases: 1,
        updatedSmartCollections: 0,
        targetTag: maidTag
      });
    const card2 = wrapper.get('[data-test="tag-card-2"]');
    await card2.get('[data-test="tag-row-merge"]').trigger('click');
    await card2.get('[data-test="merge-target-select"]').setValue('1');
    await card2.get('[data-test="merge-confirm-btn"]').trigger('click');
    await flushPromises();
    expect(card2.get('[data-test="merge-conflict-list"]').text()).toContain('Conflicting Smart Collection');

    await card2.get('[data-test="merge-confirm-btn"]').trigger('click');
    await flushPromises();
    expect(mergeWorkTags).toHaveBeenLastCalledWith(2, { targetTagId: 1, keepSourceNameAsAlias: true });

    // Delete tag 1 hits 409 smart collection conflict -> surfaces conflict list -> force delete succeeds
    await card1.get('[data-test="tag-row-delete"]').trigger('click');
    await card1.get('[data-test="delete-confirm-btn"]').trigger('click');
    await flushPromises();
    expect(deleteWorkTag).toHaveBeenNthCalledWith(1, 1, false);
    expect(card1.get('[data-test="tag-delete-panel"]').text()).toContain('My Smart Collection');

    await card1.get('[data-test="delete-confirm-btn"]').trigger('click');
    await flushPromises();
    expect(deleteWorkTag).toHaveBeenNthCalledWith(2, 1, true);

    wrapper.unmount();
  });

  it('runs Dry-Run preview, inline alias quick-toggle, execute auto-tag, and reversible clear on the Auto-Tag tab', async () => {
    const router = makeRouter();
    await router.push('/work-tags');

    const previewData = makePreview();
    vi.mocked(previewAutoTagWorks)
      .mockResolvedValueOnce(previewData)
      .mockResolvedValueOnce(previewData)
      .mockResolvedValueOnce(previewData)
      .mockResolvedValueOnce(makePreview({ totalNewAssignments: 0, worksWithNewTags: 0, tagBreakdown: [], workSamples: [] }));
    vi.mocked(updateWorkTag).mockResolvedValueOnce({ tag: maidTag });
    vi.mocked(updateWorkTagAlias).mockResolvedValueOnce({ tag: maidTag });
    vi.mocked(executeAutoTagWorks).mockResolvedValueOnce({
      ruleVersion: 'rule_title:2026-12-v1',
      scannedWorks: 100,
      worksUpdated: 20,
      insertedCount: 28,
      skippedAlreadyActive: 4,
      skippedRejected: 2,
      elapsedMs: 18.2
    });
    vi.mocked(clearAutoTaggedWorks).mockResolvedValueOnce({
      deletedCount: 28,
      includeRejected: true
    });

    const wrapper = mount(WorkTagsManageView, {
      global: { plugins: [router] }
    });
    await flushPromises();

    // Switch to Auto-Tag tab
    await wrapper.get('[data-test="work-tags-tab-auto"]').trigger('click');
    expect(wrapper.find('[data-test="work-tag-auto-panel"]').exists()).toBe(true);

    // Run Dry-Run preview
    await wrapper.get('[data-test="auto-tag-preview-btn"]').trigger('click');
    await flushPromises();
    expect(previewAutoTagWorks).toHaveBeenCalledWith({});
    expect(wrapper.get('[data-test="auto-tag-preview-kpis"]').text()).toContain('28');
    expect(wrapper.get('[data-test="auto-tag-breakdown"]').text()).toContain('Maid');
    expect(wrapper.find('[data-test="auto-tag-preview-stale"]').exists()).toBe(false);

    // Quick-toggle primary displayName directly from breakdown (P1-4) -> marks preview stale & disables execute (P2-1)
    await wrapper.get('[data-test="preview-primary-toggle-1"]').trigger('click');
    await flushPromises();
    expect(updateWorkTag).toHaveBeenCalledWith(1, {
      addAliases: [{ alias: 'Maid', matchMode: 'auto', isEnabled: false }]
    });
    expect(wrapper.find('[data-test="auto-tag-preview-stale"]').exists()).toBe(true);
    expect((wrapper.get('[data-test="auto-tag-execute-btn"]').element as HTMLButtonElement).disabled).toBe(true);

    // Re-running preview clears stale warning; toggling namespace scope also marks preview stale (P2-1)
    await wrapper.get('[data-test="auto-tag-preview-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="auto-tag-preview-stale"]').exists()).toBe(false);
    await wrapper.get('[data-test="auto-scope-ns-theme"]').trigger('change');
    expect(wrapper.find('[data-test="auto-tag-preview-stale"]').exists()).toBe(true);
    expect((wrapper.get('[data-test="auto-tag-execute-btn"]').element as HTMLButtonElement).disabled).toBe(true);
    await wrapper.get('[data-test="auto-scope-ns-theme"]').trigger('change');

    // Quick-toggle secondary alias also marks preview stale
    await wrapper.get('[data-test="preview-alias-toggle-101"]').trigger('click');
    await flushPromises();
    expect(updateWorkTagAlias).toHaveBeenCalledWith(1, 101, { isEnabled: false });
    expect(wrapper.find('[data-test="auto-tag-preview-stale"]').exists()).toBe(true);

    // Re-run preview then execute auto-tag
    await wrapper.get('[data-test="auto-tag-preview-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="auto-tag-execute-btn"]').trigger('click');
    await flushPromises();
    expect(executeAutoTagWorks).toHaveBeenCalledWith({});
    expect(wrapper.get('[data-test="auto-tag-execute-result"]').text()).toContain('28');

    // Reversible clear auto-tags with includeRejected checked
    await wrapper.get('[data-test="auto-tag-clear-include-rejected"]').setValue(true);
    await wrapper.get('[data-test="auto-tag-clear-btn"]').trigger('click');
    await wrapper.get('[data-test="auto-tag-clear-confirm-btn"]').trigger('click');
    await flushPromises();
    expect(clearAutoTaggedWorks).toHaveBeenCalledWith({ scope: 'all', includeRejected: true });
    expect(wrapper.get('[data-test="work-tags-notice"]').text()).toContain('28');

    wrapper.unmount();
  });

  it('restores search_only primary displayName rule back to auto in a single click in both Dictionary and Auto-Tag Preview (PR-2 P3)', async () => {
    const router = makeRouter();
    await router.push('/work-tags');

    const searchOnlyPrimaryTag: WorkTagDefinitionSummary = {
      ...maidTag,
      aliases: [
        {
          id: 901,
          alias: 'Maid',
          normalizedAlias: 'maid',
          matchMode: 'search_only',
          isEnabled: true,
          source: 'manual'
        }
      ]
    };

    vi.mocked(fetchWorkTags).mockResolvedValue({
      items: [searchOnlyPrimaryTag],
      pinnedItems: [searchOnlyPrimaryTag],
      countsByNamespace: { ip: 0, character: 0, costume: 1, theme: 0, general: 0 }
    });
    vi.mocked(updateWorkTagAlias).mockResolvedValue({ tag: maidTag });
    vi.mocked(previewAutoTagWorks).mockResolvedValueOnce(makePreview());

    const wrapper = mount(WorkTagsManageView, {
      global: { plugins: [router] }
    });
    await flushPromises();

    // 1. Dictionary tab: primary rule is search_only (isEnabled=true) -> single click restores auto!
    const card1 = wrapper.get('[data-test="tag-card-1"]');
    await card1.get('[data-test="primary-rule-toggle"]').trigger('click');
    await flushPromises();
    expect(updateWorkTagAlias).toHaveBeenNthCalledWith(1, 1, 901, {
      isEnabled: true,
      matchMode: 'auto'
    });

    // 2. Auto-Tag preview tab: same single-click restoration from search_only -> auto
    await wrapper.get('[data-test="work-tags-tab-auto"]').trigger('click');
    await wrapper.get('[data-test="auto-tag-preview-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="preview-primary-toggle-1"]').trigger('click');
    await flushPromises();
    expect(updateWorkTagAlias).toHaveBeenNthCalledWith(2, 1, 901, {
      isEnabled: true,
      matchMode: 'auto'
    });

    wrapper.unmount();
  });
});
