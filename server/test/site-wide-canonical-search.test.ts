import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { normalizeCreatorIdentity } from '../src/utils/creator-identity.js';
import { requestTestApp } from './http-test-utils.js';

function assertNoPreferenceKey(value: unknown): void {
  if (!value || typeof value !== 'object') {
    return;
  }

  expect(Object.hasOwn(value, 'preference')).toBe(false);
  for (const child of Object.values(value)) {
    assertNoPreferenceKey(child);
  }
}

describe.sequential('site-wide canonical creator, alias, and display_title search (W3-UX2)', () => {
  let root = '';
  let app: express.Application;
  let db: typeof import('../src/db/database.js')['databaseManager'];
  let config: typeof import('../src/config/env.js')['appConfig'];
  let repositories: typeof import('../src/db/repositories.js');

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-canonical-search-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    for (const key of ['DATA_ROOT', 'GALLERY_ROOT', 'DB_DIR', 'THUMBNAILS_DIR', 'PREVIEWS_DIR']) {
      const dir = path.join(root, key);
      await fs.mkdir(dir, { recursive: true });
      vi.stubEnv(key, dir);
    }

    vi.resetModules();
    ({ databaseManager: db } = await import('../src/db/database.js'));
    ({ appConfig: config } = await import('../src/config/env.js'));
    repositories = await import('../src/db/repositories.js');
    app = (await import('../src/app.js')).createApp();
  });

  beforeEach(async () => {
    db.close();
    await fs.rm(path.join(root, 'DB_DIR'), { recursive: true, force: true });
    await fs.mkdir(path.join(root, 'DB_DIR'), { recursive: true });

    vi.resetModules();
    ({ databaseManager: db } = await import('../src/db/database.js'));
    ({ appConfig: config } = await import('../src/config/env.js'));
    repositories = await import('../src/db/repositories.js');
    app = (await import('../src/app.js')).createApp();
    config.cosGalleryMode = true;
  });

  afterAll(async () => {
    db?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  function insertCreator(options: {
    name: string;
    seedId: string;
    preference?: 'liked' | 'kept' | null;
    rating?: 'R15' | 'R18' | null;
    aliases?: string[];
  }): number {
    const conn = db.connection;
    const row = conn.prepare(`
      INSERT INTO archive_catalog_creators (
        canonical_name, normalized_name, preference, effective_rating,
        seed_source, seed_source_creator_id
      ) VALUES (?, ?, ?, ?, 'fixture', ?)
      RETURNING id
    `).get(
      options.name,
      normalizeCreatorIdentity(options.name),
      options.preference ?? 'liked',
      options.rating ?? 'R15',
      options.seedId
    ) as { id: number };

    for (const alias of options.aliases ?? []) {
      conn.prepare(`
        INSERT INTO archive_catalog_creator_aliases (
          creator_id, alias, normalized_alias, source
        ) VALUES (?, ?, ?, 'manual')
      `).run(row.id, alias, normalizeCreatorIdentity(alias));
    }

    return row.id;
  }

  function linkFolder(options: {
    folderId: number;
    creatorId: number;
    relativePath: string;
    folderName: string;
    matchStatus?: 'matched' | 'unmatched' | 'ambiguous';
    isActive?: 0 | 1;
  }): number {
    const conn = db.connection;
    const row = conn.prepare(`
      INSERT INTO archive_catalog_local_creator_folders (
        gallery_folder_id, creator_id, root_path, relative_path, absolute_path,
        folder_name, match_status, is_active, scanned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z')
      RETURNING id
    `).get(
      options.folderId,
      options.creatorId,
      config.galleryRoot,
      options.relativePath,
      path.join(config.galleryRoot, options.relativePath),
      options.folderName,
      options.matchStatus ?? 'matched',
      options.isActive ?? 1
    ) as { id: number };

    return row.id;
  }

  function insertSinglePost(options: {
    folderId: number;
    sourcePath: string;
    filename: string;
    caption?: string | null;
    contentRating?: 'R15' | 'R18';
    sortTimestamp?: number;
  }): number {
    const conn = db.connection;
    const ts = options.sortTimestamp ?? 1000;
    const image = conn.prepare(`
      INSERT INTO images (
        folder_id, filename, extension, relative_path, absolute_path,
        file_size, width, height, media_type, mime_type,
        checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp,
        thumbnail_path, preview_path
      ) VALUES (?, ?, '.jpg', ?, ?, 1024, 800, 1200, 'image', 'image/jpeg', ?, ?, '2026-01-01', ?, 'thumb.webp', 'prev.webp')
      RETURNING id
    `).get(
      options.folderId,
      options.filename,
      `${options.sourcePath}/${options.filename}`,
      path.join(config.galleryRoot, options.sourcePath, options.filename),
      `fp-${options.sourcePath}-${options.filename}`,
      ts,
      ts
    ) as { id: number };

    const post = conn.prepare(`
      INSERT INTO posts (
        folder_id, post_type, source_path, caption, content_rating, sort_timestamp
      ) VALUES (?, 'single', ?, ?, ?, ?)
      RETURNING id
    `).get(
      options.folderId,
      options.sourcePath,
      options.caption ?? null,
      options.contentRating ?? 'R15',
      ts
    ) as { id: number };

    conn.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, 1)').run(post.id, image.id);
    return post.id;
  }

  function insertCarouselPost(options: {
    folderId: number;
    sourcePath: string;
    filenames: string[];
    caption?: string | null;
    contentRating?: 'R15' | 'R18';
    sortTimestamp?: number;
  }): number {
    const conn = db.connection;
    const ts = options.sortTimestamp ?? 1000;
    const post = conn.prepare(`
      INSERT INTO posts (
        folder_id, post_type, source_path, caption, content_rating, sort_timestamp
      ) VALUES (?, 'carousel', ?, ?, ?, ?)
      RETURNING id
    `).get(
      options.folderId,
      options.sourcePath,
      options.caption ?? null,
      options.contentRating ?? 'R15',
      ts
    ) as { id: number };

    options.filenames.forEach((filename, index) => {
      const image = conn.prepare(`
        INSERT INTO images (
          folder_id, filename, extension, relative_path, absolute_path,
          file_size, width, height, media_type, mime_type,
          checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp,
          thumbnail_path, preview_path
        ) VALUES (?, ?, '.jpg', ?, ?, 1024, 800, 1200, 'image', 'image/jpeg', ?, ?, '2026-01-01', ?, 'thumb.webp', 'prev.webp')
        RETURNING id
      `).get(
        options.folderId,
        filename,
        `${options.sourcePath}/${filename}`,
        path.join(config.galleryRoot, options.sourcePath, filename),
        `fp-${options.sourcePath}-${filename}`,
        ts,
        ts
      ) as { id: number };

      conn.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, ?)').run(post.id, image.id, index + 1);
    });

    return post.id;
  }

  function insertWorkAndLocalCopy(options: {
    creatorId: number;
    localCreatorFolderId: number;
    displayTitle: string;
    relativePath: string;
    folderName: string;
    postId?: number | null;
    identityPolicy?: 'auto' | 'manual' | 'local_only';
    matchStatus?: 'matched' | 'unmatched' | 'ambiguous';
    isActive?: 0 | 1;
  }): number {
    const conn = db.connection;
    const work = conn.prepare(`
      INSERT INTO archive_catalog_works (creator_id, display_title)
      VALUES (?, ?)
      RETURNING id
    `).get(options.creatorId, options.displayTitle) as { id: number };

    conn.prepare(`
      INSERT INTO archive_catalog_local_works (
        local_creator_folder_id, work_id, identity_policy, post_id,
        relative_path, absolute_path, folder_name, match_status, is_active, scanned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z')
    `).run(
      options.localCreatorFolderId,
      work.id,
      options.identityPolicy ?? 'auto',
      options.postId ?? null,
      options.relativePath,
      path.join(config.galleryRoot, options.relativePath),
      options.folderName,
      options.matchStatus ?? 'matched',
      options.isActive ?? 1
    );

    return work.id;
  }

  it('searches canonical creator name, aliases, normalized identity, display_title across policies, and cross-field multi-token queries in /api/feed/search', async () => {
    const folder = repositories.folderRepository.upsert({
      name: 'AlphaDir',
      slug: 'alpha-dir',
      folderPath: 'AlphaDir'
    });
    const otherFolder = repositories.folderRepository.upsert({
      name: 'UnrelatedDir',
      slug: 'unrelated-dir',
      folderPath: 'UnrelatedDir'
    });

    const creatorId = insertCreator({
      name: 'Aurora-Nova',
      seedId: 'aurora-nova',
      aliases: ['Starlight_Alias', '月光・影']
    });
    const localFolderId = linkFolder({
      folderId: folder.id,
      creatorId,
      relativePath: 'AlphaDir',
      folderName: 'AlphaDir'
    });

    const postAuto = insertSinglePost({
      folderId: folder.id,
      sourcePath: 'AlphaDir/Set01',
      filename: '01-a.jpg',
      sortTimestamp: 4000
    });
    const postManual = insertSinglePost({
      folderId: folder.id,
      sourcePath: 'AlphaDir/Set02',
      filename: '01-b.jpg',
      sortTimestamp: 3000
    });
    const postLocalOnly = insertSinglePost({
      folderId: folder.id,
      sourcePath: 'AlphaDir/Set03',
      filename: '01-c.jpg',
      sortTimestamp: 2000
    });
    const postCarousel = insertCarouselPost({
      folderId: folder.id,
      sourcePath: 'AlphaDir/Set04',
      filenames: ['01-cover.jpg', '02-spotlight.jpg', '03-encore.jpg'],
      sortTimestamp: 1000
    });
    insertSinglePost({
      folderId: otherFolder.id,
      sourcePath: 'UnrelatedDir/Other01',
      filename: 'other.jpg',
      sortTimestamp: 5000
    });

    insertWorkAndLocalCopy({
      creatorId,
      localCreatorFolderId: localFolderId,
      displayTitle: 'Midnight Conservatory',
      relativePath: 'Set01',
      folderName: 'Set01',
      postId: postAuto,
      identityPolicy: 'auto'
    });
    insertWorkAndLocalCopy({
      creatorId,
      localCreatorFolderId: localFolderId,
      displayTitle: 'Lantern Pavilion',
      relativePath: 'Set02',
      folderName: 'Set02',
      postId: postManual,
      identityPolicy: 'manual'
    });
    insertWorkAndLocalCopy({
      creatorId,
      localCreatorFolderId: localFolderId,
      displayTitle: 'Crimson Courtyard',
      relativePath: 'Set03',
      folderName: 'Set03',
      postId: postLocalOnly,
      identityPolicy: 'local_only'
    });
    insertWorkAndLocalCopy({
      creatorId,
      localCreatorFolderId: localFolderId,
      displayTitle: 'Velvet Stage',
      relativePath: 'Set04',
      folderName: 'Set04',
      postId: postCarousel,
      identityPolicy: 'auto'
    });

    const expectedAlphaIds = [postAuto, postManual, postLocalOnly, postCarousel];
    for (const query of ['Aurora-Nova', 'auroranova', 'Aurora Nova', 'Starlight_Alias', '@starlight-alias', '月光影']) {
      const response = await requestTestApp(app, 'GET', `/api/feed/search?q=${encodeURIComponent(query)}&page=1&limit=20`);
      expect(response.status, query).toBe(200);
      expect(response.body.total, query).toBe(4);
      expect(response.body.items.map((item: { id: number }) => item.id), query).toEqual(expectedAlphaIds);
      assertNoPreferenceKey(response.body);
    }

    // display_title matches across auto, manual, and local_only policies
    expect((await requestTestApp(app, 'GET', '/api/feed/search?q=Midnight%20Conservatory')).body.items.map((i: { id: number }) => i.id))
      .toEqual([postAuto]);
    expect((await requestTestApp(app, 'GET', '/api/feed/search?q=Lantern%20Pavilion')).body.items.map((i: { id: number }) => i.id))
      .toEqual([postManual]);
    expect((await requestTestApp(app, 'GET', '/api/feed/search?q=Crimson%20Courtyard')).body.items.map((i: { id: number }) => i.id))
      .toEqual([postLocalOnly]);

    // Cross-field multi-token queries (alias + display_title, alias + non-representative slide filename)
    const aliasAndTitle = await requestTestApp(app, 'GET', '/api/feed/search?q=starlightalias%20conservatory');
    expect(aliasAndTitle.body.total).toBe(1);
    expect(aliasAndTitle.body.items.map((i: { id: number }) => i.id)).toEqual([postAuto]);

    const aliasAndSlide = await requestTestApp(app, 'GET', '/api/feed/search?q=starlightalias%20spotlight');
    expect(aliasAndSlide.body.total).toBe(1);
    expect(aliasAndSlide.body.items.map((i: { id: number }) => i.id)).toEqual([postCarousel]);
    expect(aliasAndSlide.body.items[0]).toMatchObject({
      id: postCarousel,
      filename: '01-cover.jpg',
      postType: 'carousel',
      itemCount: 3,
      mediaCount: 3,
      imageCount: 3,
      videoCount: 0,
      hasVideo: false,
      mediaItems: [],
      matchedMediaIndex: 2
    });
    const openedCarousel = await requestTestApp(app, 'GET', `/api/posts/${postCarousel}`);
    expect(openedCarousel.status).toBe(200);
    expect(openedCarousel.body.mediaItems).toHaveLength(3);
    expect(aliasAndSlide.body.items[0].matchedMediaId).toBe(openedCarousel.body.mediaItems[1].imageId);

    // Post-level-only matches (creator/alias/title) do NOT attach matchedMediaId/matchedMediaIndex
    expect(aliasAndTitle.body.items[0].matchedMediaId).toBeUndefined();
    expect(aliasAndTitle.body.items[0].matchedMediaIndex).toBeUndefined();
    const titleOnlyCarousel = await requestTestApp(app, 'GET', '/api/feed/search?q=Velvet%20Stage');
    expect(titleOnlyCarousel.body.items.map((i: { id: number }) => i.id)).toEqual([postCarousel]);
    expect(titleOnlyCarousel.body.items[0].matchedMediaId).toBeUndefined();
    expect(titleOnlyCarousel.body.items[0].matchedMediaIndex).toBeUndefined();

    // Punctuation-only tokens whose normalizeCreatorIdentity() === '' must never match unrelated posts
    for (const emptyIdentityQuery of ['---', '@@@', '...', '·']) {
      const response = await requestTestApp(app, 'GET', `/api/feed/search?q=${encodeURIComponent(emptyIdentityQuery)}`);
      expect(response.status, emptyIdentityQuery).toBe(200);
      expect(response.body.total, emptyIdentityQuery).toBe(0);
      expect(response.body.items, emptyIdentityQuery).toEqual([]);
    }
  });

  it('supports legacy post_id IS NULL local works while failing closed on ambiguous works, work_removals, and inactive copies', async () => {
    const folder = repositories.folderRepository.upsert({
      name: 'LegacyDir',
      slug: 'legacy-dir',
      folderPath: 'LegacyDir'
    });
    const creatorId = insertCreator({
      name: 'Solstice',
      seedId: 'solstice'
    });
    const localFolderId = linkFolder({
      folderId: folder.id,
      creatorId,
      relativePath: 'LegacyDir\\',
      folderName: 'LegacyDir'
    });

    const postLegacy = insertSinglePost({
      folderId: folder.id,
      sourcePath: 'LegacyDir/NO.001 Legacy',
      filename: '01.jpg',
      sortTimestamp: 4000
    });
    const postAmbiguous = insertSinglePost({
      folderId: folder.id,
      sourcePath: 'LegacyDir/NO.002 Ambiguous',
      filename: '01.jpg',
      sortTimestamp: 3000
    });
    const postRemoved = insertSinglePost({
      folderId: folder.id,
      sourcePath: 'LegacyDir/NO.003 Removed',
      filename: '01.jpg',
      sortTimestamp: 2000
    });
    const postInactive = insertSinglePost({
      folderId: folder.id,
      sourcePath: 'LegacyDir/NO.004 Inactive',
      filename: '01.jpg',
      sortTimestamp: 1000
    });

    // Legacy matched copy (post_id IS NULL, Windows backslash normalized)
    insertWorkAndLocalCopy({
      creatorId,
      localCreatorFolderId: localFolderId,
      displayTitle: 'Vintage Herbarium',
      relativePath: '\\NO.001 Legacy',
      folderName: 'NO.001 Legacy',
      postId: null,
      matchStatus: 'matched',
      isActive: 1
    });

    // Two distinct active works resolving to the exact same posts.source_path -> fail closed
    insertWorkAndLocalCopy({
      creatorId,
      localCreatorFolderId: localFolderId,
      displayTitle: 'Ambiguous Alpha Secret',
      relativePath: 'NO.002 Ambiguous',
      folderName: 'NO.002 Ambiguous',
      postId: null,
      matchStatus: 'matched',
      isActive: 1
    });
    insertWorkAndLocalCopy({
      creatorId,
      localCreatorFolderId: localFolderId,
      displayTitle: 'Ambiguous Beta Secret',
      relativePath: '/NO.002 Ambiguous',
      folderName: 'NO.002 Ambiguous',
      postId: null,
      matchStatus: 'matched',
      isActive: 1
    });

    // Removed work recorded in work_removals -> must not match display_title
    const removedWorkId = insertWorkAndLocalCopy({
      creatorId,
      localCreatorFolderId: localFolderId,
      displayTitle: 'Removed Blossom',
      relativePath: 'NO.003 Removed',
      folderName: 'NO.003 Removed',
      postId: postRemoved,
      matchStatus: 'matched',
      isActive: 1
    });
    db.connection.prepare(`
      INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at)
      VALUES ('op-1', 'work', ?, 'trash', 'completed', '{}', '2026-01-01', '2026-01-01')
    `).run(removedWorkId);
    db.connection.prepare(`
      INSERT INTO work_removals (work_id, state, operation_id, snapshot_json, created_at)
      VALUES (?, 'trashed', 'op-1', '{}', '2026-01-01')
    `).run(removedWorkId);

    // Inactive local copy -> must not match display_title
    insertWorkAndLocalCopy({
      creatorId,
      localCreatorFolderId: localFolderId,
      displayTitle: 'Inactive Shadow',
      relativePath: 'NO.004 Inactive',
      folderName: 'NO.004 Inactive',
      postId: postInactive,
      matchStatus: 'matched',
      isActive: 0
    });

    expect(postAmbiguous).toBeGreaterThan(0);

    for (const endpoint of ['/api/feed/search', '/api/cos-gallery/works']) {
      const legacyRes = await requestTestApp(app, 'GET', `${endpoint}?q=Vintage%20Herbarium`);
      expect(legacyRes.status, endpoint).toBe(200);
      expect(legacyRes.body.total, endpoint).toBe(1);
      expect(legacyRes.body.items.map((i: { id: number }) => i.id), endpoint).toEqual([postLegacy]);

      for (const blockedQuery of ['Ambiguous Alpha Secret', 'Ambiguous Beta Secret', 'Removed Blossom', 'Inactive Shadow']) {
        const res = await requestTestApp(app, 'GET', `${endpoint}?q=${encodeURIComponent(blockedQuery)}`);
        expect(res.status, `${endpoint}:${blockedQuery}`).toBe(200);
        expect(res.body.total, `${endpoint}:${blockedQuery}`).toBe(0);
      }
    }
  });

  it('fails closed on ambiguous folder owners and ranks display_title > canonical_name > alias > folder_name', async () => {
    const sharedFolder = repositories.folderRepository.upsert({
      name: 'DamagedFolder',
      slug: 'damaged-folder',
      folderPath: 'DamagedFolder'
    });
    const creatorOne = insertCreator({ name: 'Competing One', seedId: 'comp-1', aliases: ['CompAliasOne'] });
    const creatorTwo = insertCreator({ name: 'Competing Two', seedId: 'comp-2', aliases: ['CompAliasTwo'] });

    // Simulate damaged legacy index with two competing active matched creators for one physical folder
    db.connection.exec('DROP INDEX idx_catalog_folder_gallery_active');
    const localOne = linkFolder({
      folderId: sharedFolder.id,
      creatorId: creatorOne,
      relativePath: 'DamagedFolder/a',
      folderName: 'DamagedFolder'
    });
    linkFolder({
      folderId: sharedFolder.id,
      creatorId: creatorTwo,
      relativePath: 'DamagedFolder/b',
      folderName: 'DamagedFolder'
    });
    const damagedPost = insertSinglePost({
      folderId: sharedFolder.id,
      sourcePath: 'DamagedFolder/Work01',
      filename: '01.jpg',
      sortTimestamp: 1000
    });
    insertWorkAndLocalCopy({
      creatorId: creatorOne,
      localCreatorFolderId: localOne,
      displayTitle: 'Damaged Work Title',
      relativePath: 'Work01',
      folderName: 'Work01',
      postId: damagedPost
    });

    for (const query of ['Competing One', 'CompAliasOne', 'Competing Two', 'CompAliasTwo', 'Damaged Work Title']) {
      expect((await requestTestApp(app, 'GET', `/api/feed/search?q=${encodeURIComponent(query)}`)).body.total, query).toBe(0);
      expect((await requestTestApp(app, 'GET', `/api/cos-gallery/works?q=${encodeURIComponent(query)}`)).body.total, query).toBe(0);
    }

    // Verify ranking order for equal timestamps: display_title > canonical_name > alias > folder_name
    const folderDisplay = repositories.folderRepository.upsert({ name: 'RankDirA', slug: 'rank-dir-a', folderPath: 'RankDirA' });
    const folderCanonical = repositories.folderRepository.upsert({ name: 'RankDirB', slug: 'rank-dir-b', folderPath: 'RankDirB' });
    const folderAlias = repositories.folderRepository.upsert({ name: 'RankDirC', slug: 'rank-dir-c', folderPath: 'RankDirC' });
    const folderNameOnly = repositories.folderRepository.upsert({ name: 'Nebula', slug: 'rank-dir-d', folderPath: 'RankDirD' });

    const creatorA = insertCreator({ name: 'CreatorA', seedId: 'rank-a' });
    const creatorB = insertCreator({ name: 'Nebula', seedId: 'rank-b' });
    const creatorC = insertCreator({ name: 'CreatorC', seedId: 'rank-c', aliases: ['Nebula'] });

    const localA = linkFolder({ folderId: folderDisplay.id, creatorId: creatorA, relativePath: 'RankDirA', folderName: 'RankDirA' });
    linkFolder({ folderId: folderCanonical.id, creatorId: creatorB, relativePath: 'RankDirB', folderName: 'RankDirB' });
    linkFolder({ folderId: folderAlias.id, creatorId: creatorC, relativePath: 'RankDirC', folderName: 'RankDirC' });

    // Create in reverse ID order so tie-breakers would favor lower-tier posts if rank were equal
    const postFolderName = insertSinglePost({ folderId: folderNameOnly.id, sourcePath: 'RankDirD/Set', filename: '01.jpg', sortTimestamp: 5000 });
    const postAlias = insertSinglePost({ folderId: folderAlias.id, sourcePath: 'RankDirC/Set', filename: '01.jpg', sortTimestamp: 5000 });
    const postCanonical = insertSinglePost({ folderId: folderCanonical.id, sourcePath: 'RankDirB/Set', filename: '01.jpg', sortTimestamp: 5000 });
    const postDisplayTitle = insertSinglePost({ folderId: folderDisplay.id, sourcePath: 'RankDirA/Set', filename: '01.jpg', sortTimestamp: 5000 });

    insertWorkAndLocalCopy({
      creatorId: creatorA,
      localCreatorFolderId: localA,
      displayTitle: 'Nebula',
      relativePath: 'Set',
      folderName: 'Set',
      postId: postDisplayTitle
    });

    const ranked = await requestTestApp(app, 'GET', '/api/feed/search?q=nebula&page=1&limit=10');
    expect(ranked.status).toBe(200);
    expect(ranked.body.items.map((item: { id: number }) => item.id)).toEqual([
      postDisplayTitle,
      postCanonical,
      postAlias,
      postFolderName
    ]);
  });

  it('supports canonical creator, alias, display_title, cross-field queries, and contentRating filter in /api/cos-gallery/works', async () => {
    const folder = repositories.folderRepository.upsert({
      name: 'WorkFolder',
      slug: 'work-folder',
      folderPath: 'WorkFolder'
    });
    const creatorId = insertCreator({
      name: 'Lyra-Celeste',
      seedId: 'lyra',
      aliases: ['Silver_Comet']
    });
    const localFolderId = linkFolder({
      folderId: folder.id,
      creatorId,
      relativePath: 'WorkFolder',
      folderName: 'WorkFolder'
    });

    const postR15 = insertSinglePost({
      folderId: folder.id,
      sourcePath: 'WorkFolder/No001',
      filename: '01.jpg',
      contentRating: 'R15',
      sortTimestamp: 1000
    });
    const postR18 = insertSinglePost({
      folderId: folder.id,
      sourcePath: 'WorkFolder/No002',
      filename: '01.jpg',
      contentRating: 'R18',
      sortTimestamp: 2000
    });

    insertWorkAndLocalCopy({
      creatorId,
      localCreatorFolderId: localFolderId,
      displayTitle: 'Summer Courtyard',
      relativePath: 'No001',
      folderName: 'No001',
      postId: postR15
    });
    insertWorkAndLocalCopy({
      creatorId,
      localCreatorFolderId: localFolderId,
      displayTitle: 'Winter Ballroom',
      relativePath: 'No002',
      folderName: 'No002',
      postId: postR18
    });

    // Preserves sort_timestamp DESC, id DESC ordering across creator/alias match
    const byCreator = await requestTestApp(app, 'GET', '/api/cos-gallery/works?q=lyraceleste');
    expect(byCreator.status).toBe(200);
    expect(byCreator.body.total).toBe(2);
    expect(byCreator.body.items.map((item: { id: number }) => item.id)).toEqual([postR18, postR15]);
    assertNoPreferenceKey(byCreator.body);

    // Combined with contentRating filter
    const r18Alias = await requestTestApp(app, 'GET', '/api/cos-gallery/works?q=silvercomet&contentRating=R18');
    expect(r18Alias.status).toBe(200);
    expect(r18Alias.body.total).toBe(1);
    expect(r18Alias.body.items.map((item: { id: number }) => item.id)).toEqual([postR18]);

    // Cross-field multi-token query (alias + display_title) + R15
    const crossField = await requestTestApp(app, 'GET', '/api/cos-gallery/works?q=Silver_Comet%20Courtyard&contentRating=R15');
    expect(crossField.status).toBe(200);
    expect(crossField.body.total).toBe(1);
    expect(crossField.body.items.map((item: { id: number }) => item.id)).toEqual([postR15]);
  });

  it('exposes canonicalCreatorName and creatorAliases on /api/folders and /api/folders/:slug without preference leaks and fails closed', async () => {
    const linkedFolder = repositories.folderRepository.upsert({
      name: 'PhysicalAlpha',
      slug: 'physical-alpha',
      folderPath: 'PhysicalAlpha'
    });
    const unlinkedFolder = repositories.folderRepository.upsert({
      name: 'PhysicalUnlinked',
      slug: 'physical-unlinked',
      folderPath: 'PhysicalUnlinked'
    });
    const ambiguousFolder = repositories.folderRepository.upsert({
      name: 'PhysicalAmbiguous',
      slug: 'physical-ambiguous',
      folderPath: 'PhysicalAmbiguous'
    });

    insertSinglePost({ folderId: linkedFolder.id, sourcePath: 'PhysicalAlpha/Set1', filename: '01.jpg', sortTimestamp: 3000 });
    insertSinglePost({ folderId: unlinkedFolder.id, sourcePath: 'PhysicalUnlinked/Set1', filename: '01.jpg', sortTimestamp: 2000 });
    insertSinglePost({ folderId: ambiguousFolder.id, sourcePath: 'PhysicalAmbiguous/Set1', filename: '01.jpg', sortTimestamp: 1000 });

    const creatorMain = insertCreator({
      name: 'Aurora-Nova',
      seedId: 'folder-main',
      preference: 'liked',
      aliases: ['Starlight_Alias', '月光・影']
    });
    const creatorComp = insertCreator({
      name: 'Second Creator',
      seedId: 'folder-comp',
      preference: 'kept',
      aliases: ['SecondAlias']
    });

    linkFolder({ folderId: linkedFolder.id, creatorId: creatorMain, relativePath: 'PhysicalAlpha', folderName: 'PhysicalAlpha' });
    db.connection.exec('DROP INDEX idx_catalog_folder_gallery_active');
    linkFolder({ folderId: ambiguousFolder.id, creatorId: creatorMain, relativePath: 'PhysicalAmbiguous/a', folderName: 'PhysicalAmbiguous' });
    linkFolder({ folderId: ambiguousFolder.id, creatorId: creatorComp, relativePath: 'PhysicalAmbiguous/b', folderName: 'PhysicalAmbiguous' });

    const listRes = await requestTestApp(app, 'GET', '/api/folders');
    expect(listRes.status).toBe(200);
    assertNoPreferenceKey(listRes.body);

    const bySlug = new Map<string, Record<string, unknown>>(
      listRes.body.items.map((item: Record<string, unknown>) => [String(item.slug), item])
    );
    expect(bySlug.get('physical-alpha')).toMatchObject({
      canonicalCreatorId: creatorMain,
      canonicalCreatorName: 'Aurora-Nova',
      creatorAliases: ['Starlight_Alias', '月光・影']
    });
    expect(bySlug.get('physical-unlinked')).toMatchObject({
      canonicalCreatorId: null,
      canonicalCreatorName: null,
      creatorAliases: []
    });
    expect(bySlug.get('physical-ambiguous')).toMatchObject({
      canonicalCreatorId: null,
      canonicalCreatorName: null,
      creatorAliases: []
    });

    const singleRes = await requestTestApp(app, 'GET', '/api/folders/physical-alpha');
    expect(singleRes.status).toBe(200);
    assertNoPreferenceKey(singleRes.body);
    expect(singleRes.body).toMatchObject({
      canonicalCreatorId: creatorMain,
      canonicalCreatorName: 'Aurora-Nova',
      creatorAliases: ['Starlight_Alias', '月光・影']
    });

    const singleAmbiguous = await requestTestApp(app, 'GET', '/api/folders/physical-ambiguous');
    expect(singleAmbiguous.status).toBe(200);
    expect(singleAmbiguous.body).toMatchObject({
      canonicalCreatorId: null,
      canonicalCreatorName: null,
      creatorAliases: []
    });

    // When cosGalleryMode is disabled, folder DTOs keep canonical creator fields empty
    config.cosGalleryMode = false;
    const disabledList = await requestTestApp(app, 'GET', '/api/folders');
    expect(disabledList.status).toBe(200);
    const disabledAlpha = disabledList.body.items.find((item: { slug: string }) => item.slug === 'physical-alpha');
    expect(disabledAlpha).toMatchObject({
      canonicalCreatorId: null,
      canonicalCreatorName: null,
      creatorAliases: []
    });
  });

  it('attaches deterministic matchedMediaId and 1-based matchedMediaIndex for multi-media member hits while guarding trashed/deleted members and post-level hits', async () => {
    const folder = repositories.folderRepository.upsert({
      name: 'StageVault',
      slug: 'stage-vault',
      folderPath: 'StageVault'
    });
    const creatorId = insertCreator({
      name: 'Lyra-Bloom',
      seedId: 'lyra-bloom',
      aliases: ['Moonlit_Lyra']
    });
    const localFolderId = linkFolder({
      folderId: folder.id,
      creatorId,
      relativePath: 'StageVault',
      folderName: 'StageVault'
    });

    const singlePost = insertSinglePost({
      folderId: folder.id,
      sourcePath: 'StageVault/Solo01',
      filename: 'solo-unique-frame.jpg',
      sortTimestamp: 4000
    });
    const carouselPost = insertCarouselPost({
      folderId: folder.id,
      sourcePath: 'StageVault/Set99',
      filenames: ['01-cover.jpg', '02-lantern-alpha.jpg', '03-lantern-beta.jpg', '04-Set99-bonus.jpg'],
      sortTimestamp: 3000
    });

    insertWorkAndLocalCopy({
      creatorId,
      localCreatorFolderId: localFolderId,
      displayTitle: 'Garden Symphony',
      relativePath: 'Set99',
      folderName: 'Set99',
      postId: carouselPost,
      identityPolicy: 'auto'
    });

    const slideRows = db.connection
      .prepare(
        `SELECT pi.position, pi.image_id AS imageId, i.filename
         FROM post_items pi
         JOIN images i ON i.id = pi.image_id
         WHERE pi.post_id = ?
         ORDER BY pi.position ASC`
      )
      .all(carouselPost) as Array<{ position: number; imageId: number; filename: string }>;
    expect(slideRows).toHaveLength(4);
    const [slide1, slide2, slide3, slide4] = slideRows;

    // Attach EXIF metadata to slide 2 and slide 3 (same camera, different lenses)
    db.connection
      .prepare(`UPDATE images SET exif_json = ? WHERE id = ?`)
      .run(JSON.stringify({ cameraMake: 'Fujifilm', cameraModel: 'GFX100', lensModel: 'GF80mm' }), slide2!.imageId);
    db.connection
      .prepare(`UPDATE images SET exif_json = ? WHERE id = ?`)
      .run(JSON.stringify({ cameraMake: 'Fujifilm', cameraModel: 'GFX100', lensModel: 'GF110mm' }), slide3!.imageId);

    // 1. Single-media post filename hit does NOT attach matchedMediaId / matchedMediaIndex
    const singleHit = await requestTestApp(app, 'GET', '/api/feed/search?q=solo-unique-frame');
    expect(singleHit.status).toBe(200);
    expect(singleHit.body.total).toBe(1);
    expect(singleHit.body.items[0].id).toBe(singlePost);
    expect(singleHit.body.items[0].matchedMediaId).toBeUndefined();
    expect(singleHit.body.items[0].matchedMediaIndex).toBeUndefined();

    // 2. Post-level matches (title / creator / source_path even when a non-cover filename shares the folder token) open cover with no badge
    for (const postLevelQuery of ['Garden Symphony', 'Lyra-Bloom', 'Moonlit_Lyra', 'StageVault', 'Set99']) {
      const res = await requestTestApp(app, 'GET', `/api/feed/search?q=${encodeURIComponent(postLevelQuery)}`);
      expect(res.status, postLevelQuery).toBe(200);
      const item = res.body.items.find((entry: { id: number }) => entry.id === carouselPost);
      expect(item, postLevelQuery).toBeDefined();
      expect(item.filename, postLevelQuery).toBe('01-cover.jpg');
      expect(item.matchedMediaId, postLevelQuery).toBeUndefined();
      expect(item.matchedMediaIndex, postLevelQuery).toBeUndefined();
    }

    // 3. Multiple matching members -> deterministic first visible member (slide 2 over slide 3), cover & dedup preserved
    const multiFilenameHit = await requestTestApp(app, 'GET', '/api/feed/search?q=lantern');
    expect(multiFilenameHit.status).toBe(200);
    expect(multiFilenameHit.body.total).toBe(1);
    expect(multiFilenameHit.body.items[0]).toMatchObject({
      id: carouselPost,
      filename: '01-cover.jpg',
      itemCount: 4,
      mediaCount: 4,
      imageCount: 4,
      videoCount: 0,
      hasVideo: false,
      mediaItems: [],
      matchedMediaId: slide2!.imageId,
      matchedMediaIndex: 2
    });

    // 4. Specific third member filename hit -> matchedMediaIndex = 3
    const thirdSlideHit = await requestTestApp(app, 'GET', '/api/feed/search?q=lantern-beta');
    expect(thirdSlideHit.status).toBe(200);
    expect(thirdSlideHit.body.items[0]).toMatchObject({
      id: carouselPost,
      filename: '01-cover.jpg',
      matchedMediaId: slide3!.imageId,
      matchedMediaIndex: 3
    });

    // 5. EXIF member hit: multi-member camera picks first visible (slide 2), lens-specific picks slide 3
    const cameraHit = await requestTestApp(app, 'GET', '/api/feed/search?q=Fujifilm');
    expect(cameraHit.status).toBe(200);
    expect(cameraHit.body.items[0]).toMatchObject({
      id: carouselPost,
      matchedMediaId: slide2!.imageId,
      matchedMediaIndex: 2
    });

    const lensHit = await requestTestApp(app, 'GET', '/api/feed/search?q=Fujifilm%20GF110mm');
    expect(lensHit.status).toBe(200);
    expect(lensHit.body.items[0]).toMatchObject({
      id: carouselPost,
      matchedMediaId: slide3!.imageId,
      matchedMediaIndex: 3
    });

    // 6. Trashing slide 2 (removing from post_items and reindexing remaining slides) re-indexes slide 3 to ordinal 2
    // and ensures the trashed member is never matched or emitted.
    db.connection.prepare('UPDATE images SET is_deleted = 1, is_trashed = 1 WHERE id = ?').run(slide2!.imageId);
    db.connection.prepare('DELETE FROM post_items WHERE post_id = ? AND image_id = ?').run(carouselPost, slide2!.imageId);
    db.connection.prepare('UPDATE post_items SET position = 2 WHERE post_id = ? AND image_id = ?').run(carouselPost, slide3!.imageId);
    db.connection.prepare('UPDATE post_items SET position = 3 WHERE post_id = ? AND image_id = ?').run(carouselPost, slide4!.imageId);

    const trashedOnlyHit = await requestTestApp(app, 'GET', '/api/feed/search?q=lantern-alpha');
    expect(trashedOnlyHit.status).toBe(200);
    expect(trashedOnlyHit.body.total).toBe(0);
    expect(trashedOnlyHit.body.items).toEqual([]);

    const reindexedHit = await requestTestApp(app, 'GET', '/api/feed/search?q=lantern');
    expect(reindexedHit.status).toBe(200);
    expect(reindexedHit.body.total).toBe(1);
    expect(reindexedHit.body.items[0]).toMatchObject({
      id: carouselPost,
      filename: '01-cover.jpg',
      itemCount: 3,
      mediaCount: 3,
      imageCount: 3,
      videoCount: 0,
      hasVideo: false,
      mediaItems: [],
      matchedMediaId: slide3!.imageId,
      matchedMediaIndex: 2
    });

    // 7. Even if a member row has active media_trash_entries while still linked in post_items,
    // search never emits that trashed member's imageId and falls back cleanly.
    db.connection
      .prepare(
        `INSERT INTO media_trash_entries (
          image_id, post_id, original_position, original_post_type,
          original_order_json, original_file_identity, trashed_at, active
        ) VALUES (?, ?, 2, 'carousel', ?, '{}', '2026-01-01T00:00:00.000Z', 1)`
      )
      .run(slide3!.imageId, carouselPost, JSON.stringify([slide1!.imageId, slide3!.imageId, slide4!.imageId]));

    const guardedTrashHit = await requestTestApp(app, 'GET', '/api/feed/search?q=lantern-beta');
    expect(guardedTrashHit.status).toBe(200);
    if (guardedTrashHit.body.items.length > 0) {
      expect(guardedTrashHit.body.items[0].matchedMediaId).toBeUndefined();
      expect(guardedTrashHit.body.items[0].matchedMediaIndex).toBeUndefined();
    }
  });

  it('reads explicit titles without collecting sibling paths while preserving mixed legacy ambiguity', async () => {
    const { searchVisiblePostMatches } = await import('../src/db/media-search.js');
    const folder = repositories.folderRepository.upsert({ name: 'Museum', slug: 'museum', folderPath: 'Museum' });
    const creatorId = insertCreator({ name: 'North', seedId: 'north' });
    const localCreatorFolderId = linkFolder({ folderId: folder.id, creatorId, relativePath: 'Museum', folderName: 'Museum' });
    const addPost = (name: string, caption: string) => insertSinglePost({
      folderId: folder.id, sourcePath: 'Museum/' + name, caption, filename: 'frame.jpg'
    });
    const addCopy = (relativePath: string, postId: number | null, isActive: 0 | 1 = 1) => insertWorkAndLocalCopy({
      creatorId, localCreatorFolderId, relativePath, folderName: relativePath, postId, displayTitle: 'Jasper', isActive
    });
    const direct = addPost('A', 'Copper');
    addCopy('A', direct);
    const read = (term: string) => searchVisiblePostMatches(term, {
      database: db.connection, visiblePostWhereSql: repositories.VISIBLE_POST_WHERE_SQL
    });
    const spy = vi.spyOn(db.connection, 'prepare');
    try {
      expect(read('copper jasper').map(x => x.postId)).toEqual([direct]);
      expect.soft(spy.mock.calls.some(([sql]) => sql.includes('copy.relative_path AS copyRelativePath'))).toBe(false);
    } finally {
      spy.mockRestore();
    }

    const legacy = addPost('B', 'Jasper');
    const blocked = addPost('C', 'Jasper');
    const ambiguous = addPost('D', 'Jasper');
    const foreign = addPost('F', 'Jasper');
    const otherCreator = insertCreator({ name: 'West', seedId: 'west' });
    insertWorkAndLocalCopy({
      creatorId: otherCreator, localCreatorFolderId, relativePath: 'F', folderName: 'F', postId: foreign, displayTitle: 'Jasper'
    });
    addCopy('B', null);
    addCopy('C', null);
    // Even an inactive explicit link rules out interpreting the path as a legacy copy.
    addCopy('Old', blocked, 0);
    addCopy('D', null);
    // An active copy bound to another post still competes for the same normalized path.
    addCopy('/D', addPost('E', ''));
    const ranked = new Map(read('jasper').map(row => [row.postId, row.searchRank]));
    expect(ranked.get(direct)).toBe(270);
    expect(ranked.get(legacy)).toBe(540);
    expect(ranked.get(blocked)).toBe(270);
    expect(ranked.get(ambiguous)).toBe(270);
    expect(ranked.get(foreign)).toBe(270);
  });

  function seedSearchPages() {
    const { id: folderId } = repositories.folderRepository.upsert({ name: 'Lens', slug: 'lens', folderPath: 'Lens' });
    return [1, 2, 3, 4].map(i => insertCarouselPost({
      folderId, sourcePath: 'Lens/Set-' + i, filenames: ['front.jpg', 'nebula-' + i + '.jpg'], sortTimestamp: 500 - i
    }));
  }

  it('reuses only the last eligible ranking on subsequent pages, still resolving matched members', async () => {
    const ids = seedSearchPages();
    const { galleryService } = await import('../src/services/gallery-service.js');
    const spy = vi.spyOn(db.connection, 'prepare');
    const scans = () => spy.mock.calls.filter(([sql]) => sql.includes('FROM search_filename_fts f')).length;
    const page = (n: number, admin = true) => galleryService.searchMedia('nebula', n, 1, { includeAdminFields: admin });
    try {
      expect(page(1)).toMatchObject({ total: 4, items: [{ id: ids[0], matchedMediaIndex: 2 }] });
      expect(scans()).toBe(1);
      expect(page(2)).toMatchObject({ total: 4, items: [{ id: ids[1], matchedMediaIndex: 2 }] });
      expect(page(3).items[0]?.id).toBe(ids[2]);
      expect(scans()).toBe(1);
      expect(page(1).items[0]?.id).toBe(ids[0]);
      expect(scans()).toBe(2);
      expect(page(2, false).items[0]?.id).toBe(ids[1]);
      expect(scans()).toBe(3);
      expect(page(3, false).items[0]?.id).toBe(ids[2]);
      expect(scans()).toBe(4);
      expect(galleryService.searchMedia('unrelated', 1, 1, { includeAdminFields: false }).total).toBe(0);
      expect(scans()).toBe(5);
      expect(page(2).items[0]?.id).toBe(ids[1]);
      expect(scans()).toBe(5);
      const { notifyLibraryIndexReset } = await import('../src/db/library-reset-hooks.js');
      notifyLibraryIndexReset(db.connection);
      expect(page(2).items[0]?.id).toBe(ids[1]);
      expect(scans()).toBe(6);
    } finally {
      spy.mockRestore();
    }
  });

  it('matches the full filter membership and query even when the caller reuses a mutable set', () => {
    const [one, two, three, four] = seedSearchPages() as [number, number, number, number];
    const allowed = new Set([one, two]);
    const page = (n: number, q = 'nebula', ids: ReadonlySet<number> = allowed) => {
      const options = { restrictToPostIds: ids, reuseRanking: true };
      return repositories.postRepository.searchVisiblePosts(q, n, 1, options).items[0]?.id;
    };
    const spy = vi.spyOn(db.connection, 'prepare');
    const scans = () => spy.mock.calls.filter(([sql]) => sql.includes('FROM search_filename_fts f')).length;
    try {
      expect(page(1)).toBe(one);
      expect(page(2, 'nebula', new Set([two, one]))).toBe(two);
      expect(scans()).toBe(1);
      allowed.delete(two);
      allowed.add(three);
      expect(page(2)).toBe(three);
      expect(page(2, 'absent')).toBeUndefined();
      expect(page(2)).toBe(three);
      expect(page(2, 'nebula', new Set([three, four]))).toBe(four);
      expect(repositories.postRepository.searchVisiblePosts('nebula', 2, 1, { reuseRanking: true }).items[0]?.id).toBe(two);
    } finally {
      spy.mockRestore();
    }
  });

  it('never carries page rankings over same-connection writes, rollback or a commit on another connection', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const [one, two, three, four] = seedSearchPages();
    const page = (n: number) => repositories.postRepository.searchVisiblePosts('nebula', n, 1, { reuseRanking: true });
    expect(page(1).items[0]?.id).toBe(one);
    const database = db.connection;
    const trash = database.prepare('UPDATE posts SET is_trashed = 1 WHERE id = ?');
    trash.run(one!);
    expect(page(2)).toMatchObject({ total: 3, items: [{ id: three }] });
    database.exec('BEGIN');
    try {
      trash.run(two!);
      expect(page(2)).toMatchObject({ total: 2, items: [{ id: four }] });
    } finally {
      database.exec('ROLLBACK');
    }
    expect(page(2)).toMatchObject({ total: 3, items: [{ id: three }] });
    const external = new DatabaseSync(path.join(root, 'DB_DIR', 'gallery.sqlite'));
    try {
      external.prepare('UPDATE posts SET is_trashed = 1 WHERE id = ?').run(three!);
    } finally {
      external.close();
    }
    expect(page(2)).toMatchObject({ total: 2, items: [{ id: four }] });
  });

  function traceImageRescans(database: typeof db.connection) {
    const prepare = database.prepare.bind(database);
    const rescanned: number[] = [];
    const spy = vi.spyOn(database, 'prepare').mockImplementation(sql => {
      const statement = prepare(sql);
      if (sql.includes('AS bestRank')) {
        const iterate = statement.iterate.bind(statement);
        vi.spyOn(statement, 'iterate').mockImplementation((...params) => {
          const ids = params.find(value => typeof value === 'string' && value.startsWith('['));
          if (typeof ids === 'string') rescanned.push(...JSON.parse(ids));
          return iterate(...params);
        });
      }
      return statement;
    });
    return { rescanned, spy };
  }

  it('ranks single-token hits on the same image without rescanning filename-only posts for unrelated EXIF', async () => {
    const { searchVisiblePostMatches } = await import('../src/db/media-search.js');
    const folder = repositories.folderRepository.upsert({ name: 'Lab', slug: 'lab', folderPath: 'Lab' });
    const add = (sourcePath: string, filenames: string[]) =>
      insertCarouselPost({ folderId: folder.id, sourcePath, filenames });
    const filenameOnly = add('Lab/File', ['frame-photon.jpg', 'photon-front.jpg', 'photon']);
    const separate = add('Lab/Split', ['photon-side.jpg', 'body.jpg']);
    const combined = add('Lab/Pair', ['photon-other.jpg', 'frame-photon-two.jpg']);
    const exifOnly = add('Lab/Device', ['last.jpg', 'device.jpg']);
    const database = db.connection;
    database.prepare("UPDATE images SET exif_json = ? WHERE filename IN ('body.jpg','device.jpg','frame-photon-two.jpg')")
      .run(JSON.stringify({ cameraMake: 'Photon', cameraModel: 'Photon X', lensModel: 'Photon' }));
    const search = () => searchVisiblePostMatches('photon', {
      database, visiblePostWhereSql: repositories.VISIBLE_POST_WHERE_SQL
    });
    const expected = [[filenameOnly, 258], [combined, 234], [separate, 198], [exifOnly, 76]];
    const { rescanned, spy } = traceImageRescans(database);
    try {
      expect(search().map(row => [row.postId, row.searchRank])).toEqual(expected);
      expect(rescanned).not.toContain(filenameOnly);
      expect(rescanned.sort()).toEqual([separate, combined, exifOnly].sort());
      rescanned.length = 0;

      // Repeat through the broad filename fallback. No additional media is required.
      database.exec(`
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 2001)
        INSERT INTO search_filename_dict(filename_lc) SELECT 'photon-' || i FROM n
      `);
      expect(search().map(row => [row.postId, row.searchRank])).toEqual(expected);
      expect(rescanned).toEqual([]);
      // A hidden member cannot contribute either score, even when its EXIF still matches.
      database.prepare("UPDATE images SET is_trashed=1 WHERE filename='frame-photon-two.jpg'").run();
      expect(search().find(row => row.postId === combined)?.searchRank).toBe(198);
      expect(rescanned).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps exact, prefix and inner scores when many current filenames contain the literal', async () => {
    const { searchVisiblePostMatches } = await import('../src/db/media-search.js');
    const folder = repositories.folderRepository.upsert({ name: 'Lab', slug: 'lab', folderPath: 'Lab' });
    const add = (id: number, filenames: string[]) => insertCarouselPost({
      folderId: folder.id, sourcePath: 'Lab/' + id, filenames
    });
    const inner = add(1, ['img-zylith.jpg', 'other.jpg']);
    const start = add(2, ['img-zylith2.jpg', 'ZYLITH-name.jpg']);
    const exact = add(3, ['img-zylith3.png', 'zylith']);
    add(4, ['img-ordinary.jpg', 'zylith-hidden.jpg']);
    const database = db.connection;
    database.prepare("UPDATE images SET is_deleted=1 WHERE filename='zylith-hidden.jpg'").run();
    const search = (query: string) => searchVisiblePostMatches(query, {
      database, visiblePostWhereSql: repositories.VISIBLE_POST_WHERE_SQL
    }).map(row => [row.postId, row.searchRank]);
    const expected = [[exact, 258], [start, 198], [inner, 158]];
    expect(search('ZYLITH')).toEqual(expected);
    database.exec(`
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 2001)
      INSERT INTO search_filename_dict(filename_lc)
      SELECT 'img-' || i || '-zylith-zylith*-zylith?-zylith[ab]-oldname' FROM n
    `);
    const spy = vi.spyOn(database, 'prepare');
    try {
      expect(search('zylith')).toEqual(expected);
      expect(spy.mock.calls.some(([sql]) => sql.includes('LOWER(i.filename) >= ? AND LOWER(i.filename) < ?'))).toBe(true);
      spy.mockClear();
      // Neither old dictionary entries nor a common prefix justify the containment plan.
      expect(search('img')).toHaveLength(4);
      expect(search('oldname')).toEqual([]);
      expect(spy.mock.calls.some(([sql]) => sql.includes('LOWER(i.filename) >= ? AND LOWER(i.filename) < ?'))).toBe(false);
      // Pattern metacharacters are literal in a binary range.
      database.exec("UPDATE images SET filename = filename || '-zylith*-zylith?-zylith[ab]' WHERE filename LIKE 'img-%'");
      add(5, ['zylitha', 'plain.jpg']);
      for (const literal of ['zylith*', 'zylith?', 'zylith[ab]']) {
        const result = search(literal);
        expect(result).toHaveLength(4);
        expect(result.every(([, rank]) => rank === 158)).toBe(true);
      }
      expect(spy.mock.calls.some(([sql]) => sql.includes('LOWER(i.filename) >= ? AND LOWER(i.filename) < ?'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('bounds dense numeric prefixes without including the next number or hiding Unicode tails', async () => {
    const { searchVisiblePostMatches } = await import('../src/db/media-search.js');
    const folder = repositories.folderRepository.upsert({ name: 'Lab', slug: 'lab', folderPath: 'Lab' });
    const add = (label: string, tail: string) => insertCarouselPost({
      folderId: folder.id, sourcePath: 'Lab/' + label, filenames: [label + '-series1.jpg', tail]
    });
    const exact = add('First', '1');
    const prefix = add('Second', '1夏.jpg');
    const inner = add('Third', '2');
    const database = db.connection;
    database.exec(`
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 2001)
      INSERT INTO search_filename_dict(filename_lc) SELECT 'series1-' || i FROM n
    `);
    const result = searchVisiblePostMatches('1', { database, visiblePostWhereSql: repositories.VISIBLE_POST_WHERE_SQL });
    expect(result.map(row => [row.postId, row.searchRank])).toEqual([[exact, 258], [prefix, 198], [inner, 158]]);
  });

  it('scores EXIF text past an embedded NUL consistently with filename and metadata-only matches', async () => {
    const { searchVisiblePostMatches } = await import('../src/db/media-search.js');
    const folder = repositories.folderRepository.upsert({ name: 'Lab', slug: 'lab', folderPath: 'Lab' });
    const add = (filename: string, sortTimestamp: number) => insertCarouselPost({
      folderId: folder.id, sourcePath: 'Lab/' + sortTimestamp, filenames: [filename], sortTimestamp
    });
    const combined = add('sony-a.jpg', 100);
    const filenameOnly = add('sony-b.jpg', 200);
    const exifOnly = add('frame.jpg', 300);
    const hiddenSuffix = add('other.jpg', 400);
    const database = db.connection;
    const update = database.prepare('UPDATE images SET exif_json = ? WHERE filename = ?');
    update.run(JSON.stringify({ cameraMake: 'x\0sony' }), 'sony-a.jpg');
    update.run(JSON.stringify({ cameraMake: 'sony' }), 'frame.jpg');
    update.run(JSON.stringify({ cameraMake: 'x\0sony' }), 'other.jpg');
    const search = () => searchVisiblePostMatches('sony', {
      database, visiblePostWhereSql: repositories.VISIBLE_POST_WHERE_SQL
    }).map(row => [row.postId, row.searchRank]);
    const expected = [[combined, 224], [filenameOnly, 198], [hiddenSuffix, 26], [exifOnly, 26]];
    expect(search()).toEqual(expected);
    database.exec(`
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 2001)
      INSERT INTO search_filename_dict(filename_lc) SELECT 'sony-' || i FROM n
    `);
    expect(search()).toEqual(expected);
  });

  it('narrows a broad leading filename term without changing phrase scores or matched member positions', async () => {
    const { searchVisiblePostMatches } = await import('../src/db/media-search.js');
    const database = db.connection;
    const folder = repositories.folderRepository.upsert({ name: 'Lab', slug: 'lab', folderPath: 'Lab' });
    const add = (id: string, filenames: string[], caption?: string) =>
      insertCarouselPost({ folderId: folder.id, sourcePath: 'Lab/' + id, filenames, caption });
    const byName = add('1', ['initial.jpg', 'broad-2.jpg'], 'nebula');
    const byLens = add('2', ['portrait.jpg', 'lens.jpg'], 'nebula');
    const phrase = add('3', ['broad nebula.jpg', 'last.jpg']);
    add('4', ['nebula.jpg', 'broad-split.jpg']);
    add('5', ['cover.jpg', 'broad-hidden.jpg'], 'nebula');
    database.prepare("UPDATE images SET exif_json=? WHERE filename='lens.jpg'").run(JSON.stringify({ lensModel: 'broad' }));
    const search = (query: string) => searchVisiblePostMatches(query, {
      database, visiblePostWhereSql: repositories.VISIBLE_POST_WHERE_SQL
    });
    const forward = 'broad nebula';
    const reverse = 'nebula broad';
    const expected = [search(forward), search(reverse)];
    expect(expected.map(hits => hits.map(hit => [hit.postId, hit.searchRank]))).toEqual([
      [[phrase, 216], [byName, 38], [byLens, 26]],
      [[byName, 38], [phrase, 36], [byLens, 26]]
    ]);
    database.exec(`
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 2001)
      INSERT INTO search_filename_dict(filename_lc) SELECT 'broad-unused-' || i FROM n
    `);
    const spy = vi.spyOn(database, 'prepare');
    try {
      expect([search(forward), search(reverse)]).toEqual(expected);
      for (const query of [forward, reverse]) {
        const page = repositories.postRepository.searchVisiblePosts(query, 1, 10);
        expect(page.items.map(post => [post.id, post.matchedMediaIndex]).sort()).toEqual(
          [[byName, 2], [byLens, 2], [phrase, 1]].sort()
        );
      }
      expect(spy.mock.calls.some(([sql]) => sql.includes('FROM images AS i INDEXED BY idx_images_filename_lc_visible'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('ranks scoped filenames on the first pass and rescans just the eligible EXIF hits', async () => {
    const { searchVisiblePostMatches } = await import('../src/db/media-search.js');
    const folder = repositories.folderRepository.upsert({ name: 'Case', slug: 'case', folderPath: 'Case' });
    const add = (source: string, filenames: string[]) =>
      insertCarouselPost({ folderId: folder.id, sourcePath: 'Case/' + source, filenames });
    const first = add('1', ['focus-front.png', 'prefix-focus.png', 'focus']);
    const mixed = add('2', ['focus-side.png', 'lens.png']);
    const hidden = add('3', ['focus-unselected.png']);
    const database = db.connection;
    database.prepare("UPDATE images SET exif_json=? WHERE filename IN ('lens.png','focus-unselected.png')")
      .run(JSON.stringify({ cameraMake: 'focus' }));
    const tiny = new Set([first, mixed]);
    const wide = new Set([...tiny, ...Array.from({ length: 4000 }, (_, i) => 1000000 + i)]);
    // SQLite LIKE can stop at an embedded NUL. A dictionary hit alone cannot prove a literal match.
    for (const restrictToPostIds of [undefined, tiny, wide]) {
      const results = searchVisiblePostMatches('s\0', {
        database, visiblePostWhereSql: repositories.VISIBLE_POST_WHERE_SQL, restrictToPostIds
      });
      expect.soft(results).toEqual([]);
    }
    const { rescanned, spy } = traceImageRescans(database);
    try {
      for (const broad of [false, true]) {
        if (broad) database.exec(`
          WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 2001)
          INSERT INTO search_filename_dict(filename_lc) SELECT 'focus-' || i FROM n
        `);
        for (const restrictToPostIds of [tiny, wide]) {
          rescanned.length = 0;
          const results = searchVisiblePostMatches('focus', {
            database, visiblePostWhereSql: repositories.VISIBLE_POST_WHERE_SQL, restrictToPostIds
          });
          expect(results.map(row => [row.postId, row.searchRank])).toEqual([[first, 258], [mixed, 198]]);
          expect.soft(rescanned).not.toContain(first);
          expect.soft(rescanned).not.toContain(hidden);
          expect(rescanned).toContain(mixed);
        }
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('[PR52-P2-2] pushes restrictToPostIds down into EXIF SQL lookup for multi-token creator + EXIF queries', async () => {
    const targetFolder = repositories.folderRepository.upsert({
      name: 'AlphaExifCreator',
      slug: 'alpha-exif-creator',
      folderPath: 'AlphaExifCreator'
    });
    const decoyFolder = repositories.folderRepository.upsert({
      name: 'BetaExifCreator',
      slug: 'beta-exif-creator',
      folderPath: 'BetaExifCreator'
    });
    const targetPost = insertSinglePost({
      folderId: targetFolder.id,
      sourcePath: 'AlphaExifCreator/SonySet',
      filename: '01.jpg',
      sortTimestamp: 100_000
    });
    const decoyPost = insertSinglePost({
      folderId: decoyFolder.id,
      sourcePath: 'BetaExifCreator/SonySet',
      filename: '01.jpg',
      sortTimestamp: 99_000
    });
    db.connection
      .prepare('UPDATE images SET exif_json = ? WHERE id IN (SELECT image_id FROM post_items WHERE post_id IN (?, ?))')
      .run(JSON.stringify({ cameraMake: 'Sony', cameraModel: 'ILCE-7RM5', lensModel: 'FE50mm' }), targetPost, decoyPost);

    const restrictedExifQueries: string[] = [];
    const realPrepare = db.connection.prepare.bind(db.connection);
    const prepareSpy = vi.spyOn(db.connection, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('image_search_exif') && sql.includes('WHERE EXISTS')) {
        restrictedExifQueries.push(sql);
      }
      return realPrepare(sql);
    }) as typeof db.connection.prepare);

    try {
      const multiTokenExifRes = await requestTestApp(app, 'GET', '/api/feed/search?q=AlphaExifCreator%20Sony');
      expect(multiTokenExifRes.status).toBe(200);
      expect(multiTokenExifRes.body.items.map((item: { id: number }) => item.id)).toEqual([targetPost]);
    } finally {
      prepareSpy.mockRestore();
    }
    expect(restrictedExifQueries.length).toBeGreaterThanOrEqual(1);
  });
});
