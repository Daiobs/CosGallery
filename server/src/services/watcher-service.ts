import fsSync from 'node:fs';

import chokidar, { type FSWatcher } from 'chokidar';

import { appConfig } from '../config/env.js';
import { databaseManager } from '../db/database.js';
import { PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER, PRIMARY_VOLUME_ID } from '../db/storage-volume-bootstrap.js';
import { getEffectiveExcludedFolderRules, matchesExcludedFolder, parseExcludedFolderRulesFromSetting } from '../utils/excluded-folder-rules.js';
import { EXCLUDED_FOLDERS_SETTING_KEY } from '../constants/app-setting-keys.js';
import { appSettingsRepository } from '../db/repositories.js';
import { scannerService } from './scanner-service.js';
import { ServiceShuttingDownError, shutdownCoordinator } from './shutdown-coordinator.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import { log } from './log-service.js';
import { isStoragePersistentWritable } from '../db/database-open-guard.js';
import { storageService } from './storage-service.js';
import { volumeRegistryService } from './volume-registry-service.js';
import { getRelativeGalleryPath, getSourceFolderPathFromRelativePath, isHiddenPath, matchesRelativeRoot } from '../utils/path-utils.js';

const MAX_PENDING_PATHS = 512;

interface VolumeWatcherTarget {
  volumeId: number;
  slug: string;
  rootPath: string;
}

interface VolumeWatcherEntry {
  volumeId: number;
  slug: string;
  rootPath: string;
  isMultiVolume: boolean;
  rootExistedAtStart: boolean;
  watcher: FSWatcher;
  pendingPaths: Set<string>;
  debounceTimer: NodeJS.Timeout | null;
  fullRescanRequested: boolean;
  batchRunning: boolean;
  activeBatchPromise: Promise<void> | null;
}

function isLiveDirectDirectory(targetPath: string): boolean {
  try {
    const stat = fsSync.lstatSync(targetPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

class WatcherService {
  private readonly watchers = new Map<number, VolumeWatcherEntry>();

  private getEffectiveExcludedFolderRules(): string[] {
    return getEffectiveExcludedFolderRules({
      envRules: appConfig.galleryExcludedFolders,
      customRules: parseExcludedFolderRulesFromSetting(appSettingsRepository.get(EXCLUDED_FOLDERS_SETTING_KEY))
    });
  }

  private resolveWatchTargets(): { targets: VolumeWatcherTarget[]; isMultiVolume: boolean } {
    try {
      const db = databaseManager.connection;
      const snapshot = volumeRegistryService.probeSnapshot(db, {
        fullIdentityPreflight: false,
        requireVerifiedIdentity: true,
        readOnlyProbe: true
      });
      if (snapshot.hydrated && snapshot.volumes.length > 0) {
        const isMultiVolume = snapshot.volumes.length >= 2;
        const targets = snapshot.volumes
          .filter((entry) => entry.volume.is_enabled === 1 && entry.online)
          .sort((a, b) => a.volume.sort_order - b.volume.sort_order || a.volume.id - b.volume.id)
          .map((entry) => ({
            volumeId: entry.volume.id,
            slug: entry.volume.slug,
            rootPath:
              entry.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
                ? appConfig.galleryRoot
                : entry.volume.root_path
          }));
        return { targets, isMultiVolume };
      }
    } catch {
      // Unit tests without hydrated SQLite fall back to primary galleryRoot.
    }
    return {
      targets: [
        {
          volumeId: PRIMARY_VOLUME_ID,
          slug: 'primary',
          rootPath: appConfig.galleryRoot
        }
      ],
      isMultiVolume: false
    };
  }

  getWatchedVolumeIds(): number[] {
    return [...this.watchers.keys()].sort((a, b) => a - b);
  }

  async start(): Promise<void> {
    if (!appConfig.isDevelopment || !appConfig.galleryWatchEnabled) {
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

    const { targets, isMultiVolume } = this.resolveWatchTargets();
    const targetById = new Map(targets.map((target) => [target.volumeId, target]));

    // Detach watchers for volumes that are no longer online/enabled or whose root changed.
    for (const [volumeId, existing] of [...this.watchers.entries()]) {
      const next = targetById.get(volumeId);
      if (!next || next.rootPath !== existing.rootPath) {
        await this.detachVolumeWatcher(existing, { waitForIdle: false });
      } else {
        existing.isMultiVolume = isMultiVolume;
      }
    }

    // Attach independent watchers for each online volume not yet watched.
    let startedAny = false;
    for (const target of targets) {
      if (this.watchers.has(target.volumeId)) {
        continue;
      }
      this.attachVolumeWatcher(target, isMultiVolume);
      startedAny = true;
    }

    if (startedAny) {
      log.info('Gallery watcher started');
    }
  }

  private attachVolumeWatcher(target: VolumeWatcherTarget, isMultiVolume: boolean): void {
    const watcher = chokidar.watch(target.rootPath, {
      ignoreInitial: true
    });
    const entry: VolumeWatcherEntry = {
      volumeId: target.volumeId,
      slug: target.slug,
      rootPath: target.rootPath,
      isMultiVolume,
      rootExistedAtStart: isLiveDirectDirectory(target.rootPath),
      watcher,
      pendingPaths: new Set<string>(),
      debounceTimer: null,
      fullRescanRequested: false,
      batchRunning: false,
      activeBatchPromise: null
    };
    this.watchers.set(target.volumeId, entry);

    watcher.on('error', (error: unknown) => {
      if (this.watchers.get(entry.volumeId) !== entry || shutdownCoordinator.isDraining()) {
        return;
      }
      if (entry.rootExistedAtStart && !isLiveDirectDirectory(entry.rootPath)) {
        this.handleVolumeUnplugDetected(entry);
        return;
      }
      log.error('Gallery watcher error', error instanceof Error ? error.message : String(error));
    });

    watcher.on('all', (eventName: string, absolutePath: string) => {
      if (this.watchers.get(entry.volumeId) !== entry || shutdownCoordinator.isDraining()) {
        return;
      }

      // Synchronous root lstat shield (RFC §4.1 & §5.1 #4): drop disk-unplug unlink storms immediately.
      if (
        (eventName === 'unlink' || eventName === 'unlinkDir')
        && entry.rootExistedAtStart
        && !isLiveDirectDirectory(entry.rootPath)
      ) {
        this.handleVolumeUnplugDetected(entry);
        return;
      }

      const relativePath = getRelativeGalleryPath(entry.rootPath, absolutePath);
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
        entry.fullRescanRequested = true;
        entry.pendingPaths.clear();
      } else if (!entry.fullRescanRequested) {
        entry.pendingPaths.add(relativePath);
        if (entry.pendingPaths.size > MAX_PENDING_PATHS) {
          entry.pendingPaths.clear();
          entry.fullRescanRequested = true;
        }
      }

      this.scheduleScan(entry);
    });
  }

  private trackDetachedBatch(entry: VolumeWatcherEntry): void {
    const tracked = entry.activeBatchPromise;
    if (!tracked || this.detachedBatchPromises.has(tracked)) {
      return;
    }
    this.detachedBatchPromises.add(tracked);
    void tracked.finally(() => {
      this.detachedBatchPromises.delete(tracked);
    });
  }

  private handleVolumeUnplugDetected(entry: VolumeWatcherEntry): void {
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    entry.pendingPaths.clear();
    entry.fullRescanRequested = false;
    this.trackDetachedBatch(entry);

    if (this.watchers.get(entry.volumeId) === entry) {
      this.watchers.delete(entry.volumeId);
      void Promise.resolve(entry.watcher.close()).catch(() => {
        // Ignore close errors after disk removal.
      });
    }

    log.info(`Gallery watcher detected offline volume "${entry.slug}"; dropped pending events and switched to offline_preserved`);
    try {
      const openDb = databaseManager.getOpenConnectionOrNull() ?? undefined;
      volumeRegistryService.invalidateCache(openDb, entry.volumeId);
      storageService.refreshAvailability();
    } catch {
      // Ignore probe error during unplug handling.
    }
  }

  private scheduleScan(entry: VolumeWatcherEntry): void {
    if (this.watchers.get(entry.volumeId) !== entry || entry.batchRunning) {
      return;
    }

    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
    }

    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = null;
      if (this.watchers.get(entry.volumeId) !== entry || shutdownCoordinator.isDraining()) {
        return;
      }

      // Synchronous pre-debounce root check (RFC §5.1 #4): never trigger a scan after disk removal.
      if (entry.rootExistedAtStart && !isLiveDirectDirectory(entry.rootPath)) {
        this.handleVolumeUnplugDetected(entry);
        return;
      }

      entry.batchRunning = true;
      const queued = [...entry.pendingPaths];
      const fullRescan = entry.fullRescanRequested;
      entry.pendingPaths.clear();
      entry.fullRescanRequested = false;

      let batchPromise: Promise<void> | null = null;
      batchPromise = (async () => {
        try {
          if (this.watchers.get(entry.volumeId) !== entry || shutdownCoordinator.isDraining()) {
            return;
          }

          const passVolumeScope = entry.isMultiVolume || entry.volumeId !== PRIMARY_VOLUME_ID;
          if (fullRescan) {
            await scannerService.scanAll('watcher', {
              allowDerivativeMigration: false,
              ...(passVolumeScope ? { volumeId: entry.volumeId } : {})
            });
            if (this.watchers.get(entry.volumeId) === entry && !shutdownCoordinator.isDraining()) {
              invalidateGalleryStatisticsCache();
            }
            return;
          }

          if (queued.length > 0) {
            if (this.watchers.get(entry.volumeId) !== entry || shutdownCoordinator.isDraining()) {
              return;
            }
            if (passVolumeScope) {
              await scannerService.scanChangedPaths(queued, 'watcher', { volumeId: entry.volumeId });
            } else {
              await scannerService.scanChangedPaths(queued, 'watcher');
            }
            if (this.watchers.get(entry.volumeId) === entry && !shutdownCoordinator.isDraining()) {
              invalidateGalleryStatisticsCache();
            }
          }
        } catch (error) {
          if (error instanceof ServiceShuttingDownError) {
            return;
          }
          log.error('Gallery watcher scan failed', error instanceof Error ? error.message : String(error));
        } finally {
          entry.batchRunning = false;
          if (entry.activeBatchPromise === batchPromise) {
            entry.activeBatchPromise = null;
          }
          if (
            this.watchers.get(entry.volumeId) === entry
            && !shutdownCoordinator.isDraining()
            && (entry.pendingPaths.size > 0 || entry.fullRescanRequested)
          ) {
            this.scheduleScan(entry);
          }
        }
      })();
      entry.activeBatchPromise = batchPromise;
    }, 700);
  }

  private async detachVolumeWatcher(
    entry: VolumeWatcherEntry,
    options: { waitForIdle?: boolean } = {}
  ): Promise<void> {
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    entry.pendingPaths.clear();
    entry.fullRescanRequested = false;
    this.trackDetachedBatch(entry);

    if (this.watchers.get(entry.volumeId) === entry) {
      this.watchers.delete(entry.volumeId);
    }
    await entry.watcher.close();
    if (options.waitForIdle !== false && entry.activeBatchPromise) {
      await entry.activeBatchPromise;
    }
  }

  async stopVolume(volumeId: number, options: { waitForIdle?: boolean } = {}): Promise<void> {
    const entry = this.watchers.get(volumeId);
    if (!entry) return;
    await this.detachVolumeWatcher(entry, options);
  }

  async waitForIdle(): Promise<void> {
    while (true) {
      const promises = new Set<Promise<void>>();
      for (const entry of this.watchers.values()) {
        if (entry.activeBatchPromise) {
          promises.add(entry.activeBatchPromise);
        }
      }
      for (const detached of this.detachedBatchPromises) {
        promises.add(detached);
      }
      if (promises.size === 0) {
        return;
      }
      await Promise.all(promises);
    }
  }

  private readonly detachedBatchPromises = new Set<Promise<void>>();

  async stop(options: { waitForIdle?: boolean } = {}): Promise<void> {
    const entries = [...this.watchers.values()];
    if (entries.length === 0) {
      if (options.waitForIdle !== false) {
        await this.waitForIdle();
      }
      return;
    }

    for (const entry of entries) {
      await this.detachVolumeWatcher(entry, { waitForIdle: false });
    }
    log.info('Gallery watcher stopped');

    if (options.waitForIdle !== false) {
      await this.waitForIdle();
    }
  }
}

export const watcherService = new WatcherService();
