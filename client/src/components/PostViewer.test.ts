import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FeedItem, FolderSummary, ImageDetail } from '../types/api';
import { useAppStore } from '../stores/app';
import { useCreatorReadingStore } from '../stores/creator-reading';
import { useFoldersStore } from '../stores/folders';
import { useLikesStore } from '../stores/likes';
import PostViewer from './PostViewer.vue';

const mockRouterPush = vi.fn();
const mockRouterReplace = vi.fn().mockResolvedValue(undefined);
const mockRouterResolve = vi.fn();
const mockRoute: { query: Record<string, string> } = { query: {} };

vi.mock('vidstack/bundle', () => ({}));
vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');

  return {
    ...actual,
    useRoute: () => mockRoute,
    useRouter: () => ({
      push: mockRouterPush,
      replace: mockRouterReplace,
      resolve: mockRouterResolve
    })
  };
});

class FakeMediaPlayerElement extends HTMLElement {
  muted = true;
  paused = true;
  playCallCount = 0;
  pauseCallCount = 0;
  currentTime = 0;
  duration = 0;
  state = {
    source: { src: '' },
    canPlay: false
  };

  async play() {
    this.playCallCount += 1;
    this.paused = false;
    this.dispatchEvent(new Event('play'));
  }

  async pause() {
    this.pauseCallCount += 1;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }
}

class FakeMediaProviderElement extends HTMLElement {}
class FakeMediaPosterElement extends HTMLElement {}
class FakeMediaControlsElement extends HTMLElement {}
class FakeMediaControlsGroupElement extends HTMLElement {}
class FakeMediaPlayButtonElement extends HTMLElement {}
class FakeMediaMuteButtonElement extends HTMLElement {}
class FakeMediaFullscreenButtonElement extends HTMLElement {}
class FakeMediaTimeSliderElement extends HTMLElement {}

if (!customElements.get('media-player')) {
  customElements.define('media-player', FakeMediaPlayerElement);
}

if (!customElements.get('media-provider')) {
  customElements.define('media-provider', FakeMediaProviderElement);
}

if (!customElements.get('media-poster')) {
  customElements.define('media-poster', FakeMediaPosterElement);
}

if (!customElements.get('media-controls')) {
  customElements.define('media-controls', FakeMediaControlsElement);
}

if (!customElements.get('media-controls-group')) {
  customElements.define('media-controls-group', FakeMediaControlsGroupElement);
}

if (!customElements.get('media-play-button')) {
  customElements.define('media-play-button', FakeMediaPlayButtonElement);
}

if (!customElements.get('media-mute-button')) {
  customElements.define('media-mute-button', FakeMediaMuteButtonElement);
}

if (!customElements.get('media-fullscreen-button')) {
  customElements.define('media-fullscreen-button', FakeMediaFullscreenButtonElement);
}

if (!customElements.get('media-time-slider')) {
  customElements.define('media-time-slider', FakeMediaTimeSliderElement);
}

function createFeedItem(id: number): FeedItem {
  return {
    id,
    folderId: 7,
    folderSlug: 'animal-planet',
    folderName: 'AnimalPlanet',
    folderPath: 'animal-planet',
    folderBreadcrumb: null,
    filename: `post-${id}.jpg`,
    width: 1200,
    height: 1500,
    mediaType: 'image',
    durationMs: null,
    isAnimated: false,
    thumbnailUrl: `/thumbnails/${id}.webp`,
    previewUrl: `/previews/${id}.webp`,
    sortTimestamp: 1_777_000_000_000 + id,
    takenAt: 1_777_000_000_000 + id
  };
}

function createImageDetail(id: number, options: { previousImageId: number | null; nextImageId: number | null }): ImageDetail {
  const item = createFeedItem(id);

  return {
    ...item,
    folderAvatarImageId: null,
    relativePath: `${item.folderSlug}/${item.filename}`,
    mimeType: 'image/jpeg',
    fileSize: 123_456,
    exif: null,
    originalUrl: `/api/originals/${id}`,
    playbackStrategy: null,
    previousImageId: options.previousImageId,
    nextImageId: options.nextImageId
  };
}

function createVideoDetail(id: number): ImageDetail {
  return {
    id,
    folderId: 7,
    folderSlug: 'animal-planet',
    folderName: 'AnimalPlanet',
    folderPath: 'animal-planet',
    folderBreadcrumb: null,
    filename: `clip-${id}.mp4`,
    width: 1920,
    height: 1080,
    mediaType: 'video',
    durationMs: 9_000,
    isAnimated: false,
    thumbnailUrl: `/thumbnails/${id}.webp`,
    previewUrl: `/previews/${id}.mp4`,
    sortTimestamp: 1_777_000_000_000 + id,
    takenAt: 1_777_000_000_000 + id,
    folderAvatarImageId: null,
    relativePath: `animal-planet/clip-${id}.mp4`,
    mimeType: 'video/mp4',
    fileSize: 987_654,
    exif: null,
    originalUrl: `/api/originals/${id}`,
    playbackStrategy: 'preview',
    previousImageId: null,
    nextImageId: null
  };
}

function createHdVideoDetail(id: number): ImageDetail {
  return {
    ...createVideoDetail(id),
    playbackStrategy: 'original'
  };
}

const globalStubs = {
  Avatar: {
    template: '<div data-test="avatar" />'
  },
  ResilientImage: {
    template: '<img data-test="resilient-image" />'
  },
  RouterLink: {
    inheritAttrs: false,
    props: ['to'],
    template: '<a v-bind="$attrs" :data-to="JSON.stringify(to)"><slot /></a>'
  }
};

describe('PostViewer', () => {
  enableAutoUnmount(afterEach);

  beforeEach(() => {
    setActivePinia(createPinia());
    mockRouterPush.mockReset();
    mockRouterResolve.mockReset();
    mockRouterResolve.mockImplementation((path: string) => ({
      name: path === '/likes/posts' ? 'likes' : 'folder'
    }));
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('uses the normal media shell for wide carousel photos without resizing when slides change', async () => {
    const image = {
      ...createImageDetail(12, { previousImageId: null, nextImageId: null }),
      width: 2880,
      height: 1800
    };
    const wrapper = mount(PostViewer, {
      props: { image, isModal: true },
      global: { stubs: globalStubs }
    });
    const singleStyle = wrapper.attributes('style');
    await wrapper.setProps({
      image: {
        ...image,
        postType: 'carousel',
        mediaItems: [
          { ...image, imageId: 12, position: 1 },
          { ...image, imageId: 13, filename: 'portrait.jpg', width: 1200, height: 1800, position: 2 },
          { ...createVideoDetail(14), imageId: 14, position: 3 }
        ]
      }
    });
    expect(wrapper.attributes('style')).toBe(singleStyle);
    expect((wrapper.element as HTMLElement).style.getPropertyValue('--viewer-media-aspect-ratio')).toBe('2880 / 1800');
    expect((wrapper.element as HTMLElement).style.getPropertyValue('--viewer-media-ratio')).toBe('1.6');
    const stage = wrapper.getComponent({ name: 'CarouselMediaStage' });
    expect(stage.props('fitContainer')).toBe(true);
    expect((stage.element as HTMLElement).style.aspectRatio).toBe('auto');
    await stage.get('button[aria-label="Next carousel item"]').trigger('click');
    expect(wrapper.text()).toContain('1200 × 1800');
    expect(wrapper.attributes('style')).toBe(singleStyle);
    await stage.get('button[aria-label="Next carousel item"]').trigger('click');
    expect(stage.findComponent({ name: 'VideoMediaPlayer' }).exists()).toBe(true);
    expect(wrapper.get('.viewer__card-wrapper').classes()).toContain('viewer__card-wrapper--carousel');
    expect(wrapper.get('.viewer__media').classes()).toContain('viewer__media--carousel');
    expect(wrapper.attributes('style')).toBe(singleStyle);
  });

  it('shows a favorite failure for the current media and clears it when moving to another item', async () => {
    const store = useLikesStore();
    store.actionErrors[501] = 'Save failed';
    const wrapper = mount(PostViewer, { props: { image: createImageDetail(501, { previousImageId: null, nextImageId: 502 }), isModal: true }, global: { stubs: globalStubs } });
    expect(wrapper.get('[data-test=like-action-error][role=alert]').text()).toBe('Save failed');
    await wrapper.setProps({ image: createImageDetail(502, { previousImageId: 501, nextImageId: null }) });
    expect(wrapper.find('[data-test=like-action-error]').exists()).toBe(false);
  });

  it('uses likes-page neighbors instead of folder neighbors when opened from likes', () => {
    const appStore = useAppStore();
    const likesStore = useLikesStore();

    appStore.setImageModalBackground('/likes/posts');
    likesStore.syncFromItems([createFeedItem(11), createFeedItem(12), createFeedItem(13)], 'shared');

    const wrapper = mount(PostViewer, {
      props: {
        image: createImageDetail(12, {
          previousImageId: null,
          nextImageId: 99
        }),
        isModal: true
      },
      global: {
        stubs: globalStubs
      }
    });

    expect(wrapper.get('a[aria-label="Previous item"]').attributes('data-to')).toContain('"id":"11"');
    expect(wrapper.get('a[aria-label="Next item"]').attributes('data-to')).toContain('"id":"13"');
    expect(wrapper.text()).toContain('Folder Path');
    expect(wrapper.text()).toContain('animal-planet/post-12.jpg');
  });

  it('keeps folder Likes navigation scoped to that folder and stops when unliked', async () => {
    useAppStore().setImageModalBackground('/f/animal-planet?tab=likes');
    mockRouterResolve.mockReturnValue({
      name: 'folder',
      params: { slug: 'animal-planet' },
      query: { tab: 'likes' }
    });
    const likesStore = useLikesStore();
    likesStore.syncFromItems([
      createFeedItem(11),
      { ...createFeedItem(99), folderId: 8, folderSlug: 'other-folder' },
      createFeedItem(12),
      createFeedItem(13)
    ], 'shared');

    const wrapper = mount(PostViewer, {
      props: {
        image: createImageDetail(12, { previousImageId: 98, nextImageId: 100 }),
        isModal: true
      },
      global: { stubs: globalStubs }
    });

    expect(wrapper.get('a[aria-label="Previous item"]').attributes('data-to')).toContain('"id":"11"');
    expect(wrapper.get('a[aria-label="Next item"]').attributes('data-to')).toContain('"id":"13"');

    likesStore.removeImage(12);
    await flushPromises();

    expect(wrapper.find('a[aria-label="Previous item"]').exists()).toBe(false);
    expect(wrapper.find('a[aria-label="Next item"]').exists()).toBe(false);
  });

  it('scopes canonical creator Likes navigation across linked folders with foldersStore fallback', async () => {
    useAppStore().setImageModalBackground('/library/166?tab=likes');
    mockRouterResolve.mockReturnValue({
      name: 'canonical-creator',
      params: { creatorId: '166' },
      query: { tab: 'likes' }
    });
    useFoldersStore().items = [
      { id: 7, canonicalCreatorId: 166, slug: 'animal-planet', name: 'AnimalPlanet' } as FolderSummary,
      { id: 18, canonicalCreatorId: 166, slug: 'animal-alt', name: 'AnimalAlt' } as FolderSummary
    ];
    const likesStore = useLikesStore();
    likesStore.syncFromItems([
      createFeedItem(11),
      { ...createFeedItem(99), folderId: 99, folderSlug: 'unrelated' },
      { ...createFeedItem(12), folderId: 18, folderSlug: 'animal-alt' },
      createFeedItem(13)
    ], 'shared');

    const wrapper = mount(PostViewer, {
      props: {
        image: createImageDetail(12, { previousImageId: 900, nextImageId: 901 }),
        isModal: true
      },
      global: { stubs: globalStubs }
    });

    expect(wrapper.get('a[aria-label="Previous item"]').attributes('data-to')).toContain('"id":"11"');
    expect(wrapper.get('a[aria-label="Next item"]').attributes('data-to')).toContain('"id":"13"');

    useCreatorReadingStore().save('166', {
      creator: { id: 166, folderIds: [18] } as never,
      items: [],
      total: 0,
      nextPage: 2,
      hasMore: false,
      scrollY: 0
    });
    await flushPromises();

    expect(wrapper.find('a[aria-label="Previous item"]').exists()).toBe(false);
    expect(wrapper.find('a[aria-label="Next item"]').exists()).toBe(false);
  });

  it('toggles docked modal details on desktop landscape and collapses into a drawer on portrait desktop', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 });

    const wrapper = mount(PostViewer, {
      props: {
        image: createImageDetail(12, { previousImageId: null, nextImageId: null }),
        isModal: true
      },
      global: { stubs: globalStubs }
    });
    await flushPromises();

    expect(wrapper.classes()).toContain('viewer--details-docked');
    expect(wrapper.get('aside.viewer__sidebar').classes()).not.toContain('viewer__sidebar--hidden');

    await wrapper.get('button.viewer__sidebar-toggle').trigger('click');
    await flushPromises();

    expect(wrapper.classes()).not.toContain('viewer--details-docked');
    expect(wrapper.get('aside.viewer__sidebar').classes()).toContain('viewer__sidebar--hidden');

    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1080 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 1920 });
    window.dispatchEvent(new Event('resize'));
    await flushPromises();

    expect(wrapper.get('aside.viewer__sidebar').classes()).toContain('viewer__sidebar--drawer');
    expect(wrapper.get('aside.viewer__sidebar').classes()).not.toContain('viewer__sidebar--drawer-open');
  });

  it('shows the cover action for videos and uses the current item id when setting cover', async () => {
    const foldersStore = useFoldersStore();
    const setFolderCoverSpy = vi.spyOn(foldersStore, 'setFolderCover').mockResolvedValue();

    const wrapper = mount(PostViewer, {
      props: {
        image: createVideoDetail(21),
        isModal: true
      },
      global: {
        stubs: globalStubs
      }
    });

    const coverButton = wrapper.get('button[aria-label="Set as folder cover"]');
    expect(coverButton.attributes('title')).toBe('Set as folder cover');

    await coverButton.trigger('click');

    expect(setFolderCoverSpy).toHaveBeenCalledWith('animal-planet', 21);
  });

  it('renders a download-original control beside the open-original action', () => {
    const wrapper = mount(PostViewer, {
      props: {
        image: createImageDetail(18, {
          previousImageId: null,
          nextImageId: null
        }),
        isModal: true
      },
      global: {
        stubs: globalStubs
      }
    });

    const downloadLink = wrapper.get('a[aria-label="Download original file"]');
    const originalLink = wrapper.get('a[aria-label="Open original file"]');

    expect(downloadLink.attributes('href')).toBe('/api/originals/18?download=1');
    expect(downloadLink.attributes('title')).toBe('Download original file');
    expect(originalLink.attributes('href')).toBe('/api/originals/18');
    expect(originalLink.attributes('title')).toBe('Open original file');
  });

  it('toggles video playback from stage clicks and shows the paused indicator', async () => {
    const wrapper = mount(PostViewer, {
      props: {
        image: createVideoDetail(22),
        isModal: true
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    const player = wrapper.get('media-player').element as unknown as FakeMediaPlayerElement;
    expect(player.playCallCount).toBeGreaterThanOrEqual(1);
    expect(player.paused).toBe(false);
    expect(wrapper.find('.viewer__pause-indicator').exists()).toBe(false);

    await wrapper.get('.viewer__media-shell--video').trigger('click');
    await flushPromises();

    expect(player.pauseCallCount).toBe(1);
    expect(player.paused).toBe(true);
    expect(wrapper.find('.viewer__pause-indicator').exists()).toBe(true);

    await wrapper.get('.viewer__media-shell--video').trigger('click');
    await flushPromises();

    expect(player.playCallCount).toBeGreaterThanOrEqual(2);
    expect(player.paused).toBe(false);
    expect(wrapper.find('.viewer__pause-indicator').exists()).toBe(false);
  });

  it('renders the bottom progress UI and keeps slider clicks from toggling viewer playback', async () => {
    const wrapper = mount(PostViewer, {
      props: {
        image: createVideoDetail(24),
        isModal: true
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    const player = wrapper.get('media-player').element as unknown as FakeMediaPlayerElement;
    expect(wrapper.find('media-time-slider').exists()).toBe(true);
    expect(wrapper.get('.video-progress-footer__time').text()).toBe('0:00 / 0:09');

    await wrapper.get('media-time-slider').trigger('click');
    await flushPromises();

    expect(player.pauseCallCount).toBe(0);

    player.dispatchEvent(new CustomEvent('time-update', {
      detail: {
        currentTime: 8,
        played: { length: 0, start: () => 0, end: () => 0 }
      }
    }));
    await flushPromises();

    expect(wrapper.get('.video-progress-footer__time').text()).toBe('0:08 / 0:09');

    player.dispatchEvent(new Event('ended'));
    await flushPromises();

    expect(wrapper.get('.video-progress-footer__time').text()).toBe('0:09 / 0:09');
  });

  it('preserves the playback position when switching between preview and HD sources', async () => {
    const wrapper = mount(PostViewer, {
      props: {
        image: createHdVideoDetail(25),
        isModal: true
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    const player = wrapper.get('media-player').element as unknown as FakeMediaPlayerElement;
    player.currentTime = 4.25;
    player.paused = false;

    await wrapper.get('button[aria-label="Switch to HD original"]').trigger('click');
    await flushPromises();

    player.dispatchEvent(new Event('loaded-metadata'));
    await flushPromises();

    expect(player.currentTime).toBe(4.25);
    expect(player.playCallCount).toBeGreaterThanOrEqual(2);
  });

  it('shows the paused indicator when autoplay is blocked on load', async () => {
    const wrapper = mount(PostViewer, {
      props: {
        image: createVideoDetail(23),
        isModal: true
      },
      global: {
        stubs: globalStubs
      }
    });

    const player = wrapper.get('media-player').element as unknown as FakeMediaPlayerElement;
    player.play = vi.fn(async () => {
      player.playCallCount += 1;
      player.paused = true;
      throw new Error('Autoplay blocked');
    });

    await flushPromises();

    expect(player.playCallCount).toBeGreaterThanOrEqual(1);
    expect(player.paused).toBe(true);
    expect(wrapper.find('.viewer__pause-indicator').exists()).toBe(true);
  });

  it('preserves unmuted preference on blocked autoplay and syncs Vidstack mute requests', async () => {
    const appStore = useAppStore();
    appStore.setVideoMuted(false);

    const wrapper = mount(PostViewer, {
      props: {
        image: createVideoDetail(28),
        isModal: true
      },
      global: { stubs: globalStubs }
    });

    const player = wrapper.get('media-player').element as unknown as FakeMediaPlayerElement;
    player.play = vi.fn(async () => {
      player.playCallCount += 1;
      player.paused = true;
      throw new DOMException('blocked', 'NotAllowedError');
    });

    player.dispatchEvent(new Event('can-play'));
    await flushPromises();

    expect(appStore.videoMuted).toBe(false);
    expect(wrapper.find('.viewer__pause-indicator').exists()).toBe(true);

    player.dispatchEvent(new Event('media-mute-request'));
    expect(appStore.videoMuted).toBe(true);
    player.dispatchEvent(new Event('media-unmute-request'));
    expect(appStore.videoMuted).toBe(false);
    wrapper.unmount();
  });

  it('shows an inline caption edit button in the summary instead of the footer actions', () => {
    const wrapper = mount(PostViewer, {
      props: {
        image: {
          ...createImageDetail(26, {
            previousImageId: null,
            nextImageId: null
          }),
          caption: 'Custom field note'
        },
        isModal: true
      },
      global: {
        stubs: globalStubs
      }
    });

    expect(wrapper.get('.viewer__sidebar-summary button[aria-label="Edit caption"]').exists()).toBe(true);
    expect(wrapper.find('.viewer__sidebar-actions button[aria-label="Edit caption"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Custom field note');
  });

  it('does not navigate to another image when arrow keys are pressed inside the caption editor', async () => {
    const wrapper = mount(PostViewer, {
      props: {
        image: {
          ...createImageDetail(27, {
            previousImageId: 26,
            nextImageId: 28
          }),
          caption: 'Night market notes'
        },
        isModal: true
      },
      attachTo: document.body,
      global: {
        stubs: globalStubs
      }
    });

    await wrapper.get('.viewer__sidebar-summary button[aria-label="Edit caption"]').trigger('click');
    await flushPromises();

    const textarea = document.getElementById('post-caption');
    expect(textarea).not.toBeNull();

    textarea!.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true
    }));
    await flushPromises();

    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it('shows inline cover-action-error instead of calling window.alert when setFolderCover fails', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const foldersStore = useFoldersStore();
    vi.spyOn(foldersStore, 'setFolderCover').mockRejectedValueOnce(new Error('Volume offline'));

    const wrapper = mount(PostViewer, {
      props: {
        image: createImageDetail(31, { previousImageId: null, nextImageId: null }),
        isModal: true
      },
      global: { stubs: globalStubs }
    });

    await wrapper.get('button[aria-label="Set as folder cover"]').trigger('click');
    await flushPromises();

    expect(alertSpy).not.toHaveBeenCalled();
    expect(wrapper.get('[data-test="cover-action-error"][role="alert"]').text()).toBe('Volume offline');
    alertSpy.mockRestore();
  });

  it('navigates inside carousel slides on ArrowRight for ?media= deep links and strips media on cross-post navigation', async () => {
    mockRoute.query = { q: 'spotlight', media: '702' };
    try {
      const carouselDetail = {
        ...createImageDetail(40, { previousImageId: 39, nextImageId: 41 }),
        postType: 'carousel' as const,
        itemCount: 3,
        mediaItems: [
          { imageId: 701, position: 1, filename: '01.jpg', mediaType: 'image' as const, width: 1000, height: 1500, durationMs: null, isAnimated: false, thumbnailUrl: '/t/701.webp', previewUrl: '/p/701.webp' },
          { imageId: 702, position: 2, filename: '02.jpg', mediaType: 'image' as const, width: 1000, height: 1500, durationMs: null, isAnimated: false, thumbnailUrl: '/t/702.webp', previewUrl: '/p/702.webp' },
          { imageId: 703, position: 3, filename: '03.jpg', mediaType: 'image' as const, width: 1000, height: 1500, durationMs: null, isAnimated: false, thumbnailUrl: '/t/703.webp', previewUrl: '/p/703.webp' }
        ]
      };

      const wrapper = mount(PostViewer, {
        props: { image: carouselDetail, isModal: true },
        attachTo: document.body,
        global: { stubs: globalStubs }
      });
      await flushPromises();

      // Outer Next link strips ?media= so cross-post nav never leaks slide ID 702 to Post 41
      const nextLink = wrapper.findAll('a[data-to]').find((node) => node.attributes('data-to')?.includes('"id":"41"'));
      expect(nextLink?.attributes('data-to')).toContain('"q":"spotlight"');
      expect(nextLink?.attributes('data-to')).not.toContain('"media"');

      // First ArrowRight steps from slide 2 -> slide 3 inside the carousel instead of jumping to Post 41
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await flushPromises();
      expect(mockRouterPush).not.toHaveBeenCalled();

      // Advance past cooldown; next ArrowRight at final slide jumps to Post 41 with media stripped
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await flushPromises();
      expect(mockRouterPush).toHaveBeenCalledWith({
        name: 'image',
        params: { id: '41' },
        query: { q: 'spotlight' }
      });
      wrapper.unmount();
    } finally {
      mockRoute.query = {};
    }
  });
});
