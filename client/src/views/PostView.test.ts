import { reactive } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as galleryApi from '../api/gallery';
import type { ImageDetail } from '../types/api';
import { useAuthStore } from '../stores/auth';
import { useViewerStore } from '../stores/viewer';
import PostView from './PostView.vue';

const postRouteMocks = vi.hoisted(() => ({
  route: {
    name: 'image' as string | undefined,
    params: {} as Record<string, string>,
    query: {} as Record<string, string>,
    fullPath: '/image/2'
  },
  replace: vi.fn()
}));

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');

  return {
    ...actual,
    useRoute: () => postRouteMocks.route,
    useRouter: () => ({
      replace: postRouteMocks.replace
    })
  };
});

vi.mock('../components/PostViewer.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'PostViewer',
      props: {
        image: {
          type: Object,
          required: true
        }
      },
      template: '<div data-test="post-viewer">{{ image.id }}</div>'
    })
  };
});

vi.mock('../components/ErrorState.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'ErrorState',
      props: {
        title: String,
        message: String
      },
      template: '<div data-test="error-state">{{ title }} {{ message }}</div>'
    })
  };
});

vi.mock('../components/ConfirmDialog.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'ConfirmDialog',
      template: '<div data-test="confirm-dialog"><slot /><slot name="details" /></div>'
    })
  };
});

function createImageDetail(id: number): ImageDetail {
  return {
    id,
    folderId: 7,
    folderSlug: 'peopleplanet',
    folderName: 'PeoplePlanet',
    folderPath: 'PeoplePlanet',
    folderBreadcrumb: null,
    filename: `image-${id}.jpg`,
    width: 1200,
    height: 1500,
    mediaType: 'image',
    durationMs: null,
    isAnimated: false,
    thumbnailUrl: `/thumbnails/${id}.webp`,
    previewUrl: `/previews/${id}.webp`,
    sortTimestamp: 1_777_000_000_000 + id,
    takenAt: 1_777_000_000_000 + id,
    folderAvatarImageId: null,
    relativePath: `PeoplePlanet/image-${id}.jpg`,
    mimeType: 'image/jpeg',
    fileSize: 123_456,
    exif: null,
    originalUrl: `/api/originals/${id}`,
    playbackStrategy: null,
    previousImageId: null,
    nextImageId: null
  };
}

describe('PostView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    postRouteMocks.route = reactive({
      name: 'image',
      params: {},
      query: {},
      fullPath: '/image/2'
    });
    postRouteMocks.replace.mockReset();
  });

  it('does not render the previously loaded post while a new modal image is loading', async () => {
    const viewerStore = useViewerStore();
    viewerStore.$patch({
      image: createImageDetail(1),
      loading: false,
      deleting: false,
      error: null
    });

    let resolveLoad: (() => void) | null = null;
    vi.spyOn(viewerStore, 'loadImage').mockImplementation(async (id: number) => {
      viewerStore.loading = true;
      viewerStore.error = null;

      await new Promise<void>((resolve) => {
        resolveLoad = resolve;
      });

      viewerStore.image = createImageDetail(id);
      viewerStore.loading = false;
    });

    const wrapper = mount(PostView, {
      props: {
        id: '2',
        modal: true
      },
      global: {
        stubs: {
          Transition: false
        }
      }
    });

    expect(wrapper.find('[data-test="post-viewer"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Loading media...');

    resolveLoad?.();
    await flushPromises();

    expect(wrapper.get('[data-test="post-viewer"]').text()).toBe('2');
    wrapper.unmount();
  });

  it('resets, closes pending delete dialog, and reloads PostView in place on same-route auth identity switches (§8.2)', async () => {
    const authStore = useAuthStore();
    authStore.$patch({
      enabled: true,
      accessMode: 'public',
      authenticated: true,
      role: 'admin',
      capabilities: {
        canManageLibrary: true,
        canDeleteMedia: true,
        canAccessSettings: true,
        canUseSharedLikes: true,
        canUseLocalFavorites: false,
        canUseSharedCollections: true,
        canUseLocalCollections: false
      }
    });

    const detailWithMedia: ImageDetail = {
      ...createImageDetail(42),
      mediaItems: [
        {
          imageId: 420,
          position: 1,
          filename: 'image-42.jpg',
          mediaType: 'image',
          width: 1200,
          height: 1500,
          durationMs: null,
          isAnimated: false,
          thumbnailUrl: '/thumbnails/42.webp',
          previewUrl: '/previews/42.webp',
          originalUrl: '/api/originals/420'
        }
      ]
    };
    const viewerStore = useViewerStore();
    const loadSpy = vi.spyOn(viewerStore, 'loadImage').mockImplementation(async () => {
      viewerStore.image = detailWithMedia;
      viewerStore.loading = false;
      viewerStore.error = null;
    });
    const resetSpy = vi.spyOn(viewerStore, 'reset');

    const wrapper = mount(PostView, { props: { id: '42' } });
    await flushPromises();
    expect(loadSpy).toHaveBeenCalledTimes(1);

    // Open delete confirmation dialog while admin
    wrapper.getComponent({ name: 'PostViewer' }).vm.$emit('delete', 420);
    await flushPromises();
    expect(wrapper.find('[data-test="confirm-dialog"]').exists()).toBe(true);

    // Admin logs out to public guest -> dialog closes, viewerStore resets, reloads under guest identity
    loadSpy.mockClear();
    resetSpy.mockClear();
    authStore.$patch({
      authenticated: false,
      role: 'anonymous',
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
    await flushPromises();
    expect(wrapper.find('[data-test="confirm-dialog"]').exists()).toBe(false);
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).toHaveBeenCalledWith(42, undefined, undefined);

    // Private unauthenticated mode (accessGranted=false) clears viewer without refetching
    loadSpy.mockClear();
    resetSpy.mockClear();
    authStore.$patch({
      accessMode: 'off',
      authenticated: false,
      role: 'anonymous'
    });
    await flushPromises();
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(viewerStore.image).toBeNull();
    wrapper.unmount();
  });

  it('does not duplicate loadImage when canonical WorkGalleryView owns authorizedWork, and viewerStore drops late cross-identity responses (§8.2)', async () => {
    const authStore = useAuthStore();
    authStore.$patch({
      enabled: true,
      accessMode: 'public',
      authenticated: false,
      role: 'anonymous'
    });
    postRouteMocks.route = reactive({
      name: 'canonical-work-gallery',
      params: { creatorId: '9' },
      query: {},
      fullPath: '/creators/9/works/42'
    });

    const viewerStore = useViewerStore();
    const loadSpy = vi.spyOn(viewerStore, 'loadImage');
    const wrapper = mount(PostView, {
      props: { id: '42', modal: true, authorizedWork: createImageDetail(42) }
    });
    await flushPromises();
    expect(loadSpy).not.toHaveBeenCalled();

    authStore.$patch({ authenticated: true, role: 'admin' });
    await flushPromises();
    expect(loadSpy).not.toHaveBeenCalled();
    wrapper.unmount();
    loadSpy.mockRestore();

    // Direct viewerStore guard: late fetchImage response after identity switch is discarded
    let resolveLate!: (value: ImageDetail) => void;
    const fetchImageSpy = vi.spyOn(galleryApi, 'fetchImage').mockImplementationOnce(
      () => new Promise((resolve) => { resolveLate = resolve; })
    );
    const pending = viewerStore.loadImage(77);
    authStore.$patch({ authenticated: false, role: 'anonymous' });
    resolveLate(createImageDetail(77));
    await pending;
    expect(viewerStore.image).toBeNull();
    expect(viewerStore.loading).toBe(false);
    fetchImageSpy.mockRestore();
  });
});
