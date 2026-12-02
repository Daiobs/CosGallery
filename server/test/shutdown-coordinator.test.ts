import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { initializePersistentDatabase } from '../src/db/init-database.js';
import { MaintenanceOperationLock } from '../src/services/maintenance-operation-lock.js';
import {
  SHUTDOWN_HOOK_PRIORITY,
  SERVICE_SHUTTING_DOWN_CODE,
  SERVICE_SHUTTING_DOWN_MESSAGE,
  ServiceShuttingDownError,
  ShutdownCoordinator
} from '../src/services/shutdown-coordinator.js';
import { requestTestApp } from './http-test-utils.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(testDir, '..');
const tsxLoader = pathToFileURL(path.join(serverRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function allocateEphemeralPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!port) {
    throw new Error('Failed to allocate ephemeral port for test');
  }
  return port;
}

function httpGetJson(
  port: number,
  urlPath: string,
  agent?: http.Agent
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'GET',
        agent
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            body: text ? (JSON.parse(text) as Record<string, unknown>) : {}
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe.sequential('W2-S4B ShutdownCoordinator, draining guard & clean DB close', () => {
  describe('1. Idempotent re-entry, ordering & failure classification', () => {
    it('executes every hook once and returns the exact same promise on double SIGINT / SIGTERM', async () => {
      const coordinator = new ShutdownCoordinator({ drainTimeoutMs: 5_000 });
      const gate = createDeferred<void>();
      const events: string[] = [];

      const closeIdleConnections = vi.fn(() => {
        events.push('http-close-idle');
      });
      const closeServer = vi.fn((cb?: (err?: Error) => void) => {
        events.push('http-close');
        cb?.();
      });
      coordinator.setHttpServer({
        listening: true,
        close: closeServer,
        closeIdleConnections
      });

      const stopWatcher = vi.fn(async () => {
        events.push('watcher');
      });
      const drainTask = vi.fn(async () => {
        events.push('drain-start');
        await gate.promise;
        events.push('drain-done');
      });
      const closeDb = vi.fn(() => {
        events.push('db-close');
      });

      coordinator.registerDrainHook('drain-task', drainTask, { priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK });
      coordinator.registerDrainHook('watcher', stopWatcher, { priority: SHUTDOWN_HOOK_PRIORITY.STOP_TRIGGERS });
      coordinator.setDatabaseCloseHook(closeDb);

      expect(coordinator.isDraining()).toBe(false);
      expect(coordinator.signal.aborted).toBe(false);

      const first = coordinator.shutdown('SIGINT');
      expect(coordinator.isDraining()).toBe(true);
      expect(coordinator.signal.aborted).toBe(true);
      expect(() => coordinator.assertNotDraining('unit test work')).toThrowError(ServiceShuttingDownError);

      const second = coordinator.shutdown('SIGINT');
      const third = coordinator.shutdown('SIGTERM');
      expect(second).toBe(first);
      expect(third).toBe(first);

      gate.resolve();
      const result = await first;

      // Calling shutdown again after completion still returns the same promise and re-runs nothing.
      const fourth = coordinator.shutdown('SIGTERM');
      expect(fourth).toBe(first);

      expect(result).toMatchObject({
        reason: 'SIGINT',
        timedOut: false,
        completedHooks: ['http-server', 'watcher', 'drain-task', 'database'],
        failedHooks: [],
        exitCode: 0
      });
      expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(closeServer).toHaveBeenCalledTimes(1);
      expect(closeIdleConnections).toHaveBeenCalledTimes(1);
      expect(stopWatcher).toHaveBeenCalledTimes(1);
      expect(drainTask).toHaveBeenCalledTimes(1);
      expect(closeDb).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        'http-close',
        'http-close-idle',
        'watcher',
        'drain-start',
        'drain-done',
        'db-close'
      ]);
    });

    it('respects unregister callbacks and distinguishes non-critical vs critical hook failures', async () => {
      const coordinator = new ShutdownCoordinator({ drainTimeoutMs: 5_000 });
      const removedHook = vi.fn();
      const unregister = coordinator.registerDrainHook('removed', removedHook, { priority: 5 });
      unregister();

      const closeDb = vi.fn();
      coordinator.registerDrainHook('soft-hook', () => {
        throw new Error('best-effort warning');
      }, { priority: 10, critical: false });
      coordinator.setDatabaseCloseHook(closeDb);

      const softResult = await coordinator.shutdown('SIGTERM');
      expect(removedHook).not.toHaveBeenCalled();
      expect(closeDb).toHaveBeenCalledTimes(1);
      expect(softResult.exitCode).toBe(0);
      expect(softResult.timedOut).toBe(false);
      expect(softResult.failedHooks).toEqual([
        { name: 'soft-hook', error: 'best-effort warning', critical: false, timedOut: false }
      ]);
      expect(softResult.completedHooks).toEqual(['database']);

      coordinator.resetForTest();
      expect(coordinator.isDraining()).toBe(false);
      expect(coordinator.signal.aborted).toBe(false);

      const afterCritical = vi.fn();
      const closeDbAfterCritical = vi.fn();
      coordinator.registerDrainHook('critical-hook', () => {
        throw new Error('critical failure');
      }, { priority: 10, critical: true });
      coordinator.registerDrainHook('later-hook', afterCritical, { priority: 50 });
      coordinator.setDatabaseCloseHook(closeDbAfterCritical);

      const criticalResult = await coordinator.shutdown('SIGINT');
      expect(afterCritical).toHaveBeenCalledTimes(1);
      expect(closeDbAfterCritical).toHaveBeenCalledTimes(1);
      expect(criticalResult.exitCode).toBe(1);
      expect(criticalResult.completedHooks).toEqual(['later-hook', 'database']);
      expect(criticalResult.failedHooks).toEqual([
        { name: 'critical-hook', error: 'critical failure', critical: true, timedOut: false }
      ]);
    });
  });

  describe('2. Active in-flight work completes cleanly BEFORE database close', () => {
    it('drains active maintenanceOperationLock exclusive task (scan / 2PC commit) before databaseManager.close()', async () => {
      const lock = new MaintenanceOperationLock();
      const coordinator = new ShutdownCoordinator({ drainTimeoutMs: 5_000 });
      const taskGate = createDeferred<void>();
      const taskStarted = createDeferred<void>();
      const order: string[] = [];

      const activeMaintenance = lock.runExclusive(async () => {
        order.push('maintenance:start');
        taskStarted.resolve();
        await taskGate.promise;
        order.push('maintenance:committed');
      });

      await taskStarted.promise;

      coordinator.registerDrainHook(
        'maintenance-operation-lock',
        () => lock.runExclusive(async () => {
          order.push('maintenance-lock:drained');
        }),
        { priority: SHUTDOWN_HOOK_PRIORITY.MAINTENANCE_LOCK }
      );
      coordinator.setDatabaseCloseHook(() => {
        order.push('database:closed');
      });

      const shutdownPromise = coordinator.shutdown('SIGTERM');
      await Promise.resolve();
      await Promise.resolve();

      // Database MUST NOT close while the exclusive maintenance task is still committing.
      expect(order).toEqual(['maintenance:start']);

      taskGate.resolve();
      await activeMaintenance;
      const result = await shutdownPromise;

      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(order).toEqual([
        'maintenance:start',
        'maintenance:committed',
        'maintenance-lock:drained',
        'database:closed'
      ]);
    });

    it('waits for mounted local-admission router idle hook before DB close and rejects new admission/review/ingest runs while draining', async () => {
      const root = await makeTempDir('cosgallery-shutdown-services-');
      const dbDir = path.join(root, 'data', 'db');
      const galleryRoot = path.join(root, 'data', 'gallery');
      await fs.mkdir(dbDir, { recursive: true });
      await fs.mkdir(galleryRoot, { recursive: true });
      initializePersistentDatabase({ databasePath: path.join(dbDir, 'gallery.sqlite') });

      vi.stubEnv('NODE_ENV', 'test');
      vi.stubEnv('DATA_ROOT', path.join(root, 'data'));
      vi.stubEnv('DB_DIR', dbDir);
      vi.stubEnv('GALLERY_ROOT', galleryRoot);
      vi.stubEnv('THUMBNAILS_DIR', path.join(root, 'data', 'thumbnails'));
      vi.stubEnv('PREVIEWS_DIR', path.join(root, 'data', 'previews'));
      vi.stubEnv('BACKUP_ROOT', path.join(root, 'backups'));

      const {
        shutdownCoordinator,
        ServiceShuttingDownError: DynamicServiceShuttingDownError
      } = await import('../src/services/shutdown-coordinator.js');
      const { createLocalAdmissionWebRouter } = await import('../src/routes/local-admission-web-routes.js');
      const { LocalAdmissionWebService } = await import('../src/services/local-admission-web-service.js');
      const { LocalReviewWebService } = await import('../src/services/local-review-web-service.js');
      const { localIngestService } = await import('../src/services/local-ingest-service.js');
      const { scannerService } = await import('../src/services/scanner-service.js');
      const { permanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
      const { libraryRelocationService } = await import('../src/services/library-relocation-service.js');
      const { databaseManager } = await import('../src/db/database.js');

      shutdownCoordinator.resetForTest();
      try {
        const order: string[] = [];
        const admissionGate = createDeferred<void>();

        const stubAdmissionService = {
          waitForIdle: vi.fn(async () => {
            order.push('admission:waiting');
            await admissionGate.promise;
            order.push('admission:idle');
          })
        } as unknown as InstanceType<typeof LocalAdmissionWebService>;

        createLocalAdmissionWebRouter(stubAdmissionService);

        shutdownCoordinator.setDatabaseCloseHook(() => {
          order.push('database:closed');
          databaseManager.close();
        });

        const shutdownPromise = shutdownCoordinator.shutdown('SIGTERM');
        await Promise.resolve();
        await Promise.resolve();

        // New runs across all three services must be rejected immediately while draining.
        const admissionService = new LocalAdmissionWebService(databaseManager.connection, galleryRoot);
        await expect(admissionService.execute('00000000-0000-0000-0000-000000000000', {})).rejects.toMatchObject({
          name: 'ServiceShuttingDownError',
          code: SERVICE_SHUTTING_DOWN_CODE,
          status: 503
        });

        const reviewService = new LocalReviewWebService(databaseManager.connection, { galleryRoot });
        expect(() => reviewService.create({})).toThrowError(DynamicServiceShuttingDownError);
        expect(() => reviewService.execute('session-1', {})).toThrowError(DynamicServiceShuttingDownError);
        expect(() => reviewService.retry('session-1', 'req-1')).toThrowError(DynamicServiceShuttingDownError);

        await expect(localIngestService.runJob(1)).rejects.toMatchObject({
          code: SERVICE_SHUTTING_DOWN_CODE,
          status: 503
        });
        await expect(localIngestService.runBatch()).rejects.toMatchObject({
          code: SERVICE_SHUTTING_DOWN_CODE,
          status: 503
        });
        await expect(localIngestService.scanInbox()).rejects.toMatchObject({
          code: SERVICE_SHUTTING_DOWN_CODE,
          status: 503
        });
        await expect(scannerService.scanAll('manual')).rejects.toMatchObject({
          code: SERVICE_SHUTTING_DOWN_CODE,
          status: 503
        });
        await expect(permanentDeletionService.deletePost(1)).rejects.toMatchObject({
          code: SERVICE_SHUTTING_DOWN_CODE,
          status: 503
        });
        expect(() => libraryRelocationService.applyRelocation(galleryRoot, { planDigest: 'x' })).toThrowError(
          DynamicServiceShuttingDownError
        );

        // Database close must still be waiting on the in-flight admission task.
        expect(order).toEqual(['admission:waiting']);

        admissionGate.resolve();
        const result = await shutdownPromise;
        expect(result.exitCode).toBe(0);
        expect(order).toEqual(['admission:waiting', 'admission:idle', 'database:closed']);
      } finally {
        shutdownCoordinator.resetForTest();
        databaseManager.close();
      }
    });

    it('supports configurable SHUTDOWN_DRAIN_TIMEOUT_MS with safe 30000ms default', async () => {
      const root = await makeTempDir('cosgallery-shutdown-env-');
      vi.stubEnv('NODE_ENV', 'test');
      vi.stubEnv('DATA_ROOT', path.join(root, 'data'));
      vi.stubEnv('DB_DIR', path.join(root, 'data', 'db'));
      vi.stubEnv('GALLERY_ROOT', path.join(root, 'data', 'gallery'));
      vi.stubEnv('THUMBNAILS_DIR', path.join(root, 'data', 'thumbnails'));
      vi.stubEnv('PREVIEWS_DIR', path.join(root, 'data', 'previews'));
      delete process.env.SHUTDOWN_DRAIN_TIMEOUT_MS;

      const defaultEnv = await import('../src/config/env.js');
      expect(defaultEnv.appConfig.shutdownDrainTimeoutMs).toBe(30_000);

      vi.resetModules();
      vi.stubEnv('SHUTDOWN_DRAIN_TIMEOUT_MS', '4500');
      const customEnv = await import('../src/config/env.js');
      expect(customEnv.appConfig.shutdownDrainTimeoutMs).toBe(4_500);
    });
  });

  describe('3. Bounded drain timeout', () => {
    it('triggers timedOut: true on a stuck hook, still runs DB close, and returns exitCode 1 without hanging', async () => {
      vi.useFakeTimers();

      const coordinator = new ShutdownCoordinator({ drainTimeoutMs: 500 });
      const lateRejectGate = createDeferred<void>();
      const closeDb = vi.fn();
      const skippedAfterStuck = vi.fn();

      coordinator.registerDrainHook('fast-hook', () => undefined, { priority: 10 });
      coordinator.registerDrainHook('stuck-hook', () => lateRejectGate.promise, { priority: 20 });
      coordinator.registerDrainHook('never-started-hook', skippedAfterStuck, { priority: 30 });
      coordinator.setDatabaseCloseHook(closeDb);

      const shutdownPromise = coordinator.shutdown('SIGTERM');
      await vi.advanceTimersByTimeAsync(500);

      const result = await shutdownPromise;

      // Even if the stuck hook rejects later, it must NOT cause an unhandled rejection.
      lateRejectGate.reject(new Error('late background failure'));
      await Promise.resolve();

      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.completedHooks).toEqual(['fast-hook', 'database']);
      expect(result.failedHooks).toHaveLength(1);
      expect(result.failedHooks[0]).toMatchObject({
        name: 'stuck-hook',
        critical: true,
        timedOut: true
      });
      expect(skippedAfterStuck).not.toHaveBeenCalled();
      expect(closeDb).toHaveBeenCalledTimes(1);
    });

    it('forces closeAllConnections() when HTTP server close exceeds drainTimeoutMs and still closes DB', async () => {
      vi.useFakeTimers();

      const coordinator = new ShutdownCoordinator({ drainTimeoutMs: 300 });
      const closeIdleConnections = vi.fn();
      const closeAllConnections = vi.fn();
      const closeDb = vi.fn();

      coordinator.setHttpServer({
        listening: true,
        close: vi.fn(() => {
          // Deliberately never invokes callback (simulates hung socket).
        }),
        closeIdleConnections,
        closeAllConnections
      });
      coordinator.setDatabaseCloseHook(closeDb);

      const shutdownPromise = coordinator.shutdown('SIGTERM');
      await vi.advanceTimersByTimeAsync(300);

      const result = await shutdownPromise;
      expect(closeIdleConnections).toHaveBeenCalledTimes(1);
      expect(closeAllConnections).toHaveBeenCalledTimes(1);
      expect(closeDb).toHaveBeenCalledTimes(1);
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.completedHooks).toEqual(['database']);
      expect(result.failedHooks[0]).toMatchObject({
        name: 'http-server',
        timedOut: true,
        critical: true
      });
    });

    it('still invokes STOP_TRIGGERS best-effort when HTTP server close times out and blocks scanner/deletion/relocation while draining', async () => {
      vi.useFakeTimers();

      const coordinator = new ShutdownCoordinator({ drainTimeoutMs: 300 });
      const events: string[] = [];

      coordinator.setHttpServer({
        listening: true,
        close: vi.fn(() => {
          // Deliberately hang HTTP close until timeout.
        }),
        closeIdleConnections: vi.fn(),
        closeAllConnections: vi.fn()
      });
      coordinator.registerDrainHook(
        'watcher',
        () => {
          events.push('watcher:stopped');
        },
        { priority: SHUTDOWN_HOOK_PRIORITY.STOP_TRIGGERS }
      );
      coordinator.registerDrainHook(
        'skipped-drain-work',
        () => {
          events.push('drain-work:should-not-run');
        },
        { priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK }
      );
      coordinator.setDatabaseCloseHook(() => {
        events.push('database:closed');
      });

      const shutdownPromise = coordinator.shutdown('SIGTERM');
      await vi.advanceTimersByTimeAsync(300);
      const result = await shutdownPromise;

      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(events).toEqual(['watcher:stopped', 'database:closed']);
      expect(result.completedHooks).toEqual(['watcher', 'database']);
    });
  });

  describe('4. HTTP /api/health draining state & 503 SERVICE_SHUTTING_DOWN guard', () => {
    it('transitions /api/health to draining while returning 200 and rejects mutating requests with 503', async () => {
      const root = await makeTempDir('cosgallery-shutdown-http-');
      const dbDir = path.join(root, 'data', 'db');
      const galleryRoot = path.join(root, 'data', 'gallery');
      await fs.mkdir(dbDir, { recursive: true });
      await fs.mkdir(galleryRoot, { recursive: true });
      initializePersistentDatabase({ databasePath: path.join(dbDir, 'gallery.sqlite') });

      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('DATA_ROOT', path.join(root, 'data'));
      vi.stubEnv('DB_DIR', dbDir);
      vi.stubEnv('GALLERY_ROOT', galleryRoot);
      vi.stubEnv('THUMBNAILS_DIR', path.join(root, 'data', 'thumbnails'));
      vi.stubEnv('PREVIEWS_DIR', path.join(root, 'data', 'previews'));
      vi.stubEnv('BACKUP_ROOT', path.join(root, 'backups'));
      vi.stubEnv('SERVER_HOST', '127.0.0.1');

      const { createApp } = await import('../src/app.js');
      const { shutdownCoordinator } = await import('../src/services/shutdown-coordinator.js');
      const { databaseManager } = await import('../src/db/database.js');
      const { storageService } = await import('../src/services/storage-service.js');

      shutdownCoordinator.resetForTest();
      try {
        storageService.refreshAvailability();
        const app = createApp();

        // Baseline: ready before shutdown starts.
        const beforeHealth = await requestTestApp(app, 'GET', '/api/health');
        expect(beforeHealth.status).toBe(200);
        expect(beforeHealth.body).toMatchObject({
          contractVersion: 1,
          ok: true,
          readiness: 'ready',
          capabilities: {
            databaseWritable: true,
            libraryReadable: true,
            libraryMutationsAllowed: true,
            draining: false
          }
        });

        // Hold shutdown in draining state via a deferred hook.
        const drainGate = createDeferred<void>();
        shutdownCoordinator.registerDrainHook('hold-draining', () => drainGate.promise);
        const shutdownPromise = shutdownCoordinator.shutdown('SIGTERM');

        // Read-only health & auth status endpoints continue returning 200 with draining metadata.
        const drainingHealth = await requestTestApp(app, 'GET', '/api/health');
        expect(drainingHealth.status).toBe(200);
        expect(drainingHealth.body).toMatchObject({
          contractVersion: 1,
          ok: false,
          readiness: 'draining',
          capabilities: {
            databaseWritable: true,
            libraryReadable: true,
            libraryMutationsAllowed: false,
            draining: true
          }
        });

        const authStatus = await requestTestApp(app, 'GET', '/api/auth/status');
        expect(authStatus.status).toBe(200);

        // Mutating requests across both early-mounted routers and later api routes receive 503 immediately.
        const mutationHeaders = { 'x-foldergram-intent': '1' };
        const rescanResponse = await requestTestApp(app, 'POST', '/api/admin/rescan', mutationHeaders, {});
        expect(rescanResponse.status).toBe(503);
        expect(rescanResponse.body).toEqual({
          ok: false,
          code: SERVICE_SHUTTING_DOWN_CODE,
          message: SERVICE_SHUTTING_DOWN_MESSAGE
        });

        const admissionPreviewResponse = await requestTestApp(
          app,
          'POST',
          '/api/admin/local-admission/previews',
          mutationHeaders,
          {}
        );
        expect(admissionPreviewResponse.status).toBe(503);
        expect(admissionPreviewResponse.body).toEqual({
          ok: false,
          code: SERVICE_SHUTTING_DOWN_CODE,
          message: SERVICE_SHUTTING_DOWN_MESSAGE
        });

        const reviewSessionResponse = await requestTestApp(
          app,
          'POST',
          '/api/admin/local-review/sessions',
          mutationHeaders,
          {}
        );
        expect(reviewSessionResponse.status).toBe(503);
        expect(reviewSessionResponse.body).toEqual({
          ok: false,
          code: SERVICE_SHUTTING_DOWN_CODE,
          message: SERVICE_SHUTTING_DOWN_MESSAGE
        });

        const settingsPutResponse = await requestTestApp(
          app,
          'PUT',
          '/api/settings/app-locale',
          mutationHeaders,
          { defaultLocale: 'en' }
        );
        expect(settingsPutResponse.status).toBe(503);
        expect(settingsPutResponse.body).toEqual({
          ok: false,
          code: SERVICE_SHUTTING_DOWN_CODE,
          message: SERVICE_SHUTTING_DOWN_MESSAGE
        });

        const workRemovalResponse = await requestTestApp(
          app,
          'POST',
          '/api/works/1/removal',
          mutationHeaders,
          {}
        );
        expect(workRemovalResponse.status).toBe(503);
        expect(workRemovalResponse.body).toEqual({
          ok: false,
          code: SERVICE_SHUTTING_DOWN_CODE,
          message: SERVICE_SHUTTING_DOWN_MESSAGE
        });

        const bridgePostResponse = await requestTestApp(
          app,
          'POST',
          '/api/archive-bridge/metadata-tasks/1/source-evidence',
          mutationHeaders,
          {}
        );
        expect(bridgePostResponse.status).toBe(503);
        expect(bridgePostResponse.body).toEqual({
          ok: false,
          code: SERVICE_SHUTTING_DOWN_CODE,
          message: SERVICE_SHUTTING_DOWN_MESSAGE
        });

        drainGate.resolve();
        const result = await shutdownPromise;
        expect(result.exitCode).toBe(0);
      } finally {
        shutdownCoordinator.resetForTest();
        databaseManager.close();
      }
    });
  });

  describe('5. Real HTTP server closeIdleConnections() & isolated child-process clean exit', () => {
    it('closes idle keep-alive sockets via closeIdleConnections() and drains cleanly on a live HTTP server', async () => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });

      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });

      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected TCP address');
      }

      const agent = new http.Agent({ keepAlive: true, maxSockets: 1, keepAliveMsecs: 60_000 });
      try {
        const res = await httpGetJson(address.port, '/ping', agent);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ ok: true });

        const closeIdleSpy = vi.spyOn(server, 'closeIdleConnections');
        const dbClose = vi.fn();
        const coordinator = new ShutdownCoordinator({ drainTimeoutMs: 5_000 });
        coordinator.setHttpServer(server);
        coordinator.setDatabaseCloseHook(dbClose);

        const result = await coordinator.shutdown('SIGTERM');
        expect(closeIdleSpy).toHaveBeenCalled();
        expect(dbClose).toHaveBeenCalledTimes(1);
        expect(server.listening).toBe(false);
        expect(result.timedOut).toBe(false);
        expect(result.exitCode).toBe(0);
        expect(result.completedHooks).toEqual(['http-server', 'database']);
        expect(result.elapsedMs).toBeLessThan(2_000);
      } finally {
        agent.destroy();
        if (server.listening) {
          server.closeAllConnections?.();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    });

    it('shuts down an isolated server child process cleanly with natural event-loop exit and zero dangling signal listeners', async () => {
      const root = await makeTempDir('cosgallery-shutdown-child-');
      const dbDir = path.join(root, 'data', 'db');
      const galleryRoot = path.join(root, 'data', 'gallery');
      const dbPath = path.join(dbDir, 'gallery.sqlite');
      await fs.mkdir(dbDir, { recursive: true });
      await fs.mkdir(galleryRoot, { recursive: true });
      await fs.mkdir(path.join(root, 'data', 'thumbnails'), { recursive: true });
      await fs.mkdir(path.join(root, 'data', 'previews'), { recursive: true });
      initializePersistentDatabase({ databasePath: dbPath });

      const port = await allocateEphemeralPort();
      const childScript = `
        process.on('beforeExit', () => {
          console.log(
            'BEFORE_EXIT_LISTENERS ' +
            'sigint=' + process.listenerCount('SIGINT') + ' ' +
            'sigterm=' + process.listenerCount('SIGTERM')
          );
        });
        process.on('message', (msg) => {
          if (msg === 'trigger-sigterm') {
            if (typeof process.disconnect === 'function') {
              process.disconnect();
            }
            process.emit('SIGTERM', 'SIGTERM');
          }
        });
        await import('./src/index.ts');
      `;

      const child = spawn(
        process.execPath,
        ['--import', tsxLoader, '--input-type=module', '-e', childScript],
        {
          cwd: serverRoot,
          env: {
            ...process.env,
            NODE_ENV: 'production',
            DATA_ROOT: path.join(root, 'data'),
            DATA_DIR: path.join(root, 'data'),
            DB_DIR: dbDir,
            GALLERY_ROOT: galleryRoot,
            THUMBNAILS_DIR: path.join(root, 'data', 'thumbnails'),
            PREVIEWS_DIR: path.join(root, 'data', 'previews'),
            BACKUP_ROOT: path.join(root, 'backups'),
            APP_ENV_FILE: path.join(root, 'isolated.env'),
            APP_RUN_CONFIG_FILE: path.join(root, 'isolated.run.xml'),
            BACKUP_AUTO_ENABLED: 'false',
            LOCAL_INGEST_STARTUP_SCAN: 'false',
            SHUTDOWN_DRAIN_TIMEOUT_MS: '5000',
            SERVER_HOST: '127.0.0.1',
            SERVER_PORT: String(port)
          },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          windowsHide: true
        }
      );

      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });

      const agent = new http.Agent({ keepAlive: true, maxSockets: 2, keepAliveMsecs: 60_000 });
      try {
        // Wait for isolated child server to become healthy (leaving an open keep-alive socket).
        const startDeadline = Date.now() + 20_000;
        let ready = false;
        while (Date.now() < startDeadline) {
          if (child.exitCode !== null) {
            throw new Error(`Child exited early with code=${child.exitCode}\nstdout=${stdout}\nstderr=${stderr}`);
          }
          try {
            const health = await httpGetJson(port, '/api/health', agent);
            if (health.status === 200 && health.body.readiness === 'ready') {
              ready = true;
              break;
            }
          } catch {
            // Still booting.
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }

        expect(ready, `Timed out waiting for child server\nstdout=${stdout}\nstderr=${stderr}`).toBe(true);

        // Trigger SIGTERM while the keep-alive agent still holds an idle TCP socket open.
        child.send('trigger-sigterm');

        const exitResult = await Promise.race([
          exitPromise,
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error(`Child did not exit cleanly\nstdout=${stdout}\nstderr=${stderr}`)), 15_000)
          )
        ]);

        expect(exitResult.code, `stdout=${stdout}\nstderr=${stderr}`).toBe(0);
        expect(exitResult.signal).toBeNull();
        expect(stdout).toContain('BEFORE_EXIT_LISTENERS sigint=0 sigterm=0');
        expect(stdout).toContain('Graceful shutdown completed cleanly');
        expect(stdout).toContain('http-server');
        expect(stdout).toContain('maintenance-operation-lock');
        expect(stdout).toContain('database');

        // Verify the SQLite database was cleanly closed and is immediately readable.
        const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const check = verifyDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
          expect(check.integrity_check).toBe('ok');
        } finally {
          verifyDb.close();
        }
      } finally {
        agent.destroy();
        if (child.exitCode === null) {
          child.kill('SIGKILL');
          await exitPromise;
        }
      }
    }, 30_000);
  });
});
