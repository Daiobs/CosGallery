import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';

import { databaseManager } from '../db/database.js';
import {
  assertStoragePersistentWritable,
  DatabaseOpenGuardError,
  isStoragePersistentWritable
} from '../db/database-open-guard.js';
import { requireCapability } from '../middleware/auth-protection.js';
import {
  ServiceShuttingDownError,
  shutdownCoordinator,
  type ShutdownCoordinator
} from '../services/shutdown-coordinator.js';
import { storageService } from '../services/storage-service.js';
import { StorageTopologyError } from '../services/storage-topology-validator.js';
import { InsufficientDiskSpaceError } from '../services/disk-space-guard.js';
import { ArchiveSafetyError } from '../utils/archive-safety.js';
import { ProcessAbortedError } from '../utils/run-process.js';
import {
  SafeArchiveUnpacker,
  SafeArchiveUnpackError,
  type SafeArchiveUnpackerOptions,
  type UpstreamUnpackJobStatus
} from '../services/upstream/safe-archive-unpacker.js';
import { UpstreamNetworkError } from '../services/upstream/upstream-network.js';
import { UpstreamPasswordVault, UpstreamPasswordVaultError } from '../services/upstream/upstream-password-vault.js';
import { UpstreamRadarError, UpstreamRadarService } from '../services/upstream/upstream-radar-service.js';
import {
  UpstreamStagingError,
  UpstreamStagingService,
  type UpstreamBatchStatus
} from '../services/upstream/upstream-staging-service.js';
import { VolumeAvailabilityError } from '../services/volume-resolver.js';

const positiveId = z.coerce.number().int().positive();
const sourceParam = z.string().trim().min(1).max(60).regex(/^[a-z0-9][a-z0-9_-]*$/i);
const booleanQueryParam = z
  .enum(['true', 'false', '1', '0', 'yes', 'no'])
  .transform((value) => value === 'true' || value === '1' || value === 'yes');
const recentDaysParam = z.coerce.number().int().min(1).max(3650);
const syncRequestSchema = z
  .object({
    creatorId: z.number().int().positive().optional(),
    subscriptionId: z.number().int().positive().optional(),
    force: z.boolean().optional()
  })
  .strict();

export interface UpstreamRadarRouterOptions {
  shutdownCoordinator?: Pick<ShutdownCoordinator, 'assertNotDraining' | 'signal'> & {
    isDraining?: () => boolean;
  };
  storage?: Parameters<typeof assertStoragePersistentWritable>[0];
  db?: import('node:sqlite').DatabaseSync;
  unpackerOptions?: Omit<SafeArchiveUnpackerOptions, 'db'>;
  passwordVaultPrivateRoot?: string;
}

export function createUpstreamRadarRouter(
  service?: UpstreamRadarService,
  options: UpstreamRadarRouterOptions = {}
) {
  const router = Router();
  const coordinator = options.shutdownCoordinator ?? shutdownCoordinator;
  const storage = options.storage ?? storageService;
  let instance = service;
  let connection: import('node:sqlite').DatabaseSync | undefined;

  const resolveDb = () =>
    options.db ?? (service as unknown as { db?: import('node:sqlite').DatabaseSync } | undefined)?.db ?? databaseManager.connection;

  const current = () => {
    if (service) return service;
    const db = resolveDb();
    if (db !== connection) {
      connection = db;
      instance = new UpstreamRadarService(db);
    }
    return instance!;
  };

  const currentStaging = () => new UpstreamStagingService(resolveDb());
  const currentPasswordVault = () => new UpstreamPasswordVault(resolveDb(), options.passwordVaultPrivateRoot);
  const currentUnpacker = () =>
    new SafeArchiveUnpacker({
      ...options.unpackerOptions,
      db: resolveDb(),
      passwordVault: options.unpackerOptions?.passwordVault ?? currentPasswordVault()
    });

  const settingsRead = requireCapability('canAccessSettings', 'Admin access is required.');
  const libraryManage = requireCapability('canManageLibrary', 'Admin access is required.');

  const guardPersistentWrite = (operation: string) => (_req: Request, _res: Response, next: NextFunction) => {
    coordinator.assertNotDraining(operation);
    assertStoragePersistentWritable(storage, operation);
    next();
  };

  router.get('/summary', settingsRead, async (_req, res) => {
    const radar = current();
    await radar.prepareRadarRead({ view: 'summary' });
    res.json(radar.getSummary());
  });

  router.get('/sources', settingsRead, (_req, res) => {
    res.json({ sources: current().listSources() });
  });

  router.put(
    '/sources/:source',
    libraryManage,
    guardPersistentWrite('update upstream radar source configuration'),
    (req, res) => {
      const src = sourceParam.parse(req.params.source);
      res.json(current().updateSourceConfig(src, req.body));
    }
  );

  router.post(
    '/sources/:source/cold-start-preview',
    libraryManage,
    guardPersistentWrite('preview upstream cold-start bindings'),
    async (req, res) => {
      const src = sourceParam.parse(req.params.source);
      const persistActiveDomain = isStoragePersistentWritable(storage);
      res.json(
        await current().previewColdStartBindings(src, {
          signal: coordinator.signal,
          persistActiveDomain
        })
      );
    }
  );

  router.post(
    '/sources/:source/bindings',
    libraryManage,
    guardPersistentWrite('commit upstream batch bindings'),
    (req, res) => {
      const src = sourceParam.parse(req.params.source);
      res.status(201).json(current().commitBatchBindings(src, req.body));
    }
  );

  router.post(
    '/sources/:source/sync',
    libraryManage,
    guardPersistentWrite('sync upstream radar source'),
    async (req, res) => {
      const src = sourceParam.parse(req.params.source);
      const body = req.body && Object.keys(req.body).length > 0 ? syncRequestSchema.parse(req.body) : {};
      res.json(await current().syncSource(src, { ...body, signal: coordinator.signal }));
    }
  );

  router.get('/sources/:source/backlog-preview', settingsRead, (req, res) => {
    const src = sourceParam.parse(req.params.source);
    res.json(current().getBacklogPreview(src));
  });

  router.post(
    '/sources/:source/ignore-historical-backlog',
    libraryManage,
    guardPersistentWrite('ignore upstream historical backlog'),
    (req, res) => {
      const src = sourceParam.parse(req.params.source);
      const body = req.body && Object.keys(req.body).length > 0 ? req.body : {};
      res.json(current().ignoreHistoricalBacklog(src, body));
    }
  );

  router.post(
    '/sources/:source/restore-historical-backlog',
    libraryManage,
    guardPersistentWrite('restore upstream historical backlog'),
    (req, res) => {
      const src = sourceParam.parse(req.params.source);
      const body = req.body && Object.keys(req.body).length > 0 ? req.body : {};
      res.json(current().restoreHistoricalBacklog(src, body));
    }
  );

  router.delete(
    '/subscriptions/:subscriptionId',
    libraryManage,
    guardPersistentWrite('delete upstream subscription'),
    (req, res) => {
      const subId = positiveId.parse(req.params.subscriptionId);
      res.json(current().deleteSubscription(subId));
    }
  );

  router.post(
    '/subscriptions/batch-delete',
    libraryManage,
    guardPersistentWrite('batch delete upstream subscriptions'),
    (req, res) => {
      res.json(current().batchDeleteSubscriptions(req.body));
    }
  );

  router.get('/overview', settingsRead, async (req, res) => {
    const src = typeof req.query.source === 'string' && req.query.source.trim()
      ? sourceParam.parse(req.query.source)
      : undefined;
    const radar = current();
    await radar.prepareRadarRead({ view: 'overview', source: src });
    res.json({ items: radar.getOverview(src) });
  });

  router.get('/pending-feed', settingsRead, async (req, res) => {
    const src =
      typeof req.query.source === 'string' && req.query.source.trim()
        ? sourceParam.parse(req.query.source.trim())
        : undefined;
    const onlyNew =
      typeof req.query.onlyNew === 'string' && req.query.onlyNew.trim()
        ? booleanQueryParam.parse(req.query.onlyNew.trim().toLowerCase())
        : false;
    const excludeInFlight =
      typeof req.query.excludeInFlight === 'string' && req.query.excludeInFlight.trim()
        ? booleanQueryParam.parse(req.query.excludeInFlight.trim().toLowerCase())
        : true;
    const recentDays =
      typeof req.query.recentDays === 'string' && req.query.recentDays.trim()
        ? recentDaysParam.parse(req.query.recentDays.trim())
        : undefined;
    const refresh = req.query.refresh === undefined ? false : booleanQueryParam.parse(req.query.refresh);
    const radar = current();
    const prepared = await radar.prepareRadarRead({ source: src, refresh });
    res.json(
      radar.getPendingFeed({
        source: src,
        onlyNew,
        recentDays,
        refresh,
        refreshPrepared: refresh && prepared,
        excludeInFlight
      })
    );
  });

  router.get('/creators/:creatorId/reconciliation', settingsRead, (req, res) => {
    const creatorId = positiveId.parse(req.params.creatorId);
    const src =
      typeof req.query.source === 'string' && req.query.source.trim()
        ? sourceParam.parse(req.query.source)
        : undefined;
    const subscriptionId =
      typeof req.query.subscriptionId === 'string' && req.query.subscriptionId.trim()
        ? positiveId.parse(req.query.subscriptionId)
        : undefined;
    res.json(current().getCreatorReconciliation(creatorId, src, { subscriptionId }));
  });

  router.post(
    '/creators/:creatorId/confirm-legacy-coverage',
    libraryManage,
    guardPersistentWrite('confirm upstream legacy local coverage'),
    (req, res) => {
      const creatorId = positiveId.parse(req.params.creatorId);
      res.json(current().confirmLegacyLocalCoverageBatch(creatorId, req.body));
    }
  );

  router.post(
    '/creators/:creatorId/ignore-entries',
    libraryManage,
    guardPersistentWrite('ignore upstream snapshot entries'),
    (req, res) => {
      const creatorId = positiveId.parse(req.params.creatorId);
      res.json(current().ignoreEntries(creatorId, req.body));
    }
  );

  router.post(
    '/creators/:creatorId/unignore-entries',
    libraryManage,
    guardPersistentWrite('restore ignored upstream snapshot entries'),
    (req, res) => {
      const creatorId = positiveId.parse(req.params.creatorId);
      res.json(current().unignoreEntries(creatorId, req.body));
    }
  );

  // Multi-source upstream staging batch & delivery cache admin routes
  const batchStatusFilter = z.enum(['open', 'staging', 'staged', 'downloaded', 'completed', 'cancelled']);
  const batchIdParam = z.string().trim().min(1).max(80);

  router.get('/staging/batches', settingsRead, (req, res) => {
    const status =
      typeof req.query.status === 'string' && req.query.status.trim()
        ? (batchStatusFilter.parse(req.query.status.trim()) as UpstreamBatchStatus)
        : undefined;
    const limit =
      typeof req.query.limit === 'string' && req.query.limit.trim()
        ? z.coerce.number().int().min(1).max(100).parse(req.query.limit)
        : 30;
    res.json({ batches: currentStaging().listBatches({ status, limit, activeFirst: req.query.activeFirst === '1' }) });
  });

  router.post(
    '/staging/batches',
    libraryManage,
    guardPersistentWrite('create upstream staging batch'),
    (req, res) => {
      res.status(201).json(currentStaging().createOrAppendBatch(req.body));
    }
  );

  router.post(
    '/staging/batches/:id/cancel',
    libraryManage,
    guardPersistentWrite('cancel upstream staging batch'),
    (req, res) => {
      const batchId = batchIdParam.parse(req.params.id);
      res.json(currentStaging().cancelBatch(batchId));
    }
  );

  router.post(
    '/staging/tasks/retry',
    libraryManage,
    guardPersistentWrite('retry upstream staging tasks'),
    (req, res) => {
      res.json(currentStaging().retryTasks(req.body));
    }
  );

  router.post(
    '/staging/tasks/cancel',
    libraryManage,
    guardPersistentWrite('cancel upstream staging tasks'),
    (req, res) => {
      res.json(currentStaging().cancelTasks(req.body));
    }
  );

  router.post(
    '/staging/tasks/resolve-intent',
    libraryManage,
    guardPersistentWrite('resolve unresolved upstream staging save intent'),
    (req, res) => {
      res.json(currentStaging().resolveUnresolvedIntentTasks(req.body));
    }
  );

  router.get('/staging/deliveries', settingsRead, (req, res) => {
    const source =
      typeof req.query.source === 'string' && req.query.source.trim()
        ? sourceParam.parse(req.query.source.trim())
        : undefined;
    const creatorId =
      typeof req.query.creatorId === 'string' && req.query.creatorId.trim()
        ? positiveId.parse(req.query.creatorId)
        : undefined;
    res.json({ deliveries: currentStaging().listDeliveries({ source, creatorId }) });
  });

  router.post(
    '/staging/deliveries/:subscriptionId/invalidate',
    libraryManage,
    guardPersistentWrite('invalidate upstream delivery cache'),
    (req, res) => {
      const subId = positiveId.parse(req.params.subscriptionId);
      res.json({ delivery: currentStaging().invalidateDelivery(subId, req.body) });
    }
  );

  // Safe multi-source archive unpack console & write-only password vault routes
  const unpackJobStatusFilter = z.enum(['queued', 'unpacking', 'unpacked', 'ingested', 'failed', 'cancelled']);
  const unpackJobsLimit = z.coerce.number().int().min(1).max(200);
  const cleanupQuery = z.discriminatedUnion('cleanupFailures', [
    z.object({ cleanupFailures: z.literal('include'), limit: z.string().pipe(unpackJobsLimit).optional() }).strict(),
    z.object({ cleanupFailures: z.literal('only'), beforeId: z.string().regex(/^[1-9]\d*$/).pipe(positiveId.safe()).optional() }).strict()
  ]);

  router.get('/unpack/settings', settingsRead, (_req, res) => {
    res.json(currentUnpacker().getSettings());
  });

  router.put(
    '/unpack/settings',
    libraryManage,
    guardPersistentWrite('update upstream unpack settings'),
    (req, res) => {
      res.json(currentUnpacker().saveSettings(req.body));
    }
  );

  router.get('/unpack/validate', settingsRead, async (_req, res) => {
    res.json(await currentUnpacker().validateEnvironment());
  });

  router.get('/unpack/passwords', settingsRead, (req, res) => {
    const source =
      typeof req.query.source === 'string' && req.query.source.trim()
        ? sourceParam.parse(req.query.source.trim())
        : undefined;
    res.json({ items: currentPasswordVault().listEntries(source) });
  });

  router.post(
    '/unpack/passwords',
    libraryManage,
    guardPersistentWrite('add upstream unpack password'),
    (req, res) => {
      res.status(201).json({ item: currentPasswordVault().addEntry(req.body) });
    }
  );

  router.delete(
    '/unpack/passwords/:id',
    libraryManage,
    guardPersistentWrite('remove upstream unpack password'),
    (req, res) => {
      const id = z.string().trim().min(1).max(120).parse(req.params.id);
      res.json(currentPasswordVault().removeEntry(id));
    }
  );

  router.post('/unpack/scan', settingsRead, async (_req, res) => {
    res.json(await currentUnpacker().scanInbox());
  });

  router.post(
    '/unpack/execute',
    libraryManage,
    guardPersistentWrite('unpack upstream archive'),
    async (req, res) => {
      const requestAbort = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) {
          requestAbort.abort(new Error('client_disconnected'));
        }
      };
      res.once('close', onClose);
      const signal = AbortSignal.any([coordinator.signal, requestAbort.signal]);
      try {
        const job = await currentUnpacker().unpackItem(req.body, { signal });
        if (!res.writableEnded && !res.destroyed) {
          res.status(201).json({ job });
        }
      } finally {
        res.off('close', onClose);
      }
    }
  );

  router.post(
    '/unpack/execute-batch',
    libraryManage,
    guardPersistentWrite('batch unpack upstream archives'),
    async (req, res) => {
      const body = z.object({ items: z.array(z.unknown()).min(1).max(100) }).strict().parse(req.body);
      const unpacker = currentUnpacker();
      const results: Array<{ ok: true; job: unknown } | { ok: false; code: string; message: string; index: number }> = [];
      const requestAbort = new AbortController();
      let clientDisconnected = false;
      const onClose = () => {
        if (!res.writableEnded) {
          clientDisconnected = true;
          requestAbort.abort(new Error('client_disconnected'));
        }
      };
      res.once('close', onClose);
      const signal = AbortSignal.any([coordinator.signal, requestAbort.signal]);
      let stoppedEarly = false;
      let stopReason: 'shutdown' | 'client_disconnected' | null = null;
      const isDraining = () => Boolean(coordinator.isDraining?.() || coordinator.signal.aborted);

      try {
        for (const [index, item] of body.items.entries()) {
          if (isDraining()) {
            stoppedEarly = true;
            stopReason = 'shutdown';
            break;
          }
          if (clientDisconnected || requestAbort.signal.aborted) {
            stoppedEarly = true;
            stopReason = 'client_disconnected';
            break;
          }
          try {
            const job = await unpacker.unpackItem(item, { signal });
            results.push({ ok: true, job });
          } catch (error) {
            const code =
              error instanceof ServiceShuttingDownError
                ? error.code
                : error instanceof ProcessAbortedError
                  ? 'UNPACK_INTERRUPTED'
                  : error instanceof SafeArchiveUnpackError || error instanceof ArchiveSafetyError
                    ? error.code
                    : 'UNPACK_FAILED';
            results.push({
              ok: false,
              code,
              message: error instanceof Error ? error.message : String(error),
              index
            });
            if (isDraining()) {
              stoppedEarly = true;
              stopReason = 'shutdown';
              break;
            }
            if (clientDisconnected || requestAbort.signal.aborted) {
              stoppedEarly = true;
              stopReason = 'client_disconnected';
              break;
            }
          }
        }
      } finally {
        res.off('close', onClose);
      }

      if (!res.writableEnded && !res.destroyed) {
        res.json({
          results,
          succeededCount: results.filter((r) => r.ok).length,
          failedCount: results.filter((r) => !r.ok).length,
          ...(stoppedEarly ? { stoppedEarly: true, stopReason } : {})
        });
      }
    }
  );

  router.get('/unpack/jobs', settingsRead, (req, res) => {
    if (req.query.cleanupFailures !== undefined || req.query.beforeId !== undefined) {
      const query = cleanupQuery.parse(req.query);
      const unpacker = currentUnpacker();
      if (query.cleanupFailures === 'only') {
        res.json(unpacker.listFailedCleanups(query.beforeId));
        return;
      }
      const limit = query.limit ?? 50;
      const jobs = unpacker.listJobs({ limit });
      res.json({ jobs, cleanupFailures: unpacker.listFailedCleanups(undefined, jobs.length < limit ? jobs : undefined) });
      return;
    }
    const status =
      typeof req.query.status === 'string' && req.query.status.trim()
        ? (unpackJobStatusFilter.parse(req.query.status.trim()) as UpstreamUnpackJobStatus)
        : undefined;
    const creatorId =
      typeof req.query.creatorId === 'string' && req.query.creatorId.trim()
        ? positiveId.parse(req.query.creatorId)
        : undefined;
    const limit =
      typeof req.query.limit === 'string' && req.query.limit.trim()
        ? unpackJobsLimit.parse(req.query.limit)
        : 50;
    res.json({ jobs: currentUnpacker().listJobs({ status, creatorId, limit }) });
  });

  router.post(
    '/unpack/jobs/:id/retry-cleanup',
    libraryManage,
    guardPersistentWrite('retry upstream unpack source cleanup'),
    async (req, res) => {
      const jobId = positiveId.parse(req.params.id);
      const job = await currentUnpacker().recycleCompletedJobSource(jobId, { signal: coordinator.signal });
      if (!res.writableEnded && !res.destroyed) {
        res.json({ job });
      }
    }
  );

  router.post(
    '/unpack/jobs/:id/dismiss-stale',
    libraryManage,
    guardPersistentWrite('dismiss stale upstream unpack job'),
    (req, res) => {
      const jobId = positiveId.parse(req.params.id);
      const body = z
        .object({ reason: z.string().trim().max(300).optional() })
        .optional()
        .parse(req.body);
      const job = currentUnpacker().dismissStaleUnpackedJob(jobId, body);
      res.json({ job });
    }
  );

  router.post(
    '/unpack/jobs/:id/acknowledge-cleanup',
    libraryManage,
    guardPersistentWrite('acknowledge upstream unpack cleanup failure'),
    (req, res) => {
      const jobId = positiveId.parse(req.params.id);
      const body = z
        .object({ reason: z.string().trim().max(300).optional() })
        .optional()
        .parse(req.body);
      const job = currentUnpacker().acknowledgeCleanupFailure(jobId, body);
      res.json({ job });
    }
  );

  router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent || res.writableEnded || res.destroyed) {
      return;
    }
    if (error instanceof ServiceShuttingDownError) {
      res.status(error.status).json({
        ok: false,
        code: error.code,
        message: error.message
      });
      return;
    }
    if (error instanceof ProcessAbortedError) {
      res.status(503).json({
        ok: false,
        code: 'UNPACK_INTERRUPTED',
        message: error.message
      });
      return;
    }
    if (error instanceof DatabaseOpenGuardError) {
      res.status(error.status).json({
        ok: false,
        code: 'DATABASE_UNAVAILABLE',
        message: error.message
      });
      return;
    }
    if (error instanceof VolumeAvailabilityError) {
      res.status(error.status).json(error.toResponseBody());
      return;
    }
    if (error instanceof z.ZodError) {
      res.status(400).json({
        code: 'INVALID_UPSTREAM_INPUT',
        message: error.errors.map((issue) => issue.message).join('; ')
      });
      return;
    }
    if (
      error instanceof UpstreamRadarError ||
      error instanceof UpstreamNetworkError ||
      error instanceof UpstreamStagingError ||
      error instanceof SafeArchiveUnpackError ||
      error instanceof UpstreamPasswordVaultError
    ) {
      res.status(error.status).json({
        code: error.code,
        message: error.message,
        ...(error instanceof UpstreamStagingError && error.details ? error.details : {})
      });
      return;
    }
    if (error instanceof ArchiveSafetyError) {
      res.status(422).json({
        code: error.code,
        message: error.message
      });
      return;
    }
    if (error instanceof StorageTopologyError) {
      res.status(error.status).json({
        code: error.code,
        message: error.message,
        issues: error.issues
      });
      return;
    }
    if (error instanceof InsufficientDiskSpaceError) {
      res.status(error.status).json({
        code: error.code,
        message: error.message
      });
      return;
    }
    next(error);
  });

  return router;
}
