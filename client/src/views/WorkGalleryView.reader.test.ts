import { readFileSync } from 'node:fs';
import path from 'node:path';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  fetchAuthStatus,
  fetchCanonicalCreator,
  fetchCanonicalCreatorWork,
  fetchFolder,
  fetchGalleryVideoPlayback,
  fetchImage,
  logout
} from '../api/gallery';
import { useAppStore } from '../stores/app';
import * as diagnostics from '../utils/media-load-diagnostics';
import { useAuthStore } from '../stores/auth';
import { useJustifiedAlbumGridPreference } from '../composables/useJustifiedAlbumGridPreference';
import { useWorkViewModePreference } from '../composables/useWorkViewModePreference';
import { buildReaderLayout } from '../utils/work-reader-layout';
import {
  getWorkReadingProgress,
  saveWorkReadingProgress
} from '../utils/work-reading-progress';
import {
  galleryTestRouter,
  mediaItem as baseMediaItem,
  mixedOrientationItems,
  workDetail
} from '../../test/work-gallery-fixtures';
import type { PostMediaItem } from '../types/api';
import WorkReaderStream from '../components/WorkReaderStream.vue';
import WorkGalleryView from './WorkGalleryView.vue';

function mediaItem(position: number, overrides: Partial<PostMediaItem> = {}): PostMediaItem {
  return {
    ...baseMediaItem(position, overrides.mediaType ?? 'image'),
    ...overrides
  };
}

vi.mock('../api/gallery', () => ({
  fetchAuthStatus: vi.fn(),
  logout: vi.fn(),
  fetchFolder: vi.fn().mockResolvedValue({ canonicalCreatorId: null }),
  fetchImage: vi.fn(),
  fetchCanonicalCreator: vi.fn(),
  fetchCanonicalCreatorWork: vi.fn(),
  fetchGalleryVideoPlayback: vi.fn()
}));

const readerStreamSource = readFileSync(
  path.resolve(process.cwd(), 'src/components/WorkReaderStream.vue'),
  'utf8'
);

const fetchMock = vi.mocked(fetchImage);
const fetchCanonicalCreatorMock = vi.mocked(fetchCanonicalCreator);
const fetchCanonicalWorkMock = vi.mocked(fetchCanonicalCreatorWork);
const fetchPlaybackMock = vi.mocked(fetchGalleryVideoPlayback);

if (!customElements.get('media-player')) {
  class ReaderTestMediaPlayer extends HTMLElement {
    src: unknown = '';
    paused = true;
    muted = true;
    duration = 0;
    currentTime = 0;
    get state() {
      return { source: this.src || { src: '' }, canPlay: false };
    }
    async play() {
      this.paused = false;
    }
    async pause() {
      this.paused = true;
    }
  }
  customElements.define('media-player', ReaderTestMediaPlayer);
}

describe('WorkGalleryView continuous stream reader (PR-A)', () => {
  enableAutoUnmount(afterEach);

  let pinia: ReturnType<typeof createPinia>;
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    const auth = useAuthStore();
    auth.applyStatus(auth.$state);
    vi.mocked(fetchAuthStatus).mockReset();
    vi.mocked(logout).mockReset();
    window.localStorage.clear();
    document.body.style.position = '';
    useJustifiedAlbumGridPreference().setEnabled(false);
    useWorkViewModePreference().setViewMode('grid');
    useWorkViewModePreference().setReaderWidth('fit');

    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 });
    Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 0 });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => Math.min(1200, window.innerWidth));
    vi.spyOn(window, 'scrollTo').mockImplementation((optionsOrX?: ScrollToOptions | number, y?: number) => {
      if (typeof optionsOrX === 'number') {
        window.scrollY = y ?? 0;
      } else if (optionsOrX && typeof optionsOrX.top === 'number') {
        window.scrollY = optionsOrX.top;
      }
    });

    fetchMock.mockReset().mockResolvedValue(workDetail());
    fetchCanonicalCreatorMock.mockReset().mockResolvedValue({
      creator: {
        id: 166,
        key: 'creator:166',
        identityType: 'creator',
        canonicalCreatorId: 166,
        canonicalName: 'Synthetic Creator',
        name: 'Synthetic Creator'
      }
    } as Awaited<ReturnType<typeof fetchCanonicalCreator>>);
    fetchCanonicalWorkMock.mockReset().mockResolvedValue(workDetail());
    fetchPlaybackMock.mockReset().mockImplementation(async (mediaId) => ({
      originalUrl: `/api/gallery/media/${mediaId}/original`,
      originalMimeType: 'video/mp4',
      previewUrl: `/api/gallery/media/${mediaId}/preview`,
      previewReady: false
    }));
    vi.mocked(fetchFolder).mockReset().mockResolvedValue({
      canonicalCreatorId: null
    } as Awaited<ReturnType<typeof fetchFolder>>);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.style.position = '';
  });

  async function mountCanonical(detailOverride = workDetail(), media?: string) {
    fetchCanonicalWorkMock.mockResolvedValueOnce(detailOverride);
    const router = galleryTestRouter();
    await router.push({
      name: 'canonical-work-gallery',
      params: { creatorId: '166', postId: String(detailOverride.id) },
      query: { returnTo: '/library/166?loaded=2', ...(media ? { media } : {}) }
    });
    const wrapper = mount(WorkGalleryView, {
      attachTo: document.body,
      props: { creatorId: '166', postId: String(detailOverride.id) },
      global: { plugins: [pinia, router] }
    });
    await flushPromises();
    return { wrapper, router };
  }

  it('shows top-right switcher to anonymous public viewers, keeps grid default, and switches in-place with 0 refetch', async () => {
    const authStore = useAuthStore();
    authStore.$patch({
      enabled: true,
      authenticated: false,
      role: 'anonymous',
      accessMode: 'public',
      capabilities: {
        canManageLibrary: false,
        canDeleteMedia: false,
        canAccessSettings: false,
        canUseSharedLikes: false,
        canUseLocalFavorites: false,
        canUseSharedCollections: false,
        canUseLocalCollections: false
      }
    });

    const { wrapper } = await mountCanonical();
    expect(wrapper.find('[data-test="work-gallery-actions"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="work-view-mode-switcher"]').exists()).toBe(true);
    expect(wrapper.find('.work-gallery__grid').exists()).toBe(true);
    expect(wrapper.find('[data-test="work-reader-stream"]').exists()).toBe(false);

    const callsBeforeSwitch = fetchCanonicalWorkMock.mock.calls.length;
    await wrapper.get('[data-test="work-view-mode-reader"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="work-reader-stream"]').exists()).toBe(true);
    expect(wrapper.find('.work-gallery__grid').exists()).toBe(false);
    expect(fetchCanonicalWorkMock.mock.calls.length).toBe(callsBeforeSwitch);
    expect(window.localStorage.getItem('foldergram-work-view-mode')).toBe('reader');

    // Bottom-center floating toolbar is removed; controls live in header + bottom-right minimal dock (z < 30).
    expect(wrapper.find('[data-test="reader-toolbar"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="reader-header-controls"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="reader-floating-dock"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="reader-width-fit"]').attributes('aria-pressed')).toBe('true');

    const dockRule = readerStreamSource.match(/\.work-reader__dock\s*\{(?<body>[^}]*)\}/)?.groups?.body ?? '';
    const zMatch = dockRule.match(/z-index:\s*(\d+)/);
    expect(Number(zMatch?.[1])).toBeLessThan(30);
    expect(dockRule).toContain('right: 1rem');
    expect(dockRule).toContain('bottom: 1rem');
  });

  it('virtualizes 500-item mixed albums, caps 9:16 video at 80vh, and updates offsets on viewport height resize', async () => {
    const items = mixedOrientationItems(500);
    // Place a vertical 9:16 video at position 1 so it stays inside the viewport across 800 -> 500 resize.
    items[0] = mediaItem(1, {
      imageId: 902,
      mediaType: 'video',
      width: 1080,
      height: 1920,
      durationMs: 25000,
      previewUrl: '/previews/902.mp4',
      originalUrl: '/api/images/902/original'
    });
    useWorkViewModePreference().setViewMode('reader');

    const { wrapper } = await mountCanonical(workDetail(items));
    const mountedCards = wrapper.findAll('article.work-reader-item');
    expect(mountedCards.length).toBeGreaterThan(0);
    expect(mountedCards.length).toBeLessThan(20);

    // Passive mount of mixed set MUST render 0 <video> / 0 <media-player> and make 0 /playback calls.
    expect(wrapper.findAll('video, media-player')).toHaveLength(0);
    expect(fetchPlaybackMock).not.toHaveBeenCalled();

    const columnEl = wrapper.get('.work-reader__column').element as HTMLElement;
    expect(
      parseFloat((wrapper.get('article.work-reader-item[data-media-id="902"]').element as HTMLElement).style.height)
    ).toBe(640); // 800 * 0.8
    const paddingBottomBefore = parseFloat(columnEl.style.paddingBottom);

    // Resize viewport height 800 -> 500: video cap shrinks 640 -> 400 and layout offsets recompute.
    window.innerHeight = 500;
    window.dispatchEvent(new Event('resize'));
    await flushPromises();

    expect(
      parseFloat((wrapper.get('article.work-reader-item[data-media-id="902"]').element as HTMLElement).style.height)
    ).toBe(400); // 500 * 0.8
    expect(parseFloat(columnEl.style.paddingBottom)).not.toBe(paddingBottomBefore);
  });

  it('enforces single-active inline VideoMediaPlayer and auto-unmounts on second click, scroll-out, or modal open', async () => {
    const items = [
      mediaItem(1, { imageId: 801, mediaType: 'video', width: 1080, height: 1920, durationMs: 12000, previewUrl: '/previews/801.mp4' }),
      mediaItem(2, { imageId: 802, mediaType: 'video', width: 1920, height: 1080, durationMs: 18000, previewUrl: '/previews/802.mp4' }),
      ...Array.from({ length: 40 }, (_, i) => mediaItem(i + 3, { imageId: 803 + i, width: 1200, height: 1800 }))
    ];
    useWorkViewModePreference().setViewMode('reader');

    const { wrapper, router } = await mountCanonical(workDetail(items));
    expect(wrapper.findAll('[data-test="reader-video-player-host"]')).toHaveLength(0);
    expect(fetchPlaybackMock).not.toHaveBeenCalled();

    // Activate first video inline -> mounts 1 player host.
    await wrapper.get('article[data-media-id="801"] [data-test="reader-video-play"]').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('[data-test="reader-video-player-host"]')).toHaveLength(1);
    expect(wrapper.find('article[data-media-id="801"] [data-test="reader-video-player-host"]').exists()).toBe(true);

    // Activate second video -> first unmounts, strictly 1 active player remains.
    await wrapper.get('article[data-media-id="802"] [data-test="reader-video-play"]').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('[data-test="reader-video-player-host"]')).toHaveLength(1);
    expect(wrapper.find('article[data-media-id="801"] [data-test="reader-video-player-host"]').exists()).toBe(false);
    expect(wrapper.find('article[data-media-id="802"] [data-test="reader-video-player-host"]').exists()).toBe(true);

    // Scrolling active video far outside the virtualized window automatically unmounts it.
    window.scrollY = 25000;
    window.dispatchEvent(new Event('scroll'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    await flushPromises();
    expect(wrapper.findAll('[data-test="reader-video-player-host"]')).toHaveLength(0);

    // Scroll back to top, re-activate video #801, then open canonical ?media= lightbox modal -> unmounts immediately.
    window.scrollY = 0;
    window.dispatchEvent(new Event('scroll'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    await flushPromises();
    await wrapper.get('article[data-media-id="801"] [data-test="reader-video-play"]').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('[data-test="reader-video-player-host"]')).toHaveLength(1);

    await router.push({
      name: 'canonical-work-gallery',
      params: { creatorId: '166', postId: '123' },
      query: { returnTo: '/library/166?loaded=2', media: '803' }
    });
    await flushPromises();
    expect(wrapper.findAll('[data-test="reader-video-player-host"]')).toHaveLength(0);
  });

  it('starts a fresh fallback chain after switching quality and ignores a stale preview diagnostic', async () => {
    useWorkViewModePreference().setViewMode('reader');
    let finish!: (code: 'SOURCE_INDEX_OUTDATED') => void;
    vi.spyOn(diagnostics, 'diagnoseMediaFailure').mockResolvedValue(null)
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const item = mediaItem(1, {
      imageId: 701, previewUrl: '/previews/701.webp', thumbnailUrl: '/thumbnails/701.webp',
      originalUrl: '/api/images/701/original'
    });
    const { wrapper } = await mountCanonical({
      ...workDetail([item, mediaItem(2)]),
      volume: { id: 1, displayName: 'Primary', state: 'online', online: true, writable: true }
    });
    const img = () => wrapper.get('article[data-media-id="701"] img');
    const toggle = () => wrapper.get('[data-test="reader-original-toggle"]').trigger('click');
    await img().trigger('error');
    expect(img().attributes('src')).toBe(item.thumbnailUrl);
    await toggle();
    expect(img().attributes('src')).toBe(item.originalUrl);
    finish('SOURCE_INDEX_OUTDATED');
    await flushPromises();
    expect(wrapper.find('[data-test="work-reader-source-issue"]').exists()).toBe(false);
    await toggle();
    expect(img().attributes('src')).toBe(item.previewUrl);

    await img().trigger('error');
    await toggle();
    await img().trigger('error');
    expect(img().attributes('src')).toBe(item.previewUrl);
    expect(fetchCanonicalWorkMock).toHaveBeenCalledTimes(1);
  });

  it('hides original toggle when volume is offline or no image has originalUrl, falls back directly to preview on original error, and tightens original preload to +1 skipping videos', async () => {
    const preloadedSrcs: string[] = [];
    vi.stubGlobal(
      'Image',
      class {
        decoding = '';
        set src(value: string) {
          preloadedSrcs.push(value);
        }
      }
    );

    const items = [
      mediaItem(1, { imageId: 701, previewUrl: '/previews/701.webp', originalUrl: '/api/images/701/original' }),
      mediaItem(2, { imageId: 702, mediaType: 'video', previewUrl: '/previews/702.mp4', originalUrl: '/api/images/702/original' }),
      mediaItem(3, { imageId: 703, previewUrl: '/previews/703.webp', originalUrl: '/api/images/703/original' }),
      mediaItem(4, { imageId: 704, previewUrl: '/previews/704.webp', originalUrl: '/api/images/704/original' }),
      mediaItem(5, { imageId: 705, previewUrl: '/previews/705.webp', originalUrl: '/api/images/705/original' })
    ];
    useWorkViewModePreference().setViewMode('reader');

    // 1. Offline volume hides original toggle completely (no disabled gray button) and stays on previewUrl.
    const offlineDetail = {
      ...workDetail(items),
      volume: { id: 2, displayName: 'Cold Disk', state: 'offline', online: false, writable: false }
    };
    const { wrapper: offlineWrapper } = await mountCanonical(offlineDetail);
    expect(offlineWrapper.find('[data-test="reader-original-toggle"]').exists()).toBe(false);
    await offlineWrapper.get('[data-test="reader-dock-toggle"]').trigger('click');
    expect(offlineWrapper.find('[data-test="reader-dock-original-toggle"]').exists()).toBe(false);
    expect(offlineWrapper.get('article[data-media-id="701"] img').attributes('src')).toBe('/previews/701.webp');
    offlineWrapper.unmount();

    // 1b. Pure-compressed deployment (volume online, no originalUrl on images) also hides original toggle completely.
    const compressedOnlyItems = [
      mediaItem(1, { imageId: 711, previewUrl: '/previews/711.webp', originalUrl: undefined }),
      mediaItem(2, { imageId: 712, previewUrl: '/previews/712.webp', originalUrl: '' })
    ];
    const { wrapper: compressedWrapper } = await mountCanonical({
      ...workDetail(compressedOnlyItems),
      volume: { id: 1, displayName: 'Primary', state: 'online', online: true, writable: true }
    });
    expect(compressedWrapper.find('[data-test="reader-original-toggle"]').exists()).toBe(false);
    await compressedWrapper.get('[data-test="reader-dock-toggle"]').trigger('click');
    expect(compressedWrapper.find('[data-test="reader-dock-original-toggle"]').exists()).toBe(false);
    expect(compressedWrapper.get('article[data-media-id="711"] img').attributes('src')).toBe('/previews/711.webp');
    compressedWrapper.unmount();

    // 2. Online volume with available originalUrl: preview mode preloads +2 images (skipping video #702).
    vi.useFakeTimers();
    preloadedSrcs.length = 0;
    const onlineDetail = {
      ...workDetail(items),
      volume: { id: 1, displayName: 'Primary', state: 'online', online: true, writable: true }
    };
    const { wrapper } = await mountCanonical(onlineDetail);
    vi.advanceTimersByTime(150);
    await flushPromises();
    expect(preloadedSrcs).toEqual(['/previews/703.webp', '/previews/704.webp']);

    // Switch to original mode from header bar: tightens preload to at most +1 image (still skipping video #702).
    preloadedSrcs.length = 0;
    await wrapper.get('[data-test="reader-original-toggle"]').trigger('click');
    vi.advanceTimersByTime(150);
    await flushPromises();
    expect(wrapper.get('article[data-media-id="701"] img').attributes('src')).toBe('/api/images/701/original');
    expect(preloadedSrcs).toEqual(['/api/images/703/original']);

    // Simulate hot-unplug @error on original image -> direct fallback to previewUrl without waiting on diagnoseMediaFailure.
    await wrapper.get('article[data-media-id="701"] img').trigger('error');
    await flushPromises();
    expect(wrapper.get('article[data-media-id="701"] img').attributes('src')).toBe('/previews/701.webp');
    expect(wrapper.find('[data-test="reader-original-fallback-notice"]').exists()).toBe(true);

    // [P2-2] Switching Original toggle OFF clears the stale fallback warning banner.
    await wrapper.get('[data-test="reader-original-toggle"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="reader-original-fallback-notice"]').exists()).toBe(false);
  });

  it('snug-fits portrait images in default fit mode, expands in wide mode, and isolates bottom-right quick dock on Escape and modalOpen', async () => {
    window.innerHeight = 930;
    const items = [
      mediaItem(1, { imageId: 751, width: 1200, height: 1800 }), // 2:3 portrait -> 539x809 in fit
      mediaItem(2, { imageId: 752, width: 1800, height: 1200 })  // 3:2 landscape -> 1120x747 in fit
    ];
    useWorkViewModePreference().setViewMode('reader');

    const { wrapper, router } = await mountCanonical(workDetail(items));
    const portraitCard = wrapper.get('article[data-media-id="751"]').element as HTMLElement;
    const landscapeCard = wrapper.get('article[data-media-id="752"]').element as HTMLElement;

    expect(parseFloat(portraitCard.style.height)).toBe(809);
    expect(parseFloat(portraitCard.style.width)).toBe(539);
    expect(parseFloat(landscapeCard.style.height)).toBe(747);
    expect(parseFloat(landscapeCard.style.width)).toBe(1120);

    // Expand bottom-right quick dock and switch to wide mode.
    expect(wrapper.find('[data-test="reader-dock-panel"]').exists()).toBe(false);
    await wrapper.get('[data-test="reader-dock-toggle"]').trigger('click');
    expect(wrapper.find('[data-test="reader-dock-panel"]').exists()).toBe(true);

    await wrapper.get('[data-test="reader-dock-width-wide"]').trigger('click');
    await flushPromises();
    expect(parseFloat(portraitCard.style.width)).toBe(1200);
    expect(parseFloat(portraitCard.style.height)).toBe(1800);

    // Escape closes expanded dock cleanly.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(wrapper.find('[data-test="reader-dock-panel"]').exists()).toBe(false);

    // Re-open dock, then open lightbox modal -> dock auto-closes cleanly.
    await wrapper.get('[data-test="reader-dock-toggle"]').trigger('click');
    expect(wrapper.find('[data-test="reader-dock-panel"]').exists()).toBe(true);
    await router.push({
      name: 'canonical-work-gallery',
      params: { creatorId: '166', postId: '123' },
      query: { returnTo: '/library/166?loaded=2', media: '751' }
    });
    await flushPromises();
    expect(wrapper.find('[data-test="reader-dock-panel"]').exists()).toBe(false);
  });

  it('keeps reading available without touching any bookmark after failed initial auth, then restores the confirmed role', async () => {
    vi.useFakeTimers();
    const auth = useAuthStore();
    auth.$reset();
    vi.mocked(fetchAuthStatus).mockRejectedValueOnce(new Error('status unavailable'));
    await expect(auth.initialize()).rejects.toThrow('status unavailable');
    auth.clearError();
    const items = Array.from({ length: 14 }, (_, i) => mediaItem(i + 1));
    const bookmark = { imageId: items[9]!.imageId, position: 10, updatedAt: 1000 };
    saveWorkReadingProgress('admin', 123, bookmark);
    const reads = vi.spyOn(Storage.prototype, 'getItem');
    useWorkViewModePreference().setViewMode('reader');
    const { wrapper } = await mountCanonical(workDetail(items));
    expect.soft(wrapper.find('[data-test="reader-resume-banner"]').exists()).toBe(false);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
    await vi.advanceTimersByTimeAsync(750);
    window.dispatchEvent(new Event('pagehide'));
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('2 / 14');
    expect.soft(reads.mock.calls.filter(([key]) => key.startsWith('foldergram-work-reading-progress:'))).toEqual([]);
    expect.soft(getWorkReadingProgress('admin', 123)).toEqual(bookmark);
    expect(getWorkReadingProgress('anonymous', 123)).toBeNull();
    vi.mocked(fetchAuthStatus).mockResolvedValueOnce(auth.$state);
    await auth.initialize(true);
    await flushPromises();
    expect(wrapper.get('[data-test="reader-resume-banner"]').text()).toContain('10 / 14');
    await wrapper.get('[data-test="reader-resume-continue"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('10 / 14');
  });

  it('discards pending progress on a failed auth refresh and preserves the public 401 and explicit sign-out rules', async () => {
    vi.useFakeTimers();
    const auth = useAuthStore();
    const admin = { ...auth.$state, enabled: true, accessMode: 'public' as const };
    auth.applyStatus(admin);
    saveWorkReadingProgress('admin', 123, { imageId: 704, position: 4 });
    saveWorkReadingProgress('anonymous', 123, { imageId: 703, position: 3 });
    useWorkViewModePreference().setViewMode('reader');
    const { wrapper } = await mountCanonical();
    const banner = () => wrapper.get('[data-test="reader-resume-banner"]').text();
    expect(banner()).toContain('4 / 5');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
    await flushPromises();
    vi.mocked(fetchAuthStatus).mockRejectedValueOnce(new Error('status unavailable'));
    await expect(auth.initialize(true)).rejects.toThrow('status unavailable');
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(750);
    expect(getWorkReadingProgress('admin', 123)?.position).toBe(4);
    vi.mocked(fetchAuthStatus).mockResolvedValueOnce(admin);
    await auth.initialize(true);
    await flushPromises();
    expect(banner()).toContain('4 / 5');
    auth.handleUnauthorized();
    await flushPromises();
    expect(banner()).toContain('3 / 5');
    const guest = { ...auth.$state };
    auth.applyStatus(admin);
    await flushPromises();
    expect(banner()).toContain('4 / 5');
    vi.mocked(logout).mockResolvedValueOnce({ ok: true, auth: guest });
    await auth.logout();
    await flushPromises();
    expect(getWorkReadingProgress('admin', 123)).toBeNull();
    expect(banner()).toContain('3 / 5');
  });

  it.each(['continue', 'restart'])('rejects a stale %s action when status confirmation is lost', async action => {
    const auth = useAuthStore();
    const bookmark = { imageId: 704, position: 4, updatedAt: 1000 };
    saveWorkReadingProgress('admin', 123, bookmark);
    useWorkViewModePreference().setViewMode('reader');
    const { wrapper } = await mountCanonical();
    const button = wrapper.get(`[data-test="reader-resume-${action}"]`);
    const pending = action === 'continue' ? button.trigger('click') : null;
    auth.applyStatus(auth.$state, false);
    await (pending ?? button.trigger('click'));
    await flushPromises();
    expect(getWorkReadingProgress('admin', 123)).toEqual(bookmark);
    expect(window.scrollY).toBe(0);
    expect(wrapper.find('[data-test="reader-resume-banner"]').exists()).toBe(false);
  });

  it.each(['standalone', 'mismatched role', 'blocked'])('honors the bookmark owner for a %s reader', mode => {
    if (mode === 'standalone') setActivePinia(undefined);
    if (mode === 'blocked') {
      const auth = useAuthStore();
      auth.applyStatus({ ...auth.$state, enabled: true, authenticated: false, accessMode: 'password', role: 'anonymous' });
    }
    saveWorkReadingProgress('viewer', 123, { imageId: 702, position: 2 });
    saveWorkReadingProgress('anonymous', 123, { imageId: 702, position: 2 });
    const wrapper = mount(WorkReaderStream, {
      props: {
        items: [mediaItem(1), mediaItem(2)], postId: 123, readingRole: mode === 'blocked' ? 'anonymous' : 'viewer',
        volumeOnline: true, modalOpen: false, backgroundPath: '/'
      },
      global: { plugins: mode === 'standalone' ? [] : [pinia], stubs: { WorkReaderItem: true } }
    });
    const banner = wrapper.find('[data-test="reader-resume-banner"]');
    if (mode === 'standalone') expect(banner.text()).toContain('2 / 2');
    else expect(banner.exists()).toBe(false);
  });

  it('locates sparse videos by visible ordinal without starting playback, reloading or moving the saved bookmark', async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 300 }, (_, i) => mediaItem((i + 1) * 2, {
      mediaType: i === 93 || i === 279 ? 'video' : 'image'
    }));
    useWorkViewModePreference().setViewMode('reader');
    saveWorkReadingProgress('admin', 123, { imageId: items[8]!.imageId, position: 9 });
    const { wrapper } = await mountCanonical(workDetail(items));
    const requests = fetchCanonicalWorkMock.mock.calls.length;
    const toggle = wrapper.get('[data-test="reader-dock-toggle"]');
    expect(toggle.text()).toContain('Jump');
    for (const ordinal of [94, 280, 94]) {
      await toggle.trigger('click');
      const target = wrapper.get('[data-test="reader-jump-video"]');
      expect(target.text()).toContain(String(ordinal));
      await target.trigger('click');
      vi.advanceTimersByTime(700);
      await flushPromises();
      expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe(`${ordinal} / 300`);
      expect(wrapper.find(`article[data-media-id="${items[ordinal - 1]!.imageId}"] [data-test="reader-video-play"]`).exists()).toBe(true);
      expect(wrapper.findAll('article.work-reader-item').length).toBeLessThan(20);
      expect(wrapper.find('video, media-player').exists()).toBe(false);
      expect(wrapper.find('[data-test="reader-dock-panel"]').exists()).toBe(false);
    }
    expect(fetchPlaybackMock).not.toHaveBeenCalled();
    expect(fetchCanonicalWorkMock).toHaveBeenCalledTimes(requests);
    window.dispatchEvent(new Event('pagehide'));
    expect(getWorkReadingProgress('admin', 123)?.position).toBe(9);
    await wrapper.get('[data-test="reader-jump-back"]').trigger('click');
    await flushPromises();
    expect(window.scrollY).toBe(0);
    expect(wrapper.find('[data-test="reader-jump-back"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="reader-resume-banner"]').text()).toContain('9 / 300');
    await wrapper.get('[data-test="reader-resume-continue"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('9 / 300');
  });

  async function mountBottomReader(resumePosition?: number) {
    vi.useFakeTimers();
    window.innerWidth = 390;
    window.innerHeight = 844;
    const items = Array.from({ length: 14 }, (_, i) =>
      mediaItem(i + 1, i < 12 ? { width: 1000, height: 1000 } : { mediaType: 'video', width: 1920, height: 1080 })
    );
    const layout = () => buildReaderLayout(items, window.innerWidth, window.innerHeight);
    const maxTop = () => layout().totalHeight + 100 - window.innerHeight;
    vi.spyOn(document.documentElement, 'scrollHeight', 'get').mockImplementation(() => maxTop() + window.innerHeight);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockImplementation(() => window.innerHeight);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -window.scrollY, window.innerWidth, 0));
    vi.spyOn(window, 'scrollTo').mockImplementation((options?: ScrollToOptions | number, y?: number) => {
      window.scrollY = Math.min(maxTop(), typeof options === 'number' ? y ?? 0 : options?.top ?? 0);
    });
    if (resumePosition) {
      saveWorkReadingProgress('admin', 123, { imageId: items[resumePosition - 1]!.imageId, position: resumePosition });
    }
    useWorkViewModePreference().setViewMode('reader');
    const { wrapper } = await mountCanonical(workDetail(items));
    const counter = () => wrapper.get('[data-test="reader-progress-counter"]').text();
    async function settle() {
      await flushPromises();
      await vi.advanceTimersByTimeAsync(750);
    }
    return { layout, maxTop, wrapper, counter, settle };
  }

  it.each(['rotate', 'same-position scroll'])('keeps distinct video targets at a shared bottom clamp through %s', async scenario => {
    const { layout, maxTop, wrapper, counter, settle } = await mountBottomReader();
    async function jumpToVideo(ordinal: number) {
      window.dispatchEvent(new Event('pointerdown'));
      await wrapper.get('[data-test="reader-dock-toggle"]').trigger('click');
      const jump = wrapper.get('[data-test="reader-jump-video"]');
      expect(jump.text()).toContain(String(ordinal));
      await jump.trigger('click');
      await settle();
      expect(window.scrollY).toBe(maxTop());
      expect(counter()).toBe(`${ordinal} / 14`);
    }
    async function checkLanding(ordinal: number) {
      if (scenario === 'rotate') {
        for (const [width, height] of [[844, 390], [390, 844]] as const) {
          window.innerWidth = width;
          window.innerHeight = height;
          window.dispatchEvent(new Event('resize'));
          await settle();
          expect(counter()).toBe(`${ordinal} / 14`);
          expect(window.scrollY).toBe(Math.min(maxTop(), layout().offsets[ordinal - 1]!));
        }
      } else {
        window.dispatchEvent(new Event('scroll'));
        window.dispatchEvent(new Event('pagehide'));
        await settle();
        expect(counter()).toBe(`${ordinal} / 14`);
      }
    }
    const origin = layout().offsets[1]! + 97;
    window.scrollY = origin;
    window.dispatchEvent(new Event('scroll'));
    await settle();
    expect(getWorkReadingProgress('admin', 123)?.position).toBe(2);
    await jumpToVideo(13);
    await checkLanding(13);
    await jumpToVideo(14);
    await jumpToVideo(13);
    expect(fetchPlaybackMock).not.toHaveBeenCalled();
    expect(getWorkReadingProgress('admin', 123)?.position).toBe(2);
    await wrapper.get('[data-test="reader-jump-back"]').trigger('click');
    await settle();
    expect(window.scrollY).toBe(origin);
    expect(counter()).toBe('2 / 14');
    await jumpToVideo(13);
    for (const [key, ordinal] of [['j', 14], ['k', 13]] as const) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key }));
      await settle();
      expect(getWorkReadingProgress('admin', 123)?.position).toBe(ordinal);
      await checkLanding(ordinal);
      expect(getWorkReadingProgress('admin', 123)?.position).toBe(ordinal);
    }
    await jumpToVideo(14);
    expect(getWorkReadingProgress('admin', 123)?.position).toBe(13);
    window.dispatchEvent(new Event('touchstart'));
    // Accumulated motion must release the jump even on one-pixel scroll frames.
    for (let frame = 0; frame < 3; frame++) {
      window.scrollY -= 1;
      window.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(32);
    }
    expect(counter()).toBe('12 / 14');
    window.scrollY = layout().offsets[5]!;
    window.dispatchEvent(new Event('scroll'));
    await settle();
    expect(counter()).toBe('6 / 14');
    expect(getWorkReadingProgress('admin', 123)?.position).toBe(6);
  });

  it.each(['before scroll', 'before animation frame', 'near bottom'])('keeps a manual scroll away from a resumed tail when resize arrives %s', async order => {
    const { wrapper, layout, counter, settle } = await mountBottomReader(14);
    await wrapper.get('[data-test="reader-resume-continue"]').trigger('click');
    await settle();
    expect(counter()).toBe('14 / 14');

    const destination = order === 'near bottom' ? window.scrollY - 10 : layout().offsets[5]! + 75;
    const position = order === 'near bottom' ? 12 : 6;
    window.dispatchEvent(new Event('wheel'));
    window.scrollY = destination;
    if (order !== 'before scroll') window.dispatchEvent(new Event('scroll'));
    window.innerHeight = 760;
    window.dispatchEvent(new Event('resize'));
    if (order === 'before scroll') window.dispatchEvent(new Event('scroll'));
    await settle();

    expect(window.scrollY).toBeCloseTo(destination, 0);
    expect(counter()).toBe(`${position} / 14`);
    expect(getWorkReadingProgress('admin', 123)?.position).toBe(position);
  });

  it('keeps the resumed tail when the viewport itself clamps the scroll position', async () => {
    const { wrapper, counter, maxTop, settle } = await mountBottomReader(14);
    await wrapper.get('[data-test="reader-resume-continue"]').trigger('click');
    await settle();
    // Even after input, a viewport clamp is not a scroll away from the bottom.
    window.dispatchEvent(new Event('wheel'));
    window.innerHeight = 980;
    window.scrollY = maxTop();
    window.dispatchEvent(new Event('resize'));
    await settle();
    expect(counter()).toBe('14 / 14');
    expect(window.scrollY).toBe(maxTop());
    expect(getWorkReadingProgress('admin', 123)?.position).toBe(14);
  });

  it('does not save a temporary jump when layout moves the page without reader input', async () => {
    const { wrapper, counter, settle } = await mountBottomReader(14);
    await wrapper.get('[data-test="reader-resume-continue"]').trigger('click');
    await settle();
    await wrapper.get('[data-test="reader-dock-toggle"]').trigger('click');
    await wrapper.get('[data-test="reader-jump-input"]').setValue('3');
    await wrapper.get('[data-test="reader-jump-form"]').trigger('submit');
    await settle();
    window.scrollY += 2;
    window.innerHeight = 760;
    window.dispatchEvent(new Event('resize'));
    await settle();
    expect(counter()).toBe('3 / 14');
    expect(getWorkReadingProgress('admin', 123)?.position).toBe(14);
  });

  it.each(['rotate', 'same viewport', 'scrolled away', 'successive jumps', 'penultimate'])(
    'returns to a resumed item at the bottom after a temporary jump (%s)', async scenario => {
      const resumed = scenario === 'penultimate' ? 13 : 14;
      const { layout, maxTop, wrapper, counter, settle } = await mountBottomReader(resumed);
      await wrapper.get('[data-test="reader-resume-continue"]').trigger('click');
      window.dispatchEvent(new Event('scroll'));
      await settle();
      expect(window.scrollY).toBe(maxTop());
      expect(counter()).toBe(`${resumed} / 14`);

      const scrolled = scenario === 'scrolled away';
      const origin = scrolled ? 6 : resumed;
      const height = layout().heights[origin - 1]!;
      if (scrolled) {
        window.dispatchEvent(new Event('wheel'));
        window.scrollY = layout().offsets[origin - 1]! + 75;
        window.dispatchEvent(new Event('scroll'));
        await settle();
      }
      for (const target of scenario === 'successive jumps' ? [3, 7, 5] : [3]) {
        window.dispatchEvent(new Event('pointerdown'));
        await wrapper.get('[data-test="reader-dock-toggle"]').trigger('click');
        await wrapper.get('[data-test="reader-jump-input"]').setValue(String(target));
        await wrapper.get('[data-test="reader-jump-form"]').trigger('submit');
        await settle();
        expect(counter()).toBe(`${target} / 14`);
        expect(wrapper.get('[data-test="reader-jump-back"]').attributes('aria-label')).toContain(String(origin));
      }
      if (scenario !== 'same viewport') {
        window.innerWidth = 844;
        window.innerHeight = 390;
        window.dispatchEvent(new Event('resize'));
        await settle();
      }
      await wrapper.get('[data-test="reader-jump-back"]').trigger('click');
      window.dispatchEvent(new Event('scroll'));
      await settle();
      const offset = layout().offsets[origin - 1]!;
      const within = scrolled ? Math.round(75 * layout().heights[origin - 1]! / height) : 0;
      expect(window.scrollY).toBe(Math.min(maxTop(), offset + within));
      expect(counter()).toBe(`${origin} / 14`);
      expect(getWorkReadingProgress('admin', 123)?.position).toBe(origin);
      expect(fetchPlaybackMock).not.toHaveBeenCalled();
    }
  );

  it('bounds typed jumps, yields keyboard input and restores the reading anchor without losing pending progress', async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 2743 }, (_, i) => mediaItem(i + 1, { width: 1000, height: 1000 }));
    useWorkViewModePreference().setViewMode('reader');
    const { wrapper } = await mountCanonical(workDetail(items));
    vi.spyOn(wrapper.get('.work-reader__column').element, 'getBoundingClientRect')
      .mockImplementation(() => new DOMRect(0, -window.scrollY, 1120, 10000));
    window.scrollY = 25 * 712 + 120;
    window.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(32);
    await flushPromises();
    const toggle = wrapper.get('[data-test="reader-dock-toggle"]');
    await toggle.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="reader-jump-video"]').exists()).toBe(false);
    const input = wrapper.get('[data-test="reader-jump-input"]');
    expect(document.activeElement).toBe(input.element);
    await input.trigger('keydown', { key: 'j' });
    for (const invalid of ['0', '1.9', '-5', '1e2', '2744', '']) {
      await input.setValue(invalid);
      expect(wrapper.get('[data-test="reader-jump-submit"]').attributes('disabled')).toBeDefined();
      expect(input.attributes('aria-invalid')).toBe(String(invalid !== ''));
      expect(wrapper.find('[data-test="reader-jump-form"] [role="alert"]').exists()).toBe(invalid !== '');
      await wrapper.get('[data-test="reader-jump-form"]').trigger('submit');
      expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('26 / 2743');
    }
    await input.trigger('keydown', { key: 'Escape' });
    expect(document.activeElement).toBe(toggle.element);
    expect(wrapper.find('[data-test="reader-jump-input"]').exists()).toBe(false);
    await toggle.trigger('click');
    await wrapper.get('[data-test="reader-jump-input"]').setValue('2743');
    await wrapper.get('[data-test="reader-jump-form"]').trigger('submit');
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('2743 / 2743');
    expect(document.activeElement).toBe(toggle.element);
    vi.advanceTimersByTime(600);
    expect(getWorkReadingProgress('admin', 123)?.position).toBe(26);
    window.innerHeight = 1000;
    window.dispatchEvent(new Event('resize'));
    await flushPromises();
    await wrapper.get('[data-test="reader-jump-back"]').trigger('click');
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('26 / 2743');
    expect(window.scrollY).toBe(25 * (870 + 16) + 150);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
    await flushPromises();
    vi.advanceTimersByTime(500);
    expect(getWorkReadingProgress('admin', 123)?.position).toBe(27);
  });

  it('returns to the exact scroll position when the counter already looks ahead to the next image', async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 12 }, (_, i) => mediaItem(i + 1, {
      width: 1000, height: 1000, mediaType: i === 11 ? 'video' : 'image'
    }));
    useWorkViewModePreference().setViewMode('reader');
    const { wrapper } = await mountCanonical(workDetail(items));
    // The first slot ends at 696 px. The existing counter uses 80 px of lookahead.
    window.scrollY = 660;
    window.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(32);
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('2 / 12');
    await wrapper.get('[data-test="reader-dock-toggle"]').trigger('click');
    await wrapper.get('[data-test="reader-jump-video"]').trigger('click');
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('12 / 12');
    await wrapper.get('[data-test="reader-jump-back"]').trigger('click');
    expect(window.scrollY).toBe(660);
  });

  it('discards the transient jump, input and return point when the reader identity changes', async () => {
    vi.useFakeTimers();
    window.innerWidth = 390;
    window.innerHeight = 844;
    // Both items already fit on screen. Clearing a clamped jump must not save
    // the previous reader's physical top item to the incoming identity.
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const items = [mediaItem(1, { width: 390, height: 390 }), mediaItem(2, { mediaType: 'video', width: 1920, height: 1080 })];
    const router = galleryTestRouter();
    const wrapper = mount(WorkReaderStream, {
      attachTo: document.body,
      props: { items, postId: 123, readingRole: 'admin', volumeOnline: true, modalOpen: false, backgroundPath: '/' },
      global: { plugins: [pinia, router] }
    });
    for (const change of [{ readingRole: 'anonymous' as const }, { postId: 124 }]) {
      await wrapper.get('[data-test="reader-dock-toggle"]').trigger('click');
      await wrapper.get('[data-test="reader-jump-video"]').trigger('click');
      await vi.advanceTimersByTimeAsync(750);
      expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('2 / 2');
      expect(wrapper.find('[data-test="reader-jump-back"]').exists()).toBe(true);
      await wrapper.get('[data-test="reader-dock-toggle"]').trigger('click');
      await wrapper.get('[data-test="reader-jump-input"]').setValue('2');
      window.dispatchEvent(new Event('scroll'));
      useAuthStore().$patch({ enabled: true, authenticated: false, role: 'anonymous', accessMode: 'public' });
      await wrapper.setProps(change);
      window.dispatchEvent(new Event('pagehide'));
      await vi.advanceTimersByTimeAsync(750);
      expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('1 / 2');
      expect(wrapper.find('[data-test="reader-jump-back"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="reader-jump-input"]').exists()).toBe(false);
      expect(getWorkReadingProgress('anonymous', change.postId ?? 123)).toBeNull();
    }
    await wrapper.setProps({ items: [mediaItem(1)] });
    await wrapper.get('[data-test="reader-dock-toggle"]').trigger('click');
    expect(wrapper.find('[data-test="reader-jump-form"]').exists()).toBe(false);
    expect(getWorkReadingProgress('anonymous', 123)).toBeNull();
  });

  it('freezes virtualization and reading-progress writes when App.vue locks body scroll (scrollY -> 0) and supports resume banner with deleted-item fallback', async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 30 }, (_, i) =>
      mediaItem(i + 1, { imageId: 1001 + i, width: 1000, height: 1000 })
    );
    // Saved imageId 99999 was deleted, so resume falls back smoothly to position 12 (index 11).
    saveWorkReadingProgress('admin', 123, { imageId: 99999, position: 12, updatedAt: Date.now() });
    useWorkViewModePreference().setViewMode('reader');

    const { wrapper, router } = await mountCanonical(workDetail(items));
    expect(wrapper.find('[data-test="reader-resume-banner"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="reader-resume-banner"]').text()).toContain('12 / 30');

    // Waiting >400ms at top with banner open MUST NOT overwrite saved progress back to position 1.
    vi.advanceTimersByTime(500);
    expect(getWorkReadingProgress('admin', 123)?.position).toBe(12);

    // Click "Continue reading" -> jumps to item 12 and hides banner.
    await wrapper.get('[data-test="reader-resume-continue"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="reader-resume-banner"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('12 / 30');

    // Simulate App.vue modal lock dropping window.scrollY to 0 while PostView opens.
    document.body.style.position = 'fixed';
    window.scrollY = 0;
    await router.push({
      name: 'canonical-work-gallery',
      params: { creatorId: '166', postId: '123' },
      query: { returnTo: '/library/166?loaded=2', media: '1012' }
    });
    window.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(600);
    await flushPromises();

    // Counter stays frozen at 12 / 30 and saved progress is NOT corrupted to 1.
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('12 / 30');
    expect(getWorkReadingProgress('admin', 123)?.position).toBe(12);
  });

  it('yields J/K shortcuts to focused VideoMediaPlayer, saves J navigation progress, and preserves legacy physical work route modal background', async () => {
    vi.useFakeTimers();
    const items = [
      mediaItem(1, { imageId: 601, width: 1000, height: 1000 }),
      mediaItem(2, { imageId: 602, width: 1000, height: 1000 }),
      mediaItem(3, { imageId: 603, width: 1000, height: 1000 })
    ];
    useWorkViewModePreference().setViewMode('reader');
    fetchMock.mockResolvedValueOnce(workDetail(items));

    const router = galleryTestRouter();
    await router.push('/f/creator/works/123');
    const wrapper = mount(WorkGalleryView, {
      attachTo: document.body,
      props: { postId: '123', slug: 'creator' },
      global: { plugins: [pinia, router] }
    });
    await flushPromises();

    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('1 / 3');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('2 / 3');
    vi.advanceTimersByTime(450);
    expect(getWorkReadingProgress('admin', 123)).toMatchObject({ imageId: 602, position: 2 });

    // A 'k' keydown originating inside .video-media-player must NOT scroll back to item 1.
    const playerTrap = document.createElement('div');
    playerTrap.className = 'video-media-player';
    document.body.appendChild(playerTrap);
    playerTrap.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('2 / 3');
    playerTrap.remove();

    // Legacy physical route lightbox button sets imageModalBackgroundPath and pushes /post/123?media=602&context=work.
    await wrapper.get('article[data-media-id="602"] [data-test="reader-open-lightbox"]').trigger('click');
    await flushPromises();
    expect(useAppStore().imageModalBackgroundPath).toBe('/f/creator/works/123');
    expect(router.currentRoute.value.name).toBe('image');
    expect(router.currentRoute.value.query).toMatchObject({ media: '602', context: 'work' });
  });

  it.each([1, 2])('lands on the image top when pressing J %i time(s) with a resume banner', async (count) => {
    const items = Array.from({ length: 10 }, (_, i) =>
      mediaItem(i + 1, { imageId: 1101 + i, width: 1000, height: 1000 })
    );
    saveWorkReadingProgress('admin', 123, { imageId: 1105, position: 5, updatedAt: Date.now() });
    useWorkViewModePreference().setViewMode('reader');
    const rect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (!this.classList.contains('work-reader__column')) return rect.call(this);
      const top = document.querySelector('[data-test="reader-resume-banner"]') ? 170 : 100;
      return new DOMRect(0, top - window.scrollY, 860, 10000);
    });
    const { wrapper } = await mountCanonical(workDetail(items));
    expect(wrapper.find('[data-test="reader-resume-banner"]').exists()).toBe(true);

    for (let i = 0; i < count; i++) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', cancelable: true }));
    }
    await flushPromises();
    expect(wrapper.find('[data-test="reader-resume-banner"]').exists()).toBe(false);
    expect(window.scrollTo).toHaveBeenLastCalledWith({ top: 100 + 712 * count, behavior: 'auto' });
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe(`${count + 1} / 10`);
  });

  it('re-measures containerTop after resume banner unmounts with auto jump and handles rapid double-J under async intermediate scroll frames (P1-1)', async () => {
    const items = Array.from({ length: 10 }, (_, i) =>
      mediaItem(i + 1, { imageId: 1101 + i, width: 1000, height: 1000 })
    );
    saveWorkReadingProgress('admin', 123, { imageId: 1105, position: 5, updatedAt: Date.now() });
    useWorkViewModePreference().setViewMode('reader');

    const scrollCalls: ScrollToOptions[] = [];
    vi.spyOn(window, 'scrollTo').mockImplementation((optionsOrX?: ScrollToOptions | number) => {
      if (optionsOrX && typeof optionsOrX === 'object') {
        scrollCalls.push({ ...optionsOrX });
      }
      // Deliberately DO NOT mutate window.scrollY synchronously (simulating real async browser scroll).
    });

    // Simulate containerTop shifting up by 70px once the resume banner unmounts (170 -> 100).
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('work-reader__column')) {
        const bannerPresent = Boolean(document.querySelector('[data-test="reader-resume-banner"]'));
        const top = (bannerPresent ? 170 : 100) - window.scrollY;
        return {
          x: 0,
          y: top,
          top,
          bottom: top + 10000,
          left: 0,
          right: 860,
          width: 860,
          height: 10000,
          toJSON: () => ({})
        } as DOMRect;
      }
      return origGetRect.call(this);
    });

    const { wrapper } = await mountCanonical(workDetail(items));
    expect(wrapper.find('[data-test="reader-resume-banner"]').exists()).toBe(true);

    // 1. Continue reading waits for banner unmount, re-measures containerTop=100, and jumps with behavior='auto'.
    await wrapper.get('[data-test="reader-resume-continue"]').trigger('click');
    await flushPromises();

    // In default fit mode at viewportHeight=800: 1000x1000 square caps at 800 * 0.87 = 696px;
    // stride = 696 + 16 gap = 712; 4 items = 2848; containerTop after banner removal = 100 -> 2948.
    const resumeCall = scrollCalls.at(-1);
    expect(resumeCall).toEqual({ top: 2948, behavior: 'auto' });
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('5 / 10');

    // Simulate landing at top, then press J twice rapidly with an intermediate low-scrollY frame in between.
    window.scrollY = 100;
    window.dispatchEvent(new Event('wheel'));
    window.dispatchEvent(new Event('scroll'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('1 / 10');

    scrollCalls.length = 0;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await flushPromises();
    expect(scrollCalls[0]).toEqual({ top: 100 + 712, behavior: 'auto' });
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('2 / 10');

    // Async browser fires an intermediate scroll event at a stale low scrollY (140px) before landing.
    window.scrollY = 140;
    window.dispatchEvent(new Event('scroll'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    await flushPromises();
    // Counter MUST NOT bounce back to 1 / 10.
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('2 / 10');

    // Rapid second J advances accurately to item 3 (not repeating item 2).
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await flushPromises();
    expect(scrollCalls[1]).toEqual({ top: 100 + 2 * 712, behavior: 'auto' });
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('3 / 10');
  });

  it('unmounts active inline video and blocks J/K shortcuts when WorkRemovalDialog or AdminUnlockDialog opens (P2-1)', async () => {
    const authStore = useAuthStore();
    authStore.$patch({
      enabled: true,
      authenticated: true,
      role: 'admin',
      capabilities: {
        ...authStore.capabilities,
        canDeleteMedia: true,
        canUseSharedLikes: true,
        canUseSharedCollections: true
      }
    });
    const items = [
      mediaItem(1, { imageId: 1201, mediaType: 'video', width: 1080, height: 1920, durationMs: 15000, previewUrl: '/previews/1201.mp4' }),
      mediaItem(2, { imageId: 1202, width: 1000, height: 1000 }),
      mediaItem(3, { imageId: 1203, width: 1000, height: 1000 })
    ];
    useWorkViewModePreference().setViewMode('reader');

    fetchCanonicalWorkMock.mockResolvedValueOnce({ ...workDetail(items), canonicalWorkId: 88 });
    const router = galleryTestRouter();
    await router.push({
      name: 'canonical-work-gallery',
      params: { creatorId: '166', postId: '123' },
      query: { returnTo: '/library/166?loaded=2' }
    });
    const wrapper = mount(WorkGalleryView, {
      attachTo: document.body,
      props: { creatorId: '166', postId: '123' },
      global: {
        plugins: [pinia, router],
        stubs: {
          WorkRemovalDialog: { template: '<div data-test="work-removal-dialog-stub" />' }
        }
      }
    });
    await flushPromises();

    // Activate inline video.
    await wrapper.get('article[data-media-id="1201"] [data-test="reader-video-play"]').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('[data-test="reader-video-player-host"]')).toHaveLength(1);

    // Open WorkRemovalDialog from header menu -> active inline video immediately unmounts & J shortcut is ignored.
    await wrapper.get('[data-test="work-gallery-more"]').trigger('click');
    await wrapper.get('[data-test="work-gallery-trash-work"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="work-removal-dialog-stub"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-test="reader-video-player-host"]')).toHaveLength(0);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('1 / 3');
  });

  it('G07: anchors reading position on 300-item & 2,743-item viewport resize/rotation without corrupting bookmark', async () => {
    vi.useFakeTimers();
    window.innerWidth = 1280;
    window.innerHeight = 930;

    // 1. 300 vertical 1200x1800 photos in fit mode: jump to item #100, resize height 930 -> 720 -> 600 -> 930
    const items300 = Array.from({ length: 300 }, (_, i) =>
      mediaItem(i + 1, { imageId: 20_000 + i, width: 1200, height: 1800 })
    );
    saveWorkReadingProgress('admin', 123, { imageId: 20_099, position: 100, updatedAt: Date.now() });
    useWorkViewModePreference().setViewMode('reader');

    const { wrapper } = await mountCanonical(workDetail(items300));
    await wrapper.get('[data-test="reader-resume-continue"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('100 / 300');
    expect(wrapper.find('article.work-reader-item[data-media-id="20099"]').exists()).toBe(true);

    // Scroll 35% into item #100 (slot height 809 at 930px viewport)
    const beforeScrollY = window.scrollY;
    window.scrollY = beforeScrollY + 283;
    window.dispatchEvent(new Event('wheel'));
    window.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(32);
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('100 / 300');

    // Drag-resize viewport height 930 -> 720 -> 600 -> 930 (both shrinking and expanding!)
    window.innerHeight = 720;
    window.dispatchEvent(new Event('resize'));
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('100 / 300');
    expect(wrapper.find('article.work-reader-item[data-media-id="20099"]').exists()).toBe(true);

    window.innerHeight = 600;
    window.dispatchEvent(new Event('resize'));
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('100 / 300');
    expect(wrapper.find('article.work-reader-item[data-media-id="20099"]').exists()).toBe(true);

    window.innerHeight = 930;
    window.dispatchEvent(new Event('resize'));
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('100 / 300');
    expect(wrapper.find('article.work-reader-item[data-media-id="20099"]').exists()).toBe(true);

    // Even after settle + debounce window, bookmark stays locked on exact mediaId 20099 / position 100
    vi.advanceTimersByTime(800);
    await flushPromises();
    expect(getWorkReadingProgress('admin', 123)).toMatchObject({ imageId: 20_099, position: 100 });
    wrapper.unmount();

    // 2. 2,743-item set: rotation 1280x930 -> 720x1280 -> 1280x680 with real column width change stays locked on item #1500
    window.innerWidth = 1280;
    window.innerHeight = 930;
    window.scrollY = 0;
    const items2743 = Array.from({ length: 2743 }, (_, i) =>
      mediaItem(i + 1, { imageId: 30_000 + i, width: 1200, height: 1800 })
    );
    saveWorkReadingProgress('admin', 123, { imageId: 31_499, position: 1500, updatedAt: Date.now() });
    const { wrapper: bigWrapper } = await mountCanonical(workDetail(items2743));
    await bigWrapper.get('[data-test="reader-resume-continue"]').trigger('click');
    await flushPromises();
    expect(bigWrapper.get('[data-test="reader-progress-counter"]').text()).toBe('1500 / 2743');

    window.innerWidth = 720;
    window.innerHeight = 1280;
    window.dispatchEvent(new Event('resize'));
    await flushPromises();
    expect(bigWrapper.get('[data-test="reader-progress-counter"]').text()).toBe('1500 / 2743');
    expect(bigWrapper.find('article.work-reader-item[data-media-id="31499"]').exists()).toBe(true);

    window.innerWidth = 1280;
    window.innerHeight = 680;
    window.dispatchEvent(new Event('resize'));
    await flushPromises();
    expect(bigWrapper.get('[data-test="reader-progress-counter"]').text()).toBe('1500 / 2743');
    expect(getWorkReadingProgress('admin', 123)).toMatchObject({ imageId: 31_499, position: 1500 });
    bigWrapper.unmount();
  });

  it('G07 (P1-1 / P1/P2-4 / P2-2): defeats browser DOM-height clamping on fit -> wide expansion, handles ResizeObserver containerTop shifts, and preserves anchor across rotation while lightbox is open', async () => {
    vi.useFakeTimers();
    expect(readerStreamSource).toContain('overflow-anchor: none;');

    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: ResizeObserverCallback) {
          resizeCallbacks.push(cb);
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      }
    );

    window.innerWidth = 1280;
    window.innerHeight = 800;

    let headerOffsetTop = 0;
    const realRect = (topOffset: number) => ({
      top: topOffset - window.scrollY,
      bottom: topOffset - window.scrollY,
      left: 0,
      right: Math.min(1200, window.innerWidth),
      width: Math.min(1200, window.innerWidth),
      height: 0,
      x: 0,
      y: topOffset - window.scrollY,
      toJSON: () => ({})
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => realRect(headerOffsetTop));

    // Simulate real browser scrollTo clamping to the currently flushed DOM column height!
    const computeFlushedMaxScrollY = (): number => {
      const col = document.querySelector('.work-reader__column') as HTMLElement | null;
      if (!col) return 0;
      const padTop = Number.parseFloat(col.style.paddingTop || '0') || 0;
      const padBottom = Number.parseFloat(col.style.paddingBottom || '0') || 0;
      const renderedItemsHeight = Array.from(col.querySelectorAll('article.work-reader-item')).reduce(
        (sum, el) => sum + (Number.parseFloat((el as HTMLElement).style.height || '0') || 0) + 16,
        0
      );
      return Math.max(0, Math.round(headerOffsetTop + padTop + renderedItemsHeight + padBottom - window.innerHeight));
    };
    vi.spyOn(window, 'scrollTo').mockImplementation((optionsOrX?: ScrollToOptions | number, y?: number) => {
      const requested = typeof optionsOrX === 'number' ? (y ?? 0) : (optionsOrX?.top ?? 0);
      const maxScroll = computeFlushedMaxScrollY();
      window.scrollY = Math.max(0, Math.min(requested, maxScroll));
    });

    const items300 = Array.from({ length: 300 }, (_, i) =>
      mediaItem(i + 1, { imageId: 50_000 + i, width: 1200, height: 1800 })
    );
    saveWorkReadingProgress('admin', 123, { imageId: 50_249, position: 250, updatedAt: Date.now() });
    useWorkViewModePreference().setViewMode('reader');

    const { wrapper } = await mountCanonical(workDetail(items300));
    await wrapper.get('[data-test="reader-resume-continue"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('250 / 300');
    const preExpandMaxScroll = computeFlushedMaxScrollY();

    // Switch fit -> wide: new offset for #250 (~452,184px) vastly exceeds old fit DOM maxScroll (~213,000px).
    // Pre-flush scrollTo is clamped to preExpandMaxScroll, and post-nextTick re-scroll must land cleanly on #250!
    await wrapper.get('[data-test="reader-dock-toggle"]').trigger('click');
    await wrapper.get('[data-test="reader-width-wide"]').trigger('click');
    await flushPromises();
    expect(window.scrollY).toBeGreaterThan(preExpandMaxScroll);
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('250 / 300');
    expect(wrapper.find('article.work-reader-item[data-media-id="50249"]').exists()).toBe(true);

    // P2-2: ResizeObserver fires with unchanged dimensions while header wrapping shifted containerTop by +120px
    const scrollBeforeHeaderShift = window.scrollY;
    headerOffsetTop = 120;
    resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
    await flushPromises();
    expect(window.scrollY).toBe(scrollBeforeHeaderShift + 120);
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('250 / 300');

    // P1/P2-4: Open lightbox at #250, rotate viewport while modal is open (body fixed, scrollY=0), then close lightbox
    vi.advanceTimersByTime(300);
    await flushPromises();
    const { router } = { router: wrapper.vm.$router };
    await wrapper.get('article[data-media-id="50249"] [data-test="reader-open-lightbox"]').trigger('click');
    const savedPreModalScroll = window.scrollY;
    document.body.style.position = 'fixed';
    window.scrollY = 0;
    await router.push({
      name: 'canonical-work-gallery',
      params: { creatorId: '166', postId: '123' },
      query: { returnTo: '/library/166?loaded=2', media: '50249' }
    });
    await flushPromises();

    // Rotate viewport while modal is open
    window.innerWidth = 720;
    window.innerHeight = 1280;
    window.dispatchEvent(new Event('resize'));
    await flushPromises();

    // Close lightbox -> App.vue unlocks body and restores old scrollY -> WorkReaderStream must re-anchor to #250!
    document.body.style.position = '';
    window.scrollY = savedPreModalScroll;
    await router.push({
      name: 'canonical-work-gallery',
      params: { creatorId: '166', postId: '123' },
      query: { returnTo: '/library/166?loaded=2' }
    });
    vi.advanceTimersByTime(32);
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('250 / 300');
    expect(wrapper.find('article.work-reader-item[data-media-id="50249"]').exists()).toBe(true);
    vi.advanceTimersByTime(800);
    await flushPromises();
    expect(getWorkReadingProgress('admin', 123)).toMatchObject({ imageId: 50_249, position: 250 });
    wrapper.unmount();
  });

  it('G07 (P1-2 / P1-3 / P2-1 / P2-3): preserves pending progress across resize/resume-J/pagehide/visibilitychange/unmount-raf and never resurrects cleared logout progress', async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 30 }, (_, i) =>
      mediaItem(i + 1, { imageId: 40_001 + i, width: 1000, height: 1000 })
    );
    useWorkViewModePreference().setViewMode('reader');

    // 1. P1-2(a): Scroll/J (<400ms) -> trigger resize -> after settle + debounce, pending progress MUST auto-save!
    const { wrapper } = await mountCanonical(workDetail(items));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('4 / 30');
    vi.advanceTimersByTime(50);
    expect(getWorkReadingProgress('admin', 123)).toBeNull();

    // Trigger resize before 400ms debounce fires
    window.innerHeight = 680;
    window.dispatchEvent(new Event('resize'));
    await flushPromises();
    // Advance past RESIZE_ANCHOR_SETTLE_MS (260ms) + PROGRESS_SAVE_DEBOUNCE_MS (400ms)
    vi.advanceTimersByTime(700);
    await flushPromises();
    expect(getWorkReadingProgress('admin', 123)).toMatchObject({ imageId: 40_004, position: 4 });

    // Switch to grid and back to reader so resume banner appears at #4
    await wrapper.get('[data-test="work-view-mode-grid"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="work-view-mode-reader"]').trigger('click');
    await flushPromises();

    // 2. P1-2(b): Click Continue -> immediately (<250ms!) press J -> immediately switch to grid -> MUST save #5!
    await wrapper.get('[data-test="reader-resume-continue"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('4 / 30');
    vi.advanceTimersByTime(20);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('5 / 30');
    vi.advanceTimersByTime(20);
    await wrapper.get('[data-test="work-view-mode-grid"]').trigger('click');
    await flushPromises();
    expect(getWorkReadingProgress('admin', 123)).toMatchObject({ imageId: 40_005, position: 5 });

    // 3. Re-enter reader, test pagehide & visibilitychange(hidden) + Space clearing resize anchor
    await wrapper.get('[data-test="work-view-mode-reader"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="reader-resume-continue"]').trigger('click');
    await flushPromises();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('6 / 30');
    vi.advanceTimersByTime(30);
    window.dispatchEvent(new Event('pagehide'));
    expect(getWorkReadingProgress('admin', 123)).toMatchObject({ imageId: 40_006, position: 6 });

    // Space clears active resize anchor so user scroll isn't pulled back
    window.innerHeight = 620;
    window.dispatchEvent(new Event('resize'));
    await flushPromises();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await flushPromises();
    expect(wrapper.get('[data-test="reader-progress-counter"]').text()).toBe('7 / 30');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(getWorkReadingProgress('admin', 123)).toMatchObject({ imageId: 40_007, position: 7 });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });

    // 4. Unmount with unread scrollFrame !== 0 reads latest window.scrollY synchronously before flush
    vi.advanceTimersByTime(300);
    window.scrollY = window.scrollY + 1200;
    window.dispatchEvent(new Event('scroll')); // schedules rAF without advancing timers
    await wrapper.get('[data-test="work-view-mode-grid"]').trigger('click');
    await flushPromises();
    expect((getWorkReadingProgress('admin', 123)?.position ?? 0)).toBeGreaterThan(7);

    // 5. P1-3 (non-vacuous!): genuine pending admin progress (hasPendingProgressSave === true, modalOpen === false, <400ms)
    //    followed by explicit logout clearing admin progress + unmount MUST NOT resurrect admin OR pollute anonymous!
    await wrapper.get('[data-test="work-view-mode-reader"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="reader-resume-continue"]').trigger('click');
    await flushPromises();
    const positionBeforeLogoutScroll = getWorkReadingProgress('admin', 123)!.position;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await flushPromises();
    vi.advanceTimersByTime(30);
    // Confirm the new J move is STILL pending (not yet saved to localStorage -> hasPendingProgressSave === true!)
    expect(getWorkReadingProgress('admin', 123)!.position).toBe(positionBeforeLogoutScroll);

    // Explicit logout: clears admin reading progress and switches role to anonymous while reader is still mounted
    window.localStorage.removeItem('foldergram-work-reading-progress:v1:admin');
    const authStore = useAuthStore();
    authStore.$patch({
      enabled: true,
      authenticated: false,
      role: 'anonymous',
      accessMode: 'public'
    });
    // Unmount WITHOUT flushing via modal/grid beforehand -> exercises pending.role !== currentActiveRole() guard!
    wrapper.unmount();
    expect(getWorkReadingProgress('admin', 123)).toBeNull();
    expect(getWorkReadingProgress('anonymous', 123)).toBeNull();
  });
});
