import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

describe.sequential('media response headers', () => {
  let tempRoot = '';
  let authService: typeof import('../src/services/auth-service.js')['authService'];
  let applyOriginalMediaHeaders: typeof import('../src/utils/media-response.js')['applyOriginalMediaHeaders'];

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-media-response-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATA_ROOT', path.join(tempRoot, 'data'));
    vi.stubEnv('GALLERY_ROOT', path.join(tempRoot, 'gallery'));
    vi.stubEnv('DB_DIR', path.join(tempRoot, 'db'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(tempRoot, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(tempRoot, 'previews'));
  });

  beforeEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
    await fs.mkdir(tempRoot, { recursive: true });
    vi.resetModules();
    ({ authService } = await import('../src/services/auth-service.js'));
    ({ applyOriginalMediaHeaders } = await import('../src/utils/media-response.js'));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  function createMockResponse() {
    const headers = new Map<string, string>();
    return {
      headers,
      response: {
        setHeader(name: string, value: string) {
          headers.set(name.toLowerCase(), value);
        },
        removeHeader(name: string) {
          headers.delete(name.toLowerCase());
        }
      } as unknown as express.Response
    };
  }

  it('marks originals public, no-cache without Vary: Cookie when auth is disabled', () => {
    const { headers, response } = createMockResponse();
    headers.set('pragma', 'no-cache');
    applyOriginalMediaHeaders(response);
    expect(headers.get('cache-control')).toBe('public, no-cache');
    expect(headers.has('vary')).toBe(false);
    expect(headers.has('pragma')).toBe(false);
  });

  it('marks originals private, no-cache with Vary: Cookie when auth is enabled', () => {
    authService.setAdminPassword('admin-secret-password');
    const { headers, response } = createMockResponse();
    applyOriginalMediaHeaders(response);
    expect(headers.get('cache-control')).toBe('private, no-cache');
    expect(headers.get('vary')).toBe('Cookie');
  });
});
