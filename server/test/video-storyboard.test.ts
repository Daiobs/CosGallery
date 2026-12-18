import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createFingerprint,
  getMimeTypeFromExtension,
  getPreviewRelativePath,
  getThumbnailRelativePath
} from '../src/utils/image-utils.js';

const HOUR_MS = 1000 * 60 * 60;
const DAY_MS = HOUR_MS * 24;

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe('runProcessBinaryWithTimeout', () => {
  it('preserves raw binary PNG bytes without UTF-8 corruption and supports AbortSignal cancellation', async () => {
    const { runProcessBinaryWithTimeout } = await import('../src/utils/run-process.js');
    const rawBytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x80, 0x00, 0xfd, 0xc3, 0x28];
    const result = await runProcessBinaryWithTimeout(
      process.execPath,
      ['-e', `process.stdout.write(Buffer.from([${rawBytes.join(',')}]))`],
      5000,
      { maxStdoutBytes: 1024 }
    );
    expect(result.code).toBe(0);
    expect(Buffer.compare(result.stdout, Buffer.from(rawBytes))).toBe(0);

    const controller = new AbortController();
    const pending = runProcessBinaryWithTimeout(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      10_000,
      { signal: controller.signal }
    );
    setTimeout(() => controller.abort(new Error('client-cancelled')), 40);
    await expect(pending).rejects.toMatchObject({ name: 'ProcessAbortedError' });
  });
});

describe('video storyboard planning, duration sanity, and version independence', () => {
  it('computes adaptive plans, portrait/landscape even dimensions, and tiles[0].startTime === 0', async () => {
    const { computeStoryboardPlan, selectStoryboardFrameCount } = await import(
      '../src/services/video-storyboard-service.js'
    );

    expect(computeStoryboardPlan(1.99, 1920, 1080)).toBeNull();
    expect(selectStoryboardFrameCount(2)).toBe(10);
    expect(selectStoryboardFrameCount(29.9)).toBe(10);
    expect(selectStoryboardFrameCount(30)).toBe(15);
    expect(selectStoryboardFrameCount(119.9)).toBe(15);
    expect(selectStoryboardFrameCount(120)).toBe(20);
    expect(selectStoryboardFrameCount(599.9)).toBe(20);
    expect(selectStoryboardFrameCount(600)).toBe(25);
    expect(selectStoryboardFrameCount(1800)).toBe(25);

    const portrait = computeStoryboardPlan(60, 1080, 1920);
    expect(portrait).not.toBeNull();
    expect(portrait!.tileWidth).toBe(90);
    expect(portrait!.tileHeight).toBe(160);
    expect(portrait!.tileWidth % 2).toBe(0);
    expect(portrait!.tileHeight % 2).toBe(0);
    expect(portrait!.cols).toBe(5);
    expect(portrait!.rows).toBe(3);
    expect(portrait!.count).toBe(15);
    expect(portrait!.tiles[0].startTime).toBe(0);
    expect(portrait!.sampleTimes[0]).toBe(2);
    expect(portrait!.sampleTimes.at(-1)!).toBe(58);
    // G08: Every tile's sampleTime strictly stays inside [startTime, nextStartTime) across short & long durations
    for (const dur of [2, 29.9, 60, 180, 600, 3600]) {
      const plan = computeStoryboardPlan(dur, 1920, 1080)!;
      expect(plan).not.toBeNull();
      for (let i = 0; i < plan.count; i += 1) {
        const start = plan.tiles[i]!.startTime;
        const end = i + 1 < plan.count ? plan.tiles[i + 1]!.startTime : plan.durationSec;
        const sample = plan.sampleTimes[i]!;
        expect(sample).toBeGreaterThanOrEqual(start);
        expect(sample).toBeLessThan(end);
        expect(sample).toBeLessThan(plan.durationSec);
      }
      if (dur === 600) {
        expect(plan.count).toBe(25);
        expect(plan.tiles[13]!.startTime).toBe(312);
        expect(plan.sampleTimes[13]).toBe(324);
        expect(plan.tiles[24]!.startTime).toBe(576);
        expect(plan.sampleTimes[24]).toBe(588);
      }
      if (dur === 3600) {
        expect(plan.tiles[24]!.startTime).toBe(3456);
        expect(plan.sampleTimes[24]).toBe(3528);
      }
    }

    const landscape = computeStoryboardPlan(180, 1920, 1080);
    expect(landscape).not.toBeNull();
    expect(landscape!.tileWidth).toBe(160);
    expect(landscape!.tileHeight).toBe(90);
    expect(landscape!.count).toBe(20);
    expect(landscape!.cols).toBe(5);
    expect(landscape!.rows).toBe(4);
    expect(landscape!.tiles[0]).toEqual({ startTime: 0, x: 0, y: 0 });
    expect(landscape!.tiles[5]).toEqual({ startTime: expect.any(Number), x: 0, y: 90 });

    const { buildStoryboardFfmpegArgs } = await import('../src/services/video-storyboard-service.js');
    const args = buildStoryboardFfmpegArgs('/synthetic/clip.mp4', portrait!);
    expect(args.filter((token) => token === '-noaccurate_seek')).toHaveLength(15);
    const filterComplex = args[args.indexOf('-filter_complex') + 1];
    expect(filterComplex).toContain('[0:v:0]trim=end_frame=1,setpts=PTS-STARTPTS');
    expect(filterComplex).toContain('format=rgb24,pad=90:160:(ow-iw)/2:(oh-ih)/2,setsar=1[f0]');
    expect(filterComplex).toContain('concat=n=15:v=1:a=0,tile=5x3[out]');
    expect(args.slice(-6)).toEqual(['-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'].slice(-6));
  });

  const hasSystemFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
  it.runIf(hasSystemFfmpeg)(
    'executes real single-process multi-ss FFmpeg filter graph -> binary PNG pipe -> WebP sprite sheet for both short and long multi-GOP clips (G08)',
    async () => {
      const { computeStoryboardPlan, renderStoryboardWebpBuffer } = await import(
        '../src/services/video-storyboard-service.js'
      );
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'storyboard-real-ffmpeg-'));
      try {
        // 1. Short 4s clip (10 tiles)
        const shortMp4 = path.join(tmpDir, 'synthetic-short.mp4');
        const genShort = spawnSync(
          'ffmpeg',
          [
            '-v',
            'error',
            '-y',
            '-f',
            'lavfi',
            '-i',
            'testsrc2=duration=4:size=320x180:rate=15',
            '-c:v',
            'mpeg4',
            '-g',
            '15',
            '-pix_fmt',
            'yuv420p',
            shortMp4
          ],
          { stdio: 'pipe' }
        );
        expect(genShort.status).toBe(0);

        const shortPlan = computeStoryboardPlan(4, 320, 180)!;
        const shortWebp = await renderStoryboardWebpBuffer(shortMp4, shortPlan);
        const shortMeta = await sharp(shortWebp).metadata();
        expect(shortMeta.format).toBe('webp');
        expect(shortMeta.width).toBe(shortPlan.tileWidth * shortPlan.cols);
        expect(shortMeta.height).toBe(shortPlan.tileHeight * shortPlan.rows);

        // 2. Long 65s clip (15 tiles, sparse 2s keyframes -g 30) verifying midpoint sampling + tail tile validity
        const longMp4 = path.join(tmpDir, 'synthetic-long.mp4');
        const genLong = spawnSync(
          'ffmpeg',
          [
            '-v',
            'error',
            '-y',
            '-f',
            'lavfi',
            '-i',
            'testsrc2=duration=65:size=160x90:rate=15',
            '-c:v',
            'mpeg4',
            '-g',
            '30',
            '-pix_fmt',
            'yuv420p',
            longMp4
          ],
          { stdio: 'pipe' }
        );
        expect(genLong.status).toBe(0);

        const longPlan = computeStoryboardPlan(65, 160, 90)!;
        expect(longPlan.count).toBe(15);
        expect(longPlan.sampleTimes[14]).toBeCloseTo((14.5 * 65) / 15, 2);
        const longWebp = await renderStoryboardWebpBuffer(longMp4, longPlan);
        const longMeta = await sharp(longWebp).metadata();
        expect(longMeta.format).toBe('webp');
        expect(longMeta.width).toBe(longPlan.tileWidth * longPlan.cols);
        expect(longMeta.height).toBe(longPlan.tileHeight * longPlan.rows);

        const extractTileRaw = async (idx: number) => {
          const tile = longPlan.tiles[idx]!;
          return sharp(longWebp)
            .extract({ left: tile.x, top: tile.y, width: longPlan.tileWidth, height: longPlan.tileHeight })
            .raw()
            .toBuffer();
        };
        const [firstTile, midTile, lastTile] = await Promise.all([
          extractTileRaw(0),
          extractTileRaw(7),
          extractTileRaw(14)
        ]);
        expect(firstTile.length).toBeGreaterThan(0);
        expect(lastTile.length).toBeGreaterThan(0);
        expect(firstTile.equals(midTile)).toBe(false);
        expect(midTile.equals(lastTile)).toBe(false);
        expect(firstTile.equals(lastTile)).toBe(false);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    }
  );

  it('detects corrupt container durations and MPEG-TS PCR rollovers without caching garbage', async () => {
    const { isIndexedDurationSuspect, selectTrustedProbedDurationSec } = await import(
      '../src/services/video-storyboard-service.js'
    );

    // 59 MiB video falsely indexed with 47,814s duration (~10 kbps)
    expect(isIndexedDurationSuspect(47_814_000, 59 * 1024 * 1024, '.mp4')).toBe(true);
    // MPEG-TS > 1800s PCR rollover suspect (1.98 GiB / 95,006s)
    expect(isIndexedDurationSuspect(95_006_000, Math.round(1.98 * 1024 ** 3), '.ts')).toBe(true);
    // Normal 92s MP4 (59 MiB) is NOT suspect
    expect(isIndexedDurationSuspect(92_600, 59 * 1024 * 1024, '.mp4')).toBe(false);

    // Falls back to trusted v:0 stream duration when format.duration is corrupt
    expect(
      selectTrustedProbedDurationSec(
        { streamDuration: 92.6, formatDuration: 47_814 },
        59 * 1024 * 1024,
        '.mp4'
      )
    ).toBeCloseTo(92.6, 2);

    // Skips unrecoverable MPEG-TS PCR rollover (both stream & format bogus > 12h / low bitrate)
    expect(
      selectTrustedProbedDurationSec(
        { streamDuration: 95_006, formatDuration: 95_006 },
        Math.round(1.98 * 1024 ** 3),
        '.ts'
      )
    ).toBeNull();
  });

  it('keeps video-storyboard recipe version independent of video encoder and preview max width', async () => {
    const previousEncoder = process.env.FFMPEG_VIDEO_ENCODER;
    const previousMaxWidth = process.env.PREVIEW_MAX_WIDTH;
    try {
      vi.resetModules();
      vi.stubEnv('FFMPEG_VIDEO_ENCODER', 'libx264');
      vi.stubEnv('PREVIEW_MAX_WIDTH', '1440');
      const v1 = (await import('../src/utils/derivative-version.js')).derivativeVersion(
        '4096:1700000000000',
        'preview',
        'video-storyboard:v1'
      );

      vi.resetModules();
      vi.stubEnv('FFMPEG_VIDEO_ENCODER', 'h264_nvenc');
      vi.stubEnv('PREVIEW_MAX_WIDTH', '2560');
      const v2 = (await import('../src/utils/derivative-version.js')).derivativeVersion(
        '4096:1700000000000',
        'preview',
        'video-storyboard:v1'
      );

      expect(v1).toBe(v2);

      // G08: Recipe bumped to v2 so stale v1 midpoint-shifted caches refresh on demand
      const { VIDEO_STORYBOARD_RECIPE_VERSION } = await import('../src/utils/derivative-version.js');
      const { createHash } = await import('node:crypto');
      expect(VIDEO_STORYBOARD_RECIPE_VERSION).toBe(2);
      const legacyV1Digest = createHash('sha256')
        .update('4096:1700000000000|video-storyboard:v1|video-storyboard-v1:160:q75:5cols:rgb24')
        .digest('hex')
        .slice(0, 24);
      expect(v1).not.toBe(legacyV1Digest);
    } finally {
      vi.unstubAllEnvs();
      if (previousEncoder !== undefined) process.env.FFMPEG_VIDEO_ENCODER = previousEncoder;
      if (previousMaxWidth !== undefined) process.env.PREVIEW_MAX_WIDTH = previousMaxWidth;
      vi.resetModules();
    }
  });
});

describe.sequential('video storyboard HTTP delivery, warm cache, auth gating, and GC lifecycle', () => {
  let root = '';
  let server: http.Server;
  let origin = '';
  let config: typeof import('../src/config/env.js')['appConfig'];
  let database: typeof import('../src/db/database.js')['databaseManager'];
  let repos: typeof import('../src/db/repositories.js');
  let playback: typeof import('../src/services/reel-playback-service.js');
  let storyboardService: typeof import('../src/services/video-storyboard-service.js');
  let reelVersion: typeof import('../src/utils/reel-source-version.js');
  let versions: typeof import('../src/utils/derivative-version.js');
  let migrationService: typeof import('../src/services/derivative-migration-service.js')['derivativeMigrationService'];
  let authService: typeof import('../src/services/auth-service.js')['authService'];
  let diskSpaceGuard: typeof import('../src/services/disk-space-guard.js')['diskSpaceGuard'];
  let InsufficientDiskSpaceError: typeof import('../src/services/disk-space-guard.js')['InsufficientDiskSpaceError'];
  let shutdownCoordinator: typeof import('../src/services/shutdown-coordinator.js')['shutdownCoordinator'];
  let volumeResolver: typeof import('../src/services/volume-resolver.js')['volumeResolver'];
  let VolumeAvailabilityError: typeof import('../src/services/volume-resolver.js')['VolumeAvailabilityError'];
  let maintenanceOperationLock: typeof import('../src/services/maintenance-operation-lock.js')['maintenanceOperationLock'];
  let runBinaryMock: ReturnType<typeof vi.fn>;
  let runTextMock: ReturnType<typeof vi.fn>;
  let syntheticSpritePng: Buffer;

  beforeAll(async () => {
    syntheticSpritePng = await sharp({
      create: { width: 800, height: 180, channels: 3, background: { r: 28, g: 120, b: 210 } }
    })
      .png()
      .toBuffer();

    root = await fs.mkdtemp(path.join(os.tmpdir(), 'video-storyboard-http-'));
    for (const [key, value] of Object.entries({
      NODE_ENV: 'test',
      DATA_ROOT: 'data',
      GALLERY_ROOT: '.hidden-root/gallery',
      DB_DIR: 'db',
      THUMBNAILS_DIR: 'thumbnails',
      PREVIEWS_DIR: '.hidden-root/previews',
      LOCAL_INGEST_STARTUP_SCAN: 'false',
      DERIVATIVE_MODE: 'lazy'
    })) {
      vi.stubEnv(key, key === 'NODE_ENV' || key === 'LOCAL_INGEST_STARTUP_SCAN' || key === 'DERIVATIVE_MODE' ? value : path.join(root, value));
    }

    vi.resetModules();
    runBinaryMock = vi.fn(async () => ({
      stdout: syntheticSpritePng,
      stderr: '',
      code: 0,
      signal: null,
      stdoutTruncated: false,
      stderrTruncated: false
    }));
    runTextMock = vi.fn(async () => ({
      stdout: JSON.stringify({
        streams: [{ duration: '45.0' }],
        format: { duration: '45.0' }
      }),
      stderr: '',
      code: 0,
      signal: null,
      stdoutTruncated: false,
      stderrTruncated: false
    }));

    vi.doMock('../src/utils/run-process.js', () => ({
      runProcessBinaryWithTimeout: runBinaryMock,
      runProcessWithTimeout: runTextMock
    }));

    ({ appConfig: config } = await import('../src/config/env.js'));
    ({ databaseManager: database } = await import('../src/db/database.js'));
    repos = await import('../src/db/repositories.js');
    playback = await import('../src/services/reel-playback-service.js');
    storyboardService = await import('../src/services/video-storyboard-service.js');
    reelVersion = await import('../src/utils/reel-source-version.js');
    versions = await import('../src/utils/derivative-version.js');
    ({ derivativeMigrationService: migrationService } = await import(
      '../src/services/derivative-migration-service.js'
    ));
    ({ authService } = await import('../src/services/auth-service.js'));
    ({ diskSpaceGuard, InsufficientDiskSpaceError } = await import('../src/services/disk-space-guard.js'));
    ({ shutdownCoordinator } = await import('../src/services/shutdown-coordinator.js'));
    ({ volumeResolver, VolumeAvailabilityError } = await import('../src/services/volume-resolver.js'));
    ({ maintenanceOperationLock } = await import('../src/services/maintenance-operation-lock.js'));

    const { serveVideoStoryboard, serveVideoStoryboardSheet } = await import('../src/routes/reel-media.js');
    const app = express();
    app.get('/api/gallery/media/:id/storyboard', async (req, res) => {
      await serveVideoStoryboard(req, res, Number(req.params.id), 'gallery-media');
    });
    app.get('/api/gallery/media/:id/storyboard-sheet', async (req, res) => {
      await serveVideoStoryboardSheet(req, res, Number(req.params.id), 'gallery-media');
    });
    app.get('/api/reels/media/:id/storyboard', async (req, res) => {
      await serveVideoStoryboard(req, res, Number(req.params.id), 'media');
    });
    app.get('/api/reels/media/:id/storyboard-sheet', async (req, res) => {
      await serveVideoStoryboardSheet(req, res, Number(req.params.id), 'media');
    });

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    runBinaryMock.mockReset().mockResolvedValue({
      stdout: syntheticSpritePng,
      stderr: '',
      code: 0,
      signal: null,
      stdoutTruncated: false,
      stderrTruncated: false
    });
    runTextMock.mockReset().mockResolvedValue({
      stdout: JSON.stringify({
        streams: [{ duration: '45.0' }],
        format: { duration: '45.0' }
      }),
      stderr: '',
      code: 0,
      signal: null,
      stdoutTruncated: false,
      stderrTruncated: false
    });
    repos.maintenanceRepository.resetLibraryIndex();
    await fs.mkdir(config.galleryRoot, { recursive: true });
    await fs.rm(config.previewsDir, { recursive: true, force: true });
    await fs.mkdir(config.previewsDir, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    database.close();
    vi.doUnmock('../src/utils/run-process.js');
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function seedVideo(options: {
    name?: string;
    extension?: string;
    durationMs?: number | null;
    width?: number;
    height?: number;
    fileBytes?: number;
    volumeId?: number | null;
  } = {}) {
    const extension = options.extension ?? '.mp4';
    const filename = `${options.name ?? 'synthetic-clip'}${extension}`;
    const absolutePath = path.join(config.galleryRoot, filename);
    const content = Buffer.alloc(options.fileBytes ?? 1_200_000, 0x41);
    await fs.writeFile(absolutePath, content);
    const stat = await fs.stat(absolutePath);
    const folderSlug = options.volumeId !== undefined ? `synthetic-vol-${options.volumeId}` : 'synthetic-clips';
    const folderPath = options.volumeId !== undefined ? folderSlug : '';
    const folder = repos.folderRepository.upsert({ slug: folderSlug, name: folderSlug, folderPath });
    if (options.volumeId !== undefined) {
      database.connection.prepare('UPDATE folders SET volume_id = ? WHERE id = ?').run(options.volumeId, folder.id);
    }
    const image = repos.imageRepository.upsert({
      folderId: folder.id,
      filename,
      extension,
      relativePath: filename,
      absolutePath,
      fileSize: stat.size,
      width: options.width ?? 1920,
      height: options.height ?? 1080,
      mediaType: 'video',
      mimeType: getMimeTypeFromExtension(extension),
      durationMs: options.durationMs === undefined ? 45_000 : options.durationMs,
      fingerprint: createFingerprint(filename, stat.size, stat.mtimeMs),
      mtimeMs: stat.mtimeMs,
      firstSeenAt: new Date().toISOString(),
      sortTimestamp: stat.mtimeMs,
      takenAt: stat.mtimeMs,
      takenAtSource: 'mtime',
      exifJson: null,
      thumbnailPath: getThumbnailRelativePath(filename),
      previewPath: getPreviewRelativePath(filename, 'video'),
      playbackStrategy: 'original'
    });
    return repos.imageRepository.getById(image.id)!;
  }

  it('gates anonymous cold generation, writes 2-file atomic stamp, serves warm cache offline & anonymously, and enforces protected headers', async () => {
    const image = await seedVideo({ name: 'clip-alpha', durationMs: 45_000 });

    const coldPlan = await playback.resolveGalleryMediaPlayback(image.id);
    expect(coldPlan.storyboardReady).toBe(false);

    // Anonymous cold miss -> 404, 0 FFmpeg calls
    const authSpy = vi.spyOn(authService, 'isAuthenticatedRequest').mockReturnValue(false);
    const authEnabledSpy = vi.spyOn(authService, 'isEnabled').mockReturnValue(true);
    const anonCold = await fetch(`${origin}/api/gallery/media/${image.id}/storyboard`);
    expect(anonCold.status).toBe(404);
    expect(anonCold.headers.get('cache-control')).toBe('no-store');
    expect(runBinaryMock).not.toHaveBeenCalled();

    // Authenticated cold generation -> 200, writes strictly 2 files (<ver>.webp + <ver>.webp.version.json)
    authSpy.mockReturnValue(true);
    const genRes = await fetch(`${origin}/api/gallery/media/${image.id}/storyboard`);
    expect(genRes.status).toBe(200);
    expect(genRes.headers.get('cache-control')).toContain('no-store');
    const body = (await genRes.json()) as {
      version: string;
      sheetUrl: string;
      tileWidth: number;
      tileHeight: number;
      cols: number;
      rows: number;
      count: number;
      tiles: Array<{ startTime: number; x: number; y: number }>;
    };
    expect(body.tileWidth).toBe(160);
    expect(body.tileHeight).toBe(90);
    expect(body.cols).toBe(5);
    expect(body.rows).toBe(3);
    expect(body.count).toBe(15);
    expect(body.tiles[0].startTime).toBe(0);
    expect(body.sheetUrl).toBe(`/api/gallery/media/${image.id}/storyboard-sheet?v=${encodeURIComponent(body.version)}`);
    expect(runBinaryMock).toHaveBeenCalledTimes(1);

    const bucketDir = path.join(config.previewsDir, '.video-storyboards', String(image.id));
    const bucketEntries = (await fs.readdir(bucketDir)).sort();
    expect(bucketEntries).toEqual([`${body.version}.webp`, `${body.version}.webp.version.json`]);

    // Playback plan now reports storyboardReady: true (0 FFmpeg)
    const warmPlan = await playback.resolveGalleryMediaPlayback(image.id);
    expect(warmPlan.storyboardReady).toBe(true);

    // Warm cache works for anonymous visitors AND even if the storage volume is offline!
    authSpy.mockReturnValue(false);
    const offlineSpy = vi.spyOn(volumeResolver, 'assertOnlineLocalPathForImage').mockImplementation(() => {
      throw new VolumeAvailabilityError('VOLUME_OFFLINE', 503, 'Storage volume is offline');
    });
    const anonWarm = await fetch(`${origin}/api/gallery/media/${image.id}/storyboard`);
    expect(anonWarm.status).toBe(200);
    expect(runBinaryMock).toHaveBeenCalledTimes(1);

    // Sheet delivery works inside dot-prefixed .video-storyboards/ with protected headers
    const sheetRes = await fetch(`${origin}${body.sheetUrl}`);
    expect(sheetRes.status).toBe(200);
    expect(sheetRes.headers.get('content-type')).toBe('image/webp');
    expect(sheetRes.headers.get('cache-control')).toBe('private, max-age=604800, immutable');
    expect(sheetRes.headers.get('vary')).toBe('Cookie');
    const sheetBytes = Buffer.from(await sheetRes.arrayBuffer());
    expect(sheetBytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(sheetBytes.subarray(8, 12).toString('ascii')).toBe('WEBP');

    // Public header variant when auth disabled
    authEnabledSpy.mockReturnValue(false);
    const publicSheetRes = await fetch(`${origin}${body.sheetUrl}`);
    expect(publicSheetRes.status).toBe(200);
    expect(publicSheetRes.headers.get('cache-control')).toBe('public, max-age=604800, immutable');

    // Mismatched version query returns 409
    const staleSheet = await fetch(`${origin}/api/gallery/media/${image.id}/storyboard-sheet?v=stale-ver`);
    expect(staleSheet.status).toBe(409);

    // Trashed video closes warm storyboard immediately
    database.connection.prepare('UPDATE images SET is_trashed = 1 WHERE id = ?').run(image.id);
    expect((await fetch(`${origin}/api/gallery/media/${image.id}/storyboard`)).status).toBe(404);
    expect((await fetch(`${origin}${body.sheetUrl}`)).status).toBe(404);
    offlineSpy.mockRestore();
  });

  it('self-heals a corrupted storyboard stamp payload via forced regeneration instead of deadlocking', async () => {
    const image = await seedVideo({ name: 'clip-heal', durationMs: 30_000 });
    const location = reelVersion.getVideoStoryboardLocation(image);
    await fs.mkdir(path.dirname(location.output), { recursive: true });
    await fs.writeFile(location.output, 'stale-bytes');
    // Write a syntactically valid 3-key stamp WITHOUT the storyboard metadata payload
    await versions.stampDerivative(location.output, location.version);
    expect(await versions.hasCurrentDerivative(location.output, location.version)).toBe(true);
    expect(await storyboardService.readValidStoryboardStamp(location.output, location.version)).toBeNull();

    const res = await fetch(`${origin}/api/gallery/media/${image.id}/storyboard`);
    expect(res.status).toBe(200);
    expect(runBinaryMock).toHaveBeenCalledTimes(1);
    expect(await storyboardService.readValidStoryboardStamp(location.output, location.version)).not.toBeNull();
  });

  it('single-flights concurrent cold requests and aborts FFmpeg on sole client disconnect', async () => {
    const image = await seedVideo({ name: 'clip-singleflight', durationMs: 40_000 });
    const singleflightStarted = createDeferred<void>();
    const gate = createDeferred<void>();
    let singleflightSignal: AbortSignal | undefined;
    // Pause p1 inside generateVideoStoryboard BEFORE writeVersionedDerivative acquires withDerivativeOutputWrite,
    // so concurrent cold peers pass findReadyVideoStoryboard and deterministically join storyboards singleflight.
    const origAssertSpace = diskSpaceGuard.assertSufficientSpace.bind(diskSpaceGuard);
    const spaceGateSpy = vi.spyOn(diskSpaceGuard, 'assertSufficientSpace').mockImplementationOnce(async (opts) => {
      singleflightStarted.resolve();
      await gate.promise;
      return origAssertSpace(opts);
    });
    runBinaryMock.mockImplementationOnce(
      async (_cmd: string, _args: string[], _timeoutMs?: number, opts?: { signal?: AbortSignal }) => {
        singleflightSignal = opts?.signal;
        return {
          stdout: syntheticSpritePng,
          stderr: '',
          code: 0,
          signal: null,
          stdoutTruncated: false,
          stderrTruncated: false
        };
      }
    );

    const p1Controller = new AbortController();
    const p1 = fetch(`${origin}/api/gallery/media/${image.id}/storyboard`, {
      signal: p1Controller.signal
    }).catch(() => undefined);
    let peerSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await withTimeout(singleflightStarted.promise, 2500, 'Expected singleflight storyboard generation to start');

      const origAssertOnline = volumeResolver.assertOnlineLocalPathForImage.bind(volumeResolver);
      let peerColdChecks = 0;
      const peersJoined = createDeferred<void>();
      peerSpy = vi.spyOn(volumeResolver, 'assertOnlineLocalPathForImage').mockImplementation((record) => {
        const resolved = origAssertOnline(record);
        peerColdChecks += 1;
        if (peerColdChecks >= 2) peersJoined.resolve();
        return resolved;
      });

      // Launch two concurrent cold peers while p1 is blocked inside singleflight; both miss warm cache and join waiters.
      const p2 = fetch(`${origin}/api/gallery/media/${image.id}/storyboard`);
      const p3 = fetch(`${origin}/api/gallery/media/${image.id}/storyboard`);
      await withTimeout(peersJoined.promise, 2500, 'Expected concurrent peer requests to enter cold singleflight path');
      // Yield one turn so synchronous entry.waiters += 1 & close-listener registration complete for p2 and p3.
      await new Promise<void>((resolve) => setImmediate(resolve));

      // Disconnecting p1 while p2 & p3 remain attached MUST NOT abort the shared job (proves waiters >= 2).
      p1Controller.abort();
      await p1;
      await new Promise<void>((resolve) => setImmediate(resolve));

      gate.resolve();
      const [r2, r3] = await Promise.all([p2, p3]);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(200);
      expect(peerColdChecks).toBe(2);
      expect(singleflightSignal?.aborted).toBe(false);
      expect(runBinaryMock).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve();
      peerSpy?.mockRestore();
      spaceGateSpy.mockRestore();
    }

    // Client disconnect aborts sole in-flight FFmpeg signal
    const image2 = await seedVideo({ name: 'clip-abort', durationMs: 40_000 });
    let capturedSignal: AbortSignal | undefined;
    const abortExecStarted = createDeferred<void>();
    const aborted = createDeferred<void>();
    runBinaryMock.mockImplementationOnce(
      async (_cmd: string, _args: string[], _timeoutMs?: number, opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        abortExecStarted.resolve();
        if (opts?.signal?.aborted) {
          aborted.resolve();
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        return await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener(
            'abort',
            () => {
              aborted.resolve();
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true }
          );
        });
      }
    );

    const clientController = new AbortController();
    const reqPromise = fetch(`${origin}/api/gallery/media/${image2.id}/storyboard`, {
      signal: clientController.signal
    }).catch(() => undefined);

    await withTimeout(abortExecStarted.promise, 2500, 'Expected FFmpeg execution to start before disconnect');
    clientController.abort();
    await withTimeout(aborted.promise, 2500, 'Expected FFmpeg signal abort on disconnect');
    expect(capturedSignal?.aborted).toBe(true);
    await reqPromise;
  });

  it('returns 507 on insufficient disk space and 503 while server is draining', async () => {
    const image = await seedVideo({ name: 'clip-guards', durationMs: 40_000 });
    const diskSpy = vi.spyOn(diskSpaceGuard, 'assertSufficientSpace').mockRejectedValueOnce(
      new InsufficientDiskSpaceError({
        role: 'video-storyboard',
        requiredBytes: 1024 * 1024,
        availableBytes: 512,
        reserveBytes: 2 * 1024 * 1024 * 1024
      })
    );
    const res507 = await fetch(`${origin}/api/gallery/media/${image.id}/storyboard`);
    expect(res507.status).toBe(507);
    diskSpy.mockRestore();

    const drainSpy = vi.spyOn(shutdownCoordinator, 'isDraining').mockReturnValue(true);
    const res503 = await fetch(`${origin}/api/gallery/media/${image.id}/storyboard`);
    expect(res503.status).toBe(503);
    drainSpy.mockRestore();
  });

  it('retains valid online storyboards across 7d GC, exempts offline volumes 100%, and evicts online overflow strictly FIFO without utimes', async () => {
    // Seed an offline storage volume (root_path deliberately absent on disk)
    const offlineRoot = path.join(root, 'offline-vol-missing');
    const offlineVolId = Number(
      database.connection
        .prepare(
          `INSERT INTO storage_volumes (
            volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key,
            is_primary, is_enabled, is_writable
          ) VALUES (?, ?, ?, 'local', ?, ?, 0, 1, 1)`
        )
        .run('vol-offline-storyboard-test', 'offline-vol', 'Offline Vol', offlineRoot, offlineRoot.toLowerCase())
        .lastInsertRowid
    );

    const onlineOld = await seedVideo({ name: 'gc-online-old', durationMs: 30_000 });
    const onlineMid = await seedVideo({ name: 'gc-online-mid', durationMs: 30_000 });
    const onlineNew = await seedVideo({ name: 'gc-online-new', durationMs: 30_000 });
    const offlineClip = await seedVideo({ name: 'gc-offline-clip', durationMs: 30_000, volumeId: offlineVolId });

    // Helper to stamp a valid storyboard with controlled size and creation mtimeMs
    async function seedStoryboardPair(image: typeof onlineOld, ageMs: number, payloadBytes: number) {
      const location = reelVersion.getVideoStoryboardLocation(image);
      const plan = storyboardService.computeStoryboardPlan(30, 1920, 1080)!;
      const { sampleTimes: _ignored, ...metadata } = plan;
      await fs.mkdir(path.dirname(location.output), { recursive: true });
      await fs.writeFile(location.output, Buffer.alloc(payloadBytes, 0x57));
      const ts = new Date(Date.now() - ageMs);
      await fs.utimes(location.output, ts, ts);
      await versions.stampDerivative(location.output, location.version, { storyboard: metadata });
      await fs.utimes(versions.derivativeStampPath(location.output), ts, ts);
      return location;
    }

    const oldLoc = await seedStoryboardPair(onlineOld, 15 * DAY_MS, 2000);
    const midLoc = await seedStoryboardPair(onlineMid, 10 * DAY_MS, 2000);
    const newLoc = await seedStoryboardPair(onlineNew, 1 * DAY_MS, 2000);
    const offlineLoc = await seedStoryboardPair(offlineClip, 40 * DAY_MS, 4000);

    // Reading oldLoc must NOT mutate its mtimeMs (FIFO, never LRU utimes)
    const mtimeBeforeRead = (await fs.stat(oldLoc.output)).mtimeMs;
    const warmHit = await storyboardService.findReadyVideoStoryboard(onlineOld);
    expect(warmHit).not.toBeNull();
    const mtimeAfterRead = (await fs.stat(oldLoc.output)).mtimeMs;
    expect(mtimeAfterRead).toBe(mtimeBeforeRead);

    // 1. Generous cap -> all 3 online storyboards (including 15d & 10d aged!) AND 40d offline storyboard SURVIVE
    // (proves inspectVideoStoryboardOwnerState uses storyboard candidates, NOT reel-remux candidates!)
    const generousSummary = await migrationService.cleanupStaleDerivatives({
      videoStoryboardSoftCapBytes: 100_000
    });
    expect(generousSummary.deletedVideoStoryboardFiles).toBe(0);
    for (const loc of [oldLoc, midLoc, newLoc, offlineLoc]) {
      await expect(fs.stat(loc.output)).resolves.toBeDefined();
    }

    // 2. Tight cap (3000 bytes for online volumes):
    // Online total is ~6000+ bytes -> must evict oldest (oldLoc, then midLoc) FIFO until <= 3000 bytes,
    // leaving newLoc intact AND offlineLoc (4000 bytes, 40d old) 100% EXEMPT!
    const fifoSummary = await migrationService.cleanupStaleDerivatives({
      videoStoryboardSoftCapBytes: 3000
    });
    expect(fifoSummary.deletedVideoStoryboardFiles).toBeGreaterThanOrEqual(4); // 2 pairs (webp + stamp)
    await expect(fs.stat(oldLoc.output)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(midLoc.output)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(newLoc.output)).resolves.toBeDefined();
    await expect(fs.stat(offlineLoc.output)).resolves.toBeDefined();
  });

  it('[P1-1] preserves .version.json stamp and byte quota accounting when FIFO .webp unlink hits EBUSY', async () => {
    const busyOld = await seedVideo({ name: 'gc-busy-old', durationMs: 30_000 });
    const evictableMid = await seedVideo({ name: 'gc-busy-mid', durationMs: 30_000 });
    const freshNew = await seedVideo({ name: 'gc-busy-new', durationMs: 30_000 });

    async function seedPair(image: typeof busyOld, ageMs: number, payloadBytes: number) {
      const location = reelVersion.getVideoStoryboardLocation(image);
      const plan = storyboardService.computeStoryboardPlan(30, 1920, 1080)!;
      const { sampleTimes: _ignored, ...metadata } = plan;
      await fs.mkdir(path.dirname(location.output), { recursive: true });
      await fs.writeFile(location.output, Buffer.alloc(payloadBytes, 0x57));
      const ts = new Date(Date.now() - ageMs);
      await fs.utimes(location.output, ts, ts);
      await versions.stampDerivative(location.output, location.version, { storyboard: metadata });
      await fs.utimes(versions.derivativeStampPath(location.output), ts, ts);
      return location;
    }

    const busyLoc = await seedPair(busyOld, 15 * DAY_MS, 2000);
    const midLoc = await seedPair(evictableMid, 10 * DAY_MS, 2000);
    const newLoc = await seedPair(freshNew, 1 * DAY_MS, 2000);

    const busyKey = path.resolve(busyLoc.output).toLowerCase();
    const realUnlink = fs.unlink.bind(fs);
    const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (path.resolve(String(target)).toLowerCase() === busyKey) {
        const busyError = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        throw busyError;
      }
      return realUnlink(target);
    });

    try {
      // Total online is ~3 * (2000 + ~550) ≈ 7650 bytes; cap at 5500 requires evicting 1 full pair.
      // Because busyLoc hits EBUSY, its stamp MUST remain intact AND totalOnlineBytes MUST NOT be deducted,
      // forcing FIFO to continue and evict midLoc instead!
      const summary = await migrationService.cleanupStaleDerivatives({
        videoStoryboardSoftCapBytes: 5500
      });
      expect(summary.skippedBusyFiles).toBeGreaterThanOrEqual(1);
      expect(summary.deletedVideoStoryboardFiles).toBe(2);

      // busyLoc asset AND stamp survive intact (still a valid warm storyboard!)
      await expect(fs.stat(busyLoc.output)).resolves.toBeDefined();
      await expect(fs.stat(versions.derivativeStampPath(busyLoc.output))).resolves.toBeDefined();
      expect(await storyboardService.readValidStoryboardStamp(busyLoc.output, busyLoc.version)).not.toBeNull();

      // midLoc was evicted instead because busyLoc's bytes were not falsely deducted; newLoc survives
      await expect(fs.stat(midLoc.output)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(versions.derivativeStampPath(midLoc.output))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(newLoc.output)).resolves.toBeDefined();
    } finally {
      unlinkSpy.mockRestore();
    }
  });

  it('[P2-1] fast-fails offline cold misses before acquiring generation lock and skips redundant FFmpeg on lock-internal warm hit', async () => {
    const offlineImage = await seedVideo({ name: 'clip-offline-fastfail', durationMs: 30_000 });
    const runGenSpy = vi.spyOn(maintenanceOperationLock, 'runGeneration');
    const offlineSpy = vi.spyOn(volumeResolver, 'assertOnlineLocalPathForImage').mockImplementationOnce(() => {
      throw new VolumeAvailabilityError({
        status: 503,
        code: 'VOLUME_OFFLINE',
        message: 'Storage volume is offline',
        volumeId: 2,
        volumeState: 'offline'
      });
    });

    const offlineRes = await fetch(`${origin}/api/gallery/media/${offlineImage.id}/storyboard`);
    expect(offlineRes.status).toBe(503);
    expect(runGenSpy).not.toHaveBeenCalled();
    expect(runBinaryMock).not.toHaveBeenCalled();
    offlineSpy.mockRestore();
    runGenSpy.mockRestore();

    // Simulate concurrent race: warm cache becomes valid right before generation lock body runs
    const raceImage = await seedVideo({ name: 'clip-lock-warm-recheck', durationMs: 30_000 });
    const location = reelVersion.getVideoStoryboardLocation(raceImage);
    const plan = storyboardService.computeStoryboardPlan(30, 1920, 1080)!;
    const { sampleTimes: _ignored, ...expectedMeta } = plan;

    const origRunGeneration = maintenanceOperationLock.runGeneration.bind(maintenanceOperationLock);
    const raceSpy = vi.spyOn(maintenanceOperationLock, 'runGeneration').mockImplementationOnce(async (work) => {
      await fs.mkdir(path.dirname(location.output), { recursive: true });
      await fs.writeFile(location.output, Buffer.from('RIFF0000WEBPVP8 '));
      await versions.stampDerivative(location.output, location.version, { storyboard: expectedMeta });
      return origRunGeneration(work);
    });

    try {
      const raceRes = await fetch(`${origin}/api/gallery/media/${raceImage.id}/storyboard`);
      expect(raceRes.status).toBe(200);
      const body = (await raceRes.json()) as { count: number; version: string };
      expect(body.version).toBe(location.version);
      expect(body.count).toBe(expectedMeta.count);
      expect(runBinaryMock).not.toHaveBeenCalled();
    } finally {
      raceSpy.mockRestore();
    }
  });

  it('[P2-2] rejects out-of-bounds or non-monotonic storyboard tile metadata and self-heals on fetch', async () => {
    const validPlan = storyboardService.computeStoryboardPlan(30, 1920, 1080)!;
    const { sampleTimes: _ignored, ...baseMeta } = validPlan;

    // 1. cols * rows < count
    expect(storyboardService.parseStoryboardMetadata({ ...baseMeta, cols: 2, rows: 2 })).toBeNull();
    // 2. tile.x out of bounds (> (cols - 1) * tileWidth)
    expect(
      storyboardService.parseStoryboardMetadata({
        ...baseMeta,
        tiles: baseMeta.tiles.map((t, i) => (i === 1 ? { ...t, x: baseMeta.cols * baseMeta.tileWidth } : t))
      })
    ).toBeNull();
    // 3. tile.y out of bounds (> (rows - 1) * tileHeight)
    expect(
      storyboardService.parseStoryboardMetadata({
        ...baseMeta,
        tiles: baseMeta.tiles.map((t, i) => (i === 1 ? { ...t, y: baseMeta.rows * baseMeta.tileHeight } : t))
      })
    ).toBeNull();
    // 4. non-monotonic tile.startTime (< prevStartTime)
    const nonMonotonicTiles = baseMeta.tiles.map((t, i) =>
      i === 2 ? { ...t, startTime: Math.max(0, baseMeta.tiles[1].startTime - 1) } : t
    );
    expect(storyboardService.parseStoryboardMetadata({ ...baseMeta, tiles: nonMonotonicTiles })).toBeNull();

    // End-to-end self-heal: tampered out-of-bounds stamp on disk triggers forced regeneration
    const image = await seedVideo({ name: 'clip-tampered-tiles', durationMs: 30_000 });
    const location = reelVersion.getVideoStoryboardLocation(image);
    await fs.mkdir(path.dirname(location.output), { recursive: true });
    await fs.writeFile(location.output, Buffer.from('corrupt-sheet'));
    await versions.stampDerivative(location.output, location.version, {
      storyboard: { ...baseMeta, tiles: nonMonotonicTiles }
    });
    expect(await storyboardService.readValidStoryboardStamp(location.output, location.version)).toBeNull();

    const healedRes = await fetch(`${origin}/api/gallery/media/${image.id}/storyboard`);
    expect(healedRes.status).toBe(200);
    expect(runBinaryMock).toHaveBeenCalledTimes(1);
    const healedStamp = await storyboardService.readValidStoryboardStamp(location.output, location.version);
    expect(healedStamp).not.toBeNull();
    expect(healedStamp!.tiles[2].startTime).toBeGreaterThanOrEqual(healedStamp!.tiles[1].startTime);
  });
});
