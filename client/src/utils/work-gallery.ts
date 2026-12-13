import { toRaw } from 'vue';
import type { FeedItem, ImageDetail, PostMediaItem } from '../types/api';
import type { LocationQuery } from 'vue-router';
import { useFoldersStore } from '../stores/folders';
import { parseCreatorGalleryLabel } from './creator-gallery-labels';

const orderedMediaCache = new WeakMap<readonly PostMediaItem[], PostMediaItem[]>();
const mediaIndexByIdCache = new WeakMap<readonly PostMediaItem[], Map<number, number>>();
const mediaSignatureCache = new WeakMap<readonly PostMediaItem[], string>();

export function folderReadingRoute(slug: string, creatorId?: number | null) {
  const canonicalId = creatorId ?? useFoldersStore().folderBySlug.get(slug)?.canonicalCreatorId;
  return canonicalId ? canonicalCreatorRoute(canonicalId) : { name: 'folder', params: { slug } };
}

// Carry only browser state, never a nested arbitrary return URL.
export function libraryReadingQuery(path?: string, allowPreference = true): Record<string, string> {
  if (!path || !/^\/(?:library|creators)(?:\/|\?|$)/u.test(path) || path.includes('\\')) return {};
  const url = new URL(path, 'http://library.invalid');
  const query: Record<string, string> = {};
  for (const key of ['q', 'rating', 'preference', 'label', 'libraryPage', 'loaded']) {
    const value = url.searchParams.get(key);
    if (value) query[key] = value;
  }
  if (url.pathname === '/library' && url.searchParams.get('page')) query.libraryPage = url.searchParams.get('page')!;
  // Read one old library return target for bookmarks created before unified routes.
  const legacy = url.searchParams.get('returnTo');
  if (legacy && /^\/library(?:\?|$)/u.test(legacy) && !legacy.includes('\\')) {
    const old = new URL(legacy, 'http://library.invalid');
    for (const key of ['q', 'rating', 'preference', 'label']) if (!query[key] && old.searchParams.get(key)) query[key] = old.searchParams.get(key)!;
    if (!query.libraryPage && old.searchParams.get('page')) query.libraryPage = old.searchParams.get('page')!;
  }
  if (!parseCreatorGalleryLabel(query.label)) delete query.label;
  if (query.label) {
    delete query.rating;
    delete query.preference;
  }
  if (!allowPreference) delete query.preference;
  return query;
}

export function libraryReturnRoute(query: LocationQuery, allowPreference = true) {
  const encoded = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (typeof value === 'string') encoded.set(key, value);
  const state = libraryReadingQuery(`/library/reader?${encoded}`, allowPreference);
  return { name: 'library', query: { q: state.q, ...(state.label ? { label: state.label } : { rating: state.rating }), ...(state.preference ? { preference: state.preference } : {}), page: state.libraryPage } };
}

export function parsePositiveId(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function orderedMediaItems(items: readonly PostMediaItem[] | undefined): PostMediaItem[] {
  if (!items || items.length === 0) return [];
  const raw = toRaw(items);
  const cached = orderedMediaCache.get(raw);
  if (cached && cached.length === raw.length) {
    return cached;
  }
  let alreadySorted = true;
  for (let i = 1; i < raw.length; i += 1) {
    if (raw[i - 1]!.position > raw[i]!.position) {
      alreadySorted = false;
      break;
    }
  }
  const ordered = alreadySorted ? [...raw] : [...raw].sort((left, right) => left.position - right.position);
  orderedMediaCache.set(raw, ordered);
  return ordered;
}

export function getMediaIndexById(items: readonly PostMediaItem[]): Map<number, number> {
  const raw = toRaw(items);
  const cached = mediaIndexByIdCache.get(raw);
  if (cached && cached.size === raw.length) {
    return cached;
  }
  const map = new Map<number, number>();
  for (let i = 0; i < raw.length; i += 1) {
    const imageId = raw[i]!.imageId;
    if (!map.has(imageId)) {
      map.set(imageId, i);
    }
  }
  mediaIndexByIdCache.set(raw, map);
  return map;
}

export function getMediaItemsSignature(items: readonly PostMediaItem[]): string {
  if (items.length === 0) return '';
  const raw = toRaw(items);
  const cached = mediaSignatureCache.get(raw);
  if (cached !== undefined) {
    return cached;
  }
  const parts = new Array<string>(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]!;
    parts[i] = `${item.position}:${item.imageId}`;
  }
  const signature = parts.join(',');
  mediaSignatureCache.set(raw, signature);
  return signature;
}

export function resolveMediaSelection(items: readonly PostMediaItem[], query: unknown) {
  if (query === undefined) return { index: 0, invalid: false };
  const imageId = parsePositiveId(query);
  const index = imageId === null ? -1 : (getMediaIndexById(items).get(imageId) ?? -1);
  return { index: Math.max(index, 0), invalid: index < 0 };
}

export function workGalleryRoute(slug: string, postId: number) {
  return { name: 'work-gallery', params: { slug, postId: String(postId) } };
}

export function canonicalCreatorRoute(creatorId: number, returnTo?: string) {
  return {
    name: 'canonical-creator',
    params: { creatorId: String(creatorId) },
    ...(returnTo ? { query: libraryReadingQuery(returnTo) } : {})
  };
}

export function canonicalWorkGalleryRoute(creatorId: number, postId: number, returnTo?: string) {
  return {
    name: 'canonical-work-gallery',
    params: { creatorId: String(creatorId), postId: String(postId) },
    ...(returnTo ? { query: libraryReadingQuery(returnTo) } : {})
  };
}

export function explorePostRoute(
  item: Pick<FeedItem, 'id' | 'matchedMediaId'>,
  currentQuery: LocationQuery
) {
  const query: Record<string, string | null | Array<string | null>> = {};
  for (const [key, value] of Object.entries(currentQuery)) {
    if (key === 'media') continue;
    query[key] = value;
  }
  if (
    typeof item.matchedMediaId === 'number' &&
    Number.isSafeInteger(item.matchedMediaId) &&
    item.matchedMediaId > 0
  ) {
    query.media = String(item.matchedMediaId);
  }
  return {
    name: 'image',
    params: { id: String(item.id) },
    query
  };
}

export function workMediaRoute(postId: number, imageId: number, creatorId?: number, returnTo?: string) {
  if (creatorId) return {
    ...canonicalWorkGalleryRoute(creatorId, postId, returnTo),
    query: { ...libraryReadingQuery(returnTo), media: String(imageId) }
  };
  return {
    name: 'image',
    params: { id: String(postId) },
    query: {
      media: String(imageId),
      context: 'work',
      ...(creatorId ? { creator: String(creatorId) } : {}),
      ...(returnTo ? { returnTo } : {})
    }
  };
}

export function workTitle(work: ImageDetail): string {
  return work.caption?.trim() || work.carouselTitle?.trim() ||
    work.sourcePath?.replaceAll('\\', '/').split('/').at(-1) || work.filename;
}
