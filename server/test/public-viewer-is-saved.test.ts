import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { normalizeCreatorIdentity } from '../src/utils/creator-identity.js';
import { requestTestApp } from './http-test-utils.js';

function extractCookie(setCookie: string | null): string {
  expect(setCookie).toBeTruthy();
  return setCookie!.split(';', 1)[0]!;
}

describe.sequential('public/anonymous browsing shared isSaved isolation (§6.3c)', () => {
  let root = '';
  let app: express.Application;
  let db: typeof import('../src/db/database.js')['databaseManager'];
  let config: typeof import('../src/config/env.js')['appConfig'];
  let repositories: typeof import('../src/db/repositories.js');
  let authService: typeof import('../src/services/auth-service.js')['authService'];
  let galleryService: typeof import('../src/services/gallery-service.js')['galleryService'];

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-public-issaved-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    for (const key of ['DATA_ROOT', 'GALLERY_ROOT', 'DB_DIR', 'THUMBNAILS_DIR', 'PREVIEWS_DIR']) {
      const dir = path.join(root, key);
      await fs.mkdir(dir, { recursive: true });
      vi.stubEnv(key, dir);
    }

    vi.resetModules();
    ({ databaseManager: db } = await import('../src/db/database.js'));
    ({ appConfig: config } = await import('../src/config/env.js'));
    repositories = await import('../src/db/repositories.js');
    ({ authService } = await import('../src/services/auth-service.js'));
    ({ galleryService } = await import('../src/services/gallery-service.js'));
    app = (await import('../src/app.js')).createApp();
  });

  beforeEach(async () => {
    db.close();
    await fs.rm(path.join(root, 'DB_DIR'), { recursive: true, force: true });
    await fs.mkdir(path.join(root, 'DB_DIR'), { recursive: true });

    vi.resetModules();
    ({ databaseManager: db } = await import('../src/db/database.js'));
    ({ appConfig: config } = await import('../src/config/env.js'));
    repositories = await import('../src/db/repositories.js');
    ({ authService } = await import('../src/services/auth-service.js'));
    ({ galleryService } = await import('../src/services/gallery-service.js'));
    app = (await import('../src/app.js')).createApp();
    config.cosGalleryMode = true;
  });

  afterAll(async () => {
    db?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  function seedSavedLibrary() {
    const conn = db.connection;
    const folder = repositories.folderRepository.upsert({
      name: 'PublicStudio',
      slug: 'public-studio',
      folderPath: 'PublicStudio'
    });

    const creator = conn.prepare(`
      INSERT INTO archive_catalog_creators (
        canonical_name, normalized_name, preference, effective_rating,
        seed_source, seed_source_creator_id
      ) VALUES (?, ?, 'liked', 'R15', 'fixture', 'public-studio-seed')
      RETURNING id
    `).get('Mina-Star', normalizeCreatorIdentity('Mina-Star')) as { id: number };

    const localFolder = conn.prepare(`
      INSERT INTO archive_catalog_local_creator_folders (
        gallery_folder_id, creator_id, root_path, relative_path, absolute_path,
        folder_name, match_status, is_active, scanned_at
      ) VALUES (?, ?, ?, 'PublicStudio', ?, 'PublicStudio', 'matched', 1, '2026-01-01T00:00:00.000Z')
      RETURNING id
    `).get(folder.id, creator.id, config.galleryRoot, path.join(config.galleryRoot, 'PublicStudio')) as { id: number };

    const ts = Date.now() - 10_000;
    const post = conn.prepare(`
      INSERT INTO posts (
        folder_id, post_type, source_path, caption, content_rating, sort_timestamp
      ) VALUES (?, 'carousel', 'PublicStudio/SunsetSet', 'Golden Sunset', 'R15', ?)
      RETURNING id
    `).get(folder.id, ts) as { id: number };

    const photo = conn.prepare(`
      INSERT INTO images (
        folder_id, filename, extension, relative_path, absolute_path,
        file_size, width, height, media_type, mime_type,
        checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp,
        thumbnail_path, preview_path, exif_json
      ) VALUES (?, '01-sunset.jpg', '.jpg', 'PublicStudio/SunsetSet/01-sunset.jpg', ?, 1024, 800, 1200, 'image', 'image/jpeg', 'fp-sunset-1', ?, '2026-01-01', ?, 'thumb.webp', 'prev.webp', ?)
      RETURNING id
    `).get(
      folder.id,
      path.join(config.galleryRoot, 'PublicStudio/SunsetSet/01-sunset.jpg'),
      ts,
      ts,
      JSON.stringify({ cameraMake: 'Sony', cameraModel: 'A7M4' })
    ) as { id: number };

    const video = conn.prepare(`
      INSERT INTO images (
        folder_id, filename, extension, relative_path, absolute_path,
        file_size, width, height, media_type, mime_type, duration_ms,
        checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp,
        thumbnail_path, preview_path
      ) VALUES (?, '02-sunset-clip.mp4', '.mp4', 'PublicStudio/SunsetSet/02-sunset-clip.mp4', ?, 2048, 720, 1280, 'video', 'video/mp4', 4200, 'fp-sunset-2', ?, '2026-01-01', ?, 'thumb-v.webp', 'prev-v.webp')
      RETURNING id
    `).get(
      folder.id,
      path.join(config.galleryRoot, 'PublicStudio/SunsetSet/02-sunset-clip.mp4'),
      ts + 1,
      ts + 1
    ) as { id: number };

    conn.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, 1)').run(post.id, photo.id);
    conn.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, 2)').run(post.id, video.id);

    const work = conn.prepare(`
      INSERT INTO archive_catalog_works (creator_id, display_title)
      VALUES (?, 'Golden Sunset')
      RETURNING id
    `).get(creator.id) as { id: number };

    conn.prepare(`
      INSERT INTO archive_catalog_local_works (
        local_creator_folder_id, work_id, identity_policy, post_id,
        relative_path, absolute_path, folder_name, match_status, is_active, scanned_at
      ) VALUES (?, ?, 'auto', ?, 'SunsetSet', ?, 'SunsetSet', 'matched', 1, '2026-01-01T00:00:00.000Z')
    `).run(localFolder.id, work.id, post.id, path.join(config.galleryRoot, 'PublicStudio/SunsetSet'));

    expect(galleryService.saveImage(post.id)).toMatchObject({ isSaved: true });

    return { folder, creatorId: creator.id, postId: post.id, photoId: photo.id };
  }

  it('strips shared isSaved to false for anonymous public viewers across all read endpoints while preserving authenticated shared mode across login/logout', async () => {
    const { folder, creatorId, postId } = seedSavedLibrary();

    // 1. Password protection disabled (single-user shared mode): isSaved stays true
    const openFeed = await requestTestApp(app, 'GET', '/api/feed?mode=recent');
    expect(openFeed.status).toBe(200);
    expect(openFeed.body.items[0].isSaved).toBe(true);

    // 2. Enable password auth + public anonymous browsing
    authService.setAdminPassword('admin-secret-123');
    authService.setViewerAccess('public');

    // Login as admin via real route to obtain a valid session cookie
    const adminLogin = await requestTestApp(
      app,
      'POST',
      '/api/auth/login',
      { 'x-foldergram-intent': '1' },
      { password: 'admin-secret-123' }
    );
    expect(adminLogin.status).toBe(200);
    const adminCookie = extractCookie(adminLogin.headers.get('set-cookie'));

    const readEndpoints: Array<{ url: string; readSaved: (body: any) => boolean }> = [
      { url: '/api/feed?mode=recent', readSaved: (b) => b.items[0].isSaved },
      { url: '/api/feed/search?q=Golden%20Sunset', readSaved: (b) => b.items[0].isSaved },
      { url: `/api/posts/${postId}`, readSaved: (b) => b.isSaved },
      { url: `/api/images/${postId}`, readSaved: (b) => b.isSaved },
      { url: `/api/folders/${folder.slug}/images`, readSaved: (b) => b.items[0].isSaved },
      { url: '/api/cos-gallery/works', readSaved: (b) => b.items[0].isSaved },
      { url: `/api/cos-gallery/creators/${creatorId}/works`, readSaved: (b) => b.items[0].isSaved },
      { url: `/api/cos-gallery/creators/${creatorId}/works/${postId}`, readSaved: (b) => b.isSaved },
      { url: '/api/reels?mode=recent', readSaved: (b) => b.items[0].isSaved }
    ];

    // Authenticated admin sees shared isSaved: true everywhere
    for (const endpoint of readEndpoints) {
      const adminRes = await requestTestApp(app, 'GET', endpoint.url, { cookie: adminCookie });
      expect(adminRes.status, `admin ${endpoint.url}`).toBe(200);
      expect(endpoint.readSaved(adminRes.body), `admin ${endpoint.url}`).toBe(true);
    }

    // Fresh anonymous public browser sees isSaved: false everywhere AND sensitive metadata redacted
    for (const endpoint of readEndpoints) {
      const anonRes = await requestTestApp(app, 'GET', endpoint.url);
      expect(anonRes.status, `anon ${endpoint.url}`).toBe(200);
      expect(endpoint.readSaved(anonRes.body), `anon ${endpoint.url}`).toBe(false);
    }
    const anonPostDetail = await requestTestApp(app, 'GET', `/api/posts/${postId}`);
    expect(anonPostDetail.body.isSaved).toBe(false);
    expect(anonPostDetail.body).not.toHaveProperty('exif');
    expect(anonPostDetail.body).not.toHaveProperty('sourcePath');

    // Verify /api/auth/status reports anonymous local collections mode
    const anonStatus = await requestTestApp(app, 'GET', '/api/auth/status');
    expect(anonStatus.status).toBe(200);
    expect(anonStatus.body).toMatchObject({
      authenticated: false,
      role: 'anonymous',
      accessMode: 'public',
      capabilities: {
        canUseSharedCollections: false,
        canUseLocalCollections: true
      }
    });

    // 3. Logout transitions back to anonymous public browsing -> isSaved: false
    const logoutRes = await requestTestApp(app, 'POST', '/api/auth/logout', {
      cookie: adminCookie,
      'x-foldergram-intent': '1'
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body.auth.capabilities).toMatchObject({
      canUseSharedCollections: false,
      canUseLocalCollections: true
    });
    const afterLogoutFeed = await requestTestApp(app, 'GET', '/api/feed?mode=recent');
    expect(afterLogoutFeed.body.items[0].isSaved).toBe(false);

    // 4. Authenticated viewer (viewerAccessMode = 'password') retains shared isSaved: true
    authService.setViewerAccess('password', 'viewer-secret-456');
    const viewerLogin = await requestTestApp(
      app,
      'POST',
      '/api/auth/login',
      { 'x-foldergram-intent': '1' },
      { password: 'viewer-secret-456' }
    );
    expect(viewerLogin.status).toBe(200);
    const viewerCookie = extractCookie(viewerLogin.headers.get('set-cookie'));

    const viewerFeed = await requestTestApp(app, 'GET', '/api/feed?mode=recent', { cookie: viewerCookie });
    expect(viewerFeed.status).toBe(200);
    expect(viewerFeed.body.items[0].isSaved).toBe(true);
    const viewerPost = await requestTestApp(app, 'GET', `/api/posts/${postId}`, { cookie: viewerCookie });
    expect(viewerPost.status).toBe(200);
    expect(viewerPost.body.isSaved).toBe(true);
  });
});
