import { defineComponent } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RequestError } from '../api/http';
import type { TrashItem } from '../types/api';
import { useAppStore } from '../stores/app';
import { useCollectionsStore } from '../stores/collections';
import { useCreatorReadingStore } from '../stores/creator-reading';
import { useExploreStore } from '../stores/explore';
import { useFeedStore } from '../stores/feed';
import { useFoldersStore } from '../stores/folders';
import { useLikesStore } from '../stores/likes';
import { useMomentsStore } from '../stores/moments';
import { useReelsStore } from '../stores/reels';
import { useTrashStore } from '../stores/trash';
import TrashView from './TrashView.vue';

const { restoreImageMock, deleteImageMock, fetchTrashImagesMock } = vi.hoisted(() => ({
  restoreImageMock: vi.fn(),
  deleteImageMock: vi.fn(),
  fetchTrashImagesMock: vi.fn()
}));

vi.mock('../api/gallery', async () => {
  const actual = await vi.importActual<typeof import('../api/gallery')>('../api/gallery');

  return {
    ...actual,
    restoreImage: restoreImageMock,
    deleteImage: deleteImageMock,
    fetchTrashImages: fetchTrashImagesMock
  };
});

vi.mock('../components/ConfirmDialog.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'ConfirmDialog',
      props: {
        title: {
          type: String,
          default: ''
        },
        message: {
          type: String,
          default: ''
        },
        confirmLabel: {
          type: String,
          default: ''
        },
        cancelLabel: {
          type: String,
          default: ''
        },
        loadingLabel: {
          type: String,
          default: ''
        },
        loading: Boolean
      },
      emits: ['cancel', 'confirm'],
      template: `
        <div data-test="confirm-dialog">
          <h2 data-test="confirm-title">{{ title }}</h2>
          <p data-test="confirm-message">{{ message }}</p>
          <button data-test="confirm-button" type="button" :disabled="loading" @click="$emit('confirm')">{{ loading ? loadingLabel : confirmLabel }}</button>
          <button data-test="cancel-button" type="button" @click="$emit('cancel')">{{ cancelLabel }}</button>
          <slot />
          <slot name="details" />
        </div>
      `
    })
  };
});

vi.mock('../components/EmptyState.vue', async () => ({
  default: defineComponent({
    name: 'EmptyState',
    props: {
      title: {
        type: String,
        default: ''
      },
      description: {
        type: String,
        default: ''
      }
    },
    template: '<div data-test="empty-state"><h2>{{ title }}</h2><p>{{ description }}</p></div>'
  })
}));

vi.mock('../components/ErrorState.vue', async () => ({
  default: defineComponent({
    name: 'ErrorState',
    template: '<div data-test="error-state" />'
  })
}));

vi.mock('../components/InfiniteLoader.vue', async () => ({
  default: defineComponent({
    name: 'InfiniteLoader',
    props: {
      loading: Boolean,
      hasMore: Boolean
    },
    emits: ['load-more'],
    template: '<button data-test="infinite-loader" type="button" :disabled="!hasMore" @click="$emit(\'load-more\')">Load more</button>'
  })
}));

vi.mock('../components/ResilientImage.vue', async () => ({
  default: defineComponent({
    name: 'ResilientImage',
    template: '<img data-test="resilient-image" />'
  })
}));

function createTrashItem(id: number): TrashItem {
  return {
    id,
    folderId: 12,
    folderSlug: 'trip',
    folderName: 'Trip',
    folderPath: 'trip',
    folderBreadcrumb: null,
    filename: `photo-${id}.jpg`,
    width: 1200,
    height: 800,
    mediaType: 'image',
    durationMs: null,
    isAnimated: false,
    thumbnailUrl: `/thumbnails/${id}.webp`,
    previewUrl: `/previews/${id}.webp`,
    sortTimestamp: 1_777_000_000_000 + id,
    takenAt: 1_777_000_000_000 + id,
    caption: null,
    trashedAt: '2026-04-04T12:00:00.000Z'
  };
}

function createDeferred() {
  let resolve: (() => void) | null = null;
  const promise = new Promise<void>((nextResolve) => {
    resolve = nextResolve;
  });

  return {
    promise,
    resolve: () => resolve?.()
  };
}

describe('TrashView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    restoreImageMock.mockReset();
    deleteImageMock.mockReset();
    fetchTrashImagesMock.mockReset();
  });

  it('keeps only rejected entries selected and shows a safe reason per entry, even after a failed refresh', async () => {
    const trash = useTrashStore();
    trash.$patch({ items: [41, 42, 43, 44].map(createTrashItem), initialized: true, hasMore: false });
    vi.spyOn(trash, 'loadInitial').mockResolvedValue(undefined);
    vi.spyOn(useFoldersStore(), 'fetchFolders').mockRejectedValue(new Error('private-refresh-path'));
    vi.spyOn(useFeedStore(), 'loadInitial').mockResolvedValue(undefined);
    vi.spyOn(useLikesStore(), 'initialize').mockResolvedValue(undefined);
    vi.spyOn(useCollectionsStore(), 'refreshAfterLibraryMutation').mockResolvedValue(undefined);
    const momentsSpy = vi.spyOn(useMomentsStore(), 'fetchMoments').mockResolvedValue(undefined);
    vi.spyOn(useAppStore(), 'fetchStats').mockResolvedValue(undefined);
    deleteImageMock
      .mockRejectedValueOnce(new RequestError('private-path', 409, { code: 'LEGACY_POST_OWNERSHIP_UNCERTAIN' }))
      .mockResolvedValueOnce({ id: 42, folderSlug: 'trip' })
      .mockRejectedValueOnce(new RequestError('private-path', 409, { code: 'LEGACY_POST_TARGET_CHANGED' }))
      .mockRejectedValueOnce(new RequestError('private-path', 409, { code: 'LEGACY_POST_RECOVERY_PENDING' }));
    const wrapper = mount(TrashView, {
      global: { stubs: { RouterLink: true, WorkTrashSection: true, MediaTrashSection: true } }
    });
    for (const checkbox of wrapper.findAll('input[type="checkbox"]')) await checkbox.setValue(true);
    await wrapper.findAll('button').find((button) => button.text() === 'Permanently Delete')!.trigger('click');
    await wrapper.get('[data-test="confirm-button"]').trigger('click');
    await flushPromises();

    expect(deleteImageMock.mock.calls).toEqual([
      [41, { expectTrashed: true, expectedTrashedAt: '2026-04-04T12:00:00.000Z' }],
      [42, { expectTrashed: true, expectedTrashedAt: '2026-04-04T12:00:00.000Z' }],
      [43, { expectTrashed: true, expectedTrashedAt: '2026-04-04T12:00:00.000Z' }],
      [44, { expectTrashed: true, expectedTrashedAt: '2026-04-04T12:00:00.000Z' }]
    ]);
    expect(trash.items.map(({ id }) => id)).toEqual([41, 43, 44]);
    expect(wrapper.find('[data-test="confirm-dialog"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Could not process 3 trash entries');
    const entries = wrapper.findAll('article');
    expect(entries[0]!.get('[role="alert"]').text()).toContain('Keep the files and check the work association');
    expect(entries[1]!.get('[role="alert"]').text()).toContain('Check the current status');
    expect(entries[2]!.get('[role="alert"]').text()).toContain('Some files still need recovery');
    expect(wrapper.text()).not.toContain('private-');
    for (const entry of entries) expect(entry.get<HTMLInputElement>('input').element.checked).toBe(true);

    restoreImageMock
      .mockRejectedValueOnce(new RequestError('private-path', 403))
      .mockRejectedValueOnce(new RequestError('private-path', 404))
      .mockRejectedValueOnce(new RequestError('private-path', 409, { code: 'MANAGED_TRASH_RESTORE_REQUIRED' }));
    await wrapper.findAll('button').find((button) => button.text() === 'Restore')!.trigger('click');
    await wrapper.get('[data-test="confirm-button"]').trigger('click');
    await flushPromises();

    expect(restoreImageMock.mock.calls).toEqual([[41], [43], [44]]);
    expect(wrapper.find('[data-test="confirm-dialog"]').exists()).toBe(false);
    expect(entries[0]!.get('[role="alert"]').text()).toContain('Administrator permission');
    expect(entries[1]!.get('[role="alert"]').text()).toContain('Post not found');
    expect(entries[2]!.get('[role="alert"]').text()).toContain('matching work or media trash record');
    expect(wrapper.text()).not.toContain('private-');
    for (const entry of entries) expect(entry.get<HTMLInputElement>('input').element.checked).toBe(true);
    expect(momentsSpy).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('closes the restore dialog without waiting for background refreshes', async () => {
    const appStore = useAppStore();
    const trashStore = useTrashStore();
    const foldersStore = useFoldersStore();
    const feedStore = useFeedStore();
    const likesStore = useLikesStore();
    const momentsStore = useMomentsStore();
    const backgroundRefresh = createDeferred();
    const item = createTrashItem(41);

    appStore.$patch({
      stats: {
        folders: 1,
        indexedImages: 1,
        indexedVideos: 0,
        scan: {
          isScanning: false,
          lastCompletedScan: null
        },
        storage: {
          available: true,
          reason: null
        },
        libraryIndex: {
          rebuildRequired: false,
          reason: null,
          ignoredRootMediaCount: 0
        },
        preferences: {
          defaultHomeFeedMode: 'random',
          defaultReelsFeedMode: 'recommended',
          treatStoriesAsFolders: false
        },
        storiesMigration: {
          hasLegacyStoriesCandidates: false,
          decisionPending: false
        }
      } as never
    });

    trashStore.$patch({
      items: [item],
      initialized: true,
      loading: false,
      hasMore: false,
      error: null
    });

    vi.spyOn(trashStore, 'loadInitial').mockResolvedValue(undefined);
    const creatorSpy = vi.spyOn(useCreatorReadingStore(), 'invalidate');
    const exploreSpy = vi.spyOn(useExploreStore(), 'invalidate');
    const reelsSpy = vi.spyOn(useReelsStore(), 'reset');
    vi.spyOn(foldersStore, 'fetchFolders').mockReturnValue(backgroundRefresh.promise);
    vi.spyOn(feedStore, 'loadInitial').mockReturnValue(backgroundRefresh.promise);
    vi.spyOn(likesStore, 'initialize').mockReturnValue(backgroundRefresh.promise);
    const collectionsSpy = vi.spyOn(useCollectionsStore(), 'refreshAfterLibraryMutation').mockReturnValue(backgroundRefresh.promise);
    const momentsSpy = vi.spyOn(momentsStore, 'fetchMoments').mockReturnValue(backgroundRefresh.promise);
    vi.spyOn(appStore, 'fetchStats').mockReturnValue(backgroundRefresh.promise);
    restoreImageMock.mockResolvedValue({
      id: item.id,
      folderSlug: item.folderSlug
    });

    const wrapper = mount(TrashView, {
      global: {
        stubs: {
          RouterLink: {
            template: '<a><slot /></a>'
          }
        }
      }
    });

    await wrapper.get('input[type="checkbox"]').setValue(true);
    const restoreButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'Restore');

    expect(restoreButton).toBeDefined();

    await restoreButton!.trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="confirm-dialog"]').exists()).toBe(true);

    await wrapper.get('[data-test="confirm-button"]').trigger('click');
    await flushPromises();

    expect(restoreImageMock).toHaveBeenCalledWith(item.id);
    expect(foldersStore.fetchFolders).toHaveBeenCalledWith(true);
    expect(creatorSpy).toHaveBeenCalledTimes(1);
    expect(exploreSpy).toHaveBeenCalledTimes(1);
    expect(reelsSpy).toHaveBeenCalledTimes(1);
    expect(collectionsSpy).toHaveBeenCalledTimes(1);
    expect(momentsSpy).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="confirm-dialog"]').exists()).toBe(false);
    expect(trashStore.items).toEqual([]);

    backgroundRefresh.resolve();
    await flushPromises();
  });

  it('shows the empty state instead of the blocking loader while an initialized empty trash refresh is running', async () => {
    const appStore = useAppStore();
    const trashStore = useTrashStore();

    appStore.$patch({
      stats: {
        folders: 1,
        indexedImages: 1,
        indexedVideos: 0,
        scan: {
          isScanning: false,
          lastCompletedScan: null
        },
        storage: {
          available: true,
          reason: null
        },
        libraryIndex: {
          rebuildRequired: false,
          reason: null,
          ignoredRootMediaCount: 0
        },
        preferences: {
          defaultHomeFeedMode: 'random',
          defaultReelsFeedMode: 'recommended',
          treatStoriesAsFolders: false
        },
        storiesMigration: {
          hasLegacyStoriesCandidates: false,
          decisionPending: false
        }
      } as never
    });

    trashStore.$patch({
      items: [],
      initialized: true,
      loading: true,
      hasMore: false,
      error: null
    });

    vi.spyOn(trashStore, 'loadInitial').mockResolvedValue(undefined);

    const wrapper = mount(TrashView, {
      global: {
        stubs: {
          RouterLink: {
            template: '<a><slot /></a>'
          }
        }
      }
    });

    await flushPromises();

    expect(wrapper.find('[data-test="empty-state"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('Loading trash...');
  });

  it('renders custom captions in trash cards instead of always falling back to filenames', async () => {
    const appStore = useAppStore();
    const trashStore = useTrashStore();

    appStore.$patch({
      stats: {
        folders: 1,
        indexedImages: 1,
        indexedVideos: 0,
        scan: {
          isScanning: false,
          lastCompletedScan: null
        },
        storage: {
          available: true,
          reason: null
        },
        libraryIndex: {
          rebuildRequired: false,
          reason: null,
          ignoredRootMediaCount: 0
        },
        preferences: {
          defaultHomeFeedMode: 'random',
          defaultReelsFeedMode: 'recommended',
          treatStoriesAsFolders: false
        },
        storiesMigration: {
          hasLegacyStoriesCandidates: false,
          decisionPending: false
        }
      } as never
    });

    trashStore.$patch({
      items: [{
        ...createTrashItem(52),
        caption: 'Fog lifting over the ridge'
      }],
      initialized: true,
      loading: false,
      hasMore: false,
      error: null
    });

    vi.spyOn(trashStore, 'loadInitial').mockResolvedValue(undefined);

    const wrapper = mount(TrashView, {
      global: {
        stubs: {
          RouterLink: {
            template: '<a><slot /></a>'
          }
        }
      }
    });

    await flushPromises();

    expect(wrapper.text()).toContain('Fog lifting over the ridge');
    expect(wrapper.text()).not.toContain('photo 52');
  });

  it('localizes the trash page and dialogs after the app language changes', async () => {
    const appStore = useAppStore();
    const trashStore = useTrashStore();
    appStore.setLocale('es');

    appStore.$patch({
      stats: {
        folders: 1,
        indexedImages: 1,
        indexedVideos: 0,
        scan: {
          isScanning: false,
          lastCompletedScan: null
        },
        storage: {
          available: true,
          reason: null
        },
        libraryIndex: {
          rebuildRequired: false,
          reason: null,
          ignoredRootMediaCount: 0
        },
        preferences: {
          defaultHomeFeedMode: 'random',
          defaultReelsFeedMode: 'recommended',
          treatStoriesAsFolders: false
        },
        storiesMigration: {
          hasLegacyStoriesCandidates: false,
          decisionPending: false
        }
      } as never
    });

    trashStore.$patch({
      items: [createTrashItem(73)],
      initialized: true,
      loading: false,
      hasMore: false,
      error: null
    });

    vi.spyOn(trashStore, 'loadInitial').mockResolvedValue(undefined);

    const wrapper = mount(TrashView, {
      global: {
        stubs: {
          RouterLink: {
            template: '<a><slot /></a>'
          }
        }
      }
    });

    await flushPromises();

    expect(wrapper.text()).toContain('Papelera');
    expect(wrapper.text()).toContain('Obras y archivos multimedia en la papelera');
    expect(wrapper.text()).toContain('0 registros de papelera seleccionados');
    expect(wrapper.text()).toContain('Restaurar');
    expect(wrapper.text()).toContain('Eliminar permanentemente');
    expect(wrapper.text()).toContain('En papelera');
    expect(wrapper.text()).toContain('Abrir carpeta');
    expect(wrapper.text()).not.toContain('Trashed works and media');
    expect(wrapper.text()).not.toContain('Permanently Delete');

    await wrapper.get('input[type="checkbox"]').setValue(true);

    const restoreButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'Restaurar');

    expect(restoreButton).toBeDefined();

    await restoreButton!.trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-test="confirm-title"]').text()).toBe('¿Restaurar los registros seleccionados?');
    expect(wrapper.get('[data-test="confirm-message"]').text()).toBe('¿Restaurar el registro seleccionado de la papelera (1) a la biblioteca?');
    expect(wrapper.get('[data-test="cancel-button"]').text()).toBe('Cancelar');
  });

  it('shows the backend-provided library unavailable reason on trash', async () => {
    const appStore = useAppStore();
    const trashStore = useTrashStore();

    appStore.$patch({
      stats: {
        folders: 0,
        indexedImages: 0,
        indexedVideos: 0,
        scan: {
          isScanning: false,
          lastCompletedScan: null
        },
        storage: {
          available: false,
          reason: 'Library root /mnt/gallery is unavailable.'
        },
        libraryIndex: {
          rebuildRequired: false,
          reason: null,
          ignoredRootMediaCount: 0
        },
        preferences: {
          defaultHomeFeedMode: 'random',
          defaultReelsFeedMode: 'recommended',
          treatStoriesAsFolders: false
        },
        storiesMigration: {
          hasLegacyStoriesCandidates: false,
          decisionPending: false
        }
      } as never
    });

    vi.spyOn(trashStore, 'loadInitial').mockResolvedValue(undefined);

    const wrapper = mount(TrashView, {
      global: {
        stubs: {
          RouterLink: {
            template: '<a><slot /></a>'
          }
        }
      }
    });

    await flushPromises();

    expect(wrapper.get('[data-test="empty-state"]').text()).toContain('Library storage unavailable');
    expect(wrapper.get('[data-test="empty-state"]').text()).toContain('Library root /mnt/gallery is unavailable.');
    expect(trashStore.loadInitial).not.toHaveBeenCalled();
  });

  it('sends expectTrashed, expectedTrashedAt, and expectedMemberFingerprint on batch delete and surfaces per-item 409 stale-trash conflict (§6.3a)', async () => {
    const trash = useTrashStore();
    const fpA = 'a'.repeat(64);
    const fpB = 'b'.repeat(64);
    const itemA: TrashItem = {
      ...createTrashItem(101),
      trashedAt: '2026-04-04T12:00:00.000Z',
      memberFingerprint: fpA
    };
    const itemB: TrashItem = {
      ...createTrashItem(102),
      trashedAt: '2026-04-04T12:05:00.000Z',
      memberFingerprint: fpB
    };
    trash.$patch({ items: [itemA, itemB], initialized: true, hasMore: false });
    vi.spyOn(trash, 'loadInitial').mockResolvedValue(undefined);
    vi.spyOn(useFoldersStore(), 'fetchFolders').mockResolvedValue(undefined);
    vi.spyOn(useFeedStore(), 'loadInitial').mockResolvedValue(undefined);
    vi.spyOn(useLikesStore(), 'initialize').mockResolvedValue(undefined);
    vi.spyOn(useCollectionsStore(), 'refreshAfterLibraryMutation').mockResolvedValue(undefined);
    vi.spyOn(useMomentsStore(), 'fetchMoments').mockResolvedValue(undefined);
    vi.spyOn(useAppStore(), 'fetchStats').mockResolvedValue(undefined);

    deleteImageMock
      .mockResolvedValueOnce({ id: 101, folderSlug: 'trip' })
      .mockRejectedValueOnce(new RequestError('stale-trash-state', 409, { code: 'LEGACY_POST_TRASH_STATE_CHANGED' }));

    const wrapper = mount(TrashView, {
      global: { stubs: { RouterLink: true, WorkTrashSection: true, MediaTrashSection: true } }
    });
    for (const checkbox of wrapper.findAll('input[type="checkbox"]')) {
      await checkbox.setValue(true);
    }

    await wrapper.findAll('button').find((button) => button.text() === 'Permanently Delete')!.trigger('click');
    await wrapper.get('[data-test="confirm-button"]').trigger('click');
    await flushPromises();

    expect(deleteImageMock.mock.calls).toEqual([
      [101, { expectTrashed: true, expectedTrashedAt: '2026-04-04T12:00:00.000Z', expectedMemberFingerprint: fpA }],
      [102, { expectTrashed: true, expectedTrashedAt: '2026-04-04T12:05:00.000Z', expectedMemberFingerprint: fpB }]
    ]);
    // Item A completed cleanly and was removed; item B remains visible, selected, and shows the stale-trash conflict error
    expect(trash.items.map((item) => item.id)).toEqual([102]);
    expect(wrapper.text()).toContain('Could not process 1 trash entry');
    const remainingArticle = wrapper.findAll('article')[0]!;
    expect(remainingArticle.get<HTMLInputElement>('input[type="checkbox"]').element.checked).toBe(true);
    expect(remainingArticle.get('[role="alert"]').text()).toContain('restored, re-trashed, or modified elsewhere');
    wrapper.unmount();
  });

  it('pins the trash precondition snapshot when opening the delete dialog even if store items refresh before confirm (§6.3a)', async () => {
    const trash = useTrashStore();
    const fpOld = 'c'.repeat(64);
    const fpNew = 'd'.repeat(64);
    trash.$patch({
      items: [{
        ...createTrashItem(201),
        trashedAt: '2026-04-04T12:00:00.000Z',
        memberFingerprint: fpOld
      }],
      initialized: true,
      hasMore: false
    });
    vi.spyOn(trash, 'loadInitial').mockResolvedValue(undefined);
    vi.spyOn(useFoldersStore(), 'fetchFolders').mockResolvedValue(undefined);
    vi.spyOn(useFeedStore(), 'loadInitial').mockResolvedValue(undefined);
    vi.spyOn(useLikesStore(), 'initialize').mockResolvedValue(undefined);
    vi.spyOn(useCollectionsStore(), 'refreshAfterLibraryMutation').mockResolvedValue(undefined);
    vi.spyOn(useMomentsStore(), 'fetchMoments').mockResolvedValue(undefined);
    vi.spyOn(useAppStore(), 'fetchStats').mockResolvedValue(undefined);
    deleteImageMock.mockRejectedValueOnce(
      new RequestError('stale-trash-state', 409, { code: 'LEGACY_POST_TRASH_STATE_CHANGED' })
    );

    const wrapper = mount(TrashView, {
      global: { stubs: { RouterLink: true, WorkTrashSection: true, MediaTrashSection: true } }
    });
    await wrapper.get('input[type="checkbox"]').setValue(true);
    await wrapper.findAll('button').find((button) => button.text() === 'Permanently Delete')!.trigger('click');

    // Simulate background store refresh replacing the item's trashedAt/fingerprint while dialog is open
    trash.$patch({
      items: [{
        ...createTrashItem(201),
        trashedAt: '2026-04-04T12:15:00.000Z',
        memberFingerprint: fpNew
      }]
    });

    await wrapper.get('[data-test="confirm-button"]').trigger('click');
    await flushPromises();

    expect(deleteImageMock).toHaveBeenCalledWith(201, {
      expectTrashed: true,
      expectedTrashedAt: '2026-04-04T12:00:00.000Z',
      expectedMemberFingerprint: fpOld
    });
    expect(wrapper.get('article [role="alert"]').text()).toContain('restored, re-trashed, or modified elsewhere');
    wrapper.unmount();
  });

  it('encodes deleteImage preconditions into query parameters only when supplied, keeping direct delete URL unchanged (§6.3a)', async () => {
    const actualGallery = await vi.importActual<typeof import('../api/gallery')>('../api/gallery');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: true, id: 77, folderSlug: 'trip' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );

    await actualGallery.deleteImage(77);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      '/api/posts/77',
      expect.objectContaining({ method: 'DELETE' })
    );

    const fp = 'e'.repeat(64);
    await actualGallery.deleteImage(77, {
      expectTrashed: true,
      expectedTrashedAt: '2026-04-04T12:00:00.000Z',
      expectedMemberFingerprint: fp
    });
    expect(fetchSpy).toHaveBeenLastCalledWith(
      `/api/posts/77?expectTrashed=1&expectedTrashedAt=${encodeURIComponent('2026-04-04T12:00:00.000Z')}&expectedMemberFingerprint=${fp}`,
      expect.objectContaining({ method: 'DELETE' })
    );

    fetchSpy.mockRestore();
  });

  it('loads the shifted 25th item after partial batch deletion while preserving failed selection and error messages (§6.3b)', async () => {
    const serverItems = Array.from({ length: 25 }, (_, index) => createTrashItem(index + 1));
    fetchTrashImagesMock.mockImplementation(async (page: number, limit: number) => {
      const offset = (page - 1) * limit;
      const slice = serverItems.slice(offset, offset + limit);
      return {
        items: slice,
        page,
        limit,
        total: serverItems.length,
        hasMore: offset + slice.length < serverItems.length
      };
    });

    vi.spyOn(useFoldersStore(), 'fetchFolders').mockResolvedValue(undefined);
    vi.spyOn(useFeedStore(), 'loadInitial').mockResolvedValue(undefined);
    vi.spyOn(useLikesStore(), 'initialize').mockResolvedValue(undefined);
    vi.spyOn(useCollectionsStore(), 'refreshAfterLibraryMutation').mockResolvedValue(undefined);
    vi.spyOn(useMomentsStore(), 'fetchMoments').mockResolvedValue(undefined);
    vi.spyOn(useAppStore(), 'fetchStats').mockResolvedValue(undefined);

    deleteImageMock.mockImplementation(async (id: number) => {
      if (id === 2) {
        throw new RequestError('locked-item', 409, { code: 'LEGACY_POST_OWNERSHIP_UNCERTAIN' });
      }
      const idx = serverItems.findIndex((item) => item.id === id);
      if (idx !== -1) serverItems.splice(idx, 1);
      return { id, folderSlug: 'trip' };
    });

    const wrapper = mount(TrashView, {
      global: { stubs: { RouterLink: true, WorkTrashSection: true, MediaTrashSection: true } }
    });
    await flushPromises();

    const trashStore = useTrashStore();
    expect(trashStore.items).toHaveLength(24);
    expect(trashStore.hasMore).toBe(true);

    // Select items #1 (will succeed) and #2 (will fail)
    const checkboxes = wrapper.findAll('input[type="checkbox"]');
    await checkboxes[0]!.setValue(true);
    await checkboxes[1]!.setValue(true);

    await wrapper.findAll('button').find((button) => button.text() === 'Permanently Delete')!.trigger('click');
    await wrapper.get('[data-test="confirm-button"]').trigger('click');
    await flushPromises();

    // Item #1 removed, item #2 still selected with per-item error alert
    expect(trashStore.items.map((item) => item.id)).toEqual(Array.from({ length: 23 }, (_, i) => i + 2));
    const failedArticleBefore = wrapper.findAll('article')[0]!;
    expect(failedArticleBefore.get<HTMLInputElement>('input[type="checkbox"]').element.checked).toBe(true);
    expect(failedArticleBefore.get('[role="alert"]').text()).toContain('Keep the files and check the work association');

    // Trigger loadMore -> shifted item #25 MUST be fetched without skipping, while item #2 keeps selection & error!
    await wrapper.get('[data-test="infinite-loader"]').trigger('click');
    await flushPromises();

    expect(trashStore.items.map((item) => item.id)).toEqual(Array.from({ length: 24 }, (_, i) => i + 2));
    expect(trashStore.items.at(-1)?.id).toBe(25);
    expect(trashStore.hasMore).toBe(false);

    const failedArticleAfter = wrapper.findAll('article')[0]!;
    expect(failedArticleAfter.get<HTMLInputElement>('input[type="checkbox"]').element.checked).toBe(true);
    expect(failedArticleAfter.get('[role="alert"]').text()).toContain('Keep the files and check the work association');
    wrapper.unmount();
  });

  it('auto-backfills shifted item #25 instead of showing EmptyState when all 24 items on page 1 are deleted', async () => {
    const serverItems = Array.from({ length: 25 }, (_, index) => createTrashItem(index + 1));
    fetchTrashImagesMock.mockImplementation(async (page: number, limit: number) => {
      const offset = (page - 1) * limit;
      const slice = serverItems.slice(offset, offset + limit);
      return {
        items: slice,
        page,
        limit,
        total: serverItems.length,
        hasMore: offset + slice.length < serverItems.length
      };
    });

    vi.spyOn(useFoldersStore(), 'fetchFolders').mockResolvedValue(undefined);
    vi.spyOn(useFeedStore(), 'loadInitial').mockResolvedValue(undefined);
    vi.spyOn(useLikesStore(), 'initialize').mockResolvedValue(undefined);
    vi.spyOn(useCollectionsStore(), 'refreshAfterLibraryMutation').mockResolvedValue(undefined);
    vi.spyOn(useMomentsStore(), 'fetchMoments').mockResolvedValue(undefined);
    vi.spyOn(useAppStore(), 'fetchStats').mockResolvedValue(undefined);
    deleteImageMock.mockImplementation(async (id: number) => {
      const idx = serverItems.findIndex((item) => item.id === id);
      if (idx !== -1) serverItems.splice(idx, 1);
      return { id, folderSlug: 'trip' };
    });

    const wrapper = mount(TrashView, {
      global: { stubs: { RouterLink: true, WorkTrashSection: true, MediaTrashSection: true } }
    });
    await flushPromises();

    for (const checkbox of wrapper.findAll('input[type="checkbox"]')) {
      await checkbox.setValue(true);
    }
    await wrapper.findAll('button').find((button) => button.text() === 'Permanently Delete')!.trigger('click');
    await wrapper.get('[data-test="confirm-button"]').trigger('click');
    await flushPromises();

    expect(useTrashStore().items.map((item) => item.id)).toEqual([25]);
    expect(useTrashStore().hasMore).toBe(false);
    expect(wrapper.find('[data-test="empty-state"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('offers inline refresh-and-recheck on 409 stale trash conflict and settings link on recovery pending', async () => {
    const serverItems = [createTrashItem(11), createTrashItem(12)];
    fetchTrashImagesMock.mockResolvedValue({
      items: serverItems,
      page: 1,
      limit: 24,
      total: 2,
      hasMore: false
    });
    deleteImageMock
      .mockRejectedValueOnce(new RequestError('Trash state changed', 409, { code: 'LEGACY_POST_TRASH_STATE_CHANGED' }))
      .mockRejectedValueOnce(new RequestError('Recovery pending', 409, { code: 'LEGACY_POST_RECOVERY_PENDING' }));

    const wrapper = mount(TrashView, {
      global: {
        stubs: {
          RouterLink: { props: ['to'], template: '<a :data-to="typeof to === \'string\' ? to : JSON.stringify(to)"><slot /></a>' },
          WorkTrashSection: true,
          MediaTrashSection: true
        }
      }
    });
    await flushPromises();

    for (const checkbox of wrapper.findAll('input[type="checkbox"]')) {
      await checkbox.setValue(true);
    }
    await wrapper.findAll('button').find((button) => button.text() === 'Permanently Delete')!.trigger('click');
    await wrapper.get('[data-test="confirm-button"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="refresh-stale-trash"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="open-settings-recovery"]').attributes('data-to')).toBe('/settings');

    fetchTrashImagesMock.mockClear();
    await wrapper.get('[data-test="refresh-stale-trash"]').trigger('click');
    await flushPromises();
    expect(fetchTrashImagesMock).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-test="refresh-stale-trash"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('suppresses the empty legacy EmptyState when primary work or media trash already has items', async () => {
    fetchTrashImagesMock.mockResolvedValue({
      items: [],
      page: 1,
      limit: 24,
      total: 0,
      hasMore: false
    });
    const wrapper = mount(TrashView, {
      global: {
        stubs: {
          RouterLink: true,
          WorkTrashSection: { name: 'WorkTrashSection', template: '<div data-test="work-stub" />', emits: ['count-change'] },
          MediaTrashSection: true
        }
      }
    });
    await flushPromises();
    expect(wrapper.find('[data-test="empty-state"]').exists()).toBe(true);

    wrapper.findComponent({ name: 'WorkTrashSection' }).vm.$emit('count-change', 2);
    await flushPromises();
    expect(wrapper.find('[data-test="empty-state"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
