import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const deps = vi.hoisted(() => ({
  events: [] as string[],
  listen: vi.fn(),
  handleStartup: vi.fn(),
  startWorker: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  recoverDeletion: vi.fn(),
  recoverInterruptedUnpacks: vi.fn(),
}));

vi.mock('node:http', () => ({ createServer: () => ({
  on: vi.fn(), listen: deps.listen, close: vi.fn(),
}) }));
vi.mock('../src/config/env.js', () => ({ appConfig: {
  isDevelopment: false, nodeEnv: 'production', host: '127.0.0.1', port: 4141,
  dataRoot: '/tmp/cosgallery-test-data', galleryRoot: '/tmp/cosgallery-test-gallery',
  localIngestStartupScan: false,
  backupAutomatic: { enabled: false, intervalHours: 24, retainDaily: 7, retainWeekly: 4 },
} }));
vi.mock('../src/app.js', () => ({ createApp: vi.fn(() => ({})) }));
vi.mock('../src/db/repositories.js', () => ({
  appSettingsRepository: {
    get: vi.fn(), set: vi.fn(), delete: vi.fn(),
  },
  collectionRepository: {
    ensureDefaultCollection: vi.fn(), repairDefaultMemberships: vi.fn(() => 0),
  },
  scanRunRepository: {
    recoverInterrupted: vi.fn(() => 0),
  },
}));
vi.mock('../src/services/storage-service.js', () => ({
  storageService: { isPersistentDatabaseWritable: vi.fn(() => true) },
}));
vi.mock('../src/services/log-service.js', () => ({ log: {
  info: deps.info, error: deps.error, table: vi.fn(),
} }));
vi.mock('../src/services/permanent-deletion-service.js', () => ({
  permanentDeletionService: { recoverPendingDeletions: deps.recoverDeletion },
}));
vi.mock('../src/services/upstream/safe-archive-unpacker.js', () => ({
  SafeArchiveUnpacker: class {
    recoverInterruptedJobs = deps.recoverInterruptedUnpacks;
  },
}));
vi.mock('../src/services/scanner-service.js', () => ({
  scannerService: { handleStartup: deps.handleStartup, stopActiveOperationForShutdown: vi.fn() },
}));
vi.mock('../src/services/watcher-service.js', () => ({ watcherService: { stop: vi.fn(), waitForIdle: vi.fn() } }));
vi.mock('../src/services/resource-catalog-updater.js', () => ({
  startResourceCatalogUpdater: deps.startWorker, stopResourceCatalogUpdater: vi.fn(),
}));

let originalExitCode: typeof process.exitCode;
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  originalExitCode = process.exitCode;
  // Import the real entry point without registering signals in the test runner.
  vi.spyOn(process, 'on').mockImplementation(() => process);
  deps.events.length = 0;
  deps.recoverDeletion.mockResolvedValue(undefined);
  deps.recoverInterruptedUnpacks.mockResolvedValue({
    recoveredJobCount: 0,
    revertedTaskCount: 0,
    cleanedDirCount: 0,
    recoveredJobIds: [],
  });
  deps.handleStartup.mockImplementation(() => { deps.events.push('scanner'); return 'idle'; });
  deps.listen.mockImplementation((_port, _host, ready: () => void) => {
    deps.events.push('listen'); ready();
  });
  deps.startWorker.mockImplementation(() => { deps.events.push('worker'); });
});

afterEach(() => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('actual HTTP entry catalog startup ordering', () => {
  it('routes synchronous scanner/settings failure to bootstrap and never listens or starts a worker', async () => {
    const failure = new Error('database is locked');
    deps.handleStartup.mockImplementation(() => { throw failure; });
    await import('../src/index.js');
    await settle();
    expect(deps.error).toHaveBeenCalledWith('Server startup failed', failure);
    expect(process.exitCode).toBe(1);
    expect(deps.listen).not.toHaveBeenCalled();
    expect(deps.startWorker).not.toHaveBeenCalled();
  });

  it('listens after scanner writes and starts the independent catalog writer directly without legacy local-ingest startup', async () => {
    await import('../src/index.js');
    await settle();
    expect(deps.events).toEqual(['scanner', 'listen', 'worker']);
    expect(deps.info).toHaveBeenCalledWith('HTTP server listening on http://127.0.0.1:4141');
    expect(deps.recoverInterruptedUnpacks).toHaveBeenCalledOnce();
    expect(deps.startWorker).toHaveBeenCalledOnce();
    expect(deps.error).not.toHaveBeenCalled();
  });

  it('still starts database-only catalog updates when gallery startup is blocked', async () => {
    deps.handleStartup.mockReturnValue('blocked');
    await import('../src/index.js');
    await settle();
    expect(deps.listen).toHaveBeenCalledOnce();
    expect(deps.startWorker).toHaveBeenCalledOnce();
  });

  it.each(['idle', 'blocked'])('handles worker construction failure on %s path without escaping startup', async (action) => {
    deps.handleStartup.mockReturnValue(action);
    const failure = new Error('worker creation failed');
    deps.startWorker.mockImplementation(() => { throw failure; });
    await import('../src/index.js');
    await settle();
    expect(deps.listen).toHaveBeenCalledOnce();
    expect(deps.error).toHaveBeenCalledWith(
      'Resource catalog updater could not start; pending generations retained', failure,
    );
    expect(deps.error).not.toHaveBeenCalledWith('Server startup failed', expect.anything());
    expect(process.exitCode).toBe(originalExitCode);
  });
});
