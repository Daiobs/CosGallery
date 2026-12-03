import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

import { useAppStore } from '../stores/app';
import type { ReelItem, FolderSummary } from '../types/api';
import ReelPlayerCard from './ReelPlayerCard.vue';
import { fetchReelPlayback } from '../api/gallery';
import type { ReelPlayback } from '../types/api';

vi.mock('vidstack/bundle', () => ({}));
vi.mock('../api/gallery', () => ({ fetchReelPlayback: vi.fn() }));
enableAutoUnmount(afterEach);

let nextPlayFailures = 0;
let nextPlayError: Error = new DOMException('Autoplay blocked', 'NotAllowedError');
let autoReady = true;

class FakeMediaPlayerElement extends HTMLElement {
  muted = true;
  paused = true;
  playCallCount = 0;
  pauseCallCount = 0;
  private selectedSource: unknown = null;
  ready = false;
  get src() { return this.selectedSource; }
  set src(value: unknown) {
    this.selectedSource = value;
    this.ready = false;
    if (value && autoReady) queueMicrotask(() => {
      if (this.selectedSource !== value) return;
      this.ready = true;
      this.dispatchEvent(new Event('can-play'));
    });
  }
  get state() { return { source: this.src || { src: '' }, canPlay: this.ready }; }

  async play() {
    this.playCallCount += 1;
    if (!this.ready) throw new Error('[vidstack] media is not ready - wait for can-play');

    if (nextPlayFailures > 0) {
      nextPlayFailures -= 1;
      this.paused = true;
      throw nextPlayError;
    }

    this.paused = false;
  }

  async pause() {
    this.pauseCallCount += 1;
    this.paused = true;
  }
}

class FakeMediaProviderElement extends HTMLElement {}
class FakeMediaPosterElement extends HTMLElement {}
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

if (!customElements.get('media-time-slider')) {
  customElements.define('media-time-slider', FakeMediaTimeSliderElement);
}

function createReelItem(id: number): ReelItem {
  return {
    id,
    mediaId: id,
    postId: id + 1000,
    mediaPosition: 1,
    creatorId: null,
    mimeType: 'video/mp4',
    fileSize: 24 * 1024 * 1024,
    originalDownloadUrl: `/api/reels/media/${id}/original?v=fixed&download=1`,
    folderId: 77,
    folderSlug: 'animal-planet',
    folderName: 'Animal Planet',
    folderPath: 'animal-planet',
    folderBreadcrumb: null,
    filename: `reel-${id}.mp4`,
    width: 1080,
    height: 1920,
    mediaType: 'video',
    durationMs: 21_000,
    thumbnailUrl: `/thumbs/${id}.webp`,
    previewUrl: `/previews/${id}.mp4`,
    sortTimestamp: 1_777_000_000_000 + id,
    takenAt: 1_777_000_000_000 + id
  };
}

function createFolder(): FolderSummary {
  return {
    id: 77,
    slug: 'animal-planet',
    name: 'Animal Planet',
    description: 'Wildlife clips',
    folderPath: 'animal-planet',
    breadcrumb: null,
    imageCount: 0,
    videoCount: 3,
    latestImageMtimeMs: null,
    avatarImageId: null,
    avatarUrl: null
  };
}

function getPlayerElement(wrapper: ReturnType<typeof mount>) {
  return wrapper.get('media-player').element as unknown as FakeMediaPlayerElement;
}

const globalStubs = {
  Avatar: {
    template: '<div data-test="avatar" />'
  },
  RouterLink: {
    props: ['to'],
    template: '<a data-test="folder-link"><slot /></a>'
  }
};

describe('ReelPlayerCard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
    vi.mocked(fetchReelPlayback).mockReset().mockImplementation(async id => ({
      previewUrl: `/previews/${id}.mp4`, previewReady: true,
      originalUrl: null, originalMimeType: null
    }));
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('probably');
    setActivePinia(createPinia());
    nextPlayFailures = 0;
    autoReady = true;
    nextPlayError = new DOMException('Autoplay blocked', 'NotAllowedError');
    const appStore = useAppStore();
    appStore.$patch({
      videoMuted: true
    });
    window.localStorage.clear();
  });

  it('resolves each video separately when switching within the same carousel',async()=>{
    const item={...createReelItem(70),postId:900,postType:'carousel' as const,mediaPosition:2};
    const wrapper=mount(ReelPlayerCard,{props:{item,folder:createFolder(),active:true},global:{stubs:globalStubs}});await flushPromises();
    expect(fetchReelPlayback).toHaveBeenLastCalledWith(70,expect.any(AbortSignal));
    await wrapper.setProps({item:{...item,...createReelItem(71),postId:900,postType:'carousel',mediaPosition:3}});await flushPromises();
    expect(fetchReelPlayback).toHaveBeenLastCalledWith(71,expect.any(AbortSignal));expect(fetchReelPlayback).toHaveBeenCalledTimes(2);
    expect((wrapper.get('media-player').element as FakeMediaPlayerElement).src).toEqual({src:'/previews/71.mp4',type:'video/mp4'});
  });

  it('shows the overlay only for the active reel', async () => {
    const wrapper = mount(ReelPlayerCard, {
      props: {
        item: createReelItem(1),
        folder: createFolder(),
        active: true
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();
    expect(wrapper.get('.reel-player-card__overlay').classes()).toContain('reel-player-card__overlay--visible');

    await wrapper.setProps({
      active: false
    });
    await flushPromises();

    expect(wrapper.get('.reel-player-card__overlay').classes()).not.toContain('reel-player-card__overlay--visible');
  });

  it('renders mobile action content inside the overlay controls', async () => {
    const wrapper = mount(ReelPlayerCard, {
      props: {
        item: createReelItem(8),
        folder: createFolder(),
        active: true
      },
      slots: {
        'mobile-action-rail': '<div data-test="mobile-action-rail">actions</div>'
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    expect(wrapper.find('.reel-player-card__mobile-actions [data-test="mobile-action-rail"]').exists()).toBe(true);
  });

  it('shows a short folder path plus filename in the overlay copy', async () => {
    const wrapper = mount(ReelPlayerCard, {
      props: {
        item: {
          ...createReelItem(9),
          folderPath: 'OnePlus5T/Videos',
          filename: 'filename.mp4'
        },
        folder: createFolder(),
        active: true
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    expect(wrapper.get('.reel-player-card__folder-description').text()).toBe('Videos/filename.mp4');
  });

  it('toggles playback when the active reel surface is clicked', async () => {
    const wrapper = mount(ReelPlayerCard, {
      props: {
        item: createReelItem(2),
        folder: createFolder(),
        active: true
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    const player = getPlayerElement(wrapper);
    expect(wrapper.get('media-player').attributes('load')).toBe('eager');
    expect(player.playCallCount).toBeGreaterThanOrEqual(1);
    expect(player.paused).toBe(false);
    expect(wrapper.find('.reel-player-card__pause-indicator').exists()).toBe(false);

    await wrapper.get('.reel-player-card__surface').trigger('click');
    await flushPromises();

    expect(player.pauseCallCount).toBe(1);
    expect(player.paused).toBe(true);
    expect(wrapper.find('.reel-player-card__pause-indicator').exists()).toBe(true);

    await wrapper.get('.reel-player-card__surface').trigger('click');
    await flushPromises();

    expect(player.playCallCount).toBeGreaterThanOrEqual(2);
    expect(player.paused).toBe(false);
    expect(wrapper.find('.reel-player-card__pause-indicator').exists()).toBe(false);
  });

  it('keeps seek-bar interaction from toggling reel playback', async () => {
    const wrapper = mount(ReelPlayerCard, {
      props: {
        item: createReelItem(12),
        folder: createFolder(),
        active: true
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    const player = getPlayerElement(wrapper);
    expect(player.pauseCallCount).toBe(0);

    await wrapper.get('.reel-player-card__seekbar-track').trigger('click');
    await flushPromises();

    expect(player.pauseCallCount).toBe(0);
    expect(player.paused).toBe(false);
    expect(wrapper.find('.reel-player-card__pause-indicator').exists()).toBe(false);
  });

  it('persists the mute preference for the current reel and later reels', async () => {
    const appStore = useAppStore();
    const wrapper = mount(ReelPlayerCard, {
      props: {
        item: createReelItem(3),
        folder: createFolder(),
        active: true
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    await wrapper.get('.reel-player-card__sound-button').trigger('click');
    await flushPromises();

    const firstPlayer = getPlayerElement(wrapper);
    expect(appStore.videoMuted).toBe(false);
    expect(firstPlayer.muted).toBe(false);
    expect(wrapper.get('.reel-player-card__sound-button').attributes('aria-label')).toBe('Mute sound');

    wrapper.unmount();

    const nextWrapper = mount(ReelPlayerCard, {
      props: {
        item: createReelItem(4),
        folder: createFolder(),
        active: true
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    const secondPlayer = getPlayerElement(nextWrapper);
    expect(appStore.videoMuted).toBe(false);
    expect(secondPlayer.muted).toBe(false);
    expect(nextWrapper.get('.reel-player-card__sound-button').attributes('aria-label')).toBe('Mute sound');
  });

  it('requests a gesture for autoplay rejection without retrying or switching URLs', async () => {
    nextPlayFailures = 1;

    const wrapper = mount(ReelPlayerCard, {
      props: {
        item: createReelItem(7),
        folder: createFolder(),
        active: true
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    const player = getPlayerElement(wrapper);
    expect((player.src as { src?: string } | null)?.src).toBe('/previews/7.mp4');
    expect(player.playCallCount).toBe(1);
    expect(wrapper.text()).toContain('浏览器阻止了自动播放');
    player.dispatchEvent(new Event('can-play'));
    await flushPromises();
    expect(player.playCallCount).toBe(1);
    await wrapper.get('.reel-player-card__status button').trigger('click');
    await flushPromises();
    expect(player.paused).toBe(false);
    expect(player.playCallCount).toBe(2);
  });

  it('falls back to visible loading when the reel is inactive', async () => {
    const wrapper = mount(ReelPlayerCard, {
      props: {
        item: createReelItem(6),
        folder: createFolder(),
        active: false
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    expect(wrapper.get('media-player').attributes('load')).toBe('visible');
    expect(getPlayerElement(wrapper).src).toBe('');
    expect(fetchReelPlayback).not.toHaveBeenCalled();
  });

  function mountActive() {
    return mount(ReelPlayerCard, {
      props: { item: createReelItem(7), folder: createFolder(), active: true },
      global: { stubs: globalStubs }
    });
  }

  const coldCompatible: ReelPlayback = {
    previewUrl: '/previews/7.mp4?v=current', previewReady: false,
    originalUrl: '/api/originals/777', originalMimeType: 'video/mp4'
  };

  it('starts a compatible cold original directly using the resolved image ID', async () => {
    vi.mocked(fetchReelPlayback).mockResolvedValue(coldCompatible);
    const wrapper = mountActive();
    await flushPromises();
    expect(getPlayerElement(wrapper).src).toEqual({ src: '/api/originals/777', type: 'video/mp4' });
    expect(fetchReelPlayback).toHaveBeenCalledTimes(1);
    expect(fetchReelPlayback).toHaveBeenCalledWith(7, expect.any(AbortSignal));
    await wrapper.setProps({ active: false });
    await flushPromises();
    expect(getPlayerElement(wrapper).src).toBe('');
    expect(getPlayerElement(wrapper).paused).toBe(true);
    await wrapper.setProps({ active: true });
    await flushPromises();
    expect(fetchReelPlayback).toHaveBeenCalledTimes(2);
  });

  it('prefers a compatible original even when a current preview exists', async () => {
    vi.mocked(fetchReelPlayback).mockResolvedValue({ ...coldCompatible, previewReady: true });
    const wrapper = mountActive();
    await flushPromises();
    expect(getPlayerElement(wrapper).src).toEqual({ src: coldCompatible.originalUrl, type: 'video/mp4' });
  });

  it('sends the real WebM MIME type without preempting native playback', async () => {
    const mime = 'video/webm; codecs="vp9, opus"';
    vi.mocked(fetchReelPlayback).mockResolvedValue({ ...coldCompatible, originalMimeType: mime });
    const wrapper = mountActive();
    await flushPromises();
    expect(HTMLMediaElement.prototype.canPlayType).not.toHaveBeenCalled();
    expect(getPlayerElement(wrapper).src).toEqual({ src: coldCompatible.originalUrl, type: 'video/webm' });
  });

  const remuxCandidate: ReelPlayback = {
    ...coldCompatible, originalUrl: null, originalMimeType: null,
    remuxUrl: '/api/reels/media/7/remux?v=current', remuxMimeType: 'video/mp4', remuxReady: false
  };

  it('selects lossless remux before a lossy preview without requiring an original URL', async () => {
    autoReady = false;
    vi.mocked(fetchReelPlayback).mockResolvedValue(remuxCandidate);
    const wrapper = mountActive();
    await flushPromises();
    expect(getPlayerElement(wrapper).src).toEqual({ src: remuxCandidate.remuxUrl, type: 'video/mp4' });
    expect(wrapper.text()).toContain('无损换封装');
    expect(wrapper.text()).not.toContain('兼容预览，首次');
  });

  it('tries an original even when canPlayType reports no support', async () => {
    vi.mocked(HTMLMediaElement.prototype.canPlayType).mockImplementation(mime => mime === 'video/mp4' ? 'probably' : '');
    vi.mocked(fetchReelPlayback).mockResolvedValue({ ...remuxCandidate, originalUrl: '/source', originalMimeType: 'video/webm; codecs="vp9"' });
    const wrapper = mountActive();
    await flushPromises();
    expect(getPlayerElement(wrapper).src).toEqual({ src: '/source', type: 'video/webm' });
  });

  it('falls through original, remux and preview at most once each on decoding failures', async () => {
    vi.mocked(fetchReelPlayback).mockResolvedValue({ ...remuxCandidate, originalUrl: coldCompatible.originalUrl, originalMimeType: 'video/mp4' });
    const wrapper = mountActive();
    await flushPromises();
    const player = getPlayerElement(wrapper);
    for (const expected of [remuxCandidate.remuxUrl, coldCompatible.previewUrl, coldCompatible.previewUrl]) {
      player.dispatchEvent(new CustomEvent('error', { detail: { code: 3 } }));
      await flushPromises();
      expect((player.src as { src: string }).src).toBe(expected);
    }
    expect(wrapper.text()).toContain('视频暂时无法播放');
  });

  it('checks original HTTP health before an unsupported-source fallback and deduplicates errors', async () => {
    vi.mocked(fetchReelPlayback).mockResolvedValue({ ...remuxCandidate, originalUrl: coldCompatible.originalUrl, originalMimeType: 'video/quicktime' });
    vi.mocked(fetch).mockResolvedValue(new Response(null, { headers: { 'content-type': 'video/quicktime' } }));
    const wrapper = mountActive();
    await flushPromises();
    const player = getPlayerElement(wrapper);
    expect((player.src as { src: string }).src).toBe(coldCompatible.originalUrl);
    player.dispatchEvent(new CustomEvent('error', { detail: { code: 4 } }));
    player.dispatchEvent(new CustomEvent('error', { detail: { code: 4 } }));
    await flushPromises();
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(coldCompatible.originalUrl, expect.objectContaining({ method: 'HEAD' }));
    expect(fetchReelPlayback).toHaveBeenCalledTimes(2);
    expect(fetchReelPlayback).toHaveBeenLastCalledWith(7, expect.any(AbortSignal), true);
    expect((player.src as { src: string }).src).toBe(remuxCandidate.remuxUrl);
  });

  it('does not apply a late fallback after leaving the active card', async () => {
    let finish!: (value: ReelPlayback) => void;
    vi.mocked(fetchReelPlayback).mockResolvedValueOnce(coldCompatible).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const wrapper = mountActive();
    await flushPromises();
    const player = getPlayerElement(wrapper);
    player.dispatchEvent(new CustomEvent('error', { detail: { code: 3 } }));
    await flushPromises();
    await wrapper.setProps({ active: false });
    finish({ ...remuxCandidate, originalUrl: coldCompatible.originalUrl });
    await flushPromises();
    expect(player.src).toBe('');
  });

  it('does not describe reading an existing remux as generating one', async () => {
    autoReady = false;
    vi.mocked(fetchReelPlayback).mockResolvedValue({ ...remuxCandidate, remuxReady: true });
    const wrapper = mountActive();
    await flushPromises();
    expect(wrapper.text()).toContain('正在准备播放');
    expect(wrapper.text()).not.toContain('无损换封装');
  });

  it('does not automatically transcode failed remux, but offers an explicit preview action', async () => {
    vi.mocked(fetchReelPlayback).mockResolvedValue(remuxCandidate);
    const wrapper = mountActive();
    await flushPromises();
    const player = getPlayerElement(wrapper);
    player.dispatchEvent(new CustomEvent('error', { detail: { code: 4 } }));
    await flushPromises();
    expect((player.src as { src: string }).src).toBe(remuxCandidate.remuxUrl);
    const button = wrapper.get('[data-test="use-compatible-preview"]');
    await button.trigger('click');
    await flushPromises();
    expect((player.src as { src: string }).src).toBe(coldCompatible.previewUrl);
    expect(wrapper.find('[data-test="use-compatible-preview"]').exists()).toBe(false);
  });

  it.each([false, true])('does not switch sources on network or ambiguous unsupported errors with previewReady=%s', async (previewReady) => {
    vi.mocked(fetchReelPlayback).mockResolvedValue({ ...coldCompatible, previewReady });
    const wrapper = mountActive();
    await flushPromises();
    const player = getPlayerElement(wrapper);
    for (const detail of [{ code: 2 }, { name: 'NetworkError' }, { code: 4 }, { name: 'NotSupportedError' }]) {
      player.dispatchEvent(new CustomEvent('error', { detail }));
      await flushPromises();
      expect(player.src).toEqual({ src: coldCompatible.originalUrl, type: 'video/mp4' });
      expect(wrapper.text()).toContain('视频暂时无法播放');
    }
  });

  it.each([{ code: 1 }, { name: 'AbortError' }, { name: 'NotAllowedError' }])('does not transcode an original after cancellation or autoplay rejection: %j', async (detail) => {
    vi.mocked(fetchReelPlayback).mockResolvedValue(coldCompatible);
    const wrapper = mountActive();
    await flushPromises();
    const player = getPlayerElement(wrapper);
    player.dispatchEvent(new CustomEvent('error', { detail }));
    await flushPromises();
    expect(player.src).toEqual({ src: coldCompatible.originalUrl, type: 'video/mp4' });
  });

  it('does not switch to a preview on stalled playback or an error while user-paused', async () => {
    vi.mocked(fetchReelPlayback).mockResolvedValue(coldCompatible);
    const wrapper = mountActive();
    await flushPromises();
    const player = getPlayerElement(wrapper);
    player.dispatchEvent(new Event('stalled'));
    player.dispatchEvent(new Event('waiting'));
    await flushPromises();
    expect(player.src).toEqual({ src: coldCompatible.originalUrl, type: 'video/mp4' });
    await wrapper.get('.reel-player-card__surface').trigger('click');
    player.dispatchEvent(new CustomEvent('error', { detail: { code: 3 } }));
    await flushPromises();
    expect(player.src).toEqual({ src: coldCompatible.originalUrl, type: 'video/mp4' });
    expect(player.paused).toBe(true);
  });

  it('waits for the current provider can-play instead of treating preparation as failure', async () => {
    autoReady = false;
    const wrapper = mountActive();
    await flushPromises();
    const player = getPlayerElement(wrapper);
    expect(player.playCallCount).toBe(0);
    expect(wrapper.text()).toContain('正在准备播放');
    player.ready = true;
    player.dispatchEvent(new Event('can-play'));
    await flushPromises();
    expect(player.playCallCount).toBe(1);
    expect(player.paused).toBe(false);
    expect(wrapper.text()).not.toContain('视频暂时无法播放');
  });

  it('keeps the original while preparing even when capability support is unknown', async () => {
    vi.mocked(fetchReelPlayback).mockResolvedValue(coldCompatible);
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('');
    nextPlayFailures = 1;
    nextPlayError = new DOMException('Provider not ready', 'AbortError');
    const wrapper = mountActive();
    await flushPromises();
    expect(getPlayerElement(wrapper).src).toEqual({ src: coldCompatible.originalUrl, type: 'video/mp4' });
    expect(wrapper.text()).toContain('正在准备播放');
    getPlayerElement(wrapper).dispatchEvent(new Event('can-play'));
    await flushPromises();
    expect(getPlayerElement(wrapper).paused).toBe(false);
  });

  it('falls back only once for a decoding failure, never ping-pongs sources', async () => {
    vi.mocked(fetchReelPlayback).mockResolvedValue(coldCompatible);
    const wrapper = mountActive();
    await flushPromises();
    const player = getPlayerElement(wrapper);
    player.dispatchEvent(new CustomEvent('error', { detail: { code: 3 } }));
    // A second old-provider event before Vue applies the replacement src is stale.
    player.dispatchEvent(new CustomEvent('error', { detail: { code: 3, message: 'Old provider' } }));
    await flushPromises();
    expect(player.src).toEqual({ src: coldCompatible.previewUrl, type: 'video/mp4' });
    player.dispatchEvent(new CustomEvent('error', { detail: { code: 2, message: 'Network failed' } }));
    await flushPromises();
    expect(player.src).toEqual({ src: coldCompatible.previewUrl, type: 'video/mp4' });
    expect(wrapper.text()).toContain('视频暂时无法播放');
  });

  it('ignores late resolution from a card that has left the viewport', async () => {
    let complete!: (value: ReelPlayback) => void;
    vi.mocked(fetchReelPlayback).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const wrapper = mountActive();
    await wrapper.setProps({ active: false });
    complete(coldCompatible);
    await flushPromises();
    expect(getPlayerElement(wrapper).src).toBe('');
    expect(getPlayerElement(wrapper).playCallCount).toBe(0);
    expect(vi.mocked(fetchReelPlayback).mock.calls[0]?.[1]?.aborted).toBe(true);
  });

  it('does not bypass a failed playback lookup by loading an unverified media URL', async () => {
    vi.mocked(fetchReelPlayback).mockRejectedValueOnce(new Error('request failed'));
    const wrapper = mountActive();
    await flushPromises();
    expect(getPlayerElement(wrapper).src).toBe('');
    expect(wrapper.text()).toContain('视频暂时无法播放');
    await wrapper.get('.reel-player-card__status button').trigger('click');
    await flushPromises();
    expect(getPlayerElement(wrapper).src).toEqual({ src: '/previews/7.mp4', type: 'video/mp4' });
  });

  it('does not resume a user-paused clip when a readiness event fires', async () => {
    const wrapper = mountActive();
    await flushPromises();
    await wrapper.get('.reel-player-card__surface').trigger('click');
    const player = getPlayerElement(wrapper);
    const count = player.playCallCount;
    player.dispatchEvent(new Event('can-play'));
    await flushPromises();
    expect(player.playCallCount).toBe(count);
    expect(player.paused).toBe(true);
  });

  it('makes the folder overlay clickable without toggling playback', async () => {
    const wrapper = mount(ReelPlayerCard, {
      props: {
        item: createReelItem(5),
        folder: createFolder(),
        active: true
      },
      global: {
        stubs: globalStubs
      }
    });

    await flushPromises();

    const player = getPlayerElement(wrapper);
    expect(player.pauseCallCount).toBe(0);
    expect(wrapper.find('[data-test="folder-link"]').exists()).toBe(true);

    await wrapper.get('[data-test="folder-link"]').trigger('click');
    await flushPromises();

    expect(player.pauseCallCount).toBe(0);
    expect(wrapper.find('.reel-player-card__pause-indicator').exists()).toBe(false);
  });

  it('syncs Vidstack mute/unmute/volume requests and holds poster cover until ready', async () => {
    autoReady = false;
    const appStore = useAppStore();
    appStore.setVideoMuted(true);

    const wrapper = mount(ReelPlayerCard, {
      attachTo: document.body,
      props: {
        item: createReelItem(55),
        folder: createFolder(),
        active: true
      },
      global: { stubs: globalStubs }
    });

    await flushPromises();
    const cover = wrapper.get('img.local-video-feedback__cover');
    expect(cover.isVisible()).toBe(true);

    const player = getPlayerElement(wrapper);
    player.ready = true;
    player.dispatchEvent(new Event('can-play'));
    await flushPromises();
    expect((cover.element as HTMLElement).style.display).toBe('none');

    player.dispatchEvent(new Event('media-unmute-request'));
    expect(appStore.videoMuted).toBe(false);
    player.dispatchEvent(new Event('media-mute-request'));
    expect(appStore.videoMuted).toBe(true);
    const volZero = new Event('media-volume-change-request');
    Object.defineProperty(volZero, 'detail', { value: 0.5 });
    player.dispatchEvent(volZero);
    expect(appStore.videoMuted).toBe(false);
    wrapper.unmount();
  });

  it('supports optional hlsUrl playback from ReelPlayback and falls back to previewUrl on HLS failure', async () => {
    vi.mocked(fetchReelPlayback).mockResolvedValue({
      previewUrl: '/previews/7.mp4?v=fallback',
      previewReady: true,
      originalUrl: null,
      originalMimeType: null,
      hlsUrl: 'https://pub-demo.r2.dev/reels/7/master.m3u8'
    });

    const wrapper = mountActive();
    await flushPromises();

    const player = getPlayerElement(wrapper);
    await vi.waitFor(() => {
      expect(player.src).toEqual({
        src: 'https://pub-demo.r2.dev/reels/7/master.m3u8',
        type: 'application/vnd.apple.mpegurl'
      });
    });

    // If HLS fails, falls back cleanly to previewUrl
    player.dispatchEvent(new CustomEvent('error', { detail: { code: 4 } }));
    await flushPromises();
    expect(player.src).toEqual({
      src: '/previews/7.mp4?v=fallback',
      type: 'video/mp4'
    });
  });

  it('keeps the steady 9:16 stage contract for both portrait and landscape videos without leaking dimension attrs', async () => {
    const portraitWrapper = mount(ReelPlayerCard, {
      props: {
        item: { ...createReelItem(90), width: 1080, height: 1920 },
        folder: createFolder(),
        active: false
      },
      global: { stubs: globalStubs }
    });
    const landscapeWrapper = mount(ReelPlayerCard, {
      props: {
        item: { ...createReelItem(91), width: 1920, height: 1080 },
        folder: createFolder(),
        active: false
      },
      global: { stubs: globalStubs }
    });

    await flushPromises();

    for (const wrapper of [portraitWrapper, landscapeWrapper]) {
      const card = wrapper.get('article.reel-player-card');
      expect(card.attributes('width')).toBeUndefined();
      expect(card.attributes('height')).toBeUndefined();
      const stage = wrapper.get('.reel-player-card__stage');
      expect(stage.attributes('style')).toBeUndefined();
      expect(stage.classes()).not.toContain('reel-player-card__stage--landscape');
    }
  });
});
