import { RequestError } from '../api/http';

// Legacy post operations can fail after file isolation. Never echo server paths
// or infer that a failed request left the files in their original state.
export function legacyPostFailureKey(error: unknown): string {
  if (!(error instanceof RequestError)) return 'mediaRemoval.legacyErrors.unknown';
  if (error.status === 401 || error.status === 403) return 'settings.apiErrors.http403';

  const { payload } = error;
  const code = payload && typeof payload === 'object' && 'code' in payload ? payload.code : null;
  switch (code) {
    case 'LEGACY_POST_OWNERSHIP_UNCERTAIN':
      return 'mediaRemoval.legacyErrors.ownership';
    case 'LEGACY_POST_TARGET_CHANGED':
      return 'mediaRemoval.legacyErrors.changed';
    case 'LEGACY_POST_TRASH_STATE_CHANGED':
      return 'mediaRemoval.legacyErrors.trashStateChanged';
    case 'LEGACY_POST_RECOVERY_PENDING':
      return 'mediaRemoval.legacyErrors.recoveryPending';
    case 'WORK_REMOVAL_REQUIRED':
      return 'mediaRemoval.legacyErrors.managedRemoval';
    case 'MANAGED_TRASH_RESTORE_REQUIRED':
      return 'mediaRemoval.legacyErrors.managedRestore';
    case 'VOLUME_OFFLINE':
      return 'settings.apiErrors.volumeOffline';
    case 'VOLUME_DISABLED':
      return 'settings.apiErrors.volumeDisabled';
    case 'VOLUME_READ_ONLY':
      return 'mediaRemoval.legacyErrors.readOnly';
    case 'VOLUME_IDENTITY_BLOCKED':
    case 'VOLUME_EMPTY_REVIEW_REQUIRED':
      return 'settings.apiErrors.volumeIdentityBlocked';
    case 'STORAGE_TOPOLOGY_INVALID':
      return 'settings.apiErrors.storageTopologyInvalid';
    case 'VOLUME_NOT_FOUND':
    case 'VOLUME_UNSUPPORTED_DRIVER':
      return 'mediaRemoval.legacyErrors.volumeUnavailable';
  }
  if (error.status === 404) return 'mediaRemoval.legacyErrors.missing';
  if (error.status === 409) return 'settings.apiErrors.http409';
  return 'mediaRemoval.legacyErrors.unknown';
}
