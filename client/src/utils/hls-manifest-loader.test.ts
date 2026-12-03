import { defineComponent, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaContext } from 'vidstack';

const vidstackMock = vi.hoisted(() => {
  let hlsSupported = true;
  class FakeVideoProviderLoader {
    target: HTMLElement | null = null;
    async load() {
      return { type: 'video', target: this.target };
    }
  }
  class FakeHLSProviderLoader {
    static get supported() {
      return hlsSupported;
    }
    static setSupported(value: boolean) {
      hlsSupported = value;
    }
    target: HTMLElement | null = null;
    async load() {
      return {
        type: 'hls',
        target: this.target,
        library: undefined as unknown,
        config: undefined as unknown
      };
    }
  }
  return {
    VideoProviderLoader: FakeVideoProviderLoader,
    HLSProviderLoader: FakeHLSProviderLoader,
    isHLSProvider: (provider: { type?: string } | null | undefined) => provider?.type === 'hls'
  };
});

vi.mock('vidstack', () => vidstackMock);

import { HLS_MIME_TYPE, isHlsMimeType, isHlsSource, isHlsUrl, toPlayerSrc } from './hls-detection';
import { HlsManifestLoader } from './hls-manifest-loader';
import * as vidstackLoader from './vidstack-loader';
import { useLazyHlsLoader } from '../composables/useLazyHlsLoader';

describe('HLS detection utilities', () => {
  it('detects .m3u8 URLs including query params and signed R2 URLs while ignoring local MP4/MOV/MKV', () => {
    expect(isHlsUrl('/videos/demo/master.m3u8')).toBe(true);
    expect(isHlsUrl('https://pub-demo.r2.dev/works/42/index.M3U8?X-Amz-Signature=abc123')).toBe(true);
    expect(isHlsUrl('/previews/42.mp4?v=1')).toBe(false);
    expect(isHlsUrl('/api/reels/media/42/original?v=1')).toBe(false);
    expect(isHlsUrl('')).toBe(false);

    expect(isHlsMimeType('application/vnd.apple.mpegurl')).toBe(true);
    expect(isHlsMimeType('application/x-mpegURL; charset=utf-8')).toBe(true);
    expect(isHlsMimeType('video/mp4')).toBe(false);
    expect(isHlsMimeType('video/quicktime')).toBe(false);

    expect(isHlsSource({ src: '/media/stream', type: HLS_MIME_TYPE })).toBe(true);
    expect(isHlsSource({ src: 'https://cdn.example/video.m3u8', type: 'video/mp4' })).toBe(true);
    expect(isHlsSource({ src: '/previews/1.mp4', type: 'video/mp4' })).toBe(false);
    expect(isHlsSource('')).toBe(false);

    expect(toPlayerSrc('https://r2.example/clip/master.m3u8?v=2')).toEqual({
      src: 'https://r2.example/clip/master.m3u8?v=2',
      type: HLS_MIME_TYPE
    });
    expect(toPlayerSrc('/previews/1.mp4')).toEqual({
      src: '/previews/1.mp4',
      type: 'video/mp4'
    });
  });
});

describe('HlsManifestLoader & useLazyHlsLoader', () => {
  beforeEach(() => {
    vidstackMock.HLSProviderLoader.setSupported(true);
    vidstackLoader.resetVidstackLoaderForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vidstackMock.HLSProviderLoader.setSupported(true);
    vidstackLoader.resetVidstackLoaderForTests();
  });

  it('matches only HLS sources, injects local hls.js library on MSE browsers, and falls back to native HLS when preferred', async () => {
    const libraryLoader = vi.fn();
    const loader = new HlsManifestLoader({ libraryLoader });

    expect(loader.canPlay({ src: 'https://r2.example/clip/master.m3u8', type: HLS_MIME_TYPE })).toBe(true);
    expect(loader.canPlay({ src: '/previews/1.mp4', type: 'video/mp4' })).toBe(false);
    expect(loader.canPlay({ src: '/api/reels/media/1/original', type: 'video/quicktime' })).toBe(false);

    const video = document.createElement('video');
    vi.spyOn(video, 'canPlayType').mockReturnValue('maybe');
    loader.target = video;

    // MSE path (Chrome/Firefox/Edge): configures local bundled library loader (never CDN)
    const mseProvider = await loader.load({
      $props: { preferNativeHLS: () => false }
    } as unknown as MediaContext) as unknown as { type: string; library: unknown; config: Record<string, unknown> };
    expect(mseProvider.type).toBe('hls');
    expect(mseProvider.library).toBe(libraryLoader);
    expect(mseProvider.config).toEqual({
      lowLatencyMode: false,
      maxBufferLength: 20,
      backBufferLength: 10
    });

    // Safari / native HLS path: uses native VideoProvider without importing hls.js
    const nativeProvider = await loader.load({
      $props: { preferNativeHLS: () => true }
    } as unknown as MediaContext) as unknown as { type: string };
    expect(nativeProvider.type).toBe('video');
    expect(libraryLoader).not.toHaveBeenCalled();

    // Non-MSE browser fallback
    vidstackMock.HLSProviderLoader.setSupported(false);
    const fallbackProvider = await loader.load({
      $props: { preferNativeHLS: () => false }
    } as unknown as MediaContext) as unknown as { type: string };
    expect(fallbackProvider.type).toBe('video');
  });

  it('never loads the HLS chunk for MP4/MOV/MKV sources and gates .m3u8 source release until loader is ready', async () => {
    let resolveLoader!: (cls: typeof HlsManifestLoader) => void;
    const loadSpy = vi.spyOn(vidstackLoader, 'loadHlsManifestLoader').mockImplementation(
      () => new Promise<typeof HlsManifestLoader>((resolve) => { resolveLoader = resolve; })
    );

    const source = ref<{ src: string; type: string }>({ src: '/previews/42.mp4', type: 'video/mp4' });
    let api!: ReturnType<typeof useLazyHlsLoader>;

    const Host = defineComponent({
      setup() {
        api = useLazyHlsLoader(() => source.value as any);
        return {};
      },
      template: '<div />'
    });

    const wrapper = mount(Host);
    await flushPromises();

    // Non-HLS video: zero HLS dynamic import, source passes through immediately
    expect(loadSpy).not.toHaveBeenCalled();
    expect(api.needsHls.value).toBe(false);
    expect(api.hlsReady.value).toBe(true);
    expect(api.loaders.value).toEqual([]);
    expect(api.resolvedSource.value).toEqual({ src: '/previews/42.mp4', type: 'video/mp4' });

    // Switch to .m3u8 source: triggers lazy loader import and holds source until local loader registers
    source.value = { src: 'https://pub.r2.dev/works/42/master.m3u8', type: HLS_MIME_TYPE };
    await flushPromises();

    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(api.needsHls.value).toBe(true);
    expect(api.hlsReady.value).toBe(false);
    expect(api.resolvedSource.value).toBe('');

    // Once lazy loader resolves, loader is mounted and .m3u8 source is released
    resolveLoader(HlsManifestLoader);
    await flushPromises();

    expect(api.hlsReady.value).toBe(true);
    expect(api.loaders.value).toHaveLength(1);
    expect(api.loaders.value[0]).toBeInstanceOf(HlsManifestLoader);
    expect(api.resolvedSource.value).toEqual({
      src: 'https://pub.r2.dev/works/42/master.m3u8',
      type: HLS_MIME_TYPE
    });

    wrapper.unmount();
  });

  it('retries dynamic HLS loader import for the same HLS source after a failure and recovers on success', async () => {
    const loadSpy = vi
      .spyOn(vidstackLoader, 'loadHlsManifestLoader')
      .mockRejectedValueOnce(new Error('transient chunk fetch error'))
      .mockResolvedValueOnce(HlsManifestLoader);

    const source = ref<{ src: string; type: string }>({
      src: 'https://pub.r2.dev/works/99/master.m3u8',
      type: HLS_MIME_TYPE
    });
    let api!: ReturnType<typeof useLazyHlsLoader>;

    const Host = defineComponent({
      setup() {
        api = useLazyHlsLoader(() => source.value as any);
        return {};
      },
      template: '<div />'
    });

    const wrapper = mount(Host);
    await flushPromises();

    // First load fails: hlsError is raised and source remains gated so CDN fallback cannot race.
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(api.hlsError.value).toBe(true);
    expect(api.hlsReady.value).toBe(false);
    expect(api.loaders.value).toEqual([]);
    expect(api.resolvedSource.value).toBe('');

    // Retry for the exact same HLS source: re-triggers dynamic import and succeeds.
    const retried = await api.retry();
    await flushPromises();

    expect(retried).toBe(true);
    expect(loadSpy).toHaveBeenCalledTimes(2);
    expect(api.hlsError.value).toBe(false);
    expect(api.hlsReady.value).toBe(true);
    expect(api.loaders.value).toHaveLength(1);
    expect(api.loaders.value[0]).toBeInstanceOf(HlsManifestLoader);
    expect(api.resolvedSource.value).toEqual({
      src: 'https://pub.r2.dev/works/99/master.m3u8',
      type: HLS_MIME_TYPE
    });

    wrapper.unmount();
  });

  it('re-triggers HLS loader import when switching to a different HLS source after a previous failure', async () => {
    const loadSpy = vi
      .spyOn(vidstackLoader, 'loadHlsManifestLoader')
      .mockRejectedValueOnce(new Error('first chunk error'))
      .mockResolvedValueOnce(HlsManifestLoader);

    const source = ref<{ src: string; type: string }>({
      src: 'https://pub.r2.dev/works/1/master.m3u8',
      type: HLS_MIME_TYPE
    });
    let api!: ReturnType<typeof useLazyHlsLoader>;

    const Host = defineComponent({
      setup() {
        api = useLazyHlsLoader(() => source.value as any);
        return {};
      },
      template: '<div />'
    });

    const wrapper = mount(Host);
    await flushPromises();

    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(api.hlsError.value).toBe(true);
    expect(api.resolvedSource.value).toBe('');

    // Switching directly to another .m3u8 source clears the stuck failure and retries loading.
    source.value = {
      src: 'https://pub.r2.dev/works/2/master.m3u8',
      type: HLS_MIME_TYPE
    };
    await flushPromises();

    expect(loadSpy).toHaveBeenCalledTimes(2);
    expect(api.hlsError.value).toBe(false);
    expect(api.hlsReady.value).toBe(true);
    expect(api.resolvedSource.value).toEqual({
      src: 'https://pub.r2.dev/works/2/master.m3u8',
      type: HLS_MIME_TYPE
    });

    wrapper.unmount();
  });
});
