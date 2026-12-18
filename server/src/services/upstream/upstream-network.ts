import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';

import { shutdownCoordinator } from '../shutdown-coordinator.js';

export const DEFAULT_UPSTREAM_FETCH_TIMEOUT_MS = 20_000;
export const DEFAULT_UPSTREAM_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_UPSTREAM_REDIRECT_HOPS = 3;

export class UpstreamNetworkError extends Error {
  readonly upstreamStatus?: number;
  readonly upstreamErrorCode?: string;

  constructor(
    message: string,
    readonly code:
      | 'INVALID_DOMAIN'
      | 'SSRF_BLOCKED'
      | 'REDIRECT_LIMIT'
      | 'RESPONSE_TOO_LARGE'
      | 'CATEGORY_NOT_FOUND'
      | 'HTTP_ERROR'
      | 'NETWORK_ERROR'
      | 'SHUTTING_DOWN',
    readonly status = 400,
    details?: { upstreamStatus?: number; upstreamErrorCode?: string }
  ) {
    super(message);
    this.name = 'UpstreamNetworkError';
    this.upstreamStatus = details?.upstreamStatus;
    this.upstreamErrorCode = details?.upstreamErrorCode;
  }
}

export type DnsLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

export type FetchLike = typeof fetch;

export interface UpstreamFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowedHostnames?: ReadonlySet<string>;
  fetchImpl?: FetchLike;
  dnsLookupImpl?: DnsLookupFn;
  signal?: AbortSignal;
}

export interface UpstreamHttpResponse {
  status: number;
  url: string;
  headers: Headers;
  bodyText: string;
}

const DOMAIN_HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/**
 * Canonical de-domained identifier contract shared across upstream_subscriptions,
 * archive_catalog_collections, archive_catalog_creator_sources, source_evidence_pages,
 * companion-read-service, and resource-catalog-builder.
 */
export function formatCanonicalPostCollectionId(wpPostId: number): string {
  if (!Number.isSafeInteger(wpPostId) || wpPostId <= 0) {
    throw new Error(`Invalid WordPress post id: ${wpPostId}`);
  }
  return `post:${wpPostId}`;
}

export function formatCanonicalPostCreatorSourceId(wpPostId: number): string {
  return `collection:${formatCanonicalPostCollectionId(wpPostId)}`;
}

export function parseCanonicalPostCollectionId(value: string | null | undefined): number | null {
  if (typeof value !== 'string') return null;
  const match = /^post:([1-9]\d*)$/u.exec(value.trim());
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function extractPostIdFromHtmlPath(pathname: string): number | null {
  const cleaned = pathname.replace(/\/+$/u, '');
  const match = /^\/([1-9]\d*)(?:\.html)?$/u.exec(cleaned);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function buildMirrorPostUrl(domain: string | null | undefined, sourceCollectionId: string): string | null {
  if (!domain) return null;
  const wpPostId = parseCanonicalPostCollectionId(sourceCollectionId);
  if (!wpPostId) return null;
  try {
    const normalized = normalizeMirrorDomain(domain);
    return `https://${normalized}/${wpPostId}.html`;
  } catch {
    return null;
  }
}

/**
 * Normalizes and validates a mirror domain entry (hostname only, no scheme/path/port/creds,
 * blocks raw IP addresses, localhost, and internal suffixes).
 */
export function normalizeMirrorDomain(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new UpstreamNetworkError('镜像域名不能为空。', 'INVALID_DOMAIN', 400);
  }
  let hostname = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new UpstreamNetworkError(`无效的镜像域名：${trimmed}`, 'INVALID_DOMAIN', 400);
    }
    if (parsed.protocol !== 'https:') {
      throw new UpstreamNetworkError('镜像域名仅允许 HTTPS 协议。', 'SSRF_BLOCKED', 400);
    }
    if (parsed.username || parsed.password || parsed.port || (parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
      throw new UpstreamNetworkError('镜像域名只允许填写纯主机名（不含路径、端口、参数或认证信息）。', 'INVALID_DOMAIN', 400);
    }
    hostname = parsed.hostname;
  }
  hostname = hostname.toLowerCase().replace(/\.+$/u, '');
  if (!hostname || hostname.length > 253) {
    throw new UpstreamNetworkError('镜像域名格式无效。', 'INVALID_DOMAIN', 400);
  }
  if (net.isIP(hostname) !== 0) {
    throw new UpstreamNetworkError('镜像域名不允许直接填写 IP 地址。', 'SSRF_BLOCKED', 400);
  }
  if (isBlockedHostname(hostname) || !DOMAIN_HOSTNAME_RE.test(hostname)) {
    throw new UpstreamNetworkError(`镜像域名不合法或指向保留主机：${hostname}`, 'SSRF_BLOCKED', 400);
  }
  return hostname;
}

export function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/u, '');
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.home.arpa') ||
    lower.endsWith('.lan') ||
    lower.endsWith('.localdomain')
  ) {
    return true;
  }
  return false;
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function isBlockedIpv4(ip: string): boolean {
  const n = parseIpv4ToUint32(ip);
  if (n === null) return true;
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  const c = (n >>> 8) & 0xff;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  // Note: 198.18.0.0/15 (RFC 2544) is intentionally permitted after DNS lookup of
  // an allowlisted public HTTPS hostname because desktop TUN proxies (Clash / Mihomo /
  // Sing-box / Surge) allocate Fake-IP addresses from 198.18.0.0/15 while enforcing
  // outbound HTTPS TLS verification for the real remote host. Raw IP literals remain
  // rejected before DNS lookup by net.isIP(hostname) !== 0.
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function expandIpv6Groups(raw: string): number[] | null {
  const withoutZone = raw.split('%')[0]!.toLowerCase();
  // Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1)
  const ipv4TailMatch = /^(.*):(\d+\.\d+\.\d+\.\d+)$/.exec(withoutZone);
  let text = withoutZone;
  if (ipv4TailMatch) {
    const v4 = parseIpv4ToUint32(ipv4TailMatch[2]!);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    text = `${ipv4TailMatch[1]}:${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const full = [...left, ...Array.from({ length: Math.max(0, missing) }, () => '0'), ...right];
  if (full.length !== 8) return null;
  const groups: number[] = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

export function isBlockedIpAddress(address: string): boolean {
  const cleaned = address.trim().replace(/^\[|\]$/g, '').split('%')[0]!;
  const kind = net.isIP(cleaned);
  if (kind === 4) {
    return isBlockedIpv4(cleaned);
  }
  if (kind === 6) {
    const g = expandIpv6Groups(cleaned);
    if (!g) return true;
    const isAllZero = g.every((v) => v === 0);
    const isLoopback = g.slice(0, 7).every((v) => v === 0) && g[7] === 1;
    if (isAllZero || isLoopback) return true;
    // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96 or NAT64 64:ff9b::/96
    const isV4Mapped = g.slice(0, 5).every((v) => v === 0) && g[5] === 0xffff;
    const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    const isV4Compat = g.slice(0, 6).every((v) => v === 0);
    if (isV4Mapped || isNat64 || isV4Compat) {
      const hi = g[6]!;
      const lo = g[7]!;
      const ipv4 = `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedIpv4(ipv4);
    }
    const first = g[0]!;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA private
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (first === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 documentation
    if (first === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard-only
    return false;
  }
  return true;
}

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({ address: entry.address, family: entry.family }));
};

export async function assertSafeUpstreamUrl(
  rawUrl: string,
  options: {
    allowedHostnames?: ReadonlySet<string>;
    dnsLookupImpl?: DnsLookupFn;
  } = {}
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UpstreamNetworkError(`非法上游 URL：${rawUrl}`, 'INVALID_DOMAIN', 400);
  }
  if (parsed.protocol !== 'https:') {
    throw new UpstreamNetworkError('上游请求仅允许 HTTPS 协议。', 'SSRF_BLOCKED', 400);
  }
  if (parsed.username || parsed.password) {
    throw new UpstreamNetworkError('上游 URL 不允许携带认证信息。', 'SSRF_BLOCKED', 400);
  }
  if (parsed.port && parsed.port !== '443') {
    throw new UpstreamNetworkError('上游 HTTPS 请求仅允许默认 443 端口。', 'SSRF_BLOCKED', 400);
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/u, '');
  if (!hostname || net.isIP(hostname) !== 0 || isBlockedHostname(hostname) || !DOMAIN_HOSTNAME_RE.test(hostname)) {
    throw new UpstreamNetworkError(`拒绝访问保留或非法主机：${hostname}`, 'SSRF_BLOCKED', 400);
  }
  if (options.allowedHostnames && options.allowedHostnames.size > 0 && !options.allowedHostnames.has(hostname)) {
    throw new UpstreamNetworkError(`重定向或目标主机不在已配置镜像域池内：${hostname}`, 'SSRF_BLOCKED', 400);
  }
  const lookupImpl = options.dnsLookupImpl ?? defaultDnsLookup;
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookupImpl(hostname);
  } catch (error) {
    throw new UpstreamNetworkError(
      `无法解析上游域名 ${hostname}: ${error instanceof Error ? error.message : String(error)}`,
      'NETWORK_ERROR',
      502
    );
  }
  if (!addresses.length) {
    throw new UpstreamNetworkError(`上游域名未返回有效 IP：${hostname}`, 'NETWORK_ERROR', 502);
  }
  for (const record of addresses) {
    if (isBlockedIpAddress(record.address)) {
      throw new UpstreamNetworkError(`拦截私网/回环地址解析（SSRF 防护）：${hostname}`, 'SSRF_BLOCKED', 400);
    }
  }
  return parsed;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new UpstreamNetworkError(`上游响应超过体积上限（${maxBytes} 字节）。`, 'RESPONSE_TOO_LARGE', 502);
    }
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new UpstreamNetworkError(`上游响应超过体积上限（${maxBytes} 字节）。`, 'RESPONSE_TOO_LARGE', 502);
    }
    return buf.toString('utf8');
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new UpstreamNetworkError(`上游响应超过体积上限（${maxBytes} 字节）。`, 'RESPONSE_TOO_LARGE', 502);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

/**
 * Zero-cookie, SSRF-guarded, shutdown-aware bounded HTTPS GET helper.
 * Follows redirects manually so every redirect target is re-validated against HTTPS-only,
 * allowedHostnames, and DNS private/loopback IP checks.
 */
export async function fetchBoundedUpstreamText(
  initialUrl: string,
  options: UpstreamFetchOptions = {}
): Promise<UpstreamHttpResponse> {
  if (shutdownCoordinator.isDraining()) {
    throw new UpstreamNetworkError('服务正在优雅停机，已中止上游外网请求。', 'SHUTTING_DOWN', 503);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPSTREAM_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_UPSTREAM_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_UPSTREAM_REDIRECT_HOPS;
  const fetchImpl = options.fetchImpl ?? fetch;

  const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs), shutdownCoordinator.signal];
  if (options.signal) signals.push(options.signal);
  const signal = typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0]!;

  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const safeUrl = await assertSafeUpstreamUrl(currentUrl, {
      allowedHostnames: options.allowedHostnames,
      dnsLookupImpl: options.dnsLookupImpl
    });

    let response: Response;
    try {
      response = await fetchImpl(safeUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'CosGallery-UpstreamRadar/1.0 (+read-only)'
        },
        signal
      });
    } catch (error) {
      if (shutdownCoordinator.isDraining()) {
        throw new UpstreamNetworkError('服务正在优雅停机，已取消上游请求。', 'SHUTTING_DOWN', 503);
      }
      throw new UpstreamNetworkError(
        `上游请求失败（${safeUrl.hostname}）：${error instanceof Error ? error.message : String(error)}`,
        'NETWORK_ERROR',
        502
      );
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new UpstreamNetworkError(`上游返回无目标重定向（HTTP ${response.status}）。`, 'HTTP_ERROR', 502);
      }
      if (hop >= maxRedirects) {
        throw new UpstreamNetworkError(`上游重定向超过最大跳数（${maxRedirects}）。`, 'REDIRECT_LIMIT', 502);
      }
      currentUrl = new URL(location, safeUrl).toString();
      continue;
    }

    if (!response.ok) {
      let upstreamErrorCode: string | undefined;
      if (response.status === 400) {
        try {
          const errText = await readBoundedText(response, 4096);
          const parsedErr = JSON.parse(errText) as { code?: unknown };
          if (typeof parsedErr?.code === 'string' && parsedErr.code.trim().length > 0) {
            upstreamErrorCode = parsedErr.code.trim();
          }
        } catch {
          // Ignore malformed or oversized 400 body; still fail closed with HTTP_ERROR.
        }
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
      throw new UpstreamNetworkError(
        `上游接口返回异常状态码 HTTP ${response.status}。`,
        'HTTP_ERROR',
        502,
        { upstreamStatus: response.status, upstreamErrorCode }
      );
    }

    const bodyText = await readBoundedText(response, maxBytes);
    return {
      status: response.status,
      url: safeUrl.toString(),
      headers: response.headers,
      bodyText
    };
  }

  throw new UpstreamNetworkError('上游重定向异常终止。', 'REDIRECT_LIMIT', 502);
}

/**
 * Executes an upstream operation across an ordered mirror domain pool with automatic failover.
 * Returns both the result and the working domain that succeeded.
 */
export async function executeWithMirrorFailover<T>(
  domains: readonly string[],
  preferredDomain: string | null | undefined,
  action: (domain: string) => Promise<T>
): Promise<{ result: T; domain: string; attemptedDomains: string[] }> {
  const normalizedList: string[] = [];
  const seen = new Set<string>();
  const push = (d: string | null | undefined) => {
    if (!d) return;
    const norm = normalizeMirrorDomain(d);
    if (!seen.has(norm)) {
      seen.add(norm);
      normalizedList.push(norm);
    }
  };
  if (preferredDomain && domains.some((d) => d.toLowerCase() === preferredDomain.toLowerCase())) {
    push(preferredDomain);
  }
  for (const d of domains) push(d);
  if (!normalizedList.length) {
    throw new UpstreamNetworkError('尚未配置可用的上游镜像域名。', 'INVALID_DOMAIN', 400);
  }

  const attemptedDomains: string[] = [];
  let lastError: unknown;
  for (const domain of normalizedList) {
    attemptedDomains.push(domain);
    try {
      const result = await action(domain);
      return { result, domain, attemptedDomains };
    } catch (error) {
      lastError = error;
      if (error instanceof UpstreamNetworkError && (error.code === 'SSRF_BLOCKED' || error.code === 'SHUTTING_DOWN')) {
        throw error;
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new UpstreamNetworkError('全部镜像域名均请求失败。', 'NETWORK_ERROR', 502);
}
