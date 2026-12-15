import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createLegacyPostFixture } from './helpers/legacy-post-fixture.js';
import { requestTestApp } from './http-test-utils.js';

const INTENT_HEADERS = { 'x-foldergram-intent': '1' };

async function setup(members = 2) {
  const f = await createLegacyPostFixture({ managed: false, members, withApp: true });
  onTestFinished(f.dispose);
  const { galleryService } = await import('../src/services/gallery-service.js');
  const { PermanentDeletionService, permanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
  const { maintenanceOperationLock } = await import('../src/services/maintenance-operation-lock.js');
  return { f, galleryService, PermanentDeletionService, permanentDeletionService, maintenanceOperationLock };
}

function buildDeleteQuery(item: { trashedAt?: string | null; memberFingerprint?: string }) {
  const params = new URLSearchParams({ expectTrashed: '1' });
  if (item.trashedAt) params.set('expectedTrashedAt', item.trashedAt);
  if (item.memberFingerprint) params.set('expectedMemberFingerprint', item.memberFingerprint);
  return params.toString();
}

describe.sequential('§6.3a stale trash delete confirmation guard', () => {
  it('permits TrashView permanent delete when trashed state, trashedAt, and memberFingerprint still match', async () => {
    const { f } = await setup();

    const trashRes = await requestTestApp(f.app, 'POST', `/api/posts/${f.post.id}/trash`, INTENT_HEADERS);
    expect(trashRes.status).toBe(200);

    const listRes = await requestTestApp(f.app, 'GET', '/api/trash/images?page=1&limit=24');
    expect(listRes.status).toBe(200);
    const trashItem = listRes.body.items.find((entry: { id: number }) => entry.id === f.post.id);
    expect(trashItem).toBeDefined();
    expect(typeof trashItem.trashedAt).toBe('string');
    expect(trashItem.memberFingerprint).toMatch(/^[0-9a-f]{64}$/);

    const deleteRes = await requestTestApp(
      f.app,
      'DELETE',
      `/api/posts/${f.post.id}?${buildDeleteQuery(trashItem)}`,
      INTENT_HEADERS
    );
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body).toMatchObject({ ok: true, id: f.post.id, folderSlug: f.owner.slug });
    expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();
    for (const file of f.files) {
      await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    for (const file of f.sibling.files) {
      await expect(fs.stat(file)).resolves.toBeDefined();
    }
  });

  it('rejects DELETE with 409 when a selected trashed post is restored in another tab, while still deleting an unchanged sibling', async () => {
    const { f } = await setup();

    expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.post.id}/trash`, INTENT_HEADERS)).status).toBe(200);
    expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.sibling.post.id}/trash`, INTENT_HEADERS)).status).toBe(200);

    const listRes = await requestTestApp(f.app, 'GET', '/api/trash/images?page=1&limit=24');
    expect(listRes.status).toBe(200);
    const itemA = listRes.body.items.find((entry: { id: number }) => entry.id === f.post.id);
    const itemB = listRes.body.items.find((entry: { id: number }) => entry.id === f.sibling.post.id);
    expect(itemA).toBeDefined();
    expect(itemB).toBeDefined();

    // Tab 2 restores Post B before Tab 1's DELETE reaches the server
    const restoreRes = await requestTestApp(f.app, 'POST', `/api/posts/${f.sibling.post.id}/restore`, INTENT_HEADERS);
    expect(restoreRes.status).toBe(200);
    const beforeDeleteB = await f.snapshot();

    // Tab 1 attempts batch delete for B (stale) -> MUST be rejected with 409 and leave B untouched
    const staleRes = await requestTestApp(
      f.app,
      'DELETE',
      `/api/posts/${f.sibling.post.id}?${buildDeleteQuery(itemB)}`,
      INTENT_HEADERS
    );
    expect(staleRes.status).toBe(409);
    expect(staleRes.body.code).toBe('LEGACY_POST_TRASH_STATE_CHANGED');
    expect(await f.snapshot()).toEqual(beforeDeleteB);
    expect(f.repo.postRepository.findById(f.sibling.post.id)?.is_trashed).toBe(0);
    for (const file of f.sibling.files) {
      await expect(fs.stat(file)).resolves.toBeDefined();
    }

    // Tab 1 deletes A (still trashed & unchanged) -> MUST succeed
    const validRes = await requestTestApp(
      f.app,
      'DELETE',
      `/api/posts/${f.post.id}?${buildDeleteQuery(itemA)}`,
      INTENT_HEADERS
    );
    expect(validRes.status).toBe(200);
    expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();
    expect(f.repo.postRepository.findById(f.sibling.post.id)?.is_trashed).toBe(0);
  });

  it('rejects DELETE with 409 when a trashed post is restored and re-trashed with a new trashedAt timestamp', async () => {
    const { f } = await setup();

    expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.post.id}/trash`, INTENT_HEADERS)).status).toBe(200);
    // Pin an earlier trashed_at to ensure deterministic distinction from re-trash timestamp
    f.db.prepare('UPDATE posts SET trashed_at=? WHERE id=?').run('2026-04-04T12:00:00.000Z', f.post.id);
    f.db.prepare('UPDATE images SET trashed_at=? WHERE id IN (SELECT image_id FROM post_items WHERE post_id=?)')
      .run('2026-04-04T12:00:00.000Z', f.post.id);

    const listRes = await requestTestApp(f.app, 'GET', '/api/trash/images?page=1&limit=24');
    const item = listRes.body.items.find((entry: { id: number }) => entry.id === f.post.id);
    expect(item.trashedAt).toBe('2026-04-04T12:00:00.000Z');

    // Tab 2 restores and re-trashes Post
    expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.post.id}/restore`, INTENT_HEADERS)).status).toBe(200);
    expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.post.id}/trash`, INTENT_HEADERS)).status).toBe(200);
    expect(f.repo.postRepository.findById(f.post.id)?.trashed_at).not.toBe('2026-04-04T12:00:00.000Z');

    const before = await f.snapshot();

    // Stale full precondition rejected
    const fullRes = await requestTestApp(
      f.app,
      'DELETE',
      `/api/posts/${f.post.id}?${buildDeleteQuery(item)}`,
      INTENT_HEADERS
    );
    expect(fullRes.status).toBe(409);
    expect(fullRes.body.code).toBe('LEGACY_POST_TRASH_STATE_CHANGED');

    // Stale expectedTrashedAt alone (without fingerprint) also rejected
    const tsOnlyRes = await requestTestApp(
      f.app,
      'DELETE',
      `/api/posts/${f.post.id}?expectTrashed=1&expectedTrashedAt=${encodeURIComponent(item.trashedAt)}`,
      INTENT_HEADERS
    );
    expect(tsOnlyRes.status).toBe(409);
    expect(tsOnlyRes.body.code).toBe('LEGACY_POST_TRASH_STATE_CHANGED');
    expect(await f.snapshot()).toEqual(before);
  });

  it.each(['added', 'removed', 'replaced', 'member-untrashed'] as const)(
    'rejects DELETE with 409 when post members changed (%s) before confirmation arrives',
    async (mutation) => {
      const { f } = await setup(2);

      expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.post.id}/trash`, INTENT_HEADERS)).status).toBe(200);
      const listRes = await requestTestApp(f.app, 'GET', '/api/trash/images?page=1&limit=24');
      const item = listRes.body.items.find((entry: { id: number }) => entry.id === f.post.id);
      expect(item.memberFingerprint).toMatch(/^[0-9a-f]{64}$/);

      if (mutation === 'added') {
        // Move a sibling image into this post as position 3 (marked trashed to isolate fingerprint guard)
        f.db.prepare('UPDATE images SET is_trashed=1, trashed_at=? WHERE id=?')
          .run(item.trashedAt, f.sibling.images[1]!.id);
        f.db.prepare('UPDATE post_items SET post_id=?, position=3 WHERE image_id=?')
          .run(f.post.id, f.sibling.images[1]!.id);
      } else if (mutation === 'removed') {
        f.db.prepare('DELETE FROM post_items WHERE post_id=? AND image_id=?')
          .run(f.post.id, f.images[1]!.id);
      } else if (mutation === 'replaced') {
        f.db.prepare('UPDATE images SET is_trashed=1, trashed_at=? WHERE id=?')
          .run(item.trashedAt, f.sibling.images[1]!.id);
        f.db.prepare('DELETE FROM post_items WHERE image_id=?').run(f.sibling.images[1]!.id);
        f.db.prepare('UPDATE post_items SET image_id=? WHERE post_id=? AND position=2')
          .run(f.sibling.images[1]!.id, f.post.id);
      } else if (mutation === 'member-untrashed') {
        f.db.prepare('UPDATE images SET is_trashed=0, trashed_at=NULL WHERE id=?').run(f.images[1]!.id);
      }

      const before = await f.snapshot();
      const deleteRes = await requestTestApp(
        f.app,
        'DELETE',
        `/api/posts/${f.post.id}?${buildDeleteQuery(item)}`,
        INTENT_HEADERS
      );
      expect(deleteRes.status).toBe(409);
      expect(deleteRes.body.code).toBe('LEGACY_POST_TRASH_STATE_CHANGED');
      expect(await f.snapshot()).toEqual(before);
    }
  );

  it('enforces expectTrashed on DELETE /api/images/:id alias route and rejects restored or reassigned aliases', async () => {
    const { f } = await setup(2);
    const aliasImageId = f.images[0]!.id;

    expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.post.id}/trash`, INTENT_HEADERS)).status).toBe(200);
    const listRes = await requestTestApp(f.app, 'GET', '/api/trash/images?page=1&limit=24');
    const item = listRes.body.items.find((entry: { id: number }) => entry.id === f.post.id);

    // Restore in another tab -> alias DELETE with expectTrashed=1 must reject 409
    expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.post.id}/restore`, INTENT_HEADERS)).status).toBe(200);
    const beforeRestored = await f.snapshot();
    const rejectedRestored = await requestTestApp(
      f.app,
      'DELETE',
      `/api/images/${aliasImageId}?${buildDeleteQuery(item)}`,
      INTENT_HEADERS
    );
    expect(rejectedRestored.status).toBe(409);
    expect(rejectedRestored.body.code).toBe('LEGACY_POST_TRASH_STATE_CHANGED');
    expect(await f.snapshot()).toEqual(beforeRestored);

    // Re-trash both posts, then move aliasImageId onto the trashed sibling post -> fingerprint & postId mismatch must reject 409
    expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.post.id}/trash`, INTENT_HEADERS)).status).toBe(200);
    expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.sibling.post.id}/trash`, INTENT_HEADERS)).status).toBe(200);
    const freshListBeforeMove = await requestTestApp(f.app, 'GET', '/api/trash/images?page=1&limit=24');
    const pinnedItem = freshListBeforeMove.body.items.find((entry: { id: number }) => entry.id === f.post.id);
    f.db.prepare('UPDATE post_items SET post_id=?, position=3 WHERE image_id=?').run(f.sibling.post.id, aliasImageId);
    const beforeReassigned = await f.snapshot();
    const rejectedReassigned = await requestTestApp(
      f.app,
      'DELETE',
      `/api/images/${aliasImageId}?${buildDeleteQuery(pinnedItem)}`,
      INTENT_HEADERS
    );
    expect(rejectedReassigned.status).toBe(409);
    expect(rejectedReassigned.body.code).toBe('LEGACY_POST_TRASH_STATE_CHANGED');
    expect(await f.snapshot()).toEqual(beforeReassigned);

    // Move alias back and fetch fresh preconditions -> alias DELETE succeeds when state matches
    f.db.prepare('UPDATE post_items SET post_id=?, position=1 WHERE image_id=?').run(f.post.id, aliasImageId);
    const freshList = await requestTestApp(f.app, 'GET', '/api/trash/images?page=1&limit=24');
    const freshItem = freshList.body.items.find((entry: { id: number }) => entry.id === f.post.id);

    const okRes = await requestTestApp(
      f.app,
      'DELETE',
      `/api/images/${aliasImageId}?${buildDeleteQuery(freshItem)}`,
      INTENT_HEADERS
    );
    expect(okRes.status).toBe(200);
    expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();
    for (const file of f.files) {
      await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('preserves direct permanent deletion of active (non-trashed) posts when expectTrashed is omitted', async () => {
    const { f } = await setup(2);
    expect(f.repo.postRepository.findById(f.post.id)?.is_trashed).toBe(0);
    expect(f.repo.postRepository.findById(f.sibling.post.id)?.is_trashed).toBe(0);

    // FeedCard direct delete via /api/posts/:id without expectTrashed
    const postDeleteRes = await requestTestApp(f.app, 'DELETE', `/api/posts/${f.post.id}`, INTENT_HEADERS);
    expect(postDeleteRes.status).toBe(200);
    expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();
    for (const file of f.files) {
      await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    }

    // Legacy image alias direct delete via /api/images/:id without expectTrashed
    const aliasDeleteRes = await requestTestApp(
      f.app,
      'DELETE',
      `/api/images/${f.sibling.images[0]!.id}`,
      INTENT_HEADERS
    );
    expect(aliasDeleteRes.status).toBe(200);
    expect(f.repo.postRepository.findById(f.sibling.post.id)).toBeUndefined();
    for (const file of f.sibling.files) {
      await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('rejects malformed precondition query parameters with 400 without touching posts or files', async () => {
    const { f } = await setup();
    expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.post.id}/trash`, INTENT_HEADERS)).status).toBe(200);
    const before = await f.snapshot();

    const badCombo = await requestTestApp(
      f.app,
      'DELETE',
      `/api/posts/${f.post.id}?expectTrashed=0&expectedTrashedAt=2026-04-04T12:00:00.000Z`,
      INTENT_HEADERS
    );
    expect(badCombo.status).toBe(400);

    const badHash = await requestTestApp(
      f.app,
      'DELETE',
      `/api/posts/${f.post.id}?expectTrashed=1&expectedMemberFingerprint=not-a-valid-sha256`,
      INTENT_HEADERS
    );
    expect(badHash.status).toBe(400);

    const missingPost = await requestTestApp(
      f.app,
      'DELETE',
      '/api/posts/999999?expectTrashed=1',
      INTENT_HEADERS
    );
    expect(missingPost.status).toBe(404);
    expect(await f.snapshot()).toEqual(before);
  });

  it('rejects a queued trash DELETE with 409 if the post is restored and re-trashed while waiting for maintenanceOperationLock', async () => {
    const { f, PermanentDeletionService, maintenanceOperationLock } = await setup();
    expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.post.id}/trash`, INTENT_HEADERS)).status).toBe(200);
    f.db.prepare('UPDATE posts SET trashed_at=? WHERE id=?').run('2026-04-04T12:00:00.000Z', f.post.id);
    f.db.prepare('UPDATE images SET trashed_at=? WHERE id IN (SELECT image_id FROM post_items WHERE post_id=?)')
      .run('2026-04-04T12:00:00.000Z', f.post.id);
    const listRes = await requestTestApp(f.app, 'GET', '/api/trash/images?page=1&limit=24');
    const item = listRes.body.items.find((entry: { id: number }) => entry.id === f.post.id);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const holding = maintenanceOperationLock.runExclusive(() => gate);

    const service = new PermanentDeletionService();
    const pending = service.deletePost(f.post.id, undefined, {
      expectTrashed: true,
      expectedTrashedAt: item.trashedAt,
      expectedMemberFingerprint: item.memberFingerprint
    });
    const rejected = expect(pending).rejects.toMatchObject({ status: 409, code: 'LEGACY_POST_TRASH_STATE_CHANGED' });

    let before: Awaited<ReturnType<typeof f.snapshot>>;
    try {
      f.repo.postRepository.restoreTrashedPost(f.post.id);
      f.repo.postRepository.trashPost(f.post.id, '2026-04-04T12:10:00.000Z');
      before = await f.snapshot();
    } finally {
      release();
    }
    await holding;
    await rejected;
    expect(await f.snapshot()).toEqual(before!);
  });

  it('rejects a queued trash DELETE with 409 if the post is restored while waiting for maintenanceOperationLock', async () => {
    const { f, PermanentDeletionService, maintenanceOperationLock } = await setup();
    expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.post.id}/trash`, INTENT_HEADERS)).status).toBe(200);
    const listRes = await requestTestApp(f.app, 'GET', '/api/trash/images?page=1&limit=24');
    const item = listRes.body.items.find((entry: { id: number }) => entry.id === f.post.id);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const holding = maintenanceOperationLock.runExclusive(() => gate);

    const service = new PermanentDeletionService();
    const pending = service.deletePost(f.post.id, undefined, {
      expectTrashed: true,
      expectedTrashedAt: item.trashedAt,
      expectedMemberFingerprint: item.memberFingerprint
    });
    const rejected = expect(pending).rejects.toMatchObject({ status: 409, code: 'LEGACY_POST_TRASH_STATE_CHANGED' });

    let before: Awaited<ReturnType<typeof f.snapshot>>;
    try {
      f.repo.postRepository.restoreTrashedPost(f.post.id);
      before = await f.snapshot();
    } finally {
      release();
    }
    await holding;
    await rejected;
    expect(await f.snapshot()).toEqual(before!);
  });

  it('rolls back quarantined files with 409 if the post is restored right before database commit', async () => {
    const { f, PermanentDeletionService } = await setup();
    expect((await requestTestApp(f.app, 'POST', `/api/posts/${f.post.id}/trash`, INTENT_HEADERS)).status).toBe(200);
    const listRes = await requestTestApp(f.app, 'GET', '/api/trash/images?page=1&limit=24');
    const item = listRes.body.items.find((entry: { id: number }) => entry.id === f.post.id);
    const beforeFiles = (await f.snapshot()).files;

    const service = new PermanentDeletionService({
      afterQuarantine: () => {
        f.repo.postRepository.restoreTrashedPost(f.post.id);
      }
    });
    await expect(
      service.deletePost(f.post.id, undefined, {
        expectTrashed: true,
        expectedTrashedAt: item.trashedAt,
        expectedMemberFingerprint: item.memberFingerprint
      })
    ).rejects.toMatchObject({ status: 409, code: 'LEGACY_POST_TRASH_STATE_CHANGED' });

    const after = await f.snapshot();
    expect(after.files).toEqual(beforeFiles);
    expect(after.quarantine.filter((name) => name.endsWith('.json'))).toEqual([]);
    expect(f.repo.postRepository.findById(f.post.id)?.is_trashed).toBe(0);
    expect(after.violations).toEqual([]);
  });

  it('P2 hygiene: resolvePostOperationVolumeId falls back to PRIMARY_VOLUME_ID instead of looking up postId as a work_id', async () => {
    const { f, PermanentDeletionService } = await setup();
    const secondaryRoot = path.join(f.root, 'secondary-vol');
    await fs.mkdir(secondaryRoot, { recursive: true });
    const secondaryVolId = Number(
      f.db.prepare(
        `INSERT INTO storage_volumes (volume_uuid, slug, display_name, root_path, canonical_root_key)
         VALUES ('00000000-0000-4000-a000-100000000099', 'secondary-p2', 'Secondary P2', ?, ?)`
      ).run(secondaryRoot, secondaryRoot).lastInsertRowid
    );

    const orphanPostId = 9999;
    const creatorId = Number(
      f.db.prepare(
        `INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id)
         VALUES ('P2Creator', 'p2creator', 'test', 'p2-fixture')`
      ).run().lastInsertRowid
    );
    const localFolderId = Number(
      f.db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders
         (volume_id, gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at)
         VALUES (?, NULL, ?, ?, 'P2Creator', ?, 'P2Creator', 'matched', CURRENT_TIMESTAMP)`
      ).run(secondaryVolId, creatorId, secondaryRoot, path.join(secondaryRoot, 'P2Creator')).lastInsertRowid
    );
    f.db.prepare(
      `INSERT INTO archive_catalog_works (id, creator_id, display_title) VALUES (?, ?, 'Colliding Work ID')`
    ).run(orphanPostId, creatorId);
    f.db.prepare(
      `INSERT INTO archive_catalog_local_works
       (local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, scanned_at)
       VALUES (?, ?, NULL, 'Set1', ?, 'Set1', 1, 16, 'matched', CURRENT_TIMESTAMP)`
    ).run(localFolderId, orphanPostId, path.join(secondaryRoot, 'P2Creator', 'Set1'));

    const service = new PermanentDeletionService() as unknown as {
      resolvePostOperationVolumeId(operationId: string, postId: number, explicitVolumeId?: number | null, payloadJson?: string): number;
    };
    // Post #9999 does not exist, explicitVolumeId is null, payloadJson has no volumeId.
    // Must return PRIMARY_VOLUME_ID (1), NOT secondaryVolId via work_id=9999 collision!
    expect(service.resolvePostOperationVolumeId(randomUUID(), orphanPostId, null, '{}')).toBe(1);
  });

  it('P2 hygiene: missing-journal pending recovery persists sanitized error message instead of raw host paths', async () => {
    const { f, PermanentDeletionService } = await setup();
    const opId = randomUUID();
    const journalDir = path.join(f.config.galleryRoot, '.foldergram-delete-quarantine', 'journals');
    await fs.mkdir(journalDir, { recursive: true });
    // Create a committed post operation with mediaCleanupCompleted=true, but keep the post absent
    // and create a rogue symlink or non-directory at quarantine path so cleanup throws with a host path.
    const filesDir = path.join(f.config.galleryRoot, '.foldergram-delete-quarantine', 'files', opId);
    await fs.mkdir(filesDir, { recursive: true });
    await fs.writeFile(path.join(filesDir, 'leftover.bin'), 'leftover');
    f.db.prepare(
      `INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, volume_id, payload_json, created_at, updated_at)
       VALUES (?, 'post', 999999, 'permanent', 'committed', 1, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).run(opId, JSON.stringify({ postId: 999999, volumeId: 1, mediaCleanupCompleted: true }));

    const service = new PermanentDeletionService();
    const originalReaddir = fs.readdir.bind(fs);
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(async (targetPath, ...args) => {
      if (String(targetPath) === filesDir) {
        throw new Error(`EACCES: permission denied, scandir '${filesDir}'`);
      }
      return (originalReaddir as (...params: unknown[]) => ReturnType<typeof fs.readdir>)(targetPath, ...args);
    });
    try {
      await service.recoverPendingDeletions();
    } finally {
      readdirSpy.mockRestore();
    }

    const row = f.db.prepare('SELECT error FROM removal_operations WHERE operation_id=?').get(opId) as { error: string | null };
    expect(row.error).toBeTruthy();
    expect(row.error).toContain('<configured-root>');
    expect(row.error).not.toContain('Error:');
    expect(row.error).not.toContain(f.root);
    expect(row.error).not.toMatch(/[A-Za-z]:\\/);
  });
});
