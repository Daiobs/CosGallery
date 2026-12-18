import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ArchiveCatalogPipelineService } from '../src/services/archive-catalog-pipeline-service.js';
import { ArchiveCatalogService } from '../src/services/archive-catalog-service.js';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(serverRoot, '..');

describe('Phase 2B legacy Costuan Stage 1-3 dead code retirement guard', () => {
  it('keeps all 21 retired legacy backend production modules and CLI scripts removed', () => {
    const retiredServerFiles = [
      'src/routes/creator-sync-read-routes.ts',
      'src/routes/source-reuse-read.ts',
      'src/services/creator-sync-query-service.ts',
      'src/scripts/import-costuan-archive.ts',
      'src/scripts/reconcile-costuan-numbering.ts',
      'src/scripts/local-ingest.ts',
      'src/services/archive-baidu-delivery.ts',
      'src/services/archive-download-activity.ts',
      'src/services/archive-download-task-service.ts',
      'src/services/archive-metadata-task-service.ts',
      'src/services/costuan-archive-import-service.ts',
      'src/services/costuan-directory-coverage.ts',
      'src/services/costuan-directory-review.ts',
      'src/services/costuan-numbering-reconciliation-service.ts',
      'src/services/costuan-range-review-store.ts',
      'src/services/costuan-range-review.ts',
      'src/services/local-source-reuse-service.ts',
      'src/services/local-ingest-service.ts',
      'src/services/local-ingest-staging-move.ts',
      'src/services/local-ingest-review-plan.ts',
      'src/services/local-ingest-startup.ts'
    ];
    for (const relPath of retiredServerFiles) {
      expect(fs.existsSync(path.join(serverRoot, relPath)), `expected retired server file absent: ${relPath}`).toBe(false);
    }
  });

  it('keeps all 9 retired legacy frontend production files removed', () => {
    const retiredClientFiles = [
      'client/src/views/CostuanWorkspace.vue',
      'client/src/components/FirstCollectionSelector.vue',
      'client/src/components/SourceReuseReview.vue',
      'client/src/components/Stage2CreatorQueue.vue',
      'client/src/components/CreatorSourceStatus.vue',
      'client/src/components/IngestPerformance.vue',
      'client/src/api/creator-sync.ts',
      'client/src/api/first-collection.ts',
      'client/src/api/source-reuse.ts'
    ];
    for (const relPath of retiredClientFiles) {
      expect(fs.existsSync(path.join(repoRoot, relPath)), `expected retired client file absent: ${relPath}`).toBe(false);
    }
  });

  it('removes retired CLI scripts from root and server package manifests', () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const serverPkg = JSON.parse(fs.readFileSync(path.join(serverRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };

    expect(rootPkg.scripts).not.toHaveProperty('reconcile:costuan-numbering');
    expect(serverPkg.scripts).not.toHaveProperty('import:costuan-archive');
    expect(serverPkg.scripts).not.toHaveProperty('reconcile:costuan-numbering');
    expect(serverPkg.scripts).not.toHaveProperty('local-ingest');
  });

  it('removes retired Costuan import and metadata handoff methods from ArchiveCatalogService and ArchiveCatalogPipelineService', () => {
    for (const method of ['importCostuanRecord', 'importCostuanArchive', 'importCostuanArchiveData']) {
      expect(ArchiveCatalogService.prototype).not.toHaveProperty(method);
    }
    for (const method of ['refreshAfterCreatorGalleryScan', 'refreshAfterMetadataTasks', 'refreshAll']) {
      expect(ArchiveCatalogPipelineService.prototype).not.toHaveProperty(method);
    }
    // Live methods remain intact
    expect(typeof ArchiveCatalogService.prototype.reconcileLocalRoot).toBe('function');
    expect(typeof ArchiveCatalogService.prototype.reconcileLocalCreators).toBe('function');
    expect(typeof ArchiveCatalogService.prototype.buildReconciliationReport).toBe('function');
    expect(typeof ArchiveCatalogPipelineService.prototype.refreshAfterGalleryScan).toBe('function');
  });

  it('retains all shared infrastructure and active multi-upstream modules on the High-Risk Keep List', () => {
    const keepFiles = [
      'server/src/services/local-ingest-settings-service.ts',
      'server/src/services/local-ingest-password-store.ts',
      'server/src/services/local-ingest-destination-service.ts',
      'server/src/services/local-ingest-operation-coordinator.ts',
      'server/src/services/local-ingest-review-inventory.ts',
      'server/src/services/recycle-bin-adapter.ts',
      'server/src/services/archive-bridge-service.ts',
      'server/src/services/archive-catalog-query-service.ts',
      'server/src/services/archive-local-fulfillment-service.ts',
      'server/src/services/local-review-web-service.ts',
      'server/src/services/work-identity-service.ts',
      'server/src/services/source-evidence-service.ts',
      'server/src/services/costuan-numbering-service.ts',
      'server/src/services/costuan-identity-evidence.ts',
      'server/src/utils/archive-safety.ts',
      'server/src/utils/local-ingest-paths.ts',
      'server/src/utils/trusted-seven-zip.ts',
      'server/src/utils/local-advertisements.ts',
      'server/src/routes/archive-bridge.ts',
      'client/src/components/ArchiveBridgeTokenPanel.vue',
      'client/src/components/CompanionGrantPanel.vue',
      'client/src/views/ArchiveCatalogView.vue',
      'client/src/views/LocalReviewView.vue'
    ];
    for (const relPath of keepFiles) {
      expect(fs.existsSync(path.join(repoRoot, relPath)), `expected High-Risk Keep List file present: ${relPath}`).toBe(true);
    }
  });
});
