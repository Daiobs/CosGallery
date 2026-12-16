import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { appConfig } from '../config/env.js';
import {
  derivativeSourceVersion,
  derivativeStampPath,
  readDerivativeStampRaw,
  SourceIndexOutdatedError,
  writeVersionedDerivative
} from '../utils/derivative-version.js';
import {
  getVideoStoryboardCandidateLocations,
  type ReelVersionRecord,
  type VideoStoryboardLocation
} from '../utils/reel-source-version.js';
import { runProcessBinaryWithTimeout, runProcessWithTimeout } from '../utils/run-process.js';
import { withDerivativeOutputRead } from './derivative-output-lock.js';
import { diskSpaceGuard } from './disk-space-guard.js';
import { shutdownCoordinator } from './shutdown-coordinator.js';

export const STORYBOARD_MIN_DURATION_SEC = 2;
export const STORYBOARD_MAX_TRUSTED_DURATION_SEC = 43_200; // 12h upper bound
export const STORYBOARD_SUSPECT_DURATION_SEC = 3_600;
export const STORYBOARD_SUSPECT_TS_DURATION_SEC = 1_800;
export const STORYBOARD_MIN_IMPLIED_BITRATE_BPS = 32_000;
export const STORYBOARD_MIN_TS_LONG_BITRATE_BPS = 250_000;
export const STORYBOARD_LONG_EDGE_PX = 160;
export const STORYBOARD_MIN_EDGE_PX = 40;
export const STORYBOARD_COLS = 5;
export const STORYBOARD_WEBP_QUALITY = 75;
export const STORYBOARD_FFPROBE_TIMEOUT_MS = 10_000;
export const STORYBOARD_FFMPEG_TIMEOUT_MS = 30_000;
export const STORYBOARD_MAX_PNG_STDOUT_BYTES = 16 * 1024 * 1024;
export const STORYBOARD_REQUIRED_DISK_BYTES = 1024 * 1024;

export interface VideoStoryboardTile {
  startTime: number;
  x: number;
  y: number;
}

export interface VideoStoryboardMetadata {
  tileWidth: number;
  tileHeight: number;
  cols: number;
  rows: number;
  count: number;
  durationSec: number;
  tiles: VideoStoryboardTile[];
}

export interface StoryboardPlan extends VideoStoryboardMetadata {
  sampleTimes: number[];
}

export interface ReadyVideoStoryboard {
  location: VideoStoryboardLocation;
  metadata: VideoStoryboardMetadata;
}

export type StoryboardSourceRecord = ReelVersionRecord & {
  width: number;
  height: number;
  duration_ms: number | null;
};

export class StoryboardSkippedError extends Error {
  readonly code = 'STORYBOARD_UNAVAILABLE';
  readonly status = 404;

  constructor(message = 'Video storyboard is unavailable for this media item.') {
    super(message);
    this.name = 'StoryboardSkippedError';
  }
}

function clampEven(value: number, min: number, max: number): number {
  const clamped = Math.max(min, Math.min(max, Math.round(value)));
  const even = clamped % 2 === 0 ? clamped : clamped + 1;
  return Math.min(max, Math.max(min, even));
}

function combineAbortSignals(primary: AbortSignal, secondary?: AbortSignal): AbortSignal {
  if (!secondary) return primary;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([primary, secondary]);
  }
  return secondary.aborted ? secondary : primary;
}

export function selectStoryboardFrameCount(durationSec: number): number {
  if (durationSec < 30) return 10;
  if (durationSec < 120) return 15;
  if (durationSec < 600) return 20;
  return 25;
}

export function computeStoryboardPlan(
  durationSec: number,
  width: number,
  height: number
): StoryboardPlan | null {
  if (!Number.isFinite(durationSec) || durationSec < STORYBOARD_MIN_DURATION_SEC) {
    return null;
  }

  const safeWidth = Number.isFinite(width) && width > 0 ? width : 16;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 9;

  let tileWidth: number;
  let tileHeight: number;
  if (safeHeight > safeWidth) {
    tileHeight = STORYBOARD_LONG_EDGE_PX;
    tileWidth = clampEven((STORYBOARD_LONG_EDGE_PX * safeWidth) / safeHeight, STORYBOARD_MIN_EDGE_PX, STORYBOARD_LONG_EDGE_PX);
  } else {
    tileWidth = STORYBOARD_LONG_EDGE_PX;
    tileHeight = clampEven((STORYBOARD_LONG_EDGE_PX * safeHeight) / safeWidth, STORYBOARD_MIN_EDGE_PX, STORYBOARD_LONG_EDGE_PX);
  }

  const count = selectStoryboardFrameCount(durationSec);
  const cols = STORYBOARD_COLS;
  const rows = Math.ceil(count / cols);
  const roundedDuration = Number(durationSec.toFixed(3));

  // G08: Sample the true midpoint of each tile's [bucketStart, bucketEnd) interval
  // (avoiding t=0 black frames & clamping strictly before EOF) while keeping
  // tiles[i].startTime at bucketStart (guaranteeing tiles[0].startTime === 0 and
  // startTime <= sampleTimes[i] < bucketEnd for every tile, including long videos).
  const sampleTimes: number[] = [];
  const tiles: VideoStoryboardTile[] = [];
  for (let i = 0; i < count; i += 1) {
    const bucketStart = i === 0 ? 0 : (i * durationSec) / count;
    const midpoint = ((i + 0.5) * durationSec) / count;
    const tailSafeCap = Math.max(bucketStart, durationSec - 0.05);
    const sampleSec = Math.min(tailSafeCap, Math.max(0.05, midpoint));
    sampleTimes.push(Number(sampleSec.toFixed(3)));
    tiles.push({
      startTime: i === 0 ? 0 : Number(bucketStart.toFixed(3)),
      x: (i % cols) * tileWidth,
      y: Math.floor(i / cols) * tileHeight
    });
  }

  return {
    tileWidth,
    tileHeight,
    cols,
    rows,
    count,
    durationSec: roundedDuration,
    sampleTimes,
    tiles
  };
}

export function isIndexedDurationSuspect(
  durationMs: number | null | undefined,
  fileSize: number,
  extension: string
): boolean {
  if (durationMs == null || !Number.isFinite(durationMs) || durationMs <= 0) {
    return true;
  }
  const durationSec = durationMs / 1000;
  if (durationSec > STORYBOARD_SUSPECT_DURATION_SEC) {
    return true;
  }
  if (extension.toLowerCase() === '.ts' && durationSec > STORYBOARD_SUSPECT_TS_DURATION_SEC) {
    return true;
  }
  if (fileSize > 0 && (fileSize * 8) / durationSec < STORYBOARD_MIN_IMPLIED_BITRATE_BPS) {
    return true;
  }
  return false;
}

function isTrustedDurationCandidate(
  durationSec: number | null | undefined,
  fileSize: number,
  extension: string
): durationSec is number {
  if (durationSec == null || !Number.isFinite(durationSec)) {
    return false;
  }
  if (durationSec < STORYBOARD_MIN_DURATION_SEC || durationSec > STORYBOARD_MAX_TRUSTED_DURATION_SEC) {
    return false;
  }
  const bitrate = fileSize > 0 ? (fileSize * 8) / durationSec : Number.POSITIVE_INFINITY;
  if (bitrate < STORYBOARD_MIN_IMPLIED_BITRATE_BPS) {
    return false;
  }
  if (extension.toLowerCase() === '.ts' && durationSec > STORYBOARD_SUSPECT_DURATION_SEC && bitrate < STORYBOARD_MIN_TS_LONG_BITRATE_BPS) {
    return false;
  }
  return true;
}

export function selectTrustedProbedDurationSec(
  probe: { streamDuration?: number | null; formatDuration?: number | null },
  fileSize: number,
  extension: string
): number | null {
  if (isTrustedDurationCandidate(probe.streamDuration, fileSize, extension)) {
    return probe.streamDuration;
  }
  if (isTrustedDurationCandidate(probe.formatDuration, fileSize, extension)) {
    return probe.formatDuration;
  }
  return null;
}

function parseFinitePositiveSeconds(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export async function probeVideoStoryboardDuration(
  sourcePath: string,
  signal?: AbortSignal
): Promise<{ streamDuration: number | null; formatDuration: number | null }> {
  const combined = combineAbortSignals(shutdownCoordinator.signal, signal);
  const result = await runProcessWithTimeout(
    appConfig.ffprobePath,
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=duration:format=duration',
      '-of',
      'json',
      sourcePath
    ],
    STORYBOARD_FFPROBE_TIMEOUT_MS,
    {
      windowsHide: true,
      shell: false,
      maxStdoutBytes: 512 * 1024,
      maxStderrBytes: 512 * 1024,
      overflowBehavior: 'truncate',
      signal: combined
    }
  );
  if (result.code !== 0) {
    return { streamDuration: null, formatDuration: null };
  }
  try {
    const parsed = JSON.parse(result.stdout) as {
      streams?: Array<{ duration?: unknown }>;
      format?: { duration?: unknown };
    };
    return {
      streamDuration: parseFinitePositiveSeconds(parsed.streams?.[0]?.duration),
      formatDuration: parseFinitePositiveSeconds(parsed.format?.duration)
    };
  } catch {
    return { streamDuration: null, formatDuration: null };
  }
}

export function buildStoryboardFfmpegArgs(sourcePath: string, plan: StoryboardPlan): string[] {
  const args: string[] = ['-v', 'error', '-nostdin'];
  for (const sampleSec of plan.sampleTimes) {
    args.push('-ss', sampleSec.toFixed(3), '-noaccurate_seek', '-i', sourcePath);
  }

  const filterParts: string[] = [];
  const concatInputs: string[] = [];
  for (let i = 0; i < plan.sampleTimes.length; i += 1) {
    filterParts.push(
      `[${i}:v:0]trim=end_frame=1,setpts=PTS-STARTPTS,` +
        `scale=${plan.tileWidth}:${plan.tileHeight}:flags=fast_bilinear:force_original_aspect_ratio=decrease,` +
        `format=rgb24,pad=${plan.tileWidth}:${plan.tileHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1[f${i}]`
    );
    concatInputs.push(`[f${i}]`);
  }
  filterParts.push(`${concatInputs.join('')}concat=n=${plan.sampleTimes.length}:v=1:a=0,tile=${plan.cols}x${plan.rows}[out]`);

  args.push(
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '[out]',
    '-frames:v',
    '1',
    '-f',
    'image2pipe',
    '-vcodec',
    'png',
    'pipe:1'
  );
  return args;
}

export function parseStoryboardMetadata(raw: unknown): VideoStoryboardMetadata | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Partial<VideoStoryboardMetadata>;
  if (
    typeof obj.tileWidth !== 'number' || !Number.isInteger(obj.tileWidth) || obj.tileWidth <= 0 ||
    typeof obj.tileHeight !== 'number' || !Number.isInteger(obj.tileHeight) || obj.tileHeight <= 0 ||
    typeof obj.cols !== 'number' || !Number.isInteger(obj.cols) || obj.cols <= 0 ||
    typeof obj.rows !== 'number' || !Number.isInteger(obj.rows) || obj.rows <= 0 ||
    typeof obj.count !== 'number' || !Number.isInteger(obj.count) || obj.count <= 0 ||
    obj.cols * obj.rows < obj.count ||
    typeof obj.durationSec !== 'number' || !Number.isFinite(obj.durationSec) || obj.durationSec < STORYBOARD_MIN_DURATION_SEC ||
    !Array.isArray(obj.tiles) || obj.tiles.length !== obj.count
  ) {
    return null;
  }

  const maxTileX = (obj.cols - 1) * obj.tileWidth;
  const maxTileY = (obj.rows - 1) * obj.tileHeight;
  let prevStartTime = 0;
  const tiles: VideoStoryboardTile[] = [];
  for (let i = 0; i < obj.tiles.length; i += 1) {
    const tile = obj.tiles[i] as Partial<VideoStoryboardTile> | null;
    if (
      !tile ||
      typeof tile !== 'object' ||
      typeof tile.startTime !== 'number' || !Number.isFinite(tile.startTime) || tile.startTime < 0 ||
      typeof tile.x !== 'number' || !Number.isInteger(tile.x) || tile.x < 0 || tile.x > maxTileX ||
      typeof tile.y !== 'number' || !Number.isInteger(tile.y) || tile.y < 0 || tile.y > maxTileY
    ) {
      return null;
    }
    if (i === 0 && tile.startTime !== 0) {
      return null;
    }
    if (i > 0 && tile.startTime < prevStartTime) {
      return null;
    }
    prevStartTime = tile.startTime;
    tiles.push({ startTime: tile.startTime, x: tile.x, y: tile.y });
  }

  return {
    tileWidth: obj.tileWidth,
    tileHeight: obj.tileHeight,
    cols: obj.cols,
    rows: obj.rows,
    count: obj.count,
    durationSec: obj.durationSec,
    tiles
  };
}

export async function readValidStoryboardStamp(
  outputPath: string,
  expectedVersion: string
): Promise<VideoStoryboardMetadata | null> {
  try {
    const [stat, stamp] = await Promise.all([
      fs.stat(outputPath),
      readDerivativeStampRaw(derivativeStampPath(outputPath))
    ]);
    if (
      !stat.isFile() ||
      stat.size <= 0 ||
      stamp === null ||
      stamp.version !== expectedVersion ||
      stamp.size !== stat.size ||
      stamp.mtimeMs !== stat.mtimeMs
    ) {
      return null;
    }
    return parseStoryboardMetadata(stamp.storyboard);
  } catch {
    return null;
  }
}

export async function findReadyVideoStoryboard(
  image: ReelVersionRecord
): Promise<ReadyVideoStoryboard | null> {
  const candidates = getVideoStoryboardCandidateLocations(image);
  for (const candidate of candidates) {
    const metadata = await withDerivativeOutputRead(candidate.output, () =>
      readValidStoryboardStamp(candidate.output, candidate.version)
    );
    if (metadata !== null) {
      return { location: candidate, metadata };
    }
  }
  return null;
}

export async function hasReadyVideoStoryboard(image: ReelVersionRecord): Promise<boolean> {
  const candidates = getVideoStoryboardCandidateLocations(image);
  for (const candidate of candidates) {
    if ((await readValidStoryboardStamp(candidate.output, candidate.version)) !== null) {
      return true;
    }
  }
  return false;
}

export async function resolveStoryboardDurationSec(
  sourcePath: string,
  sourceRecord: Pick<StoryboardSourceRecord, 'duration_ms' | 'file_size' | 'relative_path'>,
  actualFileSize: number,
  signal?: AbortSignal,
  probeFn: typeof probeVideoStoryboardDuration = probeVideoStoryboardDuration
): Promise<number | null> {
  const extension = path.extname(sourceRecord.relative_path).toLowerCase();
  const effectiveSize = actualFileSize > 0 ? actualFileSize : sourceRecord.file_size;

  if (!isIndexedDurationSuspect(sourceRecord.duration_ms, effectiveSize, extension)) {
    const indexedSec = (sourceRecord.duration_ms ?? 0) / 1000;
    return indexedSec >= STORYBOARD_MIN_DURATION_SEC ? indexedSec : null;
  }

  const probed = await probeFn(sourcePath, signal);
  return selectTrustedProbedDurationSec(probed, effectiveSize, extension);
}

export async function renderStoryboardWebpBuffer(
  sourcePath: string,
  plan: StoryboardPlan,
  signal?: AbortSignal
): Promise<Buffer> {
  const combined = combineAbortSignals(shutdownCoordinator.signal, signal);
  const args = buildStoryboardFfmpegArgs(sourcePath, plan);
  const result = await runProcessBinaryWithTimeout(
    appConfig.ffmpegPath,
    args,
    STORYBOARD_FFMPEG_TIMEOUT_MS,
    {
      windowsHide: true,
      shell: false,
      maxStdoutBytes: STORYBOARD_MAX_PNG_STDOUT_BYTES,
      maxStderrBytes: 2 * 1024 * 1024,
      overflowBehavior: 'abort',
      signal: combined
    }
  );
  if (result.code !== 0 || result.stdout.length === 0) {
    throw new Error(
      result.stderr.trim() || `ffmpeg storyboard extraction exited with code ${result.code ?? 'unknown'}`
    );
  }
  return sharp(result.stdout).webp({ quality: STORYBOARD_WEBP_QUALITY }).toBuffer();
}

export async function generateVideoStoryboard(options: {
  sourcePath: string;
  location: VideoStoryboardLocation;
  sourceRecord: StoryboardSourceRecord;
  signal?: AbortSignal;
  validate: () => void;
  probeDuration?: typeof probeVideoStoryboardDuration;
  renderWebp?: typeof renderStoryboardWebpBuffer;
}): Promise<VideoStoryboardMetadata> {
  const { sourcePath, location, sourceRecord, signal, validate } = options;
  const combined = combineAbortSignals(shutdownCoordinator.signal, signal);

  await diskSpaceGuard.assertSufficientSpace({
    targetPath: path.dirname(path.resolve(location.output)),
    role: 'previewsDir',
    requiredBytes: STORYBOARD_REQUIRED_DISK_BYTES
  });

  const stat = await fs.stat(sourcePath);
  validate();
  if (
    derivativeSourceVersion(stat.size, stat.mtimeMs) !==
    derivativeSourceVersion(sourceRecord.file_size, sourceRecord.mtime_ms)
  ) {
    throw new SourceIndexOutdatedError();
  }

  const durationSec = await resolveStoryboardDurationSec(
    sourcePath,
    sourceRecord,
    stat.size,
    combined,
    options.probeDuration
  );
  validate();
  if (durationSec === null) {
    throw new StoryboardSkippedError();
  }

  const plan = computeStoryboardPlan(durationSec, sourceRecord.width, sourceRecord.height);
  if (!plan) {
    throw new StoryboardSkippedError();
  }

  const metadata: VideoStoryboardMetadata = {
    tileWidth: plan.tileWidth,
    tileHeight: plan.tileHeight,
    cols: plan.cols,
    rows: plan.rows,
    count: plan.count,
    durationSec: plan.durationSec,
    tiles: plan.tiles
  };

  const renderFn = options.renderWebp ?? renderStoryboardWebpBuffer;
  // Pass force = true because callers only enter cold generation when readValidStoryboardStamp()
  // returned null (either missing file or corrupted/missing storyboard stamp payload).
  await writeVersionedDerivative(
    sourcePath,
    location.output,
    'preview',
    location.mediaType,
    true,
    async (temporaryOutput) => {
      const webpBuffer = await renderFn(sourcePath, plan, combined);
      if (webpBuffer.length === 0) {
        throw new Error('Storyboard WebP encoder returned an empty buffer.');
      }
      await fs.writeFile(temporaryOutput, webpBuffer);
    },
    {
      expectedVersion: location.version,
      validate,
      signal: combined,
      extraStampPayload: { storyboard: metadata }
    }
  );

  return metadata;
}
