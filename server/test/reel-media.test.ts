import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFingerprint, getMimeTypeFromExtension, getPreviewRelativePath, getThumbnailRelativePath } from '../src/utils/image-utils.js';

describe.sequential('scoped reel original and remux HTTP delivery', () => {
  let root: string;
  let server: http.Server;
  let origin: string;
  let config: typeof import('../src/config/env.js')['appConfig'];
  let repos: typeof import('../src/db/repositories.js');
  let database: typeof import('../src/db/database.js')['databaseManager'];
  let playback: typeof import('../src/services/reel-playback-service.js');
  let versions: typeof import('../src/utils/derivative-version.js');
  const writer = vi.fn(async (_source: string, output: string) => { await fs.writeFile(output, 'synthetic-lossless-output'); });
  const inspect = vi.fn(async () => ({ mode: 'remux', mimeType: 'video/mp4' }));
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'reel-media-http-'));
    for (const [key, value] of Object.entries({ NODE_ENV: 'test', DATA_ROOT: 'data', GALLERY_ROOT: '.hidden-root/gallery', DB_DIR: 'db', THUMBNAILS_DIR: 'thumbnails', PREVIEWS_DIR: '.hidden-root/previews' })) vi.stubEnv(key, key === 'NODE_ENV' ? value : path.join(root, value));
    vi.resetModules();
    vi.doMock('../src/services/reel-video-format.js', () => ({ inspectReelVideo: inspect, writeReelRemux: writer }));
    ({ appConfig: config } = await import('../src/config/env.js'));
    repos = await import('../src/db/repositories.js');
    ({ databaseManager: database } = await import('../src/db/database.js'));
    playback = await import('../src/services/reel-playback-service.js');
    versions = await import('../src/utils/derivative-version.js');
    const { serveReelMedia, serveReelPreview } = await import('../src/routes/reel-media.js');
    const app = express();
    for (const kind of ['original', 'remux'] as const) app.get(`/api/reels/:id/${kind}`, async (req, res) => { await serveReelMedia(req, res, Number(req.params.id), kind); });
    for (const kind of ['original', 'remux'] as const) app.get(`/api/reels/media/:id/${kind}`, async (req, res) => { await serveReelMedia(req, res, Number(req.params.id), kind, 'media'); });
    app.get('/api/reels/media/:id/preview', async (req,res)=>{ await serveReelPreview(req,res,Number(req.params.id)); });
    for (const kind of ['original', 'remux'] as const) app.get(`/api/gallery/media/:id/${kind}`, async (req, res) => { await serveReelMedia(req, res, Number(req.params.id), kind, 'gallery-media'); });
    app.get('/api/gallery/media/:id/preview', async (req,res)=>{ await serveReelPreview(req,res,Number(req.params.id),'gallery-media'); });
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    writer.mockClear();
    inspect.mockReset().mockResolvedValue({ mode: 'remux', mimeType: 'video/mp4' });
    repos.maintenanceRepository.resetLibraryIndex();
    await fs.mkdir(config.galleryRoot, { recursive: true });
    await fs.rm(config.previewsDir, { recursive: true, force: true });
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    database.close();
    vi.doUnmock('../src/services/reel-video-format.js');
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true });
  });
  async function fixture(extension = '.mov', name = 'clip') {
    const filename = `${name}${extension}`;
    const absolutePath = path.join(config.galleryRoot, filename);
    await fs.writeFile(absolutePath, 'synthetic-source-original');
    const stat = await fs.stat(absolutePath);
    const folder = repos.folderRepository.upsert({ slug: 'clips', name: 'Clips', folderPath: '' });
    const image = repos.imageRepository.upsert({ folderId: folder.id, filename, extension, relativePath: filename, absolutePath, fileSize: stat.size, width: 16, height: 16, mediaType: 'video', mimeType: getMimeTypeFromExtension(extension), durationMs: 1000, fingerprint: createFingerprint(filename, stat.size, stat.mtimeMs), mtimeMs: stat.mtimeMs, firstSeenAt: new Date().toISOString(), sortTimestamp: stat.mtimeMs, takenAt: stat.mtimeMs, takenAtSource: 'mtime', exifJson: null, thumbnailPath: getThumbnailRelativePath(filename), previewPath: getPreviewRelativePath(filename, 'video'), playbackStrategy: extension === '.mp4' ? 'original' : 'preview' });
    const post = repos.postRepository.findByImageId(image.id)!;
    const result = await playback.resolveReelPlayback(post.id, extension !== '.mp4');
    return { image, post, url: new URL(extension === '.mp4' ? result.originalUrl! : result.remuxUrl!, origin) };
  }
  it('serves distinct album videos and downloads, closes warm media sources after recycle, and retains legacy post scope', async () => {
    const first = await fixture('.mp4','first');
    const second = await fixture('.mov','second');
    const db=database.connection;
    db.prepare('DELETE FROM post_items WHERE post_id=?').run(second.post.id);
    db.prepare('DELETE FROM posts WHERE id=?').run(second.post.id);
    db.prepare("UPDATE posts SET post_type='carousel' WHERE id=?").run(first.post.id);
    db.prepare('INSERT INTO post_items(post_id,image_id,position) VALUES(?,?,2)').run(first.post.id,second.image.id);
    const plan=await playback.resolveReelMediaPlayback(second.image.id,true);
    expect(plan.originalUrl).toContain(`/api/reels/media/${second.image.id}/original`);
    expect(plan.previewUrl).toContain(`/api/reels/media/${second.image.id}/preview`);
    await expect(playback.resolveReelPlayback(first.post.id)).rejects.toMatchObject({status:404});
    const download=await fetch(new URL(`${plan.originalUrl!}&download=1`,origin));
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toContain('second.mov');
    expect(await download.text()).toBe('synthetic-source-original');
    const output=path.join(config.previewsDir,second.image.preview_path);
    const previewVersion=versions.imageDerivativeVersion(second.image,'preview');
    await versions.writeVersionedDerivative(second.image.absolute_path,output,'preview','video',false,async temporary=>{await fs.writeFile(temporary,'cached-preview');},{expectedVersion:previewVersion,validate:()=>{}});
    const previewUrl=new URL(`/api/reels/media/${second.image.id}/preview?v=${previewVersion}`,origin);
    expect((await fetch(previewUrl)).status).toBe(200);
    expect((await fetch(new URL(plan.remuxUrl!,origin))).status).toBe(200);
    db.prepare('UPDATE images SET is_trashed=1 WHERE id=?').run(second.image.id);
    for(const url of [plan.originalUrl!,plan.remuxUrl!,previewUrl.toString()]) expect((await fetch(new URL(url,origin))).status).toBe(404);
    expect((await playback.resolveReelMediaPlayback(first.image.id)).originalUrl).toContain(`/media/${first.image.id}/original`);
    db.prepare('UPDATE images SET is_trashed=0 WHERE id=?').run(second.image.id);
    db.prepare('UPDATE posts SET is_trashed=1 WHERE id=?').run(first.post.id);
    for(const url of [plan.originalUrl!,plan.remuxUrl!,previewUrl.toString()]) expect((await fetch(new URL(url,origin))).status).toBe(404);
  });
  it.each(['single', 'carousel'] as const)('serves readable secondary %s gallery video without adding it to Reels', async postType => {
    const { image, post } = await fixture('.mp4');
    const db = database.connection;
    db.exec('BEGIN');
    try {
      db.prepare('UPDATE posts SET post_type=? WHERE id=?').run(postType, post.id);
      const creator = Number(db.prepare("INSERT INTO archive_catalog_creators(canonical_name,normalized_name,seed_source,seed_source_creator_id) VALUES('Artist','artist','test','artist')").run().lastInsertRowid);
      const work = Number(db.prepare("INSERT INTO archive_catalog_works(creator_id,display_title) VALUES(?,'Album')").run(creator).lastInsertRowid);
      const folder = Number(db.prepare("INSERT INTO archive_catalog_local_creator_folders(gallery_folder_id,creator_id,root_path,relative_path,absolute_path,folder_name,match_status,scanned_at) VALUES(?,?,'root','artist','root/artist','Artist','matched',CURRENT_TIMESTAMP)").run(image.folder_id,creator).lastInsertRowid);
      db.prepare("INSERT INTO archive_catalog_local_works(local_creator_folder_id,work_id,post_id,relative_path,absolute_path,folder_name,match_status,scanned_at) VALUES(?,?,?,'secondary','root/artist/secondary','Secondary','matched',CURRENT_TIMESTAMP)").run(folder,work,post.id);
      const primary = Number(db.prepare("INSERT INTO archive_catalog_local_works(local_creator_folder_id,work_id,relative_path,absolute_path,folder_name,match_status,scanned_at) VALUES(?,?,'primary','root/artist/primary','Primary','matched',CURRENT_TIMESTAMP)").run(folder,work).lastInsertRowid);
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id=? WHERE id=?').run(primary,work);
      await expect(playback.resolveReelMediaPlayback(image.id)).rejects.toMatchObject({status:404});
      const plan = await playback.resolveGalleryMediaPlayback(image.id);
      expect(plan.originalUrl).toContain(`/api/gallery/media/${image.id}/original?v=`);
      expect(plan.previewUrl).toContain(`/api/gallery/media/${image.id}/preview?v=`);
      expect(plan.previewReady).toBe(false);
      expect(inspect).not.toHaveBeenCalled();
      expect(writer).not.toHaveBeenCalled();
      const response = await fetch(new URL(plan.originalUrl!,origin), {headers:{Range:'bytes=0-8'}});
      expect(response.status).toBe(206);
      expect(await response.text()).toBe('synthetic');
      expect(inspect).not.toHaveBeenCalled();
      expect(writer).not.toHaveBeenCalled();
      const fallback = await playback.resolveGalleryMediaPlayback(image.id,true);
      expect(fallback.remuxUrl).toContain(`/api/gallery/media/${image.id}/remux?v=`);
      expect(writer).not.toHaveBeenCalled();
      const remux = await fetch(new URL(fallback.remuxUrl!,origin));
      expect(remux.status).toBe(200);
      expect(await remux.text()).toBe('synthetic-lossless-output');
    } finally { db.exec('ROLLBACK'); }
  });

  it.each(['deleted-image','trashed-image','deleted-post','trashed-post'] as const)('closes all warm gallery sources after %s', async state => {
    const {image,post} = await fixture('.mp4');
    const plan = await playback.resolveGalleryMediaPlayback(image.id,true);
    const output = path.join(config.previewsDir,image.preview_path);
    await versions.writeVersionedDerivative(image.absolute_path,output,'preview','video',false,async temporary=>{await fs.writeFile(temporary,'cached-preview');});
    const urls = [plan.originalUrl!,plan.remuxUrl!,plan.previewUrl];
    for (const url of urls) {
      const response = await fetch(new URL(url,origin));
      expect(response.status).toBe(200);
      await response.text();
    }
    const table = state.endsWith('image') ? 'images' : 'posts';
    const column = state.startsWith('deleted') ? 'is_deleted' : 'is_trashed';
    database.connection.prepare(`UPDATE ${table} SET ${column}=1 WHERE id=?`).run(table==='images'?image.id:post.id);
    await expect(playback.resolveGalleryMediaPlayback(image.id)).rejects.toMatchObject({status:404});
    writer.mockClear();
    for (const url of urls) expect((await fetch(new URL(url,origin))).status).toBe(404);
    expect(writer).not.toHaveBeenCalled();
  });

  it('singleflights cold remux, supports Range and reuses separately stamped bytes', async () => {
    const { image, url } = await fixture();
    const responses = await Promise.all([fetch(url), fetch(url)]);
    for (const response of responses) { expect(response.status).toBe(200); expect(await response.text()).toBe('synthetic-lossless-output'); }
    expect(writer).toHaveBeenCalledOnce();
    expect(await fs.readFile(image.absolute_path, 'utf8')).toBe('synthetic-source-original');
    const output = playback.getReelRemuxLocation(image);
    expect(await versions.hasCurrentDerivative(output.output, output.version)).toBe(true);
    await expect(fs.stat(path.join(config.previewsDir, image.preview_path))).rejects.toMatchObject({ code: 'ENOENT' });
    const partial = await fetch(url, { headers: { Range: 'bytes=0-8' } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-type')).toBe('video/mp4');
    expect(partial.headers.get('cache-control')).toContain('immutable');
    expect(await partial.text()).toBe('synthetic');
    const invalid = await fetch(url, { headers: { Range: 'bytes=99999-' } });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get('cache-control')).toBe('no-store');
    expect(writer).toHaveBeenCalledOnce();
  });

  it.each(['reels','gallery'].flatMap(scope => ['trash','identity'].map(change => ({scope,change}))))('rejects $scope preview scope $change changes during the cache read with a known error',async ({scope,change})=>{
    const {image,post}=await fixture('.mp4');
    const output=path.join(config.previewsDir,image.preview_path);
    const version=versions.imageDerivativeVersion(image,'preview');
    await versions.writeVersionedDerivative(image.absolute_path,output,'preview','video',false,async temporary=>{await fs.writeFile(temporary,'cached-preview');},{expectedVersion:version,validate:()=>{}});
    const original=fs.readFile.bind(fs);
    let changed=false;
    vi.spyOn(fs,'readFile').mockImplementation(async(...args:Parameters<typeof fs.readFile>)=>{
      const result=await original(...args);
      if(!changed && String(args[0]).startsWith(output)) {
        changed=true;
        if(change==='trash') database.connection.prepare('UPDATE posts SET is_trashed=1 WHERE id=?').run(post.id);
        else database.connection.prepare("UPDATE images SET checksum_or_fingerprint='replacement' WHERE id=?").run(image.id);
      }
      return result;
    });
    const response=await fetch(new URL(`/api/${scope}/media/${image.id}/preview?v=${version}`,origin));
    expect(changed).toBe(true);
    expect(response.status).toBe(change==='trash'?404:409);
    expect(await response.json()).toMatchObject({code:change==='trash'?'REEL_NOT_FOUND':'SOURCE_INDEX_OUTDATED'});
  });
  it('delivers original bytes and Range without generating any output', async () => {
    const { url } = await fixture('.mp4');
    const response = await fetch(url, { headers: { Range: 'bytes=0-8' } });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe('synthetic');
    expect(writer).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
  });

  it.each(['.mov', '.mkv', '.m4v', '.webm', '.ts'])('serves %s original GET and HEAD without probing or generating', async extension => {
    const { image, post } = await fixture(extension);
    inspect.mockClear();
    const result = await playback.resolveReelPlayback(post.id);
    const url = new URL(result.originalUrl!, origin);
    const head = await fetch(url, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe(getMimeTypeFromExtension(extension));
    expect(await head.text()).toBe('');
    const response = await fetch(url, { headers: { Range: 'bytes=0-8' } });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe('synthetic');
    expect(inspect).not.toHaveBeenCalled();
    expect(writer).not.toHaveBeenCalled();
    expect(await fs.readFile(image.absolute_path, 'utf8')).toBe('synthetic-source-original');
  });

  it('rejects an unverified cold remux request instead of copying incompatible streams', async () => {
    const { image, post } = await fixture('.mp4');
    inspect.mockResolvedValue({ mode: 'preview', mimeType: 'video/mp4' });
    const remux = playback.getReelRemuxLocation(image);
    const response = await fetch(new URL(`/api/reels/${post.id}/remux?v=${remux.version}`, origin));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'REEL_REMUX_UNAVAILABLE' });
    expect(writer).not.toHaveBeenCalled();
  });

  it('rechecks visibility after fallback inspection before generating a remux', async () => {
    const { post, url } = await fixture();
    inspect.mockImplementationOnce(async () => {
      database.connection.prepare('UPDATE posts SET is_trashed = 1 WHERE id = ?').run(post.id);
      return { mode: 'remux', mimeType: 'video/mp4' };
    });
    expect((await fetch(url)).status).toBe(404);
    expect(writer).not.toHaveBeenCalled();
  });
  it('does not expose hidden media inside a configured root and keeps missing files as 404', async () => {
    const { image, post } = await fixture('.mp4');
    const filename = '.hidden-clip.mp4';
    await fs.rename(image.absolute_path, path.join(config.galleryRoot, filename));
    database.connection.prepare('UPDATE images SET relative_path = ?, absolute_path = ? WHERE id = ?').run(filename, path.join(config.galleryRoot, filename), image.id);
    const current = await playback.resolveReelPlayback(post.id);
    const hidden = await fetch(new URL(current.originalUrl!, origin));
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).not.toContain(root);
    await fs.rm(path.join(config.galleryRoot, filename));
    expect((await fetch(new URL(current.originalUrl!, origin))).status).toBe(404);
  });
  it.each(['original', 'remux'] as const)('rejects stale URL/source and hidden %s posts', async kind => {
    const { image, post, url } = await fixture(kind === 'original' ? '.mp4' : '.mov');
    const wrong = new URL(url); wrong.searchParams.set('v', 'stale');
    expect((await fetch(wrong)).status).toBe(409);
    await fs.appendFile(image.absolute_path, '-changed');
    expect((await fetch(url)).status).toBe(409);
    database.connection.prepare('UPDATE posts SET is_trashed = 1 WHERE id = ?').run(post.id);
    const hidden = await fetch(url);
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).not.toContain(root);
    expect(writer).not.toHaveBeenCalled();
  });
  it('does not publish output after an identity/visibility change during remux', async () => {
    const { image, post, url } = await fixture();
    writer.mockImplementationOnce(async (_source, output) => {
      await fs.writeFile(output, 'unsafe-output');
      database.connection.prepare('UPDATE posts SET is_trashed = 1 WHERE id = ?').run(post.id);
    });
    expect((await fetch(url)).status).toBe(404);
    expect(await versions.hasCurrentDerivative(playback.getReelRemuxLocation(image).output, playback.getReelRemuxLocation(image).version)).toBe(false);
  });
  it('keeps valid remux available after source removal but rejects deleted posts even for warm caches', async () => {
    const { image, post, url } = await fixture();
    expect((await fetch(url)).status).toBe(200);
    await fs.rm(image.absolute_path);
    expect((await playback.resolveReelPlayback(post.id)).remuxReady).toBe(true);
    expect((await fetch(url)).status).toBe(200);
    database.connection.prepare('UPDATE posts SET is_deleted = 1 WHERE id = ?').run(post.id);
    expect((await fetch(url)).status).toBe(404);
  });
  it.each(['original', 'remux'] as const)('does not reuse %s identity after an index reset reuses IDs and source stat values', async kind => {
    const { image, url } = await fixture(kind === 'original' ? '.mp4' : '.mov');
    if (kind === 'remux') expect((await fetch(url)).status).toBe(200);
    const oldRemux = playback.getReelRemuxLocation(image);
    const renamed = `different${image.extension}`;
    await fs.rename(image.absolute_path, path.join(config.galleryRoot, renamed));
    // Same ID/size/mtime, different source identity is the collision an index
    // reset can produce. Preserve the old cache to exercise accidental reuse.
    database.connection.prepare('UPDATE images SET relative_path = ?, absolute_path = ? WHERE id = ?').run(renamed, path.join(config.galleryRoot, renamed), image.id);
    const changed = repos.imageRepository.getById(image.id)!;
    expect(playback.getReelOriginalVersion(changed)).not.toBe(playback.getReelOriginalVersion(image));
    expect(playback.getReelRemuxLocation(changed).output).not.toBe(oldRemux.output);
    expect((await fetch(url)).status).toBe(409);
    expect(await versions.hasCurrentDerivative(playback.getReelRemuxLocation(changed).output, playback.getReelRemuxLocation(changed).version)).toBe(false);
  });

  it('P01: original GET, HEAD, and Range requests perform zero storyboard/preview FS stats across all 3 scopes while playback retains storyboardReady', async () => {
    const { image, post } = await fixture('.mp4', 'p01-clip');
    const storyboardDir = path.join(config.previewsDir, '.video-storyboards', String(image.id));
    await fs.mkdir(storyboardDir, { recursive: true });
    await fs.writeFile(path.join(storyboardDir, 'dummy.webp'), 'dummy-sheet');

    const postPlan = await playback.resolveReelPlayback(post.id);
    const mediaPlan = await playback.resolveReelMediaPlayback(image.id);
    const galleryPlan = await playback.resolveGalleryMediaPlayback(image.id);
    expect(typeof postPlan.storyboardReady).toBe('boolean');
    expect(typeof mediaPlan.storyboardReady).toBe('boolean');
    expect(typeof galleryPlan.storyboardReady).toBe('boolean');

    const normalizedPreviewsDir = path.resolve(config.previewsDir).toLowerCase();
    const touchedPreviewPaths: string[] = [];
    const origStat = fs.stat.bind(fs);
    const origReadFile = fs.readFile.bind(fs);
    vi.spyOn(fs, 'stat').mockImplementation(async (...args: Parameters<typeof fs.stat>) => {
      const target = path.resolve(String(args[0])).toLowerCase();
      if (target.startsWith(normalizedPreviewsDir)) {
        touchedPreviewPaths.push(`stat:${target}`);
      }
      return origStat(...args);
    });
    vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      const target = path.resolve(String(args[0])).toLowerCase();
      if (target.startsWith(normalizedPreviewsDir)) {
        touchedPreviewPaths.push(`readFile:${target}`);
      }
      return origReadFile(...args);
    });

    for (const urlStr of [postPlan.originalUrl!, mediaPlan.originalUrl!, galleryPlan.originalUrl!]) {
      const u = new URL(urlStr, origin);
      const head = await fetch(u, { method: 'HEAD' });
      expect(head.status).toBe(200);
      const partial = await fetch(u, { headers: { Range: 'bytes=0-8' } });
      expect(partial.status).toBe(206);
      expect(await partial.text()).toBe('synthetic');
      const full = await fetch(u);
      expect(full.status).toBe(200);
      expect(await full.text()).toBe('synthetic-source-original');
    }
    expect(touchedPreviewPaths).toEqual([]);

    // Playback plan lookup STILL probes storyboard/preview readiness as expected.
    await playback.resolveReelPlayback(post.id);
    expect(touchedPreviewPaths.some((entry) => entry.includes('.video-storyboards'))).toBe(true);
  });
});
