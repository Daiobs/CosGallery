import type { RouteLocationNormalized, RouteLocationRaw } from 'vue-router';

export const costuanStages = ['source', 'staging', 'ingest'] as const;
export type CostuanStage = typeof costuanStages[number];

export function isCostuanStage(value: unknown): value is CostuanStage {
  return typeof value === 'string' && costuanStages.some(stage => stage === value);
}

/** True when a query value (single or repeated array) contains a specific token. */
export function hasQueryToken(value: unknown, target: string): boolean {
  if (value === target) return true;
  if (Array.isArray(value)) return value.includes(target);
  return false;
}

/** True only when a query value is an exact single string matching target (rejects repeated arrays). */
export function isExactSingleQueryToken(value: unknown, target: string): boolean {
  return value === target;
}

/** True when workspace query (single or repeated array) includes any retired Costuan stage. */
export function hasRetiredCostuanWorkspace(value: unknown): boolean {
  if (isCostuanStage(value)) return true;
  if (Array.isArray(value)) return value.some(isCostuanStage);
  return false;
}

/** True when kind query (single or repeated array) includes retired stage3. */
export function hasRetiredStage3Kind(value: unknown): boolean {
  return hasQueryToken(value, 'stage3');
}

/** Smooth bookmark fallback: retired legacy Costuan catalog workspaces redirect to upstream radar. */
export function legacyCatalogDestination(route: Pick<RouteLocationNormalized, 'query' | 'hash'>): RouteLocationRaw | null {
  return hasRetiredCostuanWorkspace(route.query.workspace)
    ? { name: 'upstream-radar', query: {}, hash: '', replace: true }
    : null;
}

function hasNonEmptyQueryValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.some((item) => typeof item === 'string' && item.trim().length > 0);
  return false;
}

/** True only for a single non-empty string query value (rejects repeated arrays to match LocalReviewView). */
function isNonEmptySingleQueryValue(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFromUnpackQuery(value: unknown): boolean {
  return hasQueryToken(value, 'unpack');
}

export function admissionDefaultDestination(route: Pick<RouteLocationNormalized, 'query' | 'hash'>): RouteLocationRaw {
  const context = { query: route.query, hash: route.hash };
  // Check retired bookmarks FIRST (including duplicate array query params like ?kind=admission&kind=stage3).
  if (hasRetiredStage3Kind(route.query.kind) || hasRetiredCostuanWorkspace(route.query.workspace)) {
    return { name: 'upstream-radar', query: {}, hash: '', replace: true };
  }
  if (isExactSingleQueryToken(route.query.kind, 'admission') && isNonEmptySingleQueryValue(route.query.planId)) {
    return { name: 'local-review', ...context };
  }
  // Guardrail 1 (D1-a): Explicitly preserve legacy ?collection=<id> and ?from=unpack deep links to local workspace.
  if (hasNonEmptyQueryValue(route.query.collection) || isFromUnpackQuery(route.query.from)) {
    return { name: 'local-admission-workspace', ...context };
  }
  if (typeof route.query.creatorId === 'string' && /^[1-9]\d*$/.test(route.query.creatorId) && !route.query.collection) {
    return { name: 'local-admission', params: { creatorId: route.query.creatorId }, ...context };
  }
  return { name: 'upstream-radar', ...context };
}

export function admissionModule(route: Pick<RouteLocationNormalized, 'name' | 'query'>): 'radar' | 'staging' | 'local' {
  if (route.name === 'upstream-radar') return 'radar';
  if (route.name === 'upstream-staging') return 'staging';
  return 'local';
}
