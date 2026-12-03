import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { runtimeMock, loaderClassMock } = vi.hoisted(() => ({
  runtimeMock: vi.fn(),
  loaderClassMock: vi.fn()
}));

vi.mock('./vidstack-runtime', () => {
  runtimeMock();
  return {};
});

vi.mock('./reel-original-loader', () => ({
  ReelOriginalLoader: class FakeReelOriginalLoader {
    constructor() {
      loaderClassMock();
    }
  }
}));

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return {
    ...actual,
    useRoute: () => ({ fullPath: '/', query: {} })
  };
});

import type { FeedItem } from '../types/api';
import FeedCard from '../components/FeedCard.vue';
import VideoMediaPlayer from '../components/VideoMediaPlayer.vue';
import {
  ensureVidstackLoaded,
  getLoadedReelOriginalLoader,
  isVidstackRegistered,
  loadReelOriginalLoader,
  resetVidstackLoaderForTests
} from './vidstack-loader';

describe('vidstack dynamic loader', () => {
  enableAutoUnmount(afterEach);

  beforeEach(() => {
    setActivePinia(createPinia());
    resetVidstackLoaderForTests();
    runtimeMock.mockReset();
    loaderClassMock.mockReset();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      }
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('starts unregistered in a fresh browser, memoizes ensureVidstackLoaded, and dynamically loads ReelOriginalLoader', async () => {
    expect(isVidstackRegistered()).toBe(false);
    expect(getLoadedReelOriginalLoader()).toBeNull();

    const first = ensureVidstackLoaded();
    const second = ensureVidstackLoaded();
    expect(first).toBe(second);
    await Promise.all([first, second]);

    expect(isVidstackRegistered()).toBe(true);

    const LoaderA = await loadReelOriginalLoader();
    const LoaderB = await loadReelOriginalLoader();
    expect(LoaderA).toBe(LoaderB);
    expect(getLoadedReelOriginalLoader()).toBe(LoaderA);
    new LoaderA();
    expect(loaderClassMock).toHaveBeenCalledTimes(1);
  });

  it('does not load vidstack for image-only FeedCards and renders poster fallback before mounting media-player for video cards', async () => {
    const imageItem: FeedItem = {
      id: 101,
      folderId: 1,
      folderSlug: 'album-a',
      folderName: 'Album A',
      folderPath: 'album-a',
      folderBreadcrumb: null,
      filename: 'still.jpg',
      width: 1200,
      height: 1500,
      mediaType: 'image',
      durationMs: null,
      thumbnailUrl: '/thumbs/101.webp',
      previewUrl: '/previews/101.webp',
      sortTimestamp: 1_700_000_000_000,
      takenAt: 1_700_000_000_000
    };

    const stubs = {
      Avatar: { template: '<div />' },
      CollectionBookmark: { template: '<div />' },
      ConfirmDialog: { template: '<div />' },
      ResilientImage: { props: ['src'], template: '<img data-test="poster-fallback" :src="src" />' },
      RouterLink: {
        props: ['custom', 'to'],
        template: '<template v-if="custom"><slot href="#" :navigate="() => {}" /></template><a v-else><slot /></a>'
      }
    };

    // Image-only Home FeedCard NEVER loads vidstack
    const imageCard = mount(FeedCard, {
      props: { item: imageItem, avatarUrl: null, context: 'home' },
      global: { stubs }
    });
    await flushPromises();
    expect(isVidstackRegistered()).toBe(false);
    expect(imageCard.find('media-player').exists()).toBe(false);
    imageCard.unmount();

    // VideoMediaPlayer initially renders poster fallback before async runtime resolves, then upgrades cleanly
    const videoPlayer = mount(VideoMediaPlayer, {
      props: {
        src: '/previews/clip.mp4',
        poster: '/thumbs/clip.webp',
        alt: 'Synthetic clip'
      }
    });
    expect(videoPlayer.find('media-player').exists()).toBe(false);
    expect(videoPlayer.get('img').attributes('src')).toBe('/thumbs/clip.webp');

    await flushPromises();
    expect(isVidstackRegistered()).toBe(true);
    expect(videoPlayer.find('media-player').exists()).toBe(true);
  });
});
