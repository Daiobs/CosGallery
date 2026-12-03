import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createFingerprint,
  getMediaTypeFromExtension,
  getMimeTypeFromExtension,
  getPreviewRelativePath,
  getThumbnailRelativePath
} from '../src/utils/image-utils.js';

type AppConfigModule = typeof import('../src/config/env.js');
type GalleryServiceModule = typeof import('../src/services/gallery-service.js');
type RepositoriesModule = typeof import('../src/db/repositories.js');
type ModelsModule = typeof import('../src/types/models.js');

type ImageRecord = ModelsModule['ImageRecord'];
type MediaType = ModelsModule['MediaType'];

describe.sequential('reels feed', () => {
  let tempRoot = '';
  let appConfig: AppConfigModule['appConfig'];
  let galleryService: GalleryServiceModule['galleryService'];
  let folderRepository: RepositoriesModule['folderRepository'];
  let imageRepository: RepositoriesModule['imageRepository'];
  let likeRepository: RepositoriesModule['likeRepository'];

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'insta-reels-feed-'));

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATA_ROOT', path.join(tempRoot, 'data'));
    vi.stubEnv('GALLERY_ROOT', path.join(tempRoot, 'gallery'));
    vi.stubEnv('DB_DIR', path.join(tempRoot, 'db'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(tempRoot, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(tempRoot, 'previews'));
  });

  beforeEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
    await fs.mkdir(tempRoot, { recursive: true });

    vi.resetModules();

    ({ appConfig } = await import('../src/config/env.js'));
    ({ galleryService } = await import('../src/services/gallery-service.js'));
    ({ folderRepository, imageRepository, likeRepository } = await import('../src/db/repositories.js'));

    await Promise.all([
      fs.mkdir(appConfig.galleryRoot, { recursive: true }),
      fs.mkdir(appConfig.thumbnailsDir, { recursive: true }),
      fs.mkdir(appConfig.previewsDir, { recursive: true })
    ]);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('returns visible videos only and excludes deleted or trashed entries', async () => {
    const visibleVideo = await createIndexedMedia('travel/clips', 'visible.mp4', 1_778_000_000_000);
    const deletedVideo = await createIndexedMedia('travel/clips', 'deleted.mp4', 1_778_000_000_500);
    const trashedVideo = await createIndexedMedia('travel/clips', 'trashed.mp4', 1_778_000_001_000);
    await createIndexedMedia('travel/clips', 'photo.jpg', 1_778_000_001_500);

    imageRepository.markDeleted(deletedVideo.relative_path);
    expect(imageRepository.moveToTrash(trashedVideo.id)).toBe(true);

    const payload = galleryService.getReels(1, 12, 'recommended', 17);

    expect(payload.mode).toBe('recommended');
    expect(payload.total).toBe(1);
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0]?.id).toBe(visibleVideo.id);
    expect(payload.items[0]?.mediaType).toBe('video');
  });

  it('keeps random ordering stable for one seed and changes it for a different seed', async () => {
    await createIndexedMedia('seed/alpha', 'alpha-a.mp4', 1_778_100_000_000);
    await createIndexedMedia('seed/beta', 'beta-a.mp4', 1_778_100_000_000);
    await createIndexedMedia('seed/gamma', 'gamma-a.mp4', 1_778_100_000_000);

    const first = galleryService.getReels(1, 3, 'random', 11);
    const second = galleryService.getReels(1, 3, 'random', 11);
    const differentSeed = galleryService.getReels(1, 3, 'random', 29);

    expect(first.mode).toBe('random');
    expect(first.items.map((item) => item.id)).toEqual(second.items.map((item) => item.id));
    expect(first.items.map((item) => item.id)).not.toEqual(differentSeed.items.map((item) => item.id));
  });

  it('returns newest visible videos first in recent mode even when affinity and likes would favor older reels', async () => {
    const newest = await createIndexedMedia('recent/alpha', 'alpha-1.mp4', 1_778_150_003_000);
    const middle = await createIndexedMedia('recent/beta', 'beta-1.mp4', 1_778_150_002_000);
    const oldest = await createIndexedMedia('recent/gamma', 'gamma-1.mp4', 1_778_150_001_000);

    likeRepository.upsert(oldest.id);

    const payload = galleryService.getReels(1, 3, 'recent', 91, {
      lastOpenedFolderSlug: 'recent-gamma',
      recentOpenedFolderSlugs: ['recent-gamma', 'recent-beta']
    });

    expect(payload.mode).toBe('recent');
    expect(payload.items.map((item) => item.id)).toEqual([newest.id, middle.id, oldest.id]);
  });

  it('uses likes for the first reel while keeping nearby queue slots folder-diverse', async () => {
    const alphaLead = await createIndexedMedia('reels/alpha', 'alpha-1.mp4', 1_778_200_003_000);
    await createIndexedMedia('reels/alpha', 'alpha-2.mp4', 1_778_200_002_000);
    await createIndexedMedia('reels/beta', 'beta-1.mp4', 1_778_200_001_000, {
      width: 1280,
      height: 720
    });
    await createIndexedMedia('reels/gamma', 'gamma-1.mp4', 1_778_200_000_000, {
      width: 1280,
      height: 720
    });

    likeRepository.upsert(alphaLead.id);

    const payload = galleryService.getReels(1, 4, 'recommended', 91);

    expect(payload.mode).toBe('recommended');
    expect(payload.items[0]?.folderSlug).toBe('reels-alpha');
    expect(payload.items[0]?.id).toBe(alphaLead.id);
    expect(payload.items[1]?.folderSlug).not.toBe('reels-alpha');
  });

  it('returns an empty payload when the indexed library has no visible videos', () => {
    const payload = galleryService.getReels(1, 8, 'random', 13);

    expect(payload).toEqual({
      mode: 'random',
      items: [],
      page: 1,
      limit: 8,
      total: 0,
      hasMore: false,
      nextCursor: null
    });
  });

  it('lists every album video once without hydrating the album and preserves a live cursor across writes', async () => {
    const photo = await createIndexedMedia('album', 'cover-photo.jpg', 1_778_200_004_000);
    const first = await createIndexedMedia('album', 'first.mp4', 1_778_200_003_000);
    const second = await createIndexedMedia('album', 'second.mp4', 1_778_200_002_000);
    const third = await createIndexedMedia('album', 'third.mp4', 1_778_200_001_000);
    const fourth = await createIndexedMedia('album', 'fourth.mp4', 1_778_200_000_000);
    const { databaseManager } = await import('../src/db/database.js');
    const { postRepository } = await import('../src/db/repositories.js');
    const db = databaseManager.connection;
    const parent = postRepository.findByImageId(photo.id)!;
    db.prepare('DELETE FROM post_items').run();
    db.prepare('DELETE FROM posts WHERE id <> ?').run(parent.id);
    db.prepare("UPDATE posts SET post_type='carousel' WHERE id=?").run(parent.id);
    [photo, first, second, third, fourth].forEach((image, index) => db.prepare('INSERT INTO post_items(post_id,image_id,position) VALUES(?,?,?)').run(parent.id,image.id,index+1));
    const build = vi.spyOn(imageRepository, 'listVisibleVideoCandidates');
    expect(imageRepository.countVisibleVideoCandidates()).toBe(4);
    const candidates = imageRepository.listVisibleVideoCandidates();
    expect(candidates.map(item=>item.id)).toEqual([first.id,second.id,third.id,fourth.id]);
    expect(candidates.every(item=>item.mediaItems.length===0)).toBe(true);
    build.mockClear();
    const page1 = galleryService.getReels(1,1,'recent',9);
    expect(page1.items[0]).toMatchObject({id:first.id,mediaId:first.id,postId:parent.id,mediaPosition:2,mimeType:'video/mp4',fileSize:2048});
    expect(page1.items[0]!.mediaItems).toHaveLength(1);
    expect(page1.items[0]!.previewUrl).toContain(`/api/reels/media/${first.id}/preview?v=`);
    expect(page1.items[0]!.originalDownloadUrl).toContain('&download=1');
    expect(postRepository.getVisiblePostSummary(parent.id)).toMatchObject({ id: parent.id, itemCount: 5, imageCount: 1, videoCount: 4, representation: 'summary' });
    expect(postRepository.getVisiblePostSummary(parent.id)).not.toHaveProperty('mediaItems');
    db.prepare('UPDATE images SET is_trashed=1 WHERE id=?').run(second.id);
    likeRepository.upsert(parent.id);
    await createIndexedMedia('new', 'new.mp4', 1_778_300_000_000);
    // Independent connection writes must also be visible to the next page.
    const { DatabaseSync } = await import('node:sqlite');
    const external = new DatabaseSync(appConfig.databasePath);
    try { external.prepare('UPDATE images SET is_deleted=1 WHERE id=?').run(third.id); } finally { external.close(); }
    const page2 = galleryService.getReels(2,1,'recent',9,{},page1.nextCursor!);
    expect(page2.items.map(item=>item.id)).toEqual([fourth.id]);
    expect(page2.hasMore).toBe(false);
    expect(build).toHaveBeenCalledTimes(1);
    expect(()=>galleryService.getReels(2,1,'recent',9)).toThrow('短片队列已过期');
  });

  it.each(['secondary', 'removed-linked', 'removed-path'] as const)('excludes %s Work media from candidate pages and playback lookup', async mode => {
    const video = await createIndexedMedia('artist/album', 'video.mp4', 1_778_200_000_000);
    const { databaseManager } = await import('../src/db/database.js');
    const { postRepository } = await import('../src/db/repositories.js');
    const db = databaseManager.connection;
    const post = postRepository.findByImageId(video.id)!;
    db.exec('BEGIN');
    try {
      const creator = Number(db.prepare("INSERT INTO archive_catalog_creators(canonical_name,normalized_name,seed_source,seed_source_creator_id) VALUES('Artist','artist','test','artist')").run().lastInsertRowid);
      const work = Number(db.prepare("INSERT INTO archive_catalog_works(creator_id,display_title) VALUES(?,'Album')").run(creator).lastInsertRowid);
      const folder = Number(db.prepare("INSERT INTO archive_catalog_local_creator_folders(gallery_folder_id,creator_id,root_path,relative_path,absolute_path,folder_name,match_status,scanned_at) VALUES(?,?,'root','artist','root/artist','Artist','matched',CURRENT_TIMESTAMP)").run(video.folder_id,creator).lastInsertRowid);
      const local = Number(db.prepare("INSERT INTO archive_catalog_local_works(local_creator_folder_id,work_id,post_id,relative_path,absolute_path,folder_name,match_status,scanned_at) VALUES(?,?,?,'album','root/artist/album','Album','matched',CURRENT_TIMESTAMP)").run(folder,work,mode==='removed-path'?null:post.id).lastInsertRowid);
      if(mode==='secondary') {
        const primary = Number(db.prepare("INSERT INTO archive_catalog_local_works(local_creator_folder_id,work_id,relative_path,absolute_path,folder_name,match_status,scanned_at) VALUES(?,?,'primary','root/artist/primary','Primary','matched',CURRENT_TIMESTAMP)").run(folder,work).lastInsertRowid);
        db.prepare('UPDATE archive_catalog_works SET primary_local_work_id=? WHERE id=?').run(primary,work);
      } else {
        db.prepare("INSERT INTO removal_operations(operation_id,kind,target_id,mode,state,payload_json,created_at,updated_at) VALUES('test','work',?,'trash','completed','{}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").run(work);
        db.prepare("INSERT INTO work_removals(work_id,state,operation_id,snapshot_json,created_at) VALUES(?,'trashed','test','{}',CURRENT_TIMESTAMP)").run(work);
        if(mode==='removed-path') db.prepare('INSERT INTO work_removal_paths(work_id,local_work_id,absolute_path,relative_path) VALUES(?,?,?,?)').run(work,local,'root/artist/album',post.source_path);
      }
      expect(imageRepository.listVisibleVideoCandidates()).toEqual([]);
      expect(imageRepository.listVisibleVideoCandidatesByIds([video.id])).toEqual([]);
      expect(galleryService.getReelByMediaId(video.id)).toBeNull();
      expect(imageRepository.countVisibleVideoCandidates()).toBe(0);
      expect(postRepository.getReelPlaybackMedia(video.id)).toBeUndefined();
      if (mode === 'secondary') expect(postRepository.getGalleryPlaybackMedia(video.id)?.id).toBe(video.id);
      else expect(postRepository.getGalleryPlaybackMedia(video.id)).toBeUndefined();
      expect(postRepository.getReelPlaybackImage(post.id)).toBeUndefined();
      expect(postRepository.getVisiblePostSummary(post.id)).toBeUndefined();
    } finally { db.exec('ROLLBACK'); }
  });

  it('does not continue an old queue after a media identity is reassigned to another post',async()=>{
    await createIndexedMedia('queue','first.mp4',1_778_200_002_000);
    const second=await createIndexedMedia('queue','second.mp4',1_778_200_001_000);
    const photo=await createIndexedMedia('queue','photo.jpg',1_778_200_000_000);
    const {postRepository}=await import('../src/db/repositories.js');
    const {databaseManager}=await import('../src/db/database.js');
    const db=databaseManager.connection;
    const page1=galleryService.getReels(1,1,'recent',7);
    const original=postRepository.findByImageId(second.id)!;
    const newOwner=postRepository.findByImageId(photo.id)!;
    db.prepare('DELETE FROM post_items WHERE post_id=?').run(original.id);
    db.prepare('DELETE FROM posts WHERE id=?').run(original.id);
    db.prepare("UPDATE posts SET post_type='carousel' WHERE id=?").run(newOwner.id);
    db.prepare('INSERT INTO post_items(post_id,image_id,position) VALUES(?,?,2)').run(newOwner.id,second.id);
    const page2=galleryService.getReels(2,1,'recent',7,{},page1.nextCursor!);
    expect(page2.items).toEqual([]);
    expect(imageRepository.listVisibleVideoCandidatesByIds([second.id])[0]).toMatchObject({postId:newOwner.id});
  });

  it('looks up a single reel by mediaId with identical shape to getReels and never falls back to postId', async () => {
    const { databaseManager } = await import('../src/db/database.js');
    const { postRepository } = await import('../src/db/repositories.js');
    const { storageService } = await import('../src/services/storage-service.js');
    const db = databaseManager.connection;

    // Reserve a post ID so standalone post.id differs from video.id.
    const fillerPhoto = await createIndexedMedia('lookup', 'photo.jpg', 1_778_400_005_000);
    const standaloneVideo = await createIndexedMedia('lookup', 'standalone.mp4', 1_778_400_004_000);
    const carouselCover = await createIndexedMedia('lookup', 'album-photo.jpg', 1_778_400_003_000);
    const carouselVideo = await createIndexedMedia('lookup', 'nested.mp4', 1_778_400_002_000);
    const trashedVideo = await createIndexedMedia('lookup', 'trashed.mp4', 1_778_400_001_000);

    const standalonePost = postRepository.findByImageId(standaloneVideo.id)!;
    // Shift post ID away from image ID to verify no postId fallback occurs.
    const shiftedPostId = standalonePost.id + 500;
    db.prepare('INSERT INTO posts(id, folder_id, source_path, post_type, caption, content_rating, sort_timestamp, is_deleted, is_trashed) SELECT ?, folder_id, source_path || \'-shifted\', post_type, caption, content_rating, sort_timestamp, is_deleted, is_trashed FROM posts WHERE id = ?').run(shiftedPostId, standalonePost.id);
    db.prepare('UPDATE post_items SET post_id = ? WHERE post_id = ?').run(shiftedPostId, standalonePost.id);
    db.prepare('DELETE FROM posts WHERE id = ?').run(standalonePost.id);

    const carouselPost = postRepository.findByImageId(carouselCover.id)!;
    const oldCarouselVideoPost = postRepository.findByImageId(carouselVideo.id)!;
    db.prepare('DELETE FROM post_items WHERE post_id = ?').run(oldCarouselVideoPost.id);
    db.prepare('DELETE FROM posts WHERE id = ?').run(oldCarouselVideoPost.id);
    db.prepare("UPDATE posts SET post_type = 'carousel' WHERE id = ?").run(carouselPost.id);
    db.prepare('INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 2)').run(carouselPost.id, carouselVideo.id);

    expect(imageRepository.moveToTrash(trashedVideo.id)).toBe(true);

    const feed = galleryService.getReels(1, 10, 'recent', 1);
    const standaloneFromFeed = feed.items.find((item) => item.mediaId === standaloneVideo.id)!;
    const carouselFromFeed = feed.items.find((item) => item.mediaId === carouselVideo.id)!;

    const standaloneSingle = galleryService.getReelByMediaId(standaloneVideo.id);
    const carouselSingle = galleryService.getReelByMediaId(carouselVideo.id);

    expect(standaloneSingle).toEqual(standaloneFromFeed);
    expect(standaloneSingle).toMatchObject({
      id: standaloneVideo.id,
      mediaId: standaloneVideo.id,
      postId: shiftedPostId,
      mediaPosition: 1,
      mediaType: 'video',
      mimeType: 'video/mp4',
      fileSize: 2048
    });
    expect(standaloneSingle?.mediaItems).toHaveLength(1);
    expect(standaloneSingle?.previewUrl).toContain(`/api/reels/media/${standaloneVideo.id}/preview?v=`);
    expect(standaloneSingle?.originalDownloadUrl).toContain(`/api/reels/media/${standaloneVideo.id}/original?v=`);

    expect(carouselSingle).toEqual(carouselFromFeed);
    expect(carouselSingle).toMatchObject({
      id: carouselVideo.id,
      mediaId: carouselVideo.id,
      postId: carouselPost.id,
      mediaPosition: 2
    });
    expect(carouselSingle?.mediaItems).toHaveLength(1);

    // Must never fall back from mediaId to postId, and must exclude photos/trashed/missing.
    expect(galleryService.getReelByMediaId(shiftedPostId)).toBeNull();
    expect(galleryService.getReelByMediaId(carouselPost.id)).toBeNull();
    expect(galleryService.getReelByMediaId(fillerPhoto.id)).toBeNull();
    expect(galleryService.getReelByMediaId(trashedVideo.id)).toBeNull();
    expect(galleryService.getReelByMediaId(999_999)).toBeNull();

    // Returns null when storage is unavailable.
    vi.spyOn(storageService, 'getState').mockReturnValue({
      libraryAvailable: false,
      reason: 'offline'
    } as ReturnType<typeof storageService.getState>);
    expect(galleryService.getReelByMediaId(standaloneVideo.id)).toBeNull();
  });

  async function createIndexedMedia(
    folderPath: string,
    filename: string,
    timestamp: number,
    overrides: {
      width?: number;
      height?: number;
      durationMs?: number | null;
    } = {}
  ): Promise<ImageRecord> {
    const folderName = path.posix.basename(folderPath);
    const folder = folderRepository.upsert({
      slug: folderPath.replaceAll('/', '-'),
      name: folderName,
      folderPath
    });
    const relativePath = `${folderPath}/${filename}`;
    const absolutePath = path.join(appConfig.galleryRoot, relativePath);
    const extension = path.extname(filename).toLowerCase();
    const mediaType = getMediaTypeFromExtension(extension);
    const thumbnailPath = getThumbnailRelativePath(relativePath);
    const previewPath = getPreviewRelativePath(relativePath, mediaType);

    return imageRepository.upsert({
      folderId: folder.id,
      filename,
      extension,
      relativePath,
      absolutePath,
      fileSize: 2_048,
      width: overrides.width ?? (mediaType === 'video' ? 1080 : 1600),
      height: overrides.height ?? (mediaType === 'video' ? 1920 : 1200),
      mediaType,
      mimeType: getMimeTypeFromExtension(extension),
      durationMs: overrides.durationMs ?? getDurationForMediaType(mediaType),
      isAnimated: false,
      fingerprint: createFingerprint(relativePath, 2_048, timestamp),
      mtimeMs: timestamp,
      firstSeenAt: new Date(timestamp).toISOString(),
      sortTimestamp: timestamp,
      takenAt: timestamp,
      takenAtSource: 'mtime',
      exifJson: '{}',
      thumbnailPath,
      previewPath
    });
  }

  function getDurationForMediaType(mediaType: MediaType): number | null {
    return mediaType === 'video' ? 18_000 : null;
  }
});
