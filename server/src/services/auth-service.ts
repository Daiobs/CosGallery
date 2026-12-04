import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

import type express from 'express';

import {
  APP_DEFAULT_LOCALE_SETTING_KEY,
  AUTH_PASSWORD_HASH_SETTING_KEY,
  AUTH_PASSWORD_SALT_SETTING_KEY,
  AUTH_SESSION_SECRET_SETTING_KEY,
  AUTH_SESSION_VERSION_SETTING_KEY,
  AUTH_STATE_SETTING_KEY,
  AUTH_VIEWER_ACCESS_MODE_SETTING_KEY,
  AUTH_VIEWER_PASSWORD_HASH_SETTING_KEY,
  AUTH_VIEWER_PASSWORD_SALT_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { databaseManager } from '../db/database.js';
import { resolvePersistenceMode } from '../db/database-open-guard.js';
import { appSettingsRepository } from '../db/repositories.js';
import { storageService } from './storage-service.js';

export type AuthRole = 'admin' | 'viewer' | 'anonymous';
export type SessionRole = Exclude<AuthRole, 'anonymous'>;
export type ViewerAccessMode = 'off' | 'password' | 'public';
export type LikesMode = 'shared' | 'local';
export type AuthIntegrityState = 'uninitialized' | 'disabled' | 'enabled' | 'corrupt';
type SupportedLocale = 'en' | 'es' | 'zh';

export const AUTH_CONFIG_CORRUPT_CODE = 'AUTH_CONFIG_CORRUPT';
export const AUTH_CONFIG_CORRUPT_MESSAGE =
  'Authentication configuration is invalid or corrupted. Access is blocked until repaired.';

export class AuthConfigCorruptError extends Error {
  readonly status = 503;
  readonly code = AUTH_CONFIG_CORRUPT_CODE;

  constructor(message = AUTH_CONFIG_CORRUPT_MESSAGE) {
    super(message);
    this.name = 'AuthConfigCorruptError';
  }
}

export interface AuthCapabilities {
  canManageLibrary: boolean;
  canDeleteMedia: boolean;
  canAccessSettings: boolean;
  canUseSharedLikes: boolean;
  canUseLocalFavorites: boolean;
  canUseSharedCollections: boolean;
  canUseLocalCollections: boolean;
}

interface AuthConfigSnapshot {
  state: AuthIntegrityState;
  enabled: boolean;
  adminPasswordHash: Buffer | null;
  adminPasswordSalt: Buffer | null;
  viewerPasswordHash: Buffer | null;
  viewerPasswordSalt: Buffer | null;
  sessionSecret: Buffer | null;
  sessionVersion: number;
  viewerAccessMode: ViewerAccessMode;
}

interface SessionPayload {
  exp: number;
  role: SessionRole;
  sv: number;
}

export interface AuthStatus {
  enabled: boolean;
  authState: AuthIntegrityState;
  authenticated: boolean;
  role: AuthRole;
  accessMode: ViewerAccessMode;
  likesMode: LikesMode;
  defaultLocale: SupportedLocale | null;
  capabilities: AuthCapabilities;
}

export const AUTH_SESSION_COOKIE_NAME = 'foldergram_session';
export const AUTH_PASSWORD_MIN_LENGTH = 8;
export const AUTH_PASSWORD_MAX_LENGTH = 256;
const PASSWORD_HASH_LENGTH = 64;
const PASSWORD_SALT_LENGTH = 16;
const SESSION_SECRET_MIN_LENGTH = 32;
const SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
const SUPPORTED_LOCALES = ['en', 'es', 'zh'] as const;
const CANONICAL_BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const STRICT_POSITIVE_INT_RE = /^[1-9]\d*$/;

const CORRUPT_SNAPSHOT: AuthConfigSnapshot = {
  state: 'corrupt',
  enabled: false,
  adminPasswordHash: null,
  adminPasswordSalt: null,
  viewerPasswordHash: null,
  viewerPasswordSalt: null,
  sessionSecret: null,
  sessionVersion: 0,
  viewerAccessMode: 'off'
};

function parseSupportedLocale(value: string | null): SupportedLocale | null {
  if (!value) {
    return null;
  }

  return (SUPPORTED_LOCALES as readonly string[]).includes(value) ? (value as SupportedLocale) : null;
}

function isDatabaseBlocked(): boolean {
  try {
    if (typeof storageService.getState !== 'function') {
      return false;
    }
    return resolvePersistenceMode(storageService.getState()) === 'blocked';
  } catch {
    return true;
  }
}

function getDefaultLocale(): SupportedLocale | null {
  if (isDatabaseBlocked()) {
    return null;
  }
  try {
    return parseSupportedLocale(appSettingsRepository.get(APP_DEFAULT_LOCALE_SETTING_KEY));
  } catch {
    return null;
  }
}

function decodeStrictBase64Url(
  value: string | null,
  constraints: { exactBytes?: number; minBytes?: number }
): Buffer | null {
  if (value === null || value.length === 0 || !CANONICAL_BASE64URL_RE.test(value)) {
    return null;
  }

  try {
    const buffer = Buffer.from(value, 'base64url');
    if (buffer.toString('base64url') !== value) {
      return null;
    }
    if (constraints.exactBytes !== undefined && buffer.length !== constraints.exactBytes) {
      return null;
    }
    if (constraints.minBytes !== undefined && buffer.length < constraints.minBytes) {
      return null;
    }
    return buffer;
  } catch {
    return null;
  }
}

function parseStrictSessionVersion(value: string | null): number | null {
  if (value === null || !STRICT_POSITIVE_INT_RE.test(value)) {
    return null;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

function createCapabilities(role: AuthRole): AuthCapabilities {
  if (role === 'admin') {
    return {
      canManageLibrary: true,
      canDeleteMedia: true,
      canAccessSettings: true,
      canUseSharedLikes: true,
      canUseLocalFavorites: false,
      canUseSharedCollections: true,
      canUseLocalCollections: false
    };
  }

  if (role === 'viewer') {
    return {
      canManageLibrary: false,
      canDeleteMedia: false,
      canAccessSettings: false,
      canUseSharedLikes: true,
      canUseLocalFavorites: false,
      canUseSharedCollections: true,
      canUseLocalCollections: false
    };
  }

  return {
    canManageLibrary: false,
    canDeleteMedia: false,
    canAccessSettings: false,
    canUseSharedLikes: false,
    canUseLocalFavorites: true,
    canUseSharedCollections: false,
    canUseLocalCollections: true
  };
}

function createCorruptCapabilities(): AuthCapabilities {
  return {
    canManageLibrary: false,
    canDeleteMedia: false,
    canAccessSettings: false,
    canUseSharedLikes: false,
    canUseLocalFavorites: false,
    canUseSharedCollections: false,
    canUseLocalCollections: false
  };
}

type AuthStatusCore = Omit<AuthStatus, 'defaultLocale'>;

function createStatusCore(
  role: AuthRole,
  authenticated: boolean,
  enabled: boolean,
  accessMode: ViewerAccessMode,
  authState: AuthIntegrityState
): AuthStatusCore {
  if (authState === 'corrupt') {
    return {
      enabled: false,
      authState: 'corrupt',
      authenticated: false,
      role: 'anonymous',
      accessMode: 'off',
      likesMode: 'local',
      capabilities: createCorruptCapabilities()
    };
  }

  const capabilities = authenticated ? createCapabilities(role) : createCapabilities('anonymous');

  return {
    enabled,
    authState,
    authenticated,
    role,
    accessMode,
    likesMode: capabilities.canUseSharedLikes ? 'shared' : 'local',
    capabilities
  };
}

function createStatus(
  role: AuthRole,
  authenticated: boolean,
  enabled: boolean,
  accessMode: ViewerAccessMode,
  authState: AuthIntegrityState
): AuthStatus {
  const core = createStatusCore(role, authenticated, enabled, accessMode, authState);
  return {
    ...core,
    defaultLocale: getDefaultLocale()
  };
}

function loadAuthConfig(): AuthConfigSnapshot {
  if (isDatabaseBlocked()) {
    return CORRUPT_SNAPSHOT;
  }

  const rawState = appSettingsRepository.get(AUTH_STATE_SETTING_KEY);
  const rawAdminHash = appSettingsRepository.get(AUTH_PASSWORD_HASH_SETTING_KEY);
  const rawAdminSalt = appSettingsRepository.get(AUTH_PASSWORD_SALT_SETTING_KEY);
  const rawSessionSecret = appSettingsRepository.get(AUTH_SESSION_SECRET_SETTING_KEY);
  const rawSessionVersion = appSettingsRepository.get(AUTH_SESSION_VERSION_SETTING_KEY);
  const rawViewerMode = appSettingsRepository.get(AUTH_VIEWER_ACCESS_MODE_SETTING_KEY);
  const rawViewerHash = appSettingsRepository.get(AUTH_VIEWER_PASSWORD_HASH_SETTING_KEY);
  const rawViewerSalt = appSettingsRepository.get(AUTH_VIEWER_PASSWORD_SALT_SETTING_KEY);

  const hasAnyAuthDetailKey = [
    rawAdminHash,
    rawAdminSalt,
    rawSessionSecret,
    rawSessionVersion,
    rawViewerMode,
    rawViewerHash,
    rawViewerSalt
  ].some((value) => value !== null);

  if (rawState !== null && rawState !== 'enabled' && rawState !== 'disabled') {
    return CORRUPT_SNAPSHOT;
  }

  if (rawState === null && !hasAnyAuthDetailKey) {
    return {
      state: 'uninitialized',
      enabled: false,
      adminPasswordHash: null,
      adminPasswordSalt: null,
      viewerPasswordHash: null,
      viewerPasswordSalt: null,
      sessionSecret: null,
      sessionVersion: 0,
      viewerAccessMode: 'off'
    };
  }

  if (rawState === 'disabled') {
    if (hasAnyAuthDetailKey) {
      // Contradiction (e.g. new(disabled) -> old(enable) -> new): fail closed.
      return CORRUPT_SNAPSHOT;
    }

    return {
      state: 'disabled',
      enabled: false,
      adminPasswordHash: null,
      adminPasswordSalt: null,
      viewerPasswordHash: null,
      viewerPasswordSalt: null,
      sessionSecret: null,
      sessionVersion: 0,
      viewerAccessMode: 'off'
    };
  }

  // rawState === 'enabled' OR (rawState === null && hasAnyAuthDetailKey):
  // Require ALL 4 core keys valid AND consistent viewer configuration.
  const adminPasswordHash = decodeStrictBase64Url(rawAdminHash, { exactBytes: PASSWORD_HASH_LENGTH });
  const adminPasswordSalt = decodeStrictBase64Url(rawAdminSalt, { exactBytes: PASSWORD_SALT_LENGTH });
  const sessionSecret = decodeStrictBase64Url(rawSessionSecret, { minBytes: SESSION_SECRET_MIN_LENGTH });
  const sessionVersion = parseStrictSessionVersion(rawSessionVersion);

  if (!adminPasswordHash || !adminPasswordSalt || !sessionSecret || sessionVersion === null) {
    return CORRUPT_SNAPSHOT;
  }

  if (rawViewerMode !== null && rawViewerMode !== 'off' && rawViewerMode !== 'password' && rawViewerMode !== 'public') {
    return CORRUPT_SNAPSHOT;
  }

  const viewerAccessMode: ViewerAccessMode = rawViewerMode ?? 'off';
  let viewerPasswordHash: Buffer | null = null;
  let viewerPasswordSalt: Buffer | null = null;

  if (viewerAccessMode === 'password') {
    viewerPasswordHash = decodeStrictBase64Url(rawViewerHash, { exactBytes: PASSWORD_HASH_LENGTH });
    viewerPasswordSalt = decodeStrictBase64Url(rawViewerSalt, { exactBytes: PASSWORD_SALT_LENGTH });
    if (!viewerPasswordHash || !viewerPasswordSalt) {
      return CORRUPT_SNAPSHOT;
    }
  } else if (rawViewerHash !== null || rawViewerSalt !== null) {
    // Orphan viewer credential keys are forbidden in off/public viewer modes.
    return CORRUPT_SNAPSHOT;
  }

  return {
    state: 'enabled',
    enabled: true,
    adminPasswordHash,
    adminPasswordSalt,
    viewerPasswordHash,
    viewerPasswordSalt,
    sessionSecret,
    sessionVersion,
    viewerAccessMode
  };
}

function hashPassword(password: string, salt: Buffer): Buffer {
  return scryptSync(password.normalize('NFKC'), salt, PASSWORD_HASH_LENGTH);
}

function signValue(value: string, secret: Buffer): string {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

function parseCookieValue(cookieHeader: string | undefined, cookieName: string): string | null {
  if (!cookieHeader) {
    return null;
  }

  const prefix = `${cookieName}=`;

  for (const chunk of cookieHeader.split(';')) {
    const trimmed = chunk.trim();
    if (!trimmed.startsWith(prefix)) {
      continue;
    }

    const rawValue = trimmed.slice(prefix.length);
    if (rawValue.length === 0) {
      return null;
    }

    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }

  return null;
}

function parseSessionToken(token: string, secret: Buffer): SessionPayload | null {
  const separatorIndex = token.lastIndexOf('.');
  if (separatorIndex <= 0 || separatorIndex === token.length - 1) {
    return null;
  }

  const encodedPayload = token.slice(0, separatorIndex);
  const signature = token.slice(separatorIndex + 1);
  const expectedSignature = signValue(encodedPayload, secret);

  if (
    signature.length !== expectedSignature.length ||
    !timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature))
  ) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as Partial<SessionPayload>;
    if (
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp) ||
      (payload.role !== 'admin' && payload.role !== 'viewer') ||
      typeof payload.sv !== 'number' ||
      !Number.isInteger(payload.sv) ||
      payload.sv <= 0
    ) {
      return null;
    }

    return {
      exp: payload.exp,
      role: payload.role,
      sv: payload.sv
    };
  } catch {
    return null;
  }
}

function isSecureRequest(request: express.Request): boolean {
  if (request.secure) {
    return true;
  }

  const forwardedProto = request.get('x-forwarded-proto');
  if (!forwardedProto) {
    return false;
  }

  const firstValue = forwardedProto
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .find((entry) => entry.length > 0);

  return firstValue === 'https' || firstValue === 'https:';
}

// Lazily initialized: importing auth-service.ts NEVER opens SQLite.
let cachedAuthConfig: { generation: number; snapshot: AuthConfigSnapshot } | null = null;
let authConfigEpoch = 0;
const requestAuthCoreCache = new WeakMap<object, { generation: number; epoch: number; core: AuthStatusCore }>();

function getRequestAuthCore(request: express.Request): AuthStatusCore {
  const generation = databaseManager.generation;
  if (request && typeof request === 'object') {
    const cached = requestAuthCoreCache.get(request);
    if (cached && cached.generation === generation && cached.epoch === authConfigEpoch) {
      return cached.core;
    }
  }

  const config = ensureAuthConfigLoaded();
  let core: AuthStatusCore;
  if (config.state === 'corrupt') {
    core = createStatusCore('anonymous', false, false, 'off', 'corrupt');
  } else if (!config.enabled) {
    core = createStatusCore('admin', true, false, 'off', config.state);
  } else {
    const role = getRequestSessionRole(request, config);
    core = role
      ? createStatusCore(role, true, config.enabled, config.viewerAccessMode, config.state)
      : createStatusCore('anonymous', false, config.enabled, config.viewerAccessMode, config.state);
  }

  if (request && typeof request === 'object') {
    requestAuthCoreCache.set(request, {
      generation: databaseManager.generation,
      epoch: authConfigEpoch,
      core
    });
  }
  return core;
}

function ensureAuthConfigLoaded(): AuthConfigSnapshot {
  if (isDatabaseBlocked()) {
    return CORRUPT_SNAPSHOT;
  }

  const currentGeneration = databaseManager.generation;
  if (cachedAuthConfig && cachedAuthConfig.generation === currentGeneration && currentGeneration > 0) {
    return cachedAuthConfig.snapshot;
  }

  const snapshot = loadAuthConfig();
  cachedAuthConfig = {
    generation: databaseManager.generation,
    snapshot
  };
  return snapshot;
}

function getAnonymousStatus(config: AuthConfigSnapshot): AuthStatus {
  return createStatus('anonymous', false, config.enabled, config.viewerAccessMode, config.state);
}

function createAuthenticatedStatus(config: AuthConfigSnapshot, role: SessionRole = 'admin'): AuthStatus {
  return createStatus(role, true, config.enabled, config.viewerAccessMode, config.state);
}

function getRequestSessionRole(request: express.Request, config: AuthConfigSnapshot): SessionRole | null {
  if (config.state === 'corrupt') {
    return null;
  }

  if (!config.enabled || !config.sessionSecret) {
    return 'admin';
  }

  const cookieHeader = request.get('cookie') ?? undefined;
  const token = parseCookieValue(cookieHeader, AUTH_SESSION_COOKIE_NAME);
  if (!token) {
    return null;
  }

  const payload = parseSessionToken(token, config.sessionSecret);
  if (!payload) {
    return null;
  }

  if (payload.exp <= Date.now()) {
    return null;
  }

  return payload.sv === config.sessionVersion ? payload.role : null;
}

export const authService = {
  initialize(): AuthIntegrityState {
    cachedAuthConfig = null;
    authConfigEpoch += 1;
    return ensureAuthConfigLoaded().state;
  },

  refresh(): AuthIntegrityState {
    cachedAuthConfig = null;
    authConfigEpoch += 1;
    return ensureAuthConfigLoaded().state;
  },

  getAuthState(): AuthIntegrityState {
    return ensureAuthConfigLoaded().state;
  },

  isCorrupt(): boolean {
    return ensureAuthConfigLoaded().state === 'corrupt';
  },

  isUnauthenticatedAccessAllowed(): boolean {
    const config = ensureAuthConfigLoaded();
    return config.state === 'uninitialized' || config.state === 'disabled';
  },

  getViewerAccessMode(): ViewerAccessMode {
    return ensureAuthConfigLoaded().viewerAccessMode;
  },

  isEnabled(): boolean {
    return ensureAuthConfigLoaded().enabled;
  },

  isPublicViewerAccessEnabled(): boolean {
    const config = ensureAuthConfigLoaded();
    return config.state === 'enabled' && config.viewerAccessMode === 'public';
  },

  getStatus(request: express.Request): AuthStatus {
    const config = ensureAuthConfigLoaded();
    if (config.state === 'corrupt') {
      return createStatus('anonymous', false, false, 'off', 'corrupt');
    }

    if (!config.enabled) {
      return createStatus('admin', true, false, 'off', config.state);
    }

    return this.getRequestAuthContext(request);
  },

  getLoggedOutStatus(): AuthStatus {
    const config = ensureAuthConfigLoaded();
    if (config.state === 'corrupt') {
      return createStatus('anonymous', false, false, 'off', 'corrupt');
    }

    return config.enabled
      ? getAnonymousStatus(config)
      : createStatus('admin', true, false, 'off', config.state);
  },

  getAuthenticatedStatus(role: SessionRole = 'admin'): AuthStatus {
    const config = ensureAuthConfigLoaded();
    if (config.state === 'corrupt') {
      return createStatus('anonymous', false, false, 'off', 'corrupt');
    }

    return createAuthenticatedStatus(config, role);
  },

  getRequestAuthContext(request: express.Request): AuthStatus {
    const core = getRequestAuthCore(request);
    return {
      ...core,
      defaultLocale: getDefaultLocale()
    };
  },

  isAuthenticatedRequest(request: express.Request): boolean {
    return getRequestAuthCore(request).authenticated;
  },

  hasCapability(request: express.Request, capability: keyof AuthCapabilities): boolean {
    return getRequestAuthCore(request).capabilities[capability];
  },

  verifyAdminPassword(password: string): boolean {
    const config = ensureAuthConfigLoaded();
    if (config.state !== 'enabled' || !config.adminPasswordHash || !config.adminPasswordSalt) {
      return false;
    }

    const expectedHash = hashPassword(password, config.adminPasswordSalt);
    return (
      expectedHash.length === config.adminPasswordHash.length &&
      timingSafeEqual(expectedHash, config.adminPasswordHash)
    );
  },

  verifyViewerPassword(password: string): boolean {
    const config = ensureAuthConfigLoaded();
    if (
      config.state !== 'enabled' ||
      config.viewerAccessMode !== 'password' ||
      !config.viewerPasswordHash ||
      !config.viewerPasswordSalt
    ) {
      return false;
    }

    const expectedHash = hashPassword(password, config.viewerPasswordSalt);
    return (
      expectedHash.length === config.viewerPasswordHash.length &&
      timingSafeEqual(expectedHash, config.viewerPasswordHash)
    );
  },

  authenticatePassword(password: string): SessionRole | null {
    const config = ensureAuthConfigLoaded();
    if (config.state !== 'enabled') {
      return null;
    }

    if (this.verifyAdminPassword(password)) {
      return 'admin';
    }

    if (this.verifyViewerPassword(password)) {
      return 'viewer';
    }

    return null;
  },

  setAdminPassword(password: string): AuthStatus {
    const config = ensureAuthConfigLoaded();
    if (config.state === 'corrupt') {
      throw new AuthConfigCorruptError();
    }

    if (config.viewerAccessMode === 'password' && this.verifyViewerPassword(password)) {
      throw new Error('Viewer password must be different from the admin password.');
    }

    const salt = randomBytes(PASSWORD_SALT_LENGTH);
    const passwordHash = hashPassword(password, salt);
    const sessionSecret = randomBytes(SESSION_SECRET_MIN_LENGTH);
    const nextSessionVersion = Math.max(1, config.sessionVersion + 1);

    const setEntries: Array<{ key: string; value: string }> = [
      { key: AUTH_STATE_SETTING_KEY, value: 'enabled' },
      { key: AUTH_PASSWORD_HASH_SETTING_KEY, value: passwordHash.toString('base64url') },
      { key: AUTH_PASSWORD_SALT_SETTING_KEY, value: salt.toString('base64url') },
      { key: AUTH_SESSION_SECRET_SETTING_KEY, value: sessionSecret.toString('base64url') },
      { key: AUTH_SESSION_VERSION_SETTING_KEY, value: String(nextSessionVersion) }
    ];
    const removeKeys: string[] = [];

    if (!config.enabled) {
      setEntries.push({ key: AUTH_VIEWER_ACCESS_MODE_SETTING_KEY, value: 'off' });
      removeKeys.push(AUTH_VIEWER_PASSWORD_HASH_SETTING_KEY, AUTH_VIEWER_PASSWORD_SALT_SETTING_KEY);
    }

    appSettingsRepository.applyMutationBatch({ set: setEntries, remove: removeKeys });

    // Refresh in-memory config ONLY after transaction COMMIT succeeds.
    this.refresh();
    return createAuthenticatedStatus(ensureAuthConfigLoaded(), 'admin');
  },

  setViewerAccess(mode: ViewerAccessMode, viewerPassword: string | null = null): AuthStatus {
    const config = ensureAuthConfigLoaded();
    if (config.state === 'corrupt') {
      throw new AuthConfigCorruptError();
    }

    if (!config.enabled) {
      throw new Error('Enable the admin password before configuring viewer access.');
    }

    const sessionSecret = randomBytes(SESSION_SECRET_MIN_LENGTH);
    const nextSessionVersion = Math.max(1, config.sessionVersion + 1);
    const setEntries: Array<{ key: string; value: string }> = [
      { key: AUTH_STATE_SETTING_KEY, value: 'enabled' },
      { key: AUTH_VIEWER_ACCESS_MODE_SETTING_KEY, value: mode },
      { key: AUTH_SESSION_SECRET_SETTING_KEY, value: sessionSecret.toString('base64url') },
      { key: AUTH_SESSION_VERSION_SETTING_KEY, value: String(nextSessionVersion) }
    ];
    const removeKeys: string[] = [];

    if (mode === 'password') {
      if (!viewerPassword) {
        throw new Error('Viewer password is required when viewer access mode is password.');
      }

      if (this.verifyAdminPassword(viewerPassword)) {
        throw new Error('Viewer password must be different from the admin password.');
      }

      const viewerSalt = randomBytes(PASSWORD_SALT_LENGTH);
      const viewerHash = hashPassword(viewerPassword, viewerSalt);
      setEntries.push(
        { key: AUTH_VIEWER_PASSWORD_HASH_SETTING_KEY, value: viewerHash.toString('base64url') },
        { key: AUTH_VIEWER_PASSWORD_SALT_SETTING_KEY, value: viewerSalt.toString('base64url') }
      );
    } else {
      removeKeys.push(AUTH_VIEWER_PASSWORD_HASH_SETTING_KEY, AUTH_VIEWER_PASSWORD_SALT_SETTING_KEY);
    }

    appSettingsRepository.applyMutationBatch({ set: setEntries, remove: removeKeys });

    // Refresh in-memory config ONLY after transaction COMMIT succeeds.
    this.refresh();
    return createAuthenticatedStatus(ensureAuthConfigLoaded(), 'admin');
  },

  disable(): AuthStatus {
    const config = ensureAuthConfigLoaded();
    if (config.state === 'corrupt') {
      throw new AuthConfigCorruptError();
    }

    appSettingsRepository.applyMutationBatch({
      set: [{ key: AUTH_STATE_SETTING_KEY, value: 'disabled' }],
      remove: [
        AUTH_PASSWORD_HASH_SETTING_KEY,
        AUTH_PASSWORD_SALT_SETTING_KEY,
        AUTH_SESSION_SECRET_SETTING_KEY,
        AUTH_SESSION_VERSION_SETTING_KEY,
        AUTH_VIEWER_ACCESS_MODE_SETTING_KEY,
        AUTH_VIEWER_PASSWORD_HASH_SETTING_KEY,
        AUTH_VIEWER_PASSWORD_SALT_SETTING_KEY
      ]
    });

    // Refresh in-memory config ONLY after transaction COMMIT succeeds.
    this.refresh();
    return createStatus('admin', true, false, 'off', ensureAuthConfigLoaded().state);
  },

  setAuthenticatedSession(response: express.Response, request: express.Request, role: SessionRole = 'admin'): void {
    const config = ensureAuthConfigLoaded();
    if (config.state !== 'enabled' || !config.sessionSecret) {
      return;
    }

    const payload: SessionPayload = {
      exp: Date.now() + SESSION_DURATION_MS,
      role,
      sv: config.sessionVersion
    };
    const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = signValue(encodedPayload, config.sessionSecret);

    response.cookie(AUTH_SESSION_COOKIE_NAME, `${encodedPayload}.${signature}`, {
      encode: (value) => value,
      httpOnly: true,
      maxAge: SESSION_DURATION_MS,
      path: '/',
      sameSite: 'lax',
      secure: isSecureRequest(request)
    });
  },

  clearAuthenticatedSession(response: express.Response, request: express.Request): void {
    response.cookie(AUTH_SESSION_COOKIE_NAME, '', {
      encode: (value) => value,
      expires: new Date(0),
      httpOnly: true,
      maxAge: 0,
      path: '/',
      sameSite: 'lax',
      secure: isSecureRequest(request)
    });
  },

  setNoStoreHeaders(response: express.Response): void {
    response.setHeader('Cache-Control', 'no-store');
  }
};
