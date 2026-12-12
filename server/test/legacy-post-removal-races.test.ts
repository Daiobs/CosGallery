import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createLegacyPostFixture, type LegacyPostFixture } from './helpers/legacy-post-fixture.js';

const changed = { status: 409, code: 'LEGACY_POST_TARGET_CHANGED' };
const owned = { status: 409, code: 'LEGACY_POST_OWNERSHIP_UNCERTAIN' };

async function setup(members = 2) {
  const f = await createLegacyPostFixture({ managed: false, members });
  onTestFinished(f.dispose);
  const { galleryService } = await import('../src/services/gallery-service.js');
  const { PermanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
  const { maintenanceOperationLock } = await import('../src/services/maintenance-operation-lock.js');
  return { f, galleryService, PermanentDeletionService, maintenanceOperationLock };
}

function changeAlias(f: LegacyPostFixture) {
  f.db.prepare('UPDATE post_items SET post_id=?,position=3 WHERE image_id=?')
    .run(f.sibling.post.id, f.images[1]!.id);
}

function postOperations(f: LegacyPostFixture) {
  return f.db.prepare("SELECT state FROM removal_operations WHERE kind='post' AND target_id=?").all(f.post.id);
}

function journalDirectory(f: LegacyPostFixture) {
  return path.join(f.config.galleryRoot, '.foldergram-delete-quarantine', 'journals');
}

describe.sequential('legacy Post removal revalidation', () => {
  it.each(['trash', 'delete'])('pins the image alias before a queued %s operation', async operation => {
    const { f, galleryService, maintenanceOperationLock } = await setup();
    const alias = f.images[1]!.id;
    expect(alias).toBe(f.sibling.post.id);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const holding = maintenanceOperationLock.runExclusive(() => gate);
    const pending = operation === 'trash'
      ? galleryService.trashImageLocked(alias, { isLegacyImageAlias: true })
      : galleryService.deleteImage(alias, { isLegacyImageAlias: true });
    const rejected = expect(pending).rejects.toMatchObject(changed);
    let before;
    try {
      changeAlias(f);
      expect(f.repo.postRepository.findByImageId(alias)?.id).toBe(f.sibling.post.id);
      before = await f.snapshot();
    } finally {
      release();
    }
    await holding;
    await rejected;
    expect(await f.snapshot()).toEqual(before);
  });

  it('rechecks ownership inside the soft-trash write transaction before updating the Post or avatar', async () => {
    const { f, galleryService } = await setup();
    const before = await f.snapshot();
    const exec = f.db.exec.bind(f.db);
    let injected = false;
    vi.spyOn(f.db, 'exec').mockImplementation(sql => {
      if (!injected && sql === 'BEGIN IMMEDIATE') {
        injected = true;
        f.registerLegacy();
      }
      return exec(sql);
    });
    expect(() => galleryService.trashImage(f.post.id)).toThrowError(expect.objectContaining(owned));
    expect(injected).toBe(true);
    const after = await f.snapshot();
    expect(after.files).toEqual(before.files);
    expect(after.rows.archive_catalog_local_works).toHaveLength(1);
    for (const t of ['posts', 'images', 'post_items', 'likes', 'collection_items', 'folders', 'removal_operations']) {
      expect(after.rows[t]).toEqual(before.rows[t]);
    }
  });

  it.each(['ownership', 'alias', 'preview', 'volume'] as const)(
    'rejects changed %s after async file validation, before ledger, journal or quarantine', async mutation => {
      const { f, PermanentDeletionService } = await setup();
      const beforeJournalWrite = vi.fn();
      const rename = vi.fn(fs.rename);
      let before;
      const service = new PermanentDeletionService({
        beforeJournalWrite, rename,
        afterPostTargetsValidated: async () => {
          expect(f.db.isTransaction).toBe(false);
          if (mutation === 'ownership') f.registerLegacy();
          if (mutation === 'alias') changeAlias(f);
          if (mutation === 'preview') {
            f.db.prepare('UPDATE images SET preview_path=? WHERE id=?')
              .run(f.sibling.images[1]!.preview_path, f.images[1]!.id);
          }
          if (mutation === 'volume') {
            f.db.exec("UPDATE storage_volumes SET volume_uuid='new-volume' WHERE is_primary=1");
          }
          before = await f.snapshot();
        }
      });
      await expect(service.deletePost(f.post.id)).rejects.toMatchObject(mutation === 'ownership' ? owned : changed);
      expect(beforeJournalWrite).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
      expect(postOperations(f)).toEqual([]);
      expect(await f.snapshot()).toEqual(before);
    }
  );

  it('records a failed audit but never moves files when ownership changes before publishing the journal', async () => {
    const { f, PermanentDeletionService } = await setup();
    const before = await f.snapshot();
    const rename = vi.fn(fs.rename);
    let published = false;
    let operation = '';
    const publish = fsSync.renameSync;
    vi.spyOn(fsSync, 'renameSync').mockImplementation((from, to) => {
      publish(from, to);
      if (path.basename(String(to)) === operation + '.json') published = true;
    });
    const service = new PermanentDeletionService({
      rename,
      beforeJournalWrite(journal) {
        operation = journal.operationId;
        expect(f.db.isTransaction).toBe(false);
        expect(postOperations(f)).toEqual([{ state: 'executing' }]);
        f.registerLegacy();
      }
    });
    await expect(service.deletePost(f.post.id)).rejects.toMatchObject(owned);
    expect(published).toBe(true);
    expect(rename).not.toHaveBeenCalled();
    expect(postOperations(f)).toEqual([{ state: 'failed' }]);
    const after = await f.snapshot();
    expect(after.files).toEqual(before.files);
    expect(after.quarantine.filter(name => /\.(json|moved)$/.test(name))).toEqual([]);
    expect(await fs.stat(path.join(f.config.galleryRoot, '.foldergram-delete-quarantine', 'files', operation))
      .catch(error => error.code)).toBe('ENOENT');
    expect(after.rows.archive_catalog_local_works).toHaveLength(1);
    for (const table of ['posts', 'post_items', 'images', 'likes', 'collection_items', 'folders']) {
      expect(after.rows[table]).toEqual(before.rows[table]);
    }
    await new PermanentDeletionService().recoverPendingDeletions();
    expect(postOperations(f)).toEqual([{ state: 'failed' }]);
    expect((await f.snapshot()).files).toEqual(before.files);
  });

  it.each(['ownership', 'alias', 'thumbnail', 'position'] as const)(
    'restores all quarantined files when %s changes at database commit', async mutation => {
      const { f, PermanentDeletionService } = await setup();
      const before = await f.snapshot();
      let injected = false;
      const service = new PermanentDeletionService({
        afterQuarantine: async () => {
          expect(f.db.isTransaction).toBe(false);
          for (const file of f.files) await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
          // Simulate a writer winning the race immediately before BEGIN IMMEDIATE.
          const exec = f.db.exec.bind(f.db);
          vi.spyOn(f.db, 'exec').mockImplementation(sql => {
            if (!injected && sql === 'BEGIN IMMEDIATE') {
              injected = true;
              if (mutation === 'ownership') f.registerLegacy();
              if (mutation === 'alias') changeAlias(f);
              if (mutation === 'thumbnail') {
                f.db.prepare('UPDATE images SET thumbnail_path=? WHERE id=?')
                  .run(f.sibling.images[0]!.thumbnail_path, f.images[1]!.id);
              }
              if (mutation === 'position') {
                f.db.prepare('UPDATE post_items SET position=3 WHERE image_id=?').run(f.images[0]!.id);
              }
            }
            return exec(sql);
          });
        }
      });
      await expect(service.deletePost(f.post.id)).rejects.toMatchObject(mutation === 'ownership' ? owned : changed);
      expect(injected).toBe(true);
      const after = await f.snapshot();
      expect(after.files).toEqual(before.files);
      expect(after.violations).toEqual([]);
      expect(after.quarantine.filter(name => name.endsWith('.json'))).toEqual([]);
      expect(postOperations(f)).toEqual([{ state: 'failed' }]);
      for (const t of ['posts', 'likes', 'collection_items', 'folders']) expect(after.rows[t]).toEqual(before.rows[t]);
      if (mutation !== 'thumbnail') expect(after.rows.images).toEqual(before.rows.images);
      if (mutation !== 'position' && mutation !== 'alias') expect(after.rows.post_items).toEqual(before.rows.post_items);
      if (mutation === 'ownership') expect(after.rows.archive_catalog_local_works).toHaveLength(1);
    }
  );

  it('preserves the volume error when write access changes while queued', async () => {
    const { f, galleryService, maintenanceOperationLock } = await setup();
    const holder = maintenanceOperationLock.runExclusive(async () => {
      f.db.exec("UPDATE storage_volumes SET is_writable=0,access_mode='read_only_archive'");
    });
    const pending = galleryService.deleteImage(f.post.id);
    await holder;
    await expect(pending).rejects.toMatchObject({ code: 'VOLUME_READ_ONLY', status: 409 });
    expect(postOperations(f)).toEqual([]);
  });

  it('rejects a new external derivative reference after isolation', async () => {
    const { f, PermanentDeletionService } = await setup();
    const before = await f.snapshot();
    const service = new PermanentDeletionService({
      afterQuarantine: () => {
        f.db.prepare('UPDATE images SET preview_path=? WHERE id=?')
          .run(f.images[1]!.preview_path, f.sibling.images[1]!.id);
      }
    });
    await expect(service.deletePost(f.post.id)).rejects.toMatchObject(owned);
    const after = await f.snapshot();
    expect(after.files).toEqual(before.files);
    expect(after.rows.posts).toEqual(before.rows.posts);
    expect(after.rows.post_items).toEqual(before.rows.post_items);
    expect(postOperations(f)).toEqual([{ state: 'failed' }]);
  });

  it.each(['canonical', 'normalized'])('restores %s paths after interruption when another writer removed the Post', async format => {
    const { f, PermanentDeletionService } = await setup();
    const { SimulatedDeletionInterruptionError } = await import('../src/services/permanent-deletion-service.js');
    if (format === 'normalized') {
      const prefix = process.platform === 'win32' ? '.\\' : './';
      f.db.prepare("UPDATE images SET relative_path=?||replace(relative_path,'/','//') WHERE folder_id=?")
        .run(prefix, f.sourceFolder.id);
    }
    const before = await f.snapshot();
    const service = new PermanentDeletionService({
      afterQuarantine: () => {
        f.db.prepare('DELETE FROM posts WHERE id=?').run(f.post.id);
        throw new SimulatedDeletionInterruptionError();
      }
    });
    await expect(service.deletePost(f.post.id)).rejects.toBeInstanceOf(SimulatedDeletionInterruptionError);
    expect(postOperations(f)).toEqual([{ state: 'executing' }]);
    await new PermanentDeletionService().recoverPendingDeletions();
    const restored = await f.snapshot();
    expect(restored.files).toEqual(before.files);
    expect(restored.rows.images).toEqual(before.rows.images);
    expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();
    expect(postOperations(f)).toEqual([{ state: 'failed' }]);
  });

  it.each([[1, 'no ledger'], [1, 'executing'], [2, 'no ledger'], [2, 'executing']] as const)(
    'cleans an already committed historical v%i journal with %s', async (version, legacy) => {
      const { f, PermanentDeletionService } = await setup();
      const { SimulatedDeletionInterruptionError } = await import('../src/services/permanent-deletion-service.js');
      const service = new PermanentDeletionService({
        afterDatabaseCommit: async journal => {
          // Model pre-receipt releases that committed all rows before the ledger update.
          const file = path.join(journalDirectory(f), journal.operationId + '.json');
          const historical = JSON.parse(await fs.readFile(file, 'utf8'));
          historical.version = version;
          if (version === 1) {
            delete historical.volumeId;
            delete historical.volumeUuid;
            f.db.prepare('UPDATE removal_operations SET volume_uuid=NULL WHERE operation_id=?').run(journal.operationId);
          }
          await fs.writeFile(file, JSON.stringify(historical));
          const sql = legacy === 'no ledger'
            ? 'DELETE FROM removal_operations WHERE operation_id=?'
            : "UPDATE removal_operations SET state='executing' WHERE operation_id=?";
          f.db.prepare(sql).run(journal.operationId);
          throw new SimulatedDeletionInterruptionError();
        }
      });
      await expect(service.deletePost(f.post.id)).rejects.toBeInstanceOf(SimulatedDeletionInterruptionError);
      await new PermanentDeletionService().recoverPendingDeletions();
      expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();
      for (const file of f.files) await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      for (const file of f.sibling.files) await expect(fs.stat(file)).resolves.toBeDefined();
      expect(await fs.readdir(journalDirectory(f))).toEqual([]);
      expect(postOperations(f)).toEqual(legacy === 'no ledger' ? [] : [{ state: 'completed' }]);
      expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    }
  );

  it('rolls back Post, membership and files if the matching commit receipt cannot be persisted', async () => {
    const { f, PermanentDeletionService } = await setup();
    const before = await f.snapshot();
    f.db.exec(`CREATE TEMP TRIGGER reject_receipt BEFORE UPDATE OF state ON removal_operations
      WHEN NEW.kind='post' AND NEW.state='committed'
      BEGIN SELECT RAISE(ABORT,'injected receipt failure'); END;`);
    await expect(new PermanentDeletionService().deletePost(f.post.id)).rejects.toThrow('injected receipt failure');
    const after = await f.snapshot();
    expect(after.files).toEqual(before.files);
    for (const t of ['posts', 'post_items', 'images', 'likes', 'collection_items', 'folders']) {
      expect(after.rows[t]).toEqual(before.rows[t]);
    }
    expect(after.violations).toEqual([]);
    expect(postOperations(f)).toEqual([{ state: 'failed' }]);
  });

  it.each(['occupied', 'read-only'])('never infers commit from an externally removed Post during a %s conflict', async state => {
    const { f, PermanentDeletionService } = await setup();
    const before = await f.snapshot();
    const original = f.files[0]!;
    const bytes = await fs.readFile(original);
    let isolated!: string;
    const service = new PermanentDeletionService({
      afterQuarantine: async journal => {
        f.db.prepare('DELETE FROM posts WHERE id=?').run(f.post.id);
        const entry = journal.entries.find(e => e.root === 'gallery' && e.originalRelativePath === f.images[0]!.relative_path)!;
        isolated = path.join(f.config.galleryRoot, entry.quarantineRelativePath);
        if (state === 'occupied') await fs.writeFile(original, 'new occupant', { flag: 'wx' });
        else f.db.exec("UPDATE storage_volumes SET is_writable=0,access_mode='read_only_archive'");
      }
    });
    await expect(service.deletePost(f.post.id)).rejects.toMatchObject({
      code: state === 'occupied' ? 'LEGACY_POST_RECOVERY_PENDING' : 'VOLUME_READ_ONLY', status: 409
    });
    expect(postOperations(f)).toEqual([{ state: 'recovery_pending' }]);
    expect(await fs.readFile(isolated)).toEqual(bytes);
    const restart = new PermanentDeletionService();
    if (state === 'occupied') {
      await restart.recoverPendingDeletions();
      expect(postOperations(f)).toEqual([{ state: 'recovery_pending' }]);
      expect(await fs.readFile(isolated)).toEqual(bytes);
      expect(await fs.readFile(original, 'utf8')).toBe('new occupant');
      await fs.rename(original, path.join(f.root, 'saved-occupant'));
    } else {
      f.db.exec("UPDATE storage_volumes SET is_writable=1,access_mode='read_write'");
    }
    await restart.recoverPendingDeletions();
    const recovered = await f.snapshot();
    expect(recovered.files).toEqual(before.files);
    expect(recovered.rows.images).toEqual(before.rows.images);
    expect(postOperations(f)).toEqual([{ state: 'failed' }]);
    expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();
  });

  it('keeps an occupied original intact, then recovers its quarantined bytes through the existing journal', async () => {
    const { f, PermanentDeletionService } = await setup();
    const before = await f.snapshot();
    const original = f.files[0]!;
    const bytes = await fs.readFile(original);
    let isolated!: string;
    const service = new PermanentDeletionService({
      afterQuarantine: async journal => {
        f.registerLegacy();
        const entry = journal.entries.find(e => e.root === 'gallery' && e.originalRelativePath === f.images[0]!.relative_path)!;
        isolated = path.join(f.config.galleryRoot, entry.quarantineRelativePath);
        expect(await fs.readFile(isolated)).toEqual(bytes);
        await fs.writeFile(original, 'new occupant', { flag: 'wx' });
      }
    });
    await expect(service.deletePost(f.post.id)).rejects.toMatchObject({ status: 409, code: 'LEGACY_POST_RECOVERY_PENDING' });
    expect(await fs.readFile(original, 'utf8')).toBe('new occupant');
    expect(await fs.readFile(isolated)).toEqual(bytes);
    const pending = await f.snapshot();
    expect(pending.files.slice(1)).toEqual(before.files.slice(1));
    expect(pending.quarantine.some(name => name.endsWith('.json'))).toBe(true);
    expect(postOperations(f)).toEqual([{ state: 'recovery_pending' }]);
    for (const t of ['posts', 'images', 'post_items', 'folders', 'likes', 'collection_items']) {
      expect(pending.rows[t]).toEqual(before.rows[t]);
    }
    const occupant = path.join(f.root, 'saved-occupant');
    await fs.rename(original, occupant);
    await service.recoverPendingDeletions();
    const recovered = await f.snapshot();
    expect(recovered.files).toEqual(before.files);
    expect(await fs.readFile(occupant, 'utf8')).toBe('new occupant');
    expect(recovered.quarantine.filter(name => name.endsWith('.json'))).toEqual([]);
    expect(postOperations(f)).toEqual([{ state: 'failed' }]);
    expect(recovered.violations).toEqual([]);
  });
});

describe.sequential('legacy Post v3 recovery', () => {
  // In both cases the Post and all its images have disappeared. Only one operation committed.
  async function interrupted(committed = false) {
    const { f, PermanentDeletionService, maintenanceOperationLock, galleryService } = await setup();
    const { completeStorageVolumeBootstrap } = await import('../src/db/storage-volume-bootstrap.js');
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const { runWithAdmissionBarrier } = await import('../src/services/local-admission-lock.js');
    const { SimulatedDeletionInterruptionError } = await import('../src/services/permanent-deletion-service.js');
    const { volumeId } = completeStorageVolumeBootstrap(f.db, f.config.galleryRoot)!;
    volumeRegistryService.invalidateCache(f.db);
    expect(volumeRegistryService.probeVolumeById(f.db, volumeId, { fullIdentityPreflight: true }))
      .toMatchObject({ online: true, writable: true });
    const before = await f.snapshot();
    const roots = { gallery: f.config.galleryRoot, thumbnails: f.config.thumbnailsDir, previews: f.config.previewsDir };
    let op!: string;
    let isolated!: string[];
    const service = new PermanentDeletionService({
      afterQuarantine(journal) {
        op = journal.operationId;
        isolated = journal.entries.map(e => path.join(roots[e.root], e.quarantineRelativePath));
        if (!committed) {
          expect(f.repo.postRepository.deletePostAndImages(f.post.id)?.id).toBe(f.post.id);
          throw new SimulatedDeletionInterruptionError();
        }
      },
      afterDatabaseCommit() { throw new SimulatedDeletionInterruptionError(); }
    });
    await expect(service.deletePost(f.post.id)).rejects.toBeInstanceOf(SimulatedDeletionInterruptionError);
    expect(postOperations(f)).toEqual([{ state: committed ? 'committed' : 'executing' }]);
    expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();
    expect(f.images.every(i => !f.repo.imageRepository.getById(i.id))).toBe(true);
    expect(isolated.every(file => fsSync.existsSync(file))).toBe(true);
    const file = path.join(journalDirectory(f), op + '.json');
    const journal = JSON.parse(await fs.readFile(file, 'utf8'));
    const recover = () => maintenanceOperationLock.runExclusive(() => runWithAdmissionBarrier(f.db, () =>
      new PermanentDeletionService().recoverPendingDeletionsForVolumeWhileLocked(volumeId)));
    return { f, before, op, file, journal, isolated, recover, galleryService, PermanentDeletionService };
  }

  it.each([false, true])('restores uncommitted bytes without the Post or indexes (occupied: %s)', async occupied => {
    const { f, before, op, file, journal, isolated, recover, galleryService, PermanentDeletionService } = await interrupted();
    const original = f.files[0]!;
    if (occupied) {
      const bytes = await fs.readFile(isolated[0]!);
      await fs.writeFile(original, 'new occupant', { flag: 'wx' });
      expect(await recover()).toMatchObject({ hasUnresolvedFailures: true, unresolvedOperationIds: [op] });
      await expect(galleryService.trashImageLocked(f.sibling.post.id)).rejects.toThrow();
      await expect(new PermanentDeletionService().deletePost(f.sibling.post.id)).rejects
        .toMatchObject({ status: 409, code: 'LEGACY_POST_RECOVERY_PENDING' });
      expect(await fs.readFile(original, 'utf8')).toBe('new occupant');
      expect(await fs.readFile(isolated[0]!)).toEqual(bytes);
      expect(fsSync.existsSync(file)).toBe(true);
      await fs.rename(original, path.join(f.root, 'retained-occupant'));
    }
    for (let pass = 0; pass < 2; pass++) {
      expect(await recover()).toMatchObject({ hasUnresolvedFailures: false });
      expect((await f.snapshot()).files).toEqual(before.files);
      expect(postOperations(f)).toEqual([{ state: 'failed' }]);
    }
    expect(journal.version).toBe(3);
    expect(fsSync.existsSync(file)).toBe(false);
    expect(isolated.some(name => fsSync.existsSync(name))).toBe(false);
    expect(await fs.readdir(journalDirectory(f))).toEqual([]);
    expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();
  });

  it.each(['missing row', 'unknown state', 'wrong target', 'missing UUID', 'payload', 'committed payload'] as const)(
    'keeps all evidence and blocks same-volume writes with %s', async problem => {
      const { f, op, file, isolated, recover, galleryService, PermanentDeletionService } =
        await interrupted(problem === 'committed payload');
      const sql = {
        'missing row': 'DELETE FROM removal_operations',
        'unknown state': "UPDATE removal_operations SET state='unknown'",
        'wrong target': 'UPDATE removal_operations SET target_id=target_id+1',
        'missing UUID': 'UPDATE removal_operations SET volume_uuid=NULL',
        'payload': "UPDATE removal_operations SET payload_json='{}'",
        'committed payload': "UPDATE removal_operations SET payload_json='{}'"
      }[problem];
      f.db.prepare(sql + ' WHERE operation_id=?').run(op);
      const evidence = () => Promise.all([file, ...isolated].map(name => fs.readFile(name)));
      const bytes = await evidence();
      expect(await recover()).toMatchObject({ hasUnresolvedFailures: true, unresolvedOperationIds: [op] });
      await expect(galleryService.trashImageLocked(f.sibling.post.id)).rejects.toThrow();
      await expect(new PermanentDeletionService().deletePost(f.sibling.post.id)).rejects
        .toMatchObject({ status: 409, code: 'LEGACY_POST_RECOVERY_PENDING' });
      expect(await evidence()).toEqual(bytes);
      expect((await fs.readdir(journalDirectory(f))).filter(name => name.endsWith('.moved'))).toHaveLength(isolated.length);
      expect(f.repo.postRepository.findById(f.sibling.post.id)).toEqual(f.sibling.post);
    }
  );

  it.each(['volumeId', 'volumeUuid', 'operationKind'])('rejects a v3 journal with invalid %s', async field => {
    const { file, journal, isolated, recover } = await interrupted();
    if (field === 'operationKind') journal.operationKind = 'work';
    else delete journal[field];
    const contents = JSON.stringify(journal);
    await fs.writeFile(file, contents);
    expect(await recover()).toMatchObject({ hasUnresolvedFailures: true });
    expect(await fs.readFile(file, 'utf8')).toBe(contents);
    expect(isolated.every(name => fsSync.existsSync(name))).toBe(true);
  });

  it.each(['committed', 'cleanup_pending', 'completed'])('finishes %s without restoring deleted files', async state => {
    const { f, op, file, journal, isolated, recover } = await interrupted(true);
    expect(journal.version).toBe(3);
    if (state !== 'committed') f.db.prepare('UPDATE removal_operations SET state=? WHERE operation_id=?').run(state, op);
    expect(await recover()).toMatchObject({ hasUnresolvedFailures: false });
    expect(postOperations(f)).toEqual([{ state: 'completed' }]);
    expect([file, ...isolated, ...f.files].some(name => fsSync.existsSync(name))).toBe(false);
    expect(await fs.readdir(journalDirectory(f))).toEqual([]);
  });

  it('prepares each quarantine directory once and yields while removing markers', async () => {
    const { f, PermanentDeletionService } = await setup(24);
    let op = '';
    const mkdir = vi.spyOn(fs, 'mkdir');
    const unlink = fsSync.unlinkSync;
    let removed = 0;
    let countAtYield = 0;
    vi.spyOn(fsSync, 'unlinkSync').mockImplementation(file => {
      unlink(file);
      if (String(file).endsWith('.moved') && ++removed === 1) {
        setImmediate(() => { countAtYield = removed; });
      }
    });
    const service = new PermanentDeletionService({ beforeJournalWrite(j) { op = j.operationId; } });
    await expect(service.deletePost(f.post.id)).resolves.toMatchObject({ id: f.post.id });
    expect(removed).toBe(f.files.length);
    expect.soft(countAtYield).toBeGreaterThan(0);
    expect.soft(countAtYield).toBeLessThan(removed);
    const dirs = mkdir.mock.calls.filter(([dir]) => path.basename(String(dir)) === op);
    expect(dirs).toHaveLength(3);
    expect(new Set(dirs.map(([dir]) => String(dir))).size).toBe(3);
  });
});

describe.sequential('legacy Post rollback receipts', () => {
  type Fault = 'interruption' | 'abort' | 'ignored update' | 'cleanup interruption';

  async function rollback(fault: Fault, occupied = false) {
    const { f, PermanentDeletionService, maintenanceOperationLock, galleryService } = await setup();
    const { completeStorageVolumeBootstrap } = await import('../src/db/storage-volume-bootstrap.js');
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const { runWithAdmissionBarrier } = await import('../src/services/local-admission-lock.js');
    const { SimulatedDeletionInterruptionError } = await import('../src/services/permanent-deletion-service.js');
    const { PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME: quarantine } = await import('../src/services/maintenance-operation-lock.js');
    const { volumeId } = completeStorageVolumeBootstrap(f.db, f.config.galleryRoot)!;
    volumeRegistryService.invalidateCache(f.db);
    expect(volumeRegistryService.probeVolumeById(f.db, volumeId, { fullIdentityPreflight: true })).toMatchObject({
      volume: { root_path: f.config.galleryRoot }, online: true, writable: true
    });
    const before = await f.snapshot();
    const original = f.files[0]!;
    const originalBytes = await fs.readFile(original);
    const journals = path.join(f.config.galleryRoot, quarantine, 'journals');
    let op!: string;
    let isolated!: string;
    let marker!: string;
    let journal!: string;
    const state = () => f.db.prepare('SELECT state FROM removal_operations WHERE operation_id=?').get(op)?.state;
    const attempt = vi.fn(() => {
      if (fault === 'interruption') throw new SimulatedDeletionInterruptionError();
      return 0;
    });
    const service = new PermanentDeletionService({
      afterQuarantine: async record => {
        expect(f.db.isTransaction).toBe(false);
        op = record.operationId;
        const index = record.entries.findIndex(e => e.root === 'gallery' && e.originalRelativePath === f.images[0]!.relative_path);
        isolated = path.join(f.config.galleryRoot, record.entries[index]!.quarantineRelativePath);
        marker = path.join(journals, `${op}.${index}.moved`);
        journal = path.join(journals, `${op}.json`);
        expect(state()).toBe('executing');
        expect(await fs.readFile(isolated)).toEqual(originalBytes);
        f.registerLegacy();
        if (occupied) await fs.writeFile(original, 'new occupant', { flag: 'wx' });

        // Only interrupt this operation's rollback receipt, never its commit or lock.
        f.db.function('rollback_attempt', attempt);
        f.db.exec('CREATE TEMP TABLE receipt_fault(id TEXT PRIMARY KEY)');
        f.db.prepare('INSERT INTO receipt_fault VALUES(?)').run(op);
        f.db.exec(`CREATE TEMP TRIGGER fail_rollback BEFORE UPDATE OF state ON removal_operations
          WHEN OLD.operation_id IN (SELECT id FROM receipt_fault) AND OLD.kind='post' AND OLD.mode='permanent'
            AND OLD.state='recovery_pending' AND NEW.state='failed'
          BEGIN
            SELECT rollback_attempt();
            ${fault === 'abort' ? "SELECT RAISE(ABORT, 'synthetic failed write');" : ''}
            ${fault === 'ignored update' ? 'SELECT RAISE(IGNORE);' : ''}
          END;`);
      }
    });
    const cleanupCrash = new SimulatedDeletionInterruptionError();
    const unlink = fsSync.unlinkSync;
    const cleanup = vi.spyOn(fsSync, 'unlinkSync').mockImplementation(file => {
      if (fault === 'cleanup interruption' && file === journal && state() === 'failed') throw cleanupCrash;
      unlink(file);
    });
    const error = await service.deletePost(f.post.id).catch((reason: unknown) => reason);
    cleanup.mockRestore();
    const checkPending = (reason: unknown) => {
      expect(reason).toMatchObject({ status: 409, code: 'LEGACY_POST_RECOVERY_PENDING' });
      expect(String(reason)).toContain(occupied ? '部分文件尚待恢复' : '图集文件已还原，回滚状态尚未确认');
      expect(String(reason)).not.toContain(f.root);
      expect(String(reason)).not.toContain('synthetic failed write');
    };
    const recover = () => {
      const restart = new PermanentDeletionService();
      return maintenanceOperationLock.runExclusive(() => runWithAdmissionBarrier(f.db, () =>
        restart.recoverPendingDeletionsForVolumeWhileLocked(volumeId)));
    };
    const writeSibling = () => galleryService.trashImageLocked(f.sibling.post.id);
    const savedOccupant = path.join(f.root, 'saved-occupant');
    if (occupied) {
      checkPending(error);
      expect(attempt).not.toHaveBeenCalled();
      expect(await recover()).toMatchObject({ hasUnresolvedFailures: true, unresolvedOperationIds: [op] });
      await expect(writeSibling()).rejects.toThrow();
      expect(await fs.readFile(original, 'utf8')).toBe('new occupant');
      expect(await fs.readFile(isolated)).toEqual(originalBytes);
      await fs.rename(original, savedOccupant);
      if (fault === 'interruption') {
        await expect(recover()).rejects.toBeInstanceOf(SimulatedDeletionInterruptionError);
      } else {
        expect(await recover()).toMatchObject({
          hasUnresolvedFailures: true, hasUnresolvedRestoreWithMissingOriginals: false, unresolvedOperationIds: [op]
        });
      }
    } else if (fault === 'cleanup interruption') {
      expect(error).toBe(cleanupCrash);
    } else if (fault === 'interruption') {
      expect(error).toBeInstanceOf(SimulatedDeletionInterruptionError);
    } else {
      checkPending(error);
    }
    f.db.exec('DROP TRIGGER fail_rollback');
    expect(attempt).toHaveBeenCalledOnce();
    const expectedState = fault === 'cleanup interruption' ? 'failed' : 'recovery_pending';
    expect(state()).toBe(expectedState);
    expect((await f.snapshot()).files).toEqual(before.files);
    const artifacts = () => fs.readdir(journals).then(names => names.filter(n => n.startsWith(op + '.')));
    const remaining = await artifacts();
    expect.soft(remaining).toContain(path.basename(journal));
    if (expectedState === 'recovery_pending') {
      expect.soft(remaining.filter(n => n.endsWith('.moved'))).toHaveLength(f.files.length);
    }
    const finish = async () => {
      for (let i = 0; i < 2; i++) {
        expect(await recover()).toEqual({
          volumeId, hasUnresolvedFailures: false, hasIndeterminateFailure: false,
          hasUnresolvedRestoreWithMissingOriginals: false, unresolvedOperationIds: [], failureMessages: []
        });
        expect(postOperations(f)).toEqual([{ state: 'failed' }]);
        const after = await f.snapshot();
        expect(after.files).toEqual(before.files);
        expect(after.violations).toEqual([]);
        expect(await artifacts()).toEqual([]);
        for (const root of [f.config.galleryRoot, f.config.thumbnailsDir, f.config.previewsDir]) {
          const entries = await fs.readdir(path.join(root, quarantine, 'files', op)).catch(error => {
            if (error.code === 'ENOENT') return [];
            throw error;
          });
          expect(entries).toEqual([]);
        }
      }
      if (occupied) expect(await fs.readFile(savedOccupant, 'utf8')).toBe('new occupant');
      await expect(writeSibling()).resolves.toMatchObject({ id: f.sibling.post.id });
      expect(f.repo.postRepository.findById(f.sibling.post.id)?.is_trashed).toBe(1);
    };
    const sameService = (report: boolean) => maintenanceOperationLock.runExclusive(() =>
      runWithAdmissionBarrier(f.db, async () => report
        ? service.recoverPendingDeletionsForVolumeWhileLocked(volumeId)
        : service.ensureDeferredRecoveryForVolumeWhileLocked(volumeId)));
    return { f, original, journal, marker, op, state, recover, finish, writeSibling, sameService };
  }

  it.each(['interruption', 'abort', 'ignored update'] as const)(
    'retries the failed receipt after files were restored and the update suffered %s', async fault => {
      const { finish } = await rollback(fault);
      await finish();
    }
  );

  it.each(['interruption', 'abort'] as const)(
    'recovers after an occupied original was released and the restart suffered %s', async fault => {
      const { finish } = await rollback(fault, true);
      await finish();
    }
  );

  it.each([false, true])('retries a durable failed receipt with a residual journal (Post absent: %s)', async absent => {
    const { f, finish } = await rollback('cleanup interruption');
    if (absent) f.db.prepare('DELETE FROM posts WHERE id=?').run(f.post.id);
    await finish();
    expect(Boolean(f.repo.postRepository.findById(f.post.id))).toBe(!absent);
  });

  it('invalidates the previously clean volume on the same service when rollback cleanup is incomplete', async () => {
    const { f, original, journal, op, state, sameService, finish } = await rollback('cleanup interruption');
    const bytes = await fs.readFile(journal);
    const saved = path.join(f.root, 'preserved-after-failed');
    await fs.rename(original, saved);
    await fs.writeFile(original, 'replacement', { flag: 'wx' });
    const check = () => sameService(false).then(() => 'allowed', () => 'blocked');
    expect.soft(await check()).toBe('blocked');
    expect(await sameService(true)).toMatchObject({ hasUnresolvedFailures: true, unresolvedOperationIds: [op] });
    expect.soft(await check()).toBe('blocked');
    expect(state()).toBe('failed');
    expect(await fs.readFile(journal)).toEqual(bytes);
    expect(await fs.readFile(original, 'utf8')).toBe('replacement');
    await fs.rename(original, path.join(f.root, 'saved-replacement'));
    await fs.rename(saved, original);
    expect(await check()).toBe('allowed');
    await expect(fs.stat(journal)).rejects.toMatchObject({ code: 'ENOENT' });
    await finish();
  });

  it.each(['missing', 'replaced'])('retains an executing journal when the unmarked original is %s', async problem => {
    const { f, PermanentDeletionService, maintenanceOperationLock } = await setup();
    const { completeStorageVolumeBootstrap } = await import('../src/db/storage-volume-bootstrap.js');
    const { runWithAdmissionBarrier } = await import('../src/services/local-admission-lock.js');
    const { SimulatedDeletionInterruptionError } = await import('../src/services/permanent-deletion-service.js');
    const { PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME: quarantine } = await import('../src/services/maintenance-operation-lock.js');
    const { volumeId } = completeStorageVolumeBootstrap(f.db, f.config.galleryRoot)!;
    const before = await f.snapshot();
    let isolated!: string, op!: string, marker!: string;
    const journals = path.join(f.config.galleryRoot, quarantine, 'journals');
    const service = new PermanentDeletionService({
      afterQuarantine(journal) {
        op = journal.operationId;
        const i = journal.entries.findIndex(e => e.root === 'gallery');
        isolated = path.join(f.config.galleryRoot, journal.entries[i]!.quarantineRelativePath);
        marker = path.join(journals, op + '.' + i + '.moved');
        throw new SimulatedDeletionInterruptionError();
      }
    });
    await expect(service.deletePost(f.post.id)).rejects.toBeInstanceOf(SimulatedDeletionInterruptionError);
    expect(postOperations(f)).toEqual([{ state: 'executing' }]);
    const original = f.files[0]!;
    const saved = path.join(f.root, 'saved-source');
    const savedMarker = path.join(f.root, 'saved-marker');
    await fs.rename(isolated, saved);
    await fs.rename(marker, savedMarker);
    if (problem === 'replaced') await fs.writeFile(original, 'foreign', { flag: 'wx' });
    const recover = () => maintenanceOperationLock.runExclusive(() => runWithAdmissionBarrier(f.db, () =>
      new PermanentDeletionService().recoverPendingDeletionsForVolumeWhileLocked(volumeId)));
    const journal = path.join(journals, op + '.json');
    const contents = await fs.readFile(journal);
    expect(await recover()).toMatchObject({ hasUnresolvedFailures: true, unresolvedOperationIds: [op] });
    expect(await fs.readFile(journal)).toEqual(contents);
    expect(postOperations(f)).toEqual([{ state: 'recovery_pending' }]);
    if (problem === 'replaced') {
      expect(await fs.readFile(original, 'utf8')).toBe('foreign');
      await fs.rename(original, path.join(f.root, 'preserved-foreign'));
    }
    await fs.rename(saved, isolated);
    await fs.rename(savedMarker, marker);
    expect(await recover()).toMatchObject({ hasUnresolvedFailures: false });
    expect(await recover()).toMatchObject({ hasUnresolvedFailures: false });
    expect((await f.snapshot()).files).toEqual(before.files);
    expect(postOperations(f)).toEqual([{ state: 'failed' }]);
  });

  it.each(['target_id', 'kind', 'mode', 'payload_json', 'volume_uuid'] as const)(
    'does not acknowledge a changed rollback record (%s)', async column => {
      const { f, journal, marker, op, state, recover, finish } = await rollback('abort');
      const original = f.db.prepare(`SELECT ${column} AS value FROM removal_operations WHERE operation_id=?`).get(op)!.value!;
      const update = f.db.prepare(`UPDATE removal_operations SET ${column}=? WHERE operation_id=?`);
      const changed = column === 'target_id' ? f.sibling.post.id : column === 'payload_json' ? '{}' : 'different';
      const contents = await fs.readFile(journal);
      update.run(changed, op);
      expect(await recover()).toMatchObject({ hasUnresolvedFailures: true, unresolvedOperationIds: [op] });
      expect(state()).toBe('recovery_pending');
      expect(await fs.readFile(journal)).toEqual(contents);
      expect(await fs.readFile(marker, 'utf8')).toBe('moved\n');
      update.run(original, op);
      await finish();
    }
  );

  it.each(['missing journal', 'wrong volume', 'original replaced without marker', 'original missing without marker'] as const)(
    'keeps unconfirmed rollback evidence and blocks writes with %s', async problem => {
      const { f, original, journal, marker, op, state, recover, finish, writeSibling } = await rollback('abort');
      const saved = path.join(f.root, 'preserved');
      const savedMarker = path.join(f.root, 'preserved-marker');
      const contents = await fs.readFile(journal, 'utf8');
      if (problem === 'missing journal') {
        await fs.rename(journal, saved);
      } else if (problem === 'wrong volume') {
        await fs.writeFile(journal, JSON.stringify({ ...JSON.parse(contents), volumeUuid: 'other-volume' }));
      } else {
        await fs.rename(marker, savedMarker);
        await fs.rename(original, saved);
        if (problem === 'original replaced without marker') await fs.writeFile(original, 'foreign', { flag: 'wx' });
      }
      expect(await recover()).toMatchObject({ hasUnresolvedFailures: true, unresolvedOperationIds: [op] });
      await expect(writeSibling()).rejects.toThrow();
      const { PermanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
      if (problem === 'wrong volume') {
        await expect(new PermanentDeletionService().deletePost(f.sibling.post.id)).rejects.toThrow(/indeterminate targets/i);
      } else {
        await expect(new PermanentDeletionService().deletePost(f.sibling.post.id)).rejects.toMatchObject({
          status: 409, code: 'LEGACY_POST_RECOVERY_PENDING'
        });
      }
      expect(state()).toBe('recovery_pending');
      expect(f.repo.postRepository.findById(f.sibling.post.id)?.is_trashed).toBe(0);
      if (problem === 'missing journal') {
        await fs.rename(saved, journal);
      } else if (problem === 'wrong volume') {
        expect(JSON.parse(await fs.readFile(journal, 'utf8')).volumeUuid).toBe('other-volume');
        await fs.writeFile(journal, contents);
      } else {
        expect(await fs.readFile(journal, 'utf8')).toBe(contents);
        if (problem === 'original replaced without marker') {
          expect(await fs.readFile(original, 'utf8')).toBe('foreign');
          await fs.rename(original, path.join(f.root, 'saved-foreign'));
        }
        await fs.rename(saved, original);
        await fs.rename(savedMarker, marker);
      }
      await finish();
    }
  );
});
