import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logout } from '../api/gallery';
import { useAuthStore } from '../stores/auth';
import { mediaItem } from '../../test/work-gallery-fixtures';
import {
  clearAuthenticatedWorkReadingProgress,
  getWorkReadingProgress,
  readingProgressStorageKey,
  removeWorkReadingProgress,
  resolveReadingProgressRole,
  resolveResumeTargetIndex,
  saveWorkReadingProgress,
  WORK_READING_PROGRESS_MAX_ENTRIES
} from './work-reading-progress';

vi.mock('../api/gallery', () => ({
  changePasswordProtection: vi.fn(),
  disablePasswordProtection: vi.fn(),
  enablePasswordProtection: vi.fn(),
  fetchAuthStatus: vi.fn(),
  loginWithPassword: vi.fn(),
  unlockAdmin: vi.fn(),
  updateViewerAccess: vi.fn(),
  logout: vi.fn()
}));

describe('work-reading-progress', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
    vi.clearAllMocks();
  });

  it('isolates progress namespaces across admin, viewer, and anonymous roles', () => {
    saveWorkReadingProgress('admin', 101, { imageId: 710, position: 10, updatedAt: 1000 });
    saveWorkReadingProgress('viewer', 101, { imageId: 720, position: 20, updatedAt: 2000 });

    expect(getWorkReadingProgress('anonymous', 101)).toBeNull();
    expect(getWorkReadingProgress('admin', 101)).toEqual({ imageId: 710, position: 10, updatedAt: 1000 });
    expect(getWorkReadingProgress('viewer', 101)).toEqual({ imageId: 720, position: 20, updatedAt: 2000 });

    expect(
      resolveReadingProgressRole({ enabled: true, authenticated: false, role: 'admin' })
    ).toBe('anonymous');
    expect(
      resolveReadingProgressRole({ enabled: true, authenticated: true, role: 'viewer' })
    ).toBe('viewer');
    expect(
      resolveReadingProgressRole({ enabled: false, authenticated: true, role: 'admin' })
    ).toBe('admin');
  });

  it.each(['denied', 'invalid JSON', 'wrong shape'])('preserves unreadable progress on %s instead of replacing the role history', mode => {
    const key = readingProgressStorageKey('admin');
    const existing = mode === 'invalid JSON' ? '{' : mode === 'wrong shape' ? '[]'
      : JSON.stringify({ 101: { imageId: 710, position: 10, updatedAt: 1000 } });
    localStorage.setItem(key, existing);
    const get = Storage.prototype.getItem;
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, name) {
      if (mode === 'denied' && name === key) throw new DOMException('denied', 'SecurityError');
      return get.call(this, name);
    });
    try {
      expect(getWorkReadingProgress('admin', 101)).toBeNull();
      expect(saveWorkReadingProgress('admin', 102, { imageId: 711, position: 2 })).toBe(false);
      expect(removeWorkReadingProgress('admin', 101)).toBe(false);
      expect(get.call(localStorage, key)).toBe(existing);
      expect(saveWorkReadingProgress('viewer', 102, { imageId: 711, position: 2 })).toBe(true);
    } finally {
      read.mockRestore();
    }
    if (mode === 'denied') {
      expect(saveWorkReadingProgress('admin', 102, { imageId: 711, position: 2 })).toBe(true);
      expect(getWorkReadingProgress('admin', 101)?.position).toBe(10);
    }
    clearAuthenticatedWorkReadingProgress();
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('enforces bounded LRU eviction at 200 entries', () => {
    for (let i = 1; i <= WORK_READING_PROGRESS_MAX_ENTRIES + 5; i += 1) {
      saveWorkReadingProgress('admin', i, {
        imageId: 1000 + i,
        position: 5,
        updatedAt: i * 1000
      });
    }

    const stored = JSON.parse(
      window.localStorage.getItem(readingProgressStorageKey('admin')) ?? '{}'
    ) as Record<string, unknown>;
    expect(Object.keys(stored)).toHaveLength(WORK_READING_PROGRESS_MAX_ENTRIES);
    expect(getWorkReadingProgress('admin', 1)).toBeNull();
    expect(getWorkReadingProgress('admin', 5)).toBeNull();
    expect(getWorkReadingProgress('admin', 6)?.position).toBe(5);
    expect(getWorkReadingProgress('admin', WORK_READING_PROGRESS_MAX_ENTRIES + 5)?.position).toBe(5);
  });

  it('preserves authenticated progress on 401 session expiry while hiding it from anonymous, and clears only on explicit logout', async () => {
    const authStore = useAuthStore();
    authStore.$patch({
      enabled: true,
      authenticated: true,
      role: 'admin',
      accessMode: 'public'
    });

    saveWorkReadingProgress('admin', 202, { imageId: 805, position: 18, updatedAt: 5000 });
    saveWorkReadingProgress('viewer', 203, { imageId: 806, position: 7, updatedAt: 6000 });
    saveWorkReadingProgress('anonymous', 204, { imageId: 807, position: 3, updatedAt: 7000 });

    // Natural 401 expiry drops role to anonymous (hiding admin progress) without deleting storage.
    authStore.handleUnauthorized();
    expect(resolveReadingProgressRole(authStore)).toBe('anonymous');
    expect(getWorkReadingProgress(resolveReadingProgressRole(authStore), 202)).toBeNull();
    expect(getWorkReadingProgress('admin', 202)).toEqual({ imageId: 805, position: 18, updatedAt: 5000 });

    // Re-authenticating restores access to the saved admin progress.
    authStore.$patch({ enabled: true, authenticated: true, role: 'admin' });
    expect(getWorkReadingProgress(resolveReadingProgressRole(authStore), 202)?.position).toBe(18);

    // Explicit sign-out clears authenticated namespaces (admin & viewer) and preserves anonymous.
    vi.mocked(logout).mockResolvedValueOnce({
      auth: {
        enabled: true,
        authenticated: false,
        role: 'anonymous',
        accessMode: 'public',
        likesMode: 'local',
        defaultLocale: null,
        capabilities: authStore.capabilities
      }
    });
    await authStore.logout();

    expect(getWorkReadingProgress('admin', 202)).toBeNull();
    expect(getWorkReadingProgress('viewer', 203)).toBeNull();
    expect(getWorkReadingProgress('anonymous', 204)?.position).toBe(3);

    removeWorkReadingProgress('anonymous', 204);
    expect(getWorkReadingProgress('anonymous', 204)).toBeNull();

    // Direct helper smoke check
    saveWorkReadingProgress('admin', 300, { imageId: 901, position: 4 });
    clearAuthenticatedWorkReadingProgress();
    expect(getWorkReadingProgress('admin', 300)).toBeNull();
  });

  it('resolves exact imageId when present and falls back to clamped position when deleted', () => {
    const items = [
      { ...mediaItem(1, 'image'), imageId: 501 },
      { ...mediaItem(2, 'image'), imageId: 502 },
      { ...mediaItem(3, 'image'), imageId: 503 },
      { ...mediaItem(4, 'image'), imageId: 504 }
    ];

    expect(resolveResumeTargetIndex(items, { imageId: 503, position: 2, updatedAt: 1 })).toBe(2);
    expect(resolveResumeTargetIndex(items, { imageId: 999, position: 3, updatedAt: 1 })).toBe(2);
    expect(resolveResumeTargetIndex(items, { imageId: 999, position: 99, updatedAt: 1 })).toBe(3);
  });
});
