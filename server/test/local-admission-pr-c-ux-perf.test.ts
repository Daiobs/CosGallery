import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertPathInsideCanonicalLocalIngestRoot,
  canonicalizeLocalIngestPath
} from '../src/utils/local-ingest-paths.js';

describe.sequential('PR-C C1 Step 1 bounded-concurrency validation & reparse-point safety', () => {
  let root: string;
  let gallery: string;
  let waiting: string;
  let outsideDir: string;
  let manager: typeof import('../src/db/database.js')['databaseManager'];
  let service: import('../src/services/local-admission-web-service.js').LocalAdmissionWebService;
  let creatorId: number;
  let creator2Id: number;
  const creatorName = '合成博主C1大目录';
  const creator2Name = '合成博主C1次目录';

  const makeJpeg = async (filePath: string) => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await sharp({ create: { width: 12, height: 12, channels: 3, background: '#4477aa' } })
      .jpeg()
      .toFile(filePath);
  };

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-pr-c-perf-'));
    gallery = path.join(root, 'gallery');
    waiting = path.join(root, 'cos等待入库');
    outsideDir = path.join(root, 'outside-target');
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    vi.stubEnv('DERIVATIVE_MODE', 'lazy');
    for (const [key, value] of Object.entries({
      DATA_ROOT: path.join(root, 'data'),
      DB_DIR: path.join(root, 'db'),
      GALLERY_ROOT: gallery,
      THUMBNAILS_DIR: path.join(root, 'thumbs'),
      PREVIEWS_DIR: path.join(root, 'previews')
    })) {
      vi.stubEnv(key, value);
      await fs.mkdir(value, { recursive: true });
    }
    await fs.mkdir(waiting, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    vi.resetModules();
    ({ databaseManager: manager } = await import('../src/db/database.js'));
    const db = manager.connection;
    db.prepare(`UPDATE storage_volumes SET root_path = ?, waiting_root_path = ? WHERE is_primary = 1`).run(
      gallery,
      waiting
    );
    db.prepare(`INSERT OR REPLACE INTO app_settings(key, value) VALUES('local-admission.waiting-root.v1', ?)`).run(
      waiting
    );
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const managed = new ManagedCreatorService(db, gallery);
    creatorId = managed.create({ name: creatorName, rating: 'R15', preference: 'liked' }).id;
    creator2Id = managed.create({ name: creator2Name, rating: 'R15', preference: 'liked' }).id;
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

  it('assertPathInsideCanonicalLocalIngestRoot enforces direct-child, traversal, and symlink boundaries', async () => {
    const canonicalWaiting = await canonicalizeLocalIngestPath(waiting);
    const directDir = path.join(waiting, 'safe-direct-child');
    const nestedDir = path.join(directDir, 'grandchild');
    await fs.mkdir(nestedDir, { recursive: true });

    const ok = await assertPathInsideCanonicalLocalIngestRoot(canonicalWaiting, directDir, {
      allowRoot: false,
      directChild: true
    });
    expect(ok.relative).toBe('safe-direct-child');

    await expect(
      assertPathInsideCanonicalLocalIngestRoot(canonicalWaiting, nestedDir, {
        allowRoot: false,
        directChild: true
      })
    ).rejects.toThrow(/outside its allowed root/i);

    await expect(
      assertPathInsideCanonicalLocalIngestRoot(canonicalWaiting, path.join(waiting, '..', 'outside-target'), {
        allowRoot: false,
        directChild: true
      })
    ).rejects.toThrow(/outside its allowed root/i);

    const escapeLink = path.join(waiting, 'escape-link-check');
    await fs.symlink(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      await expect(
        assertPathInsideCanonicalLocalIngestRoot(canonicalWaiting, escapeLink, {
          allowRoot: false,
          directChild: true
        })
      ).rejects.toThrow(/outside its allowed root/i);
    } finally {
      await fs.rm(escapeLink, { recursive: true, force: true });
      await fs.rm(directDir, { recursive: true, force: true });
    }
  });

  it('directories() resolves parent canonical path once, validates 60+ subdirs concurrently in deterministic order, and blocks junctions/reserved dirs', async () => {
    const db = manager.connection;
    const galleryCreatorDir = path.join(gallery, creatorName);
    const waitingCreatorDir = path.join(waiting, creatorName);
    await fs.mkdir(galleryCreatorDir, { recursive: true });
    await fs.mkdir(waitingCreatorDir, { recursive: true });

    // Seed 50 existing gallery dirs + 1 exact title work + 10 new dirs = 60 normal work dirs
    db.prepare(`INSERT INTO archive_catalog_works(creator_id, display_title) VALUES(?, ?)`).run(
      creatorId,
      '银月幻想曲'
    );
    const createdNames: string[] = [];
    for (let i = 1; i <= 50; i++) {
      const name = `NO.${String(i).padStart(3, '0')} 图库已有旧套`;
      createdNames.push(name);
      await fs.mkdir(path.join(galleryCreatorDir, name), { recursive: true });
      await fs.mkdir(path.join(waitingCreatorDir, name), { recursive: true });
    }
    const titleHitName = 'NO.051 银月幻想曲';
    createdNames.push(titleHitName);
    await fs.mkdir(path.join(waitingCreatorDir, titleHitName), { recursive: true });
    for (let i = 52; i <= 60; i++) {
      const name = `NO.${String(i).padStart(3, '0')} 增量全新套图`;
      createdNames.push(name);
      await fs.mkdir(path.join(waitingCreatorDir, name), { recursive: true });
    }

    // Add 1 external junction/symlink and 1 reserved internal dir
    const badLinkName = 'NO.099 外部重解析链接';
    await fs.symlink(
      outsideDir,
      path.join(waitingCreatorDir, badLinkName),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    await fs.mkdir(path.join(waitingCreatorDir, '.local-admission-attachments'), { recursive: true });

    const realpathSpy = vi.spyOn(fs, 'realpath');
    const result = await service.directories(creatorId, creatorName);
    const parentRealpathCalls = realpathSpy.mock.calls.filter(
      (call) => path.resolve(String(call[0])) === path.resolve(waitingCreatorDir)
    );
    const childRealpathCalls = realpathSpy.mock.calls.filter(
      (call) => path.dirname(path.resolve(String(call[0]))) === path.resolve(waitingCreatorDir)
    );
    realpathSpy.mockRestore();

    // Parent canonicalization happens once (not repeated 60+ times inside child loop!)
    expect(parentRealpathCalls.length).toBeLessThanOrEqual(2);
    // Every selectable non-symlink child is still realpath-verified (60 normal children; symlink rejected at lstat before realpath)
    expect(childRealpathCalls.length).toBe(60);

    // Reserved dir excluded; symlink included as unselectable with Chinese link error; deterministic zh-Hans-CN sort preserved
    expect(result.items.some((item) => item.name === '.local-admission-attachments')).toBe(false);
    expect(result.items).toHaveLength(61);
    const expectedOrder = [...createdNames, badLinkName].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
    expect(result.items.map((item) => item.name)).toEqual(expectedOrder);

    const linkItem = result.items.find((item) => item.name === badLinkName);
    expect(linkItem?.selectable).toBe(false);
    expect(linkItem?.reason).toContain('链接');

    expect(result.galleryCounts).toEqual({
      total: 61,
      selectable: 60,
      newCount: 9,
      inGalleryCount: 50,
      titleExactCount: 1,
      titleSimilarCount: 0
    });
  });

  it('workspace() resolves waiting root canonical path once, inspects parents concurrently in deterministic order, and blocks junction parents', async () => {
    await makeJpeg(path.join(waiting, creator2Name, 'NO.001 样本套图', '001.jpg'));
    await fs.mkdir(path.join(waiting, '仅保留空父目录', '.local-admission-attachments'), { recursive: true });
    const linkedParentName = '外部链接父目录';
    await fs.symlink(
      outsideDir,
      path.join(waiting, linkedParentName),
      process.platform === 'win32' ? 'junction' : 'dir'
    );

    const realpathSpy = vi.spyOn(fs, 'realpath');
    const ws = await service.workspace();
    const rootRealpathCalls = realpathSpy.mock.calls.filter(
      (call) => path.resolve(String(call[0])) === path.resolve(waiting)
    );
    realpathSpy.mockRestore();

    // Root canonicalized once (not once per creator parent folder)
    expect(rootRealpathCalls.length).toBeLessThanOrEqual(2);
    // Empty/reserved-only parent omitted
    expect(ws.items.some((item) => item.name === '仅保留空父目录')).toBe(false);
    // Junction parent blocked with selectable: false
    const linkedParent = ws.items.find((item) => item.name === linkedParentName);
    expect(linkedParent?.selectable).toBe(false);
    expect(linkedParent?.reason).toContain('链接');
    // Normal creator parent populated with gallerySummary & sorted deterministically
    const names = ws.items.map((item) => item.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')));
    const c2 = ws.items.find((item) => item.name === creator2Name);
    expect(c2?.selectable).toBe(true);
    expect(c2?.subdirCount).toBe(1);
    expect(c2?.gallerySummary).toEqual({
      totalSubdirs: 1,
      likelyNewCount: 1,
      existingDirCount: 0,
      titleMatchCount: 0
    });
  });
});
