import { describe, expect, it } from 'vitest';

import { RequestError } from '../api/http';
import { createFoldergramI18n } from '../locales';
import type { HealthResponseV1, ScanSafetyGuardReport } from '../types/api';
import {
  extractRequestErrorDetail,
  extractSafetyGuardReport,
  formatDiagnosticBytes,
  formatSystemApiError,
  getHealthIssueCodes,
  isBlockingIdentityState,
  isHealthDegraded
} from './system-health-display';

function makeHealth(overrides: Partial<HealthResponseV1> = {}): HealthResponseV1 {
  return {
    contractVersion: 1,
    ok: true,
    timestamp: '2026-12-02T00:00:00.000Z',
    build: { product: 'CosGallery', version: '1.2.2', commit: '96f7622a7212c334b52b691fecf3f13df1133821', dirty: false },
    readiness: 'ready',
    authState: 'uninitialized',
    storage: {
      available: true,
      reason: null,
      usingInMemoryDatabase: false,
      persistenceMode: 'persistent',
      libraryIdentityState: 'verified'
    },
    capabilities: {
      databaseWritable: true,
      libraryReadable: true,
      libraryMutationsAllowed: true,
      draining: false
    },
    ...overrides
  };
}

function makeSafetyGuard(overrides: Partial<ScanSafetyGuardReport> = {}): ScanSafetyGuardReport {
  return {
    blocked: true,
    code: 'MASS_CREATOR_DISAPPEARANCE',
    rule: 'R3',
    message: '3 of 6 active creator(s) disappeared unexpectedly.',
    identityState: 'verified',
    canConfirm: true,
    missingDigest: 'a'.repeat(64),
    missingDigestExpiresAt: '2026-12-02T01:00:00.000Z',
    partialWriteWithoutAbsenceCommit: false,
    metrics: {
      indexedActiveCreators: 6,
      discoveredActiveCreators: 3,
      unexplainedMissingCreators: 3,
      indexedActiveWorks: 18,
      unexplainedMissingWorks: 9,
      wipedCreators: [],
      ioErrorCount: 0
    },
    ...overrides
  };
}

describe('system-health-display helpers', () => {
  it('treats ready persistent verified/uninitialized health responses as non-degraded', () => {
    expect(isHealthDegraded(makeHealth())).toBe(false);
    expect(getHealthIssueCodes(makeHealth())).toEqual([]);

    const uninitialized = makeHealth({
      storage: {
        available: true,
        reason: null,
        usingInMemoryDatabase: false,
        persistenceMode: 'persistent',
        libraryIdentityState: 'uninitialized'
      }
    });
    expect(isHealthDegraded(uninitialized)).toBe(false);
    expect(getHealthIssueCodes(uninitialized)).toEqual([]);
  });

  it('classifies blocking library identity states accurately', () => {
    expect(isBlockingIdentityState('verified')).toBe(false);
    expect(isBlockingIdentityState('uninitialized')).toBe(false);
    expect(isBlockingIdentityState('unverified')).toBe(true);
    expect(isBlockingIdentityState('missing_root')).toBe(true);
    expect(isBlockingIdentityState('empty_mismatch')).toBe(true);
    expect(isBlockingIdentityState('identity_mismatch')).toBe(true);
    expect(isBlockingIdentityState('relocation_required')).toBe(true);
    expect(isBlockingIdentityState('topology_invalid')).toBe(true);
  });

  it('detects all degraded health conditions and orders actionable issue codes', () => {
    const multiFailure = makeHealth({
      ok: false,
      readiness: 'degraded',
      authState: 'corrupt',
      storage: {
        available: false,
        reason: 'Configured database is unavailable.',
        usingInMemoryDatabase: false,
        persistenceMode: 'blocked',
        libraryIdentityState: 'identity_mismatch'
      },
      capabilities: {
        databaseWritable: false,
        libraryReadable: false,
        libraryMutationsAllowed: false,
        draining: false
      }
    });
    expect(isHealthDegraded(multiFailure)).toBe(true);
    expect(getHealthIssueCodes(multiFailure)).toEqual(['database_blocked', 'auth_corrupt', 'identity_mismatch']);

    const memoryAndUnverifiedIdentity = makeHealth({
      ok: false,
      readiness: 'degraded',
      storage: {
        available: false,
        reason: 'Configured library root identity could not be verified.',
        usingInMemoryDatabase: true,
        persistenceMode: 'explicit_memory',
        libraryIdentityState: 'unverified'
      }
    });
    expect(getHealthIssueCodes(memoryAndUnverifiedIdentity)).toEqual(['memory_database', 'identity_unverified']);
  });

  it('extracts structured RequestError fields and nested safetyGuard payloads safely', () => {
    const guard = makeSafetyGuard();
    const err = new RequestError('Scan blocked', 409, {
      ok: false,
      code: 'MASS_CREATOR_DISAPPEARANCE',
      message: 'Server blocked destructive soft-deletes',
      requestId: 'req-42',
      safetyGuard: guard
    });

    expect(extractSafetyGuardReport(err)).toEqual(guard);
    expect(extractRequestErrorDetail(err, 'Fallback')).toEqual({
      summary: 'Server blocked destructive soft-deletes',
      detail: 'Scan blocked',
      code: 'MASS_CREATOR_DISAPPEARANCE',
      status: 409,
      requestId: 'req-42',
      safetyGuard: guard
    });

    const nestedErr = new RequestError('Nested', 409, {
      lastScan: { safetyGuard: guard }
    });
    expect(extractSafetyGuardReport(nestedErr)).toEqual(guard);

    expect(extractRequestErrorDetail(new Error('Network offline'), 'Fallback')).toEqual({
      summary: 'Network offline',
      detail: 'Network offline',
      code: null,
      status: null,
      requestId: null,
      safetyGuard: null
    });
  });

  it('formats HTTP 403/409/429/500/503, known error codes, TimeoutError/AbortError, and network failures across zh/en/es while preserving technical details', () => {
    const i18n = createFoldergramI18n('zh');
    const t = (key: string, params?: Record<string, unknown>) =>
      params ? i18n.global.t(key, params) : i18n.global.t(key);

    // Known specific codes override generic HTTP status copy.
    const shuttingDown = formatSystemApiError(
      new RequestError('Server draining', 503, { code: 'SERVICE_SHUTTING_DOWN', message: 'Server shutting down', requestId: 'req-drain' }),
      t
    );
    expect(shuttingDown.summary).toContain('安全排空');
    expect(shuttingDown.detail).toContain('Server shutting down');
    expect(shuttingDown.code).toBe('SERVICE_SHUTTING_DOWN');
    expect(shuttingDown.status).toBe(503);
    expect(shuttingDown.requestId).toBe('req-drain');

    const topology = formatSystemApiError(
      new RequestError('Bad topology', 409, { code: 'STORAGE_TOPOLOGY_INVALID', message: 'Symlink overlap' }),
      t
    );
    expect(topology.summary).toContain('拓扑校验');
    expect(topology.detail).toContain('Symlink overlap');

    const dbUnavailable = formatSystemApiError(
      new RequestError('DB blocked', 503, { code: 'DATABASE_UNAVAILABLE', message: 'Persistent DB blocked' }),
      t
    );
    expect(dbUnavailable.summary).toContain('SQLite');

    const authCorrupt = formatSystemApiError(
      new RequestError('Auth corrupt', 503, { code: 'AUTH_CONFIG_CORRUPT', message: 'Invalid auth keys' }),
      t
    );
    expect(authCorrupt.summary).toContain('认证配置损坏');

    // Status-based formatting in English & Spanish too.
    i18n.global.locale.value = 'en';
    expect(formatSystemApiError(new RequestError('Forbidden', 403), t).summary).toContain('Administrator permission');
    expect(formatSystemApiError(new RequestError('Conflict', 409), t).summary).toContain('conflicts');
    expect(formatSystemApiError(new RequestError('Rate limited', 429), t).summary).toContain('Too many requests');
    expect(formatSystemApiError(new RequestError('Crash', 500), t).summary).toContain('internal server error');
    expect(formatSystemApiError(new RequestError('Down', 503), t).summary).toContain('temporarily unavailable');

    const timeoutErr = new DOMException('Request timed out after 30000ms', 'TimeoutError');
    const formattedTimeout = formatSystemApiError(timeoutErr, t);
    expect(formattedTimeout.summary).toContain('timed out');
    expect(formattedTimeout.code).toBe('TIMEOUT_ERROR');
    expect(formattedTimeout.detail).toContain('30000ms');

    const abortErr = new DOMException('Aborted', 'AbortError');
    expect(formatSystemApiError(abortErr, t).code).toBe('ABORT_ERROR');

    const networkErr = new TypeError('Failed to fetch');
    const formattedNet = formatSystemApiError(networkErr, t);
    expect(formattedNet.summary).toContain('Unable to reach the server');
    expect(formattedNet.code).toBe('NETWORK_ERROR');

    i18n.global.locale.value = 'es';
    expect(formatSystemApiError(new RequestError('Forbidden', 403), t).summary).toContain('administrador');
    expect(formatSystemApiError(networkErr, t).summary).toContain('conectar con el servidor');
  });

  it('formats diagnostic byte sizes cleanly', () => {
    expect(formatDiagnosticBytes(null)).toBeNull();
    expect(formatDiagnosticBytes(-1)).toBeNull();
    expect(formatDiagnosticBytes(512)).toBe('512 B');
    expect(formatDiagnosticBytes(2048)).toBe('2.00 KiB');
    expect(formatDiagnosticBytes(5 * 1024 * 1024 * 1024)).toBe('5.00 GiB');
  });

  it('recognizes multi-volume offline/blocked API errors and #2=B readiness scenarios', () => {
    const i18n = createFoldergramI18n('zh');
    const t = (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {});

    expect(
      formatSystemApiError(new RequestError('Offline', 503, { code: 'VOLUME_OFFLINE' }), t).summary
    ).toContain('离线');
    expect(
      formatSystemApiError(new RequestError('Paused', 503, { code: 'VOLUME_DISABLED' }), t).summary
    ).toContain('冻结只读');
    expect(
      formatSystemApiError(new RequestError('Blocked', 409, { code: 'VOLUME_IDENTITY_BLOCKED' }), t).summary
    ).toContain('校验受阻');
    expect(
      formatSystemApiError(new RequestError('Backup offline', 503, { code: 'RECOVERY_BACKUP_ROOT_UNAVAILABLE' }), t).summary
    ).toContain('备份目录');

    // Scenario 1: partial cold disk offline with online >= 1 -> ready (not degraded)
    const partialOffline = makeHealth({
      ok: true,
      readiness: 'ready',
      readinessDetail: 'degraded_offline_volumes',
      storage: {
        available: true,
        reason: null,
        usingInMemoryDatabase: false,
        persistenceMode: 'persistent',
        libraryIdentityState: 'verified',
        mode: 'multi_volume',
        volumeSummary: { totalEnabled: 2, online: 1, offlinePreserved: 1, blocked: 0, writableOnline: 1, disabled: 0 }
      }
    });
    expect(isHealthDegraded(partialOffline)).toBe(false);
    expect(getHealthIssueCodes(partialOffline)).toEqual([]);

    // Scenario 2: all volumes offline_preserved -> degraded_all_offline_readonly while libraryReadable stays true
    const allOffline = makeHealth({
      ok: false,
      readiness: 'degraded',
      readinessDetail: 'degraded_all_offline_readonly',
      storage: {
        available: true,
        reason: 'All configured storage volumes are offline.',
        usingInMemoryDatabase: false,
        persistenceMode: 'persistent',
        libraryIdentityState: 'verified',
        mode: 'multi_volume',
        volumeSummary: { totalEnabled: 2, online: 0, offlinePreserved: 2, blocked: 0, writableOnline: 0, disabled: 0 }
      },
      capabilities: {
        databaseWritable: true,
        libraryReadable: true,
        libraryMutationsAllowed: false,
        draining: false
      }
    });
    expect(isHealthDegraded(allOffline)).toBe(true);
    expect(getHealthIssueCodes(allOffline)).toEqual(['all_volumes_offline']);
  });
});
