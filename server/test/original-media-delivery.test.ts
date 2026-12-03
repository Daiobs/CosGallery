import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createFingerprint,
  getMediaTypeFromExtension,
  getMimeTypeFromExtension,
  getPreviewRelativePath,
  getThumbnailRelativePath
} from '../src/utils/image-utils.js';
import { requestTestApp } from './http-test-utils.js';

describe.sequential('original media HTTP delivery and conditional caching', () => {
  let tempRoot = '';
  let appConfig: typeof import('../src/config/env.js')['appConfig'];
  let databaseManager: typeof import('../src/db/database.js')['databaseManager'];
  let authService: typeof import('../src/services/auth-service.js')['authService'];
  let folderRepository: typeof import('../src/db/repositories.js')['folderRepository'];
  let imageRepository: typeof import('../src/db/repositories.js')['imageRepository'];
  let maintenanceRepository: typeof import('../src/db/repositories.js')['maintenanceRepository'];
  let app: express.Application;

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-original-delivery-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATA_ROOT', path.join(tempRoot, 'data'));
    vi.stubEnv('GALLERY_ROOT', path.join(tempRoot, 'gallery'));
    vi.stubEnv('DB_DIR', path.join(tempRoot, 'db'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(tempRoot, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(tempRoot, 'previews'));
  });

  beforeEach(async () => {
    databaseManager?.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
    await fs.mkdir(tempRoot, { recursive: true });
    vi.resetModules();

    ({ appConfig } = await import('../src/config/env.js'));
    ({ databaseManager } = await import('../src/db/database.js'));
    ({ authService } = await import('../src/services/auth-service.js'));
    ({ folderRepository, imageRepository, maintenanceRepository } = await import('../src/db/repositories.js'));
    app = (await import('../src/app.js')).createApp();

    await Promise.all([
      fs.mkdir(appConfig.galleryRoot, { recursive: true }),
      fs.mkdir(appConfig.dbDir, { recursive: true }),
      fs.mkdir(appConfig.thumbnailsDir, { recursive: true }),
      fs.mkdir(appConfig.previewsDir, { recursive: true })
    ]);
    maintenanceRepository.resetLibraryIndex();
  });

  afterAll(async () => {
    databaseManager?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  async function seedOriginal(filename: string, contents: string) {
    const folder = folderRepository.upsert({ slug: 'album', name: 'Album', folderPath: 'album' });
    const relativePath = `album/${filename}`;
    const absolutePath = path.join(appConfig.galleryRoot, relativePath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, contents);
    const stat = await fs.stat(absolutePath);
    const extension = path.extname(filename).toLowerCase();
    const mediaType = getMediaTypeFromExtension(extension);

    return imageRepository.upsert({
      folderId: folder.id,
      filename,
      extension,
      relativePath,
      absolutePath,
      fileSize: stat.size,
      width: 1280,
      height: 720,
      mediaType,
      mimeType: getMimeTypeFromExtension(extension),
      durationMs: mediaType === 'video' ? 4000 : null,
      fingerprint: createFingerprint(relativePath, stat.size, stat.mtimeMs),
      mtimeMs: stat.mtimeMs,
      firstSeenAt: '2026-01-01T00:00:00.000Z',
      sortTimestamp: stat.mtimeMs,
      takenAt: stat.mtimeMs,
      takenAtSource: 'mtime',
      exifJson: mediaType === 'image' ? '{}' : null,
      thumbnailPath: getThumbnailRelativePath(relativePath),
      previewPath: getPreviewRelativePath(relativePath, mediaType),
      playbackStrategy: 'original'
    });
  }

  it('serves GET, HEAD, 304 conditional revalidation, Range 206/416, and download=1 with public, no-cache when auth is disabled', async () => {
    const payload = '0123456789abcdef';
    const image = await seedOriginal('sample clip.mp4', payload);

    const getRes = await requestTestApp(app, 'GET', `/api/originals/${image.id}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body).toBe(payload);
    expect(getRes.headers.get('cache-control')).toBe('public, no-cache');
    expect(getRes.headers.get('vary')).toBeNull();
    expect(getRes.headers.get('pragma')).toBeNull();
    const etag = getRes.headers.get('etag');
    const lastModified = getRes.headers.get('last-modified');
    expect(etag).toBeTruthy();
    expect(lastModified).toBeTruthy();

    const headRes = await requestTestApp(app, 'HEAD', `/api/originals/${image.id}`);
    expect(headRes.status).toBe(200);
    expect(headRes.body).toBe('');
    expect(headRes.headers.get('cache-control')).toBe('public, no-cache');

    const etag304 = await requestTestApp(app, 'GET', `/api/originals/${image.id}`, {
      'if-none-match': etag!
    });
    expect(etag304.status).toBe(304);
    expect(etag304.headers.get('cache-control')).toBe('public, no-cache');

    const ims304 = await requestTestApp(app, 'GET', `/api/originals/${image.id}`, {
      'if-modified-since': lastModified!
    });
    expect(ims304.status).toBe(304);

    const range206 = await requestTestApp(app, 'GET', `/api/originals/${image.id}`, {
      range: 'bytes=0-3'
    });
    expect(range206.status).toBe(206);
    expect(range206.body).toBe('0123');
    expect(range206.headers.get('content-range')).toBe(`bytes 0-3/${payload.length}`);
    expect(range206.headers.get('cache-control')).toBe('public, no-cache');

    const range416 = await requestTestApp(app, 'GET', `/api/originals/${image.id}`, {
      range: 'bytes=999-1000'
    });
    expect(range416.status).toBe(416);

    const downloadRes = await requestTestApp(app, 'GET', `/api/originals/${image.id}?download=1`);
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get('content-disposition')).toContain('attachment');
    expect(downloadRes.headers.get('cache-control')).toBe('public, no-cache');

    // Non-original JSON API endpoints stay no-store.
    const statusRes = await requestTestApp(app, 'GET', '/api/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get('cache-control')).toBe('no-store');
  });

  it('uses private, no-cache + Vary: Cookie when auth or public viewer mode is enabled, and keeps 401 as no-store', async () => {
    const image = await seedOriginal('private.jpg', 'secret-original-bytes');
    authService.setAdminPassword('admin-secret-pass');

    const unauth = await requestTestApp(app, 'GET', `/api/originals/${image.id}`);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('cache-control')).toBe('no-store');

    const login = await requestTestApp(
      app,
      'POST',
      '/api/auth/login',
      { 'x-foldergram-intent': '1' },
      { password: 'admin-secret-pass' }
    );
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';

    const authed = await requestTestApp(app, 'GET', `/api/originals/${image.id}`, { cookie });
    expect(authed.status).toBe(200);
    expect(authed.headers.get('cache-control')).toBe('private, no-cache');
    expect(authed.headers.get('vary')).toBe('Cookie');
    const etag = authed.headers.get('etag')!;
    const revalidated = await requestTestApp(app, 'GET', `/api/originals/${image.id}`, {
      cookie,
      'if-none-match': etag
    });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get('cache-control')).toBe('private, no-cache');
    expect(revalidated.headers.get('vary')).toBe('Cookie');

    // Public viewer mode also stays private + Vary: Cookie so shared proxies cannot cache across roles.
    authService.setViewerAccess('public');
    const publicViewer = await requestTestApp(app, 'GET', `/api/originals/${image.id}`);
    expect(publicViewer.status).toBe(200);
    expect(publicViewer.headers.get('cache-control')).toBe('private, no-cache');
    expect(publicViewer.headers.get('vary')).toBe('Cookie');
  });
});
