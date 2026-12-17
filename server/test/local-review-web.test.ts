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
});
