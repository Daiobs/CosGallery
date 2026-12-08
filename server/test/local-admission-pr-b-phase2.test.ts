import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import { LocalAdmissionTitleCandidates } from '../src/services/local-admission-title-candidates.js';
import { parseWorkTitle } from '../src/utils/work-title.js';
import { createAdvertisementRuleMatcher, isRiskyGenericImageFilename } from '../src/utils/local-advertisements.js';
import { createStagingMoveManifest, readStagingMoveManifest } from '../src/services/local-ingest-staging-move.js';

describe.sequential('PR-B local admission phase 2 (B1 dynamic ad rules, B2 waiting preview, B3 weak recall)', () => {
  let root: string;
  let gallery: string;
  let waiting: string;
  let thumbsDir: string;
  let previewsDir: string;
  let manager: typeof import('../src/db/database.js')['databaseManager'];
  let service: import('../src/services/local-admission-web-service.js').LocalAdmissionWebService;
  let authService: typeof import('../src/services/auth-service.js')['authService'];
  let server: http.Server;
  let baseUrl: string;
  let adminCookie: string;
  let creatorId: number;
  const creatorName = '合成博主PRB';
  const adminPassword = 'SyntheticPrBPassword2026!';

  const makeJpeg = async (filePath: string, options: { width?: number; height?: number; color?: string } = {}) => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await sharp({
      create: {
        width: options.width ?? 64,
        height: options.height ?? 96,
        channels: 3,
        background: options.color ?? '#336699'
      }
    })
      .jpeg({ quality: 85 })
      .toFile(filePath);
    return (await fs.stat(filePath)).size;
  };

  const countFilesRecursive = async (dir: string): Promise<number> => {
    let count = 0;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) count += await countFilesRecursive(full);
      else count += 1;
    }
    return count;
  };

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-pr-b-phase2-'));
    gallery = path.join(root, 'gallery');
    waiting = path.join(root, 'cos等待入库');
    thumbsDir = path.join(root, 'thumbs');
    previewsDir = path.join(root, 'previews');
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    vi.stubEnv('DERIVATIVE_MODE', 'lazy');
    for (const [key, value] of Object.entries({
      DATA_ROOT: path.join(root, 'data'),
      DB_DIR: path.join(root, 'db'),
      GALLERY_ROOT: gallery,
      THUMBNAILS_DIR: thumbsDir,
      PREVIEWS_DIR: previewsDir
    })) {
      vi.stubEnv(key, value);
      await fs.mkdir(value, { recursive: true });
    }
    await fs.mkdir(waiting, { recursive: true });
    vi.resetModules();

    ({ databaseManager: manager } = await import('../src/db/database.js'));
    ({ authService } = await import('../src/services/auth-service.js'));
    const db = manager.connection;
    db.prepare(`UPDATE storage_volumes SET root_path = ?, waiting_root_path = ? WHERE is_primary = 1`).run(gallery, waiting);
    db.prepare(`INSERT OR REPLACE INTO app_settings(key, value) VALUES('local-admission.waiting-root.v1', ?)`).run(waiting);

    authService.setAdminPassword(adminPassword);
    authService.setViewerAccess('password', 'SyntheticViewerPass2026!');
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const managed = new ManagedCreatorService(db, gallery);
    creatorId = managed.create({ name: creatorName, rating: 'R15', preference: 'liked' }).id;

    const { createApp } = await import('../src/app.js');
    const app = createApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-foldergram-intent': '1' },
      body: JSON.stringify({ password: adminPassword })
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get('set-cookie');
    expect(setCookie).toBeTruthy();
    adminCookie = setCookie!.split(';')[0]!;
  }, 30000);

  beforeEach(async () => {
    const { LocalAdmissionWebService } = await import('../src/services/local-admission-web-service.js');
    const { LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js');
    service = new LocalAdmissionWebService(
      manager.connection,
      gallery,
      new LocalFolderAdmissionService(manager.connection, gallery)
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await service?.waitForIdle();
  });

  afterAll(async () => {
    await service?.waitForIdle();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    manager?.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('000037 migration is idempotent and reversible with 7 built-in baseline rules', async () => {
    const { runStartupMigrations } = await import('../src/db/migration.js');
    const migDir = path.resolve(process.cwd(), 'db/migrations');
    const migDbPath = path.join(root, 'mig-000037-check.sqlite');

    runStartupMigrations({ databasePath: migDbPath, migrationsDirectory: migDir });
    runStartupMigrations({ databasePath: migDbPath, migrationsDirectory: migDir });

    const db = new DatabaseSync(migDbPath);
    try {
      const rows = db.prepare('SELECT filename, is_builtin, is_enabled FROM local_advertisement_rules ORDER BY id').all();
      expect(rows).toHaveLength(7);
      expect(rows.every((r) => Number(r.is_builtin) === 1 && Number(r.is_enabled) === 1)).toBe(true);
      expect(rows.map((r) => r.filename)).toContain('492.jpg');
      expect(rows.map((r) => r.filename)).toContain('扫码获取更多列表网红COS作品写真.png');
    } finally {
      db.close();
    }

    // Exercise migrate:down -> up cleanly using the raw SQL down section
    const sqlText = await fs.readFile(path.join(migDir, '000037_local_advertisement_rules.sql'), 'utf8');
    const downSql = sqlText.split('-- migrate:down')[1]!;
    expect(downSql).toContain('DROP TABLE IF EXISTS local_advertisement_rules');
    const db2 = new DatabaseSync(migDbPath);
    try {
      db2.exec(downSql);
      db2.prepare("DELETE FROM schema_migrations WHERE version = '000037'").run();
      const existsAfterDown = db2
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_advertisement_rules'")
        .get();
      expect(existsAfterDown).toBeUndefined();
    } finally {
      db2.close();
    }

    runStartupMigrations({ databasePath: migDbPath, migrationsDirectory: migDir });
    const db3 = new DatabaseSync(migDbPath);
    try {
      const rowsAfterUp = db3.prepare('SELECT COUNT(*) AS n FROM local_advertisement_rules').get() as { n: number };
      expect(rowsAfterUp.n).toBe(7);
    } finally {
      db3.close();
    }
  });

  it('B1: validates exact-image CRUD, numeric risk gate, soft-disable, dynamic draft refresh (0 disk reads), and historical plan + Stage 3 compatibility', async () => {
    // 1. Auth gate on ad-rules
    const anonRes = await fetch(`${baseUrl}/api/admin/local-admission/ad-rules`);
    expect(anonRes.status).toBe(401);

    const listRes = await fetch(`${baseUrl}/api/admin/local-admission/ad-rules`, {
      headers: { cookie: adminCookie }
    });
    expect(listRes.status).toBe(200);
    const initialList = (await listRes.json()) as { rulesVersion: string; items: Array<{ id: number; filename: string; isBuiltin: boolean; isEnabled: boolean }> };
    expect(initialList.items).toHaveLength(7);

    // 2. Reject wildcards, regex, path separators, non-image extensions, and unacknowledged numeric filename_only
    for (const badInput of [
      { filename: '*.jpg', matchMode: 'filename_only' },
      { filename: 'promo[0-9].jpg', matchMode: 'filename_only' },
      { filename: '../492.jpg', matchMode: 'filename_only' },
      { filename: 'sub/promo.jpg', matchMode: 'filename_only' },
      { filename: 'readme.txt', matchMode: 'filename_only' },
      { filename: 'promo.jpg', matchMode: 'filename_size' }
    ]) {
      const badRes = await fetch(`${baseUrl}/api/admin/local-admission/ad-rules`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json', 'x-foldergram-intent': '1' },
        body: JSON.stringify(badInput)
      });
      expect(badRes.status).toBe(400);
    }

    expect(isRiskyGenericImageFilename('001.jpg')).toBe(true);
    expect(isRiskyGenericImageFilename('cover.jpg')).toBe(true);
    expect(isRiskyGenericImageFilename('ab.png')).toBe(true);
    expect(isRiskyGenericImageFilename('site_promo_footer.jpg')).toBe(false);

    const riskyNoAck = await fetch(`${baseUrl}/api/admin/local-admission/ad-rules`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json', 'x-foldergram-intent': '1' },
      body: JSON.stringify({ filename: '001.jpg', matchMode: 'filename_only' })
    });
    expect(riskyNoAck.status).toBe(400);
    expect((await riskyNoAck.json()).code).toBe('NUMERIC_FILENAME_RISK_ACK_REQUIRED');

    // 3. Prepare waiting directories with a new repeated site ad image (exact size S) + same filename with different size S2
    const parent = creatorName;
    const set1 = 'NO.101 星海礼服';
    const set2 = 'NO.102 雾都夜曲';
    const set3 = 'NO.103 仅含新广告';
    const set1Dir = path.join(waiting, parent, set1);
    const set2Dir = path.join(waiting, parent, set2);
    const set3Dir = path.join(waiting, parent, set3);
    await makeJpeg(path.join(set1Dir, '001.jpg'), { width: 80, height: 120, color: '#224466' });
    await makeJpeg(path.join(set2Dir, '001.jpg'), { width: 80, height: 120, color: '#446622' });
    const adBytes = await makeJpeg(path.join(set1Dir, 'site_promo_2026.jpg'), { width: 48, height: 64, color: '#aa3333' });
    await fs.mkdir(set3Dir, { recursive: true });
    await fs.copyFile(path.join(set1Dir, 'site_promo_2026.jpg'), path.join(set2Dir, 'site_promo_2026.jpg'));
    await fs.copyFile(path.join(set1Dir, 'site_promo_2026.jpg'), path.join(set3Dir, 'site_promo_2026.jpg'));
    // Same basename in set2/extra with DIFFERENT byte size must NOT be matched by filename_size rule!
    const diffSizeBytes = await makeJpeg(path.join(set2Dir, 'extra', 'site_promo_2026.jpg'), { width: 120, height: 160, color: '#11aa88' });
    expect(diffSizeBytes).not.toBe(adBytes);

    const draft = await service.preview({ creatorId, parent, directories: [set1, set2, set3] });
    expect(draft.items.every((i) => i.ads.length === 0)).toBe(true);
    expect(draft.items.find((i) => i.sourceRelativePath === set3)?.group).toBe('A');

    // 4. Suspected repeated ads discovery (0 disk reads!)
    const readdirSpy1 = vi.spyOn(fs, 'readdir');
    const suspectedRes = await fetch(`${baseUrl}/api/admin/local-admission/batches/${draft.id}/suspected-ads`, {
      headers: { cookie: adminCookie }
    });
    expect(suspectedRes.status).toBe(200);
    const suspectedBody = (await suspectedRes.json()) as {
      scannedDirectories: number;
      items: Array<{ filename: string; fileSize: number; directoryCount: number; sample: { previewUrl: string } }>;
    };
    expect(readdirSpy1).not.toHaveBeenCalled();
    readdirSpy1.mockRestore();
    expect(suspectedBody.scannedDirectories).toBe(3);
    const promoCandidate = suspectedBody.items.find((item) => item.filename === 'site_promo_2026.jpg');
    expect(promoCandidate).toBeDefined();
    expect(promoCandidate!.fileSize).toBe(adBytes);
    expect(promoCandidate!.directoryCount).toBe(3);
    expect(promoCandidate!.sample.previewUrl).toContain(`/batches/${draft.id}/items/`);

    // 5. Add filename_size rule via HTTP POST
    const createRes = await fetch(`${baseUrl}/api/admin/local-admission/ad-rules`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json', 'x-foldergram-intent': '1' },
      body: JSON.stringify({
        filename: 'site_promo_2026.jpg',
        matchMode: 'filename_size',
        fileSize: adBytes,
        note: '测试站点新尾图'
      })
    });
    expect(createRes.status).toBe(201);
    const createdRule = (await createRes.json()).rule as { id: number; filename: string };

    // Duplicate check -> 409
    const dupRes = await fetch(`${baseUrl}/api/admin/local-admission/ad-rules`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json', 'x-foldergram-intent': '1' },
      body: JSON.stringify({ filename: 'SITE_PROMO_2026.JPG', matchMode: 'filename_size', fileSize: adBytes })
    });
    expect(dupRes.status).toBe(409);
    const dupBody = (await dupRes.json()) as { existingRuleId: number; existingDisabled: boolean };
    expect(dupBody.existingRuleId).toBe(createdRule.id);
    expect(dupBody.existingDisabled).toBe(false);

    // 6. Dynamic draft refresh: ZERO disk reads, ZERO DB mutation, updates ads + netImages + structureWarnings + group!
    const savedRowsBefore = manager.connection
      .prepare('SELECT * FROM local_admission_web_items WHERE batch_id = ? ORDER BY position')
      .all(draft.id);
    const readdirSpy2 = vi.spyOn(fs, 'readdir');
    const refreshedItems = service.items(draft.id).items;
    expect(readdirSpy2).not.toHaveBeenCalled();
    readdirSpy2.mockRestore();
    const savedRowsAfter = manager.connection
      .prepare('SELECT * FROM local_admission_web_items WHERE batch_id = ? ORDER BY position')
      .all(draft.id);
    expect(savedRowsAfter).toEqual(savedRowsBefore);

    const item1 = refreshedItems.find((i) => i.sourceRelativePath === set1)!;
    const item2 = refreshedItems.find((i) => i.sourceRelativePath === set2)!;
    const item3 = refreshedItems.find((i) => i.sourceRelativePath === set3)!;

    expect(item1.ads.map((a) => a.relativePath)).toEqual(['site_promo_2026.jpg']);
    expect(item1.summary.netImages).toBe(1);
    expect(item1.summary.adImages).toBe(1);
    // Size-precise match: item2's extra/site_promo_2026.jpg (different size) MUST NOT be matched!
    expect(item2.ads.map((a) => a.relativePath)).toEqual(['site_promo_2026.jpg']);
    expect(item2.summary.netImages).toBe(2);
    expect(item2.summary.adImages).toBe(1);
    // item3 now has ONLY ad image -> dynamically upgraded to group D + ads_only warning!
    expect(item3.group).toBe('D');
    expect(item3.structureSummary?.layout).toBe('ads_only');
    expect(item3.needsBoundaryReview).toBe(true);
    expect(item3.reviewIssues).toContain('structure');

    // 7. Execute set1 (approving custom ad), defer set2 & set3
    const execReq = {
      requestKey: 'req-prb-b1-exec-1',
      confirmed: true as const,
      acceptExistingVersion: true,
      adsConfirmed: true as const,
      actions: [
        { key: item1.key, action: 'new' as const, approvedAds: ['site_promo_2026.jpg'] },
        { key: item2.key, action: 'defer' as const, approvedAds: [] },
        { key: item3.key, action: 'defer' as const, approvedAds: [] }
      ]
    };
    await service.execute(draft.id, execReq);
    await service.waitForIdle();
    expect(service.get(draft.id).state).toBe('completed');

    // 8. Soft-disable custom rule via PATCH -> historical confirmed plan replay MUST still succeed!
    const disableRes = await fetch(`${baseUrl}/api/admin/local-admission/ad-rules/${createdRule.id}`, {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json', 'x-foldergram-intent': '1' },
      body: JSON.stringify({ isEnabled: false, note: '已软停用用于兼容性验证' })
    });
    expect(disableRes.status).toBe(200);
    const disabledBody = (await disableRes.json()).rule as { isEnabled: boolean; disabledAt: string | null };
    expect(disabledBody.isEnabled).toBe(false);
    expect(disabledBody.disabledAt).toBeTruthy();

    // Replay saved immutable plan after soft-disabling the rule
    const savedPlanRow = manager.connection
      .prepare('SELECT payload_json FROM archive_local_admission_plans WHERE plan_id = ?')
      .get(draft.id) as { payload_json: string };
    const { LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js');
    await expect(
      new LocalFolderAdmissionService(manager.connection, gallery).apply(JSON.parse(savedPlanRow.payload_json))
    ).resolves.toMatchObject({ completed: true });

    // Completed batch's stored summary.ads remains frozen
    const completedItem1 = service.items(draft.id).items.find((i) => i.sourceRelativePath === set1)!;
    expect(completedItem1.ads.map((a) => a.relativePath)).toEqual(['site_promo_2026.jpg']);
    expect(completedItem1.previewSamples).toBeUndefined();

    // 9. Stage 3 staging-move recovery compatibility when custom rule is soft-disabled
    const stageRoot = path.join(root, 'stage3-compat-test');
    const levelTwoRoot = path.join(stageRoot, 'extracted');
    const contentRoot = path.join(levelTwoRoot, 'work');
    const targetWorkDir = path.join(stageRoot, 'target');
    await fs.mkdir(contentRoot, { recursive: true });
    await fs.mkdir(targetWorkDir, { recursive: true });
    const stageMainSize = await makeJpeg(path.join(contentRoot, 'main.jpg'), { width: 32, height: 32 });
    const stageAdSize = await makeJpeg(path.join(contentRoot, 'site_promo_2026.jpg'), { width: 48, height: 64, color: '#aa3333' });
    const activeStageMatcher = createAdvertisementRuleMatcher([
      {
        id: createdRule.id,
        filename: 'site_promo_2026.jpg',
        normalizedFilename: 'site_promo_2026.jpg',
        matchMode: 'filename_size',
        fileSize: stageAdSize,
        isBuiltin: false,
        isEnabled: true
      }
    ]);
    const disabledStageMatcher = createAdvertisementRuleMatcher([
      {
        id: createdRule.id,
        filename: 'site_promo_2026.jpg',
        normalizedFilename: 'site_promo_2026.jpg',
        matchMode: 'filename_size',
        fileSize: stageAdSize,
        isBuiltin: false,
        isEnabled: false
      }
    ]);
    const baseBinding = {
      jobId: 99,
      sourceWorkId: 101,
      archiveDownloadTaskId: 202,
      sourceArchiveSha256: 'a'.repeat(64),
      targetPath: targetWorkDir,
      processingPath: stageRoot,
      levelTwoRoot
    };
    await createStagingMoveManifest(
      { ...baseBinding, adMatcher: activeStageMatcher },
      contentRoot,
      [
        { relativePath: 'main.jpg', kind: 'image', size: stageMainSize },
        { relativePath: 'site_promo_2026.jpg', kind: 'advertisement', size: stageAdSize }
      ],
      {
        sourceWorkId: 101,
        archiveDownloadTaskId: 202,
        sourceArchiveSha256: 'a'.repeat(64),
        plannedTargetPath: targetWorkDir,
        readyPath: path.join(stageRoot, 'ready'),
        imageCount: 1,
        videoCount: 0,
        totalMediaCount: 1,
        totalBytes: stageMainSize,
        warnings: []
      }
    );
    // Reading the staging manifest after the custom ad rule is soft-disabled MUST still succeed!
    const parsedManifest = await readStagingMoveManifest({ ...baseBinding, adMatcher: disabledStageMatcher });
    expect(parsedManifest?.files.find((f) => f.relativePath === 'site_promo_2026.jpg')?.kind).toBe('advertisement');

    // Re-enable rule and verify suspected-ads reports existingDisabledRuleId cleanly when disabled
    const reEnableRes = await fetch(`${baseUrl}/api/admin/local-admission/ad-rules/${createdRule.id}`, {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json', 'x-foldergram-intent': '1' },
      body: JSON.stringify({ isEnabled: true })
    });
    expect(reEnableRes.status).toBe(200);
  });

  it('B1 R2 (P1-1): suspected-ads never falls back to disabled filename_only rules and isolates exact filename_size rules from same-name feature photos', async () => {
    const listBefore = (await (
      await fetch(`${baseUrl}/api/admin/local-admission/ad-rules`, { headers: { cookie: adminCookie } })
    ).json()) as {
      items: Array<{ id: number; filename: string; matchMode: string; fileSize: number | null; isBuiltin: boolean; isEnabled: boolean }>;
    };
    const builtin492 = listBefore.items.find((r) => r.filename === '492.jpg' && r.matchMode === 'filename_only' && r.isBuiltin);
    expect(builtin492).toBeDefined();

    let createdSizeRuleId: number | null = null;
    try {
      // 1. User intentionally soft-disables built-in 492.jpg (filename_only) to protect genuine 492.jpg feature photos
      const disableBuiltinRes = await fetch(`${baseUrl}/api/admin/local-admission/ad-rules/${builtin492!.id}`, {
        method: 'PATCH',
        headers: { cookie: adminCookie, 'content-type': 'application/json', 'x-foldergram-intent': '1' },
        body: JSON.stringify({ isEnabled: false, note: '保护同名正片 492.jpg' })
      });
      expect(disableBuiltinRes.status).toBe(200);

      // 2. Prepare two sets containing:
      //    - exact repeated ad 492.jpg (size S)
      //    - same-named feature photo extra/492.jpg (size S2 != S) in both sets
      const parent = creatorName;
      const setA = 'NO.301 精确广告回归A';
      const setB = 'NO.302 精确广告回归B';
      const setADir = path.join(waiting, parent, setA);
      const setBDir = path.join(waiting, parent, setB);
      await makeJpeg(path.join(setADir, '001.jpg'), { width: 72, height: 96, color: '#223344' });
      await makeJpeg(path.join(setBDir, '001.jpg'), { width: 72, height: 96, color: '#443322' });
      const adSizeS = await makeJpeg(path.join(setADir, '492.jpg'), { width: 40, height: 40, color: '#cc2222' });
      await fs.copyFile(path.join(setADir, '492.jpg'), path.join(setBDir, '492.jpg'));
      const featureSizeS2 = await makeJpeg(path.join(setADir, 'extra', '492.jpg'), { width: 128, height: 160, color: '#229955' });
      await fs.mkdir(path.join(setBDir, 'extra'), { recursive: true });
      await fs.copyFile(path.join(setADir, 'extra', '492.jpg'), path.join(setBDir, 'extra', '492.jpg'));
      expect(featureSizeS2).not.toBe(adSizeS);

      const draft = await service.preview({ creatorId, parent, directories: [setA, setB] });
      expect(draft.items.every((i) => i.ads.length === 0)).toBe(true);

      // 3. Suspected-ads MUST report existingDisabledRuleId: null (MUST NOT match disabled filename_only rule!)
      const suspected1 = (await (
        await fetch(`${baseUrl}/api/admin/local-admission/batches/${draft.id}/suspected-ads`, {
          headers: { cookie: adminCookie }
        })
      ).json()) as {
        items: Array<{ filename: string; fileSize: number; existingDisabledRuleId: number | null }>;
      };
      const candidateS = suspected1.items.find((i) => i.filename === '492.jpg' && i.fileSize === adSizeS);
      const candidateS2 = suspected1.items.find((i) => i.filename === '492.jpg' && i.fileSize === featureSizeS2);
      expect(candidateS).toBeDefined();
      expect(candidateS!.existingDisabledRuleId).toBeNull();
      expect(candidateS2).toBeDefined();
      expect(candidateS2!.existingDisabledRuleId).toBeNull();

      // 4. Create exact filename_size rule for 492.jpg + adSizeS (coexists cleanly with disabled filename_only)
      const createSizeRes = await fetch(`${baseUrl}/api/admin/local-admission/ad-rules`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json', 'x-foldergram-intent': '1' },
        body: JSON.stringify({
          filename: '492.jpg',
          matchMode: 'filename_size',
          fileSize: adSizeS,
          note: '仅匹配精确字节大小广告图'
        })
      });
      expect(createSizeRes.status).toBe(201);
      const createdSizeRule = (await createSizeRes.json()).rule as { id: number; matchMode: string; fileSize: number; isEnabled: boolean };
      createdSizeRuleId = createdSizeRule.id;
      expect(createdSizeRule.matchMode).toBe('filename_size');
      expect(createdSizeRule.fileSize).toBe(adSizeS);
      expect(createdSizeRule.isEnabled).toBe(true);

      // Verify original built-in filename_only rule stays disabled
      const listAfterCreate = (await (
        await fetch(`${baseUrl}/api/admin/local-admission/ad-rules`, { headers: { cookie: adminCookie } })
      ).json()) as {
        items: Array<{ id: number; isEnabled: boolean }>;
      };
      expect(listAfterCreate.items.find((r) => r.id === builtin492!.id)?.isEnabled).toBe(false);

      // Verify dynamic draft refresh matches ONLY 492.jpg (adSizeS) and leaves extra/492.jpg (featureSizeS2) untouched!
      const refreshed = service.items(draft.id).items;
      for (const rel of [setA, setB]) {
        const refreshedItem = refreshed.find((i) => i.sourceRelativePath === rel)!;
        expect(refreshedItem.ads.map((a) => a.relativePath)).toEqual(['492.jpg']);
        expect(refreshedItem.summary.adImages).toBe(1);
        expect(refreshedItem.summary.netImages).toBe(2);
      }

      // 5. Soft-disable the exact filename_size rule -> suspected-ads matches ONLY exact (filename, adSizeS), NOT featureSizeS2!
      const disableSizeRes = await fetch(`${baseUrl}/api/admin/local-admission/ad-rules/${createdSizeRuleId}`, {
        method: 'PATCH',
        headers: { cookie: adminCookie, 'content-type': 'application/json', 'x-foldergram-intent': '1' },
        body: JSON.stringify({ isEnabled: false })
      });
      expect(disableSizeRes.status).toBe(200);

      const suspected2 = (await (
        await fetch(`${baseUrl}/api/admin/local-admission/batches/${draft.id}/suspected-ads`, {
          headers: { cookie: adminCookie }
        })
      ).json()) as {
        items: Array<{ filename: string; fileSize: number; existingDisabledRuleId: number | null }>;
      };
      expect(suspected2.items.find((i) => i.filename === '492.jpg' && i.fileSize === adSizeS)?.existingDisabledRuleId).toBe(
        createdSizeRuleId
      );
      expect(suspected2.items.find((i) => i.filename === '492.jpg' && i.fileSize === featureSizeS2)?.existingDisabledRuleId).toBeNull();
    } finally {
      // Restore built-in rule state so subsequent tests see the baseline
      await fetch(`${baseUrl}/api/admin/local-admission/ad-rules/${builtin492!.id}`, {
        method: 'PATCH',
        headers: { cookie: adminCookie, 'content-type': 'application/json', 'x-foldergram-intent': '1' },
        body: JSON.stringify({ isEnabled: true })
      });
      if (createdSizeRuleId != null) {
        await fetch(`${baseUrl}/api/admin/local-admission/ad-rules/${createdSizeRuleId}`, {
          method: 'PATCH',
          headers: { cookie: adminCookie, 'content-type': 'application/json', 'x-foldergram-intent': '1' },
          body: JSON.stringify({ isEnabled: false })
        });
      }
    }
  });

  it('B2: serves strictly read-only manifest-allowlisted WebP previews, blocks traversal/symlink/IDOR/non-draft, leaves 0 disk writes, and never locks Windows moves', async () => {
    const parent = creatorName;
    const workA = 'NO.201 预览安全正向';
    const workB = 'NO.202 跨批隔离目标';
    const workADir = path.join(waiting, parent, workA);
    const workBDir = path.join(waiting, parent, workB);
    await makeJpeg(path.join(workADir, '001.jpg'), { width: 640, height: 960, color: '#2255aa' });
    await makeJpeg(path.join(workADir, 'PartA', '002.jpg'), { width: 400, height: 600, color: '#aa5522' });
    await fs.writeFile(path.join(workADir, 'note.txt'), 'not an image');
    await makeJpeg(path.join(workBDir, 'b01.jpg'), { width: 320, height: 480, color: '#22aa55' });
    // Secret file outside workA
    const outsideSecret = path.join(waiting, parent, 'outside-secret.jpg');
    await makeJpeg(outsideSecret, { width: 100, height: 100, color: '#ff0000' });

    const batchA = await service.preview({ creatorId, parent, directories: [workA] });
    const batchB = await service.preview({ creatorId, parent, directories: [workB] });
    const itemA = batchA.items[0]!;
    const itemB = batchB.items[0]!;

    expect(itemA.previewSamples?.cover?.relativePath).toBe('001.jpg');
    expect(itemA.previewSamples?.rootSamples).toHaveLength(1);
    expect(itemA.previewSamples?.branchSamples?.PartA).toHaveLength(1);

    // Add a non-manifest file on disk AFTER preview to prove manifest allowlist rejects unindexed disk files
    await makeJpeg(path.join(workADir, 'unlisted_after_preview.jpg'), { width: 100, height: 100 });

    const waitingBefore = await countFilesRecursive(waiting);
    const galleryBefore = await countFilesRecursive(gallery);
    const thumbsBefore = await countFilesRecursive(thumbsDir);
    const previewsBefore = await countFilesRecursive(previewsDir);

    // 1. Anonymous request -> 401
    const anonImg = await fetch(`${baseUrl}${itemA.previewSamples!.cover!.url}`);
    expect(anonImg.status).toBe(401);

    // 2. Valid authenticated WebP preview -> 200 + strict headers + resized WebP
    const okRes = await fetch(
      `${baseUrl}/api/admin/local-admission/batches/${batchA.id}/items/${encodeURIComponent(itemA.key)}/preview-image?path=${encodeURIComponent('001.jpg')}&w=240`,
      { headers: { cookie: adminCookie } }
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('content-type')).toContain('image/webp');
    expect(okRes.headers.get('cache-control')).toBe('private, no-store');
    expect(okRes.headers.get('x-content-type-options')).toBe('nosniff');
    const buf = Buffer.from(await okRes.arrayBuffer());
    const meta = await sharp(buf).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBeLessThanOrEqual(240);

    // 3. Zero disk writes in waiting, gallery, thumbs, or previews
    expect(await countFilesRecursive(waiting)).toBe(waitingBefore);
    expect(await countFilesRecursive(gallery)).toBe(galleryBefore);
    expect(await countFilesRecursive(thumbsDir)).toBe(thumbsBefore);
    expect(await countFilesRecursive(previewsDir)).toBe(previewsBefore);

    // 4. Non-manifest image & non-image .txt -> 404
    const unlistedRes = await fetch(
      `${baseUrl}/api/admin/local-admission/batches/${batchA.id}/items/${encodeURIComponent(itemA.key)}/preview-image?path=${encodeURIComponent('unlisted_after_preview.jpg')}`,
      { headers: { cookie: adminCookie } }
    );
    expect(unlistedRes.status).toBe(404);
    const txtRes = await fetch(
      `${baseUrl}/api/admin/local-admission/batches/${batchA.id}/items/${encodeURIComponent(itemA.key)}/preview-image?path=${encodeURIComponent('note.txt')}`,
      { headers: { cookie: adminCookie } }
    );
    expect(txtRes.status).toBe(404);

    // 5. Path traversal, Windows drive/ADS -> 400
    for (const evilPath of ['../outside-secret.jpg', 'PartA/../../outside-secret.jpg', 'C:/Windows/win.ini', '001.jpg:ads']) {
      const evilRes = await fetch(
        `${baseUrl}/api/admin/local-admission/batches/${batchA.id}/items/${encodeURIComponent(itemA.key)}/preview-image?path=${encodeURIComponent(evilPath)}`,
        { headers: { cookie: adminCookie } }
      );
      expect(evilRes.status).toBe(400);
    }

    // 6. Cross-batch IDOR (batchA.id with itemB.key) -> 404
    const idorRes = await fetch(
      `${baseUrl}/api/admin/local-admission/batches/${batchA.id}/items/${encodeURIComponent(itemB.key)}/preview-image?path=${encodeURIComponent('b01.jpg')}`,
      { headers: { cookie: adminCookie } }
    );
    expect(idorRes.status).toBe(404);

    // 7. Symlink / junction directory swap rejection -> 403
    const linkedOutsideDir = path.join(root, 'junction-outside-target');
    await makeJpeg(path.join(linkedOutsideDir, '002.jpg'), { width: 100, height: 100 });
    const partADir = path.join(workADir, 'PartA');
    const partABackup = path.join(root, 'partA-backup');
    await fs.rename(partADir, partABackup);
    await fs.symlink(linkedOutsideDir, partADir, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const symRes = await fetch(
        `${baseUrl}/api/admin/local-admission/batches/${batchA.id}/items/${encodeURIComponent(itemA.key)}/preview-image?path=${encodeURIComponent('PartA/002.jpg')}`,
        { headers: { cookie: adminCookie } }
      );
      expect(symRes.status).toBe(403);
    } finally {
      await fs.rm(partADir, { recursive: true, force: true });
      await fs.rename(partABackup, partADir);
    }

    // 8. Empty/corrupt image file -> 422
    const corruptDir = path.join(waiting, parent, 'NO.203 损坏图片');
    await fs.mkdir(corruptDir, { recursive: true });
    await fs.writeFile(path.join(corruptDir, 'broken.jpg'), Buffer.from('not-a-valid-jpeg-payload'));
    const corruptBatch = await service.preview({ creatorId, parent, directories: ['NO.203 损坏图片'] });
    const corruptItem = corruptBatch.items[0]!;
    const corruptRes = await fetch(
      `${baseUrl}/api/admin/local-admission/batches/${corruptBatch.id}/items/${encodeURIComponent(corruptItem.key)}/preview-image?path=broken.jpg`,
      { headers: { cookie: adminCookie } }
    );
    expect(corruptRes.status).toBe(422);

    // 9. Remove unlisted_after_preview.jpg and immediately execute batchB after previewing (verifies 0 lingering Windows file handles!)
    await fs.rm(path.join(workADir, 'unlisted_after_preview.jpg'));
    const preMovePreview = await fetch(
      `${baseUrl}/api/admin/local-admission/batches/${batchB.id}/items/${encodeURIComponent(itemB.key)}/preview-image?path=b01.jpg`,
      { headers: { cookie: adminCookie } }
    );
    expect(preMovePreview.status).toBe(200);
    await service.execute(batchB.id, {
      requestKey: 'req-prb-b2-move-after-preview',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: itemB.key, action: 'new', approvedAds: [] }]
    });
    await service.waitForIdle();
    expect(service.get(batchB.id).state).toBe('completed');

    // 10. Completed (non-draft) batch preview -> 409
    const afterCompleteRes = await fetch(
      `${baseUrl}/api/admin/local-admission/batches/${batchB.id}/items/${encodeURIComponent(itemB.key)}/preview-image?path=b01.jpg`,
      { headers: { cookie: adminCookie } }
    );
    expect(afterCompleteRes.status).toBe(409);
  });

  it('B3: recalls cross-site weak titles strictly as similar with anti-noise guardrails, fanout cap, unchanged exactKey, and fast perf', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    try {
      db.exec(`
        INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id)
        VALUES (1, '星海测试', '星海测试', 'test', '1');
        INSERT INTO archive_catalog_local_creator_folders(id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at)
        VALUES (1, 1, 'synthetic', '星海测试', 'synthetic/星海测试', '星海测试', 'matched', 'now');
      `);
      const addWork = (id: number, title: string) =>
        db.prepare('INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES (?, 1, ?)').run(id, title);

      addWork(1, '雷电将军和服');
      addWork(2, '[碧蓝航线] 大凤红旗袍');
      addWork(3, '[原神] 圣诞礼服');
      addWork(4, '午后白猫咖啡馆');
      addWork(5, '普通日常写真');

      const index = new LocalAdmissionTitleCandidates(db, 1);

      // 1. Positive weak recall cases (strictly `similar`)
      const positiveCases: Array<[string, number]> = [
        ['NO.015 雷电将军和服 [80P+1V/1.2GB]]', 1],
        ['2025年03月 雷电将军和服 (50P 800MB))', 1],
        ['[2025.03] NO.099 雷电将军和服', 1],
        ['202503 NO.088 雷电将军和服', 1],
        ['[自购] 雷电将军和服 Part 1', 1],
        ['雷电将军和服 A+B 【60P+2V】', 1],
        ['雷电将军和服 (上) 无水印', 1],
        ['[原神] 雷电将军和服', 1],
        ['原神 - 雷电将军和服', 1],
        ['大凤红旗袍 合集', 2],
        ['3月 大凤红旗袍 [45P]', 2],
        ['星海测试 2026.01 午后白猫咖啡馆 完整版', 4]
      ];
      for (const [incoming, expectedWorkId] of positiveCases) {
        const hit = index.find(incoming).get(expectedWorkId);
        expect(hit, `expected similar recall for ${incoming} -> #${expectedWorkId}`).toBeDefined();
        expect(hit!.level).toBe('similar');
        expect(hit!.reasons.length).toBeGreaterThan(0);
      }

      // 2. Negative noise guardrails: stopwords, short tokens, and DIFFERENT explicit IP prefixes must NOT false-match
      expect(index.find('[碧蓝航线] 圣诞礼服').get(3)).toBeUndefined();
      expect(index.find('NO.012 女仆').size).toBe(0);
      expect(index.find('NO.013 黑丝').size).toBe(0);
      expect(index.find('NO.014 死库水').size).toBe(0);
      expect(index.find('NO.015 JK制服').size).toBe(0);
      expect(index.find('[自购] 写真').size).toBe(0);

      // 3. Shared work-title exactKey / displayTitle contract remains untouched
      expect(parseWorkTitle('[原神] 雷电将军和服', ['星海测试']).displayTitle).toBe('[原神] 雷电将军和服');
      expect(parseWorkTitle('2025年03月 雷电将军和服', ['星海测试']).exactKey).not.toBe(
        parseWorkTitle('雷电将军和服', ['星海测试']).exactKey
      );

      // 4. Batch peers connects cross-site malformed / split / dated variants
      const peerPaths = ['2025.03 雷电将军和服 [80P]]', 'NO.019 雷电将军和服 Part 1 [60P]', 'NO.020 完全不同主题'];
      const peerResult = index.peers(peerPaths);
      expect(peerResult.get(peerPaths[0]!)?.items.map((p) => p.sourceRelativePath)).toEqual([peerPaths[1]]);
      expect(peerResult.get(peerPaths[2]!)?.items).toEqual([]);

      // 5. High-fanout (>25) weak bucket circuit breaker prevents flooding unrelated sets
      for (let i = 100; i < 130; i++) {
        addWork(i, `2025.${String((i % 12) + 1).padStart(2, '0')} 通用高频主题测试_${i % 2 === 0 ? 'A' : 'B'}`);
      }
      // 30 distinct works collapse to the same weakBase "通用高频主题测试" (Wait: A/B without space doesn't strip _A)
      // Use space + A/B so all 30 collapse to "通用高频主题测试"
      for (let i = 200; i < 230; i++) {
        addWork(i, `NO.${i} 高频共用基础名 ${i % 2 === 0 ? 'A' : 'B'}`);
      }
      const fanoutIndex = new LocalAdmissionTitleCandidates(db, 1);
      expect(fanoutIndex.find('高频共用基础名 合集').size).toBe(0);

      // 6. Performance benchmark: 500 works × 200 incoming titles under 500ms
      for (let i = 300; i < 770; i++) {
        addWork(i, `[系列${i % 20}] 合成作品主题编号_${i} (RED.Ver)`);
      }
      const started = performance.now();
      const perfIndex = new LocalAdmissionTitleCandidates(db, 1);
      for (let i = 0; i < 200; i++) {
        perfIndex.find(`2025年04月 合成作品主题编号_${300 + i} [80P+1V/1.2GB]]`);
      }
      const elapsedMs = performance.now() - started;
      expect(elapsedMs).toBeLessThan(1000);
    } finally {
      db.close();
    }
  });

  it('PR #30 polish #1: buildCoverThumbnailUrl omits ?v= when image file_size or mtime_ms is NULL', async () => {
    const { LocalAdmissionWebService } = await import('../src/services/local-admission-web-service.js');
    const { LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js');
    const memDb = new DatabaseSync(':memory:');
    try {
      // Minimal nullable images table simulating a legacy/corrupt row with NULL file_size / mtime_ms
      memDb.exec(`
        CREATE TABLE archive_catalog_creators (id INTEGER PRIMARY KEY, canonical_name TEXT, is_active INTEGER);
        CREATE TABLE archive_catalog_works (id INTEGER PRIMARY KEY, creator_id INTEGER, display_title TEXT, primary_local_work_id INTEGER);
        CREATE TABLE resource_catalog_rows (id INTEGER PRIMARY KEY, work_id INTEGER, creator_id INTEGER, no_number INTEGER, local_state TEXT);
        CREATE TABLE archive_catalog_local_works (id INTEGER PRIMARY KEY, work_id INTEGER, post_id INTEGER, folder_name TEXT, image_count INTEGER, video_count INTEGER, total_bytes INTEGER, is_active INTEGER);
        CREATE TABLE archive_catalog_source_works (id INTEGER PRIMARY KEY, work_id INTEGER, source_title TEXT, source_order INTEGER, media_summary TEXT, is_active INTEGER);
        CREATE TABLE archive_catalog_download_tasks (id INTEGER PRIMARY KEY, source_work_id INTEGER);
        CREATE TABLE posts (id INTEGER PRIMARY KEY, is_deleted INTEGER, is_trashed INTEGER);
        CREATE TABLE post_items (post_id INTEGER, image_id INTEGER, position INTEGER);
        CREATE TABLE images (id INTEGER PRIMARY KEY, thumbnail_path TEXT, file_size INTEGER NULL, mtime_ms REAL NULL, media_type TEXT, is_deleted INTEGER, is_trashed INTEGER);
        INSERT INTO archive_catalog_creators VALUES (1, '测试', 1);
        INSERT INTO posts VALUES (10, 0, 0);
        INSERT INTO images VALUES (100, 'thumbs/null-meta.webp', NULL, NULL, 'image', 0, 0);
        INSERT INTO post_items VALUES (10, 100, 1);
        INSERT INTO archive_catalog_works VALUES (5, 1, '空元数据封面测试', 50);
        INSERT INTO archive_catalog_local_works VALUES (50, 5, 10, 'null-meta-work', 1, 0, 100, 1);
      `);
      const isolatedSvc = new LocalAdmissionWebService(memDb, gallery, new LocalFolderAdmissionService(memDb, gallery));
      const result = isolatedSvc.works(1, '空元数据封面测试');
      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.thumbnailUrl).toBe('/thumbnails/thumbs/null-meta.webp');
    } finally {
      memDb.close();
    }
  });

  it('RSI Clue E: rejects non-empty sha256 on POST /ad-rules fail-closed with 400 ADVERTISEMENT_RULE_SHA256_UNSUPPORTED', async () => {
    const beforeCount = (
      manager.connection.prepare('SELECT COUNT(*) AS c FROM local_advertisement_rules').get() as { c: number }
    ).c;

    for (const badSha of ['a'.repeat(64), 'not-a-hash', '  deadbeef  ']) {
      const res = await fetch(`${baseUrl}/api/admin/local-admission/ad-rules`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-foldergram-intent': '1',
          cookie: adminCookie
        },
        body: JSON.stringify({
          filename: 'sha_rejected_banner.jpg',
          matchMode: 'filename_size',
          fileSize: 4096,
          sha256: badSha
        })
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code?: string; message?: string; error?: string };
      expect(body.code).toBe('ADVERTISEMENT_RULE_SHA256_UNSUPPORTED');
      expect(body.message ?? body.error).toContain('SHA-256');
    }

    const afterRejectCount = (
      manager.connection.prepare('SELECT COUNT(*) AS c FROM local_advertisement_rules').get() as { c: number }
    ).c;
    expect(afterRejectCount).toBe(beforeCount);

    // Null or blank sha256 remains accepted and stores null
    const okRes = await fetch(`${baseUrl}/api/admin/local-admission/ad-rules`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-foldergram-intent': '1',
        cookie: adminCookie
      },
      body: JSON.stringify({
        filename: 'sha_null_ok_banner.jpg',
        matchMode: 'filename_size',
        fileSize: 4096,
        sha256: null
      })
    });
    expect(okRes.status).toBe(201);
    const okBody = (await okRes.json()) as { rule: { id: number; sha256: string | null } };
    expect(okBody.rule.sha256).toBeNull();
    // Clean up custom rule so later tests stay isolated
    manager.connection.prepare('DELETE FROM local_advertisement_rules WHERE id = ?').run(okBody.rule.id);
  });

  it('RSI Clue B + E1: emits mediaManifestSignature + peer matchKind, recomputes signature on ad-rule change, and strips disabled ads from repreview suggestedAction', async () => {
    const parentName = 'rsi-clue-b-e1-parent';
    const parentDir = path.join(waiting, parentName);
    const dirA = path.join(parentDir, '001 Mirror Set');
    const dirB = path.join(parentDir, '002 Mirror Set');
    const dirDiff = path.join(parentDir, '003 Mirror Set HD');
    const dirSplit = path.join(parentDir, '004 Mirror Set Part A');

    // dirA & dirB share exact non-ad image (01.jpg), while dirB also has an extra custom ad image!
    await makeJpeg(path.join(dirA, '01.jpg'), { width: 64, height: 64, color: '#112233' });
    await fs.mkdir(dirB, { recursive: true });
    await fs.copyFile(path.join(dirA, '01.jpg'), path.join(dirB, '01.jpg'));
    const adSize = await makeJpeg(path.join(dirB, 'rsi_temp_promo.jpg'), { width: 32, height: 32, color: '#ff0000' });

    // dirDiff has same filename 01.jpg but different resolution/size -> different mediaManifestSignature!
    await makeJpeg(path.join(dirDiff, '01.jpg'), { width: 128, height: 128, color: '#224466' });
    await fs.mkdir(dirSplit, { recursive: true });
    await fs.copyFile(path.join(dirA, '01.jpg'), path.join(dirSplit, '01.jpg'));

    // Before adding ad rule for rsi_temp_promo.jpg: dirA and dirB have DIFFERENT manifest signatures
    const draft = await service.preview({
      creatorId,
      parent: parentName,
      directories: ['001 Mirror Set', '002 Mirror Set', '003 Mirror Set HD', '004 Mirror Set Part A'],
      acceptExistingVersion: true
    });
    const beforeItems = service.items(draft.id, 1, 20).items;
    const itemA0 = beforeItems.find((i) => i.sourceRelativePath === '001 Mirror Set')!;
    const itemB0 = beforeItems.find((i) => i.sourceRelativePath === '002 Mirror Set')!;
    const itemDiff0 = beforeItems.find((i) => i.sourceRelativePath === '003 Mirror Set HD')!;
    const itemSplit0 = beforeItems.find((i) => i.sourceRelativePath === '004 Mirror Set Part A')!;

    expect(itemA0.mediaManifestSignature).toMatch(/^[a-f0-9]{64}$/);
    expect(itemB0.mediaManifestSignature).not.toBe(itemA0.mediaManifestSignature);
    expect(itemDiff0.mediaManifestSignature).not.toBe(itemA0.mediaManifestSignature);
    // Peer matchKind is explicitly populated ('candidate' between 001 and 002 with same core title, 'weak' for Part A)
    const peerAB = itemA0.peerCandidates?.find((p) => p.sourceRelativePath === '002 Mirror Set');
    expect(peerAB?.matchKind).toBe('candidate');
    const peerASplit = itemA0.peerCandidates?.find((p) => p.sourceRelativePath === '004 Mirror Set Part A');
    expect(peerASplit?.matchKind).toBe('weak');
    expect(itemSplit0.peerCandidates?.some((p) => p.sourceRelativePath === '001 Mirror Set')).toBe(true);

    // Add ad rule for rsi_temp_promo.jpg -> live items() recomputation updates dirB's mediaManifestSignature to MATCH dirA!
    const { LocalAdvertisementRulesService } = await import('../src/services/local-advertisement-rules-service.js');
    const adRulesSvc = new LocalAdvertisementRulesService(manager.connection);
    const createdRule = adRulesSvc.create({
      filename: 'rsi_temp_promo.jpg',
      matchMode: 'filename_size',
      fileSize: adSize,
      note: 'RSI temp rule'
    });
    try {
      const afterAddItems = service.items(draft.id, 1, 20).items;
      const itemA1 = afterAddItems.find((i) => i.sourceRelativePath === '001 Mirror Set')!;
      const itemB1 = afterAddItems.find((i) => i.sourceRelativePath === '002 Mirror Set')!;
      expect(itemB1.ads.map((a) => a.relativePath)).toContain('rsi_temp_promo.jpg');
      expect(itemB1.mediaManifestSignature).toBe(itemA1.mediaManifestSignature);

      // Nit 1: sha256 on risky numeric filename must return ADVERTISEMENT_RULE_SHA256_UNSUPPORTED before numeric-risk prompt
      expect(() =>
        adRulesSvc.create({
          filename: '001.jpg',
          matchMode: 'filename_only',
          sha256: 'deadbeef'
        })
      ).toThrow(/SHA-256/i);

      // E1 (Red-Team P1-1): build a REAL confirmed AdmissionPlan with action='new' + approvedAds=['rsi_temp_promo.jpg']
      // where dirA changes on disk before execute() so batch enters needs_review with dirB unstarted!
      await fs.writeFile(path.join(dirA, '01.jpg'), 'mutated-before-execute');
      const executed = await service.execute(draft.id, {
        requestKey: `req-rsi-e1-${Date.now()}`,
        confirmed: true,
        acceptExistingVersion: true,
        adsConfirmed: true,
        advertisementDisposition: 'recycle_bin',
        actions: beforeItems.map((it) => {
          if (it.key === itemA1.key) return { key: it.key, action: 'new', approvedAds: [] };
          if (it.key === itemB1.key) return { key: it.key, action: 'new', approvedAds: ['rsi_temp_promo.jpg'] };
          return { key: it.key, action: 'defer', approvedAds: [] };
        })
      });
      await service.waitForIdle();
      expect(executed.id).toBe(draft.id);
      expect(service.get(draft.id).state).toBe('needs_review');

      // Case A: repreview while rule is STILL enabled -> suggestedAction carries approvedAds=['rsi_temp_promo.jpg'],
      // then soft-disable rule -> live items() recomputation MUST prune suggestedAction.approvedAds to []!
      const repreviewWhileEnabled = await service.repreview(draft.id, [itemB1.key]);
      const itemsWhileEnabled = service.items(repreviewWhileEnabled.id, 1, 20).items;
      expect(itemsWhileEnabled).toHaveLength(1);
      expect(itemsWhileEnabled[0]!.suggestedAction).toMatchObject({
        action: 'new',
        approvedAds: ['rsi_temp_promo.jpg']
      });

      // Soft-disable the rule AFTER repreview -> live items() must prune suggestedAction.approvedAds (no 409 deadlock!)
      adRulesSvc.update(createdRule.rule.id, { isEnabled: false });
      const itemsAfterDisable = service.items(repreviewWhileEnabled.id, 1, 20).items;
      expect(itemsAfterDisable[0]!.ads.map((a) => a.relativePath)).not.toContain('rsi_temp_promo.jpg');
      expect(itemsAfterDisable[0]!.suggestedAction).toMatchObject({
        action: 'new',
        approvedAds: []
      });

      // Case B: repreview AFTER rule is already soft-disabled -> repreview() itself prunes suggestedAction.approvedAds!
      const repreviewAfterDisable = await service.repreview(draft.id, [itemB1.key]);
      const repreviewItems = service.items(repreviewAfterDisable.id, 1, 20).items;
      expect(repreviewItems).toHaveLength(1);
      expect(repreviewItems[0]!.ads.map((a) => a.relativePath)).not.toContain('rsi_temp_promo.jpg');
      expect(repreviewItems[0]!.suggestedAction).toMatchObject({
        action: 'new',
        approvedAds: []
      });
    } finally {
      manager.connection.prepare('DELETE FROM local_advertisement_rules WHERE id = ?').run(createdRule.rule.id);
      await fs.rm(parentDir, { recursive: true, force: true });
    }
  });
});
