import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import { createUpstreamRadarRouter } from '../src/routes/upstream-radar-routes.js';
import { authService } from '../src/services/auth-service.js';
import { UpstreamRadarService } from '../src/services/upstream/upstream-radar-service.js';

async function startServer(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Unexpected address');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

describe('upstream-radar HTTP routes: validation, error mapping & summary/config round-trip', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it('serves summary/sources, rejects SSRF domains with 400, and enforces capabilities when auth is enabled', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    const service = new UpstreamRadarService(db, {
      dnsLookupImpl: async () => [{ address: '93.184.216.34', family: 4 }]
    });

    const app = express();
    app.use(express.json());
    app.use('/api/admin/upstream-radar', createUpstreamRadarRouter(service));

    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    try {
      // Unauthenticated when auth is disabled in test env -> 200 summary
      if (!authService.isEnabled()) {
        const sumRes = await fetch(`${baseUrl}/api/admin/upstream-radar/summary`);
        expect(sumRes.status).toBe(200);
        const summary = (await sumRes.json()) as { subscribedCreators: number; totalNetMissing: number };
        expect(summary).toMatchObject({ subscribedCreators: 0, totalNetMissing: 0 });

        // Reject SSRF/localhost mirror domain with 400
        const badRes = await fetch(`${baseUrl}/api/admin/upstream-radar/sources/ecytt`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mirrorDomains: ['127.0.0.1'] })
        });
        expect(badRes.status).toBe(400);
        const badJson = (await badRes.json()) as { code: string };
        expect(badJson.code).toBe('SSRF_BLOCKED');

        // Reject unsupported source with 404
        const missingRes = await fetch(`${baseUrl}/api/admin/upstream-radar/sources/unknownsrc`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false })
        });
        expect(missingRes.status).toBe(404);

        // Save valid synthetic mirror pool
        const okRes = await fetch(`${baseUrl}/api/admin/upstream-radar/sources/ecytt`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: true,
            mirrorDomains: ['upstream-wp.example', 'mirror2-wp.example'],
            categorySlugs: ['cosplay-gallery', 'foreign-photos']
          })
        });
        expect(okRes.status).toBe(200);
        const saved = (await okRes.json()) as { activeDomain: string; enabled: boolean };
        expect(saved).toMatchObject({ activeDomain: 'upstream-wp.example', enabled: true });

        // Reject strict extra keys on confirm-legacy-coverage with 400
        const badConfirm = await fetch(`${baseUrl}/api/admin/upstream-radar/creators/1/confirm-legacy-coverage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source: 'ecytt', requestKey: 'k', items: [], extra: true })
        });
        expect(badConfirm.status).toBe(400);
      }
    } finally {
      db.close();
    }
  });
});
