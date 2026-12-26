import { reactive } from 'vue';

export const ADMISSION_PIPELINE_UPDATED_EVENT = 'cosgallery:admission-pipeline-updated';
export const UPSTREAM_RADAR_UPDATED_EVENT = 'cosgallery:upstream-radar-updated';

export type AdmissionPipelineTab = 'radar' | 'staging' | 'local';

export interface AdmissionPipelineUpdateDetail {
  sourceTab?: AdmissionPipelineTab;
  dirtyTabs?: AdmissionPipelineTab[];
  reason?: string;
}

export interface LegacyRadarUpdateDetail {
  actionableBadgeCount?: number;
  totalNetMissing?: number;
}

const ALL_PIPELINE_TABS: readonly AdmissionPipelineTab[] = ['radar', 'staging', 'local'];

// A request from a cached tab can finish after the user has already returned.
const dirtyVersions = reactive<Record<AdmissionPipelineTab, number>>({
  radar: 0,
  staging: 0,
  local: 0
});

/**
 * Lightweight shared reactive snapshot populated by CreatorAdmissionView when
 * fetching /api/admin/upstream-radar/summary, allowing Step 3 terminal views
 * to display the unpacked-ready shortcut without firing redundant requests.
 */
export const sharedAdmissionPipelineState = reactive({
  hasSummary: false,
  unscheduledOwnedNetMissing: 0,
  stagingInFlightCount: 0,
  stagingFailedCount: 0,
  recycleFailedCount: 0,
  unpackedReadyCount: 0
});

let insidePipelineDispatch = false;

export function isInternalLegacyRadarEcho(): boolean {
  return insidePipelineDispatch;
}

export function getAdmissionPipelineDirtyVersion(tab: AdmissionPipelineTab): number {
  return dirtyVersions[tab];
}

export function resetAdmissionPipelineStateForTest(): void {
  dirtyVersions.radar = 0;
  dirtyVersions.staging = 0;
  dirtyVersions.local = 0;
  sharedAdmissionPipelineState.hasSummary = false;
  sharedAdmissionPipelineState.unscheduledOwnedNetMissing = 0;
  sharedAdmissionPipelineState.stagingInFlightCount = 0;
  sharedAdmissionPipelineState.stagingFailedCount = 0;
  sharedAdmissionPipelineState.recycleFailedCount = 0;
  sharedAdmissionPipelineState.unpackedReadyCount = 0;
}

export function updateSharedAdmissionPipelineState(counts: {
  unscheduledOwnedNetMissing: number;
  stagingInFlightCount: number;
  stagingFailedCount: number;
  recycleFailedCount: number;
  unpackedReadyCount: number;
}): void {
  sharedAdmissionPipelineState.hasSummary = true;
  sharedAdmissionPipelineState.unscheduledOwnedNetMissing = counts.unscheduledOwnedNetMissing;
  sharedAdmissionPipelineState.stagingInFlightCount = counts.stagingInFlightCount;
  sharedAdmissionPipelineState.stagingFailedCount = counts.stagingFailedCount;
  sharedAdmissionPipelineState.recycleFailedCount = counts.recycleFailedCount;
  sharedAdmissionPipelineState.unpackedReadyCount = counts.unpackedReadyCount;
}

export function notifyAdmissionPipelineUpdated(
  detail: AdmissionPipelineUpdateDetail & { legacyRadarDetail?: LegacyRadarUpdateDetail } = {}
): void {
  const targets =
    detail.dirtyTabs && detail.dirtyTabs.length > 0
      ? detail.dirtyTabs
      : detail.sourceTab
        ? ALL_PIPELINE_TABS.filter((tab) => tab !== detail.sourceTab)
        : ALL_PIPELINE_TABS;

  for (const tab of targets) {
    dirtyVersions[tab] += 1;
  }

  if (typeof window === 'undefined') return;

  const pipelineDetail: AdmissionPipelineUpdateDetail = {
    ...(detail.sourceTab ? { sourceTab: detail.sourceTab } : {}),
    dirtyTabs: [...targets],
    ...(detail.reason ? { reason: detail.reason } : {})
  };
  window.dispatchEvent(new CustomEvent(ADMISSION_PIPELINE_UPDATED_EVENT, { detail: pipelineDetail }));

  // Backward-compatible broadcast for listeners observing cosgallery:upstream-radar-updated.
  insidePipelineDispatch = true;
  try {
    window.dispatchEvent(
      new CustomEvent(UPSTREAM_RADAR_UPDATED_EVENT, {
        detail: detail.legacyRadarDetail
      })
    );
  } finally {
    insidePipelineDispatch = false;
  }
}
