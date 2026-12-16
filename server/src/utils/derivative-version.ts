import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { renameSync } from 'node:fs';
import path from 'node:path';
import { appConfig } from '../config/env.js';
import { isNonemptyDerivative } from './derivative-cache.js';
import { PREVIEW_MAX_WIDTH, THUMBNAIL_SIZE } from './image-utils.js';
import { withDerivativeOutputWrite } from '../services/derivative-output-lock.js';
import {
  THUMBNAIL_QUALITY,
  PREVIEW_QUALITY,
  WEBP_EFFORT,
  VIDEO_PREVIEW_MAX_LONG_EDGE,
  VIDEO_PREVIEW_MAX_SHORT_EDGE,
  VIDEO_PREVIEW_QUALITY,
  VIDEO_AUDIO_BITRATE,
  DERIVATIVE_RECIPE_VERSION,
  DERIVATIVE_STAMP_SUFFIX,
  derivativeStampPath,
  isDerivativeStampFile,
  stripDerivativeStampSuffix,
  isDerivativeStampTemporaryFile,
  stripDerivativeStampTemporarySuffix
} from './derivative-spec.js';

export {
  DERIVATIVE_STAMP_SUFFIX,
  derivativeStampPath,
  isDerivativeStampFile,
  stripDerivativeStampSuffix,
  isDerivativeStampTemporaryFile,
  stripDerivativeStampTemporarySuffix
};

export const VIDEO_STORYBOARD_RECIPE_VERSION = 2;

export type DerivativeKind = 'thumbnail' | 'preview';

export interface DerivativeStampRecord {
  version: string;
  size: number;
  mtimeMs: number;
}

export class SourceIndexOutdatedError extends Error {
  readonly code = 'SOURCE_INDEX_OUTDATED';
  constructor() { super('Source changed; index update required before generating derivatives.'); }
}

export interface DerivativeGenerationExpectation {
  expectedVersion: string;
  // Synchronous: no event-loop yield between the authoritative check and rename.
  validate: () => void;
  // Optional caller-cancellation signal (e.g. HTTP client disconnect) to abort queued/running FFmpeg work.
  signal?: AbortSignal;
  // Optional extra metadata embedded inside the atomic <asset>.version.json stamp (e.g. storyboard tiles).
  extraStampPayload?: Record<string, unknown> | (() => Record<string, unknown> | undefined);
}

const MAX_DERIVATIVE_VERSION_CACHE_SIZE = 32_768;
const derivativeVersionCache = new Map<string, string>();

// Bump the recipe when orientation/animation/encoder behavior changes. Display
// titles, source links and sort decisions deliberately do not participate.
export function derivativeVersion(sourceVersion: string, kind: DerivativeKind, mediaType = 'image'): string {
  const encoderKey = kind === 'preview' && mediaType === 'video' ? appConfig.ffmpegVideoEncoder : '';
  const cacheKey = `${sourceVersion}\0${kind}\0${mediaType}\0${encoderKey}`;
  const cached = derivativeVersionCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const recipe = kind === 'thumbnail'
    ? `thumb-v${DERIVATIVE_RECIPE_VERSION}:${THUMBNAIL_SIZE}:${THUMBNAIL_QUALITY}:${WEBP_EFFORT}`
    : mediaType.startsWith('video-remux:')
      ? 'reel-remux-v1:h264-yuv420p:aac-or-silent:single-tracks:copy:mp4-faststart'
    : mediaType.startsWith('video-storyboard:')
      ? `video-storyboard-v${VIDEO_STORYBOARD_RECIPE_VERSION}:160:q75:5cols:rgb24`
    : mediaType === 'video'
      ? `video-v${DERIVATIVE_RECIPE_VERSION}:${VIDEO_PREVIEW_MAX_LONG_EDGE}:${VIDEO_PREVIEW_MAX_SHORT_EDGE}:${appConfig.ffmpegVideoEncoder}:${VIDEO_PREVIEW_QUALITY}:aac${VIDEO_AUDIO_BITRATE}`
      : `preview-v${DERIVATIVE_RECIPE_VERSION}:${PREVIEW_MAX_WIDTH}:${PREVIEW_QUALITY}:${WEBP_EFFORT}:animated`;
  const digest = createHash('sha256').update(`${sourceVersion}|${mediaType}|${recipe}`).digest('hex').slice(0, 24);
  if (derivativeVersionCache.size >= MAX_DERIVATIVE_VERSION_CACHE_SIZE) {
    const oldestKey = derivativeVersionCache.keys().next().value;
    if (oldestKey !== undefined) {
      derivativeVersionCache.delete(oldestKey);
    }
  }
  derivativeVersionCache.set(cacheKey, digest);
  return digest;
}

export function derivativeSourceVersion(size: number, mtimeMs: number): string {
  return `${size}:${Math.round(mtimeMs)}`;
}

export function imageDerivativeVersion(image: { file_size: number; mtime_ms: number; media_type: string }, kind: DerivativeKind): string {
  return derivativeVersion(derivativeSourceVersion(image.file_size, image.mtime_ms), kind, image.media_type);
}

export async function readDerivativeStampRaw(
  stampFilePath: string
): Promise<(DerivativeStampRecord & Record<string, unknown>) | null> {
  try {
    const raw = await fs.readFile(stampFilePath, 'utf8');
    const parsed = JSON.parse(raw) as (Partial<DerivativeStampRecord> & Record<string, unknown>) | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      typeof parsed.version !== 'string' ||
      parsed.version.length === 0 ||
      typeof parsed.size !== 'number' ||
      !Number.isFinite(parsed.size) ||
      parsed.size <= 0 ||
      typeof parsed.mtimeMs !== 'number' ||
      !Number.isFinite(parsed.mtimeMs)
    ) {
      return null;
    }

    return {
      ...parsed,
      version: parsed.version,
      size: parsed.size,
      mtimeMs: parsed.mtimeMs
    };
  } catch {
    return null;
  }
}

export async function readDerivativeStampFile(stampFilePath: string): Promise<DerivativeStampRecord | null> {
  const parsed = await readDerivativeStampRaw(stampFilePath);
  if (!parsed) return null;
  return {
    version: parsed.version,
    size: parsed.size,
    mtimeMs: parsed.mtimeMs
  };
}

export async function hasCurrentDerivative(output: string, version: string): Promise<boolean> {
  try {
    const [stat, stamp] = await Promise.all([fs.stat(output), readDerivativeStampFile(derivativeStampPath(output))]);
    return (
      stat.isFile() &&
      stat.size > 0 &&
      stamp !== null &&
      stamp.size > 0 &&
      stamp.version === version &&
      stamp.size === stat.size &&
      stamp.mtimeMs === stat.mtimeMs
    );
  } catch { return false; }
}

export async function stampDerivative(
  output: string,
  version: string,
  extraPayload?: Record<string, unknown>
): Promise<void> {
  const stat = await fs.stat(output);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error('Refusing to stamp an empty derivative file.');
  }
  const target = derivativeStampPath(output);
  const temporary = `${target}.${randomUUID()}.tmp`;
  // Top-level version/size/mtimeMs are placed last so extraPayload can never override stamp invariants.
  const record = extraPayload
    ? { ...extraPayload, version, size: stat.size, mtimeMs: stat.mtimeMs }
    : { version, size: stat.size, mtimeMs: stat.mtimeMs };
  try {
    await fs.writeFile(temporary, JSON.stringify(record));
    await fs.rename(temporary, target);
  } finally { await fs.rm(temporary, { force: true }).catch(() => undefined); }
}

export async function writeVersionedDerivative(
  source: string, output: string, kind: DerivativeKind, mediaType: string,
  force: boolean, write: (temporaryOutput: string) => Promise<void>, expectation?: DerivativeGenerationExpectation
): Promise<boolean> {
  return withDerivativeOutputWrite(output, async () => {
    expectation?.validate();
    const before = await fs.stat(source);
    const sourceVersion = derivativeSourceVersion(before.size, before.mtimeMs);
    const version = derivativeVersion(sourceVersion, kind, mediaType);
    if (expectation && version !== expectation.expectedVersion) throw new SourceIndexOutdatedError();
    if (!force && await hasCurrentDerivative(output, version)) return false;
    // Unstamped legacy files have no reliable provenance. Upgrade only the
    // requested output; never delete/scan/prewarm the existing cache tree.
    await fs.mkdir(path.dirname(output), { recursive: true });
    const temporary = path.join(path.dirname(output), `.${path.basename(output, path.extname(output))}.${randomUUID()}.tmp${path.extname(output)}`);
    try {
      await write(temporary);
      if (!(await isNonemptyDerivative(temporary))) {
        throw new Error('Derivative generator produced an empty file.');
      }
      const after = await fs.stat(source);
      if (derivativeSourceVersion(after.size, after.mtimeMs) !== sourceVersion) {
        throw new SourceIndexOutdatedError();
      }
      expectation?.validate();
      // A bounded local rename avoids an async DB-change gap after validation.
      // No media bytes are synchronously loaded or encoded here.
      renameSync(temporary, output);
      const extraPayload =
        typeof expectation?.extraStampPayload === 'function'
          ? expectation.extraStampPayload()
          : expectation?.extraStampPayload;
      await stampDerivative(output, version, extraPayload);
      return true;
    } finally { await fs.rm(temporary, { force: true }).catch(() => undefined); }
  });
}
