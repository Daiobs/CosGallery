import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { requestTestApp } from './http-test-utils.js';

describe.sequential('Phase 2A retired Costuan roster/metadata/creator-sync HTTP routes', () => {
  let app: express.Application;
  let root: string;
  let creatorId: number;
  let db: typeof import('../src/db/database.js')['databaseManager'];
  let bridgeHeaders: Record<string, string>;
  const headers = { 'x-foldergram-intent': '1' };
  const admin = '/api/admin/archive-catalog';
  const bridge = '/api/archive-bridge';

  const snapshot = () => JSON.stringify(
    db.connection
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => {
        const name = String(row.name);
        return [name, db.connection.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()];
      })
  );

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'roster-handoff-routes-'));
    await fs.mkdir(path.join(root, 'gallery'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    for (const [key, leaf] of Object.entries({
      DATA_ROOT: '',
      DB_DIR: 'db',
      GALLERY_ROOT: 'gallery',
      THUMBNAILS_DIR: 'thumbnails',
      PREVIEWS_DIR: 'previews'
    })) {
      vi.stubEnv(key, path.join(root, leaf));
    }
    vi.resetModules();
    db = (await import('../src/db/database.js')).databaseManager;
    app = (await import('../src/app.js')).createApp();
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    creatorId = new ManagedCreatorService().create({ name: 'HttpFirst', rating: 'R18', aliases: ['HttpAlias'] }).id;
    const { ArchiveBridgeService } = await import('../src/services/archive-bridge-service.js');
    bridgeHeaders = { 'x-cosgallery-bridge-token': new ArchiveBridgeService().rotateToken() };
  });

  afterAll(async () => {
    db.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('retires all legacy Costuan metadata-tasks, download-tasks, and creator-sync admin routes with 404 and zero DB mutation', async () => {
    const before = snapshot();
    const retiredAdminCalls: Array<[string, string, unknown?]> = [
      ['GET', `${admin}/metadata-tasks/candidates?q=HttpAlias`],
      ['POST', `${admin}/metadata-tasks/plan-selected`, { creatorIds: [creatorId], requestId: 'retired-round' }],
      ['GET', `${admin}/metadata-tasks`],
      ['POST', `${admin}/metadata-tasks/plan`, {}],
      ['GET', `${admin}/download-tasks`],
      ['POST', `${admin}/download-tasks/plan`, { targetRoot: path.join(root, 'inbox') }],
      ['GET', `${admin}/creator-sync/roster`],
      ['GET', `${admin}/creator-sync/source-reuse`],
      ['GET', `${admin}/creator-sync/stats`],
      ['GET', `${admin}/creator-sync/metadata-creators`],
      ['GET', `${admin}/download-creators`],
      ['GET', `${admin}/download-task-page?creatorId=${creatorId}`]
    ];
    for (const [method, url, body] of retiredAdminCalls) {
      const response = await requestTestApp(app, method, url, headers, body);
      expect(response.status, `${method} ${url}`).toBe(404);
    }
    expect(snapshot()).toBe(before);
    // Retained roster & creator detail routes stay healthy
    const roster = await requestTestApp(app, 'GET', `${admin}?page=1&limit=10`);
    expect(roster.status).toBe(200);
    expect(roster.body.total).toBe(1);
    const detail = await requestTestApp(app, 'GET', `${admin}/creators/${creatorId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.impact).not.toHaveProperty('unfinishedDownloadTasks');
  });

  it('retires all 12 legacy Costuan bridge routes with 404 while preserving /ping and upstream-staging bridge protocol', async () => {
    expect((await requestTestApp(app, 'GET', `${bridge}/ping`)).status).toBe(401);
    const ping = await requestTestApp(app, 'GET', `${bridge}/ping`, bridgeHeaders);
    expect(ping.status).toBe(200);
    expect(ping.body).toEqual({
      ok: true,
      service: 'cosgallery-archive-bridge',
      version: 4,
      capabilities: { upstreamStagingV1: true, upstreamStagingMultiSourceClaim: true }
    });

    const before = snapshot();
    const retiredBridgeCalls: Array<[string, string, unknown?]> = [
      ['GET', `${bridge}/creator-sync/roster`],
      ['GET', `${bridge}/creator-sync/source-reuse`],
      ['GET', `${bridge}/creator-sync/stats`],
      ['GET', `${bridge}/creator-sync/metadata-creators`],
      ['GET', `${bridge}/download-creators`],
      ['GET', `${bridge}/download-task-page?creatorId=${creatorId}`],
      ['POST', `${bridge}/creator-sync/checks`, { creatorIds: [creatorId], requestId: 'retired' }],
      ['GET', `${bridge}/metadata-tasks`],
      ['POST', `${bridge}/metadata-tasks/claim`, { workerId: 'w', taskIds: [1] }],
      ['PATCH', `${bridge}/metadata-tasks/1`, { workerId: 'w', status: 'failed' }],
      ['POST', `${bridge}/metadata-tasks/1/source-evidence`, { workerId: 'w' }],
      ['POST', `${bridge}/metadata-tasks/1/validate-source`, { workerId: 'w' }],
      ['POST', `${bridge}/metadata-tasks/1/validate-directory`, { workerId: 'w' }],
      ['POST', `${bridge}/metadata-tasks/finalize-selected`, { workerId: 'w', creatorIds: [creatorId], taskIds: [1] }],
      ['POST', `${bridge}/metadata-tasks/finalize`, {}],
      ['GET', `${bridge}/download-tasks`],
      ['POST', `${bridge}/download-tasks/claim`, { workerId: 'w' }],
      ['PATCH', `${bridge}/download-tasks/1`, { status: 'failed' }]
    ];
    for (const [method, url, body] of retiredBridgeCalls) {
      const response = await requestTestApp(app, method, url, bridgeHeaders, body);
      expect(response.status, `${method} ${url}`).toBe(404);
    }
    expect(snapshot()).toBe(before);

    // Retained CosGalleryUpstreamStager v0.2.0 summary endpoint remains functional
    const summary = await requestTestApp(app, 'GET', `${bridge}/upstream-staging/summary`, bridgeHeaders);
    expect(summary.status).toBe(200);
    expect(summary.body).toHaveProperty('activeBatches');
  });
});
