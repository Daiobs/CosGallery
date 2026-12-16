import { Worker } from 'node:worker_threads';
import { appConfig } from '../config/env.js';
import { assertPersistentDatabaseOpenAllowed, isStoragePersistentWritable } from '../db/database-open-guard.js';
import { shutdownCoordinator } from './shutdown-coordinator.js';
import { storageService } from './storage-service.js';
import { log } from './log-service.js';

export interface ResourceCatalogUpdaterStatus {
  running: boolean;
  stopping: boolean;
  restartScheduled: boolean;
  consecutiveStartFailures: number;
  lastPublishedAt: string | null;
  lastFailureAt: string | null;
  lastFailureCreatorId: number | null;
}

export interface ResourceCatalogWorkerHandle {
  on(event: 'message', listener: (message: { type: string; creatorId: number; published?: boolean }) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  once(event: 'exit', listener: (code: number) => void): unknown;
  postMessage(value: unknown): void;
  terminate(): Promise<number>;
}

interface ResourceCatalogUpdaterDeps {
  isWritable: () => boolean;
  getDatabasePath: () => string;
  assertOpenAllowed: (databasePath: string) => void;
  createWorker: (databasePath: string) => ResourceCatalogWorkerHandle;
  isDraining: () => boolean;
  baseRestartDelayMs: number;
  maxRestartDelayMs: number;
  healthyRuntimeResetMs: number;
}

const DEFAULT_BASE_RESTART_DELAY_MS = 5000;
const DEFAULT_MAX_RESTART_DELAY_MS = 60_000;
const DEFAULT_HEALTHY_RUNTIME_RESET_MS = 30_000;

function createDefaultDeps(): ResourceCatalogUpdaterDeps {
  return {
    isWritable: () => isStoragePersistentWritable(storageService),
    getDatabasePath: () => storageService.getDatabasePath(),
    assertOpenAllowed: (databasePath: string) => {
      assertPersistentDatabaseOpenAllowed(databasePath, {
        mode: 'write',
        nodeEnv: appConfig.nodeEnv
      });
    },
    createWorker: (databasePath: string) => {
      const source = import.meta.url.endsWith('.ts');
      return new Worker(new URL(`./resource-catalog-worker.${source ? 'ts' : 'js'}`, import.meta.url), {
        workerData: { databasePath },
        execArgv: source ? ['--import', 'tsx'] : []
      });
    },
    isDraining: () => shutdownCoordinator.isDraining(),
    baseRestartDelayMs: DEFAULT_BASE_RESTART_DELAY_MS,
    maxRestartDelayMs: DEFAULT_MAX_RESTART_DELAY_MS,
    healthyRuntimeResetMs: DEFAULT_HEALTHY_RUNTIME_RESET_MS
  };
}

let deps: ResourceCatalogUpdaterDeps = createDefaultDeps();
let worker: ResourceCatalogWorkerHandle | undefined;
let stopping = false;
let restart: ReturnType<typeof setTimeout> | undefined;
let consecutiveStartFailures = 0;
let lastPublishedAt: string | null = null;
let lastFailureAt: string | null = null;
let lastFailureCreatorId: number | null = null;

function summarizeErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.trim()) {
      return code.trim();
    }
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && name.trim()) {
      return name.trim();
    }
  }
  return 'UnknownError';
}

function clearPendingRestart(): void {
  if (restart) {
    clearTimeout(restart);
    restart = undefined;
  }
}

function scheduleRestart(): void {
  if (stopping || deps.isDraining() || worker) return;
  clearPendingRestart();
  const exponent = Math.min(Math.max(0, consecutiveStartFailures - 1), 4);
  const delayMs = Math.min(deps.baseRestartDelayMs * 2 ** exponent, deps.maxRestartDelayMs);
  restart = setTimeout(() => {
    restart = undefined;
    if (stopping || deps.isDraining() || worker) return;
    try {
      startResourceCatalogUpdater();
    } catch (error) {
      consecutiveStartFailures += 1;
      lastFailureAt = new Date().toISOString();
      log.info(
        'Resource catalog updater delayed restart failed; will retry with backoff',
        `error=${summarizeErrorCode(error)} attempts=${consecutiveStartFailures}`
      );
      scheduleRestart();
    }
  }, delayMs);
  restart.unref?.();
}

export function getResourceCatalogUpdaterStatus(): ResourceCatalogUpdaterStatus {
  return {
    running: Boolean(worker),
    stopping,
    restartScheduled: Boolean(restart),
    consecutiveStartFailures,
    lastPublishedAt,
    lastFailureAt,
    lastFailureCreatorId
  };
}

export function startResourceCatalogUpdater(): void {
  if (worker || stopping || deps.isDraining()) return;
  if (!deps.isWritable()) return;
  const databasePath = deps.getDatabasePath();
  if (databasePath === ':memory:') return;
  clearPendingRestart();
  deps.assertOpenAllowed(databasePath);
  const startedAtMs = Date.now();
  const instance = deps.createWorker(databasePath);
  worker = instance;

  instance.on('message', (message: { type: string; creatorId: number; published?: boolean }) => {
    if (message.type === 'published' && message.published) {
      consecutiveStartFailures = 0;
      lastPublishedAt = new Date().toISOString();
    }
    if (message.type === 'failure') {
      lastFailureAt = new Date().toISOString();
      lastFailureCreatorId = message.creatorId;
      log.info('Resource catalog derived update failed; previous version retained', `creatorId=${message.creatorId}`);
    }
  });
  instance.on('error', (error: unknown) => {
    lastFailureAt = new Date().toISOString();
    log.info(
      'Resource catalog updater stopped unexpectedly; pending generations retained',
      `error=${summarizeErrorCode(error)}`
    );
  });
  instance.on('exit', (code: number) => {
    if (worker === instance) {
      worker = undefined;
    }
    if (!stopping && !deps.isDraining()) {
      const ranLongEnough = Date.now() - startedAtMs >= deps.healthyRuntimeResetMs;
      if (code === 0 && ranLongEnough) {
        consecutiveStartFailures = 0;
      } else {
        // P2-4: Increment consecutiveStartFailures on unexpected/rapid worker crash exits
        // so spawn-then-crash loops obey exponential backoff instead of looping at baseDelay.
        consecutiveStartFailures += 1;
        lastFailureAt = new Date().toISOString();
      }
      scheduleRestart();
    }
  });
}

export async function stopResourceCatalogUpdater(): Promise<void> {
  stopping = true;
  clearPendingRestart();
  const active = worker;
  if (!active) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (worker === active) {
        worker = undefined;
      }
      resolve();
    };
    const deadline = setTimeout(() => {
      void active.terminate().catch(() => undefined).finally(finish);
    }, 6000);
    deadline.unref?.();
    active.once('exit', finish);
    try {
      active.postMessage('stop');
    } catch {
      // P2-4: Await active.terminate() instead of fire-and-forget so shutdown never closes
      // SQLite while the worker thread is still alive.
      clearTimeout(deadline);
      void active.terminate().catch(() => undefined).finally(finish);
    }
  });
}

export function configureResourceCatalogUpdaterForTest(overrides?: Partial<ResourceCatalogUpdaterDeps>): void {
  clearPendingRestart();
  worker = undefined;
  stopping = false;
  consecutiveStartFailures = 0;
  lastPublishedAt = null;
  lastFailureAt = null;
  lastFailureCreatorId = null;
  deps = { ...createDefaultDeps(), ...(overrides ?? {}) };
}
