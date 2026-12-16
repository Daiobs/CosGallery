import express from 'express';
import { z } from 'zod';
import { ACCENT_COLORS } from '../types/accent-color.js';
import { getAppearance, saveAppearance } from '../services/appearance-service.js';

import { AUTH_PASSWORD_MAX_LENGTH, AUTH_PASSWORD_MIN_LENGTH, authService } from '../services/auth-service.js';
import { ARCHIVE_CATALOG_INBOX_ROOT_SETTING_KEY } from '../constants/app-setting-keys.js';
import { databaseManager } from '../db/database.js';
import { appSettingsRepository, maintenanceRepository, postRepository, scanRunRepository } from '../db/repositories.js';
import {
  readLegacyPostMemberFingerprints,
  type LegacyPostTrashDeletePrecondition
} from '../db/legacy-post-removal.js';
import { volumeRegistryService } from '../services/volume-registry-service.js';
import {
  ArchiveCatalogPipelineService,
  type ArchiveCatalogPipelineResult
} from '../services/archive-catalog-pipeline-service.js';
import { ArchiveCatalogQueryService } from '../services/archive-catalog-query-service.js';
import { CatalogReconcileSafetyError } from '../services/archive-catalog-service.js';
import { ManagedCreatorError, ManagedCreatorService, managedFolderRatingSchema } from '../services/managed-creator-service.js';
import { CreatorGalleryLabelService, galleryLabelSchema } from '../services/creator-gallery-label-service.js';
import { WORK_TAG_NAMESPACES } from '../utils/work-tag-normalization.js';
import { WorkTagServiceError, workTagService, type WorkDiscoveryFilterInput } from '../services/work-tag-service.js';
import { SmartCollectionServiceError, smartCollectionService } from '../services/smart-collection-service.js';
import { workTagAutoTagService } from '../services/work-tag-auto-tag-service.js';
import { getVisibleWorkPostProjection } from '../services/work-tag-projection.js';
import {
  ArchiveBridgeService,
  archiveBridgeTokenExpiresInDaysSchema
} from '../services/archive-bridge-service.js';
import { ArchiveDownloadTaskService } from '../services/archive-download-task-service.js';
import { ArchiveMetadataTaskService } from '../services/archive-metadata-task-service.js';
import { createCreatorSyncReadRouter } from './creator-sync-read-routes.js';
import { createResourceCatalogRouter } from './resource-catalog-routes.js';
import { createSourceEvidenceRouter } from './source-evidence-routes.js';
import { createLocalAdmissionWebRouter } from './local-admission-web-routes.js';
import { createUpstreamRadarRouter } from './upstream-radar-routes.js';
import { createLocalReviewRouter } from './local-review-routes.js';
import { createApplicationRecoveryRouter } from './application-recovery-routes.js';
import { createCompanionGrantRouter } from './companion-grant-routes.js';
import { createMediaTrashRouter } from './media-trash-routes.js';
import {
  localIngestService,
  type LocalIngestJob,
  type LocalIngestJobFilter
} from '../services/local-ingest-service.js';
import {
  LocalIngestOperationActiveError,
  localIngestOperationCoordinator,
  type LocalIngestOperationContext,
  type LocalIngestOperationKind,
  type LocalIngestOperationRun,
  type LocalIngestOperationSnapshot
} from '../services/local-ingest-operation-coordinator.js';
import { localIngestSettingsService } from '../services/local-ingest-settings-service.js';
import {
  LocalIngestDestinationError,
  LocalIngestDestinationService
} from '../services/local-ingest-destination-service.js';
import { recycleBinAdapter } from '../services/recycle-bin-adapter.js';
import {
  FOLDER_SHARE_PASSWORD_MAX_LENGTH,
  FOLDER_SHARE_PASSWORD_MIN_LENGTH,
  folderShareService
} from '../services/folder-share-service.js';
import { ReelQueueExpiredError } from '../services/reel-queue.js';
import { galleryService } from '../services/gallery-service.js';
import { permanentDeletionService } from '../services/permanent-deletion-service.js';
import { ReelPlaybackError, resolveReelPlayback, resolveReelMediaPlayback, resolveGalleryMediaPlayback } from '../services/reel-playback-service.js';
import { serveReelMedia, serveReelPreview, serveVideoStoryboard, serveVideoStoryboardSheet } from './reel-media.js';
import { SourceIndexOutdatedError } from '../utils/derivative-version.js';
import { applyDerivativeErrorHeaders, applyOriginalMediaHeaders } from '../utils/media-response.js';
import { VolumeAvailabilityError } from '../services/volume-resolver.js';
import {
  VolumeManagementError,
  volumeManagementService
} from '../services/volume-management-service.js';
import {
  commitBatchVolumeRebind,
  commitVolumeRebind,
  preflightBatchVolumeRebind,
  preflightVolumeRebind,
  VolumeRebindError
} from '../services/volume-rebind-core.js';
import {
  CreatorVolumeRebindError,
  creatorVolumeRebindService
} from '../services/creator-volume-rebind-service.js';
import { CrossVolumeDuplicateCreatorError } from '../services/cross-volume-conflict-service.js';
import { sanitizeHostPathsInMessage } from '../utils/path-sanitization.js';
import {
  CreatorVolumeInvariantError,
  MultiVolumeOperationUnsupportedError
} from '../db/storage-volume-bootstrap.js';
import { requireCapability } from '../middleware/auth-protection.js';
import { createRateLimiter } from '../middleware/rate-limit.js';
import {
  LIBRARY_REBUILD_REQUIRED_MESSAGE,
  LibraryRebuildBlockedError,
  ScanBusyError,
  scannerService
} from '../services/scanner-service.js';
import { assertStoragePersistentWritable } from '../db/database-open-guard.js';
import { storageService } from '../services/storage-service.js';
import { libraryIdentityService, LibraryIdentityWriteError } from '../services/library-identity-service.js';
import { evaluateSystemHealthSnapshot, getAdminDiagnostics, toDiagnosticStorageVolumes } from '../services/admin-diagnostics-service.js';
import { watcherService } from '../services/watcher-service.js';
import { serveDerivativeForImage } from './lazy-derivatives.js';
import { logRequestFailure, sendUnexpectedError } from '../middleware/http-errors.js';
import { buildInfo } from '../build-info.js';
import {
  SERVICE_SHUTTING_DOWN_CODE,
  SERVICE_SHUTTING_DOWN_MESSAGE,
  shutdownCoordinator
} from '../services/shutdown-coordinator.js';
import { StorageTopologyError } from '../services/storage-topology-validator.js';

const router = express.Router();
router.use((request, response, next) => {
  const method = request.method.toUpperCase();
  if (
    shutdownCoordinator.isDraining() &&
    method !== 'GET' &&
    method !== 'HEAD' &&
    method !== 'OPTIONS'
  ) {
    response.status(503).json({
      ok: false,
      code: SERVICE_SHUTTING_DOWN_CODE,
      message: SERVICE_SHUTTING_DOWN_MESSAGE
    });
    return;
  }

  next();
});
router.use(createMediaTrashRouter());

function managedResponse(response: express.Response, action: () => unknown, status = 200) {
  try { response.status(status).json(action()); } catch (error) {
    if (error instanceof z.ZodError) {
      response.status(400).json({ code: 'INVALID_CREATOR_INPUT', message: error.errors.map(issue => issue.message).join('; ') });
      return;
    }
    if (!(error instanceof ManagedCreatorError)) throw error;
    response.status(error.status).json({ code: error.code, message: error.message, candidates: error.candidates });
  }
}

const managedAccess = requireCapability('canManageLibrary', 'Admin access is required.');
router.use('/admin/companion/grants', requireCapability('canAccessSettings', 'Admin access is required.'), createCompanionGrantRouter());
router.use('/admin/recovery-points', requireCapability('canAccessSettings', 'Admin access is required.'), createApplicationRecoveryRouter());
router.use('/admin/local-admission', managedAccess, createLocalAdmissionWebRouter());
router.use('/admin/upstream-radar', createUpstreamRadarRouter());
router.use('/admin/local-review', managedAccess, createLocalReviewRouter());
router.use('/admin/archive-catalog/source-evidence', managedAccess, createSourceEvidenceRouter());
router.use('/admin/archive-catalog/resource-catalog', requireCapability('canAccessSettings', 'Admin access is required.'), createResourceCatalogRouter());
router.use('/admin/archive-catalog', requireCapability('canAccessSettings', 'Admin access is required.'), createCreatorSyncReadRouter());
router.post('/admin/archive-catalog/creators', managedAccess, (request, response) => {
  managedResponse(response, () => new ManagedCreatorService().create(request.body), 201);
});
router.get('/admin/archive-catalog/creators/:id/editing-state', managedAccess, async (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  try { response.json(await new ManagedCreatorService().editingState(id)); }
  catch (error) { managedResponse(response, () => { throw error; }); }
});
router.put('/admin/archive-catalog/creators/:id/profile-settings', managedAccess, (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  managedResponse(response, () => new ManagedCreatorService().saveProfile(id, request.body));
});
router.get('/admin/archive-catalog/creators/:id/gallery-labels', managedAccess, (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  managedResponse(response, () => new CreatorGalleryLabelService().get(id));
});
router.put('/admin/archive-catalog/creators/:id/gallery-labels', managedAccess, (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  managedResponse(response, () => new CreatorGalleryLabelService().update(id, request.body));
});
router.put('/admin/archive-catalog/creators/:id/directory-settings', managedAccess, async (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  await managedOperationResponse(response, '正在保存博主目录设置', () =>
    new ManagedCreatorService().saveDirectories(id, request.body));
});
router.get('/admin/archive-catalog/creators/:id/deletion-preview', managedAccess, (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  managedResponse(response, () => new ManagedCreatorService().deletionPreview(id));
});
router.delete('/admin/archive-catalog/creators/:id', managedAccess, (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  managedResponse(response, () => new ManagedCreatorService().deleteUnusedManualCreator(id, request.body));
});
router.patch('/admin/archive-catalog/creators/:id', managedAccess, (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  managedResponse(response, () => new ManagedCreatorService().update(id, request.body));
});
router.post('/admin/archive-catalog/creators/:id/aliases', managedAccess, (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  managedResponse(response, () => new ManagedCreatorService().addAlias(id, request.body));
});
router.delete('/admin/archive-catalog/creators/:id/aliases/:aliasId', managedAccess, (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  const aliasId = z.string().min(1).max(1500).parse(request.params.aliasId);
  managedResponse(response, () => new ManagedCreatorService().deleteAlias(id, aliasId));
});
for (const [operation, active] of [['deactivate', false], ['restore', true]] as const) {
  router.post(`/admin/archive-catalog/creators/:id/${operation}`, managedAccess, (request, response) => {
    const id = imageIdSchema.parse(request.params).id;
    managedResponse(response, () => new ManagedCreatorService().setActive(id, active, request.body));
  });
}
router.get('/admin/archive-catalog/local-creator-folders', managedAccess, (_request, response) => {
  response.json({ items: new ArchiveCatalogQueryService().listLocalFolders() });
});
const managedCreatorDestinationSchema = z.object({
  localCreatorFolderId: z.number().int().positive().nullable()
}).strict();

router.get('/admin/archive-catalog/creators/:id/ingest-destination', managedAccess, async (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  try {
    response.json(await new LocalIngestDestinationService().getPreference(id));
  } catch (error) {
    if (!(error instanceof LocalIngestDestinationError)) throw error;
    response.status(error.status).json({ code: error.code, message: error.message });
  }
});

router.put('/admin/archive-catalog/creators/:id/ingest-destination', managedAccess, async (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  try {
    const body = managedCreatorDestinationSchema.parse(request.body);
    await respondWithLocalIngestOperation(
      response,
      { state: 'running', kind: 'save-settings', message: '正在保存首选入库目录' },
      () => new LocalIngestDestinationService().setPreferred(id, body.localCreatorFolderId),
      (result) => ({
        creatorId: result.creatorId,
        preferredLocalCreatorFolderId: result.preferredLocalCreatorFolderId
      })
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      response.status(400).json({ code: 'INVALID_INGEST_DESTINATION_INPUT', message: error.errors.map(issue => issue.message).join('; ') });
      return;
    }
    if (!(error instanceof LocalIngestDestinationError)) throw error;
    response.status(error.status).json({ code: error.code, message: error.message });
  }
});
router.post('/admin/archive-catalog/local-creator-folders/:id/link', managedAccess, async (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  await managedOperationResponse(response, '正在关联博主目录', () =>
    new ManagedCreatorService().linkFolder(id, request.body));
});
router.post('/admin/archive-catalog/local-creator-folders/:id/unlink', managedAccess, async (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  await managedOperationResponse(response, '正在解除博主目录关联', () =>
    new ManagedCreatorService().unlinkFolder(id, request.body));
});

function operationCurrentJob(job: LocalIngestJob) {
  return {
    id: job.id,
    creatorId: job.creatorId,
    creatorName: job.creatorName,
    archiveName: job.sourceArchiveName,
    status: job.status,
    phase: job.phase
  };
}

function currentLocalIngestOperation(): LocalIngestOperationSnapshot {
  const snapshot = localIngestOperationCoordinator.snapshot();
  const currentId = snapshot.run?.currentJob?.id;
  if (currentId && snapshot.run) {
    try {
      snapshot.run.currentJob = operationCurrentJob(localIngestService.getJob(currentId));
    } catch {
      // A lightweight status read must remain available even if a concurrently
      // completed job was removed by an explicit future maintenance action.
    }
  }
  return snapshot;
}

async function respondWithLocalIngestOperation<T>(
  response: express.Response,
  descriptor: {
    state: 'scanning' | 'running';
    kind: LocalIngestOperationKind;
    message: string;
    run?: LocalIngestOperationRun | null;
  },
  action: (context: LocalIngestOperationContext) => Promise<T> | T,
  summarize: (result: T) => Record<string, unknown> = () => ({})
): Promise<void> {
  try {
    response.json(await localIngestOperationCoordinator.run(descriptor, action, summarize));
  } catch (error) {
    if (error instanceof LocalIngestOperationActiveError) {
      response.status(409).json({
        code: error.code,
        message: error.message,
        operation: currentLocalIngestOperation()
      });
      return;
    }
    throw error;
  }
}

async function managedOperationResponse<T>(
  response: express.Response,
  message: string,
  action: () => T
): Promise<void> {
  try {
    await respondWithLocalIngestOperation(
      response,
      { state: 'running', kind: 'save-settings', message },
      action
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      response.status(400).json({
        code: 'INVALID_CREATOR_INPUT',
        message: error.errors.map(issue => issue.message).join('; ')
      });
      return;
    }
    if (!(error instanceof ManagedCreatorError)) throw error;
    response.status(error.status).json({
      code: error.code,
      message: error.message,
      candidates: error.candidates
    });
  }
}

const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(60).default(24)
});
const mediaTypeQuerySchema = z.object({
  mediaType: z.enum(['image', 'video']).optional()
});
const originalMediaQuerySchema = z.object({
  download: z.preprocess((value) => {
    if (value === undefined) {
      return false;
    }

    if (value === true || value === 1 || value === '1' || value === 'true') {
      return true;
    }

    if (value === false || value === 0 || value === '0' || value === 'false') {
      return false;
    }

    return value;
  }, z.boolean())
});
const deleteFolderQuerySchema = z.object({
  deleteSourceFolder: z.preprocess((value) => {
    if (value === undefined) {
      return false;
    }

    if (value === true || value === 'true') {
      return true;
    }

    if (value === false || value === 'false') {
      return false;
    }

    return value;
  }, z.boolean())
});
const feedQuerySchema = paginationQuerySchema.extend({
  mode: z.enum(['recent', 'rediscover', 'random']).default('random'),
  seed: z.coerce.number().int().nonnegative().optional(),
  fullMedia: z.preprocess((value) => {
    if (value === undefined || value === null || value === '') {
      return undefined;
    }
    if (value === true || value === 'true' || value === '1' || value === 1) {
      return true;
    }
    if (value === false || value === 'false' || value === '0' || value === 0) {
      return false;
    }
    return value;
  }, z.boolean().optional()),
  mediaPreviewLimit: z.coerce.number().int().min(0).max(500).optional()
});
const reelsQuerySchema = paginationQuerySchema.extend({
  cursor: z.string().min(1).max(256).optional(),
  mode: z.enum(['recommended', 'recent', 'random']).default('recommended'),
  orientation: z.enum(['all', 'portrait', 'landscape']).default('all'),
  seed: z.coerce.number().int().nonnegative().optional(),
  lastFolder: z.string().trim().min(1).max(240).optional(),
  recentFolders: z.string().trim().max(2400).optional()
});
const workTagNamespaceSchema = z.enum(WORK_TAG_NAMESPACES);
const commaSeparatedStringListSchema = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined;
    const rawItems = Array.isArray(value) ? value : [value];
    const split = rawItems
      .flatMap((entry) => entry.split(','))
      .map((entry) => entry.trim())
      .filter(Boolean);
    return split.length > 0 ? [...new Set(split)] : undefined;
  });

const optionalBooleanQuerySchema = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((value) => {
    if (value === undefined || value === '') return undefined;
    if (typeof value === 'boolean') return value;
    const lc = value.trim().toLowerCase();
    if (lc === '1' || lc === 'true') return true;
    if (lc === '0' || lc === 'false') return false;
    return value;
  })
  .pipe(z.boolean().optional());

const mediaSearchQuerySchema = paginationQuerySchema.extend({
  q: z.string().trim().max(160).optional().default(''),
  tags: commaSeparatedStringListSchema.pipe(z.array(z.string().min(1).max(96)).max(20).optional()),
  tagAny: commaSeparatedStringListSchema.pipe(z.array(z.string().min(1).max(96)).max(20).optional()),
  tagExclude: commaSeparatedStringListSchema.pipe(z.array(z.string().min(1).max(96)).max(20).optional()),
  label: commaSeparatedStringListSchema.pipe(z.array(galleryLabelSchema).max(4).optional()),
  rating: z.enum(['R15', 'R18']).optional(),
  hasVideo: optionalBooleanQuerySchema,
  preference: z.enum(['liked', 'kept']).optional(),
  sort: z.enum(['newest', 'oldest', 'media_count_desc']).optional()
});

const workTagListQuerySchema = z.object({
  namespace: workTagNamespaceSchema.optional(),
  q: z.string().trim().max(120).optional(),
  pinnedOnly: optionalBooleanQuerySchema,
  includeEmpty: optionalBooleanQuerySchema
});

const workIdParamSchema = z.object({
  workId: z.coerce.number().int().positive()
});

const workTagDetachParamsSchema = z.object({
  workId: z.coerce.number().int().positive(),
  tagId: z.coerce.number().int().positive()
});
const cosGalleryWorksQuerySchema = paginationQuerySchema.extend({
  contentRating: z.enum(['R15', 'R18']).optional(),
  q: z.string().trim().max(160).optional()
});
const cosGalleryCreatorsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(60),
  contentRating: z.enum(['R15', 'R18', 'unclassified', 'unlinked', 'inactive']).optional(),
  preference: z.enum(['liked', 'kept']).optional(),
  label: galleryLabelSchema.optional(),
  q: z.string().trim().max(160).optional()
});
const canonicalCreatorWorkParamsSchema = z.object({
  creatorId: z.coerce.number().int().positive(),
  postId: z.coerce.number().int().positive()
});
const archiveCatalogQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  preference: z.enum(['liked', 'kept', 'unset']).optional(),
  rating: z.enum(['R15', 'R18', 'unclassified']).optional(),
  active: z.enum(['active', 'inactive', 'all']).default('active'),
  hasLocal: z.enum(['yes', 'no']).optional(),
  hasSource: z.enum(['yes', 'no', 'no-unchecked', 'no-not-found']).optional(),
  state: z.enum(['missing', 'complete', 'no-local', 'no-source', 'unresolved']).optional(),
  q: z.string().trim().max(160).optional()
});
const archiveDownloadTaskStatusSchema = z.enum([
  'pending',
  'claimed',
  'staged',
  'downloading',
  'downloaded',
  'ingested',
  'failed',
  'cancelled'
]);
const archiveDownloadTaskQuerySchema = z.object({
  status: archiveDownloadTaskStatusSchema.optional(),
  creatorId: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100)
});
const archiveDownloadPlanBodySchema = z.object({
  targetRoot: z.string().trim().min(1).max(500),
  creatorIds: z.array(z.number().int().positive()).max(1000).optional(),
  provider: z.literal('baidu').default('baidu')
});
const archiveMetadataTaskQuerySchema = z.object({
  status: z.enum(['pending', 'claimed', 'completed', 'not_found', 'failed', 'cancelled']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  page:z.coerce.number().int().positive().default(1)
});
const localIngestStatusSchema = z.enum(['pending', 'running', 'awaiting_review', 'failed', 'completed']);
const localIngestJobQuerySchema = z.object({
  status: localIngestStatusSchema.optional(),
  creatorId: z.coerce.number().int().positive().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50)
});
const localIngestScanBodySchema = z.object({}).strict();
const localIngestRunIdListSchema = z.array(z.number().int().positive()).min(1).max(500)
  .transform((values) => [...new Set(values)]);
const localIngestRunBodySchema = z.object({
  jobIds: localIngestRunIdListSchema.optional(),
  creatorIds: localIngestRunIdListSchema.optional()
}).strict().refine((value) => !(value.jobIds && value.creatorIds), {
  message: 'Choose either jobIds or creatorIds for one explicit batch scope, not both'
});
const localIngestSettingsBodySchema = z.object({
  libraryRoot: z.string().trim().min(1).max(500),
  inboxRoot: z.string().trim().min(1).max(500),
  processingRoot: z.string().trim().min(1).max(500),
  sevenZipPath: z.string().trim().max(500),
  fileStableSeconds: z.number().int().min(1).max(3600),
  recycleAfterIngest: z.boolean(),
  maxExtractionDepth: z.literal(2),
  allowlist: z.array(z.string().trim().min(1).max(255)).max(1000).optional(),
  archivePassword: z.string().max(1024).regex(/^[^\r\n\0]*$/, 'Invalid archive password').optional(),
  clearArchivePassword: z.boolean().optional()
}).refine((value) => !(value.clearArchivePassword && value.archivePassword), 'Choose either a new archive password or clear');
const localIngestAllowlistBodySchema = z.object({
  allowlist: z.array(z.string().trim().min(1).max(255)).max(1000)
}).strict();
const homeFeedDefaultBodySchema = z.object({
  defaultMode: z.enum(['recent', 'rediscover', 'random'])
});
const appLocaleBodySchema = z.object({
  defaultLocale: z.enum(['en', 'es', 'zh'])
});
const accentColorBodySchema = z.object({ accentColor: z.enum(ACCENT_COLORS) }).strict();
const reelsFeedDefaultBodySchema = z.object({
  defaultMode: z.enum(['recommended', 'recent', 'random'])
});
const folderImageOrderDefaultBodySchema = z.object({
  defaultOrder: z.enum(['newest', 'oldest'])
});
const nestedFolderTitleFormatBodySchema = z.object({
  titleFormat: z.enum(['folder', 'parent-plus-folder'])
});
const storiesModeBodySchema = z.object({
  treatStoriesAsFolders: z.boolean()
});
const excludedFoldersBodySchema = z.object({
  rules: z.array(z.string()).default([])
});
const collectionBodySchema = z.object({
  name: z.string().trim().min(1).max(80)
});

const slugSchema = z.object({
  slug: z.string().min(1).max(240)
});
const momentIdSchema = z.object({
  id: z.string().min(1).max(120)
});
const storyIdSchema = z.object({
  id: z.string().min(1).max(240)
});

const imageIdSchema = z.object({
  id: z.coerce.number().int().positive()
});
const shareLinkIdSchema = z.object({
  linkId: z.coerce.number().int().positive()
});

export const patchFolderBodySchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(300).nullable().optional()
});

export const patchImageCaptionBodySchema = z
  .object({
    caption: z.preprocess(
      (value) => (typeof value === 'string' ? value.trim() : value),
      z.string().max(300).nullable().optional()
    )
  })
  .transform((body) => ({
    caption: body.caption === '' ? null : body.caption ?? null
  }));

export const patchPostContentRatingBodySchema = z.object({
  contentRating: z.enum(['R15', 'R18'])
});

export const folderCoverBodySchema = z.object({
  imageId: z.coerce.number().int().positive()
});

const submittedPasswordSchema = z
  .string()
  .min(1, 'Password is required.')
  .max(AUTH_PASSWORD_MAX_LENGTH, `Password must be at most ${AUTH_PASSWORD_MAX_LENGTH} characters.`);
const submittedCurrentPasswordSchema = z
  .string()
  .min(1, 'Current password is required.')
  .max(AUTH_PASSWORD_MAX_LENGTH, `Current password must be at most ${AUTH_PASSWORD_MAX_LENGTH} characters.`);
const passwordFieldSchema = z
  .string()
  .min(AUTH_PASSWORD_MIN_LENGTH, `Password must be at least ${AUTH_PASSWORD_MIN_LENGTH} characters.`)
  .max(AUTH_PASSWORD_MAX_LENGTH, `Password must be at most ${AUTH_PASSWORD_MAX_LENGTH} characters.`)
  .refine((value) => value.trim().length > 0, 'Password cannot be empty.');
const loginBodySchema = z.object({
  password: submittedPasswordSchema
});
const configurePasswordBodySchema = z.object({
  password: passwordFieldSchema
});
const changePasswordBodySchema = z.object({
  currentPassword: submittedCurrentPasswordSchema,
  password: passwordFieldSchema
});
const disablePasswordBodySchema = z.object({
  currentPassword: submittedCurrentPasswordSchema
});
const viewerAccessBodySchema = z
  .object({
    mode: z.enum(['off', 'password', 'public']),
    viewerPassword: passwordFieldSchema.optional()
  })
  .superRefine((body, context) => {
    if (body.mode === 'password' && !body.viewerPassword) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Viewer password is required when viewer access mode is password.',
        path: ['viewerPassword']
      });
    }
  });
const createShareLinkBodySchema = z
  .object({
    expiresIn: z.enum(['1h', '24h', '7d', 'custom', 'unlimited']).default('24h'),
    customExpiresAt: z.string().datetime().nullable().optional(),
    unlimited: z.boolean().default(false)
  })
  .superRefine((body, context) => {
    if (body.unlimited || body.expiresIn === 'unlimited') {
      return;
    }

    if (body.expiresIn === 'custom' && !body.customExpiresAt) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Custom expiration date is required.',
        path: ['customExpiresAt']
      });
      return;
    }

    if (body.customExpiresAt && Date.parse(body.customExpiresAt) <= Date.now()) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Share links must expire in the future.',
        path: ['customExpiresAt']
      });
    }
  });
const shareTokenBodySchema = z.object({
  token: z.string().trim().min(1).max(512)
});
const sharePasswordBodySchema = z.object({
  password: z
    .string()
    .min(FOLDER_SHARE_PASSWORD_MIN_LENGTH, `Password must be at least ${FOLDER_SHARE_PASSWORD_MIN_LENGTH} characters.`)
    .max(FOLDER_SHARE_PASSWORD_MAX_LENGTH, `Password must be at most ${FOLDER_SHARE_PASSWORD_MAX_LENGTH} characters.`)
    .refine((value) => value.trim().length > 0, 'Password cannot be empty.')
});
const submittedSharePasswordBodySchema = z.object({
  password: z
    .string()
    .min(1, 'Password is required.')
    .max(FOLDER_SHARE_PASSWORD_MAX_LENGTH, `Password must be at most ${FOLDER_SHARE_PASSWORD_MAX_LENGTH} characters.`)
});

export const authRequestBodySchemas = {
  login: loginBodySchema,
  configurePassword: configurePasswordBodySchema,
  changePassword: changePasswordBodySchema,
  disablePassword: disablePasswordBodySchema,
  viewerAccess: viewerAccessBodySchema
};

export const settingsRequestBodySchemas = {
  accentColor: accentColorBodySchema,
  homeFeedDefault: homeFeedDefaultBodySchema,
  appLocale: appLocaleBodySchema,
  reelsFeedDefault: reelsFeedDefaultBodySchema,
  folderImageOrderDefault: folderImageOrderDefaultBodySchema,
  nestedFolderTitleFormat: nestedFolderTitleFormatBodySchema,
  storiesMode: storiesModeBodySchema,
  excludedFolders: excludedFoldersBodySchema
};

export const routeParamSchemas = {
  slug: slugSchema,
  momentId: momentIdSchema,
  storyId: storyIdSchema,
  imageId: imageIdSchema
};

const authRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 10,
  message: 'Too many authentication attempts. Please try again in a minute.'
});
const shareUnlockRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 20,
  message: 'Too many share unlock attempts. Please try again in a minute.'
});

function resolveShareLinkExpiration(body: z.infer<typeof createShareLinkBodySchema>): Date | null {
  if (body.unlimited || body.expiresIn === 'unlimited') {
    return null;
  }

  if (body.expiresIn === 'custom') {
    return new Date(body.customExpiresAt as string);
  }

  const durationMs =
    body.expiresIn === '1h'
      ? 60 * 60 * 1000
      : body.expiresIn === '7d'
        ? 7 * 24 * 60 * 60 * 1000
        : 24 * 60 * 60 * 1000;

  return new Date(Date.now() + durationMs);
}

function setShareResponseHeaders(response: express.Response): void {
  response.setHeader('Cache-Control', 'private, no-store');
  response.vary('Cookie');
}

function sendShareAccessDenied(response: express.Response, status = 401): void {
  setShareResponseHeaders(response);
  response.status(status).json({ message: 'This folder share is expired, revoked, or locked.' });
}

function ensureShareFolderAccess(request: express.Request, response: express.Response, folderId: number): boolean {
  if (!folderShareService.getFolderGrant(request, folderId)) {
    sendShareAccessDenied(response);
    return false;
  }

  setShareResponseHeaders(response);
  return true;
}

const PUBLIC_SENSITIVE_MEDIA_KEYS = new Set([
  'absolutePath',
  'exif',
  'exifJson',
  'relativePath',
  'sourcePath',
  'volume'
]);

function redactPublicMediaMetadata(
  value: unknown,
  options: { redactSensitiveKeys: boolean; stripSharedSaved: boolean }
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactPublicMediaMetadata(item, options));
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !options.redactSensitiveKeys || !PUBLIC_SENSITIVE_MEDIA_KEYS.has(key))
      .map(([key, item]) => [
        key,
        options.stripSharedSaved && key === 'isSaved'
          ? false
          : redactPublicMediaMetadata(item, options)
      ])
  );
}

router.use((request, response, next) => {
  if (request.method.toUpperCase() !== 'GET') {
    next();
    return;
  }

  const isAnonymousPublicViewer =
    authService.isPublicViewerAccessEnabled() &&
    !authService.isAuthenticatedRequest(request);
  const stripSharedSaved = !authService.hasCapability(request, 'canUseSharedCollections');

  if (!isAnonymousPublicViewer && !stripSharedSaved) {
    next();
    return;
  }

  const sendJson = response.json.bind(response);
  response.json = ((body: unknown) =>
    sendJson(
      redactPublicMediaMetadata(body, {
        redactSensitiveKeys: isAnonymousPublicViewer,
        stripSharedSaved
      })
    )) as typeof response.json;
  next();
});

router.get('/health', (_request, response) => {
  const snapshot = evaluateSystemHealthSnapshot();

  response.json({
    contractVersion: 1,
    ok: snapshot.readiness === 'ready',
    timestamp: new Date().toISOString(),
    build: buildInfo,
    runtime: snapshot.runtime,
    readiness: snapshot.readiness,
    readinessDetail: snapshot.readinessDetail,
    authState: snapshot.authState,
    storage: {
      available: snapshot.libraryAvailable,
      reason: snapshot.reason,
      usingInMemoryDatabase: snapshot.usingInMemoryDatabase,
      persistenceMode: snapshot.persistenceMode,
      libraryIdentityState: snapshot.libraryIdentityState,
      mode: 'multi_volume',
      volumeSummary: snapshot.volumeSummary,
      backupAvailable: snapshot.backupAvailable
    },
    capabilities: {
      databaseWritable: snapshot.databaseWritable,
      libraryReadable: snapshot.libraryReadable,
      libraryMutationsAllowed: snapshot.libraryMutationsAllowed,
      draining: snapshot.draining
    }
  });
});

router.get('/ready', (_request, response) => {
  const snapshot = evaluateSystemHealthSnapshot();
  if (snapshot.readiness === 'ready') {
    response.status(200).json({
      ok: true,
      readiness: 'ready',
      readinessDetail: snapshot.readinessDetail,
      persistenceMode: snapshot.persistenceMode,
      libraryIdentityState: snapshot.libraryIdentityState,
      authState: snapshot.authState,
      writable: snapshot.libraryMutationsAllowed,
      volumeSummary: snapshot.volumeSummary
    });
    return;
  }

  response.status(503).json({
    ok: false,
    readiness: snapshot.readiness,
    readinessDetail: snapshot.readinessDetail,
    persistenceMode: snapshot.persistenceMode,
    libraryIdentityState: snapshot.libraryIdentityState,
    authState: snapshot.authState,
    writable: false,
    volumeSummary: snapshot.volumeSummary,
    reason: snapshot.readyReason ?? 'Service is not ready.'
  });
});

router.get('/auth/status', (request, response) => {
  authService.setNoStoreHeaders(response);
  response.json(authService.getStatus(request));
});

router.post('/auth/login', authRateLimiter, (request, response) => {
  authService.setNoStoreHeaders(response);

  if (!authService.isEnabled()) {
    response.status(400).json({ message: 'Password protection is not enabled.' });
    return;
  }

  const body = loginBodySchema.parse(request.body);
  const role = authService.authenticatePassword(body.password);
  if (!role) {
    response.status(401).json({ message: 'Incorrect password.' });
    return;
  }

  authService.setAuthenticatedSession(response, request, role);
  response.json({
    ok: true,
    auth: authService.getAuthenticatedStatus(role)
  });
});

router.post('/auth/unlock-admin', authRateLimiter, (request, response) => {
  authService.setNoStoreHeaders(response);

  if (!authService.isEnabled()) {
    response.status(400).json({ message: 'Password protection is not enabled.' });
    return;
  }

  const body = loginBodySchema.parse(request.body);
  if (!authService.verifyAdminPassword(body.password)) {
    response.status(401).json({ message: 'Incorrect admin password.' });
    return;
  }

  authService.setAuthenticatedSession(response, request, 'admin');
  response.json({
    ok: true,
    auth: authService.getAuthenticatedStatus('admin')
  });
});

router.post('/auth/logout', (request, response) => {
  authService.setNoStoreHeaders(response);
  authService.clearAuthenticatedSession(response, request);
  response.json({
    ok: true,
    auth: authService.getLoggedOutStatus()
  });
});

router.put('/auth/password', authRateLimiter, (request, response) => {
  authService.setNoStoreHeaders(response);

  if (!authService.isEnabled()) {
    const body = configurePasswordBodySchema.parse(request.body);
    const auth = authService.setAdminPassword(body.password);
    authService.setAuthenticatedSession(response, request, 'admin');
    response.json({
      ok: true,
      auth
    });
    return;
  }

  if (!authService.hasCapability(request, 'canAccessSettings')) {
    response.status(403).json({ message: 'Admin access is required.' });
    return;
  }

  const body = changePasswordBodySchema.parse(request.body);
  if (!authService.verifyAdminPassword(body.currentPassword)) {
    response.status(401).json({ message: 'Incorrect current password.' });
    return;
  }

  const auth = authService.setAdminPassword(body.password);
  authService.setAuthenticatedSession(response, request, 'admin');
  response.json({
    ok: true,
    auth
  });
});

router.delete('/auth/password', authRateLimiter, (request, response) => {
  authService.setNoStoreHeaders(response);

  if (!authService.isEnabled()) {
    response.status(400).json({ message: 'Password protection is already disabled.' });
    return;
  }

  if (!authService.hasCapability(request, 'canAccessSettings')) {
    response.status(403).json({ message: 'Admin access is required.' });
    return;
  }

  const body = disablePasswordBodySchema.parse(request.body);
  if (!authService.verifyAdminPassword(body.currentPassword)) {
    response.status(401).json({ message: 'Incorrect current password.' });
    return;
  }

  const auth = authService.disable();
  authService.clearAuthenticatedSession(response, request);
  response.json({
    ok: true,
    auth
  });
});

router.put('/auth/viewer-access', authRateLimiter, (request, response) => {
  authService.setNoStoreHeaders(response);

  if (!authService.isEnabled()) {
    response.status(400).json({ message: 'Enable the admin password before configuring viewer access.' });
    return;
  }

  if (!authService.hasCapability(request, 'canAccessSettings')) {
    response.status(403).json({ message: 'Admin access is required.' });
    return;
  }

  const body = viewerAccessBodySchema.parse(request.body);
  const auth = authService.setViewerAccess(body.mode, body.viewerPassword ?? null);
  authService.setAuthenticatedSession(response, request, 'admin');
  response.json({
    ok: true,
    auth
  });
});

router.get('/feed', (request, response) => {
  const query = feedQuerySchema.parse(request.query);
  const feedOptions =
    query.fullMedia !== undefined || query.mediaPreviewLimit !== undefined
      ? { fullMedia: query.fullMedia, mediaPreviewLimit: query.mediaPreviewLimit }
      : undefined;
  response.json(galleryService.getFeed(query.page, query.limit, query.mode, query.seed, feedOptions));
});

router.get('/reels', (request, response) => {
  const query = reelsQuerySchema.parse(request.query);
  const recentOpenedFolderSlugs = query.recentFolders
    ? query.recentFolders
        .split(',')
        .map((slug) => slug.trim())
        .filter((slug, index, items) => slug.length > 0 && items.indexOf(slug) === index)
    : [];

  try {
    response.json(
      galleryService.getReels(
        query.page,
        query.limit,
        query.mode,
        query.seed,
        {
          lastOpenedFolderSlug: query.lastFolder ?? null,
          recentOpenedFolderSlugs
        },
        query.cursor,
        query.orientation
      )
    );
  } catch (error) {
    if (!(error instanceof ReelQueueExpiredError)) throw error;
    response.status(409).json({ code: 'REEL_QUEUE_EXPIRED', message: error.message });
  }
});

router.get('/reels/media/:id', (request, response) => {
  const params = imageIdSchema.parse(request.params);
  authService.setNoStoreHeaders(response);
  const item = galleryService.getReelByMediaId(params.id);
  if (!item) {
    response.status(404).json({ code: 'REEL_NOT_FOUND', message: 'Reel not found.' });
    return;
  }

  response.json(item);
});

for (const scope of ['reels', 'gallery'] as const) {
  router.get(`/${scope}/media/:id/playback`, async (request, response) => {
    const params = imageIdSchema.parse(request.params);
    const query = z.object({ fallback: z.literal('1').optional() }).strict().parse(request.query);
    authService.setNoStoreHeaders(response);
    try {
      const resolve = scope === 'gallery' ? resolveGalleryMediaPlayback : resolveReelMediaPlayback;
      response.json(await resolve(params.id, query.fallback === '1'));
    } catch (error) {
      if (error instanceof VolumeAvailabilityError) {
        response.status(error.status).json(error.toResponseBody());
      } else if (error instanceof ReelPlaybackError || error instanceof SourceIndexOutdatedError) {
        response.status(error instanceof ReelPlaybackError ? error.status : 409).json({ code: error.code, message: error.message });
      } else {
        sendUnexpectedError(response, error);
      }
    }
  });
  router.get(`/${scope}/media/:id/preview`, async (request, response) => {
    const params = imageIdSchema.parse(request.params);
    await serveReelPreview(request, response, params.id, scope === 'gallery' ? 'gallery-media' : 'media');
  });
  for (const kind of ['original', 'remux'] as const) {
    router.get(`/${scope}/media/:id/${kind}`, async (request, response) => {
      const params = imageIdSchema.parse(request.params);
      await serveReelMedia(request, response, params.id, kind, scope === 'gallery' ? 'gallery-media' : 'media');
    });
  }
  router.get(`/${scope}/media/:id/storyboard`, async (request, response) => {
    const params = imageIdSchema.parse(request.params);
    await serveVideoStoryboard(request, response, params.id, scope === 'gallery' ? 'gallery-media' : 'media');
  });
  router.get(`/${scope}/media/:id/storyboard-sheet`, async (request, response) => {
    const params = imageIdSchema.parse(request.params);
    await serveVideoStoryboardSheet(request, response, params.id, scope === 'gallery' ? 'gallery-media' : 'media');
  });
}

router.get('/reels/:id/playback', async (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const query = z.object({ fallback: z.literal('1').optional() }).strict().parse(request.query);
  authService.setNoStoreHeaders(response);
  try {
    response.json(await resolveReelPlayback(params.id, query.fallback === '1'));
  } catch (error) {
    if (error instanceof VolumeAvailabilityError) {
      response.status(error.status).json(error.toResponseBody());
    } else if (error instanceof ReelPlaybackError || error instanceof SourceIndexOutdatedError) {
      response.status(error instanceof ReelPlaybackError ? error.status : 409).json({ code: error.code, message: error.message });
    } else {
      sendUnexpectedError(response, error);
    }
  }
});

for (const kind of ['original', 'remux'] as const) {
  router.get(`/reels/:id/${kind}`, async (request, response) => {
    const params = imageIdSchema.parse(request.params);
    await serveReelMedia(request, response, params.id, kind);
  });
}
router.get('/reels/:id/storyboard', async (request, response) => {
  const params = imageIdSchema.parse(request.params);
  await serveVideoStoryboard(request, response, params.id, 'post');
});
router.get('/reels/:id/storyboard-sheet', async (request, response) => {
  const params = imageIdSchema.parse(request.params);
  await serveVideoStoryboardSheet(request, response, params.id, 'post');
});

router.get('/feed/search', (request, response) => {
  const admin = authService.getStatus(request).role === 'admin';
  // Non-admin preference input has no filtering or validation side channel.
  const query = mediaSearchQuerySchema.parse({
    ...request.query,
    ...(!admin ? { preference: undefined } : {})
  });
  const hasFilters = Boolean(
    (query.tags && query.tags.length > 0) ||
      (query.tagAny && query.tagAny.length > 0) ||
      (query.tagExclude && query.tagExclude.length > 0) ||
      (query.label && query.label.length > 0) ||
      query.rating !== undefined ||
      query.hasVideo !== undefined ||
      query.preference !== undefined
  );
  if (query.q.length === 0 && !hasFilters) {
    response.status(400).json({ message: 'Please provide a search query or at least one filter.' });
    return;
  }
  const filters: WorkDiscoveryFilterInput | undefined = hasFilters
    ? {
        ...(query.tags ? { tagSlugsAll: query.tags } : {}),
        ...(query.tagAny ? { tagSlugsAny: query.tagAny } : {}),
        ...(query.tagExclude ? { tagSlugsExclude: query.tagExclude } : {}),
        ...(query.label ? { creatorGalleryLabels: query.label } : {}),
        ...(query.rating ? { contentRating: query.rating } : {}),
        ...(query.hasVideo !== undefined ? { hasVideo: query.hasVideo } : {}),
        ...(query.preference ? { creatorPreference: query.preference } : {}),
        ...(query.sort ? { sortBy: query.sort } : {})
      }
    : undefined;
  const includeAdminFields = authService.hasCapability(request, 'canManageLibrary');
  response.json(galleryService.searchMedia(query.q, query.page, query.limit, { filters, includeAdminFields }));
});

router.get('/work-tags', (request, response) => {
  const query = workTagListQuerySchema.parse(request.query);
  const includeAdminFields = authService.hasCapability(request, 'canManageLibrary');
  response.json(
    workTagService.listDefinitions({
      namespace: query.namespace,
      q: query.q,
      pinnedOnly: query.pinnedOnly,
      includeEmpty: includeAdminFields ? query.includeEmpty : false,
      includeAdminFields
    })
  );
});

router.get('/works/:workId/tags', (request, response) => {
  const { workId } = workIdParamSchema.parse(request.params);
  const canManage = authService.hasCapability(request, 'canManageLibrary');
  const includeRejected = canManage && optionalBooleanQuerySchema.parse(request.query.includeRejected) === true;
  if (!canManage) {
    const projection = getVisibleWorkPostProjection(databaseManager.connection);
    if (!projection.workMeta.has(workId)) {
      response.status(404).json({ message: 'Work not found' });
      return;
    }
  }
  response.json(workTagService.getTagsForWork(workId, { includeRejected, includeAdminFields: canManage }));
});

const workTagAliasParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
  aliasId: z.coerce.number().int().positive()
});

router.get(
  '/admin/work-tags/settings',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (_request, response) => {
    response.json(workTagAutoTagService.getSettings());
  }
);

router.put(
  '/admin/work-tags/settings',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    response.json(workTagAutoTagService.updateSettings(request.body));
  }
);

router.post(
  '/admin/work-tags/seed-builtin',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (_request, response) => {
    response.json(workTagAutoTagService.seedBuiltinDictionary());
  }
);

router.post(
  '/admin/work-tags/auto-tag/preview',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    response.json(workTagAutoTagService.previewAutoTag(request.body));
  }
);

router.post(
  '/admin/work-tags/auto-tag/execute',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    response.json(workTagAutoTagService.executeAutoTag(request.body));
  }
);

router.post(
  '/admin/work-tags/auto-tag/clear',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    response.json(workTagAutoTagService.clearAutoTags(request.body));
  }
);

router.post(
  '/admin/work-tags',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const tag = workTagService.createTag(request.body);
    response.status(201).json({ tag });
  }
);

router.patch(
  '/admin/work-tags/:id',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const { id } = imageIdSchema.parse(request.params);
    const tag = workTagService.updateTag(id, request.body);
    response.json({ tag });
  }
);

router.patch(
  '/admin/work-tags/:id/aliases/:aliasId',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const { id, aliasId } = workTagAliasParamsSchema.parse(request.params);
    const tag = workTagService.updateAlias(id, aliasId, request.body);
    response.json({ tag });
  }
);

router.post(
  '/admin/work-tags/:id/merge',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const { id } = imageIdSchema.parse(request.params);
    try {
      response.json(workTagService.mergeTags(id, request.body));
    } catch (error) {
      if (error instanceof WorkTagServiceError && error.details) {
        response.status(error.status).json({
          error: error.code,
          code: error.code,
          message: error.message,
          ...error.details
        });
        return;
      }
      throw error;
    }
  }
);

router.delete(
  '/admin/work-tags/:id',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const { id } = imageIdSchema.parse(request.params);
    const force = optionalBooleanQuerySchema.parse(request.query.force) === true;
    try {
      response.json(workTagService.deleteTag(id, { force }));
    } catch (error) {
      if (error instanceof WorkTagServiceError && error.details) {
        response.status(error.status).json({
          error: error.code,
          code: error.code,
          message: error.message,
          ...error.details
        });
        return;
      }
      throw error;
    }
  }
);

router.post(
  '/admin/works/:workId/tags',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const { workId } = workIdParamSchema.parse(request.params);
    response.json(workTagService.attachTagsToWork(workId, request.body));
  }
);

router.delete(
  '/admin/works/:workId/tags/:tagId',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const { workId, tagId } = workTagDetachParamsSchema.parse(request.params);
    const rememberRejection = optionalBooleanQuerySchema.parse(request.query.rememberRejection) === true;
    response.json(workTagService.detachTagFromWork(workId, tagId, { rememberRejection }));
  }
);

function handleSmartCollectionResponse(
  response: express.Response,
  action: () => unknown,
  status = 200
): void {
  try {
    response.status(status).json(action());
  } catch (error) {
    if (error instanceof SmartCollectionServiceError) {
      response.status(error.status).json({
        error: error.code,
        code: error.code,
        message: error.message,
        ...(error.details ?? {})
      });
      return;
    }
    throw error;
  }
}

router.get(
  '/admin/smart-collections',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (_request, response) => {
    handleSmartCollectionResponse(response, () => ({
      items: smartCollectionService.list()
    }));
  }
);

router.post(
  '/admin/smart-collections/preview',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    handleSmartCollectionResponse(response, () => smartCollectionService.previewFilter(request.body));
  }
);

router.put(
  '/admin/smart-collections/reorder',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    handleSmartCollectionResponse(response, () => ({
      items: smartCollectionService.reorder(request.body)
    }));
  }
);

router.post(
  '/admin/smart-collections',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    handleSmartCollectionResponse(
      response,
      () => ({ collection: smartCollectionService.create(request.body) }),
      201
    );
  }
);

router.patch(
  '/admin/smart-collections/:id',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const { id } = imageIdSchema.parse(request.params);
    handleSmartCollectionResponse(response, () => ({
      collection: smartCollectionService.update(id, request.body)
    }));
  }
);

router.delete(
  '/admin/smart-collections/:id',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const { id } = imageIdSchema.parse(request.params);
    handleSmartCollectionResponse(response, () => smartCollectionService.delete(id));
  }
);

router.get(
  '/admin/smart-collections/:slug',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const { slug } = slugSchema.parse(request.params);
    const collection = smartCollectionService.getBySlug(slug);
    if (!collection) {
      response.status(404).json({ code: 'SMART_COLLECTION_NOT_FOUND', message: 'Smart collection not found' });
      return;
    }
    response.json({ collection });
  }
);

router.get(
  '/admin/smart-collections/:slug/posts',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const { slug } = slugSchema.parse(request.params);
    const query = paginationQuerySchema.parse(request.query);
    const evaluated = smartCollectionService.evaluateBySlug(slug);
    if (!evaluated) {
      response.status(404).json({ code: 'SMART_COLLECTION_NOT_FOUND', message: 'Smart collection not found' });
      return;
    }
    const pagePayload = galleryService.hydrateSmartCollectionPosts(
      evaluated.orderedPostIds,
      query.page,
      query.limit,
      { includeAdminFields: true }
    );
    response.json({
      collection: evaluated.collection,
      ...pagePayload
    });
  }
);

router.get('/status', (_request, response) => {
  response.json(galleryService.getStatus());
});

router.get('/appearance', (_request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.json(getAppearance());
});

router.get('/scan-progress', (_request, response) => {
  response.json(galleryService.getScanProgress());
});

router.get('/admin/scan-progress', requireCapability('canAccessSettings', 'Admin access is required.'), (_request, response) => {
  response.json(galleryService.getAdminScanProgress());
});

router.put(
  '/admin/settings/appearance',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    response.json(saveAppearance(request.body));
  }
);

router.put(
  '/admin/settings/accent-color',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const body = accentColorBodySchema.parse(request.body);
    response.json(galleryService.setAccentColor(body.accentColor));
  }
);

router.put(
  '/admin/settings/app-locale',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const body = appLocaleBodySchema.parse(request.body);
    response.json(galleryService.setDefaultLocale(body.defaultLocale));
  }
);

router.put(
  '/admin/settings/home-feed-default',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const body = homeFeedDefaultBodySchema.parse(request.body);
    response.json(galleryService.setDefaultHomeFeedMode(body.defaultMode));
  }
);

router.put(
  '/admin/settings/reels-feed-default',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const body = reelsFeedDefaultBodySchema.parse(request.body);
    response.json(galleryService.setDefaultReelsFeedMode(body.defaultMode));
  }
);

router.put(
  '/admin/settings/folder-image-order-default',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const body = folderImageOrderDefaultBodySchema.parse(request.body);
    response.json(galleryService.setDefaultFolderImageOrder(body.defaultOrder));
  }
);

router.put(
  '/admin/settings/nested-folder-title-format',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const body = nestedFolderTitleFormatBodySchema.parse(request.body);
    response.json(galleryService.setNestedFolderTitleFormat(body.titleFormat));
  }
);

router.put(
  '/admin/settings/stories-mode',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const body = storiesModeBodySchema.parse(request.body);
    response.json(galleryService.setTreatStoriesAsFolders(body.treatStoriesAsFolders));
  }
);

router.put(
  '/admin/settings/excluded-folders',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const body = excludedFoldersBodySchema.parse(request.body);
    response.json(galleryService.setExcludedFolders(body.rules));
  }
);

router.get('/feed/moments', (_request, response) => {
  response.json(galleryService.listMoments());
});

router.get('/feed/moments/:id', (request, response) => {
  const params = momentIdSchema.parse(request.params);
  const query = paginationQuerySchema.parse(request.query);
  const payload = galleryService.getMomentFeed(params.id, query.page, query.limit);

  if (!payload) {
    response.status(404).json({ message: 'Feed capsule not found' });
    return;
  }

  response.json(payload);
});

router.get('/folders', (_request, response) => {
  response.json({
    items: galleryService.listFolders()
  });
});

router.get('/folders/:slug', (request, response) => {
  const params = slugSchema.parse(request.params);
  const folder = galleryService.getFolderBySlug(params.slug);

  if (!folder) {
    response.status(404).json({ message: 'Folder not found' });
    return;
  }

  response.json(folder);
});

router.patch('/folders/:slug', requireCapability('canManageLibrary', 'Admin access is required.'), (request, response) => {
  const params = slugSchema.parse(request.params);
  const body = patchFolderBodySchema.parse(request.body);
  const updated = galleryService.updateFolderMetadata(params.slug, body.name, body.description ?? null);

  if (!updated) {
    response.status(404).json({ message: 'Folder not found' });
    return;
  }

  response.json(updated);
});

router.post('/folders/:slug/cover', requireCapability('canManageLibrary', 'Admin access is required.'), (request, response) => {
  const params = slugSchema.parse(request.params);
  const body = folderCoverBodySchema.parse(request.body);
  const success = galleryService.setFolderAvatar(params.slug, body.imageId);

  if (!success) {
    response.status(404).json({ message: 'Folder or image not found' });
    return;
  }

  response.json({ ok: true });
});

router.get(
  '/admin/folders/:slug/share-links',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const params = slugSchema.parse(request.params);
    const payload = folderShareService.listLinks(params.slug);

    if (!payload) {
      response.status(404).json({ message: 'Folder not found' });
      return;
    }

    response.json({
      links: payload.links,
      password: payload.password,
      publicFolderUrl: `/folders/${encodeURIComponent(payload.folder.slug)}`,
      publicAccess: authService.isUnauthenticatedAccessAllowed() || authService.isPublicViewerAccessEnabled()
    });
  }
);

router.post(
  '/admin/folders/:slug/share-links',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const params = slugSchema.parse(request.params);
    const body = createShareLinkBodySchema.parse(request.body);
    const created = folderShareService.createLink(params.slug, {
      expiresAt: resolveShareLinkExpiration(body)
    });

    if (!created) {
      response.status(404).json({ message: 'Folder not found' });
      return;
    }

    response.status(201).json({
      ok: true,
      shareUrl: `/share/${encodeURIComponent(created.folder.slug)}#token=${encodeURIComponent(created.rawToken)}`,
      link: created.link
    });
  }
);

router.delete(
  '/admin/folders/:slug/share-links/:linkId',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const params = slugSchema.merge(shareLinkIdSchema).parse(request.params);
    const link = folderShareService.revokeLink(params.slug, params.linkId);

    if (!link) {
      response.status(404).json({ message: 'Share link not found' });
      return;
    }

    response.json({
      ok: true,
      link
    });
  }
);

router.put(
  '/admin/folders/:slug/share-password',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const params = slugSchema.parse(request.params);
    const body = sharePasswordBodySchema.parse(request.body);
    const password = folderShareService.setPassword(params.slug, body.password);

    if (!password) {
      response.status(404).json({ message: 'Folder not found' });
      return;
    }

    response.json({
      ok: true,
      password: {
        enabled: password.enabled,
        updatedAt: password.updatedAt
      }
    });
  }
);

router.delete(
  '/admin/folders/:slug/share-password',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const params = slugSchema.parse(request.params);
    const password = folderShareService.removePassword(params.slug);

    if (!password) {
      response.status(404).json({ message: 'Folder not found' });
      return;
    }

    response.json({
      ok: true,
      password: {
        enabled: false,
        updatedAt: null
      }
    });
  }
);

router.delete('/folders/:slug', requireCapability('canDeleteMedia', 'Admin access is required.'), async (request, response) => {
  slugSchema.parse(request.params);
  deleteFolderQuerySchema.parse(request.query);
  response.status(410).json({
    code: 'LEGACY_FOLDER_DELETE_RETIRED',
    message: 'Legacy permanent folder deletion has been retired. No files or records were changed.'
  });
});

router.get('/folders/:slug/images', (request, response) => {
  const params = slugSchema.parse(request.params);
  const query = paginationQuerySchema.merge(mediaTypeQuerySchema).parse(request.query);
  const payload = galleryService.getFolderImages(params.slug, query.page, query.limit, query.mediaType);

  if (!payload) {
    response.status(404).json({ message: 'Folder not found' });
    return;
  }

  response.json(payload);
});

router.get('/share/folders/:slug/access', (request, response) => {
  const params = slugSchema.parse(request.params);
  const access = folderShareService.getAccessState(request, params.slug);

  if (!access.exists) {
    response.status(404).json({ message: 'Folder share not found' });
    return;
  }

  setShareResponseHeaders(response);
  response.json(access);
});

router.post('/share/folders/:slug/unlock-link', shareUnlockRateLimiter, (request, response) => {
  const params = slugSchema.parse(request.params);
  const body = shareTokenBodySchema.parse(request.body);
  const grant = folderShareService.verifyLinkToken(params.slug, body.token);

  if (!grant) {
    folderShareService.clearShareSession(response, request);
    sendShareAccessDenied(response, 403);
    return;
  }

  folderShareService.setShareSession(response, request, grant);
  setShareResponseHeaders(response);
  response.json({ ok: true });
});

router.post('/share/folders/:slug/unlock-password', shareUnlockRateLimiter, (request, response) => {
  const params = slugSchema.parse(request.params);
  const body = submittedSharePasswordBodySchema.parse(request.body);
  const grant = folderShareService.verifyPassword(params.slug, body.password);

  if (!grant) {
    folderShareService.clearShareSession(response, request);
    sendShareAccessDenied(response);
    return;
  }

  folderShareService.setShareSession(response, request, grant);
  setShareResponseHeaders(response);
  response.json({ ok: true });
});

router.get('/share/folders/:slug', (request, response) => {
  const params = slugSchema.parse(request.params);
  const folder = galleryService.getSharedFolderBySlug(params.slug);

  if (!folder) {
    response.status(404).json({ message: 'Folder share not found' });
    return;
  }

  if (!ensureShareFolderAccess(request, response, folder.id)) {
    return;
  }

  response.json(folder);
});

router.get('/share/folders/:slug/images', (request, response) => {
  const params = slugSchema.parse(request.params);
  const query = paginationQuerySchema.merge(mediaTypeQuerySchema).parse(request.query);
  const payload = galleryService.getSharedFolderImages(params.slug, query.page, query.limit, query.mediaType);

  if (!payload) {
    response.status(404).json({ message: 'Folder share not found' });
    return;
  }

  if (!ensureShareFolderAccess(request, response, payload.folder.id)) {
    return;
  }

  response.json(payload);
});

router.get('/share/images/:id', (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const query = mediaTypeQuerySchema.parse(request.query);
  const image = galleryService.getSharedImageDetail(params.id, query.mediaType, { isLegacyImageAlias: true });

  if (!image) {
    response.status(404).json({ message: 'Post not found' });
    return;
  }

  if (!ensureShareFolderAccess(request, response, image.folderId)) {
    return;
  }

  response.json(image);
});

router.get('/share/posts/:id', (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const query = mediaTypeQuerySchema.parse(request.query);
  const image = galleryService.getSharedImageDetail(params.id, query.mediaType);

  if (!image) {
    response.status(404).json({ message: 'Post not found' });
    return;
  }

  if (!ensureShareFolderAccess(request, response, image.folderId)) {
    return;
  }

  response.json(image);
});

router.get('/share/images/:id/thumbnail', async (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const image = galleryService.getShareDerivativeImage(params.id);

  if (!image) {
    response.status(404).json({ message: 'Thumbnail not found' });
    return;
  }

  if (!ensureShareFolderAccess(request, response, image.folder_id)) {
    return;
  }

  await serveDerivativeForImage(response, image, 'thumbnail', { noStore: true, redactVolumeDetails: true });
});

router.get('/share/images/:id/preview', async (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const image = galleryService.getShareDerivativeImage(params.id);

  if (!image) {
    response.status(404).json({ message: 'Preview not found' });
    return;
  }

  if (!ensureShareFolderAccess(request, response, image.folder_id)) {
    return;
  }

  await serveDerivativeForImage(response, image, 'preview', { noStore: true, redactVolumeDetails: true });
});

router.get('/places', (_request, response) => {
  response.json({
    items: galleryService.listPlaces()
  });
});

router.get('/places/:slug', (request, response) => {
  const params = slugSchema.parse(request.params);
  const place = galleryService.getPlaceBySlug(params.slug);

  if (!place) {
    response.status(404).json({ message: 'Place not found' });
    return;
  }

  response.json(place);
});

router.get('/places/:slug/images', (request, response) => {
  const params = slugSchema.parse(request.params);
  const query = paginationQuerySchema.merge(mediaTypeQuerySchema).parse(request.query);
  const payload = galleryService.getPlaceImages(params.slug, query.page, query.limit, query.mediaType);

  if (!payload) {
    response.status(404).json({ message: 'Place not found' });
    return;
  }

  response.json(payload);
});

router.get('/folders/:slug/stories', (request, response) => {
  const params = slugSchema.parse(request.params);
  const payload = galleryService.getFolderStories(params.slug);

  if (!payload) {
    response.status(404).json({ message: 'Folder not found' });
    return;
  }

  response.json(payload);
});

router.get('/folders/:slug/stories/:id', (request, response) => {
  const params = slugSchema.merge(storyIdSchema).parse(request.params);
  const query = paginationQuerySchema.parse(request.query);
  const payload = galleryService.getFolderStoryFeed(params.slug, params.id, query.page, query.limit);

  if (!payload) {
    response.status(404).json({ message: 'Story capsule not found' });
    return;
  }

  response.json(payload);
});

router.get('/likes', requireCapability('canUseSharedLikes', 'Authentication required.'), (_request, response) => {
  response.json(galleryService.getLikes());
});

router.get('/collections', requireCapability('canUseSharedCollections', 'Authentication required.'), (_request, response) => {
  response.json(galleryService.getCollections());
});

router.post('/collections', requireCapability('canUseSharedCollections', 'Authentication required.'), (request, response) => {
  const body = collectionBodySchema.parse(request.body);
  const collection = galleryService.createCollection(body.name);

  if (!collection) {
    response.status(404).json({ message: 'Collection could not be created' });
    return;
  }

  response.json({
    ok: true,
    collection
  });
});

router.patch('/collections/:slug', requireCapability('canUseSharedCollections', 'Authentication required.'), (request, response) => {
  const params = slugSchema.parse(request.params);
  const body = collectionBodySchema.parse(request.body);
  const collection = galleryService.updateCollection(params.slug, body.name);

  if (!collection) {
    response.status(404).json({ message: 'Collection not found' });
    return;
  }

  response.json({
    ok: true,
    collection
  });
});

router.delete('/collections/:slug', requireCapability('canUseSharedCollections', 'Authentication required.'), (request, response) => {
  const params = slugSchema.parse(request.params);
  const collection = galleryService.deleteCollection(params.slug);

  if (!collection) {
    response.status(404).json({ message: 'Collection not found' });
    return;
  }

  response.json({
    ok: true,
    collection
  });
});

router.get('/collections/:slug/images', requireCapability('canUseSharedCollections', 'Authentication required.'), (request, response) => {
  const params = slugSchema.parse(request.params);
  const query = paginationQuerySchema.parse(request.query);
  const payload = galleryService.getCollectionImages(params.slug, query.page, query.limit);

  if (!payload) {
    response.status(404).json({ message: 'Collection not found' });
    return;
  }

  response.json(payload);
});

router.post(['/collections/:slug/posts/:id', '/collections/:slug/images/:id'], requireCapability('canUseSharedCollections', 'Authentication required.'), (request, response) => {
  const params = slugSchema.merge(imageIdSchema).parse(request.params);
  const isLegacyImageAlias = request.path.includes('/images/');
  const payload = galleryService.addImageToCollection(params.slug, params.id, { isLegacyImageAlias });

  if (!payload) {
    response.status(404).json({ message: 'Collection or image not found' });
    return;
  }

  response.json({
    ok: true,
    ...payload
  });
});

router.delete(['/collections/:slug/posts/:id', '/collections/:slug/images/:id'], requireCapability('canUseSharedCollections', 'Authentication required.'), (request, response) => {
  const params = slugSchema.merge(imageIdSchema).parse(request.params);
  const isLegacyImageAlias = request.path.includes('/images/');
  const payload = galleryService.removeImageFromCollection(params.slug, params.id, { isLegacyImageAlias });

  if (!payload) {
    response.status(404).json({ message: 'Collection or image not found' });
    return;
  }

  response.json({
    ok: true,
    ...payload
  });
});

router.get('/trash/images', requireCapability('canDeleteMedia', 'Admin access is required.'), (request, response) => {
  const query = paginationQuerySchema.parse(request.query);
  const payload = galleryService.getTrashImages(query.page, query.limit);
  if (payload.items.length > 0) {
    const fingerprints = readLegacyPostMemberFingerprints(
      databaseManager.connection,
      payload.items.map((item) => item.id)
    );
    for (const item of payload.items) {
      const memberFingerprint = fingerprints.get(item.id);
      if (memberFingerprint !== undefined) {
        (item as typeof item & { memberFingerprint?: string }).memberFingerprint = memberFingerprint;
      }
    }
  }
  response.json(payload);
});

router.get('/posts/:id/summary', (request, response) => {
  const { id } = imageIdSchema.parse(request.params);
  const summary = galleryService.getPostSummary(id);
  if (!summary) {
    response.status(404).json({ message: 'Post not found' });
    return;
  }
  response.json(summary);
});

router.get('/posts/:id/media', (request, response) => {
  const { id } = imageIdSchema.parse(request.params);
  const media = galleryService.getPostMedia(id);
  if (!media) {
    response.status(404).json({ message: 'Post not found' });
    return;
  }
  response.json(media);
});

router.get(['/posts/:id', '/images/:id'], (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const query = mediaTypeQuerySchema.parse(request.query);
  const isLegacyImageAlias = request.path.includes('/images/');
  const includeAdminFields = authService.hasCapability(request, 'canManageLibrary');
  const image = galleryService.getImageDetail(params.id, query.mediaType, { isLegacyImageAlias, includeAdminFields });

  if (!image) {
    response.status(404).json({ message: 'Post not found' });
    return;
  }

  response.json(image);
});

router.patch(['/posts/:id/caption', '/images/:id/caption'], requireCapability('canManageLibrary', 'Admin access is required.'), (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const body = patchImageCaptionBodySchema.parse(request.body);
  const isLegacyImageAlias = request.path.includes('/images/');
  const image = galleryService.updateImageCaption(params.id, body.caption, { isLegacyImageAlias });

  if (!image) {
    response.status(404).json({ message: 'Post not found' });
    return;
  }

  response.json({
    ok: true,
    image
  });
});

router.get('/cos-gallery/works', (request, response) => {
  const query = cosGalleryWorksQuerySchema.parse(request.query);
  response.json(
    galleryService.getCosGalleryWorks(
      query.page,
      query.limit,
      query.contentRating,
      query.q
    )
  );
});

router.get('/cos-gallery/creators', (request, response) => {
  const admin = authService.getStatus(request).role === 'admin';
  const label = galleryLabelSchema.optional().parse(request.query.label);
  // Non-admin preference input has no filtering or validation side channel.
  const query = cosGalleryCreatorsQuerySchema.parse({ ...request.query,
    ...(label ? { contentRating: undefined } : {}), ...(!admin ? { preference: undefined } : {}) });
  response.json(galleryService.getCosGalleryCreators(query.page, query.limit, query.contentRating, query.q, query.preference, query.label, admin));
});

router.get('/cos-gallery/creators/:id', (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  const creator = galleryService.getCanonicalCreator(id, authService.getStatus(request).role === 'admin');
  if (!creator) {
    response.status(404).json({ message: 'Creator not found' });
    return;
  }
  response.json({ creator });
});

router.get('/cos-gallery/creators/:id/works', (request, response) => {
  const id = imageIdSchema.parse(request.params).id;
  const query = paginationQuerySchema.merge(mediaTypeQuerySchema).parse(request.query);
  const payload = galleryService.getCanonicalCreatorWorks(id, query.page, query.limit, query.mediaType, authService.getStatus(request).role === 'admin');
  if (!payload) {
    response.status(404).json({ message: 'Creator not found' });
    return;
  }
  response.json(payload);
});

router.get('/cos-gallery/creators/:creatorId/works/:postId', (request, response) => {
  const params = canonicalCreatorWorkParamsSchema.parse(request.params);
  const query = mediaTypeQuerySchema.parse(request.query);
  const includeAdminFields = authService.hasCapability(request, 'canManageLibrary');
  const work = galleryService.getCanonicalCreatorWork(params.creatorId, params.postId, query.mediaType, {
    includeAdminFields
  });
  if (!work) {
    response.status(404).json({ message: 'Creator work not found' });
    return;
  }
  response.json(work);
});

router.patch('/cos-gallery/creators/:id/content-rating', requireCapability('canManageLibrary', 'Admin access is required.'), (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const body = managedFolderRatingSchema.parse(request.body);
  managedResponse(response, () => ({ ok: true, creator: galleryService.updateCreatorContentRating(params.id, body.contentRating) }));
});

router.get(
  '/admin/archive-catalog',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const query = archiveCatalogQuerySchema.parse(request.query);
    const service = new ArchiveCatalogQueryService();
    response.json(service.listCreators({
      page: query.page,
      limit: query.limit,
      preference: query.preference,
      rating: query.rating,
      active: query.active,
      hasLocal: query.hasLocal,
      hasSource: query.hasSource,
      state: query.state,
      query: query.q
    }));
  }
);

router.get(
  '/admin/archive-catalog/download-tasks',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const query = archiveDownloadTaskQuerySchema.parse(request.query);
    const service = new ArchiveDownloadTaskService();
    response.json(service.list(query));
  }
);

router.post(
  '/admin/archive-catalog/download-tasks/plan',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    assertStoragePersistentWritable(storageService, 'plan missing archive download tasks');
    const volumeSnapshot = volumeRegistryService.probeSnapshot(databaseManager.connection, {
      fullIdentityPreflight: true,
      readOnlyProbe: true
    });
    if (volumeSnapshot.hydrated) {
      const blocked = volumeSnapshot.volumes.find(
        (entry) =>
          entry.volume.is_enabled === 1 &&
          (entry.state === 'identity_mismatch_blocked'
            || entry.state === 'empty_review_blocked'
            || entry.state === 'overlap_blocked')
      );
      if (blocked) {
        response.status(409).json({
          code: blocked.state === 'overlap_blocked'
            ? 'STORAGE_TOPOLOGY_INVALID'
            : blocked.state === 'empty_review_blocked'
              ? (blocked.volume.is_primary === 1 && volumeSnapshot.volumes.length === 1
                ? 'EMPTY_LIBRARY_ROOT'
                : 'VOLUME_EMPTY_REVIEW_REQUIRED')
              : 'VOLUME_IDENTITY_BLOCKED',
          message: blocked.sanitizedReason ?? 'A registered storage volume failed identity or topology verification.',
          volumeId: blocked.volume.id,
          volumeStatus: blocked.state
        });
        return;
      }
      if (volumeSnapshot.summary.online === 0) {
        response.status(503).json({
          code: 'VOLUME_OFFLINE',
          message: 'All enabled storage volumes are currently offline.',
          libraryIdentityState: 'missing_root'
        });
        return;
      }
    } else {
      const preflight = libraryIdentityService.preflight();
      if (preflight.blocking) {
        const status = preflight.state === 'missing_root' ? 503 : 409;
        response.status(status).json({
          code: preflight.reasonCode ?? 'LIBRARY_IDENTITY_MISMATCH',
          message: preflight.sanitizedReason ?? 'Configured library root is unavailable or failed identity verification.',
          libraryIdentityState: preflight.state
        });
        return;
      }
    }
    const body = archiveDownloadPlanBodySchema.parse(request.body);
    const service = new ArchiveDownloadTaskService();
    const result = service.planMissing(body);
    appSettingsRepository.set(ARCHIVE_CATALOG_INBOX_ROOT_SETTING_KEY, result.targetRoot);
    response.json(result);
  }
);

router.get(
  '/admin/archive-catalog/metadata-tasks/candidates',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request,response) => {
    const query=z.object({q:z.string().trim().max(255).optional(),page:z.coerce.number().int().positive().default(1),
      limit:z.coerce.number().int().min(1).max(100).default(50),active:z.enum(['active','inactive','all']).default('active'),
      hasSource:z.enum(['yes','no','all']).default('no')}).parse(request.query);
    response.json(new ArchiveMetadataTaskService().candidates(query));
  }
);

router.post(
  '/admin/archive-catalog/metadata-tasks/plan-selected',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request,response) => {
    const body=z.object({creatorIds:z.array(z.number().int().positive()).min(1).max(500),requestId:z.string().trim().min(1).max(120),retry:z.boolean().default(false)}).strict().parse(request.body);
    response.json(new ArchiveMetadataTaskService().planSelected(body));
  }
);

router.get(
  '/admin/archive-catalog/metadata-tasks',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const query = archiveMetadataTaskQuerySchema.parse(request.query);
    const service = new ArchiveMetadataTaskService();
    response.json(service.list({ source: 'costuan', ...query }));
  }
);

router.post(
  '/admin/archive-catalog/metadata-tasks/plan',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (_request, response) => {
    response.status(410).json({ message: 'Select canonical creators and use plan-selected with an explicit requestId.' });
  }
);

router.get(
  '/admin/local-ingest/settings',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (_request, response) => {
    response.json(localIngestSettingsService.get());
  }
);

router.get(
  '/admin/local-ingest/archive-password',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (_request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.status(410).json({ code: 'PASSWORD_READ_RETIRED', message: 'Saved archive passwords cannot be read. Use settings to view configuration status or explicitly replace or clear the password.' });
  }
);

router.get(
  '/admin/local-ingest/operation',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (_request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(currentLocalIngestOperation());
  }
);

router.put(
  '/admin/local-ingest/settings',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  async (request, response) => {
    const body = localIngestSettingsBodySchema.parse(request.body);
    await respondWithLocalIngestOperation(
      response,
      { state: 'running', kind: 'save-settings', message: '正在保存 Stage 3 配置' },
      () => localIngestSettingsService.save(body),
      (settings) => ({ saved: true, allowlistCount: settings.allowlist.length })
    );
  }
);

router.post(
  '/admin/local-ingest/settings/validate',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  async (request, response) => {
    const body = request.body && Object.keys(request.body).length > 0
      ? localIngestSettingsBodySchema.parse(request.body)
      : undefined;
    await respondWithLocalIngestOperation(
      response,
      { state: 'running', kind: 'validation', message: '正在验证 Stage 3 环境' },
      () => localIngestSettingsService.validate(body),
      (result) => ({ valid: result.valid, errorCount: result.errors.length })
    );
  }
);

router.put(
  '/admin/local-ingest/allowlist',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  async (request, response) => {
    const body = localIngestAllowlistBodySchema.parse(request.body);
    await respondWithLocalIngestOperation(
      response,
      { state: 'running', kind: 'save-settings', message: '正在保存 Stage 3 博主名单' },
      () => localIngestSettingsService.saveAllowlist(body.allowlist),
      (settings) => ({ saved: true, allowlistCount: settings.allowlist.length })
    );
  }
);

router.post(
  '/admin/local-ingest/recycle-bin-smoke-test',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  async (_request, response) => {
    await respondWithLocalIngestOperation(
      response,
      { state: 'running', kind: 'recycle-test', message: '正在测试 Windows 回收站' },
      async () => {
        const settings = localIngestSettingsService.get();
        return recycleBinAdapter.smokeTest(settings.processingRoot);
      },
      (result) => ({ recycled: result.recycled })
    );
  }
);

router.get(
  '/admin/local-ingest/jobs',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const query = localIngestJobQuerySchema.parse(request.query);
    const operation = currentLocalIngestOperation();
    response.json(localIngestService.listJobDashboard({
      ...query,
      status: query.status as LocalIngestJobFilter | undefined,
      currentCreatorId: operation.run?.currentJob?.creatorId ?? null
    }));
  }
);

router.get(
  '/admin/local-ingest/inbox-creators',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  async (_request, response) => {
    await respondWithLocalIngestOperation(
      response,
      { state: 'running', kind: 'discover-creators', message: '正在读取待入库博主' },
      () => localIngestService.discoverInboxCreators(),
      (result) => ({
        matchedCreatorCount: result.summary.matchedCreatorCount,
        archiveCount: result.summary.archiveCount,
        unmappedDirectoryCount: result.summary.unmappedDirectoryCount,
        ambiguousDirectoryCount: result.summary.ambiguousDirectoryCount
      })
    );
  }
);

router.post(
  '/admin/local-ingest/scan',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  async (request, response) => {
    localIngestScanBodySchema.parse(request.body ?? {});
    await respondWithLocalIngestOperation(
      response,
      { state: 'scanning', kind: 'scan', message: '正在扫描待入库目录' },
      async () => {
        const {
          jobs: _jobs,
          allowlist: _allowlist,
          ...summary
        } = await localIngestService.scanInboxWithStableRecheck();
        return summary;
      },
      (summary) => summary
    );
  }
);

router.post(
  '/admin/local-ingest/jobs/:id/run',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  async (request, response) => {
    const params = imageIdSchema.parse(request.params);
    await respondWithLocalIngestOperation(
      response,
      {
        state: 'running',
        kind: 'single-job',
        message: '正在启动单项 Stage 3 任务',
        run: {
          total: 1,
          examined: 0,
          settled: 0,
          ingested: 0,
          failed: 0,
          awaitingReview: 0,
          reconciling: 0,
          claimUnavailable: 0,
          unchanged: 0,
          remaining: 1,
          currentJob: null
        }
      },
      async (context) => {
        const job = localIngestService.getJob(params.id);
        context.update({
          message: `正在运行 ${job.creatorName}/${job.sourceArchiveName}`,
          run: { currentJob: operationCurrentJob(job) }
        });
        const result = await localIngestService.runJob(params.id);
        context.update({
          run: {
            examined: 1,
            settled: ['ingested', 'failed', 'awaiting_review'].includes(result.status) ? 1 : 0,
            ingested: result.status === 'ingested' ? 1 : 0,
            failed: result.status === 'failed' ? 1 : 0,
            awaitingReview: result.status === 'awaiting_review' ? 1 : 0,
            reconciling: result.status === 'reconciling' ? 1 : 0,
            unchanged: ['queued', 'running'].includes(result.status) ? 1 : 0,
            remaining: 0,
            currentJob: null
          }
        });
        return result;
      },
      (result) => ({ jobId: result.id, status: result.status, phase: result.phase })
    );
  }
);

router.post(
  '/admin/local-ingest/jobs/:id/retry-cleanup',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  async (request, response) => {
    const params = imageIdSchema.parse(request.params);
    await respondWithLocalIngestOperation(
      response,
      {
        state: 'running',
        kind: 'cleanup',
        message: '正在启动 Stage 3 回收清理',
        run: {
          total: 1,
          examined: 0,
          settled: 0,
          ingested: 0,
          failed: 0,
          awaitingReview: 0,
          reconciling: 0,
          claimUnavailable: 0,
          unchanged: 0,
          remaining: 1,
          currentJob: null
        }
      },
      async (context) => {
        const job = localIngestService.getJob(params.id);
        context.update({
          message: `正在重试 ${job.creatorName}/${job.sourceArchiveName} 的回收清理`,
          run: { currentJob: operationCurrentJob(job) }
        });
        const result = await localIngestService.retryCleanup(params.id);
        context.update({
          run: {
            examined: 1,
            settled: 1,
            ingested: result.status === 'ingested' ? 1 : 0,
            failed: result.cleanupStatus === 'failed' ? 1 : 0,
            remaining: 0,
            currentJob: null
          }
        });
        return result;
      },
      (result) => ({ jobId: result.id, status: result.status, cleanupStatus: result.cleanupStatus })
    );
  }
);

router.post(
  '/admin/local-ingest/run',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  async (request, response) => {
    const body = localIngestRunBodySchema.parse(request.body ?? {});
    await respondWithLocalIngestOperation(
      response,
      {
        state: 'running',
        kind: 'batch',
        message: '正在运行 Stage 3 批次',
        run: {
          total: 0,
          examined: 0,
          settled: 0,
          ingested: 0,
          failed: 0,
          awaitingReview: 0,
          reconciling: 0,
          claimUnavailable: 0,
          unchanged: 0,
          remaining: 0,
          currentJob: null
        }
      },
      async (context) => {
        const results = await localIngestService.runBatch(
          { jobIds: body.jobIds, creatorIds: body.creatorIds },
          {
            onProgress: (progress) => context.update({
              message: progress.currentJob
                ? `正在运行 ${progress.currentJob.creatorName}/${progress.currentJob.sourceArchiveName}`
                : '正在运行 Stage 3 批次',
              run: {
                ...progress,
                currentJob: progress.currentJob ? operationCurrentJob(progress.currentJob) : null
              }
            })
          }
        );
        const { items: _items, ...summary } = results;
        return summary;
      },
      (summary) => summary
    );
  }
);

const bridgeTokenMutationRateLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });
const rotateBridgeTokenBodySchema = z.object({
  expiresInDays: archiveBridgeTokenExpiresInDaysSchema.nullable().optional()
}).strict();

router.get(
  '/admin/archive-catalog/bridge-token',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (_request, response) => {
    const service = new ArchiveBridgeService();
    response.json(service.getStatus());
  }
);

router.post(
  '/admin/archive-catalog/bridge-token',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  bridgeTokenMutationRateLimiter,
  (request, response) => {
    const body = rotateBridgeTokenBodySchema.parse(request.body === undefined ? {} : request.body);
    const service = new ArchiveBridgeService();
    const { token, expiresAt } = service.rotateTokenWithMetadata({
      expiresInDays: body.expiresInDays
    });
    response.json({ token, expiresAt });
  }
);

router.delete(
  '/admin/archive-catalog/bridge-token',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  bridgeTokenMutationRateLimiter,
  (_request, response) => {
    const service = new ArchiveBridgeService();
    const { revokedAt } = service.revokeToken();
    response.json({ ok: true, configured: false, revokedAt });
  }
);

router.get(
  '/admin/archive-catalog/creators/:id',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  (request, response) => {
    const params = imageIdSchema.parse(request.params);
    const service = new ArchiveCatalogQueryService();
    const creator = service.getCreatorDetail(params.id);
    if (!creator) {
      response.status(404).json({ message: 'Archive catalog creator not found' });
      return;
    }
    response.json(creator);
  }
);

router.patch('/posts/:id/content-rating', requireCapability('canManageLibrary', 'Admin access is required.'), (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const body = patchPostContentRatingBodySchema.parse(request.body);
  const result = galleryService.updatePostContentRating(params.id, body.contentRating);

  if (!result) {
    response.status(404).json({ message: 'Post not found' });
    return;
  }

  response.json({ ok: true, ...result });
});

router.get(['/posts/:id/collections', '/images/:id/collections'], requireCapability('canUseSharedCollections', 'Authentication required.'), (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const isLegacyImageAlias = request.path.includes('/images/');
  const payload = galleryService.getImageCollections(params.id, { isLegacyImageAlias });

  if (!payload) {
    response.status(404).json({ message: 'Post not found' });
    return;
  }

  response.json(payload);
});

router.post(['/posts/:id/save', '/images/:id/save'], requireCapability('canUseSharedCollections', 'Authentication required.'), (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const isLegacyImageAlias = request.path.includes('/images/');
  const payload = galleryService.saveImage(params.id, { isLegacyImageAlias });

  if (!payload) {
    response.status(404).json({ message: 'Image not found' });
    return;
  }

  response.json({
    ok: true,
    ...payload
  });
});

router.delete(['/posts/:id/save', '/images/:id/save'], requireCapability('canUseSharedCollections', 'Authentication required.'), (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const isLegacyImageAlias = request.path.includes('/images/');
  const payload = galleryService.unsaveImage(params.id, { isLegacyImageAlias });

  if (!payload) {
    response.status(404).json({ message: 'Image not found' });
    return;
  }

  response.json({
    ok: true,
    ...payload
  });
});

router.post(['/posts/:id/like', '/images/:id/like'], requireCapability('canUseSharedLikes', 'Authentication required.'), (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const isLegacyImageAlias = request.path.includes('/images/');
  const payload = galleryService.likeImage(params.id, { isLegacyImageAlias });

  if (!payload) {
    response.status(404).json({ message: 'Image not found' });
    return;
  }

  response.json({
    ok: true,
    ...payload
  });
});

router.delete(['/posts/:id/like', '/images/:id/like'], requireCapability('canUseSharedLikes', 'Authentication required.'), (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const isLegacyImageAlias = request.path.includes('/images/');
  const payload = galleryService.unlikeImage(params.id, { isLegacyImageAlias });

  if (!payload) {
    response.status(404).json({ message: 'Image not found' });
    return;
  }

  response.json({
    ok: true,
    ...payload
  });
});

router.post(['/posts/:id/trash', '/images/:id/trash'], requireCapability('canDeleteMedia', 'Admin access is required.'), async (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const isLegacyImageAlias = /^\/images\//i.test(request.path);
  let payload: Awaited<ReturnType<typeof galleryService.trashImageLocked>>;
  try {
    payload = await galleryService.trashImageLocked(params.id, { isLegacyImageAlias });
  } catch (error) {
    if (error instanceof VolumeAvailabilityError) {
      response.status(error.status).json(error.toResponseBody());
      return;
    }
    throw error;
  }

  if (!payload) {
    response.status(404).json({ message: 'Post not found' });
    return;
  }

  response.json({
    ok: true,
    ...payload
  });
});

router.post(['/posts/:id/restore', '/images/:id/restore'], requireCapability('canDeleteMedia', 'Admin access is required.'), async (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const isLegacyImageAlias = /^\/images\//i.test(request.path);
  let payload: Awaited<ReturnType<typeof galleryService.restoreImageLocked>>;
  try {
    payload = await galleryService.restoreImageLocked(params.id, { isLegacyImageAlias });
  } catch (error) {
    if (error instanceof VolumeAvailabilityError) {
      response.status(error.status).json(error.toResponseBody());
      return;
    }
    throw error;
  }

  if (!payload) {
    response.status(404).json({ message: 'Post not found' });
    return;
  }

  response.json({
    ok: true,
    ...payload
  });
});

const deletePostPreconditionQuerySchema = z.object({
  expectTrashed: z.preprocess((value) => {
    if (value === undefined || value === null || value === '') {
      return undefined;
    }
    if (value === true || value === 'true' || value === '1' || value === 1) {
      return true;
    }
    if (value === false || value === 'false' || value === '0' || value === 0) {
      return false;
    }
    return value;
  }, z.boolean().optional()),
  expectedTrashedAt: z.string().trim().min(1).max(128).optional(),
  expectedMemberFingerprint: z.string().trim().regex(/^[0-9a-f]{64}$/i).optional()
}).superRefine((query, context) => {
  if (query.expectTrashed === false && (query.expectedTrashedAt !== undefined || query.expectedMemberFingerprint !== undefined)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Trash delete preconditions require expectTrashed=1.',
      path: ['expectTrashed']
    });
  }
});

router.delete(['/posts/:id', '/images/:id'], requireCapability('canDeleteMedia', 'Admin access is required.'), async (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const query = deletePostPreconditionQuerySchema.parse(request.query);
  const isLegacyImageAlias = /^\/images\//i.test(request.path);
  const hasTrashPrecondition =
    query.expectTrashed === true
    || query.expectedTrashedAt !== undefined
    || query.expectedMemberFingerprint !== undefined;
  let deleted: Awaited<ReturnType<typeof galleryService.deleteImage>>;
  try {
    if (!hasTrashPrecondition) {
      deleted = await galleryService.deleteImage(params.id, { isLegacyImageAlias });
    } else if (!storageService.getState().libraryAvailable || scannerService.isLibraryRebuildRequired()) {
      deleted = null;
    } else {
      const post = isLegacyImageAlias ? postRepository.findByImageId(params.id) : postRepository.findById(params.id);
      if (!post) {
        deleted = null;
      } else {
        const precondition: LegacyPostTrashDeletePrecondition = {
          expectTrashed: query.expectTrashed === true || query.expectedTrashedAt !== undefined,
          ...(query.expectedTrashedAt !== undefined ? { expectedTrashedAt: query.expectedTrashedAt } : {}),
          ...(query.expectedMemberFingerprint !== undefined
            ? { expectedMemberFingerprint: query.expectedMemberFingerprint.toLowerCase() }
            : {})
        };
        deleted = await permanentDeletionService.deletePost(
          post.id,
          isLegacyImageAlias ? params.id : undefined,
          precondition
        );
      }
    }
  } catch (error) {
    if (error instanceof VolumeAvailabilityError) {
      response.status(error.status).json(error.toResponseBody());
      return;
    }
    throw error;
  }

  if (!deleted) {
    response.status(404).json({ message: 'Post not found' });
    return;
  }

  response.json({
    ok: true,
    ...deleted
  });
});

router.get('/originals/:id', (request, response) => {
  const params = imageIdSchema.parse(request.params);
  const query = originalMediaQuerySchema.parse(request.query);
  let originalMedia: { path: string; filename: string } | null;
  try {
    originalMedia = galleryService.getOriginalMediaFile(params.id);
  } catch (error) {
    if (error instanceof VolumeAvailabilityError) {
      applyDerivativeErrorHeaders(response);
      response.status(error.status).json(error.toResponseBody());
      return;
    }
    throw error;
  }

  if (!originalMedia) {
    response.status(404).json({ message: 'Original media not found' });
    return;
  }

  applyOriginalMediaHeaders(response);

  if (query.download) {
    response.download(originalMedia.path, originalMedia.filename);
    return;
  }

  response.sendFile(originalMedia.path);
});

const adminMutationRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 10,
  message: 'Too many administrative requests. Please try again in a minute.'
});

const acknowledgeScanIssuesBodySchema = z.object({
  results: z.array(z.object({
    id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    started_at: z.string().datetime({ offset: true }),
    finished_at: z.string().datetime({ offset: true })
  }).strict()).min(1).max(10)
}).strict();

router.post(
  '/admin/scan-issues/acknowledge',
  requireCapability('canAccessSettings', 'Admin access is required.'),
  adminMutationRateLimiter,
  (request, response) => {
    const { results } = acknowledgeScanIssuesBodySchema.parse(request.body);
    scanRunRepository.acknowledgeIssues(results);
    response.json({
      ok: true,
      recentIssues: scanRunRepository.recentIssues()
    });
  }
);

const requireNoScanInProgress = (_request: express.Request, response: express.Response, next: express.NextFunction) => {
  if (scannerService.getProgress().isScanning) {
    response.status(429).json({
      message: 'A scan or rebuild is already in progress.'
    });
    return;
  }
  next();
};

router.post(
  '/admin/scan-operations/:id/:action',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  (request, response) => {
    const id = z.string().uuid().parse(request.params.id);
    const action = z.enum(['cancel']).parse(request.params.action);
    response.json({
      ok: true,
      operation: scannerService.controlOperation(id, action)
    });
  }
);

const adminRescanBodySchema = z.object({
  confirmMissingDigest: z.string().trim().min(1).max(256).optional(),
  repairDerivatives: z.boolean().optional(),
  volumeId: z.number().int().positive().optional()
});

router.post(
  '/admin/rescan',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  adminMutationRateLimiter,
  requireNoScanInProgress,
  async (request, response) => {
  const body = adminRescanBodySchema.parse(request.body === undefined ? {} : request.body);

  try {
    if (scannerService.isLibraryRebuildRequired()) {
      response.status(409).json({
        message: LIBRARY_REBUILD_REQUIRED_MESSAGE
      });
      return;
    }

    const outcome = await scannerService.scanAllAndRefreshCatalog('manual', {
      confirmMissingDigest: body.confirmMissingDigest,
      repairUnchangedDerivatives: body.repairDerivatives ?? true,
      volumeId: body.volumeId,
      rejectIfBusy: true
    });
    const lastScan = outcome.lastScan;

    if (lastScan?.status === 'cancelled') {
      response.json({
        ok: true,
        cancelled: true,
        lastScan,
        archiveCatalog: null
      });
      return;
    }
    if (lastScan?.safetyGuard?.blocked) {
      const status = lastScan.safetyGuard.code === 'LIBRARY_ROOT_MISSING' ? 503 : 409;
      response.status(status).json({
        ok: false,
        code: lastScan.safetyGuard.code,
        message: lastScan.safetyGuard.message,
        lastScan,
        safetyGuard: lastScan.safetyGuard
      });
      return;
    }
    if (!lastScan || lastScan.status !== 'completed' || lastScan.discoveryTrusted === false) {
      const isUnavailable = lastScan?.status === 'skipped_unavailable';
      const isUntrusted = lastScan?.discoveryTrusted === false && lastScan?.status !== 'failed';
      const status = isUnavailable ? 503 : 409;
      const code = isUnavailable
        ? 'LIBRARY_STORAGE_UNAVAILABLE'
        : isUntrusted
          ? 'SCAN_DISCOVERY_UNTRUSTED'
          : 'SCAN_NOT_COMPLETED';
      response.status(status).json({
        ok: false,
        code,
        message:
          lastScan?.error_text
          ?? lastScan?.warning_text
          ?? (isUntrusted
            ? '扫描期间磁盘文件发生变化，缺席提交已扣留并跳过账本刷新；请重新扫描以收敛。'
            : '图库扫描未完整完成，已跳过账本刷新。'),
        lastScan,
        archiveCatalog: null
      });
      return;
    }
    if (outcome.catalogError) {
      logRequestFailure(response, outcome.catalogError);
      if (outcome.catalogError instanceof VolumeAvailabilityError) {
        response.status(outcome.catalogError.status).json({
          ok: false,
          ...outcome.catalogError.toResponseBody(),
          requestId: response.locals.requestId,
          lastScan
        });
        return;
      }
      if (outcome.catalogError instanceof CatalogReconcileSafetyError) {
        response.status(409).json({
          ok: false,
          code: outcome.catalogError.code,
          message: outcome.catalogError.message,
          requestId: response.locals.requestId,
          lastScan,
          safetyGuard: outcome.safetyGuard
        });
        return;
      }
      if (outcome.catalogError instanceof CreatorVolumeInvariantError) {
        response.status(409).json({
          ok: false,
          code: outcome.catalogError.code,
          message: sanitizeHostPathsInMessage(outcome.catalogError.message),
          requestId: response.locals.requestId,
          lastScan,
          archiveCatalog: null
        });
        return;
      }
      response.status(500).json({
        ok: false,
        code: 'CATALOG_REFRESH_FAILED',
        message: '图库媒体扫描已完成，但账本核对或缺失任务刷新失败。',
        requestId: response.locals.requestId,
        lastScan
      });
      return;
    }

    await watcherService.start();
    response.json({
      ok: true,
      lastScan,
      archiveCatalog: outcome.archiveCatalog
    });
  } catch (error) {
    if (error instanceof ScanBusyError || (error instanceof Error && error.name === 'ScanBusyError')) {
      response.status(429).json({ message: error.message });
      return;
    }
    if (error instanceof CrossVolumeDuplicateCreatorError) {
      response.status(error.status).json(error.toResponseBody());
      return;
    }
    if (error instanceof VolumeAvailabilityError) {
      response.status(error.status).json(error.toResponseBody());
      return;
    }
    if (error instanceof StorageTopologyError) {
      response.status(error.status).json({
        ok: false,
        code: error.code,
        message: error.message,
        issues: error.issues
      });
      return;
    }
    if (error instanceof MultiVolumeOperationUnsupportedError || error instanceof CreatorVolumeInvariantError) {
      response.status(error.status).json({
        ok: false,
        code: error.code,
        message: error.message
      });
      return;
    }
    const message = error instanceof Error ? error.message : 'Unable to run a manual scan and refresh the archive catalog.';
    if (/rebuild required/i.test(message)) response.status(409).json({ code: 'LIBRARY_REBUILD_REQUIRED', message: LIBRARY_REBUILD_REQUIRED_MESSAGE });
    else sendUnexpectedError(response, error);
  }
});

router.post(
  '/admin/rebuild-index',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  adminMutationRateLimiter,
  requireNoScanInProgress,
  async (_request, response) => {
  maintenanceRepository.assertLibraryIndexResetAllowed();
  await watcherService.stop();

  try {
    const lastScan = await scannerService.rebuildLibraryIndex('rebuild');
    response.json({
      ok: true,
      lastScan
    });
  } catch (error) {
    if (error instanceof LibraryRebuildBlockedError) {
      response.status(error.status).json({
        ok: false,
        code: error.code,
        message: error.message,
        libraryIdentityState: error.identityState
      });
      return;
    }
    if (error instanceof StorageTopologyError) {
      response.status(error.status).json({
        ok: false,
        code: error.code,
        message: error.message,
        issues: error.issues
      });
      return;
    }
    throw error;
  } finally {
    if (!shutdownCoordinator.isDraining()) {
      await watcherService.start();
    }
  }
});

router.post(
  '/admin/rebuild-thumbnails',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  adminMutationRateLimiter,
  requireNoScanInProgress,
  async (_request, response) => {
  if (scannerService.isLibraryRebuildRequired()) {
    response.status(409).json({
      message: LIBRARY_REBUILD_REQUIRED_MESSAGE
    });
    return;
  }

  await watcherService.stop();

  try {
    const lastScan = await scannerService.rebuildThumbnails('rebuild-thumbnails');
    if (lastScan?.safetyGuard?.blocked) {
      const status = lastScan.safetyGuard.code === 'LIBRARY_ROOT_MISSING' ? 503 : 409;
      response.status(status).json({
        ok: false,
        code: lastScan.safetyGuard.code,
        message: lastScan.safetyGuard.message,
        lastScan,
        safetyGuard: lastScan.safetyGuard
      });
      return;
    }
    response.json({
      ok: true,
      lastScan
    });
  } catch (error) {
    if (error instanceof StorageTopologyError) {
      response.status(error.status).json({
        ok: false,
        code: error.code,
        message: error.message,
        issues: error.issues
      });
      return;
    }
    if (error instanceof VolumeAvailabilityError) {
      response.status(error.status).json(error.toResponseBody());
      return;
    }
    if (error instanceof MultiVolumeOperationUnsupportedError || error instanceof CreatorVolumeInvariantError) {
      response.status(error.status).json({
        ok: false,
        code: error.code,
        message: error.message
      });
      return;
    }
    const message = error instanceof Error ? error.message : 'Unable to regenerate thumbnails.';
    if (/rebuild required/i.test(message)) response.status(409).json({ code: 'LIBRARY_REBUILD_REQUIRED', message: LIBRARY_REBUILD_REQUIRED_MESSAGE });
    else sendUnexpectedError(response, error);
  } finally {
    if (!shutdownCoordinator.isDraining()) {
      await watcherService.start();
    }
  }
});

router.get('/admin/places/status', requireCapability('canAccessSettings', 'Admin access is required.'), (_request, response) => {
  response.json(galleryService.getPlacesStatus());
});

router.post(
  '/admin/places/geodata/prepare',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  adminMutationRateLimiter,
  async (_request, response) => {
  try {
    response.json({
      ok: true,
      status: await galleryService.preparePlacesGeodata()
    });
  } catch (error) {
    sendUnexpectedError(response, error);
  }
});

router.post(
  '/admin/places/rebuild',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  adminMutationRateLimiter,
  (_request, response) => {
  response.json({
    ok: true,
    ...galleryService.rebuildPlaces()
  });
});

router.post('/admin/settings/carousels-as-folders', requireCapability('canAccessSettings', 'Admin access is required.'), adminMutationRateLimiter, (request, response) => {
  const payloadSchema = z.object({
    treatCarouselsAsFolders: z.boolean()
  });

  const body = payloadSchema.parse(request.body);

  try {
    const stats = galleryService.setTreatCarouselsAsFolders(body.treatCarouselsAsFolders);
    response.json(stats);
  } catch (error) {
    sendUnexpectedError(response, error);
  }
});

router.post('/admin/settings/carousels-migration-decision', requireCapability('canAccessSettings', 'Admin access is required.'), adminMutationRateLimiter, (request, response) => {
  const payloadSchema = z.object({
    decision: z.enum(['restore', 'carousels'])
  });

  const body = payloadSchema.parse(request.body);

  try {
    const stats = galleryService.setCarouselsMigrationDecision(body.decision);
    response.json(stats);
  } catch (error) {
    sendUnexpectedError(response, error);
  }
});

router.get('/admin/stats', requireCapability('canAccessSettings', 'Admin access is required.'), async (_request, response) => {
  try {
    response.json(await galleryService.getStatsAsync());
  } catch (error) {
    sendUnexpectedError(response, error);
  }
});

router.get('/admin/diagnostics', requireCapability('canAccessSettings', 'Admin access is required.'), async (_request, response) => {
  try {
    response.json(await getAdminDiagnostics());
  } catch (error) {
    sendUnexpectedError(response, error);
  }
});

// Storage volume management, drive-letter rebind (single + batch), and creator cross-volume rebind endpoints (#6C).
const volumeIdParamSchema = z.object({
  id: z.coerce.number().int().positive()
});

const createStorageVolumeBodySchema = z.object({
  displayName: z.string().trim().min(1).max(80),
  slug: z.string().trim().min(1).max(48).optional(),
  rootPath: z.string().trim().min(1).max(1000),
  accessMode: z.enum(['read_write', 'read_only_archive']).optional(),
  isWritable: z.boolean().optional(),
  isDefaultIngestTarget: z.boolean().optional(),
  waitingRootPath: z.string().trim().max(1000).nullable().optional(),
  processingRootPath: z.string().trim().max(1000).nullable().optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
  writeIdentityFile: z.boolean().optional()
}).strict();

const updateStorageVolumeBodySchema = z.object({
  displayName: z.string().trim().min(1).max(80).optional(),
  isEnabled: z.boolean().optional(),
  isWritable: z.boolean().optional(),
  accessMode: z.enum(['read_write', 'read_only_archive']).optional(),
  isDefaultIngestTarget: z.boolean().optional(),
  waitingRootPath: z.string().trim().max(1000).nullable().optional(),
  processingRootPath: z.string().trim().max(1000).nullable().optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional()
}).strict();

const volumeRebindPreflightBodySchema = z.object({
  newRootPath: z.string().trim().min(1).max(1000),
  waitingRootPath: z.string().trim().max(1000).nullable().optional(),
  processingRootPath: z.string().trim().max(1000).nullable().optional(),
  allowPendingDeletionRecovery: z.boolean().optional()
}).strict();

const volumeRebindCommitBodySchema = z.object({
  newRootPath: z.string().trim().min(1).max(1000),
  waitingRootPath: z.string().trim().max(1000).nullable().optional(),
  processingRootPath: z.string().trim().max(1000).nullable().optional(),
  planDigest: z.string().trim().min(1).max(128),
  updateLastAppliedEnvRoot: z.boolean().optional(),
  allowPendingDeletionRecovery: z.boolean().optional()
}).strict();

const batchVolumeRebindPreflightBodySchema = z.object({
  mappings: z.array(
    z.object({
      volumeId: z.number().int().positive(),
      newRootPath: z.string().trim().min(1).max(1000),
      waitingRootPath: z.string().trim().max(1000).nullable().optional(),
      processingRootPath: z.string().trim().max(1000).nullable().optional()
    }).strict()
  ).min(1).max(32)
}).strict();

const batchVolumeRebindCommitBodySchema = z.object({
  mappings: z.array(
    z.object({
      volumeId: z.number().int().positive(),
      newRootPath: z.string().trim().min(1).max(1000),
      waitingRootPath: z.string().trim().max(1000).nullable().optional(),
      processingRootPath: z.string().trim().max(1000).nullable().optional()
    }).strict()
  ).min(1).max(32),
  batchPlanDigest: z.string().trim().min(1).max(128)
}).strict();

const creatorRebindPreflightBodySchema = z.object({
  creatorFolderId: z.number().int().positive(),
  toVolumeId: z.number().int().positive()
}).strict();

const creatorRebindCommitBodySchema = z.object({
  creatorFolderId: z.number().int().positive(),
  toVolumeId: z.number().int().positive(),
  planDigest: z.string().trim().min(1).max(128),
  confirmSourceOffline: z.boolean().optional()
}).strict();

function sanitizeDeletionRecoveryReportForHttp<
  R extends { failureMessages?: string[] }
>(report: R): R {
  return {
    ...report,
    ...(Array.isArray(report.failureMessages)
      ? { failureMessages: report.failureMessages.map((msg) => sanitizeHostPathsInMessage(msg)) }
      : {})
  };
}

function sanitizeRebindPreflightForHttp<
  T extends {
    oldRootPath: string;
    newRootPath: string;
    nextWaitingRootPath?: string | null;
    nextProcessingRootPath?: string | null;
    warnings?: string[];
    blockers?: Array<{ code: string; message: string; count?: number }>;
    deletionRecovery?: { failureMessages?: string[] };
  }
>(
  result: T
): Omit<T, 'oldRootPath' | 'newRootPath' | 'nextWaitingRootPath' | 'nextProcessingRootPath'> & {
  oldRootLabel: string;
  newRootLabel: string;
  nextWaitingRootLabel?: string | null;
  nextProcessingRootLabel?: string | null;
} {
  const { oldRootPath, newRootPath, nextWaitingRootPath, nextProcessingRootPath, ...rest } = result;
  const toLabel = (p: string) => {
    const trimmed = p.trim();
    const parts = trimmed.replaceAll('\\', '/').split('/').filter(Boolean);
    const leaf = parts[parts.length - 1] ?? '<root>';
    const drive = /^([A-Za-z]:)/.exec(trimmed);
    return drive ? `${drive[1]}\\…\\${leaf}` : `…/${leaf}`;
  };
  return {
    ...rest,
    ...(Array.isArray(rest.warnings)
      ? { warnings: rest.warnings.map((w) => sanitizeHostPathsInMessage(w)) }
      : {}),
    ...(Array.isArray(rest.blockers)
      ? {
          blockers: rest.blockers.map((b) => ({
            ...b,
            message: sanitizeHostPathsInMessage(b.message)
          }))
        }
      : {}),
    ...(rest.deletionRecovery
      ? { deletionRecovery: sanitizeDeletionRecoveryReportForHttp(rest.deletionRecovery) }
      : {}),
    oldRootLabel: toLabel(oldRootPath),
    newRootLabel: toLabel(newRootPath),
    ...(nextWaitingRootPath !== undefined
      ? { nextWaitingRootLabel: nextWaitingRootPath ? toLabel(nextWaitingRootPath) : null }
      : {}),
    ...(nextProcessingRootPath !== undefined
      ? { nextProcessingRootLabel: nextProcessingRootPath ? toLabel(nextProcessingRootPath) : null }
      : {})
  };
}

function handleStorageManagementError(response: express.Response, error: unknown): void {
  if (
    error instanceof VolumeManagementError
    || error instanceof VolumeRebindError
    || error instanceof CreatorVolumeRebindError
  ) {
    response.status(error.status).json({
      ok: false,
      code: error.code,
      message: sanitizeHostPathsInMessage(error.message),
      ...(error.details ? { details: error.details } : {})
    });
    return;
  }
  if (error instanceof VolumeAvailabilityError) {
    response.status(error.status).json(error.toResponseBody());
    return;
  }
  if (error instanceof LibraryIdentityWriteError) {
    response.status(409).json({
      ok: false,
      code: error.code,
      message: sanitizeHostPathsInMessage(error.message)
    });
    return;
  }
  if (error instanceof z.ZodError) {
    response.status(400).json({
      ok: false,
      code: 'INVALID_REQUEST',
      message: '请求参数格式不正确，请核对后重试。'
    });
    return;
  }
  sendUnexpectedError(response, error);
}

router.get('/admin/storage/volumes', requireCapability('canAccessSettings', 'Admin access is required.'), async (_request, response) => {
  try {
    response.json(await volumeManagementService.listVolumesForAdminAsync());
  } catch (error) {
    handleStorageManagementError(response, error);
  }
});

router.post(
  '/admin/storage/volumes',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  adminMutationRateLimiter,
  requireNoScanInProgress,
  async (request, response) => {
    try {
      const body = createStorageVolumeBodySchema.parse(request.body);
      const created = await volumeManagementService.createVolume(body);
      response.status(201).json({ ok: true, ...created });
    } catch (error) {
      handleStorageManagementError(response, error);
    }
  }
);

router.patch(
  '/admin/storage/volumes/:id',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  adminMutationRateLimiter,
  requireNoScanInProgress,
  async (request, response) => {
    try {
      const { id } = volumeIdParamSchema.parse(request.params);
      const body = updateStorageVolumeBodySchema.parse(request.body);
      const volume = await volumeManagementService.updateVolume(id, body);
      response.json({ ok: true, volume });
    } catch (error) {
      handleStorageManagementError(response, error);
    }
  }
);

router.delete(
  '/admin/storage/volumes/:id',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  adminMutationRateLimiter,
  requireNoScanInProgress,
  async (request, response) => {
    try {
      const { id } = volumeIdParamSchema.parse(request.params);
      const result = await volumeManagementService.removeVolume(id);
      response.json(result);
    } catch (error) {
      handleStorageManagementError(response, error);
    }
  }
);

router.post(
  '/admin/storage/volumes/:id/upgrade-identity',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  adminMutationRateLimiter,
  requireNoScanInProgress,
  async (request, response) => {
    try {
      const { id } = volumeIdParamSchema.parse(request.params);
      const result = await volumeManagementService.upgradeVolumeIdentityAnchor(id);
      response.json({
        ok: true,
        written: result.written,
        alreadyExisted: result.alreadyExisted,
        libraryId: result.libraryId,
        version: result.version
      });
    } catch (error) {
      handleStorageManagementError(response, error);
    }
  }
);

router.post(
  '/admin/storage/volumes/:id/scan',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  adminMutationRateLimiter,
  requireNoScanInProgress,
  async (request, response) => {
    try {
      const { id } = volumeIdParamSchema.parse(request.params);
      const body = z
        .object({
          confirmMissingDigest: z.string().trim().min(1).max(128).optional(),
          repairDerivatives: z.boolean().optional()
        })
        .strict()
        .parse(request.body ?? {});
      const outcome = await scannerService.scanAllAndRefreshCatalog('manual', {
        volumeId: id,
        confirmMissingDigest: body.confirmMissingDigest,
        repairUnchangedDerivatives: body.repairDerivatives ?? true,
        rejectIfBusy: true
      });
      if (outcome.lastScan?.safetyGuard?.blocked) {
        const status = outcome.lastScan.safetyGuard.code === 'LIBRARY_ROOT_MISSING' ? 503 : 409;
        response.status(status).json({
          ok: false,
          code: outcome.lastScan.safetyGuard.code,
          message: outcome.lastScan.safetyGuard.message,
          lastScan: outcome.lastScan,
          safetyGuard: outcome.lastScan.safetyGuard
        });
        return;
      }
      if (outcome.catalogError) {
        logRequestFailure(response, outcome.catalogError);
        if (outcome.catalogError instanceof VolumeAvailabilityError) {
          response.status(outcome.catalogError.status).json({
            ok: false,
            ...outcome.catalogError.toResponseBody(),
            requestId: response.locals.requestId,
            lastScan: outcome.lastScan,
            archiveCatalog: null
          });
          return;
        }
        if (outcome.catalogError instanceof CatalogReconcileSafetyError) {
          response.status(409).json({
            ok: false,
            code: outcome.catalogError.code,
            message: outcome.catalogError.message,
            requestId: response.locals.requestId,
            lastScan: outcome.lastScan,
            safetyGuard: outcome.safetyGuard,
            archiveCatalog: null
          });
          return;
        }
        if (outcome.catalogError instanceof CreatorVolumeInvariantError) {
          response.status(409).json({
            ok: false,
            code: outcome.catalogError.code,
            message: sanitizeHostPathsInMessage(outcome.catalogError.message),
            requestId: response.locals.requestId,
            lastScan: outcome.lastScan,
            archiveCatalog: null
          });
          return;
        }
        response.status(500).json({
          ok: false,
          code: 'CATALOG_REFRESH_FAILED',
          message: '单卷媒体扫描已完成，但账本核对或缺失任务刷新失败。',
          requestId: response.locals.requestId,
          lastScan: outcome.lastScan,
          archiveCatalog: null
        });
        return;
      }
      response.json({
        ok: true,
        lastScan: outcome.lastScan,
        archiveCatalog: outcome.archiveCatalog
      });
    } catch (error) {
      if (error instanceof CrossVolumeDuplicateCreatorError) {
        response.status(error.status).json(error.toResponseBody());
        return;
      }
      if (error instanceof ScanBusyError || (error instanceof Error && error.name === 'ScanBusyError')) {
        response.status(429).json({ ok: false, code: 'SCAN_BUSY', message: error.message });
        return;
      }
      handleStorageManagementError(response, error);
    }
  }
);

router.post(
  '/admin/storage/volumes/:id/rebind/preflight',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  requireNoScanInProgress,
  (request, response) => {
    try {
      const { id } = volumeIdParamSchema.parse(request.params);
      const body = volumeRebindPreflightBodySchema.parse(request.body);
      const result = preflightVolumeRebind({
        volumeId: id,
        newRootPath: body.newRootPath,
        waitingRootPath: body.waitingRootPath,
        processingRootPath: body.processingRootPath,
        allowPendingDeletionRecovery: body.allowPendingDeletionRecovery
      });
      response.json(sanitizeRebindPreflightForHttp(result));
    } catch (error) {
      handleStorageManagementError(response, error);
    }
  }
);

router.post(
  '/admin/storage/volumes/:id/rebind/commit',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  adminMutationRateLimiter,
  requireNoScanInProgress,
  async (request, response) => {
    try {
      const { id } = volumeIdParamSchema.parse(request.params);
      const body = volumeRebindCommitBodySchema.parse(request.body);
      const result = await commitVolumeRebind({
        volumeId: id,
        newRootPath: body.newRootPath,
        waitingRootPath: body.waitingRootPath,
        processingRootPath: body.processingRootPath,
        planDigest: body.planDigest,
        updateLastAppliedEnvRoot: body.updateLastAppliedEnvRoot,
        allowPendingDeletionRecovery: body.allowPendingDeletionRecovery
      });
      response.json(sanitizeRebindPreflightForHttp(result));
    } catch (error) {
      handleStorageManagementError(response, error);
    }
  }
);

router.post(
  '/admin/storage/volumes/rebind-batch/preflight',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  requireNoScanInProgress,
  (request, response) => {
    try {
      const body = batchVolumeRebindPreflightBodySchema.parse(request.body);
      const result = preflightBatchVolumeRebind(body.mappings);
      response.json({
        ...result,
        warnings: result.warnings.map((w) => sanitizeHostPathsInMessage(w)),
        blockers: result.blockers.map((b) => ({ ...b, message: sanitizeHostPathsInMessage(b.message) })),
        items: result.items.map((item) => sanitizeRebindPreflightForHttp(item))
      });
    } catch (error) {
      handleStorageManagementError(response, error);
    }
  }
);

router.post(
  '/admin/storage/volumes/rebind-batch/commit',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  adminMutationRateLimiter,
  requireNoScanInProgress,
  async (request, response) => {
    try {
      const body = batchVolumeRebindCommitBodySchema.parse(request.body);
      const result = await commitBatchVolumeRebind({
        mappings: body.mappings,
        batchPlanDigest: body.batchPlanDigest
      });
      response.json({
        ...result,
        warnings: result.warnings.map((w) => sanitizeHostPathsInMessage(w)),
        ...(result.deletionRecoveryReports
          ? {
              deletionRecoveryReports: result.deletionRecoveryReports.map((report) =>
                sanitizeDeletionRecoveryReportForHttp(report)
              )
            }
          : {}),
        items: result.items.map((item) => sanitizeRebindPreflightForHttp(item))
      });
    } catch (error) {
      handleStorageManagementError(response, error);
    }
  }
);

router.post(
  '/admin/storage/rebind-creator/preflight',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  requireNoScanInProgress,
  (request, response) => {
    try {
      const body = creatorRebindPreflightBodySchema.parse(request.body);
      const result = creatorVolumeRebindService.preflight(body);
      response.json(result);
    } catch (error) {
      handleStorageManagementError(response, error);
    }
  }
);

router.post(
  '/admin/storage/rebind-creator/commit',
  requireCapability('canManageLibrary', 'Admin access is required.'),
  adminMutationRateLimiter,
  requireNoScanInProgress,
  async (request, response) => {
    try {
      const body = creatorRebindCommitBodySchema.parse(request.body);
      const result = await creatorVolumeRebindService.commit(body);
      response.json(result);
    } catch (error) {
      handleStorageManagementError(response, error);
    }
  }
);

export { router as apiRouter };
