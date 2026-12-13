import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestTestApp } from './http-test-utils.js';

interface SqlTraceEntry {
  kind: 'all' | 'get' | 'iterate';
  rows: number;
  sql: string;
}

function createDbMetricsCollector(conn: DatabaseSync) {
  let active = false;
  let queryCount = 0;
  let returnedRows = 0;
  const queries: SqlTraceEntry[] = [];
  const wrappedStmts = new WeakSet<object>();
  const restoreFns: Array<() => void> = [];
  const origPrepare = conn.prepare.bind(conn);

  conn.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    if (!wrappedStmts.has(stmt)) {
      wrappedStmts.add(stmt);
      const compactSql = sql.replace(/\s+/g, ' ').trim();
      const origAll = stmt.all;
      const origGet = stmt.get;
      const origIterate = stmt.iterate;

      stmt.all = ((...args: unknown[]) => {
        const rows = origAll.apply(stmt, args as Parameters<typeof origAll>);
        if (active) {
          queryCount += 1;
          returnedRows += rows.length;
          queries.push({ kind: 'all', rows: rows.length, sql: compactSql });
        }
        return rows;
      }) as typeof stmt.all;

      stmt.get = ((...args: unknown[]) => {
        const row = origGet.apply(stmt, args as Parameters<typeof origGet>);
        if (active) {
          queryCount += 1;
          const count = row === undefined ? 0 : 1;
          returnedRows += count;
          queries.push({ kind: 'get', rows: count, sql: compactSql });
        }
        return row;
      }) as typeof stmt.get;

      stmt.iterate = ((...args: unknown[]) => {
        const iter = origIterate.apply(stmt, args as Parameters<typeof origIterate>);
        if (!active) {
          return iter;
        }
        queryCount += 1;
        const entry: SqlTraceEntry = { kind: 'iterate', rows: 0, sql: compactSql };
        queries.push(entry);
        return (function* () {
          for (const row of iter) {
            returnedRows += 1;
            entry.rows += 1;
            yield row;
          }
        })();
      }) as typeof stmt.iterate;

      restoreFns.push(() => {
        stmt.all = origAll;
        stmt.get = origGet;
        stmt.iterate = origIterate;
      });
    }
    return stmt;
  }) as typeof conn.prepare;

  return {
    measure<T>(fn: () => T) {
      queryCount = 0;
      returnedRows = 0;
      queries.length = 0;
      active = true;
      const start = performance.now();
      try {
        const value = fn();
        const elapsedMs = performance.now() - start;
        return {
          value,
          elapsedMs,
          queryCount,
          returnedRows,
          queries: [...queries]
        };
      } finally {
        active = false;
      }
    },
    restore() {
      conn.prepare = origPrepare;
      for (const fn of restoreFns) {
        fn();
      }
      restoreFns.length = 0;
    }
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

describe.sequential('§8.2a lightweight explore search card payloads & benchmark', () => {
  let root: string;
  let app: ReturnType<(typeof import('../src/app.js'))['createApp']>;
  let db: typeof import('../src/db/database.js')['databaseManager'];
  let repos: typeof import('../src/db/repositories.js');
  let gallery: typeof import('../src/services/gallery-service.js')['galleryService'];
  let auth: typeof import('../src/services/auth-service.js')['authService'];
  let ownerFolderId: number;
  let sourceFolderId: number;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'search-lightweight-cards-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    for (const key of ['DATA_ROOT', 'GALLERY_ROOT', 'DB_DIR', 'THUMBNAILS_DIR', 'PREVIEWS_DIR']) {
      const dir = path.join(root, key);
      await fs.mkdir(dir, { recursive: true });
      vi.stubEnv(key, dir);
    }
    vi.resetModules();
    ({ databaseManager: db } = await import('../src/db/database.js'));
    repos = await import('../src/db/repositories.js');
    ({ galleryService: gallery } = await import('../src/services/gallery-service.js'));
    ({ authService: auth } = await import('../src/services/auth-service.js'));
    app = (await import('../src/app.js')).createApp();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    db.connection.prepare('DELETE FROM media_trash_entries').run();
    repos.maintenanceRepository.resetLibraryIndex();
    if (auth.isEnabled()) {
      auth.setViewerAccess('public');
    }
    ownerFolderId = repos.folderRepository.upsert({
      slug: 'bench-creator',
      name: 'Bench Creator',
      folderPath: 'bench-creator'
    }).id;
    sourceFolderId = repos.folderRepository.upsert({
      slug: 'bench-creator-carousels',
      name: 'Carousels',
      folderPath: 'bench-creator/carousels',
      role: 'carousel_source',
      carouselOwnerFolderId: ownerFolderId
    }).id;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    db?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true });
  });

  function seedSyntheticPost(options: {
    setName: string;
    caption?: string | null;
    timestamp: number;
    members: Array<{
      filename: string;
      mediaType?: 'image' | 'video';
      exif?: Record<string, string> | null;
    }>;
  }): { postId: number; imageIds: number[] } {
    const conn = db.connection;
    const isCarousel = options.members.length > 1;
    const postRow = conn
      .prepare(
        `INSERT INTO posts (folder_id, post_type, source_path, caption, sort_timestamp, taken_at, taken_at_source)
         VALUES (?, ?, ?, ?, ?, ?, 'mtime')
         RETURNING id`
      )
      .get(
        ownerFolderId,
        isCarousel ? 'carousel' : 'single',
        isCarousel
          ? `bench-creator/carousels/${options.setName}`
          : `bench-creator/${options.members[0]!.filename}`,
        options.caption ?? null,
        options.timestamp,
        options.timestamp
      ) as { id: number };

    const insertImage = conn.prepare(
      `INSERT INTO images (
        folder_id, filename, extension, relative_path, absolute_path,
        file_size, width, height, media_type, mime_type, duration_ms, is_animated,
        checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, taken_at,
        taken_at_source, exif_json, thumbnail_path, preview_path
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, '2026-01-01T00:00:00.000Z', ?, ?, 'mtime', ?, ?, ?)
      RETURNING id`
    );
    const insertPostItem = conn.prepare(
      'INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, ?)'
    );

    const imageIds: number[] = [];
    const targetFolderId = isCarousel ? sourceFolderId : ownerFolderId;

    options.members.forEach((member, idx) => {
      const pos = idx + 1;
      const mediaType = member.mediaType ?? 'image';
      const ext = mediaType === 'video' ? '.mp4' : '.jpg';
      const mime = mediaType === 'video' ? 'video/mp4' : 'image/jpeg';
      const rel = isCarousel
        ? `bench-creator/carousels/${options.setName}/${member.filename}`
        : `bench-creator/${member.filename}`;
      const img = insertImage.get(
        targetFolderId,
        member.filename,
        ext,
        rel,
        path.join(root, 'GALLERY_ROOT', rel),
        2048 + pos,
        mediaType === 'video' ? 1080 : 1200,
        mediaType === 'video' ? 1920 : 1600,
        mediaType,
        mime,
        mediaType === 'video' ? 12_000 : null,
        `fp-${options.setName}-${pos}`,
        options.timestamp,
        options.timestamp,
        options.timestamp,
        member.exif ? JSON.stringify(member.exif) : '{}',
        `thumb/${options.setName}/${pos}.webp`,
        `prev/${options.setName}/${pos}.webp`
      ) as { id: number };
      insertPostItem.run(postRow.id, img.id, pos);
      imageIds.push(img.id);
    });

    return { postId: postRow.id, imageIds };
  }

  function seedLargeBenchmarkDataset(postCount: number, membersPerPost: number, needlePosition: number) {
    const conn = db.connection;
    const expectedNeedleByPostId = new Map<number, number>();
    const exifSample = JSON.stringify({
      cameraMake: 'Sony',
      cameraModel: 'A7R5',
      lensModel: 'FE 50mm F1.2 GM'
    });

    const insertImage = conn.prepare(
      `INSERT INTO images (
        folder_id, filename, extension, relative_path, absolute_path,
        file_size, width, height, media_type, mime_type, duration_ms, is_animated,
        checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, taken_at,
        taken_at_source, exif_json, thumbnail_path, preview_path
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, '2026-01-01T00:00:00.000Z', ?, ?, 'mtime', ?, ?, ?)
      RETURNING id`
    );
    const insertPost = conn.prepare(
      `INSERT INTO posts (folder_id, post_type, source_path, caption, sort_timestamp, taken_at, taken_at_source)
       VALUES (?, 'carousel', ?, ?, ?, ?, 'mtime')
       RETURNING id`
    );
    const insertPostItem = conn.prepare(
      'INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, ?)'
    );

    conn.exec('BEGIN IMMEDIATE');
    try {
      for (let p = 1; p <= postCount; p += 1) {
        const ts = 1_770_000_000_000 + p * 1000;
        const setName = `benchset-${String(p).padStart(2, '0')}`;
        const post = insertPost.get(
          ownerFolderId,
          `bench-creator/carousels/${setName}`,
          `BenchPostTitle alpha-banner ${p}`,
          ts,
          ts
        ) as { id: number };

        for (let m = 1; m <= membersPerPost; m += 1) {
          const isVideo = m % 20 === 0;
          const ext = isVideo ? '.mp4' : '.jpg';
          const mime = isVideo ? 'video/mp4' : 'image/jpeg';
          const filename =
            m === needlePosition
              ? `${String(m).padStart(3, '0')}-deepneedle-frame${ext}`
              : `${String(m).padStart(3, '0')}-frame${ext}`;
          const rel = `bench-creator/carousels/${setName}/${filename}`;
          const img = insertImage.get(
            sourceFolderId,
            filename,
            ext,
            rel,
            `/synthetic/${rel}`,
            2048 + m,
            1200,
            1600,
            isVideo ? 'video' : 'image',
            mime,
            isVideo ? 12_000 : null,
            `fp-${p}-${m}`,
            ts,
            ts,
            ts,
            m === needlePosition ? exifSample : '{}',
            `thumb/${p}/${m}.webp`,
            `prev/${p}/${m}.webp`
          ) as { id: number };
          insertPostItem.run(post.id, img.id, m);
          if (m === needlePosition) {
            expectedNeedleByPostId.set(post.id, img.id);
          }
        }
      }
      conn.exec('COMMIT');
    } catch (error) {
      conn.exec('ROLLBACK');
      throw error;
    }

    return { expectedNeedleByPostId };
  }

  it('benchmark (30 posts × 200 members = 6,000 rows): slashes payload bytes, SQL rows, and latency while maintaining 100% card parity', () => {
    const POST_COUNT = 30;
    const MEMBERS_PER_POST = 200;
    const NEEDLE_POSITION = 150;
    const EXPECTED_VIDEOS_PER_POST = Math.floor(MEMBERS_PER_POST / 20);
    const EXPECTED_IMAGES_PER_POST = MEMBERS_PER_POST - EXPECTED_VIDEOS_PER_POST;

    const { expectedNeedleByPostId } = seedLargeBenchmarkDataset(
      POST_COUNT,
      MEMBERS_PER_POST,
      NEEDLE_POSITION
    );

    const collector = createDbMetricsCollector(db.connection);
    const benchmarkReport: Array<Record<string, unknown>> = [];

    try {
      const scenarios = [
        { label: 'post-level (alpha-banner)', query: 'alpha-banner', expectMemberMatch: false },
        { label: 'member-only (deepneedle)', query: 'deepneedle', expectMemberMatch: true }
      ] as const;

      for (const scenario of scenarios) {
        // Warmup caches & prepared statements cleanly before timing
        gallery.searchMedia(scenario.query, 1, 30, { fullMedia: true });
        gallery.searchMedia(scenario.query, 1, 30);

        const fullSamplesMs: number[] = [];
        const lightSamplesMs: number[] = [];
        let fullMeasure!: ReturnType<typeof collector.measure<{ payload: ReturnType<typeof gallery.searchMedia>; bytes: number }>>;
        let lightMeasure!: ReturnType<typeof collector.measure<{ payload: ReturnType<typeof gallery.searchMedia>; bytes: number }>>;

        for (let run = 0; run < 5; run += 1) {
          fullMeasure = collector.measure(() => {
            const payload = gallery.searchMedia(scenario.query, 1, 30, { fullMedia: true });
            const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
            return { payload, bytes };
          });
          fullSamplesMs.push(fullMeasure.elapsedMs);

          lightMeasure = collector.measure(() => {
            const payload = gallery.searchMedia(scenario.query, 1, 30);
            const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
            return { payload, bytes };
          });
          lightSamplesMs.push(lightMeasure.elapsedMs);
        }

        // Also capture repository-only SQL query counts & returned rows (excluding storageService check)
        const repoFull = collector.measure(() =>
          repos.postRepository.searchVisiblePosts(scenario.query, 1, 30, { mediaPreviewLimit: undefined })
        );
        const repoLight = collector.measure(() =>
          repos.postRepository.searchVisiblePosts(scenario.query, 1, 30, { mediaPreviewLimit: 0 })
        );

        const fullPayload = fullMeasure.value.payload;
        const lightPayload = lightMeasure.value.payload;
        const fullBytes = fullMeasure.value.bytes;
        const lightBytes = lightMeasure.value.bytes;
        const byteReductionPct = Number((((fullBytes - lightBytes) / fullBytes) * 100).toFixed(2));
        const rowReductionPct = Number(
          (((repoFull.returnedRows - repoLight.returnedRows) / repoFull.returnedRows) * 100).toFixed(2)
        );

        benchmarkReport.push({
          scenario: scenario.label,
          posts: POST_COUNT,
          membersPerPost: MEMBERS_PER_POST,
          fullJsonBytes: fullBytes,
          lightJsonBytes: lightBytes,
          byteReductionPct,
          repoFullSqlQueries: repoFull.queryCount,
          repoLightSqlQueries: repoLight.queryCount,
          repoFullReturnedRows: repoFull.returnedRows,
          repoLightReturnedRows: repoLight.returnedRows,
          rowReductionPct,
          fullMedianMs: Number(median(fullSamplesMs).toFixed(2)),
          lightMedianMs: Number(median(lightSamplesMs).toFixed(2))
        });

        // Quantitative assertions
        expect(fullBytes).toBeGreaterThan(2_000_000);
        expect(lightBytes).toBeLessThan(60_000);
        expect(byteReductionPct).toBeGreaterThan(97);

        expect(repoFull.returnedRows).toBeGreaterThanOrEqual(POST_COUNT * MEMBERS_PER_POST);
        expect(repoLight.returnedRows).toBeLessThan(200);
        expect(repoLight.queryCount).toBeLessThan(repoFull.queryCount);

        // Post-level match must NOT invoke member-resolution SQL at all
        if (!scenario.expectMemberMatch) {
          const memberMatchSqls = repoLight.queries.filter((q) =>
            q.sql.includes('ROW_NUMBER() OVER (PARTITION BY pi.post_id')
          );
          expect(memberMatchSqls).toHaveLength(0);
        } else {
          // Member-only match returns at most 1 row per post (<= 30 rows), NEVER 6,000 rows
          const memberMatchSqls = repoLight.queries.filter((q) =>
            q.sql.includes('ROW_NUMBER() OVER (PARTITION BY pi.post_id')
          );
          expect(memberMatchSqls).toHaveLength(1);
          expect(memberMatchSqls[0]!.rows).toBe(POST_COUNT);
        }

        // Exact card-level & ranking parity between full and lightweight card modes
        expect(lightPayload.total).toBe(POST_COUNT);
        expect(lightPayload.total).toBe(fullPayload.total);
        expect(lightPayload.page).toBe(fullPayload.page);
        expect(lightPayload.limit).toBe(fullPayload.limit);
        expect(lightPayload.hasMore).toBe(fullPayload.hasMore);
        expect(lightPayload.items).toHaveLength(POST_COUNT);
        expect(lightPayload.items.map((item) => item.id)).toEqual(fullPayload.items.map((item) => item.id));

        for (let i = 0; i < POST_COUNT; i += 1) {
          const fullCard = fullPayload.items[i]!;
          const lightCard = lightPayload.items[i]!;

          expect(fullCard.mediaItems).toHaveLength(MEMBERS_PER_POST);
          expect(lightCard.mediaItems).toEqual([]);

          const { mediaItems: _fullItems, ...fullMeta } = fullCard;
          const { mediaItems: _lightItems, ...lightMeta } = lightCard;
          expect(lightMeta).toEqual(fullMeta);

          expect(lightCard.postType).toBe('carousel');
          expect(lightCard.filename).toBe('001-frame.jpg');
          expect(lightCard.itemCount).toBe(MEMBERS_PER_POST);
          expect(lightCard.mediaCount).toBe(MEMBERS_PER_POST);
          expect(lightCard.imageCount).toBe(EXPECTED_IMAGES_PER_POST);
          expect(lightCard.videoCount).toBe(EXPECTED_VIDEOS_PER_POST);
          expect(lightCard.hasVideo).toBe(true);

          if (scenario.expectMemberMatch) {
            expect(lightCard.matchedMediaId).toBe(expectedNeedleByPostId.get(lightCard.id));
            expect(lightCard.matchedMediaIndex).toBe(NEEDLE_POSITION);
          } else {
            expect(lightCard.matchedMediaId).toBeUndefined();
            expect(lightCard.matchedMediaIndex).toBeUndefined();
          }
        }
      }

      console.info('[§8.2a benchmark 30x200]', JSON.stringify(benchmarkReport));
    } finally {
      collector.restore();
    }
  });

  it('reports accurate mediaCount, imageCount, videoCount, hasVideo, and cover across mixed single and carousel posts while opening full detail on demand', async () => {
    const pureImageCarousel = seedSyntheticPost({
      setName: 'mix-images-only',
      caption: 'mixtag pure-images',
      timestamp: 1_771_000_001_000,
      members: [
        { filename: '01-img.jpg', mediaType: 'image' },
        { filename: '02-img.jpg', mediaType: 'image' },
        { filename: '03-img.jpg', mediaType: 'image' }
      ]
    });

    const mixedCarousel = seedSyntheticPost({
      setName: 'mix-image-and-video',
      caption: 'mixtag mixed-set',
      timestamp: 1_771_000_002_000,
      members: [
        { filename: '01-cover.jpg', mediaType: 'image' },
        { filename: '02-photo.jpg', mediaType: 'image' },
        { filename: '03-bonus-clip.mp4', mediaType: 'video' },
        { filename: '04-second-clip.mp4', mediaType: 'video' },
        { filename: '05-finale-needle.jpg', mediaType: 'image' }
      ]
    });

    const singleVideo = seedSyntheticPost({
      setName: 'mix-single-video',
      caption: 'mixtag solo-video',
      timestamp: 1_771_000_003_000,
      members: [{ filename: 'solo-clip.mp4', mediaType: 'video' }]
    });

    const singleImage = seedSyntheticPost({
      setName: 'mix-single-image',
      caption: 'mixtag solo-image',
      timestamp: 1_771_000_004_000,
      members: [{ filename: 'solo-photo.jpg', mediaType: 'image' }]
    });

    const res = await requestTestApp(app, 'GET', '/api/feed/search?q=mixtag&page=1&limit=20');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(4);

    const byId = new Map<number, Record<string, unknown>>(
      res.body.items.map((item: Record<string, unknown>) => [Number(item.id), item])
    );

    expect(byId.get(pureImageCarousel.postId)).toMatchObject({
      postType: 'carousel',
      filename: '01-img.jpg',
      mediaType: 'image',
      itemCount: 3,
      mediaCount: 3,
      imageCount: 3,
      videoCount: 0,
      hasVideo: false,
      mediaItems: []
    });

    // Cover is an image, yet video members live at positions 3 & 4 -> hasVideo MUST be true
    expect(byId.get(mixedCarousel.postId)).toMatchObject({
      postType: 'carousel',
      filename: '01-cover.jpg',
      mediaType: 'image',
      itemCount: 5,
      mediaCount: 5,
      imageCount: 3,
      videoCount: 2,
      hasVideo: true,
      mediaItems: []
    });

    expect(byId.get(singleVideo.postId)).toMatchObject({
      postType: 'single',
      filename: 'solo-clip.mp4',
      mediaType: 'video',
      itemCount: 1,
      mediaCount: 1,
      imageCount: 0,
      videoCount: 1,
      hasVideo: true,
      mediaItems: []
    });

    expect(byId.get(singleImage.postId)).toMatchObject({
      postType: 'single',
      filename: 'solo-photo.jpg',
      mediaType: 'image',
      itemCount: 1,
      mediaCount: 1,
      imageCount: 1,
      videoCount: 0,
      hasVideo: false,
      mediaItems: []
    });

    // Deep member search on mixed carousel returns matchedMediaId + index 5 with empty mediaItems,
    // and opening /api/posts/:id returns all 5 full mediaItems so ?media=<matchedMediaId> lands accurately.
    const deepRes = await requestTestApp(app, 'GET', '/api/feed/search?q=finale-needle');
    expect(deepRes.status).toBe(200);
    expect(deepRes.body.items[0]).toMatchObject({
      id: mixedCarousel.postId,
      mediaCount: 5,
      imageCount: 3,
      videoCount: 2,
      hasVideo: true,
      mediaItems: [],
      matchedMediaId: mixedCarousel.imageIds[4],
      matchedMediaIndex: 5
    });

    const detailRes = await requestTestApp(app, 'GET', `/api/posts/${mixedCarousel.postId}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.mediaItems).toHaveLength(5);
    expect(detailRes.body.mediaItems[4].imageId).toBe(deepRes.body.items[0].matchedMediaId);
  });

  it('keeps trashed-member exclusion, counts, hasVideo, and reindexed matchedMediaIndex identical across full and lightweight modes', () => {
    const post = seedSyntheticPost({
      setName: 'trash-parity-set',
      caption: 'trashparity-work',
      timestamp: 1_772_000_000_000,
      members: [
        { filename: '01-cover.jpg', mediaType: 'image' },
        { filename: '02-only-video.mp4', mediaType: 'video' },
        { filename: '03-spark-alpha.jpg', mediaType: 'image' },
        { filename: '04-spark-beta.jpg', mediaType: 'image' }
      ]
    });

    // Baseline check before trashing
    const beforeLight = gallery.searchMedia('spark', 1, 10);
    const beforeFull = gallery.searchMedia('spark', 1, 10, { fullMedia: true });
    expect(beforeLight.items[0]).toMatchObject({
      id: post.postId,
      mediaCount: 4,
      imageCount: 3,
      videoCount: 1,
      hasVideo: true,
      matchedMediaId: post.imageIds[2],
      matchedMediaIndex: 3,
      mediaItems: []
    });
    expect(beforeFull.items[0]).toMatchObject({
      id: post.postId,
      mediaCount: 4,
      imageCount: 3,
      videoCount: 1,
      hasVideo: true,
      matchedMediaId: post.imageIds[2],
      matchedMediaIndex: 3
    });
    expect(beforeFull.items[0]!.mediaItems).toHaveLength(4);

    // 1. Trash slide 2 (the only video) and reindex post_items (standard MediaTrashService behavior)
    db.connection
      .prepare('UPDATE images SET is_deleted = 1, is_trashed = 1 WHERE id = ?')
      .run(post.imageIds[1]);
    db.connection
      .prepare('DELETE FROM post_items WHERE post_id = ? AND image_id = ?')
      .run(post.postId, post.imageIds[1]);
    db.connection
      .prepare('UPDATE post_items SET position = 2 WHERE post_id = ? AND image_id = ?')
      .run(post.postId, post.imageIds[2]);
    db.connection
      .prepare('UPDATE post_items SET position = 3 WHERE post_id = ? AND image_id = ?')
      .run(post.postId, post.imageIds[3]);

    const afterVideoTrashLight = gallery.searchMedia('spark', 1, 10);
    const afterVideoTrashFull = gallery.searchMedia('spark', 1, 10, { fullMedia: true });
    for (const res of [afterVideoTrashLight, afterVideoTrashFull]) {
      expect(res.items[0]).toMatchObject({
        id: post.postId,
        itemCount: 3,
        mediaCount: 3,
        imageCount: 3,
        videoCount: 0,
        hasVideo: false,
        matchedMediaId: post.imageIds[2],
        matchedMediaIndex: 2
      });
    }
    expect(afterVideoTrashLight.items[0]!.mediaItems).toEqual([]);
    expect(afterVideoTrashFull.items[0]!.mediaItems).toHaveLength(3);

    // 2. Active media_trash_entries guard while still linked in post_items -> excluded from counts & matchedMediaId in BOTH modes
    db.connection
      .prepare(
        `INSERT INTO media_trash_entries (
          image_id, post_id, original_position, original_post_type,
          original_order_json, original_file_identity, trashed_at, active
        ) VALUES (?, ?, 2, 'carousel', ?, '{}', '2026-01-01T00:00:00.000Z', 1)`
      )
      .run(post.imageIds[2], post.postId, JSON.stringify([post.imageIds[0], post.imageIds[2], post.imageIds[3]]));

    const guardedLight = gallery.searchMedia('spark', 1, 10);
    const guardedFull = gallery.searchMedia('spark', 1, 10, { fullMedia: true });
    for (const res of [guardedLight, guardedFull]) {
      expect(res.items[0]).toMatchObject({
        id: post.postId,
        mediaCount: 2,
        imageCount: 2,
        videoCount: 0,
        hasVideo: false,
        matchedMediaId: post.imageIds[3],
        matchedMediaIndex: 2
      });
    }
  });

  it('preserves repository backwards compatibility, custom mediaPreviewLimit caps, and anonymous public redaction', async () => {
    const post = seedSyntheticPost({
      setName: 'compat-set',
      caption: 'compatwork-alpha',
      timestamp: 1_773_000_000_000,
      members: Array.from({ length: 12 }, (_, idx) => ({
        filename: idx === 10 ? '11-far-needle.jpg' : `${String(idx + 1).padStart(2, '0')}-slide.jpg`,
        mediaType: idx === 11 ? ('video' as const) : ('image' as const)
      }))
    });

    // 1. Direct repository callers (without mediaPreviewLimit) preserve full mediaItems backwards compatibility
    const repoDefault = repos.postRepository.searchVisiblePosts('far-needle', 1, 10);
    expect(repoDefault.items[0]!.mediaItems).toHaveLength(12);
    expect(repoDefault.items[0]).toMatchObject({
      itemCount: 12,
      mediaCount: 12,
      imageCount: 11,
      videoCount: 1,
      hasVideo: true,
      matchedMediaId: post.imageIds[10],
      matchedMediaIndex: 11
    });

    const repoListCompat = repos.postRepository.listVisibleSearch('far-needle', 1, 10);
    expect(repoListCompat[0]!.mediaItems).toHaveLength(12);

    // 2. Custom mediaPreviewLimit: 3 caps mediaItems to 3 while STILL resolving deep match at position 11
    const previewCapped = gallery.searchMedia('far-needle', 1, 10, { mediaPreviewLimit: 3 });
    expect(previewCapped.items[0]!.mediaItems).toHaveLength(3);
    expect(previewCapped.items[0]).toMatchObject({
      itemCount: 12,
      mediaCount: 12,
      imageCount: 11,
      videoCount: 1,
      hasVideo: true,
      matchedMediaId: post.imageIds[10],
      matchedMediaIndex: 11
    });

    // 3. Anonymous public viewer preserves lightweight counts & deep-match metadata while redacting sensitive keys
    auth.setAdminPassword('synthetic-search-card-pass-123');
    auth.setViewerAccess('public');
    const publicRes = await requestTestApp(app, 'GET', '/api/feed/search?q=far-needle');
    expect(publicRes.status).toBe(200);
    expect(publicRes.body.items[0]).toMatchObject({
      id: post.postId,
      itemCount: 12,
      mediaCount: 12,
      imageCount: 11,
      videoCount: 1,
      hasVideo: true,
      mediaItems: [],
      matchedMediaId: post.imageIds[10],
      matchedMediaIndex: 11,
      isSaved: false
    });
    expect(publicRes.body.items[0]).not.toHaveProperty('sourcePath');
    expect(publicRes.body.items[0]).not.toHaveProperty('relativePath');
    expect(publicRes.body.items[0]).not.toHaveProperty('exif');

    // 4. Non-ASCII cased token exercises streaming fallback in resolveSearchMatchedMembers identically
    const unicodePost = seedSyntheticPost({
      setName: 'unicode-fallback-set',
      caption: 'pastry-gallery',
      timestamp: 1_773_100_000_000,
      members: [
        { filename: '01-cover.jpg', mediaType: 'image' },
        { filename: '02-éclair-frame.jpg', mediaType: 'image' },
        { filename: '03-closing.jpg', mediaType: 'image' }
      ]
    });
    const unicodeLight = gallery.searchMedia('ÉCLAIR', 1, 10);
    const unicodeFull = gallery.searchMedia('ÉCLAIR', 1, 10, { fullMedia: true });
    expect(unicodeLight.items[0]).toMatchObject({
      id: unicodePost.postId,
      mediaCount: 3,
      imageCount: 3,
      videoCount: 0,
      hasVideo: false,
      mediaItems: [],
      matchedMediaId: unicodePost.imageIds[1],
      matchedMediaIndex: 2
    });
    expect(unicodeFull.items[0]).toMatchObject({
      id: unicodePost.postId,
      matchedMediaId: unicodePost.imageIds[1],
      matchedMediaIndex: 2
    });
    expect(unicodeFull.items[0]!.mediaItems).toHaveLength(3);
  });
});
