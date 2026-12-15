export const AUTH_REQUIRED_EVENT = 'foldergram:auth-required';
const AUTH_REQUIRED_HEADER = 'x-foldergram-auth-required';

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface RequestJsonInit extends RequestInit {
  /**
   * Request timeout in milliseconds.
   * Defaults to DEFAULT_REQUEST_TIMEOUT_MS for standard requests and 0 (disabled)
   * for known long-running mutations unless explicitly overridden.
   * Pass 0 (or a non-positive / non-finite number) to disable the timeout.
   */
  timeoutMs?: number;
}

const LONG_RUNNING_MUTATION_PATTERNS: readonly RegExp[] = [
  /^\/api\/admin\/rescan$/,
  /^\/api\/admin\/rebuild-index$/,
  /^\/api\/admin\/rebuild-thumbnails$/,
  /^\/api\/admin\/recovery-points$/,
  /^\/api\/admin\/places\/(?:geodata\/prepare|rebuild)$/,
  /^\/api\/admin\/local-ingest\/(?:scan|run|jobs\/[^/]+\/(?:run|retry-cleanup))$/,
  /^\/api\/admin\/local-admission\/(?:previews|batches\/[^/]+\/(?:execute|resume|repreview)|collections\/(?:previews|[^/]+\/(?:repreview|execute|resume|remaining-preview|cleanup-empty-parents)))$/,
  /^\/api\/admin\/local-review\//,
  /^\/api\/admin\/archive-catalog\/(?:download-tasks|metadata-tasks)\/plan$/,
  /^\/api\/admin\/upstream-radar\/(?:sources\/[^/]+\/(?:cold-start-preview|sync)|creators\/[^/]+\/confirm-legacy-coverage)$/,
  /^\/api\/admin\/upstream-radar\/unpack\/(?:scan|execute|execute-batch|jobs\/[^/]+\/(?:retry-cleanup|cleanup))$/,
  /^\/api\/admin\/work-tags\/(?:seed-builtin|auto-tag\/(?:preview|execute|clear)|[^/]+\/merge)$/,
  /^\/api\/works\/[^/]+\/removal$/,
  /^\/api\/work-removal-operations\/[^/]+\/retry$/
];

function resolveRequestPathname(input: RequestInfo | URL): string {
  const raw =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.pathname
        : input.url;
  try {
    return new URL(raw, 'http://localhost').pathname;
  } catch {
    return raw.split('?')[0] ?? raw;
  }
}

function resolveEffectiveTimeoutMs(
  input: RequestInfo | URL,
  method: string,
  explicitTimeoutMs?: number
): number {
  if (explicitTimeoutMs !== undefined) {
    return Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0 ? explicitTimeoutMs : 0;
  }

  if (method !== 'GET' && method !== 'HEAD') {
    const pathname = resolveRequestPathname(input);
    if (
      (method === 'DELETE' && /^\/api\/(?:posts|images)\/[^/]+$/.test(pathname))
      || LONG_RUNNING_MUTATION_PATTERNS.some((pattern) => pattern.test(pathname))
    ) {
      return 0;
    }
  }

  return DEFAULT_REQUEST_TIMEOUT_MS;
}

function createTimeoutError(timeoutMs: number): Error {
  const message = `Request timed out after ${timeoutMs}ms`;
  if (typeof DOMException === 'function') {
    return new DOMException(message, 'TimeoutError');
  }

  const error = new Error(message);
  error.name = 'TimeoutError';
  return error;
}

function createRequestSignal(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number
): { signal: AbortSignal | undefined; cleanup: () => void } {
  const normalizedCaller = callerSignal ?? undefined;
  if (timeoutMs <= 0) {
    return { signal: normalizedCaller, cleanup: () => {} };
  }

  if (normalizedCaller?.aborted) {
    return { signal: normalizedCaller, cleanup: () => {} };
  }

  const timeoutController = new AbortController();
  const timer = globalThis.setTimeout(() => {
    timeoutController.abort(createTimeoutError(timeoutMs));
  }, timeoutMs);

  if (!normalizedCaller) {
    return {
      signal: timeoutController.signal,
      cleanup: () => {
        globalThis.clearTimeout(timer);
      }
    };
  }

  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return {
      signal: AbortSignal.any([normalizedCaller, timeoutController.signal]),
      cleanup: () => {
        globalThis.clearTimeout(timer);
      }
    };
  }

  const combinedController = new AbortController();
  const forwardCallerAbort = () => {
    combinedController.abort(normalizedCaller.reason);
  };
  const forwardTimeoutAbort = () => {
    combinedController.abort(timeoutController.signal.reason);
  };
  normalizedCaller.addEventListener('abort', forwardCallerAbort, { once: true });
  timeoutController.signal.addEventListener('abort', forwardTimeoutAbort, { once: true });

  return {
    signal: combinedController.signal,
    cleanup: () => {
      globalThis.clearTimeout(timer);
      normalizedCaller.removeEventListener('abort', forwardCallerAbort);
      timeoutController.signal.removeEventListener('abort', forwardTimeoutAbort);
    }
  };
}

export class RequestError extends Error {
  readonly status: number;
  readonly payload: unknown;

  constructor(message: string, status: number, payload?: unknown) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
    this.payload = payload;
  }
}

export async function requestJson<T>(input: RequestInfo | URL, init?: RequestJsonInit): Promise<T> {
  const { timeoutMs: explicitTimeoutMs, signal: callerSignal, ...fetchInit } = init ?? {};
  const method = (fetchInit.method ?? 'GET').toUpperCase();
  const headers = new Headers(fetchInit.headers);
  const isSafeRead = method === 'GET' || method === 'HEAD';

  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    headers.set('x-foldergram-intent', '1');
  }

  const timeoutMs = resolveEffectiveTimeoutMs(input, method, explicitTimeoutMs);
  const { signal, cleanup } = createRequestSignal(callerSignal, timeoutMs);

  try {
    const response = await fetch(input, {
      ...fetchInit,
      cache: fetchInit.cache ?? (isSafeRead ? 'no-store' : undefined),
      credentials: 'same-origin',
      headers,
      ...(signal ? { signal } : {})
    });

    if (!response.ok) {
      let message = `Request failed with status ${response.status}`;
      let responsePayload: unknown;

      try {
        responsePayload = await response.json();
        if (
          responsePayload
          && typeof responsePayload === 'object'
          && 'message' in responsePayload
          && typeof responsePayload.message === 'string'
        ) {
          message = responsePayload.message;
        }
      } catch {
        const error = new RequestError(message, response.status, responsePayload);
        if (response.status === 401 && response.headers.get(AUTH_REQUIRED_HEADER) === '1' && typeof window !== 'undefined') {
          window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
        }
        return Promise.reject(error);
      }

      const error = new RequestError(message, response.status, responsePayload);
      if (response.status === 401 && response.headers.get(AUTH_REQUIRED_HEADER) === '1' && typeof window !== 'undefined') {
        window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
      }
      throw error;
    }

    return (await response.json()) as T;
  } finally {
    cleanup();
  }
}
