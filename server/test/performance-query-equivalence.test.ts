import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildReelQueue,
  rankReelCandidates,
  type ReelAffinitySignals,
  type ReelQueueSeed
} from '../src/utils/reels-utils.js';

const tempRoots: string[] = [];

// Reference O(N * F) implementation matching the original pre-heap buildReelQueue algorithm verbatim.
function referenceBuildReelQueue<T extends ReelQueueSeed>(
  candidates: T[],
  seed: number,
  signals: ReelAffinitySignals = {}
): T[] {
  const rankedCandidates = rankReelCandidates(candidates, seed, signals);
  const remaining = new Map<string, { entries: Array<{ candidate: T; score: number; rank: number }>; index: number }>();
  rankedCandidates.forEach((entry, rank) => {
    const slug = entry.candidate.folderSlug;
    const group = remaining.get(slug) ?? { entries: [], index: 0 };
    group.entries.push({ ...entry, rank });
    remaining.set(slug, group);
  });
  const queue: T[] = [];
  const folderCounts = new Map<string, number>();

  while (remaining.size > 0) {
    const previousFolderSlug = queue.at(-1)?.folderSlug ?? null;
    const secondaryPreviousFolderSlug = queue.at(-2)?.folderSlug ?? null;
    let bestFolder = '';
    let bestRank = Number.POSITIVE_INFINITY;
    let bestAdjustedScore = Number.NEGATIVE_INFINITY;

    for (const [slug, group] of remaining) {
      const entry = group.entries[group.index];
      if (!entry) continue;

      let adjustedScore = entry.score;
      const hasAlternativeFolder = remaining.size > 1;
      if (hasAlternativeFolder && previousFolderSlug && entry.candidate.folderSlug === previousFolderSlug) {
        adjustedScore -= 0.5;
      }
      if (hasAlternativeFolder && secondaryPreviousFolderSlug && entry.candidate.folderSlug === secondaryPreviousFolderSlug) {
        adjustedScore -= 0.15;
      }
      adjustedScore -= (folderCounts.get(entry.candidate.folderSlug) ?? 0) * 0.03;

      if (adjustedScore > bestAdjustedScore || (adjustedScore === bestAdjustedScore && entry.rank < bestRank)) {
        bestAdjustedScore = adjustedScore;
        bestFolder = slug;
        bestRank = entry.rank;
      }
    }

    const group = remaining.get(bestFolder)!;
    const nextEntry = group.entries[group.index++];
    if (!nextEntry) break;
    queue.push(nextEntry.candidate);
    if (group.index >= group.entries.length) remaining.delete(bestFolder);
    folderCounts.set(nextEntry.candidate.folderSlug, (folderCounts.get(nextEntry.candidate.folderSlug) ?? 0) + 1);
  }
  return queue;
}

async function setupIsolatedDb() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-perf-equiv-'));
  tempRoots.push(root);
  const dbDir = path.join(root, 'db');
  const galleryDir = path.join(root, 'gallery');
  await fs.mkdir(dbDir, { recursive: true });
  await fs.mkdir(galleryDir, { recursive: true });

  vi.resetModules();
  process.env.NODE_ENV = 'test';
  process.env.DATA_ROOT = root;
  process.env.DB_DIR = dbDir;
  process.env.GALLERY_ROOT = galleryDir;
  process.env.THUMBNAILS_DIR = path.join(root, 'thumbnails');
  process.env.PREVIEWS_DIR = path.join(root, 'previews');
  process.env.BACKUP_ROOT = path.join(root, 'backup');
  process.env.COSGALLERY_TEST_ISOLATED_ROOT = root;

  const { databaseManager } = await import('../src/db/database.js');
  const { folderRepository, imageRepository, likeRepository, postRepository } = await import('../src/db/repositories.js');
  const { storageService } = await import('../src/services/storage-service.js');
  storageService.refreshAvailability();

  return { databaseManager, folderRepository, imageRepository, likeRepository, postRepository };
}

afterEach(async () => {
  try {
    const { databaseManager } = await import('../src/db/database.js');
    databaseManager.close();
  } catch {
    // ignore
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('performance query and algorithm equivalence', () => {
  it('heap-based buildReelQueue matches reference O(N*F) output bit-for-bit across diverse topologies and seeds', () => {
    // Deterministic PRNG for purely synthetic candidates.
    let state = 0x12345678;
    const nextInt = (max: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state % max;
    };

    const topologies = [
      { folders: 1, items: 20 },
      { folders: 2, items: 40 },
      { folders: 3, items: 60 },
      { folders: 25, items: 300 },
      { folders: 120, items: 600 }
    ];

    for (const topo of topologies) {
      const candidates: ReelQueueSeed[] = [];
      for (let i = 1; i <= topo.items; i += 1) {
        const folderIndex = nextInt(topo.folders) + 1;
        const ts = 1_700_000_000_000 + nextInt(100_000_000);
        candidates.push({
          id: i,
          folderSlug: `synth-folder-${folderIndex}`,
          width: nextInt(2) === 0 ? 1080 : 1920,
          height: nextInt(2) === 0 ? 1920 : 1080,
          durationMs: nextInt(5) === 0 ? null : 5_000 + nextInt(140_000),
          sortTimestamp: ts,
          takenAt: nextInt(3) === 0 ? null : ts,
          likedAt: nextInt(6) === 0 ? '2026-01-01T00:00:00.000Z' : null
        });
      }

      for (const seed of [1, 42, 20261204, 999999]) {
        const signals: ReelAffinitySignals = {
          lastOpenedFolderSlug: 'synth-folder-1',
          recentOpenedFolderSlugs: ['synth-folder-2', 'synth-folder-3']
        };
        const expected = referenceBuildReelQueue(candidates, seed, signals).map((c) => c.id);
        const actual = buildReelQueue(candidates, seed, signals).map((c) => c.id);
        expect(actual).toEqual(expected);
      }
    }

    // Equal-score tie-breaking edge case (all identical timestamps/dimensions/durations)
    const tied: ReelQueueSeed[] = Array.from({ length: 30 }, (_, idx) => ({
      id: idx + 1,
      folderSlug: `tied-${(idx % 4) + 1}`,
      width: 1080,
      height: 1920,
      durationMs: 20_000,
      sortTimestamp: 1_700_000_000_000,
      takenAt: 1_700_000_000_000,
      likedAt: null
    }));
    expect(buildReelQueue(tied, 0).map((c) => c.id)).toEqual(referenceBuildReelQueue(tied, 0).map((c) => c.id));
  });

  it('local-time range expansion for Moments matches SQLite strftime across leap years and year boundaries', async () => {
    const { databaseManager, folderRepository, imageRepository, postRepository } = await setupIsolatedDb();
    const db = databaseManager.connection;

    const folder = folderRepository.upsert({
      slug: 'moments-synth',
      name: 'Moments Synth',
      folderPath: 'moments-synth'
    });

    const dates = [
      new Date(2020, 1, 29, 0, 0, 1),   // 2020-02-29 leap day
      new Date(2020, 1, 29, 23, 59, 59),
      new Date(2021, 2, 1, 0, 0, 0),    // 2021-03-01 non-leap boundary
      new Date(2022, 11, 31, 23, 30, 0),// 2022-12-31 year boundary
      new Date(2023, 0, 1, 0, 30, 0),   // 2023-01-01 year boundary
      new Date(2024, 1, 29, 12, 0, 0),  // 2024-02-29 leap day
      new Date(2025, 11, 4, 8, 15, 0),  // 2025-12-04
      new Date(2026, 11, 4, 8, 15, 0)   // 2026-12-04 (excluded when maxYearExclusive=2026)
    ];

    dates.forEach((date, index) => {
      const ts = date.getTime();
      imageRepository.upsert({
        folderId: folder.id,
        filename: `moment_${index}.jpg`,
        extension: '.jpg',
        relativePath: `moments-synth/moment_${index}.jpg`,
        absolutePath: `/synthetic/moments-synth/moment_${index}.jpg`,
        fileSize: 1024 + index,
        width: 800,
        height: 1200,
        mediaType: 'image',
        mimeType: 'image/jpeg',
        durationMs: null,
        isAnimated: false,
        fingerprint: `m-fp-${index}`,
        mtimeMs: ts,
        firstSeenAt: ts,
        sortTimestamp: ts,
        takenAt: ts,
        takenAtSource: 'exif',
        exifJson: null,
        thumbnailPath: `t/${index}.webp`,
        previewPath: `p/${index}.webp`
      });
    });

    const testCases = [
      { keys: ['02-29'], maxYear: 2026 },
      { keys: ['02-28', '02-29', '03-01'], maxYear: 2026 },
      { keys: ['12-30', '12-31', '01-01', '01-02'], maxYear: 2026 },
      { keys: ['12-04'], maxYear: 2026 },
      { keys: ['12-04'], maxYear: 2025 }
    ];

    for (const tc of testCases) {
      const placeholders = tc.keys.map(() => '?').join(', ');
      const expectedRows = db.prepare(
        `SELECT id FROM posts
         WHERE is_deleted = 0 AND is_trashed = 0
           AND strftime('%m-%d', COALESCE(taken_at, sort_timestamp) / 1000, 'unixepoch', 'localtime') IN (${placeholders})
           AND CAST(strftime('%Y', COALESCE(taken_at, sort_timestamp) / 1000, 'unixepoch', 'localtime') AS INTEGER) < ?
         ORDER BY COALESCE(taken_at, sort_timestamp) DESC, sort_timestamp DESC, id DESC`
      ).all(...tc.keys, tc.maxYear) as Array<{ id: number }>;

      expect(postRepository.countByMonthDayKeys(tc.keys, tc.maxYear)).toBe(expectedRows.length);
      expect(postRepository.listByMonthDayKeys(tc.keys, tc.maxYear, 1, 50, { hydrateMedia: false }).map((p) => p.id))
        .toEqual(expectedRows.map((r) => r.id));
    }
  });

  it('two-slice listRediscoverCandidates preserves exact liked-first order across offset boundaries', async () => {
    const { folderRepository, imageRepository, likeRepository, postRepository } = await setupIsolatedDb();

    const folder = folderRepository.upsert({
      slug: 'rediscover-synth',
      name: 'Rediscover Synth',
      folderPath: 'rediscover-synth'
    });

    const postIds: number[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const ts = 1_600_000_000_000 + i * 100_000;
      const img = imageRepository.upsert({
        folderId: folder.id,
        filename: `red_${i}.jpg`,
        extension: '.jpg',
        relativePath: `rediscover-synth/red_${i}.jpg`,
        absolutePath: `/synthetic/rediscover-synth/red_${i}.jpg`,
        fileSize: 2048 + i,
        width: 800,
        height: 1200,
        mediaType: 'image',
        mimeType: 'image/jpeg',
        durationMs: null,
        isAnimated: false,
        fingerprint: `r-fp-${i}`,
        mtimeMs: ts,
        firstSeenAt: ts,
        sortTimestamp: ts,
        takenAt: ts,
        takenAtSource: 'exif',
        exifJson: null,
        thumbnailPath: `rt/${i}.webp`,
        previewPath: `rp/${i}.webp`
      });
      postIds.push(postRepository.findByImageId(img.id)!.id);
    }

    // Like posts #2, #5, #8 (middle timestamps)
    likeRepository.upsert(postIds[1]!);
    likeRepository.upsert(postIds[4]!);
    likeRepository.upsert(postIds[7]!);

    const cutoff = 1_700_000_000_000;
    const expectedAll = [
      postIds[7]!, postIds[4]!, postIds[1]!, // liked DESC
      postIds[9]!, postIds[8]!, postIds[6]!, postIds[5]!, postIds[3]!, postIds[2]!, postIds[0]! // unliked DESC
    ];

    expect(postRepository.listRediscoverCandidates(0, 10, cutoff, { hydrateMedia: false }).map((p) => p.id)).toEqual(expectedAll);
    expect(postRepository.listRediscoverCandidates(1, 4, cutoff, { hydrateMedia: false }).map((p) => p.id)).toEqual(expectedAll.slice(1, 5));
    expect(postRepository.listRediscoverCandidates(3, 4, cutoff, { hydrateMedia: false }).map((p) => p.id)).toEqual(expectedAll.slice(3, 7));
    expect(postRepository.listRediscoverCandidates(5, 10, cutoff, { hydrateMedia: false }).map((p) => p.id)).toEqual(expectedAll.slice(5));
  });

  it('streams active relocation rows in ascending order and matches folder shortcut snapshots', async () => {
    const { databaseManager, folderRepository, imageRepository } = await setupIsolatedDb();
    const db = databaseManager.connection;

    expect(folderRepository.hasAny()).toBe(false);
    const folder = folderRepository.upsert({
      slug: 'reloc-synth',
      name: 'Reloc Synth',
      folderPath: 'reloc-synth'
    });
    expect(folderRepository.hasAny()).toBe(true);

    const ts = 1_700_000_000_000;
    const img1 = imageRepository.upsert({
      folderId: folder.id,
      filename: 'a.jpg',
      extension: '.jpg',
      relativePath: 'reloc-synth/a.jpg',
      absolutePath: '/synthetic/reloc-synth/a.jpg',
      fileSize: 1000,
      width: 640,
      height: 480,
      mediaType: 'image',
      mimeType: 'image/jpeg',
      durationMs: null,
      isAnimated: false,
      fingerprint: 'fp-a',
      mtimeMs: ts,
      firstSeenAt: new Date(ts).toISOString(),
      sortTimestamp: ts,
      takenAt: ts,
      takenAtSource: 'exif',
      exifJson: null,
      thumbnailPath: 'reloc/a.webp',
      previewPath: 'reloc/a-p.webp'
    });
    const img2 = imageRepository.upsert({
      folderId: folder.id,
      filename: 'b.mp4',
      extension: '.mp4',
      relativePath: 'reloc-synth/b.mp4',
      absolutePath: '/synthetic/reloc-synth/b.mp4',
      fileSize: 2000,
      width: 1280,
      height: 720,
      mediaType: 'video',
      mimeType: 'video/mp4',
      durationMs: 3000,
      isAnimated: false,
      fingerprint: 'fp-b',
      mtimeMs: ts + 1000,
      firstSeenAt: new Date(ts + 1000).toISOString(),
      sortTimestamp: ts + 1000,
      takenAt: ts + 1000,
      takenAtSource: 'mtime',
      exifJson: null,
      thumbnailPath: 'reloc/b.webp',
      previewPath: 'reloc/b-p.mp4',
      playbackStrategy: null
    });
    const img3 = imageRepository.upsert({
      folderId: folder.id,
      filename: 'c.jpg',
      extension: '.jpg',
      relativePath: 'reloc-synth/c.jpg',
      absolutePath: '/synthetic/reloc-synth/c.jpg',
      fileSize: 3000,
      width: 640,
      height: 480,
      mediaType: 'image',
      mimeType: 'image/jpeg',
      durationMs: null,
      isAnimated: false,
      fingerprint: 'fp-c',
      mtimeMs: ts + 2000,
      firstSeenAt: new Date(ts + 2000).toISOString(),
      sortTimestamp: ts + 2000,
      takenAt: ts + 2000,
      takenAtSource: 'mtime',
      exifJson: null,
      thumbnailPath: 'reloc/c.webp',
      previewPath: 'reloc/c-p.webp'
    });
    db.prepare("UPDATE images SET playback_strategy = '' WHERE id = ?").run(img2.id);
    db.prepare('UPDATE images SET is_deleted = 1 WHERE id = ?').run(img3.id);

    // Streaming iterator returns only active rows and cleanly handles early break.
    const streamed: string[] = [];
    for (const row of imageRepository.iterateActiveRelocationCheck()) {
      streamed.push(row.relative_path);
    }
    expect(streamed).toEqual(['reloc-synth/a.jpg', 'reloc-synth/b.mp4']);

    let firstOnly: string | null = null;
    for (const row of imageRepository.iterateActiveRelocationCheck()) {
      firstOnly = row.relative_path;
      break;
    }
    expect(firstOnly).toBe('reloc-synth/a.jpg');

    const snapshot = imageRepository.getFolderShortcutSnapshot(folder.id);
    expect([...snapshot.activeRelativePaths].sort()).toEqual(['reloc-synth/a.jpg', 'reloc-synth/b.mp4']);
    expect(snapshot.hasMissingTimestampMetadata).toBe(false);
    expect(snapshot.hasMissingPlaybackStrategy).toBe(true);

    const byRelMap = imageRepository.getByRelativePaths([
      'reloc-synth/a.jpg',
      'reloc-synth/c.jpg',
      'reloc-synth/missing.jpg'
    ]);
    expect(byRelMap.get('reloc-synth/a.jpg')?.id).toBe(img1.id);
    expect(byRelMap.get('reloc-synth/c.jpg')?.id).toBe(img3.id);
    expect(byRelMap.get('reloc-synth/c.jpg')?.is_deleted).toBe(1);
    expect(byRelMap.has('reloc-synth/missing.jpg')).toBe(false);
    expect(img2.id).toBeGreaterThan(img1.id);
  });

  it('extractImageExif parses camera metadata and GPS coordinates in a single pass', async () => {
    const { default: sharp } = await import('sharp');
    const { extractImageExif } = await import('../src/utils/exif-utils.js');
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cg-exif-singlepass-'));
    try {
      const samplePath = path.join(tmpDir, 'gps-sample.jpg');
      await sharp({
        create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 40, b: 60 } }
      })
        .jpeg()
        .withExif({
          IFD0: { Make: 'SynthCam', Model: 'Model-9' },
          IFD2: { DateTimeOriginal: '2024:03:14 09:26:53', ISO: '200' },
          IFD3: {
            GPSLatitudeRef: 'N',
            GPSLatitude: '37/1 46/1 2964/100',
            GPSLongitudeRef: 'W',
            GPSLongitude: '122/1 25/1 984/100',
            GPSAltitude: '152/10'
          }
        })
        .toFile(samplePath);

      const extracted = await extractImageExif(samplePath);
      expect(extracted.takenAt).not.toBeNull();
      expect(extracted.exif?.cameraMake).toBe('SynthCam');
      expect(extracted.exif?.cameraModel).toBe('Model-9');
      expect(extracted.exif?.latitude).toBeCloseTo(37.7749, 4);
      expect(extracted.exif?.longitude).toBeCloseTo(-122.4194, 4);
      expect(extracted.exif?.altitudeMeters).toBeCloseTo(15.2, 2);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('isolates fast image generation queue from saturated video generation queue', async () => {
    const { imageGenerationLimit, videoGenerationLimit } = await import('../src/services/media-generation-queue.js');
    let releaseVideos!: () => void;
    const videoGate = new Promise<void>((resolve) => {
      releaseVideos = resolve;
    });
    const blockedVideos = [
      videoGenerationLimit(() => videoGate),
      videoGenerationLimit(() => videoGate),
      videoGenerationLimit(() => videoGate)
    ];

    try {
      const imageResult = await imageGenerationLimit(async () => 'image-fast-path');
      expect(imageResult).toBe('image-fast-path');
    } finally {
      releaseVideos();
      await Promise.all(blockedVideos);
    }
  });
});
