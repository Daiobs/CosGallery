import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { requestTestApp } from './http-test-utils.js';

describe.sequential('Host, origin, CLI identity and scoped bridge boundaries', () => {
  let app: express.Application, root: string, cookie: string, bridgeToken: string;
  let manager: typeof import('../src/db/database.js')['databaseManager'];
  const intent = { 'x-foldergram-intent': '1', host: 'localhost:4141' };
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'h1-request-boundary-'));
    vi.stubEnv('NODE_ENV', 'production'); vi.stubEnv('SERVER_PORT', '4141');
    vi.stubEnv('SERVER_HOST', '127.0.0.1'); vi.stubEnv('SERVER_ALLOWED_HOSTS', '');
    vi.stubEnv('CSRF_TRUSTED_ORIGINS', ''); vi.stubEnv('APP_ENV_FILE', path.join(root, 'missing.env'));
    for (const [name, suffix] of Object.entries({ DATA_ROOT: '', DB_DIR: 'db', GALLERY_ROOT: 'gallery', THUMBNAILS_DIR: 'thumbs', PREVIEWS_DIR: 'previews', BACKUP_ROOT: 'backups' })) vi.stubEnv(name, path.join(root, suffix));
    await fs.mkdir(path.join(root, 'gallery'));
    vi.resetModules();
    const { initializePersistentDatabase } = await import('../src/db/init-database.js');
    initializePersistentDatabase();
    manager = (await import('../src/db/database.js')).databaseManager;
    const { authService } = await import('../src/services/auth-service.js');
    authService.setAdminPassword('synthetic-h1-boundary-password');
    bridgeToken = new (await import('../src/services/archive-bridge-service.js')).ArchiveBridgeService().rotateToken();
    app = (await import('../src/app.js')).createApp();
    const login = await requestTestApp(app, 'POST', '/api/auth/login', intent, { password: 'synthetic-h1-boundary-password' });
    expect(login.status).toBe(200);
    cookie = login.headers.get('set-cookie')!.split(';')[0];
  });
  afterAll(async () => {
    manager?.close(); vi.unstubAllEnvs(); vi.resetModules();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it('checks Host before health, media, share and even token-authenticated bridge routes', async () => {
    for (const endpoint of ['/api/health', '/thumbnails/missing.jpg', '/api/share/folders/test/access', '/api/archive-bridge/ping']) {
      const result = await requestTestApp(app, 'GET', endpoint, {
        host: 'rebind.attacker.invalid', 'x-forwarded-host': 'localhost:4141', 'x-cosgallery-bridge-token': bridgeToken
      });
      expect(result.status).toBe(403);
      expect(result.body.code).toBe('UNTRUSTED_HOST');
    }
  });

  it('preserves extension bridge token scope, not an admin API bypass', async () => {
    const allowedOrigin = `chrome-extension://${'a'.repeat(32)}`;
    const headers = { host: 'localhost:4141', origin: allowedOrigin, 'x-cosgallery-bridge-token': bridgeToken };
    const allowed = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', headers);
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe(allowedOrigin);
    expect((await requestTestApp(app, 'GET', '/api/archive-bridge/ping', { host: 'localhost:4141' })).status).toBe(401);
    expect((await requestTestApp(app, 'GET', '/api/admin/archive-catalog', headers)).status).toBe(401);

    for (const disallowedOrigin of ['chrome-extension://synthetic', 'https://example.com', 'null']) {
      const rejected = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', {
        host: 'localhost:4141',
        origin: disallowedOrigin,
        'x-cosgallery-bridge-token': bridgeToken
      });
      expect(rejected.status).toBe(403);
      expect(rejected.headers.get('access-control-allow-origin')).toBeNull();
    }

    for (const proxyHeader of [
      { 'x-forwarded-for': '203.0.113.10' },
      { 'x-forwarded-host': 'localhost:4141' },
      { 'x-forwarded-proto': 'https' },
      { 'x-real-ip': '203.0.113.10' },
      { forwarded: 'for=203.0.113.10' }
    ]) {
      const proxied = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', {
        ...headers,
        ...proxyHeader
      });
      expect(proxied.status).toBe(403);
      expect(proxied.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('CLI intent alone is not identity; an authenticated CLI session remains usable', async () => {
    const endpoint = '/api/admin/settings/home-feed-default', body = { defaultMode: 'recent' };
    for (const headers of [intent, { ...intent, 'sec-fetch-mode': 'cors' }]) {
      expect((await requestTestApp(app, 'PUT', endpoint, headers, body)).status).toBe(401);
      expect((await requestTestApp(app, 'PUT', endpoint, { ...headers, cookie }, body)).status).toBe(200);
    }
  });

  it('retires legacy local-ingest settings HTTP endpoints and still blocks selecting a different executable in service layer', async () => {
    const headers = { ...intent, cookie };
    for (const [method, endpoint] of [
      ['GET', '/api/admin/local-ingest/settings'],
      ['PUT', '/api/admin/local-ingest/settings'],
      ['POST', '/api/admin/local-ingest/settings/validate']
    ] as const) {
      const result = await requestTestApp(app, method, endpoint, headers, {});
      expect(result.status, `${method} ${endpoint}`).toBe(404);
    }
    const { localIngestSettingsService } = await import('../src/services/local-ingest-settings-service.js');
    const settings = localIngestSettingsService.get();
    const changed = { ...settings, sevenZipPath: 'C:\\synthetic-h1-unapproved\\7z.exe' };
    expect(() => localIngestSettingsService.save(changed)).toThrow(/LOCAL_INGEST_SEVEN_ZIP_PATH/);
    await expect(localIngestSettingsService.validate(changed)).rejects.toThrow(/LOCAL_INGEST_SEVEN_ZIP_PATH/);
    expect(localIngestSettingsService.get()).toEqual(settings);
  });

  it('accepts matching webpage origin, rejects spoofed forwarding and contradictory metadata', async () => {
    const endpoint = '/api/admin/settings/home-feed-default', body = { defaultMode: 'recent' };
    expect((await requestTestApp(app, 'PUT', endpoint, {
      ...intent, cookie, origin: 'http://localhost:4141', referer: 'http://localhost:4141/settings', 'sec-fetch-site': 'same-origin'
    }, body)).status).toBe(200);
    for (const provenance of [
      { origin: 'https://attacker.invalid', 'x-forwarded-host': 'attacker.invalid', 'x-forwarded-proto': 'https' },
      { origin: 'http://localhost:4141', referer: 'http://attacker.invalid/page' },
      { origin: 'null' }, { referer: 'broken' }, { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' }
    ]) expect((await requestTestApp(app, 'PUT', endpoint, { ...intent, cookie, ...provenance } as Record<string, string>, body)).status).toBe(403);
  });
});
