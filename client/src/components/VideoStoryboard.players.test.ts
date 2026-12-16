import fs from 'node:fs';
import path from 'node:path';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchGalleryVideoPlayback, fetchReelPlayback } from '../api/gallery';
import { clearVideoStoryboardCache } from '../composables/useVideoStoryboard';
import { useShareStore } from '../stores/share';
import type { FeedItem, FolderSummary, ImageDetail, PostMediaItem, ReelItem, ReelPlayback, VideoStoryboardPayload } from '../types/api';
import FeedCard from './FeedCard.vue';
import PostViewer from './PostViewer.vue';
import ReelPlayerCard from './ReelPlayerCard.vue';
import VideoMediaPlayer from './VideoMediaPlayer.vue';
import SharedPostView from '../views/SharedPostView.vue';

vi.mock('../api/gallery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/gallery')>();
  return {
    ...actual,
    fetchGalleryVideoPlayback: vi.fn(),
    fetchReelPlayback: vi.fn()
  };
});

enableAutoUnmount(afterEach);

class TestMediaPlayerElement extends HTMLElement {
  muted = true;
  paused = true;
  ready = false;
  duration = 60;
  currentTime = 0;
  private selected: unknown = '';
  get src() {
    return this.selected;
  }
  set src(value: unknown) {
    this.selected = value;
    this.ready = false;
  }
  get state() {
    return { source: this.selected || { src: '' }, canPlay: this.ready };
  }
  emitCanPlay() {
    this.ready = true;
    this.setAttribute('data-can-play', '');
    this.dispatchEvent(new CustomEvent('can-play'));
  }
  async play() {
    this.paused = false;
  }
  async pause() {
    this.paused = true;
  }
}

if (!customElements.get('media-player')) customElements.define('media-player', TestMediaPlayerElement);
if (!customElements.get('media-provider')) customElements.define('media-provider', class extends HTMLElement {});
if (!customElements.get('media-poster')) customElements.define('media-poster', class extends HTMLElement {});
if (!customElements.get('media-time-slider')) customElements.define('media-time-slider', class extends HTMLElement {});
if (!customElements.get('media-slider-preview')) customElements.define('media-slider-preview', class extends HTMLElement {});
if (!customElements.get('media-slider-thumbnail')) customElements.define('media-slider-thumbnail', class extends HTMLElement {});
if (!customElements.get('media-slider-value')) customElements.define('media-slider-value', class extends HTMLElement {});

function makeStoryboardPayload(scope: 'gallery' | 'reels', id: number): VideoStoryboardPayload {
  return {
    version: `ver-${id}`,
    sheetUrl: `/api/${scope}/media/${id}/storyboard-sheet?v=ver-${id}`,
    tileWidth: 160,
    tileHeight: 90,
    cols: 5,
    rows: 2,
    count: 10,
    durationSec: 45,
    tiles: [
      { startTime: 0, x: 0, y: 0 },
      { startTime: 4.5, x: 160, y: 0 }
    ]
  };
}

function createStoryboardFetchMock() {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const match = url.match(/\/api\/(gallery|reels)\/media\/(\d+)\/storyboard$/);
    if (match) {
      const scope = match[1] as 'gallery' | 'reels';
      const id = Number(match[2]);
      return new Response(JSON.stringify(makeStoryboardPayload(scope, id)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(null, { status: 404 });
  });
}

function createRouterInstance() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'home', component: { template: '<div />' } },
      { path: '/folder/:slug', name: 'folder', component: { template: '<div />' } },
      { path: '/image/:id', name: 'image', component: { template: '<div />' } },
      { path: '/reels/:id?', name: 'reels', component: { template: '<div />' } },
      { path: '/share/:slug', name: 'shared-folder', component: { template: '<div />' } },
      { path: '/share/:slug/post/:id', name: 'shared-post', component: { template: '<div />' } }
    ]
  });
}

class FakeIntersectionObserver {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}

describe('Video storyboard wiring across all 4 player surfaces and SharedPostView', () => {
  let pinia: Pinia;

  beforeEach(() => {
    vi.useFakeTimers();
    pinia = createPinia();
    setActivePinia(pinia);
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    clearVideoStoryboardCache();
    vi.mocked(fetchGalleryVideoPlayback).mockReset().mockResolvedValue({
      originalUrl: '/api/gallery/media/101/original?v=one',
      originalMimeType: 'video/mp4',
      previewUrl: '/previews/101.mp4?v=one',
      previewReady: false,
      storyboardReady: false
    } satisfies ReelPlayback);
    vi.mocked(fetchReelPlayback).mockReset().mockResolvedValue({
      originalUrl: '/api/reels/media/202/original?v=two',
      originalMimeType: 'video/mp4',
      previewUrl: '/previews/202.mp4?v=two',
      previewReady: false,
      storyboardReady: false
    } satisfies ReelPlayback);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('VideoMediaPlayer: passive mount fetches 0, active waits can-play + 1s, scrub-intent is immediate, disableStoryboard suppresses all requests', async () => {
    const fetchMock = createStoryboardFetchMock();
    vi.stubGlobal('fetch', fetchMock);

    // Passive mount (autoplay=false) -> 0 storyboard fetches
    const passive = mount(VideoMediaPlayer, {
      props: { src: '/previews/101.mp4', mediaId: 101, autoplay: false },
      global: { plugins: [pinia] }
    });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).not.toHaveBeenCalled();
    passive.unmount();

    // Active mount -> 0 before can-play, 1 after can-play + 1s, renders media-slider-thumbnail
    const active = mount(VideoMediaPlayer, {
      props: { src: '/previews/101.mp4', mediaId: 101, autoplay: true },
      global: { plugins: [pinia] }
    });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetchMock).not.toHaveBeenCalled();

    const player = active.get('media-player').element as TestMediaPlayerElement;
    player.emitCanPlay();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith('/api/gallery/media/101/storyboard', expect.any(Object));
    expect(active.find('media-slider-preview').exists()).toBe(true);
    expect(active.find('media-slider-thumbnail').exists()).toBe(true);
    active.unmount();

    // disableStoryboard=true suppresses even hover scrub-intent
    fetchMock.mockClear();
    clearVideoStoryboardCache();
    const disabled = mount(VideoMediaPlayer, {
      props: { src: '/previews/102.mp4', mediaId: 102, autoplay: true, disableStoryboard: true },
      global: { plugins: [pinia] }
    });
    await flushPromises();
    (disabled.get('media-player').element as TestMediaPlayerElement).emitCanPlay();
    await disabled.get('media-time-slider').trigger('pointerenter');
    await vi.advanceTimersByTimeAsync(2000);
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ReelPlayerCard: inactive card fetches 0, active card fetches /api/reels/media/:id/storyboard on scrub hover or can-play + 1s', async () => {
    const fetchMock = createStoryboardFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const router = createRouterInstance();
    await router.push('/reels/202');
    await router.isReady();

    const reelItem: ReelItem = {
      id: 202,
      mediaId: 202,
      postId: 9202,
      mediaPosition: 1,
      creatorId: null,
      mimeType: 'video/mp4',
      fileSize: 1024 * 1024,
      originalDownloadUrl: '/api/reels/media/202/original?download=1',
      folderId: 1,
      folderSlug: 'sample-folder',
      folderName: 'Sample Folder',
      folderPath: 'sample-folder',
      folderBreadcrumb: null,
      filename: 'clip-202.mp4',
      width: 1080,
      height: 1920,
      mediaType: 'video',
      durationMs: 30_000,
      thumbnailUrl: '/thumbs/202.webp',
      previewUrl: '/previews/202.mp4',
      sortTimestamp: 1_700_000_000_000,
      takenAt: null
    };
    const folder: FolderSummary = {
      id: 1,
      slug: 'sample-folder',
      name: 'Sample Folder',
      description: null,
      folderPath: 'sample-folder',
      breadcrumb: null,
      contentRating: 'R15',
      imageCount: 0,
      videoCount: 1,
      latestImageMtimeMs: null,
      avatarImageId: null,
      avatarUrl: null
    };

    // Inactive card -> 0 fetches
    const inactive = mount(ReelPlayerCard, {
      props: { item: reelItem, folder, active: false },
      global: { plugins: [pinia, router] }
    });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetchMock).not.toHaveBeenCalled();
    inactive.unmount();

    // Active card -> hover seekbar fetches immediately before can-play
    const active = mount(ReelPlayerCard, {
      props: { item: reelItem, folder, active: true },
      global: { plugins: [pinia, router] }
    });
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalled();
    await active.get('media-time-slider').trigger('pointerenter');
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith('/api/reels/media/202/storyboard', expect.any(Object));
    expect(active.find('.reel-player-card__preview').exists()).toBe(true);
  });

  it('PostViewer standalone single video uses mediaItems[0].imageId (not posts.id) and waits for can-play + 1s (not loaded-metadata)', async () => {
    const fetchMock = createStoryboardFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const router = createRouterInstance();
    await router.push('/image/9303');
    await router.isReady();

    const image: ImageDetail = {
      id: 9303, // post ID differs from underlying media imageId 303!
      folderId: 2,
      folderSlug: 'solo-videos',
      folderName: 'Solo Videos',
      folderPath: 'solo-videos',
      folderBreadcrumb: null,
      filename: 'solo-303.mp4',
      relativePath: 'solo-videos/solo-303.mp4',
      mimeType: 'video/mp4',
      fileSize: 4 * 1024 * 1024,
      postType: 'single',
      width: 1920,
      height: 1080,
      mediaType: 'video',
      durationMs: 45_000,
      thumbnailUrl: '/thumbs/303.webp',
      previewUrl: '/previews/303.mp4',
      sortTimestamp: 1_700_000_000_000,
      takenAt: null,
      takenAtSource: 'mtime',
      mtimeMs: 1_700_000_000_000,
      firstSeenAt: '2026-01-01T00:00:00Z',
      exif: null,
      previousImageId: null,
      nextImageId: null,
      mediaItems: [
        {
          imageId: 303,
          position: 1,
          filename: 'solo-303.mp4',
          mediaType: 'video',
          width: 1920,
          height: 1080,
          durationMs: 45_000,
          isAnimated: false,
          thumbnailUrl: '/thumbs/303.webp',
          previewUrl: '/previews/303.mp4',
          originalUrl: '/api/images/303/original'
        }
      ]
    };

    const wrapper = mount(PostViewer, {
      props: { image, folder: null },
      global: { plugins: [pinia, router] }
    });
    await flushPromises();
    const player = wrapper.get('media-player').element as TestMediaPlayerElement;

    // loaded-metadata alone must NOT start the 1s T2 prewarm
    player.dispatchEvent(new Event('loaded-metadata'));
    await vi.advanceTimersByTimeAsync(2000);
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalled();

    // can-play starts the 1s T2 prewarm and targets imageId 303 (NOT post id 9303)
    player.emitCanPlay();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(1000);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith('/api/gallery/media/303/storyboard', expect.any(Object));
    expect(wrapper.find('media-slider-thumbnail').exists()).toBe(true);
  });

  it('FeedCard home single video skips inactive cards and uses mediaItems[0].imageId when active + can-play + 1s', async () => {
    const fetchMock = createStoryboardFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const router = createRouterInstance();
    await router.push('/');
    await router.isReady();

    const item: FeedItem = {
      id: 9404,
      folderId: 3,
      folderSlug: 'home-clips',
      folderName: 'Home Clips',
      folderPath: 'home-clips',
      folderBreadcrumb: null,
      filename: 'home-404.mp4',
      postType: 'single',
      width: 1080,
      height: 1920,
      mediaType: 'video',
      durationMs: 45_000,
      thumbnailUrl: '/thumbs/404.webp',
      previewUrl: '/previews/404.mp4',
      sortTimestamp: 1_700_000_000_000,
      takenAt: null,
      mediaItems: [
        {
          imageId: 404,
          position: 1,
          filename: 'home-404.mp4',
          mediaType: 'video',
          width: 1080,
          height: 1920,
          durationMs: 45_000,
          isAnimated: false,
          thumbnailUrl: '/thumbs/404.webp',
          previewUrl: '/previews/404.mp4',
          playbackStrategy: 'original',
          originalUrl: '/api/images/404/original',
          mimeType: 'video/mp4'
        }
      ]
    };

    // Inactive home card (even with playbackStrategy='original') -> 0 storyboard fetches
    const inactive = mount(FeedCard, {
      props: { item, avatarUrl: null, context: 'home', isActiveVideo: false },
      global: { plugins: [pinia, router] }
    });
    await flushPromises();
    (inactive.get('media-player').element as TestMediaPlayerElement).emitCanPlay();
    await vi.advanceTimersByTimeAsync(2500);
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalled();
    inactive.unmount();

    // Active home card -> waits can-play + 1s, targets imageId 404 (NOT post id 9404)
    const active = mount(FeedCard, {
      props: { item, avatarUrl: null, context: 'home', isActiveVideo: true },
      global: { plugins: [pinia, router] }
    });
    await flushPromises();
    (active.get('media-player').element as TestMediaPlayerElement).emitCanPlay();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(1000);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith('/api/gallery/media/404/storyboard', expect.any(Object));
    expect(active.find('media-slider-thumbnail').exists()).toBe(true);
  });

  it('SharedPostView explicitly disables storyboard requests on shared carousel videos', async () => {
    const fetchMock = createStoryboardFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const router = createRouterInstance();
    await router.push('/share/demo-slug/post/505');
    await router.isReady();

    const shareStore = useShareStore();
    vi.spyOn(shareStore, 'loadImage').mockResolvedValue();
    const sharedMedia: PostMediaItem[] = [
      {
        imageId: 505,
        position: 1,
        filename: 'shared-505.mp4',
        mediaType: 'video',
        width: 1920,
        height: 1080,
        durationMs: 30_000,
        isAnimated: false,
        thumbnailUrl: '/api/share/images/505/thumbnail',
        previewUrl: '/api/share/images/505/preview'
      },
      {
        imageId: 506,
        position: 2,
        filename: 'shared-506.jpg',
        mediaType: 'image',
        width: 1000,
        height: 1000,
        durationMs: null,
        isAnimated: false,
        thumbnailUrl: '/api/share/images/506/thumbnail',
        previewUrl: '/api/share/images/506/preview'
      }
    ];
    shareStore.image = {
      id: 505,
      folderId: 5,
      folderSlug: 'demo-slug',
      folderName: 'Shared Folder',
      folderPath: 'shared',
      folderBreadcrumb: null,
      filename: 'shared-505.mp4',
      relativePath: 'shared/shared-505.mp4',
      mimeType: 'video/mp4',
      fileSize: 2 * 1024 * 1024,
      postType: 'carousel',
      width: 1920,
      height: 1080,
      mediaType: 'video',
      durationMs: 30_000,
      thumbnailUrl: '/api/share/images/505/thumbnail',
      previewUrl: '/api/share/images/505/preview',
      sortTimestamp: 1_700_000_000_000,
      takenAt: null,
      takenAtSource: 'mtime',
      mtimeMs: 1_700_000_000_000,
      firstSeenAt: '2026-01-01T00:00:00Z',
      exif: null,
      previousImageId: null,
      nextImageId: null,
      mediaItems: sharedMedia
    };

    const wrapper = mount(SharedPostView, {
      props: { slug: 'demo-slug', id: '505' },
      global: { plugins: [pinia, router] }
    });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(2500);
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(wrapper.find('media-slider-thumbnail').exists()).toBe(false);
  });

  it('guards Vidstack thumbnail bounds and overrides all 6 conflicting player img rules in CSS', () => {
    const baseCss = fs.readFileSync(path.resolve(__dirname, '../styles/base.css'), 'utf8');
    const reelCardVue = fs.readFileSync(path.resolve(__dirname, './ReelPlayerCard.vue'), 'utf8');

    // Vidstack #resize() explicit 4-bound numeric px dimensions
    expect(baseCss).toContain('min-width: 0px;');
    expect(baseCss).toContain('min-height: 0px;');
    expect(baseCss).toContain('max-width: 180px;');
    expect(baseCss).toContain('max-height: 160px;');

    // All 5 global conflicting rules + fullscreen override in base.css
    for (const selector of [
      '.viewer__media media-slider-thumbnail img',
      '.viewer__media-shell--carousel media-slider-thumbnail img',
      '.viewer__player media-slider-thumbnail img',
      '.feed-card__player media-slider-thumbnail img',
      '.feed-card__player[data-fullscreen] media-slider-thumbnail img'
    ]) {
      expect(baseCss).toContain(selector);
    }
    expect(baseCss).toContain('max-width: none !important;');
    expect(baseCss).toContain('max-height: none !important;');
    expect(baseCss).toContain('object-fit: fill !important;');

    // 6th rule: ReelPlayerCard scoped :deep override + explicit .reel-player-card__preview offset/visibility
    expect(reelCardVue).toContain('.reel-player-card__player :deep(media-slider-thumbnail img)');
    expect(reelCardVue).toContain('--media-slider-preview-offset: 72px;');
    expect(reelCardVue).toContain('.reel-player-card__preview[data-visible]');

    // [P3-1] Higher-specificity (0,2,0) preview time capsule beats lazy-loaded sliders.css .vds-slider-value (0,1,0)
    expect(baseCss).toContain('.vds-slider-preview .video-progress-footer__preview-time');
    expect(baseCss).toContain('.vds-slider-preview .reel-player-card__preview-time');
  });

  it('VideoMediaPlayer recovers on same-tab reopen when storyboardReady flips from cold 404 to warm true (G09)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'STORYBOARD_UNAVAILABLE' }), { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makeStoryboardPayload('gallery', 101)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      );
    vi.stubGlobal('fetch', fetchMock);

    // First visit: cold miss (storyboardReady=false) -> hover gets 404
    const first = mount(VideoMediaPlayer, {
      props: { src: '/previews/101.mp4?v=one', mediaId: 101, autoplay: true },
      global: { plugins: [pinia] }
    });
    await flushPromises();
    await first.get('media-time-slider').trigger('pointerenter');
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first.find('media-slider-thumbnail').exists()).toBe(false);
    first.unmount();

    // Admin warms storyboard in another session; anonymous user reopens same video in same tab
    vi.mocked(fetchGalleryVideoPlayback).mockResolvedValueOnce({
      originalUrl: '/api/gallery/media/101/original?v=one',
      originalMimeType: 'video/mp4',
      previewUrl: '/previews/101.mp4?v=one',
      previewReady: false,
      storyboardReady: true
    } satisfies ReelPlayback);

    const second = mount(VideoMediaPlayer, {
      props: { src: '/previews/101.mp4?v=one', mediaId: 101, autoplay: true },
      global: { plugins: [pinia] }
    });
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(second.find('media-slider-thumbnail').exists()).toBe(true);
    second.unmount();
  });
});
