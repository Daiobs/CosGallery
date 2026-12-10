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
import { UpstreamNetworkError } from '../services/upstream/upstream-network.js';
import { UpstreamRadarError, UpstreamRadarService } from '../services/upstream/upstream-radar-service.js';
import { VolumeAvailabilityError } from '../services/volume-resolver.js';

const positiveId = z.coerce.number().int().positive();
const sourceParam = z.string().trim().min(1).max(60).regex(/^[a-z0-9][a-z0-9_-]*$/i);
const syncRequestSchema = z
  .object({
    creatorId: z.number().int().positive().optional(),
    subscriptionId: z.number().int().positive().optional(),
    force: z.boolean().optional()
  })
  .strict();

export interface UpstreamRadarRouterOptions {
  shutdownCoordinator?: Pick<ShutdownCoordinator, 'assertNotDraining' | 'signal'>;
  storage?: Parameters<typeof assertStoragePersistentWritable>[0];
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

  const current = () => {
    if (service) return service;
    const db = databaseManager.connection;
    if (db !== connection) {
      connection = db;
      instance = new UpstreamRadarService(db);
    }
    return instance!;
  };

  const settingsRead = requireCapability('canAccessSettings', 'Admin access is required.');
  const libraryManage = requireCapability('canManageLibrary', 'Admin access is required.');

  const guardPersistentWrite = (operation: string) => (_req: Request, _res: Response, next: NextFunction) => {
    coordinator.assertNotDraining(operation);
    assertStoragePersistentWritable(storage, operation);
    next();
  };

  router.get('/summary', settingsRead, (_req, res) => {
    res.json(current().getSummary());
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

  router.get('/overview', settingsRead, (req, res) => {
    const src = typeof req.query.source === 'string' && req.query.source.trim()
      ? sourceParam.parse(req.query.source)
      : undefined;
    res.json({ items: current().getOverview(src) });
  });

  router.get('/creators/:creatorId/reconciliation', settingsRead, (req, res) => {
    const creatorId = positiveId.parse(req.params.creatorId);
    const src = typeof req.query.source === 'string' && req.query.source.trim()
      ? sourceParam.parse(req.query.source)
      : 'ecytt';
    res.json(current().getCreatorReconciliation(creatorId, src));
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

  router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (error instanceof ServiceShuttingDownError) {
      res.status(error.status).json({
        ok: false,
        code: error.code,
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
    if (error instanceof UpstreamRadarError || error instanceof UpstreamNetworkError) {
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
