import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { requestTestApp } from './http-test-utils.js';

const closes: Array<() => void> = [];
const roots: string[] = [];

async function makeJpeg(filePath: string, background = '#1a3355', width = 16, height = 24): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await sharp({ create: { width, height, channels: 3, background } }).jpeg().toFile(filePath);
}

async function createAdmissionReviewFixture(options: {
  extraFiles?: Record<string, Buffer>;
  imageAds?: string[];
  textAds?: string[];
  approveAds?: boolean;
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-stage1-review-'));
  roots.push(root);
  const waitingRoot = path.join(root, '等待区');
  const creatorInbox = path.join(waitingRoot, '审核博主');
  const gallery = path.join(root, '图库');
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('COS_GALLERY_MODE', '1');
  vi.stubEnv('PUBLIC_DEMO_MODE', '0');
  for (const [envKey, dir] of Object.entries({
    DATA_ROOT: path.join(root, 'data'),
    DB_DIR: path.join(root, 'db'),
    GALLERY_ROOT: gallery,
    THUMBNAILS_DIR: path.join(root, 'thumbs'),
    PREVIEWS_DIR: path.join(root, 'previews')
  })) {
    vi.stubEnv(envKey, dir);
    await fs.mkdir(dir, { recursive: true });
  }
  await fs.mkdir(creatorInbox, { recursive: true });
  vi.resetModules();

  const { databaseManager } = await import('../src/db/database.js');
  closes.push(() => databaseManager.close());
  const db = databaseManager.connection;
  const { localReviewWebSchemaSql } = await import('../src/db/local-review-web-schema.js');
  db.exec(localReviewWebSchemaSql);
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('local-admission.waiting-root.v1', ?)").run(
    waitingRoot
  );

  const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
  const creatorId = new ManagedCreatorService(db, gallery).create({
    name: '审核博主',
    rating: 'R15',
    preference: 'liked'
  }).id;

  const { LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js');
  const folder = new LocalFolderAdmissionService(db, gallery);
  const workName = '审核博主 NO.088 恢复测试';
  const sourceDir = path.join(creatorInbox, workName);
  await fs.mkdir(sourceDir, { recursive: true });
  await makeJpeg(path.join(sourceDir, '001.jpg'));

  for (const imgAd of options.imageAds ?? []) {
    await makeJpeg(path.join(sourceDir, imgAd), '#882211', 20, 20);
  }
  for (const txtAd of options.textAds ?? []) {
    await fs.writeFile(path.join(sourceDir, txtAd), 'synthetic promo notice');
  }
  for (const [filename, bytes] of Object.entries(options.extraFiles ?? { '坏图.jpg': Buffer.alloc(0) })) {
    await fs.writeFile(path.join(sourceDir, filename), bytes);
  }

  const preview = await folder.preview({ creatorId, inputRoot: creatorInbox, directories: [workName] });
  const approvedAds = options.approveAds ? [...(options.imageAds ?? []), ...(options.textAds ?? [])] : [];
  const plan = {
    ...preview,
    confirmed: true,
    items: preview.items.map((item) => ({
      ...item,
      reason: '隔离合成测试独立作品',
      ...(approvedAds.length > 0 ? { approvedAds } : {})
    }))
  };

  const { scannerService } = await import('../src/services/scanner-service.js');
  const scanFail = vi
    .spyOn(scannerService, 'scanCosCreators')
    .mockRejectedValueOnce(new Error('Synthetic scan failure after directory move'));
  await expect(folder.apply(plan)).rejects.toThrow('Synthetic scan failure');
  scanFail.mockRestore();

  const { LocalReviewWebService } = await import('../src/services/local-review-web-service.js');
  const web = new LocalReviewWebService(db, { galleryRoot: gallery, admission: folder });
  const { createLocalReviewRouter } = await import('../src/routes/local-review-routes.js');
  const app = express();
  app.use(express.json());
  app.use('/review', createLocalReviewRouter(web));

  const post = (url: string, body: unknown) => requestTestApp(app, 'POST', `/review${url}`, {}, body);
  const get = (url: string) => requestTestApp(app, 'GET', `/review${url}`);
  return { db, root, waitingRoot, creatorInbox, gallery, creatorId, folder, plan, item: plan.items[0]!, web, post, get };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closes.splice(0)) close();
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe.sequential('Governance Stage 1 Track 2: Web File Review 3 General Defects', () => {
  it('Defect 1: detects missing approvedAds (image + text) & disappeared inputRoot during inspect, requires explicit confirmation, and completes cleanly', async () => {
    const f = await createAdmissionReviewFixture({
      extraFiles: { '坏图.jpg': Buffer.alloc(0) },
      imageAds: ['492.jpg'],
      textAds: ['readme-ad.txt'],
      approveAds: true
    });

    // Simulate D01-class post-move incident: original waiting creator parent directory AND approvedAds
    // are both gone (e.g. cleaned up or already deleted from gallery target before web review runs).
    await fs.rm(f.creatorInbox, { recursive: true, force: true });
    await fs.rm(path.join(f.item.targetPath, '492.jpg'), { force: true });
    await fs.rm(path.join(f.item.targetPath, 'readme-ad.txt'), { force: true });

    const created = await f.post('/sessions', {
      creatorId: f.creatorId,
      target: { kind: 'admission', planId: f.plan.planId, itemKey: f.item.key },
      requestKey: 'd01-class-inspect'
    });
    expect(created.status).toBe(202);
    const sessionId = created.body.sessionId as string;
    await f.web.wait(sessionId);

    const detail = f.web.get(sessionId);
    expect(detail.status).toBe('ready');
    expect(detail.inputRootMissing).toBe(true);
    expect(detail.missingApprovedAds.map((m) => m.relativePath).sort()).toEqual([
      '492.jpg',
      'readme-ad.txt'
    ]);

    // 1. Attempting execute WITHOUT missingApprovedAdsConfirmed MUST fail with 409, leave choices_json NULL, and move 0 files!
    const rejected = await f.post(`/sessions/${sessionId}/execute`, {
      requestKey: 'exec-without-missing-ad-ack',
      confirmed: true,
      quarantineConfirmed: true,
      note: '遗漏缺失广告项确认',
      choices: [{ relativePath: '坏图.jpg', action: 'quarantine', reason: 'damaged' }]
    });
    expect(rejected.status).toBe(409);
    const rawAfterReject = f.db
      .prepare('SELECT choices_json FROM local_review_web_sessions WHERE id = ?')
      .get(sessionId) as { choices_json: string | null };
    expect(rawAfterReject.choices_json).toBeNull();
    await expect(fs.stat(path.join(f.item.targetPath, '坏图.jpg'))).resolves.toBeDefined();

    // 2. Mismatched acknowledgedMissingApprovedAds subset is ALSO rejected with 409!
    const partialAck = await f.post(`/sessions/${sessionId}/execute`, {
      requestKey: 'exec-partial-ack',
      confirmed: true,
      quarantineConfirmed: true,
      missingApprovedAdsConfirmed: true,
      acknowledgedMissingApprovedAds: ['492.jpg'],
      note: '仅确认了一半缺失广告项',
      choices: [{ relativePath: '坏图.jpg', action: 'quarantine', reason: 'damaged' }]
    });
    expect(partialAck.status).toBe(409);

    // 3. Explicit full confirmation completes recovery & indexing end-to-end!
    const accepted = await f.post(`/sessions/${sessionId}/execute`, {
      requestKey: 'exec-with-full-ack',
      confirmed: true,
      quarantineConfirmed: true,
      missingApprovedAdsConfirmed: true,
      acknowledgedMissingApprovedAds: ['492.jpg', 'readme-ad.txt'],
      note: '明确确认缺失广告附件后执行恢复',
      choices: [{ relativePath: '坏图.jpg', action: 'quarantine', reason: 'damaged' }]
    });
    expect(accepted.status).toBe(202);
    await f.web.wait(sessionId);

    const finished = f.web.get(sessionId);
    expect(finished.status, finished.error ?? '').toBe('completed');
    expect(finished.result?.completed).toBe(true);
    expect(
      f.db
        .prepare('SELECT state FROM archive_local_admission_items WHERE plan_id = ? AND item_key = ?')
        .get(f.plan.planId, f.item.key)
    ).toEqual({ state: 'completed' });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM post_items').get()!.n).toBe(1);
  });

  it('Defect 1b: fails inspect cleanly when a non-waivable target manifest drift exists instead of producing guaranteed-to-fail ready', async () => {
    const f = await createAdmissionReviewFixture({ extraFiles: { '坏图.jpg': Buffer.alloc(0) } });
    // Corrupt normal display media 001.jpg after move (non-waivable drift, NOT an approvedAd).
    await fs.writeFile(path.join(f.item.targetPath, '001.jpg'), Buffer.from('corrupted-drift-bytes'));

    const created = await f.post('/sessions', {
      creatorId: f.creatorId,
      target: { kind: 'admission', planId: f.plan.planId, itemKey: f.item.key },
      requestKey: 'drift-inspect'
    });
    expect(created.status).toBe(202);
    const sessionId = created.body.sessionId as string;
    await f.web.wait(sessionId);

    const detail = f.web.get(sessionId);
    expect(detail.status).toBe('failed');
    expect(detail.error).toContain('未说明差异');
    expect(detail.canRefresh).toBe(true);
  });

  it('Defect 2 & Defect 3: verifyTarget runs BEFORE moving any gallery file, and zero-side-effect failure allows refresh & new session recovery', async () => {
    const f = await createAdmissionReviewFixture({ extraFiles: { '坏图.jpg': Buffer.alloc(0) } });

    const created = await f.post('/sessions', {
      creatorId: f.creatorId,
      target: { kind: 'admission', planId: f.plan.planId, itemKey: f.item.key },
      requestKey: 'order-inspect'
    });
    expect(created.status).toBe(202);
    const sessionId = created.body.sessionId as string;
    await f.web.wait(sessionId);
    expect(f.web.get(sessionId).status).toBe('ready');

    // Now inject an unexpected file into targetPath AFTER inspect() succeeded and BEFORE execute() runs.
    const intruderPath = path.join(f.item.targetPath, 'intruder-extra.jpg');
    const original001 = await fs.readFile(path.join(f.item.targetPath, '001.jpg'));
    await fs.writeFile(intruderPath, original001);

    const execRes = await f.post(`/sessions/${sessionId}/execute`, {
      requestKey: 'exec-before-verify-fail',
      confirmed: true,
      quarantineConfirmed: true,
      note: '验证先核对再移动',
      choices: [{ relativePath: '坏图.jpg', action: 'quarantine', reason: 'damaged' }]
    });
    expect(execRes.status).toBe(202);
    await f.web.wait(sessionId);

    const failedDetail = f.web.get(sessionId);
    expect(failedDetail.status).toBe('failed');
    // Defect 2 proof: 坏图.jpg MUST STILL be in targetPath untouched, and 0 file actions recorded!
    await expect(fs.stat(path.join(f.item.targetPath, '坏图.jpg'))).resolves.toBeDefined();
    expect(
      f.db.prepare('SELECT COUNT(*) AS n FROM local_review_web_file_actions WHERE session_id = ?').get(sessionId)!.n
    ).toBe(0);

    // Defect 3 proof: zero-side-effect failure MUST NOT permanently lock out refresh!
    expect(failedDetail.canRefresh).toBe(true);

    // Fix the external drift, refresh the SAME session, re-select, and succeed cleanly!
    await fs.rm(intruderPath, { force: true });
    const refreshRes = await f.post(`/sessions/${sessionId}/refresh`, {
      requestKey: 'refresh-after-zero-side-effect-failure'
    });
    expect(refreshRes.status).toBe(202);
    await f.web.wait(sessionId);

    const refreshedDetail = f.web.get(sessionId);
    expect(refreshedDetail.status).toBe('ready');
    expect(refreshedDetail.confirmed).toBe(false);

    const retryExec = await f.post(`/sessions/${sessionId}/execute`, {
      requestKey: 'exec-after-refresh',
      confirmed: true,
      quarantineConfirmed: true,
      note: '刷新重新选择后完成恢复',
      choices: [{ relativePath: '坏图.jpg', action: 'quarantine', reason: 'damaged' }]
    });
    expect(retryExec.status).toBe(202);
    await f.web.wait(sessionId);
    expect(f.web.get(sessionId).status, f.web.get(sessionId).error ?? '').toBe('completed');
  });

  it('Defect 3b: still blocks refresh (409) once a session has committed real file-move side effects', async () => {
    const f = await createAdmissionReviewFixture({ extraFiles: { '坏图.jpg': Buffer.alloc(0) } });

    const created = await f.post('/sessions', {
      creatorId: f.creatorId,
      target: { kind: 'admission', planId: f.plan.planId, itemKey: f.item.key },
      requestKey: 'side-effect-inspect'
    });
    const sessionId = created.body.sessionId as string;
    await f.web.wait(sessionId);

    // Let moveSelected succeed, then fail the scan step so real file-move side effects exist!
    const { scannerService } = await import('../src/services/scanner-service.js');
    const scanFail = vi
      .spyOn(scannerService, 'scanCosCreators')
      .mockRejectedValueOnce(new Error('Synthetic scan error after quarantine move'));

    await f.post(`/sessions/${sessionId}/execute`, {
      requestKey: 'exec-with-real-move',
      confirmed: true,
      quarantineConfirmed: true,
      note: '验证有真实移动后禁止刷新覆盖',
      choices: [{ relativePath: '坏图.jpg', action: 'quarantine', reason: 'damaged' }]
    });
    await f.web.wait(sessionId);
    scanFail.mockRestore();

    const detail = f.web.get(sessionId);
    expect(detail.status).toBe('failed');
    expect(detail.canRefresh).toBe(false);
    expect(
      f.db.prepare('SELECT COUNT(*) AS n FROM local_review_web_file_actions WHERE session_id = ?').get(sessionId)!.n
    ).toBe(1);

    const blockedRefresh = await f.post(`/sessions/${sessionId}/refresh`, {
      requestKey: 'must-block-refresh'
    });
    expect(blockedRefresh.status).toBe(409);
  });
});
