import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Request, Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestTestApp } from './http-test-utils.js';

describe.sequential('feed media preview trimming and on-demand post media hydration', () => {
  let root: string;
  let app: ReturnType<(typeof import('../src/app.js'))['createApp']>;
  let db: typeof import('../src/db/database.js')['databaseManager'];
  let repos: typeof import('../src/db/repositories.js');
  let gallery: typeof import('../src/services/gallery-service.js')['galleryService'];
  let auth: typeof import('../src/services/auth-service.js')['authService'];
  let ownerFolderId: number;
  let sourceFolderId: number;
  let serial = 0;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'feed-preview-trimming-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    for (const key of ['DATA_ROOT', 'GALLERY_ROOT', 'DB_DIR', 'THUMBNAILS_DIR', 'PREVIEWS_DIR']) {
      const dir = path.join(root, key);
      await fs.mkdir(dir, { recursive: true });
      vi.stubEnv(key, dir);
    }
    vi.resetModules();
    ({ databaseManager: db } = await import('../src/db/database.js'));
    repos = await import('../src/db/repositories.js');
    ({ galleryService: gallery } = await import('../src/services/gallery-service.js'));
    ({ authService: auth } = await import('../src/services/auth-service.js'));
    app = (await import('../src/app.js')).createApp();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    serial = 0;
    repos.maintenanceRepository.resetLibraryIndex();
    if (auth.isEnabled()) {
      auth.setViewerAccess('public');
    }
    ownerFolderId = repos.folderRepository.upsert({
      slug: 'creator-alpha',
      name: 'Creator Alpha',
      folderPath: 'creator-alpha'
    }).id;
    sourceFolderId = repos.folderRepository.upsert({
      slug: 'creator-alpha-carousels',
      name: 'Carousels',
      folderPath: 'creator-alpha/carousels',
      role: 'carousel_source',
      carouselOwnerFolderId: ownerFolderId
    }).id;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    db?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true });
  });

  function createCarouselPost(
    itemCount: number,
    options: { folderId?: number; sourceFolderId?: number; timestamp?: number; name?: string } = {}
  ) {
    const idx = ++serial;
    const postName = options.name ?? `set-${idx}`;
    const folderId = options.folderId ?? ownerFolderId;
    const imgFolderId = options.sourceFolderId ?? sourceFolderId;
    const timestamp = options.timestamp ?? Date.now() - 1000 * idx;
    const items: Array<{ imageId: number; position: number }> = [];

    for (let pos = 1; pos <= itemCount; pos += 1) {
      const filename = `${String(pos).padStart(2, '0')}.jpg`;
      const relativePath = `creator-alpha/carousels/${postName}/${filename}`;
      const image = repos.imageRepository.upsert({
        folderId: imgFolderId,
        filename,
        extension: '.jpg',
        relativePath,
        absolutePath: path.join(root, 'GALLERY_ROOT', relativePath),
        fileSize: 1024 + pos,
        width: 1200,
        height: 1600,
        mediaType: 'image',
        mimeType: 'image/jpeg',
        durationMs: null,
        fingerprint: `fp-${idx}-${pos}`,
        mtimeMs: timestamp,
        firstSeenAt: '2026-01-01T00:00:00.000Z',
        sortTimestamp: timestamp,
        takenAt: timestamp,
        takenAtSource: 'mtime',
        exifJson: JSON.stringify({ cameraMake: 'SyntheticCam', cameraModel: 'S1' }),
        thumbnailPath: `thumb-${idx}-${pos}.webp`,
        previewPath: `preview-${idx}-${pos}.webp`
      });
      items.push({ imageId: image.id, position: pos });
    }

    return repos.postRepository.upsertPostWithItems(
      {
        folderId,
        sourcePath: `creator-alpha/carousels/${postName}`,
        postType: itemCount > 1 ? 'carousel' : 'single',
        sortTimestamp: timestamp,
        takenAt: timestamp,
        takenAtSource: 'mtime'
      },
      items
    );
  }

  it('caps /api/feed mediaItems to 3 by default while preserving full itemCount and postType across all modes', async () => {
    const oldTimestamp = Date.now() - 240 * 24 * 60 * 60 * 1000;
    const post = createCarouselPost(10, { timestamp: oldTimestamp });

    for (const query of ['mode=recent', 'mode=random&seed=42', 'mode=rediscover']) {
      const res = await requestTestApp(app, 'GET', `/api/feed?${query}`);
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      const item = res.body.items[0];
      expect(item.id).toBe(post.id);
      expect(item.postType).toBe('carousel');
      expect(item.itemCount).toBe(10);
      expect(item.mediaItems).toHaveLength(3);
      expect(item.mediaItems.map((m: { position: number }) => m.position)).toEqual([1, 2, 3]);
    }

    const fullRes = await requestTestApp(app, 'GET', '/api/feed?mode=recent&fullMedia=1');
    expect(fullRes.status).toBe(200);
    expect(fullRes.body.items[0].itemCount).toBe(10);
    expect(fullRes.body.items[0].mediaItems).toHaveLength(10);

    const zeroPreviewRes = await requestTestApp(app, 'GET', '/api/feed?mode=recent&mediaPreviewLimit=0');
    expect(zeroPreviewRes.status).toBe(200);
    expect(zeroPreviewRes.body.items[0].postType).toBe('carousel');
    expect(zeroPreviewRes.body.items[0].itemCount).toBe(10);
    expect(zeroPreviewRes.body.items[0].mediaItems).toEqual([]);

    const customPreviewRes = await requestTestApp(app, 'GET', '/api/feed?mode=recent&mediaPreviewLimit=5');
    expect(customPreviewRes.status).toBe(200);
    expect(customPreviewRes.body.items[0].itemCount).toBe(10);
    expect(customPreviewRes.body.items[0].mediaItems).toHaveLength(5);
  });

  it('serves full mediaItems from GET /api/posts/:id/media with auth, 404, and public redaction guarantees', async () => {
    const post = createCarouselPost(10);

    // Enable password auth with public viewer access
    auth.setAdminPassword('synthetic-test-password-123');
    auth.setViewerAccess('public');

    // Anonymous public viewer gets all 10 items, redacted recursively
    const publicMediaRes = await requestTestApp(app, 'GET', `/api/posts/${post.id}/media`);
    expect(publicMediaRes.status).toBe(200);
    expect(publicMediaRes.body.id).toBe(post.id);
    expect(publicMediaRes.body.itemCount).toBe(10);
    expect(publicMediaRes.body.mediaItems).toHaveLength(10);
    expect(publicMediaRes.body.mediaItems.map((m: { position: number }) => m.position)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10
    ]);
    for (const media of publicMediaRes.body.mediaItems as Array<Record<string, unknown>>) {
      expect(media).not.toHaveProperty('relativePath');
      expect(media).not.toHaveProperty('exif');
      expect(media).not.toHaveProperty('exifJson');
      expect(media).not.toHaveProperty('absolutePath');
      expect(media).not.toHaveProperty('sourcePath');
    }

    // Authenticated admin retains relativePath & exif
    let adminCookie = '';
    auth.setAuthenticatedSession(
      { cookie(name: string, value: string) { adminCookie = `${name}=${value}`; } } as Response,
      { secure: false, get: () => undefined } as unknown as Request,
      'admin'
    );
    const adminMediaRes = await requestTestApp(app, 'GET', `/api/posts/${post.id}/media`, {
      cookie: adminCookie
    });
    expect(adminMediaRes.status).toBe(200);
    expect(adminMediaRes.body.itemCount).toBe(10);
    expect(adminMediaRes.body.mediaItems).toHaveLength(10);
    expect(adminMediaRes.body.mediaItems[0].relativePath).toContain('01.jpg');
    expect(adminMediaRes.body.mediaItems[0].exif).toEqual({ cameraMake: 'SyntheticCam', cameraModel: 'S1' });

    // GET /api/posts/:id still returns all 10 mediaItems (PostViewer compatibility)
    const detailRes = await requestTestApp(app, 'GET', `/api/posts/${post.id}`, { cookie: adminCookie });
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.mediaItems).toHaveLength(10);

    // Disabled viewer access denies unauthenticated access with 401
    auth.setViewerAccess('off');
    const deniedRes = await requestTestApp(app, 'GET', `/api/posts/${post.id}/media`);
    expect(deniedRes.status).toBe(401);

    // Re-mint admin cookie after setViewerAccess bumps sessionVersion
    auth.setAuthenticatedSession(
      { cookie(name: string, value: string) { adminCookie = `${name}=${value}`; } } as Response,
      { secure: false, get: () => undefined } as unknown as Request,
      'admin'
    );

    // Unknown and trashed/deleted posts return 404
    const missingRes = await requestTestApp(app, 'GET', '/api/posts/999999/media', { cookie: adminCookie });
    expect(missingRes.status).toBe(404);

    repos.postRepository.trashPost(post.id);
    const trashedRes = await requestTestApp(app, 'GET', `/api/posts/${post.id}/media`, { cookie: adminCookie });
    expect(trashedRes.status).toBe(404);
  });

  it('does not repeat or lose posts when a later rediscover page reaches another folder', () => {
    const other = repos.folderRepository.upsert({ slug: 'bravo', name: 'Bravo', folderPath: 'bravo' });
    const start = Date.UTC(2020, 0, 1);
    const expected = Array.from({ length: 144 }, (_, i) => createCarouselPost(1, {
      folderId: i < 72 ? ownerFolderId : other.id,
      timestamp: start - Math.floor(i / 4) * 3_600_000 - i
    }).id);
    const readPage = (page: number) => gallery.getFeed(page, 18, 'rediscover');
    const second = readPage(2).items.map(item => item.id);
    const pages = Array.from({ length: 8 }, (_, i) => readPage(i + 1));
    expect(pages.map(p => p.hasMore)).toEqual([true, true, true, true, true, true, true, false]);
    expect(pages[1]!.items.map(item => item.id)).toEqual(second);
    const ids = pages.flatMap(page => page.items.map(item => item.id));
    expect(ids).toHaveLength(144);
    expect(new Set(ids).size).toBe(144);
    expect(new Set(ids)).toEqual(new Set(expected));
    expect(readPage(9)).toMatchObject({ items: [], hasMore: false, total: 144 });
  });

  it('does not hydrate discarded candidates in rediscover mode', () => {
    const oldBase = Date.now() - 240 * 24 * 60 * 60 * 1000;
    for (let i = 0; i < 15; i += 1) {
      createCarouselPost(6, { timestamp: oldBase - i * 1000 });
    }

    const hydrateSpy = vi.spyOn(repos.postRepository, 'hydratePostItems');
    const candidateSpy = vi.spyOn(repos.imageRepository, 'listRediscoverCandidates');

    const payload = gallery.getFeed(1, 5, 'rediscover');
    expect(payload.items).toHaveLength(5);
    expect(payload.total).toBe(15);

    expect(candidateSpy).toHaveBeenCalled();
    for (const call of candidateSpy.mock.calls) {
      expect(call[3]).toEqual({ hydrateMedia: false, diversify: true });
    }

    // hydratePostItems called ONCE, strictly on the final 5-item page slice with maxItemsPerPost: 3
    expect(hydrateSpy).toHaveBeenCalledTimes(1);
    expect(hydrateSpy.mock.calls[0]?.[0]).toHaveLength(5);
    expect(hydrateSpy.mock.calls[0]?.[1]).toEqual({ maxItemsPerPost: 3 });
    for (const item of payload.items) {
      expect(item.itemCount).toBe(6);
      expect(item.mediaItems).toHaveLength(3);
    }
  });

  it('returns lightweight card payloads from GET /api/feed/search while preserving counts, deep-match metadata, and on-demand detail hydration', async () => {
    const post = createCarouselPost(10, { name: 'search-lightweight-set' });
    const slide8 = db.connection
      .prepare('SELECT image_id AS imageId FROM post_items WHERE post_id = ? AND position = 8')
      .get(post.id) as { imageId: number };
    db.connection
      .prepare("UPDATE images SET filename = '08-searchneedle-frame.jpg' WHERE id = ?")
      .run(slide8.imageId);

    const searchRes = await requestTestApp(app, 'GET', '/api/feed/search?q=searchneedle');
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.total).toBe(1);
    expect(searchRes.body.items[0]).toMatchObject({
      id: post.id,
      postType: 'carousel',
      filename: '01.jpg',
      itemCount: 10,
      mediaCount: 10,
      imageCount: 10,
      videoCount: 0,
      hasVideo: false,
      mediaItems: [],
      matchedMediaId: slide8.imageId,
      matchedMediaIndex: 8
    });

    // Opening the search card via /api/posts/:id and /api/posts/:id/media still hydrates all 10 items
    const detailRes = await requestTestApp(app, 'GET', `/api/posts/${post.id}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.mediaItems).toHaveLength(10);
    expect(detailRes.body.mediaItems[7].imageId).toBe(slide8.imageId);

    const mediaRes = await requestTestApp(app, 'GET', `/api/posts/${post.id}/media`);
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.body.itemCount).toBe(10);
    expect(mediaRes.body.mediaItems).toHaveLength(10);
  });
});
