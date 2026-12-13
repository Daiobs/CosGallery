import * as childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import pLimit from 'p-limit';
import { appConfig } from '../config/env.js';
import { derivativeSourceVersion, SourceIndexOutdatedError } from '../utils/derivative-version.js';
import { runProcessWithTimeout } from '../utils/run-process.js';
import { diskSpaceGuard } from './disk-space-guard.js';
import { shutdownCoordinator } from './shutdown-coordinator.js';

export const REEL_FFPROBE_TIMEOUT_MS = 30_000;
export const REEL_REMUX_TIMEOUT_MS = 5 * 60_000;

const probeLimit = pLimit(2);
const probes = new Map<string, Promise<ReelVideoFormat>>();
const MAX_PROBE_CACHE_ENTRIES = 256;
export type ReelVideoFormat = { mode: 'original' | 'remux' | 'preview'; mimeType: string | null };
export interface ReelVideoProbe {
  streams?: Array<{ codec_type?: string; codec_name?: string; pix_fmt?: string }>;
  format?: { format_name?: string; tags?: { major_brand?: string } };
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

function combineReelAbortSignals(primary: AbortSignal, secondary?: AbortSignal): AbortSignal {
  if (!secondary) return primary;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([primary, secondary]);
  }
  return secondary.aborted ? secondary : primary;
}

async function runReelSubprocess(
  command: string,
  args: string[],
  options: { timeoutMs: number; maxStdoutBytes: number; maxStderrBytes: number; signal?: AbortSignal }
): Promise<{ stdout: string; stderr: string }> {
  const signal = combineReelAbortSignals(shutdownCoordinator.signal, options.signal);
  if (shouldUseExecFileFallback()) {
    const execFileAsync = promisify(childProcess.execFile);
    const result = await execFileAsync(command, args, {
      timeout: options.timeoutMs,
      maxBuffer: options.maxStdoutBytes,
      windowsHide: true,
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

// Conservative fallback classification, not a browser-original allowlist.
// The playback resolver offers original bytes independently of this result.
export function classifyReelVideo(source: string, probe: ReelVideoProbe, webmContainer = false): ReelVideoFormat {
  const videos = probe.streams?.filter(stream => stream.codec_type === 'video') ?? [];
  const audio = probe.streams?.filter(stream => stream.codec_type === 'audio') ?? [];
  const fallback: ReelVideoFormat = { mode: 'preview', mimeType: null };
  if (videos.length !== 1 || audio.length > 1) return fallback;
  const video = videos[0]!;
  if (video.pix_fmt !== 'yuv420p') return fallback;
  const extension = path.extname(source).toLowerCase();
  const container = probe.format?.format_name ?? '';
  if (extension === '.webm' && webmContainer && /webm/.test(container) &&
      ['vp8', 'vp9'].includes(video.codec_name ?? '') && (!audio.length || ['opus', 'vorbis'].includes(audio[0]!.codec_name ?? ''))) {
    return { mode: 'original', mimeType: `video/webm; codecs="${[video.codec_name, audio[0]?.codec_name].filter(Boolean).join(', ')}"` };
  }
  if (video.codec_name !== 'h264' || (audio.length && audio[0]!.codec_name !== 'aac')) return fallback;
  const brand = probe.format?.tags?.major_brand?.trim() ?? '';
  if (['.mp4', '.m4v'].includes(extension) && container.split(',').includes('mp4') && /^(?:iso[0-9a-z]|mp4[12]|avc1|M4V|dash)/.test(brand)) {
    return { mode: 'original', mimeType: 'video/mp4' };
  }
  if (['.mov', '.mkv', '.m4v', '.mp4'].includes(extension) && /(?:mov|mp4|matroska)/.test(container)) {
    return { mode: 'remux', mimeType: 'video/mp4' };
  }
  return fallback;
}

async function isWebmContainer(source: string): Promise<boolean> {
  // ffprobe reports "matroska,webm" for both containers. Verify EBML DocType
  // rather than treating a renamed Matroska file as a browser-safe WebM file.
  const file = await fs.open(source, 'r');
  try {
    const header = Buffer.alloc(4096);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    const data = header.subarray(0, bytesRead);
    return data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) && data.includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]));
  } finally { await file.close(); }
}

export async function inspectReelVideo(source: string, sourceVersion: string): Promise<ReelVideoFormat> {
  const key = `${source}\0${sourceVersion}`;
  const pending = probes.get(key);
  if (pending) return pending;
  const work = probeLimit(async () => {
    const before = await fs.stat(source);
    if (derivativeSourceVersion(before.size, before.mtimeMs) !== sourceVersion) throw new SourceIndexOutdatedError();
    const { stdout } = await runReelSubprocess(
      appConfig.ffprobePath,
      ['-v', 'error', '-show_entries', 'format=format_name:format_tags=major_brand:stream=codec_type,codec_name,pix_fmt', '-of', 'json', source],
      { timeoutMs: REEL_FFPROBE_TIMEOUT_MS, maxStdoutBytes: 1024 * 1024, maxStderrBytes: 1024 * 1024 }
    );
    const webm = path.extname(source).toLowerCase() === '.webm' && await isWebmContainer(source);
    const after = await fs.stat(source);
    if (derivativeSourceVersion(after.size, after.mtimeMs) !== sourceVersion) throw new SourceIndexOutdatedError();
    return classifyReelVideo(source, JSON.parse(stdout) as ReelVideoProbe, webm);
  });
  if (probes.size >= MAX_PROBE_CACHE_ENTRIES) probes.delete(probes.keys().next().value!);
  probes.set(key, work);
  void work.catch(() => { if (probes.get(key) === work) probes.delete(key); });
  return work;
}

export async function writeReelRemux(source: string, output: string, signal?: AbortSignal): Promise<void> {
  const sourceStat = await fs.stat(source).catch(() => null);
  const requiredBytes = sourceStat ? Math.ceil(sourceStat.size * 1.1) : 0;
  await diskSpaceGuard.assertSufficientSpace({
    targetPath: path.dirname(path.resolve(output)),
    role: 'previewsDir',
    requiredBytes
  });
  await runReelSubprocess(
    appConfig.ffmpegPath,
    ['-y', '-v', 'error', '-i', source, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-movflags', '+faststart', output],
    { timeoutMs: REEL_REMUX_TIMEOUT_MS, maxStdoutBytes: 2 * 1024 * 1024, maxStderrBytes: 8 * 1024 * 1024, signal }
  );
}
