import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import { localReviewWebSchemaSql } from '../src/db/local-review-web-schema.js';
import { LocalReviewWebService, localReviewTargetSchema } from '../src/services/local-review-web-service.js';
import { createLocalReviewRouter } from '../src/routes/local-review-routes.js';
import { requestTestApp } from './http-test-utils.js';

const fixtures: Array<{ root: string; db: DatabaseSync }> = [];
const admissionCloses: Array<() => void> = [];
const admissionRoots: string[] = [];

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

async function setupAdmissionReviewFixture(
  extra: Record<string, Buffer> = { '坏图.jpg': Buffer.alloc(0) },
  options: {
    beforeCreate?: (mods: {
      processRunner: typeof import('../src/utils/run-process.js');
      appConfig: typeof import('../src/config/env.js')['appConfig'];
    }) => void;
  } = {}
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-review-web-admission-sec-'));
  admissionRoots.push(root);
  const inbox = path.join(root, '等待区');
  const gallery = path.join(root, '图库');
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('COS_GALLERY_MODE', '1');
  vi.stubEnv('PUBLIC_DEMO_MODE', '0');
  for (const [name, location] of Object.entries({
    DATA_ROOT: path.join(root, 'data'),
    DB_DIR: path.join(root, 'db'),
    GALLERY_ROOT: gallery,
    THUMBNAILS_DIR: path.join(root, 'thumbs'),
    PREVIEWS_DIR: path.join(root, 'previews')
  })) {
    vi.stubEnv(name, location);
    await fs.mkdir(location, { recursive: true });
  }
  await fs.mkdir(inbox);
  vi.resetModules();

  const { databaseManager } = await import('../src/db/database.js');
  admissionCloses.push(() => databaseManager.close());
  const db = databaseManager.connection;
  const { localReviewWebSchemaSql: liveReviewSchema } = await import('../src/db/local-review-web-schema.js');
  db.exec(liveReviewSchema);
  const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
  const creatorService = new ManagedCreatorService(db, gallery);
  const creatorId = creatorService.create({ name: '审核 博主', rating: 'R15', preference: 'liked' }).id;
  const foreignCreatorId = creatorService.create({ name: '无关 博主', rating: 'R15', preference: 'liked' }).id;

  const { LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js');
  const folder = new LocalFolderAdmissionService(db, gallery);
  const workName = '审核 博主 NO.007 安全验证 [标题]';
  const workDir = path.join(inbox, workName);
  await fs.mkdir(workDir);
  await sharp({ create: { width: 16, height: 24, channels: 3, background: '#112244' } })
    .jpeg()
    .toFile(path.join(workDir, '正常.jpg'));
  for (const [filename, bytes] of Object.entries(extra)) {
    await fs.writeFile(path.join(workDir, filename), bytes);
  }

  const preview = await folder.preview({ creatorId, inputRoot: inbox, directories: [workName] });
  const plan = {
    ...preview,
    confirmed: true,
    items: preview.items.map((item) => ({ ...item, reason: '隔离用户确认独立作品' }))
  };
  const { scannerService } = await import('../src/services/scanner-service.js');
  const failOnce = vi
    .spyOn(scannerService, 'scanCosCreators')
    .mockRejectedValueOnce(new Error('Synthetic after-move interruption'));
  await expect(folder.apply(plan)).rejects.toThrow('after-move');
  failOnce.mockRestore();

  const processRunner = await import('../src/utils/run-process.js');
  const { appConfig } = await import('../src/config/env.js');
  options.beforeCreate?.({ processRunner, appConfig });

  const { LocalReviewWebService: LiveReviewWebService } = await import('../src/services/local-review-web-service.js');
  const web = new LiveReviewWebService(db, { galleryRoot: gallery, admission: folder });
  const { createLocalReviewRouter: createLiveRouter } = await import('../src/routes/local-review-routes.js');
  const app = express();
  app.use(express.json());
  app.use('/review', createLiveRouter(web));

  const post = (url: string, body: unknown) => requestTestApp(app, 'POST', `/review${url}`, {}, body);
  const get = (url: string) => requestTestApp(app, 'GET', `/review${url}`);
  const createRes = await post('/sessions', {
    creatorId,
    target: { kind: 'admission', planId: plan.planId, itemKey: plan.items[0].key },
    requestKey: 'prepare-sec-review'
  });
  expect(createRes.status).toBe(202);
  const sessionId = createRes.body.sessionId as string;
  await web.wait(sessionId);
  expect(web.get(sessionId).status, web.get(sessionId).error ?? '').toBe('ready');

  const confirm = (choices = [{ relativePath: '坏图.jpg', action: 'quarantine', reason: 'damaged' }]) =>
    post(`/sessions/${sessionId}/execute`, {
      requestKey: 'sec-confirm-1',
      confirmed: true,
      quarantineConfirmed: true,
      note: '网页明确选择本批列出的文件处置',
      choices
    });

  return {
    db,
    root,
    gallery,
    inbox,
    creatorId,
    foreignCreatorId,
    plan,
    item: plan.items[0],
    web,
    sessionId,
    scannerService,
    appConfig,
    post,
    get,
    confirm
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) {
    fixture.db.close();
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
  for (const close of admissionCloses.splice(0)) {
    close();
  }
  vi.unstubAllEnvs();
  for (const root of admissionRoots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true });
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

  it('fails closed on pre-existing historical stage3 sessions across all states (including completed, dead-owner preparing/running, and corrupt target_json) with 409 and zero DB mutation', async () => {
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
         ('legacy-s3-failed', 1, 'stage3:8', '{"kind":"stage3","jobId":8}', 'req-s3-failed', 'failed', 'failed', NULL, 'Legacy Stage3 Failed', 1, 0, ?, ?, ?),
         ('legacy-s3-completed', 1, 'stage3:9', '{"kind":"stage3","jobId":9}', 'req-s3-completed', 'completed', 'completed', NULL, 'Legacy Stage3 Completed', 1, 0, ?, ?, ?),
         ('legacy-s3-preparing', 1, 'stage3:10', '{"kind":"stage3","jobId":10}', 'req-s3-preparing', 'preparing', 'inspecting', 999991, 'Legacy Stage3 Preparing', 0, 0, NULL, ?, ?),
         ('legacy-s3-running', 1, 'stage3:11', '{"kind":"stage3","jobId":11}', 'req-s3-running', 'running', 'applying', 999992, 'Legacy Stage3 Running', 1, 0, ?, ?, ?),
         ('legacy-s3-corrupt', 1, 'stage3:12', '{not-valid-json', 'req-s3-corrupt', 'failed', 'failed', NULL, 'Legacy Corrupt Target', 0, 0, NULL, ?, ?)`
    ).run(readyBaseline, now, now, readyBaseline, now, now, readyBaseline, now, now, now, now, readyBaseline, now, now, now, now);

    db.prepare(`INSERT INTO app_settings(key, value) VALUES (?, ?), (?, ?)`).run(
      'local-review-web.owner.v1:legacy-s3-preparing',
      '{"pid":999991}',
      'local-review-web.owner.v1:legacy-s3-running',
      '{"pid":999992}'
    );

    const snapshotSessions = () =>
      db
        .prepare('SELECT id, status, phase, owner_pid, choices_json, execute_key, error, updated_at FROM local_review_web_sessions ORDER BY id')
        .all();
    const snapshotOwners = () =>
      db
        .prepare("SELECT key, value FROM app_settings WHERE substr(key, 1, length('local-review-web.owner.v1:')) = 'local-review-web.owner.v1:' ORDER BY key")
        .all();

    const sessionsBefore = snapshotSessions();
    const ownersBefore = snapshotOwners();

    // GET & files stay readable for audit inspection (even corrupt target_json or dead-owner preparing/running) with 0 DB writes
    for (const [id, expectedStatus] of [
      ['legacy-s3-ready', 'ready'],
      ['legacy-s3-failed', 'failed'],
      ['legacy-s3-completed', 'completed'],
      ['legacy-s3-preparing', 'preparing'],
      ['legacy-s3-running', 'running'],
      ['legacy-s3-corrupt', 'failed']
    ] as const) {
      const getRes = await requestTestApp(app, 'GET', `/review/sessions/${id}`);
      expect(getRes.status, `GET ${id}`).toBe(200);
      expect(getRes.body).toMatchObject({
        sessionId: id,
        canRefresh: false,
        previewNeedsRefresh: false,
        status: expectedStatus
      });

      const filesRes = await requestTestApp(app, 'GET', `/review/sessions/${id}/files`);
      expect(filesRes.status, `GET ${id}/files`).toBe(200);
    }

    // execute / refresh / retry fail closed with 409 LOCAL_REVIEW_BLOCKED across EVERY state (never 202 on completed/preparing/running)
    for (const id of [
      'legacy-s3-ready',
      'legacy-s3-failed',
      'legacy-s3-completed',
      'legacy-s3-preparing',
      'legacy-s3-running',
      'legacy-s3-corrupt'
    ]) {
      const execRes = await requestTestApp(app, 'POST', `/review/sessions/${id}/execute`, {}, {
        requestKey: `exec-${id}`,
        confirmed: true,
        note: 'Attempt retired stage3 execute',
        choices: []
      });
      expect(execRes.status, `execute ${id}`).toBe(409);
      expect(execRes.body).toMatchObject({ ok: false, code: 'LOCAL_REVIEW_BLOCKED' });

      const refreshRes = await requestTestApp(app, 'POST', `/review/sessions/${id}/refresh`, {}, {
        requestKey: `refresh-${id}`
      });
      expect(refreshRes.status, `refresh ${id}`).toBe(409);
      expect(refreshRes.body).toMatchObject({ ok: false, code: 'LOCAL_REVIEW_BLOCKED' });

      const retryRes = await requestTestApp(app, 'POST', `/review/sessions/${id}/retry`, {}, {
        requestKey: `retry-${id}`
      });
      expect(retryRes.status, `retry ${id}`).toBe(409);
      expect(retryRes.body).toMatchObject({ ok: false, code: 'LOCAL_REVIEW_BLOCKED' });
    }

    // Strictly zero DB mutations across all reads and rejected mutations (no dead-owner self-heal writes)
    expect(snapshotSessions()).toEqual(sessionsBefore);
    expect(snapshotOwners()).toEqual(ownersBefore);
  });
});

describe.sequential('LocalReviewWebService active admission security and integrity invariants', () => {
  it('requires separate quarantine confirmation and rejects cross-creator identity, path traversal, and healthy media quarantine', async () => {
    const f = await setupAdmissionReviewFixture();

    // Cross-creator isolation
    expect(() =>
      f.web.target({ kind: 'admission', planId: f.plan.planId, itemKey: f.item.key }, f.foreignCreatorId)
    ).toThrow('不属于');
    const foreignTargetRes = await f.get(
      `/target?creatorId=${f.foreignCreatorId}&kind=admission&planId=${encodeURIComponent(f.plan.planId)}&itemKey=${encodeURIComponent(f.item.key)}`
    );
    expect(foreignTargetRes.status).toBe(409);

    // Separate quarantine confirmation gate (omitted and explicit false)
    const omittedQuarantine = await f.post(`/sessions/${f.sessionId}/execute`, {
      requestKey: 'missing-q-confirm',
      confirmed: true,
      note: 'precise',
      choices: [{ relativePath: '坏图.jpg', action: 'quarantine', reason: 'damaged' }]
    });
    expect(omittedQuarantine.status).toBe(409);

    const falseQuarantine = await f.post(`/sessions/${f.sessionId}/execute`, {
      requestKey: 'false-q-confirm',
      confirmed: true,
      quarantineConfirmed: false,
      note: 'precise',
      choices: [{ relativePath: '坏图.jpg', action: 'quarantine', reason: 'damaged' }]
    });
    expect(falseQuarantine.status).toBe(409);

    // Path traversal rejection
    const traversal = await f.confirm([{ relativePath: '../escape.jpg', action: 'quarantine', reason: 'damaged' }]);
    expect(traversal.status).toBe(400);

    // Healthy display media quarantine rejection
    const healthyQuarantine = await f.confirm([{ relativePath: '正常.jpg', action: 'quarantine', reason: 'damaged' }]);
    expect(healthyQuarantine.status).toBe(409);

    expect(f.web.get(f.sessionId).status).toBe('ready');
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM local_review_web_file_actions').get()).toEqual({ n: 0 });
  });

  it('preserves original confirmed choices across execution failure and refuses replacement on retry', async () => {
    const f = await setupAdmissionReviewFixture();
    const failIndex = vi
      .spyOn(f.scannerService, 'scanCosCreators')
      .mockRejectedValueOnce(new Error('Synthetic indexing interruption'));
    expect((await f.confirm()).status).toBe(202);
    await f.web.wait(f.sessionId);
    failIndex.mockRestore();

    expect(f.web.get(f.sessionId).status).toBe('failed');
    const persisted = f.db
      .prepare('SELECT choices_json, recovery_json FROM local_review_web_sessions WHERE id = ?')
      .get(f.sessionId)!;
    expect(persisted.choices_json).toBeTruthy();

    // Replacing confirmed choices or requestKey must be rejected with 409
    const replaceRes = await f.post(`/sessions/${f.sessionId}/execute`, {
      requestKey: 'different-key',
      confirmed: true,
      quarantineConfirmed: true,
      note: 'different',
      choices: []
    });
    expect(replaceRes.status).toBe(409);

    // Retry resumes with the original immutable choices_json / recovery_json
    f.web.retry(f.sessionId, 'original-retry');
    await f.web.wait(f.sessionId);
    expect(f.web.get(f.sessionId).status, f.web.get(f.sessionId).error ?? '').toBe('completed');
    expect(
      f.db.prepare('SELECT choices_json, recovery_json FROM local_review_web_sessions WHERE id = ?').get(f.sessionId)
    ).toEqual(persisted);
  });

  it('rejects byte-tampered files after preview before any recoverable move (TOCTOU guard)', async () => {
    const f = await setupAdmissionReviewFixture();
    await fs.writeFile(path.join(f.item.targetPath, '坏图.jpg'), 'tampered-after-preview');

    expect((await f.confirm()).status).toBe(202);
    await f.web.wait(f.sessionId);

    const state = f.web.get(f.sessionId);
    expect(state.status).toBe('failed');
    expect(state.error).toMatch(/变化/);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM local_review_web_file_actions').get()).toEqual({ n: 0 });
    expect(await fs.readFile(path.join(f.item.targetPath, '坏图.jpg'), 'utf8')).toBe('tampered-after-preview');
  });

  it('classifies .ts and uppercase .TS as video and offers quarantine only for an empty .TS file', async () => {
    const video = Buffer.from('synthetic MPEG-TS bytes');
    const f = await setupAdmissionReviewFixture({
      'lower.ts': video,
      'upper.TS': video,
      'empty.TS': Buffer.alloc(0),
      '坏图.jpg': Buffer.alloc(0)
    });

    const files = f.web.files(f.sessionId).items;
    for (const relativePath of ['lower.ts', 'upper.TS']) {
      expect(files.find((file) => file.relativePath === relativePath)).toMatchObject({
        kind: 'video',
        issue: null,
        allowedActions: []
      });
    }
    expect(files.find((file) => file.relativePath === 'empty.TS')).toMatchObject({
      kind: 'video',
      issue: 'damaged',
      allowedActions: ['quarantine']
    });
    expect(
      f.web
        .files(f.sessionId, { issuesOnly: true })
        .items.map((file) => file.relativePath)
        .sort()
    ).toEqual(['empty.TS', '坏图.jpg']);
    expect(await fs.readFile(path.join(f.item.targetPath, 'upper.TS'))).toEqual(video);
  });

  it('paginates inspected facts without performing disk fs.lstat reads', async () => {
    const f = await setupAdmissionReviewFixture();
    const lstatSpy = vi.spyOn(fs, 'lstat');
    expect(f.web.files(f.sessionId, { limit: 1, page: 1 }).items).toHaveLength(1);
    expect(f.web.files(f.sessionId, { limit: 1, page: 2 }).items).toHaveLength(1);
    f.web.get(f.sessionId);
    expect(lstatSpy).not.toHaveBeenCalled();
  });

  it('blocks review execution while a gallery scan is running and completes on retry after the scan finishes', async () => {
    const f = await setupAdmissionReviewFixture();
    f.db
      .prepare(`INSERT INTO scan_runs(started_at, status) VALUES ('2026-12-17T00:00:00.000Z', 'running')`)
      .run();

    expect((await f.confirm()).status).toBe(202);
    await f.web.wait(f.sessionId);
    expect(f.web.get(f.sessionId).status).toBe('failed');
    expect(f.web.get(f.sessionId).error).toMatch(/扫描/);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM local_review_web_file_actions').get()).toEqual({ n: 0 });

    f.db
      .prepare(`UPDATE scan_runs SET status = 'completed', finished_at = '2026-12-17T00:01:00.000Z' WHERE status = 'running'`)
      .run();
    f.web.retry(f.sessionId, 'retry-after-scan');
    await f.web.wait(f.sessionId);
    expect(f.web.get(f.sessionId).status, f.web.get(f.sessionId).error ?? '').toBe('completed');
    expect(f.db.prepare("SELECT state FROM local_review_web_file_actions WHERE relative_path = '坏图.jpg'").get()).toEqual({
      state: 'moved'
    });
  });
});
