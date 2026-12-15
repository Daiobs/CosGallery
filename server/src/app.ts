import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import { ArchiveMetadataTaskError } from './services/archive-metadata-task-service.js';
import { CatalogReconcileSafetyError } from './services/archive-catalog-service.js';

import { appConfig, repositoryRoot } from './config/env.js';
import { DatabaseOpenGuardError, isStoragePersistentWritable } from './db/database-open-guard.js';
import { WorkTagServiceError } from './services/work-tag-service.js';
import { SmartCollectionServiceError } from './services/smart-collection-service.js';
import { requireApiAuthentication, requireMediaAuthentication } from './middleware/auth-protection.js';
import { requireTrustedMutationRequest } from './middleware/csrf-protection.js';
import { createAllowedRequestHost } from './middleware/request-host.js';
import { blockPublicDemoMutations } from './middleware/public-demo-mode.js';
import { createTextCompression, mountClientDelivery } from './middleware/text-delivery.js';
import { denyRecoveryFileRequests } from './middleware/protected-recovery-files.js';
import { apiRouter } from './routes/api.js';
import { createWorkRemovalRouter } from './routes/work-removal-routes.js';
import { createArchiveBridgeRouter } from './routes/archive-bridge.js';
import { createCompanionRouter } from './routes/companion-routes.js';
import { AuthConfigCorruptError, authService } from './services/auth-service.js';
import { storageService } from './services/storage-service.js';
import { lazyThumbnailsRouter, lazyPreviewsRouter } from './routes/lazy-derivatives.js';
import { securityHeaders } from './middleware/security-headers.js';
import { createHttpErrorHandler, requestIdentity } from './middleware/http-errors.js';
import { MediaTrashError } from './services/media-trash-service.js';
import {
  SERVICE_SHUTTING_DOWN_CODE,
  SERVICE_SHUTTING_DOWN_MESSAGE,
  ServiceShuttingDownError,
  shutdownCoordinator
} from './services/shutdown-coordinator.js';
import { StorageTopologyError } from './services/storage-topology-validator.js';
import { InsufficientDiskSpaceError } from './services/disk-space-guard.js';
import { LibraryRelocationError } from './services/library-relocation-service.js';
import { ScanControlError } from './services/scan-operation.js';
import { VolumeAvailabilityError } from './services/volume-resolver.js';
import { VolumeManagementError } from './services/volume-management-service.js';
import { VolumeRebindError } from './services/volume-rebind-core.js';
import { CreatorVolumeRebindError } from './services/creator-volume-rebind-service.js';
import { CrossVolumeDuplicateCreatorError } from './services/cross-volume-conflict-service.js';
import {
  CreatorVolumeInvariantError,
  MultiVolumeOperationUnsupportedError
} from './db/storage-volume-bootstrap.js';

const MUTATING_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function applyApiNoStoreHeaders(response: Pick<express.Response, 'setHeader'>) {
  authService.setNoStoreHeaders(response as express.Response);
  if (authService.isEnabled() || authService.isCorrupt()) {
    response.setHeader('Vary', 'Cookie');
  }
}

export function requireNotDraining(
  request: express.Request,
  response: express.Response,
  next: express.NextFunction
): void {
  const method = request.method.toUpperCase();
  if (shutdownCoordinator.isDraining() && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    authService.setNoStoreHeaders(response);
    response.status(503).json({
      ok: false,
      code: SERVICE_SHUTTING_DOWN_CODE,
      message: SERVICE_SHUTTING_DOWN_MESSAGE
    });
    return;
  }

  next();
}

export function requireWritableDatabase(
  request: express.Request,
  response: express.Response,
  next: express.NextFunction
): void {
  if (!MUTATING_HTTP_METHODS.has(request.method.toUpperCase())) {
    next();
    return;
  }

  if (!isStoragePersistentWritable(storageService)) {
    authService.setNoStoreHeaders(response);
    response.status(503).json({
      code: 'DATABASE_UNAVAILABLE',
      message: 'Persistent database is unavailable; write operations are blocked.'
    });
    return;
  }

  next();
}

export function createApp() {
  authService.initialize();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  const clientDist = path.join(repositoryRoot, 'client', 'dist');
  const clientHtml = path.join(clientDist, 'index.html');
  app.use(requestIdentity);
  app.use(securityHeaders(fs.existsSync(clientHtml) ? fs.readFileSync(clientHtml, 'utf8') : '', appConfig.nodeEnv === 'development'));
  app.use(createAllowedRequestHost({ serverHost: appConfig.host, allowedHosts: appConfig.allowedHosts }));
  app.use(denyRecoveryFileRequests());
  app.use(createTextCompression());

  // Separate bounded read-only bearer protocol. Global Host/security/error
  // boundaries remain; no normal API/session/bridge privileges or CORS changes.
  app.use('/api/companion/v1', createCompanionRouter());

  // Dedicated loopback-only bridge surface. Mounted before global JSON body
  // parsing so loopback, proxy-header, extension-origin CORS, auth and rate
  // limits run before any payload is parsed.
  app.use(
    '/api/archive-bridge',
    (_request, response, next) => {
      applyApiNoStoreHeaders(response);
      next();
    },
    requireNotDraining,
    createArchiveBridgeRouter()
  );

  // Only bounded source-evidence text needs more than the default JSON limit.
  // The service separately caps raw text, lines, URLs and diagnostics; no uploads.
  app.use('/api/admin/archive-catalog/source-evidence', express.json({ limit: '1mb' }));
  // Bounded selection/confirmation payloads only; files and manifests are never uploaded.
  app.use('/api/admin/local-admission', express.json({ limit: '1mb' }));
  app.use('/api/admin/local-review', express.json({ limit: '1mb' }));
  app.use(express.json());

  // Disk provenance is checked in every mode, including eager/background output.
  app.use('/thumbnails', requireMediaAuthentication, lazyThumbnailsRouter);
  app.use('/previews', requireMediaAuthentication, lazyPreviewsRouter);

  app.use('/api', (_request, response, next) => {
    applyApiNoStoreHeaders(response);
    next();
  });
  app.use(
    '/api',
    requireNotDraining,
    blockPublicDemoMutations,
    requireTrustedMutationRequest,
    requireWritableDatabase,
    requireApiAuthentication,
    createWorkRemovalRouter(),
    apiRouter
  );

  if (appConfig.nodeEnv === 'production') {
    if (fs.existsSync(clientDist)) {
      mountClientDelivery(app, clientDist);
    }
  }

  app.use(createHttpErrorHandler(error => error instanceof ArchiveMetadataTaskError
    ? { status: error.status, code: 'ARCHIVE_METADATA_TASK_REJECTED', message: error.message }
    : error instanceof MediaTrashError
      ? { status: error.status, code: error.code, message: error.message }
      : error instanceof AuthConfigCorruptError
        ? { status: error.status, code: error.code, message: error.message }
        : error instanceof StorageTopologyError
          ? { status: error.status, code: error.code, message: error.message }
          : error instanceof LibraryRelocationError
            ? { status: error.status, code: error.code, message: error.message }
            : error instanceof ScanControlError
              ? { status: error.status, code: error.code, message: error.message }
              : error instanceof InsufficientDiskSpaceError
              ? { status: error.status, code: error.code, message: error.message }
              : error instanceof ServiceShuttingDownError
                ? { status: error.status, code: error.code, message: error.message }
                : error instanceof VolumeAvailabilityError
                  ? { status: error.status, code: error.code, message: error.message }
                  : error instanceof VolumeManagementError
                    ? { status: error.status, code: error.code, message: error.message }
                    : error instanceof VolumeRebindError
                      ? { status: error.status, code: error.code, message: error.message }
                      : error instanceof CreatorVolumeRebindError
                        ? { status: error.status, code: error.code, message: error.message }
                        : error instanceof CatalogReconcileSafetyError
                          ? { status: 409, code: error.code, message: error.message }
                  : error instanceof CrossVolumeDuplicateCreatorError
                    ? { status: error.status, code: error.code, message: error.message }
                  : error instanceof MultiVolumeOperationUnsupportedError
                    ? { status: error.status, code: error.code, message: error.message }
                    : error instanceof CreatorVolumeInvariantError
                      ? { status: error.status, code: error.code, message: error.message }
                      : error instanceof DatabaseOpenGuardError
                    ? { status: error.status, code: 'DATABASE_UNAVAILABLE', message: 'Persistent database is unavailable.' }
                    : error instanceof WorkTagServiceError
                      ? { status: error.status, code: error.code, message: error.message }
                      : error instanceof SmartCollectionServiceError
                        ? { status: error.status, code: error.code, message: error.message } : null));

  return app;
}
