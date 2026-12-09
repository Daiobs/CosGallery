import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';

import { databaseManager } from '../db/database.js';
import { requireCapability } from '../middleware/auth-protection.js';
import { UpstreamNetworkError } from '../services/upstream/upstream-network.js';
import { UpstreamRadarError, UpstreamRadarService } from '../services/upstream/upstream-radar-service.js';

const positiveId = z.coerce.number().int().positive();
const sourceParam = z.string().trim().min(1).max(60).regex(/^[a-z0-9][a-z0-9_-]*$/i);
const syncRequestSchema = z
  .object({
    creatorId: z.number().int().positive().optional(),
    subscriptionId: z.number().int().positive().optional(),
    force: z.boolean().optional()
  })
  .strict();

export function createUpstreamRadarRouter(service?: UpstreamRadarService) {
  const router = Router();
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

  router.get('/summary', settingsRead, (_req, res) => {
    res.json(current().getSummary());
  });

  router.get('/sources', settingsRead, (_req, res) => {
    res.json({ sources: current().listSources() });
  });

  router.put('/sources/:source', libraryManage, (req, res) => {
    const src = sourceParam.parse(req.params.source);
    res.json(current().updateSourceConfig(src, req.body));
  });

  router.post('/sources/:source/cold-start-preview', libraryManage, async (req, res) => {
    const src = sourceParam.parse(req.params.source);
    res.json(await current().previewColdStartBindings(src));
  });

  router.post('/sources/:source/bindings', libraryManage, (req, res) => {
    const src = sourceParam.parse(req.params.source);
    res.status(201).json(current().commitBatchBindings(src, req.body));
  });

  router.post('/sources/:source/sync', libraryManage, async (req, res) => {
    const src = sourceParam.parse(req.params.source);
    const body = req.body && Object.keys(req.body).length > 0 ? syncRequestSchema.parse(req.body) : {};
    res.json(await current().syncSource(src, body));
  });

  router.delete('/subscriptions/:subscriptionId', libraryManage, (req, res) => {
    const subId = positiveId.parse(req.params.subscriptionId);
    res.json(current().deleteSubscription(subId));
  });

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

  router.post('/creators/:creatorId/confirm-legacy-coverage', libraryManage, (req, res) => {
    const creatorId = positiveId.parse(req.params.creatorId);
    res.json(current().confirmLegacyLocalCoverageBatch(creatorId, req.body));
  });

  router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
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
