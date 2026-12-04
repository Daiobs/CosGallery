import { createHash } from 'node:crypto';
import type { ImageRecord } from '../types/models.js';
import { appConfig } from '../config/env.js';
import {
  derivativeVersion,
  derivativeSourceVersion,
} from './derivative-version.js';
import { safeJoin } from './path-utils.js';

export type ReelVersionRecord = Pick<
  ImageRecord,
  'id' | 'relative_path' | 'checksum_or_fingerprint' | 'file_size' | 'mtime_ms'
>;
function reelSourceIdentity(image: ReelVersionRecord): string {
  // IDs can be reused after an index reset. Bind caches to both the configured
  // source library and the specific indexed source, without exposing paths.
  return createHash('sha256')
    .update(
      JSON.stringify([
        appConfig.galleryRoot,
        image.id,
        image.relative_path,
        image.checksum_or_fingerprint,
      ]),
    )
    .digest('hex')
    .slice(0, 24);
}
const MAX_REEL_ORIGINAL_VERSION_CACHE_SIZE = 32_768;
const reelOriginalVersionCache = new Map<string, string>();

export function getReelOriginalVersion(image: ReelVersionRecord): string {
  const sourceVer = derivativeSourceVersion(image.file_size, image.mtime_ms);
  const cacheKey = `${appConfig.galleryRoot}\0${image.id}\0${image.relative_path}\0${image.checksum_or_fingerprint}\0${sourceVer}`;
  const cached = reelOriginalVersionCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const digest = createHash('sha256')
    .update(
      `${reelSourceIdentity(image)}|${sourceVer}|reel-original-v1`,
    )
    .digest('hex')
    .slice(0, 24);
  if (reelOriginalVersionCache.size >= MAX_REEL_ORIGINAL_VERSION_CACHE_SIZE) {
    const oldestKey = reelOriginalVersionCache.keys().next().value;
    if (oldestKey !== undefined) {
      reelOriginalVersionCache.delete(oldestKey);
    }
  }
  reelOriginalVersionCache.set(cacheKey, digest);
  return digest;
}
export const REEL_REMUX_DIRECTORY_NAME = '.reel-remux';

export function getReelRemuxRootDir(): string {
  return safeJoin(appConfig.previewsDir, REEL_REMUX_DIRECTORY_NAME);
}

export function getReelRemuxLocation(image: ReelVersionRecord) {
  const mediaType = `video-remux:${reelSourceIdentity(image)}`;
  const version = derivativeVersion(
    derivativeSourceVersion(image.file_size, image.mtime_ms),
    'preview',
    mediaType,
  );
  return {
    version,
    mediaType,
    output: safeJoin(
      appConfig.previewsDir,
      `${REEL_REMUX_DIRECTORY_NAME}/${image.id}/${version}.mp4`,
    ),
  };
}
