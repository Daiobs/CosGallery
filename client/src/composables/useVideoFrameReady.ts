import { ref, watch, type Ref } from 'vue';
import type { MediaPlayerElement } from 'vidstack/elements';

type VideoWithFrameCallback = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

function findUnderlyingVideo(player: MediaPlayerElement): VideoWithFrameCallback | null {
  const direct = player.querySelector('video');
  if (direct instanceof HTMLVideoElement) {
    return direct as VideoWithFrameCallback;
  }
  const shadow = player.shadowRoot?.querySelector('video');
  return shadow instanceof HTMLVideoElement ? (shadow as VideoWithFrameCallback) : null;
}

/**
 * Tracks whether the mounted video player has decoded/presented at least one
 * real frame for the current source. Holding the poster cover until `hasFrame`
 * flips true prevents black flashes between poster hide and first frame paint.
 */
export function useVideoFrameReady(
  playerElement: Ref<MediaPlayerElement | null>,
  sourceKey: () => string | number | null | undefined
) {
  const hasFrame = ref(false);

  watch(
    [playerElement, sourceKey],
    ([player, key], _previous, onCleanup) => {
      hasFrame.value = false;
      if (!player || !key) return;

      let active = true;
      let boundVideo: VideoWithFrameCallback | null = null;
      let videoFrameHandle: number | null = null;
      let paintRafA = 0;
      let paintRafB = 0;

      const cancelPendingFrames = () => {
        if (boundVideo && videoFrameHandle !== null) {
          boundVideo.cancelVideoFrameCallback?.(videoFrameHandle);
          videoFrameHandle = null;
        }
        if (paintRafA) {
          cancelAnimationFrame(paintRafA);
          paintRafA = 0;
        }
        if (paintRafB) {
          cancelAnimationFrame(paintRafB);
          paintRafB = 0;
        }
      };

      const markReady = () => {
        if (!active || hasFrame.value) return;
        hasFrame.value = true;
        cancelPendingFrames();
      };

      const scheduleFallbackPaint = (video: VideoWithFrameCallback) => {
        if (!active || hasFrame.value || paintRafA || paintRafB || video.readyState < 2) return;
        // Wait through a compositor paint after HAVE_CURRENT_DATA before hiding the poster cover.
        paintRafA = requestAnimationFrame(() => {
          paintRafA = 0;
          if (!active || hasFrame.value) return;
          paintRafB = requestAnimationFrame(() => {
            paintRafB = 0;
            if (active && video.readyState >= 2) markReady();
          });
        });
      };

      const onVideoLoadedData = () => {
        if (!boundVideo || hasFrame.value) return;
        if (typeof boundVideo.requestVideoFrameCallback === 'function') {
          if (videoFrameHandle === null) {
            videoFrameHandle = boundVideo.requestVideoFrameCallback(() => {
              videoFrameHandle = null;
              markReady();
            });
          }
          // When paused before play (e.g. autoplay blocked), rVFC waits for a
          // presented frame; once HAVE_CURRENT_DATA is already decoded and the
          // video is playing or seeking, rVFC will fire immediately.
          return;
        }
        scheduleFallbackPaint(boundVideo);
      };

      const onVideoPlaying = () => {
        if (!boundVideo || hasFrame.value) return;
        if (typeof boundVideo.requestVideoFrameCallback === 'function') {
          if (videoFrameHandle === null) {
            videoFrameHandle = boundVideo.requestVideoFrameCallback(() => {
              videoFrameHandle = null;
              markReady();
            });
          }
          return;
        }
        if (boundVideo.readyState >= 2) {
          scheduleFallbackPaint(boundVideo);
        } else {
          markReady();
        }
      };

      const detachVideo = () => {
        cancelPendingFrames();
        if (boundVideo) {
          boundVideo.removeEventListener('loadeddata', onVideoLoadedData);
          boundVideo.removeEventListener('playing', onVideoPlaying);
          boundVideo = null;
        }
      };

      const attachVideo = () => {
        const video = findUnderlyingVideo(player);
        if (video === boundVideo) {
          if (video && video.readyState >= 2) {
            onVideoLoadedData();
          }
          return;
        }
        detachVideo();
        if (!video) return;
        boundVideo = video;
        video.addEventListener('loadeddata', onVideoLoadedData);
        video.addEventListener('playing', onVideoPlaying);
        if (video.readyState >= 2) {
          onVideoLoadedData();
        }
      };

      const handleReset = () => {
        hasFrame.value = false;
        cancelPendingFrames();
        attachVideo();
      };

      const handlePlayerCanPlay = () => {
        attachVideo();
        // When running with lightweight custom-element test doubles (no nested <video>),
        // mark ready on can-play/playing so poster handoff stays deterministic.
        if (!boundVideo) {
          markReady();
        }
      };

      const handlePlayerPlaying = () => {
        attachVideo();
        if (!boundVideo) {
          markReady();
        } else {
          onVideoPlaying();
        }
      };

      player.addEventListener('load-start', handleReset);
      player.addEventListener('source-change', handleReset);
      player.addEventListener('provider-setup', attachVideo);
      player.addEventListener('loaded-metadata', attachVideo);
      player.addEventListener('loaded-data', handlePlayerCanPlay);
      player.addEventListener('can-play', handlePlayerCanPlay);
      player.addEventListener('playing', handlePlayerPlaying);

      attachVideo();
      if (!boundVideo && (player.hasAttribute('data-can-play') || player.state?.canPlay)) {
        markReady();
      }

      onCleanup(() => {
        active = false;
        detachVideo();
        player.removeEventListener('load-start', handleReset);
        player.removeEventListener('source-change', handleReset);
        player.removeEventListener('provider-setup', attachVideo);
        player.removeEventListener('loaded-metadata', attachVideo);
        player.removeEventListener('loaded-data', handlePlayerCanPlay);
        player.removeEventListener('can-play', handlePlayerCanPlay);
        player.removeEventListener('playing', handlePlayerPlaying);
      });
    },
    { immediate: true }
  );

  return {
    hasFrame
  };
}
