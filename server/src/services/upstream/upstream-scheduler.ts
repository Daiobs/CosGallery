import { databaseManager } from '../../db/database.js';
import { isStoragePersistentWritable } from '../../db/database-open-guard.js';
import { log } from '../log-service.js';
import { shutdownCoordinator } from '../shutdown-coordinator.js';
import { storageService } from '../storage-service.js';
import { SafeArchiveUnpacker } from './safe-archive-unpacker.js';
import { UpstreamRadarService } from './upstream-radar-service.js';

const SCHEDULER_CHECK_INTERVAL_MS = 15 * 60 * 1000;

interface UpstreamSchedulerDeps {
  isDraining: () => boolean;
  getSignal: () => AbortSignal;
  isWritable: () => boolean;
  createService: () => Pick<UpstreamRadarService, 'listSources' | 'syncSource'>;
  intervalMs: number;
}

function createDefaultDeps(): UpstreamSchedulerDeps {
  return {
    isDraining: () => shutdownCoordinator.isDraining(),
    getSignal: () => shutdownCoordinator.signal,
    isWritable: () => isStoragePersistentWritable(storageService),
    createService: () => new UpstreamRadarService(databaseManager.connection),
    intervalMs: SCHEDULER_CHECK_INTERVAL_MS
  };
}

let deps: UpstreamSchedulerDeps = createDefaultDeps();
let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let inflightTick: Promise<void> | null = null;

async function runDueUpstreamSyncs(): Promise<void> {
  if (deps.isDraining()) return;
  let sources: ReturnType<UpstreamRadarService['listSources']>;
  let service: Pick<UpstreamRadarService, 'listSources' | 'syncSource'>;
  try {
    if (!deps.isWritable()) return;
    service = deps.createService();
    sources = service.listSources();
  } catch (error) {
    if (!deps.isDraining()) {
      log.error('Upstream radar scheduler tick initialization failed; will retry on next interval', error);
    }
    return;
  }

  const nowMs = Date.now();
  for (const source of sources) {
    if (deps.isDraining()) break;
    if (!source.enabled || !source.mirrorDomains.length || source.subscriptionCount === 0) {
      continue;
    }
    const intervalMs = Math.max(15, source.syncIntervalMinutes) * 60 * 1000;
    const lastMs = source.lastSyncedAt ? Date.parse(source.lastSyncedAt) : NaN;
    if (Number.isFinite(lastMs) && nowMs - lastMs < intervalMs) {
      continue;
    }
    try {
      const result = await service.syncSource(source.source, { signal: deps.getSignal() });
      if (result.incrementalTruncated || result.isComplete === false) {
        log.warn(
          `Upstream radar [${source.source}] scheduled sync incomplete (cursor not advanced; run full sync): truncated=${Boolean(result.incrementalTruncated)}, missingPosts=${result.missingPostIds?.length ?? 0}, updated=${result.updatedCount}, circuitOpen=${result.circuitOpenCount}, errors=${result.errorCount}`
        );
      } else if (result.updatedCount > 0 || result.circuitOpenCount > 0 || result.errorCount > 0) {
        log.info(
          `Upstream radar [${source.source}] sync finished: updated=${result.updatedCount}, circuitOpen=${result.circuitOpenCount}, errors=${result.errorCount}`
        );
      }
    } catch (error) {
      if (!deps.isDraining()) {
        log.error(`Upstream radar [${source.source}] scheduled sync failed`, error);
      }
    }
  }
}

export function triggerUpstreamRadarSchedulerTick(): Promise<void> {
  if (inflightTick) return inflightTick;
  if (deps.isDraining()) return Promise.resolve();
  const tickPromise = runDueUpstreamSyncs()
    .catch((error) => {
      if (!deps.isDraining()) {
        log.error('Upstream radar scheduler tick failed unexpectedly', error);
      }
    })
    .finally(() => {
      if (inflightTick === tickPromise) {
        inflightTick = null;
      }
    });
  inflightTick = tickPromise;
  return tickPromise;
}

export function startUpstreamRadarScheduler(): void {
  if (schedulerTimer || deps.isDraining()) {
    return;
  }
  schedulerTimer = setInterval(() => {
    if (inflightTick || deps.isDraining()) return;
    void triggerUpstreamRadarSchedulerTick();
  }, deps.intervalMs);
  schedulerTimer.unref?.();
}

export function stopUpstreamRadarScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

export async function waitForUpstreamRadarIdle(): Promise<void> {
  stopUpstreamRadarScheduler();
  await Promise.allSettled([
    inflightTick ?? Promise.resolve(),
    UpstreamRadarService.waitForIdle(),
    SafeArchiveUnpacker.waitForIdle()
  ]);
}

export function configureUpstreamRadarSchedulerForTest(overrides?: Partial<UpstreamSchedulerDeps>): void {
  stopUpstreamRadarScheduler();
  inflightTick = null;
  deps = { ...createDefaultDeps(), ...(overrides ?? {}) };
}
