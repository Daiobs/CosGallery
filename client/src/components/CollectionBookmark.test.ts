import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CollectionMembership, CollectionSummary, FeedItem } from '../types/api';
import { useAuthStore } from '../stores/auth';
import { useCollectionsStore } from '../stores/collections';
import CollectionBookmark from './CollectionBookmark.vue';

function createFeedItem(id: number): FeedItem {
  return {
    id,
    folderId: 11,
    folderSlug: 'album',
    folderName: 'Album',
    folderPath: 'album',
    folderBreadcrumb: null,
    filename: `photo-${id}.jpg`,
    width: 1200,
    height: 1500,
    mediaType: 'image',
    durationMs: null,
    isAnimated: false,
    thumbnailUrl: `/thumbnails/${id}.webp`,
    previewUrl: `/previews/${id}.webp`,
    sortTimestamp: 1_800_000_000_000 + id,
    takenAt: 1_800_000_000_000 + id,
    isSaved: false
  };
}

function createCollection(slug: string, name: string, isDefault = false): CollectionSummary {
  return {
    id: isDefault ? 1 : Math.abs(slug.length * 17),
    slug,
    name,
    isDefault,
    itemCount: 0,
    coverImage: null,
    previewImages: [],
    createdAt: '2026-04-28T00:00:00.000Z',
    updatedAt: '2026-04-28T00:00:00.000Z'
  };
}

function createMembership(collection: CollectionSummary, containsImage: boolean): CollectionMembership {
  return {
    ...collection,
    containsImage
  };
}

describe('CollectionBookmark', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
    const authStore = useAuthStore();
    authStore.$patch({
      capabilities: {
        canManageLibrary: false,
        canDeleteMedia: false,
        canAccessSettings: false,
        canUseSharedLikes: false,
        canUseLocalFavorites: true,
        canUseSharedCollections: false,
        canUseLocalCollections: true
      }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('opens on hover and focus after a delay, hides the default collection row, and closes on leave or Escape', async () => {
    const item = createFeedItem(42);
    const collectionsStore = useCollectionsStore();
    const savedCollection = createCollection('saved', 'Saved', true);
    const membershipPayload = {
      imageId: item.id,
      isSaved: false,
      items: [createMembership(savedCollection, false)]
    };

    collectionsStore.$patch({
      items: [savedCollection],
      membershipByImageId: {
        [item.id]: membershipPayload
      }
    });
    vi.spyOn(collectionsStore, 'fetchMembership').mockResolvedValue(membershipPayload);

    const wrapper = mount(CollectionBookmark, {
      attachTo: document.body,
      props: {
        item,
        placement: 'feed'
      },
      global: {
        stubs: {
          ResilientImage: {
            template: '<img data-test="cover" />'
          }
        }
      }
    });

    await wrapper.get('.collection-bookmark').trigger('pointerenter');
    vi.advanceTimersByTime(299);
    await flushPromises();
    expect(document.querySelector('.collection-bookmark__popover')).toBeNull();

    vi.advanceTimersByTime(1);
    await flushPromises();

    expect(document.body.textContent).toContain('Collections');
    expect(document.body.textContent).toContain('No collections yet');
    expect(document.body.textContent).not.toContain('Saved');

    await wrapper.get('.collection-bookmark').trigger('pointerleave');
    vi.advanceTimersByTime(200);
    await flushPromises();
    expect(document.querySelector('.collection-bookmark__popover')).toBeNull();

    await wrapper.get('.collection-bookmark').trigger('focusin');
    vi.advanceTimersByTime(300);
    await flushPromises();
    expect(document.querySelector('.collection-bookmark__popover')).not.toBeNull();

    await wrapper.get('.collection-bookmark').trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(document.querySelector('.collection-bookmark__popover')).toBeNull();

    wrapper.unmount();
  });

  it('lets a normal click save immediately without opening the delayed popover', async () => {
    const item = createFeedItem(43);
    const collectionsStore = useCollectionsStore();
    const savedCollection = createCollection('saved', 'Saved', true);
    const membershipPayload = {
      imageId: item.id,
      isSaved: true,
      items: [createMembership(savedCollection, true)]
    };

    collectionsStore.$patch({
      items: [savedCollection]
    });

    const toggleDefaultSaveSpy = vi.spyOn(collectionsStore, 'toggleDefaultSave').mockResolvedValue(undefined);
    vi.spyOn(collectionsStore, 'fetchMembership').mockResolvedValue(membershipPayload);

    const wrapper = mount(CollectionBookmark, {
      attachTo: document.body,
      props: {
        item,
        placement: 'feed'
      },
      global: {
        stubs: {
          ResilientImage: {
            template: '<img data-test="cover" />'
          }
        }
      }
    });

    await wrapper.get('.collection-bookmark').trigger('focusin');
    await wrapper.get('.collection-bookmark__button').trigger('click');
    await flushPromises();

    vi.advanceTimersByTime(1_100);
    await flushPromises();

    expect(toggleDefaultSaveSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.collection-bookmark__popover')).toBeNull();

    wrapper.unmount();
  });

  it('shows a quick-save failure without opening the popover and allows retry', async () => {
    window.localStorage.clear();
    const store = useCollectionsStore();
    await store.initialize();
    const wrapper = mount(CollectionBookmark, { props: { item: createFeedItem(432), placement: 'feed' } });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('Storage full'); });
    await wrapper.get('.collection-bookmark__button').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test=bookmark-action-error][role=alert]').text()).toBe('Storage full');
    expect(document.querySelector('.collection-bookmark__popover')).toBeNull();
    expect(store.isSaved(432)).toBe(false);
    expect(wrapper.get('.collection-bookmark__button').attributes('disabled')).toBeUndefined();
    await wrapper.get('.collection-bookmark__button').trigger('click');
    await flushPromises();
    expect(store.isSaved(432)).toBe(true);
    expect(wrapper.find('[data-test=bookmark-action-error]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('does not carry a quick-save error over to another media item', async () => {
    const store = useCollectionsStore();
    let finish!: (error: string) => void;
    vi.spyOn(store, 'toggleDefaultSave').mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const wrapper = mount(CollectionBookmark, { props: { item: createFeedItem(433), placement: 'viewer' } });
    await wrapper.get('.collection-bookmark__button').trigger('click');
    await wrapper.setProps({ item: createFeedItem(434) });
    finish('Old item failed'); await flushPromises();
    expect(wrapper.find('[data-test=bookmark-action-error]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('creates a collection from the popover and keeps the default collection hidden', async () => {
    const item = createFeedItem(84);
    const collectionsStore = useCollectionsStore();
    const savedCollection = createCollection('saved', 'Saved', true);
    const travelCollection = createCollection('travel', 'Travel');
    const initialPayload = {
      imageId: item.id,
      isSaved: false,
      items: [createMembership(savedCollection, false)]
    };
    const createdPayload = {
      imageId: item.id,
      isSaved: true,
      items: [createMembership(savedCollection, true), createMembership(travelCollection, true)]
    };

    collectionsStore.$patch({
      items: [savedCollection],
      membershipByImageId: {
        [item.id]: initialPayload
      }
    });

    vi.spyOn(collectionsStore, 'fetchMembership').mockImplementation(async (_imageId, force) => {
      if (force) {
        collectionsStore.membershipByImageId[item.id] = createdPayload;
        collectionsStore.items = [savedCollection, travelCollection];
        collectionsStore.setSavedState(item.id, true);
        return createdPayload;
      }

      return collectionsStore.membershipByImageId[item.id] ?? initialPayload;
    });
    const createAndAddSpy = vi.spyOn(collectionsStore, 'createAndAdd').mockImplementation(async (name) => {
      expect(name).toBe('Travel');
      collectionsStore.items = [savedCollection, travelCollection];
      collectionsStore.membershipByImageId[item.id] = createdPayload;
      collectionsStore.setSavedState(item.id, true);
    });

    const wrapper = mount(CollectionBookmark, {
      attachTo: document.body,
      props: {
        item,
        placement: 'feed'
      },
      global: {
        stubs: {
          ResilientImage: {
            template: '<img data-test="cover" />'
          }
        }
      }
    });

    await wrapper.get('.collection-bookmark').trigger('focusin');
    vi.advanceTimersByTime(1_000);
    await flushPromises();

    const createButton = document.body.querySelector<HTMLButtonElement>('.collection-bookmark__create-button');
    expect(createButton).not.toBeNull();
    createButton!.click();
    await flushPromises();

    const input = document.body.querySelector<HTMLInputElement>('.collection-bookmark__input');
    expect(input).not.toBeNull();
    input!.value = 'Travel';
    input!.dispatchEvent(new Event('input'));
    await flushPromises();

    const form = document.body.querySelector<HTMLFormElement>('.collection-bookmark__create');
    form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushPromises();

    expect(createAndAddSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.collection-bookmark__popover')).toBeNull();
    expect(wrapper.get('.collection-bookmark__button').attributes('aria-label')).toBe('Remove from saved');

    wrapper.unmount();
  });

  it('keeps the popover open and shows an inline error when a custom row toggle fails', async () => {
    const item = createFeedItem(85);
    const collectionsStore = useCollectionsStore();
    const savedCollection = createCollection('saved', 'Saved', true);
    const travelCollection = createCollection('travel', 'Travel');
    const membershipPayload = {
      imageId: item.id,
      isSaved: true,
      items: [createMembership(savedCollection, true), createMembership(travelCollection, false)]
    };

    collectionsStore.$patch({
      items: [savedCollection, travelCollection],
      membershipByImageId: {
        [item.id]: membershipPayload
      }
    });

    vi.spyOn(collectionsStore, 'fetchMembership').mockResolvedValue(membershipPayload);
    vi.spyOn(collectionsStore, 'toggleCollectionMembership').mockRejectedValue(new Error('Unable to update collection'));

    const wrapper = mount(CollectionBookmark, {
      attachTo: document.body,
      props: {
        item,
        placement: 'feed'
      },
      global: {
        stubs: {
          ResilientImage: {
            template: '<img data-test="cover" />'
          }
        }
      }
    });

    await wrapper.get('.collection-bookmark').trigger('focusin');
    vi.advanceTimersByTime(1_000);
    await flushPromises();

    const row = document.body.querySelector<HTMLButtonElement>('.collection-bookmark__row');
    expect(row).not.toBeNull();
    row!.click();
    await flushPromises();

    expect(document.querySelector('.collection-bookmark__popover')).not.toBeNull();
    expect(document.body.textContent).toContain('Unable to update collection');

    wrapper.unmount();
  });

  it('preserves the new collection form while media is busy and blocks duplicate submissions until the retry completes', async () => {
    const item = createFeedItem(87);
    const store = useCollectionsStore();
    const saved = createCollection('saved', 'Saved', true);
    const membership = { imageId: item.id, isSaved: false, items: [createMembership(saved, false)] };
    store.$patch({ items: [saved], membershipByImageId: { [item.id]: membership } });
    vi.spyOn(store, 'fetchMembership').mockResolvedValue(membership);
    let finishCreate!: () => void;
    const create = vi.spyOn(store, 'createAndAdd').mockImplementation(() => new Promise(resolve => { finishCreate = resolve; }));
    const wrapper = mount(CollectionBookmark, { attachTo: document.body, props: { item, placement: 'feed' } });
    await wrapper.trigger('focusin'); vi.advanceTimersByTime(1_000); await flushPromises();
    const createButton = document.querySelector<HTMLButtonElement>('.collection-bookmark__create-button')!;
    createButton.click(); await flushPromises();
    const input = document.querySelector<HTMLInputElement>('.collection-bookmark__input')!;
    input.value = 'Trip'; input.dispatchEvent(new Event('input')); await flushPromises();
    store.pendingImageIds.push(item.id); await flushPromises();
    expect(createButton.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('.collection-bookmark__submit')!.disabled).toBe(true);
    const form = document.querySelector<HTMLFormElement>('.collection-bookmark__create')!;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await flushPromises();
    expect(create).not.toHaveBeenCalled();
    expect(input.value).toBe('Trip');
    expect(document.querySelector('.collection-bookmark__popover')).not.toBeNull();
    expect(document.querySelector('.collection-bookmark__error')?.textContent).toBeTruthy();

    store.pendingImageIds = []; await flushPromises();
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await flushPromises();
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await flushPromises();
    expect(create).toHaveBeenCalledExactlyOnceWith('Trip', item);
    expect(document.querySelector('.collection-bookmark__popover')).not.toBeNull();
    finishCreate(); await flushPromises();
    expect(document.querySelector('.collection-bookmark__popover')).toBeNull();
    wrapper.unmount();
  });

  it('positions the popover below the icon when there is not enough space above', async () => {
    const item = createFeedItem(86);
    const collectionsStore = useCollectionsStore();
    const savedCollection = createCollection('saved', 'Saved', true);
    const travelCollection = createCollection('travel', 'Travel');
    const membershipPayload = {
      imageId: item.id,
      isSaved: true,
      items: [createMembership(savedCollection, true), createMembership(travelCollection, false)]
    };

    collectionsStore.$patch({
      items: [savedCollection, travelCollection],
      membershipByImageId: {
        [item.id]: membershipPayload
      }
    });

    vi.spyOn(collectionsStore, 'fetchMembership').mockResolvedValue(membershipPayload);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function mockRect() {
      const element = this as HTMLElement;

      if (element.classList.contains('collection-bookmark__button')) {
        return {
          x: 200,
          y: 40,
          top: 40,
          left: 200,
          width: 40,
          height: 40,
          right: 240,
          bottom: 80,
          toJSON: () => ({})
        } as DOMRect;
      }

      if (element.classList.contains('collection-bookmark__popover')) {
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          width: 280,
          height: 220,
          right: 280,
          bottom: 220,
          toJSON: () => ({})
        } as DOMRect;
      }

      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        width: 0,
        height: 0,
        right: 0,
        bottom: 0,
        toJSON: () => ({})
      } as DOMRect;
    });

    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 400
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      value: 320
    });

    const wrapper = mount(CollectionBookmark, {
      attachTo: document.body,
      props: {
        item,
        placement: 'feed'
      },
      global: {
        stubs: {
          ResilientImage: {
            template: '<img data-test="cover" />'
          }
        }
      }
    });

    await wrapper.get('.collection-bookmark').trigger('focusin');
    vi.advanceTimersByTime(1_000);
    await flushPromises();

    const popover = document.body.querySelector<HTMLElement>('.collection-bookmark__popover');
    expect(popover).not.toBeNull();
    expect(popover?.dataset.placement).toBe('bottom');
    expect(popover?.style.top).toBe('90px');
    expect(popover?.style.maxHeight).toBe('218px');

    wrapper.unmount();
  });

  it('positions the popover to the left in desktop reels placement and lazily resolves parent postId on save', async () => {
    const parentPost = createFeedItem(900);
    const resolveItem = vi.fn().mockResolvedValue(parentPost);
    const collectionsStore = useCollectionsStore();
    const savedCollection = createCollection('saved', 'Saved', true);
    const membershipPayload = {
      imageId: 900,
      isSaved: false,
      items: [createMembership(savedCollection, false)]
    };
    collectionsStore.$patch({ items: [savedCollection] });
    vi.spyOn(collectionsStore, 'fetchMembership').mockResolvedValue(membershipPayload);
    const toggleSpy = vi.spyOn(collectionsStore, 'toggleDefaultSave').mockResolvedValue(undefined);

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });

    const wrapper = mount(CollectionBookmark, {
      attachTo: document.body,
      props: {
        postId: 900,
        resolveItem,
        placement: 'reels'
      },
      global: {
        stubs: {
          ResilientImage: { template: '<img data-test="cover" />' }
        }
      }
    });

    vi.spyOn(wrapper.get('.collection-bookmark__button').element, 'getBoundingClientRect').mockReturnValue({
      top: 400, left: 960, right: 996, bottom: 436, width: 36, height: 36, x: 960, y: 400, toJSON: () => ({})
    });

    // Hover opens to the left on desktop reels
    await wrapper.get('.collection-bookmark').trigger('pointerenter');
    vi.advanceTimersByTime(1_000);
    await flushPromises();
    const popover = document.body.querySelector<HTMLElement>('.collection-bookmark__popover');
    expect(popover).not.toBeNull();
    expect(popover?.dataset.placement).toBe('left');
    expect(resolveItem).not.toHaveBeenCalled();

    // Switching active postId closes the popover automatically
    await wrapper.setProps({ postId: 901 });
    await flushPromises();
    expect(document.body.querySelector('.collection-bookmark__popover')).toBeNull();

    // Clicking resolves the parent summary and saves under parent postId
    await wrapper.setProps({ postId: 900 });
    await wrapper.get('.collection-bookmark__button').trigger('click');
    await flushPromises();
    expect(resolveItem).toHaveBeenCalledTimes(1);
    expect(toggleSpy).toHaveBeenCalledExactlyOnceWith(parentPost);

    wrapper.unmount();
  });

  it('ignores server item.isSaved in anonymous local mode so hover and first quick-click save locally (§6.3c)', async () => {
    const authStore = useAuthStore();
    authStore.$patch({
      role: 'anonymous',
      authenticated: false,
      accessMode: 'public',
      likesMode: 'local',
      capabilities: {
        canManageLibrary: false,
        canDeleteMedia: false,
        canAccessSettings: false,
        canUseSharedLikes: false,
        canUseLocalFavorites: true,
        canUseSharedCollections: false,
        canUseLocalCollections: true
      }
    });
    window.localStorage.clear();

    const item: FeedItem = { ...createFeedItem(77), isSaved: true };
    const collectionsStore = useCollectionsStore();

    const wrapper = mount(CollectionBookmark, {
      attachTo: document.body,
      props: { item, placement: 'feed' },
      global: {
        stubs: {
          ResilientImage: { template: '<img data-test="cover" />' }
        }
      }
    });

    try {
      // Fresh anonymous browser starts unsaved even if item.isSaved was true
      expect(collectionsStore.isSaved(77)).toBe(false);
      expect(wrapper.get('.collection-bookmark__button').classes()).not.toContain('collection-bookmark__button--saved');

      // Hovering to open popover keeps unsaved state consistent
      await wrapper.get('.collection-bookmark').trigger('pointerenter');
      vi.advanceTimersByTime(1_000);
      await flushPromises();
      expect(collectionsStore.isSaved(77)).toBe(false);

      // First quick-click saves locally into localStorage
      await wrapper.get('.collection-bookmark__button').trigger('click');
      await flushPromises();
      expect(collectionsStore.isSaved(77)).toBe(true);
      expect(wrapper.get('.collection-bookmark__button').classes()).toContain('collection-bookmark__button--saved');
      expect(window.localStorage.getItem('foldergram-local-collections-v1')).toContain('"id":77');
    } finally {
      wrapper.unmount();
    }
  });

  it('Post-PR71 P2-6: guards handleBookmarkClick, submitCreate, and toggleCollection against cross-mode (shared -> local) late responses', async () => {
    const item = createFeedItem(501);
    const collectionsStore = useCollectionsStore();
    const savedCollection = createCollection('saved', 'Saved', true);
    const travelCollection = createCollection('travel', 'Travel');
    const membershipPayload = {
      imageId: item.id,
      isSaved: false,
      items: [createMembership(savedCollection, false), createMembership(travelCollection, false)]
    };

    collectionsStore.$patch({
      mode: 'shared',
      items: [savedCollection, travelCollection],
      membershipByImageId: { [item.id]: membershipPayload }
    });
    vi.spyOn(collectionsStore, 'fetchMembership').mockResolvedValue(membershipPayload);

    let finishQuickSave!: (err?: string) => void;
    vi.spyOn(collectionsStore, 'toggleDefaultSave').mockImplementationOnce(
      () => new Promise((resolve) => { finishQuickSave = resolve; })
    );

    const wrapper = mount(CollectionBookmark, {
      attachTo: document.body,
      props: { item, placement: 'feed' },
      global: { stubs: { ResilientImage: { template: '<img data-test="cover" />' } } }
    });

    try {
      // 1. handleBookmarkClick: switch mode shared -> local before toggleDefaultSave settles -> no stale quickError in local mode
      await wrapper.get('.collection-bookmark__button').trigger('click');
      await flushPromises();
      collectionsStore.$patch({ mode: 'local' });
      await flushPromises();
      finishQuickSave('Stale shared quick-save error');
      await flushPromises();
      expect(wrapper.find('[data-test=bookmark-action-error]').exists()).toBe(false);

      // 2. submitCreate: switch mode local -> shared while createAndAdd is in flight ->
      //    creatingCollection resets, new popover opened in shared mode stays open, stale local rejection/resolution does NOT leak!
      let rejectStaleCreate!: (error: Error) => void;
      vi.spyOn(collectionsStore, 'createAndAdd').mockImplementationOnce(
        () => new Promise((_resolve, reject) => { rejectStaleCreate = reject; })
      );
      await wrapper.get('.collection-bookmark').trigger('focusin');
      vi.advanceTimersByTime(1_000);
      await flushPromises();
      document.body.querySelector<HTMLButtonElement>('.collection-bookmark__create-button')!.click();
      await flushPromises();
      const input = document.body.querySelector<HTMLInputElement>('.collection-bookmark__input')!;
      input.value = 'OldLocal';
      input.dispatchEvent(new Event('input'));
      await flushPromises();
      document.body.querySelector<HTMLFormElement>('.collection-bookmark__create')!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true })
      );
      await flushPromises();

      // Switch to shared mode and open a fresh popover in shared mode
      collectionsStore.$patch({ mode: 'shared' });
      await flushPromises();
      expect(document.querySelector('.collection-bookmark__popover')).toBeNull();
      await wrapper.get('.collection-bookmark').trigger('focusin');
      vi.advanceTimersByTime(1_000);
      await flushPromises();
      expect(document.querySelector('.collection-bookmark__popover')).not.toBeNull();

      // Stale local createAndAdd rejects now -> MUST NOT leak error into shared popover!
      rejectStaleCreate(new Error('Stale local create error'));
      await flushPromises();
      expect(document.querySelector('.collection-bookmark__error')).toBeNull();
      expect(document.querySelector('.collection-bookmark__popover')).not.toBeNull();

      // 3. toggleCollection: switch mode shared -> local while toggleCollectionMembership is in flight ->
      //    late shared completion MUST NOT close a newly opened local popover!
      let resolveStaleToggle!: () => void;
      vi.spyOn(collectionsStore, 'toggleCollectionMembership').mockImplementationOnce(
        () => new Promise<void>((resolve) => { resolveStaleToggle = resolve; })
      );
      document.body.querySelector<HTMLButtonElement>('.collection-bookmark__row')!.click();
      await flushPromises();

      collectionsStore.$patch({ mode: 'local' });
      await flushPromises();
      await wrapper.get('.collection-bookmark').trigger('focusin');
      vi.advanceTimersByTime(1_000);
      await flushPromises();
      expect(document.querySelector('.collection-bookmark__popover')).not.toBeNull();

      resolveStaleToggle();
      await flushPromises();
      expect(document.querySelector('.collection-bookmark__popover')).not.toBeNull();
    } finally {
      wrapper.unmount();
    }
  });
});
