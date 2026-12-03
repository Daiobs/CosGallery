import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ScanOperationSnapshot } from '../src/services/scan-operation.js';
import { requestTestApp } from './http-test-utils.js';

const OPERATION_UUID = 'a5a784a8-63e4-44a7-9647-233ed410c317';

describe.sequential('admin rescan options & cancel-only scan-operation routes', () => {
  let tempRoot = '';
  let databaseManager: typeof import('../src/db/database.js')['databaseManager'];
  let scannerService: typeof import('../src/services/scanner-service.js')['scannerService'];
  let ScanBusyError: typeof import('../src/services/scanner-service.js')['ScanBusyError'];
  let ScanControlError: typeof import('../src/services/scan-operation.js')['ScanControlError'];
  let watcherService: typeof import('../src/services/watcher-service.js')['watcherService'];
  let app: express.Application;

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-rescan-opts-'));
  });

  beforeEach(async () => {
    databaseManager?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(tempRoot, { recursive: true, force: true });
    await fs.mkdir(tempRoot, { recursive: true });

    const dataRoot = path.join(tempRoot, 'data');
    const galleryRoot = path.join(tempRoot, 'gallery');
    const dbDir = path.join(dataRoot, 'db');
    const thumbnailsDir = path.join(dataRoot, 'thumbnails');
    const previewsDir = path.join(dataRoot, 'previews');
    await Promise.all([
      fs.mkdir(galleryRoot, { recursive: true }),
      fs.mkdir(dbDir, { recursive: true }),
      fs.mkdir(thumbnailsDir, { recursive: true }),
      fs.mkdir(previewsDir, { recursive: true })
    ]);

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    vi.stubEnv('DATA_ROOT', dataRoot);
    vi.stubEnv('GALLERY_ROOT', galleryRoot);
    vi.stubEnv('DB_DIR', dbDir);
    vi.stubEnv('THUMBNAILS_DIR', thumbnailsDir);
    vi.stubEnv('PREVIEWS_DIR', previewsDir);

    vi.resetModules();
    ({ databaseManager } = await import('../src/db/database.js'));
    ({ scannerService, ScanBusyError } = await import('../src/services/scanner-service.js'));
    ({ ScanControlError } = await import('../src/services/scan-operation.js'));
    ({ watcherService } = await import('../src/services/watcher-service.js'));
    const { storageService } = await import('../src/services/storage-service.js');
    storageService.refreshAvailability();
    app = (await import('../src/app.js')).createApp();
  });

  afterAll(async () => {
    databaseManager?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  const adminHeaders = { 'x-foldergram-intent': '1' };

  it('defaults repairUnchangedDerivatives to true for absent, empty, and explicit true bodies and forwards false + confirmMissingDigest', async () => {
    const scanSpy = vi.spyOn(scannerService, 'scanAllAndRefreshCatalog').mockResolvedValue({
      lastScan: {
        id: 1,
        started_at: '2026-12-03T08:00:00.000Z',
        finished_at: '2026-12-03T08:00:01.000Z',
        status: 'completed',
        scanned_files: 3,
        new_files: 0,
        updated_files: 0,
        removed_files: 0,
        error_text: null,
        warning_count: 0,
        warning_text: null
      },
      archiveCatalog: null
    });
    const watcherStartSpy = vi.spyOn(watcherService, 'start').mockResolvedValue();

    // No body -> repairUnchangedDerivatives: true
    const res1 = await requestTestApp(app, 'POST', '/api/admin/rescan', adminHeaders);
    expect(res1.status).toBe(200);
    expect(scanSpy).toHaveBeenNthCalledWith(1, 'manual', {
      confirmMissingDigest: undefined,
      repairUnchangedDerivatives: true,
      rejectIfBusy: true
    });

    // Empty object {} -> repairUnchangedDerivatives: true
    const res2 = await requestTestApp(app, 'POST', '/api/admin/rescan', adminHeaders, {});
    expect(res2.status).toBe(200);
    expect(scanSpy).toHaveBeenNthCalledWith(2, 'manual', {
      confirmMissingDigest: undefined,
      repairUnchangedDerivatives: true,
      rejectIfBusy: true
    });

    // { repairDerivatives: false, confirmMissingDigest } -> repairUnchangedDerivatives: false
    const digest = 'a'.repeat(64);
    const res3 = await requestTestApp(app, 'POST', '/api/admin/rescan', adminHeaders, {
      repairDerivatives: false,
      confirmMissingDigest: digest
    });
    expect(res3.status).toBe(200);
    expect(scanSpy).toHaveBeenNthCalledWith(3, 'manual', {
      confirmMissingDigest: digest,
      repairUnchangedDerivatives: false,
      rejectIfBusy: true
    });
    expect(watcherStartSpy).toHaveBeenCalledTimes(3);
  });

  it('rejects malformed POST /api/admin/rescan bodies with HTTP 400 without starting a scan', async () => {
    const scanSpy = vi.spyOn(scannerService, 'scanAllAndRefreshCatalog');

    for (const invalidBody of ['false', null, [], { repairDerivatives: 'false' }]) {
      const response = await requestTestApp(app, 'POST', '/api/admin/rescan', adminHeaders, invalidBody);
      expect(response.status).toBe(400);
    }

    expect(scanSpy).not.toHaveBeenCalled();
  });

  it('returns cancelled: true with archiveCatalog: null and does NOT start watcher when rescan is cancelled', async () => {
    const cancelledScan = {
      id: 9,
      started_at: '2026-12-03T08:00:00.000Z',
      finished_at: '2026-12-03T08:00:02.000Z',
      status: 'cancelled',
      scanned_files: 2,
      new_files: 0,
      updated_files: 0,
      removed_files: 0,
      error_text: null,
      warning_count: 0,
      warning_text: null
    };
    vi.spyOn(scannerService, 'scanAllAndRefreshCatalog').mockResolvedValueOnce({
      lastScan: cancelledScan,
      archiveCatalog: null
    });
    const watcherStartSpy = vi.spyOn(watcherService, 'start').mockResolvedValue();

    const response = await requestTestApp(app, 'POST', '/api/admin/rescan', adminHeaders, { repairDerivatives: false });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      ok: true,
      cancelled: true,
      lastScan: cancelledScan,
      archiveCatalog: null
    });
    expect(watcherStartSpy).not.toHaveBeenCalled();
  });

  it('returns HTTP 429 on ScanBusyError', async () => {
    vi.spyOn(scannerService, 'scanAllAndRefreshCatalog').mockRejectedValueOnce(new ScanBusyError('A library scan is already running.'));

    const response = await requestTestApp(app, 'POST', '/api/admin/rescan', adminHeaders);
    expect(response.status).toBe(429);
    expect(response.body).toEqual({ message: 'A library scan is already running.' });
  });

  it('enforces CANCEL-ONLY on POST /api/admin/scan-operations/:id/:action (rejects pause/resume with 400, maps conflict to 409)', async () => {
    const cancellingSnapshot: ScanOperationSnapshot = {
      id: OPERATION_UUID,
      state: 'cancelling',
      controls: []
    };
    const controlSpy = vi.spyOn(scannerService, 'controlOperation').mockReturnValueOnce(cancellingSnapshot);

    // Valid cancel succeeds with 200
    const okRes = await requestTestApp(app, 'POST', `/api/admin/scan-operations/${OPERATION_UUID}/cancel`, adminHeaders);
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({ ok: true, operation: cancellingSnapshot });
    expect(controlSpy).toHaveBeenCalledWith(OPERATION_UUID, 'cancel');

    // RED LINE 1: pause and resume MUST be rejected with HTTP 400 without reaching scannerService
    for (const forbiddenAction of ['pause', 'resume', 'stop']) {
      const badActionRes = await requestTestApp(
        app,
        'POST',
        `/api/admin/scan-operations/${OPERATION_UUID}/${forbiddenAction}`,
        adminHeaders
      );
      expect(badActionRes.status).toBe(400);
    }

    // Non-UUID id rejected with HTTP 400
    const badIdRes = await requestTestApp(app, 'POST', '/api/admin/scan-operations/not-a-uuid/cancel', adminHeaders);
    expect(badIdRes.status).toBe(400);
    expect(controlSpy).toHaveBeenCalledTimes(1);

    // ScanControlError maps to HTTP 409
    controlSpy.mockImplementationOnce(() => {
      throw new ScanControlError('Cancellation is unavailable during this stage.');
    });
    const conflictRes = await requestTestApp(app, 'POST', `/api/admin/scan-operations/${OPERATION_UUID}/cancel`, adminHeaders);
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body).toMatchObject({ code: 'SCAN_CONTROL_CONFLICT' });
  });

  it('strips operation.id and forces controls: [] on viewer /api/scan-progress while preserving them on /api/admin/scan-progress', async () => {
    const fullSnapshot = {
      ...scannerService.getProgress(),
      isScanning: true,
      scanReason: 'manual' as const,
      phase: 'derivatives' as const,
      currentFile: 'creator/work/secret.jpg',
      operation: {
        id: OPERATION_UUID,
        state: 'running' as const,
        controls: ['cancel' as const]
      }
    };
    vi.spyOn(scannerService, 'getProgress').mockReturnValue(fullSnapshot);

    const viewerRes = await requestTestApp(app, 'GET', '/api/scan-progress');
    expect(viewerRes.status).toBe(200);
    expect(viewerRes.body.currentFile).toBeNull();
    expect(viewerRes.body.operation).toEqual({ state: 'running', controls: [] });
    expect('id' in viewerRes.body.operation).toBe(false);

    const adminRes = await requestTestApp(app, 'GET', '/api/admin/scan-progress');
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.currentFile).toBe('creator/work/secret.jpg');
    expect(adminRes.body.operation).toEqual({ id: OPERATION_UUID, state: 'running', controls: ['cancel'] });
  });
});
