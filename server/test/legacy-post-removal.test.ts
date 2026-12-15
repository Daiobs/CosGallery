import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { requestTestApp } from './http-test-utils.js';
import { createLegacyPostFixture, type LegacyPostFixture } from './helpers/legacy-post-fixture.js';

const methods = ['POST', 'DELETE'] as const;
const routes = [
  ['POST', 'posts'], ['POST', 'images'], ['DELETE', 'posts'], ['DELETE', 'images']
] as const;
const headers = { 'x-foldergram-intent': '1' };
const blocked = 'LEGACY_POST_OWNERSHIP_UNCERTAIN';

describe.sequential('legacy Post removal ownership across HTTP and direct service calls', () => {
  let f: LegacyPostFixture;
  async function setup(options?: Parameters<typeof createLegacyPostFixture>[0]) {
    f = await createLegacyPostFixture(options);
    onTestFinished(f.dispose);
  }

  async function request(
    method: string,
    route: string,
    id = route.toLowerCase() === 'images' ? f.images.at(-1)!.id : f.post.id,
    extraHeaders: Record<string, string> = {}
  ) {
    const url = `/api/${route}/${id}${method === 'POST' ? '/trash' : ''}`;
    return requestTestApp(await f.getApp(), method, url, { ...headers, ...extraHeaders });
  }

  async function expectBlocked(
    method: string,
    route: string,
    code: string,
    snapshot?: Awaited<ReturnType<LegacyPostFixture['snapshot']>>
  ) {
    const before = snapshot ?? await f.snapshot();
    const response = await request(method, route);
    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.code).toBe(code);
    expect(response.body.message).not.toContain('Synthetic');
    expect(response.body.message).not.toContain(f.root);
    expect(await f.snapshot()).toEqual(before);
  }

  async function managedSnapshot() {
    await setup();
    expect(f.images[1]!.id).toBe(f.sibling.post.id);
    expect(f.catalog()?.items).toMatchObject([{ workId: f.legacy!.workId, primaryPostId: f.post.id, localState: 'indexed' }]);
    const { WorkRemovalService } = await import('../src/services/work-removal-service.js');
    const preview = await new WorkRemovalService().preview(f.legacy!.workId, 'trash');
    expect(preview.blockers.join(' ')).toContain('尚未关联');
    // The Work preview may record its own receipt. Only changes after this point concern the old entry.
    const before = await f.snapshot();
    expect(before.violations).toEqual([]);
    expect(before.rows.media_trash_entries).toEqual([]);
    expect(before.visible).toContain(f.post.id);
    return before;
  }

  it.each(routes)('blocks %s /api/%s for an exact-path Work without a post_id', async (method, route) => {
    const before = await managedSnapshot();
    await expectBlocked(method, route, blocked, before);
  });

  it.each(['trash', 'delete'])('rejects direct %s for the same Work without touching files or business state', async operation => {
    const before = await managedSnapshot();
    const { galleryService } = await import('../src/services/gallery-service.js');
    const { PermanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
    const invoke = async () => operation === 'trash'
      ? galleryService.trashImage(f.post.id)
      : new PermanentDeletionService().deletePost(f.post.id);
    await expect(invoke()).rejects.toMatchObject({ status: 409, code: blocked });
    expect(await f.snapshot()).toEqual(before);
  });

  it.each([
    ...routes.map(([method, route]) => [method, route, 2] as const),
    ['POST', 'posts', 1], ['DELETE', 'posts', 1]
  ] as const)('allows %s /api/%s for an unowned Post with %i members', async (method, route, members) => {
    await setup({ managed: false, members });
    expect(f.post.post_type).toBe(members === 1 ? 'single' : 'carousel');
    const response = await request(method, route);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toMatchObject({ ok: true, id: f.post.id });
    const { postRepository } = f.repo;
    expect(postRepository.findById(f.sibling.post.id)).toEqual(f.sibling.post);
    for (const file of f.sibling.files) await expect(fs.stat(file)).resolves.toBeDefined();
    if (method === 'DELETE') {
      expect(postRepository.findById(f.post.id)).toBeUndefined();
      for (const file of f.files) await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      expect(postRepository.findById(f.post.id)?.is_trashed).toBe(1);
      for (const file of f.files) await expect(fs.stat(file)).resolves.toBeDefined();
      const id = route === 'images' ? f.images[1]!.id : f.post.id;
      const restored = await requestTestApp(await f.getApp(), 'POST', `/api/${route}/${id}/restore`, headers);
      expect(restored.status).toBe(200);
      expect(postRepository.findById(f.post.id)?.is_trashed).toBe(0);
      expect(postRepository.listImageRecords(f.post.id).map(image => image.id)).toEqual(f.images.map(image => image.id));
    }
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it.each(methods)('resolves mixed-case image aliases on %s even if a sibling has the same Post ID', async method => {
    await setup();
    expect(f.images[1]!.id).toBe(f.sibling.post.id);
    await expectBlocked(method, 'ImAgEs', blocked);
  });

  it('restores only the aliased Post with a mixed-case URL', async () => {
    await setup({ managed: false });
    for (const id of [f.post.id, f.sibling.post.id]) expect((await request('POST', 'posts', id)).status).toBe(200);
    const result = await requestTestApp(await f.getApp(), 'POST', `/api/IMAGES/${f.images[1]!.id}/restore`, headers);
    expect(result.body).toMatchObject({ id: f.post.id, ok: true });
    expect(f.repo.postRepository.findById(f.sibling.post.id)?.is_trashed).toBe(1);
  });

  it.each(methods)('keeps the %s image alias distinct from a legal sibling Post with the same ID', async method => {
    await setup();
    const alias = f.images[1]!.id;
    expect(alias).toBe(f.sibling.post.id);
    await expectBlocked(method, 'images', blocked);
    // A mixed batch can still process the sibling, whose name shares the managed path prefix.
    const other = await request(method, 'posts', alias);
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect(other.body).toMatchObject({ ok: true, id: f.sibling.post.id });
    expect(f.repo.postRepository.findById(f.post.id)).toEqual(f.post);
    expect(f.repo.postRepository.findByImageId(alias)?.id).toBe(f.post.id);
    for (const file of f.files) await expect(fs.stat(file)).resolves.toBeDefined();
  });

  it.each(methods)('blocks %s on a previously trashed Post but permits its historical restore', async method => {
    await setup({ managed: false });
    expect((await request('POST', 'posts')).status).toBe(200);
    expect(f.repo.postRepository.findById(f.post.id)?.is_trashed).toBe(1);
    f.registerLegacy();
    await expectBlocked(method, 'images', blocked);
    const restored = await requestTestApp(await f.getApp(), 'POST', `/api/posts/${f.post.id}/restore`, headers);
    expect(restored.status).toBe(200);
    expect(f.repo.postRepository.findById(f.post.id)?.is_trashed).toBe(0);
    expect(f.catalog()?.items).toMatchObject([{ workId: f.legacy!.workId, primaryPostId: f.post.id }]);
  });

  for (const method of methods) {
    it.each([0, 1])(`retains the ${method} explicit Work guard with is_active=%i`, async active => {
      await setup();
      f.db.prepare('UPDATE archive_catalog_local_works SET post_id=?, is_active=? WHERE id=?')
        .run(f.post.id, active, f.legacy!.localId);
      await expectBlocked(method, 'posts', 'WORK_REMOVAL_REQUIRED');
    });

    it.each(['active', 'restored'])(`retains the ${method} guard for %s single-media history`, async state => {
      await setup({ managed: false });
      const mediaId = f.images[1]!.id;
      const url = `/api/posts/${f.post.id}/media/${mediaId}`;
      const trash = await requestTestApp(await f.getApp(), 'POST', url + '/trash', headers, {});
      expect(trash.body).toMatchObject({ ok: true, mediaId, remainingMediaCount: 1 });
      if (state === 'restored') {
        const restore = await requestTestApp(await f.getApp(), 'POST', url + '/restore', headers, {});
        expect(restore.body).toMatchObject({ ok: true, mediaId, remainingMediaCount: 2 });
        expect(f.repo.postRepository.listImageRecords(f.post.id).map(row => row.id)).toEqual(f.images.map(row => row.id));
      }
      expect(f.db.prepare('SELECT active FROM media_trash_entries WHERE image_id=?').get(mediaId))
        .toMatchObject({ active: state === 'restored' ? 0 : 1 });
      await expectBlocked(method, 'posts', 'WORK_REMOVAL_REQUIRED');
    });

    it.each(['offline', 'read-only'])(`preserves the ${method} error when the managed Post volume is %s`, async state => {
      await setup();
      const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
      const before = await f.snapshot();
      const offline = state === 'offline';
      const unplugged = path.join(f.root, 'unplugged');
      if (offline) {
        f.db.exec('UPDATE storage_volumes SET last_seen_online_at=CURRENT_TIMESTAMP WHERE is_primary=1');
        await fs.rename(f.config.galleryRoot, unplugged);
      } else {
        f.db.exec("UPDATE storage_volumes SET is_writable=0, access_mode='read_only_archive' WHERE is_primary=1");
      }
      volumeRegistryService.invalidateCache();
      try {
        const response = await request(method, 'images');
        expect(response.status, JSON.stringify(response.body)).toBe(offline ? 503 : 409);
        expect(response.body.code).toBe(offline ? 'VOLUME_OFFLINE' : 'VOLUME_READ_ONLY');
      } finally {
        if (offline) await fs.rename(unplugged, f.config.galleryRoot);
        volumeRegistryService.invalidateCache();
      }
      expect(await f.snapshot()).toEqual(before);
    });
  }

  it('preserves missing-target, unauthenticated and viewer errors before ownership disclosure', async () => {
    await setup();
    const before = await f.snapshot();
    for (const [method, route] of routes) {
      expect((await request(method, route, 999999)).status).toBe(404);
    }
    const { authService } = await import('../src/services/auth-service.js');
    const viewerPassword = randomUUID();
    authService.setAdminPassword(randomUUID());
    authService.setViewerAccess('password', viewerPassword);
    const login = await requestTestApp(await f.getApp(), 'POST', '/api/auth/login', headers, { password: viewerPassword });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    for (const [method, route] of routes) {
      expect((await request(method, route)).status).toBe(401);
      expect((await request(method, route, undefined, { Cookie: cookie })).status).toBe(403);
    }
    expect(await f.snapshot()).toEqual(before);
  });

  describe('legacy Post original identity', () => {
    const operations = () => f.db.prepare("SELECT state FROM removal_operations WHERE kind='post' AND target_id=?").all(f.post.id);

    async function replaceLastOriginal(change: 'size' | 'mtime' | 'withdrawn') {
      const image = f.images.at(-1)!;
      await fs.rename(image.absolute_path, path.join(f.root, 'displaced-original'));
      if (change === 'withdrawn') f.repo.imageRepository.markDeleted(image.relative_path);
      const bytes = 'x'.repeat(image.file_size + (change === 'size' ? 7 : 0));
      const time = Math.round(image.mtime_ms) + (change === 'mtime' ? 60_000 : 0);
      await fs.writeFile(image.absolute_path, bytes, { flag: 'wx' });
      await fs.utimes(image.absolute_path, new Date(time), new Date(time));
      const stat = await fs.stat(image.absolute_path);
      expect(stat.size).toBe(bytes.length);
      expect(Math.round(stat.mtimeMs)).toBe(time);
      return bytes;
    }

    async function expectReplacementSafe(
      response: Awaited<ReturnType<typeof request>>, bytes: string, before: Awaited<ReturnType<LegacyPostFixture['snapshot']>>
    ) {
      const current = await fs.readFile(f.images.at(-1)!.absolute_path, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      expect({
        status: response.status, code: response.body.code, replacementIntact: current === bytes, ledger: operations()
      }).toEqual({ status: 409, code: 'LEGACY_POST_TARGET_CHANGED', replacementIntact: true, ledger: [] });
      expect(response.body.message).not.toContain(f.root);
      expect(response.body.message).not.toContain('Synthetic');
      expect(await f.snapshot()).toEqual(before);
    }

    it.each([['size', 'posts'], ['mtime', 'images']] as const)(
      'rejects a last-slide %s change while DELETE /%s is queued, before sampling or registration', async (change, route) => {
        await setup({ managed: false });
        const { maintenanceOperationLock } = await import('../src/services/maintenance-operation-lock.js');
        const indexed = await f.snapshot();
        let release!: () => void;
        const held = maintenanceOperationLock.runExclusive(() => new Promise<void>(resolve => { release = resolve; }));
        const queued = vi.spyOn(maintenanceOperationLock, 'runExclusive');
        const pending = request('DELETE', route);
        let before, bytes;
        try {
          await vi.waitFor(() => expect(queued).toHaveBeenCalled(), { timeout: 5000 });
          bytes = await replaceLastOriginal(change);
          before = await f.snapshot();
          expect(before.rows).toEqual(indexed.rows);
        } finally {
          release();
          await held;
        }
        await expectReplacementSafe(await pending, bytes, before);
      }
    );

    it.each(['size', 'mtime'] as const)('retains the existing post-sampling %s identity guard', async change => {
      await setup({ managed: false });
      const { PermanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
      let replaced!: Awaited<ReturnType<LegacyPostFixture['snapshot']>>;
      const service = new PermanentDeletionService({
        afterPostTargetsValidated: async () => {
          await replaceLastOriginal(change);
          replaced = await f.snapshot();
        }
      });
      await expect(service.deletePost(f.post.id)).rejects.toThrow('no longer matches the file recorded');
      const after = await f.snapshot();
      expect(after.files).toEqual(replaced.files);
      expect(after.rows).toEqual({ ...replaced.rows, removal_operations: after.rows.removal_operations });
      expect(operations()).toEqual([{ state: 'failed' }]);
      expect(after.quarantine.filter(name => /\.(json|moved)$/.test(name))).toEqual([]);
    });

    it.each([['posts', 1], ['images', 1], ['images', 2]] as const)(
      'protects a replacement with identical size and rounded time after markDeleted via /%s (%i members)', async (route, members) => {
        await setup({ managed: false, members });
        const bytes = await replaceLastOriginal('withdrawn');
        expect(f.repo.imageRepository.getById(f.images.at(-1)!.id)?.is_deleted).toBe(1);
        expect(f.repo.postRepository.findById(f.post.id)?.is_deleted).toBe(members === 1 ? 1 : 0);
        const before = await f.snapshot();
        await expectReplacementSafe(await request('DELETE', route), bytes, before);
      }
    );

    it.each([0.25, 0.75])('compares the indexed mtime at rounded millisecond precision (offset %f ms)', async offset => {
      await setup({ managed: false });
      const image = f.images.at(-1)!;
      const ms = 1_700_000_000_000;
      await fs.utimes(image.absolute_path, new Date(ms), new Date(ms));
      expect((await fs.stat(image.absolute_path)).mtimeMs).toBe(ms);
      f.db.prepare('UPDATE images SET mtime_ms=? WHERE id=?').run(ms - offset, image.id);
      if (offset === 0.75) {
        await expectBlocked('DELETE', 'posts', 'LEGACY_POST_TARGET_CHANGED');
      } else {
        expect((await request('DELETE', 'posts')).status).toBe(200);
        await expect(fs.stat(image.absolute_path)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    });

    it.each(['restore', 'delete'] as const)('allows %s of a genuinely unowned trashed Post', async action => {
      await setup({ managed: false });
      expect((await request('POST', 'posts')).status).toBe(200);
      expect(f.repo.postRepository.findById(f.post.id)).toMatchObject({ is_trashed: 1, is_deleted: 0 });
      if (action === 'restore') {
        expect((await requestTestApp(await f.getApp(), 'POST', `/api/posts/${f.post.id}/restore`, headers)).status).toBe(200);
        expect(f.repo.postRepository.findById(f.post.id)).toMatchObject({ is_trashed: 0, is_deleted: 0 });
        for (const file of f.files) await expect(fs.stat(file)).resolves.toBeDefined();
      } else {
        await fs.rename(f.images[0]!.absolute_path, path.join(f.root, 'already-missing'));
        expect((await request('DELETE', 'images')).status).toBe(200);
        expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();
        for (const file of f.files) await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      expect(f.repo.postRepository.findById(f.sibling.post.id)).toEqual(f.sibling.post);
      expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });
  });
});
