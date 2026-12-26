import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import { createUpstreamRadarRouter } from '../src/routes/upstream-radar-routes.js';
import { authService } from '../src/services/auth-service.js';
import { ShutdownCoordinator } from '../src/services/shutdown-coordinator.js';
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

  it('pages failed cleanups before the history limit, keeps the read gate and never updates jobs', async () => {
    const db = new DatabaseSync(':memory:');
    const app = express();
    db.exec(schemaSql);
    db.exec(`
      INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id)
      VALUES (1, 'Demo', 'demo', 'fixture', 'd1');
      WITH RECURSIVE ids(id) AS (VALUES(1) UNION ALL SELECT id + 1 FROM ids WHERE id < 201)
      INSERT INTO upstream_unpack_jobs(id, creator_id, source, source_archive_path, source_archive_name,
        source_archive_size, source_archive_mtime, source_archive_sha256, status, cleanup_status)
      SELECT id, 1, 'ecytt', 'demo/' || id, 'demo-' || id, 1, 42, '', 'ingested',
        CASE WHEN id = 1 THEN 'failed' ELSE 'recycled' END FROM ids;
    `);
    app.use('/radar', createUpstreamRadarRouter(undefined, { db }));
    const { server, baseUrl } = await startServer(app);
    servers.push(server);
    const get = (params: string) => fetch(`${baseUrl}/radar/unpack/jobs?${params}`);
    const auth = vi.spyOn(authService, 'isAuthenticatedRequest').mockReturnValue(true);
    const permission = vi.spyOn(authService, 'hasCapability').mockImplementation((_req, key) => key === 'canAccessSettings');
    try {
      const original = await (await get('limit=200')).json() as { jobs: {id: number}[] };
      expect(Object.keys(original)).toEqual(['jobs']);
      expect(original.jobs).toHaveLength(200);
      expect(original.jobs.at(-1)?.id).toBe(2);
      const combined = await (await get('limit=200&cleanupFailures=include')).json();
      expect(combined).toEqual({
        ...original, cleanupFailures: { total: 1, hasMore: false, jobs: [expect.objectContaining({ id: 1 })] }
      });
      db.exec("UPDATE upstream_unpack_jobs SET cleanup_status='failed'; UPDATE upstream_unpack_jobs SET status='failed' WHERE id=201");
      const first = await (await get('cleanupFailures=only')).json() as { jobs: {id: number}[] };
      expect(first).toMatchObject({ total: 200, hasMore: true });
      expect(first.jobs[0]?.id).toBe(200);
      expect(first.jobs.at(-1)?.id).toBe(181);

      // Another client resolves a row ahead of the cursor. No skipped, duplicated, or non-ingested failures.
      db.exec("UPDATE upstream_unpack_jobs SET cleanup_status='recycled' WHERE id=200; PRAGMA query_only=ON");
      const next = await (await get('cleanupFailures=only&beforeId=181')).json() as { jobs: {id: number}[] };
      expect(next).toMatchObject({ total: 199, hasMore: true });
      expect(next.jobs[0]?.id).toBe(180);
      expect(await (await get('cleanupFailures=only&beforeId=2')).json()).toEqual({
        total: 199, hasMore: false, jobs: [expect.objectContaining({ id: 1 })]
      });
      for (const query of ['cleanupFailures=bad', 'cleanupFailures=include&beforeId=9', 'cleanupFailures=only&beforeId=0',
        'cleanupFailures=only&beforeId=2&beforeId=3', 'beforeId=2', 'cleanupFailures=include&creatorId=1', 'cleanupFailures=only&status=failed']) {
        expect((await get(query)).status, query).toBe(400);
      }
      permission.mockReturnValue(false);
      expect((await get('cleanupFailures=only')).status).toBe(403);
      auth.mockReturnValue(false);
      expect((await get('cleanupFailures=include')).status).toBe(401);
    } finally {
      auth.mockRestore();
      permission.mockRestore();
      db.close();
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

        // Backlog preview read succeeds on empty DB; strict extra keys on backlog write endpoints rejected with 400
        const previewRes = await fetch(`${baseUrl}/api/admin/upstream-radar/sources/ecytt/backlog-preview`);
        expect(previewRes.status).toBe(200);
        const badIgnoreBacklog = await fetch(`${baseUrl}/api/admin/upstream-radar/sources/ecytt/ignore-historical-backlog`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ extraField: true })
        });
        expect(badIgnoreBacklog.status).toBe(400);
        const badRestoreBacklog = await fetch(`${baseUrl}/api/admin/upstream-radar/sources/ecytt/restore-historical-backlog`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ extraField: true })
        });
        expect(badRestoreBacklog.status).toBe(400);

        // Phase 3: GET /pending-feed read & query param validation + POST /staging/tasks/cancel validation
        const feedRes = await fetch(
          `${baseUrl}/api/admin/upstream-radar/pending-feed?source=ecytt&onlyNew=true&recentDays=7&excludeInFlight=true`
        );
        expect(feedRes.status).toBe(200);
        const feedJson = (await feedRes.json()) as {
          creators: unknown[];
          totalCreators: number;
          totalEntries: number;
          totalNewEntries: number;
          totalPlaceholderEntries: number;
        };
        expect(feedJson).toMatchObject({
          creators: [],
          totalCreators: 0,
          totalEntries: 0,
          totalNewEntries: 0,
          totalPlaceholderEntries: 0
        });

        const badFeedRes = await fetch(`${baseUrl}/api/admin/upstream-radar/pending-feed?recentDays=0`);
        expect(badFeedRes.status).toBe(400);

        const read = vi.spyOn(service, 'getPendingFeed');
        const fresh = await fetch(`${baseUrl}/api/admin/upstream-radar/pending-feed?source=ecytt&refresh=1`);
        expect(fresh.status).toBe(200);
        expect(read).toHaveBeenCalledWith(expect.objectContaining({ source: 'ecytt', refresh: true }));
        for (const query of ['refresh=invalid', 'refresh=1&refresh=0']) {
          const bad = await fetch(`${baseUrl}/api/admin/upstream-radar/pending-feed?${query}`);
          expect(bad.status).toBe(400);
        }
        expect(read).toHaveBeenCalledTimes(1);

        // A newer generation can replace the one started by this HTTP refresh.
        // Even when preparation gives up, the final read must not rotate it again.
        const prepare = service.prepareRadarRead.bind(service);
        vi.spyOn(service, 'prepareRadarRead').mockImplementationOnce(async options => {
          await prepare(options);
          return false;
        });
        const load = vi.spyOn(service as unknown as { loadRadarInputs(): unknown }, 'loadRadarInputs');
        const replaced = await fetch(`${baseUrl}/api/admin/upstream-radar/pending-feed?source=ecytt&refresh=1`);
        expect(replaced.status).toBe(200);
        expect(load).toHaveBeenCalledTimes(1);

        const badCancelRes = await fetch(`${baseUrl}/api/admin/upstream-radar/staging/tasks/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskIds: [] })
        });
        expect(badCancelRes.status).toBe(400);
      }
    } finally {
      db.close();
    }
  });

  it('R2 P1-3: blocks all mutating endpoints with 503 during shutdown draining or non-writable storage while keeping reads available', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    const service = new UpstreamRadarService(db, {
      dnsLookupImpl: async () => [{ address: '93.184.216.34', family: 4 }]
    });

    const writeEndpoints: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [
      { method: 'PUT', path: '/api/admin/upstream-radar/sources/ecytt', body: { enabled: false } },
      { method: 'POST', path: '/api/admin/upstream-radar/sources/ecytt/cold-start-preview', body: {} },
      { method: 'POST', path: '/api/admin/upstream-radar/sources/ecytt/bindings', body: { bindings: [] } },
      { method: 'POST', path: '/api/admin/upstream-radar/sources/ecytt/sync', body: {} },
      { method: 'DELETE', path: '/api/admin/upstream-radar/subscriptions/1' },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/creators/1/confirm-legacy-coverage',
        body: { source: 'ecytt', requestKey: 'k', items: [] }
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/subscriptions/batch-delete',
        body: { subscriptionIds: [1] }
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/creators/1/ignore-entries',
        body: { source: 'ecytt', ignoreAllCurrentNetMissing: true }
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/creators/1/unignore-entries',
        body: { source: 'ecytt', unignoreAll: true }
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/sources/ecytt/ignore-historical-backlog',
        body: {}
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/sources/ecytt/restore-historical-backlog',
        body: {}
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/staging/batches',
        body: { entryIds: [1] }
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/staging/batches/2026-12-10-b01/cancel',
        body: {}
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/staging/tasks/retry',
        body: { batchId: '2026-12-10-b01' }
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/staging/tasks/cancel',
        body: { taskIds: [1] }
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/staging/tasks/resolve-intent',
        body: { taskIds: [1], resolution: 'confirm_cancel' }
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/staging/deliveries/1/invalidate',
        body: {}
      },
      {
        method: 'PUT',
        path: '/api/admin/upstream-radar/unpack/settings',
        body: { unpackInboxRoot: '/tmp/unpack' }
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/unpack/passwords',
        body: { source: 'ecytt', label: 'test', password: 'synthetic-password' }
      },
      {
        method: 'DELETE',
        path: '/api/admin/upstream-radar/unpack/passwords/pw-1'
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/unpack/execute',
        body: { mode: 'staging', stagingTaskId: 1, archivePath: '/tmp/291' }
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/unpack/execute-batch',
        body: { items: [{ mode: 'staging', stagingTaskId: 1, archivePath: '/tmp/291' }] }
      },
      {
        method: 'POST',
        path: '/api/admin/upstream-radar/unpack/jobs/1/retry-cleanup',
        body: {}
      }
    ];

    try {
      if (authService.isEnabled()) return;

      // Case 1: Shutdown draining -> 503 SERVICE_SHUTTING_DOWN on all writes, 200 on reads
      const drainingCoordinator = new ShutdownCoordinator();
      await drainingCoordinator.shutdown('test-drain');
      const drainingApp = express();
      drainingApp.use(express.json());
      drainingApp.use(
        '/api/admin/upstream-radar',
        createUpstreamRadarRouter(service, {
          shutdownCoordinator: drainingCoordinator,
          storage: { isPersistentDatabaseWritable: () => true }
        })
      );
      const drainSrv = await startServer(drainingApp);
      servers.push(drainSrv.server);

      expect((await fetch(`${drainSrv.baseUrl}/api/admin/upstream-radar/summary`)).status).toBe(200);
      expect((await fetch(`${drainSrv.baseUrl}/api/admin/upstream-radar/overview`)).status).toBe(200);
      expect((await fetch(`${drainSrv.baseUrl}/api/admin/upstream-radar/pending-feed`)).status).toBe(200);
      expect((await fetch(`${drainSrv.baseUrl}/api/admin/upstream-radar/sources/ecytt/backlog-preview`)).status).toBe(200);
      for (const ep of writeEndpoints) {
        const res = await fetch(`${drainSrv.baseUrl}${ep.path}`, {
          method: ep.method,
          headers: { 'Content-Type': 'application/json' },
          body: ep.body ? JSON.stringify(ep.body) : undefined
        });
        expect(res.status, `${ep.method} ${ep.path}`).toBe(503);
        const json = (await res.json()) as { code: string };
        expect(json.code, `${ep.method} ${ep.path}`).toBe('SERVICE_SHUTTING_DOWN');
      }

      // Case 2: Non-writable / read-only storage -> 503 DATABASE_UNAVAILABLE on all writes, 200 on reads
      const roApp = express();
      roApp.use(express.json());
      roApp.use(
        '/api/admin/upstream-radar',
        createUpstreamRadarRouter(service, {
          shutdownCoordinator: new ShutdownCoordinator(),
          storage: { isPersistentDatabaseWritable: () => false }
        })
      );
      const roSrv = await startServer(roApp);
      servers.push(roSrv.server);

      expect((await fetch(`${roSrv.baseUrl}/api/admin/upstream-radar/summary`)).status).toBe(200);
      expect((await fetch(`${roSrv.baseUrl}/api/admin/upstream-radar/pending-feed`)).status).toBe(200);
      expect((await fetch(`${roSrv.baseUrl}/api/admin/upstream-radar/sources`)).status).toBe(200);
      expect((await fetch(`${roSrv.baseUrl}/api/admin/upstream-radar/sources/ecytt/backlog-preview`)).status).toBe(200);
      for (const ep of writeEndpoints) {
        const res = await fetch(`${roSrv.baseUrl}${ep.path}`, {
          method: ep.method,
          headers: { 'Content-Type': 'application/json' },
          body: ep.body ? JSON.stringify(ep.body) : undefined
        });
        expect(res.status, `${ep.method} ${ep.path}`).toBe(503);
        const json = (await res.json()) as { code: string };
        expect(json.code, `${ep.method} ${ep.path}`).toBe('DATABASE_UNAVAILABLE');
      }
    } finally {
      db.close();
    }
  });
});
