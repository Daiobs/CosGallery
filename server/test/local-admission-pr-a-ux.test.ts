import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyzeAdmissionStructure, isRegularVideoSubdirectoryName } from '../src/utils/admission-structure.js';
import { imageDerivativeVersion } from '../src/utils/derivative-version.js';

describe.sequential('PR-A local admission efficiency & review experience (A1-A4)', () => {
  let root: string;
  let gallery: string;
  let waiting: string;
  let thumbsDir: string;
  let manager: typeof import('../src/db/database.js')['databaseManager'];
  let service: import('../src/services/local-admission-web-service.js').LocalAdmissionWebService;
  let creatorId: number;
  let otherCreatorId: number;
  let a4CreatorId: number;
  const creatorName = '合成博主A1';
  const otherCreatorName = '合成博主B2';
  const a4CreatorName = '合成博主C3';

  const makeJpeg = async (filePath: string) => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await sharp({ create: { width: 16, height: 24, channels: 3, background: '#336699' } }).jpeg().toFile(filePath);
  };

  const makeFakeMp4 = async (filePath: string) => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'));
  };

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-pr-a-admission-'));
    gallery = path.join(root, 'gallery');
    waiting = path.join(root, 'cos等待入库');
    thumbsDir = path.join(root, 'thumbs');
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    vi.stubEnv('DERIVATIVE_MODE', 'lazy');
    for (const [key, value] of Object.entries({
      DATA_ROOT: path.join(root, 'data'),
      DB_DIR: path.join(root, 'db'),
      GALLERY_ROOT: gallery,
      THUMBNAILS_DIR: thumbsDir,
      PREVIEWS_DIR: path.join(root, 'previews')
    })) {
      vi.stubEnv(key, value);
      await fs.mkdir(value, { recursive: true });
    }
    await fs.mkdir(waiting, { recursive: true });
    vi.resetModules();
    ({ databaseManager: manager } = await import('../src/db/database.js'));
    const db = manager.connection;
    db.prepare(`UPDATE storage_volumes SET root_path = ?, waiting_root_path = ? WHERE is_primary = 1`).run(gallery, waiting);
    db.prepare(`INSERT OR REPLACE INTO app_settings(key, value) VALUES('local-admission.waiting-root.v1', ?)`).run(waiting);
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const managed = new ManagedCreatorService(db, gallery);
    creatorId = managed.create({ name: creatorName, rating: 'R15', preference: 'liked' }).id;
    otherCreatorId = managed.create({ name: otherCreatorName, rating: 'R15', preference: 'liked' }).id;
    a4CreatorId = managed.create({ name: a4CreatorName, rating: 'R15', preference: 'liked' }).id;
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
    manager?.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('A1: provides zero-recursion gallery pre-awareness in workspace() and directories()', async () => {
    const db = manager.connection;
    const galleryCreatorDir = path.join(gallery, creatorName);
    await fs.mkdir(path.join(galleryCreatorDir, 'NO.001 已索引旧套'), { recursive: true });
    await fs.mkdir(path.join(galleryCreatorDir, 'NO.002 磁盘已有未扫描'), { recursive: true });

    const localFolderId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_creator_folders(creator_id, root_path, relative_path, absolute_path, folder_name, match_status, volume_id, is_active, scanned_at)
           VALUES(?, ?, ?, ?, ?, 'matched', 1, 1, '2026-12-01T00:00:00Z')`
        )
        .run(creatorId, gallery, creatorName, galleryCreatorDir, creatorName).lastInsertRowid
    );
    const indexedWorkId = Number(
      db
        .prepare(`INSERT INTO archive_catalog_works(creator_id, display_title) VALUES(?, ?)`)
        .run(creatorId, '已索引旧套').lastInsertRowid
    );
    db.prepare(
      `INSERT INTO archive_catalog_local_works(work_id, local_creator_folder_id, relative_path, absolute_path, folder_name, image_count, video_count, total_bytes, match_status, is_active, scanned_at)
       VALUES(?, ?, ?, ?, ?, 10, 0, 1024, 'matched', 1, '2026-12-01T00:00:00Z')`
    ).run(
      indexedWorkId,
      localFolderId,
      'NO.001 已索引旧套',
      path.join(galleryCreatorDir, 'NO.001 已索引旧套'),
      'NO.001 已索引旧套'
    );
    db.prepare(`INSERT INTO archive_catalog_works(creator_id, display_title) VALUES(?, ?)`).run(
      creatorId,
      '星海礼服 Vol.01'
    );

    const waitingCreatorDir = path.join(waiting, creatorName);
    const subdirs = [
      'NO.001 已索引旧套',
      'NO.002 磁盘已有未扫描',
      'NO.050 星海礼服 Vol.01',
      'NO.051 星海礼服 Vol.02',
      'NO.052 全新海边写真'
    ];
    for (const name of subdirs) {
      await makeJpeg(path.join(waitingCreatorDir, name, '001.jpg'));
    }
    await makeJpeg(path.join(waiting, '未知待匹配博主', '套图A', '001.jpg'));

    // 1. workspace() must NOT call fs.readdir outside waiting or its immediate children
    const readdirSpy = vi.spyOn(fs, 'readdir');
    const ws = await service.workspace();
    expect(readdirSpy.mock.calls.every((call) => call[0] === waiting || path.dirname(String(call[0])) === waiting)).toBe(true);
    readdirSpy.mockRestore();

    const matchedItem = ws.items.find((i) => i.name === creatorName);
    expect(matchedItem?.subdirCount).toBe(5);
    expect(matchedItem?.gallerySummary).toEqual({
      totalSubdirs: 5,
      existingDirCount: 1,
      titleMatchCount: 1,
      likelyNewCount: 3
    });
    const unknownItem = ws.items.find((i) => i.name === '未知待匹配博主');
    expect(unknownItem?.subdirCount).toBe(1);
    expect(unknownItem?.gallerySummary).toBeUndefined();

    // 2. directories(creatorId, parent) performs zero recursion into waiting work dirs while checking live gallery dir + SQLite
    const dirSpy = vi.spyOn(fs, 'readdir');
    const dirs = await service.directories(creatorId, creatorName);
    expect(dirSpy.mock.calls.some((call) => String(call[0]).startsWith(path.join(waitingCreatorDir, 'NO.052')))).toBe(false);
    dirSpy.mockRestore();

    const byName = new Map(dirs.items.map((d) => [d.name, d]));
    expect(byName.get('NO.001 已索引旧套')?.galleryStatus).toBe('in_gallery_disk');
    expect(byName.get('NO.002 磁盘已有未扫描')?.galleryStatus).toBe('in_gallery_disk');
    expect(byName.get('NO.050 星海礼服 Vol.01')?.galleryStatus).toBe('title_exact');
    expect(byName.get('NO.051 星海礼服 Vol.02')?.galleryStatus).toBe('title_similar');
    expect(byName.get('NO.052 全新海边写真')?.galleryStatus).toBe('new');
    expect(dirs.galleryCounts).toEqual({
      total: 5,
      selectable: 5,
      newCount: 1,
      inGalleryCount: 2,
      titleExactCount: 1,
      titleSimilarCount: 1
    });
  });

  it('A2: allows standard root-images + single regular video subdir into Group A while keeping risky layouts in Group D', async () => {
    expect(isRegularVideoSubdirectoryName('V')).toBe(true);
    expect(isRegularVideoSubdirectoryName('视频')).toBe(true);
    expect(isRegularVideoSubdirectoryName('Videos')).toBe(true);
    expect(isRegularVideoSubdirectoryName('视频(3)')).toBe(true);
    expect(isRegularVideoSubdirectoryName('花絮')).toBe(true);
    expect(isRegularVideoSubdirectoryName('Part2')).toBe(false);
    expect(isRegularVideoSubdirectoryName('番外套图')).toBe(false);

    const parentDir = path.join(waiting, otherCreatorName);

    const standardDir = path.join(parentDir, 'NO.010 根图加视频子目录');
    await makeJpeg(path.join(standardDir, '001.jpg'));
    await makeJpeg(path.join(standardDir, '002.jpg'));
    await makeFakeMp4(path.join(standardDir, '视频', 'clip1.mp4'));

    const oddNameDir = path.join(parentDir, 'NO.011 非常规视频目录名');
    await makeJpeg(path.join(oddNameDir, '001.jpg'));
    await makeFakeMp4(path.join(oddNameDir, 'Part2', 'clip1.mp4'));

    const mixedInsideDir = path.join(parentDir, 'NO.012 视频目录混图');
    await makeJpeg(path.join(mixedInsideDir, '001.jpg'));
    await makeJpeg(path.join(mixedInsideDir, '视频', 'extra.jpg'));
    await makeFakeMp4(path.join(mixedInsideDir, '视频', 'clip1.mp4'));

    const deepDir = path.join(parentDir, 'NO.013 深层嵌套视频');
    await makeJpeg(path.join(deepDir, '001.jpg'));
    await makeFakeMp4(path.join(deepDir, '视频', '高清', 'clip1.mp4'));

    const multiBranchDir = path.join(parentDir, 'NO.014 多分支合集');
    await makeJpeg(path.join(multiBranchDir, '图', '001.jpg'));
    await makeFakeMp4(path.join(multiBranchDir, '视频', 'clip1.mp4'));

    const archiveDir = path.join(parentDir, 'NO.015 含未解压压缩包');
    await makeJpeg(path.join(archiveDir, '001.jpg'));
    await fs.writeFile(path.join(archiveDir, 'bonus.zip'), 'not-extracted');

    const adOnlyDir = path.join(parentDir, 'NO.016 仅广告图片');
    await makeJpeg(path.join(adOnlyDir, '492.jpg'));

    const batch = await service.preview({
      creatorId: otherCreatorId,
      parent: otherCreatorName,
      directories: [
        'NO.010 根图加视频子目录',
        'NO.011 非常规视频目录名',
        'NO.012 视频目录混图',
        'NO.013 深层嵌套视频',
        'NO.014 多分支合集',
        'NO.015 含未解压压缩包',
        'NO.016 仅广告图片'
      ]
    });
    const byName = new Map(batch.items.map((item) => [item.sourceRelativePath, item]));

    const std = byName.get('NO.010 根图加视频子目录')!;
    expect(std.group).toBe('A');
    expect(std.structureWarnings).toBeUndefined();
    expect(std.needsBoundaryReview).toBeUndefined();
    expect(std.reviewIssues).toEqual([]);
    expect(std.structureSummary).toMatchObject({
      layout: 'root_images_single_video_dir',
      root: { images: 2, videos: 0, adImages: 0 },
      totalBranches: 1,
      maxDepth: 2,
      nestedArchiveCount: 0
    });
    expect(std.structureSummary?.branches).toEqual([
      expect.objectContaining({ name: '视频', images: 0, videos: 1, maxDepth: 2 })
    ]);

    expect(byName.get('NO.011 非常规视频目录名')).toMatchObject({
      group: 'D',
      needsBoundaryReview: true,
      structureSummary: expect.objectContaining({ layout: 'mixed_levels' })
    });
    expect(byName.get('NO.012 视频目录混图')).toMatchObject({
      group: 'D',
      needsBoundaryReview: true,
      structureSummary: expect.objectContaining({ layout: 'mixed_levels' })
    });
    expect(byName.get('NO.013 深层嵌套视频')).toMatchObject({
      group: 'D',
      needsBoundaryReview: true,
      structureSummary: expect.objectContaining({ layout: 'deep_nested', maxDepth: 3 })
    });
    expect(byName.get('NO.014 多分支合集')).toMatchObject({
      group: 'D',
      needsBoundaryReview: true,
      structureSummary: expect.objectContaining({ layout: 'multi_branch', totalBranches: 2 })
    });
    expect(byName.get('NO.015 含未解压压缩包')).toMatchObject({
      group: 'D',
      needsBoundaryReview: true,
      structureSummary: expect.objectContaining({ layout: 'nested_archives', nestedArchiveCount: 1 })
    });
    expect(byName.get('NO.016 仅广告图片')).toMatchObject({
      group: 'D',
      needsBoundaryReview: true,
      summary: expect.objectContaining({ images: 1, netImages: 0, adImages: 1 }),
      structureSummary: expect.objectContaining({ layout: 'ads_only' })
    });

    const manyBranches = Array.from({ length: 25 }, (_, i) => ({
      relativePath: `branch-${String(i).padStart(2, '0')}/001.jpg`,
      kind: 'image' as const,
      size: 100
    }));
    const analyzed = analyzeAdmissionStructure(manyBranches);
    expect(analyzed.structureSummary.totalBranches).toBe(25);
    expect(analyzed.structureSummary.branches).toHaveLength(20);
    expect(analyzed.structureSummary.branchesTruncated).toBe(true);
  });

  it('A3: assigns deterministic peerClusterId across within-batch duplicates without breaking reviewFingerprint stability', async () => {
    const parentDir = path.join(waiting, otherCreatorName);
    await makeJpeg(path.join(parentDir, 'NO.020 月影礼服', '001.jpg'));
    await makeJpeg(path.join(parentDir, 'NO.021 月影礼服 (RED.Ver)', '001.jpg'));
    await makeJpeg(path.join(parentDir, 'NO.022 独立新作', '001.jpg'));

    const batch1 = await service.preview({
      creatorId: otherCreatorId,
      parent: otherCreatorName,
      directories: ['NO.020 月影礼服', 'NO.021 月影礼服 (RED.Ver)', 'NO.022 独立新作']
    });
    const b1a = batch1.items.find((i) => i.sourceRelativePath === 'NO.020 月影礼服')!;
    const b1b = batch1.items.find((i) => i.sourceRelativePath === 'NO.021 月影礼服 (RED.Ver)')!;
    const b1c = batch1.items.find((i) => i.sourceRelativePath === 'NO.022 独立新作')!;

    expect(b1a.peerClusterId).toBeTruthy();
    expect(b1a.peerClusterId).toBe(b1b.peerClusterId);
    expect(b1c.peerClusterId).toBeUndefined();
    expect(b1a.peerCandidates).toEqual([
      { sourceRelativePath: 'NO.021 月影礼服 (RED.Ver)', reasons: [expect.any(String)], matchKind: 'version' }
    ]);

    const batch2 = await service.preview({
      creatorId: otherCreatorId,
      parent: otherCreatorName,
      directories: ['NO.020 月影礼服', 'NO.021 月影礼服 (RED.Ver)', 'NO.022 独立新作']
    });
    const b2a = batch2.items.find((i) => i.sourceRelativePath === 'NO.020 月影礼服')!;
    expect(b2a.key).not.toBe(b1a.key);
    expect(b2a.reviewFingerprint).toBe(b1a.reviewFingerprint);
    expect(b2a.peerClusterId).toBe(b1a.peerClusterId);
  });

  it('A4: generates derivative-versioned candidate thumbnailUrl (not scan_runs.id) and reports ad-excluded net media counts', async () => {
    const db = manager.connection;
    db.prepare(
      `INSERT INTO scan_runs(id, started_at, finished_at, status) VALUES(42, '2026-12-01T00:00:00Z', '2026-12-01T00:01:00Z', 'completed')`
    ).run();

    const folderId = Number(
      db
        .prepare(`INSERT INTO folders(folder_path, name, slug, role, volume_id) VALUES(?, ?, ?, 'normal', 1)`)
        .run(a4CreatorName, a4CreatorName, 'synthetic-c3').lastInsertRowid
    );
    const postId = Number(
      db
        .prepare(
          `INSERT INTO posts(folder_id, source_path, post_type, sort_timestamp, is_deleted, is_trashed)
           VALUES(?, ?, 'single', 1700000000, 0, 0)`
        )
        .run(folderId, `${a4CreatorName}/NO.030 樱花茶会/001.jpg`).lastInsertRowid
    );
    const coverSourcePath = path.join(gallery, a4CreatorName, 'NO.030 樱花茶会', '001.jpg');
    await makeJpeg(coverSourcePath);
    const coverStat = await fs.stat(coverSourcePath);
    const coverFileSize = coverStat.size;
    const coverMtimeMs = coverStat.mtimeMs;
    const imageId = Number(
      db
        .prepare(
          `INSERT INTO images(folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
           VALUES(?, '001.jpg', '.jpg', ?, ?, ?, 16, 24, 'image', 'image/jpeg', 'fp-1', ?, '2026-12-01T00:00:00Z', 1700000000, 'aa/cover-001.webp', 'aa/preview-001.webp')`
        )
        .run(
          folderId,
          `${a4CreatorName}/NO.030 樱花茶会/001.jpg`,
          coverSourcePath,
          coverFileSize,
          coverMtimeMs
        ).lastInsertRowid
    );
    db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 1)`).run(postId, imageId);

    const localFolderId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_creator_folders(creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, volume_id, is_active, scanned_at)
           VALUES(?, ?, ?, ?, ?, ?, 'matched', 1, 1, '2026-12-01T00:00:00Z')`
        )
        .run(a4CreatorId, folderId, gallery, a4CreatorName, path.join(gallery, a4CreatorName), a4CreatorName).lastInsertRowid
    );

    // primary_local_work_id = NULL fallback to active local work
    const workId = Number(
      db
        .prepare(`INSERT INTO archive_catalog_works(creator_id, display_title, primary_local_work_id) VALUES(?, ?, NULL)`)
        .run(a4CreatorId, '樱花茶会').lastInsertRowid
    );
    db.prepare(
      `INSERT INTO archive_catalog_local_works(work_id, local_creator_folder_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, total_bytes, match_status, is_active, scanned_at)
       VALUES(?, ?, ?, 'NO.030 樱花茶会', ?, 'NO.030 樱花茶会', 3, 0, 987654, 'matched', 1, '2026-12-01T00:00:00Z')`
    ).run(workId, localFolderId, postId, path.join(gallery, a4CreatorName, 'NO.030 樱花茶会'));

    const pendingDir = path.join(waiting, a4CreatorName, 'NO.099 樱花茶会');
    await makeJpeg(path.join(pendingDir, '001.jpg'));
    await makeJpeg(path.join(pendingDir, '002.jpg'));
    await makeJpeg(path.join(pendingDir, '003.jpg'));
    await makeJpeg(path.join(pendingDir, '492.jpg'));
    await fs.writeFile(path.join(pendingDir, '广告说明.txt'), 'ad link');

    const batch = await service.preview({
      creatorId: a4CreatorId,
      parent: a4CreatorName,
      directories: ['NO.099 樱花茶会']
    });
    const item = batch.items[0]!;
    const expectedVersion = imageDerivativeVersion(
      { file_size: coverFileSize, mtime_ms: coverMtimeMs, media_type: 'image' },
      'thumbnail'
    );

    expect(item.group).toBe('B');
    expect(item.candidates).toHaveLength(1);
    expect(item.candidates[0]).toMatchObject({
      workId,
      images: 3,
      videos: 0,
      bytes: 987654,
      thumbnailUrl: `/thumbnails/aa/cover-001.webp?v=${expectedVersion}`
    });
    expect(new URL(item.candidates[0]!.thumbnailUrl!, 'http://localhost').searchParams.get('v')).not.toBe('42');

    // Real Express GET /thumbnails/... must succeed with HTTP 200 (not 409 DERIVATIVE_VERSION_CHANGED!)
    const { createApp } = await import('../src/app.js');
    const { requestTestApp } = await import('./http-test-utils.js');
    const thumbRes = await requestTestApp(createApp(), 'GET', item.candidates[0]!.thumbnailUrl!);
    expect(thumbRes.status).toBe(200);

    expect(item.summary.images).toBe(4);
    expect(item.summary.netImages).toBe(3);
    expect(item.summary.adImages).toBe(1);
    expect(item.summary.adOther).toBe(1);
    expect(item.summary.netBytes).toBeLessThan(item.summary.bytes);

    const worksPage = service.works(a4CreatorId, '樱花茶会');
    expect(worksPage.items[0]).toMatchObject({
      workId,
      bytes: 987654,
      thumbnailUrl: `/thumbnails/aa/cover-001.webp?v=${expectedVersion}`
    });

    // Legacy draft without netImages/adImages upgrades cleanly on read with zero disk reads
    const storedRow = db.prepare(`SELECT summary_json FROM local_admission_web_items WHERE batch_id = ?`).get(batch.id) as {
      summary_json: string;
    };
    const legacySummary = JSON.parse(storedRow.summary_json);
    delete legacySummary.summary.netImages;
    delete legacySummary.summary.adImages;
    delete legacySummary.summary.adOther;
    delete legacySummary.summary.netBytes;
    db.prepare(`UPDATE local_admission_web_items SET summary_json = ? WHERE batch_id = ?`).run(
      JSON.stringify(legacySummary),
      batch.id
    );
    const readSpy = vi.spyOn(fs, 'readdir');
    const loaded = service.items(batch.id).items[0]!;
    expect(readSpy).not.toHaveBeenCalled();
    expect(loaded.summary.netImages).toBe(3);
    expect(loaded.summary.adImages).toBe(1);
    expect(loaded.summary.adOther).toBe(1);
  });

  it('RSI-A2: executes Group A root_images_single_video_dir while preserving exact original subdir hierarchy', async () => {
    const execCreatorName = '合成博主执行E2E';
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const execCreatorId = new ManagedCreatorService(manager.connection, gallery).create({
      name: execCreatorName,
      rating: 'R15',
      preference: 'liked'
    }).id;

    const setName = 'NO.040 保留子目录测试';
    const srcDir = path.join(waiting, execCreatorName, setName);
    await makeJpeg(path.join(srcDir, '001.jpg'));
    await makeFakeMp4(path.join(srcDir, '视频', 'clip1.mp4'));

    const draft = await service.preview({
      creatorId: execCreatorId,
      parent: execCreatorName,
      directories: [setName]
    });
    expect(draft.items[0]!.group).toBe('A');
    expect(draft.items[0]!.structureSummary?.layout).toBe('root_images_single_video_dir');

    await service.execute(draft.id, {
      requestKey: `req-rsi-e2e-${Date.now()}`,
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: draft.items[0]!.key, action: 'new', displayTitle: setName }]
    });
    await service.waitForIdle();

    const execItem = service.items(draft.id).items[0]!;
    // File move & verification always succeed and preserve exact subdir hierarchy regardless of host ffprobe availability.
    expect(['files_verified', 'completed']).toContain(execItem.executionState);
    const targetDir = path.join(gallery, execCreatorName, setName);
    await expect(fs.access(path.join(targetDir, '001.jpg'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(targetDir, '视频', 'clip1.mp4'))).resolves.toBeUndefined();
    await expect(fs.access(srcDir)).rejects.toThrow();
  });

  it('RSI-A1/A2: isolates multi-volume pre-awareness, strips nested creator relative_path in posts fallback, and ignores empty deep dirs for hasDeepMedia', async () => {
    // 1. Empty deep subdirectory must NOT falsely emit deep_nested media warning
    const emptyDeepAnalysis = analyzeAdmissionStructure([
      { relativePath: '001.jpg', kind: 'image', size: 100 },
      { relativePath: '视频', kind: 'directory', size: 0 },
      { relativePath: '视频/clip1.mp4', kind: 'video', size: 200 },
      { relativePath: '空目录', kind: 'directory', size: 0 },
      { relativePath: '空目录/二层', kind: 'directory', size: 0 },
      { relativePath: '空目录/二层/三层', kind: 'directory', size: 0 }
    ]);
    expect(emptyDeepAnalysis.warnings).toEqual([]);
    expect(emptyDeepAnalysis.structureSummary.layout).toBe('root_images_single_video_dir');

    // 2. Multi-volume isolation + nested creator relative_path in posts fallback
    const db = manager.connection;
    const vol2Root = path.join(root, 'gallery-vol2');
    const vol2Waiting = path.join(root, 'waiting-vol2');
    await fs.mkdir(vol2Root, { recursive: true });
    await fs.mkdir(vol2Waiting, { recursive: true });

    const { volumeManagementService } = await import('../src/services/volume-management-service.js');
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const createdVol = await volumeManagementService.createVolume(
      {
        displayName: '副卷测试B',
        rootPath: vol2Root,
        accessMode: 'read_write',
        waitingRootPath: vol2Waiting
      },
      db
    );
    const vol2Id = createdVol.volume.id;
    volumeRegistryService.invalidateCache(db);

    const vol2CreatorName = '合成副卷博主V2';
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const vol2CreatorId = new ManagedCreatorService(db, vol2Root).create({
      name: vol2CreatorName,
      rating: 'R15',
      preference: 'liked'
    }).id;

    // Bind creator to nested folder on Vol 2 + add scanned carousel post without local_works row
    const nestedRel = `分组A/${vol2CreatorName}`;
    await fs.mkdir(path.join(vol2Root, nestedRel, 'NO.002 副卷磁盘目录'), { recursive: true });
    const gFolderId = Number(
      db
        .prepare(`INSERT INTO folders(folder_path, name, slug, role, volume_id) VALUES(?, ?, ?, 'normal', ?)`)
        .run(nestedRel, vol2CreatorName, 'synthetic-vol2-nested', vol2Id).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO archive_catalog_local_creator_folders(creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, volume_id, is_active, scanned_at)
       VALUES(?, ?, ?, ?, ?, ?, 'matched', ?, 1, '2026-12-01T00:00:00Z')`
    ).run(vol2CreatorId, gFolderId, vol2Root, nestedRel, path.join(vol2Root, nestedRel), vol2CreatorName, vol2Id);
    const vol2PostImgPath = path.join(vol2Root, nestedRel, 'NO.001 副卷帖子目录', '001.jpg');
    await makeJpeg(vol2PostImgPath);
    const vol2ImgStat = await fs.stat(vol2PostImgPath);
    const vol2PostId = Number(
      db
        .prepare(
          `INSERT INTO posts(folder_id, source_path, post_type, sort_timestamp, is_deleted, is_trashed)
           VALUES(?, ?, 'single', 1700000000, 0, 0)`
        )
        .run(gFolderId, `${nestedRel}/NO.001 副卷帖子目录/001.jpg`).lastInsertRowid
    );
    const vol2ImgId = Number(
      db
        .prepare(
          `INSERT INTO images(folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
           VALUES(?, '001.jpg', '.jpg', ?, ?, ?, 16, 24, 'image', 'image/jpeg', 'fp-v2-1', ?, '2026-12-01T00:00:00Z', 1700000000, 'bb/v2-001.webp', 'bb/v2-preview-001.webp')`
        )
        .run(gFolderId, `${nestedRel}/NO.001 副卷帖子目录/001.jpg`, vol2PostImgPath, vol2ImgStat.size, vol2ImgStat.mtimeMs).lastInsertRowid
    );
    db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 1)`).run(vol2PostId, vol2ImgId);

    // Put folders in both Vol 1 waiting (cross-volume) and Vol 2 waiting (same-volume)
    await makeJpeg(path.join(waiting, vol2CreatorName, 'NO.001 副卷帖子目录', '001.jpg'));
    await makeJpeg(path.join(vol2Waiting, vol2CreatorName, 'NO.001 副卷帖子目录', '001.jpg'));
    await makeJpeg(path.join(vol2Waiting, vol2CreatorName, 'NO.002 副卷磁盘目录', '001.jpg'));
    await makeJpeg(path.join(vol2Waiting, vol2CreatorName, 'NO.003 副卷新作', '001.jpg'));

    // Primary volume workspace must NOT attach gallerySummary for Vol 2 creator
    const ws1 = await service.workspace(1);
    const crossVolEntry = ws1.items.find((i) => i.name === vol2CreatorName);
    expect(crossVolEntry?.gallerySummary).toBeUndefined();

    // Secondary volume workspace & directories MUST reflect Vol 2 gallery (including nested creator relative_path post!)
    const ws2 = await service.workspace(vol2Id);
    const vol2Entry = ws2.items.find((i) => i.name === vol2CreatorName);
    expect(vol2Entry?.gallerySummary).toEqual({
      totalSubdirs: 3,
      existingDirCount: 1,
      titleMatchCount: 0,
      likelyNewCount: 2
    });

    const dirs2 = await service.directories(vol2CreatorId, vol2CreatorName, vol2Id);
    const byName2 = new Map(dirs2.items.map((d) => [d.name, d]));
    expect(byName2.get('NO.001 副卷帖子目录')?.galleryStatus).toBe('in_gallery_disk');
    expect(byName2.get('NO.002 副卷磁盘目录')?.galleryStatus).toBe('in_gallery_disk');
    expect(byName2.get('NO.003 副卷新作')?.galleryStatus).toBe('new');
  });

  it('Phase 1 UX fix: resolves cover thumbnail and indexed state for legacy post_id IS NULL local works with creator isolation and deleted-post exclusion', async () => {
    const db = manager.connection;
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const managed = new ManagedCreatorService(db, gallery);
    const legacyCreatorName = '合成遗留封面博主L1';
    const otherLegacyCreatorName = '合成隔离对照博主L2';
    const legacyCreatorId = managed.create({ name: legacyCreatorName, rating: 'R15', preference: 'liked' }).id;
    const otherLegacyCreatorId = managed.create({ name: otherLegacyCreatorName, rating: 'R15', preference: 'liked' }).id;

    const legacyCreatorDir = path.join(gallery, legacyCreatorName);
    await fs.mkdir(legacyCreatorDir, { recursive: true });
    const workFolderName = 'NO.151 合成申鹤旧套';
    const deletedWorkFolderName = 'NO.152 合成已删旧套';
    const otherWorkFolderName = 'NO.153 跨博主隔离套';

    const gFolderId = Number(
      db
        .prepare(`INSERT INTO folders(folder_path, name, slug, role, volume_id) VALUES(?, ?, ?, 'normal', 1)`)
        .run(legacyCreatorName, legacyCreatorName, 'synthetic-legacy-cover-folder').lastInsertRowid
    );
    const otherGFolderId = Number(
      db
        .prepare(`INSERT INTO folders(folder_path, name, slug, role, volume_id) VALUES(?, ?, ?, 'normal', 1)`)
        .run(otherLegacyCreatorName, otherLegacyCreatorName, 'synthetic-other-legacy-cover-folder').lastInsertRowid
    );
    const localFolderId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_creator_folders(creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, volume_id, is_active, scanned_at)
           VALUES(?, ?, ?, ?, ?, ?, 'matched', 1, 1, '2026-12-01T00:00:00Z')`
        )
        .run(legacyCreatorId, gFolderId, gallery, legacyCreatorName, legacyCreatorDir, legacyCreatorName).lastInsertRowid
    );
    const otherLocalFolderId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_creator_folders(creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, volume_id, is_active, scanned_at)
           VALUES(?, ?, ?, ?, ?, ?, 'matched', 1, 1, '2026-12-01T00:00:00Z')`
        )
        .run(
          otherLegacyCreatorId,
          otherGFolderId,
          gallery,
          otherLegacyCreatorName,
          path.join(gallery, otherLegacyCreatorName),
          otherLegacyCreatorName
        ).lastInsertRowid
    );

    // 1) Active legacy post matched by source_path while archive_catalog_local_works.post_id IS NULL
    const legacyPostId = Number(
      db
        .prepare(
          `INSERT INTO posts(folder_id, source_path, post_type, sort_timestamp, is_deleted, is_trashed)
           VALUES(?, ?, 'single', 1700000100, 0, 0)`
        )
        .run(gFolderId, `${legacyCreatorName}/${workFolderName}`).lastInsertRowid
    );
    const legacyImgId = Number(
      db
        .prepare(
          `INSERT INTO images(folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
           VALUES(?, '001.jpg', '.jpg', ?, ?, 2048, 16, 24, 'image', 'image/jpeg', 'fp-legacy-151', 1700000100000, '2026-12-01T00:00:00Z', 1700000100, 'legacy/151-cover.webp', 'legacy/151-preview.webp')`
        )
        .run(gFolderId, `${legacyCreatorName}/${workFolderName}/001.jpg`, path.join(legacyCreatorDir, workFolderName, '001.jpg'))
        .lastInsertRowid
    );
    db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 1)`).run(legacyPostId, legacyImgId);

    const legacyWorkId = Number(
      db
        .prepare(`INSERT INTO archive_catalog_works(creator_id, display_title) VALUES(?, ?)`)
        .run(legacyCreatorId, '合成申鹤旧套').lastInsertRowid
    );
    const legacyLocalWorkId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_works(work_id, local_creator_folder_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, total_bytes, match_status, is_active, scanned_at)
           VALUES(?, ?, NULL, ?, ?, ?, 74, 1, 926000000, 'matched', 1, '2026-12-01T00:00:00Z')`
        )
        .run(legacyWorkId, localFolderId, workFolderName, path.join(legacyCreatorDir, workFolderName), workFolderName).lastInsertRowid
    );
    db.prepare(`UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?`).run(legacyLocalWorkId, legacyWorkId);

    // 2) Deleted legacy post (post_id IS NULL) must still be excluded by outer WHERE, matching explicit post_id semantics
    const deletedPostId = Number(
      db
        .prepare(
          `INSERT INTO posts(folder_id, source_path, post_type, sort_timestamp, is_deleted, is_trashed)
           VALUES(?, ?, 'single', 1700000200, 1, 0)`
        )
        .run(gFolderId, `${legacyCreatorName}/${deletedWorkFolderName}`).lastInsertRowid
    );
    const deletedImgId = Number(
      db
        .prepare(
          `INSERT INTO images(folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
           VALUES(?, '001.jpg', '.jpg', ?, ?, 2048, 16, 24, 'image', 'image/jpeg', 'fp-legacy-152', 1700000200000, '2026-12-01T00:00:00Z', 1700000200, 'legacy/152-cover.webp', 'legacy/152-preview.webp')`
        )
        .run(gFolderId, `${legacyCreatorName}/${deletedWorkFolderName}/001.jpg`, path.join(legacyCreatorDir, deletedWorkFolderName, '001.jpg'))
        .lastInsertRowid
    );
    db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 1)`).run(deletedPostId, deletedImgId);
    const deletedWorkId = Number(
      db
        .prepare(`INSERT INTO archive_catalog_works(creator_id, display_title) VALUES(?, ?)`)
        .run(legacyCreatorId, '合成已删旧套').lastInsertRowid
    );
    const deletedLocalWorkId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_works(work_id, local_creator_folder_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, total_bytes, match_status, is_active, scanned_at)
           VALUES(?, ?, NULL, ?, ?, ?, 10, 0, 100000, 'matched', 1, '2026-12-01T00:00:00Z')`
        )
        .run(deletedWorkId, localFolderId, deletedWorkFolderName, path.join(legacyCreatorDir, deletedWorkFolderName), deletedWorkFolderName)
        .lastInsertRowid
    );
    db.prepare(`UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?`).run(deletedLocalWorkId, deletedWorkId);

    // 3) Cross-creator folder guard: local_work pointing to another creator's folder must NOT leak that creator's cover
    const otherPostId = Number(
      db
        .prepare(
          `INSERT INTO posts(folder_id, source_path, post_type, sort_timestamp, is_deleted, is_trashed)
           VALUES(?, ?, 'single', 1700000300, 0, 0)`
        )
        .run(otherGFolderId, `${otherLegacyCreatorName}/${otherWorkFolderName}`).lastInsertRowid
    );
    const otherImgId = Number(
      db
        .prepare(
          `INSERT INTO images(folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
           VALUES(?, '001.jpg', '.jpg', ?, ?, 2048, 16, 24, 'image', 'image/jpeg', 'fp-legacy-153', 1700000300000, '2026-12-01T00:00:00Z', 1700000300, 'legacy/153-other.webp', 'legacy/153-other-prev.webp')`
        )
        .run(
          otherGFolderId,
          `${otherLegacyCreatorName}/${otherWorkFolderName}/001.jpg`,
          path.join(gallery, otherLegacyCreatorName, otherWorkFolderName, '001.jpg')
        ).lastInsertRowid
    );
    db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 1)`).run(otherPostId, otherImgId);
    const crossWorkId = Number(
      db
        .prepare(`INSERT INTO archive_catalog_works(creator_id, display_title) VALUES(?, ?)`)
        .run(legacyCreatorId, '跨博主隔离测试套').lastInsertRowid
    );
    const crossLocalWorkId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_works(work_id, local_creator_folder_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, total_bytes, match_status, is_active, scanned_at)
           VALUES(?, ?, NULL, ?, ?, ?, 12, 0, 200000, 'matched', 1, '2026-12-01T00:00:00Z')`
        )
        .run(
          crossWorkId,
          otherLocalFolderId,
          otherWorkFolderName,
          path.join(gallery, otherLegacyCreatorName, otherWorkFolderName),
          otherWorkFolderName
        ).lastInsertRowid
    );
    db.prepare(`UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?`).run(crossLocalWorkId, crossWorkId);

    const expectedVersion = imageDerivativeVersion({ file_size: 2048, mtime_ms: 1700000100000, media_type: 'image' }, 'thumbnail');
    const expectedThumbUrl = `/thumbnails/legacy/151-cover.webp?v=${encodeURIComponent(expectedVersion)}`;

    // Verify works() picker resolves legacy cover + indexed state, excludes deleted legacy post, and blocks cross-creator folder leak
    const pickerRes = service.works(legacyCreatorId, '');
    const legacyChoice = pickerRes.items.find((item) => item.workId === legacyWorkId);
    expect(legacyChoice?.thumbnailUrl).toBe(expectedThumbUrl);
    expect(legacyChoice?.localState).toBe('indexed');
    expect(pickerRes.items.find((item) => item.workId === deletedWorkId)).toBeUndefined();
    const crossChoice = pickerRes.items.find((item) => item.workId === crossWorkId);
    expect(crossChoice?.thumbnailUrl).toBeNull();
    expect(crossChoice?.localState).toBe('unavailable');

    // Verify preview candidate workChoice() also resolves legacy cover + indexed state (fixing "无封面" in AdmissionItemEditor)
    const waitingCandidateDir = path.join(waiting, legacyCreatorName, 'NO.296 合成申鹤旧套');
    await makeJpeg(path.join(waitingCandidateDir, '001.jpg'));
    const previewBatch = await service.preview({
      creatorId: legacyCreatorId,
      parent: legacyCreatorName,
      directories: ['NO.296 合成申鹤旧套']
    });
    const previewItems = service.items(previewBatch.id).items;
    expect(previewItems).toHaveLength(1);
    expect(previewItems[0]!.conflicts).toEqual([]);
    const matchedCandidate = previewItems[0]!.candidates.find((c) => c.workId === legacyWorkId);
    expect(matchedCandidate).toBeDefined();
    expect(matchedCandidate?.thumbnailUrl).toBe(expectedThumbUrl);
    expect(matchedCandidate?.localState).toBe('indexed');
  });

  it('Phase 2: workspace().unpackedReadySummary intersects primary disk with 0 extra readdir, dedupes/blocks cross-volume, handles secondary onOtherVolume, and tolerates missing table', async () => {
    const db = manager.connection;
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const managed = new ManagedCreatorService(db, gallery);
    const now = '2026-12-11T00:00:00.000Z';

    const pCreatorName = '合成主卷解包博主P1';
    const v2CreatorName = '合成副卷跨卷博主P2';
    const pCreatorId = managed.create({ name: pCreatorName, rating: 'R15', preference: 'liked' }).id;
    const v2CreatorId = managed.create({ name: v2CreatorName, rating: 'R15', preference: 'liked' }).id;

    // Create secondary volume Vol 2 and bind v2CreatorId to Vol 2
    const vol2Root = path.join(root, 'gallery-p2-vol2');
    const vol2Waiting = path.join(root, 'waiting-p2-vol2');
    await fs.mkdir(vol2Root, { recursive: true });
    await fs.mkdir(vol2Waiting, { recursive: true });
    const { volumeManagementService } = await import('../src/services/volume-management-service.js');
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const createdVol = await volumeManagementService.createVolume(
      { displayName: '副卷P2盘', rootPath: vol2Root, accessMode: 'read_write', waitingRootPath: vol2Waiting },
      db
    );
    const vol2Id = createdVol.volume.id;
    volumeRegistryService.invalidateCache(db);

    const v2FolderId = Number(
      db
        .prepare(`INSERT INTO folders(folder_path, name, slug, role, volume_id) VALUES(?, ?, 'synth-p2-v2', 'normal', ?)`)
        .run(v2CreatorName, v2CreatorName, vol2Id).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO archive_catalog_local_creator_folders(creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, volume_id, is_active, scanned_at)
       VALUES(?, ?, ?, ?, ?, ?, 'matched', ?, 1, ?)`
    ).run(v2CreatorId, v2FolderId, vol2Root, v2CreatorName, path.join(vol2Root, v2CreatorName), v2CreatorName, vol2Id, now);

    // Prepare real unpacked directories on Primary waiting root (including mixed-case actual dir name)
    await makeJpeg(path.join(waiting, pCreatorName, 'NO.101 AlphaSet', '001.jpg'));
    await makeJpeg(path.join(waiting, pCreatorName, 'NO.102 BetaSet', '001.jpg'));
    await makeJpeg(path.join(waiting, pCreatorName, 'NO.103 AmbiguousDup', '001.jpg'));
    await makeJpeg(path.join(waiting, pCreatorName, 'NO.104 LegacyUnproven', '001.jpg'));
    await makeJpeg(path.join(waiting, v2CreatorName, 'NO.201 CrossVolSet', '001.jpg'));
    // Also place a same-named directory on Vol 2 waiting root (secondary workspace MUST NOT intersect against it!)
    await makeJpeg(path.join(vol2Waiting, v2CreatorName, 'NO.201 CrossVolSet', '001.jpg'));

    const { captureWaitingDirectoryProvenance, writeUpstreamUnpackProvenance } = await import(
      '../src/services/upstream/safe-archive-unpacker.js'
    );
    const insertJob = db.prepare(
      `INSERT INTO upstream_unpack_jobs(staging_task_id, subscription_id, entry_id, creator_id, source, source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256, waiting_parent_name, waiting_work_dir_name, status, cleanup_status, created_at, updated_at)
       VALUES(NULL, NULL, NULL, ?, ?, ?, ?, 2048, 1700000000000, 'sha-p2', ?, ?, ?, 'not_ready', ?, ?)`
    );
    const seedJobWithProvenance = async (
      cId: number,
      archivePath: string,
      archiveName: string,
      parentName: string,
      recordedDirName: string,
      actualDiskDirName: string
    ) => {
      const id = Number(
        insertJob.run(cId, 'ecytt', archivePath, archiveName, parentName, recordedDirName, 'unpacked', now, now)
          .lastInsertRowid
      );
      const prov = await captureWaitingDirectoryProvenance({
        unpackJobId: id,
        creatorId: cId,
        targetVolumeId: 1,
        waitingRoot: waiting,
        waitingParentName: parentName,
        waitingWorkDirName: recordedDirName,
        targetDirPath: path.join(waiting, parentName, actualDiskDirName),
        publishedAt: now
      });
      writeUpstreamUnpackProvenance(db, prov);
      return id;
    };

    // 1) Single verified job with case-folded dir variant on win32 (exact on POSIX, no whitespace trimming)
    const normalizedDirVariant = process.platform === 'win32' ? 'no.101 alphaset' : 'NO.101 AlphaSet';
    await seedJobWithProvenance(pCreatorId, 'R:/inbox/101.7z', '101.7z', pCreatorName, normalizedDirVariant, 'NO.101 AlphaSet');
    // 2) Second distinct verified dir for same creator
    await seedJobWithProvenance(pCreatorId, 'R:/inbox/102.7z', '102.7z', pCreatorName, 'NO.102 BetaSet', 'NO.102 BetaSet');
    // 3) Ambiguous duplicate unpacked jobs sharing the same waiting slot -> excluded from ready groups & counted stale
    await seedJobWithProvenance(pCreatorId, 'R:/inbox/103-a.7z', '103-a.7z', pCreatorName, 'NO.103 AmbiguousDup', 'NO.103 AmbiguousDup');
    await seedJobWithProvenance(pCreatorId, 'R:/inbox/103-b.7z', '103-b.7z', pCreatorName, 'NO.103 AmbiguousDup', 'NO.103 AmbiguousDup');
    // 4) Legacy unpacked job without stored provenance -> excluded from ready groups & counted stale
    insertJob.run(pCreatorId, 'ecytt', 'R:/inbox/104-legacy.7z', '104-legacy.7z', pCreatorName, 'NO.104 LegacyUnproven', 'unpacked', now, now);
    // 5) Stale unpacked job whose dir no longer exists on disk
    insertJob.run(pCreatorId, 'ecytt', 'R:/inbox/999-missing.7z', '999-missing.7z', pCreatorName, 'NO.999 GhostMissing', 'unpacked', now, now);
    // 6) Cross-volume creator unpacked on primary waiting root (with valid primary provenance)
    await seedJobWithProvenance(v2CreatorId, 'R:/inbox/201.7z', '201.7z', v2CreatorName, 'NO.201 CrossVolSet', 'NO.201 CrossVolSet');
    // 7) Already ingested job must be ignored
    insertJob.run(pCreatorId, 'ecytt', 'R:/inbox/100-done.7z', '100-done.7z', pCreatorName, 'NO.101 AlphaSet', 'ingested', now, now);

    // Primary volume workspace: assert zero extra fs.readdir calls beyond waiting root + parent dirs
    const readdirSpy = vi.spyOn(fs, 'readdir');
    const wsPrimary = await service.workspace(1);
    const waitingReaddirCalls = readdirSpy.mock.calls.filter((call) => String(call[0]).startsWith(waiting));
    // 1 for waiting root + 1 per parent dir in waiting (never per-job or per-work-dir)
    const rootChildren = (await fs.readdir(waiting, { withFileTypes: true })).filter((d) => d.isDirectory());
    expect(waitingReaddirCalls.length).toBe(1 + rootChildren.length);
    readdirSpy.mockRestore();

    expect(wsPrimary.unpackedReadySummary).toEqual({
      targetVolumeId: 1,
      onOtherVolume: false,
      pendingJobCount: 7,
      creatorCount: 2,
      dirCount: 3,
      staleJobCount: 4,
      staleJobIds: expect.arrayContaining([expect.any(Number)]),
      groups: [
        {
          creatorId: v2CreatorId,
          creatorName: v2CreatorName,
          parent: v2CreatorName,
          directories: ['NO.201 CrossVolSet'],
          sources: ['ecytt'],
          crossVolumeBlocked: true,
          owningVolumeId: vol2Id,
          owningVolumeName: '副卷P2盘'
        },
        {
          creatorId: pCreatorId,
          creatorName: pCreatorName,
          parent: pCreatorName,
          directories: ['NO.101 AlphaSet', 'NO.102 BetaSet'],
          sources: ['ecytt']
        }
      ]
    });

    // Secondary volume workspace: returns lightweight onOtherVolume summary without intersecting Vol 2 waiting dirs
    const wsSecondary = await service.workspace(vol2Id);
    expect(wsSecondary.unpackedReadySummary).toEqual({
      targetVolumeId: 1,
      onOtherVolume: true,
      pendingJobCount: 7,
      creatorCount: 2,
      dirCount: 0,
      staleJobCount: 0,
      staleJobIds: [],
      groups: []
    });

    // Minimal DB without upstream_unpack_jobs table: workspace() works cleanly without crashing
    const { DatabaseSync } = await import('node:sqlite');
    const { LocalAdmissionWebService } = await import('../src/services/local-admission-web-service.js');
    const minDb = new DatabaseSync(':memory:');
    try {
      minDb.exec(`
        CREATE TABLE app_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE archive_catalog_creators(id INTEGER PRIMARY KEY, canonical_name TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1);
        CREATE TABLE archive_catalog_creator_aliases(id INTEGER PRIMARY KEY, creator_id INTEGER NOT NULL, alias TEXT NOT NULL);
      `);
      minDb
        .prepare(`INSERT INTO app_settings(key, value) VALUES('local-admission.waiting-root.v1', ?)`)
        .run(waiting);
      const minService = new LocalAdmissionWebService(minDb, gallery);
      const minWs = await minService.workspace();
      expect(minWs.unpackedReadySummary).toBeUndefined();
      expect(minWs.waitingRoot).toBe(waiting);
    } finally {
      minDb.close();
    }
  });
});
