import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import { localReviewWebSchemaSql } from '../src/db/local-review-web-schema.js';
import { LocalReviewWebService, localReviewTargetSchema } from '../src/services/local-review-web-service.js';
import { createLocalReviewRouter } from '../src/routes/local-review-routes.js';
import { requestTestApp } from './http-test-utils.js';

const fixtures: Array<{ root: string; db: DatabaseSync }> = [];

async function setupReviewRouter() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-review-web-phase2a-'));
  const gallery = path.join(root, 'gallery');
  await fs.mkdir(gallery, { recursive: true });
  const db = new DatabaseSync(path.join(root, 'db.sqlite'));
  fixtures.push({ root, db });
  db.exec(schemaSql);
  db.exec(localReviewWebSchemaSql);
  db.exec(`INSERT INTO archive_catalog_creators(id,canonical_name,normalized_name,preference,effective_rating,seed_source,seed_source_creator_id)
    VALUES(1,'中文 博主','中文博主','liked','R15','test','review');`);
  const service = new LocalReviewWebService(db, { galleryRoot: gallery });
  const app = express();
  app.use(express.json());
  app.use('/review', createLocalReviewRouter(service));
  return { root, db, service, app };
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    fixture.db.close();
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

describe.sequential('Phase 2A LocalReviewWebService stage3 retirement', () => {
  it('rejects kind=stage3 in schema, service, GET /target, and POST /sessions without creating review rows', async () => {
    const { db, service, app } = await setupReviewRouter();

    expect(() => localReviewTargetSchema.parse({ kind: 'stage3', jobId: 1 })).toThrow();
    expect(() => service.target({ kind: 'stage3', jobId: 1 }, 1)).toThrow();
    expect(() => service.create({ creatorId: 1, target: { kind: 'stage3', jobId: 1 }, requestKey: 'stage3-req' })).toThrow();

    const targetRes = await requestTestApp(app, 'GET', '/review/target?creatorId=1&kind=stage3&jobId=1');
    expect(targetRes.status).toBe(400);
    expect(targetRes.body).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });

    const createRes = await requestTestApp(app, 'POST', '/review/sessions', {}, {
      creatorId: 1,
      target: { kind: 'stage3', jobId: 1 },
      requestKey: 'stage3-http-req'
    });
    expect(createRes.status).toBe(400);
    expect(createRes.body).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });

    expect(db.prepare('SELECT COUNT(*) AS n FROM local_review_web_sessions').get()).toEqual({ n: 0 });
  });

  it('continues accepting kind=admission validation cleanly on schema and router', async () => {
    const { app } = await setupReviewRouter();
    expect(localReviewTargetSchema.parse({ kind: 'admission', planId: 'plan-1', itemKey: 'item-1' })).toEqual({
      kind: 'admission',
      planId: 'plan-1',
      itemKey: 'item-1'
    });

    // Non-existent plan reaches domain check (409 LOCAL_REVIEW_BLOCKED), proving admission target passed schema validation
    const res = await requestTestApp(app, 'GET', '/review/target?creatorId=1&kind=admission&planId=plan-1&itemKey=item-1');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, code: 'LOCAL_REVIEW_BLOCKED' });
  });

  it('fails closed on pre-existing historical stage3 sessions in get/execute/refresh/retry with 409 and zero DB mutation', async () => {
    const { db, app } = await setupReviewRouter();
    const now = '2026-12-17T00:00:00.000Z';
    const readyBaseline = JSON.stringify({
      rulesVersion: 4,
      title: 'Legacy Stage3',
      root: '/tmp/legacy',
      quarantineRoot: '/tmp/legacy-q',
      files: [{ relativePath: '01.jpg', size: 100, kind: 'image', issue: null, message: 'ok', allowedActions: [], suggestedAction: null }]
    });
    db.prepare(
      `INSERT INTO local_review_web_sessions(
         id, creator_id, target_key, target_json, request_key, status, phase, owner_pid,
         title, total_files, issue_count, baseline_json, created_at, updated_at
       ) VALUES
         ('legacy-s3-ready', 1, 'stage3:7', '{"kind":"stage3","jobId":7}', 'req-s3-ready', 'ready', 'ready', NULL, 'Legacy Stage3', 1, 0, ?, ?, ?),
         ('legacy-s3-failed', 1, 'stage3:8', '{"kind":"stage3","jobId":8}', 'req-s3-failed', 'failed', 'failed', NULL, 'Legacy Stage3 Failed', 1, 0, ?, ?, ?)`
    ).run(readyBaseline, now, now, readyBaseline, now, now);

    // GET stays readable for audit inspection but never advertises refreshability
    const getReady = await requestTestApp(app, 'GET', '/review/sessions/legacy-s3-ready');
    expect(getReady.status).toBe(200);
    expect(getReady.body).toMatchObject({
      sessionId: 'legacy-s3-ready',
      canRefresh: false,
      previewNeedsRefresh: false,
      status: 'ready'
    });

    // execute on a ready historical stage3 session must fail closed synchronously with 409 and never mutate choices_json/status
    const execRes = await requestTestApp(app, 'POST', '/review/sessions/legacy-s3-ready/execute', {}, {
      requestKey: 'exec-legacy-s3',
      confirmed: true,
      note: 'Attempt retired stage3 execute',
      choices: []
    });
    expect(execRes.status).toBe(409);
    expect(execRes.body).toMatchObject({ ok: false, code: 'LOCAL_REVIEW_BLOCKED' });
    expect(
      db.prepare('SELECT status, choices_json, execute_key FROM local_review_web_sessions WHERE id = ?').get('legacy-s3-ready')
    ).toEqual({ status: 'ready', choices_json: null, execute_key: null });

    // refresh and retry on historical stage3 sessions fail closed with 409 (never misleading 400 INVALID_REQUEST)
    const refreshRes = await requestTestApp(app, 'POST', '/review/sessions/legacy-s3-ready/refresh', {}, {
      requestKey: 'refresh-legacy-s3'
    });
    expect(refreshRes.status).toBe(409);
    expect(refreshRes.body).toMatchObject({ ok: false, code: 'LOCAL_REVIEW_BLOCKED' });

    const retryRes = await requestTestApp(app, 'POST', '/review/sessions/legacy-s3-failed/retry', {}, {
      requestKey: 'retry-legacy-s3'
    });
    expect(retryRes.status).toBe(409);
    expect(retryRes.body).toMatchObject({ ok: false, code: 'LOCAL_REVIEW_BLOCKED' });
    expect(
      db.prepare('SELECT status FROM local_review_web_sessions WHERE id = ?').get('legacy-s3-failed')
    ).toEqual({ status: 'failed' });
  });
});
