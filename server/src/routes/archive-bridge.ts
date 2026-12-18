import express from 'express';
import { z } from 'zod';

import { ArchiveBridgeService, isLoopbackAddress } from '../services/archive-bridge-service.js';
import { UpstreamStagingError, UpstreamStagingService } from '../services/upstream/upstream-staging-service.js';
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
  router.use('/upstream-staging/tasks/batch-status', express.json({ limit: '512kb' }));
  router.use(express.json({ limit: '256kb' }));

  router.get('/ping', (_request, response) => {
    response.json({
      ok: true,
      service: 'cosgallery-archive-bridge',
      version: 4,
      capabilities: {
        upstreamStagingV1: true,
        upstreamStagingMultiSourceClaim: true
      }
    });
  });

  // Multi-source upstream staging bridge protocol (CosGalleryUpstreamStager v0.2.0).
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
