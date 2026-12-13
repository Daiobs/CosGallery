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
import {
  THUMBNAIL_QUALITY,
  PREVIEW_QUALITY,
  WEBP_EFFORT,
  VIDEO_PREVIEW_MAX_LONG_EDGE,
  VIDEO_PREVIEW_MAX_SHORT_EDGE,
  VIDEO_PREVIEW_QUALITY,
  VIDEO_AUDIO_BITRATE,
  isDerivativeTemporaryFile
} from '../utils/derivative-spec.js';
export { VIDEO_PREVIEW_MAX_LONG_EDGE, VIDEO_PREVIEW_MAX_SHORT_EDGE } from '../utils/derivative-spec.js';
import { isNonemptyDerivative } from '../utils/derivative-cache.js';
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
const ANIMATED_CAPABLE_IMAGE_EXTENSIONS = new Set(['.gif', '.webp', '.avif']);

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

function combineAbortSignals(signal?: AbortSignal): AbortSignal {
  if (!signal) {
    return shutdownCoordinator.signal;
  }
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([shutdownCoordinator.signal, signal]);
  }
  return signal;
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
  const signal = combineAbortSignals(options.signal);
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
  index?: number;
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
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  await runMediaSubprocess(command, args, {
    timeoutMs,
    maxStdoutBytes: 2 * 1024 * 1024,
    maxStderrBytes: 8 * 1024 * 1024,
    signal
  });
}

async function readMediaProbe(sourcePath: string, signal?: AbortSignal): Promise<FfprobePayload> {
  const timeoutMs = resolvePositiveTimeoutMs('FFPROBE_TIMEOUT_MS', DEFAULT_FFPROBE_TIMEOUT_MS);
  const { stdout } = await runMediaSubprocess(
    appConfig.ffprobePath,
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration,format_name,nb_streams:format_tags=creation_time,major_brand,compatible_brands:stream=index,codec_type,codec_name,width,height,pix_fmt,duration,nb_frames:stream_tags=creation_time,rotate,title,handler_name:stream_side_data=rotation',
      '-of',
      'json',
      sourcePath
    ],
    {
      timeoutMs,
      maxStdoutBytes: 2 * 1024 * 1024,
      maxStderrBytes: 2 * 1024 * 1024,
      signal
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
  const [metadataResult, imageExifResult] = await Promise.allSettled([
    sharp(sourcePath, { animated: false }).metadata(),
    extractImageExif(sourcePath)
  ]);
  if (metadataResult.status === 'rejected') {
    throw metadataResult.reason;
  }
  if (imageExifResult.status === 'rejected') {
    throw imageExifResult.reason;
  }
  const metadata = metadataResult.value;
  const imageExif = imageExifResult.value;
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

async function inspectVideoSource(
  sourcePath: string,
  _options: ReadMediaMetadataOptions = {}
): Promise<{ metadata: MediaMetadata; payload: FfprobePayload }> {
  const payload = await readMediaProbe(sourcePath);
  assertTransportStreamVideoProbe(sourcePath, payload);
  const videoStream = payload.streams?.find((stream) => stream.codec_type === 'video');
  const durationSeconds = parseFfprobeFloat(payload.format?.duration);
  const durationMs = durationSeconds !== null ? Math.round(durationSeconds * 1000) : null;
  const takenAt = normalizeTakenAtValue(videoStream?.tags?.creation_time ?? payload.format?.tags?.creation_time ?? null);
  const displayDimensions = resolveVideoDisplayDimensions(videoStream);

  return {
    metadata: {
      width: displayDimensions.width,
      height: displayDimensions.height,
      takenAt,
      exif: null,
      durationMs,
      mediaType: 'video',
      playbackStrategy: await resolveVideoPlaybackStrategy(sourcePath, payload),
      isAnimated: false
    },
    payload
  };
}

async function readVideoMetadata(sourcePath: string, options: ReadMediaMetadataOptions = {}): Promise<MediaMetadata> {
  return (await inspectVideoSource(sourcePath, options)).metadata;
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
  const animated = ANIMATED_CAPABLE_IMAGE_EXTENSIONS.has(path.extname(sourcePath).toLowerCase());
  await sharp(sourcePath, { animated })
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
  videoStreamIndex: number,
  signal?: AbortSignal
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
    resolvePositiveTimeoutMs('FFMPEG_IMAGE_TIMEOUT_MS', DEFAULT_FFMPEG_IMAGE_TIMEOUT_MS),
    signal
  );
}

async function writeAnimatedAvifPreview(
  sourcePath: string,
  previewAbsolutePath: string,
  videoStreamIndex: number,
  signal?: AbortSignal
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
    resolvePositiveTimeoutMs('FFMPEG_IMAGE_TIMEOUT_MS', DEFAULT_FFMPEG_IMAGE_TIMEOUT_MS),
    signal
  );
}

async function writeVideoThumbnail(
  sourcePath: string,
  thumbnailAbsolutePath: string,
  signal?: AbortSignal
): Promise<void> {
  await ensureParentDirectory(thumbnailAbsolutePath);
  const imageTimeoutMs = resolvePositiveTimeoutMs('FFMPEG_IMAGE_TIMEOUT_MS', DEFAULT_FFMPEG_IMAGE_TIMEOUT_MS);
  const scaleFilter = `scale='min(${THUMBNAIL_SIZE},iw)':-2:flags=lanczos`;
  // Fast input-side keyframe seek (-ss 1) avoids decoding 100 full frames on large
  // high-bitrate videos stored on USB HDDs, with automatic fallback to frame 0 for
  // sub-second clips or files where seeking past start yields an empty output.
  const buildArgs = (seekSeconds: number, outputArgs: string[]): string[] => [
    '-y',
    '-v',
    'error',
    ...(seekSeconds > 0 ? ['-ss', String(seekSeconds)] : []),
    '-i',
    sourcePath,
    '-vf',
    scaleFilter,
    '-frames:v',
    '1',
    ...outputArgs
  ];
  const abortSignal = combineAbortSignals(signal);
  const toAbortError = (): Error => {
    const reason = abortSignal.reason;
    if (reason instanceof Error) {
      return reason;
    }
    return new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Video thumbnail generation aborted.');
  };
  const extractWithEncoder = async (outputArgs: string[], outputPath: string): Promise<void> => {
    const seekAttempts = [1, 0];
    let lastError: unknown;
    for (let attemptIndex = 0; attemptIndex < seekAttempts.length; attemptIndex += 1) {
      if (abortSignal.aborted) {
        throw toAbortError();
      }
      const seekSeconds = seekAttempts[attemptIndex]!;
      try {
        await runBinary(appConfig.ffmpegPath, buildArgs(seekSeconds, outputArgs), imageTimeoutMs, signal);
        if (await isNonemptyDerivative(outputPath)) {
          return;
        }
        lastError = new Error('FFmpeg produced an empty video thumbnail.');
      } catch (error) {
        if (abortSignal.aborted || isMissingLibwebpEncoderError(error)) {
          throw error;
        }
        lastError = error;
      }
      if (attemptIndex < seekAttempts.length - 1) {
        await fs.rm(outputPath, { force: true }).catch(() => undefined);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'Failed to generate video thumbnail.'));
  };

  try {
    await extractWithEncoder(
      [
        '-c:v',
        'libwebp',
        '-quality',
        String(THUMBNAIL_QUALITY),
        '-compression_level',
        String(WEBP_EFFORT),
        thumbnailAbsolutePath
      ],
      thumbnailAbsolutePath
    );
  } catch (error) {
    if (abortSignal.aborted || !isMissingLibwebpEncoderError(error)) {
      throw error;
    }

    const framePath = path.join(
      path.dirname(thumbnailAbsolutePath),
      `.${path.basename(thumbnailAbsolutePath)}-${randomUUID()}.png`
    );

    try {
      await extractWithEncoder(['-c:v', 'png', framePath], framePath);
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

let audioDecoderCodecsCache: { ffmpegPath: string; promise: Promise<Set<string>> } | undefined;
const inflightVideoPreviews = new Map<string, Promise<void>>();

export function parseAudioDecoderCodecs(stdout: string): Set<string> {
  const codecs = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    // FFmpeg prints six capability flags followed by the decoder name.
    // A '(codec ...)' suffix identifies aliases such as mp3float -> mp3.
    const decoder = line.match(/^\s*A[.A-Z]{5}\s+(\S+)\s+(.*)$/);
    if (decoder && decoder[1] !== '=') {
      const canonicalCodec = decoder[2].match(/\(codec (\S+)\)/)?.[1];
      codecs.add(canonicalCodec ?? decoder[1]);
    }
  }
  return codecs;
}

async function getAudioDecoderCodecs(): Promise<Set<string>> {
  const ffmpegPath = appConfig.ffmpegPath;
  if (!audioDecoderCodecsCache || audioDecoderCodecsCache.ffmpegPath !== ffmpegPath) {
    const timeoutMs = resolvePositiveTimeoutMs('FFPROBE_TIMEOUT_MS', DEFAULT_FFPROBE_TIMEOUT_MS);
    const promise = runMediaSubprocess(
      ffmpegPath,
      ['-hide_banner', '-decoders'],
      {
        timeoutMs,
        maxStdoutBytes: 2 * 1024 * 1024,
        maxStderrBytes: 1024 * 1024
      }
    )
      .then(({ stdout }) => parseAudioDecoderCodecs(stdout))
      .catch((error: unknown) => {
        if (audioDecoderCodecsCache?.promise === promise) {
          audioDecoderCodecsCache = undefined;
        }
        throw error;
      });
    audioDecoderCodecsCache = { ffmpegPath, promise };
  }
  return audioDecoderCodecsCache.promise;
}

async function selectPreviewAudio(
  sourcePath: string,
  sourceProbe?: FfprobePayload,
  signal?: AbortSignal
): Promise<number | null> {
  const payload = sourceProbe ?? (await readMediaProbe(sourcePath, signal));
  const streams = payload.streams?.filter((stream) => stream.codec_type === 'audio') ?? [];
  if (streams.length === 0) {
    return null;
  }

  const codecs = await getAudioDecoderCodecs();
  const selected = streams.find((stream) => Boolean(stream.codec_name && codecs.has(stream.codec_name)));
  if (!selected || typeof selected.index !== 'number' || !Number.isInteger(selected.index) || selected.index < 0) {
    throw new Error('No audio track has an available FFmpeg decoder; refusing to create a silent preview.');
  }
  return selected.index;
}

async function validatePublishedVideoPreview(
  outputPath: string,
  expectAudio: boolean,
  signal?: AbortSignal
): Promise<void> {
  if (!(await isNonemptyDerivative(outputPath))) {
    throw new Error('FFmpeg produced an empty video preview.');
  }
  const output = await readMediaProbe(outputPath, signal);
  const video = output.streams?.find((stream) => stream.codec_type === 'video');
  const audio = output.streams?.filter((stream) => stream.codec_type === 'audio') ?? [];
  const hasCompatibleVideo = video?.codec_name === 'h264' && video.pix_fmt === 'yuv420p';
  const hasPositiveDimensions = (video?.width ?? 0) > 0 && (video?.height ?? 0) > 0;
  const hasMp4Container = output.format?.format_name?.toLowerCase().includes('mp4') ?? false;
  const hasPositiveDuration = (parseFfprobeFloat(output.format?.duration) ?? 0) > 0;
  const hasExpectedAudio = expectAudio
    ? audio.length === 1 && audio[0]?.codec_name === 'aac'
    : audio.length === 0;
  if (
    !hasCompatibleVideo ||
    !hasPositiveDimensions ||
    !hasMp4Container ||
    !hasPositiveDuration ||
    !hasExpectedAudio
  ) {
    throw new Error('FFmpeg produced an invalid video preview.');
  }
}

export async function writeVideoPreview(
  sourcePath: string,
  previewAbsolutePath: string,
  options: { timeoutMs?: number; sourceProbe?: FfprobePayload; signal?: AbortSignal } = {}
): Promise<void> {
  const outputPath = path.resolve(previewAbsolutePath);
  const existing = inflightVideoPreviews.get(outputPath);
  if (existing) {
    return existing;
  }

  const generation = publishVideoPreview(sourcePath, outputPath, options);
  inflightVideoPreviews.set(outputPath, generation);
  try {
    await generation;
  } finally {
    if (inflightVideoPreviews.get(outputPath) === generation) {
      inflightVideoPreviews.delete(outputPath);
    }
  }
}

async function publishVideoPreview(
  sourcePath: string,
  previewAbsolutePath: string,
  options: { timeoutMs?: number; sourceProbe?: FfprobePayload; signal?: AbortSignal } = {}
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
  const audioIndex = await selectPreviewAudio(sourcePath, options.sourceProbe, options.signal);
  // When called via writeVersionedDerivative, previewAbsolutePath is already a
  // unique generator-owned temporary file matching DERIVATIVE_TEMP_FILE_PATTERN.
  // Direct callers get an atomic temporary MP4 beside the destination using the
  // same GC-recognized naming convention.
  const alreadyTemporary = isDerivativeTemporaryFile(previewAbsolutePath);
  const extension = path.extname(previewAbsolutePath) || '.mp4';
  const temporaryPath = alreadyTemporary
    ? previewAbsolutePath
    : path.join(
        path.dirname(previewAbsolutePath),
        `.${path.basename(previewAbsolutePath, extension)}.${randomUUID()}.tmp${extension}`
      );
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
  try {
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
        ...(audioIndex === null ? ['-an'] : ['-map', `0:${audioIndex}`]),
        '-vf',
        scaleFilter,
        ...getVideoPreviewEncoderArgs(),
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        ...(audioIndex === null ? [] : ['-c:a', 'aac', '-b:a', VIDEO_AUDIO_BITRATE]),
        temporaryPath
      ],
      timeoutMs,
      options.signal
    );
    await validatePublishedVideoPreview(temporaryPath, audioIndex !== null, options.signal);
    if (!alreadyTemporary) {
      await fs.rename(temporaryPath, previewAbsolutePath);
    }
  } finally {
    if (!alreadyTemporary) {
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }
}

async function generateImageDerivatives(
  sourcePath: string,
  thumbnailAbsolutePath: string,
  previewAbsolutePath: string,
  force: boolean
): Promise<Pick<DerivativeResult, 'generatedThumbnail' | 'generatedPreview'>> {
  const [thumbnailResult, previewResult] = await Promise.allSettled([
    writeVersionedDerivative(sourcePath, thumbnailAbsolutePath, 'thumbnail', 'image', force, temporary => writeImageThumbnail(sourcePath, temporary)),
    writeVersionedDerivative(sourcePath, previewAbsolutePath, 'preview', 'image', force, temporary => writeImagePreview(sourcePath, temporary))
  ]);

  if (thumbnailResult.status === 'rejected') {
    throw thumbnailResult.reason;
  }

  if (previewResult.status === 'rejected') {
    throw previewResult.reason;
  }

  return {
    generatedThumbnail: thumbnailResult.value,
    generatedPreview: previewResult.value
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
  force: boolean,
  sourceProbe?: FfprobePayload
): Promise<Pick<DerivativeResult, 'generatedThumbnail' | 'generatedPreview'>> {
  const shouldWriteThumbnail = await writeVersionedDerivative(sourcePath, thumbnailAbsolutePath, 'thumbnail', 'video', force, temporary => writeVideoThumbnail(sourcePath, temporary));

  const shouldWritePreview = await writeVersionedDerivative(sourcePath, previewAbsolutePath, 'preview', 'video', force, temporary => writeVideoPreview(sourcePath, temporary, { sourceProbe }));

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
    shouldWriteThumbnail = await writeVersionedDerivative(sourcePath, thumbnailAbsolutePath, 'thumbnail', 'video', force, temporary => writeVideoThumbnail(sourcePath, temporary, expectation?.signal), expectation);
  } else if (isAvif) {
    const avifSource = await inspectAvifSource(sourcePath, {
      requireAnimatedVideoStreamIndex: true
    });

    if (avifSource.metadata.isAnimated) {
      shouldWriteThumbnail = await writeVersionedDerivative(sourcePath, thumbnailAbsolutePath, 'thumbnail', 'image', force, temporary => writeAnimatedAvifThumbnail(sourcePath, temporary, requireAnimatedAvifVideoStreamIndex(avifSource), expectation?.signal), expectation);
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
    shouldWritePreview = await writeVersionedDerivative(sourcePath, previewAbsolutePath, 'preview', 'video', force, temporary => writeVideoPreview(sourcePath, temporary, { signal: expectation?.signal }), expectation);
  } else if (isAvif) {
    const avifSource = await inspectAvifSource(sourcePath, {
      requireAnimatedVideoStreamIndex: true
    });

    if (avifSource.metadata.isAnimated) {
      shouldWritePreview = await writeVersionedDerivative(sourcePath, previewAbsolutePath, 'preview', 'image', force, temporary => writeAnimatedAvifPreview(sourcePath, temporary, requireAnimatedAvifVideoStreamIndex(avifSource), expectation?.signal), expectation);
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
    const inspected = await inspectVideoSource(sourcePath);
    metadata = inspected.metadata;
    generated = await generateVideoDerivatives(
      sourcePath,
      thumbnailAbsolutePath,
      previewAbsolutePath,
      force,
      inspected.payload
    );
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
