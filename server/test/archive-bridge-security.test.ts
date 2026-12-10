import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { requestTestApp } from './http-test-utils.js';

interface RawHttpResponse {
  status: number;
  headers: Headers;
  rawBody: string;
  body: any;
}

async function sendRawHttp(
  app: express.Application,
  options: {
    method: string;
    urlPath: string;
    headers?: Record<string, string>;
    rawBody?: string;
  }
): Promise<RawHttpResponse> {
  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('Failed to bind test HTTP server.');
  }

  try {
    return await new Promise<RawHttpResponse>((resolve, reject) => {
      const requestHeaders: Record<string, string> = {
        Connection: 'close',
        ...(options.headers ?? {})
      };
      if (options.rawBody !== undefined && requestHeaders['Content-Length'] === undefined && requestHeaders['content-length'] === undefined) {
        requestHeaders['Content-Length'] = String(Buffer.byteLength(options.rawBody));
      }
      let settled = false;
      let responseStarted = false;
      const finishResolve = (value: RawHttpResponse) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: address.port,
          path: options.urlPath,
          method: options.method,
          agent: false,
          headers: requestHeaders
        },
        (res) => {
          responseStarted = true;
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', finishReject);
          res.on('end', () => {
            const headers = new Headers();
            for (let i = 0; i < res.rawHeaders.length; i += 2) {
              headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
            }
            const rawBody = Buffer.concat(chunks).toString('utf8');
            let body: any = rawBody;
            if ((headers.get('content-type') ?? '').includes('application/json')) {
              try {
                body = JSON.parse(rawBody);
              } catch {
                body = null;
              }
            }
            req.destroy();
            finishResolve({ status: res.statusCode ?? 0, headers, rawBody, body });
          });
        }
      );
      req.on('error', (error: NodeJS.ErrnoException) => {
        // When the server rejects an oversized/unauthorized payload before draining the body,
        // Linux can emit EPIPE/ECONNRESET on the client write side while the HTTP response is arriving.
        if (responseStarted && (error.code === 'EPIPE' || error.code === 'ECONNRESET')) {
          return;
        }
        finishReject(error);
      });
      if (options.rawBody !== undefined) {
        req.write(options.rawBody);
      }
      req.end();
    });
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}

describe.sequential('Archive bridge security alignment & token lifecycle', () => {
  const chromeOrigin = `chrome-extension://${'a'.repeat(32)}`;
  const firefoxOrigin = 'moz-extension://12345678-1234-4123-8123-123456789abc';
  const host = { host: 'localhost:4141' };

  let root: string;
  let app: express.Application;
  let createApp: typeof import('../src/app.js')['createApp'];
  let createArchiveBridgeRouter: typeof import('../src/routes/archive-bridge.js')['createArchiveBridgeRouter'];
  let ArchiveBridgeService: typeof import('../src/services/archive-bridge-service.js')['ArchiveBridgeService'];
  let ARCHIVE_BRIDGE_TOKEN_HASH_KEY: string;
  let ARCHIVE_BRIDGE_TOKEN_META_KEY: string;
  let manager: typeof import('../src/db/database.js')['databaseManager'];
  let cookie: string;
  let viewerCookie: string;
  let bridgeToken: string;

  const adminHeaders = () => ({
    ...host,
    cookie,
    'x-foldergram-intent': '1',
    origin: 'http://localhost:4141'
  });

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'w3-archive-bridge-sec-'));
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SERVER_PORT', '4141');
    vi.stubEnv('SERVER_HOST', '127.0.0.1');
    vi.stubEnv('SERVER_ALLOWED_HOSTS', '');
    vi.stubEnv('CSRF_TRUSTED_ORIGINS', '');
    vi.stubEnv('APP_ENV_FILE', path.join(root, 'missing.env'));
    vi.stubEnv('APP_RUN_CONFIG_FILE', path.join(root, 'missing.xml'));
    for (const [key, leaf] of Object.entries({
      DATA_ROOT: 'data',
      DB_DIR: 'db',
      GALLERY_ROOT: 'gallery',
      THUMBNAILS_DIR: 'thumbs',
      PREVIEWS_DIR: 'previews',
      BACKUP_ROOT: 'backups'
    })) {
      await fs.mkdir(path.join(root, leaf), { recursive: true });
      vi.stubEnv(key, path.join(root, leaf));
    }

    vi.resetModules();
    const { initializePersistentDatabase } = await import('../src/db/init-database.js');
    initializePersistentDatabase();
    manager = (await import('../src/db/database.js')).databaseManager;
    const { authService } = await import('../src/services/auth-service.js');
    authService.setAdminPassword('synthetic-bridge-admin-pass');
    authService.setViewerAccess('password', 'synthetic-bridge-viewer-pass');

    const serviceModule = await import('../src/services/archive-bridge-service.js');
    ArchiveBridgeService = serviceModule.ArchiveBridgeService;
    ARCHIVE_BRIDGE_TOKEN_HASH_KEY = serviceModule.ARCHIVE_BRIDGE_TOKEN_HASH_KEY;
    ARCHIVE_BRIDGE_TOKEN_META_KEY = serviceModule.ARCHIVE_BRIDGE_TOKEN_META_KEY;

    createArchiveBridgeRouter = (await import('../src/routes/archive-bridge.js')).createArchiveBridgeRouter;
    createApp = (await import('../src/app.js')).createApp;
    app = createApp();

    const login = async (password: string) => {
      const result = await requestTestApp(app, 'POST', '/api/auth/login', { ...host, 'x-foldergram-intent': '1' }, { password });
      expect(result.status).toBe(200);
      return result.headers.get('set-cookie')!.split(';')[0]!;
    };
    cookie = await login('synthetic-bridge-admin-pass');
    viewerCookie = await login('synthetic-bridge-viewer-pass');

    bridgeToken = new ArchiveBridgeService().rotateToken();
  });

  afterAll(async () => {
    manager?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('echoes allowed Chromium and Firefox extension origins without wildcard or credentials, and preserves ping shape', async () => {
    for (const origin of [chromeOrigin, firefoxOrigin]) {
      const response = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', {
        ...host,
        origin,
        'x-cosgallery-bridge-token': bridgeToken
      });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        ok: true,
        service: 'cosgallery-archive-bridge',
        version: 4,
        capabilities: {
          rosterFirstCollectionV1: true,
          unifiedCreatorSyncV1: true,
          baiduDirectStageV1: true,
          sourceEvidenceV1: true,
          upstreamStagingV1: true
        }
      });
      expect(response.headers.get('access-control-allow-origin')).toBe(origin);
      expect(response.headers.get('access-control-allow-origin')).not.toBe('*');
      expect(response.headers.get('access-control-allow-credentials')).toBeNull();
      expect(response.headers.get('cache-control')).toBe('no-store');
      const vary = (response.headers.get('vary') ?? '').toLowerCase();
      expect(vary).toContain('origin');
      expect(vary).toContain('x-cosgallery-bridge-token');
    }
  });

  it('rejects disallowed origins and web-provenance omitted-origin requests with 403 and no ACAO header', async () => {
    const disallowedOrigins = [
      'http://localhost:4141',
      'https://example.com',
      'null',
      'chrome-extension://synthetic',
      `chrome-extension://${'q'.repeat(32)}`,
      `chrome-extension://${'a'.repeat(31)}`,
      `chrome-extension://${'a'.repeat(33)}`,
      'moz-extension://short'
    ];

    for (const origin of disallowedOrigins) {
      const response = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', {
        ...host,
        origin,
        'x-cosgallery-bridge-token': bridgeToken
      });
      expect(response.status, `origin=${origin}`).toBe(403);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      const vary = (response.headers.get('vary') ?? '').toLowerCase();
      expect(vary).toContain('origin');
      expect(vary).toContain('x-cosgallery-bridge-token');
    }

    // Omitted Origin allowed without web headers or with Sec-Fetch-Site: none
    for (const extra of [{}, { 'sec-fetch-site': 'none' }]) {
      const ok = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', {
        ...host,
        'x-cosgallery-bridge-token': bridgeToken,
        ...extra
      });
      expect(ok.status).toBe(200);
      expect(ok.headers.get('access-control-allow-origin')).toBeNull();
    }

    // Omitted Origin rejected when Referer or non-'none' Sec-Fetch-Site is present
    for (const webHeaders of [
      { referer: 'https://example.com/page' },
      { referer: '' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
      { 'sec-fetch-site': 'same-origin' }
    ]) {
      const rejected = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', {
        ...host,
        'x-cosgallery-bridge-token': bridgeToken,
        ...webHeaders
      });
      expect(rejected.status, JSON.stringify(webHeaders)).toBe(403);
      expect(rejected.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('enforces strict OPTIONS preflight, method/header allowlists, and Private Network Access opt-in', async () => {
    for (const method of ['GET', 'POST', 'PATCH']) {
      const preflight = await requestTestApp(app, 'OPTIONS', '/api/archive-bridge/metadata-tasks/claim', {
        ...host,
        origin: chromeOrigin,
        'access-control-request-method': method,
        'access-control-request-headers': 'content-type, x-cosgallery-bridge-token'
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe(chromeOrigin);
      expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();
      expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, POST, PATCH, OPTIONS');
      expect(preflight.headers.get('access-control-allow-headers')).toBe('Content-Type, x-cosgallery-bridge-token');
      expect(preflight.headers.get('access-control-max-age')).toBe('600');
      expect(preflight.headers.get('access-control-allow-private-network')).toBeNull();
    }

    const pnaPreflight = await requestTestApp(app, 'OPTIONS', '/api/archive-bridge/ping', {
      ...host,
      origin: chromeOrigin,
      'access-control-request-method': 'GET',
      'access-control-request-private-network': 'true'
    });
    expect(pnaPreflight.status).toBe(204);
    expect(pnaPreflight.headers.get('access-control-allow-private-network')).toBe('true');

    // Missing Origin on OPTIONS -> 403
    expect((await requestTestApp(app, 'OPTIONS', '/api/archive-bridge/ping', host)).status).toBe(403);

    // Disallowed Origin on OPTIONS -> 403 without ACAO
    const badOrigin = await requestTestApp(app, 'OPTIONS', '/api/archive-bridge/ping', {
      ...host,
      origin: 'https://attacker.invalid',
      'access-control-request-method': 'GET'
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers.get('access-control-allow-origin')).toBeNull();

    // Disallowed method on OPTIONS -> 403 without ACAO
    for (const badMethod of ['DELETE', 'PUT']) {
      const rejected = await requestTestApp(app, 'OPTIONS', '/api/archive-bridge/ping', {
        ...host,
        origin: chromeOrigin,
        'access-control-request-method': badMethod
      });
      expect(rejected.status).toBe(403);
      expect(rejected.headers.get('access-control-allow-origin')).toBeNull();
    }

    // Disallowed requested header on OPTIONS -> 403 without ACAO
    for (const badHeaders of ['authorization', 'content-type, x-custom-header']) {
      const rejected = await requestTestApp(app, 'OPTIONS', '/api/archive-bridge/ping', {
        ...host,
        origin: chromeOrigin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': badHeaders
      });
      expect(rejected.status).toBe(403);
      expect(rejected.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('rejects proxy forwarding headers before OPTIONS/CORS and blocks non-loopback even on OPTIONS', async () => {
    const proxyHeaderCases: Record<string, string>[] = [
      { forwarded: 'for=198.51.100.1' },
      { 'x-forwarded-for': '198.51.100.1' },
      { 'x-forwarded-host': 'localhost:4141' },
      { 'x-forwarded-proto': 'https' },
      { 'x-real-ip': '198.51.100.1' }
    ];

    for (const proxyHeaders of proxyHeaderCases) {
      const getRes = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', {
        ...host,
        origin: chromeOrigin,
        'x-cosgallery-bridge-token': bridgeToken,
        ...proxyHeaders
      });
      expect(getRes.status).toBe(403);
      expect(getRes.body).toEqual({ message: 'Proxy forwarding headers are not allowed on the local archive bridge.' });
      expect(getRes.headers.get('access-control-allow-origin')).toBeNull();

      const optionsRes = await requestTestApp(app, 'OPTIONS', '/api/archive-bridge/ping', {
        ...host,
        origin: chromeOrigin,
        'access-control-request-method': 'GET',
        ...proxyHeaders
      });
      expect(optionsRes.status).toBe(403);
      expect(optionsRes.body).toEqual({ message: 'Proxy forwarding headers are not allowed on the local archive bridge.' });
      expect(optionsRes.headers.get('access-control-allow-origin')).toBeNull();
    }

    // Verify non-loopback remoteAddress is rejected BEFORE OPTIONS/CORS directly on router middleware
    const router = createArchiveBridgeRouter();
    for (const method of ['OPTIONS', 'GET']) {
      const headersSent: Record<string, string> = {};
      let statusCode = 200;
      let jsonBody: unknown = null;
      const fakeReq = {
        method,
        url: '/ping',
        originalUrl: '/api/archive-bridge/ping',
        headers: {
          origin: chromeOrigin,
          'access-control-request-method': 'GET',
          'x-cosgallery-bridge-token': bridgeToken
        },
        socket: { remoteAddress: '203.0.113.5' },
        get(name: string) {
          return this.headers[name.toLowerCase() as keyof typeof this.headers];
        }
      } as unknown as express.Request;
      const fakeRes = {
        setHeader(name: string, value: string) {
          headersSent[name.toLowerCase()] = value;
        },
        getHeader(name: string) {
          return headersSent[name.toLowerCase()];
        },
        vary(field: string) {
          headersSent.vary = headersSent.vary ? `${headersSent.vary}, ${field}` : field;
        },
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(payload: unknown) {
          jsonBody = payload;
          return this;
        },
        end() {
          return this;
        }
      } as unknown as express.Response;

      await new Promise<void>((resolve) => {
        const origJson = fakeRes.json.bind(fakeRes);
        fakeRes.json = (payload: unknown) => {
          const result = origJson(payload);
          resolve();
          return result;
        };
        router(fakeReq, fakeRes, () => resolve());
      });

      expect(statusCode, `non-loopback ${method}`).toBe(403);
      expect(jsonBody).toEqual({ message: 'Archive bridge is available only on loopback.' });
      expect(headersSent['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('defers JSON body parsing until after auth/origin checks and preserves route-scoped body limits', async () => {
    const hugeMalformedJson = `{${'x'.repeat(2_200_000)}`;

    // Unauthenticated huge malformed payload must fail with 401 before body parsing (never 400 or 413)
    const unauth = await sendRawHttp(app, {
      method: 'POST',
      urlPath: '/api/archive-bridge/metadata-tasks/1/validate-source',
      headers: { ...host, 'Content-Type': 'application/json' },
      rawBody: hugeMalformedJson
    });
    expect(unauth.status).toBe(401);

    // Disallowed Origin huge malformed payload must fail with 403 before body parsing
    const badOrigin = await sendRawHttp(app, {
      method: 'POST',
      urlPath: '/api/archive-bridge/metadata-tasks/1/validate-source',
      headers: {
        ...host,
        origin: 'https://evil.invalid',
        'x-cosgallery-bridge-token': bridgeToken,
        'Content-Type': 'application/json'
      },
      rawBody: hugeMalformedJson
    });
    expect(badOrigin.status).toBe(403);

    // Authenticated standard bridge route enforces 256kb bound (rejects > 256kb with 413)
    const oversizedClaim = await sendRawHttp(app, {
      method: 'POST',
      urlPath: '/api/archive-bridge/download-tasks/claim',
      headers: {
        ...host,
        'x-cosgallery-bridge-token': bridgeToken,
        'Content-Type': 'application/json'
      },
      rawBody: JSON.stringify({ workerId: 'w', padding: 'a'.repeat(300_000) })
    });
    expect(oversizedClaim.status).toBe(413);

    // Authenticated validate-source accepts large resourceDirectoryText payloads (> 1.5MB) without 413
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const { ArchiveMetadataTaskService } = await import('../src/services/archive-metadata-task-service.js');
    const creator = new ManagedCreatorService().create({ name: 'BridgeLargePayloadCreator' });
    const metadataService = new ArchiveMetadataTaskService();
    const plan = metadataService.planSelected({ creatorIds: [creator.id], requestId: 'bridge-large-validate' });
    const claimed = metadataService.claim({
      workerId: 'bridge-sec-worker',
      taskIds: plan.taskIds,
      rounds: plan.items.map((item) => ({ taskId: item.task!.id, checkRoundId: item.task!.checkRoundId! }))
    })[0]!;

    const largeValidate = await sendRawHttp(app, {
      method: 'POST',
      urlPath: `/api/archive-bridge/metadata-tasks/${claimed.id}/validate-source`,
      headers: {
        ...host,
        origin: chromeOrigin,
        'x-cosgallery-bridge-token': bridgeToken,
        'Content-Type': 'application/json'
      },
      rawBody: JSON.stringify({
        workerId: 'bridge-sec-worker',
        expectedAttempt: claimed.attemptCount,
        canonicalCreatorId: creator.id,
        postId: 'large-payload-post',
        title: 'BridgeLargePayloadCreator COS写真合集[1套][持续更新]',
        resourceDirectoryText: `BridgeLargePayloadCreator NO.001 One [1P-1MB]\n${'a'.repeat(1_500_000)}`
      })
    });
    expect(largeValidate.status, JSON.stringify(largeValidate.body)).toBe(200);
    expect(largeValidate.body.ok).toBe(true);

    // Unknown bridge route terminates with 404 (never falls through to /api)
    const unknown = await sendRawHttp(app, {
      method: 'GET',
      urlPath: '/api/archive-bridge/does-not-exist',
      headers: {
        ...host,
        'x-cosgallery-bridge-token': bridgeToken
      }
    });
    expect(unknown.status).toBe(404);
  }, 15_000);

  it('enforces failed-auth throttling (20/min -> 429) and authenticated request rate limiting', async () => {
    // Use fresh isolated app instance so failed-auth lockout doesn't affect other tests
    const isolatedApp = createApp();
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const res = await requestTestApp(isolatedApp, 'GET', '/api/archive-bridge/ping', {
        ...host,
        'x-cosgallery-bridge-token': `wrong-token-${attempt}`
      });
      expect(res.status, `attempt ${attempt}`).toBe(401);
    }

    // 21st request (even with valid token) is throttled with 429 during window
    const throttledBad = await requestTestApp(isolatedApp, 'GET', '/api/archive-bridge/ping', {
      ...host,
      'x-cosgallery-bridge-token': 'wrong-token-21'
    });
    expect(throttledBad.status).toBe(429);

    const throttledGood = await requestTestApp(isolatedApp, 'GET', '/api/archive-bridge/ping', {
      ...host,
      'x-cosgallery-bridge-token': bridgeToken
    });
    expect(throttledGood.status).toBe(429);

    // Authenticated rate limiter test with tight custom limit on dedicated router instance
    const miniApp = express();
    miniApp.set('trust proxy', false);
    miniApp.use('/api/archive-bridge', createArchiveBridgeRouter({ requestMax: 5, requestWindowMs: 60_000 }));
    for (let i = 1; i <= 5; i += 1) {
      const ok = await requestTestApp(miniApp, 'GET', '/api/archive-bridge/ping', {
        'x-cosgallery-bridge-token': bridgeToken
      });
      expect(ok.status, `auth req ${i}`).toBe(200);
    }
    const limited = await requestTestApp(miniApp, 'GET', '/api/archive-bridge/ping', {
      'x-cosgallery-bridge-token': bridgeToken
    });
    expect(limited.status).toBe(429);
  });

  it('supports legacy tokens, optional expiration, explicit revocation, fail-closed metadata, and admin rate limit', async () => {
    // 1. Legacy token (hash only, no metadata row) remains valid and non-expiring
    const legacyToken = 'legacy-synthetic-bridge-token-value-1234567890';
    const legacyHash = createHash('sha256').update(legacyToken, 'utf8').digest('hex');
    manager.connection.prepare('DELETE FROM app_settings WHERE key IN (?, ?)').run(
      ARCHIVE_BRIDGE_TOKEN_HASH_KEY,
      ARCHIVE_BRIDGE_TOKEN_META_KEY
    );
    manager.connection.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(
      ARCHIVE_BRIDGE_TOKEN_HASH_KEY,
      legacyHash
    );

    const legacyService = new ArchiveBridgeService(manager.connection);
    expect(legacyService.isConfigured()).toBe(true);
    expect(legacyService.verifyToken(legacyToken)).toBe(true);
    expect(legacyService.getStatus()).toEqual({
      configured: true,
      createdAt: null,
      expiresAt: null,
      expired: false,
      revokedAt: null
    });
    expect(
      (await requestTestApp(app, 'GET', '/api/archive-bridge/ping', { ...host, 'x-cosgallery-bridge-token': legacyToken })).status
    ).toBe(200);

    // 2. Corrupt metadata fails closed on both service and HTTP bridge
    manager.connection.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(
      ARCHIVE_BRIDGE_TOKEN_META_KEY,
      '{corrupt-json'
    );
    expect(legacyService.isConfigured()).toBe(false);
    expect(legacyService.verifyToken(legacyToken)).toBe(false);
    expect(
      (await requestTestApp(app, 'GET', '/api/archive-bridge/ping', { ...host, 'x-cosgallery-bridge-token': legacyToken })).status
    ).toBe(401);

    // Schema-corrupt metadata also fails closed
    manager.connection.prepare('UPDATE app_settings SET value = ? WHERE key = ?').run(
      JSON.stringify({ version: 2, createdAt: 'not-a-date', expiresAt: null, revokedAt: null }),
      ARCHIVE_BRIDGE_TOKEN_META_KEY
    );
    expect(legacyService.isConfigured()).toBe(false);
    expect(legacyService.verifyToken(legacyToken)).toBe(false);

    // 3. Unit-test deterministic expiration with injectable clock
    let clockMs = Date.parse('2026-12-01T00:00:00.000Z');
    const timedService = new ArchiveBridgeService(manager.connection, () => clockMs);
    const expiring = timedService.rotateTokenWithMetadata({ expiresInDays: 7 });
    expect(expiring.createdAt).toBe('2026-12-01T00:00:00.000Z');
    expect(expiring.expiresAt).toBe('2026-12-08T00:00:00.000Z');
    expect(timedService.isConfigured()).toBe(true);
    expect(timedService.verifyToken(expiring.token)).toBe(true);
    expect(timedService.getStatus()).toEqual({
      configured: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      expiresAt: '2026-12-08T00:00:00.000Z',
      expired: false,
      revokedAt: null
    });

    // Advance clock to exact expiration boundary -> expired and invalid
    clockMs = Date.parse('2026-12-08T00:00:00.000Z');
    expect(timedService.isConfigured()).toBe(false);
    expect(timedService.verifyToken(expiring.token)).toBe(false);
    expect(timedService.getStatus()).toEqual({
      configured: false,
      createdAt: '2026-12-01T00:00:00.000Z',
      expiresAt: '2026-12-08T00:00:00.000Z',
      expired: true,
      revokedAt: null
    });

    // 4. Admin HTTP endpoints: viewer denied, POST with no Content-Type/body, POST with expiresInDays, DELETE revocation
    expect((await requestTestApp(app, 'GET', '/api/admin/archive-catalog/bridge-token', { ...host, cookie: viewerCookie })).status).toBe(403);
    expect((await requestTestApp(app, 'POST', '/api/admin/archive-catalog/bridge-token', { ...host, cookie: viewerCookie, 'x-foldergram-intent': '1' })).status).toBe(403);
    expect((await requestTestApp(app, 'DELETE', '/api/admin/archive-catalog/bridge-token', { ...host, cookie: viewerCookie, 'x-foldergram-intent': '1' })).status).toBe(403);

    // POST with NO body and NO Content-Type header (backward compatible with existing client!)
    const noBodyRotate = await sendRawHttp(app, {
      method: 'POST',
      urlPath: '/api/admin/archive-catalog/bridge-token',
      headers: adminHeaders()
    });
    expect(noBodyRotate.status).toBe(200);
    expect(typeof noBodyRotate.body.token).toBe('string');
    expect(noBodyRotate.body.expiresAt).toBeNull();
    expect(
      (await requestTestApp(app, 'GET', '/api/archive-bridge/ping', { ...host, 'x-cosgallery-bridge-token': noBodyRotate.body.token })).status
    ).toBe(200);

    // POST with expiresInDays
    const expiringRotate = await requestTestApp(app, 'POST', '/api/admin/archive-catalog/bridge-token', adminHeaders(), {
      expiresInDays: 30
    });
    expect(expiringRotate.status).toBe(200);
    expect(typeof expiringRotate.body.token).toBe('string');
    expect(typeof expiringRotate.body.expiresAt).toBe('string');

    // Invalid expiresInDays values rejected with 400
    for (const invalidBody of [{ expiresInDays: 0 }, { expiresInDays: 366 }, { expiresInDays: 1.5 }, { expiresInDays: '30' }, { extra: true }]) {
      const bad = await requestTestApp(app, 'POST', '/api/admin/archive-catalog/bridge-token', adminHeaders(), invalidBody);
      expect(bad.status, JSON.stringify(invalidBody)).toBe(400);
    }

    // GET status returns additive metadata fields
    const statusRes = await requestTestApp(app, 'GET', '/api/admin/archive-catalog/bridge-token', adminHeaders());
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toMatchObject({
      configured: true,
      expired: false,
      revokedAt: null
    });
    expect(typeof statusRes.body.createdAt).toBe('string');
    expect(statusRes.body.expiresAt).toBe(expiringRotate.body.expiresAt);

    // DELETE revokes active token immediately
    const revokeRes = await requestTestApp(app, 'DELETE', '/api/admin/archive-catalog/bridge-token', adminHeaders());
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body).toMatchObject({ ok: true, configured: false });
    expect(typeof revokeRes.body.revokedAt).toBe('string');

    expect(
      (await requestTestApp(app, 'GET', '/api/archive-bridge/ping', { ...host, 'x-cosgallery-bridge-token': expiringRotate.body.token })).status
    ).toBe(401);

    const statusAfterRevoke = await requestTestApp(app, 'GET', '/api/admin/archive-catalog/bridge-token', adminHeaders());
    expect(statusAfterRevoke.status).toBe(200);
    expect(statusAfterRevoke.body).toMatchObject({
      configured: false,
      expiresAt: null,
      expired: false,
      revokedAt: revokeRes.body.revokedAt
    });

    // 5. Admin mutation rate limit (30/min across POST & DELETE)
    // We already executed 2 valid POST + 5 invalid POST (still counted by limiter) + 1 DELETE = 8 mutations above.
    let saw429 = false;
    for (let i = 0; i < 35; i += 1) {
      const res = await requestTestApp(app, 'POST', '/api/admin/archive-catalog/bridge-token', adminHeaders(), {});
      if (res.status === 429) {
        saw429 = true;
        break;
      }
      expect(res.status).toBe(200);
    }
    expect(saw429).toBe(true);
  });
});
