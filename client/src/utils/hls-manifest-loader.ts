import {
  HLSProviderLoader,
  VideoProviderLoader,
  isHLSProvider,
  type MediaContext,
  type MediaProviderAdapter,
  type MediaProviderLoader,
  type Src
} from 'vidstack';

import { HLS_MIME_TYPE, isHlsSource } from './hls-detection';

export type HlsLibraryLoader = () => Promise<typeof import('hls.js')>;

export interface HlsManifestLoaderOptions {
  /** Override dynamic hls.js import (primarily for deterministic unit testing). */
  libraryLoader?: HlsLibraryLoader;
}

const DEFAULT_HLS_LIBRARY_LOADER: HlsLibraryLoader = () => import('hls.js');

/**
 * Self-hosted, on-demand HLS provider loader for static `.m3u8` manifests
 * (e.g., future public R2 HLS distribution).
 *
 * - Never matches local MP4/MOV/MKV/WebM sources (`canPlay` returns false).
 * - Uses a locally bundled lazy `import('hls.js')` chunk so Vidstack never
 *   fetches hls.js from an external CDN.
 * - Falls back to native HLS (Safari/iOS) when preferred or when MSE is unavailable.
 */
export class HlsManifestLoader implements MediaProviderLoader {
  readonly name = 'cosgallery-hls';
  target: HTMLElement | null = null;
  private readonly libraryLoader: HlsLibraryLoader;

  constructor(options: HlsManifestLoaderOptions = {}) {
    this.libraryLoader = options.libraryLoader ?? DEFAULT_HLS_LIBRARY_LOADER;
  }

  canPlay(source: Src): boolean {
    return isHlsSource(source);
  }

  mediaType(): 'video' {
    return 'video';
  }

  async load(context: MediaContext): Promise<MediaProviderAdapter> {
    const video = this.target as HTMLVideoElement;
    const preferNative = Boolean(
      video &&
      context.$props.preferNativeHLS() &&
      video.canPlayType(HLS_MIME_TYPE)
    );

    if (preferNative || !HLSProviderLoader.supported) {
      const nativeLoader = new VideoProviderLoader();
      nativeLoader.target = video;
      return nativeLoader.load(context);
    }

    const hlsLoader = new HLSProviderLoader();
    hlsLoader.target = video;
    const provider = await hlsLoader.load(context);
    if (isHLSProvider(provider)) {
      provider.library = this.libraryLoader;
      provider.config = {
        lowLatencyMode: false,
        maxBufferLength: 20,
        backBufferLength: 10
      };
    }
    return provider;
  }
}
