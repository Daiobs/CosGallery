import type { PlayerSrc } from 'vidstack';

export const HLS_MIME_TYPE = 'application/vnd.apple.mpegurl';

const HLS_MIME_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl'
]);

export function normalizeMimeType(mime?: string | null): string {
  if (!mime) return '';
  return mime.split(';')[0]?.trim().toLowerCase() ?? '';
}

export function isHlsMimeType(mime?: string | null): boolean {
  const normalized = normalizeMimeType(mime);
  return normalized.length > 0 && HLS_MIME_TYPES.has(normalized);
}

export function isHlsUrl(url?: string | null): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const base = typeof window !== 'undefined' && window.location?.href ? window.location.href : 'http://localhost/';
    const parsed = new URL(trimmed, base);
    return /\.m3u8$/i.test(parsed.pathname);
  } catch {
    return /\.m3u8(?:$|[?#])/i.test(trimmed);
  }
}

export function isHlsSource(source: unknown): boolean {
  if (!source) return false;
  if (typeof source === 'string') {
    return isHlsUrl(source);
  }
  if (Array.isArray(source)) {
    return source.some((entry) => isHlsSource(entry));
  }
  if (typeof source === 'object') {
    const candidate = source as { src?: unknown; type?: unknown };
    if (typeof candidate.type === 'string' && isHlsMimeType(candidate.type)) {
      return true;
    }
    if (typeof candidate.src === 'string' && isHlsUrl(candidate.src)) {
      return true;
    }
  }
  return false;
}

export function toPlayerSrc(url: string, mime?: string | null): PlayerSrc {
  if (!url) return '';
  if (isHlsUrl(url) || isHlsMimeType(mime)) {
    return { src: url, type: HLS_MIME_TYPE };
  }
  const normalized = normalizeMimeType(mime);
  return {
    src: url,
    type: (normalized || 'video/mp4') as 'video/mp4'
  };
}
