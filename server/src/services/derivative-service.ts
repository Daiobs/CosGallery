import * as childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import sharp, { type Metadata } from 'sharp';

import type { ImageExifData, MediaType, PlaybackStrategy } from '../types/models.js';
import { appConfig } from '../config/env.js';
import { extractImageExif, normalizeTakenAtValue } from '../utils/exif-utils.js';
import {
  PREVIEW_MAX_WIDTH,
  THUMBNAIL_SIZE,
  getMediaTypeFromExtension,
  getPreviewRelativePath,
  getThumbnailRelativePath
} from '../utils/image-utils.js';
import { THUMBNAIL_QUALITY, PREVIEW_QUALITY, WEBP_EFFORT, VIDEO_PREVIEW_MAX_LONG_EDGE, VIDEO_PREVIEW_MAX_SHORT_EDGE, VIDEO_PREVIEW_QUALITY, VIDEO_AUDIO_BITRATE } from '../utils/derivative-spec.js';
export { VIDEO_PREVIEW_MAX_LONG_EDGE, VIDEO_PREVIEW_MAX_SHORT_EDGE } from '../utils/derivative-spec.js';
import { writeVersionedDerivative, type DerivativeGenerationExpectation } from '../utils/derivative-version.js';
import { safeJoin } from '../utils/path-utils.js';
import { runProcessWithTimeout } from '../utils/run-process.js';
import { assertTransportStreamVideoProbe } from '../utils/transport-stream.js';
import { diskSpaceGuard } from './disk-space-guard.js';
import { shutdownCoordinator } from './shutdown-coordinator.js';

export const DEFAULT_FFPROBE_TIMEOUT_MS = 30_000;
export const DEFAULT_FFMPEG_IMAGE_TIMEOUT_MS = 120_000;
export const DEFAULT_FFMPEG_VIDEO_TRANSCODE_TIMEOUT_MS = 15 * 60_000;
const MIN_VIDEO_TRANSCODE_REQUIRED_BYTES = 64 * 1024 * 1024;
const DIRECT_VIDEO_PLAYBACK_ALLOWED_AUDIO_CODECS = new Set(['aac']);
const DIRECT_VIDEO_PLAYBACK_ALLOWED_PIXEL_FORMATS = new Set(['yuv420p']);

function resolvePositiveTimeoutMs(envKey: string, fallbackMs: number, overrideMs?: number): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
    return Math.floor(overrideMs);
  }
  const raw = process.env[envKey]?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return fallbackMs;
}

function shouldUseExecFileFallback(): boolean {
  try {
    const execFileCandidate = childProcess.execFile as unknown as { mock?: unknown } | undefined;
    if (execFileCandidate && typeof execFileCandidate.mock === 'object') return true;
    return typeof childProcess.spawn !== 'function';
  } catch {
    return true;
  }
}

async function runMediaSubprocess(
  command: string,
  args: string[],
  options: {
    timeoutMs: number;
    maxStdoutBytes: number;
    maxStderrBytes: number;
    signal?: AbortSignal;
  }
): Promise<{ stdout: string; stderr: string }> {
  const signal = options.signal ?? shutdownCoordinator.signal;
  if (shouldUseExecFileFallback()) {
    const execFileAsync = promisify(childProcess.execFile);
    const result = await execFileAsync(command, args, {
      windowsHide: true,
      timeout: options.timeoutMs,
      maxBuffer: options.maxStdoutBytes,
      signal
    });
    return {
      stdout: String(result.stdout ?? ''),
      stderr: String(result.stderr ?? '')
    };
  }

  const result = await runProcessWithTimeout(command, args, options.timeoutMs, {
    windowsHide: true,
    shell: false,
    maxStdoutBytes: options.maxStdoutBytes,
    maxStderrBytes: options.maxStderrBytes,
    overflowBehavior: 'truncate',
    signal
  });
  if (result.code !== 0) {
    throw new Error(
      result.stderr.trim() || result.stdout.trim() || `${path.basename(command)} exited with code ${result.code ?? 'unknown'}`
    );
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  duration?: string;
  nb_frames?: string;
  tags?: {
    creation_time?: string;
    rotate?: string;
    title?: string;
    handler_name?: string;
  };
  side_data_list?: Array<{
    rotation?: number;
  }>;
}

interface FfprobeFormat {
  duration?: string;
  format_name?: string;
  nb_streams?: number;
  tags?: {
    creation_time?: string;
    major_brand?: string;
    compatible_brands?: string;
  };
}

interface FfprobePayload {
  streams?: FfprobeStream[];
  format?: FfprobeFormat;
}

export interface MediaMetadata {
  width: number;
  height: number;
  displayOrientation?: number | null;
  takenAt: number | null;
  exif?: ImageExifData | null;
  durationMs: number | null;
  mediaType: MediaType;
  playbackStrategy: PlaybackStrategy;
  isAnimated: boolean;
}

export interface DerivativeResult extends MediaMetadata {
  thumbnailPath: string;
  previewPath: string;
  generatedThumbnail: boolean;
  generatedPreview: boolean;
}

export interface ThumbnailDerivativeResult {
  thumbnailPath: string;
  generatedThumbnail: boolean;
}

export interface PreviewDerivativeResult {
  previewPath: string;
  generatedPreview: boolean;
}

export interface DerivativePathOverrides {
  thumbnailPath?: string;
  previewPath?: string;
}

interface ReadMediaMetadataOptions {
  fileSize?: number;
}

async function ensureParentDirectory(filePath: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
}

async function runBinary(
  command: string,
  args: string[],
  timeoutMs: number
): Promise<void> {
  await runMediaSubprocess(command, args, {
    timeoutMs,
    maxStdoutBytes: 2 * 1024 * 1024,
    maxStderrBytes: 8 * 1024 * 1024
  });
}

async function readMediaProbe(sourcePath: string): Promise<FfprobePayload> {
  const timeoutMs = resolvePositiveTimeoutMs('FFPROBE_TIMEOUT_MS', DEFAULT_FFPROBE_TIMEOUT_MS);
  const { stdout } = await runMediaSubprocess(
    appConfig.ffprobePath,
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration,format_name,nb_streams:format_tags=creation_time,major_brand,compatible_brands:stream=codec_type,codec_name,width,height,pix_fmt,duration,nb_frames:stream_tags=creation_time,rotate,title,handler_name:stream_side_data=rotation',
      '-of',
      'json',
      sourcePath
    ],
    {
      timeoutMs,
      maxStdoutBytes: 2 * 1024 * 1024,
      maxStderrBytes: 2 * 1024 * 1024
    }
  );

  return JSON.parse(stdout) as FfprobePayload;
}

function parseFfprobeFloat(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value !== 'string') {
    return null;
  }

  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseFfprobeInteger(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value : null;
  }

  if (typeof value !== 'string') {
    return null;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) ? parsed : null;
}

function normalizeVideoRotation(rotation: number | string | null | undefined): number {
  if (rotation === null || rotation === undefined || rotation === '') {
    return 0;
  }

  const parsedRotation = typeof rotation === 'number' ? rotation : Number.parseFloat(rotation);
  if (!Number.isFinite(parsedRotation)) {
    return 0;
  }

  return ((Math.round(parsedRotation) % 360) + 360) % 360;
}

function resolveVideoDisplayDimensions(videoStream: FfprobeStream | undefined): Pick<MediaMetadata, 'width' | 'height'> {
  const width = videoStream?.width ?? THUMBNAIL_SIZE;
  const height = videoStream?.height ?? THUMBNAIL_SIZE;
  const rotation =
    videoStream?.side_data_list?.find((sideData) => typeof sideData.rotation === 'number')?.rotation
    ?? videoStream?.tags?.rotate;
  const normalizedRotation = normalizeVideoRotation(rotation);

  if (normalizedRotation % 180 === 90) {
    return {
      width: height,
      height: width
    };
  }

  return {
    width,
    height
  };
}

function normalizeImageOrientation(orientation: number | null | undefined): number | null {
  if (typeof orientation !== 'number' || !Number.isInteger(orientation) || orientation < 1 || orientation > 8) {
    return null;
  }

  return orientation;
}

function resolveImageDisplayDimensions(
  metadata: Metadata,
  displayOrientation: number
): Pick<MediaMetadata, 'width' | 'height'> {
  const width = metadata.width ?? THUMBNAIL_SIZE;
  const height = metadata.height ?? THUMBNAIL_SIZE;

  if (displayOrientation >= 5) {
    return {
      width: height,
      height: width
    };
  }

  return {
    width,
    height
  };
}

async function readImageMetadata(sourcePath: string): Promise<MediaMetadata> {
  const [metadata, imageExif] = await Promise.all([
    sharp(sourcePath, { animated: false }).metadata(),
    extractImageExif(sourcePath)
  ]);
  const displayOrientation = normalizeImageOrientation(metadata.orientation) ?? 1;
  const displayDimensions = resolveImageDisplayDimensions(metadata, displayOrientation);

  return {
    width: displayDimensions.width,
    height: displayDimensions.height,
    displayOrientation,
    takenAt: imageExif.takenAt,
    exif: imageExif.exif,
    durationMs: null,
    mediaType: 'image',
    playbackStrategy: 'preview',
    isAnimated: (metadata.pages ?? 1) > 1
  };
}

interface AvifAnimatedSource {
  stream: FfprobeStream;
  videoStreamIndex: number;
}

interface AvifSourceDescriptor {
  metadata: MediaMetadata;
  animatedVideoStreamIndex: number | null;
}

function getVideoStreams(payload: FfprobePayload): FfprobeStream[] {
  return payload.streams?.filter((stream) => stream.codec_type === 'video') ?? [];
}

function getAvifMajorBrand(payload: FfprobePayload): string {
  return payload.format?.tags?.major_brand?.toLowerCase() ?? '';
}

function getAvifCompatibleBrands(payload: FfprobePayload): string {
  return payload.format?.tags?.compatible_brands?.toLowerCase() ?? '';
}

function resolveAnimatedAvifSource(payload: FfprobePayload): AvifAnimatedSource | null {
  const videoStreams = getVideoStreams(payload);
  if (videoStreams.length === 0) {
    return null;
  }

  const animatedStream = videoStreams.find((stream) => {
    const frameCount = parseFfprobeInteger(stream.nb_frames);
    if (frameCount !== null && frameCount > 1) {
      return true;
    }

    const durationSeconds = parseFfprobeFloat(stream.duration);
    return durationSeconds !== null && durationSeconds > 0;
  });

  if (animatedStream) {
    return {
      stream: animatedStream,
      videoStreamIndex: videoStreams.indexOf(animatedStream)
    };
  }

  const majorBrand = getAvifMajorBrand(payload);
  const compatibleBrands = getAvifCompatibleBrands(payload);
  const isSequenceContainer = majorBrand === 'avis' || compatibleBrands.includes('avis');

  if (!isSequenceContainer) {
    return null;
  }

  const fallbackStream = videoStreams.at(-1);
  if (!fallbackStream) {
    return null;
  }

  return {
    stream: fallbackStream,
    videoStreamIndex: videoStreams.length - 1
  };
}

async function createAnimatedAvifMetadata(
  sourcePath: string,
  animatedSource: AvifAnimatedSource
): Promise<MediaMetadata> {
  const imageExif = await extractImageExif(sourcePath);
  const displayDimensions = resolveVideoDisplayDimensions(animatedSource.stream);

  return {
    width: displayDimensions.width,
    height: displayDimensions.height,
    takenAt: imageExif.takenAt,
    exif: imageExif.exif,
    durationMs: null,
    mediaType: 'image',
    playbackStrategy: 'preview',
    isAnimated: true
  };
}

async function inspectAvifSource(
  sourcePath: string,
  options: {
    requireAnimatedVideoStreamIndex?: boolean;
  } = {}
): Promise<AvifSourceDescriptor> {
  let sharpMetadataError: unknown = null;

  try {
    const sharpMetadata = await readImageMetadata(sourcePath);
    if (!sharpMetadata.isAnimated || !options.requireAnimatedVideoStreamIndex) {
      return {
        metadata: sharpMetadata,
        animatedVideoStreamIndex: null
      };
    }
  } catch (error) {
    sharpMetadataError = error;
  }

  const payload = await readMediaProbe(sourcePath);
  const animatedSource = resolveAnimatedAvifSource(payload);

  if (!animatedSource) {
    if (sharpMetadataError) {
      throw sharpMetadataError;
    }

    return {
      metadata: await readImageMetadata(sourcePath),
      animatedVideoStreamIndex: null
    };
  }

  return {
    metadata: await createAnimatedAvifMetadata(sourcePath, animatedSource),
    animatedVideoStreamIndex: animatedSource.videoStreamIndex
  };
}

async function readAvifMetadata(sourcePath: string): Promise<MediaMetadata> {
  return (await inspectAvifSource(sourcePath)).metadata;
}

async function resolveVideoPlaybackStrategy(
  sourcePath: string,
  payload: FfprobePayload
): Promise<PlaybackStrategy> {
  if (path.extname(sourcePath).toLowerCase() !== '.mp4') {
    return 'preview';
  }

  const videoStream = payload.streams?.find((stream) => stream.codec_type === 'video');
  const audioStream = payload.streams?.find((stream) => stream.codec_type === 'audio');
  const formatName = payload.format?.format_name?.toLowerCase() ?? '';

  if (!videoStream) {
    return 'preview';
  }

  const hasCompatibleContainer = formatName.includes('mp4');
  const hasCompatibleVideoCodec = videoStream.codec_name === 'h264';
  const hasCompatiblePixelFormat = DIRECT_VIDEO_PLAYBACK_ALLOWED_PIXEL_FORMATS.has(videoStream.pix_fmt ?? '');
  const hasCompatibleAudioCodec = !audioStream || DIRECT_VIDEO_PLAYBACK_ALLOWED_AUDIO_CODECS.has(audioStream.codec_name ?? '');

  return hasCompatibleContainer &&
    hasCompatibleVideoCodec &&
    hasCompatiblePixelFormat &&
    hasCompatibleAudioCodec
    ? 'original'
    : 'preview';
}

async function readVideoMetadata(sourcePath: string, options: ReadMediaMetadataOptions = {}): Promise<MediaMetadata> {
  const payload = await readMediaProbe(sourcePath);
  assertTransportStreamVideoProbe(sourcePath, payload);
  const videoStream = payload.streams?.find((stream) => stream.codec_type === 'video');
  const durationSeconds = parseFfprobeFloat(payload.format?.duration);
  const durationMs = durationSeconds !== null ? Math.round(durationSeconds * 1000) : null;
  const takenAt = normalizeTakenAtValue(videoStream?.tags?.creation_time ?? payload.format?.tags?.creation_time ?? null);
  const displayDimensions = resolveVideoDisplayDimensions(videoStream);

  return {
    width: displayDimensions.width,
    height: displayDimensions.height,
    takenAt,
    exif: null,
    durationMs,
    mediaType: 'video',
    playbackStrategy: await resolveVideoPlaybackStrategy(sourcePath, payload),
    isAnimated: false
  };
}

export async function readMediaMetadata(
  sourcePath: string,
  mediaType: MediaType,
  options: ReadMediaMetadataOptions = {}
): Promise<MediaMetadata> {
  if (mediaType === 'video') {
    return readVideoMetadata(sourcePath, options);
  }

  return path.extname(sourcePath).toLowerCase() === '.avif'
    ? readAvifMetadata(sourcePath)
    : readImageMetadata(sourcePath);
}

async function writeImageThumbnail(sourcePath: string, thumbnailAbsolutePath: string): Promise<void> {
  await ensureParentDirectory(thumbnailAbsolutePath);
  await sharp(sourcePath, { animated: false })
    .rotate()
    .resize({
      width: THUMBNAIL_SIZE,
      withoutEnlargement: true
    })
    .webp({ quality: THUMBNAIL_QUALITY, effort: WEBP_EFFORT })
    .toFile(thumbnailAbsolutePath);
}

export async function writeImagePreview(sourcePath: string, previewAbsolutePath: string): Promise<void> {
  await ensureParentDirectory(previewAbsolutePath);
  await sharp(sourcePath, { animated: true })
    .rotate()
    .resize({
      width: PREVIEW_MAX_WIDTH,
      withoutEnlargement: true
    })
    .webp({ quality: PREVIEW_QUALITY, effort: WEBP_EFFORT })
    .toFile(previewAbsolutePath);
}

async function writeAnimatedAvifThumbnail(
  sourcePath: string,
  thumbnailAbsolutePath: string,
  videoStreamIndex: number
): Promise<void> {
  await ensureParentDirectory(thumbnailAbsolutePath);

  await runBinary(
    appConfig.ffmpegPath,
    [
      '-y',
      '-v',
      'error',
      '-i',
      sourcePath,
      '-map',
      `0:v:${videoStreamIndex}`,
      '-vf',
      `thumbnail,scale='min(${THUMBNAIL_SIZE},iw)':-2:flags=lanczos`,
      '-frames:v',
      '1',
      '-c:v',
      'libwebp',
      '-quality',
      String(THUMBNAIL_QUALITY),
      '-compression_level',
      String(WEBP_EFFORT),
      thumbnailAbsolutePath
    ],
    resolvePositiveTimeoutMs('FFMPEG_IMAGE_TIMEOUT_MS', DEFAULT_FFMPEG_IMAGE_TIMEOUT_MS)
  );
}

async function writeAnimatedAvifPreview(
  sourcePath: string,
  previewAbsolutePath: string,
  videoStreamIndex: number
): Promise<void> {
  await ensureParentDirectory(previewAbsolutePath);

  await runBinary(
    appConfig.ffmpegPath,
    [
      '-y',
      '-v',
      'error',
      '-i',
      sourcePath,
      '-map',
      `0:v:${videoStreamIndex}`,
      '-vf',
      `scale='min(${PREVIEW_MAX_WIDTH},iw)':-2:flags=lanczos`,
      '-c:v',
      'libwebp',
      '-quality',
      String(PREVIEW_QUALITY),
      '-compression_level',
      String(WEBP_EFFORT),
      '-loop',
      '0',
      previewAbsolutePath
    ],
    resolvePositiveTimeoutMs('FFMPEG_IMAGE_TIMEOUT_MS', DEFAULT_FFMPEG_IMAGE_TIMEOUT_MS)
  );
}

async function writeVideoThumbnail(sourcePath: string, thumbnailAbsolutePath: string): Promise<void> {
  await ensureParentDirectory(thumbnailAbsolutePath);
  const imageTimeoutMs = resolvePositiveTimeoutMs('FFMPEG_IMAGE_TIMEOUT_MS', DEFAULT_FFMPEG_IMAGE_TIMEOUT_MS);
  const commonArgs = [
    '-y',
    '-v',
    'error',
    '-i',
    sourcePath,
    '-vf',
    `thumbnail,scale='min(${THUMBNAIL_SIZE},iw)':-2:flags=lanczos`,
    '-frames:v',
    '1'
  ];

  try {
    await runBinary(
      appConfig.ffmpegPath,
      [
        ...commonArgs,
        '-c:v',
        'libwebp',
        '-quality',
        String(THUMBNAIL_QUALITY),
        '-compression_level',
        String(WEBP_EFFORT),
        thumbnailAbsolutePath
      ],
      imageTimeoutMs
    );
  } catch (error) {
    if (!isMissingLibwebpEncoderError(error)) {
      throw error;
    }

    const framePath = path.join(
      path.dirname(thumbnailAbsolutePath),
      `.${path.basename(thumbnailAbsolutePath)}-${randomUUID()}.png`
    );

    try {
      await runBinary(appConfig.ffmpegPath, [...commonArgs, '-c:v', 'png', framePath], imageTimeoutMs);
      await sharp(framePath).webp({ quality: THUMBNAIL_QUALITY, effort: WEBP_EFFORT }).toFile(thumbnailAbsolutePath);
    } finally {
      await fs.rm(framePath, { force: true }).catch(() => undefined);
    }
  }
}

function isMissingLibwebpEncoderError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:unknown encoder|encoder not found).*libwebp|libwebp.*(?:unknown encoder|encoder not found)/is.test(message);
}

function getVideoPreviewEncoderArgs(): string[] {
  if (appConfig.ffmpegVideoEncoder === 'h264_nvenc') {
    return ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', String(VIDEO_PREVIEW_QUALITY)];
  }

  return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(VIDEO_PREVIEW_QUALITY)];
}

export async function writeVideoPreview(
  sourcePath: string,
  previewAbsolutePath: string,
  options: { timeoutMs?: number } = {}
): Promise<void> {
  await ensureParentDirectory(previewAbsolutePath);
  const sourceStat = await fs.stat(sourcePath).catch(() => null);
  const requiredBytes = sourceStat
    ? Math.max(sourceStat.size, MIN_VIDEO_TRANSCODE_REQUIRED_BYTES)
    : MIN_VIDEO_TRANSCODE_REQUIRED_BYTES;
  await diskSpaceGuard.assertSufficientSpace({
    targetPath: path.dirname(previewAbsolutePath),
    role: 'previewsDir',
    requiredBytes
  });
  // Landscape videos target up to 1280x720. Portrait and square videos cap their
  // short edge at 720 while preserving aspect ratio. Output dimensions are rounded
  // to even numbers for yuv420p compatibility.
  const scaleFilter =
    `scale=` +
    `'trunc(if(gt(iw,ih),min(${VIDEO_PREVIEW_MAX_LONG_EDGE},iw),min(${VIDEO_PREVIEW_MAX_SHORT_EDGE},iw))/2)*2':` +
    `'trunc(if(gt(iw,ih),min(${VIDEO_PREVIEW_MAX_LONG_EDGE},iw)*ih/iw,min(${VIDEO_PREVIEW_MAX_SHORT_EDGE},iw)*ih/iw)/2)*2':flags=lanczos`;
  const timeoutMs = resolvePositiveTimeoutMs(
    'FFMPEG_VIDEO_TRANSCODE_TIMEOUT_MS',
    DEFAULT_FFMPEG_VIDEO_TRANSCODE_TIMEOUT_MS,
    options.timeoutMs
  );
  await runBinary(
    appConfig.ffmpegPath,
    [
      '-y',
      '-v',
      'error',
      '-i',
      sourcePath,
      '-map',
      '0:v:0',
      '-map',
      '0:a?',
      '-vf',
      scaleFilter,
      ...getVideoPreviewEncoderArgs(),
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      '-c:a',
      'aac',
      '-b:a',
      VIDEO_AUDIO_BITRATE,
      previewAbsolutePath
    ],
    timeoutMs
  );
}

async function generateImageDerivatives(
  sourcePath: string,
  thumbnailAbsolutePath: string,
  previewAbsolutePath: string,
  force: boolean
): Promise<Pick<DerivativeResult, 'generatedThumbnail' | 'generatedPreview'>> {
  const shouldWriteThumbnail = await writeVersionedDerivative(sourcePath, thumbnailAbsolutePath, 'thumbnail', 'image', force, temporary => writeImageThumbnail(sourcePath, temporary));

  const shouldWritePreview = await writeVersionedDerivative(sourcePath, previewAbsolutePath, 'preview', 'image', force, temporary => writeImagePreview(sourcePath, temporary));

  return {
    generatedThumbnail: shouldWriteThumbnail,
    generatedPreview: shouldWritePreview
  };
}

async function generateAnimatedAvifDerivatives(
  sourcePath: string,
  thumbnailAbsolutePath: string,
  previewAbsolutePath: string,
  force: boolean,
  videoStreamIndex: number
): Promise<Pick<DerivativeResult, 'generatedThumbnail' | 'generatedPreview'>> {
  const shouldWriteThumbnail = await writeVersionedDerivative(sourcePath, thumbnailAbsolutePath, 'thumbnail', 'image', force, temporary => writeAnimatedAvifThumbnail(sourcePath, temporary, videoStreamIndex));

  const shouldWritePreview = await writeVersionedDerivative(sourcePath, previewAbsolutePath, 'preview', 'image', force, temporary => writeAnimatedAvifPreview(sourcePath, temporary, videoStreamIndex));

  return {
    generatedThumbnail: shouldWriteThumbnail,
    generatedPreview: shouldWritePreview
  };
}

function requireAnimatedAvifVideoStreamIndex(descriptor: AvifSourceDescriptor): number {
  if (descriptor.animatedVideoStreamIndex === null) {
    throw new Error('Animated AVIF source stream not found.');
  }

  return descriptor.animatedVideoStreamIndex;
}

async function generateVideoDerivatives(
  sourcePath: string,
  thumbnailAbsolutePath: string,
  previewAbsolutePath: string,
  force: boolean
): Promise<Pick<DerivativeResult, 'generatedThumbnail' | 'generatedPreview'>> {
  const shouldWriteThumbnail = await writeVersionedDerivative(sourcePath, thumbnailAbsolutePath, 'thumbnail', 'video', force, temporary => writeVideoThumbnail(sourcePath, temporary));

  const shouldWritePreview = await writeVersionedDerivative(sourcePath, previewAbsolutePath, 'preview', 'video', force, temporary => writeVideoPreview(sourcePath, temporary));

  return {
    generatedThumbnail: shouldWriteThumbnail,
    generatedPreview: shouldWritePreview
  };
}

export async function generateThumbnailDerivative(
  sourcePath: string,
  relativePath: string,
  force = false,
  overrides: DerivativePathOverrides = {},
  expectation?: DerivativeGenerationExpectation
): Promise<ThumbnailDerivativeResult> {
  const mediaType = getMediaTypeFromExtension(path.extname(relativePath));
  const isAvif = path.extname(relativePath).toLowerCase() === '.avif';
  const thumbnailPath = overrides.thumbnailPath ?? getThumbnailRelativePath(relativePath);
  const thumbnailAbsolutePath = safeJoin(appConfig.thumbnailsDir, thumbnailPath);
  let shouldWriteThumbnail = false;

  if (mediaType === 'video') {
    shouldWriteThumbnail = await writeVersionedDerivative(sourcePath, thumbnailAbsolutePath, 'thumbnail', 'video', force, temporary => writeVideoThumbnail(sourcePath, temporary), expectation);
  } else if (isAvif) {
    const avifSource = await inspectAvifSource(sourcePath, {
      requireAnimatedVideoStreamIndex: true
    });

    if (avifSource.metadata.isAnimated) {
      shouldWriteThumbnail = await writeVersionedDerivative(sourcePath, thumbnailAbsolutePath, 'thumbnail', 'image', force, temporary => writeAnimatedAvifThumbnail(sourcePath, temporary, requireAnimatedAvifVideoStreamIndex(avifSource)), expectation);
    } else {
      shouldWriteThumbnail = await writeVersionedDerivative(sourcePath, thumbnailAbsolutePath, 'thumbnail', 'image', force, temporary => writeImageThumbnail(sourcePath, temporary), expectation);
    }
  } else {
    shouldWriteThumbnail = await writeVersionedDerivative(sourcePath, thumbnailAbsolutePath, 'thumbnail', 'image', force, temporary => writeImageThumbnail(sourcePath, temporary), expectation);
  }

  return {
    thumbnailPath,
    generatedThumbnail: shouldWriteThumbnail
  };
}

export async function generatePreviewDerivative(
  sourcePath: string,
  relativePath: string,
  force = false,
  overrides: DerivativePathOverrides = {},
  expectation?: DerivativeGenerationExpectation
): Promise<PreviewDerivativeResult> {
  const mediaType = getMediaTypeFromExtension(path.extname(relativePath));
  const isAvif = path.extname(relativePath).toLowerCase() === '.avif';
  const previewPath = overrides.previewPath ?? getPreviewRelativePath(relativePath, mediaType);
  const previewAbsolutePath = safeJoin(appConfig.previewsDir, previewPath);
  let shouldWritePreview = false;

  if (mediaType === 'video') {
    shouldWritePreview = await writeVersionedDerivative(sourcePath, previewAbsolutePath, 'preview', 'video', force, temporary => writeVideoPreview(sourcePath, temporary), expectation);
  } else if (isAvif) {
    const avifSource = await inspectAvifSource(sourcePath, {
      requireAnimatedVideoStreamIndex: true
    });

    if (avifSource.metadata.isAnimated) {
      shouldWritePreview = await writeVersionedDerivative(sourcePath, previewAbsolutePath, 'preview', 'image', force, temporary => writeAnimatedAvifPreview(sourcePath, temporary, requireAnimatedAvifVideoStreamIndex(avifSource)), expectation);
    } else {
      shouldWritePreview = await writeVersionedDerivative(sourcePath, previewAbsolutePath, 'preview', 'image', force, temporary => writeImagePreview(sourcePath, temporary), expectation);
    }
  } else {
    shouldWritePreview = await writeVersionedDerivative(sourcePath, previewAbsolutePath, 'preview', 'image', force, temporary => writeImagePreview(sourcePath, temporary), expectation);
  }

  return {
    previewPath,
    generatedPreview: shouldWritePreview
  };
}

export async function generateDerivatives(
  sourcePath: string,
  relativePath: string,
  force = false,
  overrides: DerivativePathOverrides = {}
): Promise<DerivativeResult> {
  const mediaType = getMediaTypeFromExtension(path.extname(relativePath));
  const isAvif = path.extname(relativePath).toLowerCase() === '.avif';
  const thumbnailPath = overrides.thumbnailPath ?? getThumbnailRelativePath(relativePath);
  const previewPath = overrides.previewPath ?? getPreviewRelativePath(relativePath, mediaType);
  const thumbnailAbsolutePath = safeJoin(appConfig.thumbnailsDir, thumbnailPath);
  const previewAbsolutePath = safeJoin(appConfig.previewsDir, previewPath);
  let metadata: MediaMetadata;
  let generated: Pick<DerivativeResult, 'generatedThumbnail' | 'generatedPreview'>;

  if (mediaType === 'video') {
    metadata = await readVideoMetadata(sourcePath);
    generated = await generateVideoDerivatives(sourcePath, thumbnailAbsolutePath, previewAbsolutePath, force);
  } else if (isAvif) {
    const avifSource = await inspectAvifSource(sourcePath, {
      requireAnimatedVideoStreamIndex: true
    });
    metadata = avifSource.metadata;
    generated = metadata.isAnimated
      ? await generateAnimatedAvifDerivatives(
          sourcePath,
          thumbnailAbsolutePath,
          previewAbsolutePath,
          force,
          requireAnimatedAvifVideoStreamIndex(avifSource)
        )
      : await generateImageDerivatives(sourcePath, thumbnailAbsolutePath, previewAbsolutePath, force);
  } else {
    metadata = await readImageMetadata(sourcePath);
    generated = await generateImageDerivatives(sourcePath, thumbnailAbsolutePath, previewAbsolutePath, force);
  }

  return {
    ...metadata,
    thumbnailPath,
    previewPath,
    generatedThumbnail: generated.generatedThumbnail,
    generatedPreview: generated.generatedPreview
  };
}
