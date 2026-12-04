import { RequestError } from '../api/http';
import type {
  AppStats,
  HealthResponseV1,
  LibraryIdentityState,
  ScanSafetyGuardReport
} from '../types/api';

export interface StructuredErrorInfo {
  summary: string;
  detail: string | null;
  code: string | null;
  status: number | null;
  requestId: string | null;
  safetyGuard: ScanSafetyGuardReport | null;
}

export type HealthIssueCode =
  | 'database_blocked'
  | 'memory_database'
  | 'auth_corrupt'
  | 'missing_root'
  | 'empty_mismatch'
  | 'identity_mismatch'
  | 'identity_unverified'
  | 'relocation_required'
  | 'topology_invalid'
  | 'storage_unavailable'
  | 'all_volumes_offline'
  | 'draining';

const BLOCKING_IDENTITY_STATES = new Set<LibraryIdentityState>([
  'unverified',
  'missing_root',
  'empty_mismatch',
  'identity_mismatch',
  'relocation_required',
  'topology_invalid'
]);

export function isBlockingIdentityState(state: LibraryIdentityState | null | undefined): boolean {
  return state !== undefined && state !== null && BLOCKING_IDENTITY_STATES.has(state);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isValidSafetyGuardReport(value: unknown): value is ScanSafetyGuardReport {
  if (!isRecord(value)) {
    return false;
  }
  const metrics = value.metrics;
  if (!isRecord(metrics)) {
    return false;
  }
  return (
    typeof value.blocked === 'boolean' &&
    typeof value.code === 'string' &&
    typeof value.rule === 'string' &&
    typeof value.message === 'string' &&
    typeof value.identityState === 'string' &&
    typeof value.canConfirm === 'boolean' &&
    typeof metrics.indexedActiveCreators === 'number' &&
    typeof metrics.discoveredActiveCreators === 'number' &&
    typeof metrics.unexplainedMissingCreators === 'number' &&
    typeof metrics.indexedActiveWorks === 'number' &&
    typeof metrics.unexplainedMissingWorks === 'number' &&
    typeof metrics.ioErrorCount === 'number' &&
    Array.isArray(metrics.wipedCreators) &&
    metrics.wipedCreators.every((item) => typeof item === 'string')
  );
}

export function extractSafetyGuardReport(error: unknown): ScanSafetyGuardReport | null {
  if (!(error instanceof RequestError) || !isRecord(error.payload)) {
    return null;
  }
  const direct = error.payload.safetyGuard;
  if (isValidSafetyGuardReport(direct)) {
    return direct;
  }
  const lastScan = error.payload.lastScan;
  if (isRecord(lastScan) && isValidSafetyGuardReport(lastScan.safetyGuard)) {
    return lastScan.safetyGuard;
  }
  return null;
}

export function extractRequestErrorDetail(error: unknown, fallbackSummary: string): StructuredErrorInfo {
  if (error instanceof RequestError) {
    const payload = isRecord(error.payload) ? error.payload : null;
    const code = payload && typeof payload.code === 'string' && payload.code.trim().length > 0 ? payload.code.trim() : null;
    const requestId =
      payload && typeof payload.requestId === 'string' && payload.requestId.trim().length > 0
        ? payload.requestId.trim()
        : null;
    const payloadMessage =
      payload && typeof payload.message === 'string' && payload.message.trim().length > 0
        ? payload.message.trim()
        : null;
    const safetyGuard = extractSafetyGuardReport(error);
    const rawDetail = error.message.trim() || payloadMessage;
    const summary = payloadMessage || error.message.trim() || fallbackSummary;

    return {
      summary,
      detail: rawDetail && rawDetail !== summary ? rawDetail : (code || requestId || error.status ? rawDetail : null),
      code: safetyGuard?.code ?? code,
      status: error.status,
      requestId,
      safetyGuard
    };
  }

  if (error instanceof Error) {
    const message = error.message.trim();
    return {
      summary: message || fallbackSummary,
      detail: message && message !== fallbackSummary ? message : null,
      code: null,
      status: null,
      requestId: null,
      safetyGuard: null
    };
  }

  const stringified = typeof error === 'string' ? error.trim() : '';
  return {
    summary: stringified || fallbackSummary,
    detail: stringified && stringified !== fallbackSummary ? stringified : null,
    code: null,
    status: null,
    requestId: null,
    safetyGuard: null
  };
}

export type TranslateFn = (key: string, params?: Record<string, unknown>) => string;

const GENERIC_HTTP_STATUS_MESSAGE_RE = /^Request failed with status \d+$/i;
const DATABASE_UNAVAILABLE_CODES = new Set([
  'DATABASE_UNAVAILABLE',
  'DATABASE_FILE_MISSING',
  'DATABASE_UNACCESSIBLE',
  'DATABASE_FILE_EMPTY',
  'DATABASE_UNSAFE_SYMLINK',
  'DATABASE_CORRUPT'
]);

function isTimeoutOrAbortError(error: unknown): error is Error {
  if (!(error instanceof Error) && !(typeof DOMException === 'function' && error instanceof DOMException)) {
    return false;
  }
  const err = error as Error;
  return (
    err.name === 'TimeoutError' ||
    err.name === 'AbortError' ||
    /request timed out|timed?\s*out/i.test(err.message)
  );
}

function isNetworkOfflineError(error: unknown): error is Error {
  if (!(error instanceof Error)) {
    return false;
  }
  if (
    error instanceof TypeError &&
    ((typeof navigator !== 'undefined' && navigator.onLine === false) ||
      /fetch|network|load failed/i.test(error.message))
  ) {
    return true;
  }
  return /failed to fetch|networkerror|network request failed|load failed|err_network/i.test(error.message);
}

export function formatSystemApiError(
  error: unknown,
  t: TranslateFn,
  fallbackSummary?: string
): StructuredErrorInfo {
  const effectiveFallback = fallbackSummary ?? t('settings.apiErrors.generic');

  if (error instanceof RequestError) {
    const base = extractRequestErrorDetail(error, effectiveFallback);
    const payload = isRecord(error.payload) ? error.payload : null;
    const payloadMessage =
      payload && typeof payload.message === 'string' && payload.message.trim().length > 0
        ? payload.message.trim()
        : null;
    const rawMessage = error.message.trim() || null;
    const technicalDetail =
      payloadMessage && rawMessage && payloadMessage !== rawMessage
        ? `${payloadMessage} (${rawMessage})`
        : (payloadMessage ?? rawMessage);

    let localizedSummary: string | null = null;
    if (base.code === 'SERVICE_SHUTTING_DOWN') {
      localizedSummary = t('settings.apiErrors.serviceShuttingDown');
    } else if (base.code === 'VOLUME_OFFLINE') {
      localizedSummary = t('settings.apiErrors.volumeOffline');
    } else if (base.code === 'VOLUME_DISABLED') {
      localizedSummary = t('settings.apiErrors.volumeDisabled');
    } else if (base.code === 'VOLUME_IDENTITY_BLOCKED' || base.code === 'VOLUME_EMPTY_REVIEW_REQUIRED') {
      localizedSummary = t('settings.apiErrors.volumeIdentityBlocked');
    } else if (base.code === 'RECOVERY_BACKUP_ROOT_UNAVAILABLE') {
      localizedSummary = t('settings.apiErrors.recoveryBackupRootUnavailable');
    } else if (base.code === 'STORAGE_TOPOLOGY_INVALID') {
      localizedSummary = t('settings.apiErrors.storageTopologyInvalid');
    } else if (base.code && DATABASE_UNAVAILABLE_CODES.has(base.code)) {
      localizedSummary = t('settings.apiErrors.databaseUnavailable');
    } else if (base.code === 'AUTH_CONFIG_CORRUPT') {
      localizedSummary = t('settings.apiErrors.authConfigCorrupt');
    } else if (error.status === 403) {
      localizedSummary = t('settings.apiErrors.http403');
    } else if (error.status === 409) {
      localizedSummary = t('settings.apiErrors.http409');
    } else if (error.status === 429) {
      localizedSummary = t('settings.apiErrors.http429');
    } else if (error.status === 500) {
      localizedSummary = t('settings.apiErrors.http500');
    } else if (error.status === 503) {
      localizedSummary = t('settings.apiErrors.http503');
    }

    if (localizedSummary) {
      return {
        ...base,
        summary: localizedSummary,
        detail: technicalDetail
      };
    }

    const nonGenericMessage =
      payloadMessage && !GENERIC_HTTP_STATUS_MESSAGE_RE.test(payloadMessage)
        ? payloadMessage
        : rawMessage && !GENERIC_HTTP_STATUS_MESSAGE_RE.test(rawMessage)
          ? rawMessage
          : null;

    return {
      ...base,
      summary: nonGenericMessage ?? effectiveFallback,
      detail: technicalDetail
    };
  }

  if (isTimeoutOrAbortError(error)) {
    const rawDetail = error.message.trim() || error.name;
    return {
      summary: t('settings.apiErrors.timeout'),
      detail: rawDetail,
      code: error.name === 'AbortError' ? 'ABORT_ERROR' : 'TIMEOUT_ERROR',
      status: null,
      requestId: null,
      safetyGuard: null
    };
  }

  if (isNetworkOfflineError(error)) {
    const rawDetail = error.message.trim() || null;
    return {
      summary: t('settings.apiErrors.network'),
      detail: rawDetail,
      code: 'NETWORK_ERROR',
      status: null,
      requestId: null,
      safetyGuard: null
    };
  }

  return extractRequestErrorDetail(error, effectiveFallback);
}

export function formatDiagnosticBytes(bytes: number | null | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const decimals = unitIndex === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[unitIndex]}`;
}

export function getHealthIssueCodes(
  health: HealthResponseV1 | null,
  adminStats?: AppStats | null
): HealthIssueCode[] {
  const issues: HealthIssueCode[] = [];

  if (health) {
    if (health.storage.persistenceMode === 'blocked') {
      issues.push('database_blocked');
    } else if (health.storage.usingInMemoryDatabase || health.storage.persistenceMode === 'explicit_memory') {
      issues.push('memory_database');
    }

    if (health.authState === 'corrupt') {
      issues.push('auth_corrupt');
    }

    const identityState = health.storage.libraryIdentityState;
    if (identityState === 'missing_root') {
      issues.push('missing_root');
    } else if (identityState === 'empty_mismatch') {
      issues.push('empty_mismatch');
    } else if (identityState === 'identity_mismatch') {
      issues.push('identity_mismatch');
    } else if (identityState === 'relocation_required') {
      issues.push('relocation_required');
    } else if (identityState === 'topology_invalid') {
      issues.push('topology_invalid');
    } else if (identityState === 'unverified') {
      if (health.storage.persistenceMode !== 'blocked') {
        issues.push('identity_unverified');
      }
    } else if (!health.storage.available) {
      issues.push('storage_unavailable');
    }

    if (health.readinessDetail === 'degraded_all_offline_readonly') {
      issues.push('all_volumes_offline');
    }

    if (health.readiness === 'draining' || health.capabilities.draining) {
      issues.push('draining');
    }
  } else if (adminStats?.storage.usingInMemoryDatabase) {
    issues.push('memory_database');
  }

  return issues;
}

export function isHealthDegraded(
  health: HealthResponseV1 | null,
  adminStats?: AppStats | null
): boolean {
  if (getHealthIssueCodes(health, adminStats).length > 0) {
    return true;
  }
  if (!health) {
    return false;
  }
  return !health.ok || health.readiness !== 'ready' || !health.capabilities.databaseWritable;
}
