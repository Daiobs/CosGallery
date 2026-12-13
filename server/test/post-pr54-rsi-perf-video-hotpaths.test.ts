import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileAsyncMock = vi.fn();

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const { promisify } = await import('node:util');

  const execFile = Object.assign(
    vi.fn(),
    {
      [promisify.custom]: execFileAsyncMock
    }
  );

  return {
    ...actual,
    execFile
  };
});

describe.sequential('Post-PR54 RSI PR 3: 603k performance, lazy video queue separation & hot read paths', () => {
  let rootDir: string;
  let appConfig: typeof import('../src/config/env.js')['appConfig'];
  let databaseManager: typeof import('../src/db/database.js')['databaseManager'];
  let repos: typeof import('../src/db/repositories.js');
  let galleryService: typeof import('../src/services/gallery-service.js')['galleryService'];
  let derivativeService: typeof import('../src/services/derivative-service.js');
  let mediaQueue: typeof import('../src/services/media-generation-queue.js');
  let statsCache: typeof import('../src/services/gallery-statistics-cache.js');
  let serveDerivativeForImage: typeof import('../src/routes/lazy-derivatives.js')['serveDerivativeForImage'];

  beforeAll(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-rsi-pr3-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    vi.stubEnv('GALLERY_ROOT', path.join(rootDir, 'gallery'));
    vi.stubEnv('DATA_ROOT', path.join(rootDir, 'data'));
    vi.stubEnv('DB_DIR', path.join(rootDir, 'data', 'db'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(rootDir, 'data', 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(rootDir, 'data', 'previews'));
    vi.stubEnv('FFMPEG_PATH', 'ffmpeg');
    vi.stubEnv('FFPROBE_PATH', 'ffprobe');
    await fs.mkdir(path.join(rootDir, 'gallery'), { recursive: true });
    await fs.mkdir(path.join(rootDir, 'data', 'db'), { recursive: true });
    await fs.mkdir(path.join(rootDir, 'data', 'thumbnails'), { recursive: true });
    await fs.mkdir(path.join(rootDir, 'data', 'previews'), { recursive: true });

    vi.resetModules();
    ({ appConfig } = await import('../src/config/env.js'));
    ({ databaseManager } = await import('../src/db/database.js'));
    repos = await import('../src/db/repositories.js');
    ({ galleryService } = await import('../src/services/gallery-service.js'));
    derivativeService = await import('../src/services/derivative-service.js');
    mediaQueue = await import('../src/services/media-generation-queue.js');
    statsCache = await import('../src/services/gallery-statistics-cache.js');
    ({ serveDerivativeForImage } = await import('../src/routes/lazy-derivatives.js'));
  });

  beforeEach(() => {
    execFileAsyncMock.mockReset();
    databaseManager.connection.exec(`
      DELETE FROM collection_items;
      DELETE FROM collections WHERE is_default = 0;
      DELETE FROM likes;
      DELETE FROM post_items;
      DELETE FROM posts;
      DELETE FROM images;
      DELETE FROM folders;
    `);
    statsCache.invalidateGalleryStatisticsCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    databaseManager?.close();
    vi.unstubAllEnvs();
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('keeps video poster extraction unblocked while the single-slot video transcode queue is occupied', async () => {
    let releaseTranscode!: () => void;
    const transcodeStarted = new Promise<void>((resolve) => {
      void mediaQueue.videoTranscodeLimit(async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseTranscode = done;
        });
      });
    });
    await transcodeStarted;

    let posterCompleted = false;
    const posterPromise = mediaQueue.videoThumbnailLimit(async () => {
      posterCompleted = true;
      return 'poster-ok';
    });

    await expect(posterPromise).resolves.toBe('poster-ok');
    expect(posterCompleted).toBe(true);
    releaseTranscode();
  });

  it('extracts video posters via fast input-side -ss 1 seek without -vf thumbnail and falls back to frame 0 on short clips', async () => {
    const normalSource = path.join(appConfig.galleryRoot, 'clips', 'long-clip.mp4');
    await fs.mkdir(path.dirname(normalSource), { recursive: true });
    await fs.writeFile(normalSource, Buffer.alloc(1024));

    execFileAsyncMock.mockImplementation(async (_cmd: string, args: string[]) => {
      await fs.writeFile(args.at(-1)!, Buffer.from('synthetic-webp-poster'));
      return { stdout: '', stderr: '' };
    });

    await derivativeService.generateThumbnailDerivative(normalSource, 'clips/long-clip.mp4', true);
    expect(execFileAsyncMock).toHaveBeenCalledTimes(1);
    const firstArgs = execFileAsyncMock.mock.calls[0]![1] as string[];
    const ssIndex = firstArgs.indexOf('-ss');
    const inputIndex = firstArgs.indexOf('-i');
    expect(ssIndex).toBeGreaterThan(-1);
    expect(firstArgs[ssIndex + 1]).toBe('1');
    expect(ssIndex).toBeLessThan(inputIndex);
    const vfValue = firstArgs[firstArgs.indexOf('-vf') + 1] ?? '';
    expect(vfValue).not.toContain('thumbnail');

    // Short clip (<1s): -ss 1 writes nothing -> automatically falls back to frame 0 (no -ss)
    execFileAsyncMock.mockReset();
    const shortSource = path.join(appConfig.galleryRoot, 'clips', 'short-clip.mp4');
    await fs.writeFile(shortSource, Buffer.alloc(512));
    execFileAsyncMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('-ss')) {
        return { stdout: '', stderr: '' };
      }
      await fs.writeFile(args.at(-1)!, Buffer.from('frame-0-poster'));
      return { stdout: '', stderr: '' };
    });

    const shortResult = await derivativeService.generateThumbnailDerivative(shortSource, 'clips/short-clip.mp4', true);
    expect(shortResult.generatedThumbnail).toBe(true);
    expect(execFileAsyncMock).toHaveBeenCalledTimes(2);
    expect((execFileAsyncMock.mock.calls[0]![1] as string[]).includes('-ss')).toBe(true);
    expect((execFileAsyncMock.mock.calls[1]![1] as string[]).includes('-ss')).toBe(false);
  });

  it('aborts in-flight lazy video preview generation only when all attached HTTP clients disconnect', async () => {
    const folder = repos.folderRepository.upsert({
      slug: 'clip-creator',
      name: 'Clip Creator',
      folderPath: 'clip-creator',
      role: 'normal'
    });
    const relPath = 'clip-creator/big-video.mp4';
    const absPath = path.join(appConfig.galleryRoot, 'clip-creator', 'big-video.mp4');
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, Buffer.alloc(2048));
    const stat = await fs.stat(absPath);

    const imageRecord = repos.imageRepository.upsert({
      folderId: folder.id,
      filename: 'big-video.mp4',
      extension: '.mp4',
      relativePath: relPath,
      absolutePath: absPath,
      fileSize: stat.size,
      width: 1920,
      height: 1080,
      mediaType: 'video',
      mimeType: 'video/mp4',
      durationMs: 120_000,
      fingerprint: 'fp-big-video',
      mtimeMs: stat.mtimeMs,
      firstSeenAt: new Date().toISOString(),
      sortTimestamp: Date.now(),
      takenAt: Date.now(),
      takenAtSource: 'mtime',
      exifJson: null,
      thumbnailPath: 'clip-creator/big-video.mp4.webp',
      previewPath: 'clip-creator/big-video.mp4',
      playbackStrategy: 'preview'
    });

    let capturedSignal: AbortSignal | undefined;
    let resolveGeneration!: () => void;
    let generationStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      generationStarted = resolve;
    });

    const spy = vi.spyOn(derivativeService, 'generatePreviewDerivative').mockImplementation(
      async (_src, _rel, _force, _overrides, expectation) => {
        capturedSignal = expectation?.signal;
        generationStarted();
        await new Promise<void>((resolve, reject) => {
          resolveGeneration = resolve;
          expectation?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
        return { previewPath: 'clip-creator/big-video.mp4', generatedPreview: true };
      }
    );

    const makeReqRes = () => {
      const req = Object.assign(new EventEmitter(), {
        method: 'GET',
        path: '/clip-creator/big-video.mp4',
        aborted: false,
        headers: {}
      });
      const res = Object.assign(new EventEmitter(), {
        req,
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        setHeader: vi.fn(),
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockReturnThis(),
        sendStatus: vi.fn().mockReturnThis()
      });
      return { req, res };
    };

    const client1 = makeReqRes();
    const client2 = makeReqRes();

    const p1 = serveDerivativeForImage(client1.res as any, imageRecord, 'preview');
    await startedPromise;
    const p2 = serveDerivativeForImage(client2.res as any, imageRecord, 'preview');
    // Allow client2 to pass its async cache check and attach as a second waiter on the inflight job
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Only one generator was spawned for both concurrent clients
    expect(spy).toHaveBeenCalledTimes(1);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    // Client 1 disconnects -> Client 2 is still waiting, so FFmpeg must NOT abort yet
    client1.req.aborted = true;
    client1.res.emit('close');
    expect(capturedSignal?.aborted).toBe(false);

    // Client 2 also disconnects -> no waiting viewers remain, signal aborts immediately
    client2.req.aborted = true;
    client2.res.emit('close');
    expect(capturedSignal?.aborted).toBe(true);

    await Promise.all([p1, p2]);
    resolveGeneration?.();
  });

  it('batches collection covers without N+1 getPostDetail and bounds list hydration while preserving carousel itemCount', async () => {
    const folder = repos.folderRepository.upsert({
      slug: 'perf-creator',
      name: 'Perf Creator',
      folderPath: 'perf-creator',
      role: 'normal'
    });

    const now = Date.now();
    const createdPostIds: number[] = [];
    for (let setIdx = 1; setIdx <= 3; setIdx += 1) {
      const imageIds: number[] = [];
      for (let imgIdx = 1; imgIdx <= 5; imgIdx += 1) {
        const rel = `perf-creator/set-${setIdx}/img-${imgIdx}.jpg`;
        const abs = path.join(appConfig.galleryRoot, rel);
        const rec = repos.imageRepository.upsert({
          folderId: folder.id,
          filename: `img-${imgIdx}.jpg`,
          extension: '.jpg',
          relativePath: rel,
          absolutePath: abs,
          fileSize: 1024 + imgIdx,
          width: 1200,
          height: 1600,
          mediaType: 'image',
          mimeType: 'image/jpeg',
          durationMs: null,
          fingerprint: `fp-${setIdx}-${imgIdx}`,
          mtimeMs: now + setIdx * 100 + imgIdx,
          firstSeenAt: new Date(now).toISOString(),
          sortTimestamp: now + setIdx * 100,
          takenAt: now + setIdx * 100,
          takenAtSource: 'mtime',
          exifJson: JSON.stringify({ make: 'SyntheticCam', model: `M-${setIdx}-${imgIdx}` }),
          thumbnailPath: `${rel}.webp`,
          previewPath: `${rel}.webp`,
          playbackStrategy: null
        });
        // Remove the auto-created single-image post so these images can belong to the carousel post
        databaseManager.connection.prepare('DELETE FROM post_items WHERE image_id = ?').run(rec.id);
        databaseManager.connection.prepare('DELETE FROM posts WHERE source_path = ?').run(rel);
        imageIds.push(rec.id);
      }

      const post = repos.postRepository.upsertPostWithItems(
        {
          folderId: folder.id,
          sourcePath: `perf-creator/set-${setIdx}`,
          postType: 'carousel',
          sortTimestamp: now + setIdx * 100,
          takenAt: now + setIdx * 100,
          takenAtSource: 'mtime'
        },
        imageIds.map((imageId, index) => ({ imageId, position: index + 1 }))
      );
      createdPostIds.push(post.id);
      repos.likeRepository.upsert(post.id);
    }

    galleryService.createCollection('Alpha');
    galleryService.createCollection('Beta');
    for (const postId of createdPostIds) {
      galleryService.addImageToCollection('alpha', postId);
      galleryService.addImageToCollection('beta', postId);
    }

    // Batched collection summaries & memberships must NOT invoke N+1 postRepository.getPostDetail
    const getPostDetailSpy = vi.spyOn(repos.postRepository, 'getPostDetail');
    const collections = galleryService.getCollections().items;
    expect(getPostDetailSpy).not.toHaveBeenCalled();

    const alpha = collections.find((entry) => entry.slug === 'alpha');
    expect(alpha?.itemCount).toBe(3);
    expect(alpha?.previewImages).toHaveLength(3);
    expect(alpha?.coverImage?.postType).toBe('carousel');
    expect(alpha?.coverImage?.itemCount).toBe(5);
    expect(alpha?.coverImage?.filename).toBe('img-1.jpg');

    const memberships = galleryService.getImageCollections(createdPostIds[0]!);
    expect(getPostDetailSpy).not.toHaveBeenCalled();
    expect(memberships?.items.find((entry) => entry.slug === 'beta')?.coverImage?.itemCount).toBe(5);

    // Bounded list hydration returns only cover mediaItem (length 1) with null exif while keeping true itemCount=5
    const liked = repos.likeRepository.listLikedImages();
    expect(liked).toHaveLength(3);
    expect(liked[0]!.mediaItems).toHaveLength(1);
    expect(liked[0]!.itemCount).toBe(5);
    expect(liked[0]!.postType).toBe('carousel');
    expect(liked[0]!.mediaItems[0]!.exif).toBeNull();

    const colItems = repos.collectionRepository.listCollectionImages('alpha', 1, 10);
    expect(colItems).toHaveLength(3);
    expect(colItems[0]!.mediaItems).toHaveLength(1);
    expect(colItems[0]!.itemCount).toBe(5);
    expect(colItems[0]!.mediaItems[0]!.exif).toBeNull();

    const folderItems = repos.postRepository.listVisibleByFolder(folder.id, 1, 10);
    expect(folderItems).toHaveLength(3);
    expect(folderItems[0]!.mediaItems).toHaveLength(1);
    expect(folderItems[0]!.itemCount).toBe(5);
    expect(folderItems[0]!.mediaItems[0]!.exif).toBeNull();

    // Gallery statistics cache TTL raised to 5 minutes (explicitly invalidated on all canonical writes)
    expect(statsCache.DEFAULT_GALLERY_STATISTICS_CACHE_TTL_MS).toBe(300_000);
  });
});
