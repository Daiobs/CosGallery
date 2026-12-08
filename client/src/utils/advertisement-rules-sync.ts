export const ADVERTISEMENT_RULES_SYNC_STORAGE_KEY = 'cosgallery:admission:ad-rules-mutation';

let localMutationSeq = 0;
let lastKnownRulesVersion = '';
let lastLocalTimestamp = 0;

/**
 * Records that global advertisement rules were mutated (created, soft-disabled, or re-enabled)
 * so kept-alive and cross-tab admission draft views refresh without polling.
 */
export function notifyAdvertisementRulesMutated(rulesVersion?: string): void {
  localMutationSeq += 1;
  if (rulesVersion) lastKnownRulesVersion = rulesVersion;
  const now = Date.now();
  lastLocalTimestamp = now > lastLocalTimestamp ? now : lastLocalTimestamp + 1;
  try {
    localStorage.setItem(
      ADVERTISEMENT_RULES_SYNC_STORAGE_KEY,
      `${lastLocalTimestamp}:${localMutationSeq}:${rulesVersion ?? ''}`
    );
  } catch {
    /* Optional cross-tab hint; in-tab signal remains active. */
  }
}

export function getAdvertisementRulesMutationStamp(): string {
  let stored = '';
  try {
    stored = localStorage.getItem(ADVERTISEMENT_RULES_SYNC_STORAGE_KEY) ?? '';
  } catch {
    stored = '';
  }
  return `${localMutationSeq}|${lastKnownRulesVersion}|${stored}`;
}

/**
 * Subscribes to cross-tab localStorage notifications when another tab mutates
 * global advertisement rules. Safe no-op in non-browser environments.
 */
export function subscribeAdvertisementRulesMutation(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === ADVERTISEMENT_RULES_SYNC_STORAGE_KEY) {
      listener();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener('storage', onStorage);
  };
}
