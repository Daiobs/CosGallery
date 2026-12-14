import fs from 'node:fs/promises';
import path from 'node:path';
import type express from 'express';
import { appConfig } from '../config/env.js';
import { derivativeSourceVersion, hasCurrentDerivative, SourceIndexOutdatedError, writeVersionedDerivative } from '../utils/derivative-version.js';
import { applyDerivativeErrorHeaders, applyProtectedMediaHeaders } from '../utils/media-response.js';
import { getReelOriginalVersion, getReelRemuxCandidateLocations, getReelSourceSnapshot, ReelPlaybackError, resolveReelPlayback, type VideoPlaybackIdentity } from '../services/reel-playback-service.js';
import { writeReelRemux } from '../services/reel-video-format.js';
import { withDerivativeOutputRead } from '../services/derivative-output-lock.js';
import { videoStoryboardLimit, videoTranscodeLimit } from '../services/media-generation-queue.js';
import { maintenanceOperationLock } from '../services/maintenance-operation-lock.js';
import { scannerService } from '../services/scanner-service.js';
import { isStoragePersistentWritable } from '../db/database-open-guard.js';
import { storageService } from '../services/storage-service.js';
import { VolumeAvailabilityError, volumeResolver } from '../services/volume-resolver.js';
import { ServiceShuttingDownError, shutdownCoordinator } from '../services/shutdown-coordinator.js';
import { InsufficientDiskSpaceError } from '../services/disk-space-guard.js';
import { authService } from '../services/auth-service.js';
import { getVideoStoryboardCandidateLocations } from '../utils/reel-source-version.js';
import {
  findReadyVideoStoryboard,
  generateVideoStoryboard,
  readValidStoryboardStamp,
  StoryboardSkippedError,
  type VideoStoryboardMetadata
} from '../services/video-storyboard-service.js';
import { sendUnexpectedError } from '../middleware/http-errors.js';
import { serveDerivativeForImage } from './lazy-derivatives.js';

interface InflightRemuxEntry {
  promise: Promise<void>;
  controller: AbortController;
  waiters: number;
}

interface InflightStoryboardEntry {
  promise: Promise<VideoStoryboardMetadata>;
  controller: AbortController;
  waiters: number;
}

const remuxes = new Map<string, InflightRemuxEntry>();
const allActiveRemuxes = new Set<Promise<void>>();
const storyboards = new Map<string, InflightStoryboardEntry>();
const allActiveStoryboards = new Set<Promise<unknown>>();

class RemuxClientDisconnectError extends Error {
  readonly code = 'ECONNABORTED';
  constructor() {
    super('Client disconnected before video remux completed.');
  }
}

class StoryboardClientDisconnectError extends Error {
  readonly code = 'ECONNABORTED';
  constructor() {
    super('Client disconnected before video storyboard completed.');
  }
}

export async function waitForInflightReelRemuxes(): Promise<void> {
  while (allActiveRemuxes.size > 0) {
    await Promise.allSettled([...allActiveRemuxes]);
  }
}

export async function waitForInflightVideoStoryboards(): Promise<void> {
  while (allActiveStoryboards.size > 0) {
    await Promise.allSettled([...allActiveStoryboards]);
  }
}

export async function serveReelPreview(request:express.Request,response:express.Response,mediaId:number,identity: Exclude<VideoPlaybackIdentity, 'post'> = 'media'):Promise<void>{
  try {
    const {initial,version,recheck}=getReelSourceSnapshot(mediaId,identity);
    if(request.query.v!==version)throw stale();
    await serveDerivativeForImage(response,initial,'preview',{validate:recheck});
  } catch(error){
    if(response.headersSent)return;
    applyDerivativeErrorHeaders(response);
    if(error instanceof VolumeAvailabilityError)response.status(error.status).json(error.toResponseBody());
    else if(error instanceof ReelPlaybackError)response.status(error.status).json({code:error.code,message:error.message});
    else if(error instanceof SourceIndexOutdatedError)response.status(409).json({code:error.code,message:error.message});
    else sendUnexpectedError(response,error);
  }
}
const stale = () => new ReelPlaybackError(409, 'DERIVATIVE_VERSION_CHANGED', 'Media version changed; refresh the gallery.');
function terminated(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && ['ECONNABORTED', 'ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE'].includes(String(error.code));
}

function sendFile(
  response: express.Response,
  source: string,
  mime: string,
  options: { root: string; remux?: boolean }
): Promise<void> {
  applyProtectedMediaHeaders(response);
  response.setHeader('Content-Type', mime);
  // Only server-resolved and version-checked paths reach here. The remux cache
  // is intentionally hidden from generic static/preview routing.
  // A configured root may itself live under .mocks/.codex. Apply the dotfile
  // policy to media paths inside that root, not its deployment ancestors.
  const root = options.root;
  const relative = path.relative(root, source);
  return new Promise((resolve, reject) => response.sendFile(relative, { root, dotfiles: options.remux ? 'allow' : 'ignore' }, error => {
    if (!error || response.headersSent || terminated(error)) resolve();
    else reject(error);
  }));
}

export async function serveReelMedia(request: express.Request, response: express.Response, id: number, kind: 'original' | 'remux', identity: VideoPlaybackIdentity = 'post'): Promise<void> {
  try {
    const { initial, recheck } = getReelSourceSnapshot(id, identity);
    const validate = recheck;

    if (kind === 'remux') {
      const candidates = getReelRemuxCandidateLocations(initial);
      const primaryRemux = candidates[0]!;
      const matchedRemux = candidates.find((candidate) => candidate.version === request.query.v);
      if (!matchedRemux) throw stale();

      const serveRemuxCandidate = (candidate: typeof matchedRemux) =>
        withDerivativeOutputRead(candidate.output, async () => {
          if (!await hasCurrentDerivative(candidate.output, candidate.version)) return false;
          validate();
          await sendFile(response, candidate.output, 'video/mp4', { root: appConfig.previewsDir, remux: true });
          return true;
        });

      // Authoritative post identity/visibility and recipe version gate even warm
      // cache reads; the generic /previews route cannot serve these private paths.
      // Dual-key warm hits (#4=B) serve immediately even when the source volume is offline.
      if (await serveRemuxCandidate(matchedRemux)) return;

      // On cold miss, never write a new remux under a deprecated legacy namespace key.
      if (matchedRemux.version !== primaryRemux.version) throw stale();
      if (!isStoragePersistentWritable(storageService)) {
        throw new ReelPlaybackError(503, 'DATABASE_UNAVAILABLE', 'Persistent database is unavailable; media generation is blocked.');
      }

      const playback = await resolveReelPlayback(id, true, identity);
      validate();
      if (!playback.remuxUrl) throw new ReelPlaybackError(404, 'REEL_REMUX_UNAVAILABLE', 'Lossless playback media is unavailable.');
      if (scannerService.isLibraryRebuildRequired()) throw new ReelPlaybackError(409, 'LIBRARY_REBUILD_REQUIRED', 'Library rebuild required before generating media.');
      if (!isStoragePersistentWritable(storageService)) throw new ReelPlaybackError(503, 'DATABASE_UNAVAILABLE', 'Persistent database is unavailable; media generation is blocked.');

      let remuxEntry = remuxes.get(primaryRemux.output);
      if (remuxEntry && !remuxEntry.controller.signal.aborted) {
        remuxEntry.waiters += 1;
      } else {
        if (shutdownCoordinator.isDraining()) {
          throw new ServiceShuttingDownError('Server is shutting down; video remux cancelled.');
        }
        const controller = new AbortController();
        const work = videoTranscodeLimit(() => {
          if (controller.signal.aborted) {
            throw new RemuxClientDisconnectError();
          }
          if (shutdownCoordinator.isDraining()) {
            throw new ServiceShuttingDownError('Server is shutting down; queued video remux cancelled.');
          }
          return maintenanceOperationLock.runGeneration(async () => {
            if (controller.signal.aborted) {
              throw new RemuxClientDisconnectError();
            }
            if (shutdownCoordinator.isDraining()) {
              throw new ServiceShuttingDownError('Server is shutting down; video remux cancelled.');
            }
            const validateDuringRemux = () => {
              if (controller.signal.aborted) {
                throw new RemuxClientDisconnectError();
              }
              if (shutdownCoordinator.isDraining()) {
                throw new ServiceShuttingDownError('Server is shutting down; video remux cancelled.');
              }
              validate();
            };
            validateDuringRemux();
            const { absolutePath: source } = volumeResolver.assertOnlineLocalPathForImage(initial);
            const stat = await fs.stat(source);
            validateDuringRemux();
            if (derivativeSourceVersion(stat.size, stat.mtimeMs) !== derivativeSourceVersion(initial.file_size, initial.mtime_ms)) throw new SourceIndexOutdatedError();
            await writeVersionedDerivative(source, primaryRemux.output, 'preview', primaryRemux.mediaType, false, temporary => writeReelRemux(source, temporary, controller.signal), { expectedVersion: primaryRemux.version, validate: validateDuringRemux, signal: controller.signal });
          });
        });
        const newEntry: InflightRemuxEntry = { promise: work, controller, waiters: 1 };
        let tracked: Promise<void>;
        tracked = work.finally(() => {
          allActiveRemuxes.delete(tracked);
          if (remuxes.get(primaryRemux.output) === newEntry) remuxes.delete(primaryRemux.output);
        });
        tracked.catch(() => undefined);
        newEntry.promise = tracked;
        allActiveRemuxes.add(tracked);
        remuxes.set(primaryRemux.output, newEntry);
        remuxEntry = newEntry;
      }
      const activeEntry = remuxEntry;
      let released = false;
      const release = (aborted: boolean) => {
        if (released) return;
        released = true;
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
        if (aborted && activeEntry.waiters === 0) {
          if (remuxes.get(primaryRemux.output) === activeEntry) remuxes.delete(primaryRemux.output);
          activeEntry.controller.abort(new RemuxClientDisconnectError());
        }
      };
      const onDisconnect = () => {
        if (!response.writableEnded) release(true);
      };
      if (typeof response.once === 'function') {
        response.once('close', onDisconnect);
      }
      try {
        if (request?.aborted || response.destroyed) {
          release(true);
          return;
        }
        await activeEntry.promise;
      } finally {
        if (typeof response.off === 'function') {
          response.off('close', onDisconnect);
        } else if (typeof response.removeListener === 'function') {
          response.removeListener('close', onDisconnect);
        }
        release(false);
      }
      if (request?.aborted || response.destroyed || response.writableEnded) {
        return;
      }
      if (!await serveRemuxCandidate(primaryRemux)) throw stale();
      return;
    }

    const expected = getReelOriginalVersion(initial);
    if (request.query.v !== expected) throw stale();
    const { absolutePath: source, volumeRoot } = volumeResolver.assertOnlineLocalPathForImage(initial);
    const playback = await resolveReelPlayback(id, false, identity);
    validate();
    if (!playback.originalUrl || !playback.originalMimeType) throw new ReelPlaybackError(404, 'REEL_ORIGINAL_UNAVAILABLE', 'Original media is unavailable.');
    if(request.query.download==='1') response.setHeader('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(initial.filename).replaceAll("'",'%27')}`);
    await sendFile(response, source, playback.originalMimeType, { root: volumeRoot, remux: false });
  } catch (error) {
    if (response.headersSent || response.destroyed || response.writableEnded || request.aborted || terminated(error)) return;
    applyDerivativeErrorHeaders(response);
    if (error instanceof ServiceShuttingDownError) response.status(error.status).json({ code: error.code, message: error.message });
    else if (error instanceof VolumeAvailabilityError) response.status(error.status).json(error.toResponseBody());
    else if (error instanceof ReelPlaybackError) response.status(error.status).json({ code: error.code, message: error.message });
    else if (error instanceof SourceIndexOutdatedError) response.status(409).json({ code: error.code, message: error.message });
    else if (error && typeof error === 'object' && 'status' in error && error.status === 416) response.status(416).json({ code: 'INVALID_RANGE', message: 'Requested media range is not satisfiable.' });
    else if (error && typeof error === 'object' && (('status' in error && error.status === 404) || ('code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code))))) response.status(404).json({ code: 'REEL_NOT_FOUND', message: 'Reel media not found.' });
    else sendUnexpectedError(response, error);
  }
}

function storyboardBasePath(id: number, identity: VideoPlaybackIdentity): string {
  if (identity === 'gallery-media') return `/api/gallery/media/${id}`;
  if (identity === 'media') return `/api/reels/media/${id}`;
  return `/api/reels/${id}`;
}

export async function serveVideoStoryboard(
  request: express.Request,
  response: express.Response,
  id: number,
  identity: VideoPlaybackIdentity = 'gallery-media'
): Promise<void> {
  authService.setNoStoreHeaders(response);
  try {
    const { initial, recheck } = getReelSourceSnapshot(id, identity);
    const validate = recheck;
    const base = storyboardBasePath(id, identity);

    // Warm-cache fast path: 0 HDD I/O, available on offline volumes and for public/anonymous readers.
    const warm = await findReadyVideoStoryboard(initial);
    if (warm) {
      validate();
      response.json({
        version: warm.location.version,
        sheetUrl: `${base}/storyboard-sheet?v=${encodeURIComponent(warm.location.version)}`,
        ...warm.metadata
      });
      return;
    }

    // Anonymous anti-DoS gate: public unauthenticated visitors only read warm storyboards.
    if (!authService.isAuthenticatedRequest(request)) {
      throw new StoryboardSkippedError('Video storyboard is not cached for anonymous playback.');
    }

    if (scannerService.isLibraryRebuildRequired()) {
      throw new ReelPlaybackError(409, 'LIBRARY_REBUILD_REQUIRED', 'Library rebuild required before generating storyboard.');
    }
    if (!isStoragePersistentWritable(storageService)) {
      throw new ReelPlaybackError(503, 'DATABASE_UNAVAILABLE', 'Persistent database is unavailable; storyboard generation is blocked.');
    }

    // Fast-fail offline/disabled/blocked volumes before queuing or acquiring generation locks.
    volumeResolver.assertOnlineLocalPathForImage(initial);

    const candidates = getVideoStoryboardCandidateLocations(initial);
    const primary = candidates[0]!;

    let entry = storyboards.get(primary.output);
    if (entry && !entry.controller.signal.aborted) {
      entry.waiters += 1;
    } else {
      if (shutdownCoordinator.isDraining()) {
        throw new ServiceShuttingDownError('Server is shutting down; video storyboard cancelled.');
      }
      const controller = new AbortController();
      const work = videoStoryboardLimit(() => {
        if (controller.signal.aborted) {
          throw new StoryboardClientDisconnectError();
        }
        if (shutdownCoordinator.isDraining()) {
          throw new ServiceShuttingDownError('Server is shutting down; queued video storyboard cancelled.');
        }
        return maintenanceOperationLock.runGeneration(async () => {
          if (controller.signal.aborted) {
            throw new StoryboardClientDisconnectError();
          }
          if (shutdownCoordinator.isDraining()) {
            throw new ServiceShuttingDownError('Server is shutting down; video storyboard cancelled.');
          }
          const validateDuringWork = () => {
            if (controller.signal.aborted) {
              throw new StoryboardClientDisconnectError();
            }
            if (shutdownCoordinator.isDraining()) {
              throw new ServiceShuttingDownError('Server is shutting down; video storyboard cancelled.');
            }
            validate();
          };
          validateDuringWork();
          const warmInsideLock = await withDerivativeOutputRead(primary.output, () =>
            readValidStoryboardStamp(primary.output, primary.version)
          );
          if (warmInsideLock) {
            return warmInsideLock;
          }
          const { absolutePath: sourcePath } = volumeResolver.assertOnlineLocalPathForImage(initial);
          return generateVideoStoryboard({
            sourcePath,
            location: primary,
            sourceRecord: initial,
            signal: controller.signal,
            validate: validateDuringWork
          });
        });
      });

      const newEntry: InflightStoryboardEntry = { promise: work, controller, waiters: 1 };
      let tracked: Promise<VideoStoryboardMetadata>;
      tracked = work.finally(() => {
        allActiveStoryboards.delete(tracked);
        if (storyboards.get(primary.output) === newEntry) {
          storyboards.delete(primary.output);
        }
      });
      tracked.catch(() => undefined);
      newEntry.promise = tracked;
      allActiveStoryboards.add(tracked);
      storyboards.set(primary.output, newEntry);
      entry = newEntry;
    }

    const activeEntry = entry;
    let released = false;
    const release = (aborted: boolean) => {
      if (released) return;
      released = true;
      activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
      if (aborted && activeEntry.waiters === 0) {
        if (storyboards.get(primary.output) === activeEntry) {
          storyboards.delete(primary.output);
        }
        activeEntry.controller.abort(new StoryboardClientDisconnectError());
      }
    };
    const onDisconnect = () => {
      if (!response.writableEnded) release(true);
    };
    if (typeof response.once === 'function') {
      response.once('close', onDisconnect);
    }

    let metadata: VideoStoryboardMetadata;
    try {
      if (request?.aborted || response.destroyed) {
        release(true);
        return;
      }
      metadata = await activeEntry.promise;
    } finally {
      if (typeof response.off === 'function') {
        response.off('close', onDisconnect);
      } else if (typeof response.removeListener === 'function') {
        response.removeListener('close', onDisconnect);
      }
      release(false);
    }

    if (request?.aborted || response.destroyed || response.writableEnded) {
      return;
    }
    validate();
    response.json({
      version: primary.version,
      sheetUrl: `${base}/storyboard-sheet?v=${encodeURIComponent(primary.version)}`,
      ...metadata
    });
  } catch (error) {
    if (response.headersSent || response.destroyed || response.writableEnded || request.aborted || terminated(error)) {
      return;
    }
    applyDerivativeErrorHeaders(response);
    if (error instanceof ServiceShuttingDownError) {
      response.status(error.status).json({ code: error.code, message: error.message });
    } else if (error instanceof InsufficientDiskSpaceError) {
      response.status(error.status).json({ code: error.code, message: error.message });
    } else if (error instanceof VolumeAvailabilityError) {
      response.status(error.status).json(error.toResponseBody());
    } else if (error instanceof StoryboardSkippedError) {
      response.status(error.status).json({ code: error.code, message: error.message });
    } else if (error instanceof ReelPlaybackError) {
      response.status(error.status).json({ code: error.code, message: error.message });
    } else if (error instanceof SourceIndexOutdatedError) {
      response.status(409).json({ code: error.code, message: error.message });
    } else if (
      error &&
      typeof error === 'object' &&
      (('status' in error && error.status === 404) ||
        ('code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code))))
    ) {
      response.status(404).json({ code: 'STORYBOARD_UNAVAILABLE', message: 'Video storyboard not found.' });
    } else {
      sendUnexpectedError(response, error);
    }
  }
}

export async function serveVideoStoryboardSheet(
  request: express.Request,
  response: express.Response,
  id: number,
  identity: VideoPlaybackIdentity = 'gallery-media'
): Promise<void> {
  try {
    const { initial, recheck } = getReelSourceSnapshot(id, identity);
    const candidates = getVideoStoryboardCandidateLocations(initial);
    const matched = candidates.find((candidate) => candidate.version === request.query.v);
    if (!matched) {
      throw stale();
    }

    const served = await withDerivativeOutputRead(matched.output, async () => {
      const metadata = await readValidStoryboardStamp(matched.output, matched.version);
      if (!metadata) return false;
      recheck();
      await sendFile(response, matched.output, 'image/webp', {
        root: appConfig.previewsDir,
        remux: true
      });
      return true;
    });

    if (!served) {
      throw new StoryboardSkippedError('Storyboard image sheet is unavailable.');
    }
  } catch (error) {
    if (response.headersSent || response.destroyed || response.writableEnded || request.aborted || terminated(error)) {
      return;
    }
    applyDerivativeErrorHeaders(response);
    if (error instanceof VolumeAvailabilityError) {
      response.status(error.status).json(error.toResponseBody());
    } else if (error instanceof StoryboardSkippedError) {
      response.status(error.status).json({ code: error.code, message: error.message });
    } else if (error instanceof ReelPlaybackError) {
      response.status(error.status).json({ code: error.code, message: error.message });
    } else if (error instanceof SourceIndexOutdatedError) {
      response.status(409).json({ code: error.code, message: error.message });
    } else {
      sendUnexpectedError(response, error);
    }
  }
}
