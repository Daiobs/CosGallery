import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const swPath = path.join(clientDir, 'public', 'sw.js');
const viteConfigPath = path.join(clientDir, 'vite.config.ts');
const rawSwSource = readFileSync(swPath, 'utf-8');
const rawViteConfigSource = readFileSync(viteConfigPath, 'utf-8');
const SW_CACHE_VERSION_PLACEHOLDER = '__COSGALLERY_SW_CACHE_VERSION__';

interface MockCache {
  addAll: ReturnType<typeof vi.fn>;
  match: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  store: Map<string, Response>;
}

function createSwHarness(options: {
  source?: string;
  hostname?: string;
  origin?: string;
  initialCaches?: Record<string, Record<string, Response>>;
  fetchImpl?: (request: Request) => Promise<Response>;
} = {}) {
  const hostname = options.hostname ?? 'gallery.example.test';
  const origin = options.origin ?? `https://${hostname}`;
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const cacheMap = new Map<string, MockCache>();

  const requestKey = (request: Request | string) =>
    typeof request === 'string' ? new URL(request, origin).href : new URL(request.url, origin).href;

  const ensureCache = (name: string): MockCache => {
    let existing = cacheMap.get(name);
    if (!existing) {
      const store = new Map<string, Response>();
      existing = {
        store,
        addAll: vi.fn(async (urls: string[]) => {
          for (const url of urls) {
            store.set(requestKey(url), new Response(`shell:${url}`, { status: 200 }));
          }
        }),
        match: vi.fn(async (request: Request | string) => store.get(requestKey(request))),
        put: vi.fn(async (request: Request | string, response: Response) => {
          store.set(requestKey(request), response);
        }),
        delete: vi.fn(async (request: Request | string) => store.delete(requestKey(request)))
      };
      cacheMap.set(name, existing);
    }
    return existing;
  };

  if (options.initialCaches) {
    for (const [cacheName, entries] of Object.entries(options.initialCaches)) {
      const cache = ensureCache(cacheName);
      for (const [url, response] of Object.entries(entries)) {
        cache.store.set(requestKey(url), response);
      }
    }
  }

  const cachesMock = {
    open: vi.fn(async (name: string) => ensureCache(name)),
    keys: vi.fn(async () => [...cacheMap.keys()]),
    delete: vi.fn(async (name: string) => cacheMap.delete(name)),
    match: vi.fn(async (request: Request | string) => {
      const key = requestKey(request);
      for (const cache of cacheMap.values()) {
        const hit = cache.store.get(key);
        if (hit) {
          return hit;
        }
      }
      return undefined;
    })
  };

  const fetchMock = vi.fn(
    options.fetchImpl ??
      (async () => new Response('ok', { status: 200, headers: { 'cache-control': 'public, max-age=3600' } }))
  );

  const selfMock = {
    location: {
      hostname,
      origin,
      href: `${origin}/sw.js`
    },
    skipWaiting: vi.fn(),
    clients: {
      claim: vi.fn()
    },
    addEventListener: vi.fn((type: string, listener: (event: unknown) => void) => {
      const current = listeners.get(type) ?? [];
      current.push(listener);
      listeners.set(type, current);
    })
  };

  const context = vm.createContext({
    self: selfMock,
    caches: cachesMock,
    fetch: fetchMock,
    URL,
    Response,
    Request,
    Headers,
    Set,
    Promise
  });

  vm.runInContext(options.source ?? rawSwSource, context);

  async function dispatchLifecycle(type: 'install' | 'activate') {
    const waited: Promise<unknown>[] = [];
    for (const listener of listeners.get(type) ?? []) {
      listener({
        waitUntil(promise: Promise<unknown>) {
          waited.push(promise);
        }
      });
    }
    await Promise.all(waited);
  }

  async function dispatchFetch(
    urlPath: string,
    init: RequestInit & { mode?: RequestMode } = {}
  ): Promise<{ intercepted: boolean; response?: Response }> {
    let responsePromise: Promise<Response> | undefined;
    const url = new URL(urlPath, origin).href;
    const request = {
      url,
      method: (init.method ?? 'GET').toUpperCase(),
      mode: init.mode ?? 'cors',
      headers: new Headers(init.headers)
    } as unknown as Request;

    for (const listener of listeners.get('fetch') ?? []) {
      listener({
        request,
        respondWith(promise: Promise<Response> | Response) {
          responsePromise = Promise.resolve(promise);
        }
      });
    }

    if (!responsePromise) {
      return { intercepted: false };
    }
    return { intercepted: true, response: await responsePromise };
  }

  return {
    selfMock,
    cachesMock,
    cacheMap,
    fetchMock,
    dispatchLifecycle,
    dispatchFetch
  };
}

describe('service worker (sw.js) and build-stamped cache versioning', () => {
  it('uses a build-stamped cache placeholder wired in vite.config.ts instead of fixed foldergram-v3', () => {
    expect(rawSwSource).toContain(SW_CACHE_VERSION_PLACEHOLDER);
    expect(rawSwSource).not.toContain('foldergram-v3');
    expect(rawViteConfigSource).toContain(SW_CACHE_VERSION_PLACEHOLDER);
    expect(rawViteConfigSource).toContain('stampServiceWorkerSource');
  });

  it.each(['localhost', '127.0.0.1', '::1', '[::1]'])('bypasses precaching and fetch interception on loopback hostname %s', async (hostname) => {
    const origin = hostname.includes(':') && !hostname.startsWith('[')
      ? `http://[${hostname}]:4141`
      : `http://${hostname}:4141`;
    const harness = createSwHarness({ hostname, origin });

    await harness.dispatchLifecycle('install');
    expect(harness.selfMock.skipWaiting).toHaveBeenCalledTimes(1);
    expect(harness.cachesMock.open).not.toHaveBeenCalled();

    const result = await harness.dispatchFetch('/assets/app-123.js');
    expect(result.intercepted).toBe(false);
    expect(harness.fetchMock).not.toHaveBeenCalled();
  });

  it('evicts legacy foldergram-v3 and prior build-stamped caches on activate', async () => {
    const stamp = 'v1.2.2-aaaaaaaaaaaa-bbbbbbbb-1796209200000';
    const stamped = rawSwSource.replaceAll(SW_CACHE_VERSION_PLACEHOLDER, stamp);
    const harness = createSwHarness({
      source: stamped,
      initialCaches: {
        'foldergram-v3-app-shell': {},
        'foldergram-v3-runtime': {},
        'cosgallery-v1.2.2-oldcommit-runtime': {}
      }
    });

    await harness.dispatchLifecycle('install');
    await harness.dispatchLifecycle('activate');

    expect([...harness.cacheMap.keys()]).toEqual([`cosgallery-${stamp}-app-shell`]);
    expect(harness.selfMock.clients.claim).toHaveBeenCalledTimes(1);
  });

  it('uses safe cosgallery-dev cache fallback when unstamped in dev mode', async () => {
    const harness = createSwHarness({ source: rawSwSource });
    await harness.dispatchLifecycle('install');
    expect([...harness.cacheMap.keys()]).toContain('cosgallery-dev-app-shell');
  });

  it('always fetches /build-info.json network-first and never caches or serves stale build-info', async () => {
    const staleCached = new Response(JSON.stringify({ commit: 'stale-old' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
    const freshNetwork = new Response(JSON.stringify({ commit: 'fresh-new' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
    const harness = createSwHarness({
      initialCaches: {
        'cosgallery-dev-runtime': {
          '/build-info.json': staleCached
        }
      },
      fetchImpl: async () => freshNetwork
    });

    const result = await harness.dispatchFetch('/build-info.json');
    expect(result.intercepted).toBe(true);
    expect(harness.fetchMock).toHaveBeenCalledTimes(1);
    expect(await result.response!.json()).toEqual({ commit: 'fresh-new' });

    // Network failure on /build-info.json must NOT fall back to stale build identity.
    harness.fetchMock.mockRejectedValueOnce(new Error('offline'));
    const offlineResult = await harness.dispatchFetch('/build-info.json');
    expect(offlineResult.intercepted).toBe(true);
    expect(offlineResult.response!.type).toBe('error');
  });

  it('never caches responses with Cache-Control no-cache or no-store and forces network-first over stale no-cache entries', async () => {
    const harness = createSwHarness({
      fetchImpl: async (req) => {
        if (req.url.endsWith('/no-cache.json')) {
          return new Response('fresh-no-cache', {
            status: 200,
            headers: { 'cache-control': 'no-cache, must-revalidate' }
          });
        }
        if (req.url.endsWith('/no-store.json')) {
          return new Response('fresh-no-store', {
            status: 200,
            headers: { 'cache-control': 'private, no-store' }
          });
        }
        return new Response('immutable-asset', {
          status: 200,
          headers: { 'cache-control': 'public, max-age=31536000, immutable' }
        });
      }
    });

    const noCacheRes = await harness.dispatchFetch('/no-cache.json');
    expect(await noCacheRes.response!.text()).toBe('fresh-no-cache');
    const noStoreRes = await harness.dispatchFetch('/no-store.json');
    expect(await noStoreRes.response!.text()).toBe('fresh-no-store');

    const runtimeCache = harness.cacheMap.get('cosgallery-dev-runtime');
    expect(runtimeCache).toBeUndefined();

    // Pre-seed a stale entry that carried Cache-Control: no-cache -> MUST still hit network first.
    const cache = await harness.cachesMock.open('cosgallery-dev-runtime');
    await cache.put(
      'https://gallery.example.test/no-cache.json',
      new Response('stale-no-cache', { status: 200, headers: { 'cache-control': 'no-cache' } })
    );
    const revalidated = await harness.dispatchFetch('/no-cache.json');
    expect(await revalidated.response!.text()).toBe('fresh-no-cache');
    expect(cache.store.has('https://gallery.example.test/no-cache.json')).toBe(false);

    // Cacheable immutable asset IS stored in runtime cache and reused on second fetch.
    const asset1 = await harness.dispatchFetch('/assets/app-123.js');
    expect(await asset1.response!.text()).toBe('immutable-asset');
    const fetchCallsAfterFirst = harness.fetchMock.mock.calls.length;
    const asset2 = await harness.dispatchFetch('/assets/app-123.js');
    expect(await asset2.response!.text()).toBe('immutable-asset');
    expect(harness.fetchMock.mock.calls.length).toBe(fetchCallsAfterFirst);
  });
});
