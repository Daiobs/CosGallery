import { describe, expect, it } from 'vitest';

import { RequestError } from '../api/http';
import type { HealthResponseV1, ScanSafetyGuardReport } from '../types/api';
import {
  extractRequestErrorDetail,
  extractSafetyGuardReport,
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
});
