import { enableAutoUnmount, flushPromises, mount, RouterLinkStub } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import ArchiveCatalogView from './ArchiveCatalogView.vue';
import ManagedCreatorRoster from '../components/ManagedCreatorRoster.vue';
import * as gallery from '../api/gallery';
import * as managed from '../api/managed-creators';
import type { ArchiveCatalogCreatorDetail } from '../types/api';
import { pinia } from '../stores/pinia';
import { useAuthStore } from '../stores/auth';
import { creator as testCreator, editingState, payload, savedState } from '../components/creator-panel-test-fixtures';

vi.mock('../api/local-admission', () => ({ fetchAdmissionBatches: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 20, hasMore: false })) }));

vi.mock('../api/gallery', async (original) => ({ ...await original<typeof gallery>(),
  fetchArchiveCatalog: vi.fn(), fetchArchiveCatalogCreator: vi.fn(),
  fetchArchiveBridgeStatus: vi.fn(async () => ({ configured: true }))
}));
vi.mock('../api/managed-creators', async (original) => ({ ...await original<typeof managed>(),
  fetchIngestDestination: vi.fn(async () => ({ preferredLocalCreatorFolderId: null, candidates: [] })),
  updateManagedCreator: vi.fn(), fetchManagedCreatorEditingState: vi.fn(),
  saveManagedCreatorProfile: vi.fn(), saveManagedCreatorDirectories: vi.fn()
}));
enableAutoUnmount(afterEach);

beforeEach(() => {
  vi.clearAllMocks();
  setActivePinia(pinia);
  useAuthStore(pinia).$reset();
  useAuthStore(pinia).ready = true;
  HTMLDialogElement.prototype.show = function () { this.open = true; };
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event('close')); };
});

it('refreshes the real roster from changed backend facts while retaining its page, filters and unsaved draft, without mounting Costuan', async () => {
  let completed = false;
  const creator: ArchiveCatalogCreatorDetail = { id: 1, name: 'Alpha', isActive: true, preference: 'liked', rating: 'R18',
    seedSource: 'manual', seedSourceCreatorId: '1', createdAt: '2026-09-01', updatedAt: '2026-09-01',
    deactivatedAt: null, aliasCount: 0, sourceCount: 1, localFolderCount: 0, latestSourceObservation: null,
    sourceCollections: 1, remoteWorks: 2, localWorks: 0, matchedWorks: 0, missingWorks: 2,
    unresolvedLocalWorks: 0, aliases: [], sources: [], collections: [], missing: [], unresolved: [],
    localFolders: [], unlinkedLocalFolders: [], impact: { sources: 1, collections: 1, remoteWorks: 2,
      localWorks: 0, localFolders: 0 } };
  vi.mocked(gallery.fetchArchiveCatalog).mockImplementation(async (params) => ({
    summary: { creators: 60, localWorks: completed ? 2 : 0, activeCreators: 60, inactiveCreators: 0,
      unsetPreference: 0, unclassified: 0, creatorsWithoutLocalWorks: completed ? 59 : 60,
      unlinkedLocalFolders: 0, liked: 60, kept: 0, r15: 0, r18: 60, creatorsWithSources: 1,
      creatorsWithLocalWorks: completed ? 1 : 0, sourceCollections: 1, remoteWorks: 2,
      matchedWorks: completed ? 2 : 0, missingWorks: completed ? 0 : 2,
      unresolvedCreatorFolders: 0, unresolvedLocalWorks: 0 },
    items: [{ ...creator, localWorks: completed ? 2 : 0, matchedWorks: completed ? 2 : 0, missingWorks: completed ? 0 : 2 }],
    total: 60, page: params?.page ?? 1, limit: params?.limit ?? 50, hasMore: params?.page !== 2
  }));
  vi.mocked(gallery.fetchArchiveCatalogCreator).mockResolvedValue(creator);
  vi.mocked(managed.fetchManagedCreatorEditingState).mockResolvedValue(editingState(creator));

  const wrapper = mount(ArchiveCatalogView, { global: { plugins: [pinia], stubs: { RouterLink: RouterLinkStub } } });
  await flushPromises();
  expect(gallery.fetchArchiveCatalog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ page: 1, limit: 50 }));
  expect(wrapper.get('[aria-label="账本概览"]').text()).toContain('待收录 2');
  const roster = wrapper.getComponent(ManagedCreatorRoster);
  await roster.get('.roster-filters select').setValue('liked');
  await flushPromises();
  await roster.findAll('button').find(button => button.text() === '下一页')!.trigger('click');
  await flushPromises();
  expect(roster.get('.creator-card').text()).toContain('尚未入库');
  expect(roster.get('.creator-card .missing').text()).toContain('待收录 2');
  // Costuan now has a separate route. The roster still supports scoped refresh
  // of changed backend facts without replacing the edit model or running jobs.
  expect(wrapper.find('[data-test="workspace-ingest"]').exists()).toBe(false);
  await roster.get('button[aria-label="管理 Alpha"]').trigger('click');
  await flushPromises();
  expect(roster.get('#creator-tab-overview').attributes('aria-selected')).toBe('true');
  expect(roster.find('.profile-form').exists()).toBe(false);
  await roster.get('#creator-tab-profile').trigger('click');
  await flushPromises();
  await roster.get('.profile-form input').setValue('Unsaved name');
  completed = true;
  await roster.vm.refresh();
  await flushPromises();

  expect(wrapper.getComponent(ManagedCreatorRoster).element).toBe(roster.element);
  expect(roster.get('.creator-card').text()).toContain('暂无已知待收录');
  expect(roster.text()).not.toContain('已完整关联');
  expect(wrapper.get('[aria-label="账本概览"]').text()).toContain('待收录 0');
  expect(roster.findAll('.card-metric strong').map(item => item.text())).toEqual(['2', '2', '2']);
  expect(roster.find('.creator-card .missing').exists()).toBe(false);
  expect(gallery.fetchArchiveCatalog).toHaveBeenCalledWith(expect.objectContaining({ page: 2, preference: 'liked', limit: 50 }));
  const listRequests = vi.mocked(gallery.fetchArchiveCatalog).mock.calls.filter(([params]) => params?.limit === 50);
  expect(listRequests.at(-1)?.[0]).toMatchObject({ page: 2, preference: 'liked' });
  expect((roster.get('.profile-form input').element as HTMLInputElement).value).toBe('Unsaved name');
  expect((roster.get('.creator-panel').element as HTMLDialogElement).open).toBe(true);
  expect(gallery.fetchArchiveCatalogCreator).toHaveBeenCalledTimes(1);
  expect(managed.fetchManagedCreatorEditingState).toHaveBeenCalledExactlyOnceWith(1);
  expect(managed.updateManagedCreator).not.toHaveBeenCalled();
  expect(managed.saveManagedCreatorProfile).not.toHaveBeenCalled();
  expect(managed.saveManagedCreatorDirectories).not.toHaveBeenCalled();
});

it('uses one paginated read after profile save and only refreshes a retained roster on actual resource changes', async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/archive-catalog', component: ArchiveCatalogView }]
  });
  await router.push('/archive-catalog?rosterPreference=liked&rosterPage=2');
  await router.isReady();
  vi.mocked(gallery.fetchArchiveCatalog).mockResolvedValue({ ...payload, page: 2 });
  vi.mocked(gallery.fetchArchiveCatalogCreator).mockResolvedValue(testCreator);
  vi.mocked(managed.fetchManagedCreatorEditingState).mockResolvedValue(editingState(testCreator));
  vi.mocked(managed.saveManagedCreatorProfile).mockResolvedValue(savedState({ ...testCreator, name: 'Beta' }));
  const wrapper = mount(ArchiveCatalogView, { global: { plugins: [pinia, router],
    stubs: { ResourceCatalog: { name: 'CatalogStub', template: '<div />' } }
  } });
  await flushPromises();
  expect(gallery.fetchArchiveCatalog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ page: 2, preference: 'liked', limit: 50 }));
  await wrapper.get('[aria-label="管理 Alpha"]').trigger('click');
  await flushPromises();
  await wrapper.get('#creator-tab-profile').trigger('click');
  await flushPromises();
  await wrapper.get('.profile-form input').setValue('Beta');
  const updated = { ...payload, page: 2, items: [{...testCreator, name: 'Beta'}] };
  vi.mocked(gallery.fetchArchiveCatalog).mockResolvedValue(updated);
  await wrapper.get('.profile-form').trigger('submit');
  await flushPromises();
  expect(gallery.fetchArchiveCatalog).toHaveBeenCalledTimes(2);
  expect(wrapper.get('.creator-card').text()).toContain('Beta');
  await wrapper.get('[aria-label="关闭管理面板"]').trigger('click');
  await flushPromises();
  await wrapper.get('.catalog-entry').trigger('click');
  await flushPromises();
  expect(gallery.fetchArchiveCatalog).toHaveBeenCalledTimes(2);
  vi.mocked(gallery.fetchArchiveCatalog).mockResolvedValue({
    ...updated, items: [{ ...testCreator, name: 'Beta', localWorks: 0 }],
    summary: { ...payload.summary, localWorks: 20 }
  });
  wrapper.getComponent({ name: 'CatalogStub' }).vm.$emit('changed');
  await wrapper.get('[data-test=workspace-roster]').trigger('click');
  await flushPromises();
  expect(gallery.fetchArchiveCatalog).toHaveBeenCalledTimes(3);
  expect(gallery.fetchArchiveCatalog).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2, preference: 'liked', limit: 50 }));
  expect(wrapper.get('[aria-label="账本概览"]').text()).toContain('本地副本 20');
  expect(wrapper.findAll('.card-metric strong')[1]!.text()).toBe('0');
});
