import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';

import { appConfig } from '../config/env.js';
import { imageRepository } from '../db/repositories.js';
import { databaseManager } from '../db/database.js';
import type { ImageRecord, MediaType } from '../types/models.js';
import { log } from '../services/log-service.js';
import { generatePreviewDerivative, generateThumbnailDerivative } from '../services/derivative-service.js';
import { scannerService } from '../services/scanner-service.js';
import { maintenanceOperationLock } from '../services/maintenance-operation-lock.js';
import { withDerivativeOutputRead } from '../services/derivative-output-lock.js';
import { hasCurrentDerivative, imageDerivativeVersion, derivativeSourceVersion, SourceIndexOutdatedError, type DerivativeKind } from '../utils/derivative-version.js';
import { applyDerivativeErrorHeaders, applyNoStoreMediaHeaders, applyProtectedMediaHeaders } from '../utils/media-response.js';
import { normalizePath, safeJoin } from '../utils/path-utils.js';
import { sendUnexpectedError } from '../middleware/http-errors.js';
import { imageGenerationLimit, videoThumbnailLimit, videoTranscodeLimit } from '../services/media-generation-queue.js';
import { isStoragePersistentWritable } from '../db/database-open-guard.js';
import { storageService } from '../services/storage-service.js';
import { VolumeAvailabilityError, volumeResolver } from '../services/volume-resolver.js';
import { ServiceShuttingDownError, shutdownCoordinator } from '../services/shutdown-coordinator.js';

interface InflightLazyGenerationEntry {
  promise: Promise<void>;
  controller: AbortController;
  waiters: number;
}

// Singleflight is per actual output, independent of the URL used to request it.
const inflightGenerations = new Map<string, InflightLazyGenerationEntry>();
const allActiveGenerations = new Set<Promise<void>>();

export async function waitForInflightLazyGenerations(): Promise<void> {
  while (allActiveGenerations.size > 0) {
    await Promise.allSettled([...allActiveGenerations]);
  }
}
type SendDerivativeResult = 'sent' | 'aborted';
class DerivativeRecordNotFoundError extends Error {}
class DerivativeVersionChangedError extends Error {}
class ClientDisconnectAbortError extends Error {
  readonly code = 'ECONNABORTED';
  constructor() {
    super('Client disconnected before derivative generation completed.');
  }
}
class DerivativeScopeError extends Error {
  constructor(readonly cause: unknown) { super('Derivative scope changed.'); }
}

function getRequestedPath(request: express.Request): string | null {
  const rawPath = request.params.path;
  const relativePath = Array.isArray(rawPath) ? rawPath.join('/') : rawPath ?? '';
  const normalized = normalizePath(relativePath).replace(/^\/+/, '');
  return normalized.length > 0 ? normalized : null;
}

function resolveDerivativePath(rootDir: string, requestedPath: string): string | null {
  try { return safeJoin(rootDir, requestedPath); } catch { return null; }
}

function findCurrentImageRecord(requestedPath: string, kind: DerivativeKind, expectedId?: number): ImageRecord | null {
  const record = kind === 'thumbnail'
    ? imageRepository.getByThumbnailPath(requestedPath)
    : imageRepository.getByPreviewPath(requestedPath);
  // Legacy Post trash retains its preview contract. Whole-Work removals have an
  // administrative recycle-bin entry and must also close ordinary cached URLs.
  if (!record || record.is_deleted || (expectedId !== undefined && record.id !== expectedId)) return null;
  if (imageRepository.hasAnyWorkRemovals()) {
    const removed = databaseManager.connection.prepare(`SELECT 1 FROM post_items pi
      JOIN posts p ON p.id=pi.post_id
      JOIN folders pf ON pf.id=p.folder_id
      WHERE pi.image_id=? AND (
        EXISTS (SELECT 1 FROM archive_catalog_local_works l JOIN work_removals r ON r.work_id=l.work_id WHERE l.post_id=p.id)
        OR EXISTS (SELECT 1 FROM work_removal_paths held
          JOIN work_removals r ON r.work_id=held.work_id
          JOIN archive_catalog_local_works hl ON hl.id=held.local_work_id
          JOIN archive_catalog_local_creator_folders hf ON hf.id=hl.local_creator_folder_id
          WHERE held.relative_path=p.source_path AND hf.volume_id=pf.volume_id)) LIMIT 1`).get(record.id);
    if (removed) return null;
  }
  return record;
}

function sendError(response: express.Response, status: number, message: string, code?: string): void {
  applyDerivativeErrorHeaders(response);
  response.status(status).json({ message, ...(code ? { code } : {}) });
}

function queueLazyGeneration(
  output: string,
  requestedPath: string,
  kind: DerivativeKind,
  mediaType: MediaType,
  expectedId: number,
  expectedVersion: string,
  validateScope?: () => void
): { entry: InflightLazyGenerationEntry; release: (aborted: boolean) => void } {
  const existing = inflightGenerations.get(output);
  if (existing && !existing.controller.signal.aborted) {
    existing.waiters += 1;
    let released = false;
    return {
      entry: existing,
      release: (aborted: boolean) => {
        if (released) return;
        released = true;
        existing.waiters = Math.max(0, existing.waiters - 1);
        if (aborted && existing.waiters === 0) {
          if (inflightGenerations.get(output) === existing) inflightGenerations.delete(output);
          existing.controller.abort(new ClientDisconnectAbortError());
        }
      }
    };
  }

  const controller = new AbortController();
  const queueLimit =
    mediaType === 'video'
      ? (kind === 'thumbnail' ? videoThumbnailLimit : videoTranscodeLimit)
      : imageGenerationLimit;

  const work = shutdownCoordinator.isDraining()
    ? Promise.reject(new ServiceShuttingDownError('Server is shutting down; derivative generation cancelled.'))
    : queueLimit(() => {
        if (controller.signal.aborted) {
          throw new ClientDisconnectAbortError();
        }
        if (shutdownCoordinator.isDraining()) {
          throw new ServiceShuttingDownError('Server is shutting down; queued derivative generation cancelled.');
        }
        return maintenanceOperationLock.runGeneration(async () => {
          if (controller.signal.aborted) {
            throw new ClientDisconnectAbortError();
          }
          if (shutdownCoordinator.isDraining()) {
            throw new ServiceShuttingDownError('Server is shutting down; derivative generation cancelled.');
          }
          const record = findCurrentImageRecord(requestedPath, kind, expectedId);
          if (!record) throw new DerivativeRecordNotFoundError();
          const validate = () => {
            if (controller.signal.aborted) {
              throw new ClientDisconnectAbortError();
            }
            if (shutdownCoordinator.isDraining()) {
              throw new ServiceShuttingDownError('Server is shutting down; derivative generation cancelled.');
            }
            validateScope?.();
            const current = findCurrentImageRecord(requestedPath, kind, expectedId);
            if (!current) throw new DerivativeRecordNotFoundError();
            if (imageDerivativeVersion(current, kind) !== expectedVersion || current.relative_path !== record.relative_path) throw new DerivativeVersionChangedError();
          };
          validate();
          if (await hasCurrentDerivative(output, imageDerivativeVersion(record, kind))) return;
          const { absolutePath: source } = volumeResolver.assertOnlineLocalPathForImage(record);
          // Before AVIF inspection / codec work; the writer checks again after taking
          // the output lease and before publication. Hot reliable A never stats B.
          const sourceStat = await fs.stat(source);
          validate();
          if (derivativeSourceVersion(sourceStat.size, sourceStat.mtimeMs) !== derivativeSourceVersion(record.file_size, record.mtime_ms)) throw new SourceIndexOutdatedError();
          log.info('Lazy derivative generate', { kind, file: requestedPath, source: record.relative_path });
          const expectation = { expectedVersion, validate, signal: controller.signal };
          if (kind === 'thumbnail') {
            await generateThumbnailDerivative(source, record.relative_path, false, { thumbnailPath: record.thumbnail_path }, expectation);
          } else {
            await generatePreviewDerivative(source, record.relative_path, false, { previewPath: record.preview_path }, expectation);
          }
        });
      });

  const entry: InflightLazyGenerationEntry = {
    promise: work,
    controller,
    waiters: 1
  };
  let tracked: Promise<void>;
  tracked = work.finally(() => {
    allActiveGenerations.delete(tracked);
    if (inflightGenerations.get(output) === entry) inflightGenerations.delete(output);
  });
  // Prevent unhandled rejection when all HTTP waiters disconnect and abort mid-flight.
  tracked.catch(() => undefined);
  entry.promise = tracked;
  allActiveGenerations.add(tracked);
  inflightGenerations.set(output, entry);

  let released = false;
  return {
    entry,
    release: (aborted: boolean) => {
      if (released) return;
      released = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (aborted && entry.waiters === 0) {
        if (inflightGenerations.get(output) === entry) inflightGenerations.delete(output);
        entry.controller.abort(new ClientDisconnectAbortError());
      }
    }
  };
}

function isConnectionTerminationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = 'code' in error ? error.code : null;
  return code === 'ECONNABORTED' || code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE';
}

function sendDerivativeFile(response: express.Response, output: string, root: string, options?: { noStore?: boolean }): Promise<SendDerivativeResult> {
  // Historical unversioned links remain usable, but cannot cache mutable pixels
  // forever. Share routes keep their stronger no-store option.
  if (options?.noStore || !response.req?.query?.v) applyNoStoreMediaHeaders(response);
  else applyProtectedMediaHeaders(response);
  return new Promise((resolve, reject) => {
    // The configured cache root itself may be under .mocks or .codex; apply
    // dotfile policy within that root, just as scoped original delivery does.
    response.sendFile(path.relative(root, output), { root, dotfiles: 'ignore' }, error => {
      if (error) {
        if (response.headersSent || isConnectionTerminationError(error)) resolve('aborted');
        else reject(error);
      } else resolve('sent');
    });
  });
}

async function serveKnownDerivative(
  request: express.Request, response: express.Response, requestedPath: string,
  kind: DerivativeKind, expectedId?: number, options?: { noStore?: boolean; redactVolumeDetails?: boolean; validate?:()=>void }
): Promise<void> {
  const root = kind === 'thumbnail' ? appConfig.thumbnailsDir : appConfig.previewsDir;
  const output = resolveDerivativePath(root, requestedPath);
  if (!output) { sendError(response, 400, 'Invalid derivative path.'); return; }
  const initial = findCurrentImageRecord(requestedPath, kind, expectedId);
  if (!initial) { sendError(response, 404, 'Derivative not found.'); return; }
  const validateScope=()=>{try{options?.validate?.();}catch(error){throw new DerivativeScopeError(error);}};
  const version = imageDerivativeVersion(initial, kind);
  if (request.query?.v !== undefined && request.query.v !== version) {
    sendError(response, 409, 'Media version changed; refresh the gallery.', 'DERIVATIVE_VERSION_CHANGED'); return;
  }

  const tryServeCurrent = () => withDerivativeOutputRead(output, async () => {
    if (!await hasCurrentDerivative(output, version)) return false;
    validateScope();
    // Recheck after asynchronous cache I/O. Hold this output's read lease until
    // sendFile finishes, so a newer generator cannot replace its bytes mid-send.
    const current = findCurrentImageRecord(requestedPath, kind, initial.id);
    if (!current) throw new DerivativeRecordNotFoundError();
    if (imageDerivativeVersion(current, kind) !== version) throw new DerivativeVersionChangedError();
    await sendDerivativeFile(response, output, root, options);
    return true;
  });

  try {
    validateScope();
    if (await tryServeCurrent()) return;
    if (scannerService.isLibraryRebuildRequired()) {
      sendError(response, 409, 'Library rebuild required before generating derivatives.'); return;
    }
    if (!isStoragePersistentWritable(storageService)) {
      sendError(response, 503, 'Persistent database is unavailable; derivative generation is blocked.', 'DATABASE_UNAVAILABLE'); return;
    }
    volumeResolver.assertOnlineLocalPathForImage(initial);
    const { entry, release } = queueLazyGeneration(output, requestedPath, kind, initial.media_type, initial.id, version, validateScope);
    const onDisconnect = () => {
      if (!response.writableEnded) {
        release(true);
      }
    };
    if (typeof response.once === 'function') {
      response.once('close', onDisconnect);
    }
    try {
      if (request?.aborted || response.destroyed) {
        release(true);
        return;
      }
      await entry.promise;
    } finally {
      if (typeof response.off === 'function') {
        response.off('close', onDisconnect);
      } else if (typeof response.removeListener === 'function') {
        response.removeListener('close', onDisconnect);
      }
      release(false);
    }
    const current = findCurrentImageRecord(requestedPath, kind, initial.id);
    if (!current) throw new DerivativeRecordNotFoundError();
    if (!await tryServeCurrent()) throw new DerivativeVersionChangedError();
  } catch (error) {
    if (response.headersSent || response.destroyed || response.writableEnded || request?.aborted || isConnectionTerminationError(error)) return;
    if (error instanceof DerivativeScopeError) throw error.cause;
    if (error instanceof ServiceShuttingDownError) sendError(response, error.status, error.message, error.code);
    else if (error instanceof VolumeAvailabilityError) {
      applyDerivativeErrorHeaders(response);
      response.status(error.status).json(error.toResponseBody({ redactVolumeDetails: options?.redactVolumeDetails }));
    } else if (error instanceof DerivativeRecordNotFoundError) sendError(response, 404, 'Derivative not found.');
    else if (error instanceof Error && 'status' in error && error.status === 416) sendError(response, 416, 'Requested media range is not satisfiable.');
    else if (error instanceof SourceIndexOutdatedError) sendError(response, 409, error.message, error.code);
    else if (error instanceof DerivativeVersionChangedError) sendError(response, 409, 'Media changed during generation; refresh the gallery.', 'DERIVATIVE_VERSION_CHANGED');
    else { applyDerivativeErrorHeaders(response); sendUnexpectedError(response, error); }
  }
}

export async function serveDerivativeForImage(
  response: express.Response, imageRecord: ImageRecord, kind: DerivativeKind, options?: { noStore?: boolean; redactVolumeDetails?: boolean; validate?:()=>void }
): Promise<void> {
  const requestedPath = kind === 'thumbnail' ? imageRecord.thumbnail_path : imageRecord.preview_path;
  const request = response.req ?? ({ aborted: false, headers: {} } as unknown as express.Request);
  await serveKnownDerivative(request, response, requestedPath, kind, imageRecord.id, options);
}

const lazyThumbnailsRouter = express.Router();
const lazyPreviewsRouter = express.Router();
for (const [router, kind] of [[lazyThumbnailsRouter, 'thumbnail'], [lazyPreviewsRouter, 'preview']] as const) {
  router.get('/*path', async (request, response) => {
    const requestedPath = getRequestedPath(request);
    if (!requestedPath) { sendError(response, 400, 'Invalid derivative path.'); return; }
    await serveKnownDerivative(request, response, requestedPath, kind);
  });
}
export { lazyThumbnailsRouter, lazyPreviewsRouter };
