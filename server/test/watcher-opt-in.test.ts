import { EventEmitter } from 'node:events';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class FakeFSWatcher extends EventEmitter {
  close: ReturnType<typeof vi.fn>;

  constructor(closeMock: ReturnType<typeof vi.fn>) {
    super();
    this.close = closeMock;
  }
}

describe.sequential('watcher opt-in and bounded queue', () => {
  const galleryRoot = path.resolve(path.sep, 'gallery');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  async function loadWatcherHarness(options: {
    isDevelopment?: boolean;
    galleryWatchEnabled?: boolean;
    scanAllImpl?: (...args: unknown[]) => Promise<unknown>;
    scanChangedPathsImpl?: (...args: unknown[]) => Promise<unknown>;
  } = {}) {
    const closeMock = vi.fn().mockResolvedValue(undefined);
    const fakeWatcher = new FakeFSWatcher(closeMock);
    const watchMock = vi.fn(() => fakeWatcher);
    const scanAllMock = vi.fn(options.scanAllImpl ?? (async () => ({ status: 'completed' })));
    const scanChangedPathsMock = vi.fn(options.scanChangedPathsImpl ?? (async () => ({ status: 'completed' })));
    const invalidateCacheMock = vi.fn();
    const logErrorMock = vi.fn();
    const logInfoMock = vi.fn();

    vi.doMock('chokidar', () => ({
      default: { watch: watchMock }
    }));
    vi.doMock('../src/config/env.js', () => ({
      appConfig: {
        isDevelopment: options.isDevelopment ?? true,
        galleryWatchEnabled: options.galleryWatchEnabled ?? false,
        galleryRoot,
        galleryExcludedFolders: [],
        managedGalleryRelativeIgnores: []
      }
    }));
    vi.doMock('../src/services/storage-service.js', () => ({
      storageService: {
        refreshAvailability: () => ({ libraryAvailable: true, reason: null })
      }
    }));
    vi.doMock('../src/db/database-open-guard.js', () => ({
      isStoragePersistentWritable: () => true
    }));
    vi.doMock('../src/db/repositories.js', () => ({
      appSettingsRepository: {
        get: () => null
      }
    }));
    vi.doMock('../src/services/scanner-service.js', () => ({
      scannerService: {
        scanAll: scanAllMock,
        scanChangedPaths: scanChangedPathsMock
      }
    }));
    vi.doMock('../src/services/gallery-statistics-cache.js', () => ({
      invalidateGalleryStatisticsCache: invalidateCacheMock
    }));
    vi.doMock('../src/services/log-service.js', () => ({
      log: {
        info: logInfoMock,
        error: logErrorMock
      }
    }));

    const { watcherService } = await import('../src/services/watcher-service.js');
    return {
      watcherService,
      fakeWatcher,
      watchMock,
      closeMock,
      scanAllMock,
      scanChangedPathsMock,
      invalidateCacheMock,
      logErrorMock,
      emitEvent: (eventName: string, relativePath: string) => {
        fakeWatcher.emit('all', eventName, path.join(galleryRoot, relativePath));
      },
      emitError: (error: unknown) => {
        fakeWatcher.emit('error', error);
      }
    };
  }

  it('does not start in development when GALLERY_WATCH_ENABLED is false (default)', async () => {
    const harness = await loadWatcherHarness({ isDevelopment: true, galleryWatchEnabled: false });
    await harness.watcherService.start();
    expect(harness.watchMock).not.toHaveBeenCalled();
  });

  it('does not start in production even when GALLERY_WATCH_ENABLED is true', async () => {
    const harness = await loadWatcherHarness({ isDevelopment: false, galleryWatchEnabled: true });
    await harness.watcherService.start();
    expect(harness.watchMock).not.toHaveBeenCalled();
  });

  it('starts in development when GALLERY_WATCH_ENABLED is true and debounces incremental file changes', async () => {
    const harness = await loadWatcherHarness({ isDevelopment: true, galleryWatchEnabled: true });
    await harness.watcherService.start();
    expect(harness.watchMock).toHaveBeenCalledWith(galleryRoot, { ignoreInitial: true });

    harness.emitEvent('add', 'creatorA/work1/01.jpg');
    harness.emitEvent('change', 'creatorA/work1/02.jpg');

    await vi.advanceTimersByTimeAsync(700);
    expect(harness.scanChangedPathsMock).toHaveBeenCalledTimes(1);
    expect(harness.scanChangedPathsMock).toHaveBeenCalledWith(
      ['creatorA/work1/01.jpg', 'creatorA/work1/02.jpg'],
      'watcher'
    );
    expect(harness.invalidateCacheMock).toHaveBeenCalledTimes(1);

    await harness.watcherService.stop();
    expect(harness.closeMock).toHaveBeenCalledTimes(1);
  });

  it('caps pendingPaths at 512 and escalates to a full watcher rescan without derivative migration', async () => {
    const harness = await loadWatcherHarness({ isDevelopment: true, galleryWatchEnabled: true });
    await harness.watcherService.start();

    for (let i = 0; i < 513; i += 1) {
      harness.emitEvent('add', `creatorA/work1/img-${i}.jpg`);
    }

    await vi.advanceTimersByTimeAsync(700);
    expect(harness.scanChangedPathsMock).not.toHaveBeenCalled();
    expect(harness.scanAllMock).toHaveBeenCalledTimes(1);
    expect(harness.scanAllMock).toHaveBeenCalledWith('watcher', { allowDerivativeMigration: false });
    await harness.watcherService.stop();
  });

  it('prevents overlapping batches, handles errors without crashing, and drops stale work on stop()', async () => {
    let resolveFirst!: () => void;
    const harness = await loadWatcherHarness({
      isDevelopment: true,
      galleryWatchEnabled: true,
      scanChangedPathsImpl: vi
        .fn()
        .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }))
        .mockRejectedValueOnce(new Error('disk busy'))
    });

    await harness.watcherService.start();
    harness.emitEvent('add', 'creatorA/work1/first.jpg');
    await vi.advanceTimersByTimeAsync(700);
    expect(harness.scanChangedPathsMock).toHaveBeenCalledTimes(1);

    // Queue a second file while first batch is still running -> must NOT overlap.
    harness.emitEvent('add', 'creatorA/work1/second.jpg');
    await vi.advanceTimersByTimeAsync(700);
    expect(harness.scanChangedPathsMock).toHaveBeenCalledTimes(1);

    // Finish first batch -> schedules follow-up batch for second.jpg.
    resolveFirst();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(700);
    expect(harness.scanChangedPathsMock).toHaveBeenCalledTimes(2);
    expect(harness.logErrorMock).toHaveBeenCalledWith('Gallery watcher scan failed', 'disk busy');

    // Queue a third event and stop before debounce expires -> must NOT scan.
    harness.emitEvent('add', 'creatorA/work1/third.jpg');
    await harness.watcherService.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(harness.scanChangedPathsMock).toHaveBeenCalledTimes(2);
  });

  it('awaits in-flight batches on stop() and waitForIdle(), and ignores ServiceShuttingDownError cleanly', async () => {
    const { ServiceShuttingDownError } = await import('../src/services/shutdown-coordinator.js');
    let rejectBatch!: (reason?: unknown) => void;
    const harness = await loadWatcherHarness({
      isDevelopment: true,
      galleryWatchEnabled: true,
      scanChangedPathsImpl: () => new Promise<void>((_resolve, reject) => {
        rejectBatch = reject;
      })
    });

    await harness.watcherService.start();
    harness.emitEvent('add', 'creatorA/work1/in-flight.jpg');
    await vi.advanceTimersByTimeAsync(700);
    expect(harness.scanChangedPathsMock).toHaveBeenCalledTimes(1);

    // stop({ waitForIdle: false }) closes chokidar immediately without waiting for the batch.
    await harness.watcherService.stop({ waitForIdle: false });
    expect(harness.closeMock).toHaveBeenCalledTimes(1);

    let idleSettled = false;
    const waitPromise = harness.watcherService.waitForIdle().then(() => {
      idleSettled = true;
    });
    await Promise.resolve();
    expect(idleSettled).toBe(false);

    // Rejecting with ServiceShuttingDownError finishes the batch without error logging or cache invalidation.
    rejectBatch(new ServiceShuttingDownError());
    await waitPromise;
    expect(idleSettled).toBe(true);
    expect(harness.logErrorMock).not.toHaveBeenCalled();
    expect(harness.invalidateCacheMock).not.toHaveBeenCalled();
  });

  it('subscribes to chokidar error events, logs without crashing, and keeps watching subsequent changes', async () => {
    const harness = await loadWatcherHarness({ isDevelopment: true, galleryWatchEnabled: true });
    await harness.watcherService.start();

    expect(harness.fakeWatcher.listenerCount('error')).toBeGreaterThanOrEqual(1);

    const epermError = Object.assign(new Error('EPERM: operation not permitted, watch'), { code: 'EPERM' });
    expect(() => harness.emitError(epermError)).not.toThrow();
    expect(() => harness.emitError('transient watch warning')).not.toThrow();
    expect(harness.logErrorMock).toHaveBeenNthCalledWith(1, 'Gallery watcher error', epermError.message);
    expect(harness.logErrorMock).toHaveBeenNthCalledWith(2, 'Gallery watcher error', 'transient watch warning');

    // Subsequent file events continue to schedule and execute scans normally.
    harness.emitEvent('add', 'creatorA/work1/recovered.jpg');
    await vi.advanceTimersByTimeAsync(700);
    expect(harness.scanChangedPathsMock).toHaveBeenCalledTimes(1);
    expect(harness.scanChangedPathsMock).toHaveBeenCalledWith(['creatorA/work1/recovered.jpg'], 'watcher');

    // Late error events after stop() are ignored cleanly without throwing or logging.
    harness.logErrorMock.mockClear();
    await harness.watcherService.stop();
    expect(() => harness.emitError(new Error('late close error'))).not.toThrow();
    expect(harness.logErrorMock).not.toHaveBeenCalled();
  });
});
