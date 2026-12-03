import { describe, expect, it } from 'vitest';

import type { ScanProgress } from '../types/api';
import {
  getActiveScanStateLabel,
  getInitialScanStats,
  getScanActionLine,
  getScanBarState,
  getScanMetricLine,
  getScanResultLabel,
  getScanSummary,
  getScanTitle
} from './scan-progress';

function createScanProgress(overrides: Partial<ScanProgress> = {}): ScanProgress {
  return {
    isScanning: true,
    scanReason: 'manual',
    phase: 'discovery',
    startedAt: '2026-04-03T12:00:00.000Z',
    runId: 1,
    migrationTotalRows: 0,
    processedMigrationRows: 0,
    migratedDerivativeFiles: 0,
    missingDerivativeFiles: 0,
    repairedDerivativeFiles: 0,
    backfilledAssetKeys: 0,
    discoveredFolders: 4,
    processedFolders: 2,
    discoveredImages: 24,
    processedImages: 12,
    queuedDerivativeJobs: 0,
    processedDerivativeJobs: 0,
    generatedThumbnails: 0,
    generatedPreviews: 0,
    currentOperation: 'discovering_media',
    currentFile: null,
    currentPhaseMessage: 'Discovering folders and media...',
    currentFolder: 'trips',
    lastCompletedScan: null,
    ...overrides
  };
}

describe('scan progress helpers', () => {
  it('keeps discovery progress indeterminate instead of inventing a percent', () => {
    expect(getScanBarState(createScanProgress())).toEqual({
      indeterminate: true,
      percent: 0
    });
  });

  it('formats migration actions and counters from the richer progress payload', () => {
    const progress = createScanProgress({
      phase: 'migration',
      migrationTotalRows: 20,
      processedMigrationRows: 7,
      migratedDerivativeFiles: 3,
      repairedDerivativeFiles: 2,
      missingDerivativeFiles: 1,
      currentOperation: 'moving_preview',
      currentFile: 'archive/photo.jpg',
      currentFolder: 'archive',
      currentPhaseMessage: 'Upgrading legacy thumbnails and previews before indexing starts.'
    });

    expect(getScanSummary(progress)).toBe('Upgrading legacy thumbnails and previews before indexing starts.');
    expect(getScanActionLine(progress)).toBe('Moving preview: archive/photo.jpg');
    expect(getScanMetricLine(progress)).toBe('7/20 assets checked | 3 moved | 2 repaired | 1 missing');
    expect(getInitialScanStats(progress)).toEqual([
      { label: 'Assets checked', value: '7/20' },
      { label: 'Files moved', value: '3' },
      { label: 'Files repaired', value: '2' },
      { label: 'Missing files', value: '1' }
    ]);
  });

  it('keeps migration and derivatives progress bars indeterminate when totals are zero', () => {
    expect(getScanBarState(createScanProgress({ phase: 'migration', migrationTotalRows: 0 }))).toEqual({
      indeterminate: true,
      percent: 0
    });
    expect(getScanBarState(createScanProgress({ phase: 'derivatives', queuedDerivativeJobs: 0 }))).toEqual({
      indeterminate: true,
      percent: 0
    });
    expect(getScanBarState(createScanProgress({ phase: 'derivatives', queuedDerivativeJobs: 4, processedDerivativeJobs: 2 }))).toEqual({
      indeterminate: false,
      percent: 50
    });
  });

  it('formats scan titles, active queued/cancelling labels, and terminal result labels', () => {
    expect(getScanTitle(createScanProgress({ scanReason: 'manual' }))).toBe('Scanning library');
    expect(getScanTitle(createScanProgress({ scanReason: 'rebuild' }))).toBe('Rebuilding library');
    expect(getScanTitle(createScanProgress({ scanReason: 'rebuild-thumbnails' }))).toBe('Regenerating thumbnails');

    expect(getActiveScanStateLabel(createScanProgress({ operation: { state: 'queued', controls: [] } }))).toBe('Scan queued');
    expect(getActiveScanStateLabel(createScanProgress({ operation: { state: 'cancelling', controls: [] } }))).toBe('Cancelling scan…');
    expect(getActiveScanStateLabel(createScanProgress({ operation: { state: 'running', controls: ['cancel'] } }))).toBeNull();

    expect(getScanResultLabel({ status: 'completed' })).toBe('Scan completed.');
    expect(getScanResultLabel({ status: 'completed_with_errors' })).toBe('Scan completed with errors.');
    expect(getScanResultLabel({ status: 'cancelled' })).toBe('Scan cancelled. Completed work has been kept.');
    expect(getScanResultLabel({ status: 'failed' })).toBe('Scan could not finish.');
  });
});
