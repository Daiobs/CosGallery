import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createLegacyPostFixture, type LegacyPostFixture } from './helpers/legacy-post-fixture.js';
import { requestTestApp } from './http-test-utils.js';

async function setup(options?: Parameters<typeof createLegacyPostFixture>[0]) {
  const f = await createLegacyPostFixture(options);
  onTestFinished(f.dispose);
  const { legacyPostEvidence, requireCurrentTarget } = await import('../src/db/legacy-post-removal.js');
  const { galleryService } = await import('../src/services/gallery-service.js');
  const evidence = (id = f.post.id) => legacyPostEvidence(f.db, requireCurrentTarget(f.db, id));
  return { ...f, evidence, galleryService };
}

function setCopy(f: LegacyPostFixture, relative: string, absolute = path.join(f.config.galleryRoot, 'Synthetic', relative)) {
  f.db.prepare('UPDATE archive_catalog_local_works SET relative_path=?,absolute_path=? WHERE id=?')
    .run(relative, absolute, f.legacy!.localId);
}

async function secondVolume(f: LegacyPostFixture) {
  const root = path.join(f.root, 'volume-two');
  await fs.mkdir(root);
  const id = Number(f.db.prepare(`INSERT INTO storage_volumes(volume_uuid,slug,display_name,root_path,canonical_root_key)
    VALUES ('00000000-0000-4000-a000-100000000002','secondary','Secondary',?,?)`).run(root, root).lastInsertRowid);
  return { id, root };
}

function recordRemoval(f: LegacyPostFixture, state: 'trashed' | 'deleted', volume: number | null, absolute: string) {
  const { workId, localId } = f.legacy!;
  f.db.prepare(`INSERT INTO removal_operations(operation_id,kind,target_id,mode,state,payload_json,created_at,updated_at)
    VALUES('existing','work',?,?,'completed','{}','now','now')`).run(workId, state === 'trashed' ? 'trash' : 'permanent');
  f.db.prepare(`INSERT INTO work_removal_paths(work_id,local_work_id,volume_id,relative_path,absolute_path)
    VALUES(?,?,?,?,?)`).run(workId, localId, volume, f.sourcePath, absolute);
  f.db.prepare(`INSERT INTO work_removals(work_id,state,operation_id,snapshot_json,created_at)
    VALUES(?,?,'existing','{}','now')`).run(workId, state);
}

const blocked = { status: 409, code: 'LEGACY_POST_OWNERSHIP_UNCERTAIN' };

describe.sequential('legacy Post path and membership evidence', () => {
  it.each(['trashPost', 'moveToTrash', 'deleteById'])('protects direct repository call %s including ID collisions', async method => {
    const f = await setup();
    const before = await f.snapshot();
    const invoke = () => {
      if (method === 'trashPost') return f.repo.postRepository.trashPost(f.post.id);
      if (method === 'moveToTrash') return f.repo.imageRepository.moveToTrash(f.post.id);
      return f.repo.imageRepository.deleteById(f.images[1]!.id);
    };
    expect(() => invoke()).toThrowError(expect.objectContaining(blocked));
    expect(await f.snapshot()).toEqual(before);
  });

  it('keeps inactive copies after a manual creator unbind even with no primary or direct Post link', async () => {
    const f = await setup();
    f.db.exec(`UPDATE archive_catalog_local_creator_folders SET is_active=0,creator_id=NULL,match_status='unmatched';
      UPDATE archive_catalog_local_works SET is_active=0;
      UPDATE archive_catalog_works SET primary_local_work_id=NULL;`);
    const before = await f.snapshot();
    expect(f.evidence()).toBe('local');
    expect(() => f.galleryService.trashImage(f.post.id)).toThrowError(expect.objectContaining(blocked));
    await expect(f.galleryService.deleteImage(f.post.id)).rejects.toMatchObject(blocked);
    expect(() => f.repo.postRepository.deletePostAndImages(f.post.id)).toThrowError(expect.objectContaining(blocked));
    expect(() => f.repo.postRepository.deletePost(f.post.id)).toThrowError(expect.objectContaining(blocked));
    expect(await f.snapshot()).toEqual(before);
  });

  it('compares path components in either direction, including Chinese and supplementary characters', async () => {
    const f = await setup({ albumName: '写真𠮷/子集🌟' });
    const old = path.join(f.root, 'old-volume', 'stale');
    f.db.prepare('UPDATE archive_catalog_local_creator_folders SET absolute_path=?, root_path=?').run(old, path.dirname(old));
    setCopy(f, '写真𠮷\\子集🌟\\', old);
    expect(f.evidence()).toBe('local');
    setCopy(f, '写真𠮷', old);
    expect(f.evidence()).toBe('local');
    setCopy(f, '写真𠮷/子集🌟/子目录', old);
    expect(f.evidence()).toBe('local');
    setCopy(f, '写真𠮷/子集🌟-other', old);
    expect(f.evidence()).toBe('unowned');
    setCopy(f, '写真𠮷/子集🌟-other', path.join(f.config.galleryRoot.toUpperCase(), f.sourcePath));
    expect(f.evidence()).toBe(process.platform === 'win32' ? 'local' : 'unowned');
    setCopy(f, '写真𠮷/子集🌟/NESTED', old);
    expect(f.evidence()).toBe('local');
    setCopy(f, '其他', path.join(f.config.galleryRoot, f.sourcePath));
    expect(f.evidence()).toBe('local');
    setCopy(f, '照片', old);
    f.db.prepare('UPDATE archive_catalog_local_creator_folders SET relative_path=?,gallery_folder_id=NULL')
      .run('写真𠮷');
    expect(f.evidence()).toBe('unowned');
  });

  it('does not assume the first copy, title, activity or display binding identifies the only owner', async () => {
    const f = await setup();
    setCopy(f, 'Album-other');
    f.db.prepare(`INSERT INTO archive_catalog_local_works
      (local_creator_folder_id,relative_path,absolute_path,folder_name,match_status,scanned_at)
      VALUES(?,'Album',?,'unresolved','ambiguous','now')`)
      .run(f.legacy!.localFolderId, path.join(f.config.galleryRoot, f.sourcePath));
    expect(f.evidence()).toBe('local');
    f.db.exec("UPDATE archive_catalog_local_works SET relative_path='Other' WHERE work_id IS NULL");
    expect(f.evidence()).toBe('local');
    f.db.exec("UPDATE archive_catalog_local_works SET absolute_path='stale' WHERE work_id IS NULL");
    expect(f.evidence()).toBe('unowned');
    f.db.exec("UPDATE archive_catalog_local_works SET relative_path='' WHERE work_id IS NULL");
    expect(f.evidence()).toBe('uncertain');
  });

  it('allows real subdirectory media but blocks a member reassigned across protected folders or volumes', async () => {
    const f = await setup();
    setCopy(f, 'Unrelated');
    const image = f.images[1]!;
    const relative = f.sourcePath + '/照片𠮷/2.jpg';
    const absolute = path.join(f.config.galleryRoot, relative);
    await fs.mkdir(path.dirname(absolute));
    await fs.rename(image.absolute_path, absolute);
    f.db.prepare('UPDATE images SET relative_path=?,absolute_path=? WHERE id=?').run(relative, absolute, image.id);
    expect(f.evidence()).toBe('unowned');
    expect(f.galleryService.trashImage(image.id, { isLegacyImageAlias: true })?.id).toBe(f.post.id);
    expect(f.galleryService.restoreImage(f.post.id)?.id).toBe(f.post.id);
    setCopy(f, 'Album/照片𠮷');
    expect(f.evidence()).toBe('local');
    setCopy(f, 'Unrelated');
    f.db.prepare('UPDATE images SET absolute_path=? WHERE id=?')
      .run(path.join(f.config.galleryRoot, 'Synthetic/Unrelated/2.jpg'), image.id);
    expect(f.evidence()).toBe('uncertain');
    f.db.prepare('UPDATE images SET absolute_path=? WHERE id=?').run(absolute, image.id);
    const vol = await secondVolume(f);
    f.db.prepare('UPDATE folders SET volume_id=? WHERE id=?').run(vol.id, f.sourceFolder.id);
    expect(f.evidence()).toBe('uncertain');
    expect(() => f.galleryService.trashImage(f.post.id)).toThrowError(expect.objectContaining(blocked));
  });

  it('does not trust a harmless Post path when its second actual member is under a managed copy', async () => {
    const f = await setup();
    const image = f.images[1]!;
    f.db.prepare('UPDATE post_items SET post_id=?,position=3 WHERE image_id=?').run(f.sibling.post.id, image.id);
    expect(f.evidence(f.sibling.post.id)).toBe('uncertain');
    const before = await f.snapshot();
    await expect(f.galleryService.deleteImage(f.sibling.post.id)).rejects.toMatchObject(blocked);
    expect(await f.snapshot()).toEqual(before);
  });

  it('keeps unrelated same-name copies on another volume distinct, but not conflicting folder IDs', async () => {
    const f = await setup();
    const other = await secondVolume(f);
    const old = path.join(f.config.galleryRoot, f.sourcePath);
    f.db.prepare(`UPDATE archive_catalog_local_creator_folders
      SET volume_id=?,gallery_folder_id=NULL,root_path=?,absolute_path=?`)
      .run(other.id, other.root, path.join(other.root, 'Synthetic'));
    setCopy(f, 'Album', path.join(other.root, f.sourcePath));
    expect(f.evidence()).toBe('unowned');
    recordRemoval(f, 'trashed', other.id, old);
    expect(f.evidence()).toBe('unowned');
    f.db.prepare('UPDATE archive_catalog_local_creator_folders SET gallery_folder_id=?').run(f.owner.id);
    expect(f.evidence()).toBe('local');
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it.each(['trashed', 'deleted'] as const)('preserves %s Work paths after a drive change without matching by stale absolute path alone', async state => {
    const f = await setup();
    setCopy(f, 'Other');
    const old = path.join(f.root, 'old-volume', f.sourcePath);
    recordRemoval(f, state, state === 'trashed' ? null : 1, old);
    const before = await f.snapshot();
    expect(f.evidence()).toBe('removed');
    expect(f.evidence(f.sibling.post.id)).toBe('unowned');
    expect(() => f.galleryService.trashImage(f.post.id)).toThrowError(expect.objectContaining(blocked));
    await expect(f.galleryService.deleteImage(f.post.id)).rejects.toMatchObject(blocked);
    expect(await f.snapshot()).toEqual(before);
    f.db.prepare('UPDATE work_removal_paths SET relative_path=?,absolute_path=?')
      .run('Unrelated', path.join(f.config.galleryRoot, f.sourcePath));
    expect(f.evidence()).toBe('removed');
  });

  it('blocks restored media history even when the original Post and current member owner differ', async () => {
    const f = await setup({ managed: false });
    f.db.prepare(`INSERT INTO media_trash_entries(image_id,post_id,original_position,original_post_type,trashed_at,active,restored_at)
      VALUES (?,?,2,'carousel','then',0,'now')`).run(f.images[1]!.id, f.sibling.post.id);
    expect(f.evidence()).toBe('media');
    expect(f.evidence(f.sibling.post.id)).toBe('media');
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('resolves historical separators without treating unrelated siblings as owned', async () => {
    const f = await setup();
    for (const separator of ['/', '\\', '//', '///', '\\\\']) {
      setCopy(f, separator + 'Album-other', path.join(f.config.galleryRoot, f.sibling.sourcePath));
      expect(f.evidence()).toBe('unowned');
      expect(f.evidence(f.sibling.post.id)).toBe('local');
    }
    for (const ambiguous of ['//server/share', '//server//share', 'C:/absolute']) {
      setCopy(f, ambiguous, path.join(f.config.galleryRoot, f.sibling.sourcePath));
      expect(f.evidence()).toBe('uncertain');
    }
  });

  it('handles a noncanonical removal path after rebinding the original volume', async () => {
    const f = await setup();
    setCopy(f, 'Other');
    recordRemoval(f, 'trashed', 1, path.join(f.root, 'old-volume', f.sourcePath));
    f.db.exec("UPDATE work_removal_paths SET relative_path='Synthetic/x/../Album'");
    const { isRemovedPath } = await import('../src/services/work-removal-guards.js');
    expect(isRemovedPath(f.db, f.images[0]!.absolute_path)).toBe(true);
    expect(f.evidence()).toBe('removed');
    expect(f.evidence(f.sibling.post.id)).toBe('unowned');
  });

  it('does not partially delete an unowned carousel through the single-image repository', async () => {
    const f = await setup({ managed: false });
    const before = await f.snapshot();
    expect(f.repo.imageRepository.deleteById(f.sibling.images[0]!.id)).toBe(false);
    expect(await f.snapshot()).toEqual(before);
  });

  it.each(['thumbnail_path', 'preview_path'] as const)('prevents permanent removal of another Post’s %s', async field => {
    const f = await setup();
    f.db.prepare(`UPDATE images SET ${field}=? WHERE id=?`).run(f.images[1]![field], f.sibling.images[0]!.id);
    const before = await f.snapshot();
    await expect(f.galleryService.deleteImage(f.sibling.post.id)).rejects.toMatchObject(blocked);
    expect(await f.snapshot()).toEqual(before);
  });

  it.each(['target', 'external'])('compares shared derivatives by path segments on the %s side', async side => {
    const f = await setup();
    const managed = f.images[1]!;
    const candidate = f.sibling.images[0]!;
    const canonical = managed.preview_path;
    const spellings = ['./' + canonical, 'redundant/../' + canonical, canonical.replace('/', '//')];
    if (process.platform === 'win32') spellings.push(canonical.toUpperCase(), canonical.replaceAll('/', '\\'));
    for (const alternate of spellings) {
      const change = f.db.prepare('UPDATE images SET preview_path=? WHERE id=?');
      change.run(side === 'target' ? alternate : canonical, candidate.id);
      change.run(side === 'external' ? alternate : canonical, managed.id);
      const before = await f.snapshot();
      await expect(f.galleryService.deleteImage(f.sibling.post.id)).rejects.toMatchObject(blocked);
      expect(await f.snapshot()).toEqual(before);
    }
  });

  it('retains a lower-case derivative referenced through a trailing separator or dot segment', async () => {
    const f = await setup();
    const file = 'aa/shared.webp';
    const absolute = path.join(f.config.previewsDir, file);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, 'shared', { flag: 'wx' });
    const change = f.db.prepare('UPDATE images SET preview_path=? WHERE id=?');
    change.run(file, f.sibling.images[0]!.id);
    for (const suffix of ['/.', '/', '/sub/..']) {
      change.run(file + suffix, f.images[1]!.id);
      expect(path.resolve(f.config.previewsDir, file + suffix)).toBe(absolute);
      const before = await f.snapshot();
      await expect(f.galleryService.deleteImage(f.sibling.post.id)).rejects.toMatchObject(blocked);
      expect(await fs.readFile(absolute, 'utf8')).toBe('shared');
      expect(await f.snapshot()).toEqual(before);
    }
  });

  it('keeps a bounded read set at 38 and 2743 members, including the final member', async () => {
    const f = await setup();
    const { assertLegacyPostUnowned, requireCurrentTarget } = await import('../src/db/legacy-post-removal.js');
    setCopy(f, 'Unrelated');
    // Index-only synthetic load. No need to create thousands of physical files for a SQL guard.
    const db = f.db;
    const addWorks = db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<12000)
      INSERT INTO archive_catalog_local_works(local_creator_folder_id,relative_path,absolute_path,folder_name,match_status,scanned_at)
      SELECT ?, 'Other-'||i, ?||i, 'Other-'||i, 'unmatched', 'now' FROM n`);
    const addImages = db.prepare(`WITH RECURSIVE n(i) AS (VALUES(?) UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO images(folder_id,filename,extension,relative_path,absolute_path,file_size,width,height,mime_type,
        checksum_or_fingerprint,mtime_ms,first_seen_at,sort_timestamp,thumbnail_path,preview_path)
      SELECT ?,i||'.jpg','.jpg',?||i||'.jpg',?||i||'.jpg',123,16,16,'image/jpeg',
        'test-'||i,1,'now',i,'thumb/'||i,'preview/'||i FROM n`);
    const addItems = db.prepare(`INSERT INTO post_items(post_id,image_id,position)
      SELECT ?,id,sort_timestamp FROM images WHERE folder_id=? AND sort_timestamp>=?`);
    const counts: number[] = [];
    let start = 3;
    for (const size of [38, 2743]) {
      addImages.run(start, size, f.sourceFolder.id, f.sourcePath + '/', path.join(f.config.galleryRoot, f.sourcePath) + path.sep);
      addItems.run(f.post.id, f.sourceFolder.id, start);
      start = size + 1;
      // Seed the catalog after membership so the post_items insert trigger
      // doesn't revisit 12,000 unrelated works for every new member.
      db.exec('BEGIN');
      const background = addWorks.run(f.legacy!.localFolderId, path.join(f.config.galleryRoot, 'Synthetic/Other-'));
      expect(background.changes).toBe(12000);
      expect(f.repo.postRepository.listImageRecords(f.post.id)).toHaveLength(size);
      const prepare = vi.spyOn(db, 'prepare');
      const began = performance.now();
      assertLegacyPostUnowned(db, requireCurrentTarget(db, f.post.id), { permanent: true });
      const ms = performance.now() - began;
      const count = prepare.mock.calls.length;
      expect(prepare.mock.calls.every(([sql]) => /^(SELECT|WITH)\b/.test(sql.trimStart()))).toBe(true);
      const derivativeQueries = prepare.mock.calls.map(([sql]) => sql).filter(sql => sql.includes('json_each'));
      prepare.mockRestore();
      const plan = derivativeQueries.flatMap(sql => db.prepare('EXPLAIN QUERY PLAN ' + sql).all('[]'))
        .map(row => row.detail).join(' ');
      expect(plan).toContain('idx_images_thumbnail_path');
      expect(plan).toContain('idx_images_preview_path');
      expect(plan).not.toMatch(/SCAN images(?! USING COVERING INDEX)/);
      counts.push(count);
      console.info('[G01 guard]', { size, count, ms: Number(ms.toFixed(2)) });
      const last = f.repo.postRepository.listImageRecords(f.post.id).at(-1)!;
      db.prepare(`INSERT INTO media_trash_entries(image_id,post_id,original_position,original_post_type,trashed_at,active,restored_at)
        VALUES (?,?,?,'carousel','then',0,'now')`).run(last.id, f.sibling.post.id, size);
      expect(f.evidence()).toBe('media');
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      db.exec('ROLLBACK'); // Keep the members, discard the background works and the trash entry.
    }
    expect(counts[0]).toBe(counts[1]);
    expect(counts[1]).toBeLessThanOrEqual(10);
  });
});

describe.sequential('legacy Post shared physical paths', () => {
  // A normal-folder upsert creates a separate single Post with its own derivative keys.
  function reference(f: LegacyPostFixture, relativePath = f.sourcePath + '/./1.jpg',
    folderId = f.owner.id, absolutePath = path.resolve(f.config.galleryRoot, relativePath)) {
    const a = f.images[0]!;
    const b = f.repo.imageRepository.upsert({
      folderId, filename: a.filename, extension: a.extension, relativePath, absolutePath,
      fileSize: a.file_size, width: a.width, height: a.height, mimeType: a.mime_type, mediaType: a.media_type,
      durationMs: null, fingerprint: a.checksum_or_fingerprint, mtimeMs: a.mtime_ms, firstSeenAt: a.first_seen_at,
      sortTimestamp: 3, takenAt: 3, takenAtSource: 'mtime', exifJson: null,
      thumbnailPath: 'independent/1-thumb.webp', previewPath: 'independent/1-preview.webp'
    });
    const post = f.repo.postRepository.findByImageId(b.id)!;
    expect(post.source_path).toBe(relativePath);
    expect(post.id).not.toBe(f.post.id);
    expect(b.id).not.toBe(a.id);
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    return { post, b };
  }

  function states(f: LegacyPostFixture) {
    return f.db.prepare("SELECT state FROM removal_operations WHERE kind='post' AND target_id=?").all(f.post.id);
  }

  const cases = [['posts', 'dot'], ['images', 'dot'], ['images', 'restored']];
  if (process.platform === 'win32') cases.push(['posts', 'case']);
  it.each(cases)('protects the other Post’s original through DELETE /%s (%s)', async (route, variant) => {
    const f = await setup({ managed: false });
    const a = f.images[0]!;
    const { post, b } = reference(f, variant === 'case' ? a.relative_path.toUpperCase() : undefined);
    if (variant === 'restored') {
      f.db.prepare(`INSERT INTO media_trash_entries(image_id,post_id,original_position,original_post_type,trashed_at,active,restored_at)
        VALUES (?,?,1,'single','then',0,'now')`).run(b.id, post.id);
      expect(f.evidence(post.id)).toBe('media');
    }
    expect(f.evidence()).toBe('unowned');
    expect(f.images.map(i => i.thumbnail_path)).not.toContain(b.thumbnail_path);
    expect(f.images.map(i => i.preview_path)).not.toContain(b.preview_path);
    const otherFile = path.resolve(f.config.galleryRoot, b.relative_path);
    expect(path.relative(a.absolute_path, otherFile)).toBe('');
    expect(await fs.readFile(otherFile)).toEqual(await fs.readFile(a.absolute_path));
    const before = await f.snapshot();
    const id = route === 'posts' ? f.post.id : f.images[1]!.id;
    const result = await requestTestApp(await f.getApp(), 'DELETE', `/api/${route}/${id}`, { 'x-foldergram-intent': '1' });
    expect({
      status: result.status, code: result.body.code, ledger: states(f),
      externalPost: f.repo.postRepository.findByImageId(b.id)?.id, originalPresent: fsSync.existsSync(otherFile)
    }).toEqual({ ...blocked, ledger: [], externalPost: post.id, originalPresent: true });
    expect(result.body.message).not.toContain(f.root);
    expect(await f.snapshot()).toEqual(before);
  });

  it.runIf(process.platform === 'win32')('keeps Unicode case, separators and drive-relative aliases in the original candidate set', async () => {
    const f = await setup({ managed: false, albumName: '画册𠮷-Ü' });
    const source = f.images[0]!.relative_path;
    const { b } = reference(f);
    const drive = path.parse(f.config.galleryRoot).root.slice(0, 2);
    for (const alias of [source.toLowerCase(), source.replaceAll('/', '\\'), drive + source, 'x/../' + source]) {
      expect(path.relative(f.images[0]!.absolute_path, path.resolve(f.config.galleryRoot, alias))).toBe('');
      f.db.prepare('UPDATE images SET relative_path=? WHERE id=?').run(alias, b.id);
      expect(() => f.repo.postRepository.deletePostAndImages(f.post.id)).toThrowError(expect.objectContaining(blocked));
    }
    expect(states(f)).toEqual([]);
    expect(f.repo.postRepository.findById(f.post.id)).toEqual(f.post);
  });

  it('ignores malformed paths from unrelated rows without trusting their cached absolute paths', async () => {
    const f = await setup({ managed: false });
    const other = f.sibling.images[0]!;
    f.db.prepare('UPDATE images SET absolute_path=?, thumbnail_path=?, preview_path=? WHERE id=?')
      .run(f.images[0]!.absolute_path, '../elsewhere/missing', 'bad//./other.webp', other.id);
    const bytes = await fs.readFile(other.absolute_path);
    await expect(f.galleryService.deleteImage(f.post.id)).resolves.toMatchObject({ id: f.post.id });
    expect(await fs.readFile(other.absolute_path)).toEqual(bytes);
    expect(f.repo.postRepository.findByImageId(other.id)?.id).toBe(f.sibling.post.id);
  });

  it.each(['collected', 'journal', 'first directory', 'quarantined'])('rechecks an external original at %s', async stage => {
    const f = await setup({ managed: false });
    const { PermanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
    const before = await f.snapshot();
    const inject = vi.fn(() => reference(f));
    const rename = vi.fn(fs.rename);
    const publish = fsSync.renameSync;
    let journalName = '';
    if (stage === 'first directory') {
      const mkdir = fs.mkdir;
      vi.spyOn(fs, 'mkdir').mockImplementation(async (dir, options) => {
        const created = await mkdir(dir, options);
        if (path.basename(String(dir)) + '.json' === journalName && !inject.mock.calls.length) {
          expect(rename).not.toHaveBeenCalled();
          inject();
        }
        return created;
      });
    }
    vi.spyOn(fsSync, 'renameSync').mockImplementation((src, dest) => {
      publish(src, dest);
      // Add the competing reference only after the real journal was published.
      if (stage === 'journal' && path.basename(String(dest)) === journalName) {
        expect(rename).not.toHaveBeenCalled();
        inject();
      }
    });
    const service = new PermanentDeletionService({
      rename,
      afterPostTargetsValidated() { if (stage === 'collected') inject(); },
      beforeJournalWrite(journal) { journalName = journal.operationId + '.json'; },
      afterQuarantine() {
        if (stage === 'quarantined') {
          expect(fsSync.existsSync(f.images[0]!.absolute_path)).toBe(false);
          inject();
        }
      }
    });
    const result = await service.deletePost(f.post.id).catch(error => error);
    expect(inject).toHaveBeenCalledOnce();
    const injected = inject.mock.results[0]!;
    if (injected.type !== 'return') throw injected.value;
    const { post, b } = injected.value;
    expect({
      status: result?.status, code: result?.code, ledger: states(f), originalPresent: fsSync.existsSync(b.absolute_path),
      externalPost: f.repo.postRepository.findByImageId(b.id)?.id, moved: rename.mock.calls.length > 0
    }).toEqual({
      ...blocked, ledger: stage === 'collected' ? [] : [{ state: 'failed' }], originalPresent: true,
      externalPost: post.id, moved: stage === 'quarantined'
    });
    expect(Boolean(journalName)).toBe(stage !== 'collected');
    const after = await f.snapshot();
    expect(after.files).toEqual(before.files);
    expect(after.quarantine.filter(name => /\.(json|moved)$/.test(name))).toEqual([]);
    expect(f.repo.postRepository.listImageRecords(f.post.id)).toEqual(f.images);
    for (const table of ['likes', 'collection_items', 'folders']) expect(after.rows[table]).toEqual(before.rows[table]);
    expect(after.violations).toEqual([]);
  });

  it('protects the repository commit but leaves legacy soft trash and restore available', async () => {
    const f = await setup({ managed: false });
    reference(f);
    expect(f.galleryService.trashImage(f.post.id)?.id).toBe(f.post.id);
    expect(f.galleryService.restoreImage(f.post.id)?.id).toBe(f.post.id);
    const before = await f.snapshot();
    expect(() => f.repo.postRepository.deletePostAndImages(f.post.id)).toThrowError(expect.objectContaining(blocked));
    expect(await f.snapshot()).toEqual(before);
  });

  it.each(['current', 'stale'])('keeps the same relative file on another volume with a %s absolute cache', async cache => {
    const f = await setup({ managed: false });
    const other = await secondVolume(f);
    const folder = f.repo.folderRepository.upsert({
      slug: 'another', name: 'Another', folderPath: f.sourcePath + '/.', volumeId: other.id
    });
    const relative = folder.folder_path + '/1.jpg';
    const file = path.resolve(other.root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const original = f.images[0]!.absolute_path;
    const bytes = await fs.readFile(original);
    await fs.writeFile(file, bytes, { flag: 'wx' });
    const { b, post } = reference(f, relative, folder.id, cache === 'current' ? file : original);
    expect(path.relative(path.resolve(f.config.galleryRoot, b.relative_path), original)).toBe('');
    expect((await f.galleryService.deleteImage(f.post.id))?.id).toBe(f.post.id);
    await expect(fs.stat(original)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(f.repo.postRepository.findByImageId(b.id)?.id).toBe(post.id);
    expect(await fs.readFile(file)).toEqual(bytes);
  });

  it.each(['missing', 'unrelated'])('allows same-name siblings with %s derivatives', async mode => {
    const f = await setup({ managed: false });
    if (mode === 'missing') {
      await fs.unlink(path.join(f.config.thumbnailsDir, f.images[0]!.thumbnail_path));
      await fs.unlink(path.join(f.config.previewsDir, f.images[1]!.preview_path));
    } else {
      f.db.prepare('UPDATE images SET thumbnail_path=?,preview_path=? WHERE id=?')
        .run('../unrelated.webp', '../../unrelated.webp', f.sibling.images[0]!.id);
    }
    const readSibling = () => Promise.all(f.sibling.files.map(file => fs.readFile(file)));
    const before = await readSibling();
    expect((await f.galleryService.deleteImage(f.post.id))?.id).toBe(f.post.id);
    expect(await readSibling()).toEqual(before);
    expect(f.repo.postRepository.findById(f.sibling.post.id)).toEqual(f.sibling.post);
  });

  for (const field of ['thumbnail_path', 'preview_path'] as const) {
    it(`keeps another operation's private quarantine out of resolved ${field} targets`, async () => {
      const f = await setup({ managed: false });
      const { PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME: quarantine } =
        await import('../src/services/maintenance-operation-lock.js');
      const root = field === 'thumbnail_path' ? f.config.thumbnailsDir : f.config.previewsDir;
      const retained = 'files/retained/other';
      const file = path.join(root, quarantine, retained);
      const privateName = process.platform === 'win32' ? quarantine.toUpperCase() : quarantine;
      const alias = field === 'thumbnail_path' ? `./${quarantine}/${retained}`
        : `../${path.basename(root)}/${privateName}/${retained}`;
      expect(path.relative(file, path.resolve(root, alias))).toBe('');
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'other operation', { flag: 'wx' });
      f.db.prepare(`UPDATE images SET ${field}=? WHERE id=?`).run(alias, f.images[0]!.id);
      const before = await f.snapshot();
      const result = await f.galleryService.deleteImage(f.post.id).catch(error => error);
      expect({ status: result?.status, code: result?.code, ledger: states(f), present: fsSync.existsSync(file) })
        .toEqual({ status: 409, code: 'LEGACY_POST_TARGET_CHANGED', ledger: [], present: true });
      expect(await fs.readFile(file, 'utf8')).toBe('other operation');
      expect(await f.snapshot()).toEqual(before);
    });

    it.each(['target', 'external'])(`protects ${field} re-entering its root on the %s side`, async side => {
      const f = await setup({ managed: false });
      const root = field === 'thumbnail_path' ? f.config.thumbnailsDir : f.config.previewsDir;
      const normal = 'aa/shared.webp';
      const alias = `../${path.basename(root)}/${normal}`;
      const file = path.resolve(root, normal);
      expect(path.resolve(root, alias)).toBe(file);
      expect(path.relative(root, file)).toBe(path.normalize(normal));
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'shared', { flag: 'wx' });
      const update = f.db.prepare(`UPDATE images SET ${field}=? WHERE id=?`);
      update.run(side === 'target' ? alias : normal, f.images[0]!.id);
      update.run(side === 'external' ? alias : normal, f.sibling.images[1]!.id);
      const before = await f.snapshot();
      const result = await f.galleryService.deleteImage(f.post.id).catch(error => error);
      expect({ status: result?.status, code: result?.code, ledger: states(f), present: fsSync.existsSync(file) })
        .toEqual({ ...blocked, ledger: [], present: true });
      expect(await fs.readFile(file, 'utf8')).toBe('shared');
      expect(await f.snapshot()).toEqual(before);
    });
  }
});
