import { defineComponent, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaPlayerElement } from 'vidstack/elements';

import { useVideoFrameReady } from './useVideoFrameReady';

describe('useVideoFrameReady', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('holds hasFrame false until requestVideoFrameCallback fires and resets on source change', async () => {
    const player = document.createElement('div') as unknown as MediaPlayerElement;
    const video = document.createElement('video') as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
      cancelVideoFrameCallback?: (id: number) => void;
    };
    Object.defineProperty(video, 'readyState', { configurable: true, value: 2 });
    let frameCallback: (() => void) | null = null;
    const cancelSpy = vi.fn();
    video.requestVideoFrameCallback = vi.fn((cb) => {
      frameCallback = cb;
      return 77;
    });
    video.cancelVideoFrameCallback = cancelSpy;
    player.appendChild(video);

    const sourceKey = ref<string | null>('1:/previews/1.mp4');
    let state!: ReturnType<typeof useVideoFrameReady>;
    const Host = defineComponent({
      setup() {
        state = useVideoFrameReady(ref<MediaPlayerElement | null>(player), () => sourceKey.value);
        return {};
      },
      template: '<div />'
    });

    const wrapper = mount(Host);
    expect(state.hasFrame.value).toBe(false);
    expect(video.requestVideoFrameCallback).toHaveBeenCalledTimes(1);

    // Painted video frame arrives -> reveals video
    frameCallback?.();
    expect(state.hasFrame.value).toBe(true);

    // Source changes -> holds poster again until next decoded frame
    sourceKey.value = '2:/previews/2.mp4';
    await flushPromises();
    expect(state.hasFrame.value).toBe(false);

    // Unmounting cancels pending video frame callback
    wrapper.unmount();
    expect(cancelSpy).toHaveBeenCalledWith(77);
  });

  it('falls back to loadeddata + two paint frames when requestVideoFrameCallback is unavailable', async () => {
    const player = document.createElement('div') as unknown as MediaPlayerElement;
    const video = document.createElement('video');
    let readyState = 1;
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => readyState });
    player.appendChild(video);

    let state!: ReturnType<typeof useVideoFrameReady>;
    const Host = defineComponent({
      setup() {
        state = useVideoFrameReady(ref<MediaPlayerElement | null>(player), () => '3:/previews/3.mp4');
        return {};
      },
      template: '<div />'
    });

    const wrapper = mount(Host);
    expect(state.hasFrame.value).toBe(false);

    readyState = 2;
    video.dispatchEvent(new Event('loadeddata'));
    expect(state.hasFrame.value).toBe(false);

    // First rAF is not enough; poster stays through a compositor paint
    vi.advanceTimersByTime(16);
    expect(state.hasFrame.value).toBe(false);

    vi.advanceTimersByTime(16);
    expect(state.hasFrame.value).toBe(true);

    wrapper.unmount();
  });
});
