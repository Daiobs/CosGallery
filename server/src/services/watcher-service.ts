import chokidar, { type FSWatcher } from 'chokidar';

import { appConfig } from '../config/env.js';
import { getEffectiveExcludedFolderRules, matchesExcludedFolder, parseExcludedFolderRulesFromSetting } from '../utils/excluded-folder-rules.js';
import { EXCLUDED_FOLDERS_SETTING_KEY } from '../constants/app-setting-keys.js';
import { appSettingsRepository } from '../db/repositories.js';
import { scannerService } from './scanner-service.js';
import { ServiceShuttingDownError, shutdownCoordinator } from './shutdown-coordinator.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import { log } from './log-service.js';
import { isStoragePersistentWritable } from '../db/database-open-guard.js';
import { storageService } from './storage-service.js';
import { getRelativeGalleryPath, getSourceFolderPathFromRelativePath, isHiddenPath, matchesRelativeRoot } from '../utils/path-utils.js';

const MAX_PENDING_PATHS = 512;

class WatcherService {
  private watcher: FSWatcher | null = null;
  private pendingPaths = new Set<string>();
  private debounceTimer: NodeJS.Timeout | null = null;
  private fullRescanRequested = false;
  private batchRunning = false;
  private activeBatchPromise: Promise<void> | null = null;

  private getEffectiveExcludedFolderRules(): string[] {
    return getEffectiveExcludedFolderRules({
      envRules: appConfig.galleryExcludedFolders,
      customRules: parseExcludedFolderRulesFromSetting(appSettingsRepository.get(EXCLUDED_FOLDERS_SETTING_KEY))
    });
  }

  async start(): Promise<void> {
    if (this.watcher || !appConfig.isDevelopment || !appConfig.galleryWatchEnabled) {
      return;
    }

    const storageState = storageService.refreshAvailability();
    if (!isStoragePersistentWritable(storageService)) {
      log.info('Gallery watcher not started because persistent database is unavailable');
      return;
    }
    if (!storageState.libraryAvailable) {
      log.info('Gallery watcher not started because configured storage is unavailable', {
        reason: storageState.reason
      });
      return;
    }

    const watcher = chokidar.watch(appConfig.galleryRoot, {
      ignoreInitial: true
    });
    this.watcher = watcher;

    watcher.on('error', (error: unknown) => {
      if (this.watcher !== watcher || shutdownCoordinator.isDraining()) {
        return;
      }
      log.error('Gallery watcher error', error instanceof Error ? error.message : String(error));
    });

    watcher.on('all', (eventName: string, absolutePath: string) => {
      const relativePath = getRelativeGalleryPath(appConfig.galleryRoot, absolutePath);
      if (!relativePath || isHiddenPath(relativePath)) {
        return;
      }

      if (matchesRelativeRoot(relativePath, appConfig.managedGalleryRelativeIgnores)) {
        return;
      }

      const excludedFolderRules = this.getEffectiveExcludedFolderRules();
      const exclusionTargetPath =
        eventName === 'addDir' || eventName === 'unlinkDir'
          ? relativePath
          : (getSourceFolderPathFromRelativePath(relativePath) ?? relativePath);
      if (matchesExcludedFolder(exclusionTargetPath, excludedFolderRules)) {
        return;
      }

      if (eventName === 'addDir' || eventName === 'unlinkDir') {
        this.fullRescanRequested = true;
        this.pendingPaths.clear();
      } else if (!this.fullRescanRequested) {
        this.pendingPaths.add(relativePath);
        if (this.pendingPaths.size > MAX_PENDING_PATHS) {
          this.pendingPaths.clear();
          this.fullRescanRequested = true;
        }
      }

      this.scheduleScan();
    });

    log.info('Gallery watcher started');
  }

  private scheduleScan(): void {
    if (!this.watcher || this.batchRunning) {
      return;
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }

    this.debounceTimer = setTimeout(() => {
      const watcher = this.watcher;
      this.debounceTimer = null;
      if (!watcher || shutdownCoordinator.isDraining()) {
        return;
      }

      this.batchRunning = true;
      const queued = [...this.pendingPaths];
      const fullRescan = this.fullRescanRequested;
      this.pendingPaths.clear();
      this.fullRescanRequested = false;

      let batchPromise: Promise<void> | null = null;
      batchPromise = (async () => {
        try {
          if (this.watcher !== watcher || shutdownCoordinator.isDraining()) {
            return;
          }

          if (fullRescan) {
            await scannerService.scanAll('watcher', {
              allowDerivativeMigration: false
            });
            if (this.watcher === watcher && !shutdownCoordinator.isDraining()) {
              invalidateGalleryStatisticsCache();
            }
            return;
          }

          if (queued.length > 0) {
            if (this.watcher !== watcher || shutdownCoordinator.isDraining()) {
              return;
            }
            await scannerService.scanChangedPaths(queued, 'watcher');
            if (this.watcher === watcher && !shutdownCoordinator.isDraining()) {
              invalidateGalleryStatisticsCache();
            }
          }
        } catch (error) {
          if (error instanceof ServiceShuttingDownError) {
            return;
          }
          log.error('Gallery watcher scan failed', error instanceof Error ? error.message : String(error));
        } finally {
          this.batchRunning = false;
          if (this.activeBatchPromise === batchPromise) {
            this.activeBatchPromise = null;
          }
          if (
            this.watcher === watcher
            && !shutdownCoordinator.isDraining()
            && (this.pendingPaths.size > 0 || this.fullRescanRequested)
          ) {
            this.scheduleScan();
          }
        }
      })();
      this.activeBatchPromise = batchPromise;
    }, 700);
  }

  async waitForIdle(): Promise<void> {
    if (this.activeBatchPromise) {
      await this.activeBatchPromise;
    }
  }

  async stop(options: { waitForIdle?: boolean } = {}): Promise<void> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    this.pendingPaths.clear();
    this.fullRescanRequested = false;

    if (this.watcher) {
      const watcherToClose = this.watcher;
      this.watcher = null;
      await watcherToClose.close();
      log.info('Gallery watcher stopped');
    }

    if (options.waitForIdle !== false) {
      await this.waitForIdle();
    }
  }
}

export const watcherService = new WatcherService();
