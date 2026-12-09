import { databaseManager } from '../../db/database.js';
import { isStoragePersistentWritable } from '../../db/database-open-guard.js';
import { log } from '../log-service.js';
import { shutdownCoordinator } from '../shutdown-coordinator.js';
import { storageService } from '../storage-service.js';
import { UpstreamRadarService } from './upstream-radar-service.js';

const SCHEDULER_CHECK_INTERVAL_MS = 15 * 60 * 1000;

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let inflightTick: Promise<void> | null = null;

async function runDueUpstreamSyncs(): Promise<void> {
  if (shutdownCoordinator.isDraining()) return;
  if (!isStoragePersistentWritable(storageService)) return;

  const service = new UpstreamRadarService(databaseManager.connection);
  const sources = service.listSources();
  const nowMs = Date.now();

  for (const source of sources) {
    if (shutdownCoordinator.isDraining()) break;
    if (!source.enabled || !source.mirrorDomains.length || source.subscriptionCount === 0) {
      continue;
    }
    const intervalMs = Math.max(15, source.syncIntervalMinutes) * 60 * 1000;
    const lastMs = source.lastSyncedAt ? Date.parse(source.lastSyncedAt) : NaN;
    if (Number.isFinite(lastMs) && nowMs - lastMs < intervalMs) {
      continue;
    }
    try {
      const result = await service.syncSource(source.source, { signal: shutdownCoordinator.signal });
      if (result.updatedCount > 0 || result.circuitOpenCount > 0 || result.errorCount > 0) {
        log.info(
          `Upstream radar [${source.source}] sync finished: updated=${result.updatedCount}, circuitOpen=${result.circuitOpenCount}, errors=${result.errorCount}`
        );
      }
    } catch (error) {
      if (!shutdownCoordinator.isDraining()) {
        log.error(`Upstream radar [${source.source}] scheduled sync failed`, error);
      }
    }
  }
}

export function startUpstreamRadarScheduler(): void {
  if (schedulerTimer || shutdownCoordinator.isDraining()) {
    return;
  }
  schedulerTimer = setInterval(() => {
    if (inflightTick || shutdownCoordinator.isDraining()) return;
    inflightTick = runDueUpstreamSyncs().finally(() => {
      inflightTick = null;
    });
  }, SCHEDULER_CHECK_INTERVAL_MS);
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
    UpstreamRadarService.waitForIdle()
  ]);
}
