import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getMediaTypeFromExtension,
  getPreviewRelativePath,
  getThumbnailRelativePath
} from '../src/utils/image-utils.js';
import { getRelativeGalleryPath } from '../src/utils/path-utils.js';
import { requestTestApp } from './http-test-utils.js';

type AppConfigModule = typeof import('../src/config/env.js');
type DatabaseModule = typeof import('../src/db/database.js');
type GalleryServiceModule = typeof import('../src/services/gallery-service.js');
type RepositoriesModule = typeof import('../src/db/repositories.js');
type ScannerServiceModule = typeof import('../src/services/scanner-service.js');

const generateThumbnailDerivativeMock = vi.fn();
const generateDerivativesMock = vi.fn();
const readMediaMetadataMock = vi.fn();

describe.sequential('collection summary Post / Image identity regression (M-1)', () => {
  let tempRoot = '';
  let appConfig: AppConfigModule['appConfig'];
  let databaseManager: DatabaseModule['databaseManager'];
  let galleryService: GalleryServiceModule['galleryService'];
  let scannerService: ScannerServiceModule['scannerService'];
  let collectionRepository: RepositoriesModule['collectionRepository'];
  let folderRepository: RepositoriesModule['folderRepository'];
  let imageRepository: RepositoriesModule['imageRepository'];
  let postRepository: RepositoriesModule['postRepository'];
  let maintenanceRepository: RepositoriesModule['maintenanceRepository'];
  let app: express.Application;

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-collection-post-id-'));

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATA_ROOT', path.join(tempRoot, 'data'));
    vi.stubEnv('GALLERY_ROOT', path.join(tempRoot, 'gallery'));
    vi.stubEnv('DB_DIR', path.join(tempRoot, 'db'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(tempRoot, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(tempRoot, 'previews'));
  });

  beforeEach(async () => {
    generateThumbnailDerivativeMock.mockReset();
    generateDerivativesMock.mockReset();
    readMediaMetadataMock.mockReset();

    await fs.rm(tempRoot, { recursive: true, force: true });
    await fs.mkdir(tempRoot, { recursive: true });

    vi.resetModules();
    vi.doMock('../src/services/derivative-service.js', () => ({
      generateDerivatives: generateDerivativesMock,
      generateThumbnailDerivative: generateThumbnailDerivativeMock,
      readMediaMetadata: readMediaMetadataMock
    }));

    ({ appConfig } = await import('../src/config/env.js'));
    ({ databaseManager } = await import('../src/db/database.js'));
    ({ galleryService } = await import('../src/services/gallery-service.js'));
    ({ scannerService } = await import('../src/services/scanner-service.js'));
    ({
      collectionRepository,
      folderRepository,
      imageRepository,
      postRepository,
      maintenanceRepository
    } = await import('../src/db/repositories.js'));
    app = (await import('../src/app.js')).createApp();

    await Promise.all([
      fs.mkdir(appConfig.galleryRoot, { recursive: true }),
      fs.mkdir(appConfig.thumbnailsDir, { recursive: true }),
      fs.mkdir(appConfig.previewsDir, { recursive: true })
    ]);

    readMediaMetadataMock.mockImplementation(async (absolutePath: string) => {
      const extension = path.extname(absolutePath).toLowerCase();
      const mediaType = getMediaTypeFromExtension(extension);
      const relativePath = getRelativeGalleryPath(appConfig.galleryRoot, absolutePath);

      return {
        width: mediaType === 'video' ? 1080 : 1440,
        height: mediaType === 'video' ? 1920 : 960,
        takenAt: null,
        durationMs: mediaType === 'video' ? 4_000 : null,
        mediaType,
        playbackStrategy: 'preview',
        isAnimated: false,
        thumbnailPath: getThumbnailRelativePath(relativePath),
        previewPath: getPreviewRelativePath(relativePath, mediaType),
        generatedThumbnail: true,
        generatedPreview: true
      };
    });

    generateDerivativesMock.mockImplementation(async (_sourcePath: string, relativePath: string) => {
      const extension = path.extname(relativePath).toLowerCase();
      const mediaType = getMediaTypeFromExtension(extension);

      return {
        thumbnailPath: getThumbnailRelativePath(relativePath),
        previewPath: getPreviewRelativePath(relativePath, mediaType)
      };
    });

    maintenanceRepository.resetLibraryIndex();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  function getDb() {
    return databaseManager.connection;
  }

  async function writeCarouselFiles(folderName: string, setName: string, filenames: string[]) {
    const dir = path.join(appConfig.galleryRoot, folderName, 'carousels', setName);
    await fs.mkdir(dir, { recursive: true });
    for (const filename of filenames) {
      await fs.writeFile(path.join(dir, filename), `synthetic:${folderName}/${setName}/${filename}`);
    }
  }

  async function writeSingleFiles(folderName: string, filenames: string[]) {
    const dir = path.join(appConfig.galleryRoot, folderName);
    await fs.mkdir(dir, { recursive: true });
    for (const filename of filenames) {
      await fs.writeFile(path.join(dir, filename), `synthetic:${folderName}/${filename}`);
    }
  }

  function getFirstImageIdForPost(postId: number): number {
    const row = getDb()
      .prepare('SELECT image_id FROM post_items WHERE post_id = ? AND position = 1')
      .get(postId) as { image_id: number } | undefined;
    if (!row) {
      throw new Error(`Missing position=1 post_item for post ${postId}`);
    }
    return row.image_id;
  }

  function findPostBySourceSuffix(suffix: string) {
    const post = postRepository
      .listFeed(1, 50)
      .find((entry) => entry.sourcePath.endsWith(suffix));
    if (!post) {
      throw new Error(`Expected post matching suffix ${suffix}`);
    }
    return post;
  }

  async function createDivergedSinglePost(
    folderName: string,
    filename: string,
    highImageId: number,
    timestamp: number
  ) {
    const folder = folderRepository.upsert({
      slug: folderName,
      name: folderName,
      folderPath: folderName,
      role: 'normal'
    });
    const relativePath = `${folderName}/${filename}`;
    const absolutePath = path.join(appConfig.galleryRoot, relativePath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, `synthetic:${relativePath}`);

    getDb()
      .prepare(
        `INSERT INTO images (
           id, folder_id, filename, extension, relative_path, absolute_path,
           file_size, width, height, media_type, mime_type, duration_ms, is_animated,
           checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp,
           taken_at, taken_at_source, exif_json, thumbnail_path, preview_path, playback_strategy
         ) VALUES (?, ?, ?, '.jpg', ?, ?, 2048, 1440, 960, 'image', 'image/jpeg', NULL, 0, ?, ?, ?, ?, ?, 'mtime', '{}', ?, ?, 'preview')`
      )
      .run(
        highImageId,
        folder.id,
        filename,
        relativePath,
        absolutePath,
        `fp:${relativePath}`,
        timestamp,
        new Date(timestamp).toISOString(),
        timestamp,
        timestamp,
        getThumbnailRelativePath(relativePath),
        getPreviewRelativePath(relativePath, 'image')
      );

    // Insert post via AUTOINCREMENT (posts.id stays small) while post_items points to highImageId.
    const postResult = getDb()
      .prepare(
        `INSERT INTO posts (
           folder_id, source_path, post_type, sort_timestamp, taken_at, taken_at_source
         ) VALUES (?, ?, 'single', ?, ?, 'mtime')`
      )
      .run(folder.id, relativePath, timestamp, timestamp);
    const postId = Number(postResult.lastInsertRowid);
    getDb()
      .prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, 1)')
      .run(postId, highImageId);

    return postRepository.getPostDetail(postId)!;
  }

  it('resolves exact saved Post rather than a colliding Post when images.id equals another posts.id', async () => {
    // 5 carousels cause images.id to outpace posts.id:
    // set-01 -> post 1 (images 1..4), set-02 -> post 2 (images 5..8),
    // set-03 -> post 3 (images 9..10), set-04 -> post 4 (images 11..12),
    // set-05 -> post 5 (images 13..14).
    // Thus set-02 (post.id = 2) has cover image_id = 5, which collides directly with set-05 (posts.id = 5)!
    await writeCarouselFiles('01-alpha', 'set-01', ['01.jpg', '02.jpg', '03.jpg', '04.jpg']);
    await writeCarouselFiles('01-alpha', 'set-02', ['a01.jpg', 'a02.jpg', 'a03.jpg', 'a04.jpg']);
    await writeCarouselFiles('01-alpha', 'set-03', ['b01.jpg', 'b02.jpg']);
    await writeCarouselFiles('01-alpha', 'set-04', ['c01.jpg', 'c02.jpg']);
    await writeCarouselFiles('02-beta', 'set-05', ['wrong-cover.jpg', 'wrong-02.jpg']);

    await scannerService.scanAll('manual');

    const carouselSet02 = findPostBySourceSuffix('set-02');
    const firstImageIdOfSet02 = getFirstImageIdForPost(carouselSet02.id);
    const collidingPost = postRepository.getPostDetail(firstImageIdOfSet02);

    // Guarantee the cross-post identity collision actually holds in this fixture.
    expect(firstImageIdOfSet02).not.toBe(carouselSet02.id);
    expect(collidingPost).toBeDefined();
    expect(collidingPost?.id).toBe(firstImageIdOfSet02);
    expect(collidingPost?.id).not.toBe(carouselSet02.id);
    expect(collidingPost?.folderSlug).not.toBe(carouselSet02.folderSlug);
    expect(collidingPost?.filename).toBe('wrong-02.jpg');

    galleryService.createCollection('Favorites');
    expect(galleryService.addImageToCollection('favorites', carouselSet02.id)).toMatchObject({
      imageId: carouselSet02.id,
      isSaved: true
    });

    // Repository layer projects cover_post_id & preview_post_ids while preserving backward-compatible image columns.
    const rawSummaries = collectionRepository.listSummaries();
    const rawFav = rawSummaries.find((entry) => entry.slug === 'favorites');
    expect(rawFav).toBeDefined();
    expect(rawFav?.cover_post_id).toBe(carouselSet02.id);
    expect(rawFav?.preview_post_ids).toBe(String(carouselSet02.id));
    expect(rawFav?.cover_image_id).toBe(firstImageIdOfSet02);
    expect(rawFav?.preview_image_ids).toBe(String(firstImageIdOfSet02));

    const rawMemberships = collectionRepository.listMembershipsForImage(carouselSet02.id);
    const rawFavMembership = rawMemberships.find((entry) => entry.slug === 'favorites');
    expect(rawFavMembership).toMatchObject({
      cover_post_id: carouselSet02.id,
      preview_post_ids: String(carouselSet02.id),
      cover_image_id: firstImageIdOfSet02,
      preview_image_ids: String(firstImageIdOfSet02),
      contains_post: 1,
      contains_image: 1
    });

    // Service summaries must resolve carouselSet02, NEVER collidingPost.
    const collections = galleryService.getCollections().items;
    for (const slug of ['saved', 'favorites']) {
      const summary = collections.find((entry) => entry.slug === slug);
      expect(summary?.itemCount).toBe(1);
      expect(summary?.coverImage?.id).toBe(carouselSet02.id);
      expect(summary?.coverImage?.postType).toBe('carousel');
      expect(summary?.coverImage?.itemCount).toBe(4);
      expect(summary?.coverImage?.filename).toBe('a01.jpg');
      expect(summary?.coverImage?.folderSlug).toBe(carouselSet02.folderSlug);
      expect(summary?.previewImages.map((entry) => entry.id)).toEqual([carouselSet02.id]);
    }

    const detail = galleryService.getCollectionImages('favorites', 1, 20);
    expect(detail?.collection.coverImage?.id).toBe(carouselSet02.id);
    expect(detail?.collection.previewImages.map((entry) => entry.id)).toEqual([carouselSet02.id]);
    expect(detail?.items.map((entry) => entry.id)).toEqual([carouselSet02.id]);

    const memberships = galleryService.getImageCollections(carouselSet02.id);
    expect(memberships?.isSaved).toBe(true);
    for (const slug of ['saved', 'favorites']) {
      const entry = memberships?.items.find((item) => item.slug === slug);
      expect(entry?.containsImage).toBe(true);
      expect(entry?.coverImage?.id).toBe(carouselSet02.id);
      expect(entry?.previewImages.map((item) => item.id)).toEqual([carouselSet02.id]);
    }

    // Removing from custom collection clears custom cover/previews while preserving Saved.
    galleryService.removeImageFromCollection('favorites', carouselSet02.id);
    const afterRemove = galleryService.getCollections().items;
    expect(afterRemove.find((entry) => entry.slug === 'favorites')).toMatchObject({
      itemCount: 0,
      coverImage: null,
      previewImages: []
    });
    expect(afterRemove.find((entry) => entry.slug === 'saved')?.coverImage?.id).toBe(carouselSet02.id);
  });

  it('returns non-null cover and 4 ordered previews when images.id exceeds max(posts.id) across single and carousel posts', async () => {
    // Scan a large carousel first (00-offset) so every target carousel has images.id >> max(posts.id),
    // and add two single-image posts whose images.id also far exceeds max(posts.id).
    await writeCarouselFiles(
      '00-offset',
      'bulk-01',
      Array.from({ length: 12 }, (_, idx) => `p${String(idx + 1).padStart(2, '0')}.jpg`)
    );
    await writeCarouselFiles('01-mix', 'carousel-a', ['ca01.jpg', 'ca02.jpg', 'ca03.jpg']);
    await writeCarouselFiles('01-mix', 'carousel-b', ['cb01.jpg', 'cb02.jpg']);
    await writeCarouselFiles('01-mix', 'carousel-c', ['cc01.jpg', 'cc02.jpg']);

    await scannerService.scanAll('manual');

    const carouselA = findPostBySourceSuffix('carousel-a');
    const carouselB = findPostBySourceSuffix('carousel-b');
    const carouselC = findPostBySourceSuffix('carousel-c');
    const single1 = await createDivergedSinglePost('02-singles', 's01.jpg', 500_001, 1_800_000_010_000);
    const single2 = await createDivergedSinglePost('02-singles', 's02.jpg', 500_002, 1_800_000_020_000);
    const targets = [carouselA, carouselB, carouselC, single1, single2];

    const maxPostId = Number(
      (getDb().prepare('SELECT MAX(id) AS maxId FROM posts').get() as { maxId: number }).maxId
    );
    expect(maxPostId).toBeLessThan(10);
    for (const post of targets) {
      expect(getFirstImageIdForPost(post.id)).toBeGreaterThan(maxPostId);
    }

    galleryService.createCollection('Showcase');
    for (const post of targets) {
      expect(galleryService.addImageToCollection('showcase', post.id)).toMatchObject({
        imageId: post.id,
        isSaved: true
      });
    }

    // Assign explicit non-monotonic created_at timestamps and one timestamp tie to verify
    // ORDER BY collection_items.created_at DESC, collection_items.post_id DESC LIMIT 4.
    const showcase = collectionRepository.getBySlug('showcase')!;
    const saved = collectionRepository.getBySlug('saved')!;
    const updateCreatedAt = getDb().prepare(
      'UPDATE collection_items SET created_at = ? WHERE collection_id = ? AND post_id = ?'
    );
    const higherTiePost = carouselB.id > single1.id ? carouselB : single1;
    const lowerTiePost = carouselB.id > single1.id ? single1 : carouselB;

    // Expected DESC order: single2 (t5), higherTiePost (t4), lowerTiePost (t4), carouselA (t2);
    // carouselC (t1) is the 5th item and must be excluded by LIMIT 4.
    for (const collectionId of [saved.id, showcase.id]) {
      updateCreatedAt.run('2026-06-01T00:00:01.000Z', collectionId, carouselC.id);
      updateCreatedAt.run('2026-06-01T00:00:02.000Z', collectionId, carouselA.id);
      updateCreatedAt.run('2026-06-01T00:00:04.000Z', collectionId, lowerTiePost.id);
      updateCreatedAt.run('2026-06-01T00:00:04.000Z', collectionId, higherTiePost.id);
      updateCreatedAt.run('2026-06-01T00:00:05.000Z', collectionId, single2.id);
    }

    const expectedPreviewIds = [single2.id, higherTiePost.id, lowerTiePost.id, carouselA.id];

    const showcaseSummary = galleryService.getCollections().items.find((entry) => entry.slug === 'showcase');
    expect(showcaseSummary?.itemCount).toBe(5);
    expect(showcaseSummary?.coverImage?.id).toBe(single2.id);
    expect(showcaseSummary?.coverImage?.postType).toBe('single');
    expect(showcaseSummary?.coverImage?.itemCount).toBe(1);
    expect(showcaseSummary?.previewImages).toHaveLength(4);
    expect(showcaseSummary?.previewImages.map((entry) => entry.id)).toEqual(expectedPreviewIds);
    expect(showcaseSummary?.previewImages.find((entry) => entry.id === carouselA.id)).toMatchObject({
      postType: 'carousel',
      itemCount: 3
    });
    expect(showcaseSummary?.previewImages.find((entry) => entry.id === carouselB.id)).toMatchObject({
      postType: 'carousel',
      itemCount: 2
    });

    // Verify HTTP API list, detail, and membership endpoints agree end-to-end.
    const listRes = await requestTestApp(app, 'GET', '/api/collections');
    expect(listRes.status).toBe(200);
    const apiShowcase = (
      listRes.body as {
        items: Array<{
          slug: string;
          itemCount: number;
          coverImage: { id: number } | null;
          previewImages: Array<{ id: number }>;
        }>;
      }
    ).items.find((entry) => entry.slug === 'showcase');
    expect(apiShowcase?.itemCount).toBe(5);
    expect(apiShowcase?.coverImage?.id).toBe(single2.id);
    expect(apiShowcase?.previewImages.map((entry) => entry.id)).toEqual(expectedPreviewIds);

    const detailRes = await requestTestApp(app, 'GET', '/api/collections/showcase/images?page=1&pageSize=20');
    expect(detailRes.status).toBe(200);
    const apiDetail = detailRes.body as {
      collection: { coverImage: { id: number } | null; previewImages: Array<{ id: number }> };
      items: Array<{ id: number }>;
    };
    expect(apiDetail.collection.coverImage?.id).toBe(single2.id);
    expect(apiDetail.collection.previewImages.map((entry) => entry.id)).toEqual(expectedPreviewIds);
    expect(apiDetail.items.map((entry) => entry.id)).toEqual([...expectedPreviewIds, carouselC.id]);

    const membershipRes = await requestTestApp(app, 'GET', `/api/posts/${single2.id}/collections`);
    expect(membershipRes.status).toBe(200);
    const apiMembershipShowcase = (
      membershipRes.body as {
        isSaved: boolean;
        items: Array<{
          slug: string;
          containsImage: boolean;
          coverImage: { id: number } | null;
          previewImages: Array<{ id: number }>;
        }>;
      }
    ).items.find((entry) => entry.slug === 'showcase');
    expect(apiMembershipShowcase?.containsImage).toBe(true);
    expect(apiMembershipShowcase?.coverImage?.id).toBe(single2.id);
    expect(apiMembershipShowcase?.previewImages.map((entry) => entry.id)).toEqual(expectedPreviewIds);

    const legacyMembershipRes = await requestTestApp(
      app,
      'GET',
      `/api/images/${getFirstImageIdForPost(single2.id)}/collections`
    );
    expect(legacyMembershipRes.status).toBe(200);
    const legacyMembershipShowcase = (
      legacyMembershipRes.body as {
        isSaved: boolean;
        items: Array<{
          slug: string;
          containsImage: boolean;
          coverImage: { id: number } | null;
          previewImages: Array<{ id: number }>;
        }>;
      }
    ).items.find((entry) => entry.slug === 'showcase');
    expect(legacyMembershipShowcase?.containsImage).toBe(true);
    expect(legacyMembershipShowcase?.coverImage?.id).toBe(single2.id);
    expect(legacyMembershipShowcase?.previewImages.map((entry) => entry.id)).toEqual(expectedPreviewIds);
  });

  it('excludes deleted, trashed, explicit cover.jpg, and non-primary work copies consistently from summaries and previews', async () => {
    // Use carousels after a padding carousel so visiblePost has images.id >> max(posts.id),
    // and add an explicit cover.jpg inside the normal folder.
    await writeCarouselFiles(
      '00-pad',
      'pad-01',
      Array.from({ length: 12 }, (_, idx) => `pad${idx + 1}.jpg`)
    );
    await writeCarouselFiles('01-filter', 'visible-set', ['v01.jpg', 'v02.jpg']);
    await writeCarouselFiles('01-filter', 'deleted-set', ['d01.jpg', 'd02.jpg']);
    await writeCarouselFiles('01-filter', 'trashed-set', ['t01.jpg', 't02.jpg']);
    await writeCarouselFiles('01-filter', 'primary-copy', ['p01.jpg', 'p02.jpg']);
    await writeCarouselFiles('01-filter', 'secondary-copy', ['s01.jpg', 's02.jpg']);
    await writeSingleFiles('01-filter', ['cover.jpg']);

    await scannerService.scanAll('manual');

    const visiblePost = findPostBySourceSuffix('visible-set');
    const deletedPost = findPostBySourceSuffix('deleted-set');
    const trashedPost = findPostBySourceSuffix('trashed-set');
    const primaryCopyPost = findPostBySourceSuffix('primary-copy');
    const secondaryCopyPost = findPostBySourceSuffix('secondary-copy');

    const coverImageRow = getDb()
      .prepare("SELECT id, folder_id FROM images WHERE LOWER(filename) = 'cover.jpg'")
      .get() as { id: number; folder_id: number };
    const coverPostRow = getDb()
      .prepare('SELECT post_id FROM post_items WHERE image_id = ?')
      .get(coverImageRow.id) as { post_id: number } | undefined;

    // Confirm visiblePost has images.id > max(posts.id) even after cover.jpg is scanned
    // (or verify visiblePost.id !== firstImageIdOfVisible).
    const visibleFirstImageId = getFirstImageIdForPost(visiblePost.id);
    expect(visibleFirstImageId).not.toBe(visiblePost.id);
    expect(postRepository.getPostDetail(visibleFirstImageId)).toBeUndefined();

    // Link primaryCopyPost (primary) and secondaryCopyPost (non-primary) to the same Work.
    const filterFolder = folderRepository.getByFolderPath('01-filter')!;
    getDb()
      .prepare(
        `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id)
         VALUES(1, 'SyntheticFilterCreator', 'syntheticfiltercreator', 'test', '1')`
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO archive_catalog_local_creator_folders(
           id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path,
           folder_name, match_status, match_method, is_active, scanned_at
         ) VALUES(1, 1, ?, ?, '01-filter', ?, '01-filter', 'matched', 'original', 1, '2026-06-01T00:00:00.000Z')`
      )
      .run(
        filterFolder.id,
        appConfig.galleryRoot,
        path.join(appConfig.galleryRoot, '01-filter')
      );
    getDb()
      .prepare(
        `INSERT INTO archive_catalog_works(id, creator_id, display_title)
         VALUES(1, 1, 'Synthetic Multi-Copy Work')`
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO archive_catalog_local_works(
           id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path,
           folder_name, match_status, is_active, scanned_at
         ) VALUES
           (10, 1, 1, ?, 'carousels/primary-copy', ?, 'primary-copy', 'matched', 1, '2026-06-01T00:00:00.000Z'),
           (11, 1, 1, ?, 'carousels/secondary-copy', ?, 'secondary-copy', 'matched', 1, '2026-06-01T00:00:00.000Z')`
      )
      .run(
        primaryCopyPost.id,
        path.join(appConfig.galleryRoot, '01-filter', 'carousels', 'primary-copy'),
        secondaryCopyPost.id,
        path.join(appConfig.galleryRoot, '01-filter', 'carousels', 'secondary-copy')
      );
    getDb()
      .prepare('UPDATE archive_catalog_works SET primary_local_work_id = 10 WHERE id = 1')
      .run();

    galleryService.createCollection('Filtered');
    galleryService.addImageToCollection('filtered', visiblePost.id);
    galleryService.addImageToCollection('filtered', deletedPost.id);
    galleryService.addImageToCollection('filtered', trashedPost.id);

    // Insert non-primary copy and explicit cover.jpg post with newer timestamps to prove
    // they are strictly excluded and cannot hijack coverImage / previewImages.
    const filtered = collectionRepository.getBySlug('filtered')!;
    const saved = collectionRepository.getBySlug('saved')!;
    const insertItem = getDb().prepare(
      'INSERT OR REPLACE INTO collection_items(collection_id, post_id, created_at) VALUES (?, ?, ?)'
    );
    for (const collectionId of [saved.id, filtered.id]) {
      insertItem.run(collectionId, visiblePost.id, '2026-06-01T00:00:01.000Z');
      insertItem.run(collectionId, deletedPost.id, '2026-06-01T00:00:02.000Z');
      insertItem.run(collectionId, trashedPost.id, '2026-06-01T00:00:03.000Z');
      insertItem.run(collectionId, secondaryCopyPost.id, '2026-06-01T00:00:04.000Z');
      if (coverPostRow) {
        insertItem.run(collectionId, coverPostRow.post_id, '2026-06-01T00:00:05.000Z');
      }
    }

    getDb()
      .prepare('UPDATE posts SET is_deleted = 1 WHERE id = ?')
      .run(deletedPost.id);
    imageRepository.moveToTrash(trashedPost.id);

    const rawFiltered = collectionRepository.listSummaries().find((entry) => entry.slug === 'filtered');
    expect(rawFiltered?.item_count).toBe(1);
    expect(rawFiltered?.cover_post_id).toBe(visiblePost.id);
    expect(rawFiltered?.preview_post_ids).toBe(String(visiblePost.id));

    const summary = galleryService.getCollections().items.find((entry) => entry.slug === 'filtered');
    expect(summary?.itemCount).toBe(1);
    expect(summary?.coverImage?.id).toBe(visiblePost.id);
    expect(summary?.previewImages.map((entry) => entry.id)).toEqual([visiblePost.id]);

    const detail = galleryService.getCollectionImages('filtered', 1, 20);
    expect(detail?.total).toBe(1);
    expect(detail?.collection.coverImage?.id).toBe(visiblePost.id);
    expect(detail?.collection.previewImages.map((entry) => entry.id)).toEqual([visiblePost.id]);
    expect(detail?.items.map((entry) => entry.id)).toEqual([visiblePost.id]);

    const memberships = galleryService.getImageCollections(visiblePost.id);
    const membershipFiltered = memberships?.items.find((entry) => entry.slug === 'filtered');
    expect(membershipFiltered?.itemCount).toBe(1);
    expect(membershipFiltered?.coverImage?.id).toBe(visiblePost.id);
    expect(membershipFiltered?.previewImages.map((entry) => entry.id)).toEqual([visiblePost.id]);
  });
});
