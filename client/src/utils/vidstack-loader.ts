import type { ReelOriginalLoader } from './reel-original-loader';

let vidstackLoadPromise: Promise<void> | null = null;
let vidstackRuntimeLoaded = false;
let reelOriginalLoaderPromise: Promise<typeof ReelOriginalLoader> | null = null;
let loadedReelOriginalLoader: typeof ReelOriginalLoader | null = null;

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

export function resetVidstackLoaderForTests(): void {
  vidstackLoadPromise = null;
  vidstackRuntimeLoaded = false;
  reelOriginalLoaderPromise = null;
  loadedReelOriginalLoader = null;
}
