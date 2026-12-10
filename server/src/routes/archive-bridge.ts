import express from 'express';
import { z } from 'zod';
import { CostuanRangeDirectoryReviewRequired } from '../services/costuan-directory-coverage.js';

import { ArchiveBridgeService, isLoopbackAddress } from '../services/archive-bridge-service.js';
import {
  ArchiveDownloadTaskService,
  type ArchiveDownloadTaskStatus
} from '../services/archive-download-task-service.js';
import {
  ArchiveMetadataTaskService,
  type ArchiveMetadataTaskStatus
} from '../services/archive-metadata-task-service.js';
import { ArchiveCatalogPipelineService } from '../services/archive-catalog-pipeline-service.js';
import { UpstreamStagingError, UpstreamStagingService } from '../services/upstream/upstream-staging-service.js';
import { createCreatorSyncReadRouter } from './creator-sync-read-routes.js';
import { costuanIdentityEvidenceSchema } from '../services/costuan-identity-evidence.js';
import { sourceEvidenceRecordSchema, SourceEvidenceError } from '../services/source-evidence-service.js';
import { AUTH_CONFIG_CORRUPT_CODE, AUTH_CONFIG_CORRUPT_MESSAGE, authService } from '../services/auth-service.js';
import { isStoragePersistentWritable } from '../db/database-open-guard.js';
import { storageService } from '../services/storage-service.js';
import { createRateLimiter } from '../middleware/rate-limit.js';

const BRIDGE_MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const TOKEN_HEADER = 'x-cosgallery-bridge-token';
const ALLOWED_PREFLIGHT_METHODS = new Set(['GET', 'POST', 'PATCH']);
const ALLOWED_PREFLIGHT_HEADERS = new Set(['content-type', TOKEN_HEADER]);

export const PROXY_FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip'
] as const;

const ALLOWED_EXTENSION_ORIGIN_PATTERNS = [
  /^chrome-extension:\/\/[a-p]{32}$/,
  /^moz-extension:\/\/[0-9a-f-]{36}$/i
] as const;

export function isAllowedBridgeExtensionOrigin(origin: string): boolean {
  return ALLOWED_EXTENSION_ORIGIN_PATTERNS.some((pattern) => pattern.test(origin));
}

export interface ArchiveBridgeRouterOptions {
  authFailureWindowMs?: number;
  authFailureMax?: number;
  requestWindowMs?: number;
  requestMax?: number;
}

const taskStatusSchema = z.enum([
  'pending',
  'claimed',
  'staged',
  'downloading',
  'downloaded',
  'ingested',
  'failed',
  'cancelled'
]);
const listQuerySchema = z.object({
  status: taskStatusSchema.optional(),
  creatorId: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100)
});
const claimBodySchema = z.object({
  workerId: z.string().trim().min(1).max(120),
  limit: z.coerce.number().int().min(1).max(500).default(500),
  seedTaskId: z.coerce.number().int().positive().optional()
});
const updateBodySchema = z.object({
  status: taskStatusSchema,
  workerId: z.string().trim().min(1).max(120).optional(),
  downloadId: z.union([z.string().trim().max(160), z.null()]).optional(),
  error: z.union([z.string().trim().max(1000), z.null()]).optional()
});
const idSchema = z.object({ id: z.coerce.number().int().positive() });
const metadataListQuerySchema = z.object({
  status: z.enum(['pending', 'claimed', 'completed', 'not_found', 'failed', 'cancelled']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  page: z.coerce.number().int().positive().default(1)
});
const metadataClaimBodySchema = z.object({
  workerId: z.string().trim().min(1).max(120),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  taskIds: z.array(z.number().int().positive()).min(1).max(500),
  rounds: z.array(z.object({ taskId: z.number().int().positive(), checkRoundId: z.string().trim().min(1).max(120) }).strict()).min(1).max(500).optional()
}).strict();
const metadataResultBodySchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('completed'),
    workerId: z.string().trim().min(1).max(120),
    record: z.record(z.unknown()),
    canonicalCreatorId:z.number().int().positive().optional(),
    receiptId:z.string().trim().min(1).max(120).optional(),
    expectedAttempt:z.number().int().positive().optional()
  }),
  z.object({
    status: z.enum(['not_found', 'failed', 'pending']),
    workerId: z.string().trim().min(1).max(120),
    error: z.union([z.string().trim().max(1000), z.null()]).optional(),
    expectedAttempt:z.number().int().positive().optional()
  })
]);

export function createArchiveBridgeRouter(options: ArchiveBridgeRouterOptions = {}) {
  const router = express.Router();
  const authFailureWindowMs = options.authFailureWindowMs ?? 60_000;
  const authFailureMax = options.authFailureMax ?? 20;
  const requestWindowMs = options.requestWindowMs ?? 60_000;
  const requestMax = options.requestMax ?? 300;

  const failedAuthStore = new Map<string, { count: number; resetTime: number }>();
  const failedAuthCleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, info] of failedAuthStore.entries()) {
      if (now > info.resetTime) {
        failedAuthStore.delete(key);
      }
    }
  }, authFailureWindowMs);
  failedAuthCleanup.unref();

  const authenticatedRateLimiter = createRateLimiter({
    windowMs: requestWindowMs,
    max: requestMax,
    message: 'Too many archive bridge requests, please try again later.'
  });

  // 1. Security headers, loopback-only, proxy-header rejection, strict extension CORS/Origin,
  //    strict OPTIONS preflight, DB availability, failed-auth throttling, and token auth.
  //    All executed BEFORE any JSON body parsing.
  router.use((request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    response.vary('Origin');
    response.vary(TOKEN_HEADER);

    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      response.status(403).json({ message: 'Archive bridge is available only on loopback.' });
      return;
    }

    if (PROXY_FORWARDING_HEADERS.some((header) => request.headers[header] !== undefined)) {
      response.status(403).json({ message: 'Proxy forwarding headers are not allowed on the local archive bridge.' });
      return;
    }

    const hasOriginHeader = request.headers.origin !== undefined;
    const origin = request.get('origin');
    if (hasOriginHeader) {
      if (!origin || !isAllowedBridgeExtensionOrigin(origin)) {
        response.status(403).json({ message: 'Origin is not allowed on the local archive bridge.' });
        return;
      }
      response.setHeader('Access-Control-Allow-Origin', origin);
    } else if (
      request.headers.referer !== undefined ||
      (request.headers['sec-fetch-site'] !== undefined && request.get('sec-fetch-site') !== 'none')
    ) {
      response.status(403).json({ message: 'Request provenance is not allowed on the local archive bridge.' });
      return;
    }

    if (request.method === 'OPTIONS') {
      if (!hasOriginHeader || !origin) {
        response.status(403).json({ message: 'Origin header is required for archive bridge preflight.' });
        return;
      }

      const rawRequestedMethod = request.get('access-control-request-method');
      if (rawRequestedMethod !== undefined) {
        const requestedMethod = rawRequestedMethod.trim().toUpperCase();
        if (!ALLOWED_PREFLIGHT_METHODS.has(requestedMethod)) {
          response.removeHeader('Access-Control-Allow-Origin');
          response.status(403).json({ message: 'Preflight method is not allowed on the local archive bridge.' });
          return;
        }
      }

      const rawRequestedHeaders = request.get('access-control-request-headers');
      if (rawRequestedHeaders !== undefined) {
        const requestedHeaders = rawRequestedHeaders
          .split(',')
          .map((header) => header.trim().toLowerCase())
          .filter(Boolean);
        if (requestedHeaders.some((header) => !ALLOWED_PREFLIGHT_HEADERS.has(header))) {
          response.removeHeader('Access-Control-Allow-Origin');
          response.status(403).json({ message: 'Preflight header is not allowed on the local archive bridge.' });
          return;
        }
      }

      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', `Content-Type, ${TOKEN_HEADER}`);
      response.setHeader('Access-Control-Max-Age', '600');
      if (request.get('access-control-request-private-network') === 'true') {
        response.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      response.status(204).end();
      return;
    }

    if (!isStoragePersistentWritable(storageService)) {
      response.status(503).json({
        code: 'DATABASE_UNAVAILABLE',
        message: 'Persistent database is unavailable; archive bridge is blocked.'
      });
      return;
    }

    const clientKey = request.socket.remoteAddress || request.ip || 'unknown';
    const now = Date.now();
    const failureInfo = failedAuthStore.get(clientKey);
    if (failureInfo && now <= failureInfo.resetTime && failureInfo.count >= authFailureMax) {
      response.status(429).json({
        message: 'Too many failed archive bridge authentication attempts, please try again later.'
      });
      return;
    }

    const service = new ArchiveBridgeService();
    if (!service.verifyToken(request.get(TOKEN_HEADER) ?? '')) {
      if (!failureInfo || now > failureInfo.resetTime) {
        failedAuthStore.set(clientKey, { count: 1, resetTime: now + authFailureWindowMs });
      } else {
        failureInfo.count += 1;
      }
      response.status(401).json({ message: 'Invalid archive bridge token.' });
      return;
    }

    if (BRIDGE_MUTATING_METHODS.has(request.method.toUpperCase()) && authService.isCorrupt()) {
      response.status(503).json({
        code: AUTH_CONFIG_CORRUPT_CODE,
        message: AUTH_CONFIG_CORRUPT_MESSAGE
      });
      return;
    }

    next();
  });

  // 2. Authenticated request rate limiter (before JSON body parsing).
  router.use(authenticatedRateLimiter);

  // 3. Route-scoped JSON body parsers (only reached after full auth & rate-limit checks).
  router.use('/metadata-tasks/:id/source-evidence', express.json({ limit: '1mb' }));
  router.use('/metadata-tasks/:id/validate-source', express.json({ limit: '4mb' }));
  router.use('/upstream-staging/tasks/batch-status', express.json({ limit: '512kb' }));
  router.use(express.json({ limit: '256kb' }));

  router.get('/ping', (_request, response) => {
    response.json({ ok: true, service: 'cosgallery-archive-bridge', version: 4, capabilities:{rosterFirstCollectionV1:true, unifiedCreatorSyncV1:true, baiduDirectStageV1:true, sourceEvidenceV1:true, upstreamStagingV1:true} });
  });

  router.use(createCreatorSyncReadRouter());
  router.post('/creator-sync/checks', (request, response) => {
    const body = z.object({ creatorIds: z.array(z.number().int().positive()).min(1).max(500),
      requestId: z.string().trim().min(1).max(120), retry: z.boolean().optional() }).strict().parse(request.body);
    response.json(new ArchiveMetadataTaskService().planSelected(body));
  });

  router.get('/metadata-tasks', (request, response) => {
    const query = metadataListQuerySchema.parse(request.query);
    const service = new ArchiveMetadataTaskService();
    response.json(service.list({
      source: 'costuan',
      status: query.status as ArchiveMetadataTaskStatus | undefined,
      limit: query.limit,
      page:query.page
    }));
  });

  router.post('/metadata-tasks/claim', (request, response) => {
    const body = metadataClaimBodySchema.parse(request.body);
    const service = new ArchiveMetadataTaskService();
    response.json({ items: service.claim({ ...body, source: 'costuan' }) });
  });

  router.patch('/metadata-tasks/:id', (request, response) => {
    const params = idSchema.parse(request.params);
    const body = metadataResultBodySchema.parse(request.body);
    const service = new ArchiveMetadataTaskService();
    if (body.status === 'completed') {
      response.json({ ok: true, ...service.complete({
        id: params.id,
        workerId: body.workerId,
        record: body.record,
        canonicalCreatorId:body.canonicalCreatorId,receiptId:body.receiptId,expectedAttempt:body.expectedAttempt
      }) });
      return;
    }
    response.json({ ok: true, task: service.report({
      id: params.id,
      workerId: body.workerId,
      status: body.status,
      error: body.error,expectedAttempt:body.expectedAttempt
    }) });
  });

  router.post('/metadata-tasks/:id/source-evidence',(request,response)=>{
    const {id}=idSchema.parse(request.params);
    const body=z.object({workerId:z.string().trim().min(1).max(120),canonicalCreatorId:z.number().int().positive(),
      expectedAttempt:z.number().int().positive(),requestId:z.string().trim().min(1).max(240),record:sourceEvidenceRecordSchema}).strict().parse(request.body);
    try { response.json({ok:true,...new ArchiveMetadataTaskService().recordSourceEvidence({id,...body})}); }
    catch(error) {
      if(error instanceof SourceEvidenceError) {response.status(error.status).json({ok:false,message:error.message});return;}
      throw error;
    }
  });

  router.post('/metadata-tasks/:id/validate-source', (request,response) => {
    const {id}=idSchema.parse(request.params);
    const body=z.object({workerId:z.string().trim().min(1).max(120),canonicalCreatorId:z.number().int().positive(),
      postId:z.string().trim().min(1).max(255),title:z.string().trim().min(1).max(1000),expectedAttempt:z.number().int().positive().optional(),
      resourceDirectoryText:z.string().max(2_000_000).optional(),identityEvidence:costuanIdentityEvidenceSchema.optional()}).strict().parse(request.body);
    response.json({ok:true,task:new ArchiveMetadataTaskService().validateSource({id,...body})});
  });

  router.post('/metadata-tasks/:id/validate-directory', (request, response) => {
    const { id } = idSchema.parse(request.params);
    const body = z.object({ workerId:z.string().trim().min(1).max(120), canonicalCreatorId:z.number().int().positive(),
      expectedAttempt:z.number().int().positive(), record:z.record(z.unknown()) }).strict().parse(request.body);
    try {
      response.json({ ok:true, ...new ArchiveMetadataTaskService().validateDirectory({id,...body}) });
    } catch (error) {
      if (error instanceof CostuanRangeDirectoryReviewRequired) {
        response.status(400).json({ok:false,message:error.message,code:error.code,coverage:error.coverage});
        return;
      }
      throw error;
    }
  });

  router.post('/metadata-tasks/finalize-selected', async (request, response) => {
    const body=z.object({workerId:z.string().trim().min(1).max(120),creatorIds:z.array(z.number().int().positive()).min(1).max(500),
      taskIds:z.array(z.number().int().positive()).min(1).max(500),
      attempts:z.array(z.object({taskId:z.number().int().positive(),expectedAttempt:z.number().int().positive()}).strict()).min(1).max(500).optional()}).strict().parse(request.body);
    const catalog=await new ArchiveMetadataTaskService().finalizeSelected(body,
      creatorIds=>new ArchiveCatalogPipelineService().refreshAfterMetadataTasks({creatorIds}));
    response.json({ok:true,catalog});
  });

  router.post('/metadata-tasks/finalize', (_request, response) => {
    response.status(410).json({ message: 'Unscoped finalization is retired. Use finalize-selected with explicit tasks and accepted attempts.' });
  });

  router.get('/download-tasks', (request, response) => {
    const query = listQuerySchema.parse(request.query);
    const service = new ArchiveDownloadTaskService();
    response.json(service.list({
      status: query.status as ArchiveDownloadTaskStatus | undefined,
      creatorId: query.creatorId,
      limit: query.limit
    }));
  });

  router.post('/download-tasks/claim', (request, response) => {
    const body = claimBodySchema.parse(request.body);
    const service = new ArchiveDownloadTaskService();
    response.json({ items: service.claim(body) });
  });

  router.patch('/download-tasks/:id', (request, response) => {
    const params = idSchema.parse(request.params);
    const body = updateBodySchema.parse(request.body);
    const service = new ArchiveDownloadTaskService();
    const task = service.update(params.id, {
      status: body.status,
      workerId: body.workerId,
      downloadId: body.downloadId,
      error: body.error
    });
    if (!task) {
      response.status(404).json({ message: 'Archive download task not found.' });
      return;
    }
    response.json({ ok: true, task });
  });

  // Multi-source upstream staging bridge protocol (M1, purely additive to legacy Costuan endpoints).
  const sendStagingResponse = (response: express.Response, action: () => unknown) => {
    try {
      response.json(action());
    } catch (error) {
      if (error instanceof z.ZodError) {
        response.status(400).json({
          ok: false,
          code: 'INVALID_STAGING_INPUT',
          message: error.errors.map((issue) => issue.message).join('; ')
        });
        return;
      }
      if (error instanceof UpstreamStagingError) {
        response.status(error.status).json({
          ok: false,
          code: error.code,
          message: error.message
        });
        return;
      }
      throw error;
    }
  };

  router.get('/upstream-staging/summary', (_request, response) => {
    sendStagingResponse(response, () => new UpstreamStagingService().getBridgeSummary());
  });

  router.post('/upstream-staging/claim', (request, response) => {
    sendStagingResponse(response, () => {
      const claim = new UpstreamStagingService().claimForBridge(request.body);
      return { ok: true, claim };
    });
  });

  router.post('/upstream-staging/subscriptions/:subscriptionId/delivery-cache', (request, response) => {
    sendStagingResponse(response, () => {
      const subscriptionId = z.coerce.number().int().positive().parse(request.params.subscriptionId);
      const delivery = new UpstreamStagingService().upsertDeliveryCacheFromBridge(subscriptionId, request.body);
      return { ok: true, delivery };
    });
  });

  router.post('/upstream-staging/batches/:batchId/intent', (request, response) => {
    sendStagingResponse(response, () => {
      const batchId = z.string().trim().min(1).max(80).parse(request.params.batchId);
      const intent = new UpstreamStagingService().recordSaveIntent(batchId, request.body);
      return { ok: true, ...intent };
    });
  });

  router.patch('/upstream-staging/tasks/batch-status', (request, response) => {
    sendStagingResponse(response, () => {
      const result = new UpstreamStagingService().batchUpdateTaskStatus(request.body);
      return { ok: true, ...result };
    });
  });

  router.use((_request, response) => {
    response.status(404).json({ message: 'Archive bridge route not found.' });
  });

  return router;
}

export const archiveBridgeRouter = createArchiveBridgeRouter();
