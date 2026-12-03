import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  APP_ACCENT_COLOR_SETTING_KEY,
  APP_DEFAULT_THEME_SETTING_KEY
} from '../src/constants/app-setting-keys.js';
import { ACCENT_COLORS } from '../src/types/accent-color.js';
import { THEME_MODES } from '../src/services/appearance-service.js';
import { requestTestApp } from './http-test-utils.js';

describe.sequential('instance appearance settings', () => {
  let root: string;
  let app: express.Application;
  let database: typeof import('../src/db/database.js')['databaseManager'];
  let settings: typeof import('../src/db/repositories.js')['appSettingsRepository'];
  let auth: typeof import('../src/services/auth-service.js')['authService'];
  let admin: Record<string, string>;
  let viewer: Record<string, string>;

  const readRoute = '/api/appearance';
  const writeRoute = '/api/admin/settings/appearance';
  const snapshot = () => database.connection.prepare('SELECT key, value FROM app_settings ORDER BY key').all();

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'appearance-settings-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    for (const name of ['DATA_ROOT', 'GALLERY_ROOT', 'DB_DIR', 'THUMBNAILS_DIR', 'PREVIEWS_DIR']) {
      const dir = path.join(root, name);
      await fs.mkdir(dir);
      vi.stubEnv(name, dir);
    }
    vi.resetModules();
    database = (await import('../src/db/database.js')).databaseManager;
    settings = (await import('../src/db/repositories.js')).appSettingsRepository;
    app = (await import('../src/app.js')).createApp();
    auth = (await import('../src/services/auth-service.js')).authService;
    auth.setAdminPassword('isolated-appearance-admin-password');
    auth.setViewerAccess('off');

    const session = (role: 'admin' | 'viewer') => {
      let cookie = '';
      auth.setAuthenticatedSession(
        {
          cookie(name: string, value: string) {
            cookie = `${name}=${value}`;
          }
        } as express.Response,
        {
          secure: false,
          get() {
            return undefined;
          }
        } as unknown as express.Request,
        role
      );
      return { cookie, 'x-foldergram-intent': '1' };
    };

    admin = session('admin');
    viewer = session('viewer');
  });

  beforeEach(() => {
    database.connection
      .prepare('DELETE FROM app_settings WHERE key IN (?, ?)')
      .run(APP_DEFAULT_THEME_SETTING_KEY, APP_ACCENT_COLOR_SETTING_KEY);
  });

  afterAll(async () => {
    database?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('exposes public default system/purple before login without writing or repairing app_settings', async () => {
    for (const [theme, accent] of [
      [null, null],
      ['invalid', 'obsolete'],
      ['DARK', '#ff0000'],
      ['', '']
    ] as const) {
      if (theme !== null) settings.set(APP_DEFAULT_THEME_SETTING_KEY, theme);
      if (accent !== null) settings.set(APP_ACCENT_COLOR_SETTING_KEY, accent);
      const before = snapshot();
      const response = await requestTestApp(app, 'GET', readRoute);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(response.body).toEqual({ theme: 'system', accent: 'purple' });
      expect(snapshot()).toEqual(before);
    }
  });

  it('persists every valid theme and CosGallery accent across database reopen and keeps status in sync', async () => {
    for (const theme of THEME_MODES) {
      for (const accent of ACCENT_COLORS) {
        const saved = await requestTestApp(app, 'PUT', writeRoute, admin, { theme, accent });
        expect(saved.status).toBe(200);
        expect(saved.body).toEqual({ theme, accent });
      }
    }

    const finalSaved = await requestTestApp(app, 'PUT', writeRoute, admin, { theme: 'dark', accent: 'teal' });
    expect(finalSaved.status).toBe(200);
    expect(finalSaved.body).toEqual({ theme: 'dark', accent: 'teal' });

    database.close();

    expect(settings.get(APP_DEFAULT_THEME_SETTING_KEY)).toBe('dark');
    expect(settings.get(APP_ACCENT_COLOR_SETTING_KEY)).toBe('teal');

    const publicRead = await requestTestApp(app, 'GET', readRoute);
    expect(publicRead.status).toBe(200);
    expect(publicRead.body).toEqual({ theme: 'dark', accent: 'teal' });

    const adminStats = await requestTestApp(app, 'GET', '/api/admin/stats', admin);
    expect(adminStats.status).toBe(200);
    expect(adminStats.body.preferences.accentColor).toBe('teal');
  });

  it('rejects malformed, invalid, or extra fields without modifying stored appearance', async () => {
    settings.set(APP_DEFAULT_THEME_SETTING_KEY, 'light');
    settings.set(APP_ACCENT_COLOR_SETTING_KEY, 'rose');
    const before = snapshot();

    for (const body of [
      {},
      { theme: 'dark' },
      { accent: 'blue' },
      { theme: 'invalid', accent: 'purple' },
      { theme: 'light', accent: 'orange' },
      { theme: 'light', accent: 'url(evil)' },
      { theme: 'dark', accent: 'blue', css: 'anything' }
    ]) {
      const response = await requestTestApp(app, 'PUT', writeRoute, admin, body);
      expect(response.status).toBe(400);
      expect(snapshot()).toEqual(before);
    }
  });

  it('protects writes from anonymous, viewer, missing-intent and cross-origin requests', async () => {
    settings.set(APP_DEFAULT_THEME_SETTING_KEY, 'system');
    settings.set(APP_ACCENT_COLOR_SETTING_KEY, 'purple');
    const before = snapshot();

    for (const [headers, status] of [
      [{ 'x-foldergram-intent': '1' }, 401],
      [viewer, 403],
      [{ cookie: admin.cookie }, 403],
      [{ ...admin, origin: 'https://untrusted.invalid' }, 403]
    ] as Array<[Record<string, string>, number]>) {
      const response = await requestTestApp(app, 'PUT', writeRoute, headers, { theme: 'dark', accent: 'amber' });
      expect(response.status).toBe(status);
      expect(snapshot()).toEqual(before);
    }
  });
});
