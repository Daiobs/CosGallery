import { Worker } from 'node:worker_threads';
import { appConfig } from '../config/env.js';
import { assertPersistentDatabaseOpenAllowed, isStoragePersistentWritable } from '../db/database-open-guard.js';
import { storageService } from './storage-service.js';
import { log } from './log-service.js';

export interface ResourceCatalogUpdaterStatus {
  running: boolean;
  stopping: boolean;
  restartScheduled: boolean;
  lastPublishedAt: string | null;
  lastFailureAt: string | null;
  lastFailureCreatorId: number | null;
}

let worker: Worker | undefined;
let stopping = false;
let restart: ReturnType<typeof setTimeout> | undefined;
let lastPublishedAt: string | null = null;
let lastFailureAt: string | null = null;
let lastFailureCreatorId: number | null = null;

export function getResourceCatalogUpdaterStatus(): ResourceCatalogUpdaterStatus {
  return {
    running: Boolean(worker),
    stopping,
    restartScheduled: Boolean(restart),
    lastPublishedAt,
    lastFailureAt,
    lastFailureCreatorId
  };
}

export function startResourceCatalogUpdater(): void {
  if (worker || stopping) return;
  if (!isStoragePersistentWritable(storageService)) return;
  const databasePath = storageService.getDatabasePath();
  if (databasePath === ':memory:') return;
  assertPersistentDatabaseOpenAllowed(databasePath, {
    mode: 'write',
    nodeEnv: appConfig.nodeEnv
  });
  const source = import.meta.url.endsWith('.ts');
  worker = new Worker(new URL(`./resource-catalog-worker.${source ? 'ts' : 'js'}`, import.meta.url), {
    workerData: { databasePath }, execArgv: source ? ['--import', 'tsx'] : [],
  });
  worker.on('message', (message: { type: string; creatorId: number; published?: boolean }) => {
    if (message.type === 'published' && message.published) {
      lastPublishedAt = new Date().toISOString();
    }
    if (message.type === 'failure') {
      lastFailureAt = new Date().toISOString();
      lastFailureCreatorId = message.creatorId;
      log.info('Resource catalog derived update failed; previous version retained', `creatorId=${message.creatorId}`);
    }
  });
  worker.on('error', () => log.info('Resource catalog updater stopped unexpectedly; pending generations retained'));
  worker.on('exit', () => {
    worker = undefined;
    if (!stopping) {
      restart = setTimeout(() => {
        restart = undefined;
        startResourceCatalogUpdater();
      }, 5000);
      restart.unref();
    }
  });
}
export async function stopResourceCatalogUpdater(): Promise<void> {
  stopping = true;
  if (restart) {
    clearTimeout(restart);
    restart = undefined;
  }
  const active = worker;
  if (!active) return;
  await new Promise<void>(resolve => {
    const deadline = setTimeout(() => { void active.terminate(); }, 6000);
    active.once('exit', () => { clearTimeout(deadline); resolve(); });
    active.postMessage('stop');
  });
}
