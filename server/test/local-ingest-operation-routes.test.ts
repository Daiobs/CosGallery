import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestTestApp as requestApp } from './http-test-utils.js';

describe.sequential('Phase 2A retired /api/admin/local-ingest/* routes and retained coordinator exclusivity', () => {
  let tempRoot = '';
  let app: express.Application;
  let release!: () => void;
  let active: Promise<void>;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'foldergram-local-operation-routes-'));
    const dataRoot = path.join(tempRoot, 'data');
    const galleryRoot = path.join(tempRoot, 'gallery');
    await Promise.all([
      fs.mkdir(dataRoot, { recursive: true }),
      fs.mkdir(galleryRoot, { recursive: true })
    ]);
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATA_ROOT', dataRoot);
    vi.stubEnv('GALLERY_ROOT', galleryRoot);
    vi.stubEnv('DB_DIR', path.join(dataRoot, 'db'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(dataRoot, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(dataRoot, 'previews'));
    vi.resetModules();

    const { createApp } = await import('../src/app.js');
    const { databaseManager } = await import('../src/db/database.js');
    const { localIngestOperationCoordinator } = await import('../src/services/local-ingest-operation-coordinator.js');
    const database = databaseManager.connection;
    const now = new Date().toISOString();
    database.prepare(
      `INSERT INTO archive_catalog_creators (
         id, canonical_name, normalized_name, preference, effective_rating,
         seed_source, seed_source_creator_id, created_at, updated_at
       ) VALUES (1, 'Creator Alpha', 'creatoralpha', 'liked', 'R15', 'test', 'creator-1', ?, ?)`
    ).run(now, now);
    const gate = new Promise<void>((resolve) => { release = resolve; });
    active = localIngestOperationCoordinator.run(
      { state: 'scanning', kind: 'scan', message: 'active scan' },
      () => gate
    );
    app = createApp();
  });

  afterEach(async () => {
    release();
    await active;
    const { databaseManager } = await import('../src/db/database.js');
    databaseManager.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('returns 404 for every retired /api/admin/local-ingest/* endpoint', async () => {
    const mutationHeaders = { 'x-foldergram-intent': '1' };
    const retiredCalls: Array<[string, string, Record<string, string>, unknown?]> = [
      ['GET', '/api/admin/local-ingest/settings', {}],
      ['GET', '/api/admin/local-ingest/archive-password', {}],
      ['GET', '/api/admin/local-ingest/operation', {}],
      ['GET', '/api/admin/local-ingest/jobs', {}],
      ['GET', '/api/admin/local-ingest/inbox-creators', {}],
      ['PUT', '/api/admin/local-ingest/settings', mutationHeaders, {}],
      ['POST', '/api/admin/local-ingest/settings/validate', mutationHeaders, {}],
      ['PUT', '/api/admin/local-ingest/allowlist', mutationHeaders, { allowlist: [] }],
      ['POST', '/api/admin/local-ingest/recycle-bin-smoke-test', mutationHeaders, {}],
      ['POST', '/api/admin/local-ingest/scan', mutationHeaders, {}],
      ['POST', '/api/admin/local-ingest/run', mutationHeaders, {}],
      ['POST', '/api/admin/local-ingest/jobs/1/run', mutationHeaders, {}],
      ['POST', '/api/admin/local-ingest/jobs/1/retry-cleanup', mutationHeaders, {}]
    ];
    for (const [method, url, headers, body] of retiredCalls) {
      const response = await requestApp(app, method, url, headers, body);
      expect(response.status, `${method} ${url}`).toBe(404);
    }
  });

  it('still enforces 409 coordinator exclusivity on retained managed-creator directory & destination routes', async () => {
    const mutationHeaders = { 'x-foldergram-intent': '1' };
    const responses = await Promise.all([
      requestApp(app, 'PUT', '/api/admin/archive-catalog/creators/1/ingest-destination', mutationHeaders, {
        localCreatorFolderId: null
      }),
      requestApp(app, 'PUT', '/api/admin/archive-catalog/creators/1/directory-settings', mutationHeaders, {
        linkedFolderIds: [],
        preferredGalleryFolderId: null,
        expectedRevision: 'rev'
      }),
      requestApp(app, 'POST', '/api/admin/archive-catalog/local-creator-folders/1/link', mutationHeaders, {
        creatorId: 1
      }),
      requestApp(app, 'POST', '/api/admin/archive-catalog/local-creator-folders/1/unlink', mutationHeaders, {
        confirm: true
      })
    ]);
    for (const response of responses) {
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        code: 'LOCAL_INGEST_OPERATION_ACTIVE',
        operation: { state: 'scanning', kind: 'scan' }
      });
    }
  });
});
