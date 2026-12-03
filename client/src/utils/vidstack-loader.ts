import type { HlsManifestLoader } from './hls-manifest-loader';
import type { ReelOriginalLoader } from './reel-original-loader';

let vidstackLoadPromise: Promise<void> | null = null;
let vidstackRuntimeLoaded = false;
let reelOriginalLoaderPromise: Promise<typeof ReelOriginalLoader> | null = null;
let loadedReelOriginalLoader: typeof ReelOriginalLoader | null = null;
let hlsManifestLoaderPromise: Promise<typeof HlsManifestLoader> | null = null;
let loadedHlsManifestLoader: typeof HlsManifestLoader | null = null;

export function isVidstackRegistered(): boolean {
  if (vidstackRuntimeLoaded) {
    return true;
  }

  if (typeof customElements === 'undefined') {
    return false;
  }

  return Boolean(customElements.get('media-player'));
}

export function ensureVidstackLoaded(): Promise<void> {
  if (isVidstackRegistered()) {
    return Promise.resolve();
  }

  if (!vidstackLoadPromise) {
    vidstackLoadPromise = import('./vidstack-runtime')
      .then(() => {
        vidstackRuntimeLoaded = true;
      })
      .catch((error) => {
        vidstackLoadPromise = null;
        throw error;
      });
  }

  return vidstackLoadPromise;
}

export function getLoadedReelOriginalLoader(): typeof ReelOriginalLoader | null {
  return loadedReelOriginalLoader;
}

export function loadReelOriginalLoader(): Promise<typeof ReelOriginalLoader> {
  if (loadedReelOriginalLoader) {
    return Promise.resolve(loadedReelOriginalLoader);
  }

  if (!reelOriginalLoaderPromise) {
    reelOriginalLoaderPromise = import('./reel-original-loader')
      .then((module) => {
        loadedReelOriginalLoader = module.ReelOriginalLoader;
        return module.ReelOriginalLoader;
      })
      .catch((error) => {
        reelOriginalLoaderPromise = null;
        throw error;
      });
  }

  return reelOriginalLoaderPromise;
}

export function getLoadedHlsManifestLoader(): typeof HlsManifestLoader | null {
  return loadedHlsManifestLoader;
}

export function loadHlsManifestLoader(): Promise<typeof HlsManifestLoader> {
  if (loadedHlsManifestLoader) {
    return Promise.resolve(loadedHlsManifestLoader);
  }

  if (!hlsManifestLoaderPromise) {
    hlsManifestLoaderPromise = import('./hls-manifest-loader')
      .then((module) => {
        loadedHlsManifestLoader = module.HlsManifestLoader;
        return module.HlsManifestLoader;
      })
      .catch((error) => {
        hlsManifestLoaderPromise = null;
        throw error;
      });
  }

  return hlsManifestLoaderPromise;
}

export function resetVidstackLoaderForTests(): void {
  vidstackLoadPromise = null;
  vidstackRuntimeLoaded = false;
  reelOriginalLoaderPromise = null;
  loadedReelOriginalLoader = null;
  hlsManifestLoaderPromise = null;
  loadedHlsManifestLoader = null;
}
