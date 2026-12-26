import type { AuthRole, PostMediaItem } from '../types/api';
import { getMediaIndexById } from './work-gallery';

export type ReadingProgressRole = 'admin' | 'viewer' | 'anonymous';

export interface WorkReadingProgressEntry {
  imageId: number;
  position: number;
  updatedAt: number;
}

export const WORK_READING_PROGRESS_MAX_ENTRIES = 200;

const STORAGE_KEY_PREFIX = 'foldergram-work-reading-progress:v1:';

export function readingProgressStorageKey(role: ReadingProgressRole): string {
  return `${STORAGE_KEY_PREFIX}${role}`;
}

export function resolveReadingProgressRole(auth: {
  enabled: boolean;
  authenticated: boolean;
  role: AuthRole;
}): ReadingProgressRole {
  if (!auth.enabled) {
    return 'admin';
  }
  if (!auth.authenticated) {
    return 'anonymous';
  }
  if (auth.role === 'admin' || auth.role === 'viewer') {
    return auth.role;
  }
  return 'anonymous';
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

// Only a missing key is safe to initialize. A failed read must not authorize
// replacing all other bookmarks on the next automatic save.
function readRoleMap(role: ReadingProgressRole): Record<string, WorkReadingProgressEntry> | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(readingProgressStorageKey(role));
    if (raw === null) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const result: Record<string, WorkReadingProgressEntry> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!/^\d+$/.test(key) || !value || typeof value !== 'object') continue;
      const record = value as Partial<WorkReadingProgressEntry>;
      if (!isPositiveInt(record.imageId) || !isPositiveInt(record.position)) continue;
      const updatedAt =
        typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) && record.updatedAt > 0
          ? record.updatedAt
          : 0;
      result[key] = {
        imageId: record.imageId,
        position: record.position,
        updatedAt
      };
    }
    return result;
  } catch {
    return null;
  }
}

function writeRoleMap(role: ReadingProgressRole, map: Record<string, WorkReadingProgressEntry>): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const entries = Object.entries(map);
    if (entries.length === 0) {
      window.localStorage.removeItem(readingProgressStorageKey(role));
      return true;
    }
    if (entries.length > WORK_READING_PROGRESS_MAX_ENTRIES) {
      entries.sort((left, right) => right[1].updatedAt - left[1].updatedAt);
      const bounded = Object.fromEntries(entries.slice(0, WORK_READING_PROGRESS_MAX_ENTRIES));
      window.localStorage.setItem(readingProgressStorageKey(role), JSON.stringify(bounded));
      return true;
    }
    window.localStorage.setItem(readingProgressStorageKey(role), JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

export function getWorkReadingProgress(
  role: ReadingProgressRole,
  postId: number
): WorkReadingProgressEntry | null {
  if (!isPositiveInt(postId)) return null;
  const map = readRoleMap(role);
  return map?.[String(postId)] ?? null;
}

export function saveWorkReadingProgress(
  role: ReadingProgressRole,
  postId: number,
  entry: { imageId: number; position: number; updatedAt?: number }
): boolean {
  if (!isPositiveInt(postId) || !isPositiveInt(entry.imageId) || !isPositiveInt(entry.position)) {
    return false;
  }
  const map = readRoleMap(role);
  if (!map) return false;
  map[String(postId)] = {
    imageId: entry.imageId,
    position: entry.position,
    updatedAt:
      typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) && entry.updatedAt > 0
        ? entry.updatedAt
        : Date.now()
  };
  return writeRoleMap(role, map);
}

export function removeWorkReadingProgress(role: ReadingProgressRole, postId: number): boolean {
  if (!isPositiveInt(postId)) return false;
  const map = readRoleMap(role);
  if (!map) return false;
  if (!(String(postId) in map)) return true;
  delete map[String(postId)];
  return writeRoleMap(role, map);
}

/**
 * Called only on explicit user sign-out (not on natural 401 session expiry),
 * clearing authenticated role namespaces while leaving anonymous storage untouched.
 */
export function clearAuthenticatedWorkReadingProgress(): void {
  if (typeof window === 'undefined') return;
  for (const role of ['admin', 'viewer'] as const) {
    try {
      window.localStorage.removeItem(readingProgressStorageKey(role));
    } catch {
      // Ignore storage access failures in restricted environments.
    }
  }
}

export function resolveResumeTargetIndex(
  items: readonly PostMediaItem[],
  saved: WorkReadingProgressEntry
): number {
  if (items.length === 0) return 0;
  const exactIndex = getMediaIndexById(items).get(saved.imageId);
  if (exactIndex !== undefined) {
    return exactIndex;
  }
  return Math.max(0, Math.min(saved.position, items.length) - 1);
}
