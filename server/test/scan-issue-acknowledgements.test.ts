import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX } from '../src/constants/app-setting-keys.js';
import { requestTestApp } from './http-test-utils.js';

describe.sequential('persistent scan issue acknowledgements', () => {
  let tempRoot = '';
  let appConfig: typeof import('../src/config/env.js')['appConfig'];
  let databaseManager: typeof import('../src/db/database.js')['databaseManager'];
  let authService: typeof import('../src/services/auth-service.js')['authService'];
  let scanRunRepository: typeof import('../src/db/repositories.js')['scanRunRepository'];
  let appSettingsRepository: typeof import('../src/db/repositories.js')['appSettingsRepository'];
  let maintenanceRepository: typeof import('../src/db/repositories.js')['maintenanceRepository'];
  let galleryService: typeof import('../src/services/gallery-service.js')['galleryService'];
  let app: express.Application;

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-scan-acks-'));
  });

  async function bootModules(extraEnv: Record<string, string> = {}) {
    databaseManager?.close();
    vi.unstubAllEnvs();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATA_ROOT', path.join(tempRoot, 'data'));
    vi.stubEnv('GALLERY_ROOT', path.join(tempRoot, 'gallery'));
    vi.stubEnv('DB_DIR', path.join(tempRoot, 'db'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(tempRoot, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(tempRoot, 'previews'));
    for (const [key, value] of Object.entries(extraEnv)) {
      vi.stubEnv(key, value);
    }

    vi.resetModules();
    ({ appConfig } = await import('../src/config/env.js'));
    ({ databaseManager } = await import('../src/db/database.js'));
    ({ authService } = await import('../src/services/auth-service.js'));
    ({ scanRunRepository, appSettingsRepository, maintenanceRepository } = await import('../src/db/repositories.js'));
    ({ galleryService } = await import('../src/services/gallery-service.js'));
    app = (await import('../src/app.js')).createApp();

    await Promise.all([
      fs.mkdir(appConfig.galleryRoot, { recursive: true }),
      fs.mkdir(appConfig.dbDir, { recursive: true }),
      fs.mkdir(appConfig.thumbnailsDir, { recursive: true }),
      fs.mkdir(appConfig.previewsDir, { recursive: true })
    ]);
  }

  beforeEach(async () => {
    databaseManager?.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
    await fs.mkdir(tempRoot, { recursive: true });
    await bootModules();
    maintenanceRepository.resetLibraryIndex();
  });

  afterAll(async () => {
    databaseManager?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  function insertScanRun(input: {
    id?: number;
    startedAt: string;
    finishedAt: string | null;
    status: string;
    errorText?: string | null;
    warningCount?: number;
    warningText?: string | null;
  }) {
    const db = databaseManager.connection;
    if (input.id !== undefined) {
      db.prepare(`
        INSERT INTO scan_runs (id, started_at, finished_at, status, scanned_files, new_files, updated_files, removed_files, error_text, warning_count, warning_text)
        VALUES (?, ?, ?, ?, 10, 1, 0, 0, ?, ?, ?)
      `).run(
        input.id,
        input.startedAt,
        input.finishedAt,
        input.status,
        input.errorText ?? null,
        input.warningCount ?? 0,
        input.warningText ?? null
      );
      return scanRunRepository.recentIssues().find((r) => r.id === input.id)
        ?? (db.prepare('SELECT * FROM scan_runs WHERE id = ?').get(input.id) as ReturnType<typeof scanRunRepository.recentIssues>[number]);
    }

    const res = db.prepare(`
      INSERT INTO scan_runs (started_at, finished_at, status, scanned_files, new_files, updated_files, removed_files, error_text, warning_count, warning_text)
      VALUES (?, ?, ?, 10, 1, 0, 0, ?, ?, ?)
    `).run(
      input.startedAt,
      input.finishedAt,
      input.status,
      input.errorText ?? null,
      input.warningCount ?? 0,
      input.warningText ?? null
    );
    return db.prepare('SELECT * FROM scan_runs WHERE id = ?').get(Number(res.lastInsertRowid)) as ReturnType<typeof scanRunRepository.recentIssues>[number];
  }

  it('persists acknowledgements across restarts without mutating scan_runs, surfaces new issues, and clears on index reset', async () => {
    const failedRun = insertScanRun({
      startedAt: '2026-12-01T01:00:00.000Z',
      finishedAt: '2026-12-01T01:00:05.000Z',
      status: 'failed',
      errorText: 'Interrupted by restart'
    });
    const warningRun = insertScanRun({
      startedAt: '2026-12-01T02:00:00.000Z',
      finishedAt: '2026-12-01T02:00:05.000Z',
      status: 'completed',
      warningCount: 2,
      warningText: 'Carousel over 20 items'
    });
    const cleanRun = insertScanRun({
      startedAt: '2026-12-01T03:00:00.000Z',
      finishedAt: '2026-12-01T03:00:05.000Z',
      status: 'completed',
      warningCount: 0
    });
    const runningRun = insertScanRun({
      startedAt: '2026-12-01T04:00:00.000Z',
      finishedAt: null,
      status: 'running'
    });

    expect(scanRunRepository.recentIssues().map((r) => r.id)).toEqual([warningRun.id, failedRun.id]);

    // Mismatched timestamps and clean/running runs are ignored safely.
    scanRunRepository.acknowledgeIssues([
      { id: failedRun.id, started_at: 'wrong', finished_at: failedRun.finished_at! },
      { id: cleanRun.id, started_at: cleanRun.started_at, finished_at: cleanRun.finished_at! },
      { id: runningRun.id, started_at: runningRun.started_at, finished_at: '2026-12-01T04:00:05.000Z' }
    ]);
    expect(scanRunRepository.recentIssues().map((r) => r.id)).toEqual([warningRun.id, failedRun.id]);

    // Acknowledge both issue runs via the HTTP endpoint.
    const ackRes = await requestTestApp(
      app,
      'POST',
      '/api/admin/scan-issues/acknowledge',
      { 'x-foldergram-intent': '1' },
      {
        results: [
          { id: failedRun.id, started_at: failedRun.started_at, finished_at: failedRun.finished_at },
          { id: warningRun.id, started_at: warningRun.started_at, finished_at: warningRun.finished_at }
        ]
      }
    );
    expect(ackRes.status).toBe(200);
    expect(ackRes.body).toEqual({ ok: true, recentIssues: [] });
    expect(appSettingsRepository.get(`${SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX}${failedRun.id}`)).toBeTruthy();

    // Verify scan_runs records themselves are untouched.
    const rawFailed = databaseManager.connection.prepare('SELECT status, error_text FROM scan_runs WHERE id = ?').get(failedRun.id) as {
      status: string;
      error_text: string;
    };
    expect(rawFailed).toEqual({ status: 'failed', error_text: 'Interrupted by restart' });

    // Simulate full server restart (re-open SQLite from disk) — acknowledgements survive!
    await bootModules();
    expect(scanRunRepository.recentIssues()).toEqual([]);
    expect(galleryService.getAdminScanProgress().recentIssues).toEqual([]);

    // A brand-new scan with a new warning immediately surfaces again.
    const newWarningRun = insertScanRun({
      startedAt: '2026-12-02T01:00:00.000Z',
      finishedAt: '2026-12-02T01:00:05.000Z',
      status: 'completed',
      warningCount: 1,
      warningText: 'New structural warning'
    });
    expect(scanRunRepository.recentIssues().map((r) => r.id)).toEqual([newWarningRun.id]);

    // Resetting the library index clears all scan acknowledgement keys.
    maintenanceRepository.resetLibraryIndex();
    expect(appSettingsRepository.get(`${SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX}${failedRun.id}`)).toBeNull();
  });

  it('enforces admin auth, CSRF intent, payload limits, public demo blocking, and viewer redaction', async () => {
    const issue = insertScanRun({
      startedAt: '2026-12-01T01:00:00.000Z',
      finishedAt: '2026-12-01T01:00:05.000Z',
      status: 'completed_with_errors',
      errorText: 'Private host failure'
    });

    // Missing CSRF intent header rejected.
    const missingIntent = await requestTestApp(app, 'POST', '/api/admin/scan-issues/acknowledge', {}, {
      results: [{ id: issue.id, started_at: issue.started_at, finished_at: issue.finished_at }]
    });
    expect(missingIntent.status).toBe(403);

    // Invalid / oversized payloads rejected.
    const emptyPayload = await requestTestApp(
      app,
      'POST',
      '/api/admin/scan-issues/acknowledge',
      { 'x-foldergram-intent': '1' },
      { results: [] }
    );
    expect(emptyPayload.status).toBe(400);

    const oversized = await requestTestApp(
      app,
      'POST',
      '/api/admin/scan-issues/acknowledge',
      { 'x-foldergram-intent': '1' },
      {
        results: Array.from({ length: 11 }, (_, idx) => ({
          id: idx + 1,
          started_at: '2026-12-01T01:00:00.000Z',
          finished_at: '2026-12-01T01:00:05.000Z'
        }))
      }
    );
    expect(oversized.status).toBe(400);

    // Viewer endpoints never leak recentIssues.
    const statusRes = await requestTestApp(app, 'GET', '/api/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.scan.recentIssues).toBeUndefined();
    const progressRes = await requestTestApp(app, 'GET', '/api/scan-progress');
    expect(progressRes.status).toBe(200);
    expect(progressRes.body.recentIssues).toBeUndefined();

    // Auth enabled: anonymous & viewer are rejected; admin succeeds.
    authService.setAdminPassword('admin-secret-pass');
    authService.setViewerAccess('password', 'viewer-secret-pass');

    const anonRes = await requestTestApp(
      app,
      'POST',
      '/api/admin/scan-issues/acknowledge',
      { 'x-foldergram-intent': '1' },
      { results: [{ id: issue.id, started_at: issue.started_at, finished_at: issue.finished_at }] }
    );
    expect(anonRes.status).toBe(401);

    const viewerLogin = await requestTestApp(
      app,
      'POST',
      '/api/auth/login',
      { 'x-foldergram-intent': '1' },
      { password: 'viewer-secret-pass' }
    );
    const viewerCookie = viewerLogin.headers.get('set-cookie')?.split(';')[0] ?? '';
    const viewerRes = await requestTestApp(
      app,
      'POST',
      '/api/admin/scan-issues/acknowledge',
      { 'x-foldergram-intent': '1', cookie: viewerCookie },
      { results: [{ id: issue.id, started_at: issue.started_at, finished_at: issue.finished_at }] }
    );
    expect(viewerRes.status).toBe(403);

    // Public demo mode blocks acknowledgement mutations.
    await bootModules({ PUBLIC_DEMO_MODE: 'true' });
    const demoRes = await requestTestApp(
      app,
      'POST',
      '/api/admin/scan-issues/acknowledge',
      { 'x-foldergram-intent': '1' },
      { results: [{ id: issue.id, started_at: issue.started_at, finished_at: issue.finished_at }] }
    );
    expect(demoRes.status).toBe(403);
  });
});
