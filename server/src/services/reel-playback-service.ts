import fs from 'node:fs/promises';
import path from 'node:path';
import { appConfig } from '../config/env.js';
import { postRepository } from '../db/repositories.js';
import { derivativeSourceVersion, hasCurrentDerivative, imageDerivativeVersion, SourceIndexOutdatedError } from '../utils/derivative-version.js';
import { safeJoin } from '../utils/path-utils.js';
import { scannerService } from './scanner-service.js';
import { getMimeTypeFromExtension, SUPPORTED_VIDEO_EXTENSIONS } from '../utils/image-utils.js';
import { inspectReelVideo } from './reel-video-format.js';
import { getReelOriginalVersion, getReelRemuxCandidateLocations, getReelRemuxLocation } from '../utils/reel-source-version.js';
import { hasReadyVideoStoryboard } from './video-storyboard-service.js';
import { buildVolumeAvailabilityError, VolumeAvailabilityError, volumeResolver } from './volume-resolver.js';
export { getReelOriginalVersion, getReelRemuxCandidateLocations, getReelRemuxLocation } from '../utils/reel-source-version.js';

export class ReelPlaybackError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export interface ReelPlayback {
  previewUrl: string;
  previewReady: boolean;
  originalUrl: string | null;
  originalMimeType: string | null;
  remuxUrl: string | null;
  remuxMimeType: string | null;
  remuxReady: boolean;
  storyboardReady?: boolean;
}

export type VideoPlaybackIdentity = 'post' | 'media' | 'gallery-media';

const notFound = () => new ReelPlaybackError(404, 'REEL_NOT_FOUND', 'Reel media not found.');

export function getReelSourceSnapshot(id: number, identity: VideoPlaybackIdentity = 'post') {
  const lookup = () => identity === 'gallery-media'
    ? postRepository.getGalleryPlaybackMedia(id)
    : identity === 'media' ? postRepository.getReelPlaybackMedia(id) : postRepository.getReelPlaybackImage(id);
  const initial = lookup();
  if (!initial) throw notFound();
  const version = imageDerivativeVersion(initial, 'preview');
  const recheck = () => {
    const current = lookup();
    if (!current) throw notFound();
    const before=initial as typeof initial & {post_id?:number;media_position?:number};
    const after=current as typeof current & {post_id?:number;media_position?:number};
    if(before.post_id!==after.post_id || before.media_position!==after.media_position) throw new SourceIndexOutdatedError();
    if (current.id !== initial.id || current.relative_path !== initial.relative_path ||
        current.preview_path !== initial.preview_path || current.playback_strategy !== initial.playback_strategy ||
        current.mime_type !== initial.mime_type || current.checksum_or_fingerprint !== initial.checksum_or_fingerprint ||
        imageDerivativeVersion(current, 'preview') !== version) {
      throw new SourceIndexOutdatedError();
    }
  };
  return { initial, version, recheck };
}

export interface ResolvedReelOriginal {
  initial: ReturnType<typeof getReelSourceSnapshot>['initial'];
  source: string;
  volumeRoot: string;
  mimeType: string;
  validate: () => void;
}

/**
 * Resolves and validates an original video stream directly without probing
 * preview/remux/storyboard derivatives on disk (P01: zero storyboard FS stat
 * on GET / HEAD / Range original requests).
 */
export async function resolveReelOriginal(
  id: number,
  expectedVersion: unknown,
  identity: VideoPlaybackIdentity = 'post'
): Promise<ResolvedReelOriginal> {
  const { initial, recheck } = getReelSourceSnapshot(id, identity);
  const expected = getReelOriginalVersion(initial);
  if (expectedVersion !== expected) {
    throw new ReelPlaybackError(409, 'DERIVATIVE_VERSION_CHANGED', 'Media version changed; reload playback.');
  }
  const extension = path.extname(initial.relative_path).toLowerCase();
  if (!SUPPORTED_VIDEO_EXTENSIONS.has(extension)) {
    throw new ReelPlaybackError(404, 'REEL_ORIGINAL_UNAVAILABLE', 'Original media is unavailable.');
  }
  if (scannerService.isLibraryRebuildRequired()) {
    throw new ReelPlaybackError(409, 'LIBRARY_REBUILD_REQUIRED', 'Library rebuild required before resolving original media.');
  }
  let source: string;
  let volumeRoot: string;
  try {
    const resolved = volumeResolver.assertOnlineLocalPathForImage(initial);
    source = resolved.absolutePath;
    volumeRoot = resolved.volumeRoot;
  } catch (error) {
    if (error instanceof VolumeAvailabilityError) {
      throw error;
    }
    throw notFound();
  }
  let stat;
  try {
    stat = await fs.stat(source);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      recheck();
      throw notFound();
    }
    throw error;
  }
  recheck();
  if (!stat.isFile()) {
    throw notFound();
  }
  if (derivativeSourceVersion(stat.size, stat.mtimeMs) !== derivativeSourceVersion(initial.file_size, initial.mtime_ms)) {
    throw new SourceIndexOutdatedError();
  }
  return {
    initial,
    source,
    volumeRoot,
    mimeType: getMimeTypeFromExtension(extension),
    validate: recheck
  };
}

// Resolve one active post only. Browser capability is not inferred from an old
// indexed strategy: every supported original gets an attempt without ffprobe.
// Only an explicit fallback lookup probes remux eligibility after that attempt.
export async function resolveReelPlayback(
  id: number,
  inspectFallback = false,
  identity: VideoPlaybackIdentity = 'post',
  options?: { includeStoryboardReady?: boolean }
): Promise<ReelPlayback> {
  const { initial, version, recheck } = getReelSourceSnapshot(id,identity);
  const base = identity === 'gallery-media' ? `/api/gallery/media/${id}`
    : identity === 'media' ? `/api/reels/media/${id}` : `/api/reels/${id}`;
  let output: string;
  try { output = safeJoin(appConfig.previewsDir, initial.preview_path); } catch { throw notFound(); }
  // Readiness is advisory metadata, so never wait for a transcode's output lease.
  // The preview route validates again and holds its read lease while serving bytes.
  const previewReady = await hasCurrentDerivative(output, version);
  const includeStoryboardReady = options?.includeStoryboardReady !== false;
  const storyboardReady = includeStoryboardReady ? await hasReadyVideoStoryboard(initial).catch(() => false) : undefined;
  recheck();
  const result: ReelPlayback = {
    previewUrl: identity !== 'post' ? `${base}/preview?v=${version}` : `/previews/${initial.preview_path.split('/').map(encodeURIComponent).join('/')}?v=${version}`,
    previewReady,
    originalUrl: null,
    originalMimeType: null,
    remuxUrl: null,
    remuxMimeType: null,
    remuxReady: false,
    ...(storyboardReady !== undefined ? { storyboardReady } : {})
  };
  const remuxCandidates = getReelRemuxCandidateLocations(initial);
  const primaryRemux = remuxCandidates[0]!;
  for (const candidate of remuxCandidates) {
    if (await hasCurrentDerivative(candidate.output, candidate.version)) {
      result.remuxReady = true;
      result.remuxUrl = `${base}/remux?v=${candidate.version}`;
      result.remuxMimeType = 'video/mp4';
      break;
    }
  }
  recheck();
  // A cache hit does not displace a compatible original. Preview-only media can
  // still use a reliable cache without requiring the source disk to be online.
  if (scannerService.isLibraryRebuildRequired()) {
    if (previewReady || result.remuxReady) return result;
    throw new ReelPlaybackError(409, 'LIBRARY_REBUILD_REQUIRED', 'Library rebuild required before resolving original media.');
  }
  const volumeInfo = volumeResolver.getVolumeForFolder(initial.folder_id);
  if (volumeInfo && !volumeInfo.online) {
    if (previewReady || result.remuxReady) return result;
    throw buildVolumeAvailabilityError(volumeInfo);
  }
  let source: string;
  try {
    source = volumeInfo
      ? volumeResolver.assertOnlineLocalPathWithInfo(volumeInfo, initial.relative_path).absolutePath
      : volumeResolver.assertOnlineLocalPathForImage(initial).absolutePath;
  } catch (error) {
    if (error instanceof VolumeAvailabilityError) {
      if (previewReady || result.remuxReady) return result;
      throw error;
    }
    throw notFound();
  }
  let stat;
  try { stat = await fs.stat(source); } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      recheck();
      // Missing source is not a reason to discard an already valid preview.
      if (previewReady || result.remuxReady) return result;
      throw notFound();
    }
    throw error;
  }
  recheck();
  if (!stat.isFile()) throw notFound();
  if (derivativeSourceVersion(stat.size, stat.mtimeMs) !== derivativeSourceVersion(initial.file_size, initial.mtime_ms)) {
    throw new SourceIndexOutdatedError();
  }
  const extension = path.extname(initial.relative_path).toLowerCase();
  if (SUPPORTED_VIDEO_EXTENSIONS.has(extension)) {
    result.originalUrl = `${base}/original?v=${getReelOriginalVersion(initial)}`;
    result.originalMimeType = getMimeTypeFromExtension(extension);
  }
  if (inspectFallback && !result.remuxReady) {
    let format;
    try {
      format = await inspectReelVideo(source, derivativeSourceVersion(initial.file_size, initial.mtime_ms));
    } catch (error) {
      recheck();
      if (!(error instanceof SourceIndexOutdatedError) && previewReady) return result;
      throw error;
    }
    recheck();
    if (format.mode === 'remux' || (format.mode === 'original' && format.mimeType === 'video/mp4')) {
      result.remuxUrl = `${base}/remux?v=${primaryRemux.version}`;
      result.remuxMimeType = 'video/mp4';
    }
  }
  return result;
}

export function resolveReelMediaPlayback(mediaId:number,inspectFallback=false):Promise<ReelPlayback> {
  return resolveReelPlayback(mediaId,inspectFallback,'media');
}

export function resolveGalleryMediaPlayback(mediaId: number, inspectFallback = false): Promise<ReelPlayback> {
  return resolveReelPlayback(mediaId, inspectFallback, 'gallery-media');
}
