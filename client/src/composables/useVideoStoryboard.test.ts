import { defineComponent, ref } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTH_REQUIRED_EVENT } from '../api/http';
import { useAuthStore } from '../stores/auth';
import type { VideoStoryboardPayload } from '../types/api';
import { clearVideoStoryboardCache, toVidstackStoryboard, useVideoStoryboard } from './useVideoStoryboard';

enableAutoUnmount(afterEach);

function makePayload(id: number, overrides: Partial<VideoStoryboardPayload> = {}): VideoStoryboardPayload {
  return {
    version: `v-${id}`,
    sheetUrl: `/api/gallery/media/${id}/storyboard-sheet?v=v-${id}`,
    tileWidth: 160,
    tileHeight: 90,
    cols: 5,
    rows: 2,
    count: 10,
    durationSec: 40,
    tiles: [
      { startTime: 0, x: 0, y: 0 },
      { startTime: 4, x: 160, y: 0 }
    ],
    ...overrides
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

describe('useVideoStoryboard', () => {
  let pinia: Pinia;

  beforeEach(() => {
    vi.useFakeTimers();
    pinia = createPinia();
    setActivePinia(pinia);
    clearVideoStoryboardCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('normalizes relative sheetUrl to absolute URL and forces tiles[0].startTime === 0', () => {
    const parsed = toVidstackStoryboard(
      makePayload(7, {
        tiles: [
          { startTime: 2.5, x: 0, y: 0 },
          { startTime: 6.5, x: 160, y: 0 }
        ]
      })
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.url).toMatch(/^https?:\/\/.+\/api\/gallery\/media\/7\/storyboard-sheet\?v=v-7$/);
    expect(parsed!.tiles[0].startTime).toBe(0);
    expect(parsed!.tiles[1].startTime).toBe(6.5);
  });

  it('enforces Adjustment #2: waits 1,000ms after playbackStable turns true, cancels on instability, and triggers immediately on scrub intent', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(makePayload(11)));
    vi.stubGlobal('fetch', fetchMock);

    const mediaId = ref<number | null>(11);
    const enabled = ref(true);
    const storyboardReady = ref(false);
    const playbackStable = ref(false);

    const Harness = defineComponent({
      setup() {
        return useVideoStoryboard({
          scope: 'gallery',
          mediaId: () => mediaId.value,
          enabled: () => enabled.value,
          storyboardReady: () => storyboardReady.value,
          playbackStable: () => playbackStable.value
        });
      },
      template: '<div />'
    });

    const wrapper = mount(Harness, { global: { plugins: [pinia] } });
    await flushPromises();

    // Still loading/buffering (playbackStable=false): 0 fetches even after 5s
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).not.toHaveBeenCalled();

    // Becomes stable -> drops unstable before 1s -> timer cancelled, 0 fetches
    playbackStable.value = true;
    await flushPromises();
    await vi.advanceTimersByTimeAsync(700);
    expect(fetchMock).not.toHaveBeenCalled();
    playbackStable.value = false;
    await flushPromises();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).not.toHaveBeenCalled();

    // Stable again -> still 0 at 999ms, triggers at 1000ms
    playbackStable.value = true;
    await flushPromises();
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/gallery/media/11/storyboard',
      expect.objectContaining({ method: 'GET', credentials: 'same-origin' })
    );
    expect(wrapper.vm.storyboard?.tileWidth).toBe(160);

    // Switch to media 12 (cold, playbackStable=false): triggerNow() bypasses 1s wait immediately
    fetchMock.mockResolvedValueOnce(jsonResponse(makePayload(12)));
    playbackStable.value = false;
    mediaId.value = 12;
    await flushPromises();
    expect(wrapper.vm.storyboard).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    wrapper.vm.triggerNow();
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/gallery/media/12/storyboard',
      expect.objectContaining({ method: 'GET' })
    );
    expect(wrapper.vm.storyboard?.url).toContain('/api/gallery/media/12/storyboard-sheet?v=v-12');
  });

  it('fetches immediately when storyboardReady warm hint is true and aborts in-flight requests on media switch or unmount', async () => {
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>(() => {});
    });
    vi.stubGlobal('fetch', fetchMock);

    const mediaId = ref(21);
    const enabled = ref(true);
    const storyboardReady = ref(true);

    const Harness = defineComponent({
      setup() {
        return useVideoStoryboard({
          scope: 'reels',
          mediaId: () => mediaId.value,
          enabled: () => enabled.value,
          storyboardReady: () => storyboardReady.value,
          playbackStable: () => false
        });
      },
      template: '<div />'
    });

    const wrapper = mount(Harness, { global: { plugins: [pinia] } });
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/reels/media/21/storyboard', expect.any(Object));
    expect(signals[0]?.aborted).toBe(false);

    // Switching media immediately aborts previous request
    mediaId.value = 22;
    await flushPromises();
    expect(signals[0]?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signals[1]?.aborted).toBe(false);

    // Unmounting aborts active request
    wrapper.unmount();
    expect(signals[1]?.aborted).toBe(true);
  });

  it('degrades silently without emitting AUTH_REQUIRED_EVENT, does not permanently blacklist 503, and scopes 404 negative cache by auth access key', async () => {
    const authEvents = vi.fn();
    window.addEventListener(AUTH_REQUIRED_EVENT, authEvents);
    try {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ code: 'AUTH_REQUIRED' }, 401))
        .mockResolvedValueOnce(jsonResponse({ code: 'VOLUME_OFFLINE' }, 503))
        .mockResolvedValueOnce(jsonResponse({ code: 'STORYBOARD_UNAVAILABLE' }, 404))
        .mockResolvedValueOnce(jsonResponse(makePayload(31), 200));
      vi.stubGlobal('fetch', fetchMock);

      const authStore = useAuthStore();
      authStore.authenticated = false;
      authStore.role = 'anonymous';

      const Harness = defineComponent({
        setup() {
          return useVideoStoryboard({
            scope: 'gallery',
            mediaId: () => 31,
            enabled: () => true,
            playbackStable: () => false
          });
        },
        template: '<div />'
      });

      const wrapper = mount(Harness, { global: { plugins: [pinia] } });
      // 401 -> silent, no AUTH_REQUIRED_EVENT, enters transient cooldown (not permanently blacklisted)
      wrapper.vm.triggerNow();
      await flushPromises();
      expect(authEvents).not.toHaveBeenCalled();
      expect(wrapper.vm.storyboard).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Repeated hover within 30s cooldown is suppressed
      wrapper.vm.triggerNow();
      await flushPromises();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // After 30s cooldown expires -> retries -> 503 enters fresh 30s cooldown
      await vi.advanceTimersByTimeAsync(30_000);
      wrapper.vm.triggerNow();
      await flushPromises();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Repeated hover within 30s after 503 (e.g. offline volume) is suppressed (prevents 503 storm)
      await vi.advanceTimersByTimeAsync(15_000);
      wrapper.vm.triggerNow();
      await flushPromises();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // After full 30s cooldown expires -> retries -> 404 while anonymous is cached for anonymous access key
      await vi.advanceTimersByTimeAsync(15_000);
      wrapper.vm.triggerNow();
      await flushPromises();
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // Same anonymous state -> negative cache hit even after cooldown window (no extra fetch)
      await vi.advanceTimersByTimeAsync(60_000);
      wrapper.vm.triggerNow();
      await flushPromises();
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // User logs in -> mediaAccessKey changes -> retries immediately and succeeds!
      authStore.authenticated = true;
      authStore.role = 'admin';
      await flushPromises();
      wrapper.vm.triggerNow();
      await flushPromises();
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(wrapper.vm.storyboard?.url).toContain('/api/gallery/media/31/storyboard-sheet?v=v-31');
    } finally {
      window.removeEventListener(AUTH_REQUIRED_EVENT, authEvents);
    }
  });

  it('does not trigger transient cooldown when an in-flight request is intentionally aborted by media switch', async () => {
    let callCount = 0;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abortErr = new Error('aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        });
      }
      return Promise.resolve(jsonResponse(makePayload(41), 200));
    });
    vi.stubGlobal('fetch', fetchMock);

    const mediaId = ref(41);
    const Harness = defineComponent({
      setup() {
        return useVideoStoryboard({
          scope: 'gallery',
          mediaId: () => mediaId.value,
          enabled: () => true,
          playbackStable: () => false
        });
      },
      template: '<div />'
    });

    const wrapper = mount(Harness, { global: { plugins: [pinia] } });
    wrapper.vm.triggerNow();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Switch away (aborts in-flight fetch for 41) then immediately switch back
    mediaId.value = 42;
    await flushPromises();
    mediaId.value = 41;
    await flushPromises();

    // Media 41 must NOT be in 30s cooldown after intentional abort
    wrapper.vm.triggerNow();
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(wrapper.vm.storyboard?.url).toContain('/api/gallery/media/41/storyboard-sheet?v=v-41');
  });
});
