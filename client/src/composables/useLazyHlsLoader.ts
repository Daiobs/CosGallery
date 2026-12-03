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

  const needsHls = computed(() => isHlsSource(source()));

  watch(
    needsHls,
    async (isHls) => {
      if (!isHls) {
        hlsError.value = false;
        return;
      }
      if (hlsLoader.value) return;

      const existing = getLoadedHlsManifestLoader();
      if (existing) {
        hlsLoader.value = new existing();
        return;
      }

      try {
        const LoaderClass = await loadHlsManifestLoader();
        if (!active) return;
        hlsLoader.value = new LoaderClass();
        hlsError.value = false;
      } catch {
        if (!active) return;
        hlsError.value = true;
      }
    },
    { immediate: true }
  );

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
    resolvedSource
  };
}
