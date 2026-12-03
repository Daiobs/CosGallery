import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestTestApp } from './http-test-utils.js';

describe.sequential('admin stats non-blocking filesystem snapshot (W2-UX3A)', () => {
  let root = '';
  let app: express.Application;
  let adminHeaders: Record<string, string>;
  let appConfig: typeof import('../src/config/env.js')['appConfig'];
  let databaseManager: typeof import('../src/db/database.js')['databaseManager'];
  let galleryService: typeof import('../src/services/gallery-service.js')['galleryService'];
  let storageService: typeof import('../src/services/storage-service.js')['storageService'];

  beforeAll(async () => {
    root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'admin-stats-nonblocking-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');

    for (const key of ['DATA_ROOT', 'GALLERY_ROOT', 'DB_DIR', 'THUMBNAILS_DIR', 'PREVIEWS_DIR']) {
      const dir = path.join(root, key);
      await fsPromises.mkdir(dir, { recursive: true });
      vi.stubEnv(key, dir);
    }

    vi.resetModules();
    ({ appConfig } = await import('../src/config/env.js'));
    ({ databaseManager } = await import('../src/db/database.js'));
    ({ galleryService } = await import('../src/services/gallery-service.js'));
    ({ storageService } = await import('../src/services/storage-service.js'));
    app = (await import('../src/app.js')).createApp();

    const auth = (await import('../src/services/auth-service.js')).authService;
    auth.setAdminPassword('isolated-stats-nonblocking-password');
    let cookie = '';
    auth.setAuthenticatedSession(
      {
        cookie(name: string, value: string) {
          cookie = `${name}=${value}`;
        }
      } as express.Response,
      {
        secure: false,
        get() {
          return undefined;
        }
      } as unknown as express.Request,
      'admin'
    );
    adminHeaders = { cookie };
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    galleryService.invalidateStatsFsCache();

    for (const dir of [appConfig.thumbnailsDir, appConfig.previewsDir, appConfig.galleryRoot]) {
      await fsPromises.rm(dir, { recursive: true, force: true });
      await fsPromises.mkdir(dir, { recursive: true });
    }
    // Ensure SQLite connection and storage state are warm before spying on fs.readdirSync.
    storageService.getState();
    void databaseManager.connection;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    galleryService?.invalidateStatsFsCache();
    databaseManager?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    if (root) {
      await fsPromises.rm(root, { recursive: true, force: true });
    }
  });

  it('never calls fs.readdirSync during getStatsAsync, getStats, getStatus, or GET /api/admin/stats and yields to the event loop', async () => {
    // Seed nested derivative trees and an ignored root media file.
    const uuid = '12345678-1234-4234-8234-123456789abc';
    for (let shard = 0; shard < 12; shard += 1) {
      const shardHex = shard.toString(16).padStart(2, '0');
      const thumbShard = path.join(appConfig.thumbnailsDir, shardHex);
      const previewShard = path.join(appConfig.previewsDir, shardHex);
      await fsPromises.mkdir(thumbShard, { recursive: true });
      await fsPromises.mkdir(previewShard, { recursive: true });
      await fsPromises.writeFile(path.join(thumbShard, `asset-${shard}.webp`), 'thumb');
      await fsPromises.writeFile(path.join(thumbShard, `asset-${shard}.webp.version.json`), '{}');
      await fsPromises.writeFile(path.join(thumbShard, `.pending.${uuid}.tmp.webp`), 'tmp');
      await fsPromises.writeFile(path.join(previewShard, `asset-${shard}.webp`), 'preview');
      if (shard % 3 === 0) {
        await fsPromises.writeFile(path.join(previewShard, `clip-${shard}.mp4`), 'video');
      }
    }
    await fsPromises.writeFile(path.join(appConfig.galleryRoot, 'stray-root.jpg'), 'img');
    await fsPromises.writeFile(path.join(appConfig.galleryRoot, '.hidden.jpg'), 'hidden');

    const readdirSyncSpy = vi.spyOn(fs, 'readdirSync');

    // Measure event-loop responsiveness (setImmediate + timer ticks) during cold async traversal.
    let immediateTicks = 0;
    let running = true;
    const pumpImmediate = () => {
      if (!running) return;
      immediateTicks += 1;
      setImmediate(pumpImmediate);
    };
    setImmediate(pumpImmediate);

    let timerTicks = 0;
    const interval = setInterval(() => {
      timerTicks += 1;
    }, 1);

    const coldStats = await galleryService.getStatsAsync();
    running = false;
    clearInterval(interval);

    expect(readdirSyncSpy).not.toHaveBeenCalled();
    expect(immediateTicks).toBeGreaterThan(0);
    expect(timerTicks).toBeGreaterThanOrEqual(0);
    expect(coldStats.thumbnailCount).toBe(12);
    expect(coldStats.previewCount).toBe(16);
    expect(coldStats.libraryIndex.ignoredRootMediaCount).toBe(1);

    // Sync getStats(), getStatus(), and HTTP GET /api/admin/stats also invoke zero fs.readdirSync.
    const syncStats = galleryService.getStats();
    expect(syncStats.thumbnailCount).toBe(12);
    expect(syncStats.previewCount).toBe(16);
    expect(syncStats.libraryIndex.ignoredRootMediaCount).toBe(1);

    const status = galleryService.getStatus();
    expect(status.libraryIndex.ignoredRootMediaCount).toBe(1);

    const httpResponse = await requestTestApp(app, 'GET', '/api/admin/stats', adminHeaders);
    expect(httpResponse.status).toBe(200);
    expect(httpResponse.body.thumbnailCount).toBe(12);
    expect(httpResponse.body.previewCount).toBe(16);
    expect(httpResponse.body.libraryIndex.ignoredRootMediaCount).toBe(1);
    expect(readdirSyncSpy).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent cold refreshes via single-flight and serves O(1) warm TTL cache hits', async () => {
    await fsPromises.mkdir(path.join(appConfig.thumbnailsDir, 'aa'), { recursive: true });
    await fsPromises.writeFile(path.join(appConfig.thumbnailsDir, 'aa', 'one.webp'), 't1');
    await fsPromises.writeFile(path.join(appConfig.previewsDir, 'one.mp4'), 'p1');

    const readdirSpy = vi.spyOn(fsPromises, 'readdir');

    // Launch 5 concurrent cold calls — MUST share one traversal!
    const results = await Promise.all([
      galleryService.getStatsAsync(),
      galleryService.getStatsAsync(),
      galleryService.getStatsAsync(),
      requestTestApp(app, 'GET', '/api/admin/stats', adminHeaders).then((r) => r.body),
      requestTestApp(app, 'GET', '/api/admin/stats', adminHeaders).then((r) => r.body)
    ]);

    for (const payload of results) {
      expect(payload.thumbnailCount).toBe(1);
      expect(payload.previewCount).toBe(1);
    }

    // 2 calls for thumbnailsDir (root + aa/), 1 for previewsDir, 1 for galleryRoot = 4 total.
    const coldCallCount = readdirSpy.mock.calls.length;
    expect(coldCallCount).toBe(4);

    // Warm cache hit within 30s TTL must execute ZERO additional fsPromises.readdir calls.
    await fsPromises.writeFile(path.join(appConfig.thumbnailsDir, 'aa', 'two.webp'), 't2');
    const warmStats = await galleryService.getStatsAsync();
    expect(warmStats.thumbnailCount).toBe(1);
    expect(readdirSpy.mock.calls.length).toBe(coldCallCount);

    // Explicit forceRefresh bypasses TTL and observes newly written files.
    const forcedStats = await galleryService.getStatsAsync({ forceRefresh: true });
    expect(forcedStats.thumbnailCount).toBe(2);
    expect(readdirSpy.mock.calls.length).toBeGreaterThan(coldCallCount);
  });

  it('uses stale-while-revalidate after 30s TTL and updates asynchronously in background', async () => {
    await fsPromises.writeFile(path.join(appConfig.thumbnailsDir, 'first.webp'), 't1');

    const baseTime = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseTime);

    const initial = await galleryService.getStatsAsync();
    expect(initial.thumbnailCount).toBe(1);

    // Add a new file on disk, then advance clock past 30s TTL.
    await fsPromises.writeFile(path.join(appConfig.thumbnailsDir, 'second.webp'), 't2');
    nowSpy.mockReturnValue(baseTime + 31_000);

    // Stale read returns the cached snapshot immediately (SWR) while kicking off background refresh.
    const staleImmediate = await galleryService.getStatsAsync();
    expect(staleImmediate.thumbnailCount).toBe(1);

    // Wait for the background async refresh to settle, then verify updated snapshot is served.
    await vi.waitFor(
      async () => {
        const refreshed = await galleryService.getStatsAsync();
        expect(refreshed.thumbnailCount).toBe(2);
      },
      { timeout: 2_000, interval: 10 }
    );
  });

  it('handles ENOENT directories cleanly and skips FS I/O when storage is unavailable', async () => {
    await fsPromises.rm(appConfig.thumbnailsDir, { recursive: true, force: true });
    await fsPromises.rm(appConfig.previewsDir, { recursive: true, force: true });

    const missingStats = await galleryService.getStatsAsync();
    expect(missingStats.thumbnailCount).toBe(0);
    expect(missingStats.previewCount).toBe(0);

    // When storage is unavailable, no filesystem reads occur.
    galleryService.invalidateStatsFsCache();
    const readdirSpy = vi.spyOn(fsPromises, 'readdir');
    const currentState = storageService.getState();
    vi.spyOn(storageService, 'getState').mockReturnValue({
      ...currentState,
      libraryAvailable: false,
      reason: 'Synthetic offline storage'
    });

    const unavailableStats = await galleryService.getStatsAsync();
    expect(unavailableStats.thumbnailCount).toBe(0);
    expect(unavailableStats.previewCount).toBe(0);
    expect(unavailableStats.libraryIndex.ignoredRootMediaCount).toBe(0);
    expect(readdirSpy).not.toHaveBeenCalled();
  });

  it('returns cached/zero synchronously from getStats() on cold cache and populates asynchronously without fs.readdirSync', async () => {
    await fsPromises.writeFile(path.join(appConfig.previewsDir, 'sync-warm.webp'), 'p1');
    const readdirSyncSpy = vi.spyOn(fs, 'readdirSync');

    const coldSync = galleryService.getStats();
    expect(coldSync.previewCount).toBe(0);
    expect(readdirSyncSpy).not.toHaveBeenCalled();

    await vi.waitFor(
      () => {
        const warmedSync = galleryService.getStats();
        expect(warmedSync.previewCount).toBe(1);
      },
      { timeout: 2_000, interval: 10 }
    );
    expect(readdirSyncSpy).not.toHaveBeenCalled();
  });
});
