import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { useFeedStore } from '../stores/feed';
import { useLikesStore } from '../stores/likes';
import * as galleryApi from '../api/gallery';
import type { FeedItem, PostMediaItem } from '../types/api';
import FeedCard from './FeedCard.vue';
import FeedList from './FeedList.vue';

vi.mock('vidstack/bundle', () => ({}));
vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');

  return {
    ...actual,
    useRoute: () => ({
      fullPath: '/',
      query: {}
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

  async play() {
    this.playCallCount += 1;
    this.paused = false;
  }

  async pause() {
    this.pauseCallCount += 1;
    this.paused = true;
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

function createVideoItem(id: number): FeedItem {
  return {
    id,
    folderId: 15,
    folderSlug: 'phone-clips',
    folderName: 'Phone Clips',
    folderPath: 'phone-clips',
    folderBreadcrumb: null,
    filename: `clip-${id}.mp4`,
    width: 1920,
    height: 1080,
    mediaType: 'video',
    durationMs: 31_000,
    thumbnailUrl: `/thumbs/${id}.webp`,
    previewUrl: `/previews/${id}.mp4`,
    sortTimestamp: 1_777_000_000_000 + id,
    takenAt: 1_777_000_000_000 + id
  };
}

function createImageItem(id: number): FeedItem {
  return {
    id,
    folderId: 15,
    folderSlug: 'phone-clips',
    folderName: 'Phone Clips',
    folderPath: 'phone-clips',
    folderBreadcrumb: null,
    filename: `photo-${id}.jpg`,
    width: 1200,
    height: 1500,
    mediaType: 'image',
    durationMs: null,
    thumbnailUrl: `/thumbs/${id}.webp`,
    previewUrl: `/previews/${id}.webp`,
    sortTimestamp: 1_777_000_000_000 + id,
    takenAt: 1_777_000_000_000 + id
  };
}

const globalStubs = {
  Avatar: {
    template: '<div data-test="avatar" />'
  },
  ConfirmDialog: {
    template: '<div data-test="confirm-dialog" />'
  },
  ResilientImage: {
    template: '<img data-test="resilient-image" />'
  },
  RouterLink: {
    props: ['custom', 'to'],
    template: `
      <template v-if="custom">
        <span class="router-link-stub" :data-to="typeof to === 'string' ? to : JSON.stringify(to)">
          <slot href="#" :navigate="() => {}" />
        </span>
      </template>
      <a v-else v-bind="$attrs" :data-to="typeof to === 'string' ? to : JSON.stringify(to)"><slot /></a>
    `
  }
};

describe('FeedCard', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      }
    );
  });

  it('shows a failed favorite action next to its card without leaking another item error', async () => {
    const store = useLikesStore();
    const wrapper = mount(FeedCard, { props: { item: createImageItem(501), avatarUrl: null }, global: { stubs: globalStubs } });
    store.actionErrors[502] = 'Other item failed';
    await flushPromises();
    expect(wrapper.find('[data-test=like-action-error]').exists()).toBe(false);
    store.actionErrors[501] = 'Save failed';
    await flushPromises();
    expect(wrapper.get('[data-test=like-action-error][role=alert]').text()).toBe('Save failed');
    delete store.actionErrors[501];
    await flushPromises();
    expect(wrapper.find('[data-test=like-action-error]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('updates the home video aspect ratio from the loaded video element when metadata disagrees with indexed dimensions', async () => {
    const wrapper = mount(FeedCard, {
      props: {
        item: createVideoItem(804),
        avatarUrl: null,
        context: 'home',
        isActiveVideo: false
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    const player = wrapper.get('media-player').element as unknown as FakeMediaPlayerElement;
    const container = player.parentElement as HTMLElement;

    expect(container.style.aspectRatio).toBe('1920 / 1080');

    const video = document.createElement('video');
    Object.defineProperty(video, 'videoWidth', {
      configurable: true,
      value: 1080
    });
    Object.defineProperty(video, 'videoHeight', {
      configurable: true,
      value: 1920
    });
    player.appendChild(video);
    player.dispatchEvent(new Event('loaded-metadata'));

    await flushPromises();

    expect(container.style.aspectRatio).toBe('1080 / 1920');
  });

  it('toggles playback from home-feed video clicks and shows the paused indicator', async () => {
    const wrapper = mount(FeedCard, {
      props: {
        item: createVideoItem(805),
        avatarUrl: null,
        context: 'home',
        isActiveVideo: true
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    const player = wrapper.get('media-player').element as unknown as FakeMediaPlayerElement;
    expect(player.playCallCount).toBeGreaterThanOrEqual(1);
    expect(player.paused).toBe(false);
    expect(wrapper.find('.feed-card__pause-indicator').exists()).toBe(false);

    await wrapper.get('.feed-card__video-shell').trigger('click');
    await flushPromises();

    expect(player.pauseCallCount).toBe(1);
    expect(player.paused).toBe(true);
    expect(wrapper.find('.feed-card__pause-indicator').exists()).toBe(true);

    await wrapper.get('.feed-card__video-shell').trigger('click');
    await flushPromises();

    expect(player.playCallCount).toBeGreaterThanOrEqual(2);
    expect(player.paused).toBe(false);
    expect(wrapper.find('.feed-card__pause-indicator').exists()).toBe(false);
  });

  it('renders the bottom progress UI and keeps slider clicks from pausing the home video', async () => {
    const wrapper = mount(FeedCard, {
      props: {
        item: createVideoItem(8051),
        avatarUrl: null,
        context: 'home',
        isActiveVideo: true
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    const player = wrapper.get('media-player').element as unknown as FakeMediaPlayerElement;
    expect(wrapper.find('media-time-slider').exists()).toBe(true);
    expect(wrapper.get('.video-progress-footer__time').text()).toBe('0:00 / 0:31');

    await wrapper.get('media-time-slider').trigger('click');
    await flushPromises();

    expect(player.pauseCallCount).toBe(0);

    player.dispatchEvent(new CustomEvent('time-update', {
      detail: {
        currentTime: 30,
        played: { length: 0, start: () => 0, end: () => 0 }
      }
    }));
    await flushPromises();

    expect(wrapper.get('.video-progress-footer__time').text()).toBe('0:30 / 0:31');

    player.dispatchEvent(new Event('ended'));
    await flushPromises();

    expect(wrapper.get('.video-progress-footer__time').text()).toBe('0:31 / 0:31');
  });

  it('renders a story ring on the home avatar and emits an in-place story open event', async () => {
    const wrapper = mount(FeedCard, {
      props: {
        item: createVideoItem(806),
        avatarUrl: null,
        hasAvatarStory: true,
        context: 'home',
        isActiveVideo: false
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    const avatarButton = wrapper.get('button[aria-label="Open Phone Clips stories"]');
    expect(avatarButton.exists()).toBe(true);
    expect(avatarButton.attributes('title')).toBe('Open Phone Clips stories');

    await avatarButton.trigger('click');

    expect(wrapper.emitted('openFolderStory')).toEqual([['phone-clips']]);
  });

  it('exposes native tooltip titles on the feed card icon controls', async () => {
    const wrapper = mount(FeedCard, {
      props: {
        item: createImageItem(807),
        avatarUrl: null,
        context: 'home',
        isActiveVideo: false
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    expect(wrapper.get('button[aria-label="More options"]').attributes('title')).toBe('More options');
    expect(wrapper.get('button[aria-label="Like this content"]').attributes('title')).toBe('Like this content');
    expect(wrapper.get('a[aria-label="Open media"]').attributes('title')).toBe('Open media');
    const postRouteLink = wrapper
      .findAll('a[data-to]')
      .find((candidate) => candidate.attributes('data-to')?.includes('"name":"image"'));

    expect(postRouteLink?.attributes('data-to')).toContain('"name":"image"');
    expect(postRouteLink?.attributes('data-to')).toContain('"id":"807"');
    expect(wrapper.get('a[aria-label="Open folder"]').attributes('title')).toBe('Open folder');

    const downloadLink = wrapper.get('a[aria-label="Download original file"]');

    expect(downloadLink.attributes('href')).toBe('/api/originals/807?download=1');
    expect(downloadLink.attributes('title')).toBe('Download original file');

    const originalLink = wrapper.get('a[aria-label="Open original file"]');

    expect(originalLink.attributes('href')).toBe('/api/originals/807');
    expect(originalLink.attributes('title')).toBe('Open original file');
  });

  it('falls back to a readable filename when the caption is not customized', () => {
    const wrapper = mount(FeedCard, {
      props: {
        item: {
          ...createImageItem(808),
          filename: 'road_trip-shot.jpg',
          caption: null
        },
        avatarUrl: null
      },
      global: {
        stubs: globalStubs
      }
    });

    expect(wrapper.text()).toContain('road trip shot');
  });

  it('renders a custom caption when present', () => {
    const wrapper = mount(FeedCard, {
      props: {
        item: {
          ...createImageItem(809),
          caption: 'Sunrise over the bay'
        },
        avatarUrl: null
      },
      global: {
        stubs: globalStubs
      }
    });

    expect(wrapper.text()).toContain('Sunrise over the bay');
    expect(wrapper.text()).not.toContain('photo 809');
  });

  it('shows the edit-caption menu action only for library managers', async () => {
    const authStore = useAuthStore();
    const wrapper = mount(FeedCard, {
      props: {
        item: createImageItem(810),
        avatarUrl: null
      },
      global: {
        stubs: globalStubs
      }
    });

    await wrapper.get('button[aria-label="More options"]').trigger('click');
    expect(wrapper.text()).toContain('Edit caption');

    authStore.capabilities = {
      canManageLibrary: false,
      canDeleteMedia: false,
      canAccessSettings: false,
      canUseSharedLikes: true,
      canUseLocalFavorites: false,
      canUseSharedCollections: true,
      canUseLocalCollections: false
    };

    const restrictedWrapper = mount(FeedCard, {
      props: {
        item: createImageItem(811),
        avatarUrl: null
      },
      global: {
        stubs: globalStubs
      }
    });

    await restrictedWrapper.get('button[aria-label="More options"]').trigger('click');
    expect(restrictedWrapper.text()).not.toContain('Edit caption');
  });

  it('hydrates truncated carousel mediaItems on demand, deduplicates calls, advances past slide 3, and recovers on failure', async () => {
    const fullMediaItems: PostMediaItem[] = Array.from({ length: 10 }, (_, idx) => ({
      imageId: 2001 + idx,
      position: idx + 1,
      filename: `carousel-${idx + 1}.jpg`,
      mediaType: 'image',
      width: 1200,
      height: 1500,
      durationMs: null,
      isAnimated: false,
      thumbnailUrl: `/thumbs/${2001 + idx}.webp`,
      previewUrl: `/previews/${2001 + idx}.webp`,
      originalUrl: `/api/originals/${2001 + idx}`
    }));

    const truncatedPost: FeedItem = {
      ...createImageItem(910),
      postType: 'carousel',
      itemCount: 10,
      mediaItems: fullMediaItems.slice(0, 3)
    };

    const feedStore = useFeedStore();
    feedStore.items = [truncatedPost];

    let resolveMedia!: (payload: { id: number; itemCount: number; mediaItems: PostMediaItem[] }) => void;
    const fetchMediaSpy = vi
      .spyOn(galleryApi, 'fetchPostMedia')
      .mockRejectedValueOnce(new Error('temporary offline'))
      .mockImplementationOnce(() => new Promise(done => { resolveMedia = done; }));

    const wrapper = mount(FeedCard, {
      props: {
        item: feedStore.items[0]!,
        avatarUrl: null,
        context: 'home'
      },
      global: {
        stubs: globalStubs
      }
    });

    // Displays 1 / 10 immediately from itemCount
    expect(wrapper.get('[aria-live="polite"]').text()).toBe('1 / 10');

    // Clicking Next to slide 2 triggers first fetch (which fails) -> recovers cleanly
    await wrapper.get('button[aria-label="Next carousel item"]').trigger('click');
    await flushPromises();
    expect(fetchMediaSpy).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[aria-live="polite"]').text()).toBe('2 / 10');

    // Clicking Next to slide 3 triggers retry (now pending)
    await wrapper.get('button[aria-label="Next carousel item"]').trigger('click');
    expect(wrapper.get('[aria-live="polite"]').text()).toBe('3 / 10');
    expect(fetchMediaSpy).toHaveBeenCalledTimes(2);

    // Clicking Next past slide 3 while request is in flight deduplicates (still 2 calls) and shows loading indicator
    await wrapper.get('button[aria-label="Next carousel item"]').trigger('click');
    expect(fetchMediaSpy).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-test="carousel-loading-more"]').exists()).toBe(true);

    // Resolve full 10 items -> auto-advances to 4 / 10 and updates original link to slide 4's imageId
    resolveMedia({ id: 910, itemCount: 10, mediaItems: fullMediaItems });
    await flushPromises();

    expect(wrapper.get('[aria-live="polite"]').text()).toBe('4 / 10');
    expect(wrapper.find('[data-test="carousel-loading-more"]').exists()).toBe(false);
    expect(wrapper.get('a[aria-label="Open original file"]').attributes('href')).toBe('/api/originals/2004');
    expect(feedStore.items[0]?.mediaItems).toHaveLength(10);
    wrapper.unmount();
  });

  it.each([-1000, 1000])('pauses an audible video scrolled out of view at %ipx after leaving fullscreen', async (offscreenTop) => {
    const observers: FeedVideoObserver[] = [];
    class FeedVideoObserver {
      target: Element | null = null;
      constructor(private callback: IntersectionObserverCallback) {
        observers.push(this);
      }
      observe(target: Element) { this.target = target; }
      disconnect() { this.target = null; }
      unobserve() { this.target = null; }
      report(ratio: number, top = 0) {
        if (!this.target) throw new Error('Video visibility observer is disconnected');
        this.callback([{
          target: this.target,
          isIntersecting: ratio > 0,
          intersectionRatio: ratio,
          boundingClientRect: { top, height: 400 }
        } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
    }
    vi.stubGlobal('IntersectionObserver', FeedVideoObserver);
    const appStore = useAppStore();
    appStore.setVideoMuted(false);
    const wrapper = mount(FeedList, {
      props: { items: [createVideoItem(8052), createVideoItem(8053)], context: 'home' },
      global: { stubs: globalStubs }
    });
    await flushPromises();

    const [player, nextPlayer] = wrapper.findAll('media-player').map(node => node.element as unknown as FakeMediaPlayerElement);
    const nextObserver = observers.find(entry => entry.target === nextPlayer.parentElement)!;
    let observer = observers.find(entry => entry.target === player.parentElement)!;
    observer.report(0.9);
    await flushPromises();
    expect(player.paused).toBe(false);

    for (let cycle = 0; cycle < 2; cycle += 1) {
      const changeFullscreen = async (fullscreen: boolean) => {
        // Vidstack's DOMEvent extends Event, not CustomEvent, and its attribute can lag behind detail.
        const event = new Event('fullscreen-change');
        Object.defineProperty(event, 'detail', { value: fullscreen });
        player.dispatchEvent(event);
        player.toggleAttribute('data-fullscreen', fullscreen);
        await flushPromises();
      };
      await changeFullscreen(true);
      expect(observer.target).toBeNull();
      expect(player.paused).toBe(false);

      await changeFullscreen(false);
      observer = observers.at(-1)!;
      expect(observer.target).toBe(player.parentElement);
      observer.report(0.9);
      await flushPromises();

      observer.report(0, offscreenTop);
      nextObserver.report(0.9);
      await flushPromises();
      expect(player.paused).toBe(true);
      expect(nextPlayer.paused).toBe(false);
      expect(player.muted).toBe(false);
      expect(appStore.videoMuted).toBe(false);

      nextObserver.report(0, -offscreenTop);
      observer.report(0.9);
      await flushPromises();
      expect(player.paused).toBe(false);
      expect(nextPlayer.paused).toBe(true);
    }
    wrapper.unmount();
  });

  it('scales IntersectionObserver thresholds for tall vertical videos so they still autoplay in Home feed', async () => {
    const observers: Array<{
      thresholds: number[];
      callback: IntersectionObserverCallback;
      target: Element | null;
    }> = [];
    class TallVideoObserver {
      target: Element | null = null;
      thresholds: number[];
      constructor(public callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.thresholds = Array.isArray(options?.threshold) ? options.threshold : [options?.threshold ?? 0];
        observers.push(this);
      }
      observe(target: Element) { this.target = target; }
      disconnect() { this.target = null; }
      unobserve() { this.target = null; }
    }
    let resizeCallback: ResizeObserverCallback | null = null;
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) { resizeCallback = callback; }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('IntersectionObserver', TallVideoObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: 1280 });
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 720 });

    const tallItem = { ...createVideoItem(8090), width: 320, height: 1600 };
    const wrapper = mount(FeedList, {
      props: { items: [tallItem], context: 'home' },
      global: { stubs: globalStubs }
    });
    await flushPromises();

    const shell = wrapper.get('.feed-card__video-shell').element as HTMLElement;
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue({
      width: 500, height: 2500, top: 0, left: 0, right: 500, bottom: 2500, x: 0, y: 0, toJSON: () => ({})
    });
    resizeCallback?.([], {} as ResizeObserver);

    const activeObserver = observers.at(-1)!;
    // Maximum possible intersection ratio for a 2500px tall video in a 720px viewport is 720/2500 = 0.288
    expect(activeObserver.thresholds.at(-1)).toBeCloseTo(720 / 2500, 3);

    // Reporting raw ratio 0.25 (~87% of viewport-possible area) activates playback
    activeObserver.callback([{
      target: shell,
      isIntersecting: true,
      intersectionRatio: 0.25,
      boundingClientRect: { top: -800, height: 2500 }
    } as IntersectionObserverEntry], activeObserver as unknown as IntersectionObserver);
    await flushPromises();

    const player = wrapper.get('media-player').element as unknown as FakeMediaPlayerElement;
    expect(player.paused).toBe(false);
    wrapper.unmount();
  });

  it('preserves appStore.videoMuted when audible autoplay is blocked and syncs Vidstack mute requests', async () => {
    const appStore = useAppStore();
    appStore.setVideoMuted(false);

    const wrapper = mount(FeedCard, {
      props: {
        item: createVideoItem(8091),
        avatarUrl: null,
        context: 'home',
        isActiveVideo: false
      },
      global: { stubs: globalStubs }
    });
    await flushPromises();

    const player = wrapper.get('media-player').element as unknown as FakeMediaPlayerElement;
    player.play = vi.fn().mockRejectedValue(new DOMException('blocked', 'NotAllowedError'));

    await wrapper.setProps({ isActiveVideo: true });
    await flushPromises();

    expect(appStore.videoMuted).toBe(false);
    expect(wrapper.find('.feed-card__pause-indicator').exists()).toBe(true);

    player.dispatchEvent(new Event('media-mute-request'));
    expect(appStore.videoMuted).toBe(true);
    player.dispatchEvent(new Event('media-unmute-request'));
    expect(appStore.videoMuted).toBe(false);
    wrapper.unmount();
  });
});
