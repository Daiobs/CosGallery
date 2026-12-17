import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_REQUEST_TIMEOUT_MS, requestJson } from './http';

function createAbortableFetchMock() {
  return vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    return new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      signal?.addEventListener(
        'abort',
        () => {
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        },
        { once: true }
      );
    });
  });
}

describe('requestJson', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses no-store caching for safe reads by default', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ ok: true })
    });
    vi.stubGlobal('fetch', fetchMock);

    await requestJson('/api/feed');

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/feed',
      expect.objectContaining({
        cache: 'no-store',
        credentials: 'same-origin'
      })
    );
  });

  it('preserves an explicit cache mode when one is provided', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ ok: true })
    });
    vi.stubGlobal('fetch', fetchMock);

    await requestJson('/api/feed', {
      cache: 'reload'
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/feed',
      expect.objectContaining({
        cache: 'reload'
      })
    );
  });

  it('aborts standard requests after the default timeout and clears the timer on completion', async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const fetchMock = createAbortableFetchMock();
    vi.stubGlobal('fetch', fetchMock);

    const pending = requestJson('/api/feed');
    const rejection = expect(pending).rejects.toThrow(`Request timed out after ${DEFAULT_REQUEST_TIMEOUT_MS}ms`);

    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS);
    await rejection;
    expect(clearTimeoutSpy).toHaveBeenCalled();

    // Ensure timeoutMs is never leaked to fetch options and timer is cleaned up on fast success.
    clearTimeoutSpy.mockClear();
    const fastFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ ok: true })
    });
    vi.stubGlobal('fetch', fastFetch);

    await requestJson('/api/feed', { timeoutMs: 2500 });
    expect(fastFetch.mock.calls[0]?.[1]).not.toHaveProperty('timeoutMs');
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('supports external AbortSignal cancellation combined with timeout and cleans up listeners', async () => {
    vi.useFakeTimers();
    const fetchMock = createAbortableFetchMock();
    vi.stubGlobal('fetch', fetchMock);

    const controller = new AbortController();
    const pending = requestJson('/api/feed', { signal: controller.signal, timeoutMs: 10_000 });
    const reason = new Error('User cancelled');
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(vi.getTimerCount()).toBe(0);

    // Timeout still triggers even when an un-aborted external AbortSignal is provided.
    const slowController = new AbortController();
    const timedPending = requestJson('/api/feed', { signal: slowController.signal, timeoutMs: 1200 });
    const timedRejection = expect(timedPending).rejects.toThrow('Request timed out after 1200ms');
    await vi.advanceTimersByTimeAsync(1200);
    await timedRejection;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('supports fallback signal composition when AbortSignal.any is unavailable', async () => {
    vi.useFakeTimers();
    const originalAny = AbortSignal.any;
    Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined });
    try {
      const fetchMock = createAbortableFetchMock();
      vi.stubGlobal('fetch', fetchMock);

      const controller = new AbortController();
      const removeListenerSpy = vi.spyOn(controller.signal, 'removeEventListener');
      const pending = requestJson('/api/feed', { signal: controller.signal, timeoutMs: 5000 });
      const reason = new Error('Cancelled via fallback');
      controller.abort(reason);

      await expect(pending).rejects.toBe(reason);
      expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      Object.defineProperty(AbortSignal, 'any', { configurable: true, value: originalAny });
    }
  });

  it.each(['/api/posts/42', '/api/images/42'])(
    'allows permanent deletion at %s to run until caller cancellation or an explicit timeout',
    async (endpoint) => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', createAbortableFetchMock());

      const controller = new AbortController();
      const pending = requestJson(endpoint, { method: 'DELETE', signal: controller.signal });
      expect(vi.getTimerCount()).toBe(0);
      const reason = new Error('User cancelled');
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);

      const timed = requestJson(endpoint, { method: 'DELETE', timeoutMs: 1200 });
      const rejection = expect(timed).rejects.toThrow('Request timed out after 1200ms');
      await vi.advanceTimersByTimeAsync(1200);
      await rejection;
    }
  );

  it.each([
    ['GET', '/api/posts/42'],
    ['GET', '/api/images/42'],
    ['POST', '/api/posts/42'],
    ['POST', '/api/posts/42/trash'],
    ['POST', '/api/posts/42/restore'],
    ['DELETE', '/api/posts/42/like'],
    ['DELETE', '/api/images/']
  ])('keeps the default timeout for %s %s', async (method, endpoint) => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', createAbortableFetchMock());

    const pending = requestJson(endpoint, { method });
    const rejection = expect(pending).rejects.toThrow(`Request timed out after ${DEFAULT_REQUEST_TIMEOUT_MS}ms`);
    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS);
    await rejection;
  });

  it('disables default timeout when timeoutMs is 0 or for known long-running mutations', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ ok: true })
    });
    vi.stubGlobal('fetch', fetchMock);

    await requestJson('/api/feed', { timeoutMs: 0 });
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeUndefined();

    for (const endpoint of ['/api/posts/42', '/api/images/42']) {
      fetchMock.mockClear();
      await requestJson(endpoint, { method: 'DELETE' });
      expect(fetchMock.mock.calls[0]?.[1]?.signal, endpoint).toBeUndefined();
    }

    for (const endpoint of [
      '/api/admin/rescan',
      '/api/admin/rebuild-index',
      '/api/admin/rebuild-thumbnails',
      '/api/admin/recovery-points',
      '/api/admin/local-admission/batches/b1/execute',
      '/api/admin/upstream-radar/unpack/scan',
      '/api/admin/upstream-radar/unpack/execute',
      '/api/admin/upstream-radar/unpack/execute-batch',
      '/api/admin/upstream-radar/unpack/jobs/42/retry-cleanup',
      '/api/admin/upstream-radar/unpack/jobs/42/cleanup',
      '/api/admin/work-tags/seed-builtin',
      '/api/admin/work-tags/auto-tag/preview',
      '/api/admin/work-tags/auto-tag/execute',
      '/api/admin/work-tags/auto-tag/clear',
      '/api/admin/work-tags/42/merge'
    ]) {
      fetchMock.mockClear();
      await requestJson(endpoint, { method: 'POST' });
      expect(fetchMock.mock.calls[0]?.[1]?.signal, endpoint).toBeUndefined();
    }

    // Retired Stage 1-3 endpoints and non-exempt mutations keep the default timeout signal.
    for (const endpoint of [
      '/api/admin/upstream-radar/unpack/passwords',
      '/api/admin/local-ingest/run',
      '/api/admin/archive-catalog/download-tasks/plan',
      '/api/admin/archive-catalog/metadata-tasks/plan'
    ]) {
      fetchMock.mockClear();
      await requestJson(endpoint, { method: 'POST' });
      expect(fetchMock.mock.calls[0]?.[1]?.signal, endpoint).toBeInstanceOf(AbortSignal);
    }

    // Explicit timeoutMs still overrides long-running exemption.
    fetchMock.mockClear();
    await requestJson('/api/admin/rescan', { method: 'POST', timeoutMs: 120_000 });
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });
});
