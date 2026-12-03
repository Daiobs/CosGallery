import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import type { MediaProviderLoader, PlayerSrc } from 'vidstack';

import { isHlsSource } from '../utils/hls-detection';
import { getLoadedHlsManifestLoader, loadHlsManifestLoader } from '../utils/vidstack-loader';

/**
 * Lazily loads `HlsManifestLoader` (and its dynamic `hls.js` chunk) ONLY when
 * the active video source is an `.m3u8` manifest or HLS MIME type.
 *
 * For non-HLS local videos (MP4/MOV/MKV/WebM), this has zero async delay and
 * never fetches any HLS chunk. While an HLS loader chunk is loading, `resolvedSource`
 * temporarily yields `''` so Vidstack's built-in CDN HLS loader can never race
 * ahead of the self-hosted local loader.
 */
export function useLazyHlsLoader(
  source: () => PlayerSrc | string | null | undefined,
  baseLoaders?: () => MediaProviderLoader[]
) {
  const cached = getLoadedHlsManifestLoader();
  const hlsLoader = shallowRef<MediaProviderLoader | null>(cached ? new cached() : null);
  const hlsError = ref(false);
  let active = true;
  let loadRequestId = 0;

  const needsHls = computed(() => isHlsSource(source()));

  const sourceWatchKey = computed(() => {
    if (!needsHls.value) return '';
    const raw = source();
    if (typeof raw === 'string') return raw;
    if (raw && typeof raw === 'object' && 'src' in raw && typeof raw.src === 'string') {
      return raw.src;
    }
    return 'hls';
  });

  async function ensureLoaded(): Promise<boolean> {
    if (!needsHls.value) {
      loadRequestId += 1;
      hlsError.value = false;
      return true;
    }
    if (hlsLoader.value) {
      hlsError.value = false;
      return true;
    }

    const existing = getLoadedHlsManifestLoader();
    if (existing) {
      hlsLoader.value = new existing();
      hlsError.value = false;
      return true;
    }

    const requestId = ++loadRequestId;
    hlsError.value = false;
    try {
      const LoaderClass = await loadHlsManifestLoader();
      if (!active || requestId !== loadRequestId || !needsHls.value) return false;
      hlsLoader.value = new LoaderClass();
      hlsError.value = false;
      return true;
    } catch {
      if (!active || requestId !== loadRequestId || !needsHls.value) return false;
      hlsError.value = true;
      return false;
    }
  }

  watch(
    sourceWatchKey,
    () => {
      void ensureLoaded();
    },
    { immediate: true }
  );

  function retry(): Promise<boolean> {
    return ensureLoaded();
  }

  const loaders = computed<MediaProviderLoader[]>(() => {
    const extra = baseLoaders?.() ?? [];
    if (needsHls.value && hlsLoader.value) {
      return [hlsLoader.value, ...extra];
    }
    return extra;
  });

  const hlsReady = computed(() => !needsHls.value || hlsLoader.value !== null);

  const resolvedSource = computed<PlayerSrc>(() => {
    const raw = source();
    if (!raw) return '';
    if (needsHls.value && !hlsLoader.value) {
      return '';
    }
    return raw as PlayerSrc;
  });

  onBeforeUnmount(() => {
    active = false;
  });

  return {
    needsHls,
    hlsReady,
    hlsError,
    loaders,
    resolvedSource,
    retry
  };
}
