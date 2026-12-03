import { defineComponent, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaPlayerElement } from 'vidstack/elements';

import { useNativeVideoMuteSync } from './useNativeVideoMuteSync';

function createVolumeEvent(video: HTMLVideoElement, muted: boolean, volume: number) {
  const nativeEvent = new Event('volumechange');
  Object.defineProperty(nativeEvent, 'target', { value: video });

  const event = new Event('volume-change');
  Object.defineProperty(event, 'detail', { value: { muted, volume } });
  Object.defineProperty(event, 'triggers', {
    value: {
      findType: (type: string) => (type === 'volumechange' ? nativeEvent : undefined)
    }
  });
  return event;
}

describe('useNativeVideoMuteSync', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('ignores setup volume events before can-play settles and syncs native fullscreen changes afterwards', async () => {
    let muted = true;
    const setMuted = vi.fn((next: boolean) => {
      muted = next;
    });
    const player = document.createElement('div') as unknown as MediaPlayerElement;
    const video = document.createElement('video');
    player.appendChild(video);

    const Host = defineComponent({
      setup() {
        const playerRef = ref<MediaPlayerElement | null>(player);
        useNativeVideoMuteSync(playerRef, () => muted, setMuted);
        return {};
      },
      template: '<div />'
    });

    const wrapper = mount(Host);

    // Pre-can-play setup noise must be ignored
    video.muted = false;
    video.volume = 1;
    player.dispatchEvent(createVolumeEvent(video, false, 1));
    expect(setMuted).not.toHaveBeenCalled();

    // Even immediately on can-play before the next animation frame, setup noise is ignored
    player.setAttribute('data-can-play', '');
    player.dispatchEvent(new Event('can-play'));
    player.dispatchEvent(createVolumeEvent(video, false, 1));
    expect(setMuted).not.toHaveBeenCalled();

    // After the post-can-play frame settles, native volumechange syncs to global preference
    vi.advanceTimersByTime(20);
    player.dispatchEvent(createVolumeEvent(video, false, 1));
    expect(setMuted).toHaveBeenCalledTimes(1);
    expect(setMuted).toHaveBeenLastCalledWith(false);

    // Volume reduced to 0 counts as muted
    video.muted = false;
    video.volume = 0;
    player.dispatchEvent(createVolumeEvent(video, false, 0));
    expect(setMuted).toHaveBeenCalledTimes(2);
    expect(setMuted).toHaveBeenLastCalledWith(true);

    // Stale queued event that disagrees with live video state is ignored
    video.muted = false;
    video.volume = 1;
    player.dispatchEvent(createVolumeEvent(video, true, 0));
    expect(setMuted).toHaveBeenCalledTimes(2);

    // source-change resets initialization gate until next can-play settles
    player.dispatchEvent(new Event('source-change'));
    player.dispatchEvent(createVolumeEvent(video, false, 1));
    expect(setMuted).toHaveBeenCalledTimes(2);

    wrapper.unmount();
  });
});
